import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BotStateKind } from "../../state/model.ts";
import { readJsonObjectIfPresent } from "../persistence.ts";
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
  readTimestampMs,
  type SqliteReadHandle,
} from "../sqliteReader.ts";

const HERMES_PROVIDER_ID = "hermes";
const DEFAULT_PROFILE = "default";
const DEFAULT_HERMES_DATA_DIR = join(homedir(), ".hermes");
const GATEWAY_STATE_FILENAME = "gateway_state.json";
const STATE_DB_FILENAME = "state.db";
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DEFAULT_STALE_AFTER_MS = 5 * MINUTE_MS;
const DEFAULT_OFF_AFTER_MS = 24 * HOUR_MS;

const EMPTY_AVATAR: ProviderBotAvatar = {
  color: null,
  shape: null,
  version: null,
  photoKey: null,
};

const ACTIVE_WORKER_STATUS_LIST = ["running", "working", "in_progress"] as const;
const MAX_QUERY_ROWS = 500;
const MAX_SESSION_ROWS = 1000;

const INACTIVE_LEASE_STATUSES: ReadonlySet<string> = new Set([
  "released",
  "expired",
  "completed",
  "done",
  "failed",
  "cancelled",
  "canceled",
  "stopped",
  "closed",
  "inactive",
]);

const SAFE_HEARTBEAT_COLUMNS = ["pid", "last_heartbeat", "profile"] as const;
const SAFE_SESSION_COLUMNS = [
  "id",
  "profile_name",
  "started_at",
  "ended_at",
  "last_activity_at",
  "archived",
] as const;
const SAFE_LEASE_COLUMNS = [
  "session_id",
  "profile",
  "profile_name",
  "started_at",
  "acquired_at",
  "leased_at",
  "created_at",
  "updated_at",
  "heartbeat_at",
  "expires_at",
  "lease_expires_at",
  "released_at",
  "ended_at",
  "status",
  "state",
] as const;
const SAFE_WORKER_COLUMNS = [
  "status",
  "session_id",
  "profile",
  "profile_name",
  "started_at",
  "created_at",
  "updated_at",
] as const;

interface HermesProviderOptions {
  readonly id?: string;
  readonly label?: string;
  readonly dataDir?: string;
  readonly staleAfterMs?: number;
  readonly activeSessionWindowMs?: number;
  readonly offAfterMs?: number;
}

interface ParsedGatewayState {
  readonly running: boolean;
  readonly working: boolean;
}

interface HermesHeartbeatRow {
  readonly profile: string;
  readonly lastHeartbeatMs: number | null;
}

interface HermesSessionRow {
  readonly id: string | null;
  readonly profile: string;
  readonly startedAtMs: number | null;
  readonly endedAtMs: number | null;
  readonly isEnded: boolean;
  readonly lastActivityAtMs: number | null;
  readonly isArchived: boolean;
}

interface HermesTurnLeaseRow {
  readonly sessionId: string | null;
  readonly profile: string | null;
  readonly startedAtMs: number | null;
  readonly expiresAtMs: number | null;
  readonly isReleased: boolean;
  readonly isInactiveStatus: boolean;
}

interface HermesWorkerExecutionRow {
  readonly sessionId: string | null;
  readonly profile: string | null;
  readonly startedAtMs: number | null;
}

interface HermesDbSnapshot {
  readonly discoveredProfiles: readonly string[];
  readonly heartbeats: readonly HermesHeartbeatRow[];
  readonly sessions: readonly HermesSessionRow[];
  readonly turnLeases: readonly HermesTurnLeaseRow[];
  readonly workerExecutions: readonly HermesWorkerExecutionRow[];
}

interface ProfileSignals {
  working: boolean;
  workingSince: number | null;
  gatewayRunning: boolean;
  freshHeartbeatAt: number | null;
  lastActivityAt: number | null;
}

function assertNonNegativeFinite(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid ${name}: expected non-negative finite number`);
  }
  return value;
}

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isTruthyFlag(value: unknown): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) && value !== 0;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return normalized === "1" || normalized === "true" || normalized === "yes";
  }
  return false;
}

function isPresentValue(value: unknown): boolean {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  return true;
}

function hasNonEmptyCollection(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === "object" && value !== null) {
    return Object.keys(value).length > 0;
  }
  return false;
}

function hasActiveAgents(value: unknown): boolean {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0;
  }
  return hasNonEmptyCollection(value);
}

function hasActiveWork(value: unknown): boolean {
  if (value === null || value === undefined || value === false) {
    return false;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0;
  }
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  return hasNonEmptyCollection(value);
}

function parseGatewayState(raw: Record<string, unknown>): ParsedGatewayState {
  const gatewayState = normalizeNonEmptyString(raw.gateway_state)?.toLowerCase() ?? null;
  const running = gatewayState === "running";
  const working = hasActiveAgents(raw.active_agents) || hasActiveWork(raw.active_work);
  return { running, working };
}

function getTableColumns(db: SqliteReadHandle, tableName: string): ReadonlySet<string> {
  if (!db.hasTable(tableName)) {
    return new Set();
  }
  const rows = db.all("SELECT name FROM pragma_table_info(?)", [tableName]);
  const columns = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === "string") {
      columns.add(row.name.toLowerCase());
    }
  }
  return columns;
}

function pickSafeColumns(
  availableColumns: ReadonlySet<string>,
  allowlist: readonly string[],
): string[] {
  return allowlist.filter((col) => availableColumns.has(col));
}

function readHeartbeats(
  db: SqliteReadHandle,
  discoveredProfiles: Set<string>,
): HermesHeartbeatRow[] {
  const available = getTableColumns(db, "gateway_heartbeats");
  const selected = pickSafeColumns(available, SAFE_HEARTBEAT_COLUMNS);
  if (selected.length === 0) {
    return [];
  }

  const rows = db.all(
    `SELECT ${selected.join(", ")} FROM gateway_heartbeats LIMIT ${MAX_QUERY_ROWS}`,
  );
  const heartbeats: HermesHeartbeatRow[] = [];
  for (const row of rows) {
    const rawProfile = normalizeNonEmptyString(row.profile);
    if (rawProfile !== null) {
      discoveredProfiles.add(rawProfile);
    }
    heartbeats.push({
      profile: rawProfile ?? DEFAULT_PROFILE,
      lastHeartbeatMs: readTimestampMs(row.last_heartbeat),
    });
  }
  return heartbeats;
}

function readSessions(
  db: SqliteReadHandle,
  discoveredProfiles: Set<string>,
): HermesSessionRow[] {
  const available = getTableColumns(db, "sessions");
  const selected = pickSafeColumns(available, SAFE_SESSION_COLUMNS);
  if (selected.length === 0) {
    return [];
  }

  const selectList = selected.join(", ");
  const activityOrderCols = pickSafeColumns(available, [
    "last_activity_at",
    "ended_at",
    "started_at",
  ]);
  const orderExpr =
    activityOrderCols.length === 1
      ? activityOrderCols[0]
      : `COALESCE(${activityOrderCols.join(", ")})`;
  const sql =
    available.has("profile_name") && activityOrderCols.length > 0
      ? `WITH ranked AS (
           SELECT ${selectList},
             ROW_NUMBER() OVER (
               PARTITION BY COALESCE(NULLIF(TRIM(profile_name), ''), '${DEFAULT_PROFILE}')
               ORDER BY ${orderExpr} DESC
             ) AS _rn
           FROM sessions
         )
         SELECT ${selectList} FROM ranked
         WHERE _rn = 1${available.has("ended_at") ? " OR ended_at IS NULL" : ""}
         LIMIT ${MAX_SESSION_ROWS}`
      : `SELECT ${selectList} FROM sessions LIMIT ${MAX_SESSION_ROWS}`;

  const rows = db.all(sql);
  const sessions: HermesSessionRow[] = [];
  for (const row of rows) {
    const rawProfile = normalizeNonEmptyString(row.profile_name);
    if (rawProfile !== null) {
      discoveredProfiles.add(rawProfile);
    }
    sessions.push({
      id: normalizeNonEmptyString(row.id),
      profile: rawProfile ?? DEFAULT_PROFILE,
      startedAtMs: readTimestampMs(row.started_at),
      endedAtMs: readTimestampMs(row.ended_at),
      isEnded: isPresentValue(row.ended_at),
      lastActivityAtMs: readTimestampMs(row.last_activity_at),
      isArchived: isTruthyFlag(row.archived),
    });
  }
  return sessions;
}

function readTurnLeases(db: SqliteReadHandle): HermesTurnLeaseRow[] {
  const available = getTableColumns(db, "session_turn_leases");
  if (available.size === 0) {
    return [];
  }
  const selected = pickSafeColumns(available, SAFE_LEASE_COLUMNS);
  if (selected.length === 0) {
    const countRow = db.get("SELECT COUNT(*) AS active_count FROM session_turn_leases");
    const count = typeof countRow?.active_count === "number" ? countRow.active_count : 0;
    return count > 0
      ? [
          {
            sessionId: null,
            profile: null,
            startedAtMs: null,
            expiresAtMs: null,
            isReleased: false,
            isInactiveStatus: false,
          },
        ]
      : [];
  }

  const rows = db.all(
    `SELECT ${selected.join(", ")} FROM session_turn_leases LIMIT ${MAX_QUERY_ROWS}`,
  );
  const leases: HermesTurnLeaseRow[] = [];
  for (const row of rows) {
    const statusText = (
      normalizeNonEmptyString(row.status) ?? normalizeNonEmptyString(row.state)
    )?.toLowerCase();
    const startedAtMs =
      readTimestampMs(row.started_at) ??
      readTimestampMs(row.acquired_at) ??
      readTimestampMs(row.leased_at) ??
      readTimestampMs(row.created_at) ??
      readTimestampMs(row.updated_at) ??
      readTimestampMs(row.heartbeat_at);
    const expiresAtMs =
      readTimestampMs(row.expires_at) ?? readTimestampMs(row.lease_expires_at);
    leases.push({
      sessionId: normalizeNonEmptyString(row.session_id),
      profile:
        normalizeNonEmptyString(row.profile) ?? normalizeNonEmptyString(row.profile_name),
      startedAtMs,
      expiresAtMs,
      isReleased: isPresentValue(row.released_at) || isPresentValue(row.ended_at),
      isInactiveStatus:
        statusText !== undefined && INACTIVE_LEASE_STATUSES.has(statusText),
    });
  }
  return leases;
}

function readWorkerExecutions(db: SqliteReadHandle): HermesWorkerExecutionRow[] {
  const available = getTableColumns(db, "worker_executions");
  if (!available.has("status")) {
    return [];
  }
  const selected = pickSafeColumns(available, SAFE_WORKER_COLUMNS);
  const placeholders = ACTIVE_WORKER_STATUS_LIST.map(() => "?").join(", ");
  const rows = db.all(
    `SELECT ${selected.join(", ")} FROM worker_executions WHERE LOWER(TRIM(status)) IN (${placeholders}) LIMIT ${MAX_QUERY_ROWS}`,
    ACTIVE_WORKER_STATUS_LIST,
  );
  const executions: HermesWorkerExecutionRow[] = [];
  for (const row of rows) {
    executions.push({
      sessionId: normalizeNonEmptyString(row.session_id),
      profile:
        normalizeNonEmptyString(row.profile) ?? normalizeNonEmptyString(row.profile_name),
      startedAtMs:
        readTimestampMs(row.started_at) ??
        readTimestampMs(row.created_at) ??
        readTimestampMs(row.updated_at),
    });
  }
  return executions;
}

function loadHermesDbSnapshot(db: SqliteReadHandle): HermesDbSnapshot {
  const discoveredProfiles = new Set<string>();
  const heartbeats = readHeartbeats(db, discoveredProfiles);
  const sessions = readSessions(db, discoveredProfiles);
  const turnLeases = readTurnLeases(db);
  const workerExecutions = readWorkerExecutions(db);

  return {
    discoveredProfiles: Array.from(discoveredProfiles),
    heartbeats,
    sessions,
    turnLeases,
    workerExecutions,
  };
}

function combineTimestamp(
  current: number | null,
  candidate: number | null,
  prefer: "earliest" | "latest",
): number | null {
  if (candidate === null) return current;
  if (current === null) return candidate;
  return prefer === "latest"
    ? Math.max(current, candidate)
    : Math.min(current, candidate);
}

function sortProfiles(profiles: Iterable<string>): string[] {
  return Array.from(new Set(profiles)).sort((a, b) => {
    if (a === DEFAULT_PROFILE && b !== DEFAULT_PROFILE) return -1;
    if (b === DEFAULT_PROFILE && a !== DEFAULT_PROFILE) return 1;
    return a.localeCompare(b);
  });
}

function formatBotDisplayName(label: string, profile: string): string {
  return profile === DEFAULT_PROFILE ? label : `${label} (${profile})`;
}

function createEmptyProfileSignals(): ProfileSignals {
  return {
    working: false,
    workingSince: null,
    gatewayRunning: false,
    freshHeartbeatAt: null,
    lastActivityAt: null,
  };
}

function getOrCreateSignals(
  signalsByProfile: Map<string, ProfileSignals>,
  profile: string,
): ProfileSignals {
  let signals = signalsByProfile.get(profile);
  if (signals === undefined) {
    signals = createEmptyProfileSignals();
    signalsByProfile.set(profile, signals);
  }
  return signals;
}

function resolveAttributedProfile(
  explicitProfile: string | null,
  sessionId: string | null,
  sessionProfileById: ReadonlyMap<string, string>,
): string {
  if (explicitProfile !== null) {
    return explicitProfile;
  }
  if (sessionId !== null) {
    const matched = sessionProfileById.get(sessionId);
    if (matched !== undefined) {
      return matched;
    }
  }
  return DEFAULT_PROFILE;
}

function recordActiveWork(
  profiles: Set<string>,
  signalsByProfile: Map<string, ProfileSignals>,
  sessionProfileById: ReadonlyMap<string, string>,
  item: {
    readonly profile: string | null;
    readonly sessionId: string | null;
    readonly startedAtMs: number | null;
  },
): void {
  const targetProfile = resolveAttributedProfile(
    item.profile,
    item.sessionId,
    sessionProfileById,
  );
  profiles.add(targetProfile);
  const signals = getOrCreateSignals(signalsByProfile, targetProfile);
  signals.working = true;
  signals.workingSince = combineTimestamp(
    signals.workingSince,
    item.startedAtMs,
    "earliest",
  );
  signals.lastActivityAt = combineTimestamp(
    signals.lastActivityAt,
    item.startedAtMs,
    "latest",
  );
}

function computeProfileState(
  signals: ProfileSignals,
  now: number,
  offAfterMs: number,
): { readonly state: BotStateKind; readonly since: number | null } {
  if (signals.working) {
    return {
      state: "working",
      since: signals.workingSince ?? signals.lastActivityAt ?? now,
    };
  }

  const hasRecentActivity =
    signals.lastActivityAt !== null && now - signals.lastActivityAt <= offAfterMs;
  if (signals.gatewayRunning || hasRecentActivity) {
    return {
      state: "idle",
      since: signals.lastActivityAt ?? signals.freshHeartbeatAt,
    };
  }

  return {
    state: "off",
    since: signals.lastActivityAt,
  };
}

function buildHermesBots(params: {
  readonly providerId: string;
  readonly label: string;
  readonly gatewayState: ParsedGatewayState | null;
  readonly dbSnapshot: HermesDbSnapshot | null;
  readonly now: number;
  readonly staleAfterMs: number;
  readonly activeSessionWindowMs: number;
  readonly offAfterMs: number;
}): ProviderBotSnapshot[] {
  const {
    providerId,
    label,
    gatewayState,
    dbSnapshot,
    now,
    staleAfterMs,
    activeSessionWindowMs,
    offAfterMs,
  } = params;

  const profiles = new Set<string>([DEFAULT_PROFILE]);
  const signalsByProfile = new Map<string, ProfileSignals>();
  signalsByProfile.set(DEFAULT_PROFILE, createEmptyProfileSignals());

  if (gatewayState !== null) {
    const defaultSignals = getOrCreateSignals(signalsByProfile, DEFAULT_PROFILE);
    if (gatewayState.running) {
      defaultSignals.gatewayRunning = true;
    }
    if (gatewayState.working) {
      defaultSignals.working = true;
    }
  }

  if (dbSnapshot !== null) {
    for (const profile of dbSnapshot.discoveredProfiles) {
      profiles.add(profile);
      getOrCreateSignals(signalsByProfile, profile);
    }

    const sessionProfileById = new Map<string, string>();
    for (const session of dbSnapshot.sessions) {
      if (session.id !== null) {
        sessionProfileById.set(session.id, session.profile);
      }
      const signals = getOrCreateSignals(signalsByProfile, session.profile);
      let sessionActivity = combineTimestamp(
        session.lastActivityAtMs,
        session.endedAtMs,
        "latest",
      );
      sessionActivity = combineTimestamp(sessionActivity, session.startedAtMs, "latest");
      signals.lastActivityAt = combineTimestamp(
        signals.lastActivityAt,
        sessionActivity,
        "latest",
      );

      if (
        !session.isEnded &&
        !session.isArchived &&
        session.lastActivityAtMs !== null &&
        now - session.lastActivityAtMs <= activeSessionWindowMs
      ) {
        signals.working = true;
        signals.workingSince = combineTimestamp(
          signals.workingSince,
          session.startedAtMs ?? session.lastActivityAtMs,
          "earliest",
        );
      }
    }

    for (const heartbeat of dbSnapshot.heartbeats) {
      const signals = getOrCreateSignals(signalsByProfile, heartbeat.profile);
      if (
        heartbeat.lastHeartbeatMs !== null &&
        now - heartbeat.lastHeartbeatMs <= staleAfterMs
      ) {
        signals.gatewayRunning = true;
        signals.freshHeartbeatAt = combineTimestamp(
          signals.freshHeartbeatAt,
          heartbeat.lastHeartbeatMs,
          "latest",
        );
      }
    }

    for (const lease of dbSnapshot.turnLeases) {
      if (lease.isReleased || lease.isInactiveStatus) {
        continue;
      }
      if (lease.expiresAtMs !== null && lease.expiresAtMs <= now) {
        continue;
      }
      recordActiveWork(profiles, signalsByProfile, sessionProfileById, lease);
    }

    for (const execution of dbSnapshot.workerExecutions) {
      recordActiveWork(profiles, signalsByProfile, sessionProfileById, execution);
    }
  }

  return sortProfiles(profiles).map((profile) => {
    const signals = getOrCreateSignals(signalsByProfile, profile);
    const { state, since } = computeProfileState(signals, now, offAfterMs);
    return {
      id: formatProviderBotId(providerId, profile),
      name: formatBotDisplayName(label, profile),
      avatar: EMPTY_AVATAR,
      state,
      since,
      lastActivityAt: signals.lastActivityAt,
      peers: [],
      activity: null,
      activitySince: null,
      rosterOnly: false,
      provider: providerId,
      providerLabel: label,
    };
  });
}

/**
 * Creates a strictly read-only `FeedProvider` for local Hermes gateway and
 * SQLite state (`~/.hermes/gateway_state.json` and `~/.hermes/state.db`).
 * Reads only safe lifecycle metadata columns and never touches transcripts,
 * titles, system prompts, or credential files.
 */
export function createHermesProvider(options: HermesProviderOptions = {}): FeedProvider {
  const id = options.id ?? HERMES_PROVIDER_ID;
  const label = options.label ?? DEFAULT_PROVIDER_LABELS.hermes;
  const dataDir = options.dataDir ?? DEFAULT_HERMES_DATA_DIR;
  const staleAfterMs = assertNonNegativeFinite(
    options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS,
    "staleAfterMs",
  );
  const activeSessionWindowMs = assertNonNegativeFinite(
    options.activeSessionWindowMs ?? staleAfterMs,
    "activeSessionWindowMs",
  );
  const offAfterMs = assertNonNegativeFinite(
    options.offAfterMs ?? DEFAULT_OFF_AFTER_MS,
    "offAfterMs",
  );

  const gatewayStatePath = join(dataDir, GATEWAY_STATE_FILENAME);
  const stateDbPath = join(dataDir, STATE_DB_FILENAME);
  const dbCache = createSqliteSnapshotCache<HermesDbSnapshot>();

  const buildUnhealthyResult = (error: string): ProviderPollResult => ({
    bots: [],
    rosterLoaded: false,
    health: {
      providerId: id,
      type: "hermes",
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
    type: "hermes",
    label,
    async poll(now: number): Promise<ProviderPollResult> {
      try {
        const rawGatewayState = await readJsonObjectIfPresent(
          gatewayStatePath,
          "Hermes gateway_state.json",
        );
        const gatewayState =
          rawGatewayState !== null ? parseGatewayState(rawGatewayState) : null;
        const dbSnapshot = dbCache.read(stateDbPath, loadHermesDbSnapshot);

        if (gatewayState === null && dbSnapshot === null) {
          const reason = existsSync(dataDir)
            ? "Hermes state files not found (missing gateway_state.json and state.db)"
            : "Hermes data directory not found";
          return buildUnhealthyResult(reason);
        }

        const bots = buildHermesBots({
          providerId: id,
          label,
          gatewayState,
          dbSnapshot,
          now,
          staleAfterMs,
          activeSessionWindowMs,
          offAfterMs,
        });

        return {
          bots,
          generatedAt: now,
          rosterLoaded: true,
          health: {
            providerId: id,
            type: "hermes",
            label,
            ok: true,
            stale: false,
            botCount: bots.length,
            lastUpdatedAt: now,
          },
        };
      } catch (error) {
        return buildUnhealthyResult(formatPollError(error));
      }
    },
  };
}
