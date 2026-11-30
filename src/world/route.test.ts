import { describe, expect, it } from "vitest";
import { FULL_CATALOG_TOWN_MAP, buildFullCatalogTownMap } from "../../test/support/townFixtures.ts";
import { tileKey, type TileCoord } from "./grid.ts";
import {
  computeStrollIntervalMs,
  findTileRoute,
  getWalkableNeighbors,
  pickParkStrollTarget,
} from "./route.ts";
import {
  DEFAULT_TOWN_MAP,
  furnitureFootprintTiles,
  isCampusTile,
  isTileInRect,
  rectTiles,
  roomRectsOfType,
  type TownMap,
} from "./townMap.ts";

/** Expands axis-aligned integer corner waypoints back into every discrete 1-tile step. */
function expandWaypointsToTiles(waypoints: readonly TileCoord[]): TileCoord[] {
  const first = waypoints[0];
  if (first === undefined) {
    return [];
  }
  const tiles: TileCoord[] = [first];
  for (let i = 1; i < waypoints.length; i += 1) {
    const prev = waypoints[i - 1];
    const next = waypoints[i];
    if (prev === undefined || next === undefined) {
      continue;
    }
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    expect(dx === 0 || dy === 0, `Segment (${prev.x},${prev.y})->(${next.x},${next.y}) must be axis-aligned`).toBe(
      true,
    );
    const steps = Math.abs(dx) + Math.abs(dy);
    const sx = Math.sign(dx);
    const sy = Math.sign(dy);
    for (let s = 1; s <= steps; s += 1) {
      tiles.push({ x: prev.x + sx * s, y: prev.y + sy * s });
    }
  }
  return tiles;
}

function routeSteps(
  tiles: readonly TileCoord[],
): readonly { readonly prev: TileCoord; readonly curr: TileCoord }[] {
  const steps: { readonly prev: TileCoord; readonly curr: TileCoord }[] = [];
  for (let i = 1; i < tiles.length; i += 1) {
    const prev = tiles[i - 1];
    const curr = tiles[i];
    if (prev !== undefined && curr !== undefined) {
      steps.push({ prev, curr });
    }
  }
  return steps;
}

/** Returns true if stepping directly between adjacent tiles `a` and `b` crosses a building north/west wall edge. */
function crossesBuildingWallEdge(map: TownMap, a: TileCoord, b: TileCoord): boolean {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.abs(dx) + Math.abs(dy) !== 1) {
    return false;
  }

  for (const building of map.buildings) {
    const { x: rx, y: ry, width, height } = building.rect;
    if (building.wallEdges.includes("north") && dy !== 0) {
      const northX = a.x;
      const minY = Math.min(a.y, b.y);
      const maxY = Math.max(a.y, b.y);
      if (northX >= rx && northX < rx + width && minY === ry - 1 && maxY === ry) {
        return true;
      }
    }
    if (building.wallEdges.includes("west") && dx !== 0) {
      const westY = a.y;
      const minX = Math.min(a.x, b.x);
      const maxX = Math.max(a.x, b.x);
      if (westY >= ry && westY < ry + height && minX === rx - 1 && maxX === rx) {
        return true;
      }
    }
  }
  return false;
}

function assertValidSimplifiedRoute(
  map: TownMap,
  waypoints: readonly TileCoord[],
  from: TileCoord,
  to: TileCoord,
): TileCoord[] {
  expect(waypoints.length).toBeGreaterThanOrEqual(1);
  expect(waypoints[0]).toEqual(from);
  expect(waypoints[waypoints.length - 1]).toEqual(to);

  // Corner simplification: no consecutive collinear segments.
  for (let i = 1; i < waypoints.length - 1; i += 1) {
    const prev = waypoints[i - 1];
    const curr = waypoints[i];
    const next = waypoints[i + 1];
    if (prev !== undefined && curr !== undefined && next !== undefined) {
      const dx1 = Math.sign(curr.x - prev.x);
      const dy1 = Math.sign(curr.y - prev.y);
      const dx2 = Math.sign(next.x - curr.x);
      const dy2 = Math.sign(next.y - curr.y);
      expect(dx1 === dx2 && dy1 === dy2).toBe(false);
    }
  }

  const furnitureKeys = new Set(
    map.furniture.flatMap(furnitureFootprintTiles).map(tileKey),
  );
  const expanded = expandWaypointsToTiles(waypoints);
  for (let i = 0; i < expanded.length; i += 1) {
    const tile = expanded[i];
    if (tile === undefined) {
      continue;
    }
    expect(tile.x).toBeGreaterThanOrEqual(0);
    expect(tile.x).toBeLessThan(map.cols);
    expect(tile.y).toBeGreaterThanOrEqual(0);
    expect(tile.y).toBeLessThan(map.rows);
    expect(
      furnitureKeys.has(tileKey(tile)),
      `Route stepped onto furniture footprint at (${tile.x},${tile.y})`,
    ).toBe(false);
    if (i > 0) {
      const prev = expanded[i - 1];
      if (prev !== undefined) {
        expect(
          crossesBuildingWallEdge(map, prev, tile),
          `Route crossed wall edge between (${prev.x},${prev.y}) and (${tile.x},${tile.y})`,
        ).toBe(false);
      }
    }
  }
  return expanded;
}

describe("findTileRoute", () => {
  it("routes from an office desk to a house bedside through open south/east sides without crossing walls or furniture", () => {
    const desk = DEFAULT_TOWN_MAP.slots.find((slot) => slot.kind === "desk-seat");
    const bedside = DEFAULT_TOWN_MAP.slots.find(
      (slot) => slot.kind === "bedside" && slot.houseId === "home-1",
    );
    const office = DEFAULT_TOWN_MAP.buildings.find((b) => b.kind === "office");
    const house = DEFAULT_TOWN_MAP.buildings.find((b) => b.id === "home-1");
    if (
      desk === undefined ||
      bedside === undefined ||
      office === undefined ||
      house === undefined
    ) {
      throw new Error("Expected office desk, home-1 bedside, and building definitions");
    }

    const waypoints = findTileRoute(DEFAULT_TOWN_MAP, desk.tile, bedside.tile);
    expect(waypoints).not.toBeNull();
    if (waypoints === null) {
      return;
    }

    const expanded = assertValidSimplifiedRoute(
      DEFAULT_TOWN_MAP,
      waypoints,
      desk.tile,
      bedside.tile,
    );
    // Simplified route has strictly fewer waypoints than discrete tile steps.
    expect(waypoints.length).toBeLessThan(expanded.length);

    // Confirm office exit is across the open south or east boundary (never north/west).
    let officeExitStep: { readonly from: TileCoord; readonly to: TileCoord } | null = null;
    let houseEntryStep: { readonly from: TileCoord; readonly to: TileCoord } | null = null;
    for (const { prev, curr } of routeSteps(expanded)) {
      if (isTileInRect(prev, office.rect) && !isTileInRect(curr, office.rect)) {
        officeExitStep = { from: prev, to: curr };
      }
      if (!isTileInRect(prev, house.rect) && isTileInRect(curr, house.rect)) {
        houseEntryStep = { from: prev, to: curr };
      }
    }

    expect(officeExitStep).not.toBeNull();
    if (officeExitStep !== null) {
      const exitedSouth = officeExitStep.to.y === office.rect.y + office.rect.height;
      const exitedEast = officeExitStep.to.x === office.rect.x + office.rect.width;
      expect(exitedSouth || exitedEast).toBe(true);
    }

    expect(houseEntryStep).not.toBeNull();
    if (houseEntryStep !== null) {
      const enteredFromSouth = houseEntryStep.from.y === house.rect.y + house.rect.height;
      const enteredFromEast = houseEntryStep.from.x === house.rect.x + house.rect.width;
      expect(enteredFromSouth || enteredFromEast).toBe(true);
    }
  });

  it("routes from a park bench to an office desk without crossing walls or furniture", () => {
    const bench = DEFAULT_TOWN_MAP.slots.find((slot) => slot.kind === "bench-seat");
    const desk = DEFAULT_TOWN_MAP.slots.find((slot) => slot.kind === "desk-seat");
    if (bench === undefined || desk === undefined) {
      throw new Error("Expected bench and desk slots");
    }

    const waypoints = findTileRoute(DEFAULT_TOWN_MAP, bench.tile, desk.tile);
    expect(waypoints).not.toBeNull();
    if (waypoints === null) {
      return;
    }

    const expanded = assertValidSimplifiedRoute(
      DEFAULT_TOWN_MAP,
      waypoints,
      bench.tile,
      desk.tile,
    );
    expect(waypoints.length).toBeLessThan(expanded.length);
  });

  it("reaches every slot in the town map from the main street without crossing walls or furniture", () => {
    const streetAnchor: TileCoord = { x: 10, y: 9 };
    for (const slot of DEFAULT_TOWN_MAP.slots) {
      const waypoints = findTileRoute(DEFAULT_TOWN_MAP, streetAnchor, slot.tile);
      expect(waypoints, `Expected slot "${slot.id}" at (${slot.tile.x},${slot.tile.y}) to be reachable`).not.toBeNull();
      if (waypoints !== null) {
        assertValidSimplifiedRoute(DEFAULT_TOWN_MAP, waypoints, streetAnchor, slot.tile);
      }
    }
  });

  it("returns null for unreachable targets (furniture footprints, out-of-bounds, or walled-off rooms)", () => {
    const desk = DEFAULT_TOWN_MAP.furniture.find((item) => item.kind === "desk");
    if (desk === undefined) {
      throw new Error("Expected a desk furniture item");
    }

    expect(findTileRoute(DEFAULT_TOWN_MAP, { x: 10, y: 9 }, desk.origin)).toBeNull();
    expect(findTileRoute(DEFAULT_TOWN_MAP, { x: 10, y: 9 }, { x: -1, y: 0 })).toBeNull();
    expect(
      findTileRoute(DEFAULT_TOWN_MAP, { x: 10, y: 9 }, { x: DEFAULT_TOWN_MAP.cols, y: 0 }),
    ).toBeNull();

    // Custom 4x4 map where (3,3) is completely sealed off by furniture footprints.
    const sealedKeys = new Set<string>();
    for (let y = 0; y < 4; y += 1) {
      for (let x = 0; x < 4; x += 1) {
        if (!((x === 2 && y === 3) || (x === 3 && y === 2))) {
          sealedKeys.add(tileKey({ x, y }));
        }
      }
    }
    const sealedMap: TownMap = {
      ...DEFAULT_TOWN_MAP,
      cols: 4,
      rows: 4,
      buildings: [],
      rooms: [],
      furniture: [
        { id: "block-a", kind: "plant", origin: { x: 2, y: 3 }, footprint: { width: 1, height: 1 }, facing: "south" },
        { id: "block-b", kind: "plant", origin: { x: 3, y: 2 }, footprint: { width: 1, height: 1 }, facing: "south" },
      ],
      slots: [],
      walkableTileKeys: sealedKeys,
    };

    expect(findTileRoute(sealedMap, { x: 0, y: 0 }, { x: 3, y: 3 })).toBeNull();
  });

  it("routes between every office desk seat and Review Desk slot using only campus tiles and the Review Desk wing doorway", () => {
    const { corridorRect, reviewWingRect } = FULL_CATALOG_TOWN_MAP.campus;
    const officeDeskRects = roomRectsOfType(FULL_CATALOG_TOWN_MAP, "office-desks");
    expect(officeDeskRects).toHaveLength(1);
    const officeDeskSeats = FULL_CATALOG_TOWN_MAP.slots.filter(
      (slot) =>
        slot.kind === "desk-seat" &&
        officeDeskRects.some((rect) => isTileInRect(slot.tile, rect)),
    );
    const reviewSlots = FULL_CATALOG_TOWN_MAP.slots.filter((slot) => slot.kind === "review-seat");

    expect(officeDeskSeats).toHaveLength(12);
    expect(reviewSlots.length).toBeGreaterThanOrEqual(6);

    const doorwayKeys = new Set(FULL_CATALOG_TOWN_MAP.campus.doorwayTiles.map(tileKey));

    const assertCampusRoute = (fromId: string, from: TileCoord, toId: string, to: TileCoord): void => {
      const waypoints = findTileRoute(FULL_CATALOG_TOWN_MAP, from, to);
      expect(
        waypoints,
        `Expected campus route from "${fromId}" (${from.x},${from.y}) to "${toId}" (${to.x},${to.y})`,
      ).not.toBeNull();
      if (waypoints === null) {
        return;
      }
      const expanded = assertValidSimplifiedRoute(FULL_CATALOG_TOWN_MAP, waypoints, from, to);
      for (const tile of expanded) {
        expect(
          isCampusTile(FULL_CATALOG_TOWN_MAP, tile),
          `Campus route "${fromId}" -> "${toId}" stepped off campus onto (${tile.x},${tile.y})`,
        ).toBe(true);
      }
      for (const { prev, curr } of routeSteps(expanded)) {
        const prevInCorridor = isTileInRect(prev, corridorRect);
        const currInCorridor = isTileInRect(curr, corridorRect);
        const prevInWing = isTileInRect(prev, reviewWingRect);
        const currInWing = isTileInRect(curr, reviewWingRect);
        if (prevInCorridor && currInWing) {
          expect(
            doorwayKeys.has(tileKey(curr)),
            `Corridor->wing step (${prev.x},${prev.y})->(${curr.x},${curr.y}) must use a doorway tile`,
          ).toBe(true);
        } else if (prevInWing && currInCorridor) {
          expect(
            doorwayKeys.has(tileKey(prev)),
            `Wing->corridor step (${prev.x},${prev.y})->(${curr.x},${curr.y}) must use a doorway tile`,
          ).toBe(true);
        }
      }
    };

    for (const desk of officeDeskSeats) {
      for (const review of reviewSlots) {
        assertCampusRoute(desk.id, desk.tile, review.id, review.tile);
        assertCampusRoute(review.id, review.tile, desk.id, desk.tile);
      }
    }
  });

  it("reaches every Meeting Room tile, civic slot (Review Desk, Post Office, Café, Library, Clock Tower, Gym), and residential home slot from office, park, and another home", () => {
    const officeDesk = FULL_CATALOG_TOWN_MAP.slots.find((slot) => slot.kind === "desk-seat");
    const parkBench = FULL_CATALOG_TOWN_MAP.slots.find((slot) => slot.kind === "bench-seat");
    const untouchedHomeBedside = FULL_CATALOG_TOWN_MAP.slots.find(
      (slot) => slot.kind === "bedside" && slot.houseId === "home-5",
    );
    if (officeDesk === undefined || parkBench === undefined || untouchedHomeBedside === undefined) {
      throw new Error("Expected office desk, park bench, and home-5 bedside slots");
    }

    const targets = FULL_CATALOG_TOWN_MAP.slots.filter(
      (slot) =>
        slot.kind === "meeting-seat" ||
        slot.kind === "post-spot" ||
        slot.kind === "cafe-seat" ||
        slot.kind === "review-seat" ||
        slot.kind === "library-seat" ||
        slot.kind === "clock-spot" ||
        slot.kind === "gym-spot" ||
        slot.kind === "bedside",
    );
    expect(targets.length).toBeGreaterThanOrEqual(48);

    const origins = [
      { label: "office", tile: officeDesk.tile },
      { label: "park", tile: parkBench.tile },
      { label: "home-5", tile: untouchedHomeBedside.tile },
    ];
    for (const target of targets) {
      expect(FULL_CATALOG_TOWN_MAP.walkableTileKeys.has(tileKey(target.tile))).toBe(true);
      for (const origin of origins) {
        const waypoints = findTileRoute(FULL_CATALOG_TOWN_MAP, origin.tile, target.tile);
        expect(
          waypoints,
          `Expected route from ${origin.label} to "${target.id}" (${target.tile.x},${target.tile.y})`,
        ).not.toBeNull();
        if (waypoints !== null) {
          assertValidSimplifiedRoute(FULL_CATALOG_TOWN_MAP, waypoints, origin.tile, target.tile);
        }
      }
    }

    // Every walkable tile inside the Meeting Room (seats and standing tiles) is reachable.
    const meetingRects = roomRectsOfType(FULL_CATALOG_TOWN_MAP, "meeting-room");
    expect(meetingRects).toHaveLength(1);
    const meetingTiles = meetingRects
      .flatMap(rectTiles)
      .filter((tile) => FULL_CATALOG_TOWN_MAP.walkableTileKeys.has(tileKey(tile)));
    expect(meetingTiles).toHaveLength(20);
    for (const tile of meetingTiles) {
      for (const origin of origins) {
        const waypoints = findTileRoute(FULL_CATALOG_TOWN_MAP, origin.tile, tile);
        expect(
          waypoints,
          `Expected route from ${origin.label} to Meeting Room tile (${tile.x},${tile.y})`,
        ).not.toBeNull();
        if (waypoints !== null) {
          assertValidSimplifiedRoute(FULL_CATALOG_TOWN_MAP, waypoints, origin.tile, tile);
        }
      }
    }
  });

  it("exposes 4-connected walkable neighbours without crossing walls, partitions, or furniture", () => {
    // Post Office spot-1 (18,13): north (18,12) is cubbies, west (17,13) crosses west wall,
    // east (19,13) is sorting-counter -> only south (18,14) is a walkable neighbour.
    expect(getWalkableNeighbors(FULL_CATALOG_TOWN_MAP, { x: 18, y: 13 })).toEqual([{ x: 18, y: 14 }]);
    // Post Office counter-1 (19,13) launches onto its facing post-spot (18,13) and east aisle spot-4 (20,13).
    expect(getWalkableNeighbors(FULL_CATALOG_TOWN_MAP, { x: 19, y: 13 })).toEqual([
      { x: 20, y: 13 },
      { x: 18, y: 13 },
    ]);
    // Review Desk partition row y=14 blocks direct west crossing to corridor (6,14); doorway y=15 allows it.
    expect(
      getWalkableNeighbors(FULL_CATALOG_TOWN_MAP, { x: 7, y: 14 }).some((t) => t.x === 6 && t.y === 14),
    ).toBe(false);
    expect(
      getWalkableNeighbors(FULL_CATALOG_TOWN_MAP, { x: 7, y: 15 }).some((t) => t.x === 6 && t.y === 15),
    ).toBe(true);
    // Out-of-bounds or fractional inputs return empty.
    expect(getWalkableNeighbors(FULL_CATALOG_TOWN_MAP, { x: -1, y: 0 })).toEqual([]);
    expect(getWalkableNeighbors(FULL_CATALOG_TOWN_MAP, { x: 18.5, y: 13 })).toEqual([]);
  });

  it.each([1, 8, 13, 30])(
    "routes from office and park to every bedside on a %i-home map without crossing walls or furniture",
    (homeCount) => {
      const map = buildFullCatalogTownMap(homeCount);
      const officeDesk = map.slots.find((slot) => slot.kind === "desk-seat");
      const parkBench = map.slots.find((slot) => slot.kind === "bench-seat");
      const bedsides = map.slots.filter((slot) => slot.kind === "bedside");
      if (officeDesk === undefined || parkBench === undefined) {
        throw new Error("Expected office desk and park bench slots");
      }
      expect(bedsides).toHaveLength(homeCount);

      for (const bedside of bedsides) {
        for (const origin of [
          { label: "office", tile: officeDesk.tile },
          { label: "park", tile: parkBench.tile },
        ]) {
          const waypoints = findTileRoute(map, origin.tile, bedside.tile);
          expect(
            waypoints,
            `Expected route from ${origin.label} to "${bedside.id}" on ${homeCount}-home map`,
          ).not.toBeNull();
          if (waypoints !== null) {
            assertValidSimplifiedRoute(map, waypoints, origin.tile, bedside.tile);
          }
        }
      }
    },
  );

  it("anchors mid-walk fractional start coordinates smoothly without backtracking", () => {
    const waypoints = findTileRoute(DEFAULT_TOWN_MAP, { x: 5.4, y: 9 }, { x: 10, y: 9 });
    expect(waypoints).toEqual([
      { x: 5.4, y: 9 },
      { x: 10, y: 9 },
    ]);

    const turnWaypoints = findTileRoute(DEFAULT_TOWN_MAP, { x: 9.6, y: 9 }, { x: 10, y: 4 });
    expect(turnWaypoints).toEqual([
      { x: 9.6, y: 9 },
      { x: 10, y: 9 },
      { x: 10, y: 4 },
    ]);

    const sameTileFractional = findTileRoute(DEFAULT_TOWN_MAP, { x: 10.3, y: 9 }, { x: 10, y: 9 });
    expect(sameTileFractional).toEqual([
      { x: 10.3, y: 9 },
      { x: 10, y: 9 },
    ]);
  });
});

describe("park idle stroll helpers", () => {
  it("computes deterministic stroll intervals in [20s, 40s] jittered by bot id", () => {
    const intervals = new Set<number>();
    const botIds = ["bot-a", "bot-b", "bot-c", "bot-d", "bot-e", "bot-f"];
    for (const botId of botIds) {
      for (let cycle = 0; cycle < 3; cycle += 1) {
        const ms = computeStrollIntervalMs(botId, cycle);
        expect(ms).toBeGreaterThanOrEqual(20_000);
        expect(ms).toBeLessThanOrEqual(40_000);
        expect(ms).toBe(computeStrollIntervalMs(botId, cycle));
        intervals.add(ms);
      }
    }
    expect(intervals.size).toBeGreaterThan(1);
  });

  it("picks a free walkable park tile within 3 tiles of every bench and avoids occupied tiles", () => {
    const parkRects = roomRectsOfType(DEFAULT_TOWN_MAP, "park");
    expect(parkRects).toHaveLength(1);
    const benches = DEFAULT_TOWN_MAP.slots.filter((slot) => slot.kind === "bench-seat");
    expect(benches.length).toBeGreaterThanOrEqual(10);

    for (const bench of benches) {
      const plan = pickParkStrollTarget({
        map: DEFAULT_TOWN_MAP,
        origin: bench.tile,
        occupiedTileKeys: new Set<string>(),
        botId: `bot-for-${bench.id}`,
        cycle: 0,
      });
      expect(plan).not.toBeNull();
      if (plan === null) {
        continue;
      }

      expect(plan.target).not.toEqual(bench.tile);
      expect(parkRects.some((rect) => isTileInRect(plan.target, rect))).toBe(true);
      expect(DEFAULT_TOWN_MAP.walkableTileKeys.has(tileKey(plan.target))).toBe(true);
      const expanded = assertValidSimplifiedRoute(
        DEFAULT_TOWN_MAP,
        plan.waypoints,
        bench.tile,
        plan.target,
      );
      expect(expanded.length - 1).toBeGreaterThanOrEqual(1);
      expect(expanded.length - 1).toBeLessThanOrEqual(3);

      // Marking that chosen target as occupied forces a different tile (or null if none left).
      const planAvoided = pickParkStrollTarget({
        map: DEFAULT_TOWN_MAP,
        origin: bench.tile,
        occupiedTileKeys: new Set([tileKey(plan.target)]),
        botId: `bot-for-${bench.id}`,
        cycle: 0,
      });
      if (planAvoided !== null) {
        expect(planAvoided.target).not.toEqual(plan.target);
      }
    }
  });

  it("returns null when every walkable park tile within 3 steps is occupied", () => {
    const bench = DEFAULT_TOWN_MAP.slots.find((slot) => slot.kind === "bench-seat");
    if (bench === undefined) {
      throw new Error("Expected at least one bench seat");
    }

    const parkRects = roomRectsOfType(DEFAULT_TOWN_MAP, "park");
    expect(parkRects).toHaveLength(1);
    const allParkKeys = new Set<string>(parkRects.flatMap(rectTiles).map(tileKey));

    const plan = pickParkStrollTarget({
      map: DEFAULT_TOWN_MAP,
      origin: bench.tile,
      occupiedTileKeys: allParkKeys,
      botId: "bot-a",
      cycle: 0,
    });
    expect(plan).toBeNull();
  });
});
