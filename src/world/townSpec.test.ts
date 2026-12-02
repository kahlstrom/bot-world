import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { Graphics } from "pixi.js";
import { describe, expect, it } from "vitest";
import {
  assertMigratedTownMatchesPreMigration,
  buildFullCatalogTownSpec,
  buildOfficeDoorOnParkBenchTownSpec,
  withAssignedHomes,
  withSolidTreeAtTile,
} from "../../test/support/townFixtures.ts";
import { isRecord } from "../shared/isRecord.ts";
import { buildEnvironmentSceneEntries, drawTownFloors } from "./environmentDraw.ts";
import { fitGridProjection, tileKey, type TileCoord } from "./grid.ts";
import { buildZoneLabels } from "./labelLayout.ts";
import { createWorldLayoutFromTownMap } from "./placement.ts";
import {
  FLOOR_CATALOG,
  FLOOR_MATERIALS,
  ITEM_CATALOG,
  ROOM_CATALOG,
  WALL_EDGE_STYLES,
  WALL_PALETTE_KEYS,
  isFloorKind,
  isFloorMaterial,
  isFurnitureKind,
  isIndoorFloorKind,
  isRoomTypeId,
  isWallEdgeStyle,
  isWallPaletteKey,
  type FloorKind,
} from "./rooms.ts";
import { findTileRoute, getWalkableNeighbors } from "./route.ts";
import {
  DEFAULT_FREEFORM_TOWN_SPEC,
  DEFAULT_TOWN_SPEC,
  MAX_TOWN_SIDE,
  OUTDOOR_DECOR_KINDS,
  TownSpecValidationError,
  compileFreeformTownSpec,
  compileTownSpec,
  createHomePlot,
  furnitureFootprintTiles,
  isFreeformTownSpec,
  isOutdoorDecorKind,
  isTileInRect,
  migrateTownSpecToFreeform,
  normalizeHexColor,
  rectTiles,
  validateFreeformTownSpec,
  validateFreeformTownSpecWithNotes,
  validateTownSpec,
  type FloorTileSpec,
  type FreeformTownSpec,
  type PlacedHomeRoom,
  type PlacedRoom,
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

function expectValidationCode(
  fn: () => unknown,
  expectedCode: TownSpecValidationError["code"],
): TownSpecValidationError {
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
    expect(ceoOfficeDef.furniture.filter((item) => item.kind === "waiting-sofa")).toHaveLength(2);
    expect(ceoOfficeDef.furniture.filter((item) => item.kind === "sofa")).toHaveLength(0);
    expect(ceoOfficeDef.slots.filter((slot) => slot.kind === "desk-seat")).toHaveLength(1);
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
    expect(cafeSeats).toHaveLength(14);
    expect(new Set(cafeSeats.map((slot) => slot.id)).size).toBe(14);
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

    // Valid: one assigned home and one unassigned home (assignment lands on compiled bed & bedside slot).
    const valid = validateTownSpec(
      twoHomeSpec([makeHome("home-a", 1, 0, "bot-synth-1"), makeHome("home-b", 11, 1)]),
    );
    const compiled = compileTownSpec(valid);
    const bedA = compiled.furniture.find((item) => item.id === "home-a-bed");
    const bedB = compiled.furniture.find((item) => item.id === "home-b-bed");
    const bedsideA = compiled.slots.find((slot) => slot.kind === "bedside" && slot.houseId === "home-a");
    const bedsideB = compiled.slots.find((slot) => slot.kind === "bedside" && slot.houseId === "home-b");
    expect(bedA?.assignedBotId).toBe("bot-synth-1");
    expect(bedsideA?.assignedBotId).toBe("bot-synth-1");
    expect(bedB?.assignedBotId).toBeUndefined();
    expect(bedsideB?.assignedBotId).toBeUndefined();
    expect(Object.hasOwn(bedB ?? {}, "assignedBotId")).toBe(false);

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

function fillFloorRect(
  x: number,
  y: number,
  width: number,
  height: number,
  kind: FloorKind,
): FloorTileSpec[] {
  return rectTiles({ x, y, width, height }).map((tile) => ({ x: tile.x, y: tile.y, kind }));
}

function minimalFreeformSpec(overrides: Partial<FreeformTownSpec> = {}): FreeformTownSpec {
  return {
    cols: 16,
    rows: 16,
    floors: [],
    wallEdges: [],
    doors: [],
    items: [],
    ...overrides,
  };
}

describe("FreeformTownSpec (schema 4)", () => {
  it("compiles a hand-built schema 4 spec without rooms as atoms, with optional labeled regions", () => {
    expect(isFloorKind("house-wood")).toBe(true);
    expect(isFloorKind("not-a-floor")).toBe(false);
    expect(isIndoorFloorKind("house-wood")).toBe(true);
    expect(isIndoorFloorKind("grass")).toBe(false);
    expect(isIndoorFloorKind("corridor-carpet")).toBe(false);
    expect(isFurnitureKind("desk")).toBe(true);
    expect(isFurnitureKind("not-an-item")).toBe(false);

    const spec = minimalFreeformSpec({
      cols: 12,
      rows: 10,
      floors: [
        ...fillFloorRect(2, 2, 5, 4, "office-carpet"),
        { x: 4, y: 6, kind: "path" },
        { x: 4, y: 7, kind: "path" },
      ],
      wallEdges: [],
      doors: [{ x: 4, y: 5, edge: "south" }],
      items: [
        {
          id: "desk-1",
          kind: "desk",
          origin: { x: 4, y: 3 },
          footprint: { width: 1, height: 1 },
          facing: "west",
          assignedBotId: "bot-alpha",
        },
        {
          id: "tree-1",
          kind: "tree",
          origin: { x: 9, y: 2 },
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
      ],
    });

    const validated = validateFreeformTownSpec(spec);
    expect(validated).toEqual(spec);
    expect(isFreeformTownSpec(validated)).toBe(true);
    expect(isFreeformTownSpec(DEFAULT_TOWN_SPEC())).toBe(false);

    const map = compileFreeformTownSpec(validated);
    expect(map.cols).toBe(12);
    expect(map.rows).toBe(10);
    expect(map.rooms).toEqual([]);
    expect(map.buildings).toEqual([]);
    expect(map.regions).toEqual([]);
    expect(map.floors[2]?.[2]).toBe("office-carpet");
    expect(map.floors[0]?.[0]).toBe("grass");
    expect(map.floors[6]?.[4]).toBe("path");
    expect(map.floorAscii[2]?.slice(2, 7)).toBe("ooooo");
    expect(map.furniture).toHaveLength(2);
    expect(map.furniture[0]?.assignedBotId).toBe("bot-alpha");
    expect(map.doors).toEqual([
      { tile: { x: 4, y: 5 }, edge: "south", kind: "shell", wallStyle: "office" },
    ]);

    // Optional labeled regions are preserved (with or without roomType).
    const withRegions = compileFreeformTownSpec({
      ...spec,
      regions: [
        { id: "studio", label: "Studio", rect: { x: 2, y: 2, width: 5, height: 4 } },
        {
          id: "office-tag",
          label: "Main Office",
          rect: { x: 2, y: 2, width: 5, height: 4 },
          roomType: "office-desks",
        },
      ],
    });
    expect(withRegions.regions).toHaveLength(2);
    expect(withRegions.rooms).toEqual([
      {
        id: "office-tag",
        type: "office-desks",
        label: "Main Office",
        rect: { x: 2, y: 2, width: 5, height: 4 },
      },
    ]);
  });

  it("auto-walls indoor/outdoor boundaries as 4-sided pathfinding shells and blocks north/west crossing except at doors", () => {
    // 5x5 indoor floor at (2,2)..(6,6) with a north door at (4,2) (specified from outer side (4,1) south)
    // and a west door at (2,4), plus an interior partition at x=4 with a door at (4,4) east.
    const spec = minimalFreeformSpec({
      cols: 12,
      rows: 12,
      floors: fillFloorRect(2, 2, 5, 5, "house-wood"),
      wallEdges: [
        { x: 4, y: 2, edge: "east" },
        { x: 4, y: 3, edge: "east" },
        { x: 4, y: 4, edge: "east" },
        { x: 4, y: 5, edge: "east" },
        { x: 4, y: 6, edge: "east" },
      ],
      doors: [
        { x: 4, y: 1, edge: "south" }, // canonical N:4,2 (north door on auto-wall)
        { x: 2, y: 4, edge: "west" }, // canonical W:2,4 (west door on auto-wall)
        { x: 4, y: 4, edge: "east" }, // canonical W:5,4 (partition door)
      ],
      items: [],
    });

    const map = compileFreeformTownSpec(spec);

    // 4-sided perimeter of 5x5 = 20 shell edges minus 2 shell doors = 18 shell segments,
    // plus 5 partition segments minus 1 partition door = 4 partition segments -> 22 total.
    expect(map.wallSegments).toHaveLength(22);
    const shellSegments = map.wallSegments?.filter((segment) => segment.kind === "shell") ?? [];
    expect(shellSegments).toHaveLength(18);
    expect(shellSegments.some((s) => s.edge === "south")).toBe(true);
    expect(shellSegments.some((s) => s.edge === "east")).toBe(true);

    // North crossing blocked at non-door (3,2) <-> (3,1), allowed at door (4,2) <-> (4,1).
    expect(getWalkableNeighbors(map, { x: 3, y: 2 })).not.toContainEqual({ x: 3, y: 1 });
    expect(getWalkableNeighbors(map, { x: 3, y: 1 })).not.toContainEqual({ x: 3, y: 2 });
    expect(getWalkableNeighbors(map, { x: 4, y: 2 })).toContainEqual({ x: 4, y: 1 });
    expect(getWalkableNeighbors(map, { x: 4, y: 1 })).toContainEqual({ x: 4, y: 2 });

    // West crossing blocked at non-door (2,3) <-> (1,3), allowed at door (2,4) <-> (1,4).
    expect(getWalkableNeighbors(map, { x: 2, y: 3 })).not.toContainEqual({ x: 1, y: 3 });
    expect(getWalkableNeighbors(map, { x: 1, y: 3 })).not.toContainEqual({ x: 2, y: 3 });
    expect(getWalkableNeighbors(map, { x: 2, y: 4 })).toContainEqual({ x: 1, y: 4 });
    expect(getWalkableNeighbors(map, { x: 1, y: 4 })).toContainEqual({ x: 2, y: 4 });

    // South and east shell edges also block crossing (4-sided pathfinding shell) when no door is placed.
    expect(getWalkableNeighbors(map, { x: 4, y: 6 })).not.toContainEqual({ x: 4, y: 7 });
    expect(getWalkableNeighbors(map, { x: 6, y: 4 })).not.toContainEqual({ x: 7, y: 4 });

    // Interior partition blocks (4,3) <-> (5,3), allows (4,4) <-> (5,4).
    expect(getWalkableNeighbors(map, { x: 4, y: 3 })).not.toContainEqual({ x: 5, y: 3 });
    expect(getWalkableNeighbors(map, { x: 4, y: 4 })).toContainEqual({ x: 5, y: 4 });

    // Route from outside (3,1) to inside (5,3) must go through north door (4,2) and partition door (4,4)->(5,4).
    const route = findTileRoute(map, { x: 3, y: 1 }, { x: 5, y: 3 });
    expect(route).not.toBeNull();

    // Adjacent indoor floors of different kinds merge seamlessly without an auto-wall between them.
    const mergedMap = compileFreeformTownSpec(
      minimalFreeformSpec({
        cols: 10,
        rows: 8,
        floors: [
          ...fillFloorRect(1, 1, 3, 3, "office-carpet"),
          ...fillFloorRect(4, 1, 3, 3, "meeting-wood"),
        ],
      }),
    );
    expect(getWalkableNeighbors(mergedMap, { x: 3, y: 2 })).toContainEqual({ x: 4, y: 2 });
    expect(getWalkableNeighbors(mergedMap, { x: 4, y: 2 })).toContainEqual({ x: 3, y: 2 });
  });

  it("marks all item footprints unwalkable and keeps derived slots walkable and reachable", () => {
    const spec = minimalFreeformSpec({
      cols: 16,
      rows: 14,
      floors: [
        ...fillFloorRect(1, 1, 11, 8, "office-carpet"),
        { x: 6, y: 9, kind: "path" },
      ],
      doors: [{ x: 6, y: 8, edge: "south" }],
      items: [
        {
          id: "desk-1",
          kind: "desk",
          origin: { x: 3, y: 2 },
          footprint: { width: 1, height: 1 },
          facing: "west",
          assignedBotId: "bot-worker",
        },
        {
          id: "bed-1",
          kind: "bed",
          origin: { x: 6, y: 2 },
          footprint: { width: 1, height: 2 },
          facing: "south",
          assignedBotId: "bot-worker",
        },
        {
          id: "meeting-1",
          kind: "meeting-table",
          origin: { x: 9, y: 3 },
          footprint: { width: 2, height: 2 },
          facing: "south",
        },
        {
          id: "shelf-1",
          kind: "bookshelf",
          origin: { x: 2, y: 6 },
          footprint: { width: 2, height: 1 },
          facing: "south",
        },
        {
          id: "plant-1",
          kind: "plant",
          origin: { x: 1, y: 1 },
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
        {
          id: "clock-1",
          kind: "clock-tower",
          origin: { x: 14, y: 4 },
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
      ],
    });

    const map = compileFreeformTownSpec(spec);

    // Every tile covered by every item footprint is unwalkable.
    for (const item of map.furniture) {
      for (const tile of furnitureFootprintTiles(item)) {
        expect(map.walkableTileKeys.has(tileKey(tile))).toBe(false);
        expect(findTileRoute(map, { x: 6, y: 9 }, tile)).toBeNull();
      }
    }

    // Derived slots exist, stay walkable, carry itemId/assignedBotId, and are reachable from outside via the door.
    const deskSlot = map.slots.find((slot) => slot.kind === "desk-seat");
    expect(deskSlot).toEqual({
      kind: "desk-seat",
      id: "desk-1-desk-seat-1",
      tile: { x: 2, y: 2 },
      facing: "east",
      itemId: "desk-1",
      assignedBotId: "bot-worker",
    });

    const bedSlot = map.slots.find((slot) => slot.kind === "bedside");
    expect(bedSlot).toEqual({
      kind: "bedside",
      id: "bed-1-bedside-1",
      tile: { x: 5, y: 3 },
      facing: "east",
      houseId: "bed-1",
      itemId: "bed-1",
      assignedBotId: "bot-worker",
    });

    const meetingSlots = map.slots.filter((slot) => slot.kind === "meeting-seat");
    expect(meetingSlots).toHaveLength(4);

    const librarySlots = map.slots.filter((slot) => slot.kind === "library-seat");
    expect(librarySlots.map((slot) => slot.tile)).toEqual([
      { x: 2, y: 7 },
      { x: 3, y: 7 },
    ]);

    const clockSlots = map.slots.filter((slot) => slot.kind === "clock-spot");
    expect(clockSlots).toHaveLength(4);

    for (const slot of map.slots) {
      expect(map.walkableTileKeys.has(tileKey(slot.tile))).toBe(true);
      expect(findTileRoute(map, { x: 6, y: 9 }, slot.tile)).not.toBeNull();
    }
  });

  it("rejects disconnected doors, overlapping items, wall-straddling items, floor mismatches, and invalid assignments", () => {
    const indoorRoom = fillFloorRect(2, 2, 5, 5, "house-wood");

    // 1. Disconnected door floating on open grass (no wall edge).
    expectValidationCode(
      () =>
        validateFreeformTownSpec(
          minimalFreeformSpec({
            floors: indoorRoom,
            doors: [{ x: 10, y: 10, edge: "north" }],
          }),
        ),
      "disconnected-door",
    );

    // 2. Disconnected door floating inside an indoor room with no partition.
    expectValidationCode(
      () =>
        validateFreeformTownSpec(
          minimalFreeformSpec({
            floors: indoorRoom,
            doors: [{ x: 4, y: 4, edge: "east" }],
          }),
        ),
      "disconnected-door",
    );

    // 3. Disconnected door opening off the map edge.
    expectValidationCode(
      () =>
        validateFreeformTownSpec(
          minimalFreeformSpec({
            floors: fillFloorRect(0, 0, 3, 3, "house-wood"),
            doors: [{ x: 1, y: 0, edge: "north" }],
          }),
        ),
      "disconnected-door",
    );

    // 4. Disconnected door blocked by an item on its inner or outer tile.
    expectValidationCode(
      () =>
        validateFreeformTownSpec(
          minimalFreeformSpec({
            floors: indoorRoom,
            doors: [{ x: 4, y: 2, edge: "north" }],
            items: [
              {
                id: "desk-blocks-door",
                kind: "desk",
                origin: { x: 4, y: 2 },
                footprint: { width: 1, height: 1 },
                facing: "west",
              },
            ],
          }),
        ),
      "disconnected-door",
    );
    expectValidationCode(
      () =>
        validateFreeformTownSpec(
          minimalFreeformSpec({
            floors: indoorRoom,
            doors: [{ x: 4, y: 2, edge: "north" }],
            items: [
              {
                id: "tree-blocks-door",
                kind: "tree",
                origin: { x: 4, y: 1 },
                footprint: { width: 1, height: 1 },
                facing: "south",
              },
            ],
          }),
        ),
      "disconnected-door",
    );

    // 4b. Walkable self-seats on either door landing (outer bench-seat or inner waiting-chair) do not block doors.
    const walkableDoorSpec = validateFreeformTownSpec(
      minimalFreeformSpec({
        floors: indoorRoom,
        doors: [
          { x: 4, y: 6, edge: "south" },
          { x: 6, y: 4, edge: "east" },
        ],
        items: [
          {
            id: "bench-on-south-landing",
            kind: "bench-seat",
            origin: { x: 4, y: 7 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          {
            id: "waiting-chair-on-east-inner",
            kind: "waiting-chair",
            origin: { x: 6, y: 4 },
            footprint: { width: 1, height: 1 },
            facing: "east",
          },
        ],
      }),
    );
    const walkableDoorMap = compileFreeformTownSpec(walkableDoorSpec);
    expect(walkableDoorMap.walkableTileKeys.has(tileKey({ x: 4, y: 7 }))).toBe(true);
    expect(walkableDoorMap.walkableTileKeys.has(tileKey({ x: 6, y: 4 }))).toBe(true);
    expect(getWalkableNeighbors(walkableDoorMap, { x: 4, y: 6 })).toContainEqual({ x: 4, y: 7 });
    expect(getWalkableNeighbors(walkableDoorMap, { x: 6, y: 4 })).toContainEqual({ x: 7, y: 4 });
    expect(
      walkableDoorMap.slots.find(
        (slot) => slot.kind === "bench-seat" && slot.itemId === "bench-on-south-landing",
      )?.tile,
    ).toEqual({ x: 4, y: 7 });
    expect(
      walkableDoorMap.slots.find(
        (slot) => slot.kind === "ceo-chair-seat" && slot.itemId === "waiting-chair-on-east-inner",
      )?.tile,
    ).toEqual({ x: 6, y: 4 });

    // 5. Overlapping items (single-tile and multi-tile).
    const overlapErr = expectValidationCode(
      () =>
        validateFreeformTownSpec(
          minimalFreeformSpec({
            floors: indoorRoom,
            items: [
              {
                id: "bed-a",
                kind: "bed",
                origin: { x: 3, y: 3 },
                footprint: { width: 1, height: 2 },
                facing: "south",
              },
              {
                id: "desk-b",
                kind: "desk",
                origin: { x: 3, y: 4 },
                footprint: { width: 1, height: 1 },
                facing: "west",
              },
            ],
          }),
        ),
      "item-overlap",
    );
    expect(overlapErr.detail).toEqual({
      code: "item-overlap",
      existingItemId: "bed-a",
      itemId: "desk-b",
    });

    // 6. Multi-tile item straddling an interior partition wall.
    expectValidationCode(
      () =>
        validateFreeformTownSpec(
          minimalFreeformSpec({
            floors: indoorRoom,
            wallEdges: [{ x: 3, y: 3, edge: "east" }],
            items: [
              {
                id: "shelf-straddle",
                kind: "bookshelf",
                origin: { x: 3, y: 3 },
                footprint: { width: 2, height: 1 },
                facing: "south",
              },
            ],
          }),
        ),
      "item-straddles-wall",
    );

    // 7. Floor surface compatibility (indoor item on grass, outdoor decor on path or indoors).
    expectValidationCode(
      () =>
        validateFreeformTownSpec(
          minimalFreeformSpec({
            items: [
              {
                id: "desk-on-grass",
                kind: "desk",
                origin: { x: 3, y: 3 },
                footprint: { width: 1, height: 1 },
                facing: "west",
              },
            ],
          }),
        ),
      "invalid-item-floor",
    );
    expectValidationCode(
      () =>
        validateFreeformTownSpec(
          minimalFreeformSpec({
            floors: [{ x: 3, y: 3, kind: "path" }],
            items: [
              {
                id: "tree-on-path",
                kind: "tree",
                origin: { x: 3, y: 3 },
                footprint: { width: 1, height: 1 },
                facing: "south",
              },
            ],
          }),
        ),
      "decor-on-path",
    );

    // 8. Duplicate bot assignment within the same role is rejected; decor assignment is rejected; duplicate usage-vault rejected.
    expectValidationCode(
      () =>
        validateFreeformTownSpec(
          minimalFreeformSpec({
            floors: indoorRoom,
            items: [
              {
                id: "desk-1",
                kind: "desk",
                origin: { x: 3, y: 3 },
                footprint: { width: 1, height: 1 },
                facing: "west",
                assignedBotId: "bot-dup",
              },
              {
                id: "desk-2",
                kind: "desk",
                origin: { x: 5, y: 3 },
                footprint: { width: 1, height: 1 },
                facing: "west",
                assignedBotId: "bot-dup",
              },
            ],
          }),
        ),
      "duplicate-item-assignment",
    );
    expect(() =>
      validateFreeformTownSpec(
        minimalFreeformSpec({
          floors: indoorRoom,
          items: [
            {
              id: "plant-assigned",
              kind: "plant",
              origin: { x: 3, y: 3 },
              footprint: { width: 1, height: 1 },
              facing: "south",
              assignedBotId: "bot-1",
            },
          ],
        }),
      ),
    ).toThrow(TownSpecValidationError);
    expectValidationCode(
      () =>
        validateFreeformTownSpec(
          minimalFreeformSpec({
            floors: [
              ...fillFloorRect(1, 1, 4, 4, "vault-stone"),
              ...fillFloorRect(7, 1, 4, 4, "vault-stone"),
            ],
            items: [
              {
                id: "vault-1",
                kind: "usage-vault",
                origin: { x: 1, y: 1 },
                footprint: { width: 4, height: 4 },
                facing: "south",
              },
              {
                id: "vault-2",
                kind: "usage-vault",
                origin: { x: 7, y: 1 },
                footprint: { width: 4, height: 4 },
                facing: "south",
              },
            ],
          }),
        ),
      "item-limit-exceeded",
    );

    // 9. Duplicate canonical wall edge (east of (3,3) === west of (4,3)) is rejected.
    expect(() =>
      validateFreeformTownSpec(
        minimalFreeformSpec({
          floors: indoorRoom,
          wallEdges: [
            { x: 3, y: 3, edge: "east" },
            { x: 4, y: 3, edge: "west" },
          ],
        }),
      ),
    ).toThrow(TownSpecValidationError);
  });

  it("feeds existing TownMap consumers (layout, draw, labels, route) cleanly with cut-away north/west walls only", () => {
    const spec = minimalFreeformSpec({
      cols: 12,
      rows: 10,
      floors: [
        ...fillFloorRect(2, 2, 5, 4, "house-wood"),
        { x: 4, y: 1, kind: "path" },
        { x: 4, y: 6, kind: "path" },
      ],
      wallEdges: [
        { x: 4, y: 2, edge: "east" },
        { x: 4, y: 3, edge: "east" },
      ],
      doors: [
        { x: 4, y: 2, edge: "north" },
        { x: 4, y: 5, edge: "south" },
      ],
      items: [
        {
          id: "desk-draw",
          kind: "desk",
          origin: { x: 3, y: 4 },
          footprint: { width: 1, height: 1 },
          facing: "west",
        },
        {
          id: "bed-draw",
          kind: "bed",
          origin: { x: 6, y: 2 },
          footprint: { width: 1, height: 2 },
          facing: "south",
        },
      ],
      regions: [
        {
          id: "home-region",
          label: "Custom House",
          rect: { x: 2, y: 2, width: 5, height: 4 },
          roomType: "home",
        },
      ],
    });

    const map = compileFreeformTownSpec(spec);
    const layout = createWorldLayoutFromTownMap(map);
    const projection = fitGridProjection(map.cols, map.rows, 960, 640);

    // Floor drawing succeeds cleanly.
    const floorGraphics = new Graphics();
    expect(() => drawTownFloors(floorGraphics, layout, projection)).not.toThrow();

    // Scene entries draw tall north/west shell walls only (no south/east shell walls),
    // low interior partitions, north portal doorway frame, furniture props, and derived chair.
    const entries = buildEnvironmentSceneEntries(layout, projection);
    const ids = entries.map((entry) => entry.id);

    // North shell has 5 tiles minus 1 north door at (4,2) = 4 tall north wall entries.
    expect(ids.filter((id) => id.startsWith("wall:freeform:north:"))).toHaveLength(4);
    // West shell has 4 tiles = 4 tall west wall entries.
    expect(ids.filter((id) => id.startsWith("wall:freeform:west:"))).toHaveLength(4);
    // South and east shell walls stay hidden for the cut-away look.
    expect(ids.filter((id) => id.includes(":south:"))).toEqual([]);
    expect(ids.filter((id) => id.includes(":east:"))).toEqual([]);
    // Interior partition draws 2 low segments on (5,2) and (5,3) west edge.
    expect(ids.filter((id) => id.startsWith("partition:freeform:west:"))).toEqual([
      "partition:freeform:west:5,2",
      "partition:freeform:west:5,3",
    ]);
    // North door draws a doorway frame; south door on open cut-away edge does not draw a tall frame.
    expect(ids).toContain("doorway:freeform:north:4,2");
    expect(ids).toContain("prop:desk-draw");
    expect(ids).toContain("prop:bed-draw");
    expect(ids).toContain("chair:desk-draw-desk-seat-1");

    // Label layout places the region sign clear of walls without throwing.
    const signs = buildZoneLabels(layout, projection, { width: 960, height: 640 });
    expect(signs).toHaveLength(1);
    expect(signs[0]?.text).toBe("Custom House");

    // Routing works from north path through north door to derived desk seat and out south door.
    const deskTile: TileCoord = layout.deskSeats[0] ?? { x: -1, y: -1 };
    expect(deskTile).toEqual({ x: 2, y: 4 });
    expect(findTileRoute(map, { x: 4, y: 1 }, deskTile)).not.toBeNull();
    expect(findTileRoute(map, deskTile, { x: 4, y: 6 })).not.toBeNull();
  });
});

function assertMigratedMapMatchesPreMigration(v3Spec: TownSpec): {
  readonly freeform: FreeformTownSpec;
  readonly preMap: ReturnType<typeof compileTownSpec>;
  readonly postMap: ReturnType<typeof compileFreeformTownSpec>;
} {
  const freeform = migrateTownSpecToFreeform(v3Spec);
  const { preMap, postMap } = assertMigratedTownMatchesPreMigration(v3Spec, freeform);
  return { freeform, preMap, postMap };
}

describe("migrateTownSpecToFreeform", () => {
  it("expands the default 24x24 town with identical floors, blocked wall edges, item footprints, and role objects", () => {
    const v3Spec = DEFAULT_TOWN_SPEC();
    const { freeform, postMap } = assertMigratedMapMatchesPreMigration(v3Spec);

    // Every stamped furniture role maps through ITEM_CATALOG.
    const roleCounts = new Map<string, number>();
    for (const item of freeform.items) {
      const role = ITEM_CATALOG[item.kind].role;
      if (role !== null) {
        roleCounts.set(role, (roleCounts.get(role) ?? 0) + 1);
      }
    }
    expect(roleCounts.get("work")).toBe(12);
    expect(roleCounts.get("cafe")).toBe(5);
    expect(roleCounts.get("sleep")).toBe(1);
    expect(roleCounts.get("rest")).toBe(11);

    // Unassigned default home bed stays unassigned.
    const bed = freeform.items.find((item) => item.kind === "bed");
    expect(bed?.assignedBotId).toBeUndefined();

    // Cut-away rendering and zone signs work cleanly on the migrated map.
    const layout = createWorldLayoutFromTownMap(postMap);
    const projection = fitGridProjection(postMap.cols, postMap.rows, 1024, 640);
    const floorGraphics = new Graphics();
    expect(() => drawTownFloors(floorGraphics, layout, projection)).not.toThrow();
    const sceneIds = buildEnvironmentSceneEntries(layout, projection).map((entry) => entry.id);
    expect(sceneIds.filter((id) => id.includes(":south:"))).toEqual([]);
    expect(sceneIds.filter((id) => id.includes(":east:"))).toEqual([]);
    expect(buildZoneLabels(layout, projection, { width: 1024, height: 640 })).toHaveLength(
      v3Spec.rooms.length,
    );
  });

  it("expands a full-catalog town with corridor, review-desk doorway, grouped office, and assigned homes onto beds", () => {
    const v3Spec = withAssignedHomes(buildFullCatalogTownSpec(3), ["bot-synth-1", "bot-synth-2"]);
    const { freeform, postMap } = assertMigratedMapMatchesPreMigration(v3Spec);

    // Home assignedBotId values are copied onto each home's bed; unassigned home bed stays unassigned.
    const bedsById = new Map(
      freeform.items.filter((item) => item.kind === "bed").map((item) => [item.id, item]),
    );
    expect(bedsById.get("home-1-bed")?.assignedBotId).toBe("bot-synth-1");
    expect(bedsById.get("home-2-bed")?.assignedBotId).toBe("bot-synth-2");
    expect(bedsById.get("home-3-bed")?.assignedBotId).toBeUndefined();

    // Derived bedside slots carry the copied bot assignments at the exact home bedside tiles.
    const bedsideByBot = new Map(
      postMap.slots
        .filter((slot) => slot.kind === "bedside" && slot.assignedBotId !== undefined)
        .map((slot) => [slot.assignedBotId, slot.tile]),
    );
    expect(bedsideByBot.size).toBe(2);

    // Corridor -> Review Desk doorway stays passable while non-doorway partition tiles stay blocked.
    expect(getWalkableNeighbors(postMap, { x: 6, y: 15 })).toContainEqual({ x: 7, y: 15 });
    expect(getWalkableNeighbors(postMap, { x: 6, y: 14 })).not.toContainEqual({ x: 7, y: 14 });
    expect(postMap.doors?.some((door) => door.tile.x === 7 && door.tile.y === 15 && door.edge === "west")).toBe(
      true,
    );

    // Every role in the catalog is represented across the migrated furniture items.
    const roles = new Set(
      freeform.items
        .map((item) => ITEM_CATALOG[item.kind].role)
        .filter((role): role is NonNullable<typeof role> => role !== null),
    );
    expect(roles).toEqual(
      new Set([
        "work",
        "collaborate",
        "library",
        "cafe",
        "gym",
        "review",
        "post-office",
        "rest",
        "sleep",
        "clock-tower",
      ]),
    );
  });

  it("preserves explicit shared walls between asymmetrically adjacent indoor rooms", () => {
    // 5x5 cafe at (1,1) touching 9x7 office-desks at (6,1): office west wall is taller than cafe so v3 keeps a west wall along y=1..7.
    const v3Spec = minimalTownSpec({
      cols: 18,
      rows: 12,
      rooms: [
        { id: "cafe-west", type: "cafe", x: 1, y: 1 },
        { id: "office-east", type: "office-desks", x: 6, y: 1 },
      ],
    });
    const { freeform, postMap } = assertMigratedMapMatchesPreMigration(v3Spec);

    // Shared indoor-to-indoor edge (x=6, y=1..5 west) is emitted as explicit shell wallEdges so it stays blocked.
    expect(
      freeform.wallEdges.filter((edge) => edge.x === 6 && edge.edge === "west" && edge.kind === "shell"),
    ).toHaveLength(5);
    expect(getWalkableNeighbors(postMap, { x: 5, y: 3 })).not.toContainEqual({ x: 6, y: 3 });
  });

  it("migrates an indoor south door landing directly on a promoted park bench-seat while still rejecting solid door blockers", () => {
    const { freeform, postMap } = assertMigratedMapMatchesPreMigration(
      buildOfficeDoorOnParkBenchTownSpec(),
    );

    expect(freeform.doors).toContainEqual({ x: 5, y: 7, edge: "south" });
    expect(postMap.walkableTileKeys.has(tileKey({ x: 5, y: 8 }))).toBe(true);
    expect(getWalkableNeighbors(postMap, { x: 5, y: 7 })).toContainEqual({ x: 5, y: 8 });

    const solidErr = expectValidationCode(
      () => validateFreeformTownSpec(withSolidTreeAtTile(freeform, { x: 5, y: 8 }, "solid-tree-at-door")),
      "disconnected-door",
    );
    expect(solidErr.detail).toEqual({ code: "disconnected-door", reason: "blocked" });
  });
});

describe("role catalog and catalog stamps", () => {
  it("emits the exact role and decor objects for library, cafe, ceo-office, post-office, gym, park, and home stamps", () => {
    const stampCases: readonly {
      readonly room: PlacedRoom;
      readonly expectedRoleKinds: ReadonlySet<string>;
      readonly expectedDecorKinds: ReadonlySet<string>;
      readonly expectedRoles: ReadonlySet<string>;
      readonly expectedSlotKinds: ReadonlySet<string>;
    }[] = [
      {
        room: { id: "lib", type: "library", x: 1, y: 1 },
        expectedRoleKinds: new Set(["bookshelf"]),
        expectedDecorKinds: new Set(["reading-chair"]),
        expectedRoles: new Set(["library"]),
        expectedSlotKinds: new Set(["library-seat"]),
      },
      {
        room: { id: "cafe", type: "cafe", x: 1, y: 1 },
        expectedRoleKinds: new Set(["cafe-table", "snack-counter", "food-counter"]),
        expectedDecorKinds: new Set(["cafe-counter"]),
        expectedRoles: new Set(["cafe"]),
        expectedSlotKinds: new Set(["cafe-seat"]),
      },
      {
        room: { id: "ceo", type: "ceo-office", x: 1, y: 1 },
        expectedRoleKinds: new Set(["desk", "waiting-sofa", "waiting-chair"]),
        expectedDecorKinds: new Set(["plant"]),
        expectedRoles: new Set(["work", "waiting"]),
        expectedSlotKinds: new Set(["desk-seat", "ceo-sofa-seat", "ceo-chair-seat"]),
      },
      {
        room: { id: "post", type: "post-office", x: 1, y: 1 },
        expectedRoleKinds: new Set(["sorting-counter"]),
        expectedDecorKinds: new Set(["mail-cubbies", "package-pile"]),
        expectedRoles: new Set(["post-office"]),
        expectedSlotKinds: new Set(["post-spot"]),
      },
      {
        room: { id: "gym", type: "gym", x: 1, y: 1 },
        expectedRoleKinds: new Set(["weight-rack", "treadmill", "weight-bench"]),
        expectedDecorKinds: new Set<string>(),
        expectedRoles: new Set(["gym"]),
        expectedSlotKinds: new Set(["gym-spot"]),
      },
      {
        room: { id: "park", type: "park", x: 1, y: 1 },
        expectedRoleKinds: new Set(["fountain", "bench-seat"]),
        expectedDecorKinds: new Set<string>(),
        expectedRoles: new Set(["rest"]),
        expectedSlotKinds: new Set(["bench-seat", "rest-spot"]),
      },
      {
        room: {
          id: "home",
          type: "home",
          x: 1,
          y: 1,
          stage: 1,
          plot: createHomePlot(1, 1, 0, 0),
        },
        expectedRoleKinds: new Set(["bed"]),
        expectedDecorKinds: new Set([
          "fridge",
          "stove",
          "counter",
          "nightstand",
          "sofa",
          "small-table",
        ]),
        expectedRoles: new Set(["sleep"]),
        expectedSlotKinds: new Set(["bedside"]),
      },
    ];

    for (const testCase of stampCases) {
      const v3Spec = minimalTownSpec({ cols: 16, rows: 14, rooms: [testCase.room] });
      const freeform = migrateTownSpecToFreeform(v3Spec);
      const compiled = compileFreeformTownSpec(freeform);

      const roleKinds = new Set(
        freeform.items
          .filter((item) => ITEM_CATALOG[item.kind].role !== null)
          .map((item) => item.kind),
      );
      const decorKinds = new Set(
        freeform.items
          .filter((item) => ITEM_CATALOG[item.kind].role === null)
          .map((item) => item.kind),
      );
      const roles = new Set(
        freeform.items
          .map((item) => ITEM_CATALOG[item.kind].role)
          .filter((role): role is NonNullable<typeof role> => role !== null),
      );
      const slotKinds = new Set(compiled.slots.map((slot) => slot.kind));

      expect(roleKinds, testCase.room.type).toEqual(testCase.expectedRoleKinds);
      expect(decorKinds, testCase.room.type).toEqual(testCase.expectedDecorKinds);
      expect(roles, testCase.room.type).toEqual(testCase.expectedRoles);
      expect(slotKinds, testCase.room.type).toEqual(testCase.expectedSlotKinds);

      // Every role item emitted by the stamp produces at least one walkable derived slot.
      const itemIdsWithSlots = new Set(compiled.slots.map((slot) => slot.itemId));
      for (const item of freeform.items) {
        if (ITEM_CATALOG[item.kind].role !== null) {
          expect(itemIdsWithSlots.has(item.id), `${testCase.room.type}:${item.id}`).toBe(true);
        } else {
          expect(itemIdsWithSlots.has(item.id), `${testCase.room.type}:${item.id}`).toBe(false);
        }
      }
      assertMigratedTownMatchesPreMigration(v3Spec, freeform);
    }
  });

  it("grants no station for coffee machines, reading chairs, reading tables, and unlabeled chairs or sofas", () => {
    const decorKinds = [
      "cafe-counter",
      "reading-chair",
      "reading-table",
      "chair",
      "sofa",
      "stamp-desk",
      "mail-cubbies",
      "package-pile",
    ] as const;

    for (const kind of decorKinds) {
      expect(ITEM_CATALOG[kind].role, kind).toBeNull();
      expect(ITEM_CATALOG[kind].slotDerivation, kind).toEqual({ mode: "none" });
    }

    const freeform = minimalFreeformSpec({
      cols: 14,
      rows: 10,
      floors: fillFloorRect(1, 1, 10, 6, "library-wood"),
      items: [
        {
          id: "coffee-machine",
          kind: "cafe-counter",
          origin: { x: 2, y: 2 },
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
        {
          id: "cozy-chair",
          kind: "reading-chair",
          origin: { x: 4, y: 2 },
          footprint: { width: 1, height: 1 },
          facing: "east",
        },
        {
          id: "plain-chair",
          kind: "chair",
          origin: { x: 6, y: 2 },
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
        {
          id: "plain-sofa",
          kind: "sofa",
          origin: { x: 8, y: 2 },
          footprint: { width: 2, height: 1 },
          facing: "south",
        },
        {
          id: "old-reading-desk",
          kind: "reading-table",
          origin: { x: 2, y: 4 },
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
      ],
    });
    const map = compileFreeformTownSpec(freeform);
    expect(map.slots).toEqual([]);

    // Assigning a bot to coffee machines or reading chairs is rejected.
    for (const kind of ["cafe-counter", "reading-chair", "chair", "sofa"] as const) {
      expect(() =>
        validateFreeformTownSpec(
          minimalFreeformSpec({
            cols: 10,
            rows: 10,
            floors: fillFloorRect(1, 1, 6, 6, "cafe-tile"),
            items: [
              {
                id: `assigned-${kind}`,
                kind,
                origin: { x: 2, y: 2 },
                footprint: kind === "sofa" ? { width: 2, height: 1 } : { width: 1, height: 1 },
                facing: "south",
                assignedBotId: "bot-synth-1",
              },
            ],
          }),
        ),
      ).toThrow(TownSpecValidationError);
    }
  });

  it("derives adjacent slots for bookshelves, snack/food counters, fountains, and waiting/bench seats with per-role assignment rules", () => {
    const freeform = minimalFreeformSpec({
      cols: 18,
      rows: 14,
      floors: [
        ...fillFloorRect(1, 1, 10, 8, "library-wood"),
        ...fillFloorRect(12, 2, 4, 4, "plaza"),
      ],
      doors: [{ x: 5, y: 8, edge: "south" }],
      items: [
        {
          id: "shelf-free",
          kind: "bookshelf",
          origin: { x: 2, y: 2 },
          footprint: { width: 2, height: 1 },
          facing: "south",
          assignedBotId: "bot-research",
        },
        {
          id: "snack-bar",
          kind: "snack-counter",
          origin: { x: 6, y: 2 },
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
        {
          id: "food-bar",
          kind: "food-counter",
          origin: { x: 8, y: 2 },
          footprint: { width: 1, height: 1 },
          facing: "south",
          assignedBotId: "bot-eater",
        },
        {
          id: "wait-sofa",
          kind: "waiting-sofa",
          origin: { x: 2, y: 5 },
          footprint: { width: 2, height: 1 },
          facing: "south",
          assignedBotId: "bot-wait-a",
        },
        {
          id: "wait-chair",
          kind: "waiting-chair",
          origin: { x: 7, y: 5 },
          footprint: { width: 1, height: 1 },
          facing: "south",
          assignedBotId: "bot-wait-b",
        },
        {
          id: "plaza-fountain",
          kind: "fountain",
          origin: { x: 13, y: 3 },
          footprint: { width: 2, height: 2 },
          facing: "south",
        },
        {
          id: "grass-bench",
          kind: "bench-seat",
          origin: { x: 13, y: 8 },
          footprint: { width: 1, height: 1 },
          facing: "north",
          assignedBotId: "bot-rest",
        },
      ],
    });

    const map = compileFreeformTownSpec(freeform);

    // Bookshelf exposes walkable adjacent research slots carrying its itemId and assignedBotId.
    const researchSlots = map.slots.filter((slot) => slot.kind === "library-seat");
    expect(researchSlots).toEqual([
      {
        kind: "library-seat",
        id: "shelf-free-library-seat-1",
        tile: { x: 2, y: 3 },
        facing: "north",
        itemId: "shelf-free",
        assignedBotId: "bot-research",
      },
      {
        kind: "library-seat",
        id: "shelf-free-library-seat-2",
        tile: { x: 3, y: 3 },
        facing: "north",
        itemId: "shelf-free",
        assignedBotId: "bot-research",
      },
    ]);

    // Snack and food counters both derive cafe-seat slots directly in front of them.
    const cafeSlots = map.slots.filter((slot) => slot.kind === "cafe-seat");
    expect(cafeSlots.map((slot) => ({ itemId: slot.itemId, tile: slot.tile }))).toEqual([
      { itemId: "snack-bar", tile: { x: 6, y: 3 } },
      { itemId: "food-bar", tile: { x: 8, y: 3 } },
    ]);
    expect(cafeSlots.find((slot) => slot.itemId === "food-bar")?.assignedBotId).toBe("bot-eater");

    // Waiting sofa derives front-edge slots; waiting chair is a walkable self-seat carrying its assignment.
    const waitingSofaSlots = map.slots.filter((slot) => slot.kind === "ceo-sofa-seat");
    expect(waitingSofaSlots.map((slot) => slot.tile)).toEqual([
      { x: 2, y: 6 },
      { x: 3, y: 6 },
    ]);
    expect(waitingSofaSlots.every((slot) => slot.assignedBotId === "bot-wait-a")).toBe(true);

    const waitingChairSlots = map.slots.filter((slot) => slot.kind === "ceo-chair-seat");
    expect(waitingChairSlots).toEqual([
      {
        kind: "ceo-chair-seat",
        id: "wait-chair-ceo-chair-seat-1",
        tile: { x: 7, y: 5 },
        facing: "south",
        itemId: "wait-chair",
        assignedBotId: "bot-wait-b",
      },
    ]);
    expect(map.walkableTileKeys.has(tileKey({ x: 7, y: 5 }))).toBe(true);

    // Fountain exposes all 8 adjacent plaza rest-spots; bench-seat is a walkable self-seat carrying its assignment.
    const fountainSlots = map.slots.filter((slot) => slot.kind === "rest-spot");
    expect(fountainSlots).toHaveLength(8);
    expect(fountainSlots.every((slot) => slot.itemId === "plaza-fountain")).toBe(true);
    const benchSlots = map.slots.filter((slot) => slot.kind === "bench-seat");
    expect(benchSlots).toEqual([
      {
        kind: "bench-seat",
        id: "grass-bench-bench-seat-1",
        tile: { x: 13, y: 8 },
        facing: "north",
        itemId: "grass-bench",
        assignedBotId: "bot-rest",
      },
    ]);
    expect(map.walkableTileKeys.has(tileKey({ x: 13, y: 8 }))).toBe(true);

    // Assigning the same bot to two waiting stations (waiting-sofa + waiting-chair) is rejected.
    expectValidationCode(
      () =>
        validateFreeformTownSpec(
          minimalFreeformSpec({
            cols: 12,
            rows: 10,
            floors: fillFloorRect(1, 1, 8, 6, "ceo-carpet"),
            items: [
              {
                id: "wait-sofa-dup",
                kind: "waiting-sofa",
                origin: { x: 2, y: 2 },
                footprint: { width: 2, height: 1 },
                facing: "south",
                assignedBotId: "bot-dup-wait",
              },
              {
                id: "wait-chair-dup",
                kind: "waiting-chair",
                origin: { x: 6, y: 2 },
                footprint: { width: 1, height: 1 },
                facing: "south",
                assignedBotId: "bot-dup-wait",
              },
            ],
          }),
        ),
      "duplicate-item-assignment",
    );
  });

  it("builds DEFAULT_FREEFORM_TOWN_SPEC directly as Schema 4 matching the migrated default plus new stamp objects without stage or 7x7 reserve", () => {
    const freeformDefault = DEFAULT_FREEFORM_TOWN_SPEC();
    expect(isFreeformTownSpec(freeformDefault)).toBe(true);
    expect(freeformDefault).toEqual(migrateTownSpecToFreeform(DEFAULT_TOWN_SPEC()));

    // New stamp objects are present (coffee machine decor, snack/food counters, park benches, fountain, desks, bed).
    expect(freeformDefault.items.some((item) => item.kind === "cafe-counter")).toBe(true);
    expect(freeformDefault.items.some((item) => item.kind === "snack-counter")).toBe(true);
    expect(freeformDefault.items.some((item) => item.kind === "food-counter")).toBe(true);
    expect(freeformDefault.items.filter((item) => item.kind === "cafe-table")).toHaveLength(3);
    expect(freeformDefault.items.filter((item) => item.kind === "bench-seat")).toHaveLength(10);
    expect(freeformDefault.items.filter((item) => item.kind === "desk")).toHaveLength(12);
    expect(freeformDefault.items.filter((item) => item.kind === "bed")).toHaveLength(1);
    expect(freeformDefault.regions?.map((region) => region.label)).toEqual([
      "Office",
      "Park",
      "Café",
      "Home 1",
    ]);

    // No home stage or 7x7 plot reserve metadata exists in the live Schema 4 default or compiled TownMap.
    const serialized = JSON.stringify(freeformDefault);
    expect(serialized).not.toMatch(/maxHouseRect|plotRect|"stage"/);
    const compiled = compileFreeformTownSpec(freeformDefault);
    expect("homePlots" in compiled).toBe(false);
  });

  it("builds building signs from Schema 4 regions including custom labeled regions without roomType", () => {
    const spec = validateFreeformTownSpec(
      minimalFreeformSpec({
        cols: 18,
        rows: 12,
        floors: [
          ...fillFloorRect(1, 1, 5, 4, "house-wood"),
          ...fillFloorRect(9, 1, 5, 4, "cafe-tile"),
          ...fillFloorRect(7, 2, 1, 4, "corridor-carpet"),
        ],
        doors: [
          { x: 3, y: 4, edge: "south" },
          { x: 11, y: 4, edge: "south" },
        ],
        items: [
          {
            id: "custom-bed",
            kind: "bed",
            origin: { x: 4, y: 1 },
            footprint: { width: 1, height: 2 },
            facing: "south",
          },
        ],
        regions: [
          {
            id: "custom-studio",
            label: "Custom Studio",
            rect: { x: 1, y: 1, width: 5, height: 4 },
          },
          {
            id: "tagged-cafe",
            label: "Corner Café",
            rect: { x: 9, y: 1, width: 5, height: 4 },
            roomType: "cafe",
          },
          {
            id: "link-corridor",
            label: "Corridor",
            rect: { x: 7, y: 2, width: 1, height: 4 },
            roomType: "corridor",
          },
        ],
      }),
    );

    const map = compileFreeformTownSpec(spec);
    expect(map.regions).toHaveLength(3);
    const layout = createWorldLayoutFromTownMap(map);
    const projection = fitGridProjection(map.cols, map.rows, 960, 640);
    const signs = buildZoneLabels(layout, projection, { width: 960, height: 640 });

    expect(signs.map((sign) => sign.text)).toEqual(["Custom Studio", "Corner Café"]);
    expect(signs.some((sign) => sign.text === "Corridor")).toBe(false);
  });
});

const LIVE_TOWN_FIXTURE_PATH = resolve(
  fileURLToPath(new URL("../../test/fixtures/town-v4-live-m16.json", import.meta.url)),
);

function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function summarizeCompiledTown(spec: FreeformTownSpec) {
  const validated = validateFreeformTownSpec(spec);
  const map = compileFreeformTownSpec(validated);
  const layout = createWorldLayoutFromTownMap(map);
  const proj = fitGridProjection(map.cols, map.rows, 1440, 900);
  const entries = buildEnvironmentSceneEntries(layout, proj).map((entry) => ({
    id: entry.id,
    x: entry.node.position.x,
    y: entry.node.position.y,
    depthKey: entry.depthKey,
  }));
  return {
    specSha: sha256Json(validated),
    slotsCount: map.slots.length,
    slotsSha: sha256Json(map.slots),
    wallSegmentsCount: map.wallSegments?.length ?? 0,
    wallSegmentsSha: sha256Json(map.wallSegments),
    doorsCount: map.doors?.length ?? 0,
    doorsSha: sha256Json(map.doors),
    furnitureCount: map.furniture.length,
    furnitureSha: sha256Json(map.furniture),
    regionsCount: map.regions?.length ?? 0,
    regionsSha: sha256Json(map.regions),
    walkableCount: map.walkableTileKeys.size,
    walkableSha: sha256Json([...map.walkableTileKeys].sort()),
    entriesCount: entries.length,
    entriesSha: sha256Json(entries),
    hasFloorLooks: "floorLooks" in map,
    hasWallLooks: "wallLooks" in validated,
  };
}

describe("Schema 4 optional floor looks, wall styles, wall palettes, and live-town golden", () => {
  it("parses, compiles, and re-serializes the live town fixture and default town byte-identically to the pre-change baseline", () => {
    const rawText = readFileSync(LIVE_TOWN_FIXTURE_PATH, "utf8");
    const parsedFile: unknown = JSON.parse(rawText);
    expect(isRecord(parsedFile)).toBe(true);
    if (!isRecord(parsedFile)) {
      throw new Error("Expected live fixture JSON object");
    }
    expect(parsedFile.schemaVersion).toBe(4);
    const rawSpec = parsedFile.spec;

    const { spec: validatedLive, notes } = validateFreeformTownSpecWithNotes(rawSpec);
    expect(notes).toEqual([]);
    const reserialized = `${JSON.stringify({ schemaVersion: 4, spec: validatedLive }, null, 2)}\n`;
    expect(reserialized).toBe(rawText);

    expect(summarizeCompiledTown(validatedLive)).toEqual({
      specSha: "e45c8ece716fc98c3e518054753aeadaddc18ee9ab726169f6ed374312ac1c2f",
      slotsCount: 148,
      slotsSha: "4d531df1906888a4dfb58e6c4e11a28aa2b187990260bf875292282cce7e7c30",
      wallSegmentsCount: 299,
      wallSegmentsSha: "b585996ada15bd2b1eb737049d92b9ef4671aa5b47f81150b37048856952b324",
      doorsCount: 191,
      doorsSha: "c83c76c717acbcd8c4e0d2a38a6f8169f7283e4c658d224750835e7345ebc82d",
      furnitureCount: 210,
      furnitureSha: "527dc16e7192d366bfaa99c217d983b51acd2f259c6280806d0c465db8956fd7",
      regionsCount: 28,
      regionsSha: "cc5861db664d6604e440afbf9826b9e7d6b861f0fd68f6695687728a873955e7",
      walkableCount: 3813,
      walkableSha: "3a4da4bce100230228d04e806be71b668e50562698fc72ebe6db2f92ba48945c",
      entriesCount: 519,
      entriesSha: "019144a602c3076de9cde4df712ec4e405c5549d934a1ce6c409e5fd9a491423",
      hasFloorLooks: false,
      hasWallLooks: false,
    });

    const defaultSpec = DEFAULT_FREEFORM_TOWN_SPEC();
    const defaultJson = JSON.stringify(defaultSpec);
    expect(JSON.stringify(validateFreeformTownSpec(JSON.parse(defaultJson)))).toBe(defaultJson);
    expect(summarizeCompiledTown(defaultSpec)).toEqual({
      specSha: "0b756dadf37d47b300844270e3aaca32d0e8abbaaa40eeb428166e03d13ead56",
      slotsCount: 38,
      slotsSha: "7aeeda185811bc69f1e423d48c80debf796ccf16434cea5d38403a634c414604",
      wallSegmentsCount: 44,
      wallSegmentsSha: "62575b63677ae04efe01080bcd5db9286cb1f72f868b839948e75464d3f8835e",
      doorsCount: 28,
      doorsSha: "04d43566fac4cf8ff7480660575290e86e221479da54790b363f6ca46792947f",
      furnitureCount: 52,
      furnitureSha: "4ed529c6532a425da06264d77e4de2caa2580859352d60ef440c42c1c399b1a5",
      regionsCount: 4,
      regionsSha: "9e761db12488213a060f263debda25fbbea8bc7087c8f32ede4179d24dde6fa9",
      walkableCount: 519,
      walkableSha: "38c0036b05c8f4eb17ff5d66ae7927fc84eb848b6cfc375b04a26a2a619687b6",
      entriesCount: 110,
      entriesSha: "c02ae23b08e2acf208367e1eb0782f1c0670e5cd4ff64c4637c670c0c48d8d44",
      hasFloorLooks: false,
      hasWallLooks: false,
    });
  });

  it("exposes valid floor materials, wall styles, wall palette keys, hex color normalization, and per-floor default looks", () => {
    expect(FLOOR_MATERIALS).toEqual(["wood", "tile", "carpet", "stone"]);
    expect(WALL_EDGE_STYLES).toEqual(["blank", "window"]);
    expect(WALL_PALETTE_KEYS).toEqual([
      "office",
      "house",
      "post-office",
      "cafe",
      "review-desk",
      "library",
      "gym",
      "ceo-office",
    ]);

    for (const material of FLOOR_MATERIALS) {
      expect(isFloorMaterial(material)).toBe(true);
    }
    expect(isFloorMaterial("marble")).toBe(false);
    expect(isFloorMaterial(42)).toBe(false);

    for (const style of WALL_EDGE_STYLES) {
      expect(isWallEdgeStyle(style)).toBe(true);
    }
    expect(isWallEdgeStyle("arched")).toBe(false);

    for (const palette of WALL_PALETTE_KEYS) {
      expect(isWallPaletteKey(palette)).toBe(true);
    }
    expect(isWallPaletteKey("castle")).toBe(false);

    expect(normalizeHexColor("#3d5169")).toBe("#3d5169");
    expect(normalizeHexColor("#AbCdEf")).toBe("#abcdef");
    expect(normalizeHexColor("#fff")).toBeUndefined();
    expect(normalizeHexColor("3d5169")).toBeUndefined();
    expect(normalizeHexColor("#gggggg")).toBeUndefined();
    expect(normalizeHexColor(null)).toBeUndefined();

    for (const meta of Object.values(FLOOR_CATALOG)) {
      expect(isFloorMaterial(meta.defaultMaterial)).toBe(true);
      expect(normalizeHexColor(meta.defaultColor)).toBe(meta.defaultColor);
    }
  });

  it("round-trips FloorTileSpec material/color, WallEdgeSpec style/palette, and FreeformTownSpec wallLooks on shell and partition edges", () => {
    const raw: FreeformTownSpec = {
      cols: 10,
      rows: 10,
      floors: [
        { x: 2, y: 2, kind: "house-wood", material: "wood", color: "#A8825A" },
        { x: 3, y: 2, kind: "house-wood", material: "tile", color: "#d9d3c7" },
        { x: 2, y: 3, kind: "house-wood", material: "carpet", color: "#3d5169" },
        { x: 3, y: 3, kind: "house-wood", material: "stone", color: "#5c6270" },
        { x: 0, y: 0, kind: "grass", material: "stone", color: "#6c7582" },
      ],
      wallEdges: [
        { x: 2, y: 2, edge: "east", kind: "partition", style: "window", palette: "library" },
        { x: 6, y: 2, edge: "north", kind: "shell", style: "blank", palette: "cafe" },
      ],
      doors: [{ x: 2, y: 3, edge: "south" }],
      items: [],
      wallLooks: [
        { x: 2, y: 2, edge: "north", style: "window", palette: "ceo-office" },
        { x: 3, y: 2, edge: "north", style: "blank" },
        { x: 2, y: 2, edge: "west", palette: "gym" },
        { x: 3, y: 2, edge: "west", palette: "post-office" },
      ],
    };

    const parsed1 = validateFreeformTownSpecWithNotes(raw);
    expect(parsed1.notes).toEqual([]);
    const serialized = JSON.stringify(parsed1.spec);
    const parsed2 = validateFreeformTownSpecWithNotes(JSON.parse(serialized));
    expect(parsed2.notes).toEqual([]);
    expect(parsed2.spec).toEqual(parsed1.spec);
    expect(JSON.stringify(parsed2.spec)).toBe(serialized);

    // Uppercase hex normalizes cleanly to lowercase #rrggbb.
    expect(parsed2.spec.floors[0]).toEqual({
      x: 2,
      y: 2,
      kind: "house-wood",
      material: "wood",
      color: "#a8825a",
    });
    expect(parsed2.spec.wallEdges).toEqual([
      { x: 2, y: 2, edge: "east", kind: "partition", style: "window", palette: "library" },
      { x: 6, y: 2, edge: "north", kind: "shell", style: "blank", palette: "cafe" },
    ]);
    expect(parsed2.spec.wallLooks).toHaveLength(4);

    // Compiled TownMap reflects floorLooks and overridden wall styles/palettes.
    const compiled = compileFreeformTownSpec(parsed2.spec);
    expect(compiled.floorLooks?.[tileKey({ x: 2, y: 2 })]).toEqual({
      material: "wood",
      color: "#a8825a",
    });
    expect(compiled.floorLooks?.[tileKey({ x: 0, y: 0 })]).toEqual({
      material: "stone",
      color: "#6c7582",
    });

    const northShell = compiled.wallSegments?.find(
      (seg) => seg.tile.x === 2 && seg.tile.y === 2 && seg.edge === "north",
    );
    expect(northShell).toMatchObject({ kind: "shell", wallStyle: "ceo-office", style: "window" });

    const westShell = compiled.wallSegments?.find(
      (seg) => seg.tile.x === 2 && seg.tile.y === 2 && seg.edge === "west",
    );
    expect(westShell).toMatchObject({ kind: "shell", wallStyle: "gym" });
    expect("style" in (westShell ?? {})).toBe(false);

    // wallLook on partition (3,2) west overrides palette to post-office while keeping partition's window style.
    const partition = compiled.wallSegments?.find(
      (seg) => seg.tile.x === 3 && seg.tile.y === 2 && seg.edge === "west",
    );
    expect(partition).toMatchObject({ kind: "partition", wallStyle: "post-office", style: "window" });

    // Standalone placed shell wall on grass carries its style and palette.
    const standaloneWall = compiled.wallSegments?.find(
      (seg) => seg.tile.x === 6 && seg.tile.y === 2 && seg.edge === "north",
    );
    expect(standaloneWall).toMatchObject({ kind: "shell", wallStyle: "cafe", style: "blank" });
  });

  it("drops bad floor/wall look values and orphan wallLooks with non-fatal validation notes without failing load", () => {
    const raw = {
      cols: 8,
      rows: 8,
      floors: [
        { x: 2, y: 2, kind: "house-wood", material: "marble", color: "not-a-hex" },
        { x: 3, y: 2, kind: "house-wood", material: "tile", color: "#12345" },
        { x: 2, y: 3, kind: "house-wood", material: 99, color: "#12ab34" },
        { x: 3, y: 3, kind: "house-wood" },
      ],
      wallEdges: [
        { x: 2, y: 2, edge: "east", kind: "partition", style: "stained-glass", palette: "castle" },
      ],
      doors: [{ x: 2, y: 3, edge: "south" }],
      items: [],
      wallLooks: [
        // Valid shell edge look.
        { x: 2, y: 2, edge: "north", style: "window", palette: "library" },
        // Edge with no wall (grass) -> dropped with note.
        { x: 0, y: 0, edge: "north", style: "window" },
        // Edge where a door replaced the wall -> dropped with note.
        { x: 2, y: 3, edge: "south", style: "window" },
        // Bad style and bad palette -> nothing left, dropped with notes.
        { x: 3, y: 2, edge: "north", style: "arched", palette: "dungeon" },
        // Out-of-bounds wallLook -> dropped with note, never throws.
        { x: 99, y: 99, edge: "north", style: "window" },
      ],
    };

    const result = validateFreeformTownSpecWithNotes(raw);
    expect(result.spec.floors[0]).toEqual({ x: 2, y: 2, kind: "house-wood" });
    expect(result.spec.floors[1]).toEqual({ x: 3, y: 2, kind: "house-wood", material: "tile" });
    expect(result.spec.floors[2]).toEqual({ x: 2, y: 3, kind: "house-wood", color: "#12ab34" });
    expect(result.spec.wallEdges[0]).toEqual({ x: 2, y: 2, edge: "east", kind: "partition" });
    expect(result.spec.wallLooks).toEqual([
      { x: 2, y: 2, edge: "north", style: "window", palette: "library" },
    ]);

    const noteCodes = result.notes.map((note) => note.code);
    expect(noteCodes).toContain("dropped-floor-material");
    expect(noteCodes).toContain("dropped-floor-color");
    expect(noteCodes).toContain("dropped-wall-style");
    expect(noteCodes).toContain("dropped-wall-palette");
    expect(noteCodes).toContain("dropped-wall-look");

    // Non-array wallLooks is also dropped non-fatally.
    const nonArrayWallLooks = validateFreeformTownSpecWithNotes({
      ...minimalFreeformSpec(),
      wallLooks: "not-an-array",
    });
    expect("wallLooks" in nonArrayWallLooks.spec).toBe(false);
    expect(nonArrayWallLooks.notes.some((note) => note.code === "dropped-wall-look")).toBe(true);
  });
});
