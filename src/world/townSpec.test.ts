import { describe, expect, it } from "vitest";
import { tileKey } from "./grid.ts";
import { ROOM_CATALOG, isRoomTypeId } from "./rooms.ts";
import { findTileRoute } from "./route.ts";
import {
  DEFAULT_TOWN_SPEC,
  MAX_TOWN_SIDE,
  OUTDOOR_DECOR_KINDS,
  TownSpecValidationError,
  compileTownSpec,
  createHomePlot,
  furnitureFootprintTiles,
  isOutdoorDecorKind,
  isTileInRect,
  rectTiles,
  validateTownSpec,
  type PlacedHomeRoom,
  type TownSpec,
} from "./townSpec.ts";

function minimalTownSpec(overrides: Partial<TownSpec> = {}): TownSpec {
  return {
    cols: 20,
    rows: 20,
    rooms: [],
    pathTiles: [],
    outdoorDecor: [],
    ...overrides,
  };
}

describe("ROOM_CATALOG", () => {
  it("gives every room type one fixed positive footprint with valid in-bounds furniture, slots, and doors", () => {
    const entries = Object.values(ROOM_CATALOG);
    expect(entries.length).toBeGreaterThanOrEqual(11);
    for (const type of ["library", "gym"] as const) {
      const def = ROOM_CATALOG[type];
      expect(def.slots.length).toBeGreaterThanOrEqual(4);
      expect(def.doorEdges.length).toBeGreaterThanOrEqual(1);
    }

    const clockTowerDef = ROOM_CATALOG["clock-tower"];
    expect(clockTowerDef.category).toBe("outdoor");
    expect(clockTowerDef.buildingKind).toBeNull();
    expect(clockTowerDef.footprint).toEqual({ width: 5, height: 5 });
    expect(clockTowerDef.floor).toBe("grass");
    expect(clockTowerDef.wallEdges).toEqual([]);
    expect(clockTowerDef.doorEdges).toEqual([]);
    expect(clockTowerDef.furniture.filter((item) => item.kind === "clock-tower")).toEqual([
      {
        idSuffix: "tower",
        kind: "clock-tower",
        origin: { x: 2, y: 2 },
        footprint: { width: 1, height: 1 },
        facing: "south",
      },
    ]);
    const clockFlowerBeds = clockTowerDef.furniture.filter((item) => item.kind === "flower-bed");
    expect(clockFlowerBeds).toHaveLength(8);
    expect(clockFlowerBeds.map((item) => item.origin)).toEqual([
      { x: 1, y: 1 },
      { x: 2, y: 1 },
      { x: 3, y: 1 },
      { x: 1, y: 2 },
      { x: 3, y: 2 },
      { x: 1, y: 3 },
      { x: 2, y: 3 },
      { x: 3, y: 3 },
    ]);
    expect(clockTowerDef.furniture).toHaveLength(9);
    expect(clockTowerDef.slots.length).toBeGreaterThanOrEqual(6);
    expect(clockTowerDef.slots.every((slot) => slot.kind === "clock-spot")).toBe(true);
    expect(
      clockTowerDef.slots.every(
        (slot) =>
          slot.tile.x === 0 || slot.tile.x === 4 || slot.tile.y === 0 || slot.tile.y === 4,
      ),
    ).toBe(true);

    const ceoOfficeDef = ROOM_CATALOG["ceo-office"];
    expect(ceoOfficeDef.category).toBe("indoor");
    expect(ceoOfficeDef.buildingKind).toBe("ceo-office");
    expect(ceoOfficeDef.defaultLabel).toBe("CEO Office");
    expect(ceoOfficeDef.maxPerTown).toBe(1);
    expect(ceoOfficeDef.footprint).toEqual({ width: 8, height: 7 });
    expect(ceoOfficeDef.floor).toBe("ceo-carpet");
    expect(ceoOfficeDef.wallEdges).toEqual(["north", "west"]);
    expect(ceoOfficeDef.doorEdges.length).toBeGreaterThanOrEqual(1);
    expect(ceoOfficeDef.furniture.filter((item) => item.kind === "desk")).toHaveLength(1);
    expect(ceoOfficeDef.furniture.filter((item) => item.kind === "sofa")).toHaveLength(2);
    expect(ceoOfficeDef.furniture.filter((item) => item.kind === "chair")).toHaveLength(1);
    expect(ceoOfficeDef.slots.filter((slot) => slot.kind === "ceo-sofa-seat")).toHaveLength(4);
    expect(ceoOfficeDef.slots.filter((slot) => slot.kind === "ceo-chair-seat")).toHaveLength(4);
    expect(DEFAULT_TOWN_SPEC().rooms.some((room) => room.type === "ceo-office")).toBe(false);

    const usageVaultDef = ROOM_CATALOG["usage-vault"];
    expect(usageVaultDef.category).toBe("outdoor");
    expect(usageVaultDef.buildingKind).toBeNull();
    expect(usageVaultDef.defaultLabel).toBe("Usage Vault");
    expect(usageVaultDef.maxPerTown).toBe(1);
    expect(usageVaultDef.footprint).toEqual({ width: 4, height: 4 });
    expect(usageVaultDef.floor).toBe("vault-stone");
    expect(usageVaultDef.wallEdges).toEqual([]);
    expect(usageVaultDef.doorEdges).toEqual([]);
    expect(usageVaultDef.furniture).toEqual([
      {
        idSuffix: "vault",
        kind: "usage-vault",
        origin: { x: 0, y: 0 },
        footprint: { width: 4, height: 4 },
        facing: "south",
      },
    ]);
    expect(usageVaultDef.slots).toEqual([]);
    expect(DEFAULT_TOWN_SPEC().rooms.some((room) => room.type === "usage-vault")).toBe(false);

    for (const def of entries) {
      expect(isRoomTypeId(def.type)).toBe(true);
      expect(def.footprint.width).toBeGreaterThanOrEqual(1);
      expect(def.footprint.height).toBeGreaterThanOrEqual(1);

      const bounds = { x: 0, y: 0, width: def.footprint.width, height: def.footprint.height };
      const furnitureTiles = new Set<string>();
      for (const item of def.furniture) {
        const tiles = furnitureFootprintTiles({
          id: item.idSuffix,
          kind: item.kind,
          origin: item.origin,
          footprint: item.footprint,
          facing: item.facing,
        });
        for (const tile of tiles) {
          expect(isTileInRect(tile, bounds)).toBe(true);
          const key = tileKey(tile);
          expect(furnitureTiles.has(key)).toBe(false);
          furnitureTiles.add(key);
        }
      }

      for (const slot of def.slots) {
        expect(isTileInRect(slot.tile, bounds)).toBe(true);
        expect(furnitureTiles.has(tileKey(slot.tile))).toBe(false);
      }

      for (const door of def.doorEdges) {
        const edgeSpan =
          door.edge === "north" || door.edge === "south"
            ? def.footprint.width
            : def.footprint.height;
        expect(door.offset).toBeGreaterThanOrEqual(0);
        expect(door.offset).toBeLessThan(edgeSpan);
      }
    }

    expect(isRoomTypeId("nonexistent-room")).toBe(false);
  });
});

const EXPECTED_DEFAULT_OUTDOOR_DECOR: TownSpec["outdoorDecor"] = [
  { id: "park-tree-1", kind: "tree", origin: { x: 12, y: 1 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "park-tree-2", kind: "tree", origin: { x: 14, y: 1 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "park-tree-3", kind: "tree", origin: { x: 12, y: 2 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "park-tree-4", kind: "tree", origin: { x: 12, y: 3 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "park-tree-5", kind: "tree", origin: { x: 22, y: 3 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "park-tree-6", kind: "tree", origin: { x: 12, y: 6 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "park-tree-7", kind: "tree", origin: { x: 22, y: 6 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "park-tree-8", kind: "tree", origin: { x: 12, y: 8 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "park-tree-9", kind: "tree", origin: { x: 16, y: 8 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "park-tree-10", kind: "tree", origin: { x: 22, y: 7 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "park-flowers-1", kind: "flower-bed", origin: { x: 13, y: 1 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "park-flowers-2", kind: "flower-bed", origin: { x: 15, y: 1 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "park-flowers-3", kind: "flower-bed", origin: { x: 15, y: 3 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "park-flowers-4", kind: "flower-bed", origin: { x: 16, y: 7 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "street-tree-1", kind: "tree", origin: { x: 0, y: 0 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "street-tree-2", kind: "tree", origin: { x: 0, y: 8 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "street-tree-3", kind: "tree", origin: { x: 8, y: 8 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "street-tree-4", kind: "tree", origin: { x: 11, y: 8 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "street-tree-5", kind: "tree", origin: { x: 23, y: 1 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "street-tree-6", kind: "tree", origin: { x: 23, y: 8 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "street-tree-7", kind: "tree", origin: { x: 0, y: 16 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "street-tree-8", kind: "tree", origin: { x: 8, y: 16 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "street-tree-9", kind: "tree", origin: { x: 22, y: 16 }, footprint: { width: 1, height: 1 }, facing: "south" },
  { id: "street-tree-10", kind: "tree", origin: { x: 23, y: 22 }, footprint: { width: 1, height: 1 }, facing: "south" },
];

describe("DEFAULT_TOWN_SPEC", () => {
  it("produces the fixed 24x24 square default with office, park, café, one unassigned stage-1 home, connecting paths off the 7x7 reserve, and the exact default park/street outdoor decor (no lamp-posts)", () => {
    const spec = DEFAULT_TOWN_SPEC();
    const roundTripped: unknown = JSON.parse(JSON.stringify(spec));
    const validated = validateTownSpec(roundTripped);

    expect(validated).toEqual(spec);
    expect(validated.cols).toBe(24);
    expect(validated.rows).toBe(24);
    expect(validated.outdoorDecor).toEqual(EXPECTED_DEFAULT_OUTDOOR_DECOR);
    expect(validated.outdoorDecor.filter((item) => item.kind === "lamp-post")).toEqual([]);

    expect(validated.rooms.map((room) => ({ id: room.id, type: room.type, x: room.x, y: room.y }))).toEqual([
      { id: "office-desks", type: "office-desks", x: 1, y: 1 },
      { id: "park", type: "park", x: 12, y: 1 },
      { id: "cafe", type: "cafe", x: 1, y: 11 },
      { id: "home-1", type: "home", x: 12, y: 11 },
    ]);

    const homes = validated.rooms.filter((room) => room.type === "home");
    expect(homes).toHaveLength(1);
    const home = homes[0];
    expect(home).toBeDefined();
    if (home !== undefined) {
      expect(home.stage).toBe(1);
      expect(home.plot.plotRect).toEqual({ x: 12, y: 11, width: 8, height: 8 });
      expect(home.plot.maxHouseRect).toEqual({ x: 12, y: 11, width: 7, height: 7 });
      for (const pathTile of validated.pathTiles) {
        expect(isTileInRect(pathTile, home.plot.maxHouseRect)).toBe(false);
      }
    }

    const compiledA = compileTownSpec(spec);
    const compiledB = compileTownSpec(validated);
    expect(compiledB.floorAscii).toEqual(compiledA.floorAscii);
    expect(compiledB.buildings).toEqual(compiledA.buildings);
    expect(compiledB.slots).toEqual(compiledA.slots);

    // Office south doorway (6,7) opens directly onto a walkable path tile (6,8).
    expect(compiledA.walkableTileKeys.has(tileKey({ x: 6, y: 7 }))).toBe(true);
    expect(compiledA.walkableTileKeys.has(tileKey({ x: 6, y: 8 }))).toBe(true);
    expect(compiledA.floors[8]?.[6]).toBe("path");
  });
});

describe("validateTownSpec & compileTownSpec validation", () => {
  it("fails with a clear error on an unknown room type", () => {
    const raw: unknown = {
      cols: 20,
      rows: 20,
      rooms: [{ id: "mystery-1", type: "secret-bunker", x: 1, y: 1 }],
      pathTiles: [],
      outdoorDecor: [],
    };

    expect(() => validateTownSpec(raw)).toThrow(TownSpecValidationError);
    expect(() => validateTownSpec(raw)).toThrow(/Unknown room type "secret-bunker"/);
  });

  it("fails with a clear error when two rooms overlap", () => {
    const spec = minimalTownSpec({
      rooms: [
        { id: "cafe-a", type: "cafe", x: 2, y: 2 },
        { id: "post-b", type: "post-office", x: 5, y: 4 },
      ],
    });

    expect(() => validateTownSpec(spec)).toThrow(TownSpecValidationError);
    expect(() => compileTownSpec(spec)).toThrow(/Room "post-b" overlaps room "cafe-a" at \(5,4\)/);
  });

  it("fails with a clear error on out-of-bounds room, path, or outdoor decor placement", () => {
    const negativeOrigin = minimalTownSpec({
      rooms: [{ id: "cafe-neg", type: "cafe", x: -1, y: 2 }],
    });
    expect(() => compileTownSpec(negativeOrigin)).toThrow(TownSpecValidationError);
    expect(() => compileTownSpec(negativeOrigin)).toThrow(/out of bounds/i);

    const pastRightEdge = minimalTownSpec({
      cols: 10,
      rows: 10,
      rooms: [{ id: "cafe-east", type: "cafe", x: 6, y: 1 }],
    });
    expect(() => compileTownSpec(pastRightEdge)).toThrow(TownSpecValidationError);
    expect(() => compileTownSpec(pastRightEdge)).toThrow(/out of bounds/i);

    const pastBottomEdge = minimalTownSpec({
      cols: 10,
      rows: 10,
      rooms: [{ id: "cafe-south", type: "cafe", x: 1, y: 6 }],
    });
    expect(() => compileTownSpec(pastBottomEdge)).toThrow(TownSpecValidationError);
    expect(() => compileTownSpec(pastBottomEdge)).toThrow(/out of bounds/i);

    const badPath = minimalTownSpec({
      cols: 10,
      rows: 10,
      pathTiles: [{ x: 10, y: 2 }],
    });
    expect(() => validateTownSpec(badPath)).toThrow(/out of bounds/i);

    const badDecor = minimalTownSpec({
      cols: 10,
      rows: 10,
      outdoorDecor: [
        {
          id: "oob-tree",
          kind: "tree",
          origin: { x: 9, y: 10 },
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
      ],
    });
    expect(() => validateTownSpec(badDecor)).toThrow(/out of bounds/i);
  });

  it("fails with a clear error when a home room is missing a plot or has an invalid stage or plot", () => {
    const missingPlot: unknown = {
      cols: 20,
      rows: 20,
      rooms: [{ id: "home-no-plot", type: "home", x: 1, y: 1, stage: 1 }],
      pathTiles: [],
      outdoorDecor: [],
    };
    expect(() => validateTownSpec(missingPlot)).toThrow(TownSpecValidationError);
    expect(() => validateTownSpec(missingPlot)).toThrow(/Home room "home-no-plot" requires a plot/);

    const samplePlot = {
      row: 0,
      col: 0,
      plotRect: { x: 1, y: 1, width: 8, height: 8 },
      maxHouseRect: { x: 1, y: 1, width: 7, height: 7 },
    };

    const badStage: unknown = {
      cols: 20,
      rows: 20,
      rooms: [{ id: "home-stage-2", type: "home", x: 1, y: 1, stage: 2, plot: samplePlot }],
      pathTiles: [],
      outdoorDecor: [],
    };
    expect(() => validateTownSpec(badStage)).toThrow(TownSpecValidationError);
    expect(() => validateTownSpec(badStage)).toThrow(/stage: 1/);

    const houseOutsidePlot = minimalTownSpec({
      rooms: [{ id: "home-shifted", type: "home", x: 5, y: 5, stage: 1, plot: samplePlot }],
    });
    expect(() => compileTownSpec(houseOutsidePlot)).toThrow(TownSpecValidationError);
    expect(() => compileTownSpec(houseOutsidePlot)).toThrow(/fit inside its plot\.maxHouseRect/);
  });

  it("rejects duplicate room ids, disconnected building groups, and decor blocking a room slot", () => {
    const duplicateIds = minimalTownSpec({
      rooms: [
        { id: "dup-room", type: "cafe", x: 1, y: 1 },
        { id: "dup-room", type: "post-office", x: 8, y: 1 },
      ],
    });
    expect(() => validateTownSpec(duplicateIds)).toThrow(/Duplicate room id "dup-room"/);

    const disconnectedGroup = minimalTownSpec({
      rooms: [
        { id: "office-a", type: "office-desks", x: 1, y: 1, buildingGroup: "office" },
        { id: "office-b", type: "meeting-room", x: 12, y: 1, buildingGroup: "office" },
      ],
    });
    expect(() => validateTownSpec(disconnectedGroup)).toThrow(/not orthogonally adjacent/);

    const groupedClockTower = minimalTownSpec({
      rooms: [{ id: "clock-1", type: "clock-tower", x: 1, y: 1, buildingGroup: "civic" }],
    });
    expect(() => validateTownSpec(groupedClockTower)).toThrow(
      /Outdoor room "clock-1" \(clock-tower\) cannot belong to buildingGroup "civic"/,
    );

    const blockedSlot = minimalTownSpec({
      rooms: [{ id: "cafe-1", type: "cafe", x: 1, y: 1 }],
      outdoorDecor: [
        {
          id: "bad-tree",
          kind: "tree",
          origin: { x: 2, y: 2 }, // collides with cafe seat-1 at local (1,1) -> world (2,2)
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
      ],
    });
    expect(() => compileTownSpec(blockedSlot)).toThrow(/blocked by furniture "bad-tree"/);
  });
});

describe("adjacent indoor room merging", () => {
  it("merges two horizontally adjacent indoor rooms in one building group into a single building with no wall on the shared edge", () => {
    const spec = minimalTownSpec({
      cols: 16,
      rows: 10,
      rooms: [
        {
          id: "office-desks",
          type: "office-desks",
          x: 1,
          y: 1,
          label: "Office",
          buildingGroup: "office",
        },
        {
          id: "office-meeting",
          type: "meeting-room",
          x: 10,
          y: 1,
          label: "Meeting",
          buildingGroup: "office",
        },
      ],
    });

    const map = compileTownSpec(spec);

    expect(map.buildings).toHaveLength(1);
    expect(map.buildings[0]).toEqual({
      id: "office",
      kind: "office",
      label: "Office",
      rect: { x: 1, y: 1, width: 13, height: 7 },
      wallEdges: ["north", "west"],
    });

    // Shared edge at x=10 has no wall: walking directly across from (9,4) to (10,4) takes 1 step.
    const route = findTileRoute(map, { x: 9, y: 4 }, { x: 10, y: 4 });
    expect(route).toEqual([
      { x: 9, y: 4 },
      { x: 10, y: 4 },
    ]);

    // Compiled room metadata keeps every placed room's id, type, label, and rect despite building merge.
    expect(map.rooms).toEqual([
      {
        id: "office-desks",
        type: "office-desks",
        label: "Office",
        rect: { x: 1, y: 1, width: 9, height: 7 },
      },
      {
        id: "office-meeting",
        type: "meeting-room",
        label: "Meeting",
        rect: { x: 10, y: 1, width: 4, height: 7 },
      },
    ]);
  });

  it("merges two vertically adjacent indoor rooms of the same type into one building with unique item ids and no shared north/south wall", () => {
    const spec = minimalTownSpec({
      cols: 10,
      rows: 14,
      rooms: [
        { id: "cafe-north", type: "cafe", x: 2, y: 1, label: "Double Café", buildingGroup: "double-cafe" },
        { id: "cafe-south", type: "cafe", x: 2, y: 6, buildingGroup: "double-cafe" },
      ],
    });

    const map = compileTownSpec(spec);

    expect(map.buildings).toHaveLength(1);
    expect(map.buildings[0]).toEqual({
      id: "double-cafe",
      kind: "cafe",
      label: "Double Café",
      rect: { x: 2, y: 1, width: 5, height: 10 },
      wallEdges: ["north", "west"],
    });

    // Shared horizontal edge between y=5 and y=6 is unobstructed on walkable column x=6 (east interior aisle).
    const route = findTileRoute(map, { x: 6, y: 5 }, { x: 6, y: 6 });
    expect(route).toEqual([
      { x: 6, y: 5 },
      { x: 6, y: 6 },
    ]);

    // Both rooms keep distinct slot and furniture ids.
    const cafeSeats = map.slots.filter((slot) => slot.kind === "cafe-seat");
    expect(cafeSeats).toHaveLength(12);
    expect(new Set(cafeSeats.map((slot) => slot.id)).size).toBe(12);
  });

  it("omits the shared west back wall where a wing meets a corridor and derives campus doorways from room door edges", () => {
    const spec = minimalTownSpec({
      cols: 16,
      rows: 19,
      rooms: [
        { id: "office-desks", type: "office-desks", x: 1, y: 1, buildingGroup: "office" },
        { id: "office-meeting", type: "meeting-room", x: 10, y: 1, buildingGroup: "office" },
        { id: "corridor", type: "corridor", x: 6, y: 8 },
        { id: "review-desk", type: "review-desk", x: 7, y: 12 },
      ],
    });

    const map = compileTownSpec(spec);

    const reviewBuilding = map.buildings.find((building) => building.kind === "review-desk");
    expect(reviewBuilding).toEqual({
      id: "review-desk",
      kind: "review-desk",
      label: "Review Desk",
      rect: { x: 7, y: 12, width: 5, height: 5 },
      wallEdges: ["north"],
    });
    expect(map.campus.doorwayTiles).toEqual([
      { x: 6, y: 8 },
      { x: 7, y: 15 },
    ]);

    // Verify every tile of the merged building rect has the expected interior floor.
    for (const tile of rectTiles(map.campus.officeRect)) {
      const floor = map.floors[tile.y]?.[tile.x];
      expect(floor === "office-carpet" || floor === "meeting-wood").toBe(true);
    }
  });

  it("validates and compiles optional home assignedBotId with one bot per home and one home per bot", () => {
    const makeHome = (
      id: string,
      x: number,
      col: number,
      assignedBotId?: string,
    ): PlacedHomeRoom => ({
      id,
      type: "home",
      x,
      y: 1,
      stage: 1,
      plot: createHomePlot(x, 1, 0, col),
      ...(assignedBotId !== undefined ? { assignedBotId } : {}),
    });

    const twoHomeSpec = (homeRooms: readonly PlacedHomeRoom[]): TownSpec =>
      minimalTownSpec({ cols: 20, rows: 12, rooms: homeRooms });

    // Valid: one assigned home and one unassigned home.
    const valid = validateTownSpec(
      twoHomeSpec([makeHome("home-a", 1, 0, "bot-synth-1"), makeHome("home-b", 11, 1)]),
    );
    const compiled = compileTownSpec(valid);
    const homePlotA = compiled.homePlots.find((p) => p.id === "home-a");
    const homePlotB = compiled.homePlots.find((p) => p.id === "home-b");
    expect(homePlotA?.assignedBotId).toBe("bot-synth-1");
    expect(homePlotB?.assignedBotId).toBeUndefined();
    expect(Object.hasOwn(homePlotB ?? {}, "assignedBotId")).toBe(false);

    // Rejects duplicate bot assignment across two homes.
    expect(() =>
      validateTownSpec(
        twoHomeSpec([
          makeHome("home-a", 1, 0, "bot-synth-1"),
          makeHome("home-b", 11, 1, "bot-synth-1"),
        ]),
      ),
    ).toThrow(/assigned to multiple homes/i);

    // Rejects empty, whitespace, non-string, or overly long assignedBotId.
    const baseHome = makeHome("home-a", 1, 0);
    for (const badId of ["", "   ", 42, null, "x".repeat(257)]) {
      expect(() =>
        validateTownSpec({
          cols: 20,
          rows: 12,
          rooms: [{ ...baseHome, assignedBotId: badId }],
          pathTiles: [],
          outdoorDecor: [],
        }),
      ).toThrow(TownSpecValidationError);
    }

    // Rejects assignedBotId on a non-home room.
    expect(() =>
      validateTownSpec({
        cols: 20,
        rows: 12,
        rooms: [{ id: "cafe-1", type: "cafe", x: 1, y: 1, assignedBotId: "bot-synth-1" }],
        pathTiles: [],
        outdoorDecor: [],
      }),
    ).toThrow(/cannot specify assignedBotId/i);

    // DEFAULT_TOWN_SPEC stays unassigned.
    const defaultHome = DEFAULT_TOWN_SPEC().rooms.find((room) => room.type === "home");
    expect(defaultHome?.assignedBotId).toBeUndefined();
  });

  it("caps cols and rows at MAX_TOWN_SIDE (256) in validateTownSpec", () => {
    expect(MAX_TOWN_SIDE).toBe(256);

    const maxSpec = minimalTownSpec({ cols: MAX_TOWN_SIDE, rows: MAX_TOWN_SIDE });
    expect(validateTownSpec(maxSpec)).toEqual(maxSpec);

    for (const oversized of [
      minimalTownSpec({ cols: MAX_TOWN_SIDE + 1, rows: 24 }),
      minimalTownSpec({ cols: 24, rows: MAX_TOWN_SIDE + 1 }),
      minimalTownSpec({ cols: 300, rows: 300 }),
    ]) {
      let caught: unknown;
      try {
        validateTownSpec(oversized);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TownSpecValidationError);
      if (caught instanceof TownSpecValidationError) {
        expect(caught.code).toBe("map-too-large");
        expect(caught.message).toMatch(/256/);
      }
    }
  });

  it("exports OUTDOOR_DECOR_KINDS as the single catalog driving isOutdoorDecorKind", () => {
    expect(OUTDOOR_DECOR_KINDS).toEqual([
      { kind: "tree", label: "Tree" },
      { kind: "flower-bed", label: "Flowerbed" },
      { kind: "lamp-post", label: "Lamp post" },
    ]);
    for (const entry of OUTDOOR_DECOR_KINDS) {
      expect(isOutdoorDecorKind(entry.kind)).toBe(true);
    }
    for (const bad of ["bench", "fountain", "", null, undefined, 42]) {
      expect(isOutdoorDecorKind(bad)).toBe(false);
    }
  });

  const expectValidationCode = (
    fn: () => unknown,
    expectedCode: TownSpecValidationError["code"],
  ): TownSpecValidationError => {
    try {
      fn();
    } catch (error) {
      expect(error).toBeInstanceOf(TownSpecValidationError);
      if (error instanceof TownSpecValidationError) {
        expect(error.code).toBe(expectedCode);
        return error;
      }
    }
    throw new Error(`Expected TownSpecValidationError with code "${String(expectedCode)}"`);
  };

  it("rejects outdoor decor on path floors and indoor/corridor interiors directly in compileTownSpec using floorGrid and interiorTileOwner", () => {
    const base = DEFAULT_TOWN_SPEC();

    // Path tile from pathTiles -> decor-on-path.
    expectValidationCode(
      () =>
        compileTownSpec({
          ...base,
          outdoorDecor: [
            ...base.outdoorDecor,
            {
              id: "path-tree",
              kind: "tree",
              origin: { x: 5, y: 9 },
              footprint: { width: 1, height: 1 },
              facing: "south",
            },
          ],
        }),
      "decor-on-path",
    );

    // Park path floorOverride -> decor-on-path.
    expectValidationCode(
      () =>
        compileTownSpec({
          ...base,
          outdoorDecor: [
            ...base.outdoorDecor,
            {
              id: "park-path-tree",
              kind: "tree",
              origin: { x: 13, y: 4 },
              footprint: { width: 1, height: 1 },
              facing: "south",
            },
          ],
        }),
      "decor-on-path",
    );

    // Empty indoor floor -> decor-in-room.
    const indoorErr = expectValidationCode(
      () =>
        compileTownSpec({
          ...base,
          outdoorDecor: [
            ...base.outdoorDecor,
            {
              id: "office-floor-tree",
              kind: "tree",
              origin: { x: 1, y: 2 },
              footprint: { width: 1, height: 1 },
              facing: "south",
            },
          ],
        }),
      "decor-in-room",
    );
    expect(indoorErr.detail).toEqual({
      code: "decor-in-room",
      decorKind: "tree",
      roomType: "office-desks",
      roomLabel: "Office",
    });

    // Corridor interior -> decor-in-room.
    const corridorErr = expectValidationCode(
      () =>
        compileTownSpec(
          minimalTownSpec({
            rooms: [{ id: "corridor-1", type: "corridor", x: 5, y: 5 }],
            outdoorDecor: [
              {
                id: "corridor-tree",
                kind: "tree",
                origin: { x: 5, y: 8 },
                footprint: { width: 1, height: 1 },
                facing: "south",
              },
            ],
          }),
        ),
      "decor-in-room",
    );
    expect(corridorErr.detail).toEqual({
      code: "decor-in-room",
      decorKind: "tree",
      roomType: "corridor",
    });

    // Outdoor room floor painted over pathTiles: Park's grass floor overwrites pathTiles -> allowed.
    const parkOverPath = compileTownSpec({
      ...base,
      pathTiles: [...base.pathTiles, { x: 14, y: 2 }],
      outdoorDecor: [
        ...base.outdoorDecor,
        {
          id: "park-over-path-tree",
          kind: "tree",
          origin: { x: 14, y: 2 },
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
      ],
    });
    expect(parkOverPath.floors[2]?.[14]).toBe("grass");

    // Indoor room painted over pathTiles -> still decor-in-room (not decor-on-path).
    const cafeOverPathErr = expectValidationCode(
      () =>
        compileTownSpec({
          ...base,
          pathTiles: [...base.pathTiles, { x: 4, y: 14 }],
          outdoorDecor: [
            ...base.outdoorDecor,
            {
              id: "cafe-over-path-tree",
              kind: "tree",
              origin: { x: 4, y: 14 },
              footprint: { width: 1, height: 1 },
              facing: "south",
            },
          ],
        }),
      "decor-in-room",
    );
    expect(cafeOverPathErr.detail).toEqual({
      code: "decor-in-room",
      decorKind: "tree",
      roomType: "cafe",
      roomLabel: "Café",
    });
  });

  it("allows at most one ceo-office room per town in validateTownSpec and compileTownSpec", () => {
    const singleSpec = minimalTownSpec({
      cols: 24,
      rows: 20,
      rooms: [{ id: "ceo-1", type: "ceo-office", x: 1, y: 1 }],
    });
    const compiled = compileTownSpec(singleSpec);
    expect(compiled.rooms.filter((room) => room.type === "ceo-office")).toHaveLength(1);
    expect(compiled.buildings.find((b) => b.id === "ceo-1")?.kind).toBe("ceo-office");
    expect(compiled.buildings.find((b) => b.id === "ceo-1")?.wallEdges).toEqual(["north", "west"]);
    expect(
      compiled.slots.filter(
        (slot) => slot.kind === "ceo-sofa-seat" || slot.kind === "ceo-chair-seat",
      ),
    ).toHaveLength(8);

    const duplicateSpec = minimalTownSpec({
      cols: 24,
      rows: 20,
      rooms: [
        { id: "ceo-1", type: "ceo-office", x: 1, y: 1 },
        { id: "ceo-2", type: "ceo-office", x: 12, y: 1 },
      ],
    });
    const err = expectValidationCode(() => validateTownSpec(duplicateSpec), "room-limit-exceeded");
    expect(err.detail).toEqual({
      code: "room-limit-exceeded",
      roomType: "ceo-office",
      maxCount: 1,
    });
    expectValidationCode(() => compileTownSpec(duplicateSpec), "room-limit-exceeded");
  });

  it("allows at most one usage-vault outdoor plaza per town in validateTownSpec and compileTownSpec", () => {
    const singleSpec = minimalTownSpec({
      cols: 20,
      rows: 20,
      rooms: [{ id: "vault-1", type: "usage-vault", x: 2, y: 2 }],
    });
    const compiled = compileTownSpec(singleSpec);
    expect(compiled.rooms.filter((room) => room.type === "usage-vault")).toHaveLength(1);
    expect(compiled.buildings).toEqual([]);
    expect(compiled.furniture.filter((item) => item.kind === "usage-vault")).toHaveLength(1);
    expect(compiled.slots).toEqual([]);

    const duplicateSpec = minimalTownSpec({
      cols: 20,
      rows: 20,
      rooms: [
        { id: "vault-1", type: "usage-vault", x: 2, y: 2 },
        { id: "vault-2", type: "usage-vault", x: 10, y: 2 },
      ],
    });
    const err = expectValidationCode(() => validateTownSpec(duplicateSpec), "room-limit-exceeded");
    expect(err.detail).toEqual({
      code: "room-limit-exceeded",
      roomType: "usage-vault",
      maxCount: 1,
    });
    expectValidationCode(() => compileTownSpec(duplicateSpec), "room-limit-exceeded");
  });
});
