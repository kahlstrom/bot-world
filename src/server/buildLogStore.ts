import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { isErrnoWithCode } from "../feed/persistence.ts";
import { isRecord } from "../shared/isRecord.ts";
import { writeFileAtomic } from "./atomicWrite.ts";
import { MAX_BOT_ID_LENGTH } from "./config.ts";
import { parseNonNegativeIntField, parseRequiredTextField } from "./storeValidation.ts";

/** Default organic-mode persistence path (`data/organic-build-log.json` in the project root, gitignored). */
export const DEFAULT_ORGANIC_BUILD_LOG_FILE = resolve(
  fileURLToPath(new URL("../../data/organic-build-log.json", import.meta.url)),
);

/** Maximum number of build-log entries retained on disk and returned per read. */
export const MAX_BUILD_LOG_ENTRIES = 1000;

const MAX_ENTRY_ID_LENGTH = 128;
const MAX_ACTION_LENGTH = 64;
export const MAX_SUMMARY_LENGTH = 500;
export const MAX_REASON_LENGTH = 500;

const ALLOWED_ENTRY_KEYS: ReadonlySet<string> = new Set([
  "id",
  "timestamp",
  "botId",
  "action",
  "summary",
  "reason",
  "revision",
]);

export interface BuildLogEntry {
  readonly id: string;
  readonly timestamp: number;
  readonly botId: string;
  readonly action: string;
  readonly summary: string;
  readonly reason?: string;
  readonly revision?: number;
}

interface BuildLogStore {
  readonly filePath: string;
  readonly readAll: () => Promise<readonly BuildLogEntry[]>;
  readonly append: (entry: BuildLogEntry) => Promise<BuildLogEntry>;
}

/** Error thrown when a build-log file or entry fails validation. */
class BuildLogValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuildLogValidationError";
  }
}

const createBuildLogError = (message: string): Error => new BuildLogValidationError(message);

function parseBuildLogEntry(raw: unknown, context: string): BuildLogEntry {
  if (!isRecord(raw)) {
    throw new BuildLogValidationError(`Invalid ${context}: expected JSON object`);
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_ENTRY_KEYS.has(key)) {
      throw new BuildLogValidationError(`Invalid ${context}: unknown key "${key}"`);
    }
  }
  const id = parseRequiredTextField(raw.id, {
    fieldName: "id",
    maxLength: MAX_ENTRY_ID_LENGTH,
    allowNewlines: false,
    context,
    createError: createBuildLogError,
  });
  const timestamp = parseNonNegativeIntField(raw.timestamp, "timestamp", context, createBuildLogError);
  const botId = parseRequiredTextField(raw.botId, {
    fieldName: "botId",
    maxLength: MAX_BOT_ID_LENGTH,
    allowNewlines: false,
    context,
    createError: createBuildLogError,
  });
  const action = parseRequiredTextField(raw.action, {
    fieldName: "action",
    maxLength: MAX_ACTION_LENGTH,
    allowNewlines: false,
    context,
    createError: createBuildLogError,
  });
  const summary = parseRequiredTextField(raw.summary, {
    fieldName: "summary",
    maxLength: MAX_SUMMARY_LENGTH,
    allowNewlines: true,
    context,
    createError: createBuildLogError,
  });
  const reason =
    Object.hasOwn(raw, "reason") && raw.reason !== undefined
      ? parseRequiredTextField(raw.reason, {
          fieldName: "reason",
          maxLength: MAX_REASON_LENGTH,
          allowNewlines: true,
          context,
          createError: createBuildLogError,
        })
      : undefined;
  const revision =
    Object.hasOwn(raw, "revision") && raw.revision !== undefined
      ? parseNonNegativeIntField(raw.revision, "revision", context, createBuildLogError)
      : undefined;

  return {
    id,
    timestamp,
    botId,
    action,
    summary,
    ...(reason !== undefined ? { reason } : {}),
    ...(revision !== undefined ? { revision } : {}),
  };
}

async function readBuildLogFile(filePath: string): Promise<BuildLogEntry[]> {
  let rawText: string;
  try {
    rawText = await readFile(filePath, "utf8");
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return [];
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new BuildLogValidationError("Invalid build log: malformed JSON");
  }

  if (!Array.isArray(parsed)) {
    throw new BuildLogValidationError("Invalid build log: expected JSON array");
  }

  const entries: BuildLogEntry[] = [];
  for (let i = 0; i < parsed.length; i += 1) {
    entries.push(parseBuildLogEntry(parsed[i], `build log[${i}]`));
  }
  return entries;
}

async function writeBuildLogFileAtomic(
  filePath: string,
  entries: readonly BuildLogEntry[],
): Promise<void> {
  const payload = `${JSON.stringify(entries, null, 2)}\n`;
  await writeFileAtomic(filePath, payload);
}

/**
 * Creates a file-backed build-log store persisted as a bounded JSON array of
 * `BuildLogEntry` items, written atomically via temp file + rename in the same
 * directory. Missing files read as `[]`.
 */
export function createBuildLogStore(
  filePath: string = DEFAULT_ORGANIC_BUILD_LOG_FILE,
): BuildLogStore {
  const resolvedPath = resolve(filePath);
  let writeQueue: Promise<void> = Promise.resolve();

  const readAll = async (): Promise<readonly BuildLogEntry[]> =>
    await readBuildLogFile(resolvedPath);

  const append = (entry: BuildLogEntry): Promise<BuildLogEntry> => {
    let validated: BuildLogEntry;
    try {
      validated = parseBuildLogEntry(entry, "build log entry");
    } catch (error) {
      return Promise.reject(error);
    }

    const run = writeQueue.then(async () => {
      const current = await readBuildLogFile(resolvedPath);
      current.push(validated);
      const bounded =
        current.length > MAX_BUILD_LOG_ENTRIES
          ? current.slice(current.length - MAX_BUILD_LOG_ENTRIES)
          : current;
      await writeBuildLogFileAtomic(resolvedPath, bounded);
      return validated;
    });

    writeQueue = run.then(
      () => undefined,
      () => undefined,
    );

    return run;
  };

  return {
    filePath: resolvedPath,
    readAll,
    append,
  };
}
