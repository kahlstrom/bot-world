import { describe, expect, it } from "vitest";
import { FULL_CATALOG_TOWN_MAP } from "../../test/support/townFixtures.ts";
import { tileKey, type TileCoord } from "./grid.ts";
import { findTileRoute } from "./route.ts";
import {
  DEFAULT_TOWN_MAP,
  createTownMap,
  floorAt,
  furnitureFootprintTiles,
  isCampusTile,
  isTileInRect,
  rectTiles,
  roomRectsOfType,
  type CardinalDirection,
} from "./townMap.ts";

const DIRECTION_DELTAS: Readonly<Record<CardinalDirection, TileCoord>> = {
  north: { x: 0, y: -1 },
  south: { x: 0, y: 1 },
  east: { x: 1, y: 0 },
  west: { x: -1, y: 0 },
};

const EXPECTED_DEFAULT_FLOOR_ASCII: readonly string[] = [
  "..........=.............",
  ".ooooooooo=......==.....",
  ".ooooooooo=......==.....",
  ".ooooooooo=.....pppp....",
  ".ooooooooo======pppp===.",
  ".ooooooooo======pppp===.",
  ".ooooooooo=.....pppp....",
  ".ooooooooo=......==.....",
  "......=...=......==.....",
  "========================",
  "......=...=.........=...",
  ".ccccc=...=.kwwww...=...",
  ".ccccc=...=.kwwww...=...",
  ".ccccc=...=.kwwww...=...",
  ".ccccc=...=.wwwww...=...",
  ".ccccc=...=.wwwww...=...",
  "..........=.........=...",
  "..........=.........=...",
  "..........=.........=...",
  "..........===========...",
  "..........=.............",
  "..........=.............",
  "..........=.............",
  "..........=.............",
];

describe("DEFAULT_TOWN_MAP", () => {
  it("builds the fixed 24x24 square default with office, park, café, one unassigned home plot, connecting paths off the 7x7 reserve, and default park/street outdoor decor", () => {
    expect(DEFAULT_TOWN_MAP.cols).toBe(24);
    expect(DEFAULT_TOWN_MAP.rows).toBe(24);
    expect(DEFAULT_TOWN_MAP.floorAscii).toEqual(EXPECTED_DEFAULT_FLOOR_ASCII);
    expect(createTownMap().floorAscii).toEqual(EXPECTED_DEFAULT_FLOOR_ASCII);
    expect(DEFAULT_TOWN_MAP.floors).toHaveLength(24);
    for (const row of DEFAULT_TOWN_MAP.floors) {
      expect(row).toHaveLength(24);
    }

    expect(floorAt(DEFAULT_TOWN_MAP, { x: 0, y: 0 })).toBe("grass");
    expect(floorAt(DEFAULT_TOWN_MAP, { x: 10, y: 0 })).toBe("path");
    expect(floorAt(DEFAULT_TOWN_MAP, { x: 0, y: 9 })).toBe("path");
    expect(floorAt(DEFAULT_TOWN_MAP, { x: 23, y: 9 })).toBe("path");
    expect(floorAt(DEFAULT_TOWN_MAP, { x: 6, y: 8 })).toBe("path");
    expect(floorAt(DEFAULT_TOWN_MAP, { x: 1, y: 1 })).toBe("office-carpet");
    expect(floorAt(DEFAULT_TOWN_MAP, { x: 17, y: 4 })).toBe("plaza");
    expect(floorAt(DEFAULT_TOWN_MAP, { x: 1, y: 11 })).toBe("cafe-tile");
    expect(floorAt(DEFAULT_TOWN_MAP, { x: 12, y: 11 })).toBe("kitchen-tile");
    expect(floorAt(DEFAULT_TOWN_MAP, { x: 13, y: 11 })).toBe("house-wood");

    // 7x7 home reserve (x12..18, y11..17) has no path tiles; outer 8x8 yard is grass.
    const plot = DEFAULT_TOWN_MAP.homePlots[0];
    expect(plot).toBeDefined();
    if (plot !== undefined) {
      for (const tile of rectTiles(plot.maxHouseRect)) {
        expect(floorAt(DEFAULT_TOWN_MAP, tile)).not.toBe("path");
      }
      expect(
        floorAt(DEFAULT_TOWN_MAP, { x: plot.plotRect.x + 7, y: plot.plotRect.y + 7 }),
      ).toBe("grass");
    }

    // Default outdoor decor: 10 park trees, 4 park flower-beds, 10 street trees, and no lamp-posts.
    const defaultDecor = DEFAULT_TOWN_MAP.furniture.filter(
      (item) => item.kind === "tree" || item.kind === "lamp-post" || item.kind === "flower-bed",
    );
    expect(defaultDecor).toHaveLength(24);
    expect(defaultDecor.filter((item) => item.kind === "tree")).toHaveLength(20);
    expect(defaultDecor.filter((item) => item.kind === "flower-bed")).toHaveLength(4);
    expect(defaultDecor.filter((item) => item.kind === "lamp-post")).toEqual([]);
    expect(defaultDecor.map((item) => item.id)).toEqual([
      "park-tree-1",
      "park-tree-2",
      "park-tree-3",
      "park-tree-4",
      "park-tree-5",
      "park-tree-6",
      "park-tree-7",
      "park-tree-8",
      "park-tree-9",
      "park-tree-10",
      "park-flowers-1",
      "park-flowers-2",
      "park-flowers-3",
      "park-flowers-4",
      "street-tree-1",
      "street-tree-2",
      "street-tree-3",
      "street-tree-4",
      "street-tree-5",
      "street-tree-6",
      "street-tree-7",
      "street-tree-8",
      "street-tree-9",
      "street-tree-10",
    ]);

    expect(floorAt(DEFAULT_TOWN_MAP, { x: -1, y: 0 })).toBeNull();
    expect(floorAt(DEFAULT_TOWN_MAP, { x: 24, y: 0 })).toBeNull();
    expect(floorAt(DEFAULT_TOWN_MAP, { x: 0, y: 24 })).toBeNull();
  });

  it("defines only the office, café, and one home building with its 8x8 plot / 7x7 reserve", () => {
    const office = DEFAULT_TOWN_MAP.buildings.find((b) => b.kind === "office");
    const houses = DEFAULT_TOWN_MAP.buildings.filter((b) => b.kind === "house");
    const cafe = DEFAULT_TOWN_MAP.buildings.find((b) => b.kind === "cafe");

    expect(DEFAULT_TOWN_MAP.buildings).toHaveLength(3);
    expect(office).toEqual({
      id: "office-desks",
      kind: "office",
      label: "Office",
      rect: { x: 1, y: 1, width: 9, height: 7 },
      wallEdges: ["north", "west"],
    });
    expect(cafe).toEqual({
      id: "cafe",
      kind: "cafe",
      label: "Café",
      rect: { x: 1, y: 11, width: 5, height: 5 },
      wallEdges: ["north", "west"],
    });
    expect(houses).toHaveLength(1);
    expect(houses[0]).toEqual({
      id: "home-1",
      kind: "house",
      label: "Home 1",
      rect: { x: 12, y: 11, width: 5, height: 5 },
      wallEdges: ["north", "west"],
    });
    expect(DEFAULT_TOWN_MAP.homePlots).toEqual([
      {
        id: "home-1",
        label: "Home 1",
        row: 0,
        col: 0,
        plotRect: { x: 12, y: 11, width: 8, height: 8 },
        maxHouseRect: { x: 12, y: 11, width: 7, height: 7 },
        houseRect: { x: 12, y: 11, width: 5, height: 5 },
      },
    ]);
    expect(roomRectsOfType(DEFAULT_TOWN_MAP, "park")).toEqual([
      { x: 12, y: 1, width: 11, height: 8 },
    ]);
  });

  it("exposes campus rects, doorway tiles, and isCampusTile on a full-campus map with unobstructed corridor and doorway tiles", () => {
    const { campus } = FULL_CATALOG_TOWN_MAP;
    expect(campus.officeRect).toEqual({ x: 1, y: 1, width: 13, height: 7 });
    expect(campus.corridorRect).toEqual({ x: 6, y: 8, width: 1, height: 9 });
    expect(campus.reviewWingRect).toEqual({ x: 7, y: 12, width: 5, height: 5 });
    expect(campus.doorwayTiles).toEqual([
      { x: 6, y: 8 },
      { x: 7, y: 15 },
    ]);

    const furnitureTileKeys = new Set(
      FULL_CATALOG_TOWN_MAP.furniture.flatMap(furnitureFootprintTiles).map(tileKey),
    );
    for (const tile of rectTiles(campus.corridorRect)) {
      expect(floorAt(FULL_CATALOG_TOWN_MAP, tile)).toBe("corridor-carpet");
      expect(isCampusTile(FULL_CATALOG_TOWN_MAP, tile)).toBe(true);
      expect(FULL_CATALOG_TOWN_MAP.walkableTileKeys.has(tileKey(tile))).toBe(true);
      expect(furnitureTileKeys.has(tileKey(tile))).toBe(false);
    }

    expect(isCampusTile(FULL_CATALOG_TOWN_MAP, { x: 6, y: 7 })).toBe(true);
    expect(furnitureTileKeys.has(tileKey({ x: 6, y: 7 }))).toBe(false);
    for (const doorway of campus.doorwayTiles) {
      expect(isCampusTile(FULL_CATALOG_TOWN_MAP, doorway)).toBe(true);
      expect(FULL_CATALOG_TOWN_MAP.walkableTileKeys.has(tileKey(doorway))).toBe(true);
      expect(furnitureTileKeys.has(tileKey(doorway))).toBe(false);
    }

    expect(isCampusTile(FULL_CATALOG_TOWN_MAP, { x: 1, y: 12 })).toBe(false);
    expect(isCampusTile(FULL_CATALOG_TOWN_MAP, { x: 5, y: 15 })).toBe(false);
    expect(isCampusTile(FULL_CATALOG_TOWN_MAP, { x: 5, y: 8 })).toBe(false);
    expect(isCampusTile(FULL_CATALOG_TOWN_MAP, { x: 7, y: 9 })).toBe(false);
    expect(isCampusTile(FULL_CATALOG_TOWN_MAP, { x: 15, y: 9 })).toBe(false);
    expect(isCampusTile(FULL_CATALOG_TOWN_MAP, { x: 18, y: 4 })).toBe(false);
    expect(isCampusTile(FULL_CATALOG_TOWN_MAP, { x: 18, y: 12 })).toBe(false);
    expect(isCampusTile(FULL_CATALOG_TOWN_MAP, { x: 24, y: 12 })).toBe(false);
    expect(isCampusTile(FULL_CATALOG_TOWN_MAP, { x: 1, y: 28 })).toBe(false);
    expect(isCampusTile(FULL_CATALOG_TOWN_MAP, { x: 7, y: 28 })).toBe(false);
  });

  it("defines 12 main-office desk seats on the default map (each with a desk one tile +x) and 4 meeting seats when a meeting room is placed", () => {
    const deskSeats = DEFAULT_TOWN_MAP.slots.filter((slot) => slot.kind === "desk-seat");
    const desks = DEFAULT_TOWN_MAP.furniture.filter((item) => item.kind === "desk");
    const deskOriginKeys = new Set(desks.map((desk) => tileKey(desk.origin)));

    const officeDeskRects = roomRectsOfType(DEFAULT_TOWN_MAP, "office-desks");
    expect(officeDeskRects).toHaveLength(1);
    expect(deskSeats).toHaveLength(12);
    expect(desks).toHaveLength(12);
    for (const seat of deskSeats) {
      expect(officeDeskRects.some((rect) => isTileInRect(seat.tile, rect))).toBe(true);
      expect(seat.facing).toBe("east");
      expect(DEFAULT_TOWN_MAP.walkableTileKeys.has(tileKey(seat.tile))).toBe(true);
      expect(deskOriginKeys.has(tileKey({ x: seat.tile.x + 1, y: seat.tile.y }))).toBe(true);
    }

    const meetingSeats = FULL_CATALOG_TOWN_MAP.slots.filter((slot) => slot.kind === "meeting-seat");
    expect(meetingSeats).toHaveLength(4);
    expect(new Set(meetingSeats.map((seat) => tileKey(seat.tile)))).toEqual(
      new Set(["10,4", "10,5", "11,3", "12,3"]),
    );

    const meetingTable = FULL_CATALOG_TOWN_MAP.furniture.find(
      (item) => item.kind === "meeting-table",
    );
    expect(meetingTable).toBeDefined();
    expect(meetingTable?.origin).toEqual({ x: 11, y: 4 });
    expect(meetingTable?.footprint).toEqual({ width: 2, height: 2 });
  });

  it("defines >=10 park bench seats on grass (not paths) and a 2x2 fountain on the plaza", () => {
    const parkRects = roomRectsOfType(DEFAULT_TOWN_MAP, "park");
    expect(parkRects).toHaveLength(1);
    const benchSeats = DEFAULT_TOWN_MAP.slots.filter((slot) => slot.kind === "bench-seat");
    expect(benchSeats.length).toBeGreaterThanOrEqual(10);
    for (const bench of benchSeats) {
      expect(parkRects.some((rect) => isTileInRect(bench.tile, rect))).toBe(true);
      expect(floorAt(DEFAULT_TOWN_MAP, bench.tile)).toBe("grass");
    }

    const fountain = DEFAULT_TOWN_MAP.furniture.find((item) => item.kind === "fountain");
    expect(fountain).toBeDefined();
    expect(fountain?.origin).toEqual({ x: 17, y: 4 });
    expect(fountain?.footprint).toEqual({ width: 2, height: 2 });
    if (fountain !== undefined) {
      const fountainTiles = furnitureFootprintTiles(fountain);
      expect(fountainTiles).toHaveLength(4);
      for (const tile of fountainTiles) {
        expect(floorAt(DEFAULT_TOWN_MAP, tile)).toBe("plaza");
      }
    }
  });

  it("defines 1 bedside for the default house, linked to its owning house with a bed at +x", () => {
    const houses = DEFAULT_TOWN_MAP.buildings.filter((b) => b.kind === "house");
    const houseById = new Map(houses.map((house) => [house.id, house]));
    const bedsides = DEFAULT_TOWN_MAP.slots.filter((slot) => slot.kind === "bedside");
    const bedTiles = new Set(
      DEFAULT_TOWN_MAP.furniture
        .filter((item) => item.kind === "bed")
        .flatMap(furnitureFootprintTiles)
        .map(tileKey),
    );

    expect(bedsides).toHaveLength(1);
    const countByHouse = new Map<string, number>();
    for (const bedside of bedsides) {
      const house = houseById.get(bedside.houseId);
      expect(house).toBeDefined();
      if (house !== undefined) {
        expect(isTileInRect(bedside.tile, house.rect)).toBe(true);
      }
      expect(bedTiles.has(tileKey({ x: bedside.tile.x + 1, y: bedside.tile.y }))).toBe(true);
      countByHouse.set(bedside.houseId, (countByHouse.get(bedside.houseId) ?? 0) + 1);
    }

    for (const house of houses) {
      expect(countByHouse.get(house.id)).toBe(1);
    }
  });

  it("has non-overlapping in-bounds furniture footprints, no slot under a footprint, and an exact walkable-tile set", () => {
    const furnitureTileOwner = new Map<string, string>();
    for (const item of DEFAULT_TOWN_MAP.furniture) {
      expect(item.footprint.width).toBeGreaterThanOrEqual(1);
      expect(item.footprint.height).toBeGreaterThanOrEqual(1);
      for (const tile of furnitureFootprintTiles(item)) {
        expect(tile.x).toBeGreaterThanOrEqual(0);
        expect(tile.x).toBeLessThan(DEFAULT_TOWN_MAP.cols);
        expect(tile.y).toBeGreaterThanOrEqual(0);
        expect(tile.y).toBeLessThan(DEFAULT_TOWN_MAP.rows);
        const key = tileKey(tile);
        expect(
          furnitureTileOwner.has(key),
          `Furniture "${item.id}" overlaps "${furnitureTileOwner.get(key) ?? ""}" at (${key})`,
        ).toBe(false);
        furnitureTileOwner.set(key, item.id);
      }
    }

    const slotTileOwner = new Map<string, string>();
    for (const slot of DEFAULT_TOWN_MAP.slots) {
      expect(slot.tile.x).toBeGreaterThanOrEqual(0);
      expect(slot.tile.x).toBeLessThan(DEFAULT_TOWN_MAP.cols);
      expect(slot.tile.y).toBeGreaterThanOrEqual(0);
      expect(slot.tile.y).toBeLessThan(DEFAULT_TOWN_MAP.rows);
      const key = tileKey(slot.tile);
      expect(
        furnitureTileOwner.has(key),
        `Slot "${slot.id}" sits under furniture "${furnitureTileOwner.get(key) ?? ""}" at (${key})`,
      ).toBe(false);
      expect(
        slotTileOwner.has(key),
        `Slot "${slot.id}" duplicates slot "${slotTileOwner.get(key) ?? ""}" at (${key})`,
      ).toBe(false);
      slotTileOwner.set(key, slot.id);
      expect(DEFAULT_TOWN_MAP.walkableTileKeys.has(key)).toBe(true);
    }

    const totalTiles = DEFAULT_TOWN_MAP.cols * DEFAULT_TOWN_MAP.rows;
    expect(DEFAULT_TOWN_MAP.walkableTileKeys.size + furnitureTileOwner.size).toBe(totalTiles);
    for (const blockedKey of furnitureTileOwner.keys()) {
      expect(DEFAULT_TOWN_MAP.walkableTileKeys.has(blockedKey)).toBe(false);
    }
  });

  it("spaces park bench seats so no two are adjacent (including diagonally) and leaves every bench's +x and +y neighbours free of props", () => {
    const benchSeats = DEFAULT_TOWN_MAP.slots.filter((slot) => slot.kind === "bench-seat");
    expect(benchSeats.length).toBeGreaterThanOrEqual(10);

    for (let i = 0; i < benchSeats.length; i += 1) {
      const a = benchSeats[i];
      if (a === undefined) continue;
      for (let j = i + 1; j < benchSeats.length; j += 1) {
        const b = benchSeats[j];
        if (b === undefined) continue;
        const chebyshev = Math.max(Math.abs(a.tile.x - b.tile.x), Math.abs(a.tile.y - b.tile.y));
        expect(
          chebyshev,
          `Benches "${a.id}" (${a.tile.x},${a.tile.y}) and "${b.id}" (${b.tile.x},${b.tile.y}) must not be adjacent`,
        ).toBeGreaterThanOrEqual(2);
      }
    }

    const propOwnerByTile = new Map<string, string>();
    for (const item of DEFAULT_TOWN_MAP.furniture) {
      for (const tile of furnitureFootprintTiles(item)) {
        propOwnerByTile.set(tileKey(tile), `${item.kind}:${item.id}`);
      }
    }

    for (const bench of benchSeats) {
      const frontNeighbours: readonly { readonly label: string; readonly tile: { readonly x: number; readonly y: number } }[] = [
        { label: "+x", tile: { x: bench.tile.x + 1, y: bench.tile.y } },
        { label: "+y", tile: { x: bench.tile.x, y: bench.tile.y + 1 } },
      ];
      for (const neighbour of frontNeighbours) {
        const key = tileKey(neighbour.tile);
        expect(
          propOwnerByTile.has(key),
          `Prop "${propOwnerByTile.get(key) ?? ""}" occupies ${neighbour.label} neighbour (${key}) of bench "${bench.id}" (${bench.tile.x},${bench.tile.y})`,
        ).toBe(false);
      }
    }
  });

  it("furnishes all 6 civic catalog spaces (5 walled buildings + outdoor Clock Tower plaza) with >=6 walkable slots facing adjacent furniture inside each 5x5 rect", () => {
    const civicChecks = [
      {
        roomType: "post-office" as const,
        hasWalls: true,
        slotKind: "post-spot" as const,
        furnitureKinds: ["mail-cubbies", "sorting-counter", "package-pile"] as const,
      },
      {
        roomType: "cafe" as const,
        hasWalls: true,
        slotKind: "cafe-seat" as const,
        furnitureKinds: ["cafe-counter", "cafe-table"] as const,
      },
      {
        roomType: "review-desk" as const,
        hasWalls: true,
        slotKind: "review-seat" as const,
        furnitureKinds: ["review-table", "stamp-desk"] as const,
      },
      {
        roomType: "library" as const,
        hasWalls: true,
        slotKind: "library-seat" as const,
        furnitureKinds: ["bookshelf", "reading-table"] as const,
      },
      {
        roomType: "clock-tower" as const,
        hasWalls: false,
        slotKind: "clock-spot" as const,
        furnitureKinds: ["clock-tower", "flower-bed"] as const,
      },
      {
        roomType: "gym" as const,
        hasWalls: true,
        slotKind: "gym-spot" as const,
        furnitureKinds: ["weight-rack", "treadmill", "weight-bench"] as const,
      },
    ];

    for (const check of civicChecks) {
      const room = FULL_CATALOG_TOWN_MAP.rooms.find((r) => r.type === check.roomType);
      expect(room, `Missing civic room ${check.roomType}`).toBeDefined();
      if (room === undefined) continue;

      const building = FULL_CATALOG_TOWN_MAP.buildings.find((b) => b.id === room.id);
      if (check.hasWalls) {
        expect(building, `Missing civic building ${check.roomType}`).toBeDefined();
        expect(building?.wallEdges.length ?? 0).toBeGreaterThan(0);
      } else {
        expect(building, `Outdoor landmark ${check.roomType} must not have walls`).toBeUndefined();
      }

      const buildingFurniture = FULL_CATALOG_TOWN_MAP.furniture.filter((item) =>
        furnitureFootprintTiles(item).every((tile) => isTileInRect(tile, room.rect)),
      );
      const furnitureKindsPresent = new Set(buildingFurniture.map((item) => item.kind));
      for (const expectedKind of check.furnitureKinds) {
        expect(furnitureKindsPresent.has(expectedKind)).toBe(true);
      }

      if (check.roomType === "post-office") {
        const pile = buildingFurniture.find((item) => item.kind === "package-pile");
        expect(pile).toBeDefined();
        expect(pile !== undefined ? furnitureFootprintTiles(pile).length : 0).toBe(2);
      }

      const furnitureTileKeys = new Set(
        buildingFurniture.flatMap(furnitureFootprintTiles).map(tileKey),
      );
      const counterTileKeys = new Set(
        buildingFurniture
          .filter((item) => item.kind === "sorting-counter")
          .flatMap(furnitureFootprintTiles)
          .map(tileKey),
      );
      const buildingSlots = FULL_CATALOG_TOWN_MAP.slots.filter((slot) => slot.kind === check.slotKind);
      expect(buildingSlots.length).toBeGreaterThanOrEqual(6);

      for (const slot of buildingSlots) {
        expect(isTileInRect(slot.tile, room.rect)).toBe(true);
        expect(FULL_CATALOG_TOWN_MAP.walkableTileKeys.has(tileKey(slot.tile))).toBe(true);
        expect(furnitureTileKeys.has(tileKey(slot.tile))).toBe(false);

        const delta = DIRECTION_DELTAS[slot.facing];
        const facedTile: TileCoord = {
          x: slot.tile.x + delta.x,
          y: slot.tile.y + delta.y,
        };
        expect(
          furnitureTileKeys.has(tileKey(facedTile)),
          `Slot "${slot.id}" at (${slot.tile.x},${slot.tile.y}) facing ${slot.facing} must face furniture at (${facedTile.x},${facedTile.y})`,
        ).toBe(true);
        if (check.roomType === "post-office") {
          expect(
            counterTileKeys.has(tileKey(facedTile)),
            `Post-office queue slot "${slot.id}" must face a sorting-counter tile`,
          ).toBe(true);
        }
      }
    }
  });

  it("routes every default slot (including café seats) and every full-catalog civic slot from office, park, and house bedside", () => {
    for (const [label, map, minCivicSlots] of [
      ["default 24x24", DEFAULT_TOWN_MAP, 6],
      ["full catalog", FULL_CATALOG_TOWN_MAP, 36],
    ] as const) {
      const deskSeat = map.slots.find((slot) => slot.kind === "desk-seat");
      const parkBench = map.slots.find((slot) => slot.kind === "bench-seat");
      const houseBedside = map.slots.find((slot) => slot.kind === "bedside");
      expect(deskSeat).toBeDefined();
      expect(parkBench).toBeDefined();
      expect(houseBedside).toBeDefined();
      if (deskSeat === undefined || parkBench === undefined || houseBedside === undefined) {
        return;
      }

      const civicSlots = map.slots.filter(
        (slot) =>
          slot.kind === "post-spot" ||
          slot.kind === "cafe-seat" ||
          slot.kind === "review-seat" ||
          slot.kind === "library-seat" ||
          slot.kind === "clock-spot" ||
          slot.kind === "gym-spot",
      );
      expect(civicSlots.length, label).toBeGreaterThanOrEqual(minCivicSlots);

      const origins = [
        { label: "office desk seat", tile: deskSeat.tile },
        { label: "park bench", tile: parkBench.tile },
        { label: "house bedside", tile: houseBedside.tile },
      ];

      for (const slot of civicSlots) {
        for (const origin of origins) {
          const route = findTileRoute(map, origin.tile, slot.tile);
          expect(
            route,
            `[${label}] Expected reachable route from ${origin.label} (${origin.tile.x},${origin.tile.y}) to "${slot.id}" (${slot.tile.x},${slot.tile.y})`,
          ).not.toBeNull();
          expect(route?.[0]).toEqual(origin.tile);
          expect(route?.[route.length - 1]).toEqual(slot.tile);
        }
      }
    }
  });
});
