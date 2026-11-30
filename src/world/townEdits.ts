import { tileKey, type TileCoord } from "./grid.ts";
import { ROOM_CATALOG, isRoomTypeId, type RoomTypeId, type TileRect } from "./rooms.ts";
import { getWalkableNeighbors } from "./route.ts";
import {
  DEFAULT_TOWN_SPEC,
  MAX_TOWN_SIDE,
  OUTDOOR_DECOR_KINDS,
  TownSpecValidationError,
  areRectsOrthogonallyAdjacent,
  assertRoomTypeCountWithinLimit,
  compileTownSpec,
  createHomePlot,
  furnitureFootprintTiles,
  isOutdoorDecorKind,
  partitionAdjacentRoomComponents,
  rectTiles,
  resolveDoorEdgeTiles,
  roomRect,
  validateTownSpec,
  type OutdoorDecorItem,
  type OutdoorDecorKind,
  type PlacedHomeRoom,
  type PlacedRoom,
  type PlacedStandardRoom,
  type TownSpec,
  type TownSpecValidationDetail,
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
  readonly previous: TownSpec;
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

function resolveExpandDeltas(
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
  const cols = spec.cols + addCols;
  const rows = spec.rows + addRows;
  if (cols > MAX_TOWN_SIDE || rows > MAX_TOWN_SIDE) {
    throw new TownSpecValidationError(
      `Expanding ${direction} by ${amount} would exceed the ${MAX_TOWN_SIDE}x${MAX_TOWN_SIDE} map limit (${cols}x${rows})`,
      { code: "map-too-large" },
    );
  }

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

/** Purely returns the fixed 24x24 default town layout (including its default size). */
export function resetTownSpec(): TownSpec {
  return DEFAULT_TOWN_SPEC();
}

function assertHomePlotReservesClear(validated: TownSpec): void {
  const reserveOwnerByTile = new Map<string, string>();
  for (const room of validated.rooms) {
    if (room.type !== "home") {
      continue;
    }
    for (const tile of rectTiles(room.plot.maxHouseRect)) {
      reserveOwnerByTile.set(tileKey(tile), room.id);
    }
  }

  for (const room of validated.rooms) {
    for (const tile of rectTiles(roomRect(room))) {
      const owner = reserveOwnerByTile.get(tileKey(tile));
      if (owner !== undefined && owner !== room.id) {
        throw new TownSpecValidationError(
          `Room "${room.id}" overlaps home "${owner}" 7x7 plot reserve at (${tile.x},${tile.y})`,
          { code: "home-plot-reserve" },
        );
      }
    }
  }

  for (const tile of validated.pathTiles) {
    const owner = reserveOwnerByTile.get(tileKey(tile));
    if (owner !== undefined) {
      throw new TownSpecValidationError(
        `Path tile (${tile.x},${tile.y}) overlaps home "${owner}" 7x7 plot reserve`,
        { code: "home-plot-reserve" },
      );
    }
  }

  for (const decor of validated.outdoorDecor) {
    for (const tile of furnitureFootprintTiles(decor)) {
      const owner = reserveOwnerByTile.get(tileKey(tile));
      if (owner !== undefined) {
        throw new TownSpecValidationError(
          `Outdoor decor "${decor.id}" overlaps home "${owner}" 7x7 plot reserve at (${tile.x},${tile.y})`,
          { code: "home-plot-reserve" },
        );
      }
    }
  }
}

interface ConnectivityTarget {
  readonly label: string;
  readonly tile: TileCoord;
  readonly room: PlacedRoom | undefined;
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
      room: roomByTile.get(tileKey(slot.tile)),
    });
  }
  for (const tile of map.campus.doorwayTiles) {
    targets.push({
      label: "Campus doorway",
      tile,
      room: roomByTile.get(tileKey(tile)),
    });
  }
  for (const room of validated.rooms) {
    const def = ROOM_CATALOG[room.type];
    const rect = roomRect(room);
    for (const door of def.doorEdges) {
      const { inner } = resolveDoorEdgeTiles(rect, door);
      targets.push({ label: `Doorway of room "${room.id}"`, tile: inner, room });
    }
  }

  for (const target of targets) {
    if (!map.walkableTileKeys.has(tileKey(target.tile))) {
      throw new TownSpecValidationError(
        `${target.label} at (${target.tile.x},${target.tile.y}) is not walkable`,
        unreachableDetail(target.room),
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
        unreachableDetail(target.room),
      );
    }
  }
}

function assertTownInvariants(validated: TownSpec): void {
  assertHomePlotReservesClear(validated);
  assertSingleWalkableComponent(validated);
}

/**
 * Validates an edited `TownSpec` against all map-editor safety invariants:
 * structural `validateTownSpec`, no dimension shrink relative to `previous`,
 * clear 7x7 home plot reserves, clean `compileTownSpec`, one walkable component
 * containing every remaining slot and doorway, and valid outdoor decor terrain.
 */
export function validateEditedTownSpec(
  spec: unknown,
  context: ValidateEditedTownContext,
): TownSpec {
  const { previous } = context;

  const validated = validateTownSpec(spec);

  if (validated.cols < previous.cols) {
    throw new TownSpecValidationError(
      `Town cols (${validated.cols}) cannot shrink below previous cols (${previous.cols})`,
      { code: "map-shrink" },
    );
  }
  if (validated.rows < previous.rows) {
    throw new TownSpecValidationError(
      `Town rows (${validated.rows}) cannot shrink below previous rows (${previous.rows})`,
      { code: "map-shrink" },
    );
  }

  assertTownInvariants(validated);

  return validated;
}

/**
 * Builds and validates the explicit reset-to-default `TownSpec` (at default 24x24 size),
 * running structural, home-reserve, walkability, and outdoor decor checks without the no-shrink guard.
 */
export function validateResetTownSpec(): TownSpec {
  const validated = validateTownSpec(resetTownSpec());
  assertTownInvariants(validated);
  return validated;
}

const DEFAULT_EDIT_ERROR_MESSAGE = "Can't make that change here";

function formatRoomPhrase(roomType: RoomTypeId, roomLabel?: string): string {
  const trimmed = roomLabel?.trim();
  const label =
    trimmed !== undefined && trimmed.length > 0 ? trimmed : ROOM_CATALOG[roomType].defaultLabel;
  if (roomType === "home") {
    return trimmed !== undefined && trimmed.length > 0 ? label : "a Home";
  }
  return /^the\s/i.test(label) ? label : `the ${label}`;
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
 * exposing internal room ids, coordinates, or raw error details.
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
    case "home-plot-reserve":
      return "Keeps a home's yard free (reserved for growing houses)";
    case "map-shrink":
      return "The map can't shrink";
    case "unreachable":
      return detail.roomType !== undefined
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
    default: {
      const unreachable: never = detail;
      throw new Error(`Unhandled validation detail: ${String(unreachable)}`);
    }
  }
}
