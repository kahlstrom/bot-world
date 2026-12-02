import { describe, expect, it } from "vitest";
import {
  FULL_CATALOG_TOWN_MAP,
  FULL_CATALOG_WORLD_LAYOUT,
} from "../../test/support/townFixtures.ts";
import type { WorldBot, WorldPackage } from "../server/server.ts";
import { tileKey, type TileCoord } from "./grid.ts";
import {
  computeParcelViews,
  nextParcelUpdateAt,
  packagesInFlight,
  type ParcelRouteCache,
  type ParcelView,
} from "./parcels.ts";
import { placeBots, type PlaceableBot } from "./placement.ts";
import { packagePileLevel } from "./propDraw.ts";
import { furnitureFootprintTiles, type TownMap } from "./townMap.ts";

const POST_TOWN_MAP = FULL_CATALOG_TOWN_MAP;
const POST_WORLD_LAYOUT = FULL_CATALOG_WORLD_LAYOUT;

const BASE_TIME = 1_700_000_000_000;

const POST_OFFICE_COUNTER_TILES: readonly TileCoord[] = POST_TOWN_MAP.furniture
  .filter((item) => item.kind === "sorting-counter")
  .flatMap(furnitureFootprintTiles);

const POST_OFFICE_COUNTER_KEYS = new Set(POST_OFFICE_COUNTER_TILES.map(tileKey));

function makeBot(
  id: string,
  state: WorldBot["state"],
  activity: WorldBot["activity"] = null,
  rosterOnly = false,
): PlaceableBot {
  return { id, state, peers: [], activity, rosterOnly };
}

function makePkg(id: string, toBotId: string, receivedAt: number): WorldPackage {
  return { id, toBotId, receivedAt };
}

function makeCompactTownMap(options: {
  readonly cols: number;
  readonly rows: number;
  readonly counterOrigin: TileCoord | null;
  readonly blockedTiles?: readonly TileCoord[];
}): TownMap {
  const { cols, rows, counterOrigin, blockedTiles = [] } = options;
  const blockedKeys = new Set<string>(blockedTiles.map(tileKey));
  if (counterOrigin !== null) {
    blockedKeys.add(tileKey(counterOrigin));
  }
  const walkableTileKeys = new Set<string>();
  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      const key = tileKey({ x, y });
      if (!blockedKeys.has(key)) {
        walkableTileKeys.add(key);
      }
    }
  }
  const furniture = [
    ...(counterOrigin !== null
      ? [
          {
            id: "post-office-counter-1",
            kind: "sorting-counter" as const,
            origin: counterOrigin,
            footprint: { width: 1, height: 1 },
            facing: "west" as const,
          },
        ]
      : []),
    ...blockedTiles.map((origin, idx) => ({
      id: `blocker-${idx + 1}`,
      kind: "plant" as const,
      origin,
      footprint: { width: 1, height: 1 },
      facing: "south" as const,
    })),
  ];

  const rooms =
    counterOrigin !== null
      ? [
          {
            id: "post-office",
            type: "post-office" as const,
            label: "Post Office",
            rect: { x: 0, y: 0, width: cols, height: rows },
          },
        ]
      : [];

  return {
    ...POST_TOWN_MAP,
    cols,
    rows,
    buildings: [],
    rooms,
    furniture,
    slots: [],
    walkableTileKeys,
  };
}

describe("external-only Post Office parcels", () => {
  it("places a parcel on the counter, moves it to the recipient at their post-spot, delivers it beside them, fades over the last 5s, and expires at 3m", () => {
    const recipient = makeBot("bot-alpha", "working", "post-office");
    const placements = placeBots([recipient], POST_WORLD_LAYOUT);
    const placedRecipient = placements.find((p) => p.bot.id === "bot-alpha");
    if (placedRecipient === undefined) {
      throw new Error("Expected placed recipient");
    }
    const expectedCounter: TileCoord = {
      x: placedRecipient.tile.x + 1,
      y: placedRecipient.tile.y,
    };
    expect(POST_OFFICE_COUNTER_KEYS.has(tileKey(expectedCounter))).toBe(true);

    const pkg = makePkg("ext-pkg-1", "bot-alpha", BASE_TIME);
    const routeCache: ParcelRouteCache = new Map();

    // 0–15 s: sits on the Post Office counter directly in front of the recipient's post-spot.
    for (const ageMs of [0, 5_000, 14_999]) {
      const [view] = computeParcelViews({
        packages: [pkg],
        bots: [recipient],
        placements,
        townMap: POST_TOWN_MAP,
        now: BASE_TIME + ageMs,
        routeCache,
      });
      expect(view).toEqual({
        id: "ext-pkg-1",
        phase: "counter",
        tile: expectedCounter,
        alpha: 1,
      });
    }

    // 15–20 s: moves smoothly from the counter toward the recipient.
    const travelSamples: ParcelView[] = [];
    for (const ageMs of [15_000, 16_250, 17_500, 18_750, 19_999]) {
      const [view] = computeParcelViews({
        packages: [pkg],
        bots: [recipient],
        placements,
        townMap: POST_TOWN_MAP,
        now: BASE_TIME + ageMs,
        routeCache,
      });
      expect(view).toBeDefined();
      if (view !== undefined) {
        expect(view.phase).toBe("travel");
        expect(view.alpha).toBe(1);
        travelSamples.push(view);
      }
    }
    expect(travelSamples[0]?.tile).toEqual(expectedCounter);
    expect(travelSamples[travelSamples.length - 1]?.tile).not.toEqual(expectedCounter);
    expect(routeCache.size).toBeGreaterThan(0);

    // 20 s–175 s: delivered beside the recipient at full opacity.
    const [atDelivered] = computeParcelViews({
      packages: [pkg],
      bots: [recipient],
      placements,
      townMap: POST_TOWN_MAP,
      now: BASE_TIME + 20_000,
      routeCache,
    });
    expect(atDelivered).toBeDefined();
    if (atDelivered === undefined) {
      return;
    }
    expect(atDelivered.phase).toBe("delivered");
    expect(atDelivered.alpha).toBe(1);
    expect(POST_TOWN_MAP.walkableTileKeys.has(tileKey(atDelivered.tile))).toBe(true);
    expect(
      Math.abs(atDelivered.tile.x - placedRecipient.tile.x) +
        Math.abs(atDelivered.tile.y - placedRecipient.tile.y),
    ).toBe(1);

    // 175–180 s: alpha fades linearly from 1 to 0.
    const [atFadeStart] = computeParcelViews({
      packages: [pkg],
      bots: [recipient],
      placements,
      townMap: POST_TOWN_MAP,
      now: BASE_TIME + 175_000,
    });
    const [atFadeMid] = computeParcelViews({
      packages: [pkg],
      bots: [recipient],
      placements,
      townMap: POST_TOWN_MAP,
      now: BASE_TIME + 177_500,
    });
    expect(atFadeStart?.phase).toBe("delivered");
    expect(atFadeStart?.alpha).toBe(1);
    expect(atFadeMid?.phase).toBe("delivered");
    expect(atFadeMid?.alpha).toBeCloseTo(0.5, 5);

    // >= 3 min (180 s) or future timestamp (< 0): expired / absent.
    expect(
      computeParcelViews({
        packages: [pkg],
        bots: [recipient],
        placements,
        townMap: POST_TOWN_MAP,
        now: BASE_TIME + 180_000,
      }),
    ).toEqual([]);
    expect(
      computeParcelViews({
        packages: [pkg],
        bots: [recipient],
        placements,
        townMap: POST_TOWN_MAP,
        now: BASE_TIME - 1,
      }),
    ).toEqual([]);
  });

  it("leaves the parcel on the counter until expiry (with last-5s fade) for off, unplaced, or unreachable recipients, and drops roster-only or unknown recipients", () => {
    const offBot = makeBot("bot-off", "off");
    const rosterOnlyBot = makeBot("bot-private", "idle", null, true);
    const unplacedBot = makeBot("bot-unplaced", "working");
    const placements = placeBots([offBot, rosterOnlyBot], POST_WORLD_LAYOUT);

    // 1. Off recipient leaves parcel on the counter through travel/delivered times until 3m expiry.
    const offPkg = makePkg("pkg-off", "bot-off", BASE_TIME);
    for (const [ageMs, expectedAlpha] of [
      [5_000, 1],
      [18_000, 1],
      [60_000, 1],
      [177_500, 0.5],
    ] as const) {
      const [view] = computeParcelViews({
        packages: [offPkg],
        bots: [offBot],
        placements,
        townMap: POST_TOWN_MAP,
        now: BASE_TIME + ageMs,
      });
      expect(view?.phase, `off age=${ageMs}`).toBe("counter");
      expect(view?.alpha, `off age=${ageMs}`).toBeCloseTo(expectedAlpha, 5);
      expect(view !== undefined && POST_OFFICE_COUNTER_KEYS.has(tileKey(view.tile))).toBe(true);
    }
    expect(
      computeParcelViews({
        packages: [offPkg],
        bots: [offBot],
        placements,
        townMap: POST_TOWN_MAP,
        now: BASE_TIME + 180_000,
      }),
    ).toEqual([]);

    // 2. Roster-only recipient is excluded entirely (no parcel view at any age).
    const privatePkg = makePkg("pkg-roster-only", "bot-private", BASE_TIME);
    for (const ageMs of [5_000, 18_000, 60_000, 177_500]) {
      expect(
        computeParcelViews({
          packages: [privatePkg],
          bots: [rosterOnlyBot],
          placements,
          townMap: POST_TOWN_MAP,
          now: BASE_TIME + ageMs,
        }),
        `rosterOnly age=${ageMs}`,
      ).toEqual([]);
    }

    // 3. Unplaced recipient leaves parcel on the counter.
    const unplacedPkg = makePkg("pkg-unplaced", "bot-unplaced", BASE_TIME);
    const [unplacedView] = computeParcelViews({
      packages: [unplacedPkg],
      bots: [unplacedBot],
      placements: new Map(),
      townMap: POST_TOWN_MAP,
      now: BASE_TIME + 45_000,
    });
    expect(unplacedView?.phase).toBe("counter");

    // 4. Unreachable recipient (sealed off) and sealed counter leave parcel on the counter.
    const sealedRecipientMap = makeCompactTownMap({
      cols: 4,
      rows: 4,
      counterOrigin: { x: 1, y: 0 },
      blockedTiles: [
        { x: 2, y: 3 },
        { x: 3, y: 2 },
      ],
    });
    for (const ageMs of [17_500, 60_000]) {
      const [view] = computeParcelViews({
        packages: [makePkg("pkg-sealed-recipient", "bot-trapped", BASE_TIME)],
        bots: [makeBot("bot-trapped", "working")],
        placements: new Map([["bot-trapped", { x: 3, y: 3 }]]),
        townMap: sealedRecipientMap,
        now: BASE_TIME + ageMs,
      });
      expect(view?.phase).toBe("counter");
      expect(view?.tile).toEqual({ x: 1, y: 0 });
    }

    const sealedCounterMap = makeCompactTownMap({
      cols: 3,
      rows: 3,
      counterOrigin: { x: 0, y: 0 },
      blockedTiles: [
        { x: 1, y: 0 },
        { x: 0, y: 1 },
      ],
    });
    const [sealedCounterView] = computeParcelViews({
      packages: [makePkg("pkg-sealed-counter", "bot-open", BASE_TIME)],
      bots: [makeBot("bot-open", "working")],
      placements: new Map([["bot-open", { x: 2, y: 2 }]]),
      townMap: sealedCounterMap,
      now: BASE_TIME + 45_000,
    });
    expect(sealedCounterView?.phase).toBe("counter");

    // 5. Unknown recipient yields no view; map without sorting-counter yields no views.
    expect(
      computeParcelViews({
        packages: [makePkg("pkg-unknown", "bot-missing", BASE_TIME)],
        bots: [offBot],
        placements,
        townMap: POST_TOWN_MAP,
        now: BASE_TIME + 5_000,
      }),
    ).toEqual([]);

    const noCounterMap = makeCompactTownMap({ cols: 3, rows: 3, counterOrigin: null });
    expect(
      computeParcelViews({
        packages: [makePkg("pkg-no-counter", "bot-off", BASE_TIME)],
        bots: [offBot],
        placements,
        townMap: noCounterMap,
        now: BASE_TIME + 5_000,
      }),
    ).toEqual([]);

    // 6. Object-tied Post Office: a roomless TownMap with a sorting-counter still produces
    // counter parcels (tied to the package desk item, not a room region).
    const roomlessCounterMap: TownMap = {
      ...POST_TOWN_MAP,
      rooms: [],
      regions: [],
    };
    const roomlessViews = computeParcelViews({
      packages: [makePkg("pkg-no-rooms", "bot-off", BASE_TIME)],
      bots: [offBot],
      placements,
      townMap: roomlessCounterMap,
      now: BASE_TIME + 5_000,
    });
    expect(roomlessViews).toHaveLength(1);
    expect(roomlessViews[0]?.phase).toBe("counter");
  });

  it("spreads counter parcels across distinct Post Office counter tiles, wraps cleanly, and delivers beside recipients without stacking", () => {
    const bots: PlaceableBot[] = [];
    const sixPkgs: WorldPackage[] = [];
    for (let i = 0; i < 6; i += 1) {
      bots.push(makeBot(`bot-off-${i + 1}`, "off"));
      sixPkgs.push(makePkg(`pkg-${i + 1}`, `bot-off-${i + 1}`, BASE_TIME + i * 100));
    }
    const placements = placeBots(bots, POST_WORLD_LAYOUT);

    // 6 active counter parcels -> all 6 sorting-counter tiles used distinctly.
    const sixViews = computeParcelViews({
      packages: sixPkgs,
      bots,
      placements,
      townMap: POST_TOWN_MAP,
      now: BASE_TIME + 5_000,
    });
    expect(sixViews).toHaveLength(6);
    expect(new Set(sixViews.map((v) => tileKey(v.tile))).size).toBe(6);

    // 9 active counter parcels -> wraps cleanly across the 6 counter tiles (every tile used 1–2 times).
    const ninePkgs = [
      ...sixPkgs,
      makePkg("pkg-7", "bot-off-1", BASE_TIME + 700),
      makePkg("pkg-8", "bot-off-2", BASE_TIME + 800),
      makePkg("pkg-9", "bot-off-3", BASE_TIME + 900),
    ];
    const nineViews = computeParcelViews({
      packages: ninePkgs,
      bots,
      placements,
      townMap: POST_TOWN_MAP,
      now: BASE_TIME + 5_000,
    });
    expect(nineViews).toHaveLength(9);
    const countsByTile = new Map<string, number>();
    for (const view of nineViews) {
      expect(POST_OFFICE_COUNTER_KEYS.has(tileKey(view.tile))).toBe(true);
      const key = tileKey(view.tile);
      countsByTile.set(key, (countsByTile.get(key) ?? 0) + 1);
    }
    expect(countsByTile.size).toBe(6);
    for (const count of countsByTile.values()) {
      expect(count).toBeGreaterThanOrEqual(1);
      expect(count).toBeLessThanOrEqual(2);
    }

    // Order-independent determinism and strict privacy-safe shape { id, phase, tile, alpha }.
    const reversedViews = computeParcelViews({
      packages: [...ninePkgs].reverse(),
      bots: [...bots].reverse(),
      placements,
      townMap: POST_TOWN_MAP,
      now: BASE_TIME + 5_000,
    });
    expect(reversedViews).toEqual(nineViews);
    for (const view of nineViews) {
      expect(Object.keys(view).sort()).toEqual(["alpha", "id", "phase", "tile"]);
      expect(Object.keys(view.tile).sort()).toEqual(["x", "y"]);
    }

    // Delivered parcel for a recipient at post-spot-1 (18,13) lands on walkable interior tile (18,14).
    const postBot = makeBot("bot-post-1", "working", "post-office");
    const [postView] = computeParcelViews({
      packages: [makePkg("pkg-delivered-post", "bot-post-1", BASE_TIME)],
      bots: [postBot],
      placements: new Map([["bot-post-1", { x: 18, y: 13 }]]),
      townMap: POST_TOWN_MAP,
      now: BASE_TIME + 30_000,
    });
    expect(postView).toEqual({
      id: "pkg-delivered-post",
      phase: "delivered",
      tile: { x: 18, y: 14 },
      alpha: 1,
    });
  });

  it("counts waiting/in-flight parcels for package pile levels and schedules nextParcelUpdateAt accurately", () => {
    const makeView = (id: string, phase: ParcelView["phase"], alpha = 1): ParcelView => ({
      id,
      phase,
      tile: { x: 19, y: 13 },
      alpha,
    });

    expect(packagesInFlight([])).toBe(0);
    expect(packagePileLevel(packagesInFlight([]))).toBe(0);
    expect(packagePileLevel(packagesInFlight([makeView("p1", "delivered")]))).toBe(0);
    expect(packagePileLevel(packagesInFlight([makeView("p1", "counter")]))).toBe(1);
    expect(
      packagePileLevel(packagesInFlight([makeView("p1", "counter"), makeView("p2", "travel")])),
    ).toBe(2);
    expect(
      packagePileLevel(
        packagesInFlight([
          makeView("p1", "counter"),
          makeView("p2", "counter"),
          makeView("p3", "travel"),
          makeView("p4", "counter"),
          makeView("p5", "delivered"),
        ]),
      ),
    ).toBe(3);

    const activeBot = makeBot("bot-a", "working", "post-office");
    const offBot = makeBot("bot-off", "off");
    const rosterOnlyBot = makeBot("bot-private", "idle", null, true);
    const placements = placeBots([activeBot, offBot, rosterOnlyBot], POST_WORLD_LAYOUT);

    // Active recipient resting on counter at +5s -> next wakeup is travel start (+15s).
    const activePkg = makePkg("pkg-a", "bot-a", BASE_TIME);
    const counterViews = computeParcelViews({
      packages: [activePkg],
      bots: [activeBot],
      placements,
      townMap: POST_TOWN_MAP,
      now: BASE_TIME + 5_000,
    });
    expect(
      nextParcelUpdateAt({
        packages: [activePkg],
        bots: [activeBot],
        placements,
        townMap: POST_TOWN_MAP,
        views: counterViews,
        now: BASE_TIME + 5_000,
      }),
    ).toBe(BASE_TIME + 15_000);

    // During travel (+17s) -> returns `now` for continuous animation.
    const travelViews = computeParcelViews({
      packages: [activePkg],
      bots: [activeBot],
      placements,
      townMap: POST_TOWN_MAP,
      now: BASE_TIME + 17_000,
    });
    expect(
      nextParcelUpdateAt({
        packages: [activePkg],
        bots: [activeBot],
        placements,
        townMap: POST_TOWN_MAP,
        views: travelViews,
        now: BASE_TIME + 17_000,
      }),
    ).toBe(BASE_TIME + 17_000);

    // Delivered (+30s) -> sleeps until fade start (+175s).
    const deliveredViews = computeParcelViews({
      packages: [activePkg],
      bots: [activeBot],
      placements,
      townMap: POST_TOWN_MAP,
      now: BASE_TIME + 30_000,
    });
    expect(
      nextParcelUpdateAt({
        packages: [activePkg],
        bots: [activeBot],
        placements,
        townMap: POST_TOWN_MAP,
        views: deliveredViews,
        now: BASE_TIME + 30_000,
      }),
    ).toBe(BASE_TIME + 175_000);

    // Off recipient resting on counter at +5s -> skips +15s, sleeps until fade start (+175s).
    const offPkg = makePkg("pkg-bot-off", offBot.id, BASE_TIME);
    const offViews = computeParcelViews({
      packages: [offPkg],
      bots: [offBot],
      placements,
      townMap: POST_TOWN_MAP,
      now: BASE_TIME + 5_000,
    });
    expect(
      nextParcelUpdateAt({
        packages: [offPkg],
        bots: [offBot],
        placements,
        townMap: POST_TOWN_MAP,
        views: offViews,
        now: BASE_TIME + 5_000,
      }),
    ).toBe(BASE_TIME + 175_000);

    // Roster-only recipient is excluded entirely -> no views and no scheduled wakeup.
    const privatePkg = makePkg("pkg-bot-private", rosterOnlyBot.id, BASE_TIME);
    const privateViews = computeParcelViews({
      packages: [privatePkg],
      bots: [rosterOnlyBot],
      placements,
      townMap: POST_TOWN_MAP,
      now: BASE_TIME + 5_000,
    });
    expect(privateViews).toEqual([]);
    expect(
      nextParcelUpdateAt({
        packages: [privatePkg],
        bots: [rosterOnlyBot],
        placements,
        townMap: POST_TOWN_MAP,
        views: privateViews,
        now: BASE_TIME + 5_000,
      }),
    ).toBeNull();

    // Empty packages -> null.
    expect(
      nextParcelUpdateAt({
        packages: [],
        bots: [activeBot],
        placements,
        townMap: POST_TOWN_MAP,
        views: [],
        now: BASE_TIME,
      }),
    ).toBeNull();
  });
});
