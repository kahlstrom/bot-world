import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildFullCatalogTownSpec } from "../../test/support/townFixtures.ts";
import { tileKey, type TileCoord } from "./grid.ts";
import {
  ITEM_CATALOG,
  ROOM_CATALOG,
  type FurnitureKind,
  type ItemRoleKind,
  type RoomTypeId,
} from "./rooms.ts";
import { findTileRoute } from "./route.ts";
import {
  EXPAND_DIRECTIONS,
  MAX_EXPAND_AMOUNT,
  MIN_EXPAND_AMOUNT,
  addFreeformRegionLabel,
  assignHomeBot,
  assignItemBot,
  expandFreeformTown,
  expandTown,
  formatTownValidationError,
  placeFreeformItem,
  placeFreeformOutdoorDecor,
  placeOutdoorDecor,
  placeRoom,
  removeFreeformItem,
  removeFreeformRegion,
  removeFreeformRegionLabel,
  removeOutdoorDecor,
  removeRoom,
  resetFreeformTownSpec,
  resetTownSpec,
  rotateFreeformItem,
  setFreeformDoorEdge,
  setFreeformFloorLook,
  setFreeformFloorTile,
  setFreeformPartitionEdge,
  setFreeformPathTile,
  setFreeformWallEdge,
  setFreeformWallLook,
  setPathTile,
  stampRoom,
  toFreeformTownSpec,
  validateEditedFreeformTownSpec,
  validateEditedTownSpec,
  validateFreeformFloorPaintCandidate,
  validateResetTownSpec,
  type ExpandDirection,
  type PlaceableRoomTypeId,
  type ValidateEditedTownContext,
} from "./townEdits.ts";
import { createTownMap } from "./townMap.ts";
import {
  BLANK_ORGANIC_TOWN_SPEC,
  DEFAULT_FREEFORM_TOWN_SPEC,
  DEFAULT_TOWN_SPEC,
  MAX_TOWN_SIDE,
  TownSpecValidationError,
  compileFreeformTownSpec,
  compileTownSpec,
  resolveDoorEdgeTiles,
  roomRect,
  validateFreeformTownSpec,
  type FreeformTownSpec,
  type OutdoorDecorKind,
  type PlacedHomeRoom,
  type TownSpec,
} from "./townSpec.ts";

const FIXTURE_DIR = join(process.cwd(), "src", "world", "__fixtures__");

function makeDecorTile(
  id: string,
  x: number,
  y: number,
  kind: TownSpec["outdoorDecor"][number]["kind"] = "tree",
): TownSpec["outdoorDecor"][number] {
  return {
    id,
    kind,
    origin: { x, y },
    footprint: { width: 1, height: 1 },
    facing: "south",
  };
}

function makeCagedCorridorSpec(expanded: TownSpec): TownSpec {
  const originY = expanded.rows - 10;
  const withCorridor = placeRoom(expanded, "corridor", 12, originY);
  const cageTrees: TownSpec["outdoorDecor"][number][] = [];
  for (let y = originY; y < originY + 9; y += 1) {
    cageTrees.push(makeDecorTile(`cage-w-${y}`, 11, y));
    cageTrees.push(makeDecorTile(`cage-e-${y}`, 13, y));
  }
  cageTrees.push(makeDecorTile("cage-n", 12, originY - 1));
  cageTrees.push(makeDecorTile("cage-s", 12, originY + 9));
  return {
    ...withCorridor,
    outdoorDecor: [...withCorridor.outdoorDecor, ...cageTrees],
  };
}

function findHomeRoom(spec: TownSpec, id: string): PlacedHomeRoom {
  const room = spec.rooms.find(
    (candidate): candidate is PlacedHomeRoom => candidate.type === "home" && candidate.id === id,
  );
  if (room === undefined) {
    throw new Error(`Expected home room "${id}" in spec`);
  }
  return room;
}

describe("validateEditedTownSpec on default specs", () => {
  it("passes validateEditedTownSpec and Schema 4 validateResetTownSpec on the 24x24 default (including single-walkable-component / no-stranded-bots) and compiles identically to the golden fixture", () => {
    const spec = DEFAULT_TOWN_SPEC();
    const context: ValidateEditedTownContext = { previous: spec };
    const validated = validateEditedTownSpec(spec, context);
    expect(validated).toEqual(spec);

    const validatedReset = validateResetTownSpec();
    expect(validatedReset).toEqual(DEFAULT_FREEFORM_TOWN_SPEC());

    const compiled = compileFreeformTownSpec(validatedReset);
    const baseline = createTownMap();
    expect(compiled.cols).toBe(24);
    expect(compiled.rows).toBe(24);
    expect(compiled.cols).toBe(baseline.cols);
    expect(compiled.rows).toBe(baseline.rows);
    expect(compiled.floorAscii).toEqual(baseline.floorAscii);
    expect(compiled.regions).toEqual(baseline.regions);
    expect(compiled.wallSegments).toEqual(baseline.wallSegments);
    expect(compiled.doors).toEqual(baseline.doors);
    expect(compiled.furniture).toEqual(baseline.furniture);
    expect(compiled.slots).toEqual(baseline.slots);
    expect([...compiled.walkableTileKeys].sort()).toEqual([...baseline.walkableTileKeys].sort());

    // Explicitly verify every slot and Office doorway is mutually reachable in one walkable component.
    const anchor = compiled.slots[0]?.tile;
    expect(anchor).toBeDefined();
    if (anchor !== undefined) {
      for (const slot of compiled.slots) {
        expect(findTileRoute(compiled, anchor, slot.tile)).not.toBeNull();
      }
      expect(findTileRoute(compiled, anchor, { x: 6, y: 7 })).not.toBeNull();
    }

    const fixtureRaw = readFileSync(join(FIXTURE_DIR, "townMap-default.json"), "utf8");
    const fixture: unknown = JSON.parse(fixtureRaw);
    expect(fixture).toMatchObject({
      cols: compiled.cols,
      rows: compiled.rows,
      floorAscii: compiled.floorAscii,
      regions: compiled.regions,
      wallSegments: compiled.wallSegments,
      doors: compiled.doors,
      slots: compiled.slots,
    });
  });
});

describe("validateEditedTownSpec rules", () => {
  const FORMER_REQUIRED_ROOM_TYPES: readonly RoomTypeId[] = [
    "office-desks",
    "meeting-room",
    "review-desk",
    "post-office",
    "cafe",
    "park",
    "library",
    "clock-tower",
    "gym",
  ];

  it("rejects structurally invalid specs via validateTownSpec", () => {
    const base = DEFAULT_TOWN_SPEC();

    expect(() => validateEditedTownSpec("not-a-spec", { previous: base })).toThrow(
      TownSpecValidationError,
    );

    const overlapping = placeRoom(base, "cafe", 1, 11);
    expect(() => validateEditedTownSpec(overlapping, { previous: base })).toThrow(/overlaps room/i);

    const outOfBounds = placeRoom(base, "cafe", base.cols - 2, 11);
    expect(() => validateEditedTownSpec(outOfBounds, { previous: base })).toThrow(/out of bounds/i);
  });

  it("rejects shrinking cols or rows below previous dimensions", () => {
    const base = expandTown(DEFAULT_TOWN_SPEC(), "S", 10);
    const shrunkRows: TownSpec = { ...base, rows: base.rows - 1 };
    expect(() => validateEditedTownSpec(shrunkRows, { previous: base })).toThrow(
      TownSpecValidationError,
    );
    expect(() => validateEditedTownSpec(shrunkRows, { previous: base })).toThrow(
      /rows.*cannot shrink/i,
    );

    const wider: TownSpec = { ...DEFAULT_TOWN_SPEC(), cols: 30 };
    const shrunkCols: TownSpec = { ...wider, cols: 29 };
    expect(() => validateEditedTownSpec(shrunkCols, { previous: wider })).toThrow(
      TownSpecValidationError,
    );
    expect(() => validateEditedTownSpec(shrunkCols, { previous: wider })).toThrow(
      /cols.*cannot shrink/i,
    );
  });

  it.each(FORMER_REQUIRED_ROOM_TYPES)(
    "allows removing the last %s room when remaining slots and doorways stay walkable",
    (roomType) => {
      const base = buildFullCatalogTownSpec(8);
      const roomToRemove = base.rooms.find((room) => room.type === roomType);
      expect(roomToRemove).toBeDefined();
      if (roomToRemove === undefined) {
        return;
      }

      const withoutRoom = removeRoom(base, roomToRemove.id);
      const validated = validateEditedTownSpec(withoutRoom, { previous: base });
      expect(validated.rooms.some((room) => room.type === roomType)).toBe(false);
      expect(() => compileTownSpec(validated)).not.toThrow();
    },
  );

  it("allows removing every former required room type together, corridor, and homes when walkable", () => {
    const base = buildFullCatalogTownSpec(8);

    // Remove café and clock-tower together.
    const withoutCafeAndClock = removeRoom(removeRoom(base, "cafe"), "clock-tower");
    expect(() =>
      validateEditedTownSpec(withoutCafeAndClock, { previous: base }),
    ).not.toThrow();

    // Remove every former required room type at once.
    let stripped: TownSpec = base;
    for (const roomType of FORMER_REQUIRED_ROOM_TYPES) {
      for (const room of stripped.rooms.filter((candidate) => candidate.type === roomType)) {
        stripped = removeRoom(stripped, room.id);
      }
    }
    const validatedStripped = validateEditedTownSpec(stripped, { previous: base });
    for (const roomType of FORMER_REQUIRED_ROOM_TYPES) {
      expect(validatedStripped.rooms.some((room) => room.type === roomType)).toBe(false);
    }
    expect(() => compileTownSpec(validatedStripped)).not.toThrow();

    // Remove the optional corridor as well.
    const withoutCorridor = removeRoom(base, "corridor");
    expect(() => validateEditedTownSpec(withoutCorridor, { previous: base })).not.toThrow();

    // Remove all rooms from the 24x24 default town including the sole home.
    const defaultBase = DEFAULT_TOWN_SPEC();
    const withoutDefaultHome = removeRoom(defaultBase, "home-1");
    expect(() => validateEditedTownSpec(withoutDefaultHome, { previous: defaultBase })).not.toThrow();

    let emptyDefault: TownSpec = defaultBase;
    for (const room of defaultBase.rooms) {
      emptyDefault = removeRoom(emptyDefault, room.id);
    }
    expect(emptyDefault.rooms).toHaveLength(0);
    expect(() => validateEditedTownSpec(emptyDefault, { previous: defaultBase })).not.toThrow();
  });

  it("does not impose a 7x7 home plot reserve in the live model, allowing paths, rooms, and decor outside a home's 5x5 footprint", () => {
    const base = DEFAULT_FREEFORM_TOWN_SPEC();
    // home-1 is 5x5 at (12,11)..(16,15); the former 7x7 reserve margin (17..18, 11..17) is now ordinary open grass.
    const formerReserveMarginTile: TileCoord = { x: 18, y: 12 };

    const pathNearHome = setFreeformPathTile(base, formerReserveMarginTile, true);
    expect(() => validateEditedFreeformTownSpec(pathNearHome, { previous: base })).not.toThrow();

    const decorNearHome = placeFreeformOutdoorDecor(base, "tree", 17, 16);
    expect(() => validateEditedFreeformTownSpec(decorNearHome, { previous: base })).not.toThrow();

    const roomNearHome = stampRoom(base, "cafe", 17, 11);
    expect(() => validateEditedFreeformTownSpec(roomNearHome, { previous: base })).not.toThrow();

    // Placing outdoor decor inside the 5x5 home itself is still rejected.
    expect(() => placeFreeformOutdoorDecor(base, "tree", 13, 12)).toThrow(
      TownSpecValidationError,
    );
  });

  it("rejects specs that fail compilation or strand any slot or doorway outside one walkable component", () => {
    const base = DEFAULT_TOWN_SPEC();

    // 1. Decor inside office-desks doorway inner tile (6, 7) is rejected by compileTownSpec as decor-in-room.
    const blockedDoorway: TownSpec = {
      ...base,
      outdoorDecor: [...base.outdoorDecor, makeDecorTile("door-blocker", 6, 7)],
    };
    expect(() => validateEditedTownSpec(blockedDoorway, { previous: base })).toThrow(
      TownSpecValidationError,
    );
    expect(() => validateEditedTownSpec(blockedDoorway, { previous: base })).toThrow(
      /Outdoor decor "door-blocker" cannot sit inside indoor room "office-desks" at \(6,7\)/i,
    );

    // 2. A full-width grass barrier of trees across y=9 splits the 24x24 town into two disconnected components.
    const grassRow9Base: TownSpec = {
      ...base,
      pathTiles: base.pathTiles.filter((tile) => tile.y !== 9),
    };
    const barrierTrees: TownSpec["outdoorDecor"][number][] = [];
    for (let x = 0; x < base.cols; x += 1) {
      barrierTrees.push(makeDecorTile(`barrier-${x}`, x, 9));
    }
    const splitTown: TownSpec = {
      ...grassRow9Base,
      outdoorDecor: [...grassRow9Base.outdoorDecor, ...barrierTrees],
    };
    expect(() => validateEditedTownSpec(splitTown, { previous: grassRow9Base })).toThrow(
      TownSpecValidationError,
    );
    expect(() => validateEditedTownSpec(splitTown, { previous: grassRow9Base })).toThrow(
      /unreachable.*one walkable component/i,
    );

    // 3. A standalone corridor enclosed by trees has unreachable doorways even though it has zero slots.
    const expanded = expandTown(base, "S", 10);
    const cagedCorridor = makeCagedCorridorSpec(expanded);
    expect(() => validateEditedTownSpec(cagedCorridor, { previous: expanded })).toThrow(
      TownSpecValidationError,
    );
    expect(() => validateEditedTownSpec(cagedCorridor, { previous: expanded })).toThrow(
      /Doorway of room "corridor-12-24".*unreachable/i,
    );

    // 4. Decor on top of a café slot (2, 12) triggers compileTownSpec validation failure.
    const blockedSlot: TownSpec = {
      ...base,
      outdoorDecor: [...base.outdoorDecor, makeDecorTile("cafe-slot-blocker", 2, 12)],
    };
    expect(() => validateEditedTownSpec(blockedSlot, { previous: base })).toThrow(
      TownSpecValidationError,
    );
    expect(() => validateEditedTownSpec(blockedSlot, { previous: base })).toThrow(
      /blocked by furniture/i,
    );
  });
});

describe("placeRoom and removeRoom", () => {
  it("rejects unknown room types, non-integer coords, and missing room ids", () => {
    const base = DEFAULT_TOWN_SPEC();

    expect(() => Reflect.apply(placeRoom, undefined, [base, "not-a-room", 1, 17])).toThrow(
      /Unknown room type/i,
    );
    expect(() => placeRoom(base, "cafe", 1.5, 17)).toThrow(/integer/i);
    expect(() => placeRoom(base, "cafe", 1, Number.NaN)).toThrow(/integer/i);
    expect(() => placeRoom(base, "home", 1.5, 16)).toThrow(/integer/i);

    expect(() => removeRoom(base, "does-not-exist")).toThrow(/Room "does-not-exist" not found/i);
  });

  it("places and removes homes with an 8x8 plot and 7x7 reserve, round-trips cleanly, and validates plot bounds and reserves", () => {
    const base = DEFAULT_TOWN_SPEC();
    const snapshot = JSON.stringify(base);

    // Place a second home in the open southwest grass lot at (1, 16): 5x5 house inside 8x8 plot / 7x7 reserve.
    const placedHomeSpec = placeRoom(base, "home", 1, 16);
    expect(JSON.stringify(base)).toBe(snapshot);
    const addedHome = placedHomeSpec.rooms[placedHomeSpec.rooms.length - 1];
    expect(addedHome).toEqual({
      id: "home-1-16",
      type: "home",
      x: 1,
      y: 16,
      stage: 1,
      plot: {
        row: 0,
        col: 0,
        plotRect: { x: 1, y: 16, width: 8, height: 8 },
        maxHouseRect: { x: 1, y: 16, width: 7, height: 7 },
      },
    });
    const validatedHome = validateEditedTownSpec(placedHomeSpec, { previous: base });
    const compiledHome = compileTownSpec(validatedHome);
    expect(compiledHome.regions?.some((region) => region.id === "home-1-16")).toBe(true);
    expect(removeRoom(placedHomeSpec, "home-1-16")).toEqual(base);

    // User-placed homes work at arbitrary off-grid coordinates and never join a buildingGroup.
    const expanded = expandTown(base, "S", 20);
    const withCafe = placeRoom(expanded, "cafe", 3, 25);
    const withAdjacentHome = placeRoom(withCafe, "home", 3, 30);
    const offGridHome = findHomeRoom(withAdjacentHome, "home-3-30");
    expect(offGridHome.buildingGroup).toBeUndefined();
    expect(withAdjacentHome.rooms.find((room) => room.id === "cafe-3-25")?.buildingGroup).toBeUndefined();
    expect(() =>
      validateEditedTownSpec(withAdjacentHome, { previous: expanded }),
    ).not.toThrow();
    expect(removeRoom(withAdjacentHome, "home-3-30")).toEqual(withCafe);

    // Legacy v1-v3 home validation still enforces legacy plot bounds and plot-overlap rules on raw legacy specs.
    const plotPastRightEdge = placeRoom(base, "home", base.cols - 7, 16);
    expect(() => validateEditedTownSpec(plotPastRightEdge, { previous: base })).toThrow(
      /plotRect.*out of bounds/i,
    );
    const plotPastBottomEdge = placeRoom(base, "home", 1, base.rows - 7);
    expect(() => validateEditedTownSpec(plotPastBottomEdge, { previous: base })).toThrow(
      /plotRect.*out of bounds/i,
    );

    const twoHomesOverlapPlot = placeRoom(placeRoom(expanded, "home", 3, 26), "home", 10, 26);
    expect(() =>
      validateEditedTownSpec(twoHomesOverlapPlot, { previous: expanded }),
    ).toThrow(/Home plot "home-10-26" overlaps home plot "home-3-26"/i);
  });

  it("generates stable deterministic ids and round-trips standalone place-then-remove without mutating input", () => {
    const base = DEFAULT_TOWN_SPEC();
    const snapshot = JSON.stringify(base);

    const placedA = placeRoom(base, "cafe", 1, 17);
    const placedB = placeRoom(base, "cafe", 1, 17);
    expect(placedA).toEqual(placedB);
    expect(JSON.stringify(base)).toBe(snapshot);

    const added = placedA.rooms[placedA.rooms.length - 1];
    expect(added).toEqual({ id: "cafe-1-17", type: "cafe", x: 1, y: 17 });
    expect(() => validateEditedTownSpec(placedA, { previous: base })).not.toThrow();

    // Placing again when the base id is already taken deterministically appends a numeric suffix.
    const dupIdSpec = placeRoom(placedA, "cafe", 1, 17);
    expect(dupIdSpec.rooms[dupIdSpec.rooms.length - 1]?.id).toBe("cafe-1-17-2");

    const roundTripped = removeRoom(placedA, "cafe-1-17");
    expect(roundTripped).toEqual(base);

    // Outdoor park and corridor placements do not assign a buildingGroup and round-trip cleanly.
    const expanded = expandTown(base, "S", 10);
    const withPark = placeRoom(expanded, "park", 1, 25);
    const addedPark = withPark.rooms[withPark.rooms.length - 1];
    expect(addedPark).toEqual({ id: "park-1-25", type: "park", x: 1, y: 25 });
    expect(() => validateEditedTownSpec(withPark, { previous: expanded })).not.toThrow();
    expect(removeRoom(withPark, "park-1-25")).toEqual(expanded);
  });

  it("merges adjacent indoor rooms into one building group, leaves outdoor clock-tower ungrouped, and round-trips on remove", () => {
    const base = buildFullCatalogTownSpec(8);

    // Place a cafe at (6, 20): touches indoor library (1,20) and outdoor clock-tower (11,20).
    // Only the two indoor rooms merge; outdoor clock-tower never joins an indoor buildingGroup.
    const adjacentToClock = placeRoom(base, "cafe", 6, 20);
    const library = adjacentToClock.rooms.find((room) => room.id === "library");
    const clockTower = adjacentToClock.rooms.find((room) => room.id === "clock-tower");
    const addedCafe = adjacentToClock.rooms.find((room) => room.id === "cafe-6-20");

    expect(library?.buildingGroup).toBeDefined();
    expect(library?.buildingGroup).toBe(addedCafe?.buildingGroup);
    expect(clockTower?.buildingGroup).toBeUndefined();

    const validated = validateEditedTownSpec(adjacentToClock, { previous: base });
    const compiled = compileTownSpec(validated);
    const mergedBuilding = compiled.buildings.find((b) => b.id === library?.buildingGroup);
    expect(mergedBuilding).toEqual({
      id: library?.buildingGroup,
      kind: "library",
      label: "Library",
      rect: { x: 1, y: 20, width: 10, height: 5 },
      wallEdges: ["north", "west"],
    });
    expect(compiled.buildings.find((b) => b.id === "clock-tower")).toBeUndefined();

    // Shared interior edge between library|cafe (x=5|6) and open plaza boundary cafe|clock-tower (x=10|11) are walkable.
    expect(findTileRoute(compiled, { x: 5, y: 21 }, { x: 6, y: 21 })).toEqual([
      { x: 5, y: 21 },
      { x: 6, y: 21 },
    ]);
    expect(findTileRoute(compiled, { x: 10, y: 21 }, { x: 11, y: 21 })).toEqual([
      { x: 10, y: 21 },
      { x: 11, y: 21 },
    ]);

    // Placing a clock-tower adjacent to an existing indoor room also never merges or adds walls.
    const withExtraClock = placeRoom(
      expandTown(DEFAULT_TOWN_SPEC(), "S", 6),
      "clock-tower",
      1,
      16,
    );
    const placedClock = withExtraClock.rooms.find((room) => room.type === "clock-tower");
    expect(placedClock?.buildingGroup).toBeUndefined();
    const compiledExtraClock = compileTownSpec(
      validateEditedTownSpec(withExtraClock, { previous: DEFAULT_TOWN_SPEC() }),
    );
    expect(compiledExtraClock.buildings.some((b) => b.id === placedClock?.id)).toBe(false);

    // Removing the added cafe dissolves the singleton group back to exact original spec.
    const unbridged = removeRoom(adjacentToClock, "cafe-6-20");
    expect(unbridged).toEqual(base);

    // Three indoor rooms bridged together (library 1,20 + cafe 6,20 + gym 11,20) merge into one 15x5 building.
    const indoorBase = placeRoom(removeRoom(base, "clock-tower"), "gym", 11, 20);
    const threeIndoor = placeRoom(indoorBase, "cafe", 6, 20);
    const lib3 = threeIndoor.rooms.find((room) => room.id === "library");
    const cafe3 = threeIndoor.rooms.find((room) => room.id === "cafe-6-20");
    const gym3 = threeIndoor.rooms.find((room) => room.id === "gym-11-20");
    expect(lib3?.buildingGroup).toBeDefined();
    expect(lib3?.buildingGroup).toBe(cafe3?.buildingGroup);
    expect(lib3?.buildingGroup).toBe(gym3?.buildingGroup);
    const compiled3 = compileTownSpec(validateEditedTownSpec(threeIndoor, { previous: indoorBase }));
    expect(compiled3.buildings.find((b) => b.id === lib3?.buildingGroup)).toEqual({
      id: lib3?.buildingGroup,
      kind: "library",
      label: "Library",
      rect: { x: 1, y: 20, width: 15, height: 5 },
      wallEdges: ["north", "west"],
    });
    expect(removeRoom(threeIndoor, "cafe-6-20")).toEqual(indoorBase);
  });

  it("passes validateEditedTownSpec when a Clock Tower sits flush against the map edge (x = 0) or flush against an indoor room", () => {
    const expanded = expandTown(DEFAULT_TOWN_SPEC(), "S", 12);

    // Flush against the west map edge (x = 0): open 16-tile perimeter keeps all 6 clock-spot slots connected.
    const edgeClockSpec = placeRoom(expanded, "clock-tower", 0, 24);
    const validatedEdge = validateEditedTownSpec(edgeClockSpec, { previous: expanded });
    const compiledEdge = compileTownSpec(validatedEdge);
    const edgeSlots = compiledEdge.slots.filter((slot) => slot.kind === "clock-spot");
    expect(edgeSlots).toHaveLength(6);
    const edgeAnchor = compiledEdge.slots.find((slot) => slot.kind === "desk-seat")?.tile;
    expect(edgeAnchor).toBeDefined();
    if (edgeAnchor !== undefined) {
      for (const slot of edgeSlots) {
        expect(findTileRoute(compiledEdge, edgeAnchor, slot.tile)).not.toBeNull();
      }
    }

    // Flush against both the west map edge (x = 0) and an adjacent indoor room's west wall (cafe at x = 5).
    const flushIndoorEast = placeRoom(validatedEdge, "cafe", 5, 24);
    const validatedFlushEast = validateEditedTownSpec(flushIndoorEast, { previous: validatedEdge });
    const compiledFlushEast = compileTownSpec(validatedFlushEast);
    if (edgeAnchor !== undefined) {
      for (const slot of compiledFlushEast.slots.filter((s) => s.kind === "clock-spot")) {
        expect(findTileRoute(compiledFlushEast, edgeAnchor, slot.tile)).not.toBeNull();
      }
    }

    // Flush against an indoor room's north wall along the Clock Tower's south edge (cafe at y = 29).
    const flushIndoorSouth = placeRoom(validatedFlushEast, "cafe", 0, 29);
    expect(() =>
      validateEditedTownSpec(flushIndoorSouth, { previous: validatedFlushEast }),
    ).not.toThrow();
  });

  it("joins an existing buildingGroup, merges two distinct groups when bridged, and re-splits into valid connected groups on remove", () => {
    const expanded = expandTown(DEFAULT_TOWN_SPEC(), "S", 20);
    const wider: TownSpec = { ...expanded, cols: 29 };

    // Build group A: two cafes at (1, 26) and (6, 26).
    const withA1 = placeRoom(wider, "cafe", 1, 26);
    const withA2 = placeRoom(withA1, "cafe", 6, 26);
    const groupA = withA2.rooms.find((room) => room.id === "cafe-1-26")?.buildingGroup;
    expect(groupA).toBeDefined();
    expect(withA2.rooms.find((room) => room.id === "cafe-6-26")?.buildingGroup).toBe(groupA);

    // Build group B: two gyms at (16, 26) and (21, 26).
    const withB1 = placeRoom(withA2, "gym", 16, 26);
    const withB2 = placeRoom(withB1, "gym", 21, 26);
    const groupB = withB2.rooms.find((room) => room.id === "gym-16-26")?.buildingGroup;
    expect(groupB).toBeDefined();
    expect(groupB).not.toBe(groupA);

    // Bridge group A and group B with a library at (11, 26).
    const merged = placeRoom(withB2, "library", 11, 26);
    for (const id of ["cafe-1-26", "cafe-6-26", "library-11-26", "gym-16-26", "gym-21-26"]) {
      expect(merged.rooms.find((room) => room.id === id)?.buildingGroup).toBe(groupA);
    }
    expect(() => validateEditedTownSpec(merged, { previous: wider })).not.toThrow();

    // Remove the bridge: the two 2-room clusters split into two distinct valid connected groups.
    const split = removeRoom(merged, "library-11-26");
    const splitA1 = split.rooms.find((room) => room.id === "cafe-1-26")?.buildingGroup;
    const splitA2 = split.rooms.find((room) => room.id === "cafe-6-26")?.buildingGroup;
    const splitB1 = split.rooms.find((room) => room.id === "gym-16-26")?.buildingGroup;
    const splitB2 = split.rooms.find((room) => room.id === "gym-21-26")?.buildingGroup;
    expect(splitA1).toBe(groupA);
    expect(splitA2).toBe(groupA);
    expect(splitB1).toBeDefined();
    expect(splitB1).toBe(splitB2);
    expect(splitB1).not.toBe(splitA1);
    expect(() => validateEditedTownSpec(split, { previous: wider })).not.toThrow();
  });

  it("joins an existing office buildingGroup cleanly, groups standalone default office on adjacency, and never groups home rooms", () => {
    const fullBase = buildFullCatalogTownSpec(8);
    const withOfficeWing = placeRoom(fullBase, "cafe", 1, 8);
    expect(withOfficeWing.rooms.find((room) => room.id === "cafe-1-8")?.buildingGroup).toBe(
      "office",
    );
    expect(() => validateEditedTownSpec(withOfficeWing, { previous: fullBase })).not.toThrow();
    expect(removeRoom(withOfficeWing, "cafe-1-8")).toEqual(fullBase);

    // On the 24x24 default, placing a room adjacent to office-desks creates a building group and round-trips cleanly.
    const defaultBase = DEFAULT_TOWN_SPEC();
    const withAdjacentLibrary = placeRoom(defaultBase, "library", 6, 11);
    expect(withAdjacentLibrary.rooms.find((room) => room.id === "cafe")?.buildingGroup).toBeDefined();
    expect(withAdjacentLibrary.rooms.find((room) => room.id === "library-6-11")?.buildingGroup).toBe(
      withAdjacentLibrary.rooms.find((room) => room.id === "cafe")?.buildingGroup,
    );
    expect(() => validateEditedTownSpec(withAdjacentLibrary, { previous: defaultBase })).not.toThrow();
    expect(removeRoom(withAdjacentLibrary, "library-6-11")).toEqual(defaultBase);

    // Placing an indoor room directly north of home-1 (12, 11) never groups home-1.
    const expanded = expandTown(defaultBase, "S", 10);
    const withHomeNeighbor = placeRoom(expanded, "cafe", 12, 19);
    expect(findHomeRoom(withHomeNeighbor, "home-1").buildingGroup).toBeUndefined();
    expect(withHomeNeighbor.rooms.find((room) => room.id === "cafe-12-19")?.buildingGroup).toBeUndefined();
  });
});

describe("setPathTile, expandTown, and resetTownSpec", () => {
  it("paints, deduplicates, and erases path tiles purely and round-trips", () => {
    const base = DEFAULT_TOWN_SPEC();
    const tile: TileCoord = { x: 2, y: 17 };
    expect(base.pathTiles.some((t) => tileKey(t) === tileKey(tile))).toBe(false);

    const painted = setPathTile(base, tile, true);
    expect(painted.pathTiles).toHaveLength(base.pathTiles.length + 1);
    expect(setPathTile(painted, tile, true).pathTiles).toHaveLength(painted.pathTiles.length);
    expect(() => validateEditedTownSpec(painted, { previous: base })).not.toThrow();

    const erased = setPathTile(painted, tile, false);
    expect(erased).toEqual(base);
    expect(setPathTile(base, tile, false)).toEqual(base);

    expect(() => setPathTile(base, { x: 1.2, y: 17 }, true)).toThrow(/integer/i);
  });

  it("rejects invalid expandTown directions and amounts outside integers 1-50", () => {
    const base = DEFAULT_TOWN_SPEC();

    for (const badDirection of ["NE", "n", "ALL", "north", "", null, undefined, 42]) {
      expect(() => Reflect.apply(expandTown, undefined, [base, badDirection, 5])).toThrow(
        TownSpecValidationError,
      );
    }

    for (const badAmount of [
      0,
      -1,
      -50,
      51,
      100,
      1.5,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "5",
      null,
      undefined,
    ]) {
      expect(() => Reflect.apply(expandTown, undefined, [base, "S", badAmount])).toThrow(
        TownSpecValidationError,
      );
    }
  });

  it.each([
    { direction: "E" as const, amount: 7, addCols: 7, addRows: 0, dx: 0, dy: 0 },
    { direction: "S" as const, amount: 9, addCols: 0, addRows: 9, dx: 0, dy: 0 },
    { direction: "W" as const, amount: 6, addCols: 6, addRows: 0, dx: 6, dy: 0 },
    { direction: "N" as const, amount: 8, addCols: 0, addRows: 8, dx: 0, dy: 8 },
    { direction: "all" as const, amount: 5, addCols: 10, addRows: 10, dx: 5, dy: 5 },
  ])(
    "expands $direction by $amount preserving relative distances, assigned home plots, decor, paths, and single walkable component",
    ({ direction, amount, addCols, addRows, dx, dy }) => {
      // Build a rich spec with merged building group, assigned home, path tiles, and outdoor decor.
      const baseWithGroup = placeRoom(DEFAULT_TOWN_SPEC(), "library", 6, 11);
      const baseWithPlacedDecor = placeOutdoorDecor(
        placeOutdoorDecor(
          placeOutdoorDecor(baseWithGroup, "flower-bed", 14, 2),
          "tree",
          1,
          0,
        ),
        "lamp-post",
        2,
        0,
      );
      const richSpec: TownSpec = {
        ...baseWithPlacedDecor,
        rooms: baseWithPlacedDecor.rooms.map((room) =>
          room.type === "home" ? { ...room, assignedBotId: "bot-synth-owner" } : room,
        ),
        outdoorDecor: [
          ...baseWithPlacedDecor.outdoorDecor,
          makeDecorTile("yard-oak", 1, 18, "tree"),
          makeDecorTile("street-lamp", 9, 17, "lamp-post"),
        ],
      };
      const snapshotBefore = JSON.stringify(richSpec);

      const expanded = expandTown(richSpec, direction, amount);

      // Pure: original spec is not mutated.
      expect(JSON.stringify(richSpec)).toBe(snapshotBefore);

      // Dimensions grow as specified.
      expect(expanded.cols).toBe(richSpec.cols + addCols);
      expect(expanded.rows).toBe(richSpec.rows + addRows);

      // Every room shifts by (dx, dy) and preserves metadata, buildingGroup, plot, and assignedBotId.
      expect(expanded.rooms).toHaveLength(richSpec.rooms.length);
      for (let i = 0; i < richSpec.rooms.length; i += 1) {
        const before = richSpec.rooms[i];
        const after = expanded.rooms[i];
        expect(before).toBeDefined();
        expect(after).toBeDefined();
        if (before === undefined || after === undefined) {
          continue;
        }
        expect(after.id).toBe(before.id);
        expect(after.type).toBe(before.type);
        expect(after.x).toBe(before.x + dx);
        expect(after.y).toBe(before.y + dy);
        expect(after.label).toBe(before.label);
        expect(after.buildingGroup).toBe(before.buildingGroup);
        if (before.type === "home") {
          expect(after.type).toBe("home");
          if (after.type === "home") {
            expect(after.assignedBotId).toBe("bot-synth-owner");
            expect(after.stage).toBe(before.stage);
            expect(after.plot).toEqual({
              row: before.plot.row,
              col: before.plot.col,
              plotRect: {
                x: before.plot.plotRect.x + dx,
                y: before.plot.plotRect.y + dy,
                width: before.plot.plotRect.width,
                height: before.plot.plotRect.height,
              },
              maxHouseRect: {
                x: before.plot.maxHouseRect.x + dx,
                y: before.plot.maxHouseRect.y + dy,
                width: before.plot.maxHouseRect.width,
                height: before.plot.maxHouseRect.height,
              },
            });
          }
        }
      }

      // Every path tile and outdoor decor origin shifts by (dx, dy).
      expect(expanded.pathTiles).toEqual(
        richSpec.pathTiles.map((tile) => ({ x: tile.x + dx, y: tile.y + dy })),
      );
      expect(expanded.outdoorDecor).toEqual(
        richSpec.outdoorDecor.map((decor) => ({
          ...decor,
          origin: { x: decor.origin.x + dx, y: decor.origin.y + dy },
        })),
      );

      // Pairwise distances between all existing rooms are unchanged.
      for (let i = 0; i < richSpec.rooms.length; i += 1) {
        for (let j = i + 1; j < richSpec.rooms.length; j += 1) {
          const beforeA = richSpec.rooms[i];
          const beforeB = richSpec.rooms[j];
          const afterA = expanded.rooms[i];
          const afterB = expanded.rooms[j];
          if (
            beforeA === undefined ||
            beforeB === undefined ||
            afterA === undefined ||
            afterB === undefined
          ) {
            continue;
          }
          expect(afterB.x - afterA.x).toBe(beforeB.x - beforeA.x);
          expect(afterB.y - afterA.y).toBe(beforeB.y - beforeA.y);
        }
      }

      // Passes validateEditedTownSpec (including one walkable component / no stranded bots).
      const validated = validateEditedTownSpec(expanded, { previous: richSpec });
      expect(validated).toEqual(expanded);

      const compiled = compileTownSpec(validated);
      const anchor = compiled.slots[0]?.tile;
      expect(anchor).toBeDefined();
      if (anchor !== undefined) {
        for (const slot of compiled.slots) {
          expect(findTileRoute(compiled, anchor, slot.tile)).not.toBeNull();
        }
        for (const room of validated.rooms) {
          const rect = roomRect(room);
          for (const door of ROOM_CATALOG[room.type].doorEdges) {
            const { inner } = resolveDoorEdgeTiles(rect, door);
            expect(findTileRoute(compiled, anchor, inner)).not.toBeNull();
          }
        }
      }
    },
  );

  it("supports boundary expand amounts 1 and 50 across every direction", () => {
    const base = DEFAULT_TOWN_SPEC();
    expect(MIN_EXPAND_AMOUNT).toBe(1);
    expect(MAX_EXPAND_AMOUNT).toBe(50);

    for (const direction of EXPAND_DIRECTIONS satisfies readonly ExpandDirection[]) {
      const byOne = expandTown(base, direction, MIN_EXPAND_AMOUNT);
      expect(() => validateEditedTownSpec(byOne, { previous: base })).not.toThrow();
    }

    const byFiftyAll = expandTown(base, "all", MAX_EXPAND_AMOUNT);
    expect(byFiftyAll.cols).toBe(base.cols + 100);
    expect(byFiftyAll.rows).toBe(base.rows + 100);
    expect(byFiftyAll.rooms[0]?.x).toBe((base.rooms[0]?.x ?? 0) + 50);
    expect(byFiftyAll.rooms[0]?.y).toBe((base.rooms[0]?.y ?? 0) + 50);
    expect(() => validateEditedTownSpec(byFiftyAll, { previous: base })).not.toThrow();
  });

  it("resetTownSpec and validateResetTownSpec build and validate the exact 24x24 Schema 4 default town and default size", () => {
    const base = DEFAULT_FREEFORM_TOWN_SPEC();
    const expanded = expandFreeformTown(base, "S", 20);
    const wider: FreeformTownSpec = { ...expanded, cols: base.cols + 6 };
    const edited = setFreeformPathTile(stampRoom(wider, "library", 1, 17), { x: 2, y: 23 }, true);

    const reset = resetTownSpec();
    expect(reset).toEqual(base);
    expect(reset.cols).toBe(24);
    expect(reset.rows).toBe(24);
    expect(reset.rows).toBeLessThan(edited.rows);
    expect(reset.cols).toBeLessThan(edited.cols);

    // Normal edit validation still rejects shrinking back to the default spec.
    expect(() => validateEditedFreeformTownSpec(reset, { previous: edited })).toThrow(
      /cannot shrink/i,
    );

    // Explicit reset validation builds and validates the exact 24x24 Schema 4 default (including single walkable component).
    expect(validateResetTownSpec()).toEqual(base);

    // Verify every catalog room type (including home) is assignable to PlaceableRoomTypeId.
    const allCatalogTypes: readonly PlaceableRoomTypeId[] = Object.values(ROOM_CATALOG).map(
      (def) => def.type,
    );
    expect(allCatalogTypes).toContain("home");
    for (const type of allCatalogTypes) {
      expect(ROOM_CATALOG[type].type).toBe(type);
    }
  });
});

function captureValidationError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("Expected function to throw");
}

function captureTypedValidationError(fn: () => unknown): TownSpecValidationError {
  const error = captureValidationError(fn);
  if (!(error instanceof TownSpecValidationError)) {
    throw new Error("Expected TownSpecValidationError");
  }
  return error;
}

describe("formatTownValidationError", () => {
  it("maps every validator rule to friendly user text without internal room ids or coordinates", () => {
    const base = DEFAULT_TOWN_SPEC();
    const context: ValidateEditedTownContext = { previous: base };

    // 1. Overlapping rooms (named Office, numbered Home, and unlabeled newly-placed room).
    const overlapOffice = captureValidationError(() =>
      validateEditedTownSpec(placeRoom(base, "post-office", 1, 5), context),
    );
    expect(formatTownValidationError(overlapOffice)).toBe("Overlaps the Office");

    const overlapHome = captureValidationError(() =>
      validateEditedTownSpec(placeRoom(base, "cafe", 12, 11), context),
    );
    expect(formatTownValidationError(overlapHome)).toBe("Overlaps Home 1");

    const withUnlabeledLibrary = placeRoom(base, "library", 1, 17);
    const overlapUnlabeled = captureValidationError(() =>
      validateEditedTownSpec(placeRoom(withUnlabeledLibrary, "post-office", 1, 17), {
        previous: withUnlabeledLibrary,
      }),
    );
    expect(formatTownValidationError(overlapUnlabeled)).toBe("Overlaps the Library");

    // 2. Out of bounds (room, home plot, path, and outdoor decor).
    const roomOutOfBounds = captureValidationError(() =>
      validateEditedTownSpec(placeRoom(base, "post-office", base.cols - 2, base.rows - 2), context),
    );
    expect(formatTownValidationError(roomOutOfBounds)).toBe(
      "Outside the map — expand the map first",
    );

    const homePlotOutOfBounds = captureValidationError(() =>
      validateEditedTownSpec(placeRoom(base, "home", base.cols - 7, 16), context),
    );
    expect(formatTownValidationError(homePlotOutOfBounds)).toBe(
      "Outside the map — expand the map first",
    );

    const pathOutOfBounds = captureValidationError(() =>
      validateEditedTownSpec(setPathTile(base, { x: base.cols, y: 10 }, true), context),
    );
    expect(formatTownValidationError(pathOutOfBounds)).toBe(
      "Outside the map — expand the map first",
    );

    const decorOutOfBounds = captureValidationError(() =>
      validateEditedTownSpec(
        { ...base, outdoorDecor: [...base.outdoorDecor, makeDecorTile("oob-tree", base.cols, 1)] },
        context,
      ),
    );
    expect(formatTownValidationError(decorOutOfBounds)).toBe(
      "Outside the map — expand the map first",
    );

    // 3. Map cannot shrink (rows or cols).
    const expanded = expandTown(base, "S", 10);
    const shrunkRows = captureValidationError(() =>
      validateEditedTownSpec({ ...expanded, rows: expanded.rows - 1 }, { previous: expanded }),
    );
    expect(formatTownValidationError(shrunkRows)).toBe("The map can't shrink");

    const wider: TownSpec = { ...base, cols: base.cols + 4 };
    const shrunkCols = captureValidationError(() =>
      validateEditedTownSpec({ ...wider, cols: wider.cols - 1 }, { previous: wider }),
    );
    expect(formatTownValidationError(shrunkCols)).toBe("The map can't shrink");

    // 4. Outdoor decor inside a home is rejected as decor-in-room (no 7x7 home reserve in the live model).
    const decorInHomeErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "flower-bed", 13, 12), context),
    );
    expect(formatTownValidationError(decorInHomeErr)).toBe(
      "Can't place a flowerbed inside Home 1",
    );

    // 5. Unreachable slots/doorways (walled-off Office + caged corridor) and decor inside doorway tile.
    const officeRoom = base.rooms.find((room) => room.id === "office-desks");
    if (officeRoom === undefined) {
      throw new Error("Expected office-desks in default spec");
    }
    const officeFenceTiles: readonly TileCoord[] = [
      { x: 1, y: 8 },
      { x: 2, y: 8 },
      { x: 3, y: 8 },
      { x: 4, y: 8 },
      { x: 5, y: 8 },
      { x: 6, y: 8 },
      { x: 7, y: 8 },
      { x: 9, y: 8 },
      { x: 10, y: 1 },
      { x: 10, y: 2 },
      { x: 10, y: 3 },
      { x: 10, y: 4 },
      { x: 10, y: 5 },
      { x: 10, y: 6 },
      { x: 10, y: 7 },
    ];
    const officeFenceKeys = new Set(officeFenceTiles.map(tileKey));
    const walledOfficeBase: TownSpec = {
      ...base,
      rooms: [...base.rooms.filter((room) => room.id !== "office-desks"), officeRoom],
      pathTiles: base.pathTiles.filter((tile) => !officeFenceKeys.has(tileKey(tile))),
    };
    const walledOfficeErr = captureValidationError(() =>
      validateEditedTownSpec(
        {
          ...walledOfficeBase,
          outdoorDecor: [
            ...walledOfficeBase.outdoorDecor,
            ...officeFenceTiles.map((tile, index) =>
              makeDecorTile(`office-fence-${index}`, tile.x, tile.y),
            ),
          ],
        },
        { previous: walledOfficeBase },
      ),
    );
    expect(formatTownValidationError(walledOfficeErr)).toBe(
      "Would leave a bot unable to reach the Office",
    );

    const doorTileDecorErr = captureValidationError(() =>
      validateEditedTownSpec(
        { ...base, outdoorDecor: [...base.outdoorDecor, makeDecorTile("door-blocker", 6, 7)] },
        context,
      ),
    );
    expect(formatTownValidationError(doorTileDecorErr)).toBe(
      "Can't place a tree inside the Office",
    );

    const cagedCorridorErr = captureValidationError(() =>
      validateEditedTownSpec(makeCagedCorridorSpec(expanded), { previous: expanded }),
    );
    expect(formatTownValidationError(cagedCorridorErr)).toBe(
      "Would leave a bot unable to reach the Corridor",
    );

    // 8. Outdoor decor overlapping existing decor vs overlapping an indoor seat.
    const blockedByTreeErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "flower-bed", 0, 0), context),
    );
    expect(formatTownValidationError(blockedByTreeErr)).toBe("Overlaps a tree");

    const withGrassLamp = placeOutdoorDecor(base, "lamp-post", 1, 0);
    const blockedByLampErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(withGrassLamp, "tree", 1, 0), {
        previous: withGrassLamp,
      }),
    );
    expect(formatTownValidationError(blockedByLampErr)).toBe("Overlaps a lamp post");

    const withGrassFlowers = placeOutdoorDecor(base, "flower-bed", 1, 0);
    const blockedByFlowersErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(withGrassFlowers, "tree", 1, 0), {
        previous: withGrassFlowers,
      }),
    );
    expect(formatTownValidationError(blockedByFlowersErr)).toBe("Overlaps a flowerbed");

    const treeOnCafeSeatErr = captureValidationError(() =>
      validateEditedTownSpec(
        { ...base, outdoorDecor: [...base.outdoorDecor, makeDecorTile("tree-blocker", 2, 12)] },
        context,
      ),
    );
    expect(formatTownValidationError(treeOnCafeSeatErr)).toBe(
      "Can't place a tree inside the Café",
    );

    const lampOnCafeSeatErr = captureValidationError(() =>
      validateEditedTownSpec(
        {
          ...base,
          outdoorDecor: [
            ...base.outdoorDecor,
            makeDecorTile("lamp-blocker", 2, 12, "lamp-post"),
          ],
        },
        context,
      ),
    );
    expect(formatTownValidationError(lampOnCafeSeatErr)).toBe(
      "Can't place a lamp post inside the Café",
    );

    const flowersOnCafeSeatErr = captureValidationError(() =>
      validateEditedTownSpec(
        {
          ...base,
          outdoorDecor: [
            ...base.outdoorDecor,
            makeDecorTile("flower-blocker", 2, 12, "flower-bed"),
          ],
        },
        context,
      ),
    );
    expect(formatTownValidationError(flowersOnCafeSeatErr)).toBe(
      "Can't place a flowerbed inside the Café",
    );

    // 9. Disconnected building group.
    const disconnectedGroupErr = captureValidationError(() =>
      validateEditedTownSpec(
        {
          ...base,
          rooms: base.rooms.map((room) =>
            room.id === "cafe" || room.id === "office-desks"
              ? { ...room, buildingGroup: "split-group" }
              : room,
          ),
        },
        context,
      ),
    );
    expect(formatTownValidationError(disconnectedGroupErr)).toBe(
      "Connected rooms must stay touching",
    );

    // 10. Room-furniture overlap fallback detail.
    expect(
      formatTownValidationError(
        new TownSpecValidationError('Slot "cafe-seat-1" is blocked by furniture "desk-1"', {
          code: "blocked-by-furniture",
          roomType: "cafe",
          roomLabel: "Café",
        }),
      ),
    ).toBe("Would leave a bot unable to reach the Café");
    expect(
      formatTownValidationError(
        new TownSpecValidationError('Furniture "a" overlaps "b"', {
          code: "blocked-by-furniture",
        }),
      ),
    ).toBe("Overlaps existing furniture");

    // 11. Duplicate bot home assignment across two homes.
    const twoHomes = placeRoom(base, "home", 1, 16);
    const duplicateHomeErr = captureValidationError(() =>
      validateEditedTownSpec(
        assignHomeBot(assignHomeBot(twoHomes, "home-1", "bot-synth-dup"), "home-1-16", "bot-synth-dup"),
        context,
      ),
    );
    expect(formatTownValidationError(duplicateHomeErr)).toBe(
      "That bot is already assigned to another home",
    );

    // 12. 256-tile cap error formatting.
    const tooLargeErr = captureValidationError(() =>
      expandTown(expandTown(expandTown(base, "all", 50), "all", 50), "all", 50),
    );
    expect(formatTownValidationError(tooLargeErr)).toBe("The map can't be bigger than 256×256");

    // 13. Single-instance room limit (CEO Office).
    const expandedForCeo = expandTown(base, "E", 10);
    const withOneCeo = placeRoom(expandedForCeo, "ceo-office", 24, 1);
    expect(() =>
      validateEditedTownSpec(withOneCeo, { previous: expandedForCeo }),
    ).not.toThrow();

    const secondCeoPlaceErr = captureValidationError(() =>
      placeRoom(withOneCeo, "ceo-office", 24, 10),
    );
    expect(secondCeoPlaceErr).toBeInstanceOf(TownSpecValidationError);
    if (secondCeoPlaceErr instanceof TownSpecValidationError) {
      expect(secondCeoPlaceErr.code).toBe("room-limit-exceeded");
    }
    expect(formatTownValidationError(secondCeoPlaceErr)).toBe(
      "Only one CEO Office is allowed per town",
    );

    const duplicateCeoEditErr = captureValidationError(() =>
      validateEditedTownSpec(
        {
          ...withOneCeo,
          rooms: [
            ...withOneCeo.rooms,
            { id: "ceo-office-second", type: "ceo-office", x: 24, y: 10 },
          ],
        },
        { previous: withOneCeo },
      ),
    );
    expect(duplicateCeoEditErr).toBeInstanceOf(TownSpecValidationError);
    if (duplicateCeoEditErr instanceof TownSpecValidationError) {
      expect(duplicateCeoEditErr.code).toBe("room-limit-exceeded");
    }
    expect(formatTownValidationError(duplicateCeoEditErr)).toBe(
      "Only one CEO Office is allowed per town",
    );

    // Removing the CEO Office allows placing a new one.
    const withoutCeo = removeRoom(withOneCeo, "ceo-office-24-1");
    const replacedCeo = placeRoom(withoutCeo, "ceo-office", 24, 10);
    expect(() => validateEditedTownSpec(replacedCeo, { previous: withoutCeo })).not.toThrow();

    // 14. Single-instance room limit (Usage Vault, outdoor no-wall plaza).
    const withOneVault = placeRoom(expandedForCeo, "usage-vault", 24, 1);
    expect(() =>
      validateEditedTownSpec(withOneVault, { previous: expandedForCeo }),
    ).not.toThrow();
    expect(
      withOneVault.rooms.find((room) => room.type === "usage-vault")?.buildingGroup,
    ).toBeUndefined();

    const secondVaultPlaceErr = captureValidationError(() =>
      placeRoom(withOneVault, "usage-vault", 24, 10),
    );
    expect(secondVaultPlaceErr).toBeInstanceOf(TownSpecValidationError);
    if (secondVaultPlaceErr instanceof TownSpecValidationError) {
      expect(secondVaultPlaceErr.code).toBe("room-limit-exceeded");
    }
    expect(formatTownValidationError(secondVaultPlaceErr)).toBe(
      "Only one Usage Vault is allowed per town",
    );

    const duplicateVaultEditErr = captureValidationError(() =>
      validateEditedTownSpec(
        {
          ...withOneVault,
          rooms: [
            ...withOneVault.rooms,
            { id: "usage-vault-second", type: "usage-vault", x: 24, y: 10 },
          ],
        },
        { previous: withOneVault },
      ),
    );
    expect(duplicateVaultEditErr).toBeInstanceOf(TownSpecValidationError);
    if (duplicateVaultEditErr instanceof TownSpecValidationError) {
      expect(duplicateVaultEditErr.code).toBe("room-limit-exceeded");
    }
    expect(formatTownValidationError(duplicateVaultEditErr)).toBe(
      "Only one Usage Vault is allowed per town",
    );

    const withoutVault = removeRoom(withOneVault, "usage-vault-24-1");
    const replacedVault = placeRoom(withoutVault, "usage-vault", 24, 10);
    expect(() => validateEditedTownSpec(replacedVault, { previous: withoutVault })).not.toThrow();
  });

  it("assigns and unassigns a bot on a specific home cleanly and rejects invalid targets", () => {
    const base = placeRoom(DEFAULT_TOWN_SPEC(), "home", 1, 16);
    const assigned = assignHomeBot(base, "home-1", "bot-synth-alpha");
    expect(findHomeRoom(base, "home-1").assignedBotId).toBeUndefined();
    expect(findHomeRoom(assigned, "home-1").assignedBotId).toBe("bot-synth-alpha");
    expect(findHomeRoom(assigned, "home-1-16").assignedBotId).toBeUndefined();
    expect(() => validateEditedTownSpec(assigned, { previous: base })).not.toThrow();

    const unassigned = assignHomeBot(assigned, "home-1", null);
    expect(findHomeRoom(unassigned, "home-1").assignedBotId).toBeUndefined();
    expect(Object.hasOwn(findHomeRoom(unassigned, "home-1"), "assignedBotId")).toBe(false);
    expect(() => validateEditedTownSpec(unassigned, { previous: assigned })).not.toThrow();

    expect(() => assignHomeBot(base, "cafe", "bot-synth-alpha")).toThrow(TownSpecValidationError);
    expect(() => assignHomeBot(base, "missing-home", "bot-synth-alpha")).toThrow(
      TownSpecValidationError,
    );
    expect(() => assignHomeBot(base, "home-1", "   ")).toThrow(TownSpecValidationError);
  });

  it("caps expandTown and validateEditedTownSpec at 256x256: two all x 50 expands succeed, a third fails", () => {
    const base = DEFAULT_TOWN_SPEC();
    const first = expandTown(base, "all", 50);
    expect({ cols: first.cols, rows: first.rows }).toEqual({ cols: 124, rows: 124 });
    expect(() => validateEditedTownSpec(first, { previous: base })).not.toThrow();

    const second = expandTown(first, "all", 50);
    expect({ cols: second.cols, rows: second.rows }).toEqual({ cols: 224, rows: 224 });
    expect(() => validateEditedTownSpec(second, { previous: first })).not.toThrow();

    // Third all x 50 (324x324) is rejected with map-too-large.
    let thirdError: unknown;
    try {
      expandTown(second, "all", 50);
    } catch (error) {
      thirdError = error;
    }
    expect(thirdError).toBeInstanceOf(TownSpecValidationError);
    if (thirdError instanceof TownSpecValidationError) {
      expect(thirdError.code).toBe("map-too-large");
    }
    expect(formatTownValidationError(thirdError)).toBe("The map can't be bigger than 256×256");

    // Exact 256 boundary succeeds; +1 in any direction fails.
    const exactMax = expandTown(expandTown(second, "E", 32), "S", 32);
    expect({ cols: exactMax.cols, rows: exactMax.rows }).toEqual({
      cols: MAX_TOWN_SIDE,
      rows: MAX_TOWN_SIDE,
    });
    expect(() => validateEditedTownSpec(exactMax, { previous: second })).not.toThrow();

    for (const direction of EXPAND_DIRECTIONS) {
      expect(() => expandTown(exactMax, direction, 1)).toThrow(TownSpecValidationError);
    }

    // Direct oversized TownSpec is also rejected by validateEditedTownSpec.
    expect(() =>
      validateEditedTownSpec({ ...exactMax, cols: MAX_TOWN_SIDE + 1 }, { previous: exactMax }),
    ).toThrow(TownSpecValidationError);
    expect(() =>
      validateEditedTownSpec({ ...exactMax, rows: MAX_TOWN_SIDE + 1 }, { previous: exactMax }),
    ).toThrow(TownSpecValidationError);
  });

  it("falls back to a generic friendly line on unknown failures without leaking raw ids or stacks", () => {
    const structuralError = new TownSpecValidationError(
      'Duplicate room id "post-office-1-5" at (1,5)',
    );
    expect(formatTownValidationError(structuralError)).toBe("Can't make that change here");
    expect(formatTownValidationError(structuralError, "Cannot place room here")).toBe(
      "Cannot place room here",
    );

    const rawError = new Error(
      'Room "office-desks" crashed\n    at validateTownSpec (/src/world/townSpec.ts:563:15)',
    );
    const formattedRaw = formatTownValidationError(rawError);
    expect(formattedRaw).toBe("Can't make that change here");
    expect(formattedRaw).not.toContain("office-desks");
    expect(formattedRaw).not.toContain("townSpec.ts");

    expect(formatTownValidationError("raw-id-string")).toBe("Can't make that change here");
    expect(formatTownValidationError(null)).toBe("Can't make that change here");
    expect(formatTownValidationError(undefined)).toBe("Can't make that change here");
  });
});

describe("placeOutdoorDecor and removeOutdoorDecor", () => {
  it("places trees, flower-beds, and lamp-posts on grass, outer home yard, and Park (grass and plaza) with deterministic ids and no mutation", () => {
    const base = DEFAULT_TOWN_SPEC();
    const snapshot = JSON.stringify(base);
    const baseDecorCount = base.outdoorDecor.length;

    const placeableKinds: readonly OutdoorDecorKind[] = [
      "tree",
      "flower-bed",
      "lamp-post",
    ];
    expect(placeableKinds).toEqual(["tree", "flower-bed", "lamp-post"]);

    // Grass tile at (1, 0) + Park grass at (14, 2) + Park grass flower-bed at (15, 2) + Park plaza at (16, 3) + outer 8x8 home yard strip at (19, 12) + grass lamp-post at (2, 0).
    const withGrassTree = placeOutdoorDecor(base, "tree", 1, 0);
    expect(JSON.stringify(base)).toBe(snapshot);
    expect(withGrassTree.outdoorDecor.slice(baseDecorCount)).toEqual([
      {
        id: "tree-1-0",
        kind: "tree",
        origin: { x: 1, y: 0 },
        footprint: { width: 1, height: 1 },
        facing: "south",
      },
    ]);

    const withAll = placeOutdoorDecor(
      placeOutdoorDecor(
        placeOutdoorDecor(
          placeOutdoorDecor(
            placeOutdoorDecor(withGrassTree, "tree", 14, 2),
            "flower-bed",
            15,
            2,
          ),
          "flower-bed",
          16,
          3,
        ),
        "tree",
        19,
        12,
      ),
      "lamp-post",
      2,
      0,
    );

    expect(withAll.outdoorDecor.slice(baseDecorCount).map((item) => item.id)).toEqual([
      "tree-1-0",
      "tree-14-2",
      "flower-bed-15-2",
      "flower-bed-16-3",
      "tree-19-12",
      "lamp-post-2-0",
    ]);

    const validated = validateEditedTownSpec(withAll, { previous: base });
    expect(validated).toEqual(withAll);

    const compiled = compileTownSpec(validated);
    for (const item of validated.outdoorDecor) {
      const compiledFurniture = compiled.furniture.find((f) => f.id === item.id);
      expect(compiledFurniture).toEqual({
        id: item.id,
        kind: item.kind,
        origin: item.origin,
        footprint: { width: 1, height: 1 },
        facing: "south",
      });
      expect(compiled.walkableTileKeys.has(tileKey(item.origin))).toBe(false);
    }

    // Numeric collision suffix works both on direct repeated id and after expandTown shifts an existing item away.
    const dupDirect = placeOutdoorDecor(withGrassTree, "tree", 1, 0);
    expect(dupDirect.outdoorDecor[dupDirect.outdoorDecor.length - 1]?.id).toBe("tree-1-0-2");
    const tripDirect = placeOutdoorDecor(dupDirect, "tree", 1, 0);
    expect(tripDirect.outdoorDecor[tripDirect.outdoorDecor.length - 1]?.id).toBe("tree-1-0-3");

    const expandedWest = expandTown(withGrassTree, "W", 5);
    const shiftedAndReplaced = placeOutdoorDecor(expandedWest, "tree", 1, 0);
    expect(shiftedAndReplaced.outdoorDecor.slice(baseDecorCount)).toEqual([
      {
        id: "tree-1-0",
        kind: "tree",
        origin: { x: 6, y: 0 },
        footprint: { width: 1, height: 1 },
        facing: "south",
      },
      {
        id: "tree-1-0-2",
        kind: "tree",
        origin: { x: 1, y: 0 },
        footprint: { width: 1, height: 1 },
        facing: "south",
      },
    ]);
    expect(() =>
      validateEditedTownSpec(shiftedAndReplaced, { previous: expandedWest }),
    ).not.toThrow();
  });

  it("accepts lamp-post with tree/flower-bed validation rules, and rejects unknown decor kinds and non-integer coordinates in placeOutdoorDecor", () => {
    const base = DEFAULT_TOWN_SPEC();
    const context: ValidateEditedTownContext = { previous: base };

    // Lamp-post is placeable on grass and Park with 1x1 south footprint and deterministic collision suffix.
    const withLamp = placeOutdoorDecor(base, "lamp-post", 1, 0);
    const placedLamp = withLamp.outdoorDecor[withLamp.outdoorDecor.length - 1];
    expect(placedLamp).toEqual({
      id: "lamp-post-1-0",
      kind: "lamp-post",
      origin: { x: 1, y: 0 },
      footprint: { width: 1, height: 1 },
      facing: "south",
    });
    const validatedLamp = validateEditedTownSpec(withLamp, context);
    expect(validatedLamp).toEqual(withLamp);
    expect(compileTownSpec(validatedLamp).walkableTileKeys.has(tileKey({ x: 1, y: 0 }))).toBe(false);

    const dupLamp = placeOutdoorDecor(withLamp, "lamp-post", 1, 0);
    expect(dupLamp.outdoorDecor[dupLamp.outdoorDecor.length - 1]?.id).toBe("lamp-post-1-0-2");

    const lampInPark = placeOutdoorDecor(base, "lamp-post", 14, 2);
    expect(() => validateEditedTownSpec(lampInPark, context)).not.toThrow();

    // Same validation rules as tree/flower-bed: rejected in indoor rooms, on paths, on reserves, on seats/furniture/decor.
    const lampInOfficeErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "lamp-post", 1, 2), context),
    );
    expect(formatTownValidationError(lampInOfficeErr)).toBe(
      "Can't place a lamp post inside the Office",
    );

    const lampOnPathErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "lamp-post", 5, 9), context),
    );
    expect(formatTownValidationError(lampOnPathErr)).toBe("Can't place a lamp post on a path");

    // No 7x7 home reserve in the live model: grass outside Home 1's 5x5 footprint is allowed,
    // while placing a lamp post inside Home 1 itself is rejected.
    expect(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "lamp-post", 17, 16), context),
    ).not.toThrow();
    const lampInHomeErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "lamp-post", 13, 12), context),
    );
    expect(formatTownValidationError(lampInHomeErr)).toBe(
      "Can't place a lamp post inside Home 1",
    );

    const lampOnBenchErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "lamp-post", 16, 1), context),
    );
    expect(formatTownValidationError(lampOnBenchErr)).toBe("Overlaps a seat");

    const lampOnLampErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(withLamp, "lamp-post", 1, 0), {
        previous: withLamp,
      }),
    );
    expect(formatTownValidationError(lampOnLampErr)).toBe("Overlaps a lamp post");

    // Unknown kinds and non-integer coordinates stay rejected.
    for (const badKind of ["fountain", "bench", "", null, undefined, 42]) {
      expect(() => Reflect.apply(placeOutdoorDecor, undefined, [base, badKind, 1, 0])).toThrow(
        TownSpecValidationError,
      );
    }

    expect(() => placeOutdoorDecor(base, "tree", 1.5, 0)).toThrow(TownSpecValidationError);
    expect(() => placeOutdoorDecor(base, "flower-bed", 0, Number.NaN)).toThrow(
      TownSpecValidationError,
    );
    expect(() => placeOutdoorDecor(base, "lamp-post", 1.5, 0)).toThrow(TownSpecValidationError);
    expect(() => placeOutdoorDecor(base, "tree", Number.POSITIVE_INFINITY, 0)).toThrow(
      TownSpecValidationError,
    );
  });

  it("rejects decor on indoor/corridor interiors, path floors (pathTiles and room overrides), home 7x7 reserves, out of bounds, furniture, slots, other decor, and when stranding bots with friendly messages", () => {
    const base = DEFAULT_TOWN_SPEC();
    const context: ValidateEditedTownContext = { previous: base };

    // 1. Indoor room interiors (Office empty floor at (1, 2) and Café empty floor at (4, 14)).
    const inOfficeErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "tree", 1, 2), context),
    );
    expect(inOfficeErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(inOfficeErr)).toBe("Can't place a tree inside the Office");
    expect(formatTownValidationError(inOfficeErr)).not.toMatch(/office-desks|tree-1-2/);

    const inCafeErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "flower-bed", 4, 14), context),
    );
    expect(inCafeErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(inCafeErr)).toBe(
      "Can't place a flowerbed inside the Café",
    );
    expect(formatTownValidationError(inCafeErr)).not.toMatch(/flower-bed-4-14/);

    // 2. Corridor interior.
    const expanded = expandTown(base, "S", 10);
    const withCorridor = placeRoom(expanded, "corridor", 12, 24);
    const inCorridorErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(withCorridor, "tree", 12, 28), {
        previous: withCorridor,
      }),
    );
    expect(inCorridorErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(inCorridorErr)).toBe(
      "Can't place a tree inside the Corridor",
    );
    expect(formatTownValidationError(inCorridorErr)).not.toMatch(/corridor-12-24|tree-12-28/);

    // 3. Exterior pathTiles (boulevard y=9 and avenue x=10).
    const onBoulevardErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "tree", 5, 9), context),
    );
    expect(onBoulevardErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(onBoulevardErr)).toBe("Can't place a tree on a path");
    expect(formatTownValidationError(onBoulevardErr)).not.toMatch(/tree-5-9/);

    const onAvenueErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "flower-bed", 10, 5), context),
    );
    expect(onAvenueErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(onAvenueErr)).toBe("Can't place a flowerbed on a path");

    // 4. Room floorOverride with floor "path" (Park west path (13, 4) and Park north path (17, 1)).
    const onParkWestPathErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "tree", 13, 4), context),
    );
    expect(onParkWestPathErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(onParkWestPathErr)).toBe("Can't place a tree on a path");

    const onParkNorthPathErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "flower-bed", 17, 1), context),
    );
    expect(onParkNorthPathErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(onParkNorthPathErr)).toBe(
      "Can't place a flowerbed on a path",
    );

    // 5. Painting a path onto an existing tree or placing an indoor room onto an existing tree fails cleanly.
    const withTree = placeOutdoorDecor(base, "tree", 1, 0);
    const pathOnTreeErr = captureValidationError(() =>
      validateEditedTownSpec(setPathTile(withTree, { x: 1, y: 0 }, true), { previous: withTree }),
    );
    expect(pathOnTreeErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(pathOnTreeErr)).toBe("Can't place a tree on a path");
    expect(formatTownValidationError(pathOnTreeErr)).not.toMatch(/tree-1-0/);

    const withSouthTree = placeOutdoorDecor(base, "tree", 4, 20);
    const roomOnTreeFloorErr = captureValidationError(() =>
      validateEditedTownSpec(placeRoom(withSouthTree, "cafe", 1, 17), {
        previous: withSouthTree,
      }),
    );
    expect(roomOnTreeFloorErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(roomOnTreeFloorErr)).toBe(
      "Can't place a tree inside the Café",
    );

    // 6. Inside a 5x5 home (decor on indoor home furniture/floor is rejected; grass outside the 5x5 home is allowed).
    expect(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "tree", 17, 16), context),
    ).not.toThrow();

    const insideHomeErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "flower-bed", 13, 14), context),
    );
    expect(insideHomeErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(insideHomeErr)).toBe(
      "Can't place a flowerbed inside Home 1",
    );
    expect(formatTownValidationError(insideHomeErr)).not.toMatch(/home-1|flower-bed-13-14/);

    // 7. Out of bounds (negative and past far edges).
    for (const [x, y] of [
      [-1, 0],
      [0, -1],
      [base.cols, 0],
      [0, base.rows],
    ] as const) {
      const oobErr = captureValidationError(() =>
        validateEditedTownSpec(placeOutdoorDecor(base, "tree", x, y), context),
      );
      expect(oobErr).toBeInstanceOf(TownSpecValidationError);
      expect(formatTownValidationError(oobErr)).toBe("Outside the map — expand the map first");
    }

    // 8. Occupied by furniture (Park fountain at (17, 4)).
    const onFountainErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "flower-bed", 17, 4), context),
    );
    expect(onFountainErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(onFountainErr)).toBe("Overlaps existing furniture");
    expect(formatTownValidationError(onFountainErr)).not.toMatch(/fountain|flower-bed-17-4/);

    // 9. Occupied by a slot (Park bench seat at (16, 1)).
    const onBenchErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "flower-bed", 16, 1), context),
    );
    expect(onBenchErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(onBenchErr)).toBe("Overlaps a seat");
    expect(formatTownValidationError(onBenchErr)).not.toMatch(/bench-1|flower-bed-16-1/);

    // 10. Occupied by other decor (flower-bed on tree, tree on flower-bed, tree on lamp-post).
    const flowerOnTreeErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(withTree, "flower-bed", 1, 0), {
        previous: withTree,
      }),
    );
    expect(flowerOnTreeErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(flowerOnTreeErr)).toBe("Overlaps a tree");

    const withFlower = placeOutdoorDecor(base, "flower-bed", 14, 2);
    const treeOnFlowerErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(withFlower, "tree", 14, 2), {
        previous: withFlower,
      }),
    );
    expect(treeOnFlowerErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(treeOnFlowerErr)).toBe("Overlaps a flowerbed");

    const withLamp = placeOutdoorDecor(base, "lamp-post", 2, 0);
    const treeOnLampErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(withLamp, "tree", 2, 0), { previous: withLamp }),
    );
    expect(treeOnLampErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(treeOnLampErr)).toBe("Overlaps a lamp post");

    // 11. Walkability: sealing the last opening around a corridor with placeOutdoorDecor strands it.
    let almostCaged = withCorridor;
    for (let y = 24; y < 33; y += 1) {
      almostCaged = placeOutdoorDecor(almostCaged, "tree", 11, y);
      almostCaged = placeOutdoorDecor(almostCaged, "tree", 13, y);
    }
    almostCaged = placeOutdoorDecor(almostCaged, "tree", 12, 23);
    expect(() => validateEditedTownSpec(almostCaged, { previous: withCorridor })).not.toThrow();

    const sealedErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(almostCaged, "tree", 12, 33), {
        previous: almostCaged,
      }),
    );
    expect(sealedErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(sealedErr)).toBe(
      "Would leave a bot unable to reach the Corridor",
    );
  });

  it("reports indoor room reason when placing a tree on an Office desk tile", () => {
    const base = DEFAULT_TOWN_SPEC();
    const context: ValidateEditedTownContext = { previous: base };

    // Office is at (1, 1); desk-1 sits at (3, 2).
    const onOfficeDeskErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "tree", 3, 2), context),
    );
    expect(onOfficeDeskErr).toBeInstanceOf(TownSpecValidationError);
    const reason = formatTownValidationError(onOfficeDeskErr);
    expect(reason).toBe("Can't place a tree inside the Office");
    expect(reason).not.toMatch(/office-desks|desk-1|tree-3-2/);
  });

  it("reports indoor room reason when placing a tree on an Office seat tile", () => {
    const base = DEFAULT_TOWN_SPEC();
    const context: ValidateEditedTownContext = { previous: base };

    // Office is at (1, 1); desk-seat-1 sits at (2, 2).
    const onOfficeSeatErr = captureValidationError(() =>
      validateEditedTownSpec(placeOutdoorDecor(base, "tree", 2, 2), context),
    );
    expect(onOfficeSeatErr).toBeInstanceOf(TownSpecValidationError);
    const reason = formatTownValidationError(onOfficeSeatErr);
    expect(reason).toBe("Can't place a tree inside the Office");
    expect(reason).not.toMatch(/office-desks|desk-seat-1|tree-2-2/);
  });

  it("removes a targeted outdoor decor item cleanly (including lamp-post), preserves everything else, and rejects missing ids", () => {
    const base = DEFAULT_TOWN_SPEC();
    const baseDecorCount = base.outdoorDecor.length;
    const withTree = placeOutdoorDecor(base, "tree", 1, 0);
    const withTreeAndFlowers = placeOutdoorDecor(withTree, "flower-bed", 14, 2);
    const withLampToo = placeOutdoorDecor(withTreeAndFlowers, "lamp-post", 2, 0);
    const snapshot = JSON.stringify(withLampToo);

    // Removing one decor item leaves all other decor, rooms, and paths untouched and does not mutate input.
    const afterRemovingFlowers = removeOutdoorDecor(withLampToo, "flower-bed-14-2");
    expect(JSON.stringify(withLampToo)).toBe(snapshot);
    expect(afterRemovingFlowers.outdoorDecor.slice(baseDecorCount).map((item) => item.id)).toEqual([
      "tree-1-0",
      "lamp-post-2-0",
    ]);
    expect(afterRemovingFlowers.rooms).toEqual(base.rooms);
    expect(afterRemovingFlowers.pathTiles).toEqual(base.pathTiles);
    expect(() =>
      validateEditedTownSpec(afterRemovingFlowers, { previous: withLampToo }),
    ).not.toThrow();

    // Removing a placed lamp-post and the remaining tree round-trips back to base.
    const afterRemovingLamp = removeOutdoorDecor(afterRemovingFlowers, "lamp-post-2-0");
    expect(afterRemovingLamp).toEqual(withTree);
    const roundTripped = removeOutdoorDecor(afterRemovingLamp, "tree-1-0");
    expect(roundTripped).toEqual(base);

    // Removing a missing id throws a clear TownSpecValidationError.
    expect(() => removeOutdoorDecor(base, "missing-decor")).toThrow(TownSpecValidationError);
    expect(() => removeOutdoorDecor(base, "missing-decor")).toThrow(
      /Outdoor decor "missing-decor" not found/i,
    );
  });

  it("agrees with compileTownSpec when a room floor is painted over pathTiles (outdoor room floor is not a path; indoor and corridor interiors remain decor-in-room)", () => {
    const base = DEFAULT_TOWN_SPEC();

    // 1. Outdoor room (Park) painted over a pathTiles coordinate at (14, 2) has grass floor, not path.
    const parkOverPathBase: TownSpec = {
      ...base,
      pathTiles: [...base.pathTiles, { x: 14, y: 2 }],
    };
    const treeInParkOverPath = placeOutdoorDecor(parkOverPathBase, "tree", 14, 2);
    const compiledPark = compileTownSpec(treeInParkOverPath);
    expect(compiledPark.floors[2]?.[14]).toBe("grass");
    expect(
      validateEditedTownSpec(treeInParkOverPath, { previous: parkOverPathBase }),
    ).toEqual(treeInParkOverPath);

    // Park's own "path" floorOverride at (13, 4) is still rejected as decor-on-path by both.
    const treeOnParkPathOverride = placeOutdoorDecor(parkOverPathBase, "tree", 13, 4);
    const compileParkPathErr = captureValidationError(() => compileTownSpec(treeOnParkPathOverride));
    const editParkPathErr = captureValidationError(() =>
      validateEditedTownSpec(treeOnParkPathOverride, { previous: parkOverPathBase }),
    );
    expect(compileParkPathErr).toBeInstanceOf(TownSpecValidationError);
    expect(editParkPathErr).toBeInstanceOf(TownSpecValidationError);
    if (
      compileParkPathErr instanceof TownSpecValidationError &&
      editParkPathErr instanceof TownSpecValidationError
    ) {
      expect(compileParkPathErr.code).toBe("decor-on-path");
      expect(editParkPathErr.code).toBe("decor-on-path");
    }

    // 2. Indoor room (Café at (4, 14)) painted over pathTiles is still decor-in-room in both.
    const cafeOverPathBase: TownSpec = {
      ...base,
      pathTiles: [...base.pathTiles, { x: 4, y: 14 }],
    };
    const treeInCafeOverPath = placeOutdoorDecor(cafeOverPathBase, "flower-bed", 4, 14);
    const compileCafeErr = captureValidationError(() => compileTownSpec(treeInCafeOverPath));
    const editCafeErr = captureValidationError(() =>
      validateEditedTownSpec(treeInCafeOverPath, { previous: cafeOverPathBase }),
    );
    expect(compileCafeErr).toBeInstanceOf(TownSpecValidationError);
    expect(editCafeErr).toBeInstanceOf(TownSpecValidationError);
    if (
      compileCafeErr instanceof TownSpecValidationError &&
      editCafeErr instanceof TownSpecValidationError
    ) {
      expect(compileCafeErr.code).toBe("decor-in-room");
      expect(editCafeErr.code).toBe("decor-in-room");
    }
    expect(formatTownValidationError(editCafeErr)).toBe(
      "Can't place a flowerbed inside the Café",
    );

    // 3. Corridor painted over pathTiles at (12, 28) is still decor-in-room in both.
    const expanded = expandTown(base, "S", 10);
    const withCorridor = placeRoom(expanded, "corridor", 12, 24);
    const corridorOverPathBase: TownSpec = {
      ...withCorridor,
      pathTiles: [...withCorridor.pathTiles, { x: 12, y: 28 }],
    };
    const treeInCorridorOverPath = placeOutdoorDecor(corridorOverPathBase, "tree", 12, 28);
    const compileCorridorErr = captureValidationError(() =>
      compileTownSpec(treeInCorridorOverPath),
    );
    const editCorridorErr = captureValidationError(() =>
      validateEditedTownSpec(treeInCorridorOverPath, { previous: corridorOverPathBase }),
    );
    expect(compileCorridorErr).toBeInstanceOf(TownSpecValidationError);
    expect(editCorridorErr).toBeInstanceOf(TownSpecValidationError);
    if (
      compileCorridorErr instanceof TownSpecValidationError &&
      editCorridorErr instanceof TownSpecValidationError
    ) {
      expect(compileCorridorErr.code).toBe("decor-in-room");
      expect(editCorridorErr.code).toBe("decor-in-room");
    }
    expect(formatTownValidationError(editCorridorErr)).toBe(
      "Can't place a tree inside the Corridor",
    );
  });
});

describe("Schema 4 freeform stamps, role-object assignments, expand, and friendly errors", () => {
  it("stamps every catalog room into Schema 4 layers with role & decor objects, auto-walls, and open doors", () => {
    const emptyBase: FreeformTownSpec = {
      cols: 60,
      rows: 40,
      floors: [],
      wallEdges: [],
      doors: [],
      items: [],
      regions: [],
    };

    const placements: readonly {
      readonly type: RoomTypeId;
      readonly x: number;
      readonly y: number;
      readonly expectedItemKinds: readonly FurnitureKind[];
      readonly expectIndoorWalls: boolean;
    }[] = [
      {
        type: "office-desks",
        x: 1,
        y: 1,
        expectedItemKinds: ["desk", "plant"],
        expectIndoorWalls: true,
      },
      {
        type: "meeting-room",
        x: 11,
        y: 1,
        expectedItemKinds: ["meeting-table", "whiteboard", "water-cooler", "plant"],
        expectIndoorWalls: true,
      },
      {
        type: "review-desk",
        x: 17,
        y: 1,
        expectedItemKinds: ["review-table", "stamp-desk"],
        expectIndoorWalls: true,
      },
      {
        type: "post-office",
        x: 24,
        y: 1,
        expectedItemKinds: ["sorting-counter", "mail-cubbies", "package-pile"],
        expectIndoorWalls: true,
      },
      {
        type: "cafe",
        x: 31,
        y: 1,
        expectedItemKinds: ["cafe-table", "snack-counter", "food-counter", "cafe-counter"],
        expectIndoorWalls: true,
      },
      {
        type: "library",
        x: 38,
        y: 1,
        expectedItemKinds: ["bookshelf", "reading-chair"],
        expectIndoorWalls: true,
      },
      {
        type: "gym",
        x: 45,
        y: 1,
        expectedItemKinds: ["weight-rack", "treadmill", "weight-bench"],
        expectIndoorWalls: true,
      },
      {
        type: "ceo-office",
        x: 1,
        y: 10,
        expectedItemKinds: ["desk", "waiting-sofa", "waiting-chair", "plant"],
        expectIndoorWalls: true,
      },
      {
        type: "home",
        x: 11,
        y: 10,
        expectedItemKinds: ["bed", "fridge", "stove", "counter", "nightstand", "sofa", "small-table"],
        expectIndoorWalls: true,
      },
      {
        type: "park",
        x: 18,
        y: 10,
        expectedItemKinds: ["fountain", "bench-seat"],
        expectIndoorWalls: false,
      },
      {
        type: "clock-tower",
        x: 31,
        y: 10,
        expectedItemKinds: ["clock-tower", "flower-bed"],
        expectIndoorWalls: false,
      },
      {
        type: "usage-vault",
        x: 38,
        y: 10,
        expectedItemKinds: ["usage-vault"],
        expectIndoorWalls: false,
      },
      {
        type: "corridor",
        x: 10,
        y: 1,
        expectedItemKinds: [],
        expectIndoorWalls: false,
      },
    ];

    let spec = emptyBase;
    for (const entry of placements) {
      spec = stampRoom(spec, entry.type, entry.x, entry.y);
    }

    const validated = validateEditedFreeformTownSpec(spec, { previous: emptyBase });
    const compiled = compileFreeformTownSpec(validated);
    expect(validated.regions).toHaveLength(placements.length);

    for (const entry of placements) {
      const prefix = `${entry.type}-${entry.x}-${entry.y}-`;
      const stampedItems = validated.items.filter((item) => item.id.startsWith(prefix));
      const actualKinds = new Set(stampedItems.map((item) => item.kind));
      for (const expectedKind of entry.expectedItemKinds) {
        expect(actualKinds.has(expectedKind)).toBe(true);
      }
      if (entry.expectIndoorWalls) {
        expect(
          compiled.wallSegments?.some(
            (segment) => segment.tile.x === entry.x && segment.tile.y === entry.y,
          ),
        ).toBe(true);
      }
    }

    // Verify all 11 station roles are represented and reachable in one walkable component.
    const rolesPresent = new Set<ItemRoleKind>();
    for (const item of validated.items) {
      const role = ITEM_CATALOG[item.kind].role;
      if (role !== null) {
        rolesPresent.add(role);
      }
    }
    expect(rolesPresent).toEqual(
      new Set<ItemRoleKind>([
        "work",
        "collaborate",
        "library",
        "cafe",
        "gym",
        "review",
        "waiting",
        "post-office",
        "rest",
        "sleep",
        "clock-tower",
      ]),
    );
  });

  it("auto-joins shells when indoor stamps are adjacent and restores open south/east fronts when an adjacent stamp is erased", () => {
    const base = resetFreeformTownSpec();
    const withLibrary = validateEditedFreeformTownSpec(stampRoom(base, "library", 6, 11), {
      previous: base,
    });

    // Café's east edge (x=5, y=11..15) is now shared with Library (x=6, y=11..15): no east doors and no wall between them.
    expect(
      withLibrary.doors.some((d) => d.x === 5 && d.y >= 11 && d.y <= 15 && d.edge === "east"),
    ).toBe(false);
    const compiledJoined = compileFreeformTownSpec(withLibrary);
    expect(findTileRoute(compiledJoined, { x: 5, y: 12 }, { x: 6, y: 12 })).toEqual([
      { x: 5, y: 12 },
      { x: 6, y: 12 },
    ]);

    // Erasing Library removes its floors/items/region and restores Café's open east doors.
    const restored = validateEditedFreeformTownSpec(
      removeFreeformRegion(withLibrary, "library-6-11"),
      { previous: base },
    );
    expect(restored.regions?.some((r) => r.id === "library-6-11")).toBe(false);
    expect(restored.items.some((i) => i.id.startsWith("library-6-11-"))).toBe(false);
    expect(
      restored.doors.some((d) => d.x === 5 && d.y === 12 && d.edge === "east"),
    ).toBe(true);
  });

  it("assigns and clears any role object, enforces one station per role per bot, rejects decor, and preserves assignments on expand", () => {
    let spec = expandFreeformTown(resetFreeformTownSpec(), "E", 16);
    spec = stampRoom(spec, "library", 1, 17);
    spec = stampRoom(spec, "ceo-office", 24, 1);
    spec = stampRoom(spec, "gym", 24, 10);
    spec = stampRoom(spec, "review-desk", 30, 10);
    spec = stampRoom(spec, "post-office", 24, 17);
    spec = stampRoom(spec, "meeting-room", 30, 17);
    spec = stampRoom(spec, "clock-tower", 35, 10);

    // One bot can be assigned to one station of EVERY role simultaneously.
    const roleItemIds: readonly string[] = [
      "home-1-bed",
      "office-desks-desk-1",
      "meeting-room-30-17-meeting-table",
      "library-1-17-bookshelf-1",
      "cafe-snack-counter",
      "gym-24-10-treadmill-1",
      "review-desk-30-10-review-table",
      "ceo-office-24-1-chair-seat-1",
      "post-office-24-17-counter-1",
      "park-bench-1",
      "clock-tower-35-10-tower",
    ];
    for (const itemId of roleItemIds) {
      spec = assignItemBot(spec, itemId, "bot-synth-all-roles");
    }
    const validatedAssigned = validateEditedFreeformTownSpec(spec, { previous: spec });
    for (const itemId of roleItemIds) {
      expect(validatedAssigned.items.find((i) => i.id === itemId)?.assignedBotId).toBe(
        "bot-synth-all-roles",
      );
    }

    // Assigning the same bot to a second item of the same role (e.g. second café item: food-counter) fails validation.
    const duplicateCafe = assignItemBot(validatedAssigned, "cafe-food-counter", "bot-synth-all-roles");
    const dupErr = captureValidationError(() =>
      validateEditedFreeformTownSpec(duplicateCafe, { previous: validatedAssigned }),
    );
    expect(dupErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(dupErr)).toBe(
      "That bot is already assigned to another station of that role",
    );

    // Assigning a decor object (coffee machine, reading chair, stamp desk) fails with friendly message and no internal id.
    const decorErr = captureValidationError(() =>
      assignItemBot(validatedAssigned, "library-1-17-reading-chair-1", "bot-synth-all-roles"),
    );
    expect(decorErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(decorErr)).toBe("Reading chair can't be assigned to a bot");
    expect(formatTownValidationError(decorErr)).not.toContain("library-1-17-reading-chair-1");

    // Clearing an assignment removes assignedBotId cleanly.
    const cleared = validateEditedFreeformTownSpec(
      assignItemBot(validatedAssigned, "office-desks-desk-1", null),
      { previous: validatedAssigned },
    );
    expect(cleared.items.find((i) => i.id === "office-desks-desk-1")).not.toHaveProperty(
      "assignedBotId",
    );

    // Expanding W and N shifts all layers while preserving every remaining assignedBotId.
    const expanded = validateEditedFreeformTownSpec(expandFreeformTown(cleared, "all", 4), {
      previous: cleared,
    });
    expect(expanded.cols).toBe(cleared.cols + 8);
    expect(expanded.rows).toBe(cleared.rows + 8);
    expect(expanded.items.find((i) => i.id === "home-1-bed")).toMatchObject({
      origin: { x: 18, y: 15 },
      assignedBotId: "bot-synth-all-roles",
    });
    expect(expanded.items.find((i) => i.id === "ceo-office-24-1-chair-seat-1")).toMatchObject({
      assignedBotId: "bot-synth-all-roles",
    });

    // Helper coverage: toFreeformTownSpec normalizes null, legacy TownSpec, and FreeformTownSpec.
    expect(toFreeformTownSpec(null)).toEqual(resetFreeformTownSpec());
    expect(toFreeformTownSpec(DEFAULT_TOWN_SPEC())).toEqual(resetFreeformTownSpec());
    expect(toFreeformTownSpec(expanded)).toBe(expanded);

    // Path/decor edit helpers work cleanly on FreeformTownSpec.
    const withPath = setFreeformPathTile(expanded, { x: 4, y: 21 }, true);
    expect(withPath.floors.some((f) => f.x === 4 && f.y === 21 && f.kind === "path")).toBe(true);
    const withoutPath = setFreeformPathTile(withPath, { x: 4, y: 21 }, false);
    expect(withoutPath.floors.some((f) => f.x === 4 && f.y === 21 && f.kind === "path")).toBe(false);
    const withDecor = placeFreeformOutdoorDecor(withoutPath, "lamp-post", 4, 21);
    const decorItem = withDecor.items.find((i) => i.id === "lamp-post-4-21");
    expect(decorItem).toBeDefined();
    if (decorItem !== undefined) {
      expect(removeFreeformItem(withDecor, decorItem.id)).toEqual(withoutPath);
    }
  });

  it("formats every Schema 4 validation error into a friendly reason with zero internal ids", () => {
    const cases: readonly { readonly error: TownSpecValidationError; readonly expected: string }[] = [
      {
        error: new TownSpecValidationError('Item "usage-vault-1" limit', {
          code: "item-limit-exceeded",
          itemKind: "usage-vault",
          maxCount: 1,
        }),
        expected: "Only one Usage Vault is allowed per town",
      },
      {
        error: new TownSpecValidationError('Item "cafe-counter-1" not assignable', {
          code: "item-not-assignable",
          itemKind: "cafe-counter",
        }),
        expected: "Coffee machine can't be assigned to a bot",
      },
      {
        error: new TownSpecValidationError('Item "tree-1-1" indoors', {
          code: "invalid-item-floor",
          itemKind: "tree",
          floorKind: "office-carpet",
        }),
        expected: "Can't place a tree indoors",
      },
      {
        error: new TownSpecValidationError('Item "bed-1" on grass', {
          code: "invalid-item-floor",
          itemKind: "bed",
          floorKind: "grass",
        }),
        expected: "That item can't sit on this floor",
      },
      {
        error: new TownSpecValidationError('Door at (1,1) north disconnected', {
          code: "disconnected-door",
        }),
        expected: "A door must sit on a wall with walkable space on both sides",
      },
      {
        error: new TownSpecValidationError('Item "desk-1" overlaps "bed-1"', {
          code: "item-overlap",
          existingItemId: "bed-1",
          itemId: "desk-1",
        }),
        expected: "Overlaps an existing item",
      },
      {
        error: new TownSpecValidationError('Item "bed-1" straddles wall', {
          code: "item-straddles-wall",
          itemId: "bed-1",
        }),
        expected: "That item can't straddle a wall",
      },
      {
        error: new TownSpecValidationError('Bot "bot-1" dup', {
          code: "duplicate-item-assignment",
          itemId: "desk-2",
          existingItemId: "desk-1",
        }),
        expected: "That bot is already assigned to another station of that role",
      },
      {
        error: new TownSpecValidationError('Stamp overlaps custom building', {
          code: "room-overlap",
        }),
        expected: "Overlaps an existing building",
      },
      {
        error: new TownSpecValidationError('Stamp overlaps named region "custom-1"', {
          code: "room-overlap",
          existingRoomLabel: "Workshop",
        }),
        expected: "Overlaps the Workshop",
      },
      {
        error: new TownSpecValidationError("Door at (1,0) north opens off-map", {
          code: "disconnected-door",
          reason: "off-map",
        }),
        expected: "A door can't open off the map",
      },
      {
        error: new TownSpecValidationError("Door blocked by item", {
          code: "disconnected-door",
          reason: "blocked",
        }),
        expected: "A door needs clear walkable space on both sides",
      },
      {
        error: new TownSpecValidationError("Partition on exterior shell", {
          code: "invalid-partition",
          reason: "exterior-shell",
        }),
        expected: "That edge is already an exterior wall — use Door to open it",
      },
      {
        error: new TownSpecValidationError("Partition outdoors", {
          code: "invalid-partition",
          reason: "not-indoor",
        }),
        expected: "Interior partitions must sit between indoor tiles",
      },
    ];

    for (const testCase of cases) {
      const formatted = formatTownValidationError(testCase.error);
      expect(formatted).toBe(testCase.expected);
      expect(formatted).not.toMatch(/usage-vault-1|cafe-counter-1|tree-1-1|bed-1|desk-1|desk-2|bot-1|custom-1/);
    }
  });

  it("grows the auto-walled shell when painting indoor floor next to an existing interior and prunes dissolved shared doors", () => {
    const base = resetFreeformTownSpec();

    // Café occupies (1..5, 11..15) with an open east door at (5, 12) east.
    expect(base.doors.some((d) => d.x === 5 && d.y === 12 && d.edge === "east")).toBe(true);

    // Paint indoor floor at (6, 12) next to Café -> grows auto-walled shell cleanly.
    const grown = validateEditedFreeformTownSpec(
      setFreeformFloorTile(base, { x: 6, y: 12 }, "cafe-tile"),
      { previous: base },
    );

    // Old shared door at (5, 12) east is pruned because both sides are now indoor.
    expect(grown.doors.some((d) => d.x === 5 && d.y === 12 && d.edge === "east")).toBe(false);

    const compiled = compileFreeformTownSpec(grown);
    // No wall separates (5, 12) and (6, 12); bots walk directly between them.
    expect(findTileRoute(compiled, { x: 5, y: 12 }, { x: 6, y: 12 })).toEqual([
      { x: 5, y: 12 },
      { x: 6, y: 12 },
    ]);

    // New outer edges of (6, 12) (north, east, south) are auto-walled shell segments blocking direct exit.
    const shellAt612 = (compiled.wallSegments ?? []).filter(
      (segment) => segment.tile.x === 6 && segment.tile.y === 12 && segment.kind === "shell",
    );
    expect(shellAt612.map((segment) => segment.edge).sort()).toEqual(["east", "north", "south"]);

    // Direct 1-step crossing east from (6, 12) to (7, 12) is blocked by the grown shell (must route around via Café).
    const routeOut = findTileRoute(compiled, { x: 6, y: 12 }, { x: 7, y: 12 });
    expect(routeOut).not.toBeNull();
    expect(routeOut?.length ?? 0).toBeGreaterThan(2);

    // Erasing (6, 12) back to grass shrinks the shell back and stays valid.
    const shrunk = validateEditedFreeformTownSpec(
      setFreeformFloorTile(grown, { x: 6, y: 12 }, "grass"),
      { previous: base },
    );
    expect(shrunk.floors.some((f) => f.x === 6 && f.y === 12)).toBe(false);
  });

  it("requires a boundary door for a painted interior to be reachable, supports interior partitions with doors, and rejects walkability splits and off-map doors with friendly reasons", () => {
    const emptyBase: FreeformTownSpec = {
      cols: 12,
      rows: 10,
      floors: [],
      wallEdges: [],
      doors: [],
      items: [],
      regions: [],
    };

    // Paint a standalone 4x3 indoor building at (2..5, 2..4) with NO door yet.
    let spec = emptyBase;
    for (let y = 2; y <= 4; y += 1) {
      for (let x = 2; x <= 5; x += 1) {
        spec = setFreeformFloorTile(spec, { x, y }, "house-wood");
      }
    }

    // Without a door, the enclosed interior is unreachable from the outdoor grounds.
    const sealedErr = captureValidationError(() =>
      validateEditedFreeformTownSpec(spec, { previous: emptyBase }),
    );
    expect(sealedErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(sealedErr)).toBe(
      "Would leave a bot unable to reach part of the town",
    );

    // Placing a door on the south boundary (clicking from either indoor or outdoor side!) makes the interior reachable.
    const fromOutdoorSide = setFreeformDoorEdge(spec, { x: 3, y: 5, edge: "north" }, true);
    const fromIndoorSide = setFreeformDoorEdge(spec, { x: 3, y: 4, edge: "south" }, true);
    expect(fromOutdoorSide).toEqual(fromIndoorSide);
    const opened = validateEditedFreeformTownSpec(fromIndoorSide, { previous: emptyBase });
    const compiledOpened = compileFreeformTownSpec(opened);
    const entryRoute = findTileRoute(compiledOpened, { x: 3, y: 5 }, { x: 2, y: 2 });
    expect(entryRoute).not.toBeNull();
    expect(entryRoute?.[1]).toEqual({ x: 3, y: 4 });

    // Removing the only door splits walkability and is rejected with a friendly reason.
    const closedAgain = setFreeformDoorEdge(opened, { x: 3, y: 4, edge: "south" }, false);
    const closedErr = captureValidationError(() =>
      validateEditedFreeformTownSpec(closedAgain, { previous: emptyBase }),
    );
    expect(closedErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(closedErr)).toBe(
      "Would leave a bot unable to reach part of the town",
    );

    // Opening a door off-map on any map border is rejected immediately with a friendly reason.
    const borderRoom = setFreeformFloorTile(emptyBase, { x: 2, y: 0 }, "house-wood");
    const offMapErr = captureValidationError(() =>
      setFreeformDoorEdge(borderRoom, { x: 2, y: 0, edge: "north" }, true),
    );
    expect(offMapErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(offMapErr)).toBe("A door can't open off the map");

    // Interior partition across x=3|4: full 3-tile partition splits the east wing (x=4..5) off from the west wing (x=2..3).
    let withFullPartition = setFreeformPartitionEdge(opened, { x: 3, y: 2, edge: "east" }, true);
    withFullPartition = setFreeformPartitionEdge(
      withFullPartition,
      { x: 3, y: 3, edge: "east" },
      true,
    );
    withFullPartition = setFreeformPartitionEdge(
      withFullPartition,
      { x: 3, y: 4, edge: "east" },
      true,
    );
    const splitErr = captureValidationError(() =>
      validateEditedFreeformTownSpec(withFullPartition, { previous: emptyBase }),
    );
    expect(splitErr).toBeInstanceOf(TownSpecValidationError);
    expect(formatTownValidationError(splitErr)).toBe(
      "Would leave a bot unable to reach part of the town",
    );

    // Placing a door on the middle partition edge (3, 3) east opens crossing ONLY at y=3 while y=2 and y=4 remain blocked!
    const withPartitionDoor = validateEditedFreeformTownSpec(
      setFreeformDoorEdge(withFullPartition, { x: 3, y: 3, edge: "east" }, true),
      { previous: emptyBase },
    );
    const compiledPartitioned = compileFreeformTownSpec(withPartitionDoor);
    // Crossing directly at y=3 (door) is 1 step.
    expect(findTileRoute(compiledPartitioned, { x: 3, y: 3 }, { x: 4, y: 3 })).toEqual([
      { x: 3, y: 3 },
      { x: 4, y: 3 },
    ]);
    // Crossing at y=2 (solid partition) cannot step straight from (3,2) to (4,2); it detours through the y=3 door.
    const detourRoute = findTileRoute(compiledPartitioned, { x: 3, y: 2 }, { x: 4, y: 2 });
    expect(detourRoute).toEqual([
      { x: 3, y: 2 },
      { x: 3, y: 3 },
      { x: 4, y: 3 },
      { x: 4, y: 2 },
    ]);

    // Removing the partition edge with the door also prunes that door cleanly.
    const withoutMiddlePartition = validateEditedFreeformTownSpec(
      setFreeformPartitionEdge(withPartitionDoor, { x: 3, y: 3, edge: "east" }, false),
      { previous: emptyBase },
    );
    expect(
      withoutMiddlePartition.doors.some(
        (d) => (d.x === 3 && d.y === 3 && d.edge === "east") || (d.x === 4 && d.y === 3 && d.edge === "west"),
      ),
    ).toBe(false);

    // Partition on an exterior shell edge or on outdoor grass is rejected with friendly reasons.
    const shellPartitionErr = captureValidationError(() =>
      setFreeformPartitionEdge(opened, { x: 2, y: 2, edge: "north" }, true),
    );
    expect(formatTownValidationError(shellPartitionErr)).toBe(
      "That edge is already an exterior wall — use Door to open it",
    );
    const outdoorPartitionErr = captureValidationError(() =>
      setFreeformPartitionEdge(opened, { x: 0, y: 0, edge: "east" }, true),
    );
    expect(formatTownValidationError(outdoorPartitionErr)).toBe(
      "Interior partitions must sit between indoor tiles",
    );

    // validateFreeformFloorPaintCandidate allows a brand-new standalone room in draft (needsDoor=true),
    // while immediately rejecting a floor paint that seals an existing room's only door.
    const standalone = setFreeformFloorTile(emptyBase, { x: 2, y: 2 }, "house-wood");
    expect(
      validateFreeformFloorPaintCandidate(standalone, emptyBase, emptyBase, { x: 2, y: 2 }),
    ).toMatchObject({ needsDoor: true });

    const sealedOnlyDoor = setFreeformFloorTile(opened, { x: 3, y: 5 }, "house-wood");
    expect(() =>
      validateFreeformFloorPaintCandidate(sealedOnlyDoor, opened, emptyBase, { x: 3, y: 5 }),
    ).toThrow(TownSpecValidationError);
  });

  it("allows doors and room stamps to land on walkable self-seats while still rejecting solid door blockers", () => {
    const emptyBase: FreeformTownSpec = {
      cols: 20,
      rows: 20,
      floors: [],
      wallEdges: [],
      doors: [],
      items: [],
      regions: [],
    };

    // Stamping a park directly south of an office keeps the south door onto the north-edge bench-seat.
    const withOffice = stampRoom(emptyBase, "office-desks", 2, 1);
    const withAdjacentPark = validateEditedFreeformTownSpec(stampRoom(withOffice, "park", 1, 8), {
      previous: emptyBase,
    });
    expect(withAdjacentPark.doors).toContainEqual({ x: 5, y: 7, edge: "south" });
    const compiledStamped = compileFreeformTownSpec(withAdjacentPark);
    expect(compiledStamped.walkableTileKeys.has("5,8")).toBe(true);

    // Opening a door onto an outdoor bench-seat or an indoor waiting-chair succeeds.
    let room: FreeformTownSpec = emptyBase;
    for (let y = 2; y <= 4; y += 1) {
      for (let x = 2; x <= 4; x += 1) {
        room = setFreeformFloorTile(room, { x, y }, "house-wood");
      }
    }
    room = placeFreeformItem(room, "bench-seat", 3, 5);
    room = placeFreeformItem(room, "waiting-chair", 4, 3);
    room = setFreeformDoorEdge(room, { x: 3, y: 4, edge: "south" }, true);
    room = setFreeformDoorEdge(room, { x: 4, y: 3, edge: "east" }, true);
    const validatedSeats = validateEditedFreeformTownSpec(room, { previous: emptyBase });
    expect(validatedSeats.doors).toContainEqual({ x: 3, y: 4, edge: "south" });
    expect(validatedSeats.doors).toContainEqual({ x: 4, y: 3, edge: "east" });

    // Opening a door blocked by a solid item (tree outdoors or desk indoors) is still rejected.
    let withSolidBlockers = placeFreeformItem(validatedSeats, "tree", 2, 5);
    withSolidBlockers = placeFreeformItem(withSolidBlockers, "desk", 2, 2);
    const solidOuterErr = captureTypedValidationError(() =>
      setFreeformDoorEdge(withSolidBlockers, { x: 2, y: 4, edge: "south" }, true),
    );
    expect(solidOuterErr.detail).toEqual({ code: "disconnected-door", reason: "blocked" });
    expect(formatTownValidationError(solidOuterErr)).toBe(
      "A door needs clear walkable space on both sides",
    );

    const solidInnerErr = captureTypedValidationError(() =>
      setFreeformDoorEdge(withSolidBlockers, { x: 2, y: 2, edge: "north" }, true),
    );
    expect(solidInnerErr.detail).toEqual({ code: "disconnected-door", reason: "blocked" });
  });

  it("places catalog items on legal floor via placeFreeformItem and rejects illegal floors, caps, overlaps, and wall straddling", () => {
    const base = DEFAULT_FREEFORM_TOWN_SPEC();
    // Paint a 4x4 indoor room at (2..5, 17..20) with a south door at (3, 20).
    let withRoom = base;
    for (let y = 17; y <= 20; y += 1) {
      for (let x = 2; x <= 5; x += 1) {
        withRoom = setFreeformFloorTile(withRoom, { x, y }, "house-wood");
      }
    }
    withRoom = setFreeformDoorEdge(withRoom, { x: 3, y: 20, edge: "south" }, true);

    // Legal indoor station (bed 1x2) and indoor decor (plant 1x1, reading-chair 1x1) succeed.
    const withBed = placeFreeformItem(withRoom, "bed", 4, 17);
    const placedBed = withBed.items.find((item) => item.id === "bed-4-17");
    expect(placedBed).toEqual({
      id: "bed-4-17",
      kind: "bed",
      origin: { x: 4, y: 17 },
      footprint: { width: 1, height: 2 },
      facing: "south",
    });
    const withDecor = placeFreeformItem(
      placeFreeformItem(withBed, "plant", 2, 17),
      "reading-chair",
      2,
      19,
    );
    expect(() => validateEditedFreeformTownSpec(withDecor, { previous: base })).not.toThrow();

    // Legal outdoor station (bench-seat) on grass succeeds.
    const withBench = placeFreeformItem(withDecor, "bench-seat", 8, 17);
    expect(() => validateEditedFreeformTownSpec(withBench, { previous: base })).not.toThrow();

    // Indoor decor and indoor stations are rejected on grass and path.
    for (const kind of ["plant", "reading-chair", "sofa", "cafe-counter", "bed"] as const) {
      const grassErr = captureTypedValidationError(() => placeFreeformItem(withRoom, kind, 8, 17));
      expect(grassErr.code).toBe("invalid-item-floor");
      expect(formatTownValidationError(grassErr)).toBe("That item can't sit on this floor");

      const pathErr = captureTypedValidationError(() => placeFreeformItem(withRoom, kind, 10, 17));
      expect(pathErr.code).toBe("invalid-item-floor");
      expect(formatTownValidationError(pathErr)).toBe("That item can't sit on this floor");
    }

    // Outdoor decor is rejected on painted indoor floor, stamped indoor floor, and path.
    const treeInPaintedRoom = captureTypedValidationError(() =>
      placeFreeformItem(withRoom, "tree", 3, 18),
    );
    expect(treeInPaintedRoom.code).toBe("invalid-item-floor");
    expect(formatTownValidationError(treeInPaintedRoom)).toBe("Can't place a tree indoors");

    const flowerInCafe = captureTypedValidationError(() =>
      placeFreeformItem(withRoom, "flower-bed", 2, 12),
    );
    expect(flowerInCafe.code).toBe("decor-in-room");
    expect(formatTownValidationError(flowerInCafe)).toBe("Can't place a flowerbed inside the Café");

    const lampOnPath = captureTypedValidationError(() =>
      placeFreeformItem(withRoom, "lamp-post", 10, 17),
    );
    expect(lampOnPath.code).toBe("decor-on-path");
    expect(formatTownValidationError(lampOnPath)).toBe("Can't place a lamp post on a path");

    // Bench-seat on indoor floor or path is rejected; fountain on indoor floor is rejected.
    expect(
      captureTypedValidationError(() => placeFreeformItem(withRoom, "bench-seat", 3, 18)).code,
    ).toBe("invalid-item-floor");
    expect(
      captureTypedValidationError(() => placeFreeformItem(withRoom, "bench-seat", 10, 17)).code,
    ).toBe("invalid-item-floor");
    expect(
      captureTypedValidationError(() => placeFreeformItem(withRoom, "fountain", 2, 17)).code,
    ).toBe("invalid-item-floor");

    // Multi-tile item (sofa 2x1) partially off indoor floor is rejected.
    expect(captureTypedValidationError(() => placeFreeformItem(withRoom, "sofa", 5, 18)).code).toBe(
      "invalid-item-floor",
    );

    // Multi-tile item straddling an interior partition is rejected by validation.
    const withPartition = setFreeformPartitionEdge(withRoom, { x: 3, y: 18, edge: "east" }, true);
    const straddlingSofa = placeFreeformItem(withPartition, "sofa", 3, 18);
    const straddleErr = captureTypedValidationError(() =>
      validateEditedFreeformTownSpec(straddlingSofa, { previous: base }),
    );
    expect(straddleErr.code).toBe("item-straddles-wall");
    expect(formatTownValidationError(straddleErr)).toBe("That item can't straddle a wall");

    // Usage Vault respects maxPerTown = 1.
    const withOneVault = placeFreeformItem(base, "usage-vault", 1, 18);
    expect(() => validateEditedFreeformTownSpec(withOneVault, { previous: base })).not.toThrow();
    const secondVaultErr = captureTypedValidationError(() =>
      placeFreeformItem(withOneVault, "usage-vault", 12, 20),
    );
    expect(secondVaultErr.code).toBe("item-limit-exceeded");
    expect(formatTownValidationError(secondVaultErr)).toBe(
      "Only one Usage Vault is allowed per town",
    );
  });

  it("rejects door removal or partition placement that isolates an assigned station with a friendly reason", () => {
    const base = DEFAULT_FREEFORM_TOWN_SPEC();
    // Build a custom 5x4 indoor room at (2..6, 17..20) with a single south door at (2, 20),
    // place a bed at (5, 17) (bedside at (4, 18)), and assign that bed to bot-synth-alpha.
    let spec = base;
    for (let y = 17; y <= 20; y += 1) {
      for (let x = 2; x <= 6; x += 1) {
        spec = setFreeformFloorTile(spec, { x, y }, "house-wood");
      }
    }
    spec = setFreeformDoorEdge(spec, { x: 2, y: 20, edge: "south" }, true);
    spec = placeFreeformItem(spec, "bed", 5, 17);
    spec = assignItemBot(spec, "bed-5-17", "bot-synth-alpha");
    spec = validateEditedFreeformTownSpec(spec, { previous: base });

    // Confirm the assigned bed starts reachable.
    const startMap = compileFreeformTownSpec(spec);
    const assignedBedside = startMap.slots.find(
      (slot) => slot.kind === "bedside" && slot.itemId === "bed-5-17",
    );
    expect(assignedBedside?.assignedBotId).toBe("bot-synth-alpha");
    expect(assignedBedside?.tile).toEqual({ x: 4, y: 18 });

    // 1. Removing the room's only door isolates the assigned bed -> rejected with unreachable + friendly reason.
    const doorRemoved = setFreeformDoorEdge(spec, { x: 2, y: 20, edge: "south" }, false);
    const doorErr = captureTypedValidationError(() =>
      validateEditedFreeformTownSpec(doorRemoved, { previous: base }),
    );
    expect(doorErr.code).toBe("unreachable");
    const doorReason = formatTownValidationError(doorErr);
    expect(doorReason).toMatch(/unable to reach/i);
    expect(doorReason).not.toMatch(/bed-5-17|bot-synth-alpha/);

    // 2. Adding a closing partition column at x=3 east edge (y=17..20) seals the assigned bed from the door -> rejected.
    let partitioned = spec;
    partitioned = setFreeformPartitionEdge(partitioned, { x: 3, y: 17, edge: "east" }, true);
    partitioned = setFreeformPartitionEdge(partitioned, { x: 3, y: 18, edge: "east" }, true);
    partitioned = setFreeformPartitionEdge(partitioned, { x: 3, y: 19, edge: "east" }, true);
    expect(() => validateEditedFreeformTownSpec(partitioned, { previous: base })).not.toThrow();

    const closingPartition = setFreeformPartitionEdge(
      partitioned,
      { x: 3, y: 20, edge: "east" },
      true,
    );
    const partitionErr = captureTypedValidationError(() =>
      validateEditedFreeformTownSpec(closingPartition, { previous: base }),
    );
    expect(partitionErr.code).toBe("unreachable");
    const partitionReason = formatTownValidationError(partitionErr);
    expect(partitionReason).toMatch(/unable to reach/i);
    expect(partitionReason).not.toMatch(/bed-5-17|bot-synth-alpha/);
  });

  it("rotates items N->E->S->W with origin anchored, swaps non-square footprints, preserves assignedBotId, updates derived slots, and rejects blocked/out-of-bounds rotations unchanged", () => {
    // Build a 10x10 town with an indoor 6x6 room at (2..7, 2..7) and a south door at (2, 7).
    let base: FreeformTownSpec = {
      cols: 10,
      rows: 10,
      floors: [],
      wallEdges: [],
      doors: [],
      items: [],
      regions: [],
    };
    for (let y = 2; y <= 7; y += 1) {
      for (let x = 2; x <= 7; x += 1) {
        base = setFreeformFloorTile(base, { x, y }, "house-wood");
      }
    }
    base = setFreeformDoorEdge(base, { x: 2, y: 7, edge: "south" }, true);

    // 1. Non-square bed (1x2 default facing south) placed at (4, 4) and assigned to a bot.
    let spec = placeFreeformItem(base, "bed", 4, 4);
    spec = assignItemBot(spec, "bed-4-4", "bot-synth-rotate");
    const initialBed = spec.items.find((item) => item.id === "bed-4-4");
    expect(initialBed).toEqual({
      id: "bed-4-4",
      kind: "bed",
      origin: { x: 4, y: 4 },
      footprint: { width: 1, height: 2 },
      facing: "south",
      assignedBotId: "bot-synth-rotate",
    });

    // Cycle south -> west -> north -> east -> south.
    const r1 = rotateFreeformItem(spec, "bed-4-4");
    expect(r1.items.find((item) => item.id === "bed-4-4")).toEqual({
      id: "bed-4-4",
      kind: "bed",
      origin: { x: 4, y: 4 },
      footprint: { width: 2, height: 1 },
      facing: "west",
      assignedBotId: "bot-synth-rotate",
    });
    const r1Slot = compileFreeformTownSpec(r1).slots.find((s) => s.itemId === "bed-4-4");
    expect(r1Slot?.tile).toEqual({ x: 4, y: 5 });
    expect(r1Slot?.assignedBotId).toBe("bot-synth-rotate");

    const r2 = rotateFreeformItem(r1, "bed-4-4");
    expect(r2.items.find((item) => item.id === "bed-4-4")).toEqual({
      id: "bed-4-4",
      kind: "bed",
      origin: { x: 4, y: 4 },
      footprint: { width: 1, height: 2 },
      facing: "north",
      assignedBotId: "bot-synth-rotate",
    });
    const r2Slot = compileFreeformTownSpec(r2).slots.find((s) => s.itemId === "bed-4-4");
    expect(r2Slot?.tile).toEqual({ x: 3, y: 4 });
    expect(r2Slot?.assignedBotId).toBe("bot-synth-rotate");

    const r3 = rotateFreeformItem(r2, "bed-4-4");
    expect(r3.items.find((item) => item.id === "bed-4-4")).toEqual({
      id: "bed-4-4",
      kind: "bed",
      origin: { x: 4, y: 4 },
      footprint: { width: 2, height: 1 },
      facing: "east",
      assignedBotId: "bot-synth-rotate",
    });
    const r3Slot = compileFreeformTownSpec(r3).slots.find((s) => s.itemId === "bed-4-4");
    expect(r3Slot?.tile).toEqual({ x: 5, y: 5 });
    expect(r3Slot?.assignedBotId).toBe("bot-synth-rotate");

    const r4 = rotateFreeformItem(r3, "bed-4-4");
    expect(r4.items.find((item) => item.id === "bed-4-4")).toEqual(initialBed);

    // 2. Desk (1x1 front-single) cycles N->E->S->W and its desk-seat slot follows every facing.
    let withDesk = placeFreeformItem(base, "desk", 4, 4, { facing: "north" });
    withDesk = assignItemBot(withDesk, "desk-4-4", "bot-synth-desk");
    expect(compileFreeformTownSpec(withDesk).slots.find((s) => s.itemId === "desk-4-4")?.tile).toEqual({
      x: 4,
      y: 3,
    });
    const deskEast = rotateFreeformItem(withDesk, "desk-4-4");
    expect(deskEast.items.find((i) => i.id === "desk-4-4")?.facing).toBe("east");
    expect(compileFreeformTownSpec(deskEast).slots.find((s) => s.itemId === "desk-4-4")?.tile).toEqual({
      x: 5,
      y: 4,
    });
    const deskSouth = rotateFreeformItem(deskEast, "desk-4-4");
    expect(deskSouth.items.find((i) => i.id === "desk-4-4")?.facing).toBe("south");
    expect(
      compileFreeformTownSpec(deskSouth).slots.find((s) => s.itemId === "desk-4-4")?.tile,
    ).toEqual({ x: 4, y: 5 });
    const deskWest = rotateFreeformItem(deskSouth, "desk-4-4");
    expect(deskWest.items.find((i) => i.id === "desk-4-4")?.facing).toBe("west");
    expect(compileFreeformTownSpec(deskWest).slots.find((s) => s.itemId === "desk-4-4")?.tile).toEqual({
      x: 3,
      y: 4,
    });
    const deskNorthAgain = rotateFreeformItem(deskWest, "desk-4-4");
    expect(deskNorthAgain.items.find((i) => i.id === "desk-4-4")?.facing).toBe("north");

    // 3. placeFreeformItem accepts facing and swaps non-square default footprint automatically when rotated 90 deg.
    const eastBedSpec = placeFreeformItem(base, "bed", 4, 4, { facing: "east" });
    expect(eastBedSpec.items.find((i) => i.id === "bed-4-4")).toMatchObject({
      facing: "east",
      footprint: { width: 2, height: 1 },
    });

    // 4. Blocked rotation by another item is rejected with a reason and leaves input spec unchanged.
    const blockedByItem = placeFreeformItem(spec, "nightstand", 5, 4);
    const snapshotBlocked = structuredClone(blockedByItem);
    const overlapErr = captureTypedValidationError(() =>
      rotateFreeformItem(blockedByItem, "bed-4-4"),
    );
    expect(overlapErr.code).toBe("blocked-by-furniture");
    expect(formatTownValidationError(overlapErr)).toBe("Overlaps existing furniture");
    expect(blockedByItem).toEqual(snapshotBlocked);

    // 5. Rotation onto outdoor floor (at east wall of room) is rejected and leaves spec unchanged.
    const edgeBedSpec = placeFreeformItem(base, "bed", 7, 4);
    const snapshotEdge = structuredClone(edgeBedSpec);
    const floorErr = captureTypedValidationError(() => rotateFreeformItem(edgeBedSpec, "bed-7-4"));
    expect(floorErr.code).toBe("invalid-item-floor");
    expect(formatTownValidationError(floorErr)).toBe("That item can't sit on this floor");
    expect(edgeBedSpec).toEqual(snapshotEdge);

    // 6. Rotation straddling a partition wall is rejected and leaves spec unchanged.
    const withPartition = setFreeformPartitionEdge(spec, { x: 4, y: 4, edge: "east" }, true);
    const snapshotPartition = structuredClone(withPartition);
    const straddleErr = captureTypedValidationError(() =>
      rotateFreeformItem(withPartition, "bed-4-4"),
    );
    expect(straddleErr.code).toBe("item-straddles-wall");
    expect(formatTownValidationError(straddleErr)).toBe("That item can't straddle a wall");
    expect(withPartition).toEqual(snapshotPartition);

    // 7. Out-of-bounds rotation at map edge is rejected and leaves spec unchanged.
    let borderSpec = base;
    for (let y = 2; y <= 7; y += 1) {
      borderSpec = setFreeformFloorTile(borderSpec, { x: 8, y }, "house-wood");
      borderSpec = setFreeformFloorTile(borderSpec, { x: 9, y }, "house-wood");
    }
    const borderBed = placeFreeformItem(borderSpec, "bed", 9, 4);
    const snapshotBorder = structuredClone(borderBed);
    const oobErr = captureTypedValidationError(() => rotateFreeformItem(borderBed, "bed-9-4"));
    expect(oobErr.code).toBe("out-of-bounds");
    expect(formatTownValidationError(oobErr)).toBe("Outside the map — expand the map first");
    expect(borderBed).toEqual(snapshotBorder);

    // 8. Rotation that would block a north door is rejected and leaves spec unchanged.
    let northDoorRoom = setFreeformDoorEdge(base, { x: 4, y: 2, edge: "north" }, true);
    northDoorRoom = placeFreeformItem(northDoorRoom, "bed", 3, 2);
    const snapshotDoor = structuredClone(northDoorRoom);
    const doorBlockErr = captureTypedValidationError(() =>
      rotateFreeformItem(northDoorRoom, "bed-3-2"),
    );
    expect(doorBlockErr.code).toBe("disconnected-door");
    expect(formatTownValidationError(doorBlockErr)).toBe(
      "A door needs clear walkable space on both sides",
    );
    expect(northDoorRoom).toEqual(snapshotDoor);
  });

  it("places and erases walls separately from floors, sets edge looks on shell and partition edges, and paints floor looks without changing kind or stored walls", () => {
    let base: FreeformTownSpec = {
      cols: 12,
      rows: 12,
      floors: [],
      wallEdges: [],
      doors: [],
      items: [],
      regions: [],
    };
    for (let y = 2; y <= 5; y += 1) {
      for (let x = 2; x <= 5; x += 1) {
        base = setFreeformFloorTile(base, { x, y }, "office-carpet");
      }
    }
    base = setFreeformDoorEdge(base, { x: 2, y: 5, edge: "south" }, true);

    // 1. Place standalone wall segment on outdoor grass with style + palette.
    const withOutdoorWall = setFreeformWallEdge(
      base,
      { x: 8, y: 3, edge: "north" },
      true,
      { style: "window", palette: "cafe" },
    );
    expect(withOutdoorWall.wallEdges).toEqual([
      { x: 8, y: 3, edge: "north", kind: "shell", style: "window", palette: "cafe" },
    ]);
    const compiledOutdoorWall = compileFreeformTownSpec(withOutdoorWall);
    expect(
      compiledOutdoorWall.wallSegments?.find(
        (seg) => seg.tile.x === 8 && seg.tile.y === 3 && seg.edge === "north",
      ),
    ).toMatchObject({ kind: "shell", style: "window", wallStyle: "cafe" });

    // 2. Painting indoor floor next to/under a stored wall and erasing it back to grass NEVER adds or removes stored walls.
    const floorPainted = setFreeformFloorTile(withOutdoorWall, { x: 8, y: 3 }, "house-wood");
    expect(floorPainted.wallEdges).toEqual(withOutdoorWall.wallEdges);
    const floorErased = setFreeformFloorTile(floorPainted, { x: 8, y: 3 }, "grass");
    expect(floorErased.wallEdges).toEqual(withOutdoorWall.wallEdges);
    expect(() => validateFreeformTownSpec(floorErased)).not.toThrow();

    // 3. Erase the stored wall segment cleanly (and placing a wall over a doorway closes the door).
    const wallErased = setFreeformWallEdge(withOutdoorWall, { x: 8, y: 3, edge: "north" }, false);
    expect(wallErased.wallEdges).toEqual([]);

    const closedDoor = setFreeformWallEdge(
      base,
      { x: 2, y: 5, edge: "south" },
      true,
      { style: "blank", palette: "office" },
    );
    expect(closedDoor.doors).toEqual([]);

    // Placing a wall that straddles an existing multi-tile item is rejected.
    const withSofa = placeFreeformItem(base, "sofa", 3, 3);
    const straddleWallErr = captureTypedValidationError(() =>
      setFreeformWallEdge(withSofa, { x: 3, y: 3, edge: "east" }, true),
    );
    expect(straddleWallErr.code).toBe("item-straddles-wall");

    // 4. Set an edge look on a derived shell wall -> stored in wallLooks without adding to wallEdges.
    const shellLooked = setFreeformWallLook(
      base,
      { x: 2, y: 2, edge: "north" },
      { style: "window", palette: "library" },
    );
    expect(shellLooked.wallEdges).toEqual([]);
    expect(shellLooked.wallLooks).toEqual([
      { x: 2, y: 2, edge: "north", style: "window", palette: "library" },
    ]);
    const compiledShellLook = compileFreeformTownSpec(shellLooked);
    expect(
      compiledShellLook.wallSegments?.find(
        (seg) => seg.tile.x === 2 && seg.tile.y === 2 && seg.edge === "north",
      ),
    ).toMatchObject({ kind: "shell", style: "window", wallStyle: "library" });

    // Clearing the shell edge look removes wallLooks cleanly.
    const shellCleared = setFreeformWallLook(
      shellLooked,
      { x: 2, y: 2, edge: "north" },
      { style: null, palette: null },
    );
    expect("wallLooks" in shellCleared).toBe(false);

    // 5. Set an edge look on a stored partition wall -> updates that wallEdge cleanly.
    const withPartition = setFreeformPartitionEdge(base, { x: 3, y: 2, edge: "east" }, true);
    const partitionLooked = setFreeformWallLook(
      withPartition,
      { x: 3, y: 2, edge: "east" },
      { style: "window", palette: "gym" },
    );
    expect(partitionLooked.wallEdges).toEqual([
      { x: 4, y: 2, edge: "west", kind: "partition", style: "window", palette: "gym" },
    ]);
    expect("wallLooks" in partitionLooked).toBe(false);

    // 6. Setting a look on an edge with no wall (or a doorway) is rejected with a friendly reason.
    const noWallErr = captureTypedValidationError(() =>
      setFreeformWallLook(base, { x: 0, y: 0, edge: "north" }, { style: "window" }),
    );
    expect(noWallErr.code).toBe("no-wall-on-edge");
    expect(formatTownValidationError(noWallErr)).toBe("There's no wall on that edge");
    const doorEdgeLookErr = captureTypedValidationError(() =>
      setFreeformWallLook(base, { x: 2, y: 5, edge: "south" }, { style: "window" }),
    );
    expect(doorEdgeLookErr.code).toBe("no-wall-on-edge");

    // 7. Painting floor material/color keeps tile kind unchanged and never adds/removes stored walls.
    const floorLooked = setFreeformFloorLook(
      withPartition,
      { x: 2, y: 2 },
      { material: "wood", color: "#A8825A" },
    );
    expect(floorLooked.wallEdges).toEqual(withPartition.wallEdges);
    expect(floorLooked.floors.find((f) => f.x === 2 && f.y === 2)).toEqual({
      x: 2,
      y: 2,
      kind: "office-carpet",
      material: "wood",
      color: "#a8825a",
    });

    // Painting floor look on grass keeps kind: "grass" and clearing removes the sparse grass entry.
    const grassLooked = setFreeformFloorLook(
      floorLooked,
      { x: 0, y: 0 },
      { material: "stone", color: "#6c7582" },
    );
    expect(grassLooked.floors.find((f) => f.x === 0 && f.y === 0)).toEqual({
      x: 0,
      y: 0,
      kind: "grass",
      material: "stone",
      color: "#6c7582",
    });
    expect(grassLooked.wallEdges).toEqual(withPartition.wallEdges);
    const grassCleared = setFreeformFloorLook(
      grassLooked,
      { x: 0, y: 0 },
      { material: null, color: null },
    );
    expect(grassCleared.floors.find((f) => f.x === 0 && f.y === 0)).toBeUndefined();

    // 8. Expanding north/west preserves floor material/color, wall style/palette, and shifts wallLooks.
    const withBothLooks = setFreeformWallLook(
      floorLooked,
      { x: 2, y: 2, edge: "north" },
      { style: "window", palette: "cafe" },
    );
    const expanded = expandFreeformTown(withBothLooks, "N", 2);
    expect(expanded.floors.find((f) => f.x === 2 && f.y === 4)).toEqual({
      x: 2,
      y: 4,
      kind: "office-carpet",
      material: "wood",
      color: "#a8825a",
    });
    expect(expanded.wallLooks).toEqual([
      { x: 2, y: 4, edge: "north", style: "window", palette: "cafe" },
    ]);
  });

  it("prunes invalidated partition edges (including missing-kind partitions) and orphan wallLooks on floor erase while preserving placed shell walls and valid partitions", () => {
    let base: FreeformTownSpec = {
      cols: 12,
      rows: 12,
      floors: [],
      wallEdges: [],
      doors: [],
      items: [],
      regions: [],
    };
    for (let y = 2; y <= 5; y += 1) {
      for (let x = 2; x <= 5; x += 1) {
        base = setFreeformFloorTile(base, { x, y }, "office-carpet");
      }
    }
    base = setFreeformDoorEdge(base, { x: 2, y: 5, edge: "south" }, true);
    base = setFreeformWallEdge(
      base,
      { x: 8, y: 3, edge: "north" },
      true,
      { style: "window", palette: "cafe" },
    );

    const specWithPartitions: FreeformTownSpec = {
      ...base,
      wallEdges: [
        ...base.wallEdges,
        { x: 4, y: 2, edge: "west", kind: "partition" },
        // Missing `kind` represents a stored partition.
        { x: 4, y: 3, edge: "west" },
        { x: 4, y: 4, edge: "west", kind: "partition" },
      ],
      wallLooks: [
        // Look on partition (4, 2) west: after (3, 2) becomes grass, (4, 2) west becomes an auto-derived shell so this look stays.
        { x: 4, y: 2, edge: "west", style: "window", palette: "library" },
      ],
    };

    // Erasing (3, 2) invalidates partition (4, 2) west only; missing-kind partition (4, 3) west,
    // partition (4, 4) west, and placed shell wall (8, 3) north all survive.
    const afterFirstErase = setFreeformFloorTile(specWithPartitions, { x: 3, y: 2 }, "grass");
    expect(() => validateEditedFreeformTownSpec(afterFirstErase)).not.toThrow();
    expect(afterFirstErase.wallEdges).toEqual([
      { x: 8, y: 3, edge: "north", kind: "shell", style: "window", palette: "cafe" },
      { x: 4, y: 3, edge: "west" },
      { x: 4, y: 4, edge: "west", kind: "partition" },
    ]);
    expect(afterFirstErase.wallLooks).toEqual([
      { x: 4, y: 2, edge: "west", style: "window", palette: "library" },
    ]);

    // Erasing (3, 3) invalidates missing-kind partition (4, 3) west; partition (4, 4) west
    // (indoor on both sides) and placed shell wall (8, 3) north still survive.
    const afterSecondErase = setFreeformFloorTile(afterFirstErase, { x: 3, y: 3 }, "grass");
    expect(() => validateEditedFreeformTownSpec(afterSecondErase)).not.toThrow();
    expect(afterSecondErase.wallEdges).toEqual([
      { x: 8, y: 3, edge: "north", kind: "shell", style: "window", palette: "cafe" },
      { x: 4, y: 4, edge: "west", kind: "partition" },
    ]);

    // When a pruned partition edge is NOT an auto-derived shell after the floor edit, its orphan wallLook is dropped.
    const specWithOrphanLook: FreeformTownSpec = {
      ...base,
      floors: [...base.floors, { x: 8, y: 6, kind: "house-wood" }],
      wallEdges: [
        ...base.wallEdges,
        { x: 9, y: 6, edge: "west", kind: "partition" },
      ],
      wallLooks: [
        { x: 2, y: 2, edge: "north", style: "window" },
        { x: 9, y: 6, edge: "west", style: "window", palette: "gym" },
      ],
    };
    const afterOrphanErase = setFreeformFloorTile(specWithOrphanLook, { x: 8, y: 6 }, "grass");
    expect(afterOrphanErase.wallEdges).toEqual([
      { x: 8, y: 3, edge: "north", kind: "shell", style: "window", palette: "cafe" },
    ]);
    expect(afterOrphanErase.wallLooks).toEqual([{ x: 2, y: 2, edge: "north", style: "window" }]);

    // Dropping the last wallLook omits the wallLooks property cleanly.
    const specWithOnlyOrphanLook: FreeformTownSpec = {
      ...specWithOrphanLook,
      wallLooks: [{ x: 9, y: 6, edge: "west", style: "window", palette: "gym" }],
    };
    const afterOnlyOrphanErase = setFreeformFloorTile(
      specWithOnlyOrphanLook,
      { x: 8, y: 6 },
      "grass",
    );
    expect("wallLooks" in afterOnlyOrphanErase).toBe(false);
  });

  it("adds and removes custom labeled regions on spec.regions without modifying floors or items", () => {
    let spec = BLANK_ORGANIC_TOWN_SPEC();
    spec = setFreeformFloorTile(spec, { x: 4, y: 4 }, "house-wood");
    spec = setFreeformDoorEdge(spec, { x: 4, y: 4, edge: "south" }, true);
    spec = placeFreeformItem(spec, "tree", 10, 10);

    const withAutoId = addFreeformRegionLabel(spec, {
      label: "East Meadow",
      rect: { x: 8, y: 8, width: 5, height: 5 },
    });
    expect(withAutoId.regions).toEqual([
      { id: "east-meadow-8-8", label: "East Meadow", rect: { x: 8, y: 8, width: 5, height: 5 } },
    ]);
    expect(withAutoId.floors).toEqual(spec.floors);
    expect(withAutoId.items).toEqual(spec.items);

    const withExplicitId = addFreeformRegionLabel(withAutoId, {
      id: "workshop-wing",
      label: "Workshop Wing",
      rect: { x: 3, y: 3, width: 3, height: 3 },
    });
    expect(withExplicitId.regions).toHaveLength(2);
    expect(withExplicitId.regions?.[1]).toEqual({
      id: "workshop-wing",
      label: "Workshop Wing",
      rect: { x: 3, y: 3, width: 3, height: 3 },
    });

    // Rejects duplicate id, out-of-bounds rect, and empty label.
    expect(() =>
      addFreeformRegionLabel(withExplicitId, {
        id: "workshop-wing",
        label: "Other",
        rect: { x: 0, y: 0, width: 2, height: 2 },
      }),
    ).toThrow(TownSpecValidationError);
    expect(() =>
      addFreeformRegionLabel(withExplicitId, {
        label: "Too Far",
        rect: { x: 22, y: 22, width: 4, height: 4 },
      }),
    ).toThrow(TownSpecValidationError);
    expect(() =>
      addFreeformRegionLabel(withExplicitId, {
        label: "   ",
        rect: { x: 0, y: 0, width: 2, height: 2 },
      }),
    ).toThrow(TownSpecValidationError);

    // Removing a region label leaves floors, doors, and items untouched.
    const afterRemoveOne = removeFreeformRegionLabel(withExplicitId, "workshop-wing");
    expect(afterRemoveOne.regions).toEqual([
      { id: "east-meadow-8-8", label: "East Meadow", rect: { x: 8, y: 8, width: 5, height: 5 } },
    ]);
    expect(afterRemoveOne.floors).toEqual(spec.floors);
    expect(afterRemoveOne.doors).toEqual(spec.doors);
    expect(afterRemoveOne.items).toEqual(spec.items);

    const afterRemoveAll = removeFreeformRegionLabel(afterRemoveOne, "east-meadow-8-8");
    expect("regions" in afterRemoveAll).toBe(false);
    expect(afterRemoveAll.items).toEqual(spec.items);
    expect(() => removeFreeformRegionLabel(afterRemoveAll, "missing")).toThrow(
      TownSpecValidationError,
    );
  });
});
