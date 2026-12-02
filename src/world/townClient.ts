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
      readonly spec: null;
      readonly warning: boolean;
    };

interface FetchTownOptions {
  readonly fetchImpl?: typeof fetch;
  readonly url?: string;
  readonly onError?: (error: unknown) => void;
}

interface SaveTownOptions {
  readonly fetchImpl?: typeof fetch;
  readonly url?: string;
}

interface TownLoaderTarget {
  readonly setTownSpec: (spec: AnyTownSpec | null) => void;
  readonly setTownLoadWarning: (visible: boolean) => void;
}

interface TownLoader {
  readonly reloadTown: () => Promise<TownStateResult>;
  readonly dispose: () => void;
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

function reportTownLoadError(
  onError: ((error: unknown) => void) | undefined,
  error: unknown,
): void {
  if (onError === undefined) {
    console.error("Failed to load /api/town:", error);
    return;
  }
  try {
    onError(error);
  } catch (callbackError) {
    console.error("Failed to load /api/town:", error, callbackError);
  }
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

/**
 * Fetches `GET /api/town` and returns a safe `TownStateResult`.
 * Network errors, non-OK statuses, or malformed payloads fall back to the default town
 * without throwing.
 */
async function fetchTownState(
  options: FetchTownOptions = {},
): Promise<TownStateResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = options.url ?? TOWN_API_URL;
  try {
    const response = await fetchImpl(url, { cache: "no-store" });
    if (!response.ok) {
      reportTownLoadError(options.onError, new Error(`Town HTTP ${response.status}`));
      return { kind: "default", spec: null, warning: false };
    }
    const raw: unknown = await response.json();
    return parseTownApiResponse(raw);
  } catch (error) {
    reportTownLoadError(options.onError, error);
    return { kind: "default", spec: null, warning: false };
  }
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

  const reloadTown = async (): Promise<TownStateResult> => {
    if (disposed) {
      return { kind: "default", spec: null, warning: false };
    }
    const currentGeneration = ++generation;
    const result = await fetchTownState(options);
    if (disposed || currentGeneration !== generation) {
      return result;
    }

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

  const dispose = (): void => {
    disposed = true;
    generation += 1;
  };

  return { reloadTown, dispose };
}
