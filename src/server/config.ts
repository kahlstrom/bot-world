import { isAbsolute, resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { readJsonObjectIfPresent } from "../feed/persistence.ts";
import {
  DEFAULT_PROVIDER_LABELS,
  GROK_PROVIDER_ID,
  MAX_PROVIDER_ID_LENGTH,
  isFeedProviderType,
  isValidProviderId,
  type FeedProviderConfig,
} from "../feed/provider.ts";
import type { PrivacyPolicy } from "../feed/types.ts";
import {
  AvatarValidationError,
  parsePartialAvatarAppearance,
  type PartialAvatarAppearance,
} from "../shared/avatar.ts";
import { isRecord } from "../shared/isRecord.ts";
import type { StateRoles } from "../state/model.ts";

/** Default config path (`data/bot-world.config.json` in the project root, gitignored). */
export const DEFAULT_CONFIG_FILE = resolve(
  fileURLToPath(new URL("../../data/bot-world.config.json", import.meta.url)),
);

/** Default local overrides path (`bot-world.local.json` in the project root, gitignored). */
const DEFAULT_LOCAL_CONFIG_FILE = resolve(
  fileURLToPath(new URL("../../bot-world.local.json", import.meta.url)),
);

const LOCAL_CONFIG_ENV_VAR = "BOT_WORLD_LOCAL_CONFIG";

/** Environment variable overriding extra reserved fallback ports (comma-separated). */
export const RESERVED_PORTS_ENV_VAR = "BOT_WORLD_RESERVED_PORTS";

/** Maximum allowed bot id length across config and HTTP routes. */
export const MAX_BOT_ID_LENGTH = 256;
const MAX_DATA_DIR_LENGTH = 4096;
const MAX_PROVIDER_LABEL_LENGTH = 80;
const MAX_TOKEN_ENV_LENGTH = 128;
const TOKEN_ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const ALLOWED_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  "privacy",
  "roles",
  "avatars",
  "grokBotDataDir",
  "feedProviders",
]);
const ALLOWED_PRIVACY_KEYS: ReadonlySet<string> = new Set(["rosterOnly"]);
const ALLOWED_ROLES_KEYS: ReadonlySet<string> = new Set(["reviewer"]);
const ALLOWED_FEED_PROVIDER_KEYS: ReadonlySet<string> = new Set([
  "type",
  "id",
  "label",
  "enabled",
  "dataDir",
  "tokenEnv",
  "ttlMs",
]);
const ALLOWED_LOCAL_CONFIG_KEYS: ReadonlySet<string> = new Set(["reservedFallbackPorts"]);

interface BotWorldConfig {
  readonly privacy: PrivacyPolicy;
  readonly roles: StateRoles;
  readonly avatars: ReadonlyMap<string, PartialAvatarAppearance>;
  readonly grokBotDataDir: string | null;
  readonly feedProviders: readonly FeedProviderConfig[];
}

interface BotWorldLocalConfig {
  readonly reservedFallbackPorts: ReadonlySet<number>;
}

/** Error thrown when `bot-world.config.json` fails JSON parsing or schema validation. */
export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigValidationError";
  }
}

function createDefaultFeedProviders(): readonly FeedProviderConfig[] {
  return [
    {
      type: "grok",
      id: GROK_PROVIDER_ID,
      label: DEFAULT_PROVIDER_LABELS.grok,
      enabled: true,
    },
  ];
}

function createDefaultBotWorldConfig(): BotWorldConfig {
  return {
    privacy: { rosterOnly: new Set() },
    roles: { reviewer: new Set() },
    avatars: new Map(),
    grokBotDataDir: null,
    feedProviders: createDefaultFeedProviders(),
  };
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      throw new ConfigValidationError(`Invalid ${context}: unknown key "${key}"`);
    }
  }
}

function parseBotId(value: unknown, context: string): string {
  if (typeof value !== "string") {
    throw new ConfigValidationError(`Invalid ${context}: expected non-empty string bot id`);
  }
  if (value.trim().length === 0) {
    throw new ConfigValidationError(`Invalid ${context}: bot id must be non-empty`);
  }
  if (value.length > MAX_BOT_ID_LENGTH) {
    throw new ConfigValidationError(
      `Invalid ${context}: bot id exceeds ${MAX_BOT_ID_LENGTH} characters`,
    );
  }
  return value;
}

function parseBotIdArray(raw: unknown, context: string): Set<string> {
  if (!Array.isArray(raw)) {
    throw new ConfigValidationError(`Invalid ${context}: expected array of bot ids`);
  }
  const ids = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    ids.add(parseBotId(raw[i], `${context}[${i}]`));
  }
  return ids;
}

function parsePrivacySection(raw: unknown): PrivacyPolicy {
  if (!isRecord(raw)) {
    throw new ConfigValidationError("Invalid bot-world config.privacy: expected JSON object");
  }
  assertAllowedKeys(raw, ALLOWED_PRIVACY_KEYS, "bot-world config.privacy");
  const rosterOnly = Object.hasOwn(raw, "rosterOnly")
    ? parseBotIdArray(raw.rosterOnly, "bot-world config.privacy.rosterOnly")
    : new Set<string>();
  return { rosterOnly };
}

function parseRolesSection(raw: unknown): StateRoles {
  if (!isRecord(raw)) {
    throw new ConfigValidationError("Invalid bot-world config.roles: expected JSON object");
  }
  if (Object.hasOwn(raw, "qa")) {
    throw new ConfigValidationError(
      'Invalid bot-world config.roles: "qa" was replaced by "reviewer"; rename roles.qa to roles.reviewer',
    );
  }
  assertAllowedKeys(raw, ALLOWED_ROLES_KEYS, "bot-world config.roles");
  const reviewer = Object.hasOwn(raw, "reviewer")
    ? parseBotIdArray(raw.reviewer, "bot-world config.roles.reviewer")
    : new Set<string>();
  return { reviewer };
}

function parseAvatarsSection(raw: unknown): Map<string, PartialAvatarAppearance> {
  if (!isRecord(raw)) {
    throw new ConfigValidationError("Invalid bot-world config.avatars: expected JSON object");
  }
  const avatars = new Map<string, PartialAvatarAppearance>();
  for (const [botId, rawAppearance] of Object.entries(raw)) {
    const validId = parseBotId(botId, "bot-world config.avatars key");
    try {
      const parsed = parsePartialAvatarAppearance(
        rawAppearance,
        `bot-world config.avatars[${validId}]`,
      );
      avatars.set(validId, parsed);
    } catch (error) {
      if (error instanceof AvatarValidationError) {
        throw new ConfigValidationError(error.message);
      }
      throw error;
    }
  }
  return avatars;
}

function parseAbsoluteDataDir(raw: unknown, context: string): string {
  if (typeof raw !== "string") {
    throw new ConfigValidationError(`Invalid ${context}: expected absolute path string`);
  }
  if (raw.trim().length === 0) {
    throw new ConfigValidationError(`Invalid ${context}: path must be non-empty`);
  }
  if (raw.includes("\0")) {
    throw new ConfigValidationError(`Invalid ${context}: path must not contain NUL bytes`);
  }
  if (raw.length > MAX_DATA_DIR_LENGTH) {
    throw new ConfigValidationError(
      `Invalid ${context}: path exceeds ${MAX_DATA_DIR_LENGTH} characters`,
    );
  }
  if (!isAbsolute(raw)) {
    throw new ConfigValidationError(`Invalid ${context}: expected an absolute path`);
  }
  return raw;
}

function parseGrokBotDataDir(raw: unknown): string | null {
  if (raw === null) {
    return null;
  }
  if (typeof raw !== "string") {
    throw new ConfigValidationError(
      "Invalid bot-world config.grokBotDataDir: expected absolute path string or null",
    );
  }
  return parseAbsoluteDataDir(raw, "bot-world config.grokBotDataDir");
}

function parseFeedProviderEntry(raw: unknown, index: number): FeedProviderConfig {
  const context = `bot-world config.feedProviders[${index}]`;
  if (!isRecord(raw)) {
    throw new ConfigValidationError(`Invalid ${context}: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_FEED_PROVIDER_KEYS, context);

  if (!isFeedProviderType(raw.type)) {
    throw new ConfigValidationError(
      `Invalid ${context}.type: expected one of "grok", "orca", "openbot", "hermes", "http-push"`,
    );
  }
  const type = raw.type;

  let id: string = type;
  if (Object.hasOwn(raw, "id")) {
    if (typeof raw.id !== "string" || !isValidProviderId(raw.id)) {
      throw new ConfigValidationError(
        `Invalid ${context}.id: expected lowercase alphanumeric/hyphen string (1..${MAX_PROVIDER_ID_LENGTH} chars)`,
      );
    }
    id = raw.id;
  }
  if (type !== "grok" && id === GROK_PROVIDER_ID) {
    throw new ConfigValidationError(
      `Invalid ${context}.id: provider id "${GROK_PROVIDER_ID}" is reserved for type "grok"`,
    );
  }

  let label: string = DEFAULT_PROVIDER_LABELS[type];
  if (Object.hasOwn(raw, "label")) {
    if (
      typeof raw.label !== "string" ||
      raw.label.trim().length === 0 ||
      raw.label.length > MAX_PROVIDER_LABEL_LENGTH
    ) {
      throw new ConfigValidationError(
        `Invalid ${context}.label: expected non-empty string (max ${MAX_PROVIDER_LABEL_LENGTH} chars)`,
      );
    }
    label = raw.label.trim();
  }

  let enabled = true;
  if (Object.hasOwn(raw, "enabled")) {
    if (typeof raw.enabled !== "boolean") {
      throw new ConfigValidationError(`Invalid ${context}.enabled: expected boolean`);
    }
    enabled = raw.enabled;
  }

  let dataDir: string | undefined;
  if (Object.hasOwn(raw, "dataDir")) {
    dataDir = parseAbsoluteDataDir(raw.dataDir, `${context}.dataDir`);
  }

  let tokenEnv: string | undefined;
  if (Object.hasOwn(raw, "tokenEnv")) {
    if (type !== "http-push") {
      throw new ConfigValidationError(
        `Invalid ${context}.tokenEnv: only supported for "http-push" providers`,
      );
    }
    if (
      typeof raw.tokenEnv !== "string" ||
      raw.tokenEnv.length === 0 ||
      raw.tokenEnv.length > MAX_TOKEN_ENV_LENGTH ||
      !TOKEN_ENV_PATTERN.test(raw.tokenEnv)
    ) {
      throw new ConfigValidationError(
        `Invalid ${context}.tokenEnv: expected valid environment variable name`,
      );
    }
    tokenEnv = raw.tokenEnv;
  }

  let ttlMs: number | undefined;
  if (Object.hasOwn(raw, "ttlMs")) {
    if (type !== "http-push") {
      throw new ConfigValidationError(
        `Invalid ${context}.ttlMs: only supported for "http-push" providers`,
      );
    }
    if (typeof raw.ttlMs !== "number" || !Number.isSafeInteger(raw.ttlMs) || raw.ttlMs <= 0) {
      throw new ConfigValidationError(
        `Invalid ${context}.ttlMs: expected positive integer milliseconds`,
      );
    }
    ttlMs = raw.ttlMs;
  }

  return {
    type,
    id,
    label,
    enabled,
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(tokenEnv !== undefined ? { tokenEnv } : {}),
    ...(ttlMs !== undefined ? { ttlMs } : {}),
  };
}

function parseFeedProvidersSection(raw: unknown): readonly FeedProviderConfig[] {
  if (!Array.isArray(raw)) {
    throw new ConfigValidationError("Invalid bot-world config.feedProviders: expected array");
  }
  const providers: FeedProviderConfig[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const entry = parseFeedProviderEntry(raw[i], i);
    if (seenIds.has(entry.id)) {
      throw new ConfigValidationError(
        `Invalid bot-world config.feedProviders[${i}].id: duplicate provider id "${entry.id}"`,
      );
    }
    seenIds.add(entry.id);
    providers.push(entry);
  }
  return providers;
}

/**
 * Validates and narrows an untrusted parsed value into a `BotWorldConfig`.
 * Rejects unknown keys at every level, invalid bot ids, invalid data dir overrides,
 * invalid feed providers, and invalid partial appearances.
 */
export function parseBotWorldConfig(raw: unknown): BotWorldConfig {
  if (!isRecord(raw)) {
    throw new ConfigValidationError("Invalid bot-world config: expected JSON object");
  }
  assertAllowedKeys(raw, ALLOWED_TOP_LEVEL_KEYS, "bot-world config");

  const privacy = Object.hasOwn(raw, "privacy")
    ? parsePrivacySection(raw.privacy)
    : { rosterOnly: new Set<string>() };
  const roles = Object.hasOwn(raw, "roles")
    ? parseRolesSection(raw.roles)
    : { reviewer: new Set<string>() };
  const avatars = Object.hasOwn(raw, "avatars")
    ? parseAvatarsSection(raw.avatars)
    : new Map<string, PartialAvatarAppearance>();
  const grokBotDataDir = Object.hasOwn(raw, "grokBotDataDir")
    ? parseGrokBotDataDir(raw.grokBotDataDir)
    : null;
  const feedProviders = Object.hasOwn(raw, "feedProviders")
    ? parseFeedProvidersSection(raw.feedProviders)
    : createDefaultFeedProviders();

  return { privacy, roles, avatars, grokBotDataDir, feedProviders };
}

function hasErrorCode(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  );
}

async function readConfigJsonObjectIfPresent(
  filePath: string,
  label: string,
): Promise<Record<string, unknown> | null> {
  try {
    return await readJsonObjectIfPresent(resolve(filePath), label);
  } catch (error) {
    if (hasErrorCode(error)) {
      throw error;
    }
    throw new ConfigValidationError(
      error instanceof Error ? error.message : `Invalid ${label} JSON`,
    );
  }
}

/**
 * Loads and validates `bot-world.config.json`.
 * Returns empty defaults when the file does not exist (`ENOENT`); throws on
 * malformed JSON, schema violations, or filesystem read errors.
 */
export async function loadBotWorldConfig(
  filePath: string = DEFAULT_CONFIG_FILE,
): Promise<BotWorldConfig> {
  const parsed = await readConfigJsonObjectIfPresent(filePath, "bot-world config");
  if (parsed === null) {
    return createDefaultBotWorldConfig();
  }
  return parseBotWorldConfig(parsed);
}

function parseReservedPortNumber(value: unknown, context: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new ConfigValidationError(`Invalid ${context}: expected integer port 1..65535`);
  }
  return value;
}

/**
 * Validates an array of reserved fallback ports (`1..65535`) and returns a deduplicated set.
 */
export function parseReservedPortArray(raw: unknown, context: string): Set<number> {
  if (!Array.isArray(raw)) {
    throw new ConfigValidationError(`Invalid ${context}: expected array of integer ports 1..65535`);
  }
  const ports = new Set<number>();
  for (let i = 0; i < raw.length; i += 1) {
    ports.add(parseReservedPortNumber(raw[i], `${context}[${i}]`));
  }
  return ports;
}

/**
 * Parses a comma-separated list of reserved fallback ports (for env/CLI overrides).
 * An empty or whitespace-only string clears extra reserved ports.
 */
export function parseReservedPortsList(raw: string, context: string): Set<number> {
  const ports = new Set<number>();
  if (raw.trim().length === 0) {
    return ports;
  }
  const tokens = raw.split(",");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]?.trim() ?? "";
    if (!/^\d+$/.test(token)) {
      throw new ConfigValidationError(
        `Invalid ${context}: expected comma-separated integer ports 1..65535`,
      );
    }
    ports.add(parseReservedPortNumber(Number(token), `${context}[${i}]`));
  }
  return ports;
}

function parseBotWorldLocalConfig(raw: unknown): BotWorldLocalConfig {
  if (!isRecord(raw)) {
    throw new ConfigValidationError("Invalid bot-world local config: expected JSON object");
  }
  assertAllowedKeys(raw, ALLOWED_LOCAL_CONFIG_KEYS, "bot-world local config");
  const reservedFallbackPorts = Object.hasOwn(raw, "reservedFallbackPorts")
    ? parseReservedPortArray(
        raw.reservedFallbackPorts,
        "bot-world local config.reservedFallbackPorts",
      )
    : new Set<number>();
  return { reservedFallbackPorts };
}

/**
 * Resolves the `bot-world.local.json` path with precedence:
 * explicit path > `BOT_WORLD_LOCAL_CONFIG` env var > `fallbackPath`.
 */
export function resolveLocalConfigPath(
  explicitPath: string | null,
  fallbackPath: string = DEFAULT_LOCAL_CONFIG_FILE,
): string {
  if (explicitPath !== null) {
    return resolve(explicitPath);
  }
  const envPath = process.env[LOCAL_CONFIG_ENV_VAR]?.trim();
  if (envPath !== undefined && envPath.length > 0) {
    return resolve(envPath);
  }
  return resolve(fallbackPath);
}

/**
 * Loads and validates optional `bot-world.local.json`.
 * Returns an empty avoid list when the file does not exist (`ENOENT`); throws on
 * malformed JSON, schema violations, or filesystem read errors.
 */
export async function loadBotWorldLocalConfig(
  filePath: string = DEFAULT_LOCAL_CONFIG_FILE,
): Promise<BotWorldLocalConfig> {
  const parsed = await readConfigJsonObjectIfPresent(filePath, "bot-world local config");
  if (parsed === null) {
    return { reservedFallbackPorts: new Set<number>() };
  }
  return parseBotWorldLocalConfig(parsed);
}
