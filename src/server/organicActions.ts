import {
  AVATAR_BUILDS,
  AVATAR_CLOTHING_COLORS,
  AVATAR_HAIR_COLORS,
  AVATAR_HEIGHTS,
  AVATAR_RACES,
  AVATAR_SEXES,
  AVATAR_SKIN_TONES,
  AvatarValidationError,
  parseAvatarAppearance,
  type AvatarAppearance,
} from "../shared/avatar.ts";
import { isRecord } from "../shared/isRecord.ts";
import { tileKey, type TileCoord } from "../world/grid.ts";
import {
  FLOOR_CATALOG,
  FLOOR_MATERIALS,
  ITEM_CATALOG,
  ITEM_ROLE_LABELS,
  WALL_EDGE_STYLES,
  WALL_PALETTE_KEYS,
  isFloorKind,
  isFloorMaterial,
  isFurnitureKind,
  isWallEdgeStyle,
  isWallPaletteKey,
  type CardinalDirection,
  type FloorKind,
  type FloorMaterial,
  type FurnitureKind,
  type ItemRoleKind,
  type TileRect,
  type WallEdgeKind,
  type WallEdgeStyle,
  type WallPaletteKey,
} from "../world/rooms.ts";
import {
  EXPAND_DIRECTIONS,
  MAX_EXPAND_AMOUNT,
  MIN_EXPAND_AMOUNT,
  PAINTABLE_FLOOR_KINDS,
  addFreeformRegionLabel,
  assignItemBot,
  expandFreeformTown,
  footprintForItemFacing,
  isExpandDirection,
  isValidExpandAmount,
  placeFreeformItem,
  rectsOverlap,
  removeFreeformItem,
  removeFreeformRegionLabel,
  resolveExpandDeltas,
  rotateFreeformItem,
  setFreeformDoorEdge,
  setFreeformFloorLook,
  setFreeformFloorTile,
  setFreeformPartitionEdge,
  setFreeformPathTile,
  setFreeformWallEdge,
  setFreeformWallLook,
  validateEditedFreeformTownSpec,
  type ExpandDirection,
} from "../world/townEdits.ts";
import {
  MAX_TOWN_SIDE,
  TownSpecValidationError,
  canonicalEdgeKey,
  furnitureFootprintTiles,
  isCardinalDirection,
  isRectInBounds,
  isTileInBounds,
  isTileInRect,
  neighborTile,
  type FreeformTownSpec,
} from "../world/townSpec.ts";
import { MAX_REASON_LENGTH, MAX_SUMMARY_LENGTH, type BuildLogEntry } from "./buildLogStore.ts";
import { MAX_BOT_ID_LENGTH } from "./config.ts";
import {
  parseCanonicalEdgeKey,
  parseTileKeyCoord,
  shiftOrganicOwnership,
  type OrganicOwnershipState,
} from "./organicOwnershipStore.ts";
import {
  PersonaValidationError,
  parsePersonaInput,
  type BotPersona,
} from "./personaStore.ts";
import { parseRequiredTextField } from "./storeValidation.ts";

/** Default number of recent build-log entries included in `GET /api/organic/summary`. */
export const DEFAULT_SUMMARY_BUILD_LOG_LIMIT = 20;

const MAX_ACTIONS_PER_REQUEST = 200;
const MAX_FLOOR_RECT_TILES = 1024;
const MAX_ID_FIELD_LENGTH = 128;
const MAX_REGION_LABEL_FIELD_LENGTH = 80;
const MAX_COLOR_STRING_LENGTH = 32;

const OTHER_FLOOR_LABELS: Readonly<Record<string, string>> = {
  path: "Path",
  plaza: "Plaza",
  "vault-stone": "Vault stone",
  "corridor-carpet": "Corridor carpet",
};

const ACTION_TYPES = [
  "expand",
  "floor",
  "floorRect",
  "floorLook",
  "path",
  "wall",
  "partition",
  "wallLook",
  "door",
  "placeItem",
  "rotateItem",
  "removeItem",
  "assignItem",
  "addRegion",
  "removeRegion",
] as const;

const TOP_LEVEL_REQUEST_KEYS: ReadonlySet<string> = new Set([
  "botId",
  "reason",
  "actions",
  "persona",
  "avatar",
  "allowShared",
]);

/** Error thrown when an organic actions request body fails syntactic or schema parsing (HTTP 400). */
export class OrganicActionRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrganicActionRequestError";
  }
}

/** Error thrown when an organic action targets an unknown (404) or roster-only (403) bot. */
export class OrganicBotAccessError extends Error {
  readonly statusCode: 403 | 404;

  constructor(statusCode: 403 | 404, message: string) {
    super(message);
    this.name = "OrganicBotAccessError";
    this.statusCode = statusCode;
  }
}

/** Error thrown when an organic action tries to modify another bot's claimed tile, item, edge, or region (HTTP 409). */
export class OrganicOwnershipConflictError extends Error {
  readonly ownerBotId: string;
  readonly ownerName: string | null;

  constructor(message: string, ownerBotId: string, ownerName: string | null) {
    super(message);
    this.name = "OrganicOwnershipConflictError";
    this.ownerBotId = ownerBotId;
    this.ownerName = ownerName;
  }
}

const createRequestError = (message: string): Error => new OrganicActionRequestError(message);

type OrganicAction =
  | {
      readonly type: "expand";
      readonly direction: ExpandDirection;
      readonly amount: number;
    }
  | {
      readonly type: "floor";
      readonly x: number;
      readonly y: number;
      readonly kind: FloorKind;
      readonly allowShared?: boolean;
    }
  | {
      readonly type: "floorRect";
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
      readonly kind: FloorKind;
      readonly allowShared?: boolean;
    }
  | {
      readonly type: "floorLook";
      readonly x: number;
      readonly y: number;
      readonly material?: FloorMaterial | null;
      readonly color?: string | null;
      readonly allowShared?: boolean;
    }
  | {
      readonly type: "path";
      readonly x: number;
      readonly y: number;
      readonly on: boolean;
      readonly allowShared?: boolean;
    }
  | {
      readonly type: "wall";
      readonly x: number;
      readonly y: number;
      readonly edge: CardinalDirection;
      readonly present: boolean;
      readonly kind?: WallEdgeKind;
      readonly style?: WallEdgeStyle;
      readonly palette?: WallPaletteKey;
      readonly allowShared?: boolean;
    }
  | {
      readonly type: "partition";
      readonly x: number;
      readonly y: number;
      readonly edge: CardinalDirection;
      readonly present: boolean;
      readonly allowShared?: boolean;
    }
  | {
      readonly type: "wallLook";
      readonly x: number;
      readonly y: number;
      readonly edge: CardinalDirection;
      readonly style?: WallEdgeStyle | null;
      readonly palette?: WallPaletteKey | null;
      readonly allowShared?: boolean;
    }
  | {
      readonly type: "door";
      readonly x: number;
      readonly y: number;
      readonly edge: CardinalDirection;
      readonly open: boolean;
      readonly allowShared?: boolean;
    }
  | {
      readonly type: "placeItem";
      readonly kind: FurnitureKind;
      readonly x: number;
      readonly y: number;
      readonly facing?: CardinalDirection;
      readonly assignedBotId?: string | null;
      readonly allowShared?: boolean;
    }
  | {
      readonly type: "rotateItem";
      readonly itemId: string;
      readonly allowShared?: boolean;
    }
  | {
      readonly type: "removeItem";
      readonly itemId: string;
      readonly allowShared?: boolean;
    }
  | {
      readonly type: "assignItem";
      readonly itemId: string;
      readonly assignedBotId: string | null;
      readonly allowShared?: boolean;
    }
  | {
      readonly type: "addRegion";
      readonly id?: string;
      readonly label: string;
      readonly rect: TileRect;
      readonly allowShared?: boolean;
    }
  | {
      readonly type: "removeRegion";
      readonly regionId: string;
      readonly allowShared?: boolean;
    };

interface OrganicActionsRequest {
  readonly botId: string;
  readonly reason: string;
  readonly actions: readonly OrganicAction[];
  readonly allowShared: boolean;
  readonly persona?: ReturnType<typeof parsePersonaInput>;
  readonly avatar?: AvatarAppearance;
}

interface OrganicRosterEntry {
  readonly id: string;
  readonly name: string;
  readonly rosterOnly: boolean;
}

/** Builds the `GET /api/organic/catalog` response directly from the world catalogs. */
export function buildOrganicCatalog(): {
  readonly maxTownSide: number;
  readonly expandDirections: readonly ExpandDirection[];
  readonly expandAmount: { readonly min: number; readonly max: number };
  readonly paintableFloors: readonly {
    readonly kind: FloorKind;
    readonly label: string;
    readonly category: "indoor" | "corridor" | "outdoor";
    readonly wallStyle: WallPaletteKey | null;
    readonly defaultMaterial: FloorMaterial;
    readonly defaultColor: string;
  }[];
  readonly otherFloors: readonly {
    readonly kind: FloorKind;
    readonly label: string;
    readonly category: "indoor" | "corridor" | "outdoor";
    readonly wallStyle: WallPaletteKey | null;
    readonly defaultMaterial: FloorMaterial;
    readonly defaultColor: string;
  }[];
  readonly floorMaterials: readonly FloorMaterial[];
  readonly wallStyles: readonly WallEdgeStyle[];
  readonly wallPalettes: readonly WallPaletteKey[];
  readonly wallKinds: readonly WallEdgeKind[];
  readonly items: readonly {
    readonly kind: FurnitureKind;
    readonly label: string;
    readonly surface: "indoor" | "outdoor" | "outdoor-no-path";
    readonly footprint: { readonly width: number; readonly height: number };
    readonly defaultFacing: CardinalDirection;
    readonly role: ItemRoleKind | null;
    readonly roleLabel: string | null;
    readonly assignable: boolean;
    readonly maxPerTown?: number;
  }[];
  readonly avatarOptions: {
    readonly races: readonly string[];
    readonly sexes: readonly string[];
    readonly heights: readonly string[];
    readonly builds: readonly string[];
    readonly hair: readonly string[];
    readonly skin: readonly string[];
    readonly clothing: readonly string[];
  };
  readonly actionTypes: readonly (typeof ACTION_TYPES)[number][];
} {
  const paintableSet = new Set<FloorKind>(PAINTABLE_FLOOR_KINDS.map((entry) => entry.kind));
  const paintableFloors = PAINTABLE_FLOOR_KINDS.map((entry) => {
    const meta = FLOOR_CATALOG[entry.kind];
    return {
      kind: entry.kind,
      label: entry.label,
      category: meta.category,
      wallStyle: meta.wallStyle,
      defaultMaterial: meta.defaultMaterial,
      defaultColor: meta.defaultColor,
    };
  });

  const otherFloors: {
    readonly kind: FloorKind;
    readonly label: string;
    readonly category: "indoor" | "corridor" | "outdoor";
    readonly wallStyle: WallPaletteKey | null;
    readonly defaultMaterial: FloorMaterial;
    readonly defaultColor: string;
  }[] = [];
  for (const kind of Object.keys(FLOOR_CATALOG).sort((a, b) => a.localeCompare(b))) {
    if (!isFloorKind(kind) || paintableSet.has(kind)) {
      continue;
    }
    const meta = FLOOR_CATALOG[kind];
    otherFloors.push({
      kind,
      label: OTHER_FLOOR_LABELS[kind] ?? kind,
      category: meta.category,
      wallStyle: meta.wallStyle,
      defaultMaterial: meta.defaultMaterial,
      defaultColor: meta.defaultColor,
    });
  }

  const itemKinds = Object.keys(ITEM_CATALOG)
    .filter(isFurnitureKind)
    .sort((a, b) => a.localeCompare(b));
  const items = itemKinds.map((kind) => {
    const def = ITEM_CATALOG[kind];
    return {
      kind,
      label: def.label,
      surface: def.surface,
      footprint: { width: def.defaultFootprint.width, height: def.defaultFootprint.height },
      defaultFacing: def.defaultFacing,
      role: def.role,
      roleLabel: def.role !== null ? ITEM_ROLE_LABELS[def.role] : null,
      assignable: def.role !== null,
      ...(def.maxPerTown !== undefined ? { maxPerTown: def.maxPerTown } : {}),
    };
  });

  return {
    maxTownSide: MAX_TOWN_SIDE,
    expandDirections: EXPAND_DIRECTIONS,
    expandAmount: { min: MIN_EXPAND_AMOUNT, max: MAX_EXPAND_AMOUNT },
    paintableFloors,
    otherFloors,
    floorMaterials: FLOOR_MATERIALS,
    wallStyles: WALL_EDGE_STYLES,
    wallPalettes: WALL_PALETTE_KEYS,
    wallKinds: ["shell", "partition"],
    items,
    avatarOptions: {
      races: AVATAR_RACES,
      sexes: AVATAR_SEXES,
      heights: AVATAR_HEIGHTS,
      builds: AVATAR_BUILDS,
      hair: AVATAR_HAIR_COLORS,
      skin: AVATAR_SKIN_TONES,
      clothing: AVATAR_CLOTHING_COLORS,
    },
    actionTypes: ACTION_TYPES,
  };
}

interface MutableBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function expandBoundsWithTile(bounds: MutableBounds | null, x: number, y: number): MutableBounds {
  if (bounds === null) {
    return { minX: x, minY: y, maxX: x, maxY: y };
  }
  return {
    minX: Math.min(bounds.minX, x),
    minY: Math.min(bounds.minY, y),
    maxX: Math.max(bounds.maxX, x),
    maxY: Math.max(bounds.maxY, y),
  };
}

function expandBoundsWithRect(bounds: MutableBounds | null, rect: TileRect): MutableBounds {
  const afterMin = expandBoundsWithTile(bounds, rect.x, rect.y);
  return expandBoundsWithTile(afterMin, rect.x + rect.width - 1, rect.y + rect.height - 1);
}

function toSortedRecord(counts: ReadonlyMap<string, number>): Record<string, number> {
  const sorted: Record<string, number> = {};
  for (const [key, value] of Array.from(counts.entries()).sort(([a], [b]) => a.localeCompare(b))) {
    sorted[key] = value;
  }
  return sorted;
}

function countVisibleOwners(
  owners: Readonly<Record<string, string>>,
  rosterOnlyIds: ReadonlySet<string>,
): number {
  let count = 0;
  for (const owner of Object.values(owners)) {
    if (!rosterOnlyIds.has(owner)) {
      count += 1;
    }
  }
  return count;
}

/** Builds the `GET /api/organic/summary` payload for bots inspecting the current organic world. */
export function buildOrganicSummary(options: {
  readonly spec: FreeformTownSpec;
  readonly townSource: "saved" | "default";
  readonly revision: number;
  readonly ownership: OrganicOwnershipState;
  readonly bots: readonly OrganicRosterEntry[];
  readonly personas: ReadonlyMap<string, BotPersona>;
  readonly buildLog: readonly BuildLogEntry[];
  readonly rosterOnlyIds: ReadonlySet<string>;
  readonly recentLogLimit: number;
}): {
  readonly mode: "organic";
  readonly dimensions: { readonly cols: number; readonly rows: number; readonly maxSide: number };
  readonly revision: number;
  readonly townSource: "saved" | "default";
  readonly counts: {
    readonly floors: number;
    readonly floorsByKind: Readonly<Record<string, number>>;
    readonly wallEdges: number;
    readonly doors: number;
    readonly items: number;
    readonly itemsByKind: Readonly<Record<string, number>>;
    readonly itemsByRole: Readonly<Record<string, number>>;
    readonly regions: number;
  };
  readonly regions: readonly {
    readonly id: string;
    readonly label: string;
    readonly rect: TileRect;
    readonly roomType?: string;
    readonly ownerBotId: string | null;
    readonly ownerName: string | null;
  }[];
  readonly items: readonly {
    readonly id: string;
    readonly kind: FurnitureKind;
    readonly origin: TileCoord;
    readonly footprint: { readonly width: number; readonly height: number };
    readonly facing: CardinalDirection;
    readonly assignedBotId?: string;
    readonly ownerBotId: string | null;
  }[];
  readonly ownership: {
    readonly claimedTileCount: number;
    readonly claimedItemCount: number;
    readonly claimedRegionCount: number;
    readonly claimedEdgeCount: number;
    readonly byBot: Readonly<
      Record<
        string,
        {
          readonly name: string | null;
          readonly tileCount: number;
          readonly itemCount: number;
          readonly regionCount: number;
          readonly edgeCount: number;
          readonly bounds: TileRect | null;
        }
      >
    >;
  };
  readonly bots: readonly {
    readonly id: string;
    readonly name: string;
    readonly rosterOnly: boolean;
    readonly hasPersona: boolean;
  }[];
  readonly personas: Readonly<Record<string, BotPersona>>;
  readonly recentBuildLog: readonly BuildLogEntry[];
} {
  const {
    spec,
    townSource,
    revision,
    ownership,
    bots,
    personas,
    buildLog,
    rosterOnlyIds,
    recentLogLimit,
  } = options;

  const botNameById = new Map<string, string>();
  for (const bot of bots) {
    botNameById.set(bot.id, bot.name);
  }

  const floorsByKind = new Map<string, number>();
  for (const cell of spec.floors) {
    floorsByKind.set(cell.kind, (floorsByKind.get(cell.kind) ?? 0) + 1);
  }

  const itemsByKind = new Map<string, number>();
  const itemsByRole = new Map<string, number>();
  const itemById = new Map<string, (typeof spec.items)[number]>();
  for (const item of spec.items) {
    itemById.set(item.id, item);
    itemsByKind.set(item.kind, (itemsByKind.get(item.kind) ?? 0) + 1);
    const role = ITEM_CATALOG[item.kind].role;
    if (role !== null) {
      itemsByRole.set(role, (itemsByRole.get(role) ?? 0) + 1);
    }
  }

  const regionById = new Map<string, NonNullable<FreeformTownSpec["regions"]>[number]>();
  for (const region of spec.regions ?? []) {
    regionById.set(region.id, region);
  }

  interface BotOwnershipAccumulator {
    tileCount: number;
    itemCount: number;
    regionCount: number;
    edgeCount: number;
    bounds: MutableBounds | null;
  }

  const accByBot = new Map<string, BotOwnershipAccumulator>();
  const getBotAcc = (botId: string): BotOwnershipAccumulator => {
    let acc = accByBot.get(botId);
    if (acc === undefined) {
      acc = { tileCount: 0, itemCount: 0, regionCount: 0, edgeCount: 0, bounds: null };
      accByBot.set(botId, acc);
    }
    return acc;
  };

  for (const [key, owner] of Object.entries(ownership.tiles)) {
    if (rosterOnlyIds.has(owner)) {
      continue;
    }
    const acc = getBotAcc(owner);
    acc.tileCount += 1;
    const coord = parseTileKeyCoord(key);
    if (coord !== null) {
      acc.bounds = expandBoundsWithTile(acc.bounds, coord.x, coord.y);
    }
  }
  for (const [itemId, owner] of Object.entries(ownership.items)) {
    if (rosterOnlyIds.has(owner)) {
      continue;
    }
    const acc = getBotAcc(owner);
    acc.itemCount += 1;
    const item = itemById.get(itemId);
    if (item !== undefined) {
      acc.bounds = expandBoundsWithRect(acc.bounds, {
        x: item.origin.x,
        y: item.origin.y,
        width: item.footprint.width,
        height: item.footprint.height,
      });
    }
  }
  for (const [regionId, owner] of Object.entries(ownership.regions)) {
    if (rosterOnlyIds.has(owner)) {
      continue;
    }
    const acc = getBotAcc(owner);
    acc.regionCount += 1;
    const region = regionById.get(regionId);
    if (region !== undefined) {
      acc.bounds = expandBoundsWithRect(acc.bounds, region.rect);
    }
  }
  for (const [edgeKey, owner] of Object.entries(ownership.edges)) {
    if (rosterOnlyIds.has(owner)) {
      continue;
    }
    const acc = getBotAcc(owner);
    acc.edgeCount += 1;
    const parsedEdge = parseCanonicalEdgeKey(edgeKey);
    if (parsedEdge !== null) {
      acc.bounds = expandBoundsWithTile(acc.bounds, parsedEdge.x, parsedEdge.y);
    }
  }

  const byBot: Record<
    string,
    {
      readonly name: string | null;
      readonly tileCount: number;
      readonly itemCount: number;
      readonly regionCount: number;
      readonly edgeCount: number;
      readonly bounds: TileRect | null;
    }
  > = {};
  for (const [botId, acc] of Array.from(accByBot.entries()).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    byBot[botId] = {
      name: botNameById.get(botId) ?? null,
      tileCount: acc.tileCount,
      itemCount: acc.itemCount,
      regionCount: acc.regionCount,
      edgeCount: acc.edgeCount,
      bounds:
        acc.bounds !== null
          ? {
              x: acc.bounds.minX,
              y: acc.bounds.minY,
              width: acc.bounds.maxX - acc.bounds.minX + 1,
              height: acc.bounds.maxY - acc.bounds.minY + 1,
            }
          : null,
    };
  }

  const visiblePersonas: Record<string, BotPersona> = {};
  for (const botId of Array.from(personas.keys())
    .filter((id) => !rosterOnlyIds.has(id))
    .sort((a, b) => a.localeCompare(b))) {
    const persona = personas.get(botId);
    if (persona !== undefined) {
      visiblePersonas[botId] = persona;
    }
  }

  const visibleLog = buildLog.filter((entry) => !rosterOnlyIds.has(entry.botId));
  const recentBuildLog =
    visibleLog.length > recentLogLimit
      ? visibleLog.slice(visibleLog.length - recentLogLimit)
      : visibleLog;

  const regions = (spec.regions ?? []).map((region) => {
    const rawOwner = ownership.regions[region.id];
    const ownerBotId = rawOwner !== undefined && !rosterOnlyIds.has(rawOwner) ? rawOwner : null;
    return {
      id: region.id,
      label: region.label,
      rect: region.rect,
      ...(region.roomType !== undefined ? { roomType: region.roomType } : {}),
      ownerBotId,
      ownerName: ownerBotId !== null ? (botNameById.get(ownerBotId) ?? null) : null,
    };
  });

  const items = spec.items.map((item) => {
    const rawOwner = ownership.items[item.id];
    const ownerBotId = rawOwner !== undefined && !rosterOnlyIds.has(rawOwner) ? rawOwner : null;
    return {
      id: item.id,
      kind: item.kind,
      origin: item.origin,
      footprint: item.footprint,
      facing: item.facing,
      ...(item.assignedBotId !== undefined ? { assignedBotId: item.assignedBotId } : {}),
      ownerBotId,
    };
  });

  return {
    mode: "organic",
    dimensions: { cols: spec.cols, rows: spec.rows, maxSide: MAX_TOWN_SIDE },
    revision,
    townSource,
    counts: {
      floors: spec.floors.length,
      floorsByKind: toSortedRecord(floorsByKind),
      wallEdges: spec.wallEdges.length,
      doors: spec.doors.length,
      items: spec.items.length,
      itemsByKind: toSortedRecord(itemsByKind),
      itemsByRole: toSortedRecord(itemsByRole),
      regions: regions.length,
    },
    regions,
    items,
    ownership: {
      claimedTileCount: countVisibleOwners(ownership.tiles, rosterOnlyIds),
      claimedItemCount: countVisibleOwners(ownership.items, rosterOnlyIds),
      claimedRegionCount: countVisibleOwners(ownership.regions, rosterOnlyIds),
      claimedEdgeCount: countVisibleOwners(ownership.edges, rosterOnlyIds),
      byBot,
    },
    bots: bots.map((bot) => ({
      id: bot.id,
      name: bot.name,
      rosterOnly: bot.rosterOnly,
      hasPersona: !bot.rosterOnly && visiblePersonas[bot.id] !== undefined,
    })),
    personas: visiblePersonas,
    recentBuildLog,
  };
}

function assertAllowedKeys(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new OrganicActionRequestError(`Invalid ${context}: unknown key "${key}"`);
    }
  }
}

function parseIntField(raw: unknown, fieldName: string, context: string): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw)) {
    throw new OrganicActionRequestError(`Invalid ${context}.${fieldName}: expected integer`);
  }
  return raw;
}

function parsePositiveIntField(raw: unknown, fieldName: string, context: string): number {
  const value = parseIntField(raw, fieldName, context);
  if (value < 1) {
    throw new OrganicActionRequestError(
      `Invalid ${context}.${fieldName}: expected positive integer`,
    );
  }
  return value;
}

function parseBooleanField(raw: unknown, fieldName: string, context: string): boolean {
  if (typeof raw !== "boolean") {
    throw new OrganicActionRequestError(`Invalid ${context}.${fieldName}: expected boolean`);
  }
  return raw;
}

function parseOptionalAllowShared(
  raw: Record<string, unknown>,
  context: string,
): { readonly allowShared?: boolean } {
  if (!Object.hasOwn(raw, "allowShared") || raw.allowShared === undefined) {
    return {};
  }
  return { allowShared: parseBooleanField(raw.allowShared, "allowShared", context) };
}

function parseCardinalField(raw: unknown, fieldName: string, context: string): CardinalDirection {
  if (!isCardinalDirection(raw)) {
    throw new OrganicActionRequestError(
      `Invalid ${context}.${fieldName}: expected one of north, south, east, west`,
    );
  }
  return raw;
}

function parseSingleLineIdField(
  raw: unknown,
  fieldName: string,
  context: string,
  maxLength: number = MAX_ID_FIELD_LENGTH,
): string {
  return parseRequiredTextField(raw, {
    fieldName,
    maxLength,
    allowNewlines: false,
    context,
    createError: createRequestError,
  });
}

function parseAssignedBotIdField(
  raw: unknown,
  fieldName: string,
  context: string,
): string | null {
  if (raw === null) {
    return null;
  }
  return parseSingleLineIdField(raw, fieldName, context, MAX_BOT_ID_LENGTH);
}

function parseActionRect(raw: unknown, context: string): TileRect {
  if (!isRecord(raw)) {
    throw new OrganicActionRequestError(`Invalid ${context}.rect: expected JSON object`);
  }
  assertAllowedKeys(raw, new Set(["x", "y", "width", "height"]), `${context}.rect`);
  return {
    x: parseIntField(raw.x, "x", `${context}.rect`),
    y: parseIntField(raw.y, "y", `${context}.rect`),
    width: parsePositiveIntField(raw.width, "width", `${context}.rect`),
    height: parsePositiveIntField(raw.height, "height", `${context}.rect`),
  };
}

function parseOrganicAction(raw: unknown, index: number): OrganicAction {
  const context = `actions[${index}]`;
  if (!isRecord(raw)) {
    throw new OrganicActionRequestError(`Invalid ${context}: expected JSON object`);
  }
  if (typeof raw.type !== "string") {
    throw new OrganicActionRequestError(`Invalid ${context}.type: expected action type string`);
  }

  switch (raw.type) {
    case "expand": {
      assertAllowedKeys(raw, new Set(["type", "direction", "amount"]), context);
      if (!isExpandDirection(raw.direction)) {
        throw new OrganicActionRequestError(
          `Invalid ${context}.direction: expected one of ${EXPAND_DIRECTIONS.join(", ")}`,
        );
      }
      if (!isValidExpandAmount(raw.amount)) {
        throw new OrganicActionRequestError(
          `Invalid ${context}.amount: expected integer ${MIN_EXPAND_AMOUNT}..${MAX_EXPAND_AMOUNT}`,
        );
      }
      return { type: "expand", direction: raw.direction, amount: raw.amount };
    }
    case "floor": {
      assertAllowedKeys(raw, new Set(["type", "x", "y", "kind", "allowShared"]), context);
      if (!isFloorKind(raw.kind)) {
        throw new OrganicActionRequestError(
          `Invalid ${context}.kind: unknown floor kind "${String(raw.kind)}"`,
        );
      }
      return {
        type: "floor",
        x: parseIntField(raw.x, "x", context),
        y: parseIntField(raw.y, "y", context),
        kind: raw.kind,
        ...parseOptionalAllowShared(raw, context),
      };
    }
    case "floorRect": {
      assertAllowedKeys(
        raw,
        new Set(["type", "x", "y", "width", "height", "kind", "allowShared"]),
        context,
      );
      if (!isFloorKind(raw.kind)) {
        throw new OrganicActionRequestError(
          `Invalid ${context}.kind: unknown floor kind "${String(raw.kind)}"`,
        );
      }
      const width = parsePositiveIntField(raw.width, "width", context);
      const height = parsePositiveIntField(raw.height, "height", context);
      if (width * height > MAX_FLOOR_RECT_TILES) {
        throw new OrganicActionRequestError(
          `Invalid ${context}: floorRect area ${width * height} exceeds maximum ${MAX_FLOOR_RECT_TILES} tiles per action`,
        );
      }
      return {
        type: "floorRect",
        x: parseIntField(raw.x, "x", context),
        y: parseIntField(raw.y, "y", context),
        width,
        height,
        kind: raw.kind,
        ...parseOptionalAllowShared(raw, context),
      };
    }
    case "floorLook": {
      assertAllowedKeys(
        raw,
        new Set(["type", "x", "y", "material", "color", "allowShared"]),
        context,
      );
      const hasMaterial = Object.hasOwn(raw, "material") && raw.material !== undefined;
      const hasColor = Object.hasOwn(raw, "color") && raw.color !== undefined;
      if (!hasMaterial && !hasColor) {
        throw new OrganicActionRequestError(
          `Invalid ${context}: floorLook requires material and/or color`,
        );
      }
      let material: FloorMaterial | null | undefined;
      if (hasMaterial) {
        if (raw.material === null) {
          material = null;
        } else if (isFloorMaterial(raw.material)) {
          material = raw.material;
        } else {
          throw new OrganicActionRequestError(
            `Invalid ${context}.material: expected one of ${FLOOR_MATERIALS.join(", ")} or null`,
          );
        }
      }
      let color: string | null | undefined;
      if (hasColor) {
        if (raw.color === null) {
          color = null;
        } else {
          color = parseRequiredTextField(raw.color, {
            fieldName: "color",
            maxLength: MAX_COLOR_STRING_LENGTH,
            allowNewlines: false,
            context,
            createError: createRequestError,
          });
        }
      }
      return {
        type: "floorLook",
        x: parseIntField(raw.x, "x", context),
        y: parseIntField(raw.y, "y", context),
        ...(material !== undefined ? { material } : {}),
        ...(color !== undefined ? { color } : {}),
        ...parseOptionalAllowShared(raw, context),
      };
    }
    case "path": {
      assertAllowedKeys(raw, new Set(["type", "x", "y", "on", "allowShared"]), context);
      return {
        type: "path",
        x: parseIntField(raw.x, "x", context),
        y: parseIntField(raw.y, "y", context),
        on: parseBooleanField(raw.on, "on", context),
        ...parseOptionalAllowShared(raw, context),
      };
    }
    case "wall": {
      assertAllowedKeys(
        raw,
        new Set(["type", "x", "y", "edge", "present", "kind", "style", "palette", "allowShared"]),
        context,
      );
      let kind: WallEdgeKind | undefined;
      if (Object.hasOwn(raw, "kind") && raw.kind !== undefined) {
        if (raw.kind !== "shell" && raw.kind !== "partition") {
          throw new OrganicActionRequestError(
            `Invalid ${context}.kind: expected "shell" or "partition"`,
          );
        }
        kind = raw.kind;
      }
      let style: WallEdgeStyle | undefined;
      if (Object.hasOwn(raw, "style") && raw.style !== undefined) {
        if (!isWallEdgeStyle(raw.style)) {
          throw new OrganicActionRequestError(
            `Invalid ${context}.style: expected one of ${WALL_EDGE_STYLES.join(", ")}`,
          );
        }
        style = raw.style;
      }
      let palette: WallPaletteKey | undefined;
      if (Object.hasOwn(raw, "palette") && raw.palette !== undefined) {
        if (!isWallPaletteKey(raw.palette)) {
          throw new OrganicActionRequestError(
            `Invalid ${context}.palette: expected one of ${WALL_PALETTE_KEYS.join(", ")}`,
          );
        }
        palette = raw.palette;
      }
      return {
        type: "wall",
        x: parseIntField(raw.x, "x", context),
        y: parseIntField(raw.y, "y", context),
        edge: parseCardinalField(raw.edge, "edge", context),
        present: parseBooleanField(raw.present, "present", context),
        ...(kind !== undefined ? { kind } : {}),
        ...(style !== undefined ? { style } : {}),
        ...(palette !== undefined ? { palette } : {}),
        ...parseOptionalAllowShared(raw, context),
      };
    }
    case "partition": {
      assertAllowedKeys(raw, new Set(["type", "x", "y", "edge", "present", "allowShared"]), context);
      return {
        type: "partition",
        x: parseIntField(raw.x, "x", context),
        y: parseIntField(raw.y, "y", context),
        edge: parseCardinalField(raw.edge, "edge", context),
        present: parseBooleanField(raw.present, "present", context),
        ...parseOptionalAllowShared(raw, context),
      };
    }
    case "wallLook": {
      assertAllowedKeys(
        raw,
        new Set(["type", "x", "y", "edge", "style", "palette", "allowShared"]),
        context,
      );
      const hasStyle = Object.hasOwn(raw, "style") && raw.style !== undefined;
      const hasPalette = Object.hasOwn(raw, "palette") && raw.palette !== undefined;
      if (!hasStyle && !hasPalette) {
        throw new OrganicActionRequestError(
          `Invalid ${context}: wallLook requires style and/or palette`,
        );
      }
      let style: WallEdgeStyle | null | undefined;
      if (hasStyle) {
        if (raw.style === null) {
          style = null;
        } else if (isWallEdgeStyle(raw.style)) {
          style = raw.style;
        } else {
          throw new OrganicActionRequestError(
            `Invalid ${context}.style: expected one of ${WALL_EDGE_STYLES.join(", ")} or null`,
          );
        }
      }
      let palette: WallPaletteKey | null | undefined;
      if (hasPalette) {
        if (raw.palette === null) {
          palette = null;
        } else if (isWallPaletteKey(raw.palette)) {
          palette = raw.palette;
        } else {
          throw new OrganicActionRequestError(
            `Invalid ${context}.palette: expected one of ${WALL_PALETTE_KEYS.join(", ")} or null`,
          );
        }
      }
      return {
        type: "wallLook",
        x: parseIntField(raw.x, "x", context),
        y: parseIntField(raw.y, "y", context),
        edge: parseCardinalField(raw.edge, "edge", context),
        ...(style !== undefined ? { style } : {}),
        ...(palette !== undefined ? { palette } : {}),
        ...parseOptionalAllowShared(raw, context),
      };
    }
    case "door": {
      assertAllowedKeys(raw, new Set(["type", "x", "y", "edge", "open", "allowShared"]), context);
      return {
        type: "door",
        x: parseIntField(raw.x, "x", context),
        y: parseIntField(raw.y, "y", context),
        edge: parseCardinalField(raw.edge, "edge", context),
        open: parseBooleanField(raw.open, "open", context),
        ...parseOptionalAllowShared(raw, context),
      };
    }
    case "placeItem": {
      assertAllowedKeys(
        raw,
        new Set(["type", "kind", "x", "y", "facing", "assignedBotId", "allowShared"]),
        context,
      );
      if (!isFurnitureKind(raw.kind)) {
        throw new OrganicActionRequestError(
          `Invalid ${context}.kind: unknown item kind "${String(raw.kind)}"`,
        );
      }
      const facing =
        Object.hasOwn(raw, "facing") && raw.facing !== undefined
          ? parseCardinalField(raw.facing, "facing", context)
          : undefined;
      const assignedBotId =
        Object.hasOwn(raw, "assignedBotId") && raw.assignedBotId !== undefined
          ? parseAssignedBotIdField(raw.assignedBotId, "assignedBotId", context)
          : undefined;
      return {
        type: "placeItem",
        kind: raw.kind,
        x: parseIntField(raw.x, "x", context),
        y: parseIntField(raw.y, "y", context),
        ...(facing !== undefined ? { facing } : {}),
        ...(assignedBotId !== undefined ? { assignedBotId } : {}),
        ...parseOptionalAllowShared(raw, context),
      };
    }
    case "rotateItem": {
      assertAllowedKeys(raw, new Set(["type", "itemId", "allowShared"]), context);
      return {
        type: "rotateItem",
        itemId: parseSingleLineIdField(raw.itemId, "itemId", context),
        ...parseOptionalAllowShared(raw, context),
      };
    }
    case "removeItem": {
      assertAllowedKeys(raw, new Set(["type", "itemId", "allowShared"]), context);
      return {
        type: "removeItem",
        itemId: parseSingleLineIdField(raw.itemId, "itemId", context),
        ...parseOptionalAllowShared(raw, context),
      };
    }
    case "assignItem": {
      assertAllowedKeys(raw, new Set(["type", "itemId", "assignedBotId", "allowShared"]), context);
      return {
        type: "assignItem",
        itemId: parseSingleLineIdField(raw.itemId, "itemId", context),
        assignedBotId: parseAssignedBotIdField(raw.assignedBotId, "assignedBotId", context),
        ...parseOptionalAllowShared(raw, context),
      };
    }
    case "addRegion": {
      assertAllowedKeys(raw, new Set(["type", "id", "label", "rect", "allowShared"]), context);
      const id =
        Object.hasOwn(raw, "id") && raw.id !== undefined
          ? parseSingleLineIdField(raw.id, "id", context, MAX_REGION_LABEL_FIELD_LENGTH)
          : undefined;
      const label = parseSingleLineIdField(
        raw.label,
        "label",
        context,
        MAX_REGION_LABEL_FIELD_LENGTH,
      );
      return {
        type: "addRegion",
        ...(id !== undefined ? { id } : {}),
        label,
        rect: parseActionRect(raw.rect, context),
        ...parseOptionalAllowShared(raw, context),
      };
    }
    case "removeRegion": {
      assertAllowedKeys(raw, new Set(["type", "regionId", "allowShared"]), context);
      return {
        type: "removeRegion",
        regionId: parseSingleLineIdField(raw.regionId, "regionId", context),
        ...parseOptionalAllowShared(raw, context),
      };
    }
    default:
      throw new OrganicActionRequestError(
        `Invalid ${context}.type: unsupported action type "${raw.type}"`,
      );
  }
}

/** Validates an untrusted `POST /api/organic/actions` JSON body into a typed request. */
export function parseOrganicActionsRequest(raw: unknown): OrganicActionsRequest {
  if (!isRecord(raw)) {
    throw new OrganicActionRequestError("Invalid request body: expected JSON object");
  }
  assertAllowedKeys(raw, TOP_LEVEL_REQUEST_KEYS, "request body");

  const botId = parseRequiredTextField(raw.botId, {
    fieldName: "botId",
    maxLength: MAX_BOT_ID_LENGTH,
    allowNewlines: false,
    context: "request body",
    createError: createRequestError,
  });
  const reason = parseRequiredTextField(raw.reason, {
    fieldName: "reason",
    maxLength: MAX_REASON_LENGTH,
    allowNewlines: true,
    context: "request body",
    createError: createRequestError,
  });
  const allowShared =
    Object.hasOwn(raw, "allowShared") && raw.allowShared !== undefined
      ? parseBooleanField(raw.allowShared, "allowShared", "request body")
      : false;

  if (!Array.isArray(raw.actions)) {
    throw new OrganicActionRequestError("Invalid request body.actions: expected array");
  }
  if (raw.actions.length > MAX_ACTIONS_PER_REQUEST) {
    throw new OrganicActionRequestError(
      `Invalid request body.actions: exceeds maximum ${MAX_ACTIONS_PER_REQUEST} actions per request`,
    );
  }
  const actions: OrganicAction[] = [];
  for (let i = 0; i < raw.actions.length; i += 1) {
    actions.push(parseOrganicAction(raw.actions[i], i));
  }

  let persona: ReturnType<typeof parsePersonaInput> | undefined;
  if (Object.hasOwn(raw, "persona") && raw.persona !== undefined) {
    try {
      persona = parsePersonaInput(raw.persona, "persona");
    } catch (error) {
      if (error instanceof PersonaValidationError) {
        throw new OrganicActionRequestError(error.message);
      }
      throw error;
    }
  }

  let avatar: AvatarAppearance | undefined;
  if (Object.hasOwn(raw, "avatar") && raw.avatar !== undefined) {
    try {
      avatar = parseAvatarAppearance(raw.avatar, "avatar");
    } catch (error) {
      if (error instanceof AvatarValidationError) {
        throw new OrganicActionRequestError(error.message);
      }
      throw error;
    }
  }

  if (actions.length === 0 && persona === undefined && avatar === undefined) {
    throw new OrganicActionRequestError(
      "Request must include at least one action, persona, or avatar",
    );
  }

  return {
    botId,
    reason,
    actions,
    allowShared,
    ...(persona !== undefined ? { persona } : {}),
    ...(avatar !== undefined ? { avatar } : {}),
  };
}

function truncateSummary(parts: readonly string[]): string {
  const joined = parts.join("; ");
  if (joined.length <= MAX_SUMMARY_LENGTH) {
    return joined;
  }
  return `${joined.slice(0, MAX_SUMMARY_LENGTH - 3)}...`;
}

function deriveActionKind(request: OrganicActionsRequest): string {
  const kinds = new Set<string>();
  for (const action of request.actions) {
    kinds.add(action.type);
  }
  if (kinds.size === 0) {
    if (request.persona !== undefined && request.avatar !== undefined) {
      return "profile";
    }
    return request.persona !== undefined ? "persona" : "avatar";
  }
  if (kinds.size === 1) {
    const only = Array.from(kinds)[0];
    return only ?? "batch";
  }
  return "batch";
}

interface AppliedOrganicActionsResult {
  readonly townChanged: boolean;
  readonly validatedSpec: FreeformTownSpec;
  readonly nextOwnership: OrganicOwnershipState;
  readonly createdItemIds: readonly string[];
  readonly createdRegionIds: readonly string[];
  readonly actionKind: string;
  readonly actionSummary: string;
}

/**
 * Purely validates bot access, ownership claims, and all requested actions in memory,
 * returning the validated Schema 4 town spec and updated ownership state without
 * performing any disk writes.
 */
export function applyOrganicActionsBatch(options: {
  readonly request: OrganicActionsRequest;
  readonly currentSpec: FreeformTownSpec;
  readonly currentOwnership: OrganicOwnershipState;
  readonly rosterBots: readonly OrganicRosterEntry[];
}): AppliedOrganicActionsResult {
  const { request, currentSpec, currentOwnership, rosterBots } = options;
  const rosterById = new Map<string, OrganicRosterEntry>();
  for (const bot of rosterBots) {
    rosterById.set(bot.id, bot);
  }

  const actingBot = rosterById.get(request.botId);
  if (actingBot === undefined) {
    throw new OrganicBotAccessError(404, "Unknown bot id");
  }
  if (actingBot.rosterOnly) {
    throw new OrganicBotAccessError(403, "Roster-only bots cannot modify the organic world");
  }

  const assertAssignableBot = (targetBotId: string | null): void => {
    if (targetBotId === null) {
      return;
    }
    const targetBot = rosterById.get(targetBotId);
    if (targetBot === undefined) {
      throw new OrganicBotAccessError(404, `Unknown assigned bot id "${targetBotId}"`);
    }
    if (targetBot.rosterOnly) {
      throw new OrganicBotAccessError(403, "Cannot assign an item to a roster-only bot");
    }
  };

  let workingSpec: FreeformTownSpec = currentSpec;
  let tiles = new Map<string, string>(Object.entries(currentOwnership.tiles));
  let items = new Map<string, string>(Object.entries(currentOwnership.items));
  let regions = new Map<string, string>(Object.entries(currentOwnership.regions));
  let edges = new Map<string, string>(Object.entries(currentOwnership.edges));

  const formatOwner = (ownerBotId: string): { readonly label: string; readonly name: string | null } => {
    const owner = rosterById.get(ownerBotId);
    if (owner !== undefined) {
      return { label: `${owner.name} (${ownerBotId})`, name: owner.name };
    }
    return { label: ownerBotId, name: null };
  };

  const throwOwnershipConflict = (subject: string, ownerBotId: string): never => {
    const { label, name } = formatOwner(ownerBotId);
    throw new OrganicOwnershipConflictError(
      `${subject} is owned by ${label}; pass allowShared: true to modify another bot's claim`,
      ownerBotId,
      name,
    );
  };

  const assertTileEditable = (
    tile: TileCoord,
    allowShared: boolean,
    ignoreItemId?: string,
  ): void => {
    if (allowShared) {
      return;
    }
    const key = tileKey(tile);
    const tileOwner = tiles.get(key);
    if (tileOwner !== undefined && tileOwner !== request.botId) {
      throwOwnershipConflict(`Tile (${tile.x},${tile.y})`, tileOwner);
    }
    for (const item of workingSpec.items) {
      if (item.id === ignoreItemId) {
        continue;
      }
      const itemOwner = items.get(item.id);
      if (itemOwner === undefined || itemOwner === request.botId) {
        continue;
      }
      if (
        tile.x >= item.origin.x &&
        tile.x < item.origin.x + item.footprint.width &&
        tile.y >= item.origin.y &&
        tile.y < item.origin.y + item.footprint.height
      ) {
        throwOwnershipConflict(`Item "${item.id}" at (${tile.x},${tile.y})`, itemOwner);
      }
    }
    for (const region of workingSpec.regions ?? []) {
      const regionOwner = regions.get(region.id);
      if (regionOwner === undefined || regionOwner === request.botId) {
        continue;
      }
      if (isTileInRect(tile, region.rect)) {
        throwOwnershipConflict(
          `Region "${region.label}" (${region.id}) at (${tile.x},${tile.y})`,
          regionOwner,
        );
      }
    }
  };

  const assertEdgeEditable = (
    tile: TileCoord,
    edge: CardinalDirection,
    allowShared: boolean,
  ): void => {
    if (allowShared) {
      return;
    }
    const edgeKey = canonicalEdgeKey(tile.x, tile.y, edge);
    const edgeOwner = edges.get(edgeKey);
    if (edgeOwner !== undefined && edgeOwner !== request.botId) {
      throwOwnershipConflict(`Wall edge (${tile.x},${tile.y}) ${edge}`, edgeOwner);
    }
    assertTileEditable(tile, false);
    const nb = neighborTile(tile, edge);
    if (isTileInBounds(nb, workingSpec.cols, workingSpec.rows)) {
      assertTileEditable(nb, false);
    }
  };

  const assertItemEditable = (itemId: string, allowShared: boolean): void => {
    if (allowShared) {
      return;
    }
    const owner = items.get(itemId);
    if (owner !== undefined && owner !== request.botId) {
      throwOwnershipConflict(`Item "${itemId}"`, owner);
    }
  };

  const assertRegionEditable = (regionId: string, allowShared: boolean): void => {
    if (allowShared) {
      return;
    }
    const owner = regions.get(regionId);
    if (owner !== undefined && owner !== request.botId) {
      const region = (workingSpec.regions ?? []).find((entry) => entry.id === regionId);
      const subject =
        region !== undefined ? `Region "${region.label}" (${regionId})` : `Region "${regionId}"`;
      throwOwnershipConflict(subject, owner);
    }
  };

  const syncTileClaimAfterFloorEdit = (tile: TileCoord): void => {
    const key = tileKey(tile);
    const hasFloorEntry = workingSpec.floors.some(
      (cell) => cell.x === tile.x && cell.y === tile.y,
    );
    if (hasFloorEntry) {
      if (!tiles.has(key)) {
        tiles.set(key, request.botId);
      }
    } else {
      tiles.delete(key);
    }
  };

  const pruneRemovedEdgeClaims = (previousWalls: FreeformTownSpec["wallEdges"]): void => {
    if (previousWalls.length === workingSpec.wallEdges.length) {
      return;
    }
    const survivingEdgeKeys = new Set<string>();
    for (const wall of workingSpec.wallEdges) {
      survivingEdgeKeys.add(canonicalEdgeKey(wall.x, wall.y, wall.edge));
    }
    for (const door of workingSpec.doors) {
      survivingEdgeKeys.add(canonicalEdgeKey(door.x, door.y, door.edge));
    }
    for (const wall of previousWalls) {
      const key = canonicalEdgeKey(wall.x, wall.y, wall.edge);
      if (!survivingEdgeKeys.has(key)) {
        edges.delete(key);
      }
    }
  };

  const syncEdgeClaimAfterWallEdit = (
    x: number,
    y: number,
    edge: CardinalDirection,
    present: boolean,
  ): void => {
    const edgeKey = canonicalEdgeKey(x, y, edge);
    if (present) {
      if (!edges.has(edgeKey)) {
        edges.set(edgeKey, request.botId);
      }
    } else {
      edges.delete(edgeKey);
    }
  };

  const createdItemIds: string[] = [];
  const createdRegionIds: string[] = [];
  const summaryParts: string[] = [];

  for (const action of request.actions) {
    switch (action.type) {
      case "expand": {
        const nextSpec = expandFreeformTown(workingSpec, action.direction, action.amount);
        const { dx, dy } = resolveExpandDeltas(action.direction, action.amount);
        const shifted = shiftOrganicOwnership(
          {
            schemaVersion: 1,
            tiles: Object.fromEntries(tiles),
            items: Object.fromEntries(items),
            regions: Object.fromEntries(regions),
            edges: Object.fromEntries(edges),
          },
          dx,
          dy,
        );
        workingSpec = nextSpec;
        tiles = new Map<string, string>(Object.entries(shifted.tiles));
        items = new Map<string, string>(Object.entries(shifted.items));
        regions = new Map<string, string>(Object.entries(shifted.regions));
        edges = new Map<string, string>(Object.entries(shifted.edges));
        summaryParts.push(
          `expanded ${action.direction} by ${action.amount} (${workingSpec.cols}x${workingSpec.rows})`,
        );
        break;
      }
      case "floor": {
        const tile: TileCoord = { x: action.x, y: action.y };
        const allowShared = action.allowShared ?? request.allowShared;
        if (isTileInBounds(tile, workingSpec.cols, workingSpec.rows)) {
          assertTileEditable(tile, allowShared);
        }
        const prevWalls = workingSpec.wallEdges;
        workingSpec = setFreeformFloorTile(workingSpec, tile, action.kind);
        syncTileClaimAfterFloorEdit(tile);
        pruneRemovedEdgeClaims(prevWalls);
        summaryParts.push(`floor ${action.kind} at (${action.x},${action.y})`);
        break;
      }
      case "floorRect": {
        const rect: TileRect = {
          x: action.x,
          y: action.y,
          width: action.width,
          height: action.height,
        };
        if (!isRectInBounds(rect, workingSpec.cols, workingSpec.rows)) {
          throw new TownSpecValidationError(
            `Floor rect (${rect.x},${rect.y} ${rect.width}x${rect.height}) is out of bounds for ${workingSpec.cols}x${workingSpec.rows} town`,
            { code: "out-of-bounds" },
          );
        }
        const allowShared = action.allowShared ?? request.allowShared;
        for (let ty = rect.y; ty < rect.y + rect.height; ty += 1) {
          for (let tx = rect.x; tx < rect.x + rect.width; tx += 1) {
            assertTileEditable({ x: tx, y: ty }, allowShared);
          }
        }
        const prevWalls = workingSpec.wallEdges;
        for (let ty = rect.y; ty < rect.y + rect.height; ty += 1) {
          for (let tx = rect.x; tx < rect.x + rect.width; tx += 1) {
            workingSpec = setFreeformFloorTile(workingSpec, { x: tx, y: ty }, action.kind);
            syncTileClaimAfterFloorEdit({ x: tx, y: ty });
          }
        }
        pruneRemovedEdgeClaims(prevWalls);
        summaryParts.push(
          `floorRect ${action.kind} ${action.width}x${action.height} at (${action.x},${action.y})`,
        );
        break;
      }
      case "floorLook": {
        const tile: TileCoord = { x: action.x, y: action.y };
        const allowShared = action.allowShared ?? request.allowShared;
        if (isTileInBounds(tile, workingSpec.cols, workingSpec.rows)) {
          assertTileEditable(tile, allowShared);
        }
        workingSpec = setFreeformFloorLook(workingSpec, tile, {
          ...(action.material !== undefined ? { material: action.material } : {}),
          ...(action.color !== undefined ? { color: action.color } : {}),
        });
        syncTileClaimAfterFloorEdit(tile);
        summaryParts.push(`floorLook at (${action.x},${action.y})`);
        break;
      }
      case "path": {
        const tile: TileCoord = { x: action.x, y: action.y };
        const allowShared = action.allowShared ?? request.allowShared;
        if (isTileInBounds(tile, workingSpec.cols, workingSpec.rows)) {
          assertTileEditable(tile, allowShared);
        }
        workingSpec = setFreeformPathTile(workingSpec, tile, action.on);
        syncTileClaimAfterFloorEdit(tile);
        summaryParts.push(`${action.on ? "path" : "clear path"} at (${action.x},${action.y})`);
        break;
      }
      case "wall": {
        const tile: TileCoord = { x: action.x, y: action.y };
        const allowShared = action.allowShared ?? request.allowShared;
        if (isTileInBounds(tile, workingSpec.cols, workingSpec.rows)) {
          assertEdgeEditable(tile, action.edge, allowShared);
        }
        workingSpec = setFreeformWallEdge(workingSpec, { x: action.x, y: action.y, edge: action.edge }, action.present, {
          ...(action.kind !== undefined ? { kind: action.kind } : {}),
          ...(action.style !== undefined ? { style: action.style } : {}),
          ...(action.palette !== undefined ? { palette: action.palette } : {}),
          validate: false,
        });
        syncEdgeClaimAfterWallEdit(action.x, action.y, action.edge, action.present);
        summaryParts.push(
          `${action.present ? "wall" : "remove wall"} at (${action.x},${action.y}) ${action.edge}`,
        );
        break;
      }
      case "partition": {
        const tile: TileCoord = { x: action.x, y: action.y };
        const allowShared = action.allowShared ?? request.allowShared;
        if (isTileInBounds(tile, workingSpec.cols, workingSpec.rows)) {
          assertEdgeEditable(tile, action.edge, allowShared);
        }
        workingSpec = setFreeformPartitionEdge(
          workingSpec,
          { x: action.x, y: action.y, edge: action.edge },
          action.present,
          { validate: false },
        );
        syncEdgeClaimAfterWallEdit(action.x, action.y, action.edge, action.present);
        summaryParts.push(
          `${action.present ? "partition" : "remove partition"} at (${action.x},${action.y}) ${action.edge}`,
        );
        break;
      }
      case "wallLook": {
        const tile: TileCoord = { x: action.x, y: action.y };
        const allowShared = action.allowShared ?? request.allowShared;
        if (isTileInBounds(tile, workingSpec.cols, workingSpec.rows)) {
          assertEdgeEditable(tile, action.edge, allowShared);
        }
        workingSpec = setFreeformWallLook(
          workingSpec,
          { x: action.x, y: action.y, edge: action.edge },
          {
            ...(action.style !== undefined ? { style: action.style } : {}),
            ...(action.palette !== undefined ? { palette: action.palette } : {}),
          },
        );
        const edgeKey = canonicalEdgeKey(action.x, action.y, action.edge);
        if (!edges.has(edgeKey)) {
          edges.set(edgeKey, request.botId);
        }
        summaryParts.push(`wallLook at (${action.x},${action.y}) ${action.edge}`);
        break;
      }
      case "door": {
        const tile: TileCoord = { x: action.x, y: action.y };
        const allowShared = action.allowShared ?? request.allowShared;
        if (isTileInBounds(tile, workingSpec.cols, workingSpec.rows)) {
          assertEdgeEditable(tile, action.edge, allowShared);
        }
        workingSpec = setFreeformDoorEdge(
          workingSpec,
          { x: action.x, y: action.y, edge: action.edge },
          action.open,
          { validate: false },
        );
        const edgeKey = canonicalEdgeKey(action.x, action.y, action.edge);
        if (action.open && !edges.has(edgeKey)) {
          edges.set(edgeKey, request.botId);
        }
        summaryParts.push(
          `${action.open ? "open door" : "close door"} at (${action.x},${action.y}) ${action.edge}`,
        );
        break;
      }
      case "placeItem": {
        if (action.assignedBotId !== undefined) {
          assertAssignableBot(action.assignedBotId);
        }
        const allowShared = action.allowShared ?? request.allowShared;
        const resolvedFacing = action.facing ?? ITEM_CATALOG[action.kind].defaultFacing;
        const footprint = footprintForItemFacing(action.kind, resolvedFacing);
        const rect: TileRect = {
          x: action.x,
          y: action.y,
          width: footprint.width,
          height: footprint.height,
        };
        if (isRectInBounds(rect, workingSpec.cols, workingSpec.rows)) {
          for (let ty = rect.y; ty < rect.y + rect.height; ty += 1) {
            for (let tx = rect.x; tx < rect.x + rect.width; tx += 1) {
              assertTileEditable({ x: tx, y: ty }, allowShared);
            }
          }
        }
        workingSpec = placeFreeformItem(
          workingSpec,
          action.kind,
          action.x,
          action.y,
          action.facing !== undefined ? { facing: action.facing } : undefined,
        );
        const placed = workingSpec.items[workingSpec.items.length - 1];
        if (placed === undefined) {
          throw new Error("Expected placed item after placeFreeformItem");
        }
        if (action.assignedBotId !== undefined) {
          workingSpec = assignItemBot(workingSpec, placed.id, action.assignedBotId);
        }
        items.set(placed.id, request.botId);
        createdItemIds.push(placed.id);
        summaryParts.push(`placed ${action.kind} (${placed.id}) at (${action.x},${action.y})`);
        break;
      }
      case "rotateItem": {
        const allowShared = action.allowShared ?? request.allowShared;
        assertItemEditable(action.itemId, allowShared);
        const existing = workingSpec.items.find((item) => item.id === action.itemId);
        if (existing !== undefined && !allowShared) {
          const rotatedRect: TileRect = {
            x: existing.origin.x,
            y: existing.origin.y,
            width: existing.footprint.height,
            height: existing.footprint.width,
          };
          if (isRectInBounds(rotatedRect, workingSpec.cols, workingSpec.rows)) {
            for (let ty = rotatedRect.y; ty < rotatedRect.y + rotatedRect.height; ty += 1) {
              for (let tx = rotatedRect.x; tx < rotatedRect.x + rotatedRect.width; tx += 1) {
                assertTileEditable({ x: tx, y: ty }, false, existing.id);
              }
            }
          }
        }
        workingSpec = rotateFreeformItem(workingSpec, action.itemId);
        summaryParts.push(`rotated ${action.itemId}`);
        break;
      }
      case "removeItem": {
        const allowShared = action.allowShared ?? request.allowShared;
        assertItemEditable(action.itemId, allowShared);
        workingSpec = removeFreeformItem(workingSpec, action.itemId);
        items.delete(action.itemId);
        summaryParts.push(`removed ${action.itemId}`);
        break;
      }
      case "assignItem": {
        const allowShared = action.allowShared ?? request.allowShared;
        assertItemEditable(action.itemId, allowShared);
        assertAssignableBot(action.assignedBotId);
        workingSpec = assignItemBot(workingSpec, action.itemId, action.assignedBotId);
        summaryParts.push(
          action.assignedBotId !== null
            ? `assigned ${action.itemId} to ${action.assignedBotId}`
            : `unassigned ${action.itemId}`,
        );
        break;
      }
      case "addRegion": {
        const allowShared = action.allowShared ?? request.allowShared;
        if (isRectInBounds(action.rect, workingSpec.cols, workingSpec.rows) && !allowShared) {
          for (const existingRegion of workingSpec.regions ?? []) {
            const owner = regions.get(existingRegion.id);
            if (
              owner !== undefined &&
              owner !== request.botId &&
              rectsOverlap(existingRegion.rect, action.rect)
            ) {
              throwOwnershipConflict(
                `Region "${existingRegion.label}" (${existingRegion.id})`,
                owner,
              );
            }
          }
          for (const [key, owner] of tiles.entries()) {
            if (owner === request.botId) {
              continue;
            }
            const coord = parseTileKeyCoord(key);
            if (coord !== null && isTileInRect(coord, action.rect)) {
              throwOwnershipConflict(`Tile (${coord.x},${coord.y})`, owner);
            }
          }
          for (const item of workingSpec.items) {
            const owner = items.get(item.id);
            if (owner === undefined || owner === request.botId) {
              continue;
            }
            if (furnitureFootprintTiles(item).some((tile) => isTileInRect(tile, action.rect))) {
              throwOwnershipConflict(`Item "${item.id}"`, owner);
            }
          }
        }
        workingSpec = addFreeformRegionLabel(workingSpec, {
          ...(action.id !== undefined ? { id: action.id } : {}),
          label: action.label,
          rect: action.rect,
        });
        const nextRegions = workingSpec.regions ?? [];
        const created = nextRegions[nextRegions.length - 1];
        if (created === undefined) {
          throw new Error("Expected created region after addFreeformRegionLabel");
        }
        regions.set(created.id, request.botId);
        createdRegionIds.push(created.id);
        summaryParts.push(`added region "${created.label}" (${created.id})`);
        break;
      }
      case "removeRegion": {
        const allowShared = action.allowShared ?? request.allowShared;
        assertRegionEditable(action.regionId, allowShared);
        workingSpec = removeFreeformRegionLabel(workingSpec, action.regionId);
        regions.delete(action.regionId);
        summaryParts.push(`removed region ${action.regionId}`);
        break;
      }
      default: {
        const unreachable: never = action;
        throw new OrganicActionRequestError(`Unsupported action: ${String(unreachable)}`);
      }
    }
  }

  const townChanged = request.actions.length > 0;
  const validatedSpec = townChanged
    ? validateEditedFreeformTownSpec(workingSpec, { previous: currentSpec })
    : currentSpec;

  if (request.persona !== undefined) {
    summaryParts.push(`updated persona "${request.persona.title}"`);
  }
  if (request.avatar !== undefined) {
    summaryParts.push("updated avatar");
  }

  return {
    townChanged,
    validatedSpec,
    nextOwnership: {
      schemaVersion: 1,
      tiles: Object.fromEntries(tiles),
      items: Object.fromEntries(items),
      regions: Object.fromEntries(regions),
      edges: Object.fromEntries(edges),
    },
    createdItemIds,
    createdRegionIds,
    actionKind: deriveActionKind(request),
    actionSummary: truncateSummary(summaryParts),
  };
}
