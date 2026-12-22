import { describe, expect, it } from "vitest";
import {
  FULL_CATALOG_TOWN_MAP,
  FULL_CATALOG_WORLD_LAYOUT,
  buildFullCatalogTownSpec,
  withAssignedHomes,
} from "../../test/support/townFixtures.ts";
import { fnv1a32 } from "../shared/hash.ts";
import type { BotActivityKind, BotPeer } from "../state/model.ts";
import { tileKey, type TileCoord } from "./grid.ts";
import {
  DEFAULT_WORLD_LAYOUT,
  createWorldLayoutFromTownMap,
  placeBots,
  type PlaceableBot,
  type PlacementLayout,
} from "./placement.ts";
import type { FloorKind } from "./rooms.ts";
import { findTileRoute, pickParkStrollTarget } from "./route.ts";
import { expandTown, placeRoom, removeRoom, validateEditedTownSpec } from "./townEdits.ts";
import {
  DEFAULT_TOWN_MAP,
  furnitureFootprintTiles,
  isCampusTile,
  isTileInRect,
  roomRectsOfType,
} from "./townMap.ts";
import {
  DEFAULT_TOWN_SPEC,
  compileFreeformTownSpec,
  compileTownSpec,
  migrateTownSpecToFreeform,
  roomRect,
  validateFreeformTownSpec,
  type FloorTileSpec,
  type FreeformTownSpec,
} from "./townSpec.ts";

function makeBot(
  id: string,
  state: PlaceableBot["state"],
  peers: readonly BotPeer[] = [],
  activity?: BotActivityKind | null,
  rosterOnly?: boolean,
): PlaceableBot {
  return {
    id,
    state,
    peers,
    ...(activity !== undefined ? { activity } : {}),
    ...(rosterOnly !== undefined ? { rosterOnly } : {}),
  };
}

function tileIn(tile: TileCoord, list: readonly TileCoord[]): boolean {
  return list.some((t) => t.x === tile.x && t.y === tile.y);
}

function mustFind<T>(items: readonly T[], predicate: (item: T) => boolean, label: string): T {
  const found = items.find(predicate);
  if (found === undefined) {
    throw new Error(`Expected to find ${label}`);
  }
  return found;
}

function createTestSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function fillFloorRect(
  x: number,
  y: number,
  width: number,
  height: number,
  kind: FloorKind,
): FloorTileSpec[] {
  const cells: FloorTileSpec[] = [];
  for (let row = y; row < y + height; row += 1) {
    for (let col = x; col < x + width; col += 1) {
      cells.push({ x: col, y: row, kind });
    }
  }
  return cells;
}

function buildFreeformLayout(spec: FreeformTownSpec) {
  return createWorldLayoutFromTownMap(compileFreeformTownSpec(validateFreeformTownSpec(spec)));
}

function tilesMapFrom(
  placed: readonly { readonly bot: { readonly id: string }; readonly tile: TileCoord }[],
): Map<string, TileCoord> {
  return new Map(placed.map((entry) => [entry.bot.id, entry.tile]));
}

describe("DEFAULT_WORLD_LAYOUT", () => {
  it("derives zones, work/lounge/home/cafe furniture slots, stations, and walkable tiles from the 24x24 DEFAULT_TOWN_MAP", () => {
    expect(DEFAULT_WORLD_LAYOUT.cols).toBe(24);
    expect(DEFAULT_WORLD_LAYOUT.rows).toBe(24);
    expect(DEFAULT_WORLD_LAYOUT.cols).toBe(DEFAULT_TOWN_MAP.cols);
    expect(DEFAULT_WORLD_LAYOUT.rows).toBe(DEFAULT_TOWN_MAP.rows);

    const workRegions = DEFAULT_WORLD_LAYOUT.zones.filter((z) => z.kind === "work");
    const loungeRegions = DEFAULT_WORLD_LAYOUT.zones.filter((z) => z.kind === "lounge");
    const homeRegions = DEFAULT_WORLD_LAYOUT.zones.filter((z) => z.kind === "homes");
    const civicRegions = DEFAULT_WORLD_LAYOUT.zones.filter((z) => z.kind === "civic");

    expect(workRegions.map((z) => z.label)).toEqual(["Office"]);
    expect(loungeRegions.map((z) => z.label)).toEqual(["Park"]);
    expect(homeRegions.map((z) => z.label)).toEqual(["Home 1"]);
    expect(civicRegions.map((z) => z.label)).toEqual(["Café"]);

    expect(DEFAULT_WORLD_LAYOUT.deskSeats).toHaveLength(12);
    expect(DEFAULT_WORLD_LAYOUT.meetingSeats).toHaveLength(0);
    expect(DEFAULT_WORLD_LAYOUT.workTiles).toHaveLength(12);
    expect(DEFAULT_WORLD_LAYOUT.loungeSpots.length).toBeGreaterThanOrEqual(10);
    expect(DEFAULT_WORLD_LAYOUT.loungeTiles.length).toBeGreaterThan(
      DEFAULT_WORLD_LAYOUT.loungeSpots.length,
    );
    expect(DEFAULT_WORLD_LAYOUT.homeTiles).toHaveLength(1);
    expect(DEFAULT_WORLD_LAYOUT.cafeSlots.length).toBeGreaterThanOrEqual(6);
    expect(DEFAULT_WORLD_LAYOUT.postOfficeSlots).toHaveLength(0);
    expect(DEFAULT_WORLD_LAYOUT.reviewDeskSlots).toHaveLength(0);
    expect(DEFAULT_WORLD_LAYOUT.librarySlots).toHaveLength(0);
    expect(DEFAULT_WORLD_LAYOUT.clockTowerSlots).toHaveLength(0);
    expect(DEFAULT_WORLD_LAYOUT.gymSlots).toHaveLength(0);
    expect(DEFAULT_WORLD_LAYOUT.meetingRoomTiles).toHaveLength(0);

    const seen = new Set<string>();
    for (const region of DEFAULT_WORLD_LAYOUT.zones) {
      for (const tile of region.tiles) {
        expect(tile.x).toBeGreaterThanOrEqual(0);
        expect(tile.x).toBeLessThan(DEFAULT_WORLD_LAYOUT.cols);
        expect(tile.y).toBeGreaterThanOrEqual(0);
        expect(tile.y).toBeLessThan(DEFAULT_WORLD_LAYOUT.rows);
        const key = tileKey(tile);
        expect(seen.has(key)).toBe(false);
        seen.add(key);
      }
    }

    const furnitureKeys = new Set(
      DEFAULT_TOWN_MAP.furniture.flatMap(furnitureFootprintTiles).map(tileKey),
    );
    for (const tile of [
      ...DEFAULT_WORLD_LAYOUT.workTiles,
      ...DEFAULT_WORLD_LAYOUT.loungeSpots,
      ...DEFAULT_WORLD_LAYOUT.loungeTiles,
      ...DEFAULT_WORLD_LAYOUT.homeTiles,
      ...DEFAULT_WORLD_LAYOUT.cafeSlots,
    ]) {
      const key = tileKey(tile);
      expect(DEFAULT_WORLD_LAYOUT.walkableTiles.has(key)).toBe(true);
      expect(furnitureKeys.has(key)).toBe(false);
    }

    const defaultParkRects = roomRectsOfType(DEFAULT_TOWN_MAP, "park");
    expect(defaultParkRects).toHaveLength(1);
    for (const tile of DEFAULT_WORLD_LAYOUT.loungeTiles) {
      expect(defaultParkRects.some((rect) => isTileInRect(tile, rect))).toBe(true);
    }

    // Full-catalog town layout exposes all civic and meeting room slots as walkable.
    expect(FULL_CATALOG_WORLD_LAYOUT.meetingSeats).toHaveLength(4);
    expect(FULL_CATALOG_WORLD_LAYOUT.meetingRoomTiles).toHaveLength(20);
    expect(FULL_CATALOG_WORLD_LAYOUT.postOfficeSlots.length).toBeGreaterThanOrEqual(6);
    expect(FULL_CATALOG_WORLD_LAYOUT.reviewDeskSlots.length).toBeGreaterThanOrEqual(6);
    expect(FULL_CATALOG_WORLD_LAYOUT.librarySlots.length).toBeGreaterThanOrEqual(6);
    expect(FULL_CATALOG_WORLD_LAYOUT.clockTowerSlots.length).toBeGreaterThanOrEqual(6);
    expect(FULL_CATALOG_WORLD_LAYOUT.gymSlots.length).toBeGreaterThanOrEqual(6);
    for (const tile of [
      ...FULL_CATALOG_WORLD_LAYOUT.postOfficeSlots,
      ...FULL_CATALOG_WORLD_LAYOUT.cafeSlots,
      ...FULL_CATALOG_WORLD_LAYOUT.reviewDeskSlots,
      ...FULL_CATALOG_WORLD_LAYOUT.librarySlots,
      ...FULL_CATALOG_WORLD_LAYOUT.clockTowerSlots,
      ...FULL_CATALOG_WORLD_LAYOUT.gymSlots,
      ...FULL_CATALOG_WORLD_LAYOUT.meetingRoomTiles,
    ]) {
      expect(FULL_CATALOG_WORLD_LAYOUT.walkableTiles.has(tileKey(tile))).toBe(true);
    }
  });

  it("defines at least 10 distinct bench spots inside walkable park tiles with overflow tiles remaining", () => {
    expect(DEFAULT_WORLD_LAYOUT.loungeSpots.length).toBeGreaterThanOrEqual(10);
    expect(DEFAULT_WORLD_LAYOUT.loungeTiles.length).toBeGreaterThan(
      DEFAULT_WORLD_LAYOUT.loungeSpots.length,
    );

    const seenSpots = new Set<string>();
    for (const spot of DEFAULT_WORLD_LAYOUT.loungeSpots) {
      expect(tileIn(spot, DEFAULT_WORLD_LAYOUT.loungeTiles)).toBe(true);
      const key = tileKey(spot);
      expect(seenSpots.has(key)).toBe(false);
      seenSpots.add(key);
    }
  });

  it("keys layout zones, lounge tiles, meeting room tiles, and civic tiles off TownMap.regions", () => {
    const emptyRegionsMap = {
      ...FULL_CATALOG_TOWN_MAP,
      regions: [],
      rooms: [],
    };
    const layout = createWorldLayoutFromTownMap(emptyRegionsMap);
    expect(layout.zones).toEqual([]);
    expect(layout.loungeTiles).toEqual([]);
    expect(layout.meetingRoomTiles).toEqual([]);
  });
});

describe("placeBots object-station selection", () => {
  describe("assigned free stations", () => {
    it("always chooses a bot's assigned free station across roles even when a much closer unassigned station exists", () => {
      const layout = buildFreeformLayout({
        cols: 20,
        rows: 16,
        floors: [
          ...fillFloorRect(1, 1, 16, 10, "office-carpet"),
          ...fillFloorRect(1, 12, 16, 3, "plaza"),
        ],
        wallEdges: [],
        doors: [{ x: 8, y: 10, edge: "south" }],
        items: [
          // Near unassigned desk vs far assigned desk
          {
            id: "desk-near",
            kind: "desk",
            origin: { x: 2, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "west",
          },
          {
            id: "desk-assigned",
            kind: "desk",
            origin: { x: 15, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "west",
            assignedBotId: "bot-alpha",
          },
          // Near unassigned bed vs far assigned bed
          {
            id: "bed-near",
            kind: "bed",
            origin: { x: 3, y: 4 },
            footprint: { width: 1, height: 2 },
            facing: "south",
          },
          {
            id: "bed-assigned",
            kind: "bed",
            origin: { x: 15, y: 4 },
            footprint: { width: 1, height: 2 },
            facing: "south",
            assignedBotId: "bot-alpha",
          },
          // Near unassigned waiting-chair (self-seat!) vs far assigned waiting-chair
          {
            id: "wait-chair-near",
            kind: "waiting-chair",
            origin: { x: 2, y: 8 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          {
            id: "wait-chair-assigned",
            kind: "waiting-chair",
            origin: { x: 14, y: 8 },
            footprint: { width: 1, height: 1 },
            facing: "south",
            assignedBotId: "bot-alpha",
          },
          // Near unassigned bookshelf vs far assigned bookshelf
          {
            id: "shelf-near",
            kind: "bookshelf",
            origin: { x: 5, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          {
            id: "shelf-assigned",
            kind: "bookshelf",
            origin: { x: 12, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "south",
            assignedBotId: "bot-alpha",
          },
          // Near unassigned bench-seat (self-seat!) vs far assigned bench-seat
          {
            id: "bench-near",
            kind: "bench-seat",
            origin: { x: 2, y: 13 },
            footprint: { width: 1, height: 1 },
            facing: "north",
          },
          {
            id: "bench-assigned",
            kind: "bench-seat",
            origin: { x: 15, y: 13 },
            footprint: { width: 1, height: 1 },
            facing: "north",
            assignedBotId: "bot-alpha",
          },
        ],
      });

      const currentTile: TileCoord = { x: 1, y: 2 }; // Literally standing ON desk-near's seat!
      const rng = createTestSeededRng(12345);

      // Even across 50 seeds, assigned stations ALWAYS win over closer unassigned ones.
      for (let seed = 0; seed < 50; seed += 1) {
        const [workPlaced] = placeBots(
          [makeBot("bot-alpha", "working")],
          layout,
          { currentTiles: new Map([["bot-alpha", currentTile]]), rng, seed },
        );
        expect(workPlaced?.tile).toEqual({ x: 14, y: 2 });

        const [sleepPlaced] = placeBots(
          [makeBot("bot-alpha", "off")],
          layout,
          { currentTiles: new Map([["bot-alpha", { x: 2, y: 5 }]]), rng, seed },
        );
        expect(sleepPlaced?.tile).toEqual({ x: 14, y: 5 });
        expect(sleepPlaced?.homeTile).toEqual({ x: 14, y: 5 });

        const [waitPlaced] = placeBots(
          [makeBot("bot-alpha", "waiting")],
          layout,
          { currentTiles: new Map([["bot-alpha", { x: 2, y: 8 }]]), rng, seed },
        );
        expect(waitPlaced?.tile).toEqual({ x: 14, y: 8 });

        const [libPlaced] = placeBots(
          [makeBot("bot-alpha", "working", [], "library")],
          layout,
          { currentTiles: new Map([["bot-alpha", { x: 5, y: 3 }]]), rng, seed },
        );
        expect(libPlaced?.tile).toEqual({ x: 12, y: 3 });

        const [restPlaced] = placeBots(
          [makeBot("bot-alpha", "idle")],
          layout,
          { currentTiles: new Map([["bot-alpha", { x: 2, y: 13 }]]), rng, seed },
        );
        expect(restPlaced?.tile).toEqual({ x: 15, y: 13 });
      }
    });

    it("always chooses a bot's assigned snack/food counter, gym equipment, review table, or sorting counter", () => {
      const layout = buildFreeformLayout({
        cols: 16,
        rows: 12,
        floors: fillFloorRect(1, 1, 14, 10, "cafe-tile"),
        wallEdges: [],
        doors: [{ x: 7, y: 10, edge: "south" }],
        items: [
          {
            id: "cafe-table-unassigned",
            kind: "cafe-table",
            origin: { x: 2, y: 3 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          {
            id: "food-assigned",
            kind: "food-counter",
            origin: { x: 12, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "south",
            assignedBotId: "bot-eater",
          },
          {
            id: "treadmill-free",
            kind: "treadmill",
            origin: { x: 3, y: 6 },
            footprint: { width: 1, height: 1 },
            facing: "west",
          },
          {
            id: "bench-press-assigned",
            kind: "weight-bench",
            origin: { x: 12, y: 6 },
            footprint: { width: 1, height: 1 },
            facing: "west",
            assignedBotId: "bot-lifter",
          },
          {
            id: "post-free",
            kind: "sorting-counter",
            origin: { x: 3, y: 8 },
            footprint: { width: 1, height: 1 },
            facing: "west",
          },
          {
            id: "post-assigned",
            kind: "sorting-counter",
            origin: { x: 12, y: 8 },
            footprint: { width: 1, height: 1 },
            facing: "west",
            assignedBotId: "bot-mailer",
          },
        ],
      });

      const placed = placeBots(
        [
          makeBot("bot-eater", "idle", [], "cafe"),
          makeBot("bot-lifter", "working", [], "gym"),
          makeBot("bot-mailer", "working", [], "post-office"),
        ],
        layout,
        {
          currentTiles: new Map([
            ["bot-eater", { x: 2, y: 2 }],
            ["bot-lifter", { x: 2, y: 6 }],
            ["bot-mailer", { x: 2, y: 8 }],
          ]),
        },
      );

      expect(mustFind(placed, (p) => p.bot.id === "bot-eater", "bot-eater").tile).toEqual({
        x: 12,
        y: 3,
      });
      expect(mustFind(placed, (p) => p.bot.id === "bot-lifter", "bot-lifter").tile).toEqual({
        x: 11,
        y: 6,
      });
      expect(mustFind(placed, (p) => p.bot.id === "bot-mailer", "bot-mailer").tile).toEqual({
        x: 11,
        y: 8,
      });
    });
  });

  describe("hard exclusions for assigned-to-other and occupied stations", () => {
    it("hard-excludes stations assigned to another bot even when that owner is absent or doing something else", () => {
      const layout = buildFreeformLayout({
        cols: 14,
        rows: 10,
        floors: fillFloorRect(1, 1, 12, 8, "office-carpet"),
        wallEdges: [],
        doors: [{ x: 6, y: 8, edge: "south" }],
        items: [
          {
            id: "desk-bob-only",
            kind: "desk",
            origin: { x: 3, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "west",
            assignedBotId: "bot-bob",
          },
          {
            id: "desk-shared",
            kind: "desk",
            origin: { x: 10, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "west",
          },
          {
            id: "wait-chair-bob-only",
            kind: "waiting-chair",
            origin: { x: 3, y: 5 },
            footprint: { width: 1, height: 1 },
            facing: "south",
            assignedBotId: "bot-bob",
          },
          {
            id: "wait-chair-shared",
            kind: "waiting-chair",
            origin: { x: 10, y: 5 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          {
            id: "wait-sofa-charlie-only",
            kind: "waiting-sofa",
            origin: { x: 3, y: 7 },
            footprint: { width: 2, height: 1 },
            facing: "south",
            assignedBotId: "bot-charlie",
          },
        ],
      });

      // Even though bot-bob is absent from the roster and bot-alice is standing right beside
      // bot-bob's desk/chair/sofa, bot-alice MUST NEVER choose any of bot-bob's assigned stations.
      for (let seed = 0; seed < 40; seed += 1) {
        const [workAlice] = placeBots([makeBot("bot-alice", "working")], layout, {
          currentTiles: new Map([["bot-alice", { x: 2, y: 2 }]]),
          seed,
        });
        expect(workAlice?.tile).toEqual({ x: 9, y: 2 });

        const [waitAlice] = placeBots([makeBot("bot-alice", "waiting")], layout, {
          currentTiles: new Map([["bot-alice", { x: 3, y: 5 }]]),
          seed,
        });
        expect(waitAlice?.tile).toEqual({ x: 10, y: 5 });
      }

      // Even when bot-bob IS present and idle (not using its assigned desk), bot-alice still cannot take it.
      const [workWithIdleBob] = placeBots(
        [makeBot("bot-alice", "working"), makeBot("bot-bob", "idle")],
        layout,
        {
          currentTiles: new Map([
            ["bot-alice", { x: 2, y: 2 }],
            ["bot-bob", { x: 6, y: 4 }],
          ]),
        },
      ).filter((p) => p.bot.id === "bot-alice");
      expect(workWithIdleBob?.tile).toEqual({ x: 9, y: 2 });
    });

    it("never places two bots onto the same station tile and hard-excludes a peer's assigned meeting table", () => {
      const layout = buildFreeformLayout({
        cols: 16,
        rows: 10,
        floors: fillFloorRect(1, 1, 14, 8, "meeting-wood"),
        wallEdges: [],
        doors: [{ x: 7, y: 8, edge: "south" }],
        items: [
          {
            id: "table-assigned-to-a",
            kind: "meeting-table",
            origin: { x: 3, y: 3 },
            footprint: { width: 2, height: 2 },
            facing: "south",
            assignedBotId: "bot-a",
          },
          {
            id: "table-shared",
            kind: "meeting-table",
            origin: { x: 10, y: 3 },
            footprint: { width: 2, height: 2 },
            facing: "south",
          },
        ],
      });

      const placed = placeBots(
        [
          makeBot("bot-a", "collaborating", [{ kind: "bot", id: "bot-b", name: "Beta" }]),
          makeBot("bot-b", "collaborating", [{ kind: "bot", id: "bot-a", name: "Alpha" }]),
        ],
        layout,
        {
          currentTiles: new Map([
            ["bot-a", { x: 7, y: 7 }],
            ["bot-b", { x: 2, y: 3 }],
          ]),
        },
      );

      const placedA = mustFind(placed, (p) => p.bot.id === "bot-a", "bot-a");
      const placedB = mustFind(placed, (p) => p.bot.id === "bot-b", "bot-b");
      const tableASeats = layout.stations
        .filter((s) => s.itemId === "table-assigned-to-a")
        .map((s) => s.tile);
      const tableBSeats = layout.stations
        .filter((s) => s.itemId === "table-shared")
        .map((s) => s.tile);

      // bot-a takes its assigned table; bot-b hard-excludes bot-a's assigned table even as a peer!
      expect(tileIn(placedA.tile, tableASeats)).toBe(true);
      expect(tileIn(placedB.tile, tableASeats)).toBe(false);
      expect(tileIn(placedB.tile, tableBSeats)).toBe(true);
    });
  });

  describe("seeded distance-weighted random selection", () => {
    it("usually picks a nearer station and sometimes picks a farther one with a seeded RNG, reproducibly", () => {
      const layout = buildFreeformLayout({
        cols: 24,
        rows: 8,
        floors: fillFloorRect(1, 1, 22, 6, "office-carpet"),
        wallEdges: [],
        doors: [{ x: 11, y: 6, edge: "south" }],
        items: [
          {
            id: "desk-near",
            kind: "desk",
            origin: { x: 3, y: 3 },
            footprint: { width: 1, height: 1 },
            facing: "west",
          },
          {
            id: "desk-mid",
            kind: "desk",
            origin: { x: 10, y: 3 },
            footprint: { width: 1, height: 1 },
            facing: "west",
          },
          {
            id: "desk-far",
            kind: "desk",
            origin: { x: 20, y: 3 },
            footprint: { width: 1, height: 1 },
            facing: "west",
          },
        ],
      });

      const nearSeat: TileCoord = { x: 2, y: 3 }; // dist 1 from (1, 3)
      const midSeat: TileCoord = { x: 9, y: 3 }; // dist 8 from (1, 3)
      const farSeat: TileCoord = { x: 19, y: 3 }; // dist 18 from (1, 3)
      const currentTiles = new Map<string, TileCoord>([["bot-walker", { x: 1, y: 3 }]]);

      // 1. Explicit seeded RNG passed via options.rng.
      const runTrials = (seed: number): string[] => {
        const rng = createTestSeededRng(seed);
        const picks: string[] = [];
        for (let trial = 0; trial < 300; trial += 1) {
          const [placed] = placeBots([makeBot("bot-walker", "working")], layout, {
            currentTiles,
            rng,
          });
          picks.push(tileKey(placed?.tile ?? { x: -1, y: -1 }));
        }
        return picks;
      };

      const run1 = runTrials(2026);
      const run2 = runTrials(2026);
      expect(run2).toEqual(run1); // Exact seeded reproducibility.

      const nearCount = run1.filter((key) => key === tileKey(nearSeat)).length;
      const midCount = run1.filter((key) => key === tileKey(midSeat)).length;
      const farCount = run1.filter((key) => key === tileKey(farSeat)).length;

      expect(nearCount + midCount + farCount).toBe(300);
      expect(nearCount).toBeGreaterThan(midCount);
      expect(midCount).toBeGreaterThan(farCount);
      expect(nearCount).toBeGreaterThan(150); // Nearer station is picked most of the time.
      expect(farCount).toBeGreaterThan(5); // Farther station is still sometimes picked for variation.

      // 2. Built-in per-bot seeded RNG via options.seed shows the same soft proximity bias.
      let seedNear = 0;
      let seedFar = 0;
      for (let seed = 0; seed < 300; seed += 1) {
        const [placed] = placeBots([makeBot("bot-walker", "working")], layout, {
          currentTiles,
          seed,
        });
        const key = tileKey(placed?.tile ?? { x: -1, y: -1 });
        if (key === tileKey(nearSeat)) seedNear += 1;
        if (key === tileKey(farSeat)) seedFar += 1;
      }
      expect(seedNear).toBeGreaterThan(150);
      expect(seedFar).toBeGreaterThan(5);
      expect(seedNear).toBeGreaterThan(seedFar);
    });
  });

  describe("stay put on current tile when every station is excluded", () => {
    it("keeps a bot on its input currentTile when all stations are assigned to others, occupied, or absent", () => {
      const layout = buildFreeformLayout({
        cols: 14,
        rows: 10,
        floors: [
          ...fillFloorRect(1, 1, 8, 6, "office-carpet"),
          ...fillFloorRect(10, 1, 3, 6, "plaza"),
        ],
        wallEdges: [],
        doors: [{ x: 4, y: 6, edge: "south" }],
        items: [
          {
            id: "desk-owner-only",
            kind: "desk",
            origin: { x: 3, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "west",
            assignedBotId: "bot-owner",
          },
          {
            id: "desk-shared-single",
            kind: "desk",
            origin: { x: 6, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "west",
          },
          {
            id: "bench-park",
            kind: "bench-seat",
            origin: { x: 11, y: 3 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
        ],
      });

      // 1. All work stations excluded (one assigned to bot-owner, one occupied by bot-a):
      // bot-b stays on its input currentTile rather than falling back to the park or floor overflow.
      const stuckAt: TileCoord = { x: 2, y: 5 };
      const placedOccupied = placeBots(
        [makeBot("bot-a", "working"), makeBot("bot-b", "working")],
        layout,
        {
          currentTiles: new Map([
            ["bot-a", { x: 4, y: 5 }],
            ["bot-b", stuckAt],
          ]),
        },
      );
      expect(mustFind(placedOccupied, (p) => p.bot.id === "bot-a", "bot-a").tile).toEqual({
        x: 5,
        y: 2,
      });
      expect(mustFind(placedOccupied, (p) => p.bot.id === "bot-b", "bot-b").tile).toEqual(stuckAt);

      // 2. Role with zero stations on the map (waiting, sleep, library, cafe, gym, review, post-office, collaborate):
      // bot remains on its input currentTile even though a park bench and desk exist.
      const startTile: TileCoord = { x: 7, y: 5 };
      const excludedSignals: readonly PlaceableBot[] = [
        makeBot("bot-x", "waiting"),
        makeBot("bot-x", "off"),
        makeBot("bot-x", "collaborating"),
        makeBot("bot-x", "working", [], "library"),
        makeBot("bot-x", "idle", [], "cafe"),
        makeBot("bot-x", "working", [], "gym"),
        makeBot("bot-x", "working", [], "review-desk"),
        makeBot("bot-x", "working", [], "post-office"),
        makeBot("bot-x", "working", [], "clock-tower"),
      ];
      for (const bot of excludedSignals) {
        const [placed] = placeBots([bot], layout, {
          currentTiles: new Map([["bot-x", startTile]]),
        });
        expect(placed?.tile).toEqual(startTile);
      }

      // 3. Once status changes to a role with a free station (`idle`), bot leaves startTile for the bench!
      const [afterChange] = placeBots([makeBot("bot-x", "idle")], layout, {
        currentTiles: new Map([["bot-x", startTile]]),
      });
      expect(afterChange?.tile).toEqual({ x: 11, y: 3 });
    });

    it("prevents another bot from stacking onto a bot that stayed put on its currentTile", () => {
      const layout = buildFreeformLayout({
        cols: 12,
        rows: 8,
        floors: fillFloorRect(1, 1, 10, 6, "office-carpet"),
        wallEdges: [],
        doors: [{ x: 5, y: 6, edge: "south" }],
        items: [
          {
            id: "desk-1",
            kind: "desk",
            origin: { x: 3, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "west",
          },
          {
            id: "desk-2",
            kind: "desk",
            origin: { x: 8, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "west",
          },
        ],
      });

      // bot-sleeper has no beds -> stays on its currentTile {2, 2} (which is desk-1's seat!).
      // bot-worker needs a desk -> must NOT stack onto {2, 2}; picks desk-2 at {7, 2} instead.
      const placed = placeBots(
        [makeBot("bot-sleeper", "off"), makeBot("bot-worker", "working")],
        layout,
        {
          currentTiles: new Map([
            ["bot-sleeper", { x: 2, y: 2 }],
            ["bot-worker", { x: 2, y: 4 }],
          ]),
        },
      );
      expect(mustFind(placed, (p) => p.bot.id === "bot-sleeper", "bot-sleeper").tile).toEqual({
        x: 2,
        y: 2,
      });
      expect(mustFind(placed, (p) => p.bot.id === "bot-worker", "bot-worker").tile).toEqual({
        x: 7,
        y: 2,
      });
    });

    it("never stacks an assigned desk winner onto a squatter that must stay put", () => {
      // Subcase 1: desk-1 is the only desk and is assigned to bot-a while bot-b is already squatting on it.
      const singleDeskLayout = buildFreeformLayout({
        cols: 10,
        rows: 8,
        floors: fillFloorRect(1, 1, 8, 6, "office-carpet"),
        wallEdges: [],
        doors: [{ x: 4, y: 6, edge: "south" }],
        items: [
          {
            id: "desk-1",
            kind: "desk",
            origin: { x: 3, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "west",
            assignedBotId: "bot-a",
          },
        ],
      });

      const placedSingle = placeBots(
        [makeBot("bot-a", "working"), makeBot("bot-b", "working")],
        singleDeskLayout,
        {
          currentTiles: new Map([
            ["bot-a", { x: 5, y: 4 }],
            ["bot-b", { x: 2, y: 2 }],
          ]),
        },
      );
      const singleA = mustFind(placedSingle, (p) => p.bot.id === "bot-a", "bot-a");
      const singleB = mustFind(placedSingle, (p) => p.bot.id === "bot-b", "bot-b");
      expect(singleB.tile).toEqual({ x: 2, y: 2 });
      expect(singleA.tile).toEqual({ x: 5, y: 4 });
      expect(tileKey(singleA.tile)).not.toBe(tileKey(singleB.tile));

      // Subcase 2: desk-1 is assigned to bot-a, desk-2 is unassigned and already held by bot-c,
      // while bot-b is squatting on desk-1. bot-a wins desk-1 in Pass 1, bot-c keeps desk-2,
      // and bot-b must fall back to the nearest free walkable tile rather than sharing (2, 2).
      const twoDeskLayout = buildFreeformLayout({
        cols: 12,
        rows: 8,
        floors: fillFloorRect(1, 1, 10, 6, "office-carpet"),
        wallEdges: [],
        doors: [{ x: 5, y: 6, edge: "south" }],
        items: [
          {
            id: "desk-1",
            kind: "desk",
            origin: { x: 3, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "west",
            assignedBotId: "bot-a",
          },
          {
            id: "desk-2",
            kind: "desk",
            origin: { x: 8, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "west",
          },
        ],
      });

      const placedTwo = placeBots(
        [makeBot("bot-a", "working"), makeBot("bot-b", "working"), makeBot("bot-c", "working")],
        twoDeskLayout,
        {
          currentTiles: new Map([
            ["bot-a", { x: 5, y: 4 }],
            ["bot-b", { x: 2, y: 2 }],
            ["bot-c", { x: 7, y: 2 }],
          ]),
        },
      );
      const twoA = mustFind(placedTwo, (p) => p.bot.id === "bot-a", "bot-a");
      const twoB = mustFind(placedTwo, (p) => p.bot.id === "bot-b", "bot-b");
      const twoC = mustFind(placedTwo, (p) => p.bot.id === "bot-c", "bot-c");
      expect(new Set(placedTwo.map((p) => tileKey(p.tile))).size).toBe(3);
      expect(twoA.tile).toEqual({ x: 2, y: 2 });
      expect(twoC.tile).toEqual({ x: 7, y: 2 });
      expect(twoDeskLayout.walkableTiles.has(tileKey(twoB.tile))).toBe(true);
      expect(Math.abs(twoB.tile.x - 2) + Math.abs(twoB.tile.y - 2)).toBe(1);
    });

    it("never stacks a scarce later-role stay-put bot onto an earlier-role station winner", () => {
      const layout = buildFreeformLayout({
        cols: 12,
        rows: 10,
        floors: fillFloorRect(5, 1, 5, 4, "house-wood"),
        wallEdges: [],
        doors: [{ x: 7, y: 4, edge: "south" }],
        items: [
          {
            id: "bed-1",
            kind: "bed",
            origin: { x: 8, y: 2 },
            footprint: { width: 1, height: 2 },
            facing: "south",
          },
          {
            id: "bench-1",
            kind: "bench-seat",
            origin: { x: 2, y: 7 },
            footprint: { width: 1, height: 1 },
            facing: "east",
          },
        ],
      });

      // Scarce `rest` (2 idle bots, 1 bench at (2,7)) runs before scarce `sleep` (2 off bots, 1 bed).
      // bot-s2 (sleep) is standing on bench (2,7); bot-r1 (rest) claims (2,7); bot-s1 claims the bed;
      // bot-s2 then stay-puts and must refuse occupied (2,7), moving to a nearest free walkable tile.
      const placed = placeBots(
        [
          makeBot("bot-r1", "idle"),
          makeBot("bot-r2", "idle"),
          makeBot("bot-s1", "off"),
          makeBot("bot-s2", "off"),
        ],
        layout,
        {
          currentTiles: new Map([
            ["bot-r1", { x: 1, y: 7 }],
            ["bot-r2", { x: 4, y: 7 }],
            ["bot-s1", { x: 1, y: 8 }],
            ["bot-s2", { x: 2, y: 7 }],
          ]),
        },
      );

      const r1 = mustFind(placed, (p) => p.bot.id === "bot-r1", "bot-r1");
      const r2 = mustFind(placed, (p) => p.bot.id === "bot-r2", "bot-r2");
      const s1 = mustFind(placed, (p) => p.bot.id === "bot-s1", "bot-s1");
      const s2 = mustFind(placed, (p) => p.bot.id === "bot-s2", "bot-s2");
      expect(new Set(placed.map((p) => tileKey(p.tile))).size).toBe(4);
      expect(r1.tile).toEqual({ x: 2, y: 7 });
      expect(r2.tile).toEqual({ x: 4, y: 7 });
      expect(s1.tile).toEqual({ x: 7, y: 3 });
      expect(layout.walkableTiles.has(tileKey(s2.tile))).toBe(true);
      expect(Math.abs(s2.tile.x - 2) + Math.abs(s2.tile.y - 7)).toBe(1);
    });

    it("prefers non-station and non-assigned tiles when stay-put fallback has equally near walkable tiles", () => {
      const origin: TileCoord = { x: 2, y: 2 };
      const plainTile: TileCoord = { x: 1, y: 2 };
      const freeStationTile: TileCoord = { x: 3, y: 2 };
      const assignedStationTile: TileCoord = { x: 2, y: 1 };
      const heldDeskTile: TileCoord = { x: 8, y: 2 };

      const baseStations = [
        { id: "desk-1", role: "work" as const, tile: origin, itemId: "desk-1", assignedBotId: "bot-owner" },
        { id: "desk-2", role: "work" as const, tile: heldDeskTile, itemId: "desk-2" },
        { id: "bench-1", role: "rest" as const, tile: freeStationTile, itemId: "bench-1" },
        {
          id: "bed-1",
          role: "sleep" as const,
          tile: assignedStationTile,
          itemId: "bed-1",
          assignedBotId: "bot-other",
        },
      ];

      // Subcase 1: plain tile (1,2), free station (3,2), and assigned station (2,1) are all distance 1.
      // Every squatter id must pick the plain tile (1,2).
      const plainVsStationLayout: PlacementLayout = {
        workTiles: [origin, heldDeskTile],
        loungeTiles: [freeStationTile],
        homeTiles: [assignedStationTile],
        walkableTiles: new Set(
          [origin, plainTile, freeStationTile, assignedStationTile, heldDeskTile].map(tileKey),
        ),
        stations: baseStations,
      };
      for (let i = 0; i < 20; i += 1) {
        const squatterId = `bot-squatter-${i}`;
        const placed = placeBots(
          [
            makeBot("bot-owner", "working"),
            makeBot("bot-holder", "working"),
            makeBot(squatterId, "working"),
          ],
          plainVsStationLayout,
          {
            currentTiles: new Map([
              ["bot-owner", { x: 5, y: 5 }],
              ["bot-holder", heldDeskTile],
              [squatterId, origin],
            ]),
          },
        );
        const owner = mustFind(placed, (p) => p.bot.id === "bot-owner", "bot-owner");
        const holder = mustFind(placed, (p) => p.bot.id === "bot-holder", "bot-holder");
        const squatter = mustFind(placed, (p) => p.bot.id === squatterId, squatterId);
        expect(owner.tile).toEqual(origin);
        expect(holder.tile).toEqual(heldDeskTile);
        expect(squatter.tile).toEqual(plainTile);
      }

      // Subcase 2: only free station (3,2) and assigned station (2,1) exist at distance 1.
      // Every squatter id must prefer the unassigned station (3,2) over the assigned station (2,1).
      const stationVsAssignedLayout: PlacementLayout = {
        ...plainVsStationLayout,
        walkableTiles: new Set(
          [origin, freeStationTile, assignedStationTile, heldDeskTile].map(tileKey),
        ),
      };
      for (let i = 0; i < 20; i += 1) {
        const squatterId = `bot-squatter-assigned-${i}`;
        const placed = placeBots(
          [
            makeBot("bot-owner", "working"),
            makeBot("bot-holder", "working"),
            makeBot(squatterId, "working"),
          ],
          stationVsAssignedLayout,
          {
            currentTiles: new Map([
              ["bot-owner", { x: 5, y: 5 }],
              ["bot-holder", heldDeskTile],
              [squatterId, origin],
            ]),
          },
        );
        const squatter = mustFind(placed, (p) => p.bot.id === squatterId, squatterId);
        expect(squatter.tile).toEqual(freeStationTile);
      }

      // Subcase 3: closer distance still beats tie-break preference (distance-1 station beats distance-2 plain tile).
      const farPlainTile: TileCoord = { x: 0, y: 2 };
      const closerStationLayout: PlacementLayout = {
        ...plainVsStationLayout,
        walkableTiles: new Set(
          [origin, farPlainTile, freeStationTile, heldDeskTile].map(tileKey),
        ),
      };
      const placedCloser = placeBots(
        [
          makeBot("bot-owner", "working"),
          makeBot("bot-holder", "working"),
          makeBot("bot-squatter-dist", "working"),
        ],
        closerStationLayout,
        {
          currentTiles: new Map([
            ["bot-owner", { x: 5, y: 5 }],
            ["bot-holder", heldDeskTile],
            ["bot-squatter-dist", origin],
          ]),
        },
      );
      expect(
        mustFind(placedCloser, (p) => p.bot.id === "bot-squatter-dist", "bot-squatter-dist").tile,
      ).toEqual(freeStationTile);
    });

    it("fails loudly when zero walkable tiles exist and no currentTile is supplied", () => {
      const unwalkableLayout: PlacementLayout = {
        workTiles: [],
        loungeTiles: [],
        homeTiles: [],
        walkableTiles: new Set<string>(),
        stations: [],
      };
      expect(() => placeBots([makeBot("idle-1", "idle")], unwalkableLayout)).toThrow(
        /No walkable tiles available/i,
      );
    });
  });

  describe("role-object routing for all activity and status signals", () => {
    it("routes every status and activity to its role objects (and ignores decor-only objects) on a freeform Schema 4 town", () => {
      const freeformSpec = validateFreeformTownSpec({
        cols: 28,
        rows: 22,
        floors: [
          ...fillFloorRect(1, 1, 16, 12, "office-carpet"),
          ...fillFloorRect(18, 1, 8, 10, "plaza"),
        ],
        wallEdges: [],
        doors: [{ x: 16, y: 7, edge: "east" }],
        items: [
          // Work: desk
          {
            id: "work-desk",
            kind: "desk",
            origin: { x: 3, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "west",
          },
          // Collaborate: meeting-table
          {
            id: "collab-table",
            kind: "meeting-table",
            origin: { x: 6, y: 2 },
            footprint: { width: 2, height: 2 },
            facing: "south",
          },
          // Library: bookshelf (station) + reading-chair & reading-table (decor only!)
          {
            id: "lib-shelf",
            kind: "bookshelf",
            origin: { x: 10, y: 2 },
            footprint: { width: 2, height: 1 },
            facing: "south",
          },
          {
            id: "lib-reading-chair",
            kind: "reading-chair",
            origin: { x: 13, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          {
            id: "lib-reading-table",
            kind: "reading-table",
            origin: { x: 15, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          // Café: cafe-table, snack-counter, food-counter (stations) + cafe-counter coffee machine (decor only!)
          {
            id: "coffee-machine",
            kind: "cafe-counter",
            origin: { x: 2, y: 5 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          {
            id: "snack-bar",
            kind: "snack-counter",
            origin: { x: 4, y: 5 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          {
            id: "food-bar",
            kind: "food-counter",
            origin: { x: 6, y: 5 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          {
            id: "eat-table",
            kind: "cafe-table",
            origin: { x: 8, y: 5 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          // Gym: weight-rack, treadmill, weight-bench
          {
            id: "gym-rack",
            kind: "weight-rack",
            origin: { x: 11, y: 5 },
            footprint: { width: 2, height: 1 },
            facing: "south",
          },
          {
            id: "gym-treadmill",
            kind: "treadmill",
            origin: { x: 14, y: 5 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          {
            id: "gym-bench",
            kind: "weight-bench",
            origin: { x: 16, y: 5 },
            footprint: { width: 1, height: 1 },
            facing: "north",
          },
          // Review / QA: review-table (station) + stamp-desk (decor only!)
          {
            id: "qa-table",
            kind: "review-table",
            origin: { x: 2, y: 8 },
            footprint: { width: 2, height: 2 },
            facing: "south",
          },
          {
            id: "qa-stamp",
            kind: "stamp-desk",
            origin: { x: 5, y: 8 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          // Post office: sorting-counter (station) + mail-cubbies & package-pile (decor only!)
          {
            id: "post-desk",
            kind: "sorting-counter",
            origin: { x: 7, y: 8 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          {
            id: "post-cubbies",
            kind: "mail-cubbies",
            origin: { x: 9, y: 8 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          {
            id: "post-pile",
            kind: "package-pile",
            origin: { x: 11, y: 8 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          // Waiting: waiting-chair (self-seat!) + waiting-sofa (station) + unlabeled chair & sofa (decor only!)
          {
            id: "wait-chair-1",
            kind: "waiting-chair",
            origin: { x: 2, y: 11 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          {
            id: "wait-sofa-1",
            kind: "waiting-sofa",
            origin: { x: 5, y: 11 },
            footprint: { width: 2, height: 1 },
            facing: "north",
          },
          {
            id: "plain-chair",
            kind: "chair",
            origin: { x: 9, y: 11 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          {
            id: "plain-sofa",
            kind: "sofa",
            origin: { x: 11, y: 11 },
            footprint: { width: 2, height: 1 },
            facing: "south",
          },
          // Sleep: bed (station) + nightstand (decor only!)
          {
            id: "sleep-bed",
            kind: "bed",
            origin: { x: 15, y: 10 },
            footprint: { width: 1, height: 2 },
            facing: "south",
          },
          {
            id: "sleep-stand",
            kind: "nightstand",
            origin: { x: 16, y: 10 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          // Outdoor Park rest: fountain (rest-spot) + bench-seat (self-seat on grass!)
          {
            id: "park-fountain",
            kind: "fountain",
            origin: { x: 20, y: 3 },
            footprint: { width: 2, height: 2 },
            facing: "south",
          },
          {
            id: "park-bench",
            kind: "bench-seat",
            origin: { x: 20, y: 13 },
            footprint: { width: 1, height: 1 },
            facing: "north",
          },
          // Clock tower (outdoor)
          {
            id: "town-clock",
            kind: "clock-tower",
            origin: { x: 24, y: 8 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          // Usage vault (account-level landmark, grants NO bot station!)
          {
            id: "town-vault",
            kind: "usage-vault",
            origin: { x: 22, y: 14 },
            footprint: { width: 4, height: 4 },
            facing: "south",
          },
        ],
      });

      const map = compileFreeformTownSpec(freeformSpec);
      const layout = createWorldLayoutFromTownMap(map);

      // Verify decor items produced zero stations.
      const decorItemIds = new Set([
        "lib-reading-chair",
        "lib-reading-table",
        "coffee-machine",
        "qa-stamp",
        "post-cubbies",
        "post-pile",
        "plain-chair",
        "plain-sofa",
        "sleep-stand",
        "town-vault",
      ]);
      for (const station of layout.stations) {
        expect(decorItemIds.has(station.itemId), `Decor "${station.itemId}" must not be a station`).toBe(
          false,
        );
      }

      // Verify walkable self-seats exist in stations with their itemId.
      expect(layout.stations.find((s) => s.itemId === "wait-chair-1")).toMatchObject({
        role: "waiting",
        tile: { x: 2, y: 11 },
      });
      expect(layout.stations.find((s) => s.itemId === "park-bench")).toMatchObject({
        role: "rest",
        tile: { x: 20, y: 13 },
      });

      const tilesByItemIds = (ids: readonly string[]): TileCoord[] =>
        layout.stations.filter((s) => ids.includes(s.itemId)).map((s) => s.tile);

      // 1. Library research lands on bookshelf slots (never reading-chair or reading-table).
      const [researcher] = placeBots([makeBot("b-lib", "working", [], "library")], layout);
      expect(tileIn(researcher?.tile ?? { x: -1, y: -1 }, tilesByItemIds(["lib-shelf"]))).toBe(true);

      // 2. Café fills snack-counter, food-counter, and cafe-table slots (never coffee machine).
      const cafeTiles = tilesByItemIds(["snack-bar", "food-bar", "eat-table"]);
      expect(cafeTiles.length).toBeGreaterThanOrEqual(4);
      const diners = placeBots(
        [
          makeBot("d-1", "idle", [], "cafe"),
          makeBot("d-2", "idle", [], "cafe"),
          makeBot("d-3", "idle", [], "cafe"),
          makeBot("d-4", "idle", [], "cafe"),
        ],
        layout,
      );
      const dinerItemIds = new Set(
        diners.map(
          (d) => layout.stations.find((s) => tileKey(s.tile) === tileKey(d.tile))?.itemId ?? "",
        ),
      );
      expect(dinerItemIds.has("snack-bar")).toBe(true);
      expect(dinerItemIds.has("food-bar")).toBe(true);
      expect(dinerItemIds.has("eat-table")).toBe(true);
      expect(dinerItemIds.has("coffee-machine")).toBe(false);

      // 3. Gym lands across weight-rack, treadmill, and weight-bench.
      const gymTiles = tilesByItemIds(["gym-rack", "gym-treadmill", "gym-bench"]);
      const lifters = placeBots(
        [
          makeBot("g-1", "working", [], "gym"),
          makeBot("g-2", "working", [], "gym"),
          makeBot("g-3", "working", [], "gym"),
          makeBot("g-4", "working", [], "gym"),
        ],
        layout,
      );
      for (const entry of lifters) {
        expect(tileIn(entry.tile, gymTiles)).toBe(true);
      }

      // 4. Waiting lands on waiting-chair (self-seat) and waiting-sofa (never plain chair/sofa).
      const waitTiles = tilesByItemIds(["wait-chair-1", "wait-sofa-1"]);
      expect(waitTiles).toHaveLength(3);
      const waiters = placeBots(
        [makeBot("w-1", "waiting"), makeBot("w-2", "waiting"), makeBot("w-3", "waiting")],
        layout,
      );
      expect(new Set(waiters.map((w) => tileKey(w.tile))).size).toBe(3);
      for (const entry of waiters) {
        expect(tileIn(entry.tile, waitTiles)).toBe(true);
      }
      // 4th waiting bot has no free waiting seat -> stays put on currentTile (ignores plain chair/sofa).
      const [fourthWaiter] = placeBots(
        [
          makeBot("w-1", "waiting"),
          makeBot("w-2", "waiting"),
          makeBot("w-3", "waiting"),
          makeBot("w-4", "waiting"),
        ],
        layout,
        { currentTiles: new Map([["w-4", { x: 1, y: 1 }]]) },
      ).filter((p) => p.bot.id === "w-4");
      expect(fourthWaiter?.tile).toEqual({ x: 1, y: 1 });

      // 5. Park rest lands on bench-seat AND fountain-adjacent rest-spot tiles.
      const restTiles = tilesByItemIds(["park-bench", "park-fountain"]);
      expect(restTiles).toHaveLength(9); // 1 bench + 8 fountain-adjacent tiles
      const restBots: PlaceableBot[] = [];
      for (let i = 0; i < 9; i += 1) {
        restBots.push(makeBot(`r-${i}`, "idle"));
      }
      const resters = placeBots(restBots, layout);
      const resterKeys = new Set(resters.map((r) => tileKey(r.tile)));
      expect(resterKeys.size).toBe(9);
      expect(resterKeys.has(tileKey({ x: 20, y: 13 }))).toBe(true); // bench-seat
      for (const entry of resters) {
        expect(tileIn(entry.tile, restTiles)).toBe(true);
      }

      // 6. Review desk -> review-table; Post office -> sorting-counter; Clock tower -> clock-tower;
      // Work -> desk; Sleep -> bed; Collaborate -> meeting-table.
      const singleRoleChecks: readonly {
        readonly bot: PlaceableBot;
        readonly expectedItemId: string;
      }[] = [
        { bot: makeBot("b-work", "working"), expectedItemId: "work-desk" },
        { bot: makeBot("b-collab", "collaborating"), expectedItemId: "collab-table" },
        { bot: makeBot("b-qa", "working", [], "review-desk"), expectedItemId: "qa-table" },
        { bot: makeBot("b-post", "working", [], "post-office"), expectedItemId: "post-desk" },
        { bot: makeBot("b-clock", "working", [], "clock-tower"), expectedItemId: "town-clock" },
        { bot: makeBot("b-sleep", "off"), expectedItemId: "sleep-bed" },
      ];
      for (const { bot, expectedItemId } of singleRoleChecks) {
        const [placed] = placeBots([bot], layout);
        expect(
          tileIn(placed?.tile ?? { x: -1, y: -1 }, tilesByItemIds([expectedItemId])),
          `${bot.id} should land on ${expectedItemId}`,
        ).toBe(true);
      }
    });

    it("works end-to-end on a migrated Schema 4 full-catalog town (including CEO desk as work and CEO waiting seats)", () => {
      const baseSpec = expandTown(buildFullCatalogTownSpec(2), "E", 10);
      const withCeo = withAssignedHomes(placeRoom(baseSpec, "ceo-office", 30, 1), ["bot-sleeper"]);
      const migratedFreeform = migrateTownSpecToFreeform(withCeo);
      const migratedMap = compileFreeformTownSpec(migratedFreeform);
      const layout = createWorldLayoutFromTownMap(migratedMap);

      // CEO office desk is a `"work"` station alongside the 12 office desks (13 total work stations).
      const workStations = layout.stations.filter((s) => s.role === "work");
      expect(workStations).toHaveLength(13);

      // Migrated CEO waiting-sofas (4 slots) + waiting-chairs (4 self-seat slots) = 8 waiting stations.
      const waitStations = layout.stations.filter((s) => s.role === "waiting");
      expect(waitStations).toHaveLength(8);

      // Migrated park has 10 bench-seat self-seats + 8 fountain rest-spot slots = 18 rest stations.
      const restStations = layout.stations.filter((s) => s.role === "rest");
      expect(restStations).toHaveLength(18);

      const bots: readonly PlaceableBot[] = [
        makeBot("bot-work", "working"),
        makeBot("bot-collab-a", "collaborating", [{ kind: "bot", id: "bot-collab-b", name: "B" }]),
        makeBot("bot-collab-b", "collaborating", [{ kind: "bot", id: "bot-collab-a", name: "A" }]),
        makeBot("bot-wait", "waiting"),
        makeBot("bot-idle", "idle"),
        makeBot("bot-sleeper", "off"),
        makeBot("bot-lib", "working", [], "library"),
        makeBot("bot-cafe", "idle", [], "cafe"),
        makeBot("bot-gym", "working", [], "gym"),
        makeBot("bot-qa", "working", [], "review-desk"),
        makeBot("bot-post", "working", [], "post-office"),
        makeBot("bot-clock", "working", [], "clock-tower"),
      ];

      const placed = placeBots(bots, layout);
      expect(placed).toHaveLength(bots.length);
      expect(placeBots([...bots].reverse(), layout)).toEqual(placed);
      expect(new Set(placed.map((p) => tileKey(p.tile))).size).toBe(bots.length);

      const stationRoleAt = (tile: TileCoord) =>
        layout.stations.find((s) => tileKey(s.tile) === tileKey(tile))?.role;

      expect(stationRoleAt(mustFind(placed, (p) => p.bot.id === "bot-work", "work").tile)).toBe("work");
      expect(stationRoleAt(mustFind(placed, (p) => p.bot.id === "bot-collab-a", "ca").tile)).toBe(
        "collaborate",
      );
      expect(stationRoleAt(mustFind(placed, (p) => p.bot.id === "bot-collab-b", "cb").tile)).toBe(
        "collaborate",
      );
      expect(stationRoleAt(mustFind(placed, (p) => p.bot.id === "bot-wait", "wait").tile)).toBe(
        "waiting",
      );
      expect(stationRoleAt(mustFind(placed, (p) => p.bot.id === "bot-idle", "idle").tile)).toBe("rest");
      expect(stationRoleAt(mustFind(placed, (p) => p.bot.id === "bot-sleeper", "sleep").tile)).toBe(
        "sleep",
      );
      expect(stationRoleAt(mustFind(placed, (p) => p.bot.id === "bot-lib", "lib").tile)).toBe("library");
      expect(stationRoleAt(mustFind(placed, (p) => p.bot.id === "bot-cafe", "cafe").tile)).toBe("cafe");
      expect(stationRoleAt(mustFind(placed, (p) => p.bot.id === "bot-gym", "gym").tile)).toBe("gym");
      expect(stationRoleAt(mustFind(placed, (p) => p.bot.id === "bot-qa", "qa").tile)).toBe("review");
      expect(stationRoleAt(mustFind(placed, (p) => p.bot.id === "bot-post", "post").tile)).toBe(
        "post-office",
      );
      expect(stationRoleAt(mustFind(placed, (p) => p.bot.id === "bot-clock", "clock").tile)).toBe(
        "clock-tower",
      );
    });
  });

  describe("co-working table clustering, stability, ordering, and privacy", () => {
    it("clusters collaborating peer groups by meeting-table across multiple tables", () => {
      const layout = buildFreeformLayout({
        cols: 20,
        rows: 10,
        floors: fillFloorRect(1, 1, 18, 8, "meeting-wood"),
        wallEdges: [],
        doors: [{ x: 9, y: 8, edge: "south" }],
        items: [
          {
            id: "table-west",
            kind: "meeting-table",
            origin: { x: 3, y: 3 },
            footprint: { width: 2, height: 2 },
            facing: "south",
          },
          {
            id: "table-east",
            kind: "meeting-table",
            origin: { x: 13, y: 3 },
            footprint: { width: 2, height: 2 },
            facing: "south",
          },
        ],
      });

      const bots: readonly PlaceableBot[] = [
        makeBot("g1-a", "collaborating", [{ kind: "bot", id: "g1-b", name: "G1B" }]),
        makeBot("g1-b", "collaborating", [
          { kind: "bot", id: "g1-a", name: "G1A" },
          { kind: "bot", id: "g1-c", name: "G1C" },
        ]),
        makeBot("g1-c", "collaborating", [{ kind: "bot", id: "g1-b", name: "G1B" }]),
        makeBot("g2-a", "collaborating", [{ kind: "bot", id: "g2-b", name: "G2B" }]),
        makeBot("g2-b", "collaborating", [{ kind: "bot", id: "g2-a", name: "G2A" }]),
      ];

      const placed = placeBots(bots, layout, {
        currentTiles: new Map([
          ["g1-a", { x: 2, y: 7 }],
          ["g1-b", { x: 3, y: 7 }],
          ["g1-c", { x: 4, y: 7 }],
          ["g2-a", { x: 14, y: 7 }],
          ["g2-b", { x: 15, y: 7 }],
        ]),
        seed: 7,
      });

      const tableOf = (id: string): string | undefined => {
        const tile = mustFind(placed, (p) => p.bot.id === id, id).tile;
        return layout.stations.find((s) => tileKey(s.tile) === tileKey(tile))?.itemId;
      };

      // Group 1 (3 bots) all share one meeting table.
      expect(tableOf("g1-a")).toBeDefined();
      expect(tableOf("g1-b")).toBe(tableOf("g1-a"));
      expect(tableOf("g1-c")).toBe(tableOf("g1-a"));

      // Group 2 (2 bots) share the other meeting table (since Group 1 left only 1 seat at its table).
      expect(tableOf("g2-a")).toBeDefined();
      expect(tableOf("g2-b")).toBe(tableOf("g2-a"));
      expect(tableOf("g2-a")).not.toBe(tableOf("g1-a"));
    });

    it("is a fixed point across polls when status/activity do not change and never evicts a seated bot", () => {
      const bots1: readonly PlaceableBot[] = [
        makeBot("bot-b", "working"),
        makeBot("bot-c", "idle"),
        makeBot("bot-d", "working", [], "cafe"),
      ];
      const poll1 = placeBots(bots1, FULL_CATALOG_WORLD_LAYOUT, { seed: 42 });
      const tiles1 = tilesMapFrom(poll1);

      // Re-running with currentTiles and even a different seed keeps every unchanged bot on its station.
      const poll2 = placeBots(bots1, FULL_CATALOG_WORLD_LAYOUT, {
        currentTiles: tiles1,
        seed: 999,
      });
      expect(tilesMapFrom(poll2)).toEqual(tiles1);

      // Adding lexicographically earlier bot-a does NOT evict bot-b from its desk.
      const poll3 = placeBots([makeBot("bot-a", "working"), ...bots1], FULL_CATALOG_WORLD_LAYOUT, {
        currentTiles: tiles1,
        seed: 123,
      });
      for (const bot of bots1) {
        expect(mustFind(poll3, (p) => p.bot.id === bot.id, bot.id).tile).toEqual(tiles1.get(bot.id));
      }
      expect(new Set(poll3.map((p) => tileKey(p.tile))).size).toBe(4);
    });

    it("sorts placed bots back-to-front by depth = x + y and is invariant to input order", () => {
      const bots: readonly PlaceableBot[] = [
        makeBot("bot-1", "working"),
        makeBot("bot-2", "idle"),
        makeBot("bot-3", "waiting"),
        makeBot("bot-4", "off"),
        makeBot("bot-5", "collaborating"),
      ];

      const placed = placeBots(bots, FULL_CATALOG_WORLD_LAYOUT);
      expect(placeBots([...bots].reverse(), FULL_CATALOG_WORLD_LAYOUT)).toEqual(placed);

      let previousDepth = Number.NEGATIVE_INFINITY;
      for (const current of placed) {
        expect(current.depth).toBe(current.tile.x + current.tile.y);
        expect(current.depth).toBeGreaterThanOrEqual(previousDepth);
        previousDepth = current.depth;
      }
    });

    it("adds a marker when a bot joins and removes it when a bot leaves without moving assigned stations", () => {
      const assignedLayout: PlacementLayout = {
        workTiles: [{ x: 0, y: 0 }],
        loungeTiles: [{ x: 0, y: 2 }],
        homeTiles: [
          { x: 0, y: 4 },
          { x: 1, y: 4 },
        ],
        stations: [
          { id: "desk-1", role: "work", tile: { x: 0, y: 0 }, itemId: "desk-1" },
          { id: "rest-1", role: "rest", tile: { x: 0, y: 2 }, itemId: "rest-1" },
          {
            id: "bed-1",
            role: "sleep",
            tile: { x: 0, y: 4 },
            itemId: "bed-1",
            assignedBotId: "bot-first",
          },
          {
            id: "bed-2",
            role: "sleep",
            tile: { x: 1, y: 4 },
            itemId: "bed-2",
            assignedBotId: "bot-second",
          },
        ],
      };

      const poll1 = placeBots([makeBot("bot-second", "off")], assignedLayout);
      expect(mustFind(poll1, (p) => p.bot.id === "bot-second", "bot-second").tile).toEqual({
        x: 1,
        y: 4,
      });

      const poll2 = placeBots(
        [makeBot("bot-first", "off"), makeBot("bot-second", "off")],
        assignedLayout,
      );
      expect(mustFind(poll2, (p) => p.bot.id === "bot-first", "bot-first").tile).toEqual({
        x: 0,
        y: 4,
      });
      expect(mustFind(poll2, (p) => p.bot.id === "bot-second", "bot-second").tile).toEqual({
        x: 1,
        y: 4,
      });

      const poll3 = placeBots([makeBot("bot-second", "off")], assignedLayout);
      expect(poll3).toHaveLength(1);
      expect(poll3[0]?.tile).toEqual({ x: 1, y: 4 });
    });

    it("never places a roster-only bot in a civic station, waiting seat, or collaboration group", () => {
      const privateBotId = "bot-private";
      const baseWithCeo = placeRoom(
        expandTown(buildFullCatalogTownSpec(2), "E", 10),
        "ceo-office",
        30,
        1,
      );
      const assignedPrivateLayout = createWorldLayoutFromTownMap(
        compileTownSpec(withAssignedHomes(baseWithCeo, [privateBotId])),
      );

      for (const activity of [
        "post-office",
        "cafe",
        "review-desk",
        "library",
        "clock-tower",
        "gym",
      ] as const) {
        const [idlePrivate] = placeBots(
          [makeBot(privateBotId, "idle", [], activity, true)],
          assignedPrivateLayout,
        );
        expect(idlePrivate?.zone).toBe("lounge");
        expect(tileIn(idlePrivate?.tile ?? { x: -1, y: -1 }, assignedPrivateLayout.loungeSpots)).toBe(
          true,
        );

        const [offPrivate] = placeBots(
          [makeBot(privateBotId, "off", [], activity, true)],
          assignedPrivateLayout,
        );
        expect(offPrivate?.zone).toBe("homes");
        expect(tileIn(offPrivate?.tile ?? { x: -1, y: -1 }, assignedPrivateLayout.homeTiles)).toBe(
          true,
        );
      }

      // Roster-only waiting bot stays in park rest, never enters CEO waiting seats.
      const [waitPrivate] = placeBots(
        [makeBot(privateBotId, "waiting", [], null, true)],
        assignedPrivateLayout,
      );
      expect(waitPrivate?.zone).toBe("lounge");
      expect(tileIn(waitPrivate?.tile ?? { x: -1, y: -1 }, assignedPrivateLayout.ceoOfficeSlots)).toBe(
        false,
      );

      // Roster-only collaborating bot with synthetic peers never enters the Meeting Room.
      const placedWithPeers = placeBots(
        [
          makeBot(
            privateBotId,
            "collaborating",
            [{ kind: "bot", id: "bot-alpha", name: "Alpha" }],
            null,
            true,
          ),
          makeBot(
            "bot-alpha",
            "collaborating",
            [{ kind: "bot", id: privateBotId, name: "QuietBot" }],
            null,
            false,
          ),
        ],
        FULL_CATALOG_WORLD_LAYOUT,
      );
      const privatePlaced = mustFind(placedWithPeers, (p) => p.bot.id === privateBotId, privateBotId);
      const alphaPlaced = mustFind(placedWithPeers, (p) => p.bot.id === "bot-alpha", "bot-alpha");
      expect(tileIn(privatePlaced.tile, FULL_CATALOG_WORLD_LAYOUT.meetingSeats)).toBe(false);
      expect(tileIn(privatePlaced.tile, FULL_CATALOG_WORLD_LAYOUT.deskSeats)).toBe(true);
      expect(tileIn(alphaPlaced.tile, FULL_CATALOG_WORLD_LAYOUT.meetingSeats)).toBe(true);
    });

    it.each([1, 8, 13, 30])(
      "gives %i off bots one distinct assigned home each without throwing when that many homes exist",
      (homeCount) => {
        const offBots: PlaceableBot[] = [];
        for (let index = 0; index < homeCount; index += 1) {
          offBots.push(makeBot(`roster-${String(index + 1).padStart(2, "0")}`, "off"));
        }
        const layout = createWorldLayoutFromTownMap(
          compileTownSpec(
            withAssignedHomes(
              buildFullCatalogTownSpec(homeCount),
              offBots.map((bot) => bot.id),
            ),
          ),
        );
        const placed = placeBots(offBots, layout);
        expect(placed).toHaveLength(homeCount);

        const distinctTiles = new Set<string>();
        const distinctHomes = new Set<string>();
        for (const entry of placed) {
          expect(entry.zone).toBe("homes");
          expect(entry.homeTile).not.toBeNull();
          expect(entry.tile).toEqual(entry.homeTile);
          expect(layout.walkableTiles.has(tileKey(entry.tile))).toBe(true);
          distinctTiles.add(tileKey(entry.tile));
          if (entry.homeTile !== null) {
            distinctHomes.add(tileKey(entry.homeTile));
          }
        }
        expect(distinctTiles.size).toBe(homeCount);
        expect(distinctHomes.size).toBe(homeCount);
      },
    );

    it("places visiting bots onto campus review-desk and post-office stations without moving non-visiting bots", () => {
      const reviewVisitor = makeBot("wing-reviewer", "working", [], "review-desk");
      const [reviewPlaced] = placeBots([reviewVisitor], FULL_CATALOG_WORLD_LAYOUT);
      expect(reviewPlaced).toBeDefined();
      if (reviewPlaced !== undefined) {
        expect(tileIn(reviewPlaced.tile, FULL_CATALOG_WORLD_LAYOUT.reviewDeskSlots)).toBe(true);
        expect(isTileInRect(reviewPlaced.tile, FULL_CATALOG_TOWN_MAP.campus.reviewWingRect)).toBe(true);
        expect(isCampusTile(FULL_CATALOG_TOWN_MAP, reviewPlaced.tile)).toBe(true);
      }

      const beforeVisit: readonly PlaceableBot[] = [
        makeBot("bot-visitor", "working", [], null),
        makeBot("bot-other-work", "working", [], null),
        makeBot("bot-other-idle", "idle", [], null),
        makeBot("bot-other-off", "off", [], null),
      ];
      const placedBefore = placeBots(beforeVisit, FULL_CATALOG_WORLD_LAYOUT);
      const tilesBefore = tilesMapFrom(placedBefore);

      const duringVisit: readonly PlaceableBot[] = [
        makeBot("bot-visitor", "working", [], "post-office"),
        makeBot("bot-other-work", "working", [], null),
        makeBot("bot-other-idle", "idle", [], null),
        makeBot("bot-other-off", "off", [], null),
      ];
      const placedDuring = placeBots(duringVisit, FULL_CATALOG_WORLD_LAYOUT, {
        currentTiles: tilesBefore,
      });

      const visitorPlaced = mustFind(placedDuring, (p) => p.bot.id === "bot-visitor", "bot-visitor");
      expect(visitorPlaced.zone).toBe("civic");
      expect(tileIn(visitorPlaced.tile, FULL_CATALOG_WORLD_LAYOUT.postOfficeSlots)).toBe(true);

      for (const otherId of ["bot-other-work", "bot-other-idle", "bot-other-off"]) {
        const otherDuring = mustFind(placedDuring, (p) => p.bot.id === otherId, otherId);
        expect(otherDuring.tile).toEqual(tilesBefore.get(otherId));
      }

      // Deterministic solo initial visit hash still matches on full-catalog slots.
      const [soloPost] = placeBots(
        [makeBot("solo-post", "working", [], "post-office")],
        FULL_CATALOG_WORLD_LAYOUT,
      );
      const expectedPostSpot =
        FULL_CATALOG_WORLD_LAYOUT.postOfficeSlots[
          fnv1a32("solo-post") % FULL_CATALOG_WORLD_LAYOUT.postOfficeSlots.length
        ];
      expect(soloPost?.tile).toEqual(expectedPostSpot);
    });

    it("uses stations across merged second Library and far-apart second Park with intact routing and strolls", () => {
      const baseSpec = buildFullCatalogTownSpec(13);
      const editedSpec = placeRoom(baseSpec, "library", 13, 12);
      validateEditedTownSpec(editedSpec, { previous: baseSpec });
      const map = compileTownSpec(editedSpec);
      const layout = createWorldLayoutFromTownMap(map);

      const firstLibRect = roomRect(
        mustFind(editedSpec.rooms, (r) => r.id === "library", "first library"),
      );
      const secondLibRect = roomRect(
        mustFind(editedSpec.rooms, (r) => r.id === "library-13-12", "second library"),
      );

      expect(layout.librarySlots).toHaveLength(12);
      const twelveReaders: PlaceableBot[] = [];
      for (let i = 0; i < 12; i += 1) {
        twelveReaders.push(makeBot(`lib-reader-${i}`, "working", [], "library"));
      }
      const placedReaders = placeBots(twelveReaders, layout);
      expect(placedReaders.filter((p) => isTileInRect(p.tile, firstLibRect))).toHaveLength(6);
      expect(placedReaders.filter((p) => isTileInRect(p.tile, secondLibRect))).toHaveLength(6);

      // 13th reader with a currentTile stays put when all 12 bookshelf slots are occupied.
      const extraCurrent: TileCoord = { x: 1, y: 8 };
      const thirteenReaders = [
        ...twelveReaders,
        makeBot("lib-reader-extra", "working", [], "library"),
      ];
      const placedThirteen = placeBots(thirteenReaders, layout, {
        currentTiles: new Map([
          ...tilesMapFrom(placedReaders),
          ["lib-reader-extra", extraCurrent],
        ]),
      });
      expect(
        mustFind(placedThirteen, (p) => p.bot.id === "lib-reader-extra", "extra reader").tile,
      ).toEqual(extraCurrent);

      // Routing reaches slots in both libraries and crosses the merged edge.
      const deskStart = layout.deskSeats[0];
      expect(deskStart).toBeDefined();
      if (deskStart !== undefined) {
        for (const slot of layout.librarySlots) {
          expect(findTileRoute(map, deskStart, slot)).not.toBeNull();
        }
      }
      expect(findTileRoute(map, { x: 17, y: 14 }, { x: 18, y: 14 })).toEqual([
        { x: 17, y: 14 },
        { x: 18, y: 14 },
      ]);

      // Second far-apart Park exposes benches and park strolls.
      const expandedParkSpec = placeRoom(
        { ...DEFAULT_TOWN_SPEC(), rows: DEFAULT_TOWN_SPEC().rows + 12 },
        "park",
        1,
        DEFAULT_TOWN_SPEC().rows + 1,
      );
      const parkMap = compileTownSpec(expandedParkSpec);
      const parkLayout = createWorldLayoutFromTownMap(parkMap);
      const secondParkRect = roomRect(
        mustFind(expandedParkSpec.rooms, (r) => r.type === "park" && r.id !== "park", "second park"),
      );
      const secondParkBench = parkLayout.loungeSpots.find((tile) =>
        isTileInRect(tile, secondParkRect),
      );
      expect(secondParkBench).toBeDefined();
      if (secondParkBench !== undefined) {
        const stroll = pickParkStrollTarget({
          map: parkMap,
          origin: secondParkBench,
          occupiedTileKeys: new Set([tileKey(secondParkBench)]),
          botId: "bot-stroller",
          cycle: 0,
        });
        expect(stroll).not.toBeNull();
        if (stroll !== null) {
          expect(isTileInRect(stroll.target, secondParkRect)).toBe(true);
        }
      }
    });

    it("unassigning or removing a home lets an off bot keep its currentTile when no free bed remains", () => {
      const twoHomesSpec = placeRoom(DEFAULT_TOWN_SPEC(), "home", 1, 16);
      const assignedSpec = {
        ...twoHomesSpec,
        rooms: twoHomesSpec.rooms.map((room) => {
          if (room.type !== "home") return room;
          if (room.id === "home-1") return { ...room, assignedBotId: "bot-beta" };
          if (room.id === "home-1-16") return { ...room, assignedBotId: "bot-alpha" };
          return room;
        }),
      };
      const assignedLayout = createWorldLayoutFromTownMap(compileTownSpec(assignedSpec));
      const home1Bedside = mustFind(
        assignedLayout.townMap.slots,
        (s) => s.kind === "bedside" && s.houseId === "home-1",
        "home-1 bedside",
      ).tile;
      const home2Bedside = mustFind(
        assignedLayout.townMap.slots,
        (s) => s.kind === "bedside" && s.houseId === "home-1-16",
        "home-1-16 bedside",
      ).tile;

      const gammaCurrent: TileCoord = { x: 10, y: 9 };
      const placed = placeBots(
        [
          makeBot("bot-alpha", "off"),
          makeBot("bot-beta", "off"),
          makeBot("bot-gamma", "off"),
        ],
        assignedLayout,
        { currentTiles: new Map([["bot-gamma", gammaCurrent]]) },
      );
      expect(mustFind(placed, (p) => p.bot.id === "bot-beta", "bot-beta").tile).toEqual(home1Bedside);
      expect(mustFind(placed, (p) => p.bot.id === "bot-alpha", "bot-alpha").tile).toEqual(home2Bedside);
      // Both beds are assigned to alpha/beta -> gamma stays put on its input currentTile!
      expect(mustFind(placed, (p) => p.bot.id === "bot-gamma", "bot-gamma").tile).toEqual(gammaCurrent);

      // Removing alpha's home leaves only beta's assigned bed -> alpha stays put on its currentTile.
      const removedLayout = createWorldLayoutFromTownMap(
        compileTownSpec(removeRoom(assignedSpec, "home-1-16")),
      );
      const alphaCurrent: TileCoord = { x: 6, y: 9 };
      const afterRemoval = placeBots(
        [makeBot("bot-alpha", "off"), makeBot("bot-beta", "off")],
        removedLayout,
        { currentTiles: new Map([["bot-alpha", alphaCurrent]]) },
      );
      expect(mustFind(afterRemoval, (p) => p.bot.id === "bot-beta", "bot-beta").tile).toEqual(
        home1Bedside,
      );
      expect(mustFind(afterRemoval, (p) => p.bot.id === "bot-alpha", "bot-alpha").tile).toEqual(
        alphaCurrent,
      );
    });
  });

  describe("organic social gathering pull", () => {
    const buildGatheringSpec = () =>
      validateFreeformTownSpec({
        cols: 22,
        rows: 16,
        floors: [
          ...fillFloorRect(1, 1, 7, 6, "grass"),
          ...fillFloorRect(10, 1, 8, 6, "plaza"),
          ...fillFloorRect(1, 9, 8, 5, "office-carpet"),
        ],
        wallEdges: [],
        doors: [{ x: 4, y: 9, edge: "north" }],
        items: [
          // Park lounge benches (default idle lounging target)
          {
            id: "park-bench-1",
            kind: "bench-seat",
            origin: { x: 2, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          {
            id: "park-bench-2",
            kind: "bench-seat",
            origin: { x: 4, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          {
            id: "park-bench-3",
            kind: "bench-seat",
            origin: { x: 6, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          // Office desk & café table for working/activity checks
          {
            id: "office-desk-1",
            kind: "desk",
            origin: { x: 3, y: 10 },
            footprint: { width: 1, height: 1 },
            facing: "west",
          },
          {
            id: "office-cafe-table",
            kind: "cafe-table",
            origin: { x: 6, y: 11 },
            footprint: { width: 1, height: 1 },
            facing: "south",
          },
          // Assigned bench inside Sun Plaza to verify gathering never steals another bot's assigned station
          {
            id: "reserved-plaza-bench",
            kind: "bench-seat",
            origin: { x: 11, y: 2 },
            footprint: { width: 1, height: 1 },
            facing: "south",
            assignedBotId: "bot-sleeper",
          },
        ],
        regions: [
          {
            id: "park-region",
            label: "North Park",
            roomType: "park",
            rect: { x: 1, y: 1, width: 7, height: 6 },
          },
          {
            id: "plaza-region",
            label: "Sun Plaza",
            rect: { x: 10, y: 1, width: 8, height: 6 },
          },
          {
            id: "office-region",
            label: "Office",
            roomType: "office-desks",
            rect: { x: 1, y: 9, width: 8, height: 5 },
          },
        ],
      });

    it("steers idle non-roster-only host and invited bots to the gathering region instead of random lounging", () => {
      const layout = createWorldLayoutFromTownMap(compileFreeformTownSpec(buildGatheringSpec()));
      const nowMs = 1_760_000_000_000;
      const plazaRect = { x: 10, y: 1, width: 8, height: 6 };
      const inPlaza = (tile: TileCoord): boolean =>
        tile.x >= plazaRect.x &&
        tile.x < plazaRect.x + plazaRect.width &&
        tile.y >= plazaRect.y &&
        tile.y < plazaRect.y + plazaRect.height;

      const bots: PlaceableBot[] = [
        makeBot("bot-host", "idle"),
        makeBot("bot-guest", "idle"),
        makeBot("bot-other", "idle"),
        makeBot("bot-working-guest", "working"),
        makeBot("bot-cafe-guest", "idle", [], "cafe"),
        makeBot("bot-notebook", "idle", [], null, true),
      ];

      // Start everyone on park benches outside Sun Plaza to confirm gathering pull overrides Pass 2 stay-on-bench.
      const currentTiles = new Map<string, TileCoord>([
        ["bot-host", { x: 2, y: 2 }],
        ["bot-guest", { x: 4, y: 2 }],
      ]);

      const placed = placeBots(bots, layout, {
        currentTiles,
        nowMs,
        gatherings: [
          {
            id: "g-1",
            createdAt: nowMs - 10_000,
            expiresAt: nowMs + 60_000,
            hostBotId: "bot-host",
            regionLabel: "  sun plaza  ",
            invitedBotIds: ["bot-guest", "bot-working-guest", "bot-cafe-guest", "bot-notebook"],
          },
        ],
      });

      const hostTile = mustFind(placed, (p) => p.bot.id === "bot-host", "host").tile;
      const guestTile = mustFind(placed, (p) => p.bot.id === "bot-guest", "guest").tile;
      const otherTile = mustFind(placed, (p) => p.bot.id === "bot-other", "other").tile;
      const workingTile = mustFind(placed, (p) => p.bot.id === "bot-working-guest", "working").tile;
      const cafeTile = mustFind(placed, (p) => p.bot.id === "bot-cafe-guest", "cafe").tile;
      const notebookTile = mustFind(placed, (p) => p.bot.id === "bot-notebook", "notebook").tile;

      expect(inPlaza(hostTile)).toBe(true);
      expect(inPlaza(guestTile)).toBe(true);
      expect(tileKey(hostTile)).not.toBe(tileKey(guestTile));

      // Neither gathered bot may steal bot-sleeper's assigned bench inside Sun Plaza.
      const sleeperBench = mustFind(
        layout.stations,
        (s) => s.assignedBotId === "bot-sleeper",
        "sleeper bench",
      ).tile;
      expect(tileKey(hostTile)).not.toBe(tileKey(sleeperBench));
      expect(tileKey(guestTile)).not.toBe(tileKey(sleeperBench));

      // Non-invited idle bot, working invitee, civic-visit invitee, and rosterOnly Notebook stay out of gathering pull.
      expect(inPlaza(otherTile)).toBe(false);
      expect(inPlaza(workingTile)).toBe(false);
      expect(inPlaza(cafeTile)).toBe(false);
      expect(inPlaza(notebookTile)).toBe(false);

      // Re-running with bots already inside Sun Plaza keeps them on their exact gathering tiles (fixed point).
      const nextPlaced = placeBots(bots, layout, {
        currentTiles: new Map<string, TileCoord>([
          ["bot-host", hostTile],
          ["bot-guest", guestTile],
        ]),
        nowMs: nowMs + 5_000,
        gatherings: [
          {
            id: "g-1",
            createdAt: nowMs - 10_000,
            expiresAt: nowMs + 60_000,
            hostBotId: "bot-host",
            regionLabel: "Sun Plaza",
            invitedBotIds: ["bot-guest", "bot-working-guest", "bot-cafe-guest", "bot-notebook"],
          },
        ],
      });
      expect(mustFind(nextPlaced, (p) => p.bot.id === "bot-host", "host 2").tile).toEqual(hostTile);
      expect(mustFind(nextPlaced, (p) => p.bot.id === "bot-guest", "guest 2").tile).toEqual(
        guestTile,
      );
    });

    it("ignores expired gatherings, rosterOnly hosts, and idle bots on a civic activity", () => {
      const layout = createWorldLayoutFromTownMap(compileFreeformTownSpec(buildGatheringSpec()));
      const nowMs = 1_760_000_000_000;
      const plazaRect = { x: 10, y: 1, width: 8, height: 6 };
      const inPlaza = (tile: TileCoord): boolean =>
        tile.x >= plazaRect.x &&
        tile.x < plazaRect.x + plazaRect.width &&
        tile.y >= plazaRect.y &&
        tile.y < plazaRect.y + plazaRect.height;

      const placed = placeBots(
        [
          makeBot("bot-expired-guest", "idle"),
          makeBot("bot-notebook-host", "idle", [], null, true),
          makeBot("bot-notebook-guest", "idle"),
        ],
        layout,
        {
          nowMs,
          gatherings: [
            {
              id: "g-expired",
              createdAt: nowMs - 120_000,
              expiresAt: nowMs,
              hostBotId: "bot-expired-guest",
              regionLabel: "Sun Plaza",
              invitedBotIds: [],
            },
            {
              id: "g-roster-only-host",
              createdAt: nowMs - 10_000,
              expiresAt: nowMs + 60_000,
              hostBotId: "bot-notebook-host",
              regionLabel: "Sun Plaza",
              invitedBotIds: ["bot-notebook-guest"],
            },
          ],
        },
      );

      for (const entry of placed) {
        expect(inPlaza(entry.tile)).toBe(false);
      }
    });
  });
});
