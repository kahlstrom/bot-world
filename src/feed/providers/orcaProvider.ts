import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fnv1a32 } from "../../shared/hash.ts";
import { isRecord } from "../../shared/isRecord.ts";
import type { BotPeer, BotStateKind } from "../../state/model.ts";
import { isErrnoWithCode } from "../persistence.ts";
import {
  DEFAULT_PROVIDER_LABELS,
  formatPollError,
  formatProviderBotId,
  type FeedProvider,
  type ProviderBotAvatar,
  type ProviderBotSnapshot,
  type ProviderPollResult,
} from "../provider.ts";
import {
  createSqliteSnapshotCache,
  readNormalizedSqlTimestampMs,
  sqlMaxTimestampExpr,
  sqlPlaceholders,
  sqlTimestampMsExpr,
  type SqliteReadHandle,
  type SqliteSnapshotCache,
} from "../sqliteReader.ts";

const DEFAULT_ORCA_PROVIDER_ID = "orca";
const DEFAULT_WORKING_WINDOW_MS = 5 * 60_000;
const DEFAULT_OFF_WINDOW_MS = 24 * 60 * 60_000;
const MAX_QUERY_ROWS = 1000;

const AGENT_SESSION_DB = "agent-session-domain.db";
const BOT_WORK_DB = "bot-work.sqlite";
const BOT_ITEMS_DB = "bot-items.sqlite";
const ORCHESTRATION_DB = "orchestration.db";

const ORCA_LAUNCH_DIR_SLUG_PATTERN = /(?:^|[\\/])\.orca[\\/]bots[\\/]([^\\/]+)(?:[\\/]|$)/;

const ACTIVE_LEASE_STATUS_LIST = ["active", "claimed"] as const;
const WAITING_ITEM_STATUS_LIST = ["needs_you", "waiting"] as const;
const WAITING_ITEM_STATUSES: ReadonlySet<string> = new Set(WAITING_ITEM_STATUS_LIST);
const CLOSED_REQUEST_STATUS_LIST = [
  "done",
  "completed",
  "closed",
  "canceled",
  "cancelled",
  "failed",
  "rejected",
  "resolved",
  "expired",
] as const;

const WORKER_ID_COLUMNS = ["bot_id", "worker_id", "bot_slug", "slug", "id"] as const;
const WORKER_TS_COLUMNS = [
  "updated_at",
  "last_activity_at",
  "last_seen_at",
  "heartbeat_at",
] as const;

const AVATAR_COLORS = [
  "#2288cc",
  "#cc6622",
  "#2e9e6b",
  "#8b5cf6",
  "#d97706",
  "#e11d48",
  "#0891b2",
  "#65a30d",
] as const;

const AVATAR_SHAPES = ["circle", "square", "hex", "diamond"] as const;

type WorkerPresenceKind = "working" | "resting" | "prompt" | "gone";

interface OrcaProviderOptions {
  readonly id?: string;
  readonly label?: string;
  readonly botsDir?: string;
  readonly appSupportDir?: string;
  readonly dataDir?: string;
  readonly workingWindowMs?: number;
  readonly offWindowMs?: number;
}

interface OrcaBotManifest {
  readonly slug: string;
  readonly nativeId: string;
  readonly name: string;
}

interface SessionRecordSignal {
  readonly slug: string;
  readonly hasActiveTurn: boolean;
  readonly hasActiveLease: boolean;
  readonly turnAt: number | null;
  readonly updatedAt: number | null;
}

interface SessionDomainSnapshot {
  readonly sessions: readonly SessionRecordSignal[];
  readonly journalActivityByBot: ReadonlyMap<string, number>;
  readonly journalActivityBySlug: ReadonlyMap<string, number>;
}

interface BotWorkSignal {
  readonly botRef: string;
  readonly active: boolean;
  readonly createdAt: number | null;
  readonly closedAt: number | null;
  readonly updatedAt: number | null;
}

interface BotItemSignal {
  readonly botRef: string;
  readonly status: string;
  readonly lastActivityAt: number | null;
}

interface WorkerPresenceSignal {
  readonly botRef: string;
  readonly presence: WorkerPresenceKind;
  readonly updatedAt: number | null;
}

interface BotRequestSignal {
  readonly fromRef: string;
  readonly toRef: string;
  readonly hasLifecycleColumn: boolean;
  readonly timestampAt: number | null;
}

interface OrchestrationSnapshot {
  readonly presences: readonly WorkerPresenceSignal[];
  readonly requests: readonly BotRequestSignal[];
}

interface BotSignalSummary {
  hasExplicitWork: boolean;
  workingSince: number | null;
  hasWaitingSignal: boolean;
  waitingSince: number | null;
  presence: WorkerPresenceKind | null;
  presenceUpdatedAt: number | null;
  lastActivityAt: number | null;
  readonly peerNativeIds: Set<string>;
}

const EMPTY_SESSION_DOMAIN: SessionDomainSnapshot = {
  sessions: [],
  journalActivityByBot: new Map(),
  journalActivityBySlug: new Map(),
};

const EMPTY_ORCHESTRATION: OrchestrationSnapshot = {
  presences: [],
  requests: [],
};

const PRESENCE_PRIORITY: Readonly<Record<WorkerPresenceKind, number>> = {
  working: 4,
  prompt: 3,
  resting: 2,
  gone: 1,
};

function defaultOrcaBotsDir(homeDir: string = homedir()): string {
  return join(homeDir, ".orca", "bots");
}

function defaultOrcaAppSupportDir(): string {
  const home = homedir();
  if (process.platform === "win32") {
    return join(process.env.APPDATA?.trim() || join(home, "AppData", "Roaming"), "orca");
  }
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", "orca");
  }
  return join(process.env.XDG_CONFIG_HOME?.trim() || join(home, ".config"), "orca");
}

function maxTimestamp(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function readTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readLowerString(value: unknown): string | null {
  const trimmed = readTrimmedString(value);
  return trimmed !== null ? trimmed.toLowerCase() : null;
}

function pickDeterministic<T>(values: readonly [T, ...T[]], seed: string): T {
  return values[fnv1a32(seed) % values.length] ?? values[0];
}

function deriveOrcaAvatar(formattedBotId: string): ProviderBotAvatar {
  return {
    color: pickDeterministic(AVATAR_COLORS, `${formattedBotId}:color`),
    shape: pickDeterministic(AVATAR_SHAPES, `${formattedBotId}:shape`),
    version: null,
    photoKey: null,
  };
}

function parseWorkerPresence(value: unknown): WorkerPresenceKind | null {
  const normalized = readLowerString(value);
  if (
    normalized === "working" ||
    normalized === "resting" ||
    normalized === "prompt" ||
    normalized === "gone"
  ) {
    return normalized;
  }
  return null;
}

function getTableColumns(db: SqliteReadHandle, tableName: string): ReadonlySet<string> {
  const rows = db.all("SELECT name FROM pragma_table_info(?)", [tableName]);
  const columns = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string") {
      columns.add(row.name);
    }
  }
  return columns;
}

function selectAllowedColumns(
  available: ReadonlySet<string>,
  allowed: readonly string[],
): string[] {
  const selected: string[] = [];
  for (const column of allowed) {
    if (available.has(column)) {
      selected.push(column);
    }
  }
  return selected;
}

function sqlNullOrEmptyExpr(column: string): string {
  return `(${column} IS NULL OR (typeof(${column}) = 'text' AND TRIM(${column}) = ''))`;
}

function sqlNonEmptyLowerExpr(column: string): string {
  return `CASE WHEN typeof(${column}) = 'text' AND TRIM(${column}) <> '' THEN LOWER(TRIM(${column})) END`;
}

function sqlNonEmptyTrimExpr(column: string): string {
  return `CASE WHEN typeof(${column}) = 'text' AND TRIM(${column}) <> '' THEN TRIM(${column}) END`;
}

function buildMaxTimestampColumns(tsColumns: readonly string[]): {
  readonly selectSuffix: string;
  readonly maxExpr: string;
} {
  if (tsColumns.length === 0) {
    return { selectSuffix: "", maxExpr: "NULL" };
  }
  const aliases: string[] = [];
  const selectParts: string[] = [];
  for (let idx = 0; idx < tsColumns.length; idx += 1) {
    const col = tsColumns[idx];
    if (col === undefined) {
      continue;
    }
    const alias = `_ts_${idx}`;
    aliases.push(alias);
    selectParts.push(`${sqlTimestampMsExpr(col)} AS ${alias}`);
  }
  return {
    selectSuffix: `, ${selectParts.join(", ")}`,
    maxExpr: sqlMaxTimestampExpr(aliases),
  };
}

function readCachedDbOrFallback<T>(
  cache: SqliteSnapshotCache<T>,
  dbPath: string,
  load: (db: SqliteReadHandle) => T,
  fallback: T,
): T {
  try {
    return cache.read(dbPath, load) ?? fallback;
  } catch {
    // Individual Orca SQLite files are optional; degrade to partial data rather than failing the poll.
    return fallback;
  }
}

function extractBotSlugFromLaunchDirectory(
  launchDirectory: string,
  normalizedBotsDirPrefix: string,
): string | null {
  const orcaMatch = ORCA_LAUNCH_DIR_SLUG_PATTERN.exec(launchDirectory);
  if (orcaMatch !== null && orcaMatch[1] !== undefined && orcaMatch[1].length > 0) {
    return orcaMatch[1];
  }

  const normalizedLaunch = resolve(launchDirectory);
  if (normalizedLaunch.startsWith(normalizedBotsDirPrefix)) {
    const remainder = normalizedLaunch.slice(normalizedBotsDirPrefix.length);
    const firstSegment = remainder.split(/[\\/]/)[0]?.trim() ?? "";
    if (firstSegment.length > 0) {
      return firstSegment;
    }
  }

  return null;
}

function readJournalTableActivity(
  db: SqliteReadHandle,
  tableName: "journal_chat_state" | "journal_provider_activity",
  hasSessionLookup: boolean,
  normalizedBotsDirPrefix: string,
  journalActivityByBot: Map<string, number>,
  journalActivityBySlug: Map<string, number>,
): void {
  if (!db.hasTable(tableName)) {
    return;
  }
  const columns = getTableColumns(db, tableName);
  if (!columns.has("last_activity_at")) {
    return;
  }
  const hasBotId = columns.has("bot_id");
  const hasSessionId = columns.has("session_id");
  const hasChatId = columns.has("chat_id");
  if (!hasBotId && !hasSessionId && !hasChatId) {
    return;
  }

  const lastActivityMsExpr = sqlTimestampMsExpr("last_activity_at");

  if (hasBotId) {
    const rows = db.all(
      `SELECT
         TRIM(bot_id) AS bot_id,
         MAX(${lastActivityMsExpr}) AS latest_ms
       FROM ${tableName}
       WHERE typeof(bot_id) = 'text'
         AND TRIM(bot_id) <> ''
         AND last_activity_at IS NOT NULL
       GROUP BY TRIM(bot_id)
       HAVING latest_ms IS NOT NULL
       ORDER BY latest_ms DESC
       LIMIT ${MAX_QUERY_ROWS}`,
    );
    for (const row of rows) {
      const botRef = readTrimmedString(row.bot_id);
      const ts = readNormalizedSqlTimestampMs(row.latest_ms);
      if (botRef !== null && ts !== null) {
        journalActivityByBot.set(
          botRef,
          maxTimestamp(journalActivityByBot.get(botRef) ?? null, ts) ?? ts,
        );
      }
    }
  }

  if ((hasSessionId || hasChatId) && hasSessionLookup) {
    const sessionRefExpr =
      hasSessionId && hasChatId
        ? `COALESCE(${sqlNonEmptyTrimExpr("session_id")}, ${sqlNonEmptyTrimExpr("chat_id")})`
        : hasSessionId
          ? sqlNonEmptyTrimExpr("session_id")
          : sqlNonEmptyTrimExpr("chat_id");

    const rows = db.all(
      `WITH latest_journal AS (
         SELECT
           ${sessionRefExpr} AS session_ref,
           MAX(${lastActivityMsExpr}) AS latest_ms
         FROM ${tableName}
         WHERE last_activity_at IS NOT NULL
         GROUP BY session_ref
         HAVING session_ref IS NOT NULL AND latest_ms IS NOT NULL
         ORDER BY latest_ms DESC
         LIMIT ${MAX_QUERY_ROWS}
       )
       SELECT
         j.latest_ms AS latest_ms,
         CASE
           WHEN typeof(r.record_json) = 'text'
             AND json_valid(r.record_json) = 1
             AND json_type(r.record_json) = 'object'
           THEN json_extract(r.record_json, '$.launchDirectory')
         END AS launch_dir
       FROM latest_journal j
       INNER JOIN agent_session_records r ON r.session_id = j.session_ref`,
    );
    for (const row of rows) {
      const ts = readNormalizedSqlTimestampMs(row.latest_ms);
      const launchDir = readTrimmedString(row.launch_dir);
      if (ts === null || launchDir === null) {
        continue;
      }
      const slug = extractBotSlugFromLaunchDirectory(launchDir, normalizedBotsDirPrefix);
      if (slug !== null) {
        journalActivityBySlug.set(
          slug,
          maxTimestamp(journalActivityBySlug.get(slug) ?? null, ts) ?? ts,
        );
      }
    }
  }
}

function loadSessionDomainSnapshot(
  db: SqliteReadHandle,
  normalizedBotsDirPrefix: string,
): SessionDomainSnapshot {
  const sessions: SessionRecordSignal[] = [];
  let hasSessionLookup = false;

  if (db.hasTable("agent_session_records")) {
    const columns = getTableColumns(db, "agent_session_records");
    if (columns.has("record_json")) {
      hasSessionLookup = columns.has("session_id");
      const updatedMsExpr = sqlTimestampMsExpr("updated_at_raw");
      const turnMsExpr = sqlTimestampMsExpr("turn_at_raw");
      const activityMsExpr = sqlMaxTimestampExpr(["turn_at_ms", "updated_at_ms"]);
      const leasePlaceholders = sqlPlaceholders(ACTIVE_LEASE_STATUS_LIST.length);

      // Extract ONLY allowlisted metadata fields in SQLite so prompts, replies,
      // and conversation titles never leave SQLite and historical rows are never
      // JSON.parse'd in JS.
      const rows = db.all(
        `WITH parsed AS MATERIALIZED (
           SELECT
             json_extract(record_json, '$.launchDirectory') AS launch_dir,
             json_extract(record_json, '$.updatedAt') AS updated_at_raw,
             json_extract(record_json, '$.lastTurn.state') AS turn_state,
             json_extract(record_json, '$.lastTurn.at') AS turn_at_raw,
             json_extract(record_json, '$.lease.claimStatus') AS lease_status
           FROM agent_session_records
           WHERE typeof(record_json) = 'text'
             AND json_valid(record_json) = 1
             AND json_type(record_json) = 'object'
         ),
         normalized AS (
           SELECT
             TRIM(launch_dir) AS launch_dir,
             ${updatedMsExpr} AS updated_at_ms,
             ${turnMsExpr} AS turn_at_ms,
             CASE
               WHEN typeof(turn_state) = 'text'
                 AND TRIM(turn_state) <> ''
                 AND LOWER(TRIM(turn_state)) <> 'settled'
               THEN 1 ELSE 0
             END AS has_active_turn,
             CASE
               WHEN typeof(lease_status) = 'text'
                 AND LOWER(TRIM(lease_status)) IN (${leasePlaceholders})
               THEN 1 ELSE 0
             END AS has_active_lease
           FROM parsed
           WHERE typeof(launch_dir) = 'text' AND TRIM(launch_dir) <> ''
         ),
         ranked AS (
           SELECT
             launch_dir,
             updated_at_ms,
             turn_at_ms,
             has_active_turn,
             has_active_lease,
             ${activityMsExpr} AS _activity_ms,
             ROW_NUMBER() OVER (
               PARTITION BY launch_dir
               ORDER BY ${activityMsExpr} DESC
             ) AS _rn
           FROM normalized
         )
         SELECT
           launch_dir,
           updated_at_ms,
           turn_at_ms,
           has_active_turn,
           has_active_lease
         FROM ranked
         WHERE _rn = 1 OR has_active_turn = 1 OR has_active_lease = 1
         ORDER BY (has_active_turn OR has_active_lease) DESC, _activity_ms DESC
         LIMIT ${MAX_QUERY_ROWS}`,
        ACTIVE_LEASE_STATUS_LIST,
      );

      for (const row of rows) {
        const launchDir = readTrimmedString(row.launch_dir);
        if (launchDir === null) {
          continue;
        }
        const slug = extractBotSlugFromLaunchDirectory(launchDir, normalizedBotsDirPrefix);
        if (slug === null) {
          continue;
        }
        sessions.push({
          slug,
          hasActiveTurn: row.has_active_turn === 1,
          hasActiveLease: row.has_active_lease === 1,
          turnAt: readNormalizedSqlTimestampMs(row.turn_at_ms),
          updatedAt: readNormalizedSqlTimestampMs(row.updated_at_ms),
        });
      }
    }
  }

  const journalActivityByBot = new Map<string, number>();
  const journalActivityBySlug = new Map<string, number>();
  readJournalTableActivity(
    db,
    "journal_chat_state",
    hasSessionLookup,
    normalizedBotsDirPrefix,
    journalActivityByBot,
    journalActivityBySlug,
  );
  readJournalTableActivity(
    db,
    "journal_provider_activity",
    hasSessionLookup,
    normalizedBotsDirPrefix,
    journalActivityByBot,
    journalActivityBySlug,
  );

  return {
    sessions,
    journalActivityByBot,
    journalActivityBySlug,
  };
}

function loadBotWorkSignals(db: SqliteReadHandle): readonly BotWorkSignal[] {
  if (!db.hasTable("bot_work")) {
    return [];
  }
  const columns = getTableColumns(db, "bot_work");
  if (!columns.has("bot_id")) {
    return [];
  }

  const activeClauses: string[] = [];
  if (columns.has("current")) {
    activeClauses.push("current IN (1, '1')");
  }
  if (columns.has("closed_at")) {
    activeClauses.push(sqlNullOrEmptyExpr("closed_at"));
  }
  const activeExpr = activeClauses.length > 0 ? activeClauses.join(" OR ") : "0 = 1";

  const createdMsExpr = columns.has("created_at") ? sqlTimestampMsExpr("created_at") : "NULL";
  const closedMsExpr = columns.has("closed_at") ? sqlTimestampMsExpr("closed_at") : "NULL";
  const updatedMsExpr = columns.has("updated_at") ? sqlTimestampMsExpr("updated_at") : "NULL";
  const activityMsExpr = sqlMaxTimestampExpr(["created_ms", "closed_ms", "updated_ms"]);

  const rows = db.all(
    `WITH normalized AS (
       SELECT
         TRIM(bot_id) AS bot_id,
         CASE WHEN ${activeExpr} THEN 1 ELSE 0 END AS is_active,
         ${createdMsExpr} AS created_ms,
         ${closedMsExpr} AS closed_ms,
         ${updatedMsExpr} AS updated_ms
       FROM bot_work
       WHERE typeof(bot_id) = 'text' AND TRIM(bot_id) <> ''
     ),
     ranked AS (
       SELECT
         bot_id,
         is_active,
         created_ms,
         closed_ms,
         updated_ms,
         ${activityMsExpr} AS _activity_ms,
         ROW_NUMBER() OVER (
           PARTITION BY bot_id
           ORDER BY ${activityMsExpr} DESC
         ) AS _rn
       FROM normalized
     )
     SELECT bot_id, is_active, created_ms, closed_ms, updated_ms
     FROM ranked
     WHERE is_active = 1 OR _rn = 1
     ORDER BY is_active DESC, _activity_ms DESC
     LIMIT ${MAX_QUERY_ROWS}`,
  );
  const signals: BotWorkSignal[] = [];

  for (const row of rows) {
    const botRef = readTrimmedString(row.bot_id);
    if (botRef === null) {
      continue;
    }
    signals.push({
      botRef,
      active: row.is_active === 1,
      createdAt: readNormalizedSqlTimestampMs(row.created_ms),
      closedAt: readNormalizedSqlTimestampMs(row.closed_ms),
      updatedAt: readNormalizedSqlTimestampMs(row.updated_ms),
    });
  }

  return signals;
}

function loadBotItemSignals(db: SqliteReadHandle): readonly BotItemSignal[] {
  if (!db.hasTable("items")) {
    return [];
  }
  const columns = getTableColumns(db, "items");
  if (!columns.has("owner_bot_id") || !columns.has("status")) {
    return [];
  }
  const tsColumns = selectAllowedColumns(columns, [
    "last_activity_at",
    "updated_at",
    "created_at",
  ]);
  const { selectSuffix, maxExpr: activityMsExpr } = buildMaxTimestampColumns(tsColumns);
  const waitingPlaceholders = sqlPlaceholders(WAITING_ITEM_STATUS_LIST.length);

  const rows = db.all(
    `WITH normalized AS (
       SELECT
         TRIM(owner_bot_id) AS owner_bot_id,
         LOWER(TRIM(status)) AS norm_status${selectSuffix}
       FROM items
       WHERE typeof(owner_bot_id) = 'text'
         AND TRIM(owner_bot_id) <> ''
         AND typeof(status) = 'text'
         AND TRIM(status) <> ''
     ),
     classified AS (
       SELECT
         owner_bot_id,
         norm_status,
         ${activityMsExpr} AS _activity_ms,
         CASE
           WHEN norm_status = 'working' THEN 2
           WHEN norm_status IN (${waitingPlaceholders}) THEN 1
           ELSE 0
         END AS _bucket
       FROM normalized
     ),
     ranked AS (
       SELECT
         owner_bot_id,
         norm_status,
         _activity_ms,
         _bucket,
         ROW_NUMBER() OVER (
           PARTITION BY owner_bot_id, _bucket
           ORDER BY _activity_ms DESC
         ) AS _rn
       FROM classified
     )
     SELECT owner_bot_id, norm_status AS status, _activity_ms AS last_activity_ms
     FROM ranked
     WHERE _rn = 1
     ORDER BY _bucket DESC, _activity_ms DESC
     LIMIT ${MAX_QUERY_ROWS}`,
    WAITING_ITEM_STATUS_LIST,
  );
  const signals: BotItemSignal[] = [];

  for (const row of rows) {
    const botRef = readTrimmedString(row.owner_bot_id);
    const status = readLowerString(row.status);
    if (botRef === null || status === null) {
      continue;
    }
    signals.push({
      botRef,
      status,
      lastActivityAt: readNormalizedSqlTimestampMs(row.last_activity_ms),
    });
  }

  return signals;
}

function loadOrchestrationSnapshot(db: SqliteReadHandle): OrchestrationSnapshot {
  const presences: WorkerPresenceSignal[] = [];
  const requests: BotRequestSignal[] = [];

  if (db.hasTable("worker_presence")) {
    const columns = getTableColumns(db, "worker_presence");
    const idColumn = WORKER_ID_COLUMNS.find((col) => columns.has(col));
    if (idColumn !== undefined && columns.has("presence")) {
      const tsColumns = selectAllowedColumns(columns, WORKER_TS_COLUMNS);
      const { selectSuffix, maxExpr: updatedMsExpr } = buildMaxTimestampColumns(tsColumns);

      const rows = db.all(
        `WITH normalized AS (
           SELECT
             TRIM(${idColumn}) AS bot_ref,
             LOWER(TRIM(presence)) AS presence${selectSuffix}
           FROM worker_presence
           WHERE typeof(${idColumn}) = 'text'
             AND TRIM(${idColumn}) <> ''
             AND typeof(presence) = 'text'
             AND LOWER(TRIM(presence)) IN ('working', 'resting', 'prompt', 'gone')
         )
         SELECT bot_ref, presence, ${updatedMsExpr} AS updated_ms
         FROM normalized
         ORDER BY updated_ms DESC
         LIMIT ${MAX_QUERY_ROWS}`,
      );
      for (const row of rows) {
        const botRef = readTrimmedString(row.bot_ref);
        const presence = parseWorkerPresence(row.presence);
        if (botRef === null || presence === null) {
          continue;
        }
        presences.push({
          botRef,
          presence,
          updatedAt: readNormalizedSqlTimestampMs(row.updated_ms),
        });
      }
    }
  }

  if (db.hasTable("bot_requests")) {
    const columns = getTableColumns(db, "bot_requests");
    if (columns.has("from_bot_id") && columns.has("to_bot_id")) {
      // Allowlisted columns ONLY: never select `purpose` or any text/body column.
      const hasStatus = columns.has("status");
      const hasState = columns.has("state");
      const closureCols = selectAllowedColumns(columns, [
        "closed_at",
        "completed_at",
        "resolved_at",
      ]);
      const tsColumns = selectAllowedColumns(columns, ["updated_at", "created_at"]);
      const hasLifecycleColumn = hasStatus || hasState || closureCols.length > 0;

      const whereClauses = [
        "typeof(from_bot_id) = 'text'",
        "TRIM(from_bot_id) <> ''",
        "typeof(to_bot_id) = 'text'",
        "TRIM(to_bot_id) <> ''",
        "TRIM(from_bot_id) <> TRIM(to_bot_id)",
      ];
      const params: string[] = [];

      if (hasLifecycleColumn) {
        for (const col of closureCols) {
          whereClauses.push(sqlNullOrEmptyExpr(col));
        }
        if (hasStatus || hasState) {
          const effectiveStatusExpr =
            hasStatus && hasState
              ? `COALESCE(${sqlNonEmptyLowerExpr("status")}, ${sqlNonEmptyLowerExpr("state")})`
              : hasStatus
                ? sqlNonEmptyLowerExpr("status")
                : sqlNonEmptyLowerExpr("state");
          whereClauses.push(
            `(${effectiveStatusExpr} IS NULL OR ${effectiveStatusExpr} NOT IN (${sqlPlaceholders(CLOSED_REQUEST_STATUS_LIST.length)}))`,
          );
          params.push(...CLOSED_REQUEST_STATUS_LIST);
        }
      }

      const { selectSuffix, maxExpr: reqTsExpr } = buildMaxTimestampColumns(tsColumns);

      const rows = db.all(
        `WITH active_rows AS (
           SELECT
             CASE WHEN TRIM(from_bot_id) < TRIM(to_bot_id)
               THEN TRIM(from_bot_id) ELSE TRIM(to_bot_id) END AS pair_a,
             CASE WHEN TRIM(from_bot_id) < TRIM(to_bot_id)
               THEN TRIM(to_bot_id) ELSE TRIM(from_bot_id) END AS pair_b${selectSuffix}
           FROM bot_requests
           WHERE ${whereClauses.join(" AND ")}
         ),
         normalized AS (
           SELECT pair_a, pair_b, ${reqTsExpr} AS ts_ms
           FROM active_rows
         )
         SELECT
           pair_a,
           pair_b,
           MAX(CASE WHEN ts_ms IS NULL THEN 1 ELSE 0 END) AS has_null_ts,
           MAX(ts_ms) AS latest_ts_ms
         FROM normalized
         GROUP BY pair_a, pair_b
         ORDER BY ${hasLifecycleColumn ? "latest_ts_ms DESC" : "has_null_ts DESC, latest_ts_ms DESC"}
         LIMIT ${MAX_QUERY_ROWS}`,
        params,
      );

      for (const row of rows) {
        const fromRef = readTrimmedString(row.pair_a);
        const toRef = readTrimmedString(row.pair_b);
        if (fromRef === null || toRef === null) {
          continue;
        }
        requests.push({
          fromRef,
          toRef,
          hasLifecycleColumn,
          timestampAt:
            !hasLifecycleColumn && row.has_null_ts === 1
              ? null
              : readNormalizedSqlTimestampMs(row.latest_ts_ms),
        });
      }
    }
  }

  return { presences, requests };
}

async function readOrcaBotManifests(botsDir: string): Promise<{
  readonly exists: boolean;
  readonly bots: readonly OrcaBotManifest[];
}> {
  let entries;
  try {
    entries = await readdir(botsDir, { withFileTypes: true });
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return { exists: false, bots: [] };
    }
    throw error;
  }

  const sortedSlugs = entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const bots: OrcaBotManifest[] = [];
  const seenIds = new Set<string>();

  for (const slug of sortedSlugs) {
    const manifestPath = join(botsDir, slug, "bot.json");
    let rawText: string;
    try {
      rawText = await readFile(manifestPath, "utf8");
    } catch {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) {
      continue;
    }

    const nativeId = readTrimmedString(parsed.id);
    if (nativeId === null || seenIds.has(nativeId)) {
      continue;
    }

    let name: string;
    if (parsed.name === undefined || parsed.name === null) {
      name = slug;
    } else {
      const parsedName = readTrimmedString(parsed.name);
      if (parsedName === null) {
        continue;
      }
      name = parsedName;
    }

    seenIds.add(nativeId);
    bots.push({ slug, nativeId, name });
  }

  return { exists: true, bots };
}

function createEmptySignalSummary(): BotSignalSummary {
  return {
    hasExplicitWork: false,
    workingSince: null,
    hasWaitingSignal: false,
    waitingSince: null,
    presence: null,
    presenceUpdatedAt: null,
    lastActivityAt: null,
    peerNativeIds: new Set(),
  };
}

function applyPresenceSignal(summary: BotSignalSummary, signal: WorkerPresenceSignal): void {
  summary.lastActivityAt = maxTimestamp(summary.lastActivityAt, signal.updatedAt);

  if (summary.presence === null) {
    summary.presence = signal.presence;
    summary.presenceUpdatedAt = signal.updatedAt;
    return;
  }

  const currentTs = summary.presenceUpdatedAt;
  const candidateTs = signal.updatedAt;
  if (candidateTs !== null && (currentTs === null || candidateTs > currentTs)) {
    summary.presence = signal.presence;
    summary.presenceUpdatedAt = candidateTs;
    return;
  }

  if (
    candidateTs === currentTs &&
    PRESENCE_PRIORITY[signal.presence] > PRESENCE_PRIORITY[summary.presence]
  ) {
    summary.presence = signal.presence;
  }
}

function computeOrcaBotState(
  summary: BotSignalSummary,
  now: number,
  workingWindowMs: number,
  offWindowMs: number,
): { readonly state: BotStateKind; readonly since: number | null } {
  const isPresenceWorking = summary.presence === "working";
  const isPresencePrompt = summary.presence === "prompt";
  const isPresenceResting = summary.presence === "resting";

  if (summary.hasExplicitWork || isPresenceWorking) {
    const workingSince = maxTimestamp(
      summary.workingSince,
      isPresenceWorking ? summary.presenceUpdatedAt : null,
    );
    return {
      state: "working",
      since: workingSince ?? summary.lastActivityAt,
    };
  }

  if (summary.hasWaitingSignal || isPresencePrompt) {
    const waitingSince = maxTimestamp(
      summary.waitingSince,
      isPresencePrompt ? summary.presenceUpdatedAt : null,
    );
    return {
      state: "waiting",
      since: waitingSince ?? summary.lastActivityAt,
    };
  }

  if (
    summary.lastActivityAt !== null &&
    now - summary.lastActivityAt <= workingWindowMs
  ) {
    return {
      state: "working",
      since: summary.lastActivityAt,
    };
  }

  if (
    (summary.lastActivityAt !== null && now - summary.lastActivityAt <= offWindowMs) ||
    isPresenceResting
  ) {
    return {
      state: "idle",
      since: summary.lastActivityAt ?? summary.presenceUpdatedAt,
    };
  }

  return {
    state: "off",
    since: summary.lastActivityAt,
  };
}

function buildBotSnapshots(params: {
  readonly providerId: string;
  readonly providerLabel: string;
  readonly manifests: readonly OrcaBotManifest[];
  readonly sessionDomain: SessionDomainSnapshot;
  readonly botWork: readonly BotWorkSignal[];
  readonly botItems: readonly BotItemSignal[];
  readonly orchestration: OrchestrationSnapshot;
  readonly now: number;
  readonly workingWindowMs: number;
  readonly offWindowMs: number;
}): ProviderBotSnapshot[] {
  const {
    providerId,
    providerLabel,
    manifests,
    sessionDomain,
    botWork,
    botItems,
    orchestration,
    now,
    workingWindowMs,
    offWindowMs,
  } = params;

  const botById = new Map<string, OrcaBotManifest>();
  const botBySlug = new Map<string, OrcaBotManifest>();
  const summaries = new Map<string, BotSignalSummary>();

  for (const manifest of manifests) {
    botById.set(manifest.nativeId, manifest);
    botBySlug.set(manifest.slug, manifest);
    summaries.set(manifest.nativeId, createEmptySignalSummary());
  }

  const resolveBotNativeId = (ref: string): string | null => {
    if (botById.has(ref)) {
      return ref;
    }
    return botBySlug.get(ref)?.nativeId ?? null;
  };

  const summaryForRef = (ref: string): BotSignalSummary | undefined => {
    const nativeId = resolveBotNativeId(ref);
    return nativeId !== null ? summaries.get(nativeId) : undefined;
  };

  for (const session of sessionDomain.sessions) {
    const summary = summaryForRef(session.slug);
    if (summary === undefined) {
      continue;
    }
    const sessionTs = maxTimestamp(session.turnAt, session.updatedAt);
    summary.lastActivityAt = maxTimestamp(summary.lastActivityAt, sessionTs);
    if (session.hasActiveTurn || session.hasActiveLease) {
      summary.hasExplicitWork = true;
      summary.workingSince = maxTimestamp(summary.workingSince, sessionTs);
    }
  }

  for (const [botRef, ts] of sessionDomain.journalActivityByBot) {
    const summary = summaryForRef(botRef);
    if (summary !== undefined) {
      summary.lastActivityAt = maxTimestamp(summary.lastActivityAt, ts);
    }
  }

  for (const [slug, ts] of sessionDomain.journalActivityBySlug) {
    const summary = summaryForRef(slug);
    if (summary !== undefined) {
      summary.lastActivityAt = maxTimestamp(summary.lastActivityAt, ts);
    }
  }

  for (const work of botWork) {
    const summary = summaryForRef(work.botRef);
    if (summary === undefined) {
      continue;
    }
    const workTs = maxTimestamp(maxTimestamp(work.createdAt, work.closedAt), work.updatedAt);
    summary.lastActivityAt = maxTimestamp(summary.lastActivityAt, workTs);
    if (work.active) {
      summary.hasExplicitWork = true;
      summary.workingSince = maxTimestamp(
        summary.workingSince,
        work.createdAt ?? work.updatedAt,
      );
    }
  }

  for (const item of botItems) {
    const summary = summaryForRef(item.botRef);
    if (summary === undefined) {
      continue;
    }
    summary.lastActivityAt = maxTimestamp(summary.lastActivityAt, item.lastActivityAt);
    if (item.status === "working") {
      summary.hasExplicitWork = true;
      summary.workingSince = maxTimestamp(summary.workingSince, item.lastActivityAt);
    } else if (WAITING_ITEM_STATUSES.has(item.status)) {
      summary.hasWaitingSignal = true;
      summary.waitingSince = maxTimestamp(summary.waitingSince, item.lastActivityAt);
    }
  }

  for (const presence of orchestration.presences) {
    const summary = summaryForRef(presence.botRef);
    if (summary !== undefined) {
      applyPresenceSignal(summary, presence);
    }
  }

  for (const request of orchestration.requests) {
    const isActiveRequest =
      request.hasLifecycleColumn ||
      request.timestampAt === null ||
      now - request.timestampAt <= workingWindowMs;
    if (!isActiveRequest) {
      continue;
    }
    const fromId = resolveBotNativeId(request.fromRef);
    const toId = resolveBotNativeId(request.toRef);
    if (fromId === null || toId === null || fromId === toId) {
      continue;
    }
    summaries.get(fromId)?.peerNativeIds.add(toId);
    summaries.get(toId)?.peerNativeIds.add(fromId);
  }

  return manifests.map((manifest) => {
    const summary = summaries.get(manifest.nativeId) ?? createEmptySignalSummary();
    const formattedId = formatProviderBotId(providerId, manifest.nativeId);
    const { state, since } = computeOrcaBotState(
      summary,
      now,
      workingWindowMs,
      offWindowMs,
    );

    const peers: BotPeer[] =
      state === "off"
        ? []
        : Array.from(summary.peerNativeIds)
            .map((peerNativeId) => {
              const peerBot = botById.get(peerNativeId);
              return {
                kind: "bot" as const,
                id: formatProviderBotId(providerId, peerNativeId),
                name: peerBot?.name ?? null,
              };
            })
            .sort((a, b) => a.id.localeCompare(b.id));

    return {
      id: formattedId,
      name: manifest.name,
      avatar: deriveOrcaAvatar(formattedId),
      state,
      since,
      lastActivityAt: summary.lastActivityAt,
      peers,
      activity: null,
      activitySince: null,
      rosterOnly: false,
      provider: providerId,
      providerLabel,
    };
  });
}

/**
 * Creates a strictly read-only `FeedProvider` for Orca local bot manifests
 * (`~/.orca/bots/<slug>/bot.json`) and SQLite databases under Orca's app support
 * directory. Never reads or exposes prompt, reply, conversation title, or
 * request purpose text.
 */
export function createOrcaProvider(options: OrcaProviderOptions = {}): FeedProvider {
  const id = options.id ?? DEFAULT_ORCA_PROVIDER_ID;
  const label = options.label ?? DEFAULT_PROVIDER_LABELS.orca;
  const botsDir = options.botsDir ?? defaultOrcaBotsDir();
  const appSupportDir =
    options.appSupportDir ?? options.dataDir ?? defaultOrcaAppSupportDir();
  const workingWindowMs = options.workingWindowMs ?? DEFAULT_WORKING_WINDOW_MS;
  const offWindowMs = options.offWindowMs ?? DEFAULT_OFF_WINDOW_MS;

  const resolvedBotsDir = resolve(botsDir);
  const normalizedBotsDirPrefix = resolvedBotsDir.endsWith(sep)
    ? resolvedBotsDir
    : `${resolvedBotsDir}${sep}`;

  const sessionDomainCache = createSqliteSnapshotCache<SessionDomainSnapshot>();
  const botWorkCache = createSqliteSnapshotCache<readonly BotWorkSignal[]>();
  const botItemsCache = createSqliteSnapshotCache<readonly BotItemSignal[]>();
  const orchestrationCache = createSqliteSnapshotCache<OrchestrationSnapshot>();

  return {
    id,
    type: "orca",
    label,
    async poll(now: number): Promise<ProviderPollResult> {
      try {
        const manifestResult = await readOrcaBotManifests(botsDir);
        const appSupportExists = existsSync(appSupportDir);

        if (!manifestResult.exists && !appSupportExists) {
          return {
            bots: [],
            rosterLoaded: false,
            health: {
              providerId: id,
              type: "orca",
              label,
              ok: false,
              stale: true,
              botCount: 0,
              lastUpdatedAt: null,
              error: "Orca data directories not found",
            },
          };
        }

        const sessionDomain = appSupportExists
          ? readCachedDbOrFallback(
              sessionDomainCache,
              join(appSupportDir, AGENT_SESSION_DB),
              (db) => loadSessionDomainSnapshot(db, normalizedBotsDirPrefix),
              EMPTY_SESSION_DOMAIN,
            )
          : EMPTY_SESSION_DOMAIN;

        const botWork = appSupportExists
          ? readCachedDbOrFallback(
              botWorkCache,
              join(appSupportDir, BOT_WORK_DB),
              loadBotWorkSignals,
              [],
            )
          : [];

        const botItems = appSupportExists
          ? readCachedDbOrFallback(
              botItemsCache,
              join(appSupportDir, BOT_ITEMS_DB),
              loadBotItemSignals,
              [],
            )
          : [];

        const orchestration = appSupportExists
          ? readCachedDbOrFallback(
              orchestrationCache,
              join(appSupportDir, ORCHESTRATION_DB),
              loadOrchestrationSnapshot,
              EMPTY_ORCHESTRATION,
            )
          : EMPTY_ORCHESTRATION;

        const bots = buildBotSnapshots({
          providerId: id,
          providerLabel: label,
          manifests: manifestResult.bots,
          sessionDomain,
          botWork,
          botItems,
          orchestration,
          now,
          workingWindowMs,
          offWindowMs,
        });

        return {
          bots,
          generatedAt: now,
          rosterLoaded: true,
          health: {
            providerId: id,
            type: "orca",
            label,
            ok: true,
            stale: false,
            botCount: bots.length,
            lastUpdatedAt: now,
          },
        };
      } catch (error) {
        return {
          bots: [],
          rosterLoaded: false,
          health: {
            providerId: id,
            type: "orca",
            label,
            ok: false,
            stale: true,
            botCount: 0,
            lastUpdatedAt: null,
            error: formatPollError(error),
          },
        };
      }
    },
  };
}
