import { join } from "node:path";
import { parseNullableTimestampMs } from "./parse.ts";
import {
  defaultGrokBotDataDir,
  listSuffixedFiles,
  readJsonObjectIfPresent,
} from "./persistence.ts";
import type { AppHeartbeatStatus } from "./types.ts";

const RUNNING_SESSION_SUFFIX = ".running.json";

/** Derives the `dune-reliability/sessions` directory from a Grok Bot data directory. */
export function sessionsDirForDataDir(dataDir: string): string {
  return join(dataDir, "dune-reliability", "sessions");
}

/** Default directory where Grok Bot writes live `*.running.json` session heartbeats. */
export const DEFAULT_SESSIONS_DIR = sessionsDirForDataDir(defaultGrokBotDataDir());

/** Heartbeats older than 60 s mark the feed as stale. */
export const DEFAULT_HEARTBEAT_MAX_AGE_MS = 60_000;

function formatStaleReason(ageMs: number, maxAgeMs: number): string {
  const ageSeconds = Math.floor(ageMs / 1000);
  const maxSeconds = Math.floor(maxAgeMs / 1000);
  const ageLabel = ageSeconds > maxSeconds ? `${ageSeconds}s` : `>${maxSeconds}s`;
  return `Grok Bot heartbeat stale (${ageLabel} old)`;
}

/**
 * Reads `*.running.json` session files in `sessionsDir` and checks the newest
 * `heartbeatAtMs` against `maxAgeMs`. Never returns any other session fields.
 */
export async function readAppHeartbeat(
  sessionsDir: string = DEFAULT_SESSIONS_DIR,
  now: number = Date.now(),
  maxAgeMs: number = DEFAULT_HEARTBEAT_MAX_AGE_MS,
): Promise<AppHeartbeatStatus> {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    throw new Error("Invalid heartbeat maxAgeMs: expected non-negative finite number");
  }

  const sessionFiles = await listSuffixedFiles(sessionsDir, RUNNING_SESSION_SUFFIX);
  if (sessionFiles === null) {
    return {
      fresh: false,
      heartbeatAtMs: null,
      ageMs: null,
      reason: "No active Grok Bot session",
    };
  }

  let newestHeartbeatAtMs: number | null = null;

  for (const fileName of sessionFiles) {
    const parsed = await readJsonObjectIfPresent(
      join(sessionsDir, fileName),
      `session heartbeat (${fileName})`,
    );
    if (parsed === null) {
      continue;
    }

    const heartbeatAtMs = parseNullableTimestampMs(
      parsed.heartbeatAtMs,
      `session heartbeat ${fileName}.heartbeatAtMs`,
    );
    if (heartbeatAtMs === null) {
      throw new Error(`Invalid session heartbeat (${fileName}): missing heartbeatAtMs`);
    }

    if (newestHeartbeatAtMs === null || heartbeatAtMs > newestHeartbeatAtMs) {
      newestHeartbeatAtMs = heartbeatAtMs;
    }
  }

  if (newestHeartbeatAtMs === null) {
    return {
      fresh: false,
      heartbeatAtMs: null,
      ageMs: null,
      reason: "No active Grok Bot session",
    };
  }

  const rawAgeMs = now - newestHeartbeatAtMs;
  if (rawAgeMs > maxAgeMs) {
    return {
      fresh: false,
      heartbeatAtMs: newestHeartbeatAtMs,
      ageMs: rawAgeMs,
      reason: formatStaleReason(rawAgeMs, maxAgeMs),
    };
  }

  return {
    fresh: true,
    heartbeatAtMs: newestHeartbeatAtMs,
    ageMs: Math.max(0, rawAgeMs),
    reason: null,
  };
}
