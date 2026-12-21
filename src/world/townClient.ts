import type { BuildLogEntry } from "../server/buildLogStore.ts";
import type { BotPersona } from "../server/personaStore.ts";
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
const DEFAULT_BUILD_LOG_FETCH_LIMIT = 50;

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

type PersonasFetchResult =
  | { readonly ok: true; readonly personas: ReadonlyMap<string, BotPersona> }
  | { readonly ok: false };

type BuildLogFetchResult =
  | { readonly ok: true; readonly entries: readonly BuildLogEntry[] }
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

/**
 * Fetches `GET /api/town` and returns whether the fetch and envelope parse succeeded.
 * Network errors, non-OK statuses, or malformed envelopes are reported via `onError`
 * without throwing.
 */
async function fetchTownOutcome(options: FetchTownOptions = {}): Promise<TownFetchOutcome> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = options.url ?? TOWN_API_URL;
  try {
    const response = await fetchImpl(url, { cache: "no-store" });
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

/**
 * Fetches `GET /api/personas` and validates the returned persona map.
 * Network errors, non-OK statuses, or malformed payloads report via `onError` and return `{ ok: false }`.
 */
export async function fetchPersonas(
  options: FetchPersonasOptions = {},
): Promise<PersonasFetchResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = options.url ?? PERSONAS_API_URL;
  try {
    const response = await fetchImpl(url, { cache: "no-store" });
    if (!response.ok) {
      reportClientError("/api/personas", options.onError, new Error(`Personas HTTP ${response.status}`));
      return { ok: false };
    }
    const raw: unknown = await response.json();
    return { ok: true, personas: parsePersonasApiResponse(raw) };
  } catch (error) {
    reportClientError("/api/personas", options.onError, error);
    return { ok: false };
  }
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
    let reason: string | undefined;
    if (item.reason !== undefined) {
      reason = parseRequiredString(item.reason, `buildLog[${i}].reason`);
    }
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
  const fetchImpl = options.fetchImpl ?? fetch;
  const limit = options.limit ?? DEFAULT_BUILD_LOG_FETCH_LIMIT;
  const baseUrl = options.url ?? BUILD_LOG_API_URL;
  const separator = baseUrl.includes("?") ? "&" : "?";
  const url = `${baseUrl}${separator}limit=${encodeURIComponent(String(limit))}`;
  try {
    const response = await fetchImpl(url, { cache: "no-store" });
    if (!response.ok) {
      reportClientError("/api/build-log", options.onError, new Error(`Build log HTTP ${response.status}`));
      return { ok: false };
    }
    const raw: unknown = await response.json();
    return { ok: true, entries: parseBuildLogApiResponse(raw) };
  } catch (error) {
    reportClientError("/api/build-log", options.onError, error);
    return { ok: false };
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
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = options.url ?? TOWN_API_URL;

  const response = await fetchImpl(url, {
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
