import type { TileCoord } from "./grid.ts";
import type {
  BuildingDef,
  CardinalDirection,
  CompiledRegionDef,
  CutawayWallEdge,
  FloorKind,
  FurnitureItem,
  RoomTypeId,
  TileRect,
  TownMap,
  TownSlot,
} from "./rooms.ts";
import {
  DEFAULT_FREEFORM_TOWN_SPEC,
  compileFreeformTownSpec,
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

/** Returns all labeled regions on `map` (falling back to `map.rooms` when `regions` is absent). */
export function townMapRegions(map: TownMap): readonly CompiledRegionDef[] {
  if (map.regions !== undefined) {
    return map.regions;
  }
  return map.rooms.map((room) => ({
    id: room.id,
    label: room.label,
    rect: room.rect,
    roomType: room.type,
  }));
}

/** Returns all compiled region rectangles matching `type`. */
export function roomRectsOfType(map: TownMap, type: RoomTypeId): readonly TileRect[] {
  return townMapRegions(map)
    .filter((region) => region.roomType === type)
    .map((region) => region.rect);
}

/** Looks up the floor kind at `(x, y)` or `null` if out of bounds. */
export function floorAt(map: TownMap, tile: TileCoord): FloorKind | null {
  return map.floors[tile.y]?.[tile.x] ?? null;
}

/** Builds a pure town map by compiling the fixed 24x24 Schema 4 `DEFAULT_FREEFORM_TOWN_SPEC()`. */
export function createTownMap(): TownMap {
  return compileFreeformTownSpec(DEFAULT_FREEFORM_TOWN_SPEC());
}

export const DEFAULT_TOWN_MAP: TownMap = createTownMap();
