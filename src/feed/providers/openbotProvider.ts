import { homedir } from "node:os";
import { join } from "node:path";
import { fnv1a32 } from "../../shared/hash.ts";
import { isRecord } from "../../shared/isRecord.ts";
import type { BotPeer, BotStateKind } from "../../state/model.ts";
import { DEFAULT_HEARTBEAT_MAX_AGE_MS } from "../heartbeat.ts";
import { readJsonObjectIfPresent } from "../persistence.ts";
import {
  DEFAULT_PROVIDER_LABELS,
  formatPollError,
  formatProviderBotId,
  type FeedProvider,
  type ProviderBotSnapshot,
  type ProviderPollResult,
} from "../provider.ts";
import {
  createSqliteSnapshotCache,
  readNormalizedSqlTimestampMs,
  readTimestampMs,
  sqlMaxTimestampExpr,
  sqlPlaceholders,
  sqlTimestampMsExpr,
  type SqliteReadHandle,
} from "../sqliteReader.ts";

const OPENBOT_PROVIDER_ID = "openbot";
const OPENBOT_DB_FILENAME = "openbot.db";
const RUN_MARKER_FILENAME = "openbot-run-marker-v1.json";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DEFAULT_WORKING_WINDOW_MS = 5 * MINUTE_MS;
const DEFAULT_OFF_AFTER_MS = 24 * HOUR_MS;
const MAX_QUERY_ROWS = 1000;
const MAX_THREADS_PER_AGENT = 20;
const MAX_SQL_IN_PARAMS = 400;

const HIDDEN_AGENT_IDS: ReadonlySet<string> = new Set([
  "openbot-workflow-builder",
]);

const ACTIVE_DELIVERY_STATUS_LIST = [
  "queued",
  "starting",
  "running",
] as const;

const ACTIVE_TURN_STATUS_LIST = [
  "queued",
  "pending",
  "starting",
  "started",
  "running",
  "in_progress",
  "active",
] as const;

const STOPPED_MARKER_STATES: ReadonlySet<string> = new Set([
  "stopped",
  "exited",
  "shutdown",
  "offline",
  "crashed",
  "dead",
  "error",
]);

const SLEEPING_MARKER_STATES: ReadonlySet<string> = new Set([
  "sleeping",
  "asleep",
  "paused",
]);

const AVATAR_SATURATION = 0.65;
const AVATAR_LIGHTNESS = 0.52;

type SafeOpenbotTable =
  | "projection_agents"
  | "projection_threads"
  | "projection_deliveries"
  | "agent_waits"
  | "projection_mailbox_messages"
  | "projection_turns";

interface OpenbotProviderOptions {
  readonly id?: string;
  readonly label?: string;
  readonly dataDir?: string;
  readonly workingWindowMs?: number;
  readonly offAfterMs?: number;
  readonly heartbeatMaxAgeMs?: number;
}

interface ParsedAgentRow {
  readonly agentId: string;
  readonly name: string;
  readonly threadId: string | null;
  readonly avatarHue: number | null;
  readonly updatedAtMs: number | null;
}

interface ThreadAgentInfo {
  hasActiveTurn: boolean;
  readonly activeTurnIds: Set<string>;
  latestUpdatedAtMs: number | null;
}

interface ActiveDeliveryInfo {
  latestTimestampMs: number | null;
}

interface OpenWaitInfo {
  earliestTimestampMs: number | null;
}

interface TurnThreadStats {
  latestActivityAtMs: number | null;
  latestTurnStartedAtMs: number | null;
  latestActiveTurnStartedAtMs: number | null;
}

interface MailboxPeerEdge {
  readonly agentA: string;
  readonly agentB: string;
  readonly latestCreatedAtMs: number;
}

interface OpenbotDbSnapshot {
  readonly agents: readonly ParsedAgentRow[];
  readonly threadInfoByAgent: ReadonlyMap<string, ThreadAgentInfo>;
  readonly threadIdsByAgent: ReadonlyMap<string, ReadonlySet<string>>;
  readonly activeDeliveryByAgent: ReadonlyMap<string, ActiveDeliveryInfo>;
  readonly openWaitByAgent: ReadonlyMap<string, OpenWaitInfo>;
  readonly turnStatsByThread: ReadonlyMap<string, TurnThreadStats>;
  readonly activeTurnStartedAtById: ReadonlyMap<string, number>;
  readonly mailboxEdges: readonly MailboxPeerEdge[];
}

type RunMarkerStatus =
  | { readonly kind: "absent" }
  | {
      readonly kind: "present";
      readonly state: string | null;
      readonly heartbeatAtMs: number | null;
      readonly sleeping: boolean;
    }
  | { readonly kind: "error"; readonly message: string };

interface MarkerHealthEvaluation {
  readonly ok: boolean;
  readonly stale: boolean;
  readonly appLiveAndAwake: boolean;
  readonly lastUpdatedAt: number | null;
  readonly error?: string;
}

function defaultOpenbotDataDir(): string {
  return join(homedir(), "Library", "Application Support", "OpenBot");
}

function assertNonNegativeFinite(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid OpenBot provider ${name}: expected non-negative finite number`);
  }
  return value;
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function maxTimestamp(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function sqlCoalesceTimestampExpr(
  columns: ReadonlySet<string>,
  candidates: readonly string[],
): string {
  const present = candidates
    .filter((col) => columns.has(col))
    .map((col) => sqlTimestampMsExpr(col));
  if (present.length === 0) {
    return "NULL";
  }
  if (present.length === 1) {
    return present[0] ?? "NULL";
  }
  return `COALESCE(${present.join(", ")})`;
}

function addThreadIdForAgent(
  threadIdsByAgent: Map<string, Set<string>>,
  agentId: string,
  threadId: string,
): void {
  let threadSet = threadIdsByAgent.get(agentId);
  if (threadSet === undefined) {
    threadSet = new Set<string>();
    threadIdsByAgent.set(agentId, threadSet);
  }
  threadSet.add(threadId);
}

function getTableColumns(
  db: SqliteReadHandle,
  table: SafeOpenbotTable,
): ReadonlySet<string> {
  const rows = db.all(`SELECT name FROM pragma_table_info('${table}')`);
  const columns = new Set<string>();
  for (const row of rows) {
    const colName = readNonEmptyString(row.name);
    if (colName !== null) {
      columns.add(colName);
    }
  }
  return columns;
}

function channelToHex(channel: number): string {
  const clamped = Math.max(0, Math.min(255, Math.round(channel * 255)));
  return clamped.toString(16).padStart(2, "0");
}

function hslToHex(hueDegrees: number, saturation: number, lightness: number): string {
  const h = ((hueDegrees % 360) + 360) % 360;
  const c = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = lightness - c / 2;

  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) {
    r = c;
    g = x;
  } else if (h < 120) {
    r = x;
    g = c;
  } else if (h < 180) {
    g = c;
    b = x;
  } else if (h < 240) {
    g = x;
    b = c;
  } else if (h < 300) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }

  return `#${channelToHex(r + m)}${channelToHex(g + m)}${channelToHex(b + m)}`;
}

function avatarColorForAgent(formattedBotId: string, avatarHue: number | null): string {
  const hue =
    avatarHue !== null && Number.isFinite(avatarHue)
      ? avatarHue
      : fnv1a32(formattedBotId) % 360;
  return hslToHex(hue, AVATAR_SATURATION, AVATAR_LIGHTNESS);
}

function parseSafeAgentJson(raw: unknown): {
  readonly id: string | null;
  readonly name: string | null;
  readonly title: string | null;
  readonly avatarHue: number | null;
  readonly updatedAtMs: number | null;
} {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return { id: null, name: null, title: null, avatarHue: null, updatedAtMs: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { id: null, name: null, title: null, avatarHue: null, updatedAtMs: null };
  }
  if (!isRecord(parsed)) {
    return { id: null, name: null, title: null, avatarHue: null, updatedAtMs: null };
  }
  const rawHue = parsed.avatarHue;
  const avatarHue =
    typeof rawHue === "number" && Number.isFinite(rawHue) ? rawHue : null;
  return {
    id: readNonEmptyString(parsed.id),
    name: readNonEmptyString(parsed.name),
    title: readNonEmptyString(parsed.title),
    avatarHue,
    updatedAtMs: readTimestampMs(parsed.updatedAt),
  };
}

function loadAgents(
  db: SqliteReadHandle,
  threadIdsByAgent: Map<string, Set<string>>,
): ParsedAgentRow[] {
  if (!db.hasTable("projection_agents")) {
    return [];
  }
  const columns = getTableColumns(db, "projection_agents");
  if (!columns.has("agent_id")) {
    return [];
  }

  const selectCols = ["agent_id"];
  if (columns.has("thread_id")) selectCols.push("thread_id");
  if (columns.has("updated_at")) selectCols.push("updated_at");
  if (columns.has("sort_order")) selectCols.push("sort_order");
  if (columns.has("agent_json")) selectCols.push("agent_json");

  const orderClause = columns.has("sort_order")
    ? "ORDER BY sort_order ASC, agent_id ASC"
    : "ORDER BY agent_id ASC";
  const rows = db.all(
    `SELECT ${selectCols.join(", ")} FROM projection_agents ${orderClause} LIMIT ${MAX_QUERY_ROWS}`,
  );

  const agents: ParsedAgentRow[] = [];
  const seenAgentIds = new Set<string>();

  for (const row of rows) {
    const parsedJson = parseSafeAgentJson(row.agent_json);
    const rowAgentId = readNonEmptyString(row.agent_id);
    const agentId = rowAgentId ?? parsedJson.id;
    if (agentId === null || seenAgentIds.has(agentId)) {
      continue;
    }
    if (
      HIDDEN_AGENT_IDS.has(agentId) ||
      (parsedJson.id !== null && HIDDEN_AGENT_IDS.has(parsedJson.id))
    ) {
      continue;
    }

    seenAgentIds.add(agentId);
    const threadId = readNonEmptyString(row.thread_id);
    if (threadId !== null) {
      addThreadIdForAgent(threadIdsByAgent, agentId, threadId);
    }

    agents.push({
      agentId,
      name: parsedJson.name ?? parsedJson.title ?? agentId,
      threadId,
      avatarHue: parsedJson.avatarHue,
      updatedAtMs: maxTimestamp(readTimestampMs(row.updated_at), parsedJson.updatedAtMs),
    });
  }

  return agents;
}

function loadThreads(
  db: SqliteReadHandle,
  threadIdsByAgent: Map<string, Set<string>>,
): {
  readonly threadInfoByAgent: Map<string, ThreadAgentInfo>;
  readonly allActiveTurnIds: Set<string>;
} {
  const threadInfoByAgent = new Map<string, ThreadAgentInfo>();
  const allActiveTurnIds = new Set<string>();
  if (!db.hasTable("projection_threads")) {
    return { threadInfoByAgent, allActiveTurnIds };
  }
  const columns = getTableColumns(db, "projection_threads");
  if (!columns.has("agent_id")) {
    return { threadInfoByAgent, allActiveTurnIds };
  }

  const selectCols = ["agent_id"];
  if (columns.has("active_turn_id")) selectCols.push("active_turn_id");
  if (columns.has("updated_at")) selectCols.push("updated_at");
  const threadIdCol = columns.has("thread_id")
    ? "thread_id"
    : columns.has("id")
      ? "id"
      : null;
  if (threadIdCol !== null) selectCols.push(threadIdCol);

  const selectList = selectCols.join(", ");
  const updatedMsExpr = columns.has("updated_at")
    ? sqlTimestampMsExpr("updated_at")
    : "NULL";
  const activeTurnFlagExpr = columns.has("active_turn_id")
    ? "CASE WHEN typeof(active_turn_id) = 'text' AND TRIM(active_turn_id) <> '' THEN 1 ELSE 0 END"
    : "0";

  const rows = db.all(`
    WITH normalized AS (
      SELECT
        ${selectList},
        ${updatedMsExpr} AS _updated_ms,
        ${activeTurnFlagExpr} AS _has_active_turn
      FROM projection_threads
      WHERE typeof(agent_id) = 'text' AND TRIM(agent_id) <> ''
    ),
    ranked AS (
      SELECT
        ${selectList},
        _updated_ms,
        _has_active_turn,
        ROW_NUMBER() OVER (
          PARTITION BY TRIM(agent_id)
          ORDER BY _has_active_turn DESC, _updated_ms DESC
        ) AS _rn
      FROM normalized
    )
    SELECT ${selectList}
    FROM ranked
    WHERE _has_active_turn = 1 OR _rn <= ${MAX_THREADS_PER_AGENT}
    ORDER BY _has_active_turn DESC, _updated_ms DESC
    LIMIT ${MAX_QUERY_ROWS}
  `);
  for (const row of rows) {
    const agentId = readNonEmptyString(row.agent_id);
    if (agentId === null || HIDDEN_AGENT_IDS.has(agentId)) {
      continue;
    }

    let info = threadInfoByAgent.get(agentId);
    if (info === undefined) {
      info = {
        hasActiveTurn: false,
        activeTurnIds: new Set<string>(),
        latestUpdatedAtMs: null,
      };
      threadInfoByAgent.set(agentId, info);
    }

    const activeTurnId = readNonEmptyString(row.active_turn_id);
    if (activeTurnId !== null) {
      info.hasActiveTurn = true;
      info.activeTurnIds.add(activeTurnId);
      allActiveTurnIds.add(activeTurnId);
    }
    info.latestUpdatedAtMs = maxTimestamp(
      info.latestUpdatedAtMs,
      readTimestampMs(row.updated_at),
    );

    if (threadIdCol !== null) {
      const threadId = readNonEmptyString(row[threadIdCol]);
      if (threadId !== null) {
        addThreadIdForAgent(threadIdsByAgent, agentId, threadId);
      }
    }
  }

  return { threadInfoByAgent, allActiveTurnIds };
}

function loadActiveDeliveries(
  db: SqliteReadHandle,
): Map<string, ActiveDeliveryInfo> {
  const activeDeliveryByAgent = new Map<string, ActiveDeliveryInfo>();
  if (!db.hasTable("projection_deliveries")) {
    return activeDeliveryByAgent;
  }
  const columns = getTableColumns(db, "projection_deliveries");
  if (!columns.has("recipient_agent_id") || !columns.has("status")) {
    return activeDeliveryByAgent;
  }

  const deliveryTsExpr = sqlCoalesceTimestampExpr(columns, [
    "started_at",
    "created_at",
    "updated_at",
  ]);
  const statusPlaceholders = sqlPlaceholders(ACTIVE_DELIVERY_STATUS_LIST.length);
  const rows = db.all(
    `SELECT
       TRIM(recipient_agent_id) AS agent_id,
       MAX(${deliveryTsExpr}) AS latest_ts_ms
     FROM projection_deliveries
     WHERE typeof(recipient_agent_id) = 'text'
       AND TRIM(recipient_agent_id) <> ''
       AND typeof(status) = 'text'
       AND LOWER(TRIM(status)) IN (${statusPlaceholders})
     GROUP BY TRIM(recipient_agent_id)
     ORDER BY latest_ts_ms DESC
     LIMIT ${MAX_QUERY_ROWS}`,
    ACTIVE_DELIVERY_STATUS_LIST,
  );
  for (const row of rows) {
    const agentId = readNonEmptyString(row.agent_id);
    if (agentId === null || HIDDEN_AGENT_IDS.has(agentId)) {
      continue;
    }
    activeDeliveryByAgent.set(agentId, {
      latestTimestampMs: readNormalizedSqlTimestampMs(row.latest_ts_ms),
    });
  }

  return activeDeliveryByAgent;
}

function loadOpenWaits(db: SqliteReadHandle): Map<string, OpenWaitInfo> {
  const openWaitByAgent = new Map<string, OpenWaitInfo>();
  if (!db.hasTable("agent_waits")) {
    return openWaitByAgent;
  }
  const columns = getTableColumns(db, "agent_waits");
  if (!columns.has("agent_id") || !columns.has("woken_at")) {
    return openWaitByAgent;
  }

  const waitTsExpr = sqlCoalesceTimestampExpr(columns, ["created_at", "updated_at"]);
  const rows = db.all(
    `SELECT
       TRIM(agent_id) AS agent_id,
       MIN(${waitTsExpr}) AS earliest_ts_ms
     FROM agent_waits
     WHERE typeof(agent_id) = 'text'
       AND TRIM(agent_id) <> ''
       AND (woken_at IS NULL OR (typeof(woken_at) = 'text' AND TRIM(woken_at) = ''))
     GROUP BY TRIM(agent_id)
     ORDER BY earliest_ts_ms ASC
     LIMIT ${MAX_QUERY_ROWS}`,
  );
  for (const row of rows) {
    const agentId = readNonEmptyString(row.agent_id);
    if (agentId === null || HIDDEN_AGENT_IDS.has(agentId)) {
      continue;
    }
    openWaitByAgent.set(agentId, {
      earliestTimestampMs: readNormalizedSqlTimestampMs(row.earliest_ts_ms),
    });
  }

  return openWaitByAgent;
}

function loadTurns(
  db: SqliteReadHandle,
  allActiveTurnIds: ReadonlySet<string>,
  knownThreadIds: ReadonlySet<string>,
): {
  readonly turnStatsByThread: Map<string, TurnThreadStats>;
  readonly activeTurnStartedAtById: Map<string, number>;
} {
  const turnStatsByThread = new Map<string, TurnThreadStats>();
  const activeTurnStartedAtById = new Map<string, number>();
  if (!db.hasTable("projection_turns")) {
    return { turnStatsByThread, activeTurnStartedAtById };
  }
  const columns = getTableColumns(db, "projection_turns");
  if (!columns.has("thread_id")) {
    return { turnStatsByThread, activeTurnStartedAtById };
  }

  const hasStartedAt = columns.has("started_at");
  const hasCompletedAt = columns.has("completed_at");
  const hasStatus = columns.has("status");
  const turnIdCol = columns.has("turn_id")
    ? "turn_id"
    : columns.has("id")
      ? "id"
      : null;

  if (turnIdCol !== null && hasStartedAt && allActiveTurnIds.size > 0) {
    const activeIds = Array.from(allActiveTurnIds);
    for (let offset = 0; offset < activeIds.length; offset += MAX_SQL_IN_PARAMS) {
      const chunk = activeIds.slice(offset, offset + MAX_SQL_IN_PARAMS);
      const rows = db.all(
        `SELECT ${turnIdCol} AS turn_id, started_at
         FROM projection_turns
         WHERE ${turnIdCol} IN (${sqlPlaceholders(chunk.length)})
         LIMIT ${MAX_QUERY_ROWS}`,
        chunk,
      );
      for (const row of rows) {
        const turnId = readNonEmptyString(row.turn_id);
        const startedAtMs = readTimestampMs(row.started_at);
        if (turnId !== null && startedAtMs !== null) {
          activeTurnStartedAtById.set(turnId, startedAtMs);
        }
      }
    }
  }

  if ((!hasStartedAt && !hasCompletedAt) || knownThreadIds.size === 0) {
    return { turnStatsByThread, activeTurnStartedAtById };
  }

  const startedMsExpr = hasStartedAt ? sqlTimestampMsExpr("started_at") : "NULL";
  const completedMsExpr = hasCompletedAt ? sqlTimestampMsExpr("completed_at") : "NULL";
  const activityMsExpr = sqlMaxTimestampExpr(["_started_ms", "_completed_ms"]);
  const activeCondition = hasStatus
    ? `_completed_ms IS NULL AND (typeof(status) <> 'text' OR TRIM(status) = '' OR LOWER(TRIM(status)) IN (${sqlPlaceholders(ACTIVE_TURN_STATUS_LIST.length)}))`
    : "_completed_ms IS NULL";

  const filterParams: string[] = [];
  let threadWhereClause = "typeof(thread_id) = 'text' AND TRIM(thread_id) <> ''";
  if (knownThreadIds.size <= MAX_SQL_IN_PARAMS) {
    const threadList = Array.from(knownThreadIds);
    threadWhereClause = `thread_id IN (${sqlPlaceholders(threadList.length)})`;
    filterParams.push(...threadList);
  }
  const params: string[] = hasStatus
    ? [...filterParams, ...ACTIVE_TURN_STATUS_LIST]
    : filterParams;

  const rows = db.all(
    `WITH normalized AS (
       SELECT
         thread_id,
         ${startedMsExpr} AS _started_ms,
         ${completedMsExpr} AS _completed_ms${hasStatus ? ", status" : ""}
       FROM projection_turns
       WHERE ${threadWhereClause}
     )
     SELECT
       TRIM(thread_id) AS thread_id,
       MAX(${activityMsExpr}) AS latest_activity_ms,
       MAX(_started_ms) AS latest_started_ms,
       MAX(CASE WHEN ${activeCondition} THEN _started_ms ELSE NULL END) AS latest_active_started_ms
     FROM normalized
     GROUP BY TRIM(thread_id)
     ORDER BY latest_activity_ms DESC
     LIMIT ${MAX_QUERY_ROWS}`,
    params,
  );
  for (const row of rows) {
    const threadId = readNonEmptyString(row.thread_id);
    if (threadId === null) {
      continue;
    }
    turnStatsByThread.set(threadId, {
      latestActivityAtMs: readNormalizedSqlTimestampMs(row.latest_activity_ms),
      latestTurnStartedAtMs: readNormalizedSqlTimestampMs(row.latest_started_ms),
      latestActiveTurnStartedAtMs: readNormalizedSqlTimestampMs(
        row.latest_active_started_ms,
      ),
    });
  }

  return { turnStatsByThread, activeTurnStartedAtById };
}

function loadMailboxEdges(
  db: SqliteReadHandle,
  knownAgentIds: ReadonlySet<string>,
): MailboxPeerEdge[] {
  if (knownAgentIds.size < 2 || !db.hasTable("projection_mailbox_messages")) {
    return [];
  }
  const columns = getTableColumns(db, "projection_mailbox_messages");
  if (
    !columns.has("sender_agent_id") ||
    !columns.has("recipient_agent_id") ||
    !columns.has("created_at")
  ) {
    return [];
  }

  const whereClauses = [
    "typeof(sender_agent_id) = 'text'",
    "typeof(recipient_agent_id) = 'text'",
    "TRIM(sender_agent_id) <> ''",
    "TRIM(recipient_agent_id) <> ''",
    "TRIM(sender_agent_id) <> TRIM(recipient_agent_id)",
    "created_at IS NOT NULL",
  ];
  const params: string[] = [];
  if (knownAgentIds.size <= MAX_SQL_IN_PARAMS) {
    const knownList = Array.from(knownAgentIds);
    const placeholders = sqlPlaceholders(knownList.length);
    whereClauses.push(
      `sender_agent_id IN (${placeholders})`,
      `recipient_agent_id IN (${placeholders})`,
    );
    params.push(...knownList, ...knownList);
  }

  // Safe metadata columns only — never read message body or content.
  const createdMsExpr = sqlTimestampMsExpr("created_at");
  const rows = db.all(
    `WITH edges AS (
       SELECT
         CASE WHEN TRIM(sender_agent_id) < TRIM(recipient_agent_id)
           THEN TRIM(sender_agent_id) ELSE TRIM(recipient_agent_id) END AS agent_a,
         CASE WHEN TRIM(sender_agent_id) < TRIM(recipient_agent_id)
           THEN TRIM(recipient_agent_id) ELSE TRIM(sender_agent_id) END AS agent_b,
         ${createdMsExpr} AS created_at_ms
       FROM projection_mailbox_messages
       WHERE ${whereClauses.join(" AND ")}
     )
     SELECT
       agent_a,
       agent_b,
       MAX(created_at_ms) AS latest_created_at_ms
     FROM edges
     WHERE created_at_ms IS NOT NULL
     GROUP BY agent_a, agent_b
     ORDER BY latest_created_at_ms DESC
     LIMIT ${MAX_QUERY_ROWS}`,
    params,
  );

  const mailboxEdges: MailboxPeerEdge[] = [];
  for (const row of rows) {
    const agentA = readNonEmptyString(row.agent_a);
    const agentB = readNonEmptyString(row.agent_b);
    const latestCreatedAtMs = readNormalizedSqlTimestampMs(row.latest_created_at_ms);
    if (
      agentA === null ||
      agentB === null ||
      latestCreatedAtMs === null ||
      agentA === agentB ||
      HIDDEN_AGENT_IDS.has(agentA) ||
      HIDDEN_AGENT_IDS.has(agentB) ||
      !knownAgentIds.has(agentA) ||
      !knownAgentIds.has(agentB)
    ) {
      continue;
    }
    mailboxEdges.push({ agentA, agentB, latestCreatedAtMs });
  }

  return mailboxEdges;
}

function loadOpenbotDbSnapshot(db: SqliteReadHandle): OpenbotDbSnapshot {
  const threadIdsByAgent = new Map<string, Set<string>>();
  const agents = loadAgents(db, threadIdsByAgent);
  const knownAgentIds = new Set<string>(agents.map((agent) => agent.agentId));
  const { threadInfoByAgent, allActiveTurnIds } = loadThreads(db, threadIdsByAgent);
  const knownThreadIds = new Set<string>();
  for (const threadSet of threadIdsByAgent.values()) {
    for (const threadId of threadSet) {
      knownThreadIds.add(threadId);
    }
  }
  const activeDeliveryByAgent = loadActiveDeliveries(db);
  const openWaitByAgent = loadOpenWaits(db);
  const { turnStatsByThread, activeTurnStartedAtById } = loadTurns(
    db,
    allActiveTurnIds,
    knownThreadIds,
  );
  const mailboxEdges = loadMailboxEdges(db, knownAgentIds);

  return {
    agents,
    threadInfoByAgent,
    threadIdsByAgent,
    activeDeliveryByAgent,
    openWaitByAgent,
    turnStatsByThread,
    activeTurnStartedAtById,
    mailboxEdges,
  };
}

async function readRunMarker(dataDir: string): Promise<RunMarkerStatus> {
  const markerPath = join(dataDir, RUN_MARKER_FILENAME);
  try {
    const raw = await readJsonObjectIfPresent(markerPath, "OpenBot run marker");
    if (raw === null) {
      return { kind: "absent" };
    }
    const state = readNonEmptyString(raw.state)?.toLowerCase() ?? null;
    const heartbeatAtMs = readTimestampMs(raw.heartbeatAt);
    const sleeping = raw.sleeping === true || (state !== null && SLEEPING_MARKER_STATES.has(state));
    return {
      kind: "present",
      state,
      heartbeatAtMs,
      sleeping,
    };
  } catch (error) {
    return {
      kind: "error",
      message: formatPollError(error),
    };
  }
}

function formatStaleHeartbeatError(ageMs: number, maxAgeMs: number): string {
  const ageSeconds = Math.floor(ageMs / 1000);
  const maxSeconds = Math.floor(maxAgeMs / 1000);
  const ageLabel = ageSeconds > maxSeconds ? `${ageSeconds}s` : `>${maxSeconds}s`;
  return `OpenBot heartbeat stale (${ageLabel} old)`;
}

function evaluateRunMarker(
  marker: RunMarkerStatus,
  now: number,
  heartbeatMaxAgeMs: number,
): MarkerHealthEvaluation {
  if (marker.kind === "absent") {
    return {
      ok: true,
      stale: false,
      appLiveAndAwake: false,
      lastUpdatedAt: now,
    };
  }
  if (marker.kind === "error") {
    return {
      ok: false,
      stale: true,
      appLiveAndAwake: false,
      lastUpdatedAt: null,
      error: marker.message,
    };
  }

  if (marker.state !== null && STOPPED_MARKER_STATES.has(marker.state)) {
    return {
      ok: false,
      stale: true,
      appLiveAndAwake: false,
      lastUpdatedAt: marker.heartbeatAtMs,
      error: `OpenBot is not running (state: ${marker.state})`,
    };
  }

  if (marker.heartbeatAtMs !== null) {
    const ageMs = now - marker.heartbeatAtMs;
    if (ageMs > heartbeatMaxAgeMs) {
      return {
        ok: false,
        stale: true,
        appLiveAndAwake: false,
        lastUpdatedAt: marker.heartbeatAtMs,
        error: formatStaleHeartbeatError(ageMs, heartbeatMaxAgeMs),
      };
    }
    return {
      ok: true,
      stale: false,
      appLiveAndAwake: !marker.sleeping,
      lastUpdatedAt: now,
    };
  }

  return {
    ok: true,
    stale: false,
    appLiveAndAwake: false,
    lastUpdatedAt: now,
  };
}

function computeOpenbotBots(params: {
  readonly providerId: string;
  readonly providerLabel: string;
  readonly snapshot: OpenbotDbSnapshot;
  readonly appLiveAndAwake: boolean;
  readonly now: number;
  readonly workingWindowMs: number;
  readonly offAfterMs: number;
}): ProviderBotSnapshot[] {
  const {
    providerId,
    providerLabel,
    snapshot,
    appLiveAndAwake,
    now,
    workingWindowMs,
    offAfterMs,
  } = params;

  const agentNameById = new Map<string, string>();
  for (const agent of snapshot.agents) {
    agentNameById.set(agent.agentId, agent.name);
  }

  const recentPeersByAgent = new Map<string, Map<string, number>>();
  const latestMailboxTsByAgent = new Map<string, number>();

  const recordPeerEdge = (
    agentId: string,
    peerId: string,
    createdAtMs: number,
  ): void => {
    latestMailboxTsByAgent.set(
      agentId,
      maxTimestamp(latestMailboxTsByAgent.get(agentId) ?? null, createdAtMs) ?? createdAtMs,
    );
    if (now - createdAtMs <= workingWindowMs) {
      let peerMap = recentPeersByAgent.get(agentId);
      if (peerMap === undefined) {
        peerMap = new Map<string, number>();
        recentPeersByAgent.set(agentId, peerMap);
      }
      const existing = peerMap.get(peerId);
      if (existing === undefined || createdAtMs > existing) {
        peerMap.set(peerId, createdAtMs);
      }
    }
  };

  for (const edge of snapshot.mailboxEdges) {
    recordPeerEdge(edge.agentA, edge.agentB, edge.latestCreatedAtMs);
    recordPeerEdge(edge.agentB, edge.agentA, edge.latestCreatedAtMs);
  }

  return snapshot.agents.map((agent) => {
    const formattedId = formatProviderBotId(providerId, agent.agentId);
    const threadInfo = snapshot.threadInfoByAgent.get(agent.agentId);
    const activeDelivery = snapshot.activeDeliveryByAgent.get(agent.agentId);
    const openWait = snapshot.openWaitByAgent.get(agent.agentId);
    const agentThreadIds = snapshot.threadIdsByAgent.get(agent.agentId);

    let turnActivityAtMs: number | null = null;
    let latestTurnStartedAtMs: number | null = null;
    let matchedActiveTurnStartedAtMs: number | null = null;
    let fallbackActiveTurnStartedAtMs: number | null = null;

    if (threadInfo !== undefined) {
      for (const turnId of threadInfo.activeTurnIds) {
        const matchedStart = snapshot.activeTurnStartedAtById.get(turnId);
        if (matchedStart !== undefined) {
          matchedActiveTurnStartedAtMs = maxTimestamp(
            matchedActiveTurnStartedAtMs,
            matchedStart,
          );
        }
      }
    }

    if (agentThreadIds !== undefined) {
      for (const threadId of agentThreadIds) {
        const stats = snapshot.turnStatsByThread.get(threadId);
        if (stats === undefined) {
          continue;
        }
        turnActivityAtMs = maxTimestamp(turnActivityAtMs, stats.latestActivityAtMs);
        latestTurnStartedAtMs = maxTimestamp(
          latestTurnStartedAtMs,
          stats.latestTurnStartedAtMs,
        );
        fallbackActiveTurnStartedAtMs = maxTimestamp(
          fallbackActiveTurnStartedAtMs,
          stats.latestActiveTurnStartedAtMs,
        );
      }
    }

    const activeTurnStartedAtMs =
      matchedActiveTurnStartedAtMs ?? fallbackActiveTurnStartedAtMs;

    let lastActivityAt: number | null = agent.updatedAtMs;
    lastActivityAt = maxTimestamp(lastActivityAt, threadInfo?.latestUpdatedAtMs ?? null);
    lastActivityAt = maxTimestamp(lastActivityAt, turnActivityAtMs);
    lastActivityAt = maxTimestamp(
      lastActivityAt,
      latestMailboxTsByAgent.get(agent.agentId) ?? null,
    );
    lastActivityAt = maxTimestamp(lastActivityAt, activeDelivery?.latestTimestampMs ?? null);

    const peerMap = recentPeersByAgent.get(agent.agentId);
    let newestPeerTs: number | null = null;
    const recentPeers: BotPeer[] = [];
    if (peerMap !== undefined) {
      for (const [peerAgentId, peerTs] of peerMap.entries()) {
        newestPeerTs = maxTimestamp(newestPeerTs, peerTs);
        recentPeers.push({
          kind: "bot",
          id: formatProviderBotId(providerId, peerAgentId),
          name: agentNameById.get(peerAgentId) ?? null,
        });
      }
      recentPeers.sort((a, b) => a.id.localeCompare(b.id));
    }

    const isWorking =
      (threadInfo?.hasActiveTurn ?? false) || activeDelivery !== undefined;
    const isWaiting = !isWorking && openWait !== undefined;

    let state: BotStateKind;
    let since: number | null;
    let peers: readonly BotPeer[];

    if (isWorking) {
      if (recentPeers.length > 0) {
        state = "collaborating";
        since =
          activeTurnStartedAtMs ??
          activeDelivery?.latestTimestampMs ??
          newestPeerTs ??
          latestTurnStartedAtMs ??
          lastActivityAt;
        peers = recentPeers;
      } else {
        state = "working";
        since =
          activeTurnStartedAtMs ??
          activeDelivery?.latestTimestampMs ??
          latestTurnStartedAtMs ??
          lastActivityAt;
        peers = [];
      }
    } else if (isWaiting) {
      state = "waiting";
      since = openWait.earliestTimestampMs ?? lastActivityAt;
      peers = recentPeers;
    } else if (
      (lastActivityAt !== null && now - lastActivityAt <= offAfterMs) ||
      (lastActivityAt === null && appLiveAndAwake)
    ) {
      state = "idle";
      since = lastActivityAt;
      peers = recentPeers;
    } else {
      state = "off";
      since = lastActivityAt;
      peers = [];
    }

    return {
      id: formattedId,
      name: agent.name,
      avatar: {
        color: avatarColorForAgent(formattedId, agent.avatarHue),
        shape: null,
        version: null,
        photoKey: null,
      },
      state,
      since,
      lastActivityAt,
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
 * Creates a strictly read-only `FeedProvider` for the local OpenBot SQLite
 * database (`openbot.db`) and optional run marker (`openbot-run-marker-v1.json`).
 * Reads only safe metadata columns (never message bodies or prompts), hides
 * the built-in `openbot-workflow-builder` agent, and prefixes bot IDs via
 * `formatProviderBotId`.
 */
export function createOpenbotProvider(
  options: OpenbotProviderOptions = {},
): FeedProvider {
  const id = options.id ?? OPENBOT_PROVIDER_ID;
  const label = options.label ?? DEFAULT_PROVIDER_LABELS.openbot;
  const dataDir = options.dataDir ?? defaultOpenbotDataDir();
  const workingWindowMs = assertNonNegativeFinite(
    options.workingWindowMs ?? DEFAULT_WORKING_WINDOW_MS,
    "workingWindowMs",
  );
  const offAfterMs = assertNonNegativeFinite(
    options.offAfterMs ?? DEFAULT_OFF_AFTER_MS,
    "offAfterMs",
  );
  const heartbeatMaxAgeMs = assertNonNegativeFinite(
    options.heartbeatMaxAgeMs ?? DEFAULT_HEARTBEAT_MAX_AGE_MS,
    "heartbeatMaxAgeMs",
  );

  const dbPath = join(dataDir, OPENBOT_DB_FILENAME);
  const snapshotCache = createSqliteSnapshotCache<OpenbotDbSnapshot>();

  const buildUnhealthyResult = (error: string): ProviderPollResult => ({
    bots: [],
    rosterLoaded: false,
    health: {
      providerId: id,
      type: "openbot",
      label,
      ok: false,
      stale: true,
      botCount: 0,
      lastUpdatedAt: null,
      error,
    },
  });

  return {
    id,
    type: "openbot",
    label,
    async poll(now: number): Promise<ProviderPollResult> {
      let snapshot: OpenbotDbSnapshot | null;
      try {
        snapshot = snapshotCache.read(dbPath, loadOpenbotDbSnapshot);
      } catch (error) {
        return buildUnhealthyResult(formatPollError(error));
      }

      if (snapshot === null) {
        return buildUnhealthyResult(`OpenBot database not found at ${dbPath}`);
      }

      const marker = await readRunMarker(dataDir);
      const markerHealth = evaluateRunMarker(marker, now, heartbeatMaxAgeMs);

      const bots = computeOpenbotBots({
        providerId: id,
        providerLabel: label,
        snapshot,
        appLiveAndAwake: markerHealth.appLiveAndAwake,
        now,
        workingWindowMs,
        offAfterMs,
      });

      return {
        bots,
        rosterLoaded: true,
        ...(markerHealth.lastUpdatedAt !== null
          ? { generatedAt: markerHealth.lastUpdatedAt }
          : {}),
        health: {
          providerId: id,
          type: "openbot",
          label,
          ok: markerHealth.ok,
          stale: markerHealth.stale,
          botCount: bots.length,
          lastUpdatedAt: markerHealth.lastUpdatedAt,
          ...(markerHealth.error !== undefined ? { error: markerHealth.error } : {}),
        },
      };
    },
  };
}
