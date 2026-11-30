import type { TileCoord } from "./grid.ts";
import type {
  BuildingDef,
  CardinalDirection,
  CutawayWallEdge,
  FloorKind,
  FurnitureItem,
  RoomTypeId,
  TileRect,
  TownMap,
  TownSlot,
} from "./rooms.ts";
import {
  DEFAULT_TOWN_SPEC,
  compileTownSpec,
  furnitureFootprintTiles,
  isTileInRect,
  rectTiles,
} from "./townSpec.ts";

export type {
  BuildingDef,
  CardinalDirection,
  CutawayWallEdge,
  FloorKind,
  FurnitureItem,
  TownMap,
  TownSlot,
};
export { furnitureFootprintTiles, isTileInRect, rectTiles };

/** Height of cut-away building back walls in pixels at unit world scale (64 px tile width). */
export const CUTAWAY_WALL_HEIGHT = 56;

/** Returns true if `tile` lies inside the connected office campus (office, corridor, or Review Desk wing). */
export function isCampusTile(map: TownMap, tile: TileCoord): boolean {
  const { officeRect, corridorRect, reviewWingRect } = map.campus;
  return (
    isTileInRect(tile, officeRect) ||
    isTileInRect(tile, corridorRect) ||
    isTileInRect(tile, reviewWingRect)
  );
}

/** Returns all compiled room rectangles matching `type` in `map.rooms`. */
export function roomRectsOfType(map: TownMap, type: RoomTypeId): readonly TileRect[] {
  return map.rooms.filter((room) => room.type === type).map((room) => room.rect);
}

/** Looks up the floor kind at `(x, y)` or `null` if out of bounds. */
export function floorAt(map: TownMap, tile: TileCoord): FloorKind | null {
  return map.floors[tile.y]?.[tile.x] ?? null;
}

/** Builds a pure town map by compiling the fixed 24x24 `DEFAULT_TOWN_SPEC()`. */
export function createTownMap(): TownMap {
  return compileTownSpec(DEFAULT_TOWN_SPEC());
}

export const DEFAULT_TOWN_MAP: TownMap = createTownMap();
