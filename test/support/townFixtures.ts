import { tileKey, type TileCoord } from "../../src/world/grid.ts";
import { createWorldLayoutFromTownMap } from "../../src/world/placement.ts";
import type { TownMap } from "../../src/world/rooms.ts";
import {
  compileTownSpec,
  createHomePlot,
  type PlacedHomeRoom,
  type PlacedRoom,
  type TownSpec,
} from "../../src/world/townSpec.ts";

const FULL_TOWN_COLS = 29;
const CIVIC_CORE_END_Y = 18;
const SECOND_CIVIC_ROW_Y = 20;
const SECOND_CIVIC_AVENUE_Y = 25;
const RESIDENTIAL_START_Y = 26;
const PLOTS_PER_ROW = 3;
const PLOT_ROW_STRIDE = 10;
const PLOT_COL_X: readonly number[] = [1, 11, 21];
const RESIDENTIAL_NS_PATH_COLS: readonly number[] = [9, 19];
const PLOT_ROW_TOP_MARGIN = 1;
const PLOT_ROW_STREET_HEIGHT = 1;
const ONE_BY_ONE = { width: 1, height: 1 } as const;

const PARK_TREE_TILES: readonly TileCoord[] = [
  { x: 17, y: 1 },
  { x: 19, y: 1 },
  { x: 17, y: 2 },
  { x: 17, y: 3 },
  { x: 27, y: 3 },
  { x: 17, y: 6 },
  { x: 27, y: 6 },
  { x: 17, y: 8 },
  { x: 21, y: 8 },
  { x: 27, y: 7 },
];

const PARK_LAMP_POST_TILES: readonly TileCoord[] = [
  { x: 20, y: 2 },
  { x: 24, y: 7 },
  { x: 17, y: 7 },
  { x: 20, y: 8 },
];

const PARK_FLOWER_BED_TILES: readonly TileCoord[] = [
  { x: 18, y: 1 },
  { x: 20, y: 1 },
  { x: 20, y: 3 },
  { x: 21, y: 7 },
];

const STREET_TREE_TILES: readonly TileCoord[] = [
  { x: 0, y: 8 },
  { x: 12, y: 8 },
  { x: 0, y: 11 },
  { x: 13, y: 11 },
  { x: 17, y: 11 },
  { x: 23, y: 11 },
  { x: 0, y: 17 },
  { x: 13, y: 17 },
  { x: 17, y: 17 },
  { x: 23, y: 17 },
];

function appendDecor(
  decor: TownSpec["outdoorDecor"][number][],
  tiles: readonly TileCoord[],
  idPrefix: string,
  kind: TownSpec["outdoorDecor"][number]["kind"],
): void {
  tiles.forEach((origin, index) => {
    decor.push({
      id: `${idPrefix}-${index + 1}`,
      kind,
      origin,
      footprint: ONE_BY_ONE,
      facing: "south",
    });
  });
}

/**
 * Test-only fixture builder for a multi-room town containing every catalog room type
 * (office campus, meeting room, review desk, post office, café, library, clock tower, gym, park)
 * plus an exact number of uniform residential home plots.
 */
export function buildFullCatalogTownSpec(homeCount = 8): TownSpec {
  const effectiveCount = Math.max(0, Math.floor(homeCount));
  const rowCount = effectiveCount > 0 ? Math.ceil(effectiveCount / PLOTS_PER_ROW) : 0;
  const homeRooms: PlacedHomeRoom[] = [];

  for (let index = 0; index < effectiveCount; index += 1) {
    const row = Math.floor(index / PLOTS_PER_ROW);
    const col = index % PLOTS_PER_ROW;
    const x = PLOT_COL_X[col] ?? 1;
    const y = RESIDENTIAL_START_Y + row * PLOT_ROW_STRIDE + PLOT_ROW_TOP_MARGIN;
    homeRooms.push({
      id: `home-${index + 1}`,
      type: "home",
      x,
      y,
      label: `Home ${index + 1}`,
      stage: 1,
      plot: createHomePlot(x, y, row, col),
    });
  }

  const rows =
    rowCount > 0
      ? RESIDENTIAL_START_Y + rowCount * PLOT_ROW_STRIDE - PLOT_ROW_STREET_HEIGHT
      : RESIDENTIAL_START_Y;

  const seenPaths = new Set<string>();
  const pathTiles: TileCoord[] = [];
  const pushPath = (x: number, y: number): void => {
    const tile: TileCoord = { x, y };
    const key = tileKey(tile);
    if (!seenPaths.has(key)) {
      seenPaths.add(key);
      pathTiles.push(tile);
    }
  };

  for (let y = 0; y < CIVIC_CORE_END_Y; y += 1) {
    pushPath(15, y);
  }
  for (const y of [9, 10]) {
    for (let x = 0; x < FULL_TOWN_COLS; x += 1) {
      if (x !== 6) {
        pushPath(x, y);
      }
    }
  }
  for (let x = 0; x < FULL_TOWN_COLS; x += 1) {
    pushPath(x, CIVIC_CORE_END_Y);
    pushPath(x, SECOND_CIVIC_AVENUE_Y);
  }
  for (let y = CIVIC_CORE_END_Y + 1; y < rows; y += 1) {
    for (const col of RESIDENTIAL_NS_PATH_COLS) {
      pushPath(col, y);
    }
  }
  for (let rowIndex = 1; rowIndex < rowCount; rowIndex += 1) {
    const streetY = RESIDENTIAL_START_Y + rowIndex * PLOT_ROW_STRIDE - PLOT_ROW_STREET_HEIGHT;
    for (let x = 0; x < FULL_TOWN_COLS; x += 1) {
      pushPath(x, streetY);
    }
  }

  const outdoorDecor: TownSpec["outdoorDecor"][number][] = [];
  appendDecor(outdoorDecor, PARK_TREE_TILES, "park-tree", "tree");
  appendDecor(outdoorDecor, PARK_LAMP_POST_TILES, "park-lamp", "lamp-post");
  appendDecor(outdoorDecor, PARK_FLOWER_BED_TILES, "park-flowers", "flower-bed");
  appendDecor(outdoorDecor, STREET_TREE_TILES, "street-tree", "tree");

  const rooms: readonly PlacedRoom[] = [
    { id: "office-desks", type: "office-desks", x: 1, y: 1, label: "Office", buildingGroup: "office" },
    { id: "office-meeting", type: "meeting-room", x: 10, y: 1, label: "Meeting", buildingGroup: "office" },
    { id: "corridor", type: "corridor", x: 6, y: 8 },
    { id: "park", type: "park", x: 17, y: 1, label: "Park" },
    ...homeRooms,
    { id: "post-office", type: "post-office", x: 18, y: 12, label: "Post Office" },
    { id: "cafe", type: "cafe", x: 24, y: 12, label: "Café" },
    { id: "review-desk", type: "review-desk", x: 7, y: 12, label: "Review Desk" },
    { id: "library", type: "library", x: 1, y: SECOND_CIVIC_ROW_Y, label: "Library" },
    { id: "clock-tower", type: "clock-tower", x: 11, y: SECOND_CIVIC_ROW_Y, label: "Clock Tower" },
    { id: "gym", type: "gym", x: 21, y: SECOND_CIVIC_ROW_Y, label: "Gym" },
  ];

  return {
    cols: FULL_TOWN_COLS,
    rows,
    rooms,
    pathTiles,
    outdoorDecor,
  };
}

/** Returns a copy of `spec` with home rooms assigned to `botIds` in room order. */
export function withAssignedHomes(spec: TownSpec, botIds: readonly string[]): TownSpec {
  let cursor = 0;
  return {
    ...spec,
    rooms: spec.rooms.map((room) => {
      if (room.type !== "home") {
        return room;
      }
      const assignedBotId = botIds[cursor];
      cursor += 1;
      return assignedBotId !== undefined ? { ...room, assignedBotId } : room;
    }),
  };
}

/** Compiles a full-catalog test `TownMap` with the requested exact number of homes. */
export function buildFullCatalogTownMap(homeCount = 8): TownMap {
  return compileTownSpec(buildFullCatalogTownSpec(homeCount));
}

/** Builds a full-catalog test `WorldLayout` with the requested exact number of homes. */
export function buildFullCatalogWorldLayout(homeCount = 8): ReturnType<typeof createWorldLayoutFromTownMap> {
  return createWorldLayoutFromTownMap(buildFullCatalogTownMap(homeCount));
}

export const FULL_CATALOG_TOWN_MAP: TownMap = buildFullCatalogTownMap(8);
export const FULL_CATALOG_WORLD_LAYOUT: ReturnType<typeof createWorldLayoutFromTownMap> =
  createWorldLayoutFromTownMap(FULL_CATALOG_TOWN_MAP);
