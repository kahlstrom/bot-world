import { Buffer } from "node:buffer";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { formatSingleLineError, parseJobRecord, type JobRecord } from "../jobs/registry.ts";
import { isErrnoWithCode, listSuffixedFiles } from "./persistence.ts";
import { GROK_PROVIDER_ID } from "./provider.ts";
import type { LiveJobsByBot, PrivacyPolicy, RosterBot } from "./types.ts";

const JSON_SUFFIX = ".json";
const MAX_JOB_FILE_BYTES = 4 * 1024;
const MAX_JOB_AGE_MS = 6 * 60 * 60 * 1000;
const MAX_JOB_FUTURE_SKEW_MS = 60 * 1000;
const MAX_TRACKED_ERROR_DIRS = 64;

const lastLoggedDirError = new Map<string, string>();

function extractErrorCode(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code.length > 0
  ) {
    return error.code;
  }
  return error instanceof Error ? error.name : "UNKNOWN";
}

function logDirErrorOnce(jobsDir: string, error: unknown): void {
  const code = extractErrorCode(error);
  if (lastLoggedDirError.get(jobsDir) === code) {
    return;
  }
  if (!lastLoggedDirError.has(jobsDir) && lastLoggedDirError.size >= MAX_TRACKED_ERROR_DIRS) {
    const oldestKey = lastLoggedDirError.keys().next().value;
    if (oldestKey !== undefined) {
      lastLoggedDirError.delete(oldestKey);
    }
  }
  lastLoggedDirError.set(jobsDir, code);
  process.stderr.write(
    `Bot World job registry error (${jobsDir}) [${code}]: ${formatSingleLineError(error)}\n`,
  );
}

function defaultKillPid(pid: number, signal: 0): void {
  process.kill(pid, signal);
}

function isPidAlive(pid: number, killPid: (pid: number, signal: 0) => void): boolean {
  try {
    killPid(pid, 0);
    return true;
  } catch (error) {
    return isErrnoWithCode(error, "EPERM");
  }
}

function isWithinLivenessWindow(startedAt: number, now: number): boolean {
  const ageMs = now - startedAt;
  return ageMs <= MAX_JOB_AGE_MS && ageMs >= -MAX_JOB_FUTURE_SKEW_MS;
}

async function listJobFiles(jobsDir: string): Promise<readonly string[]> {
  try {
    const files = await listSuffixedFiles(jobsDir, JSON_SUFFIX);
    lastLoggedDirError.delete(jobsDir);
    return files ?? [];
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      lastLoggedDirError.delete(jobsDir);
      return [];
    }
    logDirErrorOnce(jobsDir, error);
    return [];
  }
}

async function readBoundedJobText(filePath: string): Promise<string | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(filePath, "r");
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_JOB_FILE_BYTES) {
      return null;
    }
    const buffer = Buffer.allocUnsafe(MAX_JOB_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    if (offset > MAX_JOB_FILE_BYTES) {
      return null;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } catch {
    // Tolerant reader: unreadable, vanished, or non-regular job files are skipped.
    return null;
  } finally {
    if (handle !== null) {
      try {
        await handle.close();
      } catch (error) {
        process.stderr.write(
          `Bot World job file close warning (${filePath}): ${formatSingleLineError(error)}\n`,
        );
      }
    }
  }
}

function parseJobText(rawText: string): JobRecord | null {
  try {
    const parsed: unknown = JSON.parse(rawText);
    return parseJobRecord(parsed);
  } catch {
    // Tolerant reader: malformed JSON or wrong-schema job files are skipped.
    return null;
  }
}

function buildRosterLookup(roster: readonly RosterBot[]): {
  readonly rosterIds: ReadonlySet<string>;
  readonly uniqueBotIdByName: ReadonlyMap<string, string>;
} {
  const rosterIds = new Set<string>();
  const nameCounts = new Map<string, number>();
  const uniqueBotIdByName = new Map<string, string>();

  for (const bot of roster) {
    rosterIds.add(bot.id);
    const count = (nameCounts.get(bot.name) ?? 0) + 1;
    nameCounts.set(bot.name, count);
    if (count === 1) {
      uniqueBotIdByName.set(bot.name, bot.id);
    } else {
      uniqueBotIdByName.delete(bot.name);
    }
  }

  return { rosterIds, uniqueBotIdByName };
}

function matchRosterBotId(
  record: JobRecord,
  rosterIds: ReadonlySet<string>,
  uniqueBotIdByName: ReadonlyMap<string, string>,
  providerId: string,
): string | null {
  if (record.botId !== undefined && rosterIds.has(record.botId)) {
    return record.botId;
  }
  if (record.botName !== undefined) {
    if (rosterIds.has(record.botName)) {
      return record.botName;
    }
    const recordProvider = record.provider ?? GROK_PROVIDER_ID;
    if (recordProvider !== providerId) {
      return null;
    }
    return uniqueBotIdByName.get(record.botName) ?? null;
  }
  return null;
}

/**
 * Reads `*.json` job registry files in `jobsDir` (strictly read-only; never
 * deletes or modifies files) and returns the oldest live job `startedAt` per
 * matched roster bot id. Direct bot-id matches apply regardless of `provider`;
 * unique display-name matches are scoped to `options.providerId` (defaulting
 * to `"grok"`, matching job records without an explicit `provider`).
 * Skips missing/unreadable dirs, oversized (>4 KB), unreadable, malformed,
 * wrong-schema, dead-PID, over-cap (>6 h), future-skewed (>1 min), unmatched,
 * ambiguous, and roster-only records without throwing.
 */
export async function readLiveJobs(
  jobsDir: string,
  roster: readonly RosterBot[],
  privacy: PrivacyPolicy,
  options: {
    readonly now?: number;
    readonly killPid?: (pid: number, signal: 0) => void;
    readonly providerId?: string;
  } = {},
): Promise<LiveJobsByBot> {
  if (roster.length === 0) {
    return new Map();
  }

  const fileNames = await listJobFiles(jobsDir);
  if (fileNames.length === 0) {
    return new Map();
  }

  const now = options.now ?? Date.now();
  const killPid = options.killPid ?? defaultKillPid;
  const providerId = options.providerId ?? GROK_PROVIDER_ID;
  const { rosterIds, uniqueBotIdByName } = buildRosterLookup(roster);
  const oldestStartedAtByBot = new Map<string, number>();

  for (const fileName of fileNames) {
    const rawText = await readBoundedJobText(join(jobsDir, fileName));
    if (rawText === null) {
      continue;
    }

    const record = parseJobText(rawText);
    if (record === null) {
      continue;
    }

    if (!isWithinLivenessWindow(record.startedAt, now)) {
      continue;
    }

    const matchedBotId = matchRosterBotId(record, rosterIds, uniqueBotIdByName, providerId);
    if (matchedBotId === null || privacy.rosterOnly.has(matchedBotId)) {
      continue;
    }

    if (!isPidAlive(record.pid, killPid)) {
      continue;
    }

    const existing = oldestStartedAtByBot.get(matchedBotId);
    if (existing === undefined || record.startedAt < existing) {
      oldestStartedAtByBot.set(matchedBotId, record.startedAt);
    }
  }

  return oldestStartedAtByBot;
}
