import { tileKey, type TileCoord } from "./grid.ts";
import {
  FLOOR_CATALOG,
  ITEM_CATALOG,
  ROOM_CATALOG,
  isFloorKind,
  isFloorMaterial,
  isFurnitureKind,
  isIndoorFloorKind,
  isRoomTypeId,
  isWallEdgeStyle,
  isWallPaletteKey,
  type CardinalDirection,
  type FloorKind,
  type FloorMaterial,
  type FootprintSize,
  type FurnitureKind,
  type RoomTypeId,
  type TileRect,
  type TownMap,
  type WallEdgeKind,
  type WallEdgeStyle,
  type WallPaletteKey,
} from "./rooms.ts";
import { getWalkableNeighbors } from "./route.ts";
import {
  DEFAULT_FREEFORM_TOWN_SPEC,
  MAX_TOWN_SIDE,
  OPPOSITE_DIRECTION,
  OUTDOOR_DECOR_KINDS,
  TownSpecValidationError,
  WALKABLE_SEAT_ITEM_BY_SLOT_KIND,
  areRectsOrthogonallyAdjacent,
  assertItemFloorCompatible,
  assertRoomTypeCountWithinLimit,
  canonicalEdgeKey,
  compileFreeformTownSpec,
  compileTownSpec,
  computeAutoWallSegments,
  createHomePlot,
  furnitureFootprintTiles,
  isCardinalDirection,
  isFreeformTownSpec,
  isOutdoorDecorKind,
  isRectInBounds,
  isTileInBounds,
  isTileInRect,
  isWalkableSeatItemKind,
  migrateTownSpecToFreeform,
  neighborTile,
  normalizeHexColor,
  normalizePartitionEdge,
  partitionAdjacentRoomComponents,
  rectTiles,
  resolveDoorEdgeTiles,
  roomRect,
  validateFreeformTownSpec,
  validateTownSpec,
  type DoorEdgeSpec,
  type FloorTileSpec,
  type FreeformTownSpec,
  type LabeledRegionSpec,
  type OutdoorDecorItem,
  type OutdoorDecorKind,
  type PlacedHomeRoom,
  type PlacedItem,
  type PlacedRoom,
  type PlacedStandardRoom,
  type TownSpec,
  type TownSpecValidationDetail,
  type WallEdgeSpec,
  type WallLookSpec,
} from "./townSpec.ts";

/** Catalog room types that users may place or remove in the town editor. */
export type PlaceableRoomTypeId = RoomTypeId;

/** Supported directions for expanding the town grid. */
export const EXPAND_DIRECTIONS = ["N", "E", "S", "W", "all"] as const;

/** One valid direction for `expandTown`. */
export type ExpandDirection = (typeof EXPAND_DIRECTIONS)[number];

/** Inclusive bounds for the number of squares added per `expandTown` call. */
export const MIN_EXPAND_AMOUNT = 1;
export const MAX_EXPAND_AMOUNT = 50;

const VALID_EXPAND_DIRECTIONS: ReadonlySet<string> = new Set<ExpandDirection>(EXPAND_DIRECTIONS);

/** Type guard verifying that an unknown value is one of the valid `ExpandDirection` literals. */
export function isExpandDirection(value: unknown): value is ExpandDirection {
  return typeof value === "string" && VALID_EXPAND_DIRECTIONS.has(value);
}

/** Returns true when `value` is a safe integer within `[MIN_EXPAND_AMOUNT, MAX_EXPAND_AMOUNT]`. */
export function isValidExpandAmount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= MIN_EXPAND_AMOUNT &&
    value <= MAX_EXPAND_AMOUNT
  );
}

/** Context required to validate an edited `TownSpec` against the current town. */
export interface ValidateEditedTownContext {
  readonly previous: Pick<TownSpec, "cols" | "rows">;
}

function isEditableIndoorRoom(room: PlacedRoom): room is PlacedStandardRoom {
  return room.type !== "home" && ROOM_CATALOG[room.type].category === "indoor";
}

function assertSafeIntCoord(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new TownSpecValidationError(`${label} must be an integer (got ${String(value)})`);
  }
}

function nextUniqueId(existingIds: ReadonlySet<string>, base: string): string {
  if (!existingIds.has(base)) {
    return base;
  }
  let suffix = 2;
  while (existingIds.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

function nextRoomId(
  rooms: readonly PlacedRoom[],
  type: PlaceableRoomTypeId,
  x: number,
  y: number,
): string {
  return nextUniqueId(
    new Set(rooms.map((room) => room.id)),
    `${type}-${x}-${y}`,
  );
}

function nextOutdoorDecorId(
  outdoorDecor: readonly OutdoorDecorItem[],
  kind: OutdoorDecorKind,
  x: number,
  y: number,
): string {
  return nextUniqueId(
    new Set(outdoorDecor.map((item) => item.id)),
    `${kind}-${x}-${y}`,
  );
}

function nextGroupId(
  rooms: readonly PlacedRoom[],
  anchorRoomId: string,
  reservedGroupIds: ReadonlySet<string> = new Set(),
): string {
  const usedGroups = new Set<string>(reservedGroupIds);
  for (const room of rooms) {
    if (room.buildingGroup !== undefined) {
      usedGroups.add(room.buildingGroup);
    }
  }
  return nextUniqueId(usedGroups, `building-${anchorRoomId}`);
}

function withBuildingGroup(
  room: PlacedStandardRoom,
  buildingGroup: string | undefined,
): PlacedStandardRoom {
  if (room.buildingGroup === buildingGroup) {
    return room;
  }
  const optionalMeta: { readonly label?: string; readonly buildingGroup?: string } = {
    ...(room.label !== undefined ? { label: room.label } : {}),
    ...(buildingGroup !== undefined ? { buildingGroup } : {}),
  };
  return {
    id: room.id,
    type: room.type,
    x: room.x,
    y: room.y,
    ...optionalMeta,
  };
}

/**
 * Purely returns a new `TownSpec` with any catalog room placed at `(x, y)`.
 * A `"home"` room builds a `PlacedHomeRoom` whose 5x5 house sits at `(x, y)` inside an
 * 8x8 plot / 7x7 reserve and never joins a `buildingGroup`.
 * A non-home indoor room touching existing non-home indoor rooms joins their `buildingGroup`,
 * merging any groups it bridges.
 */
export function placeRoom(
  spec: TownSpec,
  type: PlaceableRoomTypeId,
  x: number,
  y: number,
): TownSpec {
  if (!isRoomTypeId(type)) {
    throw new TownSpecValidationError(`Unknown room type "${String(type)}"`);
  }
  assertSafeIntCoord(x, "Room x coordinate");
  assertSafeIntCoord(y, "Room y coordinate");

  const existingOfType = spec.rooms.filter((room) => room.type === type).length;
  assertRoomTypeCountWithinLimit(type, existingOfType + 1);

  const id = nextRoomId(spec.rooms, type, x, y);
  if (type === "home") {
    const placed: PlacedHomeRoom = {
      id,
      type: "home",
      x,
      y,
      stage: 1,
      plot: createHomePlot(x, y),
    };
    return {
      cols: spec.cols,
      rows: spec.rows,
      rooms: [...spec.rooms, placed],
      pathTiles: spec.pathTiles,
      outdoorDecor: spec.outdoorDecor,
    };
  }

  const def = ROOM_CATALOG[type];
  const newRect: TileRect = {
    x,
    y,
    width: def.footprint.width,
    height: def.footprint.height,
  };

  const touching =
    def.category === "indoor"
      ? spec.rooms.filter(
          (room) =>
            isEditableIndoorRoom(room) && areRectsOrthogonallyAdjacent(roomRect(room), newRect),
        )
      : [];

  if (touching.length === 0) {
    const placed: PlacedStandardRoom = { id, type, x, y };
    return {
      cols: spec.cols,
      rows: spec.rows,
      rooms: [...spec.rooms, placed],
      pathTiles: spec.pathTiles,
      outdoorDecor: spec.outdoorDecor,
    };
  }

  const touchingIds = new Set(touching.map((room) => room.id));
  const mergedGroups = new Set<string>();
  let targetGroup: string | undefined;
  for (const room of touching) {
    if (room.buildingGroup !== undefined) {
      mergedGroups.add(room.buildingGroup);
      if (targetGroup === undefined) {
        targetGroup = room.buildingGroup;
      }
    }
  }
  if (targetGroup === undefined) {
    const anchor = touching[0];
    if (anchor === undefined) {
      throw new Error("Expected at least one touching indoor room");
    }
    targetGroup = nextGroupId(spec.rooms, anchor.id);
  }

  const updatedRooms = spec.rooms.map((room) => {
    if (
      room.type !== "home" &&
      (touchingIds.has(room.id) ||
        (room.buildingGroup !== undefined && mergedGroups.has(room.buildingGroup)))
    ) {
      return withBuildingGroup(room, targetGroup);
    }
    return room;
  });

  const placed: PlacedStandardRoom = {
    id,
    type,
    x,
    y,
    buildingGroup: targetGroup,
  };

  return {
    cols: spec.cols,
    rows: spec.rows,
    rooms: [...updatedRooms, placed],
    pathTiles: spec.pathTiles,
    outdoorDecor: spec.outdoorDecor,
  };
}

/**
 * Re-partitions the surviving indoor rooms of `groupId` (identified by `memberRoomIds`)
 * into orthogonally adjacent connected components, dissolving singletons, keeping `groupId`
 * on the first multi-room component, and allocating fresh group ids for extra components.
 */
export function reconcileBuildingGroupMembers(
  rooms: readonly PlacedRoom[],
  groupId: string,
  memberRoomIds: ReadonlySet<string>,
  reservedGroupIds: ReadonlySet<string> = new Set(),
): readonly PlacedRoom[] {
  const groupMembers = rooms.filter(
    (room): room is PlacedStandardRoom =>
      isEditableIndoorRoom(room) && memberRoomIds.has(room.id),
  );
  if (groupMembers.length === 0) {
    return rooms;
  }

  const components = partitionAdjacentRoomComponents(groupMembers);
  const newGroupByRoomId = new Map<string, string | undefined>();
  const allocatedGroups = new Set<string>([...reservedGroupIds, groupId]);
  let keptPrimaryGroup = false;

  for (const component of components) {
    if (component.length <= 1) {
      const only = component[0];
      if (only !== undefined) {
        newGroupByRoomId.set(only.id, undefined);
      }
      continue;
    }

    let componentGroup: string;
    if (!keptPrimaryGroup) {
      keptPrimaryGroup = true;
      componentGroup = groupId;
    } else {
      const anchor = component[0];
      if (anchor === undefined) {
        continue;
      }
      componentGroup = nextGroupId(rooms, anchor.id, allocatedGroups);
      allocatedGroups.add(componentGroup);
    }

    for (const member of component) {
      newGroupByRoomId.set(member.id, componentGroup);
    }
  }

  return rooms.map((room) =>
    room.type !== "home" && newGroupByRoomId.has(room.id)
      ? withBuildingGroup(room, newGroupByRoomId.get(room.id))
      : room,
  );
}

/**
 * Purely returns a new `TownSpec` with room `id` removed (including home rooms).
 * Re-splits or dissolves `buildingGroup` memberships if removing the room leaves
 * disconnected components or a standalone room.
 */
export function removeRoom(spec: TownSpec, id: string): TownSpec {
  const target = spec.rooms.find((room) => room.id === id);
  if (target === undefined) {
    throw new TownSpecValidationError(`Room "${id}" not found`);
  }

  const remaining = spec.rooms.filter((room) => room.id !== id);
  const removedGroup = target.buildingGroup;
  if (removedGroup === undefined) {
    return {
      cols: spec.cols,
      rows: spec.rows,
      rooms: remaining,
      pathTiles: spec.pathTiles,
      outdoorDecor: spec.outdoorDecor,
    };
  }

  const memberRoomIds = new Set(
    remaining
      .filter(
        (room): room is PlacedStandardRoom =>
          isEditableIndoorRoom(room) && room.buildingGroup === removedGroup,
      )
      .map((room) => room.id),
  );
  const updatedRooms = reconcileBuildingGroupMembers(remaining, removedGroup, memberRoomIds);

  return {
    cols: spec.cols,
    rows: spec.rows,
    rooms: updatedRooms,
    pathTiles: spec.pathTiles,
    outdoorDecor: spec.outdoorDecor,
  };
}

/**
 * Purely returns a new `TownSpec` with `assignedBotId` set (or cleared when `null`) on home room
 * `homeId`. Call `validateTownSpec` / `validateEditedTownSpec` to enforce uniqueness across homes.
 */
export function assignHomeBot(
  spec: TownSpec,
  homeId: string,
  botId: string | null,
): TownSpec {
  const target = spec.rooms.find((room) => room.id === homeId);
  if (target === undefined || target.type !== "home") {
    throw new TownSpecValidationError(`Home room "${homeId}" not found`);
  }
  if (botId !== null && botId.trim().length === 0) {
    throw new TownSpecValidationError(`Home room "${homeId}" assignedBotId must be non-empty`);
  }

  const nextRooms = spec.rooms.map((room): PlacedRoom => {
    if (room.id !== homeId || room.type !== "home") {
      return room;
    }
    const nextHome: PlacedHomeRoom = {
      id: room.id,
      type: "home",
      x: room.x,
      y: room.y,
      stage: room.stage,
      plot: room.plot,
      ...(room.label !== undefined ? { label: room.label } : {}),
      ...(room.buildingGroup !== undefined ? { buildingGroup: room.buildingGroup } : {}),
      ...(botId !== null ? { assignedBotId: botId } : {}),
    };
    return nextHome;
  });

  return {
    cols: spec.cols,
    rows: spec.rows,
    rooms: nextRooms,
    pathTiles: spec.pathTiles,
    outdoorDecor: spec.outdoorDecor,
  };
}

/** Purely paints (`on = true`) or erases (`on = false`) a single exterior path tile. */
export function setPathTile(spec: TownSpec, tile: TileCoord, on: boolean): TownSpec {
  assertSafeIntCoord(tile.x, "Path tile x coordinate");
  assertSafeIntCoord(tile.y, "Path tile y coordinate");

  const targetKey = tileKey(tile);
  if (on) {
    const exists = spec.pathTiles.some((existing) => tileKey(existing) === targetKey);
    return {
      cols: spec.cols,
      rows: spec.rows,
      rooms: spec.rooms,
      pathTiles: exists ? [...spec.pathTiles] : [...spec.pathTiles, { x: tile.x, y: tile.y }],
      outdoorDecor: spec.outdoorDecor,
    };
  }

  return {
    cols: spec.cols,
    rows: spec.rows,
    rooms: spec.rooms,
    pathTiles: spec.pathTiles.filter((existing) => tileKey(existing) !== targetKey),
    outdoorDecor: spec.outdoorDecor,
  };
}

/**
 * Purely returns a new `TownSpec` with a 1x1 south-facing placeable outdoor decor item
 * (`"tree"`, `"flower-bed"`, or `"lamp-post"`) placed at `(x, y)`.
 * Call `validateEditedTownSpec` to enforce bounds, terrain, room, reserve, and walkability rules.
 */
export function placeOutdoorDecor(
  spec: TownSpec,
  kind: OutdoorDecorKind,
  x: number,
  y: number,
): TownSpec {
  if (!isOutdoorDecorKind(kind)) {
    throw new TownSpecValidationError(
      `Unsupported placeable outdoor decor kind "${String(kind)}"`,
    );
  }
  assertSafeIntCoord(x, "Outdoor decor x coordinate");
  assertSafeIntCoord(y, "Outdoor decor y coordinate");

  const placed: OutdoorDecorItem = {
    id: nextOutdoorDecorId(spec.outdoorDecor, kind, x, y),
    kind,
    origin: { x, y },
    footprint: { width: 1, height: 1 },
    facing: "south",
  };

  return {
    cols: spec.cols,
    rows: spec.rows,
    rooms: spec.rooms,
    pathTiles: spec.pathTiles,
    outdoorDecor: [...spec.outdoorDecor, placed],
  };
}

/**
 * Purely returns a new `TownSpec` with outdoor decor item `id` removed, leaving all other
 * decor, rooms, and path tiles intact. Throws `TownSpecValidationError` when `id` is missing.
 */
export function removeOutdoorDecor(spec: TownSpec, id: string): TownSpec {
  const target = spec.outdoorDecor.find((decor) => decor.id === id);
  if (target === undefined) {
    throw new TownSpecValidationError(`Outdoor decor "${id}" not found`);
  }

  return {
    cols: spec.cols,
    rows: spec.rows,
    rooms: spec.rooms,
    pathTiles: spec.pathTiles,
    outdoorDecor: spec.outdoorDecor.filter((decor) => decor.id !== id),
  };
}

function shiftRect(rect: TileRect, dx: number, dy: number): TileRect {
  return {
    x: rect.x + dx,
    y: rect.y + dy,
    width: rect.width,
    height: rect.height,
  };
}

function shiftRoom(room: PlacedRoom, dx: number, dy: number): PlacedRoom {
  if (room.type === "home") {
    return {
      ...room,
      x: room.x + dx,
      y: room.y + dy,
      plot: {
        row: room.plot.row,
        col: room.plot.col,
        plotRect: shiftRect(room.plot.plotRect, dx, dy),
        maxHouseRect: shiftRect(room.plot.maxHouseRect, dx, dy),
      },
    };
  }
  return {
    ...room,
    x: room.x + dx,
    y: room.y + dy,
  };
}

export function resolveExpandDeltas(
  direction: ExpandDirection,
  amount: number,
): { readonly addCols: number; readonly addRows: number; readonly dx: number; readonly dy: number } {
  switch (direction) {
    case "N":
      return { addCols: 0, addRows: amount, dx: 0, dy: amount };
    case "E":
      return { addCols: amount, addRows: 0, dx: 0, dy: 0 };
    case "S":
      return { addCols: 0, addRows: amount, dx: 0, dy: 0 };
    case "W":
      return { addCols: amount, addRows: 0, dx: amount, dy: 0 };
    case "all":
      return { addCols: 2 * amount, addRows: 2 * amount, dx: amount, dy: amount };
    default: {
      const unreachable: never = direction;
      throw new TownSpecValidationError(`Invalid expand direction "${String(unreachable)}"`);
    }
  }
}

function resolveExpandParameters(
  current: Pick<TownSpec, "cols" | "rows">,
  direction: ExpandDirection,
  amount: number,
): { readonly cols: number; readonly rows: number; readonly dx: number; readonly dy: number } {
  if (!isExpandDirection(direction)) {
    throw new TownSpecValidationError(
      `Expand direction must be one of ${EXPAND_DIRECTIONS.join(", ")} (got "${String(direction)}")`,
    );
  }
  if (!isValidExpandAmount(amount)) {
    throw new TownSpecValidationError(
      `Expand amount must be an integer from ${MIN_EXPAND_AMOUNT} to ${MAX_EXPAND_AMOUNT} (got ${String(amount)})`,
    );
  }

  const { addCols, addRows, dx, dy } = resolveExpandDeltas(direction, amount);
  const cols = current.cols + addCols;
  const rows = current.rows + addRows;
  if (cols > MAX_TOWN_SIDE || rows > MAX_TOWN_SIDE) {
    throw new TownSpecValidationError(
      `Expanding ${direction} by ${amount} would exceed the ${MAX_TOWN_SIDE}x${MAX_TOWN_SIDE} map limit (${cols}x${rows})`,
      { code: "map-too-large" },
    );
  }
  return { cols, rows, dx, dy };
}

/**
 * Purely expands the town grid in `direction` (`N`, `E`, `S`, `W`, or `all`) by `amount`
 * (an integer from 1 to 50). East/south add columns/rows on the far edge leaving coordinates
 * unchanged; west/north insert on that edge and shift all content by `amount`; `all` grows
 * both dimensions by `2 * amount` and shifts content by `amount` in both axes.
 */
export function expandTown(
  spec: TownSpec,
  direction: ExpandDirection,
  amount: number,
): TownSpec {
  const { cols, rows, dx, dy } = resolveExpandParameters(spec, direction, amount);

  if (dx === 0 && dy === 0) {
    return {
      cols,
      rows,
      rooms: spec.rooms,
      pathTiles: spec.pathTiles,
      outdoorDecor: spec.outdoorDecor,
    };
  }

  return {
    cols,
    rows,
    rooms: spec.rooms.map((room) => shiftRoom(room, dx, dy)),
    pathTiles: spec.pathTiles.map((tile) => ({ x: tile.x + dx, y: tile.y + dy })),
    outdoorDecor: spec.outdoorDecor.map((decor) => ({
      ...decor,
      origin: { x: decor.origin.x + dx, y: decor.origin.y + dy },
    })),
  };
}

/** Purely returns the fixed 24x24 Schema 4 default town layout (including its default size). */
export function resetTownSpec(): FreeformTownSpec {
  return DEFAULT_FREEFORM_TOWN_SPEC();
}

interface ConnectivityTarget {
  readonly label: string;
  readonly tile: TileCoord;
  readonly detail: TownSpecValidationDetail;
}

function unreachableDetail(room: PlacedRoom | undefined): TownSpecValidationDetail {
  if (room === undefined) {
    return { code: "unreachable" };
  }
  return {
    code: "unreachable",
    roomType: room.type,
    ...(room.label !== undefined ? { roomLabel: room.label } : {}),
  };
}

function unreachableRegionDetail(region: LabeledRegionSpec | undefined): TownSpecValidationDetail {
  if (region === undefined) {
    return { code: "unreachable" };
  }
  return {
    code: "unreachable",
    ...(region.roomType !== undefined ? { roomType: region.roomType } : {}),
    roomLabel: region.label,
  };
}

function assertTargetsConnected(map: TownMap, targets: readonly ConnectivityTarget[]): void {
  for (const target of targets) {
    if (!map.walkableTileKeys.has(tileKey(target.tile))) {
      throw new TownSpecValidationError(
        `${target.label} at (${target.tile.x},${target.tile.y}) is not walkable`,
        target.detail,
      );
    }
  }

  const root = targets[0];
  if (root === undefined) {
    return;
  }

  const visited = new Set<string>([tileKey(root.tile)]);
  const queue: TileCoord[] = [root.tile];
  let head = 0;

  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (current === undefined) {
      continue;
    }
    for (const neighbor of getWalkableNeighbors(map, current)) {
      const key = tileKey(neighbor);
      if (!visited.has(key)) {
        visited.add(key);
        queue.push(neighbor);
      }
    }
  }

  for (const target of targets) {
    if (!visited.has(tileKey(target.tile))) {
      throw new TownSpecValidationError(
        `${target.label} at (${target.tile.x},${target.tile.y}) is unreachable: all slots and doorways must be in one walkable component`,
        target.detail,
      );
    }
  }
}

function assertSingleWalkableComponent(validated: TownSpec): void {
  const map = compileTownSpec(validated);
  const targets: ConnectivityTarget[] = [];
  const roomByTile = new Map<string, PlacedRoom>();
  for (const room of validated.rooms) {
    for (const tile of rectTiles(roomRect(room))) {
      roomByTile.set(tileKey(tile), room);
    }
  }

  for (const slot of map.slots) {
    targets.push({
      label: `Slot "${slot.id}"`,
      tile: slot.tile,
      detail: unreachableDetail(roomByTile.get(tileKey(slot.tile))),
    });
  }
  for (const tile of map.campus.doorwayTiles) {
    targets.push({
      label: "Campus doorway",
      tile,
      detail: unreachableDetail(roomByTile.get(tileKey(tile))),
    });
  }
  for (const room of validated.rooms) {
    const def = ROOM_CATALOG[room.type];
    const rect = roomRect(room);
    for (const door of def.doorEdges) {
      const { inner } = resolveDoorEdgeTiles(rect, door);
      targets.push({
        label: `Doorway of room "${room.id}"`,
        tile: inner,
        detail: unreachableDetail(room),
      });
    }
  }

  assertTargetsConnected(map, targets);
}

function assertTownInvariants(validated: TownSpec): void {
  assertSingleWalkableComponent(validated);
}

/** Throws `TownSpecValidationError` (`map-shrink`) if `next` shrinks cols or rows below `previous`. */
function assertTownDimensionsNotShrunk(
  next: Pick<TownSpec, "cols" | "rows">,
  previous: Pick<TownSpec, "cols" | "rows">,
): void {
  if (next.cols < previous.cols) {
    throw new TownSpecValidationError(
      `Town cols (${next.cols}) cannot shrink below previous cols (${previous.cols})`,
      { code: "map-shrink" },
    );
  }
  if (next.rows < previous.rows) {
    throw new TownSpecValidationError(
      `Town rows (${next.rows}) cannot shrink below previous rows (${previous.rows})`,
      { code: "map-shrink" },
    );
  }
}

/**
 * Validates a legacy room-based `TownSpec` against map-editor safety invariants:
 * structural `validateTownSpec`, no dimension shrink relative to `previous`,
 * clean `compileTownSpec`, one walkable component containing every remaining slot
 * and doorway, and valid outdoor decor terrain.
 */
export function validateEditedTownSpec(
  spec: unknown,
  context: ValidateEditedTownContext,
): TownSpec {
  const { previous } = context;

  const validated = validateTownSpec(spec);
  assertTownDimensionsNotShrunk(validated, previous);
  assertTownInvariants(validated);

  return validated;
}

/**
 * Builds and validates the explicit reset-to-default Schema 4 `FreeformTownSpec`
 * (at default 24x24 size), running structural, floor, item, and single-walkable-component
 * checks without the no-shrink guard.
 */
export function validateResetTownSpec(): FreeformTownSpec {
  return validateEditedFreeformTownSpec(resetTownSpec());
}

function buildFloorMap(floors: readonly FloorTileSpec[]): Map<string, FloorTileSpec> {
  const map = new Map<string, FloorTileSpec>();
  for (const cell of floors) {
    map.set(tileKey(cell), cell);
  }
  return map;
}

function floorAt(floorMap: ReadonlyMap<string, FloorTileSpec>, tile: TileCoord): FloorKind {
  return floorMap.get(tileKey(tile))?.kind ?? "grass";
}

function sortedFloorsFromMap(floorMap: ReadonlyMap<string, FloorTileSpec>): readonly FloorTileSpec[] {
  return Array.from(floorMap.values()).sort((a, b) => a.y - b.y || a.x - b.x);
}

function buildItemTileMap(items: readonly PlacedItem[]): Map<string, PlacedItem> {
  const map = new Map<string, PlacedItem>();
  for (const item of items) {
    for (const tile of furnitureFootprintTiles(item)) {
      map.set(tileKey(tile), item);
    }
  }
  return map;
}

export function rectsOverlap(a: TileRect, b: TileRect): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

function findCoveringRegion(
  regions: readonly LabeledRegionSpec[] | undefined,
  tile: TileCoord,
): LabeledRegionSpec | undefined {
  return regions?.find((region) => isTileInRect(tile, region.rect));
}

function isBlockedBySolidItem(
  itemTileMap: ReadonlyMap<string, PlacedItem>,
  tile: TileCoord,
): boolean {
  const item = itemTileMap.get(tileKey(tile));
  return item !== undefined && !isWalkableSeatItemKind(item.kind);
}

function reconcileFreeformDoors(options: {
  readonly cols: number;
  readonly rows: number;
  readonly floorMap: ReadonlyMap<string, FloorTileSpec>;
  readonly wallEdges: readonly WallEdgeSpec[];
  readonly existingDoors: readonly DoorEdgeSpec[];
  readonly itemTileMap: ReadonlyMap<string, PlacedItem>;
  readonly extraDoors: readonly DoorEdgeSpec[];
}): readonly DoorEdgeSpec[] {
  const { cols, rows, floorMap, wallEdges, existingDoors, itemTileMap, extraDoors } = options;
  const autoWallSegments = computeAutoWallSegments(cols, rows, Array.from(floorMap.values()));
  const allWallKeys = new Set<string>(autoWallSegments.keys());
  for (const wall of wallEdges) {
    allWallKeys.add(canonicalEdgeKey(wall.x, wall.y, wall.edge));
  }

  const nextDoors: DoorEdgeSpec[] = [];
  const seenDoorKeys = new Set<string>();

  for (const door of existingDoors) {
    const key = canonicalEdgeKey(door.x, door.y, door.edge);
    if (seenDoorKeys.has(key) || !allWallKeys.has(key)) {
      continue;
    }
    const inner: TileCoord = { x: door.x, y: door.y };
    const outer = neighborTile(inner, door.edge);
    if (!isTileInBounds(outer, cols, rows)) {
      continue;
    }
    const isOpenFrontShellDoor =
      (door.edge === "south" || door.edge === "east") && autoWallSegments.has(key);
    if (
      isOpenFrontShellDoor &&
      (isBlockedBySolidItem(itemTileMap, inner) || isBlockedBySolidItem(itemTileMap, outer))
    ) {
      continue;
    }
    seenDoorKeys.add(key);
    nextDoors.push(door);
  }

  for (const door of extraDoors) {
    const key = canonicalEdgeKey(door.x, door.y, door.edge);
    if (seenDoorKeys.has(key) || !allWallKeys.has(key)) {
      continue;
    }
    const inner: TileCoord = { x: door.x, y: door.y };
    const outer = neighborTile(inner, door.edge);
    if (!isTileInBounds(outer, cols, rows)) {
      continue;
    }
    if (isBlockedBySolidItem(itemTileMap, inner) || isBlockedBySolidItem(itemTileMap, outer)) {
      continue;
    }
    seenDoorKeys.add(key);
    nextDoors.push(door);
  }

  return nextDoors;
}

interface OptionalFreeformMetaOverrides {
  readonly regions?: readonly LabeledRegionSpec[] | undefined;
  readonly wallLooks?: readonly WallLookSpec[] | undefined;
}

function optionalFreeformMeta(
  spec: Pick<FreeformTownSpec, "regions" | "wallLooks">,
  overrides?: OptionalFreeformMetaOverrides,
): {
  readonly regions?: readonly LabeledRegionSpec[];
  readonly wallLooks?: readonly WallLookSpec[];
} {
  const regions =
    overrides !== undefined && "regions" in overrides ? overrides.regions : spec.regions;
  const wallLooks =
    overrides !== undefined && "wallLooks" in overrides ? overrides.wallLooks : spec.wallLooks;
  return {
    ...(regions !== undefined ? { regions } : {}),
    ...(wallLooks !== undefined && wallLooks.length > 0 ? { wallLooks } : {}),
  };
}

function pruneWallLooksForRemovedEdges(
  wallLooks: readonly WallLookSpec[] | undefined,
  removedEdgeKeys: ReadonlySet<string>,
  autoWalls: ReadonlyMap<string, unknown>,
): readonly WallLookSpec[] | undefined {
  if (wallLooks === undefined || removedEdgeKeys.size === 0) {
    return wallLooks;
  }
  const filtered = wallLooks.filter((look) => {
    const key = canonicalEdgeKey(look.x, look.y, look.edge);
    return !removedEdgeKeys.has(key) || autoWalls.has(key);
  });
  return filtered.length > 0 ? filtered : undefined;
}

function itemConflictDetail(existing: PlacedItem): TownSpecValidationDetail {
  if (isOutdoorDecorKind(existing.kind)) {
    return { code: "blocked-by-decor", decorKind: existing.kind };
  }
  if (isWalkableSeatItemKind(existing.kind)) {
    return { code: "blocked-by-slot" };
  }
  return { code: "blocked-by-furniture" };
}

/**
 * Purely returns the Schema 4 `FreeformTownSpec` 24x24 default town
 * (matching `townStore.reset()`).
 */
export function resetFreeformTownSpec(): FreeformTownSpec {
  return DEFAULT_FREEFORM_TOWN_SPEC();
}

/**
 * Normalizes `null`, a legacy Schema 1–3 `TownSpec`, or a Schema 4 `FreeformTownSpec`
 * into a Schema 4 `FreeformTownSpec` for editing.
 */
export function toFreeformTownSpec(spec: TownSpec | FreeformTownSpec | null): FreeformTownSpec {
  if (spec === null) {
    return resetFreeformTownSpec();
  }
  return isFreeformTownSpec(spec) ? spec : migrateTownSpecToFreeform(spec);
}

/**
 * Purely stamps any catalog room (`ROOM_CATALOG`) at `(x, y)` into a Schema 4
 * `FreeformTownSpec`, writing its floors, open-front/corridor doors, role & decor
 * items (including promoted walkable seats), and labeled region. Adjacent indoor stamps
 * automatically join their shells by dissolving shared walls and pruning interior doors.
 */
export function stampRoom(
  spec: FreeformTownSpec,
  type: PlaceableRoomTypeId,
  x: number,
  y: number,
): FreeformTownSpec {
  if (!isRoomTypeId(type)) {
    throw new TownSpecValidationError(`Unknown room type "${String(type)}"`);
  }
  assertSafeIntCoord(x, "Room x coordinate");
  assertSafeIntCoord(y, "Room y coordinate");

  const def = ROOM_CATALOG[type];
  const rect: TileRect = {
    x,
    y,
    width: def.footprint.width,
    height: def.footprint.height,
  };
  if (!isRectInBounds(rect, spec.cols, spec.rows)) {
    throw new TownSpecValidationError(
      `Room "${type}" at (${x},${y}) with footprint ${rect.width}x${rect.height} is out of bounds for ${spec.cols}x${spec.rows} town`,
      { code: "out-of-bounds" },
    );
  }

  const existingRegions = spec.regions ?? [];
  if (def.maxPerTown !== undefined) {
    const existingRegionCount = existingRegions.filter((region) => region.roomType === type).length;
    const existingVaultItems =
      type === "usage-vault"
        ? spec.items.filter((item) => item.kind === "usage-vault").length
        : 0;
    assertRoomTypeCountWithinLimit(type, Math.max(existingRegionCount, existingVaultItems) + 1);
  }

  for (const region of existingRegions) {
    if (rectsOverlap(region.rect, rect)) {
      throw new TownSpecValidationError(
        `Stamp "${type}" overlaps region "${region.id}"`,
        {
          code: "room-overlap",
          ...(region.roomType !== undefined ? { existingRoomType: region.roomType } : {}),
          existingRoomLabel: region.label,
        },
      );
    }
  }

  const floorMap = buildFloorMap(spec.floors);
  for (const tile of rectTiles(rect)) {
    const existingFloor = floorAt(floorMap, tile);
    if (FLOOR_CATALOG[existingFloor].category !== "outdoor") {
      throw new TownSpecValidationError(
        `Stamp "${type}" overlaps existing indoor floor at (${tile.x},${tile.y})`,
        { code: "room-overlap" },
      );
    }
  }

  const existingItemByTile = buildItemTileMap(spec.items);
  for (let ly = 0; ly < def.footprint.height; ly += 1) {
    for (let lx = 0; lx < def.footprint.width; lx += 1) {
      let floorKind: FloorKind = def.floor;
      for (const override of def.floorOverrides) {
        if (isTileInRect({ x: lx, y: ly }, override.rect)) {
          floorKind = override.floor;
        }
      }
      const worldTile: TileCoord = { x: x + lx, y: y + ly };
      const key = tileKey(worldTile);
      const existingItem = existingItemByTile.get(key);
      if (existingItem !== undefined && isOutdoorDecorKind(existingItem.kind)) {
        if (def.category !== "outdoor") {
          throw new TownSpecValidationError(
            `Outdoor decor "${existingItem.id}" cannot sit inside ${def.category} room "${type}" at (${worldTile.x},${worldTile.y})`,
            {
              code: "decor-in-room",
              decorKind: existingItem.kind,
              roomType: type,
              roomLabel: def.defaultLabel,
            },
          );
        }
        if (floorKind === "path") {
          throw new TownSpecValidationError(
            `Outdoor decor "${existingItem.id}" cannot sit on a path tile at (${worldTile.x},${worldTile.y})`,
            { code: "decor-on-path", decorKind: existingItem.kind },
          );
        }
      }
      if (floorKind === "grass") {
        floorMap.delete(key);
      } else {
        floorMap.set(key, { x: worldTile.x, y: worldTile.y, kind: floorKind });
      }
    }
  }

  const regionId = nextUniqueId(
    new Set(existingRegions.map((region) => region.id)),
    `${type}-${x}-${y}`,
  );
  const usedItemIds = new Set(spec.items.map((item) => item.id));
  const newItems: PlacedItem[] = [];

  for (const template of def.furniture) {
    const itemId = nextUniqueId(usedItemIds, `${regionId}-${template.idSuffix}`);
    usedItemIds.add(itemId);
    newItems.push({
      id: itemId,
      kind: template.kind,
      origin: { x: x + template.origin.x, y: y + template.origin.y },
      footprint: template.footprint,
      facing: template.facing,
    });
  }

  for (const slot of def.slots) {
    const seatItemKind = WALKABLE_SEAT_ITEM_BY_SLOT_KIND[slot.kind];
    if (seatItemKind === undefined) {
      continue;
    }
    const itemId = nextUniqueId(usedItemIds, `${regionId}-${slot.idSuffix}`);
    usedItemIds.add(itemId);
    newItems.push({
      id: itemId,
      kind: seatItemKind,
      origin: { x: x + slot.tile.x, y: y + slot.tile.y },
      footprint: { width: 1, height: 1 },
      facing: slot.facing,
    });
  }

  for (const item of newItems) {
    for (const tile of furnitureFootprintTiles(item)) {
      const existing = existingItemByTile.get(tileKey(tile));
      if (existing !== undefined) {
        throw new TownSpecValidationError(
          `Item "${item.id}" overlaps "${existing.id}" at (${tile.x},${tile.y})`,
          itemConflictDetail(existing),
        );
      }
    }
  }

  const nextItems: readonly PlacedItem[] = [...spec.items, ...newItems];
  const nextItemTileMap = buildItemTileMap(nextItems);

  const extraDoors: DoorEdgeSpec[] = [];
  if (def.category === "indoor") {
    for (let tx = rect.x; tx < rect.x + rect.width; tx += 1) {
      extraDoors.push({ x: tx, y: rect.y + rect.height - 1, edge: "south" });
    }
    for (let ty = rect.y; ty < rect.y + rect.height; ty += 1) {
      extraDoors.push({ x: rect.x + rect.width - 1, y: ty, edge: "east" });
    }
    for (const door of def.doorEdges) {
      if (door.edge !== "north" && door.edge !== "west") {
        continue;
      }
      const { inner, outer } = resolveDoorEdgeTiles(rect, door);
      if (
        isTileInBounds(outer, spec.cols, spec.rows) &&
        floorAt(floorMap, outer) === "corridor-carpet"
      ) {
        extraDoors.push({ x: inner.x, y: inner.y, edge: door.edge });
      }
    }
  } else if (def.category === "corridor") {
    for (const door of def.doorEdges) {
      const { inner, outer } = resolveDoorEdgeTiles(rect, door);
      if (
        isTileInBounds(outer, spec.cols, spec.rows) &&
        isIndoorFloorKind(floorAt(floorMap, outer))
      ) {
        extraDoors.push({ x: inner.x, y: inner.y, edge: door.edge });
      }
    }
  }

  const nextDoors = reconcileFreeformDoors({
    cols: spec.cols,
    rows: spec.rows,
    floorMap,
    wallEdges: spec.wallEdges,
    existingDoors: spec.doors,
    itemTileMap: nextItemTileMap,
    extraDoors,
  });

  const nextRegion: LabeledRegionSpec = {
    id: regionId,
    label: def.defaultLabel,
    rect,
    roomType: type,
  };

  return {
    cols: spec.cols,
    rows: spec.rows,
    floors: sortedFloorsFromMap(floorMap),
    wallEdges: spec.wallEdges,
    doors: nextDoors,
    items: nextItems,
    ...optionalFreeformMeta(spec, { regions: [...existingRegions, nextRegion] }),
  };
}

/**
 * Purely removes a stamped labeled region from a Schema 4 `FreeformTownSpec`,
 * clearing its floors back to grass, removing items inside its footprint, pruning
 * dead walls/doors, and restoring open south/east shell fronts on any surviving
 * adjacent indoor rooms.
 */
export function removeFreeformRegion(
  spec: FreeformTownSpec,
  regionId: string,
): FreeformTownSpec {
  const existingRegions = spec.regions ?? [];
  const target = existingRegions.find((region) => region.id === regionId);
  if (target === undefined) {
    throw new TownSpecValidationError(`Region "${regionId}" not found`);
  }

  const { rect } = target;
  const floorMap = buildFloorMap(spec.floors);
  for (const tile of rectTiles(rect)) {
    floorMap.delete(tileKey(tile));
  }

  const nextItems = spec.items.filter(
    (item) => !furnitureFootprintTiles(item).some((tile) => isTileInRect(tile, rect)),
  );
  const nextItemTileMap = buildItemTileMap(nextItems);

  const nextWallEdges = spec.wallEdges.filter((wall) => {
    const a: TileCoord = { x: wall.x, y: wall.y };
    const b = neighborTile(a, wall.edge);
    const aInRect = isTileInRect(a, rect);
    const bInRect = isTileInRect(b, rect);
    if (aInRect && bInRect) {
      return false;
    }
    if (aInRect || bInRect) {
      const aIndoor = isTileInBounds(a, spec.cols, spec.rows) && isIndoorFloorKind(floorAt(floorMap, a));
      const bIndoor = isTileInBounds(b, spec.cols, spec.rows) && isIndoorFloorKind(floorAt(floorMap, b));
      return aIndoor && bIndoor;
    }
    return true;
  });

  // Restore open south/east fronts on surviving indoor tiles that used to touch this region.
  const extraDoors: DoorEdgeSpec[] = [];
  if (rect.y > 0) {
    for (let tx = rect.x; tx < rect.x + rect.width; tx += 1) {
      const northNeighbor: TileCoord = { x: tx, y: rect.y - 1 };
      if (isIndoorFloorKind(floorAt(floorMap, northNeighbor))) {
        extraDoors.push({ x: northNeighbor.x, y: northNeighbor.y, edge: "south" });
      }
    }
  }
  if (rect.x > 0) {
    for (let ty = rect.y; ty < rect.y + rect.height; ty += 1) {
      const westNeighbor: TileCoord = { x: rect.x - 1, y: ty };
      if (isIndoorFloorKind(floorAt(floorMap, westNeighbor))) {
        extraDoors.push({ x: westNeighbor.x, y: westNeighbor.y, edge: "east" });
      }
    }
  }

  const nextDoors = reconcileFreeformDoors({
    cols: spec.cols,
    rows: spec.rows,
    floorMap,
    wallEdges: nextWallEdges,
    existingDoors: spec.doors,
    itemTileMap: nextItemTileMap,
    extraDoors,
  });

  const nextRegions = existingRegions.filter((region) => region.id !== regionId);

  return {
    cols: spec.cols,
    rows: spec.rows,
    floors: sortedFloorsFromMap(floorMap),
    wallEdges: nextWallEdges,
    doors: nextDoors,
    items: nextItems,
    ...optionalFreeformMeta(spec, { regions: nextRegions }),
  };
}

/**
 * Purely returns a new Schema 4 `FreeformTownSpec` with `assignedBotId` set (or cleared
 * when `null`, leaving the object in the shared pool) on any role-bearing item `itemId`.
 * Throws `TownSpecValidationError` (`item-not-assignable`) for decor/non-role items.
 */
export function assignItemBot(
  spec: FreeformTownSpec,
  itemId: string,
  botId: string | null,
): FreeformTownSpec {
  const target = spec.items.find((item) => item.id === itemId);
  if (target === undefined) {
    throw new TownSpecValidationError(`Item "${itemId}" not found`);
  }
  if (ITEM_CATALOG[target.kind].role === null) {
    throw new TownSpecValidationError(
      `Item "${itemId}" (${target.kind}) is not a role station and cannot be assigned`,
      { code: "item-not-assignable", itemKind: target.kind },
    );
  }
  if (botId !== null && botId.trim().length === 0) {
    throw new TownSpecValidationError(`Item "${itemId}" assignedBotId must be non-empty`);
  }

  const nextItems: readonly PlacedItem[] = spec.items.map((item): PlacedItem => {
    if (item.id !== itemId) {
      return item;
    }
    return {
      id: item.id,
      kind: item.kind,
      origin: item.origin,
      footprint: item.footprint,
      facing: item.facing,
      ...(botId !== null ? { assignedBotId: botId } : {}),
    };
  });

  return {
    cols: spec.cols,
    rows: spec.rows,
    floors: spec.floors,
    wallEdges: spec.wallEdges,
    doors: spec.doors,
    items: nextItems,
    ...optionalFreeformMeta(spec),
  };
}

const MAX_REGION_LABEL_LENGTH = 80;
const MAX_REGION_ID_LENGTH = 80;

function slugifyRegionLabel(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug.length > 0 ? slug : "region";
}

/** Input for adding a custom labeled region (labels only, no roomType or floor/item changes). */
interface AddFreeformRegionLabelInput {
  readonly id?: string;
  readonly label: string;
  readonly rect: TileRect;
}

/**
 * Purely adds a custom labeled region to `spec.regions` (labels only; never modifies
 * floors, walls, doors, or items and never grants station roles).
 */
export function addFreeformRegionLabel(
  spec: FreeformTownSpec,
  input: AddFreeformRegionLabelInput,
): FreeformTownSpec {
  const rawLabel = input.label;
  if (typeof rawLabel !== "string" || rawLabel.includes("\0") || /[\r\n]/.test(rawLabel)) {
    throw new TownSpecValidationError("Region label must be a single-line string");
  }
  const label = rawLabel.trim();
  if (label.length === 0 || label.length > MAX_REGION_LABEL_LENGTH) {
    throw new TownSpecValidationError(
      `Region label must be 1..${MAX_REGION_LABEL_LENGTH} characters`,
    );
  }

  const { rect } = input;
  assertSafeIntCoord(rect.x, "Region rect x");
  assertSafeIntCoord(rect.y, "Region rect y");
  assertSafeIntCoord(rect.width, "Region rect width");
  assertSafeIntCoord(rect.height, "Region rect height");
  if (rect.width < 1 || rect.height < 1) {
    throw new TownSpecValidationError("Region rect width and height must be positive integers");
  }
  const normalizedRect: TileRect = {
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
  };
  if (!isRectInBounds(normalizedRect, spec.cols, spec.rows)) {
    throw new TownSpecValidationError(
      `Region "${label}" rect (${normalizedRect.x},${normalizedRect.y} ${normalizedRect.width}x${normalizedRect.height}) is out of bounds for ${spec.cols}x${spec.rows} town`,
      { code: "out-of-bounds" },
    );
  }

  const existingRegions = spec.regions ?? [];
  const existingIds = new Set(existingRegions.map((region) => region.id));
  let id: string;
  if (input.id !== undefined) {
    if (typeof input.id !== "string" || input.id.includes("\0") || /[\r\n]/.test(input.id)) {
      throw new TownSpecValidationError("Region id must be a single-line string");
    }
    const trimmedId = input.id.trim();
    if (trimmedId.length === 0 || trimmedId.length > MAX_REGION_ID_LENGTH) {
      throw new TownSpecValidationError(
        `Region id must be 1..${MAX_REGION_ID_LENGTH} characters`,
      );
    }
    if (existingIds.has(trimmedId)) {
      throw new TownSpecValidationError(`Duplicate region id "${trimmedId}"`);
    }
    id = trimmedId;
  } else {
    id = nextUniqueId(
      existingIds,
      `${slugifyRegionLabel(label)}-${normalizedRect.x}-${normalizedRect.y}`,
    );
  }

  const nextRegion: LabeledRegionSpec = {
    id,
    label,
    rect: normalizedRect,
  };

  return {
    cols: spec.cols,
    rows: spec.rows,
    floors: spec.floors,
    wallEdges: spec.wallEdges,
    doors: spec.doors,
    items: spec.items,
    ...optionalFreeformMeta(spec, { regions: [...existingRegions, nextRegion] }),
  };
}

/**
 * Purely removes a labeled region entry from `spec.regions` without modifying
 * floors, walls, doors, or items (labels only).
 */
export function removeFreeformRegionLabel(
  spec: FreeformTownSpec,
  regionId: string,
): FreeformTownSpec {
  const existingRegions = spec.regions ?? [];
  const target = existingRegions.find((region) => region.id === regionId);
  if (target === undefined) {
    throw new TownSpecValidationError(`Region "${regionId}" not found`);
  }
  const nextRegions = existingRegions.filter((region) => region.id !== regionId);
  return {
    cols: spec.cols,
    rows: spec.rows,
    floors: spec.floors,
    wallEdges: spec.wallEdges,
    doors: spec.doors,
    items: spec.items,
    ...optionalFreeformMeta(spec, {
      regions: nextRegions.length > 0 ? nextRegions : undefined,
    }),
  };
}

/** Single source of truth for paintable floor kinds (indoor surfaces + grass erase) and display labels. */
export const PAINTABLE_FLOOR_KINDS = [
  { kind: "house-wood", label: "House wood" },
  { kind: "office-carpet", label: "Office carpet" },
  { kind: "meeting-wood", label: "Meeting wood" },
  { kind: "kitchen-tile", label: "Kitchen tile" },
  { kind: "cafe-tile", label: "Café tile" },
  { kind: "library-wood", label: "Library wood" },
  { kind: "post-office-tile", label: "Post tile" },
  { kind: "review-carpet", label: "Review carpet" },
  { kind: "gym-mat", label: "Gym mat" },
  { kind: "ceo-carpet", label: "CEO carpet" },
  { kind: "grass", label: "Grass" },
] as const;

/** Floor surface kinds selectable in the freeform floor brush. */
export type PaintableFloorKind = (typeof PAINTABLE_FLOOR_KINDS)[number]["kind"];

/**
 * Purely paints or erases a single floor tile in a Schema 4 `FreeformTownSpec`.
 * Painting indoor floor next to an existing interior grows the auto-walled shell
 * and prunes any dissolved shared doors; erasing an indoor floor tile prunes any
 * stored partition edge (including missing-kind partitions) that no longer sits
 * between two indoor tiles (plus any orphan `wallLooks` on those removed edges)
 * while leaving placed `"shell"` walls untouched. Rejects out-of-bounds tiles or
 * incompatible items.
 */
export function setFreeformFloorTile(
  spec: FreeformTownSpec,
  tile: TileCoord,
  kind: FloorKind,
): FreeformTownSpec {
  assertSafeIntCoord(tile.x, "Floor tile x coordinate");
  assertSafeIntCoord(tile.y, "Floor tile y coordinate");
  if (!isFloorKind(kind)) {
    throw new TownSpecValidationError(`Unknown floor kind "${String(kind)}"`);
  }
  if (!isTileInBounds(tile, spec.cols, spec.rows)) {
    throw new TownSpecValidationError(
      `Floor tile (${tile.x},${tile.y}) is out of bounds for ${spec.cols}x${spec.rows} town`,
      { code: "out-of-bounds" },
    );
  }

  const floorMap = buildFloorMap(spec.floors);
  const key = tileKey(tile);
  const currentFloor = floorAt(floorMap, tile);
  const itemTileMap = buildItemTileMap(spec.items);
  const existingItem = itemTileMap.get(key);
  if (existingItem !== undefined) {
    assertItemFloorCompatible(existingItem, kind, tile);
  }

  if (currentFloor === kind) {
    return spec;
  }

  if (kind === "grass") {
    floorMap.delete(key);
  } else {
    floorMap.set(key, { x: tile.x, y: tile.y, kind });
  }

  const nextFloors = sortedFloorsFromMap(floorMap);
  const removedPartitionKeys = new Set<string>();
  const prunedWallEdges = spec.wallEdges.filter((wall) => {
    if ((wall.kind ?? "partition") !== "partition") {
      return true;
    }
    const a: TileCoord = { x: wall.x, y: wall.y };
    const b = neighborTile(a, wall.edge);
    const aIndoor = isTileInBounds(a, spec.cols, spec.rows) && isIndoorFloorKind(floorAt(floorMap, a));
    const bIndoor = isTileInBounds(b, spec.cols, spec.rows) && isIndoorFloorKind(floorAt(floorMap, b));
    if (aIndoor && bIndoor) {
      return true;
    }
    removedPartitionKeys.add(canonicalEdgeKey(wall.x, wall.y, wall.edge));
    return false;
  });
  const nextWallEdges = removedPartitionKeys.size > 0 ? prunedWallEdges : spec.wallEdges;
  const nextWallLooks =
    removedPartitionKeys.size > 0 && spec.wallLooks !== undefined
      ? pruneWallLooksForRemovedEdges(
          spec.wallLooks,
          removedPartitionKeys,
          computeAutoWallSegments(spec.cols, spec.rows, nextFloors),
        )
      : spec.wallLooks;

  const nextDoors = reconcileFreeformDoors({
    cols: spec.cols,
    rows: spec.rows,
    floorMap,
    wallEdges: nextWallEdges,
    existingDoors: spec.doors,
    itemTileMap,
    extraDoors: [],
  });

  return {
    cols: spec.cols,
    rows: spec.rows,
    floors: nextFloors,
    wallEdges: nextWallEdges,
    doors: nextDoors,
    items: spec.items,
    ...optionalFreeformMeta(spec, { wallLooks: nextWallLooks }),
  };
}

/** Optional floor look updates (`undefined` keeps current value, `null` clears back to default). */
interface FreeformFloorLookPatch {
  readonly material?: FloorMaterial | null;
  readonly color?: string | null;
}

/**
 * Purely paints or clears visual `material` and/or `#rrggbb` `color` on a single tile in a
 * Schema 4 `FreeformTownSpec` without changing the tile's `kind` and without adding or removing
 * any stored wall edges.
 */
export function setFreeformFloorLook(
  spec: FreeformTownSpec,
  tile: TileCoord,
  look: FreeformFloorLookPatch,
): FreeformTownSpec {
  assertSafeIntCoord(tile.x, "Floor tile x coordinate");
  assertSafeIntCoord(tile.y, "Floor tile y coordinate");
  if (!isTileInBounds(tile, spec.cols, spec.rows)) {
    throw new TownSpecValidationError(
      `Floor tile (${tile.x},${tile.y}) is out of bounds for ${spec.cols}x${spec.rows} town`,
      { code: "out-of-bounds" },
    );
  }

  if (look.material !== undefined && look.material !== null && !isFloorMaterial(look.material)) {
    throw new TownSpecValidationError(`Invalid floor material "${String(look.material)}"`);
  }

  let normalizedColor: string | null | undefined;
  if (look.color === undefined || look.color === null) {
    normalizedColor = look.color;
  } else {
    const parsedColor = normalizeHexColor(look.color);
    if (parsedColor === undefined) {
      throw new TownSpecValidationError(`Invalid floor color "${String(look.color)}"`);
    }
    normalizedColor = parsedColor;
  }

  const floorMap = buildFloorMap(spec.floors);
  const key = tileKey(tile);
  const existing = floorMap.get(key);
  const currentKind: FloorKind = existing?.kind ?? "grass";
  const nextMaterial =
    look.material === undefined ? existing?.material : (look.material ?? undefined);
  const nextColor =
    normalizedColor === undefined ? existing?.color : (normalizedColor ?? undefined);

  if (existing?.material === nextMaterial && existing?.color === nextColor) {
    return spec;
  }

  if (currentKind === "grass" && nextMaterial === undefined && nextColor === undefined) {
    floorMap.delete(key);
  } else {
    floorMap.set(key, {
      x: tile.x,
      y: tile.y,
      kind: currentKind,
      ...(nextMaterial !== undefined ? { material: nextMaterial } : {}),
      ...(nextColor !== undefined ? { color: nextColor } : {}),
    });
  }

  return {
    cols: spec.cols,
    rows: spec.rows,
    floors: sortedFloorsFromMap(floorMap),
    wallEdges: spec.wallEdges,
    doors: spec.doors,
    items: spec.items,
    ...optionalFreeformMeta(spec),
  };
}

/**
 * Purely places (`open = true`) or removes (`open = false`) a door on a wall edge
 * (auto-wall shell or interior partition) in a Schema 4 `FreeformTownSpec`.
 * Rejects off-map openings, non-wall edges, and edges blocked by items.
 */
export function setFreeformDoorEdge(
  spec: FreeformTownSpec,
  door: DoorEdgeSpec,
  open: boolean,
  options: { readonly validate?: boolean } = {},
): FreeformTownSpec {
  assertSafeIntCoord(door.x, "Door x coordinate");
  assertSafeIntCoord(door.y, "Door y coordinate");
  if (!isCardinalDirection(door.edge)) {
    throw new TownSpecValidationError(`Invalid door edge "${String(door.edge)}"`);
  }
  const a: TileCoord = { x: door.x, y: door.y };
  if (!isTileInBounds(a, spec.cols, spec.rows)) {
    throw new TownSpecValidationError(
      `Door (${door.x},${door.y}) is out of bounds for ${spec.cols}x${spec.rows} town`,
      { code: "out-of-bounds" },
    );
  }

  const targetKey = canonicalEdgeKey(door.x, door.y, door.edge);
  if (!open) {
    const exists = spec.doors.some(
      (existing) => canonicalEdgeKey(existing.x, existing.y, existing.edge) === targetKey,
    );
    if (!exists) {
      return spec;
    }
    return {
      cols: spec.cols,
      rows: spec.rows,
      floors: spec.floors,
      wallEdges: spec.wallEdges,
      doors: spec.doors.filter(
        (existing) => canonicalEdgeKey(existing.x, existing.y, existing.edge) !== targetKey,
      ),
      items: spec.items,
      ...optionalFreeformMeta(spec),
    };
  }

  if (
    spec.doors.some(
      (existing) => canonicalEdgeKey(existing.x, existing.y, existing.edge) === targetKey,
    )
  ) {
    return spec;
  }

  const floorMap = buildFloorMap(spec.floors);
  const b = neighborTile(a, door.edge);
  const bInBounds = isTileInBounds(b, spec.cols, spec.rows);
  const aIndoor = isIndoorFloorKind(floorAt(floorMap, a));
  const bIndoor = bInBounds && isIndoorFloorKind(floorAt(floorMap, b));

  let normalizedDoor: DoorEdgeSpec;
  if (bInBounds && aIndoor !== bIndoor) {
    normalizedDoor = aIndoor
      ? { x: a.x, y: a.y, edge: door.edge }
      : { x: b.x, y: b.y, edge: OPPOSITE_DIRECTION[door.edge] };
  } else if (bInBounds && aIndoor && bIndoor) {
    const normalized = normalizePartitionEdge(a, door.edge);
    normalizedDoor = { x: normalized.tile.x, y: normalized.tile.y, edge: normalized.edge };
  } else {
    normalizedDoor = { x: a.x, y: a.y, edge: door.edge };
  }

  const candidate: FreeformTownSpec = {
    cols: spec.cols,
    rows: spec.rows,
    floors: spec.floors,
    wallEdges: spec.wallEdges,
    doors: [...spec.doors, normalizedDoor],
    items: spec.items,
    ...optionalFreeformMeta(spec),
  };
  return options.validate === false ? candidate : validateFreeformTownSpec(candidate);
}

/**
 * Purely places (`present = true`) or removes (`present = false`) an interior partition
 * wall edge between two indoor tiles in a Schema 4 `FreeformTownSpec`.
 * Rejects exterior shell edges, outdoor edges, and edges straddled by a multi-tile item.
 * Removing a partition also prunes any door sitting on that partition.
 */
export function setFreeformPartitionEdge(
  spec: FreeformTownSpec,
  wall: Pick<WallEdgeSpec, "x" | "y" | "edge">,
  present: boolean,
  options: { readonly validate?: boolean } = {},
): FreeformTownSpec {
  assertSafeIntCoord(wall.x, "Partition x coordinate");
  assertSafeIntCoord(wall.y, "Partition y coordinate");
  if (!isCardinalDirection(wall.edge)) {
    throw new TownSpecValidationError(`Invalid partition edge "${String(wall.edge)}"`);
  }
  const a: TileCoord = { x: wall.x, y: wall.y };
  if (!isTileInBounds(a, spec.cols, spec.rows)) {
    throw new TownSpecValidationError(
      `Partition (${wall.x},${wall.y}) is out of bounds for ${spec.cols}x${spec.rows} town`,
      { code: "out-of-bounds" },
    );
  }

  const targetKey = canonicalEdgeKey(wall.x, wall.y, wall.edge);
  if (!present) {
    const exists = spec.wallEdges.some(
      (existing) => canonicalEdgeKey(existing.x, existing.y, existing.edge) === targetKey,
    );
    if (!exists) {
      return spec;
    }
    const floorMap = buildFloorMap(spec.floors);
    const nextWallEdges = spec.wallEdges.filter(
      (existing) => canonicalEdgeKey(existing.x, existing.y, existing.edge) !== targetKey,
    );
    const nextDoors = reconcileFreeformDoors({
      cols: spec.cols,
      rows: spec.rows,
      floorMap,
      wallEdges: nextWallEdges,
      existingDoors: spec.doors,
      itemTileMap: buildItemTileMap(spec.items),
      extraDoors: [],
    });
    return {
      cols: spec.cols,
      rows: spec.rows,
      floors: spec.floors,
      wallEdges: nextWallEdges,
      doors: nextDoors,
      items: spec.items,
      ...optionalFreeformMeta(spec),
    };
  }

  if (
    spec.wallEdges.some(
      (existing) => canonicalEdgeKey(existing.x, existing.y, existing.edge) === targetKey,
    )
  ) {
    return spec;
  }

  const b = neighborTile(a, wall.edge);
  let nextWall: WallEdgeSpec;
  if (isTileInBounds(b, spec.cols, spec.rows)) {
    const normalized = normalizePartitionEdge(a, wall.edge);
    nextWall = {
      x: normalized.tile.x,
      y: normalized.tile.y,
      edge: normalized.edge,
      kind: "partition",
    };
  } else {
    nextWall = { x: a.x, y: a.y, edge: wall.edge, kind: "partition" };
  }

  const candidate: FreeformTownSpec = {
    cols: spec.cols,
    rows: spec.rows,
    floors: spec.floors,
    wallEdges: [...spec.wallEdges, nextWall],
    doors: spec.doors,
    items: spec.items,
    ...optionalFreeformMeta(spec),
  };
  return options.validate === false ? candidate : validateFreeformTownSpec(candidate);
}

function assertValidEdgeTarget(
  target: Pick<WallEdgeSpec, "x" | "y" | "edge">,
  cols: number,
  rows: number,
  label: string,
): TileCoord {
  assertSafeIntCoord(target.x, `${label} x coordinate`);
  assertSafeIntCoord(target.y, `${label} y coordinate`);
  if (!isCardinalDirection(target.edge)) {
    throw new TownSpecValidationError(`Invalid ${label.toLowerCase()} edge "${String(target.edge)}"`);
  }
  const tile: TileCoord = { x: target.x, y: target.y };
  if (!isTileInBounds(tile, cols, rows)) {
    throw new TownSpecValidationError(
      `${label} (${target.x},${target.y}) is out of bounds for ${cols}x${rows} town`,
      { code: "out-of-bounds" },
    );
  }
  return tile;
}

/** Options when placing or updating a stored wall segment with `setFreeformWallEdge`. */
interface FreeformWallEdgeOptions {
  readonly kind?: WallEdgeKind;
  readonly style?: WallEdgeStyle;
  readonly palette?: WallPaletteKey;
  readonly validate?: boolean;
}

/**
 * Purely places (`present = true`, defaulting to `kind: "shell"`) or erases (`present = false`)
 * a stored wall segment on any tile edge in a Schema 4 `FreeformTownSpec`, separately from floor
 * painting. Placing a wall on a doorway closes that door; erasing a stored wall prunes any door
 * or orphan `wallLooks` on that edge when no derived shell wall remains there.
 */
export function setFreeformWallEdge(
  spec: FreeformTownSpec,
  wall: Pick<WallEdgeSpec, "x" | "y" | "edge">,
  present: boolean,
  options: FreeformWallEdgeOptions = {},
): FreeformTownSpec {
  const a = assertValidEdgeTarget(wall, spec.cols, spec.rows, "Wall");
  if (options.kind !== undefined && options.kind !== "shell" && options.kind !== "partition") {
    throw new TownSpecValidationError(`Invalid wall kind "${String(options.kind)}"`);
  }
  if (options.style !== undefined && !isWallEdgeStyle(options.style)) {
    throw new TownSpecValidationError(`Invalid wall style "${String(options.style)}"`);
  }
  if (options.palette !== undefined && !isWallPaletteKey(options.palette)) {
    throw new TownSpecValidationError(`Invalid wall palette "${String(options.palette)}"`);
  }

  const targetKey = canonicalEdgeKey(wall.x, wall.y, wall.edge);
  const floorMap = buildFloorMap(spec.floors);

  if (!present) {
    const exists = spec.wallEdges.some(
      (existing) => canonicalEdgeKey(existing.x, existing.y, existing.edge) === targetKey,
    );
    if (!exists) {
      return spec;
    }
    const nextWallEdges = spec.wallEdges.filter(
      (existing) => canonicalEdgeKey(existing.x, existing.y, existing.edge) !== targetKey,
    );
    const nextDoors = reconcileFreeformDoors({
      cols: spec.cols,
      rows: spec.rows,
      floorMap,
      wallEdges: nextWallEdges,
      existingDoors: spec.doors,
      itemTileMap: buildItemTileMap(spec.items),
      extraDoors: [],
    });
    const autoWalls = computeAutoWallSegments(spec.cols, spec.rows, spec.floors);
    const filteredWallLooks = pruneWallLooksForRemovedEdges(
      spec.wallLooks,
      new Set([targetKey]),
      autoWalls,
    );
    const candidate: FreeformTownSpec = {
      cols: spec.cols,
      rows: spec.rows,
      floors: spec.floors,
      wallEdges: nextWallEdges,
      doors: nextDoors,
      items: spec.items,
      ...optionalFreeformMeta(spec, { wallLooks: filteredWallLooks }),
    };
    return options.validate === false ? candidate : validateFreeformTownSpec(candidate);
  }

  const existingIndex = spec.wallEdges.findIndex(
    (existing) => canonicalEdgeKey(existing.x, existing.y, existing.edge) === targetKey,
  );
  const b = neighborTile(a, wall.edge);
  const normalizedCoord = isTileInBounds(b, spec.cols, spec.rows)
    ? normalizePartitionEdge(a, wall.edge)
    : { tile: a, edge: wall.edge };

  let nextWallEdges: readonly WallEdgeSpec[];
  if (existingIndex >= 0) {
    const existing = spec.wallEdges[existingIndex];
    const resolvedKind: WallEdgeKind = options.kind ?? existing?.kind ?? "shell";
    const resolvedStyle = options.style ?? existing?.style;
    const resolvedPalette = options.palette ?? existing?.palette;
    const updated: WallEdgeSpec = {
      x: existing?.x ?? normalizedCoord.tile.x,
      y: existing?.y ?? normalizedCoord.tile.y,
      edge: existing?.edge ?? normalizedCoord.edge,
      kind: resolvedKind,
      ...(resolvedStyle !== undefined ? { style: resolvedStyle } : {}),
      ...(resolvedPalette !== undefined ? { palette: resolvedPalette } : {}),
    };
    nextWallEdges = spec.wallEdges.map((entry, idx) => (idx === existingIndex ? updated : entry));
  } else {
    const resolvedKind: WallEdgeKind = options.kind ?? "shell";
    const created: WallEdgeSpec = {
      x: normalizedCoord.tile.x,
      y: normalizedCoord.tile.y,
      edge: normalizedCoord.edge,
      kind: resolvedKind,
      ...(options.style !== undefined ? { style: options.style } : {}),
      ...(options.palette !== undefined ? { palette: options.palette } : {}),
    };
    nextWallEdges = [...spec.wallEdges, created];
  }

  const nextDoors = spec.doors.filter(
    (door) => canonicalEdgeKey(door.x, door.y, door.edge) !== targetKey,
  );
  const candidate: FreeformTownSpec = {
    cols: spec.cols,
    rows: spec.rows,
    floors: spec.floors,
    wallEdges: nextWallEdges,
    doors: nextDoors,
    items: spec.items,
    ...optionalFreeformMeta(spec),
  };
  return options.validate === false ? candidate : validateFreeformTownSpec(candidate);
}

/** Optional wall-edge look updates (`undefined` keeps current value, `null` clears back to default). */
interface FreeformWallLookPatch {
  readonly style?: WallEdgeStyle | null;
  readonly palette?: WallPaletteKey | null;
}

/**
 * Purely sets or clears `style` (`"blank"` | `"window"`) and/or `palette` on any existing
 * wall edge (derived shell or stored partition/wall) in a Schema 4 `FreeformTownSpec`.
 * Stored walls are updated directly in `wallEdges`; derived shell edges are stored in `wallLooks`
 * without storing the shell. Throws `TownSpecValidationError` (`no-wall-on-edge`) when no wall
 * exists on the target edge.
 */
export function setFreeformWallLook(
  spec: FreeformTownSpec,
  edgeTarget: Pick<WallLookSpec, "x" | "y" | "edge">,
  look: FreeformWallLookPatch,
): FreeformTownSpec {
  const tile = assertValidEdgeTarget(edgeTarget, spec.cols, spec.rows, "Wall look");
  if (look.style !== undefined && look.style !== null && !isWallEdgeStyle(look.style)) {
    throw new TownSpecValidationError(`Invalid wall style "${String(look.style)}"`);
  }
  if (look.palette !== undefined && look.palette !== null && !isWallPaletteKey(look.palette)) {
    throw new TownSpecValidationError(`Invalid wall palette "${String(look.palette)}"`);
  }

  const targetKey = canonicalEdgeKey(edgeTarget.x, edgeTarget.y, edgeTarget.edge);
  const hasDoor = spec.doors.some(
    (door) => canonicalEdgeKey(door.x, door.y, door.edge) === targetKey,
  );
  const autoWalls = computeAutoWallSegments(spec.cols, spec.rows, spec.floors);
  const storedIndex = spec.wallEdges.findIndex(
    (wall) => canonicalEdgeKey(wall.x, wall.y, wall.edge) === targetKey,
  );
  const autoWall = autoWalls.get(targetKey);

  if (hasDoor || (storedIndex < 0 && autoWall === undefined)) {
    throw new TownSpecValidationError(
      `No wall on edge (${edgeTarget.x},${edgeTarget.y}) ${edgeTarget.edge}`,
      { code: "no-wall-on-edge" },
    );
  }

  const existingLooks = spec.wallLooks ?? [];
  const otherLooks = existingLooks.filter(
    (entry) => canonicalEdgeKey(entry.x, entry.y, entry.edge) !== targetKey,
  );

  if (storedIndex >= 0) {
    const existingWall = spec.wallEdges[storedIndex];
    if (existingWall === undefined) {
      return spec;
    }
    const existingLook = existingLooks.find(
      (entry) => canonicalEdgeKey(entry.x, entry.y, entry.edge) === targetKey,
    );
    const nextStyle =
      look.style === undefined ? (existingLook?.style ?? existingWall.style) : (look.style ?? undefined);
    const nextPalette =
      look.palette === undefined
        ? (existingLook?.palette ?? existingWall.palette)
        : (look.palette ?? undefined);
    const updatedWall: WallEdgeSpec = {
      x: existingWall.x,
      y: existingWall.y,
      edge: existingWall.edge,
      ...(existingWall.kind !== undefined ? { kind: existingWall.kind } : {}),
      ...(nextStyle !== undefined ? { style: nextStyle } : {}),
      ...(nextPalette !== undefined ? { palette: nextPalette } : {}),
    };
    const nextWallEdges = spec.wallEdges.map((wall, idx) => (idx === storedIndex ? updatedWall : wall));
    return {
      cols: spec.cols,
      rows: spec.rows,
      floors: spec.floors,
      wallEdges: nextWallEdges,
      doors: spec.doors,
      items: spec.items,
      ...optionalFreeformMeta(spec, { wallLooks: otherLooks }),
    };
  }

  const existingLook = existingLooks.find(
    (entry) => canonicalEdgeKey(entry.x, entry.y, entry.edge) === targetKey,
  );
  const nextStyle = look.style === undefined ? existingLook?.style : (look.style ?? undefined);
  const nextPalette =
    look.palette === undefined ? existingLook?.palette : (look.palette ?? undefined);

  const nextLooks: WallLookSpec[] = [...otherLooks];
  if (nextStyle !== undefined || nextPalette !== undefined) {
    const anchorTile = autoWall?.tile ?? tile;
    const anchorEdge = autoWall?.edge ?? edgeTarget.edge;
    nextLooks.push({
      x: anchorTile.x,
      y: anchorTile.y,
      edge: anchorEdge,
      ...(nextStyle !== undefined ? { style: nextStyle } : {}),
      ...(nextPalette !== undefined ? { palette: nextPalette } : {}),
    });
  }

  return {
    cols: spec.cols,
    rows: spec.rows,
    floors: spec.floors,
    wallEdges: spec.wallEdges,
    doors: spec.doors,
    items: spec.items,
    ...optionalFreeformMeta(spec, { wallLooks: nextLooks }),
  };
}

/** Purely paints (`on = true`) or erases (`on = false`) a path tile in a Schema 4 `FreeformTownSpec`. */
export function setFreeformPathTile(
  spec: FreeformTownSpec,
  tile: TileCoord,
  on: boolean,
): FreeformTownSpec {
  assertSafeIntCoord(tile.x, "Path tile x coordinate");
  assertSafeIntCoord(tile.y, "Path tile y coordinate");
  if (!isTileInBounds(tile, spec.cols, spec.rows)) {
    throw new TownSpecValidationError(
      `Path tile (${tile.x},${tile.y}) is out of bounds for ${spec.cols}x${spec.rows} town`,
      { code: "out-of-bounds" },
    );
  }

  const floorMap = buildFloorMap(spec.floors);
  const key = tileKey(tile);
  const currentFloor = floorAt(floorMap, tile);

  if (on) {
    if (FLOOR_CATALOG[currentFloor].category !== "outdoor") {
      const region = findCoveringRegion(spec.regions, tile);
      throw new TownSpecValidationError(
        `Path tile (${tile.x},${tile.y}) cannot overwrite ${currentFloor} floor`,
        {
          code: "room-overlap",
          ...(region?.roomType !== undefined ? { existingRoomType: region.roomType } : {}),
          ...(region !== undefined ? { existingRoomLabel: region.label } : {}),
        },
      );
    }
    const existingItem = buildItemTileMap(spec.items).get(key);
    if (existingItem !== undefined) {
      assertItemFloorCompatible(existingItem, "path", tile);
    }
    floorMap.set(key, { x: tile.x, y: tile.y, kind: "path" });
  } else if (currentFloor === "path") {
    floorMap.delete(key);
  }

  return {
    cols: spec.cols,
    rows: spec.rows,
    floors: sortedFloorsFromMap(floorMap),
    wallEdges: spec.wallEdges,
    doors: spec.doors,
    items: spec.items,
    ...optionalFreeformMeta(spec),
  };
}

const CLOCKWISE_FACING: Readonly<Record<CardinalDirection, CardinalDirection>> = {
  north: "east",
  east: "south",
  south: "west",
  west: "north",
};

/** Returns the next cardinal direction 90° clockwise (`north -> east -> south -> west -> north`). */
export function nextClockwiseFacing(facing: CardinalDirection): CardinalDirection {
  return CLOCKWISE_FACING[facing];
}

/**
 * Returns the discrete tile footprint of catalog item `kind` when oriented toward `facing`,
 * swapping `width` and `height` whenever `facing` is a quarter-turn from `defaultFacing`.
 */
export function footprintForItemFacing(
  kind: FurnitureKind,
  facing: CardinalDirection,
): FootprintSize {
  const def = ITEM_CATALOG[kind];
  const defaultVertical = def.defaultFacing === "north" || def.defaultFacing === "south";
  const targetVertical = facing === "north" || facing === "south";
  if (defaultVertical === targetVertical) {
    return def.defaultFootprint;
  }
  return {
    width: def.defaultFootprint.height,
    height: def.defaultFootprint.width,
  };
}

function assertItemRectInBounds(
  kind: FurnitureKind,
  rect: TileRect,
  cols: number,
  rows: number,
): void {
  if (!isRectInBounds(rect, cols, rows)) {
    throw new TownSpecValidationError(
      `Item "${kind}" at (${rect.x},${rect.y}) with footprint ${rect.width}x${rect.height} is out of bounds for ${cols}x${rows} town`,
      { code: "out-of-bounds" },
    );
  }
}

function assertItemTilesValid(options: {
  readonly spec: FreeformTownSpec;
  readonly id: string;
  readonly kind: FurnitureKind;
  readonly rect: TileRect;
  readonly floorMap: ReadonlyMap<string, FloorTileSpec>;
  readonly existingItemByTile: ReadonlyMap<string, PlacedItem>;
}): void {
  const { spec, id, kind, rect, floorMap, existingItemByTile } = options;

  for (const tile of rectTiles(rect)) {
    const currentFloor = floorAt(floorMap, tile);
    if (isOutdoorDecorKind(kind) && FLOOR_CATALOG[currentFloor].category !== "outdoor") {
      const region = findCoveringRegion(spec.regions, tile);
      if (region !== undefined && region.roomType !== undefined) {
        throw new TownSpecValidationError(
          `Outdoor decor "${kind}" cannot sit inside room "${region.id}" at (${tile.x},${tile.y})`,
          {
            code: "decor-in-room",
            decorKind: kind,
            roomType: region.roomType,
            roomLabel: region.label,
          },
        );
      }
    }
    assertItemFloorCompatible({ id, kind }, currentFloor, tile);

    const existingItem = existingItemByTile.get(tileKey(tile));
    if (existingItem !== undefined) {
      throw new TownSpecValidationError(
        `Item "${id}" overlaps "${existingItem.id}" at (${tile.x},${tile.y})`,
        itemConflictDetail(existingItem),
      );
    }
  }
}

/** Optional geometry overrides when placing a catalog item in a Schema 4 freeform town. */
interface PlaceFreeformItemOptions {
  readonly footprint?: FootprintSize;
  readonly facing?: CardinalDirection;
}

/**
 * Purely places any catalog item (`ITEM_CATALOG`) at `(x, y)` in a Schema 4 `FreeformTownSpec`,
 * checking bounds, per-town caps, floor legality, and item overlaps with friendly reasons.
 */
export function placeFreeformItem(
  spec: FreeformTownSpec,
  kind: FurnitureKind,
  x: number,
  y: number,
  options?: PlaceFreeformItemOptions,
): FreeformTownSpec {
  if (!isFurnitureKind(kind)) {
    throw new TownSpecValidationError(`Unknown item kind "${String(kind)}"`);
  }
  assertSafeIntCoord(x, "Item x coordinate");
  assertSafeIntCoord(y, "Item y coordinate");

  const def = ITEM_CATALOG[kind];
  const facing = options?.facing ?? def.defaultFacing;
  if (!isCardinalDirection(facing)) {
    throw new TownSpecValidationError(`Invalid item facing "${String(facing)}"`);
  }
  const footprint = options?.footprint ?? footprintForItemFacing(kind, facing);
  if (
    !Number.isSafeInteger(footprint.width) ||
    footprint.width < 1 ||
    !Number.isSafeInteger(footprint.height) ||
    footprint.height < 1
  ) {
    throw new TownSpecValidationError("Item footprint width and height must be positive integers");
  }

  const rect: TileRect = { x, y, width: footprint.width, height: footprint.height };
  assertItemRectInBounds(kind, rect, spec.cols, spec.rows);

  if (def.maxPerTown !== undefined) {
    const existingCount = spec.items.filter((item) => item.kind === kind).length;
    if (existingCount + 1 > def.maxPerTown) {
      throw new TownSpecValidationError(
        `At most ${def.maxPerTown} "${kind}" ${def.maxPerTown === 1 ? "item is" : "items are"} allowed per town`,
        { code: "item-limit-exceeded", itemKind: kind, maxCount: def.maxPerTown },
      );
    }
  }

  const floorMap = buildFloorMap(spec.floors);
  const existingItemByTile = buildItemTileMap(spec.items);
  const id = nextUniqueId(
    new Set(spec.items.map((item) => item.id)),
    `${kind}-${x}-${y}`,
  );

  assertItemTilesValid({ spec, id, kind, rect, floorMap, existingItemByTile });

  const placed: PlacedItem = {
    id,
    kind,
    origin: { x, y },
    footprint: { width: footprint.width, height: footprint.height },
    facing,
  };
  const nextItems: readonly PlacedItem[] = [...spec.items, placed];
  const nextDoors = reconcileFreeformDoors({
    cols: spec.cols,
    rows: spec.rows,
    floorMap,
    wallEdges: spec.wallEdges,
    existingDoors: spec.doors,
    itemTileMap: buildItemTileMap(nextItems),
    extraDoors: [],
  });

  return {
    cols: spec.cols,
    rows: spec.rows,
    floors: spec.floors,
    wallEdges: spec.wallEdges,
    doors: nextDoors,
    items: nextItems,
    ...optionalFreeformMeta(spec),
  };
}

/**
 * Purely rotates placed item `itemId` 90° clockwise (`north -> east -> south -> west -> north`)
 * in a Schema 4 `FreeformTownSpec`, anchoring `origin`, swapping non-square footprints, and
 * keeping `assignedBotId`. Rejects out-of-bounds, wrong-floor, overlapping, wall-straddling,
 * or door-blocking rotations with a `TownSpecValidationError` while leaving `spec` unchanged.
 */
export function rotateFreeformItem(spec: FreeformTownSpec, itemId: string): FreeformTownSpec {
  const target = spec.items.find((item) => item.id === itemId);
  if (target === undefined) {
    throw new TownSpecValidationError(`Item "${itemId}" not found`);
  }

  const nextFacing = nextClockwiseFacing(target.facing);
  const nextFootprint: FootprintSize = {
    width: target.footprint.height,
    height: target.footprint.width,
  };
  const nextRect: TileRect = {
    x: target.origin.x,
    y: target.origin.y,
    width: nextFootprint.width,
    height: nextFootprint.height,
  };
  assertItemRectInBounds(target.kind, nextRect, spec.cols, spec.rows);

  const floorMap = buildFloorMap(spec.floors);
  const otherItems = spec.items.filter((item) => item.id !== itemId);
  assertItemTilesValid({
    spec,
    id: target.id,
    kind: target.kind,
    rect: nextRect,
    floorMap,
    existingItemByTile: buildItemTileMap(otherItems),
  });

  const rotated: PlacedItem = {
    id: target.id,
    kind: target.kind,
    origin: target.origin,
    footprint: nextFootprint,
    facing: nextFacing,
    ...(target.assignedBotId !== undefined ? { assignedBotId: target.assignedBotId } : {}),
  };
  const nextItems: readonly PlacedItem[] = spec.items.map((item) =>
    item.id === itemId ? rotated : item,
  );
  const nextDoors = reconcileFreeformDoors({
    cols: spec.cols,
    rows: spec.rows,
    floorMap,
    wallEdges: spec.wallEdges,
    existingDoors: spec.doors,
    itemTileMap: buildItemTileMap(nextItems),
    extraDoors: [],
  });

  return validateFreeformTownSpec({
    cols: spec.cols,
    rows: spec.rows,
    floors: spec.floors,
    wallEdges: spec.wallEdges,
    doors: nextDoors,
    items: nextItems,
    ...optionalFreeformMeta(spec),
  });
}

/**
 * Purely places a 1x1 south-facing outdoor decor item (`tree`, `flower-bed`, or `lamp-post`)
 * in a Schema 4 `FreeformTownSpec`, checking terrain and item overlaps with friendly reasons.
 */
export function placeFreeformOutdoorDecor(
  spec: FreeformTownSpec,
  kind: OutdoorDecorKind,
  x: number,
  y: number,
): FreeformTownSpec {
  if (!isOutdoorDecorKind(kind)) {
    throw new TownSpecValidationError(
      `Unsupported placeable outdoor decor kind "${String(kind)}"`,
    );
  }
  return placeFreeformItem(spec, kind, x, y);
}

/** Purely removes an item by `itemId` from a Schema 4 `FreeformTownSpec`. */
export function removeFreeformItem(spec: FreeformTownSpec, itemId: string): FreeformTownSpec {
  const target = spec.items.find((item) => item.id === itemId);
  if (target === undefined) {
    throw new TownSpecValidationError(`Item "${itemId}" not found`);
  }
  return {
    cols: spec.cols,
    rows: spec.rows,
    floors: spec.floors,
    wallEdges: spec.wallEdges,
    doors: spec.doors,
    items: spec.items.filter((item) => item.id !== itemId),
    ...optionalFreeformMeta(spec),
  };
}

/**
 * Purely expands a Schema 4 `FreeformTownSpec` in `direction` (`N`, `E`, `S`, `W`, or `all`)
 * by `amount` (1..50, capped at 256×256), shifting floors, walls, doors, items (including
 * `assignedBotId`), regions, and wall looks cleanly.
 */
export function expandFreeformTown(
  spec: FreeformTownSpec,
  direction: ExpandDirection,
  amount: number,
): FreeformTownSpec {
  const { cols, rows, dx, dy } = resolveExpandParameters(spec, direction, amount);

  if (dx === 0 && dy === 0) {
    return {
      cols,
      rows,
      floors: spec.floors,
      wallEdges: spec.wallEdges,
      doors: spec.doors,
      items: spec.items,
      ...optionalFreeformMeta(spec),
    };
  }

  return {
    cols,
    rows,
    floors: spec.floors.map((cell) => ({ ...cell, x: cell.x + dx, y: cell.y + dy })),
    wallEdges: spec.wallEdges.map((wall) => ({
      ...wall,
      x: wall.x + dx,
      y: wall.y + dy,
    })),
    doors: spec.doors.map((door) => ({ x: door.x + dx, y: door.y + dy, edge: door.edge })),
    items: spec.items.map((item) => ({
      ...item,
      origin: { x: item.origin.x + dx, y: item.origin.y + dy },
    })),
    ...optionalFreeformMeta(spec, {
      regions: spec.regions?.map((region) => ({
        ...region,
        rect: shiftRect(region.rect, dx, dy),
      })),
      wallLooks: spec.wallLooks?.map((look) => ({
        ...look,
        x: look.x + dx,
        y: look.y + dy,
      })),
    }),
  };
}

function findLargestOutdoorWalkableSeed(map: TownMap): TileCoord | null {
  const visited = new Set<string>();
  let bestSeed: TileCoord | null = null;
  let bestSize = 0;

  for (let y = 0; y < map.rows; y += 1) {
    const row = map.floors[y];
    if (row === undefined) {
      continue;
    }
    for (let x = 0; x < map.cols; x += 1) {
      const floor = row[x];
      if (floor === undefined || isIndoorFloorKind(floor)) {
        continue;
      }
      const start: TileCoord = { x, y };
      const startKey = tileKey(start);
      if (visited.has(startKey) || !map.walkableTileKeys.has(startKey)) {
        continue;
      }
      visited.add(startKey);
      const queue: TileCoord[] = [start];
      let head = 0;
      while (head < queue.length) {
        const cur = queue[head];
        head += 1;
        if (cur === undefined) {
          continue;
        }
        for (const nb of getWalkableNeighbors(map, cur)) {
          const nbFloor = map.floors[nb.y]?.[nb.x];
          if (nbFloor === undefined || isIndoorFloorKind(nbFloor)) {
            continue;
          }
          const nbKey = tileKey(nb);
          if (!visited.has(nbKey)) {
            visited.add(nbKey);
            queue.push(nb);
          }
        }
      }
      if (queue.length > bestSize) {
        bestSize = queue.length;
        bestSeed = start;
      }
    }
  }

  return bestSeed;
}

interface FreeformConnectivityData {
  readonly targets: readonly ConnectivityTarget[];
  readonly indoorComponents: readonly {
    readonly seed: TileCoord;
    readonly tileKeys: ReadonlySet<string>;
    readonly target: ConnectivityTarget;
  }[];
}

function collectFreeformConnectivityData(
  validated: FreeformTownSpec,
  map: TownMap,
): FreeformConnectivityData {
  const targets: ConnectivityTarget[] = [];
  const regionByTile = new Map<string, LabeledRegionSpec>();
  for (const region of validated.regions ?? []) {
    for (const tile of rectTiles(region.rect)) {
      regionByTile.set(tileKey(tile), region);
    }
  }

  for (const slot of map.slots) {
    targets.push({
      label: `Slot "${slot.id}"`,
      tile: slot.tile,
      detail: unreachableRegionDetail(regionByTile.get(tileKey(slot.tile))),
    });
  }

  for (const door of validated.doors) {
    const inner: TileCoord = { x: door.x, y: door.y };
    const outer = neighborTile(inner, door.edge);
    const region = regionByTile.get(tileKey(inner)) ?? regionByTile.get(tileKey(outer));
    targets.push({
      label: `Doorway (${door.x},${door.y}) ${door.edge}`,
      tile: inner,
      detail: unreachableRegionDetail(region),
    });
    targets.push({
      label: `Doorway exterior (${outer.x},${outer.y})`,
      tile: outer,
      detail: unreachableRegionDetail(region),
    });
  }

  const outdoorSeed = findLargestOutdoorWalkableSeed(map);
  if (outdoorSeed !== null) {
    targets.push({
      label: `Outdoor grounds at (${outdoorSeed.x},${outdoorSeed.y})`,
      tile: outdoorSeed,
      detail: { code: "unreachable" },
    });
  }

  // Ensure every walkable indoor floor component is also represented (catches sealed slot-less rooms).
  const indoorComponents: {
    readonly seed: TileCoord;
    readonly tileKeys: ReadonlySet<string>;
    readonly target: ConnectivityTarget;
  }[] = [];
  const visitedIndoor = new Set<string>();
  const indoorTiles = validated.floors.filter(
    (cell) => isIndoorFloorKind(cell.kind) && map.walkableTileKeys.has(tileKey(cell)),
  );
  const indoorKeySet = new Set(indoorTiles.map(tileKey));
  for (const seed of indoorTiles) {
    const seedKey = tileKey(seed);
    if (visitedIndoor.has(seedKey)) {
      continue;
    }
    visitedIndoor.add(seedKey);
    const componentKeys = new Set<string>([seedKey]);
    const queue: TileCoord[] = [{ x: seed.x, y: seed.y }];
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head];
      head += 1;
      if (cur === undefined) {
        continue;
      }
      for (const nb of getWalkableNeighbors(map, cur)) {
        const nbKey = tileKey(nb);
        if (indoorKeySet.has(nbKey) && !visitedIndoor.has(nbKey)) {
          visitedIndoor.add(nbKey);
          componentKeys.add(nbKey);
          queue.push(nb);
        }
      }
    }
    const target: ConnectivityTarget = {
      label: `Indoor space at (${seed.x},${seed.y})`,
      tile: { x: seed.x, y: seed.y },
      detail: unreachableRegionDetail(regionByTile.get(seedKey)),
    };
    targets.push(target);
    indoorComponents.push({
      seed: { x: seed.x, y: seed.y },
      tileKeys: componentKeys,
      target,
    });
  }

  return { targets, indoorComponents };
}

function assertFreeformSingleWalkableComponent(
  validated: FreeformTownSpec,
  map: TownMap,
): void {
  const { targets } = collectFreeformConnectivityData(validated, map);
  assertTargetsConnected(map, targets);
}

/** Result of validating an interactive indoor-floor paint edit in the map editor. */
interface FreeformFloorPaintValidation {
  readonly spec: FreeformTownSpec;
  /** True when the town stayed connected except for a brand-new doorless indoor space that needs a door before saving. */
  readonly needsDoor: boolean;
}

/**
 * Validates painting an indoor floor tile at `paintedTile` in the map editor:
 * - Always enforces structural validity, no-shrink, and that no existing slots, doors,
 *   outdoor grounds, or pre-existing rooms lose connectivity.
 * - Allows starting or growing a brand-new standalone indoor space on grass in the draft
 *   (marking `needsDoor: true`) so the user can place a door before Save commits.
 */
export function validateFreeformFloorPaintCandidate(
  candidate: FreeformTownSpec,
  previous: FreeformTownSpec,
  baseline: Pick<FreeformTownSpec, "cols" | "rows">,
  paintedTile: TileCoord,
): FreeformFloorPaintValidation {
  const validated = validateFreeformTownSpec(candidate);
  assertTownDimensionsNotShrunk(validated, baseline);
  const compiled = compileFreeformTownSpec(validated);
  const { targets, indoorComponents } = collectFreeformConnectivityData(validated, compiled);

  try {
    assertTargetsConnected(compiled, targets);
    return { spec: validated, needsDoor: false };
  } catch (error) {
    if (!(error instanceof TownSpecValidationError) || error.code !== "unreachable") {
      throw error;
    }
    // If painting this tile pruned an existing door, it sealed an existing room — reject immediately.
    if (validated.doors.length < previous.doors.length) {
      throw error;
    }
    const paintedKey = tileKey(paintedTile);
    const paintedComponent = indoorComponents.find((comp) => comp.tileKeys.has(paintedKey));
    if (paintedComponent === undefined) {
      throw error;
    }
    // Brand-new standalone doorless component must contain no slots and no doors; all other targets must stay connected.
    const remainingTargets = targets.filter((target) => target !== paintedComponent.target);
    assertTargetsConnected(compiled, remainingTargets);
    return { spec: validated, needsDoor: true };
  }
}

/** Optional context for validating an edited Schema 4 `FreeformTownSpec`. */
interface ValidateEditedFreeformTownContext {
  readonly previous?: Pick<FreeformTownSpec, "cols" | "rows">;
}

/**
 * Validates an edited Schema 4 `FreeformTownSpec` against structural, floor, item,
 * assignment, no-shrink, and single-walkable-component invariants.
 */
export function validateEditedFreeformTownSpec(
  spec: unknown,
  context?: ValidateEditedFreeformTownContext,
): FreeformTownSpec {
  const validated = validateFreeformTownSpec(spec);
  if (context?.previous !== undefined) {
    assertTownDimensionsNotShrunk(validated, context.previous);
  }
  const compiled = compileFreeformTownSpec(validated);
  assertFreeformSingleWalkableComponent(validated, compiled);
  return validated;
}

const DEFAULT_EDIT_ERROR_MESSAGE = "Can't make that change here";

function formatNamedLabelPhrase(label: string): string {
  const trimmed = label.trim();
  return /^the\s/i.test(trimmed) ? trimmed : `the ${trimmed}`;
}

function formatRoomPhrase(roomType: RoomTypeId | undefined, roomLabel?: string): string {
  const trimmed = roomLabel?.trim();
  if (roomType === undefined) {
    return trimmed !== undefined && trimmed.length > 0
      ? formatNamedLabelPhrase(trimmed)
      : "an existing building";
  }
  const label =
    trimmed !== undefined && trimmed.length > 0 ? trimmed : ROOM_CATALOG[roomType].defaultLabel;
  if (roomType === "home") {
    return trimmed !== undefined && trimmed.length > 0 ? label : "a Home";
  }
  return formatNamedLabelPhrase(label);
}

const OUTDOOR_DECOR_PHRASE_BY_KIND: ReadonlyMap<OutdoorDecorKind, string> = new Map(
  OUTDOOR_DECOR_KINDS.map((entry) => [entry.kind, `a ${entry.label.toLowerCase()}`]),
);

function formatOutdoorDecorPhrase(kind: OutdoorDecorKind): string {
  const phrase = OUTDOOR_DECOR_PHRASE_BY_KIND.get(kind);
  if (phrase === undefined) {
    throw new Error(`Unhandled outdoor decor kind: ${String(kind)}`);
  }
  return phrase;
}

/**
 * Turns a town validation or edit error into a short, user-facing reason using
 * catalog / placed-room labels. Unknown failures fall back to `fallback`, never
 * exposing internal room ids, item ids, coordinates, or raw error details.
 */
export function formatTownValidationError(
  error: unknown,
  fallback: string = DEFAULT_EDIT_ERROR_MESSAGE,
): string {
  if (!(error instanceof TownSpecValidationError) || error.detail === undefined) {
    return fallback;
  }

  const { detail } = error;
  switch (detail.code) {
    case "room-overlap":
      return `Overlaps ${formatRoomPhrase(detail.existingRoomType, detail.existingRoomLabel)}`;
    case "out-of-bounds":
      return "Outside the map — expand the map first";
    case "map-shrink":
      return "The map can't shrink";
    case "unreachable":
      return detail.roomType !== undefined ||
        (detail.roomLabel !== undefined && detail.roomLabel.trim().length > 0)
        ? `Would leave a bot unable to reach ${formatRoomPhrase(detail.roomType, detail.roomLabel)}`
        : "Would leave a bot unable to reach part of the town";
    case "blocked-by-decor":
      return `Overlaps ${formatOutdoorDecorPhrase(detail.decorKind)}`;
    case "blocked-by-furniture":
      return detail.roomType !== undefined
        ? `Would leave a bot unable to reach ${formatRoomPhrase(detail.roomType, detail.roomLabel)}`
        : "Overlaps existing furniture";
    case "blocked-by-slot":
      return "Overlaps a seat";
    case "decor-in-room":
      return `Can't place ${formatOutdoorDecorPhrase(detail.decorKind)} inside ${formatRoomPhrase(detail.roomType, detail.roomLabel)}`;
    case "decor-on-path":
      return `Can't place ${formatOutdoorDecorPhrase(detail.decorKind)} on a path`;
    case "disconnected-building-group":
      return "Connected rooms must stay touching";
    case "duplicate-home-assignment":
      return "That bot is already assigned to another home";
    case "room-limit-exceeded":
      return detail.maxCount === 1
        ? `Only one ${ROOM_CATALOG[detail.roomType].defaultLabel} is allowed per town`
        : `At most ${detail.maxCount} ${ROOM_CATALOG[detail.roomType].defaultLabel} rooms are allowed per town`;
    case "map-too-large":
      return `The map can't be bigger than ${MAX_TOWN_SIDE}×${MAX_TOWN_SIDE}`;
    case "disconnected-door":
      if (detail.reason === "off-map") {
        return "A door can't open off the map";
      }
      if (detail.reason === "blocked") {
        return "A door needs clear walkable space on both sides";
      }
      return "A door must sit on a wall with walkable space on both sides";
    case "invalid-partition":
      return detail.reason === "exterior-shell"
        ? "That edge is already an exterior wall — use Door to open it"
        : "Interior partitions must sit between indoor tiles";
    case "item-overlap":
      return "Overlaps an existing item";
    case "invalid-item-floor":
      if (
        isOutdoorDecorKind(detail.itemKind) &&
        FLOOR_CATALOG[detail.floorKind].category !== "outdoor"
      ) {
        return `Can't place ${formatOutdoorDecorPhrase(detail.itemKind)} indoors`;
      }
      return "That item can't sit on this floor";
    case "item-straddles-wall":
      return "That item can't straddle a wall";
    case "duplicate-item-assignment":
      return "That bot is already assigned to another station of that role";
    case "item-limit-exceeded": {
      const label = ITEM_CATALOG[detail.itemKind].label;
      return detail.maxCount === 1
        ? `Only one ${label} is allowed per town`
        : `At most ${detail.maxCount} ${label} items are allowed per town`;
    }
    case "item-not-assignable":
      return `${ITEM_CATALOG[detail.itemKind].label} can't be assigned to a bot`;
    case "no-wall-on-edge":
      return "There's no wall on that edge";
    default: {
      const unreachable: never = detail;
      throw new Error(`Unhandled validation detail: ${String(unreachable)}`);
    }
  }
}
