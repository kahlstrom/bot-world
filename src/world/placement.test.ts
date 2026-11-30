import { describe, expect, it } from "vitest";
import {
  FULL_CATALOG_TOWN_MAP,
  FULL_CATALOG_WORLD_LAYOUT,
  buildFullCatalogTownSpec,
  buildFullCatalogWorldLayout,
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
import { findTileRoute, pickParkStrollTarget } from "./route.ts";
import { expandTown, placeRoom, removeRoom, validateEditedTownSpec } from "./townEdits.ts";
import {
  DEFAULT_TOWN_MAP,
  furnitureFootprintTiles,
  isCampusTile,
  isTileInRect,
  rectTiles,
  roomRectsOfType,
} from "./townMap.ts";
import { DEFAULT_TOWN_SPEC, compileTownSpec, roomRect } from "./townSpec.ts";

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

function tileIn(tile: { x: number; y: number }, list: readonly { x: number; y: number }[]): boolean {
  return list.some((t) => t.x === tile.x && t.y === tile.y);
}

function manhattan(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function mustFind<T>(items: readonly T[], predicate: (item: T) => boolean, label: string): T {
  const found = items.find(predicate);
  if (found === undefined) {
    throw new Error(`Expected to find ${label}`);
  }
  return found;
}

const TWO_HOME_LAYOUT: PlacementLayout = {
  workTiles: [{ x: 0, y: 0 }],
  loungeTiles: [{ x: 0, y: 2 }],
  homeTiles: [
    { x: 0, y: 4 },
    { x: 1, y: 4 },
  ],
};

const TINY_FULL_LAYOUT = {
  cols: 1,
  rows: 1,
  workTiles: [{ x: 0, y: 0 }],
  loungeTiles: [{ x: 0, y: 0 }],
  homeTiles: [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
  ],
};

function homesMapFrom(
  placed: readonly { readonly bot: { readonly id: string }; readonly homeTile: TileCoord | null }[],
): Map<string, TileCoord> {
  const homes = new Map<string, TileCoord>();
  for (const entry of placed) {
    if (entry.homeTile !== null) {
      homes.set(entry.bot.id, entry.homeTile);
    }
  }
  return homes;
}

describe("DEFAULT_WORLD_LAYOUT", () => {
  it("derives zones, work/lounge/home/cafe furniture slots, and walkable tiles from the 24x24 DEFAULT_TOWN_MAP", () => {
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
});

describe("placeBots", () => {
  it("places bots into work, lounge, and individual home tiles according to state", () => {
    const bots: readonly PlaceableBot[] = [
      makeBot("bot-work", "working"),
      makeBot("bot-collab", "collaborating", [{ kind: "bot", id: "bot-peer", name: "Peer" }]),
      makeBot("bot-wait", "waiting"),
      makeBot("bot-idle", "idle"),
      makeBot("bot-off-1", "off"),
      makeBot("bot-off-2", "off"),
    ];
    const assignedLayout = createWorldLayoutFromTownMap(
      compileTownSpec(withAssignedHomes(buildFullCatalogTownSpec(8), ["bot-off-1", "bot-off-2"])),
    );

    const placed = placeBots(bots, assignedLayout);
    const work = mustFind(placed, (p) => p.bot.id === "bot-work", "bot-work");
    const collab = mustFind(placed, (p) => p.bot.id === "bot-collab", "bot-collab");
    const wait = mustFind(placed, (p) => p.bot.id === "bot-wait", "bot-wait");
    const idle = mustFind(placed, (p) => p.bot.id === "bot-idle", "bot-idle");
    const off1 = mustFind(placed, (p) => p.bot.id === "bot-off-1", "bot-off-1");
    const off2 = mustFind(placed, (p) => p.bot.id === "bot-off-2", "bot-off-2");

    expect(work.zone).toBe("work");
    expect(tileIn(work.tile, assignedLayout.workTiles)).toBe(true);

    expect(collab.zone).toBe("work");
    expect(tileIn(collab.tile, assignedLayout.meetingSeats)).toBe(true);
    expect(tileIn(collab.tile, assignedLayout.deskSeats)).toBe(false);

    expect(wait.zone).toBe("lounge");
    expect(tileIn(wait.tile, assignedLayout.loungeTiles)).toBe(true);

    expect(idle.zone).toBe("lounge");
    expect(tileIn(idle.tile, assignedLayout.loungeTiles)).toBe(true);

    expect(off1.zone).toBe("homes");
    expect(off2.zone).toBe("homes");
    expect(tileIn(off1.tile, assignedLayout.homeTiles)).toBe(true);
    expect(tileIn(off2.tile, assignedLayout.homeTiles)).toBe(true);
    expect(off1.tile).not.toEqual(off2.tile);
  });

  it("keeps each bot on the same tile across polls regardless of input order", () => {
    const poll1: readonly PlaceableBot[] = [
      makeBot("bot-a", "working"),
      makeBot("bot-b", "idle"),
      makeBot("bot-c", "waiting"),
      makeBot("bot-d", "off"),
      makeBot("bot-e", "off"),
    ];
    const poll2: readonly PlaceableBot[] = [
      makeBot("bot-e", "off"),
      makeBot("bot-c", "waiting"),
      makeBot("bot-a", "working"),
      makeBot("bot-d", "off"),
      makeBot("bot-b", "idle"),
    ];

    const placed1 = placeBots(poll1, DEFAULT_WORLD_LAYOUT);
    const placed2 = placeBots(poll2, DEFAULT_WORLD_LAYOUT);

    expect(placed2).toEqual(placed1);
  });

  it("keeps a bot's home tile stable even when another bot toggles between off and working", () => {
    const tinyHomesLayout: PlacementLayout = {
      workTiles: [{ x: 0, y: 0 }, { x: 1, y: 0 }],
      loungeTiles: [{ x: 0, y: 2 }],
      homeTiles: [{ x: 0, y: 4 }, { x: 1, y: 4 }],
      assignedHomeByBotId: new Map<string, TileCoord>([
        ["bot-1", { x: 0, y: 4 }],
        ["bot-2", { x: 1, y: 4 }],
      ]),
    };

    const poll1 = placeBots(
      [makeBot("bot-1", "working"), makeBot("bot-2", "off")],
      tinyHomesLayout,
    );
    const poll2 = placeBots(
      [makeBot("bot-1", "off"), makeBot("bot-2", "off")],
      tinyHomesLayout,
    );

    const bot2Tile1 = poll1.find((p) => p.bot.id === "bot-2")?.tile;
    const bot2Tile2 = poll2.find((p) => p.bot.id === "bot-2")?.tile;
    expect(bot2Tile1).toEqual({ x: 1, y: 4 });
    expect(bot2Tile2).toEqual(bot2Tile1);
  });

  it("places collaborating peers on adjacent tiles in the work zone", () => {
    const bots: readonly PlaceableBot[] = [
      makeBot("bot-alpha", "collaborating", [
        { kind: "bot", id: "bot-beta", name: "Beta" },
      ]),
      makeBot("bot-beta", "collaborating", [
        { kind: "bot", id: "bot-alpha", name: "Alpha" },
      ]),
      makeBot("bot-solo", "working"),
    ];

    const placed = placeBots(bots, DEFAULT_WORLD_LAYOUT);
    const alpha = mustFind(placed, (p) => p.bot.id === "bot-alpha", "bot-alpha");
    const beta = mustFind(placed, (p) => p.bot.id === "bot-beta", "bot-beta");
    const solo = mustFind(placed, (p) => p.bot.id === "bot-solo", "bot-solo");

    expect(alpha.zone).toBe("work");
    expect(beta.zone).toBe("work");
    expect(manhattan(alpha.tile, beta.tile)).toBe(1);
    expect(solo.tile).not.toEqual(alpha.tile);
    expect(solo.tile).not.toEqual(beta.tile);
  });

  it("places a three-bot collaboration chain together at the meeting table on the default map, and contiguously on a custom block layout", () => {
    const bots: readonly PlaceableBot[] = [
      makeBot("bot-1", "collaborating", [{ kind: "bot", id: "bot-2", name: "Two" }]),
      makeBot("bot-2", "collaborating", [
        { kind: "bot", id: "bot-1", name: "One" },
        { kind: "bot", id: "bot-3", name: "Three" },
      ]),
      makeBot("bot-3", "collaborating", [{ kind: "bot", id: "bot-2", name: "Two" }]),
    ];

    const first = placeBots(bots, FULL_CATALOG_WORLD_LAYOUT);
    const second = placeBots([...bots].reverse(), FULL_CATALOG_WORLD_LAYOUT);

    expect(second).toEqual(first);

    const t1 = mustFind(first, (p) => p.bot.id === "bot-1", "bot-1").tile;
    const t2 = mustFind(first, (p) => p.bot.id === "bot-2", "bot-2").tile;
    const t3 = mustFind(first, (p) => p.bot.id === "bot-3", "bot-3").tile;

    expect(tileIn(t1, FULL_CATALOG_WORLD_LAYOUT.meetingSeats)).toBe(true);
    expect(tileIn(t2, FULL_CATALOG_WORLD_LAYOUT.meetingSeats)).toBe(true);
    expect(tileIn(t3, FULL_CATALOG_WORLD_LAYOUT.meetingSeats)).toBe(true);
    expect(new Set([tileKey(t1), tileKey(t2), tileKey(t3)]).size).toBe(3);

    // On a contiguous work block without meeting seats, a 3-bot chain stays orthogonally contiguous.
    const blockWorkLayout: PlacementLayout = {
      workTiles: [
        { x: 1, y: 1 },
        { x: 2, y: 1 },
        { x: 3, y: 1 },
        { x: 1, y: 2 },
        { x: 2, y: 2 },
        { x: 3, y: 2 },
      ],
      loungeTiles: [{ x: 0, y: 4 }],
      homeTiles: [
        { x: 0, y: 6 },
        { x: 1, y: 6 },
        { x: 2, y: 6 },
      ],
    };
    const blockFirst = placeBots(bots, blockWorkLayout);
    const blockSecond = placeBots([...bots].reverse(), blockWorkLayout);
    expect(blockSecond).toEqual(blockFirst);
    const bt1 = mustFind(blockFirst, (p) => p.bot.id === "bot-1", "bot-1").tile;
    const bt2 = mustFind(blockFirst, (p) => p.bot.id === "bot-2", "bot-2").tile;
    const bt3 = mustFind(blockFirst, (p) => p.bot.id === "bot-3", "bot-3").tile;
    expect(manhattan(bt1, bt2)).toBe(1);
    expect(manhattan(bt2, bt3)).toBe(1);
    expect(bt1).not.toEqual(bt3);
  });

  it("places solo working bots on desk seats by id hash and all collaborating bots in the Meeting Room (table seats first, then standing tiles, never on desks)", () => {
    // Solo working bot hashes straight into deskSeats (not meetingSeats).
    const [soloPlaced] = placeBots([makeBot("solo-worker", "working")], FULL_CATALOG_WORLD_LAYOUT);
    const expectedDesk =
      FULL_CATALOG_WORLD_LAYOUT.deskSeats[fnv1a32("solo-worker") % FULL_CATALOG_WORLD_LAYOUT.deskSeats.length];
    expect(soloPlaced?.tile).toEqual(expectedDesk);
    expect(tileIn(soloPlaced?.tile ?? { x: -1, y: -1 }, FULL_CATALOG_WORLD_LAYOUT.deskSeats)).toBe(true);

    // 3-bot group + 2-bot group: all 5 collaborating bots go into the Meeting Room (4 table seats
    // first, then a free standing tile inside the room next to its peer); none sit at a desk.
    const mixedGroups: readonly PlaceableBot[] = [
      makeBot("g1-a", "collaborating", [{ kind: "bot", id: "g1-b", name: "G1B" }]),
      makeBot("g1-b", "collaborating", [
        { kind: "bot", id: "g1-a", name: "G1A" },
        { kind: "bot", id: "g1-c", name: "G1C" },
      ]),
      makeBot("g1-c", "collaborating", [{ kind: "bot", id: "g1-b", name: "G1B" }]),
      makeBot("g2-a", "collaborating", [{ kind: "bot", id: "g2-b", name: "G2B" }]),
      makeBot("g2-b", "collaborating", [{ kind: "bot", id: "g2-a", name: "G2A" }]),
      makeBot("solo-1", "working"),
    ];
    const placedMixed = placeBots(mixedGroups, FULL_CATALOG_WORLD_LAYOUT);
    expect(placeBots([...mixedGroups].reverse(), FULL_CATALOG_WORLD_LAYOUT)).toEqual(placedMixed);
    for (const id of ["g1-a", "g1-b", "g1-c"]) {
      const entry = mustFind(placedMixed, (p) => p.bot.id === id, id);
      expect(tileIn(entry.tile, FULL_CATALOG_WORLD_LAYOUT.meetingSeats)).toBe(true);
    }
    const fullCatalogMeetingRects = roomRectsOfType(FULL_CATALOG_TOWN_MAP, "meeting-room");
    expect(fullCatalogMeetingRects).toHaveLength(1);
    const g2a = mustFind(placedMixed, (p) => p.bot.id === "g2-a", "g2-a");
    const g2b = mustFind(placedMixed, (p) => p.bot.id === "g2-b", "g2-b");
    expect(tileIn(g2a.tile, FULL_CATALOG_WORLD_LAYOUT.meetingSeats)).toBe(true);
    expect(fullCatalogMeetingRects.some((rect) => isTileInRect(g2b.tile, rect))).toBe(true);
    expect(tileIn(g2a.tile, FULL_CATALOG_WORLD_LAYOUT.deskSeats)).toBe(false);
    expect(tileIn(g2b.tile, FULL_CATALOG_WORLD_LAYOUT.deskSeats)).toBe(false);
    expect(manhattan(g2a.tile, g2b.tile)).toBe(1);

    const solo1 = mustFind(placedMixed, (p) => p.bot.id === "solo-1", "solo-1");
    expect(tileIn(solo1.tile, FULL_CATALOG_WORLD_LAYOUT.deskSeats)).toBe(true);
    expect(new Set(placedMixed.map((p) => tileKey(p.tile))).size).toBe(mixedGroups.length);

    // A 5-bot collaborating group fills all 4 table seats and places the 5th on a free standing
    // tile inside the Meeting Room next to its peer — never at a desk.
    const fiveGroup: readonly PlaceableBot[] = [
      makeBot("big-1", "collaborating", [{ kind: "bot", id: "big-2", name: "2" }]),
      makeBot("big-2", "collaborating", [
        { kind: "bot", id: "big-1", name: "1" },
        { kind: "bot", id: "big-3", name: "3" },
      ]),
      makeBot("big-3", "collaborating", [
        { kind: "bot", id: "big-2", name: "2" },
        { kind: "bot", id: "big-4", name: "4" },
      ]),
      makeBot("big-4", "collaborating", [
        { kind: "bot", id: "big-3", name: "3" },
        { kind: "bot", id: "big-5", name: "5" },
      ]),
      makeBot("big-5", "collaborating", [{ kind: "bot", id: "big-4", name: "4" }]),
    ];
    const placedFive = placeBots(fiveGroup, FULL_CATALOG_WORLD_LAYOUT);
    expect(placeBots([...fiveGroup].reverse(), FULL_CATALOG_WORLD_LAYOUT)).toEqual(placedFive);
    expect(new Set(placedFive.map((p) => tileKey(p.tile))).size).toBe(5);
    const fiveOnSeats = placedFive.filter((entry) =>
      tileIn(entry.tile, FULL_CATALOG_WORLD_LAYOUT.meetingSeats),
    );
    expect(fiveOnSeats).toHaveLength(4);
    for (const entry of placedFive) {
      expect(fullCatalogMeetingRects.some((rect) => isTileInRect(entry.tile, rect))).toBe(true);
      expect(tileIn(entry.tile, FULL_CATALOG_WORLD_LAYOUT.deskSeats)).toBe(false);
    }
    const big4 = mustFind(placedFive, (p) => p.bot.id === "big-4", "big-4");
    const big5 = mustFind(placedFive, (p) => p.bot.id === "big-5", "big-5");
    expect(manhattan(big4.tile, big5.tile)).toBe(1);

    // <= 12 solo working bots always use the 12 main-office desk seats without spilling into meeting seats.
    const twelveWorkers: PlaceableBot[] = [];
    for (let i = 0; i < 12; i += 1) {
      twelveWorkers.push(makeBot(`worker-${String(i).padStart(2, "0")}`, "working"));
    }
    const placedTwelve = placeBots(twelveWorkers, FULL_CATALOG_WORLD_LAYOUT);
    expect(new Set(placedTwelve.map((p) => tileKey(p.tile))).size).toBe(12);
    expect(
      placedTwelve.filter((p) => tileIn(p.tile, FULL_CATALOG_WORLD_LAYOUT.deskSeats)),
    ).toHaveLength(12);
    expect(
      placedTwelve.filter((p) => tileIn(p.tile, FULL_CATALOG_WORLD_LAYOUT.meetingSeats)),
    ).toHaveLength(0);

    // 13 solo working bots fill all 12 desk seats and overflow 1 into a meeting seat (stable by id).
    const thirteenWorkers: PlaceableBot[] = [
      ...twelveWorkers,
      makeBot("worker-12", "working"),
    ];
    const placedThirteen = placeBots(thirteenWorkers, FULL_CATALOG_WORLD_LAYOUT);
    expect(new Set(placedThirteen.map((p) => tileKey(p.tile))).size).toBe(13);
    const onMainDesks = placedThirteen.filter((p) => tileIn(p.tile, FULL_CATALOG_WORLD_LAYOUT.deskSeats));
    const onMeeting = placedThirteen.filter((p) =>
      tileIn(p.tile, FULL_CATALOG_WORLD_LAYOUT.meetingSeats),
    );
    expect(onMainDesks).toHaveLength(12);
    expect(onMeeting).toHaveLength(1);
    // Input order does not change who overflows or which meeting seat they take.
    expect(placeBots([...thirteenWorkers].reverse(), FULL_CATALOG_WORLD_LAYOUT)).toEqual(placedThirteen);
    expect(onMeeting[0]?.bot.id).toBe("worker-12");

    // 16 solo working bots on FULL_CATALOG_WORLD_LAYOUT fill all 12 desks + all 4 meeting seats without stacking or throwing.
    const sixteenWorkers: PlaceableBot[] = [
      ...thirteenWorkers,
      makeBot("worker-13", "working"),
      makeBot("worker-14", "working"),
      makeBot("worker-15", "working"),
    ];
    const placedSixteen = placeBots(sixteenWorkers, FULL_CATALOG_WORLD_LAYOUT);
    expect(new Set(placedSixteen.map((p) => tileKey(p.tile))).size).toBe(16);
    expect(
      placedSixteen.filter((p) => tileIn(p.tile, FULL_CATALOG_WORLD_LAYOUT.deskSeats)),
    ).toHaveLength(12);
    expect(
      placedSixteen.filter((p) => tileIn(p.tile, FULL_CATALOG_WORLD_LAYOUT.meetingSeats)),
    ).toHaveLength(4);

    // 19 solo working bots on a 19-home layout fill all 12 desks, all 4 meeting seats, and overflow 3 to nearby walkable non-home tiles.
    const nineteenWorkers: PlaceableBot[] = [
      ...sixteenWorkers,
      makeBot("worker-16", "working"),
      makeBot("worker-17", "working"),
      makeBot("worker-18", "working"),
    ];
    const nineteenHomeLayout = createWorldLayoutFromTownMap(
      compileTownSpec(
        withAssignedHomes(
          buildFullCatalogTownSpec(19),
          nineteenWorkers.map((bot) => bot.id),
        ),
      ),
    );
    const placedNineteen = placeBots(nineteenWorkers, nineteenHomeLayout);
    expect(new Set(placedNineteen.map((p) => tileKey(p.tile))).size).toBe(19);
    expect(placeBots([...nineteenWorkers].reverse(), nineteenHomeLayout)).toEqual(placedNineteen);
    expect(
      placedNineteen.filter((p) => tileIn(p.tile, nineteenHomeLayout.deskSeats)),
    ).toHaveLength(12);
    expect(
      placedNineteen.filter((p) => tileIn(p.tile, nineteenHomeLayout.meetingSeats)),
    ).toHaveLength(4);
    const overflowWorkers = placedNineteen.filter(
      (p) => !tileIn(p.tile, nineteenHomeLayout.workTiles),
    );
    expect(overflowWorkers).toHaveLength(3);
    const reservedHomeKeys = new Set(
      placedNineteen.flatMap((p) => (p.homeTile !== null ? [tileKey(p.homeTile)] : [])),
    );
    expect(reservedHomeKeys.size).toBe(19);
    for (const worker of overflowWorkers) {
      expect(nineteenHomeLayout.walkableTiles.has(tileKey(worker.tile))).toBe(true);
      expect(reservedHomeKeys.has(tileKey(worker.tile))).toBe(false);
    }
  });

  it("sorts placed bots back-to-front by depth = x + y", () => {
    const bots: readonly PlaceableBot[] = [
      makeBot("bot-1", "working"),
      makeBot("bot-2", "idle"),
      makeBot("bot-3", "waiting"),
      makeBot("bot-4", "off"),
      makeBot("bot-5", "collaborating"),
    ];

    const placed = placeBots(bots, DEFAULT_WORLD_LAYOUT);
    let previousDepth = Number.NEGATIVE_INFINITY;
    for (const current of placed) {
      expect(current.depth).toBe(current.tile.x + current.tile.y);
      expect(current.depth).toBeGreaterThanOrEqual(previousDepth);
      previousDepth = current.depth;
    }
  });

  it("adds a marker when a bot joins the roster and removes it when a bot leaves", () => {
    const poll1 = placeBots(
      [makeBot("bot-a", "working"), makeBot("bot-b", "idle")],
      DEFAULT_WORLD_LAYOUT,
    );
    expect(poll1.map((p) => p.bot.id).sort()).toEqual(["bot-a", "bot-b"]);

    const poll2 = placeBots(
      [makeBot("bot-a", "working"), makeBot("bot-b", "idle"), makeBot("bot-c", "waiting")],
      DEFAULT_WORLD_LAYOUT,
    );
    expect(poll2.map((p) => p.bot.id).sort()).toEqual(["bot-a", "bot-b", "bot-c"]);
    expect(mustFind(poll2, (p) => p.bot.id === "bot-c", "bot-c").zone).toBe("lounge");

    const poll3 = placeBots(
      [makeBot("bot-b", "idle"), makeBot("bot-c", "waiting")],
      DEFAULT_WORLD_LAYOUT,
    );
    expect(poll3.map((p) => p.bot.id).sort()).toEqual(["bot-b", "bot-c"]);
    expect(poll3.some((p) => p.bot.id === "bot-a")).toBe(false);
  });

  it("falls back to assignStableSlot when a collaborating group cannot fit contiguously, and throws on empty zone tiles", () => {
    const disconnectedWorkLayout: PlacementLayout = {
      workTiles: [
        { x: 0, y: 0 },
        { x: 5, y: 5 },
      ],
      loungeTiles: [{ x: 0, y: 2 }],
      homeTiles: [
        { x: 0, y: 4 },
        { x: 1, y: 4 },
      ],
    };

    const placed = placeBots(
      [
        makeBot("bot-a", "collaborating", [{ kind: "bot", id: "bot-b", name: "Beta" }]),
        makeBot("bot-b", "collaborating", [{ kind: "bot", id: "bot-a", name: "Alpha" }]),
      ],
      disconnectedWorkLayout,
    );
    expect(placed).toHaveLength(2);
    expect(placed[0]?.tile).not.toEqual(placed[1]?.tile);
    for (const p of placed) {
      expect(tileIn(p.tile, disconnectedWorkLayout.workTiles)).toBe(true);
    }

    const emptyWorkLayout: PlacementLayout = {
      workTiles: [],
      loungeTiles: [{ x: 0, y: 2 }],
      homeTiles: [{ x: 0, y: 4 }],
    };
    const [fallbackWorker] = placeBots([makeBot("bot-a", "working")], emptyWorkLayout);
    expect(fallbackWorker?.zone).toBe("lounge");
    expect(fallbackWorker?.tile).toEqual({ x: 0, y: 2 });
  });

  it("assigns idle and waiting bots to lounge spots first (stable by id) and overflows to other lounge tiles", () => {
    const spotCount = DEFAULT_WORLD_LAYOUT.loungeSpots.length;
    const spotKeys = new Set(DEFAULT_WORLD_LAYOUT.loungeSpots.map(tileKey));

    const fillingSpots: PlaceableBot[] = [];
    for (let i = 0; i < spotCount; i += 1) {
      fillingSpots.push(
        makeBot(`lounge-${String(i).padStart(2, "0")}`, i % 2 === 0 ? "idle" : "waiting"),
      );
    }

    const placedSpots = placeBots(fillingSpots, DEFAULT_WORLD_LAYOUT);
    const placedSpotsReversed = placeBots([...fillingSpots].reverse(), DEFAULT_WORLD_LAYOUT);
    expect(placedSpotsReversed).toEqual(placedSpots);

    const usedSpotKeys = new Set(placedSpots.map((entry) => tileKey(entry.tile)));
    expect(usedSpotKeys.size).toBe(spotCount);
    for (const entry of placedSpots) {
      expect(entry.zone).toBe("lounge");
      expect(spotKeys.has(tileKey(entry.tile))).toBe(true);
    }

    // Adding 4 more idle/waiting bots fills all lounge spots first and overflows into remaining lounge tiles.
    const withOverflow: PlaceableBot[] = [
      ...fillingSpots,
      makeBot("lounge-overflow-1", "idle"),
      makeBot("lounge-overflow-2", "waiting"),
      makeBot("lounge-overflow-3", "idle"),
      makeBot("lounge-overflow-4", "waiting"),
    ];
    const placedOverflow = placeBots(withOverflow, DEFAULT_WORLD_LAYOUT);
    expect(placeBots([...withOverflow].reverse(), DEFAULT_WORLD_LAYOUT)).toEqual(placedOverflow);

    const tilesUsed = new Set(placedOverflow.map((entry) => tileKey(entry.tile)));
    expect(tilesUsed.size).toBe(withOverflow.length);

    let onSpotCount = 0;
    let onOverflowCount = 0;
    for (const entry of placedOverflow) {
      expect(tileIn(entry.tile, DEFAULT_WORLD_LAYOUT.loungeTiles)).toBe(true);
      if (spotKeys.has(tileKey(entry.tile))) {
        onSpotCount += 1;
      } else {
        onOverflowCount += 1;
      }
    }
    expect(onSpotCount).toBe(spotCount);
    expect(onOverflowCount).toBe(4);
  });

  it("assigns unique walkable in-grid tiles without throwing or using home plots when idle bots exceed lounge tiles", () => {
    // Bounded layout with non-walkable furniture tiles adjacent to the lounge so overflow must
    // skip blocked tiles, stay on nearest walkable ground tiles, and never touch home plots.
    const blockedKeys = new Set<string>(["1,3", "2,3", "0,4"]);
    const boundedWalkable = new Set<string>();
    for (let y = 0; y < 7; y += 1) {
      for (let x = 0; x < 7; x += 1) {
        const key = tileKey({ x, y });
        if (!blockedKeys.has(key)) {
          boundedWalkable.add(key);
        }
      }
    }
    const sharedLoungeTiles: readonly TileCoord[] = [
      { x: 1, y: 4 },
      { x: 2, y: 4 },
    ];
    const sharedLoungeSpots: readonly TileCoord[] = [{ x: 1, y: 4 }];
    const baseHomeRow = rectTiles({ x: 0, y: 6, width: 7, height: 1 });
    const boundedLayout = {
      cols: 7,
      rows: 7,
      workTiles: rectTiles({ x: 1, y: 1, width: 2, height: 1 }),
      loungeTiles: sharedLoungeTiles,
      loungeSpots: sharedLoungeSpots,
      homeTiles: [...baseHomeRow, { x: 5, y: 5 }],
      assignedHomeByBotId: new Map<string, TileCoord>([
        ["off-01", { x: 0, y: 6 }],
        ["work-01", { x: 1, y: 6 }],
      ]),
      walkableTiles: boundedWalkable,
    };

    const bots: PlaceableBot[] = [
      makeBot("work-01", "working"),
      makeBot("off-01", "off"),
      makeBot("idle-01", "idle"),
      makeBot("idle-02", "waiting"),
      makeBot("idle-03", "idle"),
      makeBot("idle-04", "waiting"),
      makeBot("idle-05", "idle"),
      makeBot("idle-06", "waiting"),
    ];

    const placed = placeBots(bots, boundedLayout);
    expect(placed).toHaveLength(bots.length);
    expect(placeBots([...bots].reverse(), boundedLayout)).toEqual(placed);

    const reservedHomeKeys = new Set(
      placed.flatMap((entry) => (entry.homeTile !== null ? [tileKey(entry.homeTile)] : [])),
    );
    const assignedKeys = new Set<string>();
    for (const entry of placed) {
      expect(entry.tile.x).toBeGreaterThanOrEqual(0);
      expect(entry.tile.x).toBeLessThan(boundedLayout.cols);
      expect(entry.tile.y).toBeGreaterThanOrEqual(0);
      expect(entry.tile.y).toBeLessThan(boundedLayout.rows);
      const key = tileKey(entry.tile);
      expect(boundedWalkable.has(key)).toBe(true);
      expect(blockedKeys.has(key)).toBe(false);
      expect(assignedKeys.has(key)).toBe(false);
      assignedKeys.add(key);
      if (entry.zone === "lounge") {
        expect(tileIn(entry.tile, boundedLayout.homeTiles)).toBe(false);
        expect(reservedHomeKeys.has(key)).toBe(false);
      }
    }
    expect(assignedKeys.size).toBe(bots.length);
    const boundedOverflowed = placed.filter(
      (entry) => entry.zone === "lounge" && !tileIn(entry.tile, boundedLayout.loungeTiles),
    );
    expect(boundedOverflowed).toHaveLength(4);
    const overflowDistances = boundedOverflowed
      .map((entry) =>
        Math.min(
          ...boundedLayout.loungeTiles.map((loungeTile) => manhattan(entry.tile, loungeTile)),
        ),
      )
      .sort((a, b) => a - b);
    // Only 3 distance-1 neighbors are walkable (the other 3 are blocked), so 3 land at distance 1
    // and the 4th skips the blocked tiles to land at distance 2.
    expect(overflowDistances).toEqual([1, 1, 1, 2]);
    for (const entry of boundedOverflowed) {
      expect(tileIn(entry.tile, boundedLayout.workTiles)).toBe(false);
      expect(tileIn(entry.tile, boundedLayout.homeTiles)).toBe(false);
    }

    // Without grid bounds (no ground tiles), lounge overflow falls back to unoccupied work-zone edge tiles.
    const tightLayout: PlacementLayout = {
      workTiles: rectTiles({ x: 1, y: 1, width: 2, height: 2 }),
      loungeTiles: sharedLoungeTiles,
      loungeSpots: sharedLoungeSpots,
      homeTiles: baseHomeRow,
      assignedHomeByBotId: new Map<string, TileCoord>([
        ["o-1", { x: 0, y: 6 }],
        ["w-1", { x: 1, y: 6 }],
      ]),
    };

    const tightBots: readonly PlaceableBot[] = [
      makeBot("w-1", "working"),
      makeBot("o-1", "off"),
      makeBot("i-1", "idle"),
      makeBot("i-2", "idle"),
      makeBot("i-3", "waiting"),
      makeBot("i-4", "idle"),
      makeBot("i-5", "idle"),
    ];
    const tightPlaced = placeBots(tightBots, tightLayout);
    expect(tightPlaced).toHaveLength(tightBots.length);

    const tightKeys = new Set(tightPlaced.map((entry) => tileKey(entry.tile)));
    expect(tightKeys.size).toBe(tightBots.length);

    const overflowedIdle = tightPlaced.filter(
      (entry) => entry.zone === "lounge" && !tileIn(entry.tile, tightLayout.loungeTiles),
    );
    expect(overflowedIdle).toHaveLength(3);
    for (const entry of overflowedIdle) {
      expect(tileIn(entry.tile, tightLayout.workTiles)).toBe(true);
      expect(tileIn(entry.tile, tightLayout.homeTiles)).toBe(false);
    }
  });

  it("never stacks when work bots overflow workTiles and skips non-walkable tiles, throwing loudly when no walkable tile remains", () => {
    const blocked = new Set<string>(["1,0"]);
    const walkable = new Set<string>(["0,0", "0,1", "1,1", "0,2", "1,2"]);
    const workOverflowLayout = {
      cols: 2,
      rows: 3,
      workTiles: [{ x: 0, y: 0 }],
      loungeTiles: [{ x: 1, y: 1 }],
      homeTiles: [
        { x: 0, y: 2 },
        { x: 1, y: 2 },
      ],
      walkableTiles: walkable,
    };

    const placed = placeBots(
      [makeBot("w-1", "working"), makeBot("w-2", "working")],
      workOverflowLayout,
    );
    expect(placed).toHaveLength(2);
    expect(new Set(placed.map((p) => tileKey(p.tile))).size).toBe(2);
    for (const entry of placed) {
      const key = tileKey(entry.tile);
      expect(walkable.has(key)).toBe(true);
      expect(blocked.has(key)).toBe(false);
    }

    const tinyFullWorkLayout = {
      ...TINY_FULL_LAYOUT,
      cols: 2,
      walkableTiles: new Set<string>(["0,0"]),
    };
    expect(() =>
      placeBots([makeBot("w-1", "working"), makeBot("w-2", "working")], tinyFullWorkLayout),
    ).toThrow(/Not enough distinct walkable tiles for work overflow/);
  });

  it("overflows from lounge to ground to work-zone edge before ever considering home tiles, even when homes are closer", () => {
    const tightGridLayout = {
      cols: 3,
      rows: 2,
      workTiles: [
        { x: 2, y: 0 },
        { x: 2, y: 1 },
      ],
      loungeTiles: [{ x: 0, y: 0 }],
      homeTiles: [
        { x: 1, y: 0 },
        { x: 0, y: 1 },
        { x: 1, y: 1 },
      ],
    };

    // 2 idle bots on a groundless 3x2 grid: 1 home tile is unreserved and distance 1 from lounge,
    // yet overflow must still take the unoccupied work-zone edge (distance 2) instead of a home tile.
    const placed = placeBots(
      [makeBot("idle-a", "idle"), makeBot("idle-b", "waiting")],
      tightGridLayout,
    );
    const overflow = placed.filter(
      (entry) => !tileIn(entry.tile, tightGridLayout.loungeTiles),
    );
    expect(overflow).toHaveLength(1);
    const overflowEntry = overflow[0];
    if (overflowEntry === undefined) {
      throw new Error("Expected one overflowed lounge bot");
    }
    expect(overflowEntry.tile).toEqual({ x: 2, y: 0 });
    expect(tileIn(overflowEntry.tile, tightGridLayout.homeTiles)).toBe(false);
  });

  it("reserves assigned home plots of non-standing bots and clamps last-resort overflow to the grid without stacking or throwing", () => {
    // 4x2 grid with no ground tiles: 1 lounge, 1 work, 6 home tiles.
    // 3 idle bots reserve 3 assigned home plots even though none of them are standing on their homes.
    // After lounge (1) and work (1) fill, the 3rd idle bot uses a last-resort in-grid free tile
    // that is NOT any bot's reserved assigned home plot and stays clamped inside 4x2.
    const layoutWithColsRows = {
      cols: 4,
      rows: 2,
      workTiles: [{ x: 0, y: 0 }],
      loungeTiles: [{ x: 1, y: 0 }],
      homeTiles: [
        { x: 2, y: 0 },
        { x: 3, y: 0 },
        { x: 0, y: 1 },
        { x: 1, y: 1 },
        { x: 2, y: 1 },
        { x: 3, y: 1 },
      ],
      assignedHomeByBotId: new Map<string, TileCoord>([
        ["bot-a", { x: 2, y: 0 }],
        ["bot-b", { x: 3, y: 0 }],
        ["bot-c", { x: 0, y: 1 }],
      ]),
    };

    const bots: readonly PlaceableBot[] = [
      makeBot("bot-a", "idle"),
      makeBot("bot-b", "waiting"),
      makeBot("bot-c", "idle"),
    ];
    const placed = placeBots(bots, layoutWithColsRows);
    expect(placed).toHaveLength(3);

    const reservedHomes = new Set(
      placed.flatMap((entry) => (entry.homeTile !== null ? [tileKey(entry.homeTile)] : [])),
    );
    expect(reservedHomes.size).toBe(3);

    const standingKeys = new Set<string>();
    for (const entry of placed) {
      expect(entry.tile.x).toBeGreaterThanOrEqual(0);
      expect(entry.tile.x).toBeLessThan(layoutWithColsRows.cols);
      expect(entry.tile.y).toBeGreaterThanOrEqual(0);
      expect(entry.tile.y).toBeLessThan(layoutWithColsRows.rows);
      const key = tileKey(entry.tile);
      expect(standingKeys.has(key)).toBe(false);
      standingKeys.add(key);
      expect(reservedHomes.has(key)).toBe(false);
    }

    // Also verify a bounding-grid layout without cols/rows clamps last resort inside its grid
    // and never lands on a working or idle bot's reserved assigned home plot.
    const unboundedLayout: PlacementLayout = {
      workTiles: [{ x: 1, y: 1 }],
      loungeTiles: [{ x: 1, y: 3 }],
      homeTiles: [
        { x: 0, y: 4 },
        { x: 1, y: 4 },
        { x: 2, y: 4 },
      ],
      assignedHomeByBotId: new Map<string, TileCoord>([
        ["w-1", { x: 0, y: 4 }],
        ["i-1", { x: 1, y: 4 }],
        ["i-2", { x: 2, y: 4 }],
      ]),
    };
    const unboundedPlaced = placeBots(
      [
        makeBot("w-1", "working"),
        makeBot("i-1", "idle"),
        makeBot("i-2", "waiting"),
      ],
      unboundedLayout,
    );
    expect(unboundedPlaced).toHaveLength(3);
    const unboundedHomes = new Set(
      unboundedPlaced.flatMap((entry) =>
        entry.homeTile !== null ? [tileKey(entry.homeTile)] : [],
      ),
    );
    const unboundedStanding = new Set<string>();
    for (const entry of unboundedPlaced) {
      expect(entry.tile.x).toBeGreaterThanOrEqual(0);
      expect(entry.tile.x).toBeLessThanOrEqual(2);
      expect(entry.tile.y).toBeGreaterThanOrEqual(0);
      expect(entry.tile.y).toBeLessThanOrEqual(4);
      const key = tileKey(entry.tile);
      expect(unboundedStanding.has(key)).toBe(false);
      unboundedStanding.add(key);
      expect(unboundedHomes.has(key)).toBe(false);
    }

    // Even when every non-reserved-home tile in the grid is full, placement stays in-grid,
    // never stacks, and never throws.
    const saturatedLayout = {
      cols: 2,
      rows: 3,
      workTiles: [{ x: 0, y: 0 }],
      loungeTiles: [{ x: 1, y: 0 }],
      homeTiles: [
        { x: 0, y: 1 },
        { x: 1, y: 1 },
        { x: 0, y: 2 },
        { x: 1, y: 2 },
      ],
      assignedHomeByBotId: new Map<string, TileCoord>([
        ["s-1", { x: 0, y: 1 }],
        ["s-2", { x: 1, y: 1 }],
        ["s-3", { x: 0, y: 2 }],
        ["s-4", { x: 1, y: 2 }],
      ]),
    };
    const saturatedPlaced = placeBots(
      [
        makeBot("s-1", "idle"),
        makeBot("s-2", "idle"),
        makeBot("s-3", "waiting"),
        makeBot("s-4", "idle"),
      ],
      saturatedLayout,
    );
    expect(saturatedPlaced).toHaveLength(4);
    const saturatedKeys = new Set<string>();
    for (const entry of saturatedPlaced) {
      expect(entry.tile.x).toBeGreaterThanOrEqual(0);
      expect(entry.tile.x).toBeLessThan(saturatedLayout.cols);
      expect(entry.tile.y).toBeGreaterThanOrEqual(0);
      expect(entry.tile.y).toBeLessThan(saturatedLayout.rows);
      const key = tileKey(entry.tile);
      expect(saturatedKeys.has(key)).toBe(false);
      saturatedKeys.add(key);
    }
  });

  it("keeps unassigned default homes unoccupied and places explicitly assigned bots at their own bedside", () => {
    const synthUuid = "00000000-0000-4000-8000-000000000002";
    const [unassignedBot] = placeBots([makeBot(synthUuid, "off")], DEFAULT_WORLD_LAYOUT);
    expect(unassignedBot?.homeTile).toBeNull();
    expect(unassignedBot?.zone).toBe("lounge");
    expect(tileIn(unassignedBot?.tile ?? { x: -1, y: -1 }, DEFAULT_WORLD_LAYOUT.loungeTiles)).toBe(
      true,
    );

    const assignedLayout = createWorldLayoutFromTownMap(
      compileTownSpec(withAssignedHomes(DEFAULT_TOWN_SPEC(), [synthUuid])),
    );
    const [assignedBot] = placeBots([makeBot(synthUuid, "off")], assignedLayout);
    expect(assignedBot?.zone).toBe("homes");
    expect(assignedBot?.homeTile).toEqual(assignedLayout.homeTiles[0]);
    expect(assignedBot?.tile).toEqual(assignedLayout.homeTiles[0]);

    // Plain PlacementLayout without assignedHomeByBotId also keeps unassigned off bots in the lounge.
    const [plainUuid] = placeBots([makeBot(synthUuid, "off")], TWO_HOME_LAYOUT);
    expect(plainUuid?.homeTile).toBeNull();
    expect(plainUuid?.zone).toBe("lounge");
    expect(plainUuid?.tile).toEqual(TWO_HOME_LAYOUT.loungeTiles[0]);
  });

  it("throws when a tiny completely full layout has no distinct in-grid tile for lounge overflow", () => {
    const fullAssignedLayout: PlacementLayout = {
      ...TINY_FULL_LAYOUT,
      assignedHomeByBotId: new Map<string, TileCoord>([
        ["idle-1", { x: 0, y: 0 }],
        ["work-1", { x: 1, y: 0 }],
      ]),
    };

    expect(() =>
      placeBots([makeBot("work-1", "working"), makeBot("idle-1", "idle")], fullAssignedLayout),
    ).toThrow("Not enough distinct in-grid tiles for lounge overflow");
  });

  it("falls back to walkable tiles when lounge has no tiles or spots, and fails loudly when zero walkable tiles exist", () => {
    const emptyLoungeLayout: PlacementLayout = {
      workTiles: [{ x: 0, y: 0 }],
      loungeTiles: [],
      homeTiles: [{ x: 0, y: 1 }],
    };
    const [placedIdle] = placeBots([makeBot("idle-1", "idle")], emptyLoungeLayout);
    expect(placedIdle?.zone).toBe("lounge");
    expect(placedIdle?.tile).toEqual({ x: 0, y: 0 });

    const unwalkableLayout: PlacementLayout = {
      workTiles: [],
      loungeTiles: [],
      homeTiles: [],
      walkableTiles: new Set<string>(),
    };
    expect(() => placeBots([makeBot("idle-1", "idle")], unwalkableLayout)).toThrow(
      /No walkable tiles available/i,
    );
  });

  it("never moves an existing bot's assigned home plot when another bot is added", () => {
    const assignedLayout: PlacementLayout = {
      ...TWO_HOME_LAYOUT,
      assignedHomeByBotId: new Map<string, TileCoord>([
        ["bot-second", { x: 0, y: 4 }],
        ["bot-first", { x: 1, y: 4 }],
      ]),
    };

    // bot-second starts alone at its assigned bedside.
    const poll1 = placeBots([makeBot("bot-second", "off")], assignedLayout);
    const secondHome1 = mustFind(poll1, (p) => p.bot.id === "bot-second", "bot-second").homeTile;
    expect(secondHome1).toEqual({ x: 0, y: 4 });

    // Adding lexicographically earlier bot-first must not move bot-second.
    const poll2 = placeBots(
      [makeBot("bot-first", "off"), makeBot("bot-second", "off")],
      assignedLayout,
    );
    const firstPlaced = mustFind(poll2, (p) => p.bot.id === "bot-first", "bot-first");
    const secondPlaced = mustFind(poll2, (p) => p.bot.id === "bot-second", "bot-second");

    expect(secondPlaced.homeTile).toEqual(secondHome1);
    expect(secondPlaced.tile).toEqual(secondHome1);
    expect(firstPlaced.homeTile).toEqual({ x: 1, y: 4 });
    expect(firstPlaced.homeTile).not.toEqual(secondHome1);
  });

  it("never moves an existing bot's assigned home plot when another bot is removed, and lets a reassigned home claim the freed plot", () => {
    const initialLayout: PlacementLayout = {
      ...TWO_HOME_LAYOUT,
      assignedHomeByBotId: new Map<string, TileCoord>([
        ["bot-first", { x: 0, y: 4 }],
        ["bot-second", { x: 1, y: 4 }],
      ]),
    };

    // Poll 1: both assigned bots present on distinct bedsides.
    const poll1 = placeBots(
      [makeBot("bot-first", "off"), makeBot("bot-second", "off")],
      initialLayout,
    );
    const firstHome1 = mustFind(poll1, (p) => p.bot.id === "bot-first", "bot-first").homeTile;
    const secondHome1 = mustFind(poll1, (p) => p.bot.id === "bot-second", "bot-second").homeTile;
    expect(firstHome1).toEqual({ x: 0, y: 4 });
    expect(secondHome1).toEqual({ x: 1, y: 4 });

    // Poll 2: bot-first is removed from the roster; bot-second stays on its own assigned plot.
    const poll2 = placeBots([makeBot("bot-second", "off")], initialLayout);
    const secondHome2 = mustFind(poll2, (p) => p.bot.id === "bot-second", "bot-second").homeTile;
    expect(secondHome2).toEqual(secondHome1);

    // Poll 3: the freed plot is reassigned to bot-newcomer while bot-second stays put.
    const reassignedLayout: PlacementLayout = {
      ...TWO_HOME_LAYOUT,
      assignedHomeByBotId: new Map<string, TileCoord>([
        ["bot-newcomer", { x: 0, y: 4 }],
        ["bot-second", { x: 1, y: 4 }],
      ]),
    };
    const poll3 = placeBots(
      [makeBot("bot-second", "working"), makeBot("bot-newcomer", "off")],
      reassignedLayout,
    );
    const secondPlaced3 = mustFind(poll3, (p) => p.bot.id === "bot-second", "bot-second");
    const newcomerPlaced3 = mustFind(poll3, (p) => p.bot.id === "bot-newcomer", "bot-newcomer");

    expect(secondPlaced3.homeTile).toEqual(secondHome1);
    expect(newcomerPlaced3.homeTile).toEqual(firstHome1);
    expect(newcomerPlaced3.tile).toEqual(firstHome1);
  });

  it("is deterministic for the same roster and assigned homes regardless of input order", () => {
    const assignedLayout = createWorldLayoutFromTownMap(
      compileTownSpec(withAssignedHomes(DEFAULT_TOWN_SPEC(), ["bot-b"])),
    );
    const runHistory = (reverseInputs: boolean) => {
      const steps: readonly (readonly PlaceableBot[])[] = [
        [makeBot("bot-b", "off"), makeBot("bot-d", "working")],
        [makeBot("bot-a", "idle"), makeBot("bot-b", "off"), makeBot("bot-d", "working")],
        [makeBot("bot-a", "waiting"), makeBot("bot-d", "off")],
        [makeBot("bot-a", "waiting"), makeBot("bot-c", "off"), makeBot("bot-d", "off")],
      ];
      return steps.map((roster) => {
        const input = reverseInputs ? [...roster].reverse() : roster;
        return placeBots(input, assignedLayout);
      });
    };

    expect(runHistory(true)).toEqual(runHistory(false));
  });

  it("never throws when bots exceed current home plots, placing overflow off bots in the park until the layout grows", () => {
    // Active bots beyond home capacity stay in their normal zones without throwing.
    const twoAssignedLayout: PlacementLayout = {
      ...TWO_HOME_LAYOUT,
      assignedHomeByBotId: new Map<string, TileCoord>([
        ["bot-1", { x: 0, y: 4 }],
        ["bot-2", { x: 1, y: 4 }],
      ]),
    };
    const activeOverflow = placeBots(
      [
        makeBot("bot-1", "working"),
        makeBot("bot-2", "idle"),
        makeBot("bot-3", "waiting"),
      ],
      twoAssignedLayout,
    );
    expect(activeOverflow).toHaveLength(3);
    expect(new Set(activeOverflow.map((p) => tileKey(p.tile))).size).toBe(3);
    expect(activeOverflow.filter((p) => p.homeTile !== null)).toHaveLength(2);
    expect(activeOverflow.filter((p) => p.homeTile === null)).toHaveLength(1);

    // Off bots beyond the 1 assigned default home plot sleep in the park without throwing or stacking.
    const thirteenOffBots: PlaceableBot[] = [];
    for (let index = 0; index < 13; index += 1) {
      thirteenOffBots.push(makeBot(`bot-${String(index + 1).padStart(2, "0")}`, "off"));
    }
    const oneAssignedDefaultLayout = createWorldLayoutFromTownMap(
      compileTownSpec(withAssignedHomes(DEFAULT_TOWN_SPEC(), ["bot-01"])),
    );
    const placedOnDefault = placeBots(thirteenOffBots, oneAssignedDefaultLayout);
    expect(placedOnDefault).toHaveLength(13);
    expect(new Set(placedOnDefault.map((p) => tileKey(p.tile))).size).toBe(13);

    const inDefaultHome = placedOnDefault.filter((p) => p.zone === "homes");
    const waitingInDefaultPark = placedOnDefault.filter((p) => p.zone === "lounge");
    expect(inDefaultHome).toHaveLength(1);
    expect(waitingInDefaultPark).toHaveLength(12);
    for (const entry of inDefaultHome) {
      expect(entry.bot.id).toBe("bot-01");
      expect(entry.homeTile).not.toBeNull();
      expect(tileIn(entry.tile, oneAssignedDefaultLayout.homeTiles)).toBe(true);
    }
    for (const entry of waitingInDefaultPark) {
      expect(entry.homeTile).toBeNull();
      expect(tileIn(entry.tile, oneAssignedDefaultLayout.loungeTiles)).toBe(true);
    }

    // On an 8-assigned-home layout, 8 bots sleep in homes and 5 overflow into the park; assigning 13 homes gives all 13 their bedsides.
    const eightAssignedLayout = createWorldLayoutFromTownMap(
      compileTownSpec(
        withAssignedHomes(
          buildFullCatalogTownSpec(8),
          thirteenOffBots.slice(0, 8).map((bot) => bot.id),
        ),
      ),
    );
    const placedOnEight = placeBots(thirteenOffBots, eightAssignedLayout);
    expect(placedOnEight.filter((p) => p.zone === "homes")).toHaveLength(8);
    expect(placedOnEight.filter((p) => p.zone === "lounge")).toHaveLength(5);

    const previousHomes = homesMapFrom(placedOnEight);
    const expandedHomesLayout = createWorldLayoutFromTownMap(
      compileTownSpec(
        withAssignedHomes(
          buildFullCatalogTownSpec(13),
          thirteenOffBots.map((bot) => bot.id),
        ),
      ),
    );
    const placedAfterAddingHomes = placeBots(thirteenOffBots, expandedHomesLayout);
    expect(placedAfterAddingHomes).toHaveLength(13);
    expect(new Set(placedAfterAddingHomes.map((p) => tileKey(p.tile))).size).toBe(13);
    for (const entry of placedAfterAddingHomes) {
      expect(entry.zone).toBe("homes");
      expect(entry.homeTile).not.toBeNull();
      const prior = previousHomes.get(entry.bot.id);
      if (prior !== undefined) {
        expect(entry.homeTile).toEqual(prior);
      }
    }
  });

  it.each([1, 8, 13, 30])(
    "gives %i bots one distinct home each without throwing when that many homes exist",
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

  it("places visiting bots into each civic building's sticky hash slots before state zones, and returns them when activity clears", () => {
    const activityExpectations: readonly {
      readonly activity: BotActivityKind;
      readonly slots: readonly TileCoord[];
      readonly state: PlaceableBot["state"];
    }[] = [
      { activity: "post-office", slots: FULL_CATALOG_WORLD_LAYOUT.postOfficeSlots, state: "collaborating" },
      { activity: "cafe", slots: FULL_CATALOG_WORLD_LAYOUT.cafeSlots, state: "idle" },
      { activity: "review-desk", slots: FULL_CATALOG_WORLD_LAYOUT.reviewDeskSlots, state: "waiting" },
      { activity: "library", slots: FULL_CATALOG_WORLD_LAYOUT.librarySlots, state: "idle" },
      { activity: "clock-tower", slots: FULL_CATALOG_WORLD_LAYOUT.clockTowerSlots, state: "waiting" },
      { activity: "gym", slots: FULL_CATALOG_WORLD_LAYOUT.gymSlots, state: "working" },
    ];

    // Solo visiting bot hashes directly to its sticky slot (fnv1a32(id) % slots.length).
    for (const { activity, slots, state } of activityExpectations) {
      const botId = `visitor-${activity}`;
      const [placed] = placeBots([makeBot(botId, state, [], activity)], FULL_CATALOG_WORLD_LAYOUT);
      const expectedSlot = slots[fnv1a32(botId) % slots.length];
      expect(placed?.zone).toBe("civic");
      expect(placed?.tile).toEqual(expectedSlot);
      expect(tileIn(placed?.tile ?? { x: -1, y: -1 }, slots)).toBe(true);
    }

    // Mixed roster: visiting bots go to their civic slots, non-visiting bots keep normal state spots,
    // and input order does not change placement.
    const bots: readonly PlaceableBot[] = [
      makeBot("bot-mail", "collaborating", [], "post-office"),
      makeBot("bot-cafe", "idle", [], "cafe"),
      makeBot("bot-reviewer", "waiting", [], "review-desk"),
      makeBot("bot-desk", "working", [], null),
      makeBot("bot-bench", "idle", [], null),
      makeBot("bot-home", "off", [], null),
    ];

    const mixedLayout = createWorldLayoutFromTownMap(
      compileTownSpec(withAssignedHomes(buildFullCatalogTownSpec(8), ["bot-home"])),
    );
    const placed = placeBots(bots, mixedLayout);
    expect(placeBots([...bots].reverse(), mixedLayout)).toEqual(placed);

    expect(tileIn(mustFind(placed, (p) => p.bot.id === "bot-mail", "bot-mail").tile, mixedLayout.postOfficeSlots)).toBe(true);
    expect(tileIn(mustFind(placed, (p) => p.bot.id === "bot-cafe", "bot-cafe").tile, mixedLayout.cafeSlots)).toBe(true);
    expect(tileIn(mustFind(placed, (p) => p.bot.id === "bot-reviewer", "bot-reviewer").tile, mixedLayout.reviewDeskSlots)).toBe(true);
    expect(mustFind(placed, (p) => p.bot.id === "bot-desk", "bot-desk").zone).toBe("work");
    expect(mustFind(placed, (p) => p.bot.id === "bot-bench", "bot-bench").zone).toBe("lounge");
    expect(mustFind(placed, (p) => p.bot.id === "bot-home", "bot-home").zone).toBe("homes");

    // Returning activity to null moves bots back to their normal state spots while preserving assigned home tiles.
    const homes = homesMapFrom(placed);
    const cleared = placeBots(
      bots.map((bot) => makeBot(bot.id, bot.state, bot.peers, null)),
      mixedLayout,
    );
    expect(mustFind(cleared, (p) => p.bot.id === "bot-mail", "bot-mail").zone).toBe("work");
    expect(mustFind(cleared, (p) => p.bot.id === "bot-cafe", "bot-cafe").zone).toBe("lounge");
    expect(mustFind(cleared, (p) => p.bot.id === "bot-reviewer", "bot-reviewer").zone).toBe("lounge");
    for (const entry of cleared) {
      expect(entry.homeTile).toEqual(homes.get(entry.bot.id) ?? null);
    }
  });

  it("overflows full civic buildings to free walkable interior tiles first, then nearest walkable outside tiles, never stacking", () => {
    const postOfficeBuilding = mustFind(
      FULL_CATALOG_TOWN_MAP.buildings,
      (building) => building.kind === "post-office",
      "post-office building",
    );
    const postOfficeTiles = rectTiles(postOfficeBuilding.rect).filter((tile) =>
      FULL_CATALOG_WORLD_LAYOUT.walkableTiles.has(tileKey(tile)),
    );
    const postOfficeSlotKeys = new Set(FULL_CATALOG_WORLD_LAYOUT.postOfficeSlots.map(tileKey));
    const furnitureKeys = new Set(
      FULL_CATALOG_TOWN_MAP.furniture.flatMap(furnitureFootprintTiles).map(tileKey),
    );
    expect(postOfficeTiles.length).toBe(15);

    // 16 bots all visiting Post Office: 6 take slots, 9 take remaining walkable interior tiles,
    // and the 16th overflows to a distance-1 walkable tile immediately outside Post Office.
    const sixteenVisitors: PlaceableBot[] = [];
    for (let i = 0; i < 16; i += 1) {
      sixteenVisitors.push(
        makeBot(`mail-${String(i).padStart(2, "0")}`, "working", [], "post-office"),
      );
    }

    const placed = placeBots(sixteenVisitors, FULL_CATALOG_WORLD_LAYOUT);
    expect(placeBots([...sixteenVisitors].reverse(), FULL_CATALOG_WORLD_LAYOUT)).toEqual(placed);

    const usedKeys = new Set(placed.map((entry) => tileKey(entry.tile)));
    expect(usedKeys.size).toBe(16);

    const reservedHomes = new Set(
      placed.flatMap((entry) => (entry.homeTile !== null ? [tileKey(entry.homeTile)] : [])),
    );
    let onSlots = 0;
    let onInteriorOverflow = 0;
    const outsideOverflow: TileCoord[] = [];

    for (const entry of placed) {
      const key = tileKey(entry.tile);
      expect(entry.zone).toBe("civic");
      expect(FULL_CATALOG_WORLD_LAYOUT.walkableTiles.has(key)).toBe(true);
      expect(furnitureKeys.has(key)).toBe(false);
      expect(reservedHomes.has(key)).toBe(false);

      if (postOfficeSlotKeys.has(key)) {
        onSlots += 1;
      } else if (isTileInRect(entry.tile, postOfficeBuilding.rect)) {
        onInteriorOverflow += 1;
      } else {
        outsideOverflow.push(entry.tile);
      }
    }

    expect(onSlots).toBe(FULL_CATALOG_WORLD_LAYOUT.postOfficeSlots.length);
    expect(onInteriorOverflow).toBe(
      postOfficeTiles.length - FULL_CATALOG_WORLD_LAYOUT.postOfficeSlots.length,
    );
    expect(outsideOverflow).toHaveLength(1);
    const outsideTile = outsideOverflow[0];
    if (outsideTile === undefined) {
      throw new Error("Expected one outside overflow tile");
    }
    const minDistToBuilding = Math.min(
      ...postOfficeTiles.map((tile) => manhattan(outsideTile, tile)),
    );
    expect(minDistToBuilding).toBe(1);

    // Compact custom civic layout: verifies blocked tiles are skipped, reserved homes untouched,
    // and Post Office overflow never steals Café's slot when another bot visits Café.
    const blocked = new Set<string>(["2,2", "1,1"]);
    const walkable = new Set<string>();
    for (let y = 0; y < 6; y += 1) {
      for (let x = 0; x < 7; x += 1) {
        const key = tileKey({ x, y });
        if (!blocked.has(key)) {
          walkable.add(key);
        }
      }
    }
    const compactCivicLayout = {
      cols: 7,
      rows: 6,
      zones: [
        { id: "work", kind: "work" as const, label: "Work", tiles: [{ x: 0, y: 0 }] },
        { id: "lounge", kind: "lounge" as const, label: "Lounge", tiles: [{ x: 6, y: 0 }] },
        {
          id: "homes",
          kind: "homes" as const,
          label: "Homes",
          tiles: rectTiles({ x: 0, y: 5, width: 7, height: 1 }),
        },
        {
          id: "post-office",
          kind: "civic" as const,
          label: "Post Office",
          tiles: rectTiles({ x: 1, y: 2, width: 2, height: 2 }),
        },
        {
          id: "cafe",
          kind: "civic" as const,
          label: "Café",
          tiles: [{ x: 3, y: 2 }],
        },
      ],
      workTiles: [{ x: 0, y: 0 }],
      loungeTiles: [{ x: 6, y: 0 }],
      homeTiles: rectTiles({ x: 0, y: 5, width: 7, height: 1 }),
      postOfficeSlots: [
        { x: 1, y: 2 },
        { x: 1, y: 3 },
      ],
      cafeSlots: [{ x: 3, y: 2 }],
      walkableTiles: walkable,
    };

    const compactPlaced = placeBots(
      [
        makeBot("m-1", "working", [], "post-office"),
        makeBot("m-2", "working", [], "post-office"),
        makeBot("m-3", "working", [], "post-office"),
        makeBot("m-4", "working", [], "post-office"),
        makeBot("m-5", "working", [], "post-office"),
        makeBot("cf-1", "idle", [], "cafe"),
      ],
      compactCivicLayout,
    );

    expect(new Set(compactPlaced.map((p) => tileKey(p.tile))).size).toBe(6);
    expect(mustFind(compactPlaced, (p) => p.bot.id === "cf-1", "cf-1").tile).toEqual({
      x: 3,
      y: 2,
    });
    const mailPlaced = compactPlaced.filter((p) => p.bot.id.startsWith("m-"));
    const mailOnSlots = mailPlaced.filter((p) =>
      tileIn(p.tile, compactCivicLayout.postOfficeSlots),
    );
    const mailOnInterior = mailPlaced.filter(
      (p) => p.tile.x === 2 && p.tile.y === 3,
    );
    const mailOutside = mailPlaced.filter(
      (p) =>
        !tileIn(p.tile, compactCivicLayout.postOfficeSlots) &&
        !(p.tile.x === 2 && p.tile.y === 3),
    );
    expect(mailOnSlots).toHaveLength(2);
    expect(mailOnInterior).toHaveLength(1);
    expect(mailOutside).toHaveLength(2);
    for (const entry of mailOutside) {
      expect(walkable.has(tileKey(entry.tile))).toBe(true);
      expect(blocked.has(tileKey(entry.tile))).toBe(false);
      expect(tileIn(entry.tile, compactCivicLayout.homeTiles)).toBe(false);
      const dist = Math.min(
        ...[
          { x: 1, y: 2 },
          { x: 1, y: 3 },
          { x: 2, y: 3 },
        ].map((anchor) => manhattan(entry.tile, anchor)),
      );
      expect(dist).toBe(1);
    }

    // Missing civic slots/tiles for a requested activity falls back to the park/lounge chain.
    const [missingPostPlaced] = placeBots(
      [makeBot("bot-1", "working", [], "post-office")],
      TWO_HOME_LAYOUT,
    );
    expect(missingPostPlaced?.zone).toBe("lounge");
    expect(missingPostPlaced?.tile).toEqual({ x: 0, y: 2 });
  });

  it("places library, clock-tower, and gym visitors on sticky hash slots and overflows to free walkable tiles inside each room without stacking", () => {
    const newRooms: readonly {
      readonly activity: "library" | "clock-tower" | "gym";
      readonly slots: readonly TileCoord[];
    }[] = [
      { activity: "library", slots: FULL_CATALOG_WORLD_LAYOUT.librarySlots },
      { activity: "clock-tower", slots: FULL_CATALOG_WORLD_LAYOUT.clockTowerSlots },
      { activity: "gym", slots: FULL_CATALOG_WORLD_LAYOUT.gymSlots },
    ];

    const furnitureKeys = new Set(
      FULL_CATALOG_TOWN_MAP.furniture.flatMap(furnitureFootprintTiles).map(tileKey),
    );

    for (const { activity, slots } of newRooms) {
      const room = mustFind(
        FULL_CATALOG_TOWN_MAP.rooms,
        (candidate) => candidate.type === activity,
        `${activity} room`,
      );
      const walkableRoomTiles = rectTiles(room.rect).filter((tile) =>
        FULL_CATALOG_WORLD_LAYOUT.walkableTiles.has(tileKey(tile)),
      );
      const slotKeys = new Set(slots.map(tileKey));
      expect(slots.length).toBeGreaterThanOrEqual(4);
      expect(walkableRoomTiles.length).toBeGreaterThan(slots.length);

      // Fill all slots plus 3 interior overflow visitors (and verify input-order invariance).
      const visitorCount = slots.length + 3;
      const visitors: PlaceableBot[] = [];
      for (let i = 0; i < visitorCount; i += 1) {
        visitors.push(
          makeBot(`visit-${activity}-${String(i).padStart(2, "0")}`, "working", [], activity),
        );
      }

      const layout = buildFullCatalogWorldLayout(visitorCount);
      const placed = placeBots(visitors, layout);
      expect(placeBots([...visitors].reverse(), layout)).toEqual(placed);

      const usedKeys = new Set(placed.map((entry) => tileKey(entry.tile)));
      expect(usedKeys.size).toBe(visitorCount);

      let onSlotCount = 0;
      let onInteriorOverflowCount = 0;
      for (const entry of placed) {
        const key = tileKey(entry.tile);
        expect(entry.zone).toBe("civic");
        expect(layout.walkableTiles.has(key)).toBe(true);
        expect(furnitureKeys.has(key)).toBe(false);
        expect(isTileInRect(entry.tile, room.rect)).toBe(true);
        if (slotKeys.has(key)) {
          onSlotCount += 1;
        } else {
          onInteriorOverflowCount += 1;
        }
      }
      expect(onSlotCount).toBe(slots.length);
      expect(onInteriorOverflowCount).toBe(3);

      // Clearing the activity returns visitors to their normal state zone.
      const cleared = placeBots(
        visitors.map((bot) => makeBot(bot.id, "idle", [], null)),
        layout,
      );
      for (const entry of cleared) {
        expect(entry.zone).toBe("lounge");
      }
    }
  });

  it("never places a roster-only bot in a civic building or peer collaboration group even if synthetic activity or peers are set", () => {
    const privateBotId = "bot-private";
    const assignedPrivateLayout = createWorldLayoutFromTownMap(
      compileTownSpec(withAssignedHomes(DEFAULT_TOWN_SPEC(), [privateBotId])),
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
      expect(tileIn(idlePrivate?.tile ?? { x: -1, y: -1 }, assignedPrivateLayout.loungeTiles)).toBe(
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

    // Even if synthetic peers appear on a roster-only bot, it is never placed in the Meeting Room or grouped.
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
    expect(
      roomRectsOfType(FULL_CATALOG_TOWN_MAP, "meeting-room").some((rect) =>
        isTileInRect(privatePlaced.tile, rect),
      ),
    ).toBe(false);
    expect(tileIn(alphaPlaced.tile, FULL_CATALOG_WORLD_LAYOUT.meetingSeats)).toBe(true);
  });

  it("places 1 to 30 collaborating bots in the Meeting Room (table seats first, then standing tiles, peers adjacent, never on desks) without throwing", () => {
    const meetingCapacity = FULL_CATALOG_WORLD_LAYOUT.meetingRoomTiles.length;
    expect(meetingCapacity).toBe(20);

    for (let count = 1; count <= 30; count += 1) {
      const layout = buildFullCatalogWorldLayout(count);
      const bots: PlaceableBot[] = [];
      for (let i = 0; i < count; i += 1) {
        const id = `collab-${String(i + 1).padStart(2, "0")}`;
        const partnerIdx = i % 2 === 0 ? i + 1 : i - 1;
        const peers: BotPeer[] =
          partnerIdx >= 0 && partnerIdx < count
            ? [{ kind: "bot", id: `collab-${String(partnerIdx + 1).padStart(2, "0")}`, name: `C${partnerIdx + 1}` }]
            : [];
        bots.push(makeBot(id, "collaborating", peers));
      }

      const placed = placeBots(bots, layout);
      expect(placed).toHaveLength(count);
      if (count === 1 || count === 4 || count === 12 || count === 20 || count === 30) {
        expect(placeBots([...bots].reverse(), layout)).toEqual(placed);
      }

      const meetingRects = roomRectsOfType(layout.townMap, "meeting-room");
      expect(meetingRects).toHaveLength(1);
      const usedKeys = new Set<string>();
      let onTableSeats = 0;
      let inMeetingRoom = 0;
      for (const entry of placed) {
        const key = tileKey(entry.tile);
        expect(usedKeys.has(key)).toBe(false);
        usedKeys.add(key);
        expect(layout.walkableTiles.has(key)).toBe(true);
        expect(
          tileIn(entry.tile, layout.deskSeats),
          `count=${count}: collaborator "${entry.bot.id}" must never sit on a desk seat`,
        ).toBe(false);
        if (tileIn(entry.tile, layout.meetingSeats)) {
          onTableSeats += 1;
        }
        if (meetingRects.some((rect) => isTileInRect(entry.tile, rect))) {
          inMeetingRoom += 1;
        }
      }

      expect(onTableSeats).toBe(Math.min(count, layout.meetingSeats.length));
      expect(inMeetingRoom).toBe(Math.min(count, meetingCapacity));

      // Verify paired peers inside the Meeting Room sit orthogonally adjacent.
      if (count <= 10) {
        const tileById = new Map(placed.map((entry) => [entry.bot.id, entry.tile]));
        for (let i = 0; i + 1 < count; i += 2) {
          const a = tileById.get(`collab-${String(i + 1).padStart(2, "0")}`);
          const b = tileById.get(`collab-${String(i + 2).padStart(2, "0")}`);
          expect(a).toBeDefined();
          expect(b).toBeDefined();
          if (a !== undefined && b !== undefined) {
            expect(manhattan(a, b)).toBe(1);
          }
        }
      }
    }
  });

  it("places review-desk visitors in the connected campus wing and post-office visitors on post-spot queue slots without moving non-visiting bots", () => {
    const postOfficeBuilding = mustFind(
      FULL_CATALOG_TOWN_MAP.buildings,
      (building) => building.kind === "post-office",
      "post-office building",
    );

    // 1. Review-desk visitors land on wing slots inside the connected campus wing.
    const reviewVisitor = makeBot("wing-reviewer", "working", [], "review-desk");
    const wingPlaced = placeBots([reviewVisitor], FULL_CATALOG_WORLD_LAYOUT);

    const reviewPlaced = mustFind(wingPlaced, (p) => p.bot.id === "wing-reviewer", "wing-reviewer");

    expect(tileIn(reviewPlaced.tile, FULL_CATALOG_WORLD_LAYOUT.reviewDeskSlots)).toBe(true);
    expect(isTileInRect(reviewPlaced.tile, FULL_CATALOG_TOWN_MAP.campus.reviewWingRect)).toBe(true);
    expect(isCampusTile(FULL_CATALOG_TOWN_MAP, reviewPlaced.tile)).toBe(true);

    // 2. External inbound visit: recipient gets activity "post-office" and moves to a sticky
    // post-spot slot; non-visiting bots (working, idle, waiting, off) keep activity null and do NOT move.
    const beforeVisit: readonly PlaceableBot[] = [
      makeBot("bot-visitor", "working", [], null),
      makeBot("bot-other-work", "working", [], null),
      makeBot("bot-other-idle", "idle", [], null),
      makeBot("bot-other-wait", "waiting", [], null),
      makeBot("bot-other-off", "off", [], null),
    ];
    const placedBefore = placeBots(beforeVisit, FULL_CATALOG_WORLD_LAYOUT);

    const tileBefore = (id: string): TileCoord =>
      mustFind(placedBefore, (p) => p.bot.id === id, id).tile;

    const duringVisit: readonly PlaceableBot[] = [
      makeBot("bot-visitor", "working", [], "post-office"),
      makeBot("bot-other-work", "working", [], null),
      makeBot("bot-other-idle", "idle", [], null),
      makeBot("bot-other-wait", "waiting", [], null),
      makeBot("bot-other-off", "off", [], null),
    ];
    const placedDuring = placeBots(duringVisit, FULL_CATALOG_WORLD_LAYOUT);

    const visitorPlaced = mustFind(placedDuring, (p) => p.bot.id === "bot-visitor", "bot-visitor");
    const expectedPostSpot =
      FULL_CATALOG_WORLD_LAYOUT.postOfficeSlots[
        fnv1a32("bot-visitor") % FULL_CATALOG_WORLD_LAYOUT.postOfficeSlots.length
      ];
    expect(visitorPlaced.zone).toBe("civic");
    expect(visitorPlaced.tile).toEqual(expectedPostSpot);
    expect(isTileInRect(visitorPlaced.tile, postOfficeBuilding.rect)).toBe(true);

    // None of the non-visiting bots moved at all.
    for (const otherId of [
      "bot-other-work",
      "bot-other-idle",
      "bot-other-wait",
      "bot-other-off",
    ]) {
      const otherDuring = mustFind(placedDuring, (p) => p.bot.id === otherId, otherId);
      expect(otherDuring.tile, `${otherId} should not move during another bot's visit`).toEqual(
        tileBefore(otherId),
      );
    }

    // Multiple post-office visitors all land on distinct post-spot slots without stacking, deterministically.
    const sixVisitors: PlaceableBot[] = [];
    for (let i = 0; i < 6; i += 1) {
      sixVisitors.push(makeBot(`post-visitor-${i}`, "working", [], "post-office"));
    }
    const placedVisitors = placeBots(sixVisitors, FULL_CATALOG_WORLD_LAYOUT);
    expect(placeBots([...sixVisitors].reverse(), FULL_CATALOG_WORLD_LAYOUT)).toEqual(placedVisitors);
    const usedVisitorKeys = new Set(placedVisitors.map((entry) => tileKey(entry.tile)));
    expect(usedVisitorKeys.size).toBe(6);
    for (const entry of placedVisitors) {
      expect(tileIn(entry.tile, FULL_CATALOG_WORLD_LAYOUT.postOfficeSlots)).toBe(true);
    }
  });

  it("keeps placement, overflow, zones, and routing working when a second Library merges with Post Office at (13,12)", () => {
    const baseSpec = buildFullCatalogTownSpec(13);
    const editedSpec = placeRoom(baseSpec, "library", 13, 12);
    validateEditedTownSpec(editedSpec, { previous: baseSpec });
    const map = compileTownSpec(editedSpec);
    const layout = createWorldLayoutFromTownMap(map);

    const firstLibRoom = mustFind(editedSpec.rooms, (r) => r.id === "library", "first library");
    const secondLibRoom = mustFind(
      editedSpec.rooms,
      (r) => r.id === "library-13-12",
      "second library",
    );
    const postRoom = mustFind(editedSpec.rooms, (r) => r.id === "post-office", "post-office");
    const firstLibRect = roomRect(firstLibRoom);
    const secondLibRect = roomRect(secondLibRoom);
    const postRect = roomRect(postRoom);

    // Separate ZoneRegions exist for both libraries and the post office (no merged region).
    const firstLibZone = layout.zones.find((z) => z.id === "library");
    const secondLibZone = layout.zones.find((z) => z.id === "library-13-12");
    const postZone = layout.zones.find((z) => z.id === "post-office");
    expect(firstLibZone?.label).toBe("Library");
    expect(secondLibZone?.label).toBe("Library");
    expect(postZone?.label).toBe("Post Office");
    expect(postZone?.tiles).toHaveLength(25);
    expect(secondLibZone?.tiles).toHaveLength(25);

    // All 12 library seats across both libraries are available, and 12 library visitors use both rooms.
    expect(layout.librarySlots).toHaveLength(12);
    const makeActivityBots = (
      prefix: string,
      count: number,
      activity: "library" | "post-office",
    ): PlaceableBot[] => {
      const bots: PlaceableBot[] = [];
      for (let i = 0; i < count; i += 1) {
        bots.push(makeBot(`${prefix}-${i}`, "working", [], activity));
      }
      return bots;
    };

    const twelveReaders = makeActivityBots("lib-reader", 12, "library");
    const placedReaders = placeBots(twelveReaders, layout);
    const inFirstLib = placedReaders.filter((p) => isTileInRect(p.tile, firstLibRect));
    const inSecondLib = placedReaders.filter((p) => isTileInRect(p.tile, secondLibRect));
    expect(inFirstLib).toHaveLength(6);
    expect(inSecondLib).toHaveLength(6);

    // 14 library visitors overflow into interior walkable tiles of the libraries (including the merged second library).
    const fourteenReaders = makeActivityBots("lib-reader", 14, "library");
    const placedOverflow = placeBots(fourteenReaders, layout);
    for (const entry of placedOverflow) {
      expect(
        isTileInRect(entry.tile, firstLibRect) || isTileInRect(entry.tile, secondLibRect),
      ).toBe(true);
    }

    // Post Office overflow stays inside the Post Office room (not spilling into the merged Library).
    const eightMailBots = makeActivityBots("mail-bot", 8, "post-office");
    const placedMail = placeBots(eightMailBots, layout);
    for (const entry of placedMail) {
      expect(isTileInRect(entry.tile, postRect)).toBe(true);
    }

    // Routing reaches slots in both libraries and crosses the open merged edge between library-13-12 and post-office.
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
  });

  it("supports a second far-apart Park with its own zone, bench slots, and park strolls", () => {
    const baseSpec = DEFAULT_TOWN_SPEC();
    // Expand map to place a second Park cleanly in the open south band.
    const expandedSpec = { ...baseSpec, rows: baseSpec.rows + 12 };
    const editedSpec = placeRoom(expandedSpec, "park", 1, baseSpec.rows + 1);
    const map = compileTownSpec(editedSpec);
    const layout = createWorldLayoutFromTownMap(map);

    const parkZones = layout.zones.filter((z) => z.kind === "lounge");
    expect(parkZones).toHaveLength(2);
    expect(parkZones.map((z) => z.label)).toEqual(["Park", "Park"]);
    expect(layout.loungeSpots.length).toBeGreaterThan(10);

    const secondParkRoom = mustFind(
      editedSpec.rooms,
      (r) => r.type === "park" && r.id !== "park",
      "second park",
    );
    const secondParkRect = roomRect(secondParkRoom);
    const secondParkBench = layout.loungeSpots.find((tile) => isTileInRect(tile, secondParkRect));
    expect(secondParkBench).toBeDefined();
    if (secondParkBench !== undefined) {
      const stroll = pickParkStrollTarget({
        map,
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

  describe("explicit home assignment and missing-room runtime fallbacks", () => {
    it("places off bots at their assigned bedside and sends unassigned or removed-home off bots to the park", () => {
      const twoHomesSpec = placeRoom(DEFAULT_TOWN_SPEC(), "home", 1, 16);
      // Assign bot-beta to home-1 and bot-alpha to home-1-16 explicitly (reversed order from id sort).
      const assignedSpec = {
        ...twoHomesSpec,
        rooms: twoHomesSpec.rooms.map((room) => {
          if (room.type !== "home") return room;
          if (room.id === "home-1") return { ...room, assignedBotId: "bot-beta" };
          if (room.id === "home-1-16") return { ...room, assignedBotId: "bot-alpha" };
          return room;
        }),
      };
      const assignedMap = compileTownSpec(assignedSpec);
      const assignedLayout = createWorldLayoutFromTownMap(assignedMap);
      const home1Bedside = mustFind(
        assignedMap.slots,
        (s) => s.kind === "bedside" && s.houseId === "home-1",
        "home-1 bedside",
      ).tile;
      const home2Bedside = mustFind(
        assignedMap.slots,
        (s) => s.kind === "bedside" && s.houseId === "home-1-16",
        "home-1-16 bedside",
      ).tile;

      const placed = placeBots(
        [
          makeBot("bot-alpha", "off"),
          makeBot("bot-beta", "off"),
          makeBot("bot-gamma", "off"),
        ],
        assignedLayout,
      );
      const alpha = mustFind(placed, (p) => p.bot.id === "bot-alpha", "bot-alpha");
      const beta = mustFind(placed, (p) => p.bot.id === "bot-beta", "bot-beta");
      const gamma = mustFind(placed, (p) => p.bot.id === "bot-gamma", "bot-gamma");

      expect(beta.zone).toBe("homes");
      expect(beta.tile).toEqual(home1Bedside);
      expect(beta.homeTile).toEqual(home1Bedside);

      expect(alpha.zone).toBe("homes");
      expect(alpha.tile).toEqual(home2Bedside);
      expect(alpha.homeTile).toEqual(home2Bedside);

      // Fewer homes than bots: bot-gamma has no home and sleeps in the park.
      expect(gamma.zone).toBe("lounge");
      expect(gamma.homeTile).toBeNull();
      expect(tileIn(gamma.tile, assignedLayout.loungeTiles)).toBe(true);

      // Removing bot-alpha's home sends bot-alpha to the park while bot-beta keeps home-1.
      const removedHomeSpec = removeRoom(assignedSpec, "home-1-16");
      const removedLayout = createWorldLayoutFromTownMap(compileTownSpec(removedHomeSpec));
      const placedAfterRemoval = placeBots(
        [makeBot("bot-alpha", "off"), makeBot("bot-beta", "off")],
        removedLayout,
      );
      const alphaAfter = mustFind(placedAfterRemoval, (p) => p.bot.id === "bot-alpha", "bot-alpha");
      const betaAfter = mustFind(placedAfterRemoval, (p) => p.bot.id === "bot-beta", "bot-beta");
      expect(betaAfter.zone).toBe("homes");
      expect(betaAfter.tile).toEqual(home1Bedside);
      expect(alphaAfter.zone).toBe("lounge");
      expect(alphaAfter.homeTile).toBeNull();
      expect(tileIn(alphaAfter.tile, removedLayout.loungeTiles)).toBe(true);
    });

    it("falls back working with no office to the park even when a meeting room is present", () => {
      const noOfficeWithMeeting = removeRoom(buildFullCatalogTownSpec(1), "office-desks");
      const layout = createWorldLayoutFromTownMap(compileTownSpec(noOfficeWithMeeting));
      expect(layout.deskSeats).toEqual([]);
      expect(layout.meetingSeats.length).toBeGreaterThan(0);

      const [worker] = placeBots([makeBot("bot-worker", "working")], layout);
      expect(worker).toBeDefined();
      expect(worker?.zone).toBe("lounge");
      expect(tileIn(worker?.tile ?? { x: -1, y: -1 }, layout.loungeTiles)).toBe(true);
      expect(layout.walkableTiles.has(tileKey(worker?.tile ?? { x: -1, y: -1 }))).toBe(true);
    });

    it("falls back collaborating with no meeting room to office desks when present, otherwise to the park", () => {
      const pair: readonly PlaceableBot[] = [
        makeBot("bot-a", "collaborating", [{ kind: "bot", id: "bot-b", name: "Beta" }]),
        makeBot("bot-b", "collaborating", [{ kind: "bot", id: "bot-a", name: "Alpha" }]),
      ];

      // Default town has office-desks and park, but no meeting-room -> collaborators use office desks.
      const withOfficePlaced = placeBots(pair, DEFAULT_WORLD_LAYOUT);
      expect(withOfficePlaced).toHaveLength(2);
      for (const entry of withOfficePlaced) {
        expect(entry.zone).toBe("work");
        expect(tileIn(entry.tile, DEFAULT_WORLD_LAYOUT.deskSeats)).toBe(true);
      }

      // Remove office-desks too -> collaborators fall back to the park.
      const noOfficeNoMeeting = removeRoom(DEFAULT_TOWN_SPEC(), "office-desks");
      const parkOnlyLayout = createWorldLayoutFromTownMap(compileTownSpec(noOfficeNoMeeting));
      const noOfficePlaced = placeBots(pair, parkOnlyLayout);
      expect(noOfficePlaced).toHaveLength(2);
      for (const entry of noOfficePlaced) {
        expect(entry.zone).toBe("lounge");
        expect(tileIn(entry.tile, parkOnlyLayout.loungeTiles)).toBe(true);
        expect(parkOnlyLayout.walkableTiles.has(tileKey(entry.tile))).toBe(true);
      }
    });

    it("falls back review-desk activity with no review desk to office desks when present, otherwise to the park", () => {
      const reviewer = makeBot("bot-rev", "collaborating", [], "review-desk");

      // Full catalog minus review-desk still has office-desks AND meeting-room -> must land on office desks.
      const noReviewWithOffice = removeRoom(buildFullCatalogTownSpec(1), "review-desk");
      const officeLayout = createWorldLayoutFromTownMap(compileTownSpec(noReviewWithOffice));
      const [atOffice] = placeBots([reviewer], officeLayout);
      expect(atOffice?.zone).toBe("work");
      expect(tileIn(atOffice?.tile ?? { x: -1, y: -1 }, officeLayout.deskSeats)).toBe(true);

      // Remove office-desks as well -> falls back to the park.
      const noReviewNoOffice = removeRoom(noReviewWithOffice, "office-desks");
      const parkLayout = createWorldLayoutFromTownMap(compileTownSpec(noReviewNoOffice));
      const [atPark] = placeBots([reviewer], parkLayout);
      expect(atPark?.zone).toBe("lounge");
      expect(tileIn(atPark?.tile ?? { x: -1, y: -1 }, parkLayout.loungeTiles)).toBe(true);
    });

    it.each([
      "cafe",
      "clock-tower",
      "post-office",
      "library",
      "gym",
    ] as const)("falls back %s activity to the park when that room is absent", (activity) => {
      const specWithoutCafe = removeRoom(DEFAULT_TOWN_SPEC(), "cafe");
      const layout = createWorldLayoutFromTownMap(compileTownSpec(specWithoutCafe));
      const [placed] = placeBots([makeBot(`bot-${activity}`, "working", [], activity)], layout);
      expect(placed).toBeDefined();
      expect(placed?.zone).toBe("lounge");
      expect(tileIn(placed?.tile ?? { x: -1, y: -1 }, layout.loungeTiles)).toBe(true);
      expect(layout.walkableTiles.has(tileKey(placed?.tile ?? { x: -1, y: -1 }))).toBe(true);
    });

    it("resolves the no-park fallback chain: outdoor/path tiles outside rooms, then any walkable tile, then fails loudly", () => {
      // 1. Town with no park, no office, no café, no homes -> walkable outdoor/path tiles outside rooms.
      const noParkSpec = removeRoom(
        removeRoom(removeRoom(DEFAULT_TOWN_SPEC(), "park"), "cafe"),
        "office-desks",
      );
      const noParkMap = compileTownSpec(noParkSpec);
      const noParkLayout = createWorldLayoutFromTownMap(noParkMap);
      expect(noParkLayout.loungeTiles).toEqual([]);
      expect(noParkLayout.loungeSpots).toEqual([]);

      const bots: readonly PlaceableBot[] = [
        makeBot("b-idle", "idle"),
        makeBot("b-wait", "waiting"),
        makeBot("b-off", "off"),
        makeBot("b-work", "working"),
        makeBot("b-collab", "collaborating"),
        makeBot("b-cafe", "idle", [], "cafe"),
        makeBot("b-rev", "working", [], "review-desk"),
        makeBot("b-post", "working", [], "post-office"),
        makeBot("b-lib", "working", [], "library"),
        makeBot("b-clock", "working", [], "clock-tower"),
        makeBot("b-gym", "working", [], "gym"),
      ];
      const placed = placeBots(bots, noParkLayout);
      expect(placed).toHaveLength(bots.length);
      expect(placeBots([...bots].reverse(), noParkLayout)).toEqual(placed);

      const usedKeys = new Set<string>();
      for (const entry of placed) {
        const key = tileKey(entry.tile);
        expect(usedKeys.has(key)).toBe(false);
        usedKeys.add(key);
        expect(noParkLayout.walkableTiles.has(key)).toBe(true);
        // Must not be inside the remaining home room when outdoor/path tiles are available.
        for (const room of noParkMap.rooms) {
          expect(isTileInRect(entry.tile, room.rect)).toBe(false);
        }
      }

      // 2. Map completely covered by a single indoor room (no park, zero outdoor tiles) -> falls back to any walkable tile.
      const roomOnlySpec = {
        cols: 5,
        rows: 5,
        rooms: [{ id: "cafe-only", type: "cafe" as const, x: 0, y: 0 }],
        pathTiles: [],
        outdoorDecor: [],
      };
      const roomOnlyMap = compileTownSpec(roomOnlySpec);
      const roomOnlyLayout = createWorldLayoutFromTownMap(roomOnlyMap);
      const [placedInRoomOnly] = placeBots([makeBot("b-no-outdoor", "idle")], roomOnlyLayout);
      expect(placedInRoomOnly).toBeDefined();
      expect(roomOnlyLayout.walkableTiles.has(tileKey(placedInRoomOnly?.tile ?? { x: -1, y: -1 }))).toBe(
        true,
      );

      // 3. Map with zero walkable tiles fails loudly.
      const noWalkableLayout: PlacementLayout = {
        workTiles: [],
        loungeTiles: [],
        homeTiles: [],
        walkableTiles: new Set<string>(),
      };
      expect(() => placeBots([makeBot("b-trapped", "idle")], noWalkableLayout)).toThrow(
        /No walkable tiles available/i,
      );
    });

    it("keys layout zones, lounge tiles, meeting room tiles, and civic tiles solely off TownMap.rooms without legacy fallbacks", () => {
      const emptyRoomsMap = {
        ...FULL_CATALOG_TOWN_MAP,
        rooms: [],
      };
      const layout = createWorldLayoutFromTownMap(emptyRoomsMap);
      expect(layout.zones).toEqual([]);
      expect(layout.loungeTiles).toEqual([]);
      expect(layout.meetingRoomTiles).toEqual([]);
    });

    it("seats waiting bots on CEO Office couches and chairs with in-room overflow when present, while keeping higher visits and park fallback when absent", () => {
      const baseWithActivities = expandTown(buildFullCatalogTownSpec(8), "E", 10);
      const specWithCeo = placeRoom(baseWithActivities, "ceo-office", 30, 1);
      const mapWithCeo = compileTownSpec(specWithCeo);
      const layoutWithCeo = createWorldLayoutFromTownMap(mapWithCeo);
      const layoutWithoutCeo = createWorldLayoutFromTownMap(compileTownSpec(baseWithActivities));

      expect(layoutWithCeo.ceoOfficeSlots).toHaveLength(8);
      expect(layoutWithCeo.ceoOfficeTiles.length).toBeGreaterThan(layoutWithCeo.ceoOfficeSlots.length);
      expect(layoutWithoutCeo.ceoOfficeSlots).toEqual([]);
      expect(layoutWithoutCeo.ceoOfficeTiles).toEqual([]);

      // 1. Waiting bots sit on CEO Office couch/chair slots (sticky by id hash) when present.
      const waitingEight: PlaceableBot[] = [];
      for (let idx = 0; idx < 8; idx += 1) {
        waitingEight.push(makeBot(`bot-wait-${idx}`, "waiting"));
      }
      const seatedEight = placeBots(waitingEight, layoutWithCeo);
      const slotKeys = new Set(layoutWithCeo.ceoOfficeSlots.map(tileKey));
      const seatedKeys = new Set<string>();
      for (const entry of seatedEight) {
        expect(entry.zone).toBe("civic");
        expect(slotKeys.has(tileKey(entry.tile))).toBe(true);
        expect(layoutWithCeo.walkableTiles.has(tileKey(entry.tile))).toBe(true);
        seatedKeys.add(tileKey(entry.tile));
      }
      expect(seatedKeys.size).toBe(8);
      // Order-independent placement.
      expect(placeBots([...waitingEight].reverse(), layoutWithCeo)).toEqual(seatedEight);

      // 2. Overflow beyond the 8 sit slots stays inside CEO Office walkable floor tiles first.
      const waitingTwelve: PlaceableBot[] = [];
      for (let idx = 0; idx < 12; idx += 1) {
        waitingTwelve.push(makeBot(`bot-wait-ovf-${idx}`, "waiting"));
      }
      const placedTwelve = placeBots(waitingTwelve, layoutWithCeo);
      const ceoInteriorKeys = new Set(layoutWithCeo.ceoOfficeTiles.map(tileKey));
      let onSlots = 0;
      let onFloorOverflow = 0;
      const usedTwelve = new Set<string>();
      for (const entry of placedTwelve) {
        const key = tileKey(entry.tile);
        expect(usedTwelve.has(key)).toBe(false);
        usedTwelve.add(key);
        expect(entry.zone).toBe("civic");
        expect(ceoInteriorKeys.has(key)).toBe(true);
        expect(layoutWithCeo.walkableTiles.has(key)).toBe(true);
        if (slotKeys.has(key)) {
          onSlots += 1;
        } else {
          onFloorOverflow += 1;
        }
      }
      expect(onSlots).toBe(8);
      expect(onFloorOverflow).toBe(4);

      // 3. Higher visit activities still outrank waiting; idle bots stay in the park; roster-only never enters CEO Office.
      const mixedBots: readonly PlaceableBot[] = [
        makeBot("bot-wait-plain", "waiting", [], null),
        makeBot("bot-wait-review", "waiting", [], "review-desk"),
        makeBot("bot-wait-post", "waiting", [], "post-office"),
        makeBot("bot-wait-library", "waiting", [], "library"),
        makeBot("bot-wait-clock", "waiting", [], "clock-tower"),
        makeBot("bot-wait-gym", "waiting", [], "gym"),
        makeBot("bot-idle-park", "idle", [], null),
        makeBot("bot-private-wait", "waiting", [], null, true),
      ];
      const placedMixed = placeBots(mixedBots, layoutWithCeo);
      expect(tileIn(mustFind(placedMixed, (p) => p.bot.id === "bot-wait-plain", "wait-plain").tile, layoutWithCeo.ceoOfficeSlots)).toBe(true);
      expect(tileIn(mustFind(placedMixed, (p) => p.bot.id === "bot-wait-review", "wait-review").tile, layoutWithCeo.reviewDeskSlots)).toBe(true);
      expect(tileIn(mustFind(placedMixed, (p) => p.bot.id === "bot-wait-post", "wait-post").tile, layoutWithCeo.postOfficeSlots)).toBe(true);
      expect(tileIn(mustFind(placedMixed, (p) => p.bot.id === "bot-wait-library", "wait-library").tile, layoutWithCeo.librarySlots)).toBe(true);
      expect(tileIn(mustFind(placedMixed, (p) => p.bot.id === "bot-wait-clock", "wait-clock").tile, layoutWithCeo.clockTowerSlots)).toBe(true);
      expect(tileIn(mustFind(placedMixed, (p) => p.bot.id === "bot-wait-gym", "wait-gym").tile, layoutWithCeo.gymSlots)).toBe(true);
      expect(mustFind(placedMixed, (p) => p.bot.id === "bot-idle-park", "idle-park").zone).toBe("lounge");
      expect(tileIn(mustFind(placedMixed, (p) => p.bot.id === "bot-idle-park", "idle-park").tile, layoutWithCeo.loungeSpots)).toBe(true);
      expect(mustFind(placedMixed, (p) => p.bot.id === "bot-private-wait", "private-wait").zone).toBe("lounge");

      // 4. When the CEO Office is absent, waiting bots keep today's park placement.
      const absentPlaced = placeBots([makeBot("bot-wait-plain", "waiting", [], null)], layoutWithoutCeo);
      expect(absentPlaced[0]?.zone).toBe("lounge");
      expect(tileIn(absentPlaced[0]?.tile ?? { x: -1, y: -1 }, layoutWithoutCeo.loungeSpots)).toBe(true);

      // 5. All CEO Office sit slots are reachable from the office desk and park bench.
      const desk = mapWithCeo.slots.find((slot) => slot.kind === "desk-seat");
      expect(desk).toBeDefined();
      if (desk !== undefined) {
        for (const slotTile of layoutWithCeo.ceoOfficeSlots) {
          expect(findTileRoute(mapWithCeo, desk.tile, slotTile)).not.toBeNull();
        }
      }
    });
  });
});
