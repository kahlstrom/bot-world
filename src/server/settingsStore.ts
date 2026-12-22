import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { parseJsonObject } from "../feed/parse.ts";
import { isErrnoWithCode } from "../feed/persistence.ts";
import {
  DEFAULT_PROVIDER_LABELS,
  type FeedProviderConfig,
  type FeedProviderType,
} from "../feed/provider.ts";
import { isRecord } from "../shared/isRecord.ts";
import { writeFileAtomic } from "./atomicWrite.ts";
import {
  DEFAULT_DAILY_ENCOUNTER_CAP,
  MAX_SOCIAL_DAILY_CAP,
  MIN_SOCIAL_DAILY_CAP,
  MIN_SOCIAL_INTERVAL_MS,
} from "./socialStore.ts";

export {
  MAX_SOCIAL_DAILY_CAP,
  MIN_SOCIAL_DAILY_CAP,
  MIN_SOCIAL_INTERVAL_MS,
};

/** Default persistence path (`data/bot-world.settings.json` in the project root, gitignored). */
export const DEFAULT_SETTINGS_FILE = resolve(
  fileURLToPath(new URL("../../data/bot-world.settings.json", import.meta.url)),
);

const TOGGLEABLE_PROVIDER_TYPES = ["grok", "orca", "openbot", "hermes"] as const;

type ToggleableProviderType = (typeof TOGGLEABLE_PROVIDER_TYPES)[number];

const ALLOWED_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(["providers", "social", "hud"]);
const ALLOWED_PROVIDER_KEYS: ReadonlySet<string> = new Set(TOGGLEABLE_PROVIDER_TYPES);
const ALLOWED_SOCIAL_KEYS: ReadonlySet<string> = new Set(["dailyCap"]);
const ALLOWED_HUD_KEYS: ReadonlySet<string> = new Set(["showWorldLog", "showTownSocial"]);

export interface BotWorldSettings {
  readonly providers: {
    readonly grok: boolean;
    readonly orca: boolean;
    readonly openbot: boolean;
    readonly hermes: boolean;
  };
  readonly social: {
    /** Allowed social interactions per day: 0 = disabled ("none"), up to 288 (1 every 5 minutes). */
    readonly dailyCap: number;
  };
  readonly hud: {
    readonly showWorldLog: boolean;
    readonly showTownSocial: boolean;
  };
}

interface BotWorldSettingsPatch {
  readonly providers?: Partial<BotWorldSettings["providers"]>;
  readonly social?: Partial<BotWorldSettings["social"]>;
  readonly hud?: Partial<BotWorldSettings["hud"]>;
}

interface SettingsStoreOptions {
  readonly defaultFeedProviders?: readonly FeedProviderConfig[];
}

interface SettingsStore {
  readonly filePath: string;
  readonly read: () => Promise<BotWorldSettings>;
  readonly readWithSource: () => Promise<{
    readonly settings: BotWorldSettings;
    readonly fromFile: boolean;
  }>;
  readonly patch: (rawPatch: unknown) => Promise<BotWorldSettings>;
}

/** Error thrown when `data/bot-world.settings.json` or a `PATCH /api/settings` payload fails validation. */
export class SettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsValidationError";
  }
}

/** Type guard for the four feed provider types toggleable via Bot World settings. */
export function isToggleableProviderType(type: FeedProviderType): type is ToggleableProviderType {
  return type === "grok" || type === "orca" || type === "openbot" || type === "hermes";
}

function assertAllowedKeys(
  raw: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      throw new SettingsValidationError(`Invalid ${context}: unknown key "${key}"`);
    }
  }
}

function parseBooleanField(raw: unknown, fieldName: string, context: string): boolean {
  if (typeof raw !== "boolean") {
    throw new SettingsValidationError(`Invalid ${context}.${fieldName}: expected boolean`);
  }
  return raw;
}

function parseDailyCap(raw: unknown, context: string): number {
  if (
    typeof raw !== "number" ||
    !Number.isSafeInteger(raw) ||
    raw < MIN_SOCIAL_DAILY_CAP ||
    raw > MAX_SOCIAL_DAILY_CAP
  ) {
    throw new SettingsValidationError(
      `Invalid ${context}.dailyCap: expected integer between ${MIN_SOCIAL_DAILY_CAP} and ${MAX_SOCIAL_DAILY_CAP}`,
    );
  }
  return raw;
}

function parseProvidersFull(raw: unknown, context: string): BotWorldSettings["providers"] {
  if (!isRecord(raw)) {
    throw new SettingsValidationError(`Invalid ${context}.providers: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_PROVIDER_KEYS, `${context}.providers`);
  return {
    grok: parseBooleanField(raw.grok, "grok", `${context}.providers`),
    orca: parseBooleanField(raw.orca, "orca", `${context}.providers`),
    openbot: parseBooleanField(raw.openbot, "openbot", `${context}.providers`),
    hermes: parseBooleanField(raw.hermes, "hermes", `${context}.providers`),
  };
}

function parseSocialFull(raw: unknown, context: string): BotWorldSettings["social"] {
  if (!isRecord(raw)) {
    throw new SettingsValidationError(`Invalid ${context}.social: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_SOCIAL_KEYS, `${context}.social`);
  return {
    dailyCap: parseDailyCap(raw.dailyCap, `${context}.social`),
  };
}

function parseHudFull(raw: unknown, context: string): BotWorldSettings["hud"] {
  if (!isRecord(raw)) {
    throw new SettingsValidationError(`Invalid ${context}.hud: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_HUD_KEYS, `${context}.hud`);
  return {
    showWorldLog: parseBooleanField(raw.showWorldLog, "showWorldLog", `${context}.hud`),
    showTownSocial: parseBooleanField(raw.showTownSocial, "showTownSocial", `${context}.hud`),
  };
}

/** Validates a complete persisted `BotWorldSettings` JSON object. */
function parseBotWorldSettings(
  raw: unknown,
  context: string = "settings",
): BotWorldSettings {
  if (!isRecord(raw)) {
    throw new SettingsValidationError(`Invalid ${context}: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_TOP_LEVEL_KEYS, context);
  return {
    providers: parseProvidersFull(raw.providers, context),
    social: parseSocialFull(raw.social, context),
    hud: parseHudFull(raw.hud, context),
  };
}

function parseProvidersPatch(
  raw: unknown,
  context: string,
): Partial<BotWorldSettings["providers"]> {
  if (!isRecord(raw)) {
    throw new SettingsValidationError(`Invalid ${context}.providers: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_PROVIDER_KEYS, `${context}.providers`);
  const patch: {
    grok?: boolean;
    orca?: boolean;
    openbot?: boolean;
    hermes?: boolean;
  } = {};
  for (const key of TOGGLEABLE_PROVIDER_TYPES) {
    if (Object.hasOwn(raw, key)) {
      patch[key] = parseBooleanField(raw[key], key, `${context}.providers`);
    }
  }
  return patch;
}

function parseSocialPatch(raw: unknown, context: string): Partial<BotWorldSettings["social"]> {
  if (!isRecord(raw)) {
    throw new SettingsValidationError(`Invalid ${context}.social: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_SOCIAL_KEYS, `${context}.social`);
  const patch: { dailyCap?: number } = {};
  if (Object.hasOwn(raw, "dailyCap")) {
    patch.dailyCap = parseDailyCap(raw.dailyCap, `${context}.social`);
  }
  return patch;
}

function parseHudPatch(raw: unknown, context: string): Partial<BotWorldSettings["hud"]> {
  if (!isRecord(raw)) {
    throw new SettingsValidationError(`Invalid ${context}.hud: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_HUD_KEYS, `${context}.hud`);
  const patch: { showWorldLog?: boolean; showTownSocial?: boolean } = {};
  if (Object.hasOwn(raw, "showWorldLog")) {
    patch.showWorldLog = parseBooleanField(raw.showWorldLog, "showWorldLog", `${context}.hud`);
  }
  if (Object.hasOwn(raw, "showTownSocial")) {
    patch.showTownSocial = parseBooleanField(
      raw.showTownSocial,
      "showTownSocial",
      `${context}.hud`,
    );
  }
  return patch;
}

/**
 * Validates a partial settings patch (for `PATCH /api/settings`).
 * Rejects unknown keys at every level, non-booleans, and non-integer or
 * out-of-range `dailyCap` values (`< 0` or `> 288`).
 */
export function parseBotWorldSettingsPatch(
  raw: unknown,
  context: string = "settings patch",
): BotWorldSettingsPatch {
  if (!isRecord(raw)) {
    throw new SettingsValidationError(`Invalid ${context}: expected JSON object`);
  }
  assertAllowedKeys(raw, ALLOWED_TOP_LEVEL_KEYS, context);

  const providers = Object.hasOwn(raw, "providers")
    ? parseProvidersPatch(raw.providers, context)
    : undefined;
  const social = Object.hasOwn(raw, "social")
    ? parseSocialPatch(raw.social, context)
    : undefined;
  const hud = Object.hasOwn(raw, "hud") ? parseHudPatch(raw.hud, context) : undefined;

  return {
    ...(providers !== undefined ? { providers } : {}),
    ...(social !== undefined ? { social } : {}),
    ...(hud !== undefined ? { hud } : {}),
  };
}

/**
 * Derives initial toggleable provider defaults from `bot-world.config.json`'s
 * `feedProviders`. When `feedProviders` is omitted, defaults to Grok only.
 */
function deriveDefaultProvidersFromConfig(
  feedProviders?: readonly FeedProviderConfig[],
): BotWorldSettings["providers"] {
  if (feedProviders === undefined) {
    return { grok: true, orca: false, openbot: false, hermes: false };
  }
  const defaults = {
    grok: false,
    orca: false,
    openbot: false,
    hermes: false,
  };
  for (const entry of feedProviders) {
    if (isToggleableProviderType(entry.type) && entry.enabled) {
      defaults[entry.type] = true;
    }
  }
  return defaults;
}

/** Creates default `BotWorldSettings`, optionally seeding provider toggles from base config. */
function createDefaultSettings(
  feedProviders?: readonly FeedProviderConfig[],
): BotWorldSettings {
  return {
    providers: deriveDefaultProvidersFromConfig(feedProviders),
    social: {
      dailyCap: DEFAULT_DAILY_ENCOUNTER_CAP,
    },
    hud: {
      showWorldLog: false,
      showTownSocial: true,
    },
  };
}

/**
 * Overlays `settings.providers` toggles onto base `bot-world.config.json` `feedProviders`:
 * - Enabled toggleable providers preserve custom `dataDir`/`label`/`id` from base config,
 *   or synthesize a standard default entry when absent from base config.
 * - Disabled toggleable providers are omitted.
 * - Non-toggleable providers (such as `http-push`) are preserved untouched.
 */
export function buildEffectiveFeedProviders(
  baseFeedProviders: readonly FeedProviderConfig[],
  settingsProviders: BotWorldSettings["providers"],
): FeedProviderConfig[] {
  const configuredTypes = new Set<ToggleableProviderType>();
  const hasEnabledBaseEntry = new Set<ToggleableProviderType>();

  for (const entry of baseFeedProviders) {
    if (isToggleableProviderType(entry.type)) {
      configuredTypes.add(entry.type);
      if (entry.enabled) {
        hasEnabledBaseEntry.add(entry.type);
      }
    }
  }

  const effective: FeedProviderConfig[] = [];
  for (const entry of baseFeedProviders) {
    if (!isToggleableProviderType(entry.type)) {
      effective.push(entry);
      continue;
    }
    if (!settingsProviders[entry.type]) {
      continue;
    }
    if (hasEnabledBaseEntry.has(entry.type)) {
      if (entry.enabled) {
        effective.push(entry);
      }
    } else {
      effective.push({ ...entry, enabled: true });
    }
  }

  for (const type of TOGGLEABLE_PROVIDER_TYPES) {
    if (settingsProviders[type] && !configuredTypes.has(type)) {
      effective.push({
        type,
        id: type,
        label: DEFAULT_PROVIDER_LABELS[type],
        enabled: true,
      });
    }
  }

  return effective;
}

function mergeSettings(
  current: BotWorldSettings,
  patch: BotWorldSettingsPatch,
): BotWorldSettings {
  return {
    providers: {
      ...current.providers,
      ...(patch.providers ?? {}),
    },
    social: {
      ...current.social,
      ...(patch.social ?? {}),
    },
    hud: {
      ...current.hud,
      ...(patch.hud ?? {}),
    },
  };
}

async function readSettingsFile(
  filePath: string,
  defaultFeedProviders?: readonly FeedProviderConfig[],
): Promise<{ readonly settings: BotWorldSettings; readonly fromFile: boolean }> {
  let rawText: string;
  try {
    rawText = await readFile(filePath, "utf8");
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return {
        settings: createDefaultSettings(defaultFeedProviders),
        fromFile: false,
      };
    }
    throw error;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonObject(rawText, "settings store");
  } catch (error) {
    throw new SettingsValidationError(
      error instanceof Error ? error.message : "Invalid settings store JSON",
    );
  }

  return {
    settings: parseBotWorldSettings(parsed, "settings store"),
    fromFile: true,
  };
}

async function writeSettingsFileAtomic(
  filePath: string,
  settings: BotWorldSettings,
): Promise<void> {
  const payload = `${JSON.stringify(settings, null, 2)}\n`;
  await writeFileAtomic(filePath, payload);
}

/**
 * Creates a file-backed settings store persisted in `data/bot-world.settings.json`,
 * written atomically via temp file + rename in the same directory.
 */
export function createSettingsStore(
  filePath: string = DEFAULT_SETTINGS_FILE,
  options: SettingsStoreOptions = {},
): SettingsStore {
  const resolvedPath = resolve(filePath);
  const defaultFeedProviders = options.defaultFeedProviders;
  let writeQueue: Promise<void> = Promise.resolve();

  const readWithSource = async (): Promise<{
    readonly settings: BotWorldSettings;
    readonly fromFile: boolean;
  }> => await readSettingsFile(resolvedPath, defaultFeedProviders);

  const read = async (): Promise<BotWorldSettings> => (await readWithSource()).settings;

  const patch = (rawPatch: unknown): Promise<BotWorldSettings> => {
    let validatedPatch: BotWorldSettingsPatch;
    try {
      validatedPatch = parseBotWorldSettingsPatch(rawPatch);
    } catch (error) {
      return Promise.reject(error);
    }

    const run = writeQueue.then(async () => {
      const { settings: current } = await readSettingsFile(resolvedPath, defaultFeedProviders);
      const next = mergeSettings(current, validatedPatch);
      await writeSettingsFileAtomic(resolvedPath, next);
      return next;
    });

    writeQueue = run.then(
      () => undefined,
      () => undefined,
    );

    return run;
  };

  return {
    filePath: resolvedPath,
    read,
    readWithSource,
    patch,
  };
}
