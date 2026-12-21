import { isRecord } from "../shared/isRecord.ts";
import { tileKey, type TileCoord } from "./grid.ts";
import {
  FLOOR_CATALOG,
  FLOOR_KIND_TO_CHAR,
  ITEM_CATALOG,
  ROOM_CATALOG,
  isFloorKind,
  isFloorMaterial,
  isFurnitureKind,
  isIndoorFloorKind,
  isRoomTypeId,
  isWallEdgeStyle,
  isWallPaletteKey,
  type BuildingDef,
  type BuildingKind,
  type CardinalDirection,
  type CompiledDoorEdge,
  type CompiledRegionDef,
  type CompiledRoomDef,
  type CompiledWallSegment,
  type CutawayWallEdge,
  type FloorKind,
  type FloorMaterial,
  type FloorTileLook,
  type FootprintSize,
  type FurnitureItem,
  type FurnitureKind,
  type RoomDoorEdge,
  type RoomTypeId,
  type TileRect,
  type TownMap,
  type TownSlot,
  type WallEdgeKind,
  type WallEdgeStyle,
  type WallPaletteKey,
} from "./rooms.ts";

/** Residential plot metadata reserved for a placed home room (keeps 7x7 max footprint for future growth). */
interface HomePlotSpec {
  readonly row: number;
  readonly col: number;
  readonly plotRect: TileRect;
  readonly maxHouseRect: TileRect;
}

/** Placed non-home room anchored at a discrete grid origin. */
export interface PlacedStandardRoom {
  readonly id: string;
  readonly type: Exclude<RoomTypeId, "home">;
  readonly x: number;
  readonly y: number;
  readonly label?: string;
  readonly buildingGroup?: string;
}

/** Placed home room carrying its stage (`1`), reserved residential plot, and optional owner bot id. */
export interface PlacedHomeRoom {
  readonly id: string;
  readonly type: "home";
  readonly x: number;
  readonly y: number;
  readonly label?: string;
  readonly buildingGroup?: string;
  readonly stage: 1;
  readonly plot: HomePlotSpec;
  readonly assignedBotId?: string;
}

/** Any placed room in a `TownSpec`. */
export type PlacedRoom = PlacedStandardRoom | PlacedHomeRoom;

/** Single source of truth for outdoor decor kinds and their display labels. */
export const OUTDOOR_DECOR_KINDS = [
  { kind: "tree", label: "Tree" },
  { kind: "flower-bed", label: "Flowerbed" },
  { kind: "lamp-post", label: "Lamp post" },
] as const;

/** Outdoor prop kinds supported by `TownSpec.outdoorDecor`. */
export type OutdoorDecorKind = (typeof OUTDOOR_DECOR_KINDS)[number]["kind"];

/** Outdoor prop placed outside room interiors (park props, street trees). */
export interface OutdoorDecorItem {
  readonly id: string;
  readonly kind: OutdoorDecorKind;
  readonly origin: TileCoord;
  readonly footprint: FootprintSize;
  readonly facing: CardinalDirection;
}

/** Plain, validated town layout specification compiled into a `TownMap`. */
export interface TownSpec {
  readonly cols: number;
  readonly rows: number;
  readonly rooms: readonly PlacedRoom[];
  readonly pathTiles: readonly TileCoord[];
  readonly outdoorDecor: readonly OutdoorDecorItem[];
}

/** One explicit floor cell in a Schema 4 freeform town spec (omitted tiles default to `"grass"`). */
export interface FloorTileSpec {
  readonly x: number;
  readonly y: number;
  readonly kind: FloorKind;
  readonly material?: FloorMaterial;
  readonly color?: string;
}

/** One explicit wall edge on a discrete tile (e.g. an interior partition or explicit boundary wall). */
export interface WallEdgeSpec {
  readonly x: number;
  readonly y: number;
  readonly edge: CardinalDirection;
  readonly kind?: WallEdgeKind;
  readonly style?: WallEdgeStyle;
  readonly palette?: WallPaletteKey;
}

/** Visual override applied to any wall edge (derived shell or stored partition/wall). */
export interface WallLookSpec {
  readonly x: number;
  readonly y: number;
  readonly edge: CardinalDirection;
  readonly style?: WallEdgeStyle;
  readonly palette?: WallPaletteKey;
}

/** One doorway opening punched through an auto-wall shell or explicit wall edge. */
export interface DoorEdgeSpec {
  readonly x: number;
  readonly y: number;
  readonly edge: CardinalDirection;
}

/** One placed furniture, station, landmark, or outdoor decor item in a Schema 4 freeform town spec. */
export interface PlacedItem {
  readonly id: string;
  readonly kind: FurnitureKind;
  readonly origin: TileCoord;
  readonly footprint: FootprintSize;
  readonly facing: CardinalDirection;
  readonly assignedBotId?: string;
}

/** Optional labeled region in a Schema 4 freeform town spec (signs/metadata only; never grants roles). */
export type LabeledRegionSpec = CompiledRegionDef;

/** Non-fatal validation note recorded when an optional visual override is dropped during Schema 4 parse. */
interface FreeformTownValidationNote {
  readonly code:
    | "dropped-floor-material"
    | "dropped-floor-color"
    | "dropped-wall-style"
    | "dropped-wall-palette"
    | "dropped-wall-look";
  readonly message: string;
}

/** Validated Schema 4 freeform town spec paired with any non-fatal parse notes. */
interface FreeformTownValidationResult {
  readonly spec: FreeformTownSpec;
  readonly notes: readonly FreeformTownValidationNote[];
}

/** Schema 4 freeform town layout specification persisted as layers without rooms as atoms. */
export interface FreeformTownSpec {
  readonly cols: number;
  readonly rows: number;
  readonly floors: readonly FloorTileSpec[];
  readonly wallEdges: readonly WallEdgeSpec[];
  readonly doors: readonly DoorEdgeSpec[];
  readonly items: readonly PlacedItem[];
  readonly regions?: readonly LabeledRegionSpec[];
  readonly wallLooks?: readonly WallLookSpec[];
}

/** Discriminates a validated Schema 4 `FreeformTownSpec` from a Schema 1–3 room-based `TownSpec`. */
export function isFreeformTownSpec(spec: TownSpec | FreeformTownSpec): spec is FreeformTownSpec {
  return "floors" in spec;
}

/**
 * Returns true when an unvalidated payload has the shape of a Schema 4 `FreeformTownSpec`
 * candidate (an object with a `floors` array and no legacy `rooms` key).
 */
export function isFreeformTownSpecCandidate(value: unknown): boolean {
  return isRecord(value) && Array.isArray(value.floors) && !Object.hasOwn(value, "rooms");
}

/** Structured reason metadata attached to `TownSpecValidationError` for user-facing editor feedback. */
export type TownSpecValidationDetail =
  | {
      readonly code: "room-overlap";
      readonly existingRoomType?: RoomTypeId;
      readonly existingRoomLabel?: string;
    }
  | {
      readonly code: "out-of-bounds";
    }
  | {
      readonly code: "map-shrink";
    }
  | {
      readonly code: "unreachable";
      readonly roomType?: RoomTypeId;
      readonly roomLabel?: string;
    }
  | {
      readonly code: "blocked-by-decor";
      readonly decorKind: OutdoorDecorKind;
    }
  | {
      readonly code: "blocked-by-furniture";
      readonly roomType?: RoomTypeId;
      readonly roomLabel?: string;
    }
  | {
      readonly code: "blocked-by-slot";
    }
  | {
      readonly code: "decor-in-room";
      readonly decorKind: OutdoorDecorKind;
      readonly roomType: RoomTypeId;
      readonly roomLabel?: string;
    }
  | {
      readonly code: "decor-on-path";
      readonly decorKind: OutdoorDecorKind;
    }
  | {
      readonly code: "disconnected-building-group";
    }
  | {
      readonly code: "duplicate-home-assignment";
    }
  | {
      readonly code: "room-limit-exceeded";
      readonly roomType: RoomTypeId;
      readonly maxCount: number;
    }
  | {
      readonly code: "map-too-large";
    }
  | {
      readonly code: "disconnected-door";
      readonly reason?: "off-map" | "no-wall" | "blocked";
    }
  | {
      readonly code: "invalid-partition";
      readonly reason: "exterior-shell" | "not-indoor";
    }
  | {
      readonly code: "item-overlap";
      readonly existingItemId: string;
      readonly itemId: string;
    }
  | {
      readonly code: "invalid-item-floor";
      readonly itemKind: FurnitureKind;
      readonly floorKind: FloorKind;
    }
  | {
      readonly code: "item-straddles-wall";
      readonly itemId: string;
    }
  | {
      readonly code: "duplicate-item-assignment";
      readonly itemId: string;
      readonly existingItemId: string;
    }
  | {
      readonly code: "item-limit-exceeded";
      readonly itemKind: FurnitureKind;
      readonly maxCount: number;
    }
  | {
      readonly code: "item-not-assignable";
      readonly itemKind: FurnitureKind;
    }
  | {
      readonly code: "no-wall-on-edge";
    };

/** Thrown when a `TownSpec` fails structural, bounds, overlap, plot, or group validation. */
export class TownSpecValidationError extends Error {
  readonly code: TownSpecValidationDetail["code"] | undefined;
  readonly detail: TownSpecValidationDetail | undefined;

  constructor(message: string, detail?: TownSpecValidationDetail) {
    super(message);
    this.name = "TownSpecValidationError";
    this.code = detail?.code;
    this.detail = detail;
  }
}

const DEFAULT_TOWN_COLS = 24;
const DEFAULT_TOWN_ROWS = 24;
/** Maximum allowed town width or height in tiles. */
export const MAX_TOWN_SIDE = 256;
const PLOT_WIDTH = 8;
const PLOT_HEIGHT = 8;
const MAX_HOUSE_WIDTH = 7;
const MAX_HOUSE_HEIGHT = 7;
const MAX_ASSIGNED_BOT_ID_LENGTH = 256;

const EMPTY_RECT: TileRect = { x: 0, y: 0, width: 0, height: 0 };

const VALID_OUTDOOR_DECOR_KINDS: ReadonlySet<string> = new Set(
  OUTDOOR_DECOR_KINDS.map((entry) => entry.kind),
);

const VALID_CARDINAL_DIRECTIONS: ReadonlySet<string> = new Set<CardinalDirection>([
  "north",
  "south",
  "east",
  "west",
]);

export const OPPOSITE_DIRECTION: Readonly<Record<CardinalDirection, CardinalDirection>> = {
  north: "south",
  south: "north",
  east: "west",
  west: "east",
};

/** Returns every discrete tile inside `rect`, in row-major order. */
export function rectTiles(rect: TileRect): TileCoord[] {
  const tiles: TileCoord[] = [];
  for (let y = rect.y; y < rect.y + rect.height; y += 1) {
    for (let x = rect.x; x < rect.x + rect.width; x += 1) {
      tiles.push({ x, y });
    }
  }
  return tiles;
}

/** Returns true if `tile` lies inside `rect`. */
export function isTileInRect(tile: TileCoord, rect: TileRect): boolean {
  return (
    tile.x >= rect.x &&
    tile.x < rect.x + rect.width &&
    tile.y >= rect.y &&
    tile.y < rect.y + rect.height
  );
}

/** Returns all discrete tiles covered by a furniture item's footprint. */
export function furnitureFootprintTiles(item: FurnitureItem): TileCoord[] {
  return rectTiles({
    x: item.origin.x,
    y: item.origin.y,
    width: item.footprint.width,
    height: item.footprint.height,
  });
}

function isSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isPositiveInt(value: unknown): value is number {
  return isSafeInt(value) && value >= 1;
}

function isNonNegativeInt(value: unknown): value is number {
  return isSafeInt(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Type guard verifying that an unknown value is a supported `OutdoorDecorKind`. */
export function isOutdoorDecorKind(value: unknown): value is OutdoorDecorKind {
  return typeof value === "string" && VALID_OUTDOOR_DECOR_KINDS.has(value);
}

export function isCardinalDirection(value: unknown): value is CardinalDirection {
  return typeof value === "string" && VALID_CARDINAL_DIRECTIONS.has(value);
}

function isRectContainedIn(inner: TileRect, outer: TileRect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

export function isRectInBounds(rect: TileRect, cols: number, rows: number): boolean {
  return (
    rect.x >= 0 &&
    rect.y >= 0 &&
    rect.x + rect.width <= cols &&
    rect.y + rect.height <= rows
  );
}

export function roomRect(room: PlacedRoom): TileRect {
  const def = ROOM_CATALOG[room.type];
  return {
    x: room.x,
    y: room.y,
    width: def.footprint.width,
    height: def.footprint.height,
  };
}

function parseTileRect(raw: unknown, context: string): TileRect {
  if (!isRecord(raw)) {
    throw new TownSpecValidationError(`${context} must be a rect object`);
  }
  const { x, y, width, height } = raw;
  if (!isSafeInt(x) || !isSafeInt(y) || !isPositiveInt(width) || !isPositiveInt(height)) {
    throw new TownSpecValidationError(
      `${context} must have integer x, y and positive integer width, height`,
    );
  }
  return { x, y, width, height };
}

function parseHomePlot(
  rawPlot: unknown,
  roomId: string,
  houseRect: TileRect,
  cols: number,
  rows: number,
): HomePlotSpec {
  if (!isRecord(rawPlot)) {
    throw new TownSpecValidationError(`Home room "${roomId}" requires a plot`);
  }
  const { row, col } = rawPlot;
  if (!isNonNegativeInt(row) || !isNonNegativeInt(col)) {
    throw new TownSpecValidationError(
      `Home room "${roomId}" plot must have non-negative integer row and col`,
    );
  }
  const plotRect = parseTileRect(rawPlot.plotRect, `Home room "${roomId}" plot.plotRect`);
  const maxHouseRect = parseTileRect(
    rawPlot.maxHouseRect,
    `Home room "${roomId}" plot.maxHouseRect`,
  );
  if (!isRectInBounds(plotRect, cols, rows)) {
    throw new TownSpecValidationError(
      `Home room "${roomId}" plotRect (${plotRect.x},${plotRect.y} ${plotRect.width}x${plotRect.height}) is out of bounds for ${cols}x${rows} town`,
      { code: "out-of-bounds" },
    );
  }
  if (!isRectContainedIn(maxHouseRect, plotRect)) {
    throw new TownSpecValidationError(
      `Home room "${roomId}" maxHouseRect must fit inside its plotRect`,
    );
  }
  if (!isRectContainedIn(houseRect, maxHouseRect)) {
    throw new TownSpecValidationError(
      `Home room "${roomId}" footprint must fit inside its plot.maxHouseRect`,
    );
  }
  return { row, col, plotRect, maxHouseRect };
}

export function areRectsOrthogonallyAdjacent(a: TileRect, b: TileRect): boolean {
  const shareVerticalEdge =
    (a.x + a.width === b.x || b.x + b.width === a.x) &&
    Math.max(a.y, b.y) < Math.min(a.y + a.height, b.y + b.height);
  const shareHorizontalEdge =
    (a.y + a.height === b.y || b.y + b.height === a.y) &&
    Math.max(a.x, b.x) < Math.min(a.x + a.width, b.x + b.width);
  return shareVerticalEdge || shareHorizontalEdge;
}

/** Partitions rooms into orthogonally-adjacent connected components, preserving original order. */
export function partitionAdjacentRoomComponents<T extends PlacedRoom>(
  rooms: readonly T[],
): readonly (readonly T[])[] {
  const rects = rooms.map(roomRect);
  const visited = new Set<number>();
  const components: T[][] = [];

  for (let start = 0; start < rooms.length; start += 1) {
    if (visited.has(start)) {
      continue;
    }
    const indices: number[] = [];
    const queue: number[] = [start];
    visited.add(start);
    let head = 0;

    while (head < queue.length) {
      const idx = queue[head];
      head += 1;
      if (idx === undefined) {
        continue;
      }
      indices.push(idx);
      const curRect = rects[idx];
      if (curRect === undefined) {
        continue;
      }
      for (let other = 0; other < rects.length; other += 1) {
        if (visited.has(other)) {
          continue;
        }
        const otherRect = rects[other];
        if (otherRect !== undefined && areRectsOrthogonallyAdjacent(curRect, otherRect)) {
          visited.add(other);
          queue.push(other);
        }
      }
    }

    indices.sort((a, b) => a - b);
    const component: T[] = [];
    for (const idx of indices) {
      const member = rooms[idx];
      if (member !== undefined) {
        component.push(member);
      }
    }
    components.push(component);
  }

  return components;
}

function assertBuildingGroupsConnected(rooms: readonly PlacedRoom[]): void {
  const byGroup = new Map<string, PlacedRoom[]>();
  for (const room of rooms) {
    if (room.buildingGroup === undefined) {
      continue;
    }
    const list = byGroup.get(room.buildingGroup);
    if (list !== undefined) {
      list.push(room);
    } else {
      byGroup.set(room.buildingGroup, [room]);
    }
  }

  for (const [groupId, groupRooms] of byGroup) {
    if (groupRooms.length <= 1) {
      continue;
    }
    if (partitionAdjacentRoomComponents(groupRooms).length > 1) {
      throw new TownSpecValidationError(
        `Building group "${groupId}" contains rooms that are not orthogonally adjacent`,
        { code: "disconnected-building-group" },
      );
    }
  }
}

function parsePlacedRoom(
  rawRoom: unknown,
  index: number,
  cols: number,
  rows: number,
): PlacedRoom {
  if (!isRecord(rawRoom)) {
    throw new TownSpecValidationError(`Room at index ${index} must be an object`);
  }
  const { id, type, x, y, label, buildingGroup, assignedBotId } = rawRoom;
  if (!isNonEmptyString(id)) {
    throw new TownSpecValidationError(`Room at index ${index} must have a non-empty string id`);
  }
  if (!isRoomTypeId(type)) {
    throw new TownSpecValidationError(`Unknown room type "${String(type)}" for room "${id}"`);
  }
  if (!isSafeInt(x) || !isSafeInt(y)) {
    throw new TownSpecValidationError(`Room "${id}" must have integer x and y coordinates`);
  }
  if (label !== undefined && !isNonEmptyString(label)) {
    throw new TownSpecValidationError(`Room "${id}" label must be a non-empty string when set`);
  }
  if (buildingGroup !== undefined && !isNonEmptyString(buildingGroup)) {
    throw new TownSpecValidationError(
      `Room "${id}" buildingGroup must be a non-empty string when set`,
    );
  }
  if (assignedBotId !== undefined) {
    if (type !== "home") {
      throw new TownSpecValidationError(`Room "${id}" (${type}) cannot specify assignedBotId`);
    }
    if (!isNonEmptyString(assignedBotId)) {
      throw new TownSpecValidationError(
        `Home room "${id}" assignedBotId must be a non-empty string when set`,
      );
    }
    if (assignedBotId.length > MAX_ASSIGNED_BOT_ID_LENGTH) {
      throw new TownSpecValidationError(
        `Home room "${id}" assignedBotId exceeds ${MAX_ASSIGNED_BOT_ID_LENGTH} characters`,
      );
    }
  }

  const def = ROOM_CATALOG[type];
  if (buildingGroup !== undefined && def.category === "outdoor") {
    throw new TownSpecValidationError(
      `Outdoor room "${id}" (${type}) cannot belong to buildingGroup "${buildingGroup}"`,
    );
  }

  const rect: TileRect = { x, y, width: def.footprint.width, height: def.footprint.height };
  if (!isRectInBounds(rect, cols, rows)) {
    throw new TownSpecValidationError(
      `Room "${id}" (${type}) at (${x},${y}) with footprint ${rect.width}x${rect.height} is out of bounds for ${cols}x${rows} town`,
      { code: "out-of-bounds" },
    );
  }

  const optionalMeta: { readonly label?: string; readonly buildingGroup?: string } = {
    ...(label !== undefined ? { label } : {}),
    ...(buildingGroup !== undefined ? { buildingGroup } : {}),
  };

  if (type === "home") {
    if (rawRoom.stage !== 1) {
      throw new TownSpecValidationError(
        `Home room "${id}" must specify stage: 1 (got ${String(rawRoom.stage)})`,
      );
    }
    const plot = parseHomePlot(rawRoom.plot, id, rect, cols, rows);
    return {
      id,
      type: "home",
      x,
      y,
      stage: 1,
      plot,
      ...(typeof assignedBotId === "string" ? { assignedBotId } : {}),
      ...optionalMeta,
    };
  }

  return {
    id,
    type,
    x,
    y,
    ...optionalMeta,
  };
}

function parseTownDimensions(
  input: Record<string, unknown>,
  label: string,
): { readonly cols: number; readonly rows: number } {
  const { cols, rows } = input;
  if (!isPositiveInt(cols) || !isPositiveInt(rows)) {
    throw new TownSpecValidationError(`${label} cols and rows must be positive integers`);
  }
  if (cols > MAX_TOWN_SIDE || rows > MAX_TOWN_SIDE) {
    throw new TownSpecValidationError(
      `${label} cols (${cols}) and rows (${rows}) cannot exceed ${MAX_TOWN_SIDE}`,
      { code: "map-too-large" },
    );
  }
  return { cols, rows };
}

function parseItemGeometry(
  rawItem: Record<string, unknown>,
  label: string,
  cols: number,
  rows: number,
): {
  readonly origin: TileCoord;
  readonly footprint: FootprintSize;
  readonly facing: CardinalDirection;
} {
  const { origin, footprint, facing } = rawItem;
  if (!isRecord(origin) || !isSafeInt(origin.x) || !isSafeInt(origin.y)) {
    throw new TownSpecValidationError(`${label} must have integer origin { x, y }`);
  }
  if (
    !isRecord(footprint) ||
    !isPositiveInt(footprint.width) ||
    !isPositiveInt(footprint.height)
  ) {
    throw new TownSpecValidationError(
      `${label} must have positive integer footprint { width, height }`,
    );
  }
  if (!isCardinalDirection(facing)) {
    throw new TownSpecValidationError(`${label} has invalid facing "${String(facing)}"`);
  }
  const rect: TileRect = {
    x: origin.x,
    y: origin.y,
    width: footprint.width,
    height: footprint.height,
  };
  if (!isRectInBounds(rect, cols, rows)) {
    throw new TownSpecValidationError(
      `${label} at (${origin.x},${origin.y}) is out of bounds for ${cols}x${rows} town`,
      { code: "out-of-bounds" },
    );
  }
  return {
    origin: { x: origin.x, y: origin.y },
    footprint: { width: footprint.width, height: footprint.height },
    facing,
  };
}

function parseOutdoorDecorItem(
  rawItem: unknown,
  index: number,
  cols: number,
  rows: number,
): OutdoorDecorItem {
  if (!isRecord(rawItem)) {
    throw new TownSpecValidationError(`Outdoor decor at index ${index} must be an object`);
  }
  const { id, kind } = rawItem;
  if (!isNonEmptyString(id)) {
    throw new TownSpecValidationError(
      `Outdoor decor at index ${index} must have a non-empty string id`,
    );
  }
  if (!isOutdoorDecorKind(kind)) {
    throw new TownSpecValidationError(
      `Unknown outdoor decor kind "${String(kind)}" for "${id}"`,
    );
  }
  const geometry = parseItemGeometry(rawItem, `Outdoor decor "${id}"`, cols, rows);
  return { id, kind, ...geometry };
}

/** Throws `TownSpecValidationError` (`room-limit-exceeded`) if `count` exceeds the catalog cap for `type`. */
export function assertRoomTypeCountWithinLimit(type: RoomTypeId, count: number): void {
  const maxPerTown = ROOM_CATALOG[type].maxPerTown;
  if (maxPerTown !== undefined && count > maxPerTown) {
    throw new TownSpecValidationError(
      `At most ${maxPerTown} "${type}" ${maxPerTown === 1 ? "room is" : "rooms are"} allowed per town`,
      { code: "room-limit-exceeded", roomType: type, maxCount: maxPerTown },
    );
  }
}

/** Validates untrusted or constructed plain data into a `TownSpec`, throwing `TownSpecValidationError` on failure. */
export function validateTownSpec(input: unknown): TownSpec {
  if (!isRecord(input)) {
    throw new TownSpecValidationError("TownSpec must be an object");
  }
  const { cols, rows } = parseTownDimensions(input, "TownSpec");
  const { rooms: rawRooms, pathTiles: rawPaths, outdoorDecor: rawDecor } = input;
  if (!Array.isArray(rawRooms)) {
    throw new TownSpecValidationError("TownSpec rooms must be an array");
  }
  if (!Array.isArray(rawPaths)) {
    throw new TownSpecValidationError("TownSpec pathTiles must be an array");
  }
  if (!Array.isArray(rawDecor)) {
    throw new TownSpecValidationError("TownSpec outdoorDecor must be an array");
  }

  const rooms: PlacedRoom[] = [];
  const seenRoomIds = new Set<string>();
  const roomCountByType = new Map<RoomTypeId, number>();
  const roomTileOwner = new Map<string, PlacedRoom>();
  const plotTileOwner = new Map<string, PlacedHomeRoom>();
  const assignedHomeByBotId = new Map<string, string>();

  for (let i = 0; i < rawRooms.length; i += 1) {
    const room = parsePlacedRoom(rawRooms[i], i, cols, rows);
    if (seenRoomIds.has(room.id)) {
      throw new TownSpecValidationError(`Duplicate room id "${room.id}"`);
    }
    seenRoomIds.add(room.id);

    const nextTypeCount = (roomCountByType.get(room.type) ?? 0) + 1;
    roomCountByType.set(room.type, nextTypeCount);
    assertRoomTypeCountWithinLimit(room.type, nextTypeCount);

    for (const tile of rectTiles(roomRect(room))) {
      const key = tileKey(tile);
      const existing = roomTileOwner.get(key);
      if (existing !== undefined) {
        throw new TownSpecValidationError(
          `Room "${room.id}" overlaps room "${existing.id}" at (${tile.x},${tile.y})`,
          {
            code: "room-overlap",
            existingRoomType: existing.type,
            ...(existing.label !== undefined ? { existingRoomLabel: existing.label } : {}),
          },
        );
      }
      roomTileOwner.set(key, room);
    }

    if (room.type === "home") {
      if (room.assignedBotId !== undefined) {
        const existingHomeId = assignedHomeByBotId.get(room.assignedBotId);
        if (existingHomeId !== undefined) {
          throw new TownSpecValidationError(
            `Bot "${room.assignedBotId}" is assigned to multiple homes ("${existingHomeId}" and "${room.id}")`,
            { code: "duplicate-home-assignment" },
          );
        }
        assignedHomeByBotId.set(room.assignedBotId, room.id);
      }
      for (const tile of rectTiles(room.plot.plotRect)) {
        const key = tileKey(tile);
        const existing = plotTileOwner.get(key);
        if (existing !== undefined) {
          throw new TownSpecValidationError(
            `Home plot "${room.id}" overlaps home plot "${existing.id}" at (${tile.x},${tile.y})`,
            {
              code: "room-overlap",
              existingRoomType: "home",
              ...(existing.label !== undefined ? { existingRoomLabel: existing.label } : {}),
            },
          );
        }
        plotTileOwner.set(key, room);
      }
    }

    rooms.push(room);
  }

  assertBuildingGroupsConnected(rooms);

  const pathTiles: TileCoord[] = [];
  for (let i = 0; i < rawPaths.length; i += 1) {
    const rawTile: unknown = rawPaths[i];
    if (!isRecord(rawTile) || !isSafeInt(rawTile.x) || !isSafeInt(rawTile.y)) {
      throw new TownSpecValidationError(`pathTiles[${i}] must have integer x and y`);
    }
    if (rawTile.x < 0 || rawTile.x >= cols || rawTile.y < 0 || rawTile.y >= rows) {
      throw new TownSpecValidationError(
        `pathTiles[${i}] (${rawTile.x},${rawTile.y}) is out of bounds for ${cols}x${rows} town`,
        { code: "out-of-bounds" },
      );
    }
    pathTiles.push({ x: rawTile.x, y: rawTile.y });
  }

  const outdoorDecor: OutdoorDecorItem[] = [];
  const seenDecorIds = new Set<string>();
  for (let i = 0; i < rawDecor.length; i += 1) {
    const item = parseOutdoorDecorItem(rawDecor[i], i, cols, rows);
    if (seenDecorIds.has(item.id)) {
      throw new TownSpecValidationError(`Duplicate outdoor decor id "${item.id}"`);
    }
    seenDecorIds.add(item.id);
    outdoorDecor.push(item);
  }

  return { cols, rows, rooms, pathTiles, outdoorDecor };
}

export function resolveDoorEdgeTiles(
  rect: TileRect,
  door: RoomDoorEdge,
): { readonly inner: TileCoord; readonly outer: TileCoord } {
  switch (door.edge) {
    case "north":
      return {
        inner: { x: rect.x + door.offset, y: rect.y },
        outer: { x: rect.x + door.offset, y: rect.y - 1 },
      };
    case "south":
      return {
        inner: { x: rect.x + door.offset, y: rect.y + rect.height - 1 },
        outer: { x: rect.x + door.offset, y: rect.y + rect.height },
      };
    case "west":
      return {
        inner: { x: rect.x, y: rect.y + door.offset },
        outer: { x: rect.x - 1, y: rect.y + door.offset },
      };
    case "east":
      return {
        inner: { x: rect.x + rect.width - 1, y: rect.y + door.offset },
        outer: { x: rect.x + rect.width, y: rect.y + door.offset },
      };
    default: {
      const unreachable: never = door.edge;
      throw new Error(`Unhandled door edge: ${String(unreachable)}`);
    }
  }
}

function isEdgeSharedWithInterior(
  rect: TileRect,
  edge: CutawayWallEdge,
  selfRoomIds: ReadonlySet<string>,
  interiorTileOwner: ReadonlyMap<string, string>,
): boolean {
  if (edge === "north") {
    for (let x = rect.x; x < rect.x + rect.width; x += 1) {
      const owner = interiorTileOwner.get(tileKey({ x, y: rect.y - 1 }));
      if (owner === undefined || selfRoomIds.has(owner)) {
        return false;
      }
    }
    return true;
  }
  for (let y = rect.y; y < rect.y + rect.height; y += 1) {
    const owner = interiorTileOwner.get(tileKey({ x: rect.x - 1, y }));
    if (owner === undefined || selfRoomIds.has(owner)) {
      return false;
    }
  }
  return true;
}

function compileBuildings(
  rooms: readonly PlacedRoom[],
  interiorTileOwner: ReadonlyMap<string, string>,
): readonly BuildingDef[] {
  const buildings: BuildingDef[] = [];
  const emittedGroups = new Set<string>();

  for (const room of rooms) {
    const def = ROOM_CATALOG[room.type];
    if (def.buildingKind === null) {
      continue;
    }

    if (room.buildingGroup !== undefined) {
      if (emittedGroups.has(room.buildingGroup)) {
        continue;
      }
      emittedGroups.add(room.buildingGroup);

      const groupRooms = rooms.filter(
        (candidate) =>
          candidate.buildingGroup === room.buildingGroup &&
          ROOM_CATALOG[candidate.type].buildingKind !== null,
      );
      const groupRects = groupRooms.map(roomRect);
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      let areaSum = 0;

      for (const rect of groupRects) {
        minX = Math.min(minX, rect.x);
        minY = Math.min(minY, rect.y);
        maxX = Math.max(maxX, rect.x + rect.width);
        maxY = Math.max(maxY, rect.y + rect.height);
        areaSum += rect.width * rect.height;
      }

      const bbox: TileRect = {
        x: minX,
        y: minY,
        width: maxX - minX,
        height: maxY - minY,
      };

      if (areaSum === bbox.width * bbox.height) {
        const selfIds = new Set(groupRooms.map((member) => member.id));
        const declaredWalls = new Set<CutawayWallEdge>(
          groupRooms.flatMap((member) => ROOM_CATALOG[member.type].wallEdges),
        );
        const wallEdges: CutawayWallEdge[] = (["north", "west"] as const).filter(
          (edge) =>
            declaredWalls.has(edge) &&
            !isEdgeSharedWithInterior(bbox, edge, selfIds, interiorTileOwner),
        );
        buildings.push({
          id: room.buildingGroup,
          kind: def.buildingKind,
          label: room.label ?? def.defaultLabel,
          rect: bbox,
          wallEdges,
        });
      } else {
        for (const member of groupRooms) {
          const memberDef = ROOM_CATALOG[member.type];
          if (memberDef.buildingKind === null) {
            continue;
          }
          const memberRect = roomRect(member);
          const selfIds = new Set<string>([member.id]);
          const wallEdges = memberDef.wallEdges.filter(
            (edge) => !isEdgeSharedWithInterior(memberRect, edge, selfIds, interiorTileOwner),
          );
          buildings.push({
            id: member.id,
            kind: memberDef.buildingKind,
            label: member.label ?? memberDef.defaultLabel,
            rect: memberRect,
            wallEdges,
          });
        }
      }
      continue;
    }

    const rect = roomRect(room);
    const selfIds = new Set<string>([room.id]);
    const wallEdges = def.wallEdges.filter(
      (edge) => !isEdgeSharedWithInterior(rect, edge, selfIds, interiorTileOwner),
    );
    buildings.push({
      id: room.id,
      kind: def.buildingKind,
      label: room.label ?? def.defaultLabel,
      rect,
      wallEdges,
    });
  }

  return buildings;
}

function compileDoorwayTiles(rooms: readonly PlacedRoom[]): readonly TileCoord[] {
  const declaredDoors = new Set<string>();
  const resolvedDoors: {
    readonly edge: CardinalDirection;
    readonly inner: TileCoord;
    readonly outer: TileCoord;
  }[] = [];

  for (const room of rooms) {
    const def = ROOM_CATALOG[room.type];
    const rect = roomRect(room);
    for (const door of def.doorEdges) {
      const resolved = resolveDoorEdgeTiles(rect, door);
      declaredDoors.add(`${tileKey(resolved.inner)}:${door.edge}`);
      resolvedDoors.push({ edge: door.edge, ...resolved });
    }
  }

  const doorwayTiles: TileCoord[] = [];
  const seenDoorwayKeys = new Set<string>();
  for (const door of resolvedDoors) {
    if (door.edge !== "north" && door.edge !== "west") {
      continue;
    }
    const opposite = OPPOSITE_DIRECTION[door.edge];
    if (!declaredDoors.has(`${tileKey(door.outer)}:${opposite}`)) {
      continue;
    }
    const key = tileKey(door.inner);
    if (!seenDoorwayKeys.has(key)) {
      seenDoorwayKeys.add(key);
      doorwayTiles.push(door.inner);
    }
  }

  return doorwayTiles;
}

function resolveRoomIdPrefixes(rooms: readonly PlacedRoom[]): ReadonlyMap<string, string> {
  const groupFurnitureSuffixCounts = new Map<string, number>();
  const groupSlotSuffixCounts = new Map<string, number>();
  for (const room of rooms) {
    if (room.buildingGroup === undefined) {
      continue;
    }
    const def = ROOM_CATALOG[room.type];
    for (const item of def.furniture) {
      const key = `${room.buildingGroup}:${item.idSuffix}`;
      groupFurnitureSuffixCounts.set(key, (groupFurnitureSuffixCounts.get(key) ?? 0) + 1);
    }
    for (const slot of def.slots) {
      const key = `${room.buildingGroup}:${slot.idSuffix}`;
      groupSlotSuffixCounts.set(key, (groupSlotSuffixCounts.get(key) ?? 0) + 1);
    }
  }

  const prefixes = new Map<string, string>();
  for (const room of rooms) {
    if (room.buildingGroup !== undefined) {
      const def = ROOM_CATALOG[room.type];
      const hasCollision =
        def.furniture.some(
          (item) => (groupFurnitureSuffixCounts.get(`${room.buildingGroup}:${item.idSuffix}`) ?? 0) > 1,
        ) ||
        def.slots.some(
          (slot) => (groupSlotSuffixCounts.get(`${room.buildingGroup}:${slot.idSuffix}`) ?? 0) > 1,
        );
      prefixes.set(room.id, hasCollision ? room.id : room.buildingGroup);
    } else {
      prefixes.set(room.id, room.id);
    }
  }
  return prefixes;
}

function blockedByFurnitureDetail(room?: PlacedRoom): TownSpecValidationDetail {
  if (room === undefined) {
    return { code: "blocked-by-furniture" };
  }
  return {
    code: "blocked-by-furniture",
    roomType: room.type,
    ...(room.label !== undefined ? { roomLabel: room.label } : {}),
  };
}

function decorRoomConflictDetail(
  decorKind: OutdoorDecorKind,
  room: PlacedRoom | undefined,
  outdoorDetail: TownSpecValidationDetail,
): TownSpecValidationDetail {
  if (room === undefined) {
    return { code: "blocked-by-decor", decorKind };
  }
  const category = ROOM_CATALOG[room.type].category;
  switch (category) {
    case "outdoor":
      return outdoorDetail;
    case "indoor":
    case "corridor":
      return {
        code: "decor-in-room",
        decorKind,
        roomType: room.type,
        ...(room.label !== undefined ? { roomLabel: room.label } : {}),
      };
    default: {
      const unreachable: never = category;
      throw new Error(`Unhandled room category: ${String(unreachable)}`);
    }
  }
}

function paintCatalogRoomFloors(
  floorGrid: FloorKind[][],
  x: number,
  y: number,
  type: RoomTypeId,
): TileRect {
  const def = ROOM_CATALOG[type];
  const rect: TileRect = {
    x,
    y,
    width: def.footprint.width,
    height: def.footprint.height,
  };
  for (const tile of rectTiles(rect)) {
    const row = floorGrid[tile.y];
    if (row !== undefined) {
      row[tile.x] = def.floor;
    }
  }
  for (const override of def.floorOverrides) {
    const worldOverride: TileRect = {
      x: x + override.rect.x,
      y: y + override.rect.y,
      width: override.rect.width,
      height: override.rect.height,
    };
    for (const tile of rectTiles(worldOverride)) {
      const row = floorGrid[tile.y];
      if (row !== undefined) {
        row[tile.x] = override.floor;
      }
    }
  }
  return rect;
}

function appendCatalogRoomItems(
  items: PlacedItem[],
  prefix: string,
  x: number,
  y: number,
  type: RoomTypeId,
  homeAssignedBotId?: string,
): void {
  const def = ROOM_CATALOG[type];
  for (const template of def.furniture) {
    const assignedBotId =
      type === "home" && template.kind === "bed" ? homeAssignedBotId : undefined;
    items.push({
      id: `${prefix}-${template.idSuffix}`,
      kind: template.kind,
      origin: { x: x + template.origin.x, y: y + template.origin.y },
      footprint: template.footprint,
      facing: template.facing,
      ...(assignedBotId !== undefined ? { assignedBotId } : {}),
    });
  }

  for (const slot of def.slots) {
    const seatItemKind = WALKABLE_SEAT_ITEM_BY_SLOT_KIND[slot.kind];
    if (seatItemKind === undefined) {
      continue;
    }
    items.push({
      id: `${prefix}-${slot.idSuffix}`,
      kind: seatItemKind,
      origin: { x: x + slot.tile.x, y: y + slot.tile.y },
      footprint: { width: 1, height: 1 },
      facing: slot.facing,
    });
  }
}

/** Compiles a validated `TownSpec` into a pure `TownMap`. */
export function compileTownSpec(spec: TownSpec): TownMap {
  const validated = validateTownSpec(spec);
  const { cols, rows, rooms, pathTiles, outdoorDecor } = validated;

  // 1. Paint floors: base grass -> exterior path tiles -> room floors & overrides.
  const floorGrid: FloorKind[][] = Array.from({ length: rows }, () =>
    new Array<FloorKind>(cols).fill("grass"),
  );

  for (const tile of pathTiles) {
    const row = floorGrid[tile.y];
    if (row !== undefined) {
      row[tile.x] = "path";
    }
  }

  const interiorTileOwner = new Map<string, string>();
  const roomById = new Map<string, PlacedRoom>();
  for (const room of rooms) {
    roomById.set(room.id, room);
    const def = ROOM_CATALOG[room.type];
    const rect = paintCatalogRoomFloors(floorGrid, room.x, room.y, room.type);
    if (def.category === "indoor" || def.category === "corridor") {
      for (const tile of rectTiles(rect)) {
        interiorTileOwner.set(tileKey(tile), room.id);
      }
    }
  }

  const floorAscii: readonly string[] = floorGrid.map((row) =>
    row.map((kind) => FLOOR_KIND_TO_CHAR[kind]).join(""),
  );

  // 2. Compile buildings (merging adjacent indoor rooms per building group), room metadata, regions, and doorways.
  const buildings = compileBuildings(rooms, interiorTileOwner);
  const compiledRooms: readonly CompiledRoomDef[] = rooms.map((room) => ({
    id: room.id,
    type: room.type,
    label: room.label ?? ROOM_CATALOG[room.type].defaultLabel,
    rect: roomRect(room),
  }));
  const compiledRegions: readonly CompiledRegionDef[] = compiledRooms.map((room) => ({
    id: room.id,
    label: room.label,
    rect: room.rect,
    roomType: room.type,
  }));
  const doorwayTiles = compileDoorwayTiles(rooms);

  // 3. Compile furniture and slots.
  const idPrefixes = resolveRoomIdPrefixes(rooms);
  const furniture: FurnitureItem[] = [];
  const slots: TownSlot[] = [];
  const furnitureSourceById = new Map<
    string,
    | { readonly kind: "room"; readonly room: PlacedRoom }
    | { readonly kind: "decor"; readonly decorKind: OutdoorDecorKind }
  >();
  const slotRoomById = new Map<string, PlacedRoom>();

  for (const room of rooms) {
    const def = ROOM_CATALOG[room.type];
    const prefix = idPrefixes.get(room.id) ?? room.id;

    for (const item of def.furniture) {
      const itemId = `${prefix}-${item.idSuffix}`;
      const assignedBotId =
        room.type === "home" && item.kind === "bed" ? room.assignedBotId : undefined;
      furniture.push({
        id: itemId,
        kind: item.kind,
        origin: { x: room.x + item.origin.x, y: room.y + item.origin.y },
        footprint: item.footprint,
        facing: item.facing,
        ...(assignedBotId !== undefined ? { assignedBotId } : {}),
      });
      if (!furnitureSourceById.has(itemId)) {
        furnitureSourceById.set(itemId, { kind: "room", room });
      }
    }

    for (const slot of def.slots) {
      const slotId = `${prefix}-${slot.idSuffix}`;
      const worldTile: TileCoord = { x: room.x + slot.tile.x, y: room.y + slot.tile.y };
      if (slot.kind === "bedside") {
        const assignedBotId = room.type === "home" ? room.assignedBotId : undefined;
        slots.push({
          kind: "bedside",
          id: slotId,
          tile: worldTile,
          facing: slot.facing,
          houseId: room.id,
          ...(assignedBotId !== undefined ? { assignedBotId } : {}),
        });
      } else {
        slots.push({
          kind: slot.kind,
          id: slotId,
          tile: worldTile,
          facing: slot.facing,
        });
      }
      if (!slotRoomById.has(slotId)) {
        slotRoomById.set(slotId, room);
      }
    }
  }

  for (const decor of outdoorDecor) {
    furniture.push({
      id: decor.id,
      kind: decor.kind,
      origin: decor.origin,
      footprint: decor.footprint,
      facing: decor.facing,
    });
    if (!furnitureSourceById.has(decor.id)) {
      furnitureSourceById.set(decor.id, { kind: "decor", decorKind: decor.kind });
    }
  }

  // 4. Verify unique IDs, non-overlapping furniture footprints, and compute walkable tiles.
  const seenFurnitureIds = new Set<string>();
  const blockedTileOwner = new Map<string, string>();
  for (const item of furniture) {
    if (seenFurnitureIds.has(item.id)) {
      throw new TownSpecValidationError(`Duplicate furniture id "${item.id}"`);
    }
    seenFurnitureIds.add(item.id);
    for (const tile of furnitureFootprintTiles(item)) {
      const key = tileKey(tile);
      const existing = blockedTileOwner.get(key);
      if (existing !== undefined) {
        const itemSource = furnitureSourceById.get(item.id);
        const existingSource = furnitureSourceById.get(existing);
        const detail: TownSpecValidationDetail =
          existingSource?.kind === "decor"
            ? { code: "blocked-by-decor", decorKind: existingSource.decorKind }
            : itemSource?.kind === "decor"
              ? decorRoomConflictDetail(
                  itemSource.decorKind,
                  existingSource?.kind === "room" ? existingSource.room : undefined,
                  { code: "blocked-by-furniture" },
                )
              : blockedByFurnitureDetail(
                  existingSource?.kind === "room" ? existingSource.room : undefined,
                );
        throw new TownSpecValidationError(
          `Furniture "${item.id}" overlaps "${existing}" at (${tile.x},${tile.y})`,
          detail,
        );
      }
      blockedTileOwner.set(key, item.id);
    }
  }

  const seenSlotIds = new Set<string>();
  for (const slot of slots) {
    if (seenSlotIds.has(slot.id)) {
      throw new TownSpecValidationError(`Duplicate slot id "${slot.id}"`);
    }
    seenSlotIds.add(slot.id);
    const key = tileKey(slot.tile);
    const blocker = blockedTileOwner.get(key);
    if (blocker !== undefined) {
      const blockerSource = furnitureSourceById.get(blocker);
      const slotRoom = slotRoomById.get(slot.id);
      const detail: TownSpecValidationDetail =
        blockerSource?.kind === "decor"
          ? decorRoomConflictDetail(blockerSource.decorKind, slotRoom, {
              code: "blocked-by-slot",
            })
          : blockedByFurnitureDetail(slotRoom);
      throw new TownSpecValidationError(
        `Slot "${slot.id}" is blocked by furniture "${blocker}" at (${slot.tile.x},${slot.tile.y})`,
        detail,
      );
    }
  }

  for (const decor of outdoorDecor) {
    for (const tile of furnitureFootprintTiles(decor)) {
      const interiorRoomId = interiorTileOwner.get(tileKey(tile));
      if (interiorRoomId !== undefined) {
        const interiorRoom = roomById.get(interiorRoomId);
        if (interiorRoom !== undefined) {
          throw new TownSpecValidationError(
            `Outdoor decor "${decor.id}" cannot sit inside ${ROOM_CATALOG[interiorRoom.type].category} room "${interiorRoom.id}" at (${tile.x},${tile.y})`,
            {
              code: "decor-in-room",
              decorKind: decor.kind,
              roomType: interiorRoom.type,
              ...(interiorRoom.label !== undefined ? { roomLabel: interiorRoom.label } : {}),
            },
          );
        }
      }
      if (floorGrid[tile.y]?.[tile.x] === "path") {
        throw new TownSpecValidationError(
          `Outdoor decor "${decor.id}" cannot sit on a path tile at (${tile.x},${tile.y})`,
          {
            code: "decor-on-path",
            decorKind: decor.kind,
          },
        );
      }
    }
  }

  const walkableTileKeys = new Set<string>();
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      const key = tileKey({ x, y });
      if (!blockedTileOwner.has(key)) {
        walkableTileKeys.add(key);
      }
    }
  }

  // 5. Derive campus rectangles from placed rooms and merged buildings.
  const corridorRoom = rooms.find((room) => room.type === "corridor");
  const reviewDeskRoom = rooms.find((room) => room.type === "review-desk");
  const officeBuilding = buildings.find((building) => building.kind === "office");

  return {
    cols,
    rows,
    floorAscii,
    floors: floorGrid,
    campus: {
      officeRect: officeBuilding !== undefined ? officeBuilding.rect : EMPTY_RECT,
      corridorRect: corridorRoom !== undefined ? roomRect(corridorRoom) : EMPTY_RECT,
      reviewWingRect: reviewDeskRoom !== undefined ? roomRect(reviewDeskRoom) : EMPTY_RECT,
      doorwayTiles,
    },
    buildings,
    rooms: compiledRooms,
    regions: compiledRegions,
    furniture,
    slots,
    walkableTileKeys,
  };
}

/** Builds the standard 8x8 plot and 7x7 growth reserve anchored at `(x, y)`. */
export function createHomePlot(x: number, y: number, row = 0, col = 0): HomePlotSpec {
  return {
    row,
    col,
    plotRect: { x, y, width: PLOT_WIDTH, height: PLOT_HEIGHT },
    maxHouseRect: { x, y, width: MAX_HOUSE_WIDTH, height: MAX_HOUSE_HEIGHT },
  };
}

function buildDefaultPathTiles(): readonly TileCoord[] {
  const seen = new Set<string>();
  const tiles: TileCoord[] = [];
  const push = (x: number, y: number): void => {
    const tile: TileCoord = { x, y };
    const key = tileKey(tile);
    if (!seen.has(key)) {
      seen.add(key);
      tiles.push(tile);
    }
  };

  // Main east-west boulevard between north row (Office, Park) and south row (Café, Home).
  for (let x = 0; x < DEFAULT_TOWN_COLS; x += 1) {
    push(x, 9);
  }

  // Central north-south avenue between west column (Office, Café) and east column (Park, Home).
  for (let y = 0; y < DEFAULT_TOWN_ROWS; y += 1) {
    push(10, y);
  }

  // Office south doorway connector from (6,7) onto the y=9 boulevard.
  push(6, 8);

  // Park west path connectors from the x=10 avenue into Park's west path at (12,4..5).
  push(11, 4);
  push(11, 5);

  // Café east sidewalk connecting the y=9 boulevard along Café's open east front.
  for (let y = 10; y <= 15; y += 1) {
    push(6, y);
  }

  // Home plot perimeter path along the east (x=20) and south (y=19) outside the 8x8 plot / 7x7 reserve.
  for (let y = 10; y <= 19; y += 1) {
    push(20, y);
  }
  for (let x = 11; x <= 19; x += 1) {
    push(x, 19);
  }

  return tiles;
}

const DEFAULT_PARK_TREE_TILES: readonly TileCoord[] = [
  { x: 12, y: 1 },
  { x: 14, y: 1 },
  { x: 12, y: 2 },
  { x: 12, y: 3 },
  { x: 22, y: 3 },
  { x: 12, y: 6 },
  { x: 22, y: 6 },
  { x: 12, y: 8 },
  { x: 16, y: 8 },
  { x: 22, y: 7 },
];

const DEFAULT_PARK_FLOWER_BED_TILES: readonly TileCoord[] = [
  { x: 13, y: 1 },
  { x: 15, y: 1 },
  { x: 15, y: 3 },
  { x: 16, y: 7 },
];

const DEFAULT_STREET_TREE_TILES: readonly TileCoord[] = [
  { x: 0, y: 0 },
  { x: 0, y: 8 },
  { x: 8, y: 8 },
  { x: 11, y: 8 },
  { x: 23, y: 1 },
  { x: 23, y: 8 },
  { x: 0, y: 16 },
  { x: 8, y: 16 },
  { x: 22, y: 16 },
  { x: 23, y: 22 },
];

function buildDefaultOutdoorDecor(): readonly OutdoorDecorItem[] {
  const items: OutdoorDecorItem[] = [];
  const append = (tiles: readonly TileCoord[], prefix: string, kind: OutdoorDecorKind): void => {
    for (let i = 0; i < tiles.length; i += 1) {
      const origin = tiles[i];
      if (origin === undefined) {
        continue;
      }
      items.push({
        id: `${prefix}-${i + 1}`,
        kind,
        origin: { x: origin.x, y: origin.y },
        footprint: { width: 1, height: 1 },
        facing: "south",
      });
    }
  };
  append(DEFAULT_PARK_TREE_TILES, "park-tree", "tree");
  append(DEFAULT_PARK_FLOWER_BED_TILES, "park-flowers", "flower-bed");
  append(DEFAULT_STREET_TREE_TILES, "street-tree", "tree");
  return items;
}

/** Builds the fixed 24x24 default and reset-to-default `TownSpec`. */
export function DEFAULT_TOWN_SPEC(): TownSpec {
  const rooms: readonly PlacedRoom[] = [
    {
      id: "office-desks",
      type: "office-desks",
      x: 1,
      y: 1,
      label: "Office",
    },
    {
      id: "park",
      type: "park",
      x: 12,
      y: 1,
      label: "Park",
    },
    {
      id: "cafe",
      type: "cafe",
      x: 1,
      y: 11,
      label: "Café",
    },
    {
      id: "home-1",
      type: "home",
      x: 12,
      y: 11,
      label: "Home 1",
      stage: 1,
      plot: createHomePlot(12, 11, 0, 0),
    },
  ];

  return {
    cols: DEFAULT_TOWN_COLS,
    rows: DEFAULT_TOWN_ROWS,
    rooms,
    pathTiles: buildDefaultPathTiles(),
    outdoorDecor: buildDefaultOutdoorDecor(),
  };
}

const CARDINAL_DIRECTIONS: readonly CardinalDirection[] = ["north", "west", "east", "south"];

const VALID_WALL_EDGE_KINDS: ReadonlySet<string> = new Set<WallEdgeKind>(["shell", "partition"]);

function isWallEdgeKind(value: unknown): value is WallEdgeKind {
  return typeof value === "string" && VALID_WALL_EDGE_KINDS.has(value);
}

export function isTileInBounds(tile: TileCoord, cols: number, rows: number): boolean {
  return tile.x >= 0 && tile.y >= 0 && tile.x < cols && tile.y < rows;
}

export function neighborTile(tile: TileCoord, edge: CardinalDirection): TileCoord {
  switch (edge) {
    case "north":
      return { x: tile.x, y: tile.y - 1 };
    case "south":
      return { x: tile.x, y: tile.y + 1 };
    case "west":
      return { x: tile.x - 1, y: tile.y };
    case "east":
      return { x: tile.x + 1, y: tile.y };
    default: {
      const unreachable: never = edge;
      throw new Error(`Unhandled edge direction: ${String(unreachable)}`);
    }
  }
}

/**
 * Canonical undirected key for the physical grid edge shared by two adjacent tiles
 * (or a map-border tile edge). `(x, y, "south")` and `(x, y + 1, "north")` yield
 * the same key; `(x, y, "east")` and `(x + 1, y, "west")` yield the same key.
 */
export function canonicalEdgeKey(x: number, y: number, edge: CardinalDirection): string {
  switch (edge) {
    case "north":
      return `N:${x},${y}`;
    case "south":
      return `N:${x},${y + 1}`;
    case "west":
      return `W:${x},${y}`;
    case "east":
      return `W:${x + 1},${y}`;
    default: {
      const unreachable: never = edge;
      throw new Error(`Unhandled edge direction: ${String(unreachable)}`);
    }
  }
}

export function normalizePartitionEdge(
  tile: TileCoord,
  edge: CardinalDirection,
): { readonly tile: TileCoord; readonly edge: CutawayWallEdge } {
  switch (edge) {
    case "north":
      return { tile, edge: "north" };
    case "south":
      return { tile: { x: tile.x, y: tile.y + 1 }, edge: "north" };
    case "west":
      return { tile, edge: "west" };
    case "east":
      return { tile: { x: tile.x + 1, y: tile.y }, edge: "west" };
    default: {
      const unreachable: never = edge;
      throw new Error(`Unhandled edge direction: ${String(unreachable)}`);
    }
  }
}

function parseInBoundsTile(
  raw: unknown,
  context: string,
  cols: number,
  rows: number,
): { readonly record: Record<string, unknown>; readonly x: number; readonly y: number } {
  if (!isRecord(raw)) {
    throw new TownSpecValidationError(`${context} must be an object`);
  }
  const { x, y } = raw;
  if (!isSafeInt(x) || !isSafeInt(y)) {
    throw new TownSpecValidationError(`${context} must have integer x and y`);
  }
  if (!isTileInBounds({ x, y }, cols, rows)) {
    throw new TownSpecValidationError(
      `${context} (${x},${y}) is out of bounds for ${cols}x${rows} town`,
      { code: "out-of-bounds" },
    );
  }
  return { record: raw, x, y };
}

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

/** Normalizes a valid `#rrggbb` hex color to lowercase, or returns `undefined` for invalid values. */
export function normalizeHexColor(value: unknown): string | undefined {
  if (typeof value !== "string" || !HEX_COLOR_PATTERN.test(value)) {
    return undefined;
  }
  return value.toLowerCase();
}

function parseFloorTileSpec(
  raw: unknown,
  index: number,
  cols: number,
  rows: number,
  notes: FreeformTownValidationNote[],
): FloorTileSpec {
  const { record, x, y } = parseInBoundsTile(raw, `floors[${index}]`, cols, rows);
  const { kind, material: rawMaterial, color: rawColor } = record;
  if (!isFloorKind(kind)) {
    throw new TownSpecValidationError(`Unknown floor kind "${String(kind)}" at (${x},${y})`);
  }

  let material: FloorMaterial | undefined;
  if (rawMaterial !== undefined) {
    if (isFloorMaterial(rawMaterial)) {
      material = rawMaterial;
    } else {
      notes.push({
        code: "dropped-floor-material",
        message: `Dropped invalid floor material at (${x},${y})`,
      });
    }
  }

  let color: string | undefined;
  if (rawColor !== undefined) {
    const normalized = normalizeHexColor(rawColor);
    if (normalized !== undefined) {
      color = normalized;
    } else {
      notes.push({
        code: "dropped-floor-color",
        message: `Dropped invalid floor color at (${x},${y})`,
      });
    }
  }

  return {
    x,
    y,
    kind,
    ...(material !== undefined ? { material } : {}),
    ...(color !== undefined ? { color } : {}),
  };
}

function parseOptionalWallLookFields(
  rawStyle: unknown,
  rawPalette: unknown,
  context: string,
  notes: FreeformTownValidationNote[],
): { readonly style?: WallEdgeStyle; readonly palette?: WallPaletteKey } {
  let style: WallEdgeStyle | undefined;
  if (rawStyle !== undefined) {
    if (isWallEdgeStyle(rawStyle)) {
      style = rawStyle;
    } else {
      notes.push({
        code: "dropped-wall-style",
        message: `Dropped invalid wall style on ${context}`,
      });
    }
  }

  let palette: WallPaletteKey | undefined;
  if (rawPalette !== undefined) {
    if (isWallPaletteKey(rawPalette)) {
      palette = rawPalette;
    } else {
      notes.push({
        code: "dropped-wall-palette",
        message: `Dropped invalid wall palette on ${context}`,
      });
    }
  }

  return {
    ...(style !== undefined ? { style } : {}),
    ...(palette !== undefined ? { palette } : {}),
  };
}

function parseWallEdgeSpec(
  raw: unknown,
  index: number,
  cols: number,
  rows: number,
  notes: FreeformTownValidationNote[],
): WallEdgeSpec {
  const { record, x, y } = parseInBoundsTile(raw, `wallEdges[${index}]`, cols, rows);
  const { edge, kind, style: rawStyle, palette: rawPalette } = record;
  if (!isCardinalDirection(edge)) {
    throw new TownSpecValidationError(
      `wallEdges[${index}] has invalid edge "${String(edge)}"`,
    );
  }
  if (kind !== undefined && !isWallEdgeKind(kind)) {
    throw new TownSpecValidationError(
      `wallEdges[${index}] has invalid kind "${String(kind)}"`,
    );
  }
  const look = parseOptionalWallLookFields(
    rawStyle,
    rawPalette,
    `wallEdges[${index}] (${x},${y}) ${edge}`,
    notes,
  );
  return {
    x,
    y,
    edge,
    ...(kind !== undefined ? { kind } : {}),
    ...look,
  };
}

function parseDoorEdgeSpec(
  raw: unknown,
  index: number,
  cols: number,
  rows: number,
): DoorEdgeSpec {
  const { record, x, y } = parseInBoundsTile(raw, `doors[${index}]`, cols, rows);
  const { edge } = record;
  if (!isCardinalDirection(edge)) {
    throw new TownSpecValidationError(`doors[${index}] has invalid edge "${String(edge)}"`);
  }
  if (!isTileInBounds(neighborTile({ x, y }, edge), cols, rows)) {
    throw new TownSpecValidationError(
      `Door at (${x},${y}) ${edge} opens outside the ${cols}x${rows} town`,
      { code: "disconnected-door", reason: "off-map" },
    );
  }
  return { x, y, edge };
}

function parsePlacedItem(
  raw: unknown,
  index: number,
  cols: number,
  rows: number,
): PlacedItem {
  if (!isRecord(raw)) {
    throw new TownSpecValidationError(`items[${index}] must be an object`);
  }
  const { id, kind, assignedBotId } = raw;
  if (!isNonEmptyString(id)) {
    throw new TownSpecValidationError(`items[${index}] must have a non-empty string id`);
  }
  if (!isFurnitureKind(kind)) {
    throw new TownSpecValidationError(`Unknown item kind "${String(kind)}" for item "${id}"`);
  }
  if (assignedBotId !== undefined) {
    if (!isNonEmptyString(assignedBotId)) {
      throw new TownSpecValidationError(
        `Item "${id}" assignedBotId must be a non-empty string when set`,
      );
    }
    if (assignedBotId.length > MAX_ASSIGNED_BOT_ID_LENGTH) {
      throw new TownSpecValidationError(
        `Item "${id}" assignedBotId exceeds ${MAX_ASSIGNED_BOT_ID_LENGTH} characters`,
      );
    }
    if (ITEM_CATALOG[kind].role === null) {
      throw new TownSpecValidationError(
        `Item "${id}" (${kind}) is not a role station and cannot specify assignedBotId`,
        { code: "item-not-assignable", itemKind: kind },
      );
    }
  }

  const geometry = parseItemGeometry(raw, `Item "${id}"`, cols, rows);
  return {
    id,
    kind,
    ...geometry,
    ...(typeof assignedBotId === "string" ? { assignedBotId } : {}),
  };
}

function parseLabeledRegionSpec(
  raw: unknown,
  index: number,
  cols: number,
  rows: number,
): LabeledRegionSpec {
  if (!isRecord(raw)) {
    throw new TownSpecValidationError(`regions[${index}] must be an object`);
  }
  const { id, label, rect: rawRect, roomType } = raw;
  if (!isNonEmptyString(id)) {
    throw new TownSpecValidationError(`regions[${index}] must have a non-empty string id`);
  }
  if (!isNonEmptyString(label)) {
    throw new TownSpecValidationError(`Region "${id}" must have a non-empty string label`);
  }
  const rect = parseTileRect(rawRect, `Region "${id}" rect`);
  if (!isRectInBounds(rect, cols, rows)) {
    throw new TownSpecValidationError(
      `Region "${id}" rect (${rect.x},${rect.y} ${rect.width}x${rect.height}) is out of bounds for ${cols}x${rows} town`,
      { code: "out-of-bounds" },
    );
  }
  if (roomType !== undefined && !isRoomTypeId(roomType)) {
    throw new TownSpecValidationError(
      `Region "${id}" has unknown roomType "${String(roomType)}"`,
    );
  }
  return roomType !== undefined ? { id, label, rect, roomType } : { id, label, rect };
}

/** Throws `TownSpecValidationError` (`invalid-item-floor` or `decor-on-path`) if `item` cannot sit on `floor`. */
export function assertItemFloorCompatible(
  item: Pick<PlacedItem, "id" | "kind">,
  floor: FloorKind,
  tile: TileCoord,
): void {
  const surface = ITEM_CATALOG[item.kind].surface;
  const floorCategory = FLOOR_CATALOG[floor].category;
  switch (surface) {
    case "indoor":
      if (floorCategory !== "indoor") {
        throw new TownSpecValidationError(
          `Indoor item "${item.id}" (${item.kind}) cannot sit on ${floor} floor at (${tile.x},${tile.y})`,
          { code: "invalid-item-floor", itemKind: item.kind, floorKind: floor },
        );
      }
      return;
    case "outdoor":
      if (floorCategory !== "outdoor") {
        throw new TownSpecValidationError(
          `Outdoor item "${item.id}" (${item.kind}) cannot sit on ${floor} floor at (${tile.x},${tile.y})`,
          { code: "invalid-item-floor", itemKind: item.kind, floorKind: floor },
        );
      }
      return;
    case "outdoor-no-path":
      if (floor === "path" && isOutdoorDecorKind(item.kind)) {
        throw new TownSpecValidationError(
          `Outdoor decor "${item.id}" cannot sit on a path tile at (${tile.x},${tile.y})`,
          { code: "decor-on-path", decorKind: item.kind },
        );
      }
      if (floorCategory !== "outdoor" || floor === "path") {
        throw new TownSpecValidationError(
          `Outdoor item "${item.id}" (${item.kind}) cannot sit on ${floor} floor at (${tile.x},${tile.y})`,
          { code: "invalid-item-floor", itemKind: item.kind, floorKind: floor },
        );
      }
      return;
    default: {
      const unreachable: never = surface;
      throw new Error(`Unhandled item floor surface: ${String(unreachable)}`);
    }
  }
}

export function isWalkableSeatItemKind(kind: FurnitureKind): boolean {
  return ITEM_CATALOG[kind].slotDerivation.mode === "self";
}

export const WALKABLE_SEAT_ITEM_BY_SLOT_KIND: Readonly<
  Partial<Record<TownSlot["kind"], FurnitureKind>>
> = {
  "bench-seat": "bench-seat",
  "ceo-chair-seat": "waiting-chair",
};

/**
 * Computes auto-generated exterior shell walls along every boundary between an indoor floor tile
 * and an outdoor tile or map border, keyed by canonical edge key.
 */
export function computeAutoWallSegments(
  cols: number,
  rows: number,
  floors: readonly FloorTileSpec[],
): Map<string, CompiledWallSegment> {
  const indoorKeys = new Set<string>();
  for (const cell of floors) {
    if (isIndoorFloorKind(cell.kind)) {
      indoorKeys.add(tileKey(cell));
    }
  }
  const walls = new Map<string, CompiledWallSegment>();
  for (const cell of floors) {
    if (!isIndoorFloorKind(cell.kind)) {
      continue;
    }
    const wallStyle: BuildingKind = FLOOR_CATALOG[cell.kind].wallStyle ?? "office";
    for (const edge of CARDINAL_DIRECTIONS) {
      const nb = neighborTile(cell, edge);
      if (isTileInBounds(nb, cols, rows) && indoorKeys.has(tileKey(nb))) {
        continue;
      }
      const key = canonicalEdgeKey(cell.x, cell.y, edge);
      walls.set(key, {
        tile: { x: cell.x, y: cell.y },
        edge,
        kind: "shell",
        wallStyle,
      });
    }
  }
  return walls;
}

interface AnalyzedFreeformTown {
  readonly spec: FreeformTownSpec;
  readonly notes: readonly FreeformTownValidationNote[];
  readonly floorGrid: readonly (readonly FloorKind[])[];
  readonly wallByCanonicalKey: ReadonlyMap<string, CompiledWallSegment>;
  readonly compiledDoors: readonly CompiledDoorEdge[];
  readonly walkableTileKeys: ReadonlySet<string>;
}

function analyzeFreeformTownSpec(input: unknown): AnalyzedFreeformTown {
  if (!isRecord(input)) {
    throw new TownSpecValidationError("FreeformTownSpec must be an object");
  }
  const { cols, rows } = parseTownDimensions(input, "FreeformTownSpec");
  const {
    floors: rawFloors,
    wallEdges: rawWallEdges,
    doors: rawDoors,
    items: rawItems,
    regions: rawRegions,
    wallLooks: rawWallLooks,
  } = input;
  if (!Array.isArray(rawFloors)) {
    throw new TownSpecValidationError("FreeformTownSpec floors must be an array");
  }
  if (!Array.isArray(rawWallEdges)) {
    throw new TownSpecValidationError("FreeformTownSpec wallEdges must be an array");
  }
  if (!Array.isArray(rawDoors)) {
    throw new TownSpecValidationError("FreeformTownSpec doors must be an array");
  }
  if (!Array.isArray(rawItems)) {
    throw new TownSpecValidationError("FreeformTownSpec items must be an array");
  }
  if (rawRegions !== undefined && !Array.isArray(rawRegions)) {
    throw new TownSpecValidationError("FreeformTownSpec regions must be an array when set");
  }

  const notes: FreeformTownValidationNote[] = [];

  // 1. Parse explicit floor tiles and build the dense floor grid (defaulting to grass).
  const floorGrid: FloorKind[][] = Array.from({ length: rows }, () =>
    new Array<FloorKind>(cols).fill("grass"),
  );
  const floors: FloorTileSpec[] = [];
  const seenFloorKeys = new Set<string>();
  for (let i = 0; i < rawFloors.length; i += 1) {
    const cell = parseFloorTileSpec(rawFloors[i], i, cols, rows, notes);
    const key = tileKey(cell);
    if (seenFloorKeys.has(key)) {
      throw new TownSpecValidationError(`Duplicate floor tile at (${cell.x},${cell.y})`);
    }
    seenFloorKeys.add(key);
    const row = floorGrid[cell.y];
    if (row !== undefined) {
      row[cell.x] = cell.kind;
    }
    floors.push(cell);
  }

  // 2. Auto-wall every indoor/non-indoor boundary on all four sides (4-sided pathfinding shell).
  const wallByCanonicalKey = computeAutoWallSegments(cols, rows, floors);

  // 3. Parse explicit wall edges (interior partitions or explicit walls) and merge into the wall map.
  const wallEdges: WallEdgeSpec[] = [];
  const seenExplicitWallKeys = new Set<string>();
  for (let i = 0; i < rawWallEdges.length; i += 1) {
    const wall = parseWallEdgeSpec(rawWallEdges[i], i, cols, rows, notes);
    const key = canonicalEdgeKey(wall.x, wall.y, wall.edge);
    if (seenExplicitWallKeys.has(key)) {
      throw new TownSpecValidationError(
        `Duplicate wall edge at (${wall.x},${wall.y}) ${wall.edge}`,
      );
    }
    seenExplicitWallKeys.add(key);

    const nb = neighborTile({ x: wall.x, y: wall.y }, wall.edge);
    const aFloor = floorGrid[wall.y]?.[wall.x] ?? "grass";
    const bFloor = isTileInBounds(nb, cols, rows) ? floorGrid[nb.y]?.[nb.x] : undefined;
    const resolvedKind: WallEdgeKind = wall.kind ?? "partition";

    if (resolvedKind === "partition") {
      if (!isTileInBounds(nb, cols, rows)) {
        throw new TownSpecValidationError(
          `Interior partition at (${wall.x},${wall.y}) ${wall.edge} cannot sit on the map border`,
          { code: "invalid-partition", reason: "not-indoor" },
        );
      }
      if (wallByCanonicalKey.has(key)) {
        throw new TownSpecValidationError(
          `Edge at (${wall.x},${wall.y}) ${wall.edge} is already an exterior shell wall`,
          { code: "invalid-partition", reason: "exterior-shell" },
        );
      }
      if (!isIndoorFloorKind(aFloor) || bFloor === undefined || !isIndoorFloorKind(bFloor)) {
        throw new TownSpecValidationError(
          `Interior partition at (${wall.x},${wall.y}) ${wall.edge} must sit between indoor tiles`,
          { code: "invalid-partition", reason: "not-indoor" },
        );
      }
    }

    wallEdges.push(wall);

    const existingWall = wallByCanonicalKey.get(key);
    if (existingWall === undefined) {
      const wallStyle: BuildingKind =
        wall.palette ??
        FLOOR_CATALOG[aFloor].wallStyle ??
        (bFloor !== undefined ? FLOOR_CATALOG[bFloor].wallStyle : null) ??
        "office";
      const segmentCoord = isTileInBounds(nb, cols, rows)
        ? normalizePartitionEdge({ x: wall.x, y: wall.y }, wall.edge)
        : { tile: { x: wall.x, y: wall.y }, edge: wall.edge };
      wallByCanonicalKey.set(key, {
        tile: segmentCoord.tile,
        edge: segmentCoord.edge,
        kind: resolvedKind,
        wallStyle,
        ...(wall.style !== undefined ? { style: wall.style } : {}),
      });
    } else if (wall.palette !== undefined || wall.style !== undefined) {
      const nextStyle = wall.style ?? existingWall.style;
      wallByCanonicalKey.set(key, {
        tile: existingWall.tile,
        edge: existingWall.edge,
        kind: existingWall.kind,
        wallStyle: wall.palette ?? existingWall.wallStyle,
        ...(nextStyle !== undefined ? { style: nextStyle } : {}),
      });
    }
  }

  // 4. Parse doors, verify each door punches through a real wall edge, and remove that wall edge.
  const doors: DoorEdgeSpec[] = [];
  const seenDoorKeys = new Set<string>();
  const compiledDoors: CompiledDoorEdge[] = [];
  for (let i = 0; i < rawDoors.length; i += 1) {
    const door = parseDoorEdgeSpec(rawDoors[i], i, cols, rows);
    const key = canonicalEdgeKey(door.x, door.y, door.edge);
    if (seenDoorKeys.has(key)) {
      throw new TownSpecValidationError(`Duplicate door at (${door.x},${door.y}) ${door.edge}`);
    }
    seenDoorKeys.add(key);
    const wall = wallByCanonicalKey.get(key);
    if (wall === undefined) {
      throw new TownSpecValidationError(
        `Door at (${door.x},${door.y}) ${door.edge} is not connected to a wall edge`,
        { code: "disconnected-door", reason: "no-wall" },
      );
    }
    wallByCanonicalKey.delete(key);
    doors.push(door);
    compiledDoors.push({
      tile: wall.tile,
      edge: wall.edge,
      kind: wall.kind,
      wallStyle: wall.wallStyle,
    });
  }

  // 4b. Parse optional wallLooks overrides (applies to shell or partition edges; drops orphan/bad entries non-fatally).
  const wallLookByCanonicalKey = new Map<string, WallLookSpec>();
  if (rawWallLooks !== undefined) {
    if (!Array.isArray(rawWallLooks)) {
      notes.push({
        code: "dropped-wall-look",
        message: "Dropped non-array wallLooks field",
      });
    } else {
      for (let i = 0; i < rawWallLooks.length; i += 1) {
        const rawLook: unknown = rawWallLooks[i];
        if (!isRecord(rawLook)) {
          notes.push({
            code: "dropped-wall-look",
            message: `Dropped non-object wallLooks[${i}] entry`,
          });
          continue;
        }
        const { x, y, edge, style: rawStyle, palette: rawPalette } = rawLook;
        if (!isSafeInt(x) || !isSafeInt(y) || !isTileInBounds({ x, y }, cols, rows)) {
          notes.push({
            code: "dropped-wall-look",
            message: `Dropped out-of-bounds or invalid wallLooks[${i}] coordinates`,
          });
          continue;
        }
        if (!isCardinalDirection(edge)) {
          notes.push({
            code: "dropped-wall-look",
            message: `Dropped wallLooks[${i}] with invalid edge "${String(edge)}"`,
          });
          continue;
        }
        const lookFields = parseOptionalWallLookFields(
          rawStyle,
          rawPalette,
          `wallLooks[${i}] (${x},${y}) ${edge}`,
          notes,
        );
        if (lookFields.style === undefined && lookFields.palette === undefined) {
          notes.push({
            code: "dropped-wall-look",
            message: `Dropped empty wallLooks[${i}] at (${x},${y}) ${edge}`,
          });
          continue;
        }
        const key = canonicalEdgeKey(x, y, edge);
        const existingWall = wallByCanonicalKey.get(key);
        if (existingWall === undefined) {
          notes.push({
            code: "dropped-wall-look",
            message: `Dropped wallLooks[${i}] at (${x},${y}) ${edge}: no wall on that edge`,
          });
          continue;
        }
        const nextStyle = lookFields.style ?? existingWall.style;
        wallByCanonicalKey.set(key, {
          tile: existingWall.tile,
          edge: existingWall.edge,
          kind: existingWall.kind,
          wallStyle: lookFields.palette ?? existingWall.wallStyle,
          ...(nextStyle !== undefined ? { style: nextStyle } : {}),
        });
        const prevLook = wallLookByCanonicalKey.get(key);
        const mergedStyle = lookFields.style ?? prevLook?.style;
        const mergedPalette = lookFields.palette ?? prevLook?.palette;
        wallLookByCanonicalKey.set(key, {
          x,
          y,
          edge,
          ...(mergedStyle !== undefined ? { style: mergedStyle } : {}),
          ...(mergedPalette !== undefined ? { palette: mergedPalette } : {}),
        });
      }
    }
  }
  const wallLooks: readonly WallLookSpec[] | undefined =
    wallLookByCanonicalKey.size > 0 ? Array.from(wallLookByCanonicalKey.values()) : undefined;

  // 5. Parse items, verify floor compatibility, non-overlap, caps, assignments, and no wall straddling.
  const items: PlacedItem[] = [];
  const seenItemIds = new Set<string>();
  const itemTileOwner = new Map<string, PlacedItem>();
  const blockedTileOwner = new Map<string, PlacedItem>();
  const itemCountByKind = new Map<FurnitureKind, number>();
  const assignedItemByRoleAndBot = new Map<string, string>();

  for (let i = 0; i < rawItems.length; i += 1) {
    const item = parsePlacedItem(rawItems[i], i, cols, rows);
    if (seenItemIds.has(item.id)) {
      throw new TownSpecValidationError(`Duplicate item id "${item.id}"`);
    }
    seenItemIds.add(item.id);

    const def = ITEM_CATALOG[item.kind];
    const nextCount = (itemCountByKind.get(item.kind) ?? 0) + 1;
    itemCountByKind.set(item.kind, nextCount);
    if (def.maxPerTown !== undefined && nextCount > def.maxPerTown) {
      throw new TownSpecValidationError(
        `At most ${def.maxPerTown} "${item.kind}" ${def.maxPerTown === 1 ? "item is" : "items are"} allowed per town`,
        { code: "item-limit-exceeded", itemKind: item.kind, maxCount: def.maxPerTown },
      );
    }

    if (item.assignedBotId !== undefined && def.role !== null) {
      const roleKey = `${def.role}:${item.assignedBotId}`;
      const existingItemId = assignedItemByRoleAndBot.get(roleKey);
      if (existingItemId !== undefined) {
        throw new TownSpecValidationError(
          `Bot "${item.assignedBotId}" is assigned to multiple "${def.role}" items ("${existingItemId}" and "${item.id}")`,
          {
            code: "duplicate-item-assignment",
            itemId: item.id,
            existingItemId,
          },
        );
      }
      assignedItemByRoleAndBot.set(roleKey, item.id);
    }

    const blocksWalkability = !isWalkableSeatItemKind(item.kind);
    for (const tile of furnitureFootprintTiles(item)) {
      const floor = floorGrid[tile.y]?.[tile.x] ?? "grass";
      assertItemFloorCompatible(item, floor, tile);

      const key = tileKey(tile);
      const existing = itemTileOwner.get(key);
      if (existing !== undefined) {
        throw new TownSpecValidationError(
          `Item "${item.id}" overlaps "${existing.id}" at (${tile.x},${tile.y})`,
          { code: "item-overlap", existingItemId: existing.id, itemId: item.id },
        );
      }
      itemTileOwner.set(key, item);
      if (blocksWalkability) {
        blockedTileOwner.set(key, item);
      }
    }

    for (let dy = 0; dy < item.footprint.height; dy += 1) {
      for (let dx = 0; dx < item.footprint.width; dx += 1) {
        const tx = item.origin.x + dx;
        const ty = item.origin.y + dy;
        if (dx + 1 < item.footprint.width) {
          const eastKey = canonicalEdgeKey(tx, ty, "east");
          if (wallByCanonicalKey.has(eastKey) || seenDoorKeys.has(eastKey)) {
            throw new TownSpecValidationError(
              `Item "${item.id}" straddles a wall or door between (${tx},${ty}) and (${tx + 1},${ty})`,
              { code: "item-straddles-wall", itemId: item.id },
            );
          }
        }
        if (dy + 1 < item.footprint.height) {
          const southKey = canonicalEdgeKey(tx, ty, "south");
          if (wallByCanonicalKey.has(southKey) || seenDoorKeys.has(southKey)) {
            throw new TownSpecValidationError(
              `Item "${item.id}" straddles a wall or door between (${tx},${ty}) and (${tx},${ty + 1})`,
              { code: "item-straddles-wall", itemId: item.id },
            );
          }
        }
      }
    }

    items.push(item);
  }

  // 6. Verify every door has unobstructed walkable space on both sides.
  for (const door of doors) {
    const a: TileCoord = { x: door.x, y: door.y };
    const b = neighborTile(a, door.edge);
    const blockerA = blockedTileOwner.get(tileKey(a));
    if (blockerA !== undefined) {
      throw new TownSpecValidationError(
        `Door at (${door.x},${door.y}) ${door.edge} is blocked by item "${blockerA.id}" at (${a.x},${a.y})`,
        { code: "disconnected-door", reason: "blocked" },
      );
    }
    const blockerB = blockedTileOwner.get(tileKey(b));
    if (blockerB !== undefined) {
      throw new TownSpecValidationError(
        `Door at (${door.x},${door.y}) ${door.edge} is blocked by item "${blockerB.id}" at (${b.x},${b.y})`,
        { code: "disconnected-door", reason: "blocked" },
      );
    }
  }

  // 7. Parse optional labeled regions.
  let regions: LabeledRegionSpec[] | undefined;
  if (rawRegions !== undefined) {
    regions = [];
    const seenRegionIds = new Set<string>();
    for (let i = 0; i < rawRegions.length; i += 1) {
      const region = parseLabeledRegionSpec(rawRegions[i], i, cols, rows);
      if (seenRegionIds.has(region.id)) {
        throw new TownSpecValidationError(`Duplicate region id "${region.id}"`);
      }
      seenRegionIds.add(region.id);
      regions.push(region);
    }
  }

  const walkableTileKeys = new Set<string>();
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      const key = tileKey({ x, y });
      if (!blockedTileOwner.has(key)) {
        walkableTileKeys.add(key);
      }
    }
  }

  const validatedSpec: FreeformTownSpec = {
    cols,
    rows,
    floors,
    wallEdges,
    doors,
    items,
    ...(regions !== undefined ? { regions } : {}),
    ...(wallLooks !== undefined ? { wallLooks } : {}),
  };

  return {
    spec: validatedSpec,
    notes,
    floorGrid,
    wallByCanonicalKey,
    compiledDoors,
    walkableTileKeys,
  };
}

interface SlotCandidate {
  readonly anchor: TileCoord;
  readonly edge: CardinalDirection;
  readonly tile: TileCoord;
  readonly facing: CardinalDirection;
}

function collectItemEdgeCandidates(item: PlacedItem, edge: CardinalDirection): SlotCandidate[] {
  const candidates: SlotCandidate[] = [];
  const facing = OPPOSITE_DIRECTION[edge];
  switch (edge) {
    case "north":
      for (let x = item.origin.x; x < item.origin.x + item.footprint.width; x += 1) {
        const anchor = { x, y: item.origin.y };
        candidates.push({ anchor, edge, tile: { x, y: item.origin.y - 1 }, facing });
      }
      return candidates;
    case "south":
      for (let x = item.origin.x; x < item.origin.x + item.footprint.width; x += 1) {
        const anchor = { x, y: item.origin.y + item.footprint.height - 1 };
        candidates.push({
          anchor,
          edge,
          tile: { x, y: item.origin.y + item.footprint.height },
          facing,
        });
      }
      return candidates;
    case "west":
      for (let y = item.origin.y; y < item.origin.y + item.footprint.height; y += 1) {
        const anchor = { x: item.origin.x, y };
        candidates.push({ anchor, edge, tile: { x: item.origin.x - 1, y }, facing });
      }
      return candidates;
    case "east":
      for (let y = item.origin.y; y < item.origin.y + item.footprint.height; y += 1) {
        const anchor = { x: item.origin.x + item.footprint.width - 1, y };
        candidates.push({
          anchor,
          edge,
          tile: { x: item.origin.x + item.footprint.width, y },
          facing,
        });
      }
      return candidates;
    default: {
      const unreachable: never = edge;
      throw new Error(`Unhandled edge direction: ${String(unreachable)}`);
    }
  }
}

function collectBedsideCandidates(item: PlacedItem): SlotCandidate[] {
  const preferred: SlotCandidate[] = [];
  const { origin, footprint } = item;
  switch (item.facing) {
    case "south":
      preferred.push({
        anchor: { x: origin.x, y: origin.y + footprint.height - 1 },
        edge: "west",
        tile: { x: origin.x - 1, y: origin.y + footprint.height - 1 },
        facing: "east",
      });
      break;
    case "north":
      preferred.push({
        anchor: { x: origin.x, y: origin.y },
        edge: "west",
        tile: { x: origin.x - 1, y: origin.y },
        facing: "east",
      });
      break;
    case "east":
      preferred.push({
        anchor: { x: origin.x + footprint.width - 1, y: origin.y + footprint.height - 1 },
        edge: "south",
        tile: { x: origin.x + footprint.width - 1, y: origin.y + footprint.height },
        facing: "north",
      });
      break;
    case "west":
      preferred.push({
        anchor: { x: origin.x, y: origin.y + footprint.height - 1 },
        edge: "south",
        tile: { x: origin.x, y: origin.y + footprint.height },
        facing: "north",
      });
      break;
    default: {
      const unreachable: never = item.facing;
      throw new Error(`Unhandled facing direction: ${String(unreachable)}`);
    }
  }

  const seen = new Set(preferred.map((entry) => tileKey(entry.tile)));
  for (const edge of CARDINAL_DIRECTIONS) {
    for (const candidate of collectItemEdgeCandidates(item, edge)) {
      const key = tileKey(candidate.tile);
      if (!seen.has(key)) {
        seen.add(key);
        preferred.push(candidate);
      }
    }
  }
  return preferred;
}

function deriveFreeformItemSlots(analyzed: AnalyzedFreeformTown): readonly TownSlot[] {
  const { spec, floorGrid, wallByCanonicalKey, walkableTileKeys } = analyzed;
  const { cols, rows, items } = spec;
  const slots: TownSlot[] = [];
  const claimedSlotTiles = new Set<string>();

  const isCandidateValid = (item: PlacedItem, candidate: SlotCandidate): boolean => {
    if (!isTileInBounds(candidate.tile, cols, rows)) {
      return false;
    }
    const key = tileKey(candidate.tile);
    if (!walkableTileKeys.has(key) || claimedSlotTiles.has(key)) {
      return false;
    }
    if (wallByCanonicalKey.has(canonicalEdgeKey(candidate.anchor.x, candidate.anchor.y, candidate.edge))) {
      return false;
    }
    const slotFloor = floorGrid[candidate.tile.y]?.[candidate.tile.x] ?? "grass";
    const expectIndoor = ITEM_CATALOG[item.kind].surface === "indoor";
    const slotCategory = FLOOR_CATALOG[slotFloor].category;
    return expectIndoor ? slotCategory === "indoor" : slotCategory === "outdoor";
  };

  const emitNonBedside = (
    item: PlacedItem,
    slotKind: Exclude<TownSlot["kind"], "bedside">,
    candidates: readonly SlotCandidate[],
    maxCount: number,
  ): number => {
    let emitted = 0;
    for (const candidate of candidates) {
      if (emitted >= maxCount) {
        break;
      }
      if (!isCandidateValid(item, candidate)) {
        continue;
      }
      claimedSlotTiles.add(tileKey(candidate.tile));
      emitted += 1;
      slots.push({
        kind: slotKind,
        id: `${item.id}-${slotKind}-${emitted}`,
        tile: candidate.tile,
        facing: candidate.facing,
        itemId: item.id,
        ...(item.assignedBotId !== undefined ? { assignedBotId: item.assignedBotId } : {}),
      });
    }
    return emitted;
  };

  // Pass 1: claim walkable self-seat items first so adjacent slots from nearby props never collide with them.
  for (const item of items) {
    const derivation = ITEM_CATALOG[item.kind].slotDerivation;
    if (derivation.mode !== "self") {
      continue;
    }
    let emitted = 0;
    for (const tile of furnitureFootprintTiles(item)) {
      const key = tileKey(tile);
      if (!walkableTileKeys.has(key) || claimedSlotTiles.has(key)) {
        continue;
      }
      claimedSlotTiles.add(key);
      emitted += 1;
      slots.push({
        kind: derivation.slotKind,
        id: `${item.id}-${derivation.slotKind}-${emitted}`,
        tile,
        facing: item.facing,
        itemId: item.id,
        ...(item.assignedBotId !== undefined ? { assignedBotId: item.assignedBotId } : {}),
      });
    }
  }

  // Pass 2: derive adjacent walkable slots for solid station items.
  for (const item of items) {
    const derivation = ITEM_CATALOG[item.kind].slotDerivation;
    switch (derivation.mode) {
      case "none":
      case "self":
        break;
      case "front-single": {
        const orderedEdges = [
          item.facing,
          ...CARDINAL_DIRECTIONS.filter((edge) => edge !== item.facing),
        ];
        const allCandidates = orderedEdges.flatMap((edge) => collectItemEdgeCandidates(item, edge));
        emitNonBedside(item, derivation.slotKind, allCandidates, 1);
        break;
      }
      case "front-edge": {
        const orderedEdges = [
          item.facing,
          ...CARDINAL_DIRECTIONS.filter((edge) => edge !== item.facing),
        ];
        for (const edge of orderedEdges) {
          const count = emitNonBedside(
            item,
            derivation.slotKind,
            collectItemEdgeCandidates(item, edge),
            Number.POSITIVE_INFINITY,
          );
          if (count > 0) {
            break;
          }
        }
        break;
      }
      case "bedside": {
        const candidates = collectBedsideCandidates(item);
        for (const candidate of candidates) {
          if (!isCandidateValid(item, candidate)) {
            continue;
          }
          claimedSlotTiles.add(tileKey(candidate.tile));
          slots.push({
            kind: "bedside",
            id: `${item.id}-bedside-1`,
            tile: candidate.tile,
            facing: candidate.facing,
            houseId: item.id,
            itemId: item.id,
            ...(item.assignedBotId !== undefined ? { assignedBotId: item.assignedBotId } : {}),
          });
          break;
        }
        break;
      }
      case "north-west-edges": {
        const primary = [
          ...collectItemEdgeCandidates(item, "north"),
          ...collectItemEdgeCandidates(item, "west"),
        ];
        const count = emitNonBedside(item, derivation.slotKind, primary, Number.POSITIVE_INFINITY);
        if (count === 0) {
          const fallback = [
            ...collectItemEdgeCandidates(item, "east"),
            ...collectItemEdgeCandidates(item, "south"),
          ];
          emitNonBedside(item, derivation.slotKind, fallback, Number.POSITIVE_INFINITY);
        }
        break;
      }
      case "all-edges": {
        const allCandidates = CARDINAL_DIRECTIONS.flatMap((edge) =>
          collectItemEdgeCandidates(item, edge),
        );
        const emitted = emitNonBedside(
          item,
          derivation.slotKind,
          allCandidates,
          Number.POSITIVE_INFINITY,
        );
        // A migrated Clock Tower is ringed by flower-beds at distance 1; when all immediate
        // edges are blocked, fall back to walkable tiles on its outer 5x5 walkway ring.
        if (emitted === 0 && item.kind === "clock-tower") {
          const ringCandidates: SlotCandidate[] = [];
          const minX = item.origin.x - 2;
          const maxX = item.origin.x + item.footprint.width + 1;
          const minY = item.origin.y - 2;
          const maxY = item.origin.y + item.footprint.height + 1;
          for (let x = minX + 1; x < maxX; x += 1) {
            ringCandidates.push({
              anchor: { x, y: minY + 1 },
              edge: "north",
              tile: { x, y: minY },
              facing: "south",
            });
            ringCandidates.push({
              anchor: { x, y: maxY - 1 },
              edge: "south",
              tile: { x, y: maxY },
              facing: "north",
            });
          }
          for (let y = minY + 1; y < maxY; y += 1) {
            ringCandidates.push({
              anchor: { x: minX + 1, y },
              edge: "west",
              tile: { x: minX, y },
              facing: "east",
            });
            ringCandidates.push({
              anchor: { x: maxX - 1, y },
              edge: "east",
              tile: { x: maxX, y },
              facing: "west",
            });
          }
          emitNonBedside(item, derivation.slotKind, ringCandidates, Number.POSITIVE_INFINITY);
        }
        break;
      }
      default: {
        const unreachable: never = derivation;
        throw new Error(`Unhandled slot derivation mode: ${String(unreachable)}`);
      }
    }
  }

  return slots;
}

/** Validates untrusted or constructed plain data into a Schema 4 `FreeformTownSpec`, also returning any non-fatal parse notes. */
export function validateFreeformTownSpecWithNotes(input: unknown): FreeformTownValidationResult {
  const analyzed = analyzeFreeformTownSpec(input);
  return { spec: analyzed.spec, notes: analyzed.notes };
}

/** Validates untrusted or constructed plain data into a Schema 4 `FreeformTownSpec`. */
export function validateFreeformTownSpec(input: unknown): FreeformTownSpec {
  return analyzeFreeformTownSpec(input).spec;
}

/** Compiles a validated Schema 4 `FreeformTownSpec` into the existing `TownMap` runtime shape. */
export function compileFreeformTownSpec(spec: FreeformTownSpec): TownMap {
  const analyzed = analyzeFreeformTownSpec(spec);
  const { spec: validated, floorGrid, wallByCanonicalKey, compiledDoors, walkableTileKeys } =
    analyzed;
  const { cols, rows, floors, items, regions } = validated;

  const floorAscii: readonly string[] = floorGrid.map((row) =>
    row.map((kind) => FLOOR_KIND_TO_CHAR[kind]).join(""),
  );

  const floorLooksRecord: Record<string, FloorTileLook> = {};
  let hasFloorLooks = false;
  for (const cell of floors) {
    if (cell.material !== undefined || cell.color !== undefined) {
      hasFloorLooks = true;
      floorLooksRecord[tileKey(cell)] = {
        ...(cell.material !== undefined ? { material: cell.material } : {}),
        ...(cell.color !== undefined ? { color: cell.color } : {}),
      };
    }
  }

  const furniture: readonly FurnitureItem[] = items
    .filter((item) => !isWalkableSeatItemKind(item.kind))
    .map((item) => ({
      id: item.id,
      kind: item.kind,
      origin: item.origin,
      footprint: item.footprint,
      facing: item.facing,
      ...(item.assignedBotId !== undefined ? { assignedBotId: item.assignedBotId } : {}),
    }));

  const slots = deriveFreeformItemSlots(analyzed);
  const wallSegments: readonly CompiledWallSegment[] = Array.from(wallByCanonicalKey.values());
  const compiledRegions: readonly CompiledRegionDef[] = regions ?? [];
  const compiledRooms: readonly CompiledRoomDef[] = compiledRegions.flatMap((region) =>
    region.roomType !== undefined
      ? [
          {
            id: region.id,
            type: region.roomType,
            label: region.label,
            rect: region.rect,
          },
        ]
      : [],
  );

  return {
    cols,
    rows,
    floorAscii,
    floors: floorGrid,
    campus: {
      officeRect: EMPTY_RECT,
      corridorRect: EMPTY_RECT,
      reviewWingRect: EMPTY_RECT,
      doorwayTiles: compiledDoors.map((door) => door.tile),
    },
    buildings: [],
    rooms: compiledRooms,
    furniture,
    slots,
    walkableTileKeys,
    wallSegments,
    doors: compiledDoors,
    regions: compiledRegions,
    ...(hasFloorLooks ? { floorLooks: floorLooksRecord } : {}),
  };
}

interface DefaultStampPlacement {
  readonly id: string;
  readonly type: RoomTypeId;
  readonly x: number;
  readonly y: number;
  readonly label: string;
}

const DEFAULT_FREEFORM_STAMPS: readonly DefaultStampPlacement[] = [
  { id: "office-desks", type: "office-desks", x: 1, y: 1, label: "Office" },
  { id: "park", type: "park", x: 12, y: 1, label: "Park" },
  { id: "cafe", type: "cafe", x: 1, y: 11, label: "Café" },
  { id: "home-1", type: "home", x: 12, y: 11, label: "Home 1" },
];

/**
 * Builds the blank 24x24 all-grass Schema 4 `FreeformTownSpec` used as the
 * starting and reset town in organic mode.
 */
export function BLANK_ORGANIC_TOWN_SPEC(): FreeformTownSpec {
  return {
    cols: DEFAULT_TOWN_COLS,
    rows: DEFAULT_TOWN_ROWS,
    floors: [],
    wallEdges: [],
    doors: [],
    items: [],
  };
}

/**
 * Builds the fixed 24x24 Schema 4 default and reset-to-default `FreeformTownSpec`
 * directly from freeform layers, catalog stamp objects, and labeled regions
 * (without legacy home stage or 7x7 plot reserve metadata).
 */
export function DEFAULT_FREEFORM_TOWN_SPEC(): FreeformTownSpec {
  const cols = DEFAULT_TOWN_COLS;
  const rows = DEFAULT_TOWN_ROWS;
  const floorGrid: FloorKind[][] = Array.from({ length: rows }, () =>
    new Array<FloorKind>(cols).fill("grass"),
  );

  for (const tile of buildDefaultPathTiles()) {
    const row = floorGrid[tile.y];
    if (row !== undefined) {
      row[tile.x] = "path";
    }
  }

  const items: PlacedItem[] = [];
  const regions: LabeledRegionSpec[] = [];

  for (const stamp of DEFAULT_FREEFORM_STAMPS) {
    const rect = paintCatalogRoomFloors(floorGrid, stamp.x, stamp.y, stamp.type);
    appendCatalogRoomItems(items, stamp.id, stamp.x, stamp.y, stamp.type);
    regions.push({
      id: stamp.id,
      label: stamp.label,
      rect,
      roomType: stamp.type,
    });
  }

  for (const decor of buildDefaultOutdoorDecor()) {
    items.push({
      id: decor.id,
      kind: decor.kind,
      origin: decor.origin,
      footprint: decor.footprint,
      facing: decor.facing,
    });
  }

  const blockedTileKeys = new Set<string>();
  for (const item of items) {
    if (isWalkableSeatItemKind(item.kind)) {
      continue;
    }
    for (const tile of furnitureFootprintTiles(item)) {
      blockedTileKeys.add(tileKey(tile));
    }
  }

  const floors: FloorTileSpec[] = [];
  const doors: DoorEdgeSpec[] = [];
  const seenDoorKeys = new Set<string>();

  for (let y = 0; y < rows; y += 1) {
    const row = floorGrid[y];
    if (row === undefined) {
      continue;
    }
    for (let x = 0; x < cols; x += 1) {
      const floor = row[x];
      if (floor === undefined) {
        continue;
      }
      if (floor !== "grass") {
        floors.push({ x, y, kind: floor });
      }
      if (!isIndoorFloorKind(floor)) {
        continue;
      }
      // Open cut-away south and east shell edges wherever both sides are unobstructed.
      for (const edge of CARDINAL_DIRECTIONS) {
        if (edge !== "east" && edge !== "south") {
          continue;
        }
        const nb = neighborTile({ x, y }, edge);
        const nbFloor = isTileInBounds(nb, cols, rows) ? floorGrid[nb.y]?.[nb.x] : undefined;
        if (nbFloor === undefined || isIndoorFloorKind(nbFloor)) {
          continue;
        }
        const key = canonicalEdgeKey(x, y, edge);
        if (
          !seenDoorKeys.has(key) &&
          !blockedTileKeys.has(tileKey({ x, y })) &&
          !blockedTileKeys.has(tileKey(nb))
        ) {
          seenDoorKeys.add(key);
          doors.push({ x, y, edge });
        }
      }
    }
  }

  return validateFreeformTownSpec({
    cols,
    rows,
    floors,
    wallEdges: [],
    doors,
    items,
    regions,
  });
}

function collectPreMigrationBlockedWallEdges(compiled: TownMap): ReadonlyMap<string, WallEdgeSpec> {
  const blocked = new Map<string, WallEdgeSpec>();
  const doorwayKeys = new Set(compiled.campus.doorwayTiles.map(tileKey));
  const corridor = compiled.campus.corridorRect;
  const hasCorridor = corridor.width > 0 && corridor.height > 0;

  for (const building of compiled.buildings) {
    const { x: rx, y: ry, width, height } = building.rect;
    if (building.wallEdges.includes("north")) {
      for (let x = rx; x < rx + width; x += 1) {
        const key = canonicalEdgeKey(x, ry, "north");
        blocked.set(key, { x, y: ry, edge: "north", kind: "shell" });
      }
    }
    if (building.wallEdges.includes("west")) {
      for (let y = ry; y < ry + height; y += 1) {
        const key = canonicalEdgeKey(rx, y, "west");
        blocked.set(key, { x: rx, y, edge: "west", kind: "shell" });
      }
    }

    if (building.kind === "review-desk" && hasCorridor) {
      const wingEdgeX =
        rx + width === corridor.x
          ? corridor.x - 1
          : rx === corridor.x + corridor.width
            ? rx
            : null;
      if (wingEdgeX !== null) {
        const leftX = wingEdgeX === rx ? rx - 1 : wingEdgeX;
        const overlapStartY = Math.max(ry, corridor.y);
        const overlapEndY = Math.min(ry + height, corridor.y + corridor.height);
        for (let y = overlapStartY; y < overlapEndY; y += 1) {
          if (!doorwayKeys.has(tileKey({ x: wingEdgeX, y }))) {
            const key = canonicalEdgeKey(leftX, y, "east");
            if (!blocked.has(key)) {
              blocked.set(key, { x: leftX, y, edge: "east", kind: "partition" });
            }
          }
        }
      }
    }
  }

  return blocked;
}

/**
 * Expands a validated Schema 1–3 room-based `TownSpec` into a Schema 4 `FreeformTownSpec`,
 * preserving floor grid, blocked wall edges, walkable openings, item footprints, and region
 * labels while copying any home `assignedBotId` onto that home's `bed` and dropping the
 * legacy 7x7 home plot reserve metadata.
 */
export function migrateTownSpecToFreeform(spec: TownSpec): FreeformTownSpec {
  const validated = validateTownSpec(spec);
  const compiled = compileTownSpec(validated);
  const { cols, rows } = validated;

  const preMigrationBlocked = collectPreMigrationBlockedWallEdges(compiled);
  const floors: FloorTileSpec[] = [];

  for (let y = 0; y < rows; y += 1) {
    const row = compiled.floors[y];
    if (row === undefined) {
      continue;
    }
    for (let x = 0; x < cols; x += 1) {
      const floor = row[x];
      if (floor !== undefined && floor !== "grass") {
        floors.push({ x, y, kind: floor });
      }
    }
  }

  const autoWallSegments = computeAutoWallSegments(cols, rows, floors);
  const doors: DoorEdgeSpec[] = [];
  for (const [key, segment] of autoWallSegments) {
    const nb = neighborTile(segment.tile, segment.edge);
    if (
      !preMigrationBlocked.has(key) &&
      isTileInBounds(nb, cols, rows) &&
      compiled.walkableTileKeys.has(tileKey(segment.tile)) &&
      compiled.walkableTileKeys.has(tileKey(nb))
    ) {
      doors.push({ x: segment.tile.x, y: segment.tile.y, edge: segment.edge });
    }
  }

  const wallEdges: WallEdgeSpec[] = [];
  for (const [key, wall] of preMigrationBlocked) {
    if (!autoWallSegments.has(key)) {
      wallEdges.push(wall);
    }
  }

  const idPrefixes = resolveRoomIdPrefixes(validated.rooms);
  const items: PlacedItem[] = [];
  const regions: LabeledRegionSpec[] = [];

  for (const room of validated.rooms) {
    const def = ROOM_CATALOG[room.type];
    const prefix = idPrefixes.get(room.id) ?? room.id;
    appendCatalogRoomItems(
      items,
      prefix,
      room.x,
      room.y,
      room.type,
      room.type === "home" ? room.assignedBotId : undefined,
    );

    regions.push({
      id: room.id,
      label: room.label ?? def.defaultLabel,
      rect: roomRect(room),
      roomType: room.type,
    });
  }

  for (const decor of validated.outdoorDecor) {
    items.push({
      id: decor.id,
      kind: decor.kind,
      origin: decor.origin,
      footprint: decor.footprint,
      facing: decor.facing,
    });
  }

  return validateFreeformTownSpec({
    cols,
    rows,
    floors,
    wallEdges,
    doors,
    items,
    regions,
  });
}
