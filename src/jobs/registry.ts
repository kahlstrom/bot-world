import { randomBytes } from "node:crypto";
import { chmod, mkdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { describeNonSensitiveValue } from "../feed/parse.ts";
import { isErrnoWithCode } from "../feed/persistence.ts";
import { isValidProviderId, MAX_PROVIDER_ID_LENGTH } from "../feed/provider.ts";
import { writeFileAtomic } from "../server/atomicWrite.ts";
import { isRecord } from "../shared/isRecord.ts";

export const JOB_RECORD_SCHEMA = 1 as const;
export const MAX_JOB_LABEL_LENGTH = 80;
export const MAX_BOT_FIELD_LENGTH = 256;

const JOBS_DIR_ENV_VAR = "BOT_WORLD_JOBS_DIR";
const MAX_PID = 2_147_483_647;
const ALLOWED_JOB_RECORD_KEYS: ReadonlySet<string> = new Set([
  "schema",
  "botId",
  "botName",
  "provider",
  "pid",
  "startedAt",
  "label",
]);

interface JobRecordBase {
  readonly schema: typeof JOB_RECORD_SCHEMA;
  readonly provider?: string;
  readonly pid: number;
  readonly startedAt: number;
  readonly label?: string;
}

/**
 * Schema-1 job registry record. Always identifies a bot by `botId`, `botName`,
 * or both, and never carries message text, commands, or arguments.
 */
export type JobRecord =
  | (JobRecordBase & { readonly botId: string; readonly botName?: string })
  | (JobRecordBase & { readonly botId?: string; readonly botName: string });

/**
 * Resolves the Bot World job registry directory.
 * Uses `BOT_WORLD_JOBS_DIR` when non-empty; otherwise defaults to `~/.bot-world/jobs`.
 */
export function resolveJobsDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = homedir(),
): string {
  const override = env[JOBS_DIR_ENV_VAR]?.trim();
  if (override !== undefined && override.length > 0) {
    return resolve(override);
  }
  return join(homeDir, ".bot-world", "jobs");
}

function parseOptionalBoundedString(
  raw: Record<string, unknown>,
  field: "botId" | "botName" | "label",
  maxLength: number,
): string | undefined {
  if (!Object.hasOwn(raw, field) || raw[field] === undefined) {
    return undefined;
  }
  const value = raw[field];
  if (typeof value !== "string") {
    throw new Error(
      `Invalid job record: expected string ${field}, got ${describeNonSensitiveValue(value)}`,
    );
  }
  if (value.trim().length === 0) {
    throw new Error(`Invalid job record: ${field} must be non-empty`);
  }
  if (value.length > maxLength) {
    throw new Error(`Invalid job record: ${field} exceeds ${maxLength} characters`);
  }
  return value;
}

function parseOptionalProviderId(raw: Record<string, unknown>): string | undefined {
  if (!Object.hasOwn(raw, "provider") || raw.provider === undefined) {
    return undefined;
  }
  const value = raw.provider;
  if (typeof value !== "string") {
    throw new Error(
      `Invalid job record: expected string provider, got ${describeNonSensitiveValue(value)}`,
    );
  }
  if (!isValidProviderId(value)) {
    throw new Error(
      `Invalid job record: provider must be a lowercase alphanumeric/hyphen slug (1..${MAX_PROVIDER_ID_LENGTH} chars)`,
    );
  }
  return value;
}

/**
 * Strictly validates an untrusted value against the schema-1 job record
 * contract, rejecting unknown keys and returning a clean record object.
 */
export function parseJobRecord(raw: unknown): JobRecord {
  if (!isRecord(raw)) {
    throw new Error(
      `Invalid job record: expected JSON object, got ${describeNonSensitiveValue(raw)}`,
    );
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_JOB_RECORD_KEYS.has(key)) {
      throw new Error(`Invalid job record: unexpected key "${key}"`);
    }
  }

  if (raw.schema !== JOB_RECORD_SCHEMA) {
    throw new Error(
      `Invalid job record: expected schema ${JOB_RECORD_SCHEMA}, got ${describeNonSensitiveValue(raw.schema)}`,
    );
  }

  const botId = parseOptionalBoundedString(raw, "botId", MAX_BOT_FIELD_LENGTH);
  const botName = parseOptionalBoundedString(raw, "botName", MAX_BOT_FIELD_LENGTH);
  const provider = parseOptionalProviderId(raw);
  const label = parseOptionalBoundedString(raw, "label", MAX_JOB_LABEL_LENGTH);

  const pid = raw.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1 || pid > MAX_PID) {
    throw new Error(
      `Invalid job record: expected positive integer pid, got ${describeNonSensitiveValue(pid)}`,
    );
  }

  const startedAt = raw.startedAt;
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt) || startedAt < 0) {
    throw new Error(
      `Invalid job record: expected finite non-negative timestamp startedAt, got ${describeNonSensitiveValue(startedAt)}`,
    );
  }

  const base: JobRecordBase = {
    schema: JOB_RECORD_SCHEMA,
    ...(provider !== undefined ? { provider } : {}),
    pid,
    startedAt,
    ...(label !== undefined ? { label } : {}),
  };

  if (botId !== undefined) {
    return {
      ...base,
      botId,
      ...(botName !== undefined ? { botName } : {}),
    };
  }
  if (botName !== undefined) {
    return {
      ...base,
      botName,
    };
  }

  throw new Error("Invalid job record: at least one of botId or botName is required");
}

/**
 * Validates `record`, ensures `jobsDir` exists with mode `0o700`, and writes a
 * uniquely named `*.json` job file atomically with mode `0o600`.
 */
export async function writeJobRecord(jobsDir: string, record: JobRecord): Promise<string> {
  const validated = parseJobRecord(record);
  await mkdir(jobsDir, { recursive: true, mode: 0o700 });
  await chmod(jobsDir, 0o700);

  const fileName = `${validated.pid}-${randomBytes(8).toString("hex")}.json`;
  const filePath = join(jobsDir, fileName);
  await writeFileAtomic(filePath, `${JSON.stringify(validated)}\n`);
  return filePath;
}

/** Formats an unknown error into a trimmed single-line detail string for stderr logs. */
export function formatSingleLineError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/[\r\n]+/g, " ").trim();
}

/** Removes a job record file if present, ignoring `ENOENT`. */
export async function removeJobRecord(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return;
    }
    throw error;
  }
}
