import { isRecord } from "../shared/isRecord.ts";
import { tileKey, type TileCoord } from "./grid.ts";
import {
  FLOOR_KIND_TO_CHAR,
  ROOM_CATALOG,
  isRoomTypeId,
  type BuildingDef,
  type CardinalDirection,
  type CompiledRoomDef,
  type CutawayWallEdge,
  type FloorKind,
  type FootprintSize,
  type FurnitureItem,
  type HomePlotDef,
  type RoomDoorEdge,
  type RoomTypeId,
  type TileRect,
  type TownMap,
  type TownSlot,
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

/** Structured reason metadata attached to `TownSpecValidationError` for user-facing editor feedback. */
export type TownSpecValidationDetail =
  | {
      readonly code: "room-overlap";
      readonly existingRoomType: RoomTypeId;
      readonly existingRoomLabel?: string;
    }
  | {
      readonly code: "out-of-bounds";
    }
  | {
      readonly code: "home-plot-reserve";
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

const OPPOSITE_DIRECTION: Readonly<Record<CardinalDirection, CardinalDirection>> = {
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

function isCardinalDirection(value: unknown): value is CardinalDirection {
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

function isRectInBounds(rect: TileRect, cols: number, rows: number): boolean {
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

function parseOutdoorDecorItem(
  rawItem: unknown,
  index: number,
  cols: number,
  rows: number,
): OutdoorDecorItem {
  if (!isRecord(rawItem)) {
    throw new TownSpecValidationError(`Outdoor decor at index ${index} must be an object`);
  }
  const { id, kind, origin, footprint, facing } = rawItem;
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
  if (!isRecord(origin) || !isSafeInt(origin.x) || !isSafeInt(origin.y)) {
    throw new TownSpecValidationError(`Outdoor decor "${id}" must have integer origin { x, y }`);
  }
  if (
    !isRecord(footprint) ||
    !isPositiveInt(footprint.width) ||
    !isPositiveInt(footprint.height)
  ) {
    throw new TownSpecValidationError(
      `Outdoor decor "${id}" must have positive integer footprint { width, height }`,
    );
  }
  if (!isCardinalDirection(facing)) {
    throw new TownSpecValidationError(
      `Outdoor decor "${id}" has invalid facing "${String(facing)}"`,
    );
  }

  const rect: TileRect = {
    x: origin.x,
    y: origin.y,
    width: footprint.width,
    height: footprint.height,
  };
  if (!isRectInBounds(rect, cols, rows)) {
    throw new TownSpecValidationError(
      `Outdoor decor "${id}" at (${origin.x},${origin.y}) is out of bounds for ${cols}x${rows} town`,
      { code: "out-of-bounds" },
    );
  }

  return {
    id,
    kind,
    origin: { x: origin.x, y: origin.y },
    footprint: { width: footprint.width, height: footprint.height },
    facing,
  };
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
  const { cols, rows, rooms: rawRooms, pathTiles: rawPaths, outdoorDecor: rawDecor } = input;
  if (!isPositiveInt(cols) || !isPositiveInt(rows)) {
    throw new TownSpecValidationError("TownSpec cols and rows must be positive integers");
  }
  if (cols > MAX_TOWN_SIDE || rows > MAX_TOWN_SIDE) {
    throw new TownSpecValidationError(
      `TownSpec cols (${cols}) and rows (${rows}) cannot exceed ${MAX_TOWN_SIDE}`,
      { code: "map-too-large" },
    );
  }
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
    const rect = roomRect(room);
    for (const tile of rectTiles(rect)) {
      const row = floorGrid[tile.y];
      if (row !== undefined) {
        row[tile.x] = def.floor;
      }
      if (def.category === "indoor" || def.category === "corridor") {
        interiorTileOwner.set(tileKey(tile), room.id);
      }
    }
    for (const override of def.floorOverrides) {
      const worldOverride: TileRect = {
        x: room.x + override.rect.x,
        y: room.y + override.rect.y,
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
  }

  const floorAscii: readonly string[] = floorGrid.map((row) =>
    row.map((kind) => FLOOR_KIND_TO_CHAR[kind]).join(""),
  );

  // 2. Compile buildings (merging adjacent indoor rooms per building group), room metadata, and doorways.
  const buildings = compileBuildings(rooms, interiorTileOwner);
  const compiledRooms: readonly CompiledRoomDef[] = rooms.map((room) => ({
    id: room.id,
    type: room.type,
    label: room.label ?? ROOM_CATALOG[room.type].defaultLabel,
    rect: roomRect(room),
  }));
  const doorwayTiles = compileDoorwayTiles(rooms);

  // 3. Compile furniture, slots, and home plots.
  const idPrefixes = resolveRoomIdPrefixes(rooms);
  const furniture: FurnitureItem[] = [];
  const slots: TownSlot[] = [];
  const homePlots: HomePlotDef[] = [];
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
      furniture.push({
        id: itemId,
        kind: item.kind,
        origin: { x: room.x + item.origin.x, y: room.y + item.origin.y },
        footprint: item.footprint,
        facing: item.facing,
      });
      if (!furnitureSourceById.has(itemId)) {
        furnitureSourceById.set(itemId, { kind: "room", room });
      }
    }

    for (const slot of def.slots) {
      const slotId = `${prefix}-${slot.idSuffix}`;
      const worldTile: TileCoord = { x: room.x + slot.tile.x, y: room.y + slot.tile.y };
      if (slot.kind === "bedside") {
        slots.push({
          kind: "bedside",
          id: slotId,
          tile: worldTile,
          facing: slot.facing,
          houseId: room.id,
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

    if (room.type === "home") {
      homePlots.push({
        id: room.id,
        label: room.label ?? def.defaultLabel,
        row: room.plot.row,
        col: room.plot.col,
        plotRect: room.plot.plotRect,
        maxHouseRect: room.plot.maxHouseRect,
        houseRect: roomRect(room),
        ...(room.assignedBotId !== undefined ? { assignedBotId: room.assignedBotId } : {}),
      });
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
    homePlots,
    buildings,
    rooms: compiledRooms,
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
