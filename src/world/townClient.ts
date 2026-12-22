import type { BuildLogEntry } from "../server/buildLogStore.ts";
import type { OrganicSocialOverview } from "../server/organicSocial.ts";
import type { BotPersona } from "../server/personaStore.ts";
import type { BotWorldSettings } from "../server/settingsStore.ts";
import type {
  SocialArtifact,
  SocialBulletinPin,
  SocialEncounter,
  SocialGathering,
} from "../server/socialStore.ts";
import { isRecord } from "../shared/isRecord.ts";
import {
  TownSpecValidationError,
  isFreeformTownSpec,
  isFreeformTownSpecCandidate,
  validateFreeformTownSpec,
  validateTownSpec,
  type FreeformTownSpec,
  type TownSpec,
} from "./townSpec.ts";

const TOWN_API_URL = "/api/town";
const PERSONAS_API_URL = "/api/personas";
const BUILD_LOG_API_URL = "/api/build-log";
const ORGANIC_SOCIAL_API_URL = "/api/organic/social";
const SETTINGS_API_URL = "/api/settings";
const DEFAULT_BUILD_LOG_FETCH_LIMIT = 50;

/** Minimum allowed social daily encounter cap (`0` = disabled). */
export const MIN_SOCIAL_DAILY_CAP = 0;

/** Maximum allowed social daily encounter cap (`288` = up to 1 every 5 minutes). */
export const MAX_SOCIAL_DAILY_CAP = 288;

/** Default client-side settings used before `/api/settings` hydrates. */
export const DEFAULT_BOT_WORLD_SETTINGS: BotWorldSettings = {
  providers: {
    grok: true,
    orca: false,
    openbot: false,
    hermes: false,
  },
  social: {
    dailyCap: 3,
  },
  hud: {
    showWorldLog: false,
    showTownSocial: true,
  },
};

/** Partial update payload accepted by `PATCH /api/settings`. */
export interface BotWorldSettingsPatch {
  readonly providers?: Partial<BotWorldSettings["providers"]>;
  readonly social?: Partial<BotWorldSettings["social"]>;
  readonly hud?: Partial<BotWorldSettings["hud"]>;
}

type AnyTownSpec = TownSpec | FreeformTownSpec;

function parseValidatedTownSpec(raw: unknown): AnyTownSpec {
  if (isFreeformTownSpecCandidate(raw)) {
    return validateFreeformTownSpec(raw);
  }
  return validateTownSpec(raw);
}

/** Parsed outcome of loading the town specification from `GET /api/town`. */
type TownStateResult =
  | {
      readonly kind: "saved";
      readonly spec: AnyTownSpec;
      readonly warning: false;
    }
  | {
      readonly kind: "default";
      readonly spec: AnyTownSpec | null;
      readonly warning: boolean;
    };

interface FetchTownOptions {
  readonly fetchImpl?: typeof fetch;
  readonly url?: string;
  readonly onError?: (error: unknown) => void;
  readonly shouldApply?: () => boolean;
}

interface SaveTownOptions {
  readonly fetchImpl?: typeof fetch;
  readonly url?: string;
}

interface FetchPersonasOptions {
  readonly fetchImpl?: typeof fetch;
  readonly url?: string;
  readonly onError?: (error: unknown) => void;
}

interface FetchBuildLogOptions {
  readonly fetchImpl?: typeof fetch;
  readonly url?: string;
  readonly limit?: number;
  readonly onError?: (error: unknown) => void;
}

interface FetchOrganicSocialOptions {
  readonly fetchImpl?: typeof fetch;
  readonly url?: string;
  readonly limit?: number;
  readonly onError?: (error: unknown) => void;
}

interface FetchSettingsOptions {
  readonly fetchImpl?: typeof fetch;
  readonly url?: string;
  readonly onError?: (error: unknown) => void;
}

interface PatchSettingsOptions {
  readonly fetchImpl?: typeof fetch;
  readonly url?: string;
}

type PersonasFetchResult =
  | { readonly ok: true; readonly personas: ReadonlyMap<string, BotPersona> }
  | { readonly ok: false };

type BuildLogFetchResult =
  | { readonly ok: true; readonly entries: readonly BuildLogEntry[] }
  | { readonly ok: false };

type OrganicSocialFetchResult =
  | { readonly ok: true; readonly overview: OrganicSocialOverview }
  | { readonly ok: false };

type SettingsFetchResult =
  | { readonly ok: true; readonly settings: BotWorldSettings }
  | { readonly ok: false };

type LiveTownReloadOutcome =
  | { readonly status: "applied"; readonly result: TownStateResult }
  | { readonly status: "deferred" }
  | { readonly status: "failed" }
  | { readonly status: "superseded" };

interface TownLoaderTarget {
  readonly setTownSpec: (spec: AnyTownSpec | null) => void;
  readonly setTownLoadWarning: (visible: boolean) => void;
}

interface TownLoader {
  readonly reloadTown: () => Promise<TownStateResult>;
  readonly reloadTownLive: () => Promise<LiveTownReloadOutcome>;
  readonly dispose: () => void;
}

interface TownRevisionSyncState {
  readonly appliedRevision: number | null;
  readonly latestRevision: number | null;
  readonly reloadPending: boolean;
}

interface TownRevisionSync {
  readonly observeRevision: (revision: number | undefined, editActive: boolean) => boolean;
  readonly markReloadApplied: (revision: number) => void;
  readonly markReloadDeferred: () => void;
  readonly shouldReloadOnEditExit: () => boolean;
  readonly getState: () => TownRevisionSyncState;
}

/**
 * Validates raw JSON from `GET /api/town` into a safe `TownStateResult`.
 * Never retains raw server error details or file contents on the warning path.
 */
function parseTownApiResponse(raw: unknown): TownStateResult {
  if (!isRecord(raw)) {
    throw new Error("Invalid /api/town response: expected JSON object");
  }

  if (typeof raw.error === "string" && raw.error.trim().length > 0) {
    if (raw.spec !== null && raw.spec !== undefined) {
      try {
        return { kind: "default", spec: parseValidatedTownSpec(raw.spec), warning: true };
      } catch (error) {
        if (error instanceof TownSpecValidationError) {
          return { kind: "default", spec: null, warning: true };
        }
        throw error;
      }
    }
    return { kind: "default", spec: null, warning: true };
  }
  if (raw.error !== null && raw.error !== undefined) {
    throw new Error("Invalid /api/town response: error must be string or null");
  }

  if (raw.spec === null) {
    return { kind: "default", spec: null, warning: false };
  }

  try {
    const spec = parseValidatedTownSpec(raw.spec);
    return { kind: "saved", spec, warning: false };
  } catch (error) {
    if (error instanceof TownSpecValidationError) {
      return { kind: "default", spec: null, warning: true };
    }
    throw error;
  }
}

function reportClientError(
  label: string,
  onError: ((error: unknown) => void) | undefined,
  error: unknown,
): void {
  if (onError === undefined) {
    console.error(`Failed to load ${label}:`, error);
    return;
  }
  try {
    onError(error);
  } catch (callbackError) {
    console.error(`Failed to load ${label}:`, error, callbackError);
  }
}

function reportTownLoadError(
  onError: ((error: unknown) => void) | undefined,
  error: unknown,
): void {
  reportClientError("/api/town", onError, error);
}

/**
 * Safely resets the renderer target to the default town with the load-warning
 * banner visible, reporting any fallback errors without throwing.
 */
export function applyDefaultTownFallback(
  target: TownLoaderTarget,
  onError?: (error: unknown) => void,
): void {
  try {
    target.setTownSpec(null);
  } catch (fallbackError) {
    reportTownLoadError(onError, fallbackError);
  }
  try {
    target.setTownLoadWarning(true);
  } catch (warningError) {
    reportTownLoadError(onError, warningError);
  }
}

type TownFetchOutcome =
  | { readonly ok: true; readonly result: TownStateResult }
  | { readonly ok: false };

function invokeFetch(
  fetchImpl: typeof fetch | undefined,
  ...args: Parameters<typeof fetch>
): ReturnType<typeof fetch> {
  if (fetchImpl === undefined || fetchImpl === globalThis.fetch) {
    return globalThis.fetch(...args);
  }
  return fetchImpl(...args);
}

/**
 * Fetches `GET /api/town` and returns whether the fetch and envelope parse succeeded.
 * Network errors, non-OK statuses, or malformed envelopes are reported via `onError`
 * without throwing.
 */
async function fetchTownOutcome(options: FetchTownOptions = {}): Promise<TownFetchOutcome> {
  const url = options.url ?? TOWN_API_URL;
  try {
    const response = await invokeFetch(options.fetchImpl, url, { cache: "no-store" });
    if (!response.ok) {
      reportTownLoadError(options.onError, new Error(`Town HTTP ${response.status}`));
      return { ok: false };
    }
    const raw: unknown = await response.json();
    return { ok: true, result: parseTownApiResponse(raw) };
  } catch (error) {
    reportTownLoadError(options.onError, error);
    return { ok: false };
  }
}

function parseNonNegativeSafeInt(raw: unknown, label: string): number {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
    return raw;
  }
  throw new Error(`Invalid ${label}: expected non-negative integer`);
}

function parseRequiredString(raw: unknown, label: string): string {
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw;
  }
  throw new Error(`Invalid ${label}: expected non-empty string`);
}

/** Validates raw JSON from `GET /api/personas` into a `Map<botId, BotPersona>`. */
function parsePersonasApiResponse(raw: unknown): ReadonlyMap<string, BotPersona> {
  if (!isRecord(raw)) {
    throw new Error("Invalid /api/personas response: expected JSON object");
  }
  const personas = new Map<string, BotPersona>();
  for (const [botId, entry] of Object.entries(raw)) {
    if (botId.trim().length === 0) {
      throw new Error("Invalid /api/personas response: empty bot id key");
    }
    if (!isRecord(entry)) {
      throw new Error(`Invalid persona for "${botId}": expected JSON object`);
    }
    const title = parseRequiredString(entry.title, `persona[${botId}].title`);
    const bio = parseRequiredString(entry.bio, `persona[${botId}].bio`);
    const criteria = parseRequiredString(entry.criteria, `persona[${botId}].criteria`);
    const updatedAt = parseNonNegativeSafeInt(entry.updatedAt, `persona[${botId}].updatedAt`);
    personas.set(botId, { title, bio, criteria, updatedAt });
  }
  return personas;
}

async function fetchValidatedJson<T>(options: {
  readonly fetchImpl: typeof fetch | undefined;
  readonly url: string;
  readonly label: string;
  readonly httpErrorPrefix: string;
  readonly parse: (raw: unknown) => T;
  readonly onError: ((error: unknown) => void) | undefined;
}): Promise<{ readonly ok: true; readonly data: T } | { readonly ok: false }> {
  try {
    const response = await invokeFetch(options.fetchImpl, options.url, { cache: "no-store" });
    if (!response.ok) {
      reportClientError(
        options.label,
        options.onError,
        new Error(`${options.httpErrorPrefix} HTTP ${response.status}`),
      );
      return { ok: false };
    }
    const raw: unknown = await response.json();
    return { ok: true, data: options.parse(raw) };
  } catch (error) {
    reportClientError(options.label, options.onError, error);
    return { ok: false };
  }
}

function appendLimitQuery(baseUrl: string, limit: number): string {
  const separator = baseUrl.includes("?") ? "&" : "?";
  return `${baseUrl}${separator}limit=${encodeURIComponent(String(limit))}`;
}

function parseOptionalString(raw: unknown, label: string): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return parseRequiredString(raw, label);
}

function parseStringArray(raw: unknown, label: string): readonly string[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Invalid ${label}: expected array`);
  }
  const values: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    values.push(parseRequiredString(raw[i], `${label}[${i}]`));
  }
  return values;
}

/**
 * Fetches `GET /api/personas` and validates the returned persona map.
 * Network errors, non-OK statuses, or malformed payloads report via `onError` and return `{ ok: false }`.
 */
export async function fetchPersonas(
  options: FetchPersonasOptions = {},
): Promise<PersonasFetchResult> {
  const result = await fetchValidatedJson({
    fetchImpl: options.fetchImpl,
    url: options.url ?? PERSONAS_API_URL,
    label: "/api/personas",
    httpErrorPrefix: "Personas",
    parse: parsePersonasApiResponse,
    onError: options.onError,
  });
  return result.ok ? { ok: true, personas: result.data } : { ok: false };
}

/** Validates raw JSON from `GET /api/build-log` into a list of `BuildLogEntry` items. */
function parseBuildLogApiResponse(raw: unknown): readonly BuildLogEntry[] {
  if (!Array.isArray(raw)) {
    throw new Error("Invalid /api/build-log response: expected JSON array");
  }
  const entries: BuildLogEntry[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item: unknown = raw[i];
    if (!isRecord(item)) {
      throw new Error(`Invalid build-log entry at index ${i}: expected JSON object`);
    }
    const id = parseRequiredString(item.id, `buildLog[${i}].id`);
    const timestamp = parseNonNegativeSafeInt(item.timestamp, `buildLog[${i}].timestamp`);
    const botId = parseRequiredString(item.botId, `buildLog[${i}].botId`);
    const action = parseRequiredString(item.action, `buildLog[${i}].action`);
    const summary = parseRequiredString(item.summary, `buildLog[${i}].summary`);
    const reason = parseOptionalString(item.reason, `buildLog[${i}].reason`);
    let revision: number | undefined;
    if (item.revision !== undefined) {
      revision = parseNonNegativeSafeInt(item.revision, `buildLog[${i}].revision`);
    }
    entries.push({
      id,
      timestamp,
      botId,
      action,
      summary,
      ...(reason !== undefined ? { reason } : {}),
      ...(revision !== undefined ? { revision } : {}),
    });
  }
  return entries;
}

/**
 * Fetches recent build-log entries from `GET /api/build-log`.
 * Network errors, non-OK statuses, or malformed payloads report via `onError` and return `{ ok: false }`.
 */
export async function fetchBuildLog(
  options: FetchBuildLogOptions = {},
): Promise<BuildLogFetchResult> {
  const limit = options.limit ?? DEFAULT_BUILD_LOG_FETCH_LIMIT;
  const baseUrl = options.url ?? BUILD_LOG_API_URL;
  const result = await fetchValidatedJson({
    fetchImpl: options.fetchImpl,
    url: appendLimitQuery(baseUrl, limit),
    label: "/api/build-log",
    httpErrorPrefix: "Build log",
    parse: parseBuildLogApiResponse,
    onError: options.onError,
  });
  return result.ok ? { ok: true, entries: result.data } : { ok: false };
}

function parseDailyBudget(raw: unknown): OrganicSocialOverview["dailyBudget"] {
  if (!isRecord(raw)) {
    throw new Error("Invalid dailyBudget: expected JSON object");
  }
  const dateKey = parseRequiredString(raw.dateKey, "dailyBudget.dateKey");
  const dailyCap = parseNonNegativeSafeInt(raw.dailyCap, "dailyBudget.dailyCap");
  const usedToday = parseNonNegativeSafeInt(raw.usedToday, "dailyBudget.usedToday");
  const remainingToday = parseNonNegativeSafeInt(raw.remainingToday, "dailyBudget.remainingToday");
  const lastEncounterAt =
    raw.lastEncounterAt === null
      ? null
      : parseNonNegativeSafeInt(raw.lastEncounterAt, "dailyBudget.lastEncounterAt");
  if (typeof raw.capReached !== "boolean") {
    throw new Error("Invalid dailyBudget.capReached: expected boolean");
  }
  return {
    dateKey,
    dailyCap,
    usedToday,
    remainingToday,
    lastEncounterAt,
    capReached: raw.capReached,
  };
}

function parseBulletinPins(raw: unknown): readonly SocialBulletinPin[] {
  if (!Array.isArray(raw)) {
    throw new Error("Invalid bulletinPins: expected JSON array");
  }
  return raw.map((item, i) => {
    if (!isRecord(item)) {
      throw new Error(`Invalid bulletinPins[${i}]: expected JSON object`);
    }
    const id = parseRequiredString(item.id, `bulletinPins[${i}].id`);
    const createdAt = parseNonNegativeSafeInt(item.createdAt, `bulletinPins[${i}].createdAt`);
    const authorBotId = parseRequiredString(item.authorBotId, `bulletinPins[${i}].authorBotId`);
    const regionLabel = parseOptionalString(item.regionLabel, `bulletinPins[${i}].regionLabel`);
    const text = parseRequiredString(item.text, `bulletinPins[${i}].text`);
    return {
      id,
      createdAt,
      authorBotId,
      ...(regionLabel !== undefined ? { regionLabel } : {}),
      text,
    };
  });
}

function parseEncounterTrace(
  raw: unknown,
  label: string,
): SocialEncounter["trace"] {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw === "string") {
    return parseRequiredString(raw, label);
  }
  if (!isRecord(raw)) {
    throw new Error(`Invalid ${label}: expected non-empty string or object`);
  }
  const normalized: Record<string, string | number | boolean> = {};
  const entries = Object.entries(raw);
  if (entries.length === 0) {
    throw new Error(`Invalid ${label}: expected non-empty object`);
  }
  for (const [key, value] of entries) {
    if (key.trim().length === 0) {
      throw new Error(`Invalid ${label}: empty key`);
    }
    if (typeof value === "string") {
      normalized[key] = parseRequiredString(value, `${label}.${key}`);
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new Error(`Invalid ${label}.${key}: expected finite number`);
      }
      normalized[key] = value;
    } else if (typeof value === "boolean") {
      normalized[key] = value;
    } else {
      throw new Error(`Invalid ${label}.${key}: expected string, number, or boolean`);
    }
  }
  return normalized;
}

function parseEncounters(raw: unknown): readonly SocialEncounter[] {
  if (!Array.isArray(raw)) {
    throw new Error("Invalid encounters: expected JSON array");
  }
  return raw.map((item, i) => {
    if (!isRecord(item)) {
      throw new Error(`Invalid encounters[${i}]: expected JSON object`);
    }
    const id = parseRequiredString(item.id, `encounters[${i}].id`);
    const timestamp = parseNonNegativeSafeInt(item.timestamp, `encounters[${i}].timestamp`);
    const regionLabel = parseOptionalString(item.regionLabel, `encounters[${i}].regionLabel`);
    const participantIds = parseStringArray(item.participantIds, `encounters[${i}].participantIds`);
    if (!Array.isArray(item.lines)) {
      throw new Error(`Invalid encounters[${i}].lines: expected array`);
    }
    const lines = item.lines.map((rawLine, lineIndex) => {
      if (!isRecord(rawLine)) {
        throw new Error(`Invalid encounters[${i}].lines[${lineIndex}]: expected JSON object`);
      }
      return {
        botId: parseRequiredString(rawLine.botId, `encounters[${i}].lines[${lineIndex}].botId`),
        text: parseRequiredString(rawLine.text, `encounters[${i}].lines[${lineIndex}].text`),
      };
    });
    const trace = parseEncounterTrace(item.trace, `encounters[${i}].trace`);
    return {
      id,
      timestamp,
      ...(regionLabel !== undefined ? { regionLabel } : {}),
      participantIds,
      lines,
      ...(trace !== undefined ? { trace } : {}),
    };
  });
}

function parseArtifacts(raw: unknown): readonly SocialArtifact[] {
  if (!Array.isArray(raw)) {
    throw new Error("Invalid artifacts: expected JSON array");
  }
  return raw.map((item, i) => {
    if (!isRecord(item)) {
      throw new Error(`Invalid artifacts[${i}]: expected JSON object`);
    }
    const id = parseRequiredString(item.id, `artifacts[${i}].id`);
    const name = parseRequiredString(item.name, `artifacts[${i}].name`);
    const holderBotId = parseRequiredString(item.holderBotId, `artifacts[${i}].holderBotId`);
    if (!Array.isArray(item.history)) {
      throw new Error(`Invalid artifacts[${i}].history: expected array`);
    }
    const history = item.history.map((rawEntry, hIndex) => {
      if (!isRecord(rawEntry)) {
        throw new Error(`Invalid artifacts[${i}].history[${hIndex}]: expected JSON object`);
      }
      return {
        timestamp: parseNonNegativeSafeInt(
          rawEntry.timestamp,
          `artifacts[${i}].history[${hIndex}].timestamp`,
        ),
        botId: parseRequiredString(rawEntry.botId, `artifacts[${i}].history[${hIndex}].botId`),
        note: parseRequiredString(rawEntry.note, `artifacts[${i}].history[${hIndex}].note`),
      };
    });
    return { id, name, holderBotId, history };
  });
}

function parseGatherings(raw: unknown): readonly SocialGathering[] {
  if (!Array.isArray(raw)) {
    throw new Error("Invalid gatherings: expected JSON array");
  }
  return raw.map((item, i) => {
    if (!isRecord(item)) {
      throw new Error(`Invalid gatherings[${i}]: expected JSON object`);
    }
    const id = parseRequiredString(item.id, `gatherings[${i}].id`);
    const createdAt = parseNonNegativeSafeInt(item.createdAt, `gatherings[${i}].createdAt`);
    const expiresAt = parseNonNegativeSafeInt(item.expiresAt, `gatherings[${i}].expiresAt`);
    const hostBotId = parseRequiredString(item.hostBotId, `gatherings[${i}].hostBotId`);
    const regionLabel = parseRequiredString(item.regionLabel, `gatherings[${i}].regionLabel`);
    const title = parseRequiredString(item.title, `gatherings[${i}].title`);
    const invitedBotIds = parseStringArray(item.invitedBotIds, `gatherings[${i}].invitedBotIds`);
    return { id, createdAt, expiresAt, hostBotId, regionLabel, title, invitedBotIds };
  });
}

function parseRelationshipTags(raw: unknown): OrganicSocialOverview["relationshipTags"] {
  if (!Array.isArray(raw)) {
    throw new Error("Invalid relationshipTags: expected JSON array");
  }
  return raw.map((item, i) => {
    if (!isRecord(item)) {
      throw new Error(`Invalid relationshipTags[${i}]: expected JSON object`);
    }
    const id = parseRequiredString(item.id, `relationshipTags[${i}].id`);
    const pairKey = parseRequiredString(item.pairKey, `relationshipTags[${i}].pairKey`);
    const botIds = parseStringArray(item.botIds, `relationshipTags[${i}].botIds`);
    const firstBotId = botIds[0];
    const secondBotId = botIds[1];
    if (botIds.length !== 2 || firstBotId === undefined || secondBotId === undefined) {
      throw new Error(`Invalid relationshipTags[${i}].botIds: expected 2 bot ids`);
    }
    const tag = parseRequiredString(item.tag, `relationshipTags[${i}].tag`);
    const updatedAt = parseNonNegativeSafeInt(item.updatedAt, `relationshipTags[${i}].updatedAt`);
    return { id, pairKey, botIds: [firstBotId, secondBotId] as const, tag, updatedAt };
  });
}

/** Validates raw JSON from `GET /api/organic/social` into an `OrganicSocialOverview`. */
function parseOrganicSocialApiResponse(raw: unknown): OrganicSocialOverview {
  if (!isRecord(raw)) {
    throw new Error("Invalid /api/organic/social response: expected JSON object");
  }
  if (raw.mode !== "organic") {
    throw new Error('Invalid /api/organic/social response: expected mode "organic"');
  }
  const generatedAt = parseNonNegativeSafeInt(raw.generatedAt, "generatedAt");
  return {
    mode: "organic",
    generatedAt,
    dailyBudget: parseDailyBudget(raw.dailyBudget),
    bulletinPins: parseBulletinPins(raw.bulletinPins),
    encounters: parseEncounters(raw.encounters),
    artifacts: parseArtifacts(raw.artifacts),
    gatherings: parseGatherings(raw.gatherings),
    relationshipTags: parseRelationshipTags(raw.relationshipTags),
  };
}

/**
 * Fetches organic social overview state from `GET /api/organic/social`.
 * Network errors, non-OK statuses, or malformed payloads report via `onError` and return `{ ok: false }`.
 */
export async function fetchOrganicSocial(
  options: FetchOrganicSocialOptions = {},
): Promise<OrganicSocialFetchResult> {
  const baseUrl = options.url ?? ORGANIC_SOCIAL_API_URL;
  const url = options.limit !== undefined ? appendLimitQuery(baseUrl, options.limit) : baseUrl;
  const result = await fetchValidatedJson({
    fetchImpl: options.fetchImpl,
    url,
    label: "/api/organic/social",
    httpErrorPrefix: "Organic social",
    parse: parseOrganicSocialApiResponse,
    onError: options.onError,
  });
  return result.ok ? { ok: true, overview: result.data } : { ok: false };
}

function parseBooleanField(raw: unknown, label: string): boolean {
  if (typeof raw === "boolean") {
    return raw;
  }
  throw new Error(`Invalid ${label}: expected boolean`);
}

function parseSettingsDailyCap(raw: unknown): number {
  if (
    typeof raw === "number" &&
    Number.isSafeInteger(raw) &&
    raw >= MIN_SOCIAL_DAILY_CAP &&
    raw <= MAX_SOCIAL_DAILY_CAP
  ) {
    return raw;
  }
  throw new Error(
    `Invalid social.dailyCap: expected integer between ${MIN_SOCIAL_DAILY_CAP} and ${MAX_SOCIAL_DAILY_CAP}`,
  );
}

/** Validates raw JSON from `GET` / `PATCH /api/settings` into a `BotWorldSettings` object. */
function parseSettingsApiResponse(raw: unknown): BotWorldSettings {
  if (!isRecord(raw)) {
    throw new Error("Invalid /api/settings response: expected JSON object");
  }
  if (!isRecord(raw.providers)) {
    throw new Error("Invalid /api/settings providers: expected JSON object");
  }
  if (!isRecord(raw.social)) {
    throw new Error("Invalid /api/settings social: expected JSON object");
  }
  if (!isRecord(raw.hud)) {
    throw new Error("Invalid /api/settings hud: expected JSON object");
  }
  return {
    providers: {
      grok: parseBooleanField(raw.providers.grok, "providers.grok"),
      orca: parseBooleanField(raw.providers.orca, "providers.orca"),
      openbot: parseBooleanField(raw.providers.openbot, "providers.openbot"),
      hermes: parseBooleanField(raw.providers.hermes, "providers.hermes"),
    },
    social: {
      dailyCap: parseSettingsDailyCap(raw.social.dailyCap),
    },
    hud: {
      showWorldLog: parseBooleanField(raw.hud.showWorldLog, "hud.showWorldLog"),
      showTownSocial: parseBooleanField(raw.hud.showTownSocial, "hud.showTownSocial"),
    },
  };
}

/**
 * Fetches persisted runtime settings from `GET /api/settings`.
 * Network errors, non-OK statuses, or malformed payloads report via `onError` and return `{ ok: false }`.
 */
export async function fetchSettings(
  options: FetchSettingsOptions = {},
): Promise<SettingsFetchResult> {
  const result = await fetchValidatedJson({
    fetchImpl: options.fetchImpl,
    url: options.url ?? SETTINGS_API_URL,
    label: "/api/settings",
    httpErrorPrefix: "Settings",
    parse: parseSettingsApiResponse,
    onError: options.onError,
  });
  return result.ok ? { ok: true, settings: result.data } : { ok: false };
}

/**
 * Persists a partial settings update via `PATCH /api/settings` and returns the
 * validated `BotWorldSettings` returned by the server.
 */
export async function patchSettings(
  patch: BotWorldSettingsPatch,
  options: PatchSettingsOptions = {},
): Promise<BotWorldSettings> {
  const url = options.url ?? SETTINGS_API_URL;
  const response = await invokeFetch(options.fetchImpl, url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });

  if (!response.ok) {
    throw new Error(await readSaveErrorMessage(response, "Settings update"));
  }

  let parsedBody: unknown;
  try {
    parsedBody = await response.json();
  } catch {
    throw new Error("Invalid server response");
  }

  try {
    return parseSettingsApiResponse(parsedBody);
  } catch {
    throw new Error("Invalid server response");
  }
}

/**
 * Tracks `/api/world`'s `townRevision` across polls, triggering a live `/api/town`
 * reload whenever the revision changes while deferring reloads during an active
 * Edit Map session until editing closes.
 */
export function createTownRevisionSync(): TownRevisionSync {
  let appliedRevision: number | null = null;
  let latestRevision: number | null = null;
  let reloadPending = false;

  const observeRevision = (revision: number | undefined, editActive: boolean): boolean => {
    if (revision === undefined || !Number.isSafeInteger(revision) || revision < 0) {
      return false;
    }
    if (appliedRevision === null && latestRevision === null) {
      appliedRevision = revision;
      latestRevision = revision;
      reloadPending = false;
      return false;
    }
    latestRevision = revision;
    if (revision !== appliedRevision) {
      reloadPending = true;
    }
    return reloadPending && !editActive;
  };

  const markReloadApplied = (revision: number): void => {
    appliedRevision = revision;
    if (latestRevision === null || revision === latestRevision) {
      reloadPending = false;
    }
  };

  const markReloadDeferred = (): void => {
    reloadPending = true;
  };

  const shouldReloadOnEditExit = (): boolean =>
    reloadPending || (latestRevision !== null && latestRevision !== appliedRevision);

  const getState = (): TownRevisionSyncState => ({
    appliedRevision,
    latestRevision,
    reloadPending,
  });

  return {
    observeRevision,
    markReloadApplied,
    markReloadDeferred,
    shouldReloadOnEditExit,
    getState,
  };
}

async function readSaveErrorMessage(response: Response, errorPrefix: string): Promise<string> {
  try {
    const raw: unknown = await response.json();
    if (isRecord(raw) && typeof raw.error === "string" && raw.error.trim().length > 0) {
      return raw.error.trim();
    }
  } catch {
    // Non-JSON error body; fall through to HTTP status message.
  }
  return `${errorPrefix} failed (HTTP ${response.status})`;
}

async function putTownPayload(
  payload: unknown,
  errorPrefix: string,
  options: SaveTownOptions,
): Promise<AnyTownSpec> {
  const url = options.url ?? TOWN_API_URL;

  const response = await invokeFetch(options.fetchImpl, url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(await readSaveErrorMessage(response, errorPrefix));
  }

  let parsedBody: unknown;
  try {
    parsedBody = await response.json();
  } catch {
    throw new Error("Invalid server response");
  }

  if (!isRecord(parsedBody) || !Object.hasOwn(parsedBody, "spec")) {
    throw new Error("Invalid server response");
  }

  try {
    return parseValidatedTownSpec(parsedBody.spec);
  } catch {
    throw new Error("Invalid server response");
  }
}

/**
 * Persists an edited town spec (Schema 4 `FreeformTownSpec` or legacy `TownSpec`) via
 * `PUT /api/town` with JSON content-type. Surfaces the server's error message on 4xx/5xx
 * responses and validates the saved spec returned by the server.
 */
export async function saveTownSpec(
  spec: AnyTownSpec,
  options: SaveTownOptions = {},
): Promise<AnyTownSpec> {
  const validatedInput = isFreeformTownSpec(spec)
    ? validateFreeformTownSpec(spec)
    : validateTownSpec(spec);
  return await putTownPayload({ spec: validatedInput }, "Save", options);
}

/**
 * Resets the persisted town layout to the default town and default size via
 * `PUT /api/town` with `{ "reset": true }`.
 */
export async function resetTown(options: SaveTownOptions = {}): Promise<AnyTownSpec> {
  return await putTownPayload({ reset: true }, "Reset", options);
}

/**
 * Creates a race-safe town loader that fetches `/api/town` on demand and applies the
 * resulting spec and load-warning banner state to the renderer target.
 */
export function createTownLoader(
  target: TownLoaderTarget,
  options: FetchTownOptions = {},
): TownLoader {
  let disposed = false;
  let generation = 0;

  const applyResult = (result: TownStateResult): TownStateResult => {
    try {
      target.setTownSpec(result.spec);
      target.setTownLoadWarning(result.warning);
      return result;
    } catch (error) {
      reportTownLoadError(options.onError, error);
      applyDefaultTownFallback(target, options.onError);
      return { kind: "default", spec: null, warning: true };
    }
  };

  const reloadTown = async (): Promise<TownStateResult> => {
    if (disposed) {
      return { kind: "default", spec: null, warning: false };
    }
    const currentGeneration = ++generation;
    const outcome = await fetchTownOutcome(options);
    const result: TownStateResult = outcome.ok
      ? outcome.result
      : { kind: "default", spec: null, warning: false };
    if (disposed || currentGeneration !== generation) {
      return result;
    }
    if (options.shouldApply !== undefined && !options.shouldApply()) {
      return result;
    }
    return applyResult(result);
  };

  const reloadTownLive = async (): Promise<LiveTownReloadOutcome> => {
    if (disposed) {
      return { status: "superseded" };
    }
    if (options.shouldApply !== undefined && !options.shouldApply()) {
      return { status: "deferred" };
    }
    const currentGeneration = ++generation;
    const outcome = await fetchTownOutcome(options);
    if (disposed || currentGeneration !== generation) {
      return { status: "superseded" };
    }
    if (!outcome.ok) {
      return { status: "failed" };
    }
    if (options.shouldApply !== undefined && !options.shouldApply()) {
      return { status: "deferred" };
    }
    const appliedResult = applyResult(outcome.result);
    return { status: "applied", result: appliedResult };
  };

  const dispose = (): void => {
    disposed = true;
    generation += 1;
  };

  return { reloadTown, reloadTownLive, dispose };
}
