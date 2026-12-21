import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { parseJsonObject } from "../feed/parse.ts";
import { isErrnoWithCode } from "../feed/persistence.ts";
import { isRecord } from "../shared/isRecord.ts";
import { tileKey, type TileCoord } from "../world/grid.ts";
import { writeFileAtomic } from "./atomicWrite.ts";
import { MAX_BOT_ID_LENGTH } from "./config.ts";
import { parseRequiredTextField } from "./storeValidation.ts";

/** Default organic-mode persistence path (`data/organic-ownership.json` in the project root, gitignored). */
export const DEFAULT_ORGANIC_OWNERSHIP_FILE = resolve(
  fileURLToPath(new URL("../../data/organic-ownership.json", import.meta.url)),
);

const ORGANIC_OWNERSHIP_SCHEMA_VERSION = 1;
const MAX_OWNERSHIP_KEY_LENGTH = 160;
const TILE_KEY_PATTERN = /^(\d+),(\d+)$/;
const EDGE_KEY_PATTERN = /^([NW]):(\d+),(\d+)$/;

const ALLOWED_ROOT_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "tiles",
  "items",
  "regions",
  "edges",
]);

/** Persisted per-bot ownership claims in organic mode. */
export interface OrganicOwnershipState {
  readonly schemaVersion: typeof ORGANIC_OWNERSHIP_SCHEMA_VERSION;
  readonly tiles: Readonly<Record<string, string>>;
  readonly items: Readonly<Record<string, string>>;
  readonly regions: Readonly<Record<string, string>>;
  readonly edges: Readonly<Record<string, string>>;
}

/** Store handle for reading and atomically writing organic ownership claims. */
interface OwnershipStore {
  readonly filePath: string;
  readonly readAll: () => Promise<OrganicOwnershipState>;
  readonly save: (state: OrganicOwnershipState) => Promise<OrganicOwnershipState>;
  readonly reset: () => Promise<OrganicOwnershipState>;
}

/** Error thrown when `data/organic-ownership.json` or an ownership state fails validation. */
export class OwnershipValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnershipValidationError";
  }
}

const createOwnershipError = (message: string): Error => new OwnershipValidationError(message);

function emptyOrganicOwnershipState(): OrganicOwnershipState {
  return {
    schemaVersion: ORGANIC_OWNERSHIP_SCHEMA_VERSION,
    tiles: {},
    items: {},
    regions: {},
    edges: {},
  };
}

/** Parses a non-negative integer `"x,y"` tile key, or returns `null` when malformed. */
export function parseTileKeyCoord(key: string): TileCoord | null {
  const match = TILE_KEY_PATTERN.exec(key);
  if (match === null) {
    return null;
  }
  const x = Number(match[1]);
  const y = Number(match[2]);
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || y < 0) {
    return null;
  }
  return { x, y };
}

/** Parses a canonical `"N:x,y"` or `"W:x,y"` wall/door edge key, or returns `null` when malformed. */
export function parseCanonicalEdgeKey(
  key: string,
): { readonly orientation: "N" | "W"; readonly x: number; readonly y: number } | null {
  const match = EDGE_KEY_PATTERN.exec(key);
  if (match === null) {
    return null;
  }
  const orientation = match[1];
  const x = Number(match[2]);
  const y = Number(match[3]);
  if (
    (orientation !== "N" && orientation !== "W") ||
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    x < 0 ||
    y < 0
  ) {
    return null;
  }
  return { orientation, x, y };
}

function parseOwnerMap(
  raw: unknown,
  fieldName: "tiles" | "items" | "regions" | "edges",
  context: string,
): Record<string, string> {
  if (!isRecord(raw)) {
    throw new OwnershipValidationError(`Invalid ${context}.${fieldName}: expected JSON object`);
  }
  const result: Record<string, string> = {};
  const entries = Object.entries(raw).sort(([a], [b]) => a.localeCompare(b));
  for (const [key, rawOwner] of entries) {
    if (
      key.includes("\0") ||
      /[\r\n]/.test(key) ||
      key.trim().length === 0 ||
      key.length > MAX_OWNERSHIP_KEY_LENGTH
    ) {
      throw new OwnershipValidationError(
        `Invalid ${context}.${fieldName} key: must be a non-empty single-line string`,
      );
    }
    if (fieldName === "tiles" && parseTileKeyCoord(key) === null) {
      throw new OwnershipValidationError(
        `Invalid ${context}.tiles key "${key}": expected "x,y" non-negative integers`,
      );
    }
    if (fieldName === "edges" && parseCanonicalEdgeKey(key) === null) {
      throw new OwnershipValidationError(
        `Invalid ${context}.edges key "${key}": expected "N:x,y" or "W:x,y" non-negative integers`,
      );
    }
    const ownerBotId = parseRequiredTextField(rawOwner, {
      fieldName: `${fieldName}[${key}]`,
      maxLength: MAX_BOT_ID_LENGTH,
      allowNewlines: false,
      context,
      createError: createOwnershipError,
    });
    result[key] = ownerBotId;
  }
  return result;
}

function parseOwnershipState(raw: unknown, context: string): OrganicOwnershipState {
  if (!isRecord(raw)) {
    throw new OwnershipValidationError(`Invalid ${context}: expected JSON object`);
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_ROOT_KEYS.has(key)) {
      throw new OwnershipValidationError(`Invalid ${context}: unknown key "${key}"`);
    }
  }
  if (raw.schemaVersion !== ORGANIC_OWNERSHIP_SCHEMA_VERSION) {
    throw new OwnershipValidationError(
      `Invalid ${context}.schemaVersion: expected ${ORGANIC_OWNERSHIP_SCHEMA_VERSION}`,
    );
  }
  const tiles = parseOwnerMap(raw.tiles, "tiles", context);
  const items = parseOwnerMap(raw.items, "items", context);
  const regions = parseOwnerMap(raw.regions, "regions", context);
  const edges =
    Object.hasOwn(raw, "edges") && raw.edges !== undefined
      ? parseOwnerMap(raw.edges, "edges", context)
      : {};

  return {
    schemaVersion: ORGANIC_OWNERSHIP_SCHEMA_VERSION,
    tiles,
    items,
    regions,
    edges,
  };
}

/**
 * Purely shifts claimed tile and edge coordinates by `(dx, dy)` when the organic
 * map expands north (`dy > 0`), west (`dx > 0`), or all directions (`dx > 0, dy > 0`).
 * Item and region claims are keyed by stable id and remain unchanged.
 */
export function shiftOrganicOwnership(
  state: OrganicOwnershipState,
  dx: number,
  dy: number,
): OrganicOwnershipState {
  if (!Number.isSafeInteger(dx) || !Number.isSafeInteger(dy) || dx < 0 || dy < 0) {
    throw new OwnershipValidationError(
      `Invalid ownership shift (${String(dx)}, ${String(dy)}): expected non-negative integers`,
    );
  }
  if (dx === 0 && dy === 0) {
    return state;
  }

  const shiftedTiles: Record<string, string> = {};
  for (const [key, owner] of Object.entries(state.tiles)) {
    const coord = parseTileKeyCoord(key);
    if (coord === null) {
      throw new OwnershipValidationError(`Invalid tile ownership key "${key}"`);
    }
    shiftedTiles[tileKey({ x: coord.x + dx, y: coord.y + dy })] = owner;
  }

  const shiftedEdges: Record<string, string> = {};
  for (const [key, owner] of Object.entries(state.edges)) {
    const edge = parseCanonicalEdgeKey(key);
    if (edge === null) {
      throw new OwnershipValidationError(`Invalid edge ownership key "${key}"`);
    }
    shiftedEdges[`${edge.orientation}:${edge.x + dx},${edge.y + dy}`] = owner;
  }

  return {
    schemaVersion: ORGANIC_OWNERSHIP_SCHEMA_VERSION,
    tiles: shiftedTiles,
    items: { ...state.items },
    regions: { ...state.regions },
    edges: shiftedEdges,
  };
}

async function readOwnershipFile(filePath: string): Promise<OrganicOwnershipState> {
  let rawText: string;
  try {
    rawText = await readFile(filePath, "utf8");
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return emptyOrganicOwnershipState();
    }
    throw error;
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonObject(rawText, "ownership store");
  } catch (error) {
    throw new OwnershipValidationError(
      error instanceof Error ? error.message : "Invalid ownership store JSON",
    );
  }

  return parseOwnershipState(parsed, "ownership store");
}

async function writeOwnershipFileAtomic(
  filePath: string,
  state: OrganicOwnershipState,
): Promise<void> {
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  await writeFileAtomic(filePath, payload);
}

/**
 * Creates a file-backed ownership store persisted in `data/organic-ownership.json`,
 * written atomically via temp file + rename in the same directory. Missing files
 * read as an empty ownership state.
 */
export function createOwnershipStore(
  filePath: string = DEFAULT_ORGANIC_OWNERSHIP_FILE,
): OwnershipStore {
  const resolvedPath = resolve(filePath);
  let writeQueue: Promise<void> = Promise.resolve();

  const readAll = async (): Promise<OrganicOwnershipState> => await readOwnershipFile(resolvedPath);

  const enqueueWrite = (nextState: OrganicOwnershipState): Promise<OrganicOwnershipState> => {
    let validated: OrganicOwnershipState;
    try {
      validated = parseOwnershipState(nextState, "ownership state");
    } catch (error) {
      return Promise.reject(error);
    }

    const run = writeQueue.then(async () => {
      await writeOwnershipFileAtomic(resolvedPath, validated);
      return validated;
    });

    writeQueue = run.then(
      () => undefined,
      () => undefined,
    );

    return run;
  };

  const save = (state: OrganicOwnershipState): Promise<OrganicOwnershipState> => enqueueWrite(state);
  const reset = (): Promise<OrganicOwnershipState> => enqueueWrite(emptyOrganicOwnershipState());

  return {
    filePath: resolvedPath,
    readAll,
    save,
    reset,
  };
}
