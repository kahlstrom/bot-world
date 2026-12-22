import {
  BufferImageSource,
  Container,
  EventBoundary,
  FederatedPointerEvent,
  Graphics,
  Rectangle,
  Sprite,
  Text,
  Ticker,
} from "pixi.js";
import { describe, expect, it, vi } from "vitest";
import { createControlledSpriteCache } from "../../test/support/avatarSpriteFixtures.ts";
import { isSceneDepthSorted } from "../../test/support/environmentTestHelpers.ts";
import { findLeakedText } from "../../test/support/feedFixtures.ts";
import { fillColorsOf, strokeColorsOf } from "../../test/support/graphicsHelpers.ts";
import {
  FULL_CATALOG_TOWN_MAP,
  FULL_CATALOG_WORLD_LAYOUT,
  buildFullCatalogTownSpec,
  buildFullCatalogWorldLayout,
  withAssignedHomes,
} from "../../test/support/townFixtures.ts";
import type { OrganicSocialOverview } from "../server/organicSocial.ts";
import type { WorldBot, WorldSnapshot } from "../server/server.ts";
import {
  defaultAppearanceForBotId,
  type AvatarAppearance,
} from "../shared/avatar.ts";
import {
  AVATAR_SPRITE_ANCHOR,
  AVATAR_SPRITE_FOOT,
  AVATAR_SPRITE_FRAME,
  AVATAR_SPRITE_HEIGHT_SCALE,
  AVATAR_SPRITE_RACE_TARGET_HEIGHT,
  AVATAR_SPRITE_SCALE_MODE,
  formatAvatarBodyId,
  type AvatarBodyKey,
} from "./avatarArtSpec.ts";
import {
  avatarFootY,
  computeAvatarBadgeGeometry,
  createAvatarLayers,
  drawAvatar,
} from "./avatarDraw.ts";
import { resolveAvatarTargetRamps } from "./avatarPalette.ts";
import {
  computeAvatarSpriteMetrics,
  computeAvatarSpriteScale,
  measureSpriteOpaqueBounds,
} from "./avatarSpriteCache.ts";
import {
  applyCameraToProjection,
  DEFAULT_CAMERA_STATE,
  wheelZoomFactor,
  worldToScreen,
} from "./camera.ts";
import {
  fitGridProjection,
  screenToTile,
  tileDiamondPoints,
  tileKey,
  tileToScreen,
  worldScaleForProjection,
  type GridProjection,
  type TileCoord,
} from "./grid.ts";
import {
  buildZoneLabels,
  estimateTextWidth,
  layoutMarkerLabels,
  markerRadius,
  rectsIntersect,
  type LabelRect,
} from "./labelLayout.ts";
import { createMapEditorController } from "./mapEditor.ts";
import { computeParcelViews } from "./parcels.ts";
import {
  DEFAULT_WORLD_LAYOUT,
  createWorldLayoutFromTownMap,
  placeBots,
  type WorldLayout,
} from "./placement.ts";
import { drawPackagePileProp, drawUsageVaultProp } from "./propDraw.ts";
import { computeStrollIntervalMs, findTileRoute } from "./route.ts";
import { createTownLoader } from "./townClient.ts";
import {
  assignHomeBot,
  expandFreeformTown,
  expandTown,
  placeRoom,
  setFreeformFloorLook,
  stampRoom,
} from "./townEdits.ts";
import {
  DEFAULT_TOWN_MAP,
  isCampusTile,
  isTileInRect,
  rectTiles,
  roomRectsOfType,
  townMapRegions,
  type TownMap,
} from "./townMap.ts";
import {
  BLANK_ORGANIC_TOWN_SPEC,
  DEFAULT_FREEFORM_TOWN_SPEC,
  DEFAULT_TOWN_SPEC,
  compileTownSpec,
  type FreeformTownSpec,
} from "./townSpec.ts";
import { computeSpeechBubbleBoxLayout } from "./organicSocialView.ts";
import {
  DynamicWorldRenderer,
  WorldRenderer,
  buildWorldViewModel,
  formatUpdatedAgo,
  parseWorldSnapshot,
  type EditableBot,
} from "./render.ts";

vi.mock("./labelLayout.ts", { spy: true });
vi.mock("./parcels.ts", { spy: true });
vi.mock("./propDraw.ts", { spy: true });
vi.mock("./route.ts", { spy: true });
import {
  AVATAR_CLOTHING_PALETTE,
  AVATAR_HAIR_PALETTE,
  AVATAR_SKIN_PALETTE,
  FEED_STALE_MARKER_ALPHA,
  LEGEND_ORDER,
  MARKER_STROKE_COLOR,
  OFF_MARKER_ALPHA,
  STATE_COLORS,
  STATE_LABELS,
  STATE_VISUALS,
} from "./theme.ts";

const TEST_PROJECTION: GridProjection = {
  tileWidth: 64,
  tileHeight: 32,
  originX: 400,
  originY: 120,
};

function fitMapProjection(
  renderer: Pick<WorldRenderer, "getFooterHeight">,
  cols: number,
  rows: number,
  windowWidth: number,
  windowHeight: number,
): GridProjection {
  return fitGridProjection(cols, rows, windowWidth, windowHeight - renderer.getFooterHeight());
}

function makeWorldBot(
  overrides: Partial<WorldBot> & { readonly id: string; readonly name: string },
): WorldBot {
  return {
    avatar: { color: null, shape: null, version: null, photoKey: null },
    appearance: defaultAppearanceForBotId(overrides.id),
    state: "idle",
    since: 1_700_000_000_000,
    lastActivityAt: 1_700_000_000_000,
    peers: [],
    activity: null,
    activitySince: null,
    rosterOnly: false,
    ...overrides,
  };
}

function makeSnapshot(
  bots: readonly WorldBot[],
  generatedAt = 1_700_000_000_000,
): WorldSnapshot {
  return {
    generatedAt,
    feedStale: false,
    error: null,
    bots,
    packages: [],
  };
}

/** Compact 14x14 four-zone layout used by large-tile procedural framing and lounge-pair tests. */
const COMPACT_FOUR_ZONE_LAYOUT: WorldLayout = (() => {
  const zones = [
    { id: "work-a", kind: "work" as const, label: "Work A", tiles: rectTiles({ x: 1, y: 1, width: 4, height: 4 }) },
    { id: "work-b", kind: "work" as const, label: "Work B", tiles: rectTiles({ x: 8, y: 1, width: 4, height: 4 }) },
    { id: "lounge", kind: "lounge" as const, label: "Lounge", tiles: rectTiles({ x: 3, y: 6, width: 8, height: 3 }) },
    { id: "homes", kind: "homes" as const, label: "Homes", tiles: rectTiles({ x: 1, y: 10, width: 12, height: 3 }) },
  ];
  const workTiles = zones.filter((z) => z.kind === "work").flatMap((z) => z.tiles);
  const loungeTiles = zones.filter((z) => z.kind === "lounge").flatMap((z) => z.tiles);
  const loungeSpots: readonly TileCoord[] = [
    { x: 3, y: 6 },
    { x: 5, y: 6 },
    { x: 8, y: 6 },
    { x: 10, y: 6 },
    { x: 3, y: 8 },
    { x: 5, y: 8 },
    { x: 8, y: 8 },
    { x: 10, y: 8 },
  ];
  const homeTiles = zones.filter((z) => z.kind === "homes").flatMap((z) => z.tiles);
  return {
    cols: 14,
    rows: 14,
    zones,
    workTiles,
    loungeTiles,
    loungeSpots,
    homeTiles,
    stations: [
      ...workTiles.map((tile, i) => ({
        id: `desk-${i + 1}`,
        role: "work" as const,
        tile,
        itemId: `desk-${i + 1}`,
      })),
      ...loungeSpots.map((tile, i) => ({
        id: `rest-${i + 1}`,
        role: "rest" as const,
        tile,
        itemId: `rest-${i + 1}`,
      })),
      ...homeTiles.map((tile, i) => ({
        id: `bed-${i + 1}`,
        role: "sleep" as const,
        tile,
        itemId: `bed-${i + 1}`,
      })),
    ],
  };
})();

function makeCollaboratingPair(): readonly WorldBot[] {
  return [
    makeWorldBot({
      id: "bot-a",
      name: "Alpha",
      state: "collaborating",
      peers: [{ kind: "bot", id: "bot-b", name: "Beta" }],
    }),
    makeWorldBot({
      id: "bot-b",
      name: "Beta",
      state: "collaborating",
      peers: [{ kind: "bot", id: "bot-a", name: "Alpha" }],
    }),
  ];
}

function assertNoRectIntersections(
  items: readonly { readonly id: string; readonly rect: LabelRect }[],
): void {
  for (let i = 0; i < items.length; i += 1) {
    const a = items[i];
    if (a === undefined) continue;
    for (let j = i + 1; j < items.length; j += 1) {
      const b = items[j];
      if (b === undefined) continue;
      expect(
        rectsIntersect(a.rect, b.rect),
        `Expected labels "${a.id}" and "${b.id}" not to overlap`,
      ).toBe(false);
    }
  }
}

describe("formatUpdatedAgo", () => {
  it("formats elapsed seconds from generatedAt and clamps negative deltas to 0s", () => {
    const base = 1_700_000_000_000;
    expect(formatUpdatedAgo(base, base)).toBe("updated 0s ago");
    expect(formatUpdatedAgo(base, base - 3_000)).toBe("updated 0s ago");
    expect(formatUpdatedAgo(base, base + 5_900)).toBe("updated 5s ago");
    expect(formatUpdatedAgo(base, base + 75_000)).toBe("updated 75s ago");
  });
});

describe("buildWorldViewModel", () => {
  it("colors each bot by state, formats peers for collaborators, lists all 6 legend states, and formats updated-ago", () => {
    const generatedAt = 1_700_000_000_000;
    const snapshot: WorldSnapshot = {
      generatedAt,
      feedStale: false,
      error: null,
      bots: [
        makeWorldBot({ id: "bot-work", name: "Worker", state: "working" }),
        ...makeCollaboratingPair(),
        makeWorldBot({ id: "bot-wait", name: "Waiter", state: "waiting" }),
        makeWorldBot({ id: "bot-idle", name: "Idler", state: "idle" }),
        makeWorldBot({ id: "bot-off", name: "Sleeper", state: "off" }),
      ],
      packages: [],
    };

    const view = buildWorldViewModel(
      snapshot,
      DEFAULT_WORLD_LAYOUT,
      TEST_PROJECTION,
      generatedAt + 4_000,
    );

    const byId = new Map(view.markers.map((m) => [m.id, m]));
    expect(byId.get("bot-work")?.fillColor).toBe(STATE_COLORS.working);
    expect(byId.get("bot-a")?.fillColor).toBe(STATE_COLORS.collaborating);
    expect(byId.get("bot-wait")?.fillColor).toBe(STATE_COLORS.waiting);
    expect(byId.get("bot-idle")?.fillColor).toBe(STATE_COLORS.idle);
    expect(byId.get("bot-off")?.fillColor).toBe(STATE_COLORS.off);

    expect(byId.get("bot-a")?.peersText).toBe("with Beta");
    expect(byId.get("bot-b")?.peersText).toBe("with Alpha");
    expect(byId.get("bot-work")?.peersText).toBeNull();

    // One deduplicated collaboration link between Alpha and Beta.
    expect(view.links).toHaveLength(1);
    expect(view.links[0]?.fromId).toBe("bot-a");
    expect(view.links[0]?.toId).toBe("bot-b");

    // Legend lists all 6 states including feed-stale.
    expect(view.legend.map((row) => row.key)).toEqual(LEGEND_ORDER);
    const staleEntry = view.legend.find((row) => row.key === "feed-stale");
    expect(staleEntry?.active).toBe(false);
    expect(staleEntry?.color).toBe(STATE_COLORS["feed-stale"]);
    expect(view.updatedAgoText).toBe("updated 4s ago");
    expect(view.staleBanner).toBeNull();
  });

  it("shows a roster-only bot with name and marker only and surfaces the stale banner reason", () => {
    const privateBotId = "bot-private";
    const generatedAt = 1_700_000_000_000;
    const snapshot: WorldSnapshot = {
      generatedAt,
      feedStale: true,
      error: "Grok Bot heartbeat stale (95s old)",
      bots: [
        makeWorldBot({
          id: privateBotId,
          name: "QuietBot",
          state: "idle",
          rosterOnly: true,
          // Even if synthetic data attaches peers, renderer suppresses them for roster-only bots.
          peers: [{ kind: "bot", id: "bot-a", name: "Alpha" }],
        }),
        makeWorldBot({
          id: "bot-a",
          name: "Alpha",
          state: "collaborating",
          peers: [{ kind: "bot", id: privateBotId, name: "QuietBot" }],
        }),
      ],
      packages: [],
    };

    const view = buildWorldViewModel(
      snapshot,
      DEFAULT_WORLD_LAYOUT,
      TEST_PROJECTION,
      generatedAt + 95_000,
    );
    const privateMarker = view.markers.find((m) => m.id === privateBotId);
    const alphaMarker = view.markers.find((m) => m.id === "bot-a");

    expect(privateMarker?.name).toBe("QuietBot");
    expect(privateMarker?.fillColor).toBe(STATE_COLORS.idle);
    expect(privateMarker?.peersText).toBeNull();
    expect(alphaMarker?.peersText).toBeNull();
    expect(view.links).toEqual([]);

    const staleEntry = view.legend.find((row) => row.key === "feed-stale");
    expect(staleEntry?.active).toBe(true);
    expect(view.feedStale).toBe(true);
    expect(view.error).toBe("Grok Bot heartbeat stale (95s old)");
    expect(view.updatedAgoText).toBe("updated 95s ago");
    expect(view.staleBanner).toEqual({
      title: "FEED STALE — last known state",
      reason: "Grok Bot heartbeat stale (95s old)",
    });
  });

  it("adds and removes markers and links cleanly when the roster changes between polls", () => {
    const poll1: WorldSnapshot = {
      generatedAt: 1_700_000_000_000,
      feedStale: false,
      error: null,
      bots: makeCollaboratingPair(),
      packages: [],
    };
    const v1 = buildWorldViewModel(poll1, DEFAULT_WORLD_LAYOUT, TEST_PROJECTION);
    expect(v1.markers.map((m) => m.id).sort()).toEqual(["bot-a", "bot-b"]);
    expect(v1.links).toHaveLength(1);

    // Poll 2 adds bot-c.
    const poll2: WorldSnapshot = {
      ...poll1,
      generatedAt: 1_700_000_005_000,
      bots: [...poll1.bots, makeWorldBot({ id: "bot-c", name: "Gamma", state: "idle" })],
    };
    const v2 = buildWorldViewModel(poll2, DEFAULT_WORLD_LAYOUT, TEST_PROJECTION);
    expect(v2.markers.map((m) => m.id).sort()).toEqual(["bot-a", "bot-b", "bot-c"]);

    // Poll 3 removes bot-a; its marker and collaboration link disappear.
    const poll3: WorldSnapshot = {
      ...poll2,
      generatedAt: 1_700_000_010_000,
      bots: [
        makeWorldBot({ id: "bot-b", name: "Beta", state: "idle" }),
        makeWorldBot({ id: "bot-c", name: "Gamma", state: "idle" }),
      ],
    };
    const v3 = buildWorldViewModel(poll3, DEFAULT_WORLD_LAYOUT, TEST_PROJECTION);
    expect(v3.markers.map((m) => m.id).sort()).toEqual(["bot-b", "bot-c"]);
    expect(v3.links).toEqual([]);
  });

  it("lays out labels for 3+ clustered collaborating bots without overlapping each other or zone labels", () => {
    const snapshot: WorldSnapshot = {
      generatedAt: 1_700_000_000_000,
      feedStale: false,
      error: null,
      packages: [],
      bots: [
        makeWorldBot({
          id: "bot-pm",
          name: "Synth PM",
          state: "collaborating",
          peers: [
            { kind: "bot", id: "bot-arch", name: "Systems Architect" },
            { kind: "bot", id: "bot-reviewer", name: "Release Reviewer" },
            { kind: "bot", id: "bot-ux", name: "Design Lead" },
          ],
        }),
        makeWorldBot({
          id: "bot-arch",
          name: "Systems Architect",
          state: "collaborating",
          peers: [
            { kind: "bot", id: "bot-pm", name: "Synth PM" },
            { kind: "bot", id: "bot-reviewer", name: "Release Reviewer" },
          ],
        }),
        makeWorldBot({
          id: "bot-reviewer",
          name: "Release Reviewer",
          state: "collaborating",
          peers: [
            { kind: "bot", id: "bot-pm", name: "Synth PM" },
            { kind: "bot", id: "bot-arch", name: "Systems Architect" },
          ],
        }),
        makeWorldBot({
          id: "bot-ux",
          name: "Design Lead",
          state: "collaborating",
          peers: [{ kind: "bot", id: "bot-pm", name: "Synth PM" }],
        }),
        makeWorldBot({ id: "bot-lounge-1", name: "Lounge Watcher", state: "waiting" }),
        makeWorldBot({ id: "bot-lounge-2", name: "Lounge Idler", state: "idle" }),
        makeWorldBot({ id: "bot-home-1", name: "Night Sleeper", state: "off" }),
      ],
    };

    const projections: readonly GridProjection[] = [
      TEST_PROJECTION,
      fitGridProjection(DEFAULT_WORLD_LAYOUT.cols, DEFAULT_WORLD_LAYOUT.rows, 960, 640),
      fitGridProjection(DEFAULT_WORLD_LAYOUT.cols, DEFAULT_WORLD_LAYOUT.rows, 520, 360),
    ];

    for (const projection of projections) {
      const view = buildWorldViewModel(snapshot, DEFAULT_WORLD_LAYOUT, projection);
      expect(view.zoneLabels.length).toBe(DEFAULT_WORLD_LAYOUT.zones.length);
      expect(view.markers.length).toBe(snapshot.bots.length);

      const labelByBotId = layoutMarkerLabels(view.markers, view.zoneLabels, projection);
      const allLabels = [
        ...view.zoneLabels.map((z) => ({ id: `zone:${z.id}`, rect: z.rect })),
        ...view.markers.map((m) => {
          const placed = labelByBotId.get(m.id);
          if (placed === undefined) {
            throw new Error(`Expected laid-out label for ${m.id}`);
          }
          return { id: `bot:${m.id}`, rect: placed.rect };
        }),
      ];
      assertNoRectIntersections(allLabels);
    }
  });

  it("exposes one distinct home plot per bot even when bots are active", () => {
    const snapshot = makeSnapshot([
      makeWorldBot({ id: "bot-work", name: "Worker", state: "working" }),
      makeWorldBot({ id: "bot-idle", name: "Idler", state: "idle" }),
      makeWorldBot({ id: "bot-off", name: "Sleeper", state: "off" }),
    ]);
    const assignedLayout = createWorldLayoutFromTownMap(
      compileTownSpec(
        withAssignedHomes(buildFullCatalogTownSpec(8), ["bot-work", "bot-idle", "bot-off"]),
      ),
    );

    const view = buildWorldViewModel(snapshot, assignedLayout, TEST_PROJECTION);
    expect(view.homePlots).toHaveLength(3);

    const plotKeys = new Set(view.homePlots.map((plot) => tileKey(plot.tile)));
    expect(plotKeys.size).toBe(3);

    const offMarker = view.markers.find((m) => m.id === "bot-off");
    const offPlot = view.homePlots.find((p) => p.botId === "bot-off");
    expect(offPlot?.screen).toEqual(offMarker?.screen);
  });

  it("keeps state label, colour, cue, peers line, and legend counts unchanged when activity flips post-office -> null -> cafe, and never sends a roster-only bot to visit", () => {
    const privateBotId = "bot-private";
    const generatedAt = 1_700_000_000_000;
    const makeBotsWithActivity = (activity: WorldBot["activity"]): readonly WorldBot[] => [
      makeWorldBot({
        id: "bot-a",
        name: "Alpha",
        state: "collaborating",
        peers: [{ kind: "bot", id: "bot-b", name: "Beta" }],
        activity,
        activitySince: activity === null ? null : generatedAt - 10_000,
      }),
      makeWorldBot({
        id: "bot-b",
        name: "Beta",
        state: "collaborating",
        peers: [{ kind: "bot", id: "bot-a", name: "Alpha" }],
        activity: null,
        activitySince: null,
      }),
      makeWorldBot({
        id: "bot-worker",
        name: "Worker",
        state: "working",
        activity,
        activitySince: activity === null ? null : generatedAt - 5_000,
      }),
      makeWorldBot({
        id: privateBotId,
        name: "QuietBot",
        state: "idle",
        rosterOnly: true,
        activity: "post-office",
        activitySince: generatedAt - 1_000,
      }),
    ];

    const viewMail = buildWorldViewModel(
      makeSnapshot(makeBotsWithActivity("post-office"), generatedAt),
      FULL_CATALOG_WORLD_LAYOUT,
      TEST_PROJECTION,
      generatedAt,
    );
    const viewNull = buildWorldViewModel(
      makeSnapshot(makeBotsWithActivity(null), generatedAt),
      FULL_CATALOG_WORLD_LAYOUT,
      TEST_PROJECTION,
      generatedAt,
    );
    const viewCafe = buildWorldViewModel(
      makeSnapshot(makeBotsWithActivity("cafe"), generatedAt),
      FULL_CATALOG_WORLD_LAYOUT,
      TEST_PROJECTION,
      generatedAt,
    );

    const stripPosition = (marker: (typeof viewNull.markers)[number]) => ({
      id: marker.id,
      name: marker.name,
      state: marker.state,
      fillColor: marker.fillColor,
      cue: marker.cue,
      badgeText: marker.badgeText,
      alpha: marker.alpha,
      peersText: marker.peersText,
    });

    const byId = (view: typeof viewNull) =>
      new Map(view.markers.map((marker) => [marker.id, marker]));

    // Legend labels, colours, active flags and counts are identical across post-office -> null -> cafe.
    expect(viewMail.legend).toEqual(viewNull.legend);
    expect(viewCafe.legend).toEqual(viewNull.legend);

    // Marker visual identity (name, state, colour, cue, badge, alpha, peers line) is unchanged.
    for (const botId of ["bot-a", "bot-b", "bot-worker", privateBotId]) {
      const mMail = byId(viewMail).get(botId);
      const mNull = byId(viewNull).get(botId);
      const mCafe = byId(viewCafe).get(botId);
      if (mMail === undefined || mNull === undefined || mCafe === undefined) {
        throw new Error(`Expected marker for ${botId}`);
      }
      expect(stripPosition(mMail)).toEqual(stripPosition(mNull));
      expect(stripPosition(mCafe)).toEqual(stripPosition(mNull));
    }

    // Visiting bots move into the Post Office / Café slots while the roster-only bot never leaves the lounge.
    const alphaMail = byId(viewMail).get("bot-a");
    const alphaNull = byId(viewNull).get("bot-a");
    const alphaCafe = byId(viewCafe).get("bot-a");
    expect(FULL_CATALOG_WORLD_LAYOUT.postOfficeSlots).toContainEqual(alphaMail?.tile);
    expect(FULL_CATALOG_WORLD_LAYOUT.workTiles).toContainEqual(alphaNull?.tile);
    expect(FULL_CATALOG_WORLD_LAYOUT.cafeSlots).toContainEqual(alphaCafe?.tile);

    const privateMail = byId(viewMail).get(privateBotId);
    const privateNull = byId(viewNull).get(privateBotId);
    expect(privateMail?.tile).toEqual(privateNull?.tile);
    expect(FULL_CATALOG_WORLD_LAYOUT.loungeTiles).toContainEqual(privateMail?.tile);
    expect(privateMail?.peersText).toBeNull();
  });
});

describe("parseWorldSnapshot", () => {
  it("accepts a valid /api/world payload", () => {
    const appearance = defaultAppearanceForBotId("bot-1");
    const parsed = parseWorldSnapshot({
      generatedAt: 1_700_000_000_000,
      feedStale: false,
      error: null,
      bots: [
        {
          id: "bot-1",
          name: "SynthOne",
          avatar: { color: "#112233", shape: "circle", version: 2, photoKey: null },
          appearance,
          state: "working",
          since: 1_700_000_000_000,
          lastActivityAt: 1_700_000_000_000,
          peers: [{ kind: "bot", id: "bot-2", name: "SynthTwo" }],
          rosterOnly: false,
          provider: "grok",
          providerLabel: "Grok Bot",
        },
      ],
      providers: [
        {
          providerId: "grok",
          type: "grok",
          label: "Grok Bot",
          ok: true,
          stale: false,
          botCount: 1,
          lastUpdatedAt: 1_700_000_000_000,
        },
        {
          providerId: "orca",
          type: "orca",
          label: "Orca",
          ok: false,
          stale: true,
          botCount: 0,
          lastUpdatedAt: null,
          error: "Provider not registered",
        },
      ],
    });

    expect(parsed.bots).toHaveLength(1);
    expect(parsed.bots[0]?.state).toBe("working");
    expect(parsed.bots[0]?.appearance).toEqual(appearance);
    expect(parsed.bots[0]?.rosterOnly).toBe(false);
    expect(parsed.bots[0]?.provider).toBe("grok");
    expect(parsed.bots[0]?.providerLabel).toBe("Grok Bot");
    expect(parsed.providers).toHaveLength(2);
    expect(parsed.providers?.[1]?.error).toBe("Provider not registered");
  });

  it("preserves valid bot appearance from /api/world and rejects invalid appearance payloads", () => {
    const synthElfId = "bot-elf-synth";
    const appearance: AvatarAppearance = {
      race: "dark-elf",
      sex: "female",
      height: "tall",
      build: "slim",
      hair: "silver",
      skin: "pale",
      clothing: "violet",
    };

    const parsed = parseWorldSnapshot({
      generatedAt: 1_700_000_000_000,
      feedStale: false,
      error: null,
      bots: [
        {
          id: synthElfId,
          name: "Vespera",
          avatar: { color: null, shape: null, version: null, photoKey: null },
          appearance,
          state: "working",
          since: 1_700_000_000_000,
          lastActivityAt: 1_700_000_000_000,
          peers: [],
          rosterOnly: false,
        },
      ],
    });

    expect(parsed.bots[0]?.appearance).toEqual(appearance);

    expect(() =>
      parseWorldSnapshot({
        generatedAt: 1,
        feedStale: false,
        error: null,
        bots: [
          {
            id: "bot-bad-appearance",
            name: "BadAppearance",
            avatar: { color: null, shape: null, version: null, photoKey: null },
            appearance: { ...appearance, race: "orc" },
            state: "idle",
            since: null,
            lastActivityAt: null,
            peers: [],
            rosterOnly: false,
          },
        ],
      }),
    ).toThrow(/Invalid appearance\.race/i);

    expect(() =>
      parseWorldSnapshot({
        generatedAt: 1,
        feedStale: false,
        error: null,
        bots: [
          {
            id: "bot-missing-appearance",
            name: "MissingAppearance",
            avatar: { color: null, shape: null, version: null, photoKey: null },
            state: "idle",
            since: null,
            lastActivityAt: null,
            peers: [],
            rosterOnly: false,
          },
        ],
      }),
    ).toThrow(/Invalid appearance/i);
  });

  it("rejects malformed payloads, unknown states, and missing or non-boolean rosterOnly", () => {
    const appearance = defaultAppearanceForBotId("bot-1");
    expect(() => parseWorldSnapshot(null)).toThrow(/JSON object/i);
    expect(() =>
      parseWorldSnapshot({
        generatedAt: 1,
        feedStale: false,
        error: null,
        bots: [
          {
            id: "bot-1",
            name: "BadState",
            avatar: { color: null, shape: null, version: null, photoKey: null },
            state: "unknown-state",
            since: null,
            lastActivityAt: null,
            peers: [],
            rosterOnly: false,
          },
        ],
      }),
    ).toThrow(/Invalid bot shape/i);

    for (const badRosterOnly of [undefined, null, "true", "false", 0, 1, {}, []]) {
      const rawBot: Record<string, unknown> = {
        id: "bot-1",
        name: "BadRosterOnly",
        avatar: { color: null, shape: null, version: null, photoKey: null },
        appearance,
        state: "idle",
        since: null,
        lastActivityAt: null,
        peers: [],
      };
      if (badRosterOnly !== undefined) {
        rawBot.rosterOnly = badRosterOnly;
      }
      expect(() =>
        parseWorldSnapshot({
          generatedAt: 1,
          feedStale: false,
          error: null,
          bots: [rawBot],
        }),
      ).toThrow(/Invalid bot rosterOnly/i);
    }
  });

  it("parses valid activity, activitySince, and rosterOnly fields, suppresses roster-only visits and peers, and rejects unknown values", () => {
    const privateBotId = "bot-private";
    const appearance = defaultAppearanceForBotId("bot-1");
    const makeRawBot = (
      id: string,
      extra: Record<string, unknown>,
    ): Record<string, unknown> => ({
      id,
      name: id,
      avatar: { color: null, shape: null, version: null, photoKey: null },
      appearance,
      state: "working",
      since: 1_700_000_000_000,
      lastActivityAt: 1_700_000_000_000,
      peers: [],
      rosterOnly: false,
      ...extra,
    });

    const parsed = parseWorldSnapshot({
      generatedAt: 1_700_000_000_000,
      feedStale: false,
      error: null,
      bots: [
        makeRawBot("b-mail", {
          activity: "post-office",
          activitySince: 1_700_000_001_000,
          peers: [
            { kind: "bot", id: "b-cafe", name: "CafeBot" },
            { kind: "bot", id: privateBotId, name: "QuietBot" },
          ],
        }),
        makeRawBot("b-cafe", { activity: "cafe", activitySince: 1_700_000_002_000 }),
        makeRawBot("b-review", { activity: "review-desk", activitySince: 1_700_000_003_000 }),
        makeRawBot("b-library", { activity: "library", activitySince: 1_700_000_003_100 }),
        makeRawBot("b-clock", { activity: "clock-tower", activitySince: 1_700_000_003_200 }),
        makeRawBot("b-gym", { activity: "gym", activitySince: 1_700_000_003_300 }),
        makeRawBot("b-none", { activity: null, activitySince: null }),
        makeRawBot(privateBotId, {
          state: "idle",
          rosterOnly: true,
          peers: [{ kind: "bot", id: "b-mail", name: "MailBot" }],
          activity: "post-office",
          activitySince: 1_700_000_004_000,
        }),
      ],
    });

    expect(parsed.bots.map((b) => [b.id, b.activity, b.activitySince, b.rosterOnly])).toEqual([
      ["b-mail", "post-office", 1_700_000_001_000, false],
      ["b-cafe", "cafe", 1_700_000_002_000, false],
      ["b-review", "review-desk", 1_700_000_003_000, false],
      ["b-library", "library", 1_700_000_003_100, false],
      ["b-clock", "clock-tower", 1_700_000_003_200, false],
      ["b-gym", "gym", 1_700_000_003_300, false],
      ["b-none", null, null, false],
      [privateBotId, null, null, true],
    ]);
    expect(parsed.bots.find((b) => b.id === privateBotId)?.peers).toEqual([]);
    expect(parsed.bots.find((b) => b.id === "b-mail")?.peers).toEqual([
      { kind: "bot", id: "b-cafe", name: "CafeBot" },
    ]);
    expect(parsed.packages).toEqual([]);

    for (const badActivity of ["workshop", "mailroom", "qa-desk", "", 123, true, {}]) {
      expect(() =>
        parseWorldSnapshot({
          generatedAt: 1,
          feedStale: false,
          error: null,
          bots: [makeRawBot("bad-act", { activity: badActivity, activitySince: null })],
        }),
      ).toThrow(/Invalid bot activity/i);
    }

    expect(() =>
      parseWorldSnapshot({
        generatedAt: 1,
        feedStale: false,
        error: null,
        bots: [
          makeRawBot("bad-peer", {
            peers: [{ kind: "external-job", id: "job-1", name: "job-1" }],
          }),
        ],
      }),
    ).toThrow(/Unknown peer kind/i);

    for (const badSince of ["1700000000000", Number.NaN, Number.POSITIVE_INFINITY, true, {}]) {
      expect(() =>
        parseWorldSnapshot({
          generatedAt: 1,
          feedStale: false,
          error: null,
          bots: [makeRawBot("bad-since", { activity: "cafe", activitySince: badSince })],
        }),
      ).toThrow(/Invalid bot activitySince/i);
    }
  });

  it("parses packages as an optional-tolerant field defaulting to [], drops roster-only packages, and rejects malformed packages", () => {
    const privateBotId = "bot-private";
    const appearance = defaultAppearanceForBotId("bot-a");
    const makeRawBot = (id: string, rosterOnly: boolean): Record<string, unknown> => ({
      id,
      name: id,
      avatar: { color: null, shape: null, version: null, photoKey: null },
      appearance,
      state: "idle",
      since: 1_700_000_000_000,
      lastActivityAt: 1_700_000_000_000,
      peers: [],
      rosterOnly,
    });

    const omitted = parseWorldSnapshot({
      generatedAt: 1_700_000_000_000,
      feedStale: false,
      error: null,
      bots: [],
    });
    expect(omitted.packages).toEqual([]);

    const secretSentinel = "SUPER_SECRET_PACKAGE_TEXT_991";
    const withPackages = parseWorldSnapshot({
      generatedAt: 1_700_000_000_000,
      feedStale: false,
      error: null,
      bots: [
        makeRawBot("bot-a", false),
        makeRawBot("bot-b", false),
        makeRawBot(privateBotId, true),
      ],
      packages: [
        {
          id: "pkg-01234567",
          toBotId: "bot-b",
          receivedAt: 1_699_999_980_000,
          text: secretSentinel,
          content: secretSentinel,
          body: secretSentinel,
          richText: secretSentinel,
          lastEntry: secretSentinel,
          prompt: secretSentinel,
          response: secretSentinel,
        },
        {
          id: "pkg-private-2",
          toBotId: privateBotId,
          receivedAt: 1_699_999_990_000,
          text: secretSentinel,
        },
      ],
    });
    expect(withPackages.packages).toEqual([
      {
        id: "pkg-01234567",
        toBotId: "bot-b",
        receivedAt: 1_699_999_980_000,
      },
    ]);
    expect(
      findLeakedText(
        withPackages.packages,
        new Set(["text", "content", "body", "richText", "lastEntry", "prompt", "response"]),
        secretSentinel,
      ),
    ).toEqual([]);

    for (const badPackages of [null, "not-an-array", 123, {}]) {
      expect(() =>
        parseWorldSnapshot({
          generatedAt: 1,
          feedStale: false,
          error: null,
          bots: [],
          packages: badPackages,
        }),
      ).toThrow(/Invalid packages field/i);
    }

    for (const badEntry of [
      null,
      {},
      { id: "", toBotId: "b", receivedAt: 1 },
      { id: "pkg-1", toBotId: "", receivedAt: 1 },
      { id: "pkg-1", toBotId: "b", receivedAt: Number.NaN },
      { id: "pkg-1", toBotId: "b", receivedAt: "1000" },
      { id: "pkg-1", fromBotId: "a", toBotId: "b", sentAt: 1 },
    ]) {
      expect(() =>
        parseWorldSnapshot({
          generatedAt: 1,
          feedStale: false,
          error: null,
          bots: [],
          packages: [badEntry],
        }),
      ).toThrow(/Invalid package/i);
    }
  });

  it("parses optional mode and townRevision fields and rejects invalid values", () => {
    const base = {
      generatedAt: 1_760_000_000_000,
      feedStale: false,
      error: null,
      bots: [],
    };

    const omitted = parseWorldSnapshot(base);
    expect(Object.hasOwn(omitted, "mode")).toBe(false);
    expect(Object.hasOwn(omitted, "townRevision")).toBe(false);

    const organic = parseWorldSnapshot({ ...base, mode: "organic", townRevision: 4 });
    expect(organic.mode).toBe("organic");
    expect(organic.townRevision).toBe(4);

    const classic = parseWorldSnapshot({ ...base, mode: "classic", townRevision: 0 });
    expect(classic.mode).toBe("classic");
    expect(classic.townRevision).toBe(0);

    expect(() => parseWorldSnapshot({ ...base, mode: "sandbox" })).toThrow(/mode/i);
    expect(() => parseWorldSnapshot({ ...base, townRevision: -1 })).toThrow(/townRevision/i);
    expect(() => parseWorldSnapshot({ ...base, townRevision: 1.5 })).toThrow(/townRevision/i);
    expect(() => parseWorldSnapshot({ ...base, townRevision: "2" })).toThrow(/townRevision/i);
  });
});

describe("WorldRenderer incremental updates", () => {
  it("reuses marker objects and static environment nodes across polls, updates updatedText in place on refreshClock, and rebuilds legend rows only on count/stale change", () => {
    const stage = new Container();
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT);

    try {
      const { floorLayer, sceneLayer, signLayer, labelLayer, hudLayer } = getWorldLayers(stage);

      const hudPanel = hudLayer.children[0];
      const hudTitle = hudLayer.children[1];
      const hudUpdatedText = hudLayer.children[2];
      const hudLegendRowsLayer = hudLayer.children[3];
      if (!(hudUpdatedText instanceof Text) || !(hudLegendRowsLayer instanceof Container)) {
        throw new Error("Expected HUD updated text and legend rows container");
      }

      const initialStaticSceneNodes = sceneLayer.children.filter((c) => !c.label.startsWith("bot:"));
      expect(initialStaticSceneNodes.length).toBeGreaterThan(0);
      const initialFloorGraphics = floorLayer.children[0];
      const initialSignChildren = [...signLayer.children];

      const baseTime = 1_700_000_000_000;
      const snapshot1: WorldSnapshot = {
        generatedAt: baseTime,
        feedStale: false,
        error: null,
        bots: [
          makeWorldBot({ id: "bot-a", name: "Alpha", state: "working" }),
          makeWorldBot({ id: "bot-b", name: "Beta", state: "idle" }),
        ],
        packages: [],
      };

      renderer.render(snapshot1, baseTime + 1_000);
      expect(botMarkersInScene(sceneLayer)).toHaveLength(2);
      expect(hudUpdatedText.text).toBe("updated 1s ago");

      const firstDots = botMarkersInScene(sceneLayer);
      const firstLabels = [...labelLayer.children];
      const firstLegendChildren = [...hudLegendRowsLayer.children];

      // refreshClock updates only updatedText.text without replacing any HUD or legend children.
      renderer.refreshClock(baseTime + 7_000);
      expect(hudUpdatedText.text).toBe("updated 7s ago");
      expect(hudLayer.children[0]).toBe(hudPanel);
      expect(hudLayer.children[1]).toBe(hudTitle);
      expect(hudLayer.children[2]).toBe(hudUpdatedText);
      expect([...hudLegendRowsLayer.children]).toEqual(firstLegendChildren);

      // Re-rendering with same bot ids and same state counts reuses marker objects, static environment, and legend rows.
      renderer.render(
        {
          generatedAt: baseTime + 5_000,
          feedStale: false,
          error: null,
          bots: [
            makeWorldBot({ id: "bot-a", name: "Alpha Renamed", state: "working" }),
            makeWorldBot({ id: "bot-b", name: "Beta", state: "idle" }),
          ],
          packages: [],
        },
        baseTime + 8_000,
      );
      expect(botMarkersInScene(sceneLayer)).toHaveLength(2);
      expect(new Set(botMarkersInScene(sceneLayer))).toEqual(new Set(firstDots));
      expect(
        new Set(sceneLayer.children.filter((c) => !c.label.startsWith("bot:"))),
      ).toEqual(new Set(initialStaticSceneNodes));
      expect(floorLayer.children[0]).toBe(initialFloorGraphics);
      expect([...signLayer.children]).toEqual(initialSignChildren);
      expect(new Set(labelLayer.children)).toEqual(new Set(firstLabels));
      expect([...hudLegendRowsLayer.children]).toEqual(firstLegendChildren);

      // Adding a bot creates objects only for the new id and rebuilds legend rows (counts changed).
      renderer.render(
        {
          generatedAt: baseTime + 10_000,
          feedStale: false,
          error: null,
          bots: [
            makeWorldBot({ id: "bot-a", name: "Alpha Renamed", state: "working" }),
            makeWorldBot({ id: "bot-b", name: "Beta", state: "idle" }),
            makeWorldBot({ id: "bot-c", name: "Gamma", state: "waiting" }),
          ],
          packages: [],
        },
        baseTime + 11_000,
      );
      expect(botMarkersInScene(sceneLayer)).toHaveLength(3);
      for (const dot of firstDots) {
        expect(botMarkersInScene(sceneLayer)).toContain(dot);
      }
      expect(hudLegendRowsLayer.children[0]).not.toBe(firstLegendChildren[0]);

      // Removing bot-a destroys its nodes and keeps bot-b and bot-c.
      renderer.render(
        {
          generatedAt: baseTime + 15_000,
          feedStale: false,
          error: null,
          bots: [
            makeWorldBot({ id: "bot-b", name: "Beta", state: "idle" }),
            makeWorldBot({ id: "bot-c", name: "Gamma", state: "waiting" }),
          ],
          packages: [],
        },
        baseTime + 16_000,
      );
      expect(botMarkersInScene(sceneLayer)).toHaveLength(2);
      expect(labelLayer.children).toHaveLength(4);
    } finally {
      renderer.destroy();
    }
  });

  it("draws static procedural floors with no home-plot diamonds and keeps assigned home plots across adds and removes", () => {
    const firstId = "bot-first";
    const secondId = "bot-second";
    const compactLayout: WorldLayout = {
      cols: 6,
      rows: 6,
      zones: [
        { id: "work-a", kind: "work", label: "Work A", tiles: [{ x: 0, y: 0 }] },
        { id: "work-b", kind: "work", label: "Work B", tiles: [{ x: 2, y: 0 }] },
        {
          id: "lounge",
          kind: "lounge",
          label: "Lounge",
          tiles: [
            { x: 0, y: 2 },
            { x: 1, y: 2 },
          ],
        },
        {
          id: "homes",
          kind: "homes",
          label: "Homes",
          tiles: [
            { x: 0, y: 4 },
            { x: 1, y: 4 },
          ],
        },
      ],
      workTiles: [
        { x: 0, y: 0 },
        { x: 2, y: 0 },
      ],
      loungeTiles: [
        { x: 0, y: 2 },
        { x: 1, y: 2 },
      ],
      loungeSpots: [{ x: 0, y: 2 }],
      homeTiles: [
        { x: 0, y: 4 },
        { x: 1, y: 4 },
      ],
      stations: [
        { id: "desk-1", role: "work", tile: { x: 0, y: 0 }, itemId: "desk-1" },
        { id: "desk-2", role: "work", tile: { x: 2, y: 0 }, itemId: "desk-2" },
        { id: "rest-1", role: "rest", tile: { x: 0, y: 2 }, itemId: "rest-1" },
        {
          id: "bed-1",
          role: "sleep",
          tile: { x: 0, y: 4 },
          itemId: "bed-1",
          assignedBotId: secondId,
        },
        {
          id: "bed-2",
          role: "sleep",
          tile: { x: 1, y: 4 },
          itemId: "bed-2",
          assignedBotId: firstId,
        },
      ],
    };

    const stage = new Container();
    const renderer = new WorldRenderer(stage, compactLayout);
    try {
      const { floorLayer, sceneLayer } = getWorldLayers(stage);
      const floorGraphics = floorLayer.children[0];
      if (!(floorGraphics instanceof Graphics)) {
        throw new Error("Expected static floor Graphics");
      }

      // Single static floor layer is drawn once on construction (no home-plot diamond child).
      expect(floorLayer.children).toHaveLength(1);
      const initialFloorInstructionCount = floorGraphics.context.instructions.length;
      expect(initialFloorInstructionCount).toBeGreaterThan(0);

      const baseTime = 1_700_000_000_000;

      // Poll 1: only secondId (off). Floor layer is unchanged and secondId stands on its assigned home plot.
      renderer.render(
        makeSnapshot([makeWorldBot({ id: secondId, name: "Second", state: "off" })], baseTime),
        baseTime,
      );
      expect(floorGraphics.context.instructions.length).toBe(initialFloorInstructionCount);
      const secondDot = botMarkersInScene(sceneLayer)[0];
      if (secondDot === undefined) {
        throw new Error("Expected dot for secondId");
      }
      const secondPos1: TileCoord = { x: secondDot.position.x, y: secondDot.position.y };

      // Poll 2: add firstId (smaller id). secondId's assigned home plot stays put.
      renderer.render(
        makeSnapshot(
          [
            makeWorldBot({ id: firstId, name: "First", state: "off" }),
            makeWorldBot({ id: secondId, name: "Second", state: "off" }),
          ],
          baseTime + 5_000,
        ),
        baseTime + 5_000,
      );
      expect({ x: secondDot.position.x, y: secondDot.position.y }).toEqual(secondPos1);
      const firstDot = botMarkersInScene(sceneLayer).find((child) => child !== secondDot);
      if (firstDot === undefined) {
        throw new Error("Expected dot for firstId");
      }
      const firstPos2: TileCoord = { x: firstDot.position.x, y: firstDot.position.y };
      expect(firstPos2).not.toEqual(secondPos1);

      // Poll 3: remove secondId. firstId's assigned home plot stays put.
      renderer.render(
        makeSnapshot([makeWorldBot({ id: firstId, name: "First", state: "off" })], baseTime + 10_000),
        baseTime + 10_000,
      );
      expect({ x: firstDot.position.x, y: firstDot.position.y }).toEqual(firstPos2);

      // Poll 4: add unassigned newcomer (off). firstId stays put; newcomer sleeps in the lounge (not secondId's home).
      renderer.render(
        makeSnapshot(
          [
            makeWorldBot({ id: firstId, name: "First", state: "off" }),
            makeWorldBot({ id: "bot-newcomer", name: "Newcomer", state: "off" }),
          ],
          baseTime + 15_000,
        ),
        baseTime + 15_000,
      );
      expect({ x: firstDot.position.x, y: firstDot.position.y }).toEqual(firstPos2);
      const newcomerDot = botMarkersInScene(sceneLayer).find((child) => child !== firstDot);
      if (newcomerDot === undefined) {
        throw new Error("Expected dot for newcomer");
      }
      expect({ x: newcomerDot.position.x, y: newcomerDot.position.y }).not.toEqual(secondPos1);
      const loungeScreen = tileToScreen(
        { x: 0, y: 2 },
        fitMapProjection(renderer, compactLayout.cols, compactLayout.rows, 960, 640),
      );
      expect(newcomerDot.position.x).toBeCloseTo(loungeScreen.x, 5);
      expect(newcomerDot.position.y).toBeCloseTo(loungeScreen.y, 5);

      // Poll 5: empty roster removes all bot markers while leaving the static floor untouched.
      renderer.render(makeSnapshot([], baseTime + 20_000), baseTime + 20_000);
      expect(botMarkersInScene(sceneLayer)).toHaveLength(0);
      expect(floorGraphics.context.instructions.length).toBe(initialFloorInstructionCount);
    } finally {
      renderer.destroy();
    }
  });
});

function createManualTicker(): {
  readonly ticker: Ticker;
  readonly advance: (totalMs: number, stepMs?: number) => void;
} {
  const ticker = new Ticker();
  ticker.autoStart = false;
  let now = 1_000;
  // Prime ticker.lastTime without running any registered listeners yet.
  ticker.update(now);

  const advance = (totalMs: number, stepMs = 50): void => {
    let remaining = totalMs;
    while (remaining > 0) {
      const chunk = Math.min(stepMs, remaining);
      now += chunk;
      ticker.update(now);
      remaining -= chunk;
    }
  };

  return { ticker, advance };
}

function getWorldLayers(stage: Container): {
  readonly root: Container;
  readonly floorLayer: Container;
  readonly gatheringHighlightLayer: Graphics;
  readonly linkLayer: Graphics;
  readonly sceneLayer: Container;
  readonly leaderLayer: Graphics;
  readonly signLayer: Container;
  readonly labelLayer: Container;
  readonly bubbleLayer: Container;
  readonly hudLayer: Container;
} {
  const root = stage.children[0];
  if (!(root instanceof Container)) {
    throw new Error("Expected root Container");
  }
  const floorLayer = root.children[0];
  const gatheringHighlightLayer = root.children[1];
  const linkLayer = root.children[2];
  const sceneLayer = root.children[3];
  const leaderLayer = root.children[4];
  const signLayer = root.children[5];
  const labelLayer = root.children[6];
  const bubbleLayer = root.children[7];
  const hudLayer = root.children[8];
  if (
    !(floorLayer instanceof Container) ||
    !(gatheringHighlightLayer instanceof Graphics) ||
    !(linkLayer instanceof Graphics) ||
    !(sceneLayer instanceof Container) ||
    !(leaderLayer instanceof Graphics) ||
    !(signLayer instanceof Container) ||
    !(labelLayer instanceof Container) ||
    !(bubbleLayer instanceof Container) ||
    !(hudLayer instanceof Container)
  ) {
    throw new Error("Expected world renderer layer hierarchy");
  }
  return {
    root,
    floorLayer,
    gatheringHighlightLayer,
    linkLayer,
    sceneLayer,
    leaderLayer,
    signLayer,
    labelLayer,
    bubbleLayer,
    hudLayer,
  };
}

function botMarkersInScene(sceneLayer: Container): Container[] {
  return sceneLayer.children.filter(
    (child): child is Container => child instanceof Container && child.label.startsWith("bot:"),
  );
}

function findTextChild(layer: Container, text: string): Text {
  for (const child of layer.children) {
    if (child instanceof Text && child.text === text) {
      return child;
    }
  }
  throw new Error(`Expected Text child with text "${text}"`);
}

describe("WorldRenderer walking motion", () => {
  it("moves dots, name/peers labels, and collaboration lines together on state change and lands on placed tiles", () => {
    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const renderer = new WorldRenderer(stage, FULL_CATALOG_WORLD_LAYOUT, ticker);
    const projection = fitMapProjection(
      renderer,
      FULL_CATALOG_WORLD_LAYOUT.cols,
      FULL_CATALOG_WORLD_LAYOUT.rows,
      960,
      640,
    );

    try {
      const { linkLayer, sceneLayer, labelLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;

      // Poll 1: Alpha idle in lounge, Beta off at home.
      const snapshot1 = makeSnapshot(
        [
          makeWorldBot({ id: "bot-a", name: "Alpha", state: "idle" }),
          makeWorldBot({ id: "bot-b", name: "Beta", state: "off" }),
        ],
        baseTime,
      );
      renderer.render(snapshot1, baseTime);

      const view1 = buildWorldViewModel(snapshot1, FULL_CATALOG_WORLD_LAYOUT, projection, baseTime);
      const startA = view1.markers.find((m) => m.id === "bot-a")?.screen;
      const startB = view1.markers.find((m) => m.id === "bot-b")?.screen;
      if (startA === undefined || startB === undefined) {
        throw new Error("Expected initial markers for Alpha and Beta");
      }

      const dotA = findMarkerAtScreen(sceneLayer, startA).container;
      const dotB = findMarkerAtScreen(sceneLayer, startB).container;

      const nameLabelA = findTextChild(labelLayer, "Alpha");
      const nameLabelB = findTextChild(labelLayer, "Beta");
      const startLabelAPos = { x: nameLabelA.position.x, y: nameLabelA.position.y };

      // Poll 2: Alpha and Beta both switch to collaborating at the meeting table.
      const snapshot2 = makeSnapshot(makeCollaboratingPair(), baseTime + 5_000);
      renderer.render(snapshot2, baseTime + 5_000);

      const view2 = buildWorldViewModel(
        snapshot2,
        FULL_CATALOG_WORLD_LAYOUT,
        projection,
        baseTime + 5_000,
        undefined,
        { currentTiles: new Map(view1.markers.map((m) => [m.id, m.tile])) },
      );
      const targetA = view2.markers.find((m) => m.id === "bot-a");
      const targetB = view2.markers.find((m) => m.id === "bot-b");
      if (targetA === undefined || targetB === undefined) {
        throw new Error("Expected target markers for Alpha and Beta");
      }

      // Immediately after render (0 ms elapsed), neither dot has jumped to its target yet.
      expect(dotA.position.x).toBeCloseTo(startA.x, 5);
      expect(dotA.position.y).toBeCloseTo(startA.y, 5);
      expect(dotB.position.x).toBeCloseTo(startB.x, 5);
      expect(dotB.position.y).toBeCloseTo(startB.y, 5);

      const peersLabelA = findTextChild(labelLayer, "with Beta");
      const peersLabelB = findTextChild(labelLayer, "with Alpha");
      expect(peersLabelA.visible).toBe(true);
      expect(peersLabelB.visible).toBe(true);

      // Advance partway through the walk (500 ms).
      advance(500);
      const midA = { x: dotA.position.x, y: dotA.position.y };
      const midB = { x: dotB.position.x, y: dotB.position.y };

      // Both dots moved away from start and have not reached target yet.
      expect(Math.hypot(midA.x - startA.x, midA.y - startA.y)).toBeGreaterThan(1);
      expect(Math.hypot(midA.x - targetA.screen.x, midA.y - targetA.screen.y)).toBeGreaterThan(1);
      expect(Math.hypot(midB.x - startB.x, midB.y - startB.y)).toBeGreaterThan(1);
      expect(Math.hypot(midB.x - targetB.screen.x, midB.y - targetB.screen.y)).toBeGreaterThan(1);

      // Name and peers labels moved along with the walking dot.
      expect(
        Math.hypot(nameLabelA.position.x - startLabelAPos.x, nameLabelA.position.y - startLabelAPos.y),
      ).toBeGreaterThan(1);
      expect(peersLabelA.position.x).toBeCloseTo(nameLabelA.position.x, 5);
      expect(peersLabelA.position.y).toBeCloseTo(nameLabelA.position.y + 16, 5);
      expect(peersLabelB.position.x).toBeCloseTo(nameLabelB.position.x, 5);
      expect(peersLabelB.position.y).toBeCloseTo(nameLabelB.position.y + 16, 5);

      // Collaboration line connects the live mid-walk screen positions of both dots.
      const midLinkBounds = linkLayer.getLocalBounds();
      expect(midLinkBounds.minX).toBeCloseTo(Math.min(midA.x, midB.x) - 1, 2);
      expect(midLinkBounds.maxX).toBeCloseTo(Math.max(midA.x, midB.x) + 1, 2);
      expect(midLinkBounds.minY).toBeCloseTo(Math.min(midA.y, midB.y) - 1, 2);
      expect(midLinkBounds.maxY).toBeCloseTo(Math.max(midA.y, midB.y) + 1, 2);

      // Advance to the 8 s route ceiling: dots, labels, and collaboration line arrive on the exact placed tiles.
      advance(7_500);
      expect(dotA.position.x).toBeCloseTo(targetA.screen.x, 5);
      expect(dotA.position.y).toBeCloseTo(targetA.screen.y, 5);
      expect(dotB.position.x).toBeCloseTo(targetB.screen.x, 5);
      expect(dotB.position.y).toBeCloseTo(targetB.screen.y, 5);

      const radius = markerRadius(projection);
      const targetMarkerInputs = view2.markers.map((marker) => {
        const layers = createAvatarLayers();
        const metrics = drawAvatar(layers, marker.appearance, radius);
        layers.root.destroy({ children: true });
        return {
          ...marker,
          metrics,
          badgeGlyph: marker.badgeText,
        };
      });
      const targetLabels = layoutMarkerLabels(
        targetMarkerInputs,
        view2.zoneLabels,
        projection,
        FULL_CATALOG_WORLD_LAYOUT,
      );
      const targetLabelA = targetLabels.get("bot-a");
      if (targetLabelA === undefined) {
        throw new Error("Expected laid-out target label for Alpha");
      }

      expect(nameLabelA.position.x).toBeCloseTo(
        targetLabelA.rect.x + targetLabelA.rect.width / 2,
        5,
      );
      expect(nameLabelA.position.y).toBeCloseTo(targetLabelA.rect.y + 1, 5);
      expect(peersLabelA.position.x).toBeCloseTo(
        targetLabelA.rect.x + targetLabelA.rect.width / 2,
        5,
      );
      expect(peersLabelA.position.y).toBeCloseTo(targetLabelA.rect.y + 17, 5);

      const finalLinkBounds = linkLayer.getLocalBounds();
      expect(finalLinkBounds.minX).toBeCloseTo(Math.min(targetA.screen.x, targetB.screen.x) - 1, 2);
      expect(finalLinkBounds.maxX).toBeCloseTo(Math.max(targetA.screen.x, targetB.screen.x) + 1, 2);
      expect(finalLinkBounds.minY).toBeCloseTo(Math.min(targetA.screen.y, targetB.screen.y) - 1, 2);
      expect(finalLinkBounds.maxY).toBeCloseTo(Math.max(targetA.screen.y, targetB.screen.y) + 1, 2);
    } finally {
      renderer.destroy();
      ticker.destroy();
    }
  });

  it("retargets mid-walk without snapping, places new bots at target, destroys removed bots immediately, and preserves sticky homes", () => {
    const assignedLayout = createWorldLayoutFromTownMap(
      compileTownSpec(withAssignedHomes(DEFAULT_TOWN_SPEC(), ["bot-a"])),
    );
    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const renderer = new WorldRenderer(stage, assignedLayout, ticker);
    const projection = fitMapProjection(
      renderer,
      assignedLayout.cols,
      assignedLayout.rows,
      960,
      640,
    );

    try {
      const { sceneLayer, labelLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;

      // Poll 1: bot-a starts working. Record its assigned home plot.
      const snap1 = makeSnapshot(
        [makeWorldBot({ id: "bot-a", name: "Alpha", state: "working" })],
        baseTime,
      );
      renderer.render(snap1, baseTime);
      const view1 = buildWorldViewModel(snap1, assignedLayout, projection, baseTime);
      const stickyHomeA = view1.homePlots.find((plot) => plot.botId === "bot-a");
      if (stickyHomeA === undefined) {
        throw new Error("Expected initial home plot for bot-a");
      }
      const dotA = botMarkersInScene(sceneLayer)[0];
      if (dotA === undefined) {
        throw new Error("Expected dot for bot-a");
      }

      // Poll 2: bot-a heads off to its home plot.
      const snap2 = makeSnapshot(
        [makeWorldBot({ id: "bot-a", name: "Alpha", state: "off" })],
        baseTime + 5_000,
      );
      renderer.render(snap2, baseTime + 5_000);
      advance(500);
      const midPos = { x: dotA.position.x, y: dotA.position.y };
      expect(Math.hypot(midPos.x - stickyHomeA.screen.x, midPos.y - stickyHomeA.screen.y)).toBeGreaterThan(
        1,
      );

      // Poll 3 (mid-walk): retarget bot-a to idle (lounge) and add bot-new (working).
      const snap3 = makeSnapshot(
        [
          makeWorldBot({ id: "bot-a", name: "Alpha", state: "idle" }),
          makeWorldBot({ id: "bot-new", name: "Newcomer", state: "working" }),
        ],
        baseTime + 10_000,
      );
      renderer.render(snap3, baseTime + 10_000);

      // Retargeted bot-a starts from its exact mid-walk position (no snap).
      expect(dotA.position.x).toBeCloseTo(midPos.x, 5);
      expect(dotA.position.y).toBeCloseTo(midPos.y, 5);

      // New bot appears immediately at its target tile (no walk-in).
      const view3 = buildWorldViewModel(
        snap3,
        assignedLayout,
        projection,
        baseTime + 10_000,
      );
      const targetNew = view3.markers.find((m) => m.id === "bot-new")?.screen;
      const targetALounge = view3.markers.find((m) => m.id === "bot-a")?.screen;
      if (targetNew === undefined || targetALounge === undefined) {
        throw new Error("Expected target markers for bot-a and bot-new");
      }
      const dotNew = botMarkersInScene(sceneLayer).find((child) => child !== dotA);
      if (dotNew === undefined) {
        throw new Error("Expected dot for bot-new");
      }
      expect(dotNew.position.x).toBeCloseTo(targetNew.x, 5);
      expect(dotNew.position.y).toBeCloseTo(targetNew.y, 5);

      const newNameLabel = findTextChild(labelLayer, "Newcomer");

      // Advance along the new route out of the office aisle: bot-a moves closer to its lounge target.
      advance(2_000);
      const distBefore = Math.hypot(targetALounge.x - midPos.x, targetALounge.y - midPos.y);
      const distAfter = Math.hypot(
        targetALounge.x - dotA.position.x,
        targetALounge.y - dotA.position.y,
      );
      expect(distAfter).toBeLessThan(distBefore);

      // Start walking bot-new, then remove it mid-walk: its nodes must be destroyed immediately.
      renderer.render(
        makeSnapshot(
          [
            makeWorldBot({ id: "bot-a", name: "Alpha", state: "idle" }),
            makeWorldBot({ id: "bot-new", name: "Newcomer", state: "off" }),
          ],
          baseTime + 15_000,
        ),
        baseTime + 15_000,
      );
      advance(100);

      renderer.render(
        makeSnapshot(
          [makeWorldBot({ id: "bot-a", name: "Alpha", state: "off" })],
          baseTime + 20_000,
        ),
        baseTime + 20_000,
      );
      expect(botMarkersInScene(sceneLayer)).toEqual([dotA]);
      expect(labelLayer.children).toHaveLength(2);
      expect(dotNew.destroyed).toBe(true);
      expect(newNameLabel.destroyed).toBe(true);

      // Finish walking bot-a home: it must land on its original sticky home plot.
      advance(8_000);
      expect(dotA.position.x).toBeCloseTo(stickyHomeA.screen.x, 5);
      expect(dotA.position.y).toBeCloseTo(stickyHomeA.screen.y, 5);
    } finally {
      renderer.destroy();
      ticker.destroy();
    }
  });

  it("registers one ticker callback for all markers, allocates no Pixi objects per frame, and unregisters on destroy", () => {
    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    expect(ticker.count).toBe(0);

    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT, ticker);
    expect(ticker.count).toBe(1);

    try {
      const { root, floorLayer, sceneLayer, signLayer, labelLayer, hudLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;

      // Render 4 bots across different zones.
      renderer.render(
        makeSnapshot(
          [
            makeWorldBot({ id: "bot-1", name: "One", state: "working" }),
            makeWorldBot({ id: "bot-2", name: "Two", state: "idle" }),
            makeWorldBot({ id: "bot-3", name: "Three", state: "waiting" }),
            makeWorldBot({ id: "bot-4", name: "Four", state: "off" }),
          ],
          baseTime,
        ),
        baseTime,
      );
      expect(ticker.count).toBe(1);

      // Change all 4 bots' states so every marker walks across zones at the same time.
      renderer.render(
        makeSnapshot(
          [
            makeWorldBot({ id: "bot-1", name: "One", state: "idle" }),
            makeWorldBot({ id: "bot-2", name: "Two", state: "working" }),
            makeWorldBot({ id: "bot-3", name: "Three", state: "working" }),
            makeWorldBot({ id: "bot-4", name: "Four", state: "working" }),
          ],
          baseTime + 5_000,
        ),
        baseTime + 5_000,
      );
      expect(ticker.count).toBe(1);

      const initialRootChildren = [...root.children];
      const initialFloorChildren = [...floorLayer.children];
      const initialSceneSet = new Set(sceneLayer.children);
      const initialSignChildren = [...signLayer.children];
      const initialLabelChildren = [...labelLayer.children];
      const initialHudChildren = [...hudLayer.children];
      const startPositions = new Map(
        botMarkersInScene(sceneLayer).map((dot) => [dot, { x: dot.position.x, y: dot.position.y }]),
      );

      // Tick 10 frames: zero new Pixi objects created on any layer, all 4 markers driven by the single callback.
      for (let frame = 0; frame < 10; frame += 1) {
        advance(50);
        expect(ticker.count).toBe(1);
        expect([...root.children]).toEqual(initialRootChildren);
        expect([...floorLayer.children]).toEqual(initialFloorChildren);
        expect(new Set(sceneLayer.children)).toEqual(initialSceneSet);
        expect([...signLayer.children]).toEqual(initialSignChildren);
        expect([...labelLayer.children]).toEqual(initialLabelChildren);
        expect([...hudLayer.children]).toEqual(initialHudChildren);
      }

      for (const [dot, start] of startPositions) {
        expect(Math.hypot(dot.position.x - start.x, dot.position.y - start.y)).toBeGreaterThan(1);
      }
    } finally {
      renderer.destroy();
    }

    // Callback is removed when the renderer is destroyed, and subsequent ticks are safe.
    expect(ticker.count).toBe(0);
    expect(() => advance(100)).not.toThrow();
    ticker.destroy();
  });

  it("calls layoutMarkerLabels once per poll render, on resize, and when a walk starts or ends — never per ticker frame", () => {
    const layoutSpy = vi.mocked(layoutMarkerLabels);
    layoutSpy.mockClear();

    const assignedLayout = createWorldLayoutFromTownMap(
      compileTownSpec(withAssignedHomes(DEFAULT_TOWN_SPEC(), ["bot-a"])),
    );
    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const renderer = new WorldRenderer(stage, assignedLayout, ticker);

    try {
      const { sceneLayer, labelLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;

      // Construction alone does not lay out marker labels.
      expect(layoutSpy).toHaveBeenCalledTimes(0);

      // Poll 1: initial stationary render calls layoutMarkerLabels once.
      const poll1 = makeSnapshot(
        [
          makeWorldBot({ id: "bot-a", name: "Alpha", state: "idle" }),
          makeWorldBot({ id: "bot-b", name: "Beta", state: "working" }),
        ],
        baseTime,
      );
      renderer.render(poll1, baseTime);
      expect(layoutSpy).toHaveBeenCalledTimes(1);

      // Stationary ticks do not invoke layoutMarkerLabels.
      advance(200);
      expect(layoutSpy).toHaveBeenCalledTimes(1);

      // Poll 2: another stationary poll calls layoutMarkerLabels once.
      renderer.render(
        makeSnapshot(
          [
            makeWorldBot({ id: "bot-a", name: "Alpha", state: "idle" }),
            makeWorldBot({ id: "bot-b", name: "Beta", state: "working" }),
          ],
          baseTime + 5_000,
        ),
        baseTime + 5_000,
      );
      expect(layoutSpy).toHaveBeenCalledTimes(2);

      // Poll 3: Alpha starts walking from lounge to home (walk starts on poll -> once).
      const projection = fitMapProjection(
        renderer,
        assignedLayout.cols,
        assignedLayout.rows,
        960,
        640,
      );
      const poll1View = buildWorldViewModel(poll1, assignedLayout, projection, baseTime);
      const alphaScreen = poll1View.markers.find((m) => m.id === "bot-a")?.screen;
      if (alphaScreen === undefined) {
        throw new Error("Expected initial screen for Alpha");
      }
      const nameLabelA = findTextChild(labelLayer, "Alpha");
      const dotA = findMarkerAtScreen(sceneLayer, alphaScreen).container;

      renderer.render(
        makeSnapshot(
          [
            makeWorldBot({ id: "bot-a", name: "Alpha", state: "off" }),
            makeWorldBot({ id: "bot-b", name: "Beta", state: "working" }),
          ],
          baseTime + 10_000,
        ),
        baseTime + 10_000,
      );
      expect(layoutSpy).toHaveBeenCalledTimes(3);

      const dotStart = { x: dotA.position.x, y: dotA.position.y };
      const labelStart = { x: nameLabelA.position.x, y: nameLabelA.position.y };

      // 10 mid-walk ticker frames: zero layoutMarkerLabels calls, label translates by exact marker delta.
      for (let frame = 0; frame < 10; frame += 1) {
        advance(50);
        expect(layoutSpy).toHaveBeenCalledTimes(3);
      }
      const dotDx = dotA.position.x - dotStart.x;
      const dotDy = dotA.position.y - dotStart.y;
      expect(Math.hypot(dotDx, dotDy)).toBeGreaterThan(1);
      expect(nameLabelA.position.x - labelStart.x).toBeCloseTo(dotDx, 5);
      expect(nameLabelA.position.y - labelStart.y).toBeCloseTo(dotDy, 5);

      // Resize lays out labels once.
      renderer.resize(800, 600);
      expect(layoutSpy).toHaveBeenCalledTimes(4);

      // Additional mid-walk frames after resize still do not call layoutMarkerLabels.
      advance(100);
      expect(layoutSpy).toHaveBeenCalledTimes(4);

      // Finishing the walk lays out labels once when the marker arrives.
      advance(7_500);
      expect(layoutSpy).toHaveBeenCalledTimes(5);

      // Subsequent ticks after arrival make zero calls.
      advance(250);
      expect(layoutSpy).toHaveBeenCalledTimes(5);
    } finally {
      renderer.destroy();
      ticker.destroy();
    }
  });

  it("bobs the avatar sprite, mirrors horizontally on screen-left legs, keeps cues/shadow unflipped, and routes once per retarget", async () => {
    const routeSpy = vi.mocked(findTileRoute);
    routeSpy.mockClear();

    const bodyKey: AvatarBodyKey = { race: "human", sex: "female", build: "medium" };
    const bodyId = formatAvatarBodyId(bodyKey);
    const harness = createControlledSpriteCache(
      { [bodyId]: { minX: 16, maxX: 47, minY: 20, maxY: 74 } },
      { deferred: false },
    );

    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const renderer = new WorldRenderer(
      stage,
      DEFAULT_WORLD_LAYOUT,
      ticker,
      undefined,
      harness.cache,
    );
    const projection = fitMapProjection(
      renderer,
      DEFAULT_WORLD_LAYOUT.cols,
      DEFAULT_WORLD_LAYOUT.rows,
      960,
      640,
    );
    const radius = markerRadius(projection);
    const footY = avatarFootY(radius);

    try {
      const { sceneLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;
      const appearance: AvatarAppearance = {
        ...bodyKey,
        height: "medium",
        hair: "brown",
        skin: "fair",
        clothing: "teal",
      };

      // Poll 1: bot starts in park (waiting -> shows "!" badge) and sprite loads immediately.
      renderer.render(
        makeSnapshot(
          [makeWorldBot({ id: "bot-a", name: "Alpha", state: "waiting", appearance })],
          baseTime,
        ),
        baseTime,
      );
      await Promise.resolve();
      await Promise.resolve();

      const firstMarker = botMarkersInScene(sceneLayer)[0];
      if (firstMarker === undefined) {
        throw new Error("Expected rendered marker for bot-a");
      }
      const inspected = inspectMarkerNode(firstMarker);
      expect(inspected.sprite.visible).toBe(true);
      expect(inspected.sprite.scale.x).toBeGreaterThan(0);
      expect(inspected.sprite.position.y).toBeCloseTo(footY, 5);
      expect(routeSpy).toHaveBeenCalledTimes(0);

      // Poll 2: bot switches to working at an office desk (has both -x screen-left and -y screen-right legs).
      renderer.render(
        makeSnapshot(
          [makeWorldBot({ id: "bot-a", name: "Alpha", state: "working", appearance })],
          baseTime + 5_000,
        ),
        baseTime + 5_000,
      );
      expect(routeSpy).toHaveBeenCalledTimes(1);

      let sawUpwardBob = false;
      let sawMirroredSprite = false;
      let sawNormalSprite = false;
      const samples: {
        readonly x: number;
        readonly scaleX: number;
        readonly spriteY: number;
      }[] = [];

      for (let frame = 0; frame < 160; frame += 1) {
        advance(50);
        // Zero per-frame route allocations while walking.
        expect(routeSpy).toHaveBeenCalledTimes(1);
        samples.push({
          x: inspected.container.position.x,
          scaleX: inspected.sprite.scale.x,
          spriteY: inspected.sprite.position.y,
        });
        if (inspected.sprite.position.y < footY - 0.1) {
          sawUpwardBob = true;
        }
        // Ground shadow never bobs or flips; badge text never flips; hit area stays attached.
        expect(inspected.shadow.position.y).toBe(0);
        expect(inspected.shadow.scale.x).toBe(1);
        expect(inspected.badgeText.scale.x).toBeGreaterThan(0);
        expect(inspected.container.hitArea).toBeInstanceOf(Rectangle);
      }

      // Check strictly interior leg frames (not corner-turn or arrival frames) for exact mirror sign.
      for (let i = 1; i < samples.length - 1; i += 1) {
        const prev = samples[i - 1];
        const curr = samples[i];
        const next = samples[i + 1];
        if (prev === undefined || curr === undefined || next === undefined) {
          continue;
        }
        const inDx = curr.x - prev.x;
        const outDx = next.x - curr.x;
        if (inDx < -0.25 && outDx < -0.25) {
          expect(curr.scaleX).toBeLessThan(0);
          sawMirroredSprite = true;
        } else if (inDx > 0.25 && outDx > 0.25) {
          expect(curr.scaleX).toBeGreaterThan(0);
          sawNormalSprite = true;
        }
      }

      expect(sawUpwardBob).toBe(true);
      expect(sawMirroredSprite).toBe(true);
      expect(sawNormalSprite).toBe(true);

      // Finish the walk: sprite returns to normal SE facing and planted feet.
      advance(8_000);
      expect(inspected.sprite.scale.x).toBeGreaterThan(0);
      expect(inspected.sprite.position.y).toBeCloseTo(footY, 5);
      expect(routeSpy).toHaveBeenCalledTimes(1);
    } finally {
      renderer.destroy();
      harness.cache.destroy();
      ticker.destroy();
    }
  });

  it("strolls idle bench bots within 3 park tiles every 20-40s and back without mutating placement, stops on state change, and never strolls non-idle bots", () => {
    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT, ticker);
    const projection = fitMapProjection(
      renderer,
      DEFAULT_WORLD_LAYOUT.cols,
      DEFAULT_WORLD_LAYOUT.rows,
      960,
      640,
    );

    try {
      const { sceneLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;
      const bots = [
        makeWorldBot({ id: "idle-1", name: "Idle One", state: "idle" }),
        makeWorldBot({ id: "idle-2", name: "Idle Two", state: "idle" }),
        makeWorldBot({ id: "wait-1", name: "Waiting", state: "waiting" }),
        makeWorldBot({ id: "work-1", name: "Working", state: "working" }),
        makeWorldBot({ id: "off-1", name: "Off", state: "off" }),
      ];
      const snap1 = makeSnapshot(bots, baseTime);
      renderer.render(snap1, baseTime);

      const view1 = buildWorldViewModel(snap1, DEFAULT_WORLD_LAYOUT, projection, baseTime);
      const markerById = new Map(view1.markers.map((m) => [m.id, m]));
      const requireMarker = (id: string) => {
        const found = markerById.get(id);
        if (found === undefined) {
          throw new Error(`Missing marker for ${id}`);
        }
        return found;
      };
      const idle1Placed = requireMarker("idle-1");
      const idle2Placed = requireMarker("idle-2");
      const wait1Placed = requireMarker("wait-1");
      const work1Placed = requireMarker("work-1");
      const off1Placed = requireMarker("off-1");

      const containerFor = (id: string): Container => {
        const found = botMarkersInScene(sceneLayer).find((c) => c.label === `bot:${id}`);
        if (found === undefined) {
          throw new Error(`Missing container for ${id}`);
        }
        return found;
      };

      const idle1Dot = containerFor("idle-1");
      const idle2Dot = containerFor("idle-2");
      const wait1Dot = containerFor("wait-1");
      const work1Dot = containerFor("work-1");
      const off1Dot = containerFor("off-1");

      const waitMs1 = computeStrollIntervalMs("idle-1", 0);
      expect(waitMs1).toBeGreaterThanOrEqual(20_000);
      expect(waitMs1).toBeLessThanOrEqual(40_000);

      // Before the jittered interval fires, idle-1 remains planted on its bench.
      advance(waitMs1 - 200);
      expect(idle1Dot.position.x).toBeCloseTo(idle1Placed.screen.x, 5);
      expect(idle1Dot.position.y).toBeCloseTo(idle1Placed.screen.y, 5);

      // Advance past the interval so idle-1 strolls out to a nearby park tile and pauses there.
      advance(1_200);
      const strollTile = screenToTile(
        { x: idle1Dot.position.x, y: idle1Dot.position.y },
        projection,
      );
      const roundedStrollTile: TileCoord = {
        x: Math.round(strollTile.x),
        y: Math.round(strollTile.y),
      };
      const parkRects = roomRectsOfType(DEFAULT_WORLD_LAYOUT.townMap, "park");
      expect(parkRects).toHaveLength(1);
      expect(roundedStrollTile).not.toEqual(idle1Placed.tile);
      expect(parkRects.some((rect) => isTileInRect(roundedStrollTile, rect))).toBe(true);
      expect(
        DEFAULT_WORLD_LAYOUT.townMap.walkableTileKeys.has(tileKey(roundedStrollTile)),
      ).toBe(true);
      expect(
        Math.abs(roundedStrollTile.x - idle1Placed.tile.x) +
          Math.abs(roundedStrollTile.y - idle1Placed.tile.y),
      ).toBeLessThanOrEqual(3);

      // Stroll never lands on any other bot's tile.
      const otherPlacedKeys = new Set([
        tileKey(idle2Placed.tile),
        tileKey(wait1Placed.tile),
        tileKey(work1Placed.tile),
        tileKey(off1Placed.tile),
      ]);
      expect(otherPlacedKeys.has(tileKey(roundedStrollTile))).toBe(false);

      // Renderer-only: placement model still places idle-1 on its exact original bench.
      const viewDuringStroll = buildWorldViewModel(snap1, DEFAULT_WORLD_LAYOUT, projection, baseTime);
      expect(viewDuringStroll.markers.find((m) => m.id === "idle-1")?.tile).toEqual(
        idle1Placed.tile,
      );

      // Advance past pause + return walk: idle-1 returns to its exact bench tile.
      advance(3_500);
      expect(idle1Dot.position.x).toBeCloseTo(idle1Placed.screen.x, 5);
      expect(idle1Dot.position.y).toBeCloseTo(idle1Placed.screen.y, 5);

      // Even after 60 s total, waiting / working / off bots never moved off their placed tiles,
      // and idle-2 stayed within the park bounds.
      advance(25_000);
      const idle2Tile = screenToTile({ x: idle2Dot.position.x, y: idle2Dot.position.y }, projection);
      expect(
        parkRects.some((rect) =>
          isTileInRect({ x: Math.round(idle2Tile.x), y: Math.round(idle2Tile.y) }, rect),
        ),
      ).toBe(true);
      expect(wait1Dot.position.x).toBeCloseTo(wait1Placed.screen.x, 5);
      expect(wait1Dot.position.y).toBeCloseTo(wait1Placed.screen.y, 5);
      expect(work1Dot.position.x).toBeCloseTo(work1Placed.screen.x, 5);
      expect(work1Dot.position.y).toBeCloseTo(work1Placed.screen.y, 5);
      expect(off1Dot.position.x).toBeCloseTo(off1Placed.screen.x, 5);
      expect(off1Dot.position.y).toBeCloseTo(off1Placed.screen.y, 5);

      // Fresh poll with a solo idle bot: state change mid-stroll cancels the stroll immediately.
      renderer.render(
        makeSnapshot([makeWorldBot({ id: "idle-solo", name: "Solo", state: "idle" })], baseTime + 70_000),
        baseTime + 70_000,
      );
      const soloPlaced = buildWorldViewModel(
        makeSnapshot([makeWorldBot({ id: "idle-solo", name: "Solo", state: "idle" })], baseTime + 70_000),
        DEFAULT_WORLD_LAYOUT,
        projection,
        baseTime + 70_000,
      ).markers[0];
      if (soloPlaced === undefined) {
        throw new Error("Expected placed marker for idle-solo");
      }
      const soloDot = containerFor("idle-solo");
      const soloWaitMs = computeStrollIntervalMs("idle-solo", 0);

      // Walk partway out on stroll, then flip state idle -> waiting (same bench tile): must stop strolling & return.
      advance(soloWaitMs + 300);
      expect(
        Math.hypot(soloDot.position.x - soloPlaced.screen.x, soloDot.position.y - soloPlaced.screen.y),
      ).toBeGreaterThan(1);

      renderer.render(
        makeSnapshot([makeWorldBot({ id: "idle-solo", name: "Solo", state: "waiting" })], baseTime + 75_000),
        baseTime + 75_000,
      );
      advance(2_000);
      expect(soloDot.position.x).toBeCloseTo(soloPlaced.screen.x, 5);
      expect(soloDot.position.y).toBeCloseTo(soloPlaced.screen.y, 5);

      // Stays planted as waiting for > 45 s (never starts another stroll).
      advance(45_000);
      expect(soloDot.position.x).toBeCloseTo(soloPlaced.screen.x, 5);
      expect(soloDot.position.y).toBeCloseTo(soloPlaced.screen.y, 5);
    } finally {
      renderer.destroy();
      ticker.destroy();
    }
  });

  it("walks bots along routes to civic buildings on activity, disables idle park strolls while visiting, and walks back when activity clears", () => {
    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const renderer = new WorldRenderer(stage, FULL_CATALOG_WORLD_LAYOUT, ticker);
    const width = 960;
    const height = 640;
    const projection = fitMapProjection(
      renderer,
      FULL_CATALOG_WORLD_LAYOUT.cols,
      FULL_CATALOG_WORLD_LAYOUT.rows,
      width,
      height,
    );
    const routeSpy = vi.mocked(findTileRoute);

    try {
      renderer.resize(width, height);
      const { sceneLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;

      const idleBenchBot = makeWorldBot({
        id: "bot-cafe-visitor",
        name: "Coffee Bot",
        state: "idle",
        activity: null,
      });
      const workingBot = makeWorldBot({
        id: "bot-review-visitor",
        name: "Verifier Bot",
        state: "working",
        activity: null,
      });

      const snapInitial = makeSnapshot([idleBenchBot, workingBot], baseTime);
      const initialView = buildWorldViewModel(snapInitial, FULL_CATALOG_WORLD_LAYOUT, projection, baseTime);
      const benchMarker = initialView.markers.find((m) => m.id === idleBenchBot.id);
      const deskMarker = initialView.markers.find((m) => m.id === workingBot.id);
      if (benchMarker === undefined || deskMarker === undefined) {
        throw new Error("Expected initial bench and desk markers");
      }

      renderer.render(snapInitial, baseTime);
      const containerFor = (id: string): Container => {
        const node = sceneLayer.children.find(
          (child): child is Container => child instanceof Container && child.label === `bot:${id}`,
        );
        if (node === undefined) {
          throw new Error(`Missing container for ${id}`);
        }
        return node;
      };
      const cafeNode = containerFor(idleBenchBot.id);
      const workNode = containerFor(workingBot.id);

      // Start an idle park stroll first, then trigger a cafe visit mid-stroll: stroll must cancel
      // and bot must route to its Café slot.
      const strollDelay = computeStrollIntervalMs(idleBenchBot.id, 0);
      advance(strollDelay + 250);
      expect(
        Math.hypot(cafeNode.position.x - benchMarker.screen.x, cafeNode.position.y - benchMarker.screen.y),
      ).toBeGreaterThan(1);

      const snapVisiting = makeSnapshot(
        [
          { ...idleBenchBot, activity: "cafe", activitySince: baseTime + 45_000 },
          { ...workingBot, activity: "review-desk", activitySince: baseTime + 45_000 },
        ],
        baseTime + 45_000,
      );
      const visitView = buildWorldViewModel(
        snapVisiting,
        FULL_CATALOG_WORLD_LAYOUT,
        projection,
        baseTime + 45_000,
        undefined,
        { currentTiles: new Map(initialView.markers.map((m) => [m.id, m.tile])) },
      );
      const cafeSlotMarker = visitView.markers.find((m) => m.id === idleBenchBot.id);
      const reviewSlotMarker = visitView.markers.find((m) => m.id === workingBot.id);
      if (cafeSlotMarker === undefined || reviewSlotMarker === undefined) {
        throw new Error("Expected visiting markers");
      }
      expect(FULL_CATALOG_WORLD_LAYOUT.cafeSlots).toContainEqual(cafeSlotMarker.tile);
      expect(FULL_CATALOG_WORLD_LAYOUT.reviewDeskSlots).toContainEqual(reviewSlotMarker.tile);

      routeSpy.mockClear();
      renderer.render(snapVisiting, baseTime + 45_000);
      expect(routeSpy).toHaveBeenCalled();

      // Advance through walk (capped at 8 s): both arrive at their civic slots.
      advance(8_500);
      expect(cafeNode.position.x).toBeCloseTo(cafeSlotMarker.screen.x, 4);
      expect(cafeNode.position.y).toBeCloseTo(cafeSlotMarker.screen.y, 4);
      expect(workNode.position.x).toBeCloseTo(reviewSlotMarker.screen.x, 4);
      expect(workNode.position.y).toBeCloseTo(reviewSlotMarker.screen.y, 4);

      // While visiting, idle park strolls NEVER start even after > 45 s.
      advance(45_000);
      expect(cafeNode.position.x).toBeCloseTo(cafeSlotMarker.screen.x, 4);
      expect(cafeNode.position.y).toBeCloseTo(cafeSlotMarker.screen.y, 4);
      expect(workNode.position.x).toBeCloseTo(reviewSlotMarker.screen.x, 4);
      expect(workNode.position.y).toBeCloseTo(reviewSlotMarker.screen.y, 4);

      // When activity returns to null, both walk back along routes to park rest and office desk stations.
      const snapReturning = makeSnapshot([idleBenchBot, workingBot], baseTime + 100_000);
      const returnView = buildWorldViewModel(
        snapReturning,
        FULL_CATALOG_WORLD_LAYOUT,
        projection,
        baseTime + 100_000,
        undefined,
        { currentTiles: new Map(visitView.markers.map((m) => [m.id, m.tile])) },
      );
      const returnBenchMarker = returnView.markers.find((m) => m.id === idleBenchBot.id);
      const returnDeskMarker = returnView.markers.find((m) => m.id === workingBot.id);
      if (returnBenchMarker === undefined || returnDeskMarker === undefined) {
        throw new Error("Expected returning markers");
      }
      expect(FULL_CATALOG_WORLD_LAYOUT.loungeSpots).toContainEqual(returnBenchMarker.tile);
      expect(FULL_CATALOG_WORLD_LAYOUT.deskSeats).toContainEqual(returnDeskMarker.tile);

      routeSpy.mockClear();
      renderer.render(snapReturning, baseTime + 100_000);
      expect(routeSpy).toHaveBeenCalled();

      // Mid-walk check: bots are in transit rather than teleporting instantaneously.
      advance(2_000);
      expect(
        Math.hypot(cafeNode.position.x - cafeSlotMarker.screen.x, cafeNode.position.y - cafeSlotMarker.screen.y),
      ).toBeGreaterThan(5);
      expect(
        Math.hypot(
          cafeNode.position.x - returnBenchMarker.screen.x,
          cafeNode.position.y - returnBenchMarker.screen.y,
        ),
      ).toBeGreaterThan(5);

      // After completing the return walk, both settle on their chosen rest and work stations.
      advance(7_000);
      expect(cafeNode.position.x).toBeCloseTo(returnBenchMarker.screen.x, 4);
      expect(cafeNode.position.y).toBeCloseTo(returnBenchMarker.screen.y, 4);
      expect(workNode.position.x).toBeCloseTo(returnDeskMarker.screen.x, 4);
      expect(workNode.position.y).toBeCloseTo(returnDeskMarker.screen.y, 4);
    } finally {
      renderer.destroy();
      ticker.destroy();
    }
  });

  it("stays on the start side when findTileRoute returns null (never walks through walls or furniture) and walks once a route becomes reachable", () => {
    // 7x5 map split into a walkable west half (x 0..2) and an unreachable east half (x 3..6)
    // sealed off by a full-height building west wall at x=3 plus a furniture barrier.
    const cols = 7;
    const rows = 5;
    const floors = Array.from({ length: rows }, () =>
      Array.from({ length: cols }, () => "grass" as const),
    );
    const walkableTileKeys = new Set<string>();
    for (let y = 0; y < rows; y += 1) {
      for (let x = 0; x < cols; x += 1) {
        if (!(x === 2 && y === 2)) {
          walkableTileKeys.add(tileKey({ x, y }));
        }
      }
    }

    const startDeskTile: TileCoord = { x: 1, y: 1 };
    const reachableBenchTile: TileCoord = { x: 1, y: 3 };
    const walledBedsideTile: TileCoord = { x: 5, y: 2 };

    const walledMap: TownMap = {
      cols,
      rows,
      floorAscii: Array.from({ length: rows }, () => ".".repeat(cols)),
      floors,
      campus: {
        officeRect: { x: 0, y: 0, width: 3, height: 2 },
        corridorRect: { x: 0, y: 0, width: 0, height: 0 },
        reviewWingRect: { x: 0, y: 0, width: 0, height: 0 },
        doorwayTiles: [],
      },
      buildings: [
        {
          id: "sealed-home",
          kind: "house",
          label: "Sealed Home",
          rect: { x: 3, y: 0, width: 4, height: rows },
          wallEdges: ["north", "west"],
        },
      ],
      rooms: [],
      furniture: [
        {
          id: "blocker-plant",
          kind: "plant",
          origin: { x: 2, y: 2 },
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
      ],
      slots: [
        { kind: "desk-seat", id: "desk-1", tile: startDeskTile, facing: "east" },
        { kind: "bench-seat", id: "bench-1", tile: reachableBenchTile, facing: "east" },
        {
          kind: "bedside",
          id: "bed-1",
          tile: walledBedsideTile,
          facing: "east",
          houseId: "sealed-home",
          assignedBotId: "bot-a",
        },
      ],
      walkableTileKeys,
    };

    const walledLayout = createWorldLayoutFromTownMap(walledMap);

    // Confirm real BFS finds no route across the full-height west wall.
    expect(findTileRoute(walledMap, startDeskTile, walledBedsideTile)).toBeNull();

    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const renderer = new WorldRenderer(stage, walledLayout, ticker);
    const projection = fitMapProjection(renderer, cols, rows, 960, 640);

    try {
      const { sceneLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;
      const startScreen = tileToScreen(startDeskTile, projection);
      const benchScreen = tileToScreen(reachableBenchTile, projection);

      // Poll 1: bot starts working on the west side of the wall.
      renderer.render(
        makeSnapshot([makeWorldBot({ id: "bot-a", name: "Alpha", state: "working" })], baseTime),
        baseTime,
      );
      const dotA = botMarkersInScene(sceneLayer)[0];
      if (dotA === undefined) {
        throw new Error("Expected rendered marker for bot-a");
      }
      expect(dotA.position.x).toBeCloseTo(startScreen.x, 5);
      expect(dotA.position.y).toBeCloseTo(startScreen.y, 5);

      // Poll 2: bot switches to off at the walled-off bedside (x=5). Must hold position on the start side.
      renderer.render(
        makeSnapshot(
          [makeWorldBot({ id: "bot-a", name: "Alpha", state: "off" })],
          baseTime + 5_000,
        ),
        baseTime + 5_000,
      );

      for (let elapsed = 0; elapsed < 8_000; elapsed += 100) {
        advance(100);
        const tile = screenToTile({ x: dotA.position.x, y: dotA.position.y }, projection);
        expect(tile.x).toBeCloseTo(startDeskTile.x, 5);
        expect(tile.y).toBeCloseTo(startDeskTile.y, 5);
        // Never crosses the wall (x=3) or furniture footprint (2,2).
        expect(tile.x).toBeLessThan(2);
      }

      // Poll 3: retarget to the reachable park bench on the start side -> walks normally and arrives.
      renderer.render(
        makeSnapshot(
          [makeWorldBot({ id: "bot-a", name: "Alpha", state: "idle" })],
          baseTime + 10_000,
        ),
        baseTime + 10_000,
      );
      advance(250);
      expect(Math.hypot(dotA.position.x - startScreen.x, dotA.position.y - startScreen.y)).toBeGreaterThan(
        1,
      );
      advance(2_000);
      expect(dotA.position.x).toBeCloseTo(benchScreen.x, 5);
      expect(dotA.position.y).toBeCloseTo(benchScreen.y, 5);
    } finally {
      renderer.destroy();
      ticker.destroy();
    }

    // Also verify recovery when the SAME target becomes reachable on a later poll (including idle bench).
    const routeSpy = vi.mocked(findTileRoute);
    const stage2 = new Container();
    const manual2 = createManualTicker();
    const renderer2 = new WorldRenderer(stage2, DEFAULT_WORLD_LAYOUT, manual2.ticker);
    const defaultProjection = fitMapProjection(
      renderer2,
      DEFAULT_WORLD_LAYOUT.cols,
      DEFAULT_WORLD_LAYOUT.rows,
      960,
      640,
    );

    try {
      const { sceneLayer } = getWorldLayers(stage2);
      const baseTime = 1_700_000_000_000;
      const workingSnap = makeSnapshot(
        [makeWorldBot({ id: "bot-recover", name: "Recover", state: "working" })],
        baseTime,
      );
      const idleSnap = makeSnapshot(
        [makeWorldBot({ id: "bot-recover", name: "Recover", state: "idle" })],
        baseTime + 5_000,
      );
      const startMarker = buildWorldViewModel(workingSnap, DEFAULT_WORLD_LAYOUT, defaultProjection)
        .markers[0];
      if (startMarker === undefined) {
        throw new Error("Expected working marker");
      }
      const benchMarker = buildWorldViewModel(
        idleSnap,
        DEFAULT_WORLD_LAYOUT,
        defaultProjection,
        baseTime + 5_000,
        undefined,
        { currentTiles: new Map([[startMarker.id, startMarker.tile]]) },
      ).markers[0];
      if (benchMarker === undefined) {
        throw new Error("Expected idle marker");
      }

      renderer2.render(workingSnap, baseTime);
      const dot = botMarkersInScene(sceneLayer)[0];
      if (dot === undefined) {
        throw new Error("Expected rendered marker for bot-recover");
      }

      // First retarget to idle bench gets null -> bot stays put at desk even across stroll intervals.
      routeSpy.mockReturnValueOnce(null);
      renderer2.render(idleSnap, baseTime + 5_000);
      manual2.advance(45_000, 500);
      expect(dot.position.x).toBeCloseTo(startMarker.screen.x, 5);
      expect(dot.position.y).toBeCloseTo(startMarker.screen.y, 5);

      // Next poll with the same idle target finds a route -> walks to the bench and arrives.
      renderer2.render(
        makeSnapshot(
          [makeWorldBot({ id: "bot-recover", name: "Recover", state: "idle" })],
          baseTime + 10_000,
        ),
        baseTime + 10_000,
      );
      manual2.advance(8_000);
      expect(dot.position.x).toBeCloseTo(benchMarker.screen.x, 5);
      expect(dot.position.y).toBeCloseTo(benchMarker.screen.y, 5);
    } finally {
      routeSpy.mockRestore();
      renderer2.destroy();
      manual2.ticker.destroy();
    }
  });
});

interface InspectedMarkerNode {
  readonly container: Container;
  readonly cueUnderlay: Graphics;
  readonly avatarRoot: Container;
  readonly shadow: Graphics;
  readonly body: Graphics;
  readonly ears: Graphics;
  readonly head: Graphics;
  readonly hair: Graphics;
  readonly beard: Graphics;
  readonly sprite: Sprite;
  readonly cueOverlay: Graphics;
  readonly badgeText: Text;
}

function inspectMarkerNode(node: unknown): InspectedMarkerNode {
  if (!(node instanceof Container)) {
    throw new Error("Expected marker node to be a Container");
  }
  const cueUnderlay = node.children[0];
  const avatarRoot = node.children[1];
  const cueOverlay = node.children[2];
  const badgeText = node.children[3];
  if (
    !(cueUnderlay instanceof Graphics) ||
    !(avatarRoot instanceof Container) ||
    !(cueOverlay instanceof Graphics) ||
    !(badgeText instanceof Text)
  ) {
    throw new Error("Expected marker node children [Graphics, Container, Graphics, Text]");
  }

  const shadow = avatarRoot.children[0];
  const body = avatarRoot.children[1];
  const ears = avatarRoot.children[2];
  const head = avatarRoot.children[3];
  const hair = avatarRoot.children[4];
  const beard = avatarRoot.children[5];
  const sprite = avatarRoot.children[6];
  if (
    !(shadow instanceof Graphics) ||
    !(body instanceof Graphics) ||
    !(ears instanceof Graphics) ||
    !(head instanceof Graphics) ||
    !(hair instanceof Graphics) ||
    !(beard instanceof Graphics) ||
    !(sprite instanceof Sprite)
  ) {
    throw new Error("Expected avatar layers [shadow, body, ears, head, hair, beard, sprite]");
  }

  return {
    container: node,
    cueUnderlay,
    avatarRoot,
    shadow,
    body,
    ears,
    head,
    hair,
    beard,
    sprite,
    cueOverlay,
    badgeText,
  };
}

function findMarkerAtScreen(
  sceneLayer: Container,
  screen: { readonly x: number; readonly y: number },
): InspectedMarkerNode {
  const found = botMarkersInScene(sceneLayer).find(
    (child) =>
      Math.abs(child.position.x - screen.x) < 0.01 &&
      Math.abs(child.position.y - screen.y) < 0.01,
  );
  if (found === undefined) {
    throw new Error(`Expected marker at (${screen.x}, ${screen.y})`);
  }
  return inspectMarkerNode(found);
}

function inspectLegendRow(row: unknown): {
  readonly iconContainer: Container;
  readonly iconGraphics: Graphics;
  readonly iconBadge: Text;
  readonly labelText: Text;
} {
  if (!(row instanceof Container)) {
    throw new Error("Expected legend row to be a Container");
  }
  const iconContainer = row.children[0];
  const labelText = row.children[1];
  if (!(iconContainer instanceof Container) || !(labelText instanceof Text)) {
    throw new Error("Expected legend row children [Container, Text]");
  }
  const iconGraphics = iconContainer.children[0];
  const iconBadge = iconContainer.children[1];
  if (!(iconGraphics instanceof Graphics) || !(iconBadge instanceof Text)) {
    throw new Error("Expected legend icon children [Graphics, Text]");
  }
  return { iconContainer, iconGraphics, iconBadge, labelText };
}

describe("WorldRenderer non-color state cues", () => {
  it("renders a distinct shape cue for every state on the map and matches each cue in the legend", () => {
    const stage = new Container();
    const renderer = new WorldRenderer(stage, FULL_CATALOG_WORLD_LAYOUT);
    const projection = fitMapProjection(
      renderer,
      FULL_CATALOG_WORLD_LAYOUT.cols,
      FULL_CATALOG_WORLD_LAYOUT.rows,
      960,
      640,
    );

    try {
      const { linkLayer, sceneLayer, hudLayer } = getWorldLayers(stage);
      const hudLegendRowsLayer = hudLayer.children[3];
      if (!(hudLegendRowsLayer instanceof Container)) {
        throw new Error("Expected legend rows container");
      }

      const baseTime = 1_700_000_000_000;
      const snapshot = makeSnapshot(
        [
          makeWorldBot({ id: "bot-work", name: "Worker", state: "working" }),
          ...makeCollaboratingPair(),
          makeWorldBot({ id: "bot-wait", name: "Waiter", state: "waiting" }),
          makeWorldBot({ id: "bot-idle", name: "Idler", state: "idle" }),
          makeWorldBot({ id: "bot-off", name: "Sleeper", state: "off" }),
        ],
        baseTime,
      );

      renderer.render(snapshot, baseTime);
      const view = buildWorldViewModel(snapshot, FULL_CATALOG_WORLD_LAYOUT, projection, baseTime);
      const modelById = new Map(view.markers.map((m) => [m.id, m]));

      const workingModel = modelById.get("bot-work");
      const collabAModel = modelById.get("bot-a");
      const collabBModel = modelById.get("bot-b");
      const waitingModel = modelById.get("bot-wait");
      const idleModel = modelById.get("bot-idle");
      const offModel = modelById.get("bot-off");
      if (
        workingModel === undefined ||
        collabAModel === undefined ||
        collabBModel === undefined ||
        waitingModel === undefined ||
        idleModel === undefined ||
        offModel === undefined
      ) {
        throw new Error("Expected models for all five bot states");
      }

      // View model carries per-state cues matching theme specs.
      expect(workingModel.cue).toBe(STATE_VISUALS.working.cue);
      expect(workingModel.badgeText).toBeNull();
      expect(workingModel.alpha).toBe(1);

      expect(waitingModel.cue).toBe(STATE_VISUALS.waiting.cue);
      expect(waitingModel.badgeText).toBe("!");
      expect(waitingModel.alpha).toBe(1);

      expect(idleModel.cue).toBe(STATE_VISUALS.idle.cue);
      expect(idleModel.badgeText).toBeNull();
      expect(idleModel.alpha).toBe(1);

      expect(offModel.cue).toBe(STATE_VISUALS.off.cue);
      expect(offModel.badgeText).toBe("z");
      expect(offModel.alpha).toBe(OFF_MARKER_ALPHA);

      expect(collabAModel.cue).toBe(STATE_VISUALS.collaborating.cue);
      expect(collabBModel.cue).toBe(STATE_VISUALS.collaborating.cue);

      // Rendered markers on the map:
      const workingNode = findMarkerAtScreen(sceneLayer, workingModel.screen);
      const waitingNode = findMarkerAtScreen(sceneLayer, waitingModel.screen);
      const idleNode = findMarkerAtScreen(sceneLayer, idleModel.screen);
      const offNode = findMarkerAtScreen(sceneLayer, offModel.screen);
      const collabANode = findMarkerAtScreen(sceneLayer, collabAModel.screen);
      const collabBNode = findMarkerAtScreen(sceneLayer, collabBModel.screen);

      const workingAvatarBounds = workingNode.avatarRoot.getLocalBounds();
      const workingRingBounds = workingNode.cueUnderlay.getLocalBounds();
      const waitingAvatarBounds = waitingNode.avatarRoot.getLocalBounds();
      const waitingBadgeBounds = waitingNode.cueOverlay.getLocalBounds();

      // Working: outer ring extends symmetrically around the avatar; no badge; full opacity.
      expect(workingNode.cueUnderlay.context.instructions.length).toBeGreaterThan(0);
      expect(strokeColorsOf(workingNode.cueUnderlay)).toContain(STATE_COLORS.working);
      expect(workingRingBounds.width).toBeGreaterThan(workingAvatarBounds.width + 2);
      expect(workingRingBounds.height).toBeGreaterThan(workingAvatarBounds.height + 2);
      expect(workingNode.cueOverlay.context.instructions).toHaveLength(0);
      expect(workingNode.badgeText.visible).toBe(false);
      expect(workingNode.container.alpha).toBe(1);

      // Waiting: "!" badge visible with badge circle extending top-right of avatar; no ring; full opacity.
      expect(waitingNode.cueUnderlay.context.instructions).toHaveLength(0);
      expect(waitingNode.cueOverlay.context.instructions.length).toBeGreaterThan(0);
      expect(fillColorsOf(waitingNode.cueOverlay)).toContain(STATE_COLORS.waiting);
      expect(waitingNode.badgeText.visible).toBe(true);
      expect(waitingNode.badgeText.text).toBe("!");
      expect(waitingBadgeBounds.maxX).toBeGreaterThan(waitingAvatarBounds.maxX);
      expect(waitingBadgeBounds.minY).toBeLessThanOrEqual(waitingAvatarBounds.minY);
      expect(waitingNode.container.alpha).toBe(1);

      // Idle: plain avatar (no ring, no badge, full opacity).
      expect(idleNode.cueUnderlay.context.instructions).toHaveLength(0);
      expect(idleNode.cueOverlay.context.instructions).toHaveLength(0);
      expect(idleNode.badgeText.visible).toBe(false);
      expect(idleNode.container.alpha).toBe(1);

      // Off: dimmed avatar with "z" badge and no ring.
      expect(offNode.cueUnderlay.context.instructions).toHaveLength(0);
      expect(offNode.cueOverlay.context.instructions.length).toBeGreaterThan(0);
      expect(offNode.container.alpha).toBe(OFF_MARKER_ALPHA);
      expect(offNode.container.alpha).toBeLessThan(1);
      expect(offNode.badgeText.visible).toBe(true);
      expect(offNode.badgeText.text).toBe("z");

      // Collaborating: grouped orthogonally adjacent tiles plus visible link line, no ring/badge.
      const tileDist =
        Math.abs(collabAModel.tile.x - collabBModel.tile.x) +
        Math.abs(collabAModel.tile.y - collabBModel.tile.y);
      expect(tileDist).toBe(1);
      expect(linkLayer.context.instructions.length).toBeGreaterThan(0);
      expect(linkLayer.alpha).toBe(1);
      const linkBounds = linkLayer.getLocalBounds();
      expect(linkBounds.minX).toBeCloseTo(Math.min(collabAModel.screen.x, collabBModel.screen.x) - 1, 2);
      expect(linkBounds.maxX).toBeCloseTo(Math.max(collabAModel.screen.x, collabBModel.screen.x) + 1, 2);
      expect(collabANode.cueUnderlay.context.instructions).toHaveLength(0);
      expect(collabANode.cueOverlay.context.instructions).toHaveLength(0);
      expect(collabANode.badgeText.visible).toBe(false);
      expect(collabBNode.cueUnderlay.context.instructions).toHaveLength(0);
      expect(collabBNode.cueOverlay.context.instructions).toHaveLength(0);
      expect(collabBNode.badgeText.visible).toBe(false);

      // Legend rows show the matching cue next to each of the 6 states.
      expect(hudLegendRowsLayer.children).toHaveLength(LEGEND_ORDER.length);
      const legendRows = hudLegendRowsLayer.children.map(inspectLegendRow);
      const rowByKey = new Map(LEGEND_ORDER.map((key, idx) => [key, legendRows[idx]]));

      const legendWorking = rowByKey.get("working");
      const legendCollab = rowByKey.get("collaborating");
      const legendWaiting = rowByKey.get("waiting");
      const legendIdle = rowByKey.get("idle");
      const legendOff = rowByKey.get("off");
      const legendStale = rowByKey.get("feed-stale");
      if (
        legendWorking === undefined ||
        legendCollab === undefined ||
        legendWaiting === undefined ||
        legendIdle === undefined ||
        legendOff === undefined ||
        legendStale === undefined
      ) {
        throw new Error("Expected legend rows for all 6 states");
      }

      const legendIdleBounds = legendIdle.iconGraphics.getLocalBounds();
      const legendWorkingBounds = legendWorking.iconGraphics.getLocalBounds();
      const legendCollabBounds = legendCollab.iconGraphics.getLocalBounds();

      // Legend working: ring wider/taller than plain idle dot.
      expect(legendWorkingBounds.width).toBeGreaterThan(legendIdleBounds.width + 3);
      expect(legendWorkingBounds.height).toBeGreaterThan(legendIdleBounds.height + 3);
      expect(legendWorking.iconBadge.visible).toBe(false);
      expect(legendWorking.iconContainer.alpha).toBe(1);

      // Legend collaborating: linked pair wider horizontally than plain idle dot.
      expect(legendCollabBounds.width).toBeGreaterThan(legendIdleBounds.width + 3);
      expect(legendCollab.iconBadge.visible).toBe(false);
      expect(legendCollab.iconContainer.alpha).toBe(1);

      // Legend waiting: "!" badge visible.
      expect(legendWaiting.iconBadge.visible).toBe(true);
      expect(legendWaiting.iconBadge.text).toBe("!");
      expect(legendWaiting.iconContainer.alpha).toBe(1);

      // Legend idle: plain dot.
      expect(legendIdle.iconBadge.visible).toBe(false);
      expect(legendIdle.iconContainer.alpha).toBe(1);

      // Legend off: dimmed with "z" badge.
      expect(legendOff.iconContainer.alpha).toBe(OFF_MARKER_ALPHA);
      expect(legendOff.iconBadge.visible).toBe(true);
      expect(legendOff.iconBadge.text).toBe("z");

      // Legend feed-stale: dimmed marker icon.
      expect(legendStale.iconContainer.alpha).toBe(FEED_STALE_MARKER_ALPHA);
      expect(legendStale.iconBadge.visible).toBe(false);
    } finally {
      renderer.destroy();
    }
  });

  it("dims every marker and collaboration link on feed-stale with banner, and restores them when cleared", () => {
    const stage = new Container();
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT);
    const projection = fitMapProjection(
      renderer,
      DEFAULT_WORLD_LAYOUT.cols,
      DEFAULT_WORLD_LAYOUT.rows,
      960,
      640,
    );

    try {
      const { linkLayer, sceneLayer, hudLayer } = getWorldLayers(stage);
      const hudBannerLayer = hudLayer.children[4];
      if (!(hudBannerLayer instanceof Container)) {
        throw new Error("Expected HUD banner container");
      }

      const baseTime = 1_700_000_000_000;
      const bots: readonly WorldBot[] = [
        ...makeCollaboratingPair(),
        makeWorldBot({ id: "bot-wait", name: "Waiter", state: "waiting" }),
        makeWorldBot({ id: "bot-off", name: "Sleeper", state: "off" }),
      ];

      // Fresh snapshot: active markers at alpha 1, off at OFF_MARKER_ALPHA, no banner.
      const freshSnap = makeSnapshot(bots, baseTime);
      renderer.render(freshSnap, baseTime);
      const freshView = buildWorldViewModel(freshSnap, DEFAULT_WORLD_LAYOUT, projection, baseTime);

      const waitScreen = freshView.markers.find((m) => m.id === "bot-wait")?.screen;
      const offScreen = freshView.markers.find((m) => m.id === "bot-off")?.screen;
      if (waitScreen === undefined || offScreen === undefined) {
        throw new Error("Expected marker screens");
      }
      const waitNode = findMarkerAtScreen(sceneLayer, waitScreen);
      const offNode = findMarkerAtScreen(sceneLayer, offScreen);
      const initialNodes = botMarkersInScene(sceneLayer);

      expect(waitNode.container.alpha).toBe(1);
      expect(offNode.container.alpha).toBe(OFF_MARKER_ALPHA);
      expect(linkLayer.alpha).toBe(1);
      expect(hudBannerLayer.children).toHaveLength(0);

      // Feed goes stale: every marker dims (including off), links dim, banner shows, nodes reused.
      const staleSnap: WorldSnapshot = {
        generatedAt: baseTime,
        feedStale: true,
        error: "Grok Bot heartbeat stale (95s old)",
        bots,
        packages: [],
      };
      renderer.render(staleSnap, baseTime + 95_000);

      expect(new Set(botMarkersInScene(sceneLayer))).toEqual(new Set(initialNodes));
      expect(waitNode.container.alpha).toBeCloseTo(FEED_STALE_MARKER_ALPHA, 5);
      expect(offNode.container.alpha).toBeCloseTo(OFF_MARKER_ALPHA * FEED_STALE_MARKER_ALPHA, 5);
      expect(offNode.container.alpha).toBeLessThan(OFF_MARKER_ALPHA);
      expect(linkLayer.alpha).toBeCloseTo(FEED_STALE_MARKER_ALPHA, 5);
      expect(hudBannerLayer.children.length).toBeGreaterThan(0);
      expect(findTextChild(hudBannerLayer, "FEED STALE — last known state")).toBeInstanceOf(Text);

      // Feed recovers: every marker and link restores exact normal alpha, banner clears, nodes reused.
      const recoveredSnap = makeSnapshot(bots, baseTime + 100_000);
      renderer.render(recoveredSnap, baseTime + 100_000);

      expect(new Set(botMarkersInScene(sceneLayer))).toEqual(new Set(initialNodes));
      expect(waitNode.container.alpha).toBe(1);
      expect(offNode.container.alpha).toBe(OFF_MARKER_ALPHA);
      expect(linkLayer.alpha).toBe(1);
      expect(hudBannerLayer.children).toHaveLength(0);
    } finally {
      renderer.destroy();
    }
  });

  it("updates shape cues in place on existing marker nodes across state transitions and keeps roster-only bots name-only", () => {
    const privateBotId = "bot-private";
    const stage = new Container();
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT);

    try {
      const { linkLayer, sceneLayer, labelLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;

      // Start with one bot (idle) and a roster-only bot (with synthetic peers that renderer must suppress).
      renderer.render(
        makeSnapshot(
          [
            makeWorldBot({ id: "bot-a", name: "Alpha", state: "idle" }),
            makeWorldBot({
              id: privateBotId,
              name: "QuietBot",
              state: "idle",
              rosterOnly: true,
              peers: [{ kind: "bot", id: "bot-a", name: "Alpha" }],
            }),
          ],
          baseTime,
        ),
        baseTime,
      );

      expect(botMarkersInScene(sceneLayer)).toHaveLength(2);
      const firstMarkers = botMarkersInScene(sceneLayer).map(inspectMarkerNode);
      const firstLabels = [...labelLayer.children];

      // Roster-only bot shows its name label only (peers label hidden, zero collaboration links).
      const privateNameLabel = findTextChild(labelLayer, "QuietBot");
      expect(privateNameLabel.visible).toBe(true);
      const visiblePeersLabels = labelLayer.children.filter(
        (child) => child instanceof Text && child.visible && child.text.startsWith("with "),
      );
      expect(visiblePeersLabels).toHaveLength(0);
      expect(linkLayer.context.instructions).toHaveLength(0);

      // Identify bot-a's marker node by its position before state transitions.
      const projection = fitMapProjection(
        renderer,
        DEFAULT_WORLD_LAYOUT.cols,
        DEFAULT_WORLD_LAYOUT.rows,
        960,
        640,
      );
      const initialView = buildWorldViewModel(
        makeSnapshot(
          [
            makeWorldBot({ id: "bot-a", name: "Alpha", state: "idle" }),
            makeWorldBot({ id: privateBotId, name: "QuietBot", state: "idle", rosterOnly: true }),
          ],
          baseTime,
        ),
        DEFAULT_WORLD_LAYOUT,
        projection,
        baseTime,
      );
      const alphaScreen = initialView.markers.find((m) => m.id === "bot-a")?.screen;
      const privateScreen = initialView.markers.find((m) => m.id === privateBotId)?.screen;
      if (alphaScreen === undefined || privateScreen === undefined) {
        throw new Error("Expected screens for Alpha and QuietBot");
      }
      const alphaNode = findMarkerAtScreen(sceneLayer, alphaScreen);
      const privateNode = findMarkerAtScreen(sceneLayer, privateScreen);

      const idleAvatarWidth = alphaNode.avatarRoot.getLocalBounds().width;

      // Transition bot-a through working -> waiting -> off -> idle in place.
      const states: readonly WorldBot["state"][] = ["working", "waiting", "off", "idle"];
      states.forEach((nextState, idx) => {
        const pollTime = baseTime + (idx + 1) * 5_000;
        renderer.render(
          makeSnapshot(
            [
              makeWorldBot({ id: "bot-a", name: "Alpha", state: nextState }),
              makeWorldBot({
                id: privateBotId,
                name: "QuietBot",
                state: "idle",
                rosterOnly: true,
                peers: [{ kind: "bot", id: "bot-a", name: "Alpha" }],
              }),
            ],
            pollTime,
          ),
          pollTime,
        );

        // Exact same Pixi objects reused (no rebuild on poll).
        expect(new Set(botMarkersInScene(sceneLayer))).toEqual(
          new Set(firstMarkers.map((m) => m.container)),
        );
        expect(alphaNode.container.children[0]).toBe(alphaNode.cueUnderlay);
        expect(alphaNode.container.children[1]).toBe(alphaNode.avatarRoot);
        expect(alphaNode.container.children[2]).toBe(alphaNode.cueOverlay);
        expect(alphaNode.container.children[3]).toBe(alphaNode.badgeText);
        expect(privateNode.container.children[0]).toBe(privateNode.cueUnderlay);
        expect(privateNode.container.children[1]).toBe(privateNode.avatarRoot);
        expect(privateNode.container.children[2]).toBe(privateNode.cueOverlay);
        expect(privateNode.container.children[3]).toBe(privateNode.badgeText);
        expect(new Set(labelLayer.children)).toEqual(new Set(firstLabels));

        if (nextState === "working") {
          expect(alphaNode.cueUnderlay.context.instructions.length).toBeGreaterThan(0);
          expect(alphaNode.cueUnderlay.getLocalBounds().width).toBeGreaterThan(idleAvatarWidth + 2);
          expect(alphaNode.cueOverlay.context.instructions).toHaveLength(0);
          expect(alphaNode.badgeText.visible).toBe(false);
          expect(alphaNode.container.alpha).toBe(1);
        } else if (nextState === "waiting") {
          expect(alphaNode.cueUnderlay.context.instructions).toHaveLength(0);
          expect(alphaNode.cueOverlay.context.instructions.length).toBeGreaterThan(0);
          expect(alphaNode.badgeText.visible).toBe(true);
          expect(alphaNode.badgeText.text).toBe("!");
          expect(alphaNode.container.alpha).toBe(1);
        } else if (nextState === "off") {
          expect(alphaNode.cueUnderlay.context.instructions).toHaveLength(0);
          expect(alphaNode.cueOverlay.context.instructions.length).toBeGreaterThan(0);
          expect(alphaNode.badgeText.visible).toBe(true);
          expect(alphaNode.badgeText.text).toBe("z");
          expect(alphaNode.container.alpha).toBe(OFF_MARKER_ALPHA);
        } else {
          expect(alphaNode.cueUnderlay.context.instructions).toHaveLength(0);
          expect(alphaNode.cueOverlay.context.instructions).toHaveLength(0);
          expect(alphaNode.avatarRoot.getLocalBounds().width).toBeCloseTo(idleAvatarWidth, 3);
          expect(alphaNode.badgeText.visible).toBe(false);
          expect(alphaNode.container.alpha).toBe(1);
        }

        // Roster-only bot remains name-only with no peers or links across every poll.
        expect(privateNode.badgeText.visible).toBe(false);
        expect(privateNode.container.alpha).toBe(1);
        expect(linkLayer.context.instructions).toHaveLength(0);
      });
    } finally {
      renderer.destroy();
    }
  });
});

describe("WorldRenderer procedural avatars", () => {
  it("renders all three races with distinct race cues including a dark-elf fixture", () => {
    const synthElfId = "bot-elf-synth";
    const stage = new Container();
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT);
    const projection = fitMapProjection(
      renderer,
      DEFAULT_WORLD_LAYOUT.cols,
      DEFAULT_WORLD_LAYOUT.rows,
      960,
      640,
    );

    try {
      const { sceneLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;

      const elfAppearance = defaultAppearanceForBotId(synthElfId, { race: "dark-elf" });
      expect(elfAppearance.race).toBe("dark-elf");

      const humanAppearance: AvatarAppearance = {
        race: "human",
        sex: "male",
        height: "medium",
        build: "medium",
        hair: "brown",
        skin: "fair",
        clothing: "teal",
      };
      const dwarfAppearance: AvatarAppearance = {
        race: "dwarf",
        sex: "male",
        height: "medium",
        build: "medium",
        hair: "red",
        skin: "tan",
        clothing: "crimson",
      };

      const snapshot = makeSnapshot(
        [
          makeWorldBot({
            id: synthElfId,
            name: "Vespera",
            state: "working",
            appearance: elfAppearance,
          }),
          makeWorldBot({
            id: "bot-human",
            name: "HumanBot",
            state: "idle",
            appearance: humanAppearance,
          }),
          makeWorldBot({
            id: "bot-dwarf",
            name: "DwarfBot",
            state: "waiting",
            appearance: dwarfAppearance,
          }),
        ],
        baseTime,
      );

      renderer.render(snapshot, baseTime);
      const view = buildWorldViewModel(snapshot, DEFAULT_WORLD_LAYOUT, projection, baseTime);
      const byId = new Map(view.markers.map((m) => [m.id, m]));

      const elfModel = byId.get(synthElfId);
      const humanModel = byId.get("bot-human");
      const dwarfModel = byId.get("bot-dwarf");
      if (elfModel === undefined || humanModel === undefined || dwarfModel === undefined) {
        throw new Error("Expected view models for Vespera, HumanBot, and DwarfBot");
      }

      expect(elfModel.appearance.race).toBe("dark-elf");
      expect(humanModel.appearance.race).toBe("human");
      expect(dwarfModel.appearance.race).toBe("dwarf");

      const elfNode = findMarkerAtScreen(sceneLayer, elfModel.screen);
      const humanNode = findMarkerAtScreen(sceneLayer, humanModel.screen);
      const dwarfNode = findMarkerAtScreen(sceneLayer, dwarfModel.screen);

      // Dark elf: pointed ears tinted with skin color extending past head sides, no beard, plus working ring.
      expect(elfNode.ears.context.instructions.length).toBeGreaterThan(0);
      expect(fillColorsOf(elfNode.ears)).toContain(AVATAR_SKIN_PALETTE[elfAppearance.skin]);
      expect(elfNode.ears.getLocalBounds().width).toBeGreaterThan(
        elfNode.head.getLocalBounds().width,
      );
      expect(elfNode.beard.context.instructions).toHaveLength(0);
      expect(fillColorsOf(elfNode.head)).toContain(AVATAR_SKIN_PALETTE[elfAppearance.skin]);
      expect(fillColorsOf(elfNode.hair)).toContain(AVATAR_HAIR_PALETTE[elfAppearance.hair]);
      expect(fillColorsOf(elfNode.body)).toContain(
        AVATAR_CLOTHING_PALETTE[elfAppearance.clothing],
      );
      expect(elfNode.cueUnderlay.context.instructions.length).toBeGreaterThan(0);

      // Dwarf: beard drawn in hair color, no pointed ears, stockier body than same-height/build human, plus waiting "!" badge.
      expect(dwarfNode.beard.context.instructions.length).toBeGreaterThan(0);
      expect(fillColorsOf(dwarfNode.beard)).toContain(AVATAR_HAIR_PALETTE[dwarfAppearance.hair]);
      expect(dwarfNode.ears.context.instructions).toHaveLength(0);
      expect(fillColorsOf(dwarfNode.head)).toContain(AVATAR_SKIN_PALETTE[dwarfAppearance.skin]);
      expect(fillColorsOf(dwarfNode.hair)).toContain(AVATAR_HAIR_PALETTE[dwarfAppearance.hair]);
      expect(fillColorsOf(dwarfNode.body)).toContain(
        AVATAR_CLOTHING_PALETTE[dwarfAppearance.clothing],
      );
      expect(dwarfNode.badgeText.visible).toBe(true);
      expect(dwarfNode.badgeText.text).toBe("!");

      const dwarfBodyBounds = dwarfNode.body.getLocalBounds();
      const humanBodyBounds = humanNode.body.getLocalBounds();
      expect(dwarfBodyBounds.width).toBeGreaterThan(humanBodyBounds.width);
      expect(dwarfBodyBounds.height).toBeLessThan(humanBodyBounds.height);
      expect(dwarfBodyBounds.width / dwarfBodyBounds.height).toBeGreaterThan(
        humanBodyBounds.width / humanBodyBounds.height,
      );

      // Human: no extra race cue (neither ears nor beard), body/head/hair drawn with configured colors, no badge/ring when idle.
      expect(humanNode.ears.context.instructions).toHaveLength(0);
      expect(humanNode.beard.context.instructions).toHaveLength(0);
      expect(humanNode.body.context.instructions.length).toBeGreaterThan(0);
      expect(humanNode.head.context.instructions.length).toBeGreaterThan(0);
      expect(humanNode.hair.context.instructions.length).toBeGreaterThan(0);
      expect(fillColorsOf(humanNode.head)).toContain(AVATAR_SKIN_PALETTE[humanAppearance.skin]);
      expect(fillColorsOf(humanNode.hair)).toContain(AVATAR_HAIR_PALETTE[humanAppearance.hair]);
      expect(fillColorsOf(humanNode.body)).toContain(
        AVATAR_CLOTHING_PALETTE[humanAppearance.clothing],
      );
      expect(humanNode.cueUnderlay.context.instructions).toHaveLength(0);
      expect(humanNode.cueOverlay.context.instructions).toHaveLength(0);
      expect(humanNode.badgeText.visible).toBe(false);
    } finally {
      renderer.destroy();
    }
  });

  it("scales body by height and build, shapes hair by sex, and redraws appearance changes in place", () => {
    const stage = new Container();
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT);
    const projection = fitMapProjection(
      renderer,
      DEFAULT_WORLD_LAYOUT.cols,
      DEFAULT_WORLD_LAYOUT.rows,
      960,
      640,
    );

    try {
      const { sceneLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;

      const shortSlimMale: AvatarAppearance = {
        race: "human",
        sex: "male",
        height: "short",
        build: "slim",
        hair: "black",
        skin: "olive",
        clothing: "forest",
      };
      const mediumFemale: AvatarAppearance = {
        race: "human",
        sex: "female",
        height: "medium",
        build: "medium",
        hair: "blonde",
        skin: "brown",
        clothing: "gold",
      };
      const tallStockyMale: AvatarAppearance = {
        race: "human",
        sex: "male",
        height: "tall",
        build: "stocky",
        hair: "blue",
        skin: "deep",
        clothing: "ivory",
      };

      const snapshot1 = makeSnapshot(
        [
          makeWorldBot({ id: "bot-s", name: "ShortSlim", state: "idle", appearance: shortSlimMale }),
          makeWorldBot({ id: "bot-m", name: "MedFemale", state: "idle", appearance: mediumFemale }),
          makeWorldBot({ id: "bot-t", name: "TallStocky", state: "idle", appearance: tallStockyMale }),
        ],
        baseTime,
      );

      renderer.render(snapshot1, baseTime);
      const view1 = buildWorldViewModel(snapshot1, DEFAULT_WORLD_LAYOUT, projection, baseTime);
      const byId1 = new Map(view1.markers.map((m) => [m.id, m]));
      const shortScreen = byId1.get("bot-s")?.screen;
      const medScreen = byId1.get("bot-m")?.screen;
      const tallScreen = byId1.get("bot-t")?.screen;
      if (shortScreen === undefined || medScreen === undefined || tallScreen === undefined) {
        throw new Error("Expected screens for size comparison bots");
      }

      const shortNode = findMarkerAtScreen(sceneLayer, shortScreen);
      const medNode = findMarkerAtScreen(sceneLayer, medScreen);
      const tallNode = findMarkerAtScreen(sceneLayer, tallScreen);

      // Height progression: short < medium < tall.
      expect(shortNode.body.getLocalBounds().height).toBeLessThan(
        medNode.body.getLocalBounds().height,
      );
      expect(medNode.body.getLocalBounds().height).toBeLessThan(
        tallNode.body.getLocalBounds().height,
      );

      // Build progression: slim < medium < stocky.
      expect(shortNode.body.getLocalBounds().width).toBeLessThan(
        medNode.body.getLocalBounds().width,
      );
      expect(medNode.body.getLocalBounds().width).toBeLessThan(
        tallNode.body.getLocalBounds().width,
      );

      // Sex hair shape: female hair extends taller (longer side locks) than male hair.
      expect(medNode.hair.getLocalBounds().height).toBeGreaterThan(
        shortNode.hair.getLocalBounds().height,
      );

      // Updating a bot's appearance from /api/world redraws layers in place without replacing Pixi nodes.
      const editedAppearance: AvatarAppearance = {
        race: "dark-elf",
        sex: "female",
        height: "tall",
        build: "slim",
        hair: "purple",
        skin: "pale",
        clothing: "rust",
      };
      renderer.render(
        makeSnapshot(
          [
            makeWorldBot({ id: "bot-s", name: "ShortSlim", state: "idle", appearance: editedAppearance }),
            makeWorldBot({ id: "bot-m", name: "MedFemale", state: "idle", appearance: mediumFemale }),
            makeWorldBot({ id: "bot-t", name: "TallStocky", state: "idle", appearance: tallStockyMale }),
          ],
          baseTime + 5_000,
        ),
        baseTime + 5_000,
      );

      expect(shortNode.container.children[1]).toBe(shortNode.avatarRoot);
      expect(shortNode.ears.context.instructions.length).toBeGreaterThan(0);
      expect(shortNode.beard.context.instructions).toHaveLength(0);
      expect(fillColorsOf(shortNode.head)).toContain(AVATAR_SKIN_PALETTE.pale);
      expect(fillColorsOf(shortNode.hair)).toContain(AVATAR_HAIR_PALETTE.purple);
      expect(fillColorsOf(shortNode.body)).toContain(AVATAR_CLOTHING_PALETTE.rust);
    } finally {
      renderer.destroy();
    }
  });

  it("renders a roster-only bot's avatar from snapshot appearance while keeping it name-only without peers", () => {
    const privateBotId = "bot-private";
    const stage = new Container();
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT);
    const projection = fitMapProjection(
      renderer,
      DEFAULT_WORLD_LAYOUT.cols,
      DEFAULT_WORLD_LAYOUT.rows,
      960,
      640,
    );

    try {
      const { linkLayer, sceneLayer, labelLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;
      const privateAppearance: AvatarAppearance = {
        race: "dwarf",
        sex: "female",
        height: "short",
        build: "stocky",
        hair: "white",
        skin: "fair",
        clothing: "slate",
      };

      const snapshot = makeSnapshot(
        [
          makeWorldBot({
            id: privateBotId,
            name: "QuietBot",
            state: "idle",
            rosterOnly: true,
            appearance: privateAppearance,
            peers: [{ kind: "bot", id: "bot-other", name: "Other" }],
          }),
        ],
        baseTime,
      );

      renderer.render(snapshot, baseTime);
      const view = buildWorldViewModel(snapshot, DEFAULT_WORLD_LAYOUT, projection, baseTime);
      const privateModel = view.markers.find((m) => m.id === privateBotId);
      if (privateModel === undefined) {
        throw new Error("Expected QuietBot marker model");
      }

      const privateNode = findMarkerAtScreen(sceneLayer, privateModel.screen);
      expect(privateNode.beard.context.instructions.length).toBeGreaterThan(0);
      expect(fillColorsOf(privateNode.body)).toContain(AVATAR_CLOTHING_PALETTE.slate);
      expect(fillColorsOf(privateNode.hair)).toContain(AVATAR_HAIR_PALETTE.white);
      expect(findTextChild(labelLayer, "QuietBot").visible).toBe(true);
      const visiblePeers = labelLayer.children.filter(
        (child) => child instanceof Text && child.visible && child.text.startsWith("with "),
      );
      expect(visiblePeers).toHaveLength(0);
      expect(linkLayer.context.instructions).toHaveLength(0);
    } finally {
      renderer.destroy();
    }
  });

  it("supports pointer hit-testing to select, switch, and dismiss bots including a roster-only bot without exposing peers", () => {
    const privateBotId = "bot-private";
    const stage = new Container();
    const selections: (EditableBot | null)[] = [];
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT, undefined, (bot) => {
      selections.push(bot);
    });
    const projection = fitMapProjection(
      renderer,
      DEFAULT_WORLD_LAYOUT.cols,
      DEFAULT_WORLD_LAYOUT.rows,
      960,
      640,
    );

    try {
      const { root, sceneLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;
      const alphaAppearance = defaultAppearanceForBotId("bot-alpha");
      const privateAppearance = defaultAppearanceForBotId(privateBotId);

      const snapshot = makeSnapshot(
        [
          makeWorldBot({
            id: "bot-alpha",
            name: "Alpha",
            state: "idle",
            appearance: alphaAppearance,
            peers: [{ kind: "bot", id: "bot-peer", name: "Peer" }],
          }),
          makeWorldBot({
            id: privateBotId,
            name: "QuietBot",
            state: "idle",
            rosterOnly: true,
            appearance: privateAppearance,
            peers: [{ kind: "bot", id: "bot-alpha", name: "Alpha" }],
          }),
        ],
        baseTime,
      );

      renderer.render(snapshot, baseTime);
      const view = buildWorldViewModel(snapshot, DEFAULT_WORLD_LAYOUT, projection, baseTime);
      const alphaScreen = view.markers.find((m) => m.id === "bot-alpha")?.screen;
      const privateScreen = view.markers.find((m) => m.id === privateBotId)?.screen;
      if (alphaScreen === undefined || privateScreen === undefined) {
        throw new Error("Expected screens for Alpha and QuietBot");
      }

      const alphaNode = findMarkerAtScreen(sceneLayer, alphaScreen);
      const privateNode = findMarkerAtScreen(sceneLayer, privateScreen);

      // Markers are interactive with pointer cursors and bounded hit areas covering the avatar.
      expect(alphaNode.container.eventMode).toBe("static");
      expect(alphaNode.container.cursor).toBe("pointer");
      expect(alphaNode.container.hitArea).toBeInstanceOf(Rectangle);
      if (alphaNode.container.hitArea instanceof Rectangle) {
        expect(alphaNode.container.hitArea.contains(0, 0)).toBe(true);
        expect(alphaNode.container.hitArea.contains(200, 200)).toBe(false);
      }

      // Root background covers viewport so empty-space taps dismiss selection.
      expect(root.eventMode).toBe("static");
      expect(root.hitArea).toBeInstanceOf(Rectangle);
      if (root.hitArea instanceof Rectangle) {
        expect(root.hitArea.contains(10, 10)).toBe(true);
      }

      const boundary = new EventBoundary(stage);

      // Clicking Alpha selects it, stops propagation, highlights its underlay, and passes id/name/appearance only.
      const alphaTap = new FederatedPointerEvent(boundary);
      const stopSpy = vi.spyOn(alphaTap, "stopPropagation");
      alphaNode.container.emit("pointertap", alphaTap);
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(selections).toEqual([
        { id: "bot-alpha", name: "Alpha", appearance: alphaAppearance },
      ]);
      expect(alphaNode.cueUnderlay.context.instructions.length).toBeGreaterThan(0);

      // Clicking roster-only bot switches selection to it (name + appearance only, no peers key).
      privateNode.container.emit("pointertap", new FederatedPointerEvent(boundary));
      expect(selections).toHaveLength(2);
      const selectedPrivate = selections[1];
      expect(selectedPrivate).toEqual({
        id: privateBotId,
        name: "QuietBot",
        appearance: privateAppearance,
      });
      if (selectedPrivate !== null && selectedPrivate !== undefined) {
        expect(Object.keys(selectedPrivate).sort()).toEqual(["appearance", "id", "name"]);
      }
      expect(alphaNode.cueUnderlay.context.instructions).toHaveLength(0);
      expect(privateNode.cueUnderlay.context.instructions.length).toBeGreaterThan(0);

      // Clicking empty space dismisses selection and clears highlight.
      root.emit("pointertap", new FederatedPointerEvent(boundary));
      expect(selections[2]).toBeNull();
      expect(privateNode.cueUnderlay.context.instructions).toHaveLength(0);

      // Selecting Alpha then removing Alpha from the next snapshot dismisses selection cleanly.
      alphaNode.container.emit("pointertap", new FederatedPointerEvent(boundary));
      expect(selections[3]?.id).toBe("bot-alpha");
      renderer.render(
        makeSnapshot(
          [
            makeWorldBot({
              id: privateBotId,
              name: "QuietBot",
              state: "idle",
              rosterOnly: true,
              appearance: privateAppearance,
            }),
          ],
          baseTime + 5_000,
        ),
        baseTime + 5_000,
      );
      expect(selections[4]).toBeNull();
    } finally {
      renderer.destroy();
    }
  });

  it("frames all four zones at 1440x900 above the old 12px radius cap with clearly visible dark-elf ears, dwarf beard, and state cues", () => {
    const viewportWidth = 1440;
    const viewportHeight = 900;

    // Default 24x24 town layout frames all four zones and their headings inside 1440x900.
    const townProjection = fitGridProjection(
      DEFAULT_WORLD_LAYOUT.cols,
      DEFAULT_WORLD_LAYOUT.rows,
      viewportWidth,
      viewportHeight,
    );
    for (const region of DEFAULT_WORLD_LAYOUT.zones) {
      for (const tile of region.tiles) {
        for (const corner of tileDiamondPoints(tile, townProjection)) {
          expect(corner.x).toBeGreaterThanOrEqual(0);
          expect(corner.x).toBeLessThanOrEqual(viewportWidth);
          expect(corner.y).toBeGreaterThanOrEqual(0);
          expect(corner.y).toBeLessThanOrEqual(viewportHeight);
        }
      }
    }
    const townZoneLabels = buildZoneLabels(DEFAULT_WORLD_LAYOUT, townProjection);
    expect(townZoneLabels).toHaveLength(4);
    expect(townZoneLabels.map((label) => label.text)).toEqual([
      "Office",
      "Park",
      "Café",
      "Home 1",
    ]);
    for (const label of townZoneLabels) {
      expect(label.rect.x).toBeGreaterThanOrEqual(0);
      expect(label.rect.y).toBeGreaterThanOrEqual(0);
      expect(label.rect.x + label.rect.width).toBeLessThanOrEqual(viewportWidth);
      expect(label.rect.y + label.rect.height).toBeLessThanOrEqual(viewportHeight);
    }

    const projection = fitGridProjection(
      COMPACT_FOUR_ZONE_LAYOUT.cols,
      COMPACT_FOUR_ZONE_LAYOUT.rows,
      viewportWidth,
      viewportHeight,
    );

    // Framing scales above the old 32px tileHeight / 12px markerRadius caps on a 14x14 map.
    expect(projection.tileHeight).toBeGreaterThan(32);
    const radius = markerRadius(projection);
    expect(radius).toBeGreaterThan(12);
    expect(radius).toBeGreaterThanOrEqual(20);

    // Every tile corner of all four zones and every zone label stays inside the 1440x900 viewport.
    for (const region of COMPACT_FOUR_ZONE_LAYOUT.zones) {
      for (const tile of region.tiles) {
        for (const corner of tileDiamondPoints(tile, projection)) {
          expect(corner.x).toBeGreaterThanOrEqual(0);
          expect(corner.x).toBeLessThanOrEqual(viewportWidth);
          expect(corner.y).toBeGreaterThanOrEqual(0);
          expect(corner.y).toBeLessThanOrEqual(viewportHeight);
        }
      }
    }
    const zoneLabels = buildZoneLabels(COMPACT_FOUR_ZONE_LAYOUT, projection);
    expect(zoneLabels).toHaveLength(4);
    for (const label of zoneLabels) {
      expect(label.rect.x).toBeGreaterThanOrEqual(0);
      expect(label.rect.y).toBeGreaterThanOrEqual(0);
      expect(label.rect.x + label.rect.width).toBeLessThanOrEqual(viewportWidth);
      expect(label.rect.y + label.rect.height).toBeLessThanOrEqual(viewportHeight);
    }

    const stage = new Container();
    const renderer = new WorldRenderer(stage, COMPACT_FOUR_ZONE_LAYOUT);
    try {
      renderer.resize(viewportWidth, viewportHeight);
      const { sceneLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;

      const darkElfFemale: AvatarAppearance = {
        race: "dark-elf",
        sex: "female",
        height: "medium",
        build: "slim",
        hair: "silver",
        skin: "pale",
        clothing: "violet",
      };
      const dwarfMale: AvatarAppearance = {
        race: "dwarf",
        sex: "male",
        height: "medium",
        build: "stocky",
        hair: "red",
        skin: "tan",
        clothing: "crimson",
      };
      const dwarfFemaleOff: AvatarAppearance = {
        race: "dwarf",
        sex: "female",
        height: "short",
        build: "medium",
        hair: "white",
        skin: "fair",
        clothing: "slate",
      };

      const synthElfId = "bot-elf-synth";
      const snapshot = makeSnapshot(
        [
          makeWorldBot({
            id: synthElfId,
            name: "Vespera",
            state: "working",
            appearance: darkElfFemale,
          }),
          makeWorldBot({
            id: "bot-dwarf-wait",
            name: "Borin",
            state: "waiting",
            appearance: dwarfMale,
          }),
          makeWorldBot({
            id: "bot-dwarf-off",
            name: "Helga",
            state: "off",
            appearance: dwarfFemaleOff,
          }),
        ],
        baseTime,
      );

      renderer.render(snapshot, baseTime);
      const renderedProjection = fitMapProjection(
        renderer,
        COMPACT_FOUR_ZONE_LAYOUT.cols,
        COMPACT_FOUR_ZONE_LAYOUT.rows,
        viewportWidth,
        viewportHeight,
      );
      const view = buildWorldViewModel(
        snapshot,
        COMPACT_FOUR_ZONE_LAYOUT,
        renderedProjection,
        baseTime,
      );
      const byId = new Map(view.markers.map((m) => [m.id, m]));
      const elfScreen = byId.get(synthElfId)?.screen;
      const dwarfScreen = byId.get("bot-dwarf-wait")?.screen;
      const offScreen = byId.get("bot-dwarf-off")?.screen;
      if (elfScreen === undefined || dwarfScreen === undefined || offScreen === undefined) {
        throw new Error("Expected rendered screens for dark-elf and dwarf bots");
      }

      const elfNode = findMarkerAtScreen(sceneLayer, elfScreen);
      const dwarfNode = findMarkerAtScreen(sceneLayer, dwarfScreen);
      const offNode = findMarkerAtScreen(sceneLayer, offScreen);

      // Dark-elf ears protrude well beyond both the head and female hair locks.
      const elfHead = elfNode.head.getLocalBounds();
      const elfHair = elfNode.hair.getLocalBounds();
      const elfEars = elfNode.ears.getLocalBounds();
      expect(elfEars.width).toBeGreaterThan(elfHead.width * 2);
      expect((elfEars.width - elfHead.width) / 2).toBeGreaterThanOrEqual(8);
      expect((elfEars.width - elfHair.width) / 2).toBeGreaterThanOrEqual(6);
      expect(elfEars.height).toBeGreaterThanOrEqual(elfHead.height * 0.45);
      expect(elfEars.height).toBeGreaterThanOrEqual(8);

      // Dwarf beard is broad and tall relative to the head and stays above the boots.
      const dwarfHead = dwarfNode.head.getLocalBounds();
      const dwarfBeard = dwarfNode.beard.getLocalBounds();
      const dwarfBody = dwarfNode.body.getLocalBounds();
      expect(dwarfBeard.width).toBeGreaterThanOrEqual(dwarfHead.width);
      expect(dwarfBeard.width).toBeGreaterThanOrEqual(18);
      expect(dwarfBeard.height).toBeGreaterThanOrEqual(dwarfHead.height * 0.85);
      expect(dwarfBeard.height).toBeGreaterThanOrEqual(15);
      expect(dwarfBeard.maxY).toBeLessThanOrEqual(dwarfBody.maxY);

      // State cues still wrap cleanly around the larger avatars without oversizing badges.
      const elfAvatarBounds = elfNode.avatarRoot.getLocalBounds();
      const elfRingBounds = elfNode.cueUnderlay.getLocalBounds();
      const unselectedRingWidth = elfRingBounds.width;
      expect(unselectedRingWidth).toBeGreaterThan(elfAvatarBounds.width + 4);
      expect(elfRingBounds.height).toBeGreaterThan(elfAvatarBounds.height + 4);

      const dwarfAvatarBounds = dwarfNode.avatarRoot.getLocalBounds();
      const dwarfBadgeBounds = dwarfNode.cueOverlay.getLocalBounds();
      expect(dwarfBadgeBounds.maxX).toBeGreaterThan(dwarfAvatarBounds.maxX);
      expect(dwarfBadgeBounds.minY).toBeLessThanOrEqual(dwarfAvatarBounds.minY);
      expect(dwarfBadgeBounds.width).toBeLessThanOrEqual(24);
      expect(dwarfNode.badgeText.visible).toBe(true);
      expect(dwarfNode.badgeText.text).toBe("!");

      expect(offNode.container.alpha).toBe(OFF_MARKER_ALPHA);
      expect(offNode.badgeText.visible).toBe(true);
      expect(offNode.badgeText.text).toBe("z");

      // Selection halo wraps cleanly around the larger working ring when selected.
      renderer.setSelectedBotId(synthElfId);
      const selectedRingBounds = elfNode.cueUnderlay.getLocalBounds();
      expect(selectedRingBounds.width).toBeGreaterThan(unselectedRingWidth + 4);
    } finally {
      renderer.destroy();
    }
  });

  it("keeps labels non-overlapping at 1440x900 and never pushes a work-area label into another zone without a leader", () => {
    const projection = fitGridProjection(
      DEFAULT_WORLD_LAYOUT.cols,
      DEFAULT_WORLD_LAYOUT.rows,
      1440,
      900,
    );
    const zoneLabels = buildZoneLabels(DEFAULT_WORLD_LAYOUT, projection);
    const zoneIdByTile = new Map<string, string>();
    for (const region of DEFAULT_WORLD_LAYOUT.zones) {
      for (const tile of region.tiles) {
        zoneIdByTile.set(tileKey(tile), region.id);
      }
    }

    const labelTouchesOtherZone = (rect: LabelRect, ownZoneId: string | null): boolean => {
      const cx = rect.x + rect.width / 2;
      const cy = rect.y + rect.height / 2;
      const points = [
        { x: cx, y: cy },
        { x: rect.x, y: rect.y },
        { x: rect.x + rect.width, y: rect.y },
        { x: rect.x, y: rect.y + rect.height },
        { x: rect.x + rect.width, y: rect.y + rect.height },
        { x: cx, y: rect.y },
        { x: cx, y: rect.y + rect.height },
      ];
      for (const pt of points) {
        const tile = screenToTile(pt, projection);
        const zoneId = zoneIdByTile.get(tileKey({ x: Math.round(tile.x), y: Math.round(tile.y) })) ?? null;
        if (zoneId !== null && zoneId !== ownZoneId) {
          return true;
        }
      }
      return false;
    };

    // Crowded multi-zone snapshot across work-a, work-b, lounge, and homes.
    const crowdedSnapshot = makeSnapshot([
      makeWorldBot({
        id: "bot-pm",
        name: "Synth PM",
        state: "collaborating",
        peers: [
          { kind: "bot", id: "bot-arch", name: "Systems Architect" },
          { kind: "bot", id: "bot-reviewer", name: "Release Reviewer" },
        ],
      }),
      makeWorldBot({
        id: "bot-arch",
        name: "Systems Architect",
        state: "collaborating",
        peers: [{ kind: "bot", id: "bot-pm", name: "Synth PM" }],
      }),
      makeWorldBot({
        id: "bot-reviewer",
        name: "Release Reviewer",
        state: "collaborating",
        peers: [{ kind: "bot", id: "bot-pm", name: "Synth PM" }],
      }),
      makeWorldBot({ id: "bot-elf-synth", name: "Vespera", state: "working" }),
      makeWorldBot({ id: "bot-w1", name: "Build Runner", state: "working" }),
      makeWorldBot({ id: "bot-w2", name: "Code Reviewer", state: "working" }),
      makeWorldBot({ id: "bot-l1", name: "Lounge Alpha", state: "waiting" }),
      makeWorldBot({ id: "bot-l2", name: "Lounge Beta", state: "waiting" }),
      makeWorldBot({ id: "bot-l3", name: "Lounge Gamma", state: "idle" }),
      makeWorldBot({ id: "bot-l4", name: "Lounge Delta", state: "idle" }),
      makeWorldBot({ id: "bot-h1", name: "Home Sleeper One", state: "off" }),
      makeWorldBot({ id: "bot-h2", name: "Home Sleeper Two", state: "off" }),
    ]);

    const view = buildWorldViewModel(crowdedSnapshot, DEFAULT_WORLD_LAYOUT, projection);
    const placed = layoutMarkerLabels(view.markers, zoneLabels, projection, DEFAULT_WORLD_LAYOUT);

    const allBoxes = [
      ...zoneLabels.map((z) => ({ id: `zone:${z.id}`, rect: z.rect })),
      ...view.markers.map((m) => {
        const entry = placed.get(m.id);
        if (entry === undefined) {
          throw new Error(`Missing laid-out label for ${m.id}`);
        }
        return { id: `bot:${m.id}`, rect: entry.rect };
      }),
    ];
    assertNoRectIntersections(allBoxes);

    for (const marker of view.markers) {
      const entry = placed.get(marker.id);
      if (entry === undefined) {
        throw new Error(`Missing laid-out label for ${marker.id}`);
      }
      const ownZoneId = zoneIdByTile.get(tileKey(marker.tile)) ?? null;
      if (labelTouchesOtherZone(entry.rect, ownZoneId)) {
        expect(
          entry.leaderFrom !== null && entry.leaderTo !== null,
          `Expected leader line when "${marker.name}" label crosses outside zone "${String(ownZoneId)}"`,
        ).toBe(true);
      }
    }

    // Direct boundary stress test: dense bots along the bottom edge of Work A & Work B right above Lounge.
    const boundaryMarkers = [
      { id: "wa-top-1", name: "Work Top One", peersText: null, tile: { x: 2, y: 3 } },
      { id: "wa-top-2", name: "Work Top Two", peersText: null, tile: { x: 3, y: 3 } },
      { id: "wa-top-3", name: "Work Top Three", peersText: null, tile: { x: 4, y: 3 } },
      { id: "wa-bot-1", name: "Work Edge One", peersText: null, tile: { x: 2, y: 4 } },
      { id: "wa-bot-2", name: "Work Edge Two", peersText: null, tile: { x: 3, y: 4 } },
      { id: "wa-bot-3", name: "Work Edge Three", peersText: null, tile: { x: 4, y: 4 } },
      { id: "wb-top-1", name: "WorkB Top One", peersText: null, tile: { x: 8, y: 3 } },
      { id: "wb-bot-1", name: "WorkB Edge One", peersText: null, tile: { x: 8, y: 4 } },
      { id: "lg-top-1", name: "Lounge Top", peersText: null, tile: { x: 5, y: 6 } },
    ].map((item) => ({
      id: item.id,
      name: item.name,
      peersText: item.peersText,
      tile: item.tile,
      screen: tileToScreen(item.tile, projection),
    }));

    const boundaryPlaced = layoutMarkerLabels(
      boundaryMarkers,
      zoneLabels,
      projection,
      DEFAULT_WORLD_LAYOUT,
    );
    const boundaryBoxes = [
      ...zoneLabels.map((z) => ({ id: `zone:${z.id}`, rect: z.rect })),
      ...boundaryMarkers.map((m) => {
        const entry = boundaryPlaced.get(m.id);
        if (entry === undefined) {
          throw new Error(`Missing boundary label for ${m.id}`);
        }
        return { id: `bot:${m.id}`, rect: entry.rect };
      }),
    ];
    assertNoRectIntersections(boundaryBoxes);

    for (const marker of boundaryMarkers) {
      const entry = boundaryPlaced.get(marker.id);
      if (entry === undefined) {
        throw new Error(`Missing boundary label for ${marker.id}`);
      }
      const ownZoneId = zoneIdByTile.get(tileKey(marker.tile)) ?? null;
      if (labelTouchesOtherZone(entry.rect, ownZoneId)) {
        expect(
          entry.leaderFrom !== null && entry.leaderTo !== null,
          `Expected leader line when boundary marker "${marker.name}" crosses outside zone "${String(ownZoneId)}"`,
        ).toBe(true);
      }
    }
  });
});

function makeTestSpriteMetrics(
  race: AvatarAppearance["race"],
  height: AvatarAppearance["height"],
  rect: {
    readonly minX: number;
    readonly maxX: number;
    readonly minY: number;
    readonly maxY: number;
  },
  radius: number,
  worldScale = 1,
) {
  const topToFootHeight = rect.maxY - rect.minY + 1;
  const scale = computeAvatarSpriteScale(race, height, topToFootHeight, worldScale);
  return computeAvatarSpriteMetrics({
    frame: AVATAR_SPRITE_FRAME,
    foot: AVATAR_SPRITE_FOOT,
    bounds: { ...rect, topToFootHeight },
    scale,
    radius,
  });
}

function spriteBodyRect(
  screen: { readonly x: number; readonly y: number },
  metrics: { readonly halfWidth: number; readonly topY: number; readonly bottomY: number },
): LabelRect {
  return {
    x: screen.x - metrics.halfWidth,
    y: screen.y + metrics.topY,
    width: metrics.halfWidth * 2,
    height: metrics.bottomY - metrics.topY,
  };
}

describe("WorldRenderer pixel-art sprites", () => {
  it("falls back to procedural avatars while loading or missing, then swaps to nearest-neighbor remapped sprites pinned to procedural footY", async () => {
    const elfBody: AvatarBodyKey = { race: "dark-elf", sex: "female", build: "slim" };
    const elfBodyId = formatAvatarBodyId(elfBody);
    const harness = createControlledSpriteCache(
      { [elfBodyId]: { minX: 16, maxX: 45, minY: 19, maxY: 74 } },
      { deferred: true },
    );

    const stage = new Container();
    const renderer = new WorldRenderer(
      stage,
      DEFAULT_WORLD_LAYOUT,
      undefined,
      undefined,
      harness.cache,
    );
    const projection = fitMapProjection(
      renderer,
      DEFAULT_WORLD_LAYOUT.cols,
      DEFAULT_WORLD_LAYOUT.rows,
      960,
      640,
    );
    const radius = markerRadius(projection);

    try {
      const { sceneLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;

      const elfAppearance: AvatarAppearance = {
        ...elfBody,
        height: "medium",
        hair: "silver",
        skin: "pale",
        clothing: "violet",
      };
      const missingAppearance: AvatarAppearance = {
        race: "dwarf",
        sex: "male",
        height: "medium",
        build: "stocky",
        hair: "red",
        skin: "tan",
        clothing: "crimson",
      };

      const snapshot = makeSnapshot(
        [
          makeWorldBot({ id: "bot-elf", name: "ElfBot", state: "working", appearance: elfAppearance }),
          makeWorldBot({
            id: "bot-missing",
            name: "MissingSprite",
            state: "idle",
            appearance: missingAppearance,
          }),
        ],
        baseTime,
      );

      renderer.render(snapshot, baseTime);
      const view = buildWorldViewModel(snapshot, DEFAULT_WORLD_LAYOUT, projection, baseTime);
      const elfScreen = view.markers.find((m) => m.id === "bot-elf")?.screen;
      const missingScreen = view.markers.find((m) => m.id === "bot-missing")?.screen;
      if (elfScreen === undefined || missingScreen === undefined) {
        throw new Error("Expected screens for bot-elf and bot-missing");
      }

      const elfNode = findMarkerAtScreen(sceneLayer, elfScreen);
      const missingNode = findMarkerAtScreen(sceneLayer, missingScreen);

      // While still loading, both bots render via the procedural fallback path.
      expect(elfNode.sprite.visible).toBe(false);
      expect(elfNode.body.visible).toBe(true);
      expect(elfNode.ears.visible).toBe(true);
      expect(elfNode.ears.context.instructions.length).toBeGreaterThan(0);

      expect(missingNode.sprite.visible).toBe(false);
      expect(missingNode.body.visible).toBe(true);
      expect(missingNode.beard.visible).toBe(true);
      expect(missingNode.beard.context.instructions.length).toBeGreaterThan(0);

      // Finish loading dark-elf-female-slim: bot-elf swaps automatically to its remapped nearest-neighbor Sprite.
      await harness.resolveBody(elfBodyId);

      expect(elfNode.sprite.visible).toBe(true);
      expect(elfNode.body.visible).toBe(false);
      expect(elfNode.ears.visible).toBe(false);
      expect(elfNode.head.visible).toBe(false);
      expect(elfNode.hair.visible).toBe(false);
      expect(elfNode.beard.visible).toBe(false);
      expect(elfNode.shadow.visible).toBe(true);

      // Nearest-neighbor sampling, foot anchor, and foot planted at the procedural footY.
      expect(elfNode.sprite.texture.source.scaleMode).toBe(AVATAR_SPRITE_SCALE_MODE);
      expect(elfNode.sprite.anchor.x).toBeCloseTo(AVATAR_SPRITE_ANCHOR.x, 6);
      expect(elfNode.sprite.anchor.y).toBeCloseTo(AVATAR_SPRITE_ANCHOR.y, 6);
      expect(elfNode.sprite.position.x).toBe(0);
      expect(elfNode.sprite.position.y).toBeCloseTo(avatarFootY(radius), 6);

      // Verify palette-swapped pixels inside the displayed Sprite texture.
      const source = elfNode.sprite.texture.source;
      expect(source).toBeInstanceOf(BufferImageSource);
      if (!(source instanceof BufferImageSource) || !(source.resource instanceof Uint8Array)) {
        throw new Error("Expected Uint8Array BufferImageSource on displayed sprite");
      }
      const pixelData = source.resource;
      const ramps = resolveAvatarTargetRamps({
        skin: elfAppearance.skin,
        hair: elfAppearance.hair,
        clothing: elfAppearance.clothing,
      });
      const rgbAt = (x: number, y: number): number => {
        const off = (y * AVATAR_SPRITE_FRAME.width + x) * 4;
        return (
          ((pixelData[off] ?? 0) << 16) |
          ((pixelData[off + 1] ?? 0) << 8) |
          (pixelData[off + 2] ?? 0)
        );
      };
      expect(rgbAt(20, 19)).toBe(ramps.hair[1]);
      expect(rgbAt(20, 20)).toBe(ramps.skin[1]);
      expect(rgbAt(20, 21)).toBe(ramps.clothing[1]);

      // Missing body stays on procedural fallback.
      expect(missingNode.sprite.visible).toBe(false);
      expect(missingNode.body.visible).toBe(true);
      expect(missingNode.beard.visible).toBe(true);
    } finally {
      renderer.destroy();
      harness.destroy();
    }
  });

  it("normalizes per-race height targets (48/54/58) and scales short/medium/tall about the foot without rebuilding textures", async () => {
    const dwarfBody: AvatarBodyKey = { race: "dwarf", sex: "female", build: "slim" };
    const humanBody: AvatarBodyKey = { race: "human", sex: "male", build: "medium" };
    const elfBody: AvatarBodyKey = { race: "dark-elf", sex: "female", build: "medium" };

    // Intentionally tall raw dwarf (60px), short raw human (50px), and 55px raw dark-elf.
    const harness = createControlledSpriteCache({
      [formatAvatarBodyId(dwarfBody)]: { minX: 19, maxX: 46, minY: 15, maxY: 74 },
      [formatAvatarBodyId(humanBody)]: { minX: 18, maxX: 46, minY: 25, maxY: 74 },
      [formatAvatarBodyId(elfBody)]: { minX: 17, maxX: 41, minY: 20, maxY: 74 },
    });

    const dwarfApp: AvatarAppearance = {
      ...dwarfBody,
      height: "medium",
      hair: "brown",
      skin: "fair",
      clothing: "rust",
    };
    const humanApp: AvatarAppearance = {
      ...humanBody,
      height: "medium",
      hair: "black",
      skin: "olive",
      clothing: "teal",
    };
    const elfApp: AvatarAppearance = {
      ...elfBody,
      height: "medium",
      hair: "silver",
      skin: "pale",
      clothing: "violet",
    };

    await Promise.all([
      harness.preloadAppearance(dwarfApp),
      harness.preloadAppearance(humanApp),
      harness.preloadAppearance(elfApp),
    ]);

    const stage = new Container();
    const renderer = new WorldRenderer(
      stage,
      DEFAULT_WORLD_LAYOUT,
      undefined,
      undefined,
      harness.cache,
    );
    const projection = fitMapProjection(
      renderer,
      DEFAULT_WORLD_LAYOUT.cols,
      DEFAULT_WORLD_LAYOUT.rows,
      960,
      640,
    );
    const expectedFootY = avatarFootY(markerRadius(projection));
    const worldScale = worldScaleForProjection(projection);

    try {
      const { sceneLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;

      const snapMedium = makeSnapshot(
        [
          makeWorldBot({ id: "bot-dwarf", name: "Dwarf", state: "idle", appearance: dwarfApp }),
          makeWorldBot({ id: "bot-human", name: "Human", state: "idle", appearance: humanApp }),
          makeWorldBot({ id: "bot-elf", name: "Elf", state: "idle", appearance: elfApp }),
        ],
        baseTime,
      );
      renderer.render(snapMedium, baseTime);

      const view = buildWorldViewModel(snapMedium, DEFAULT_WORLD_LAYOUT, projection, baseTime);
      const byId = new Map(view.markers.map((m) => [m.id, m]));
      const dwarfMarker = byId.get("bot-dwarf");
      const humanMarker = byId.get("bot-human");
      const elfMarker = byId.get("bot-elf");
      if (dwarfMarker === undefined || humanMarker === undefined || elfMarker === undefined) {
        throw new Error("Expected view markers for dwarf, human, and elf");
      }
      const dwarfNode = findMarkerAtScreen(sceneLayer, dwarfMarker.screen);
      const humanNode = findMarkerAtScreen(sceneLayer, humanMarker.screen);
      const elfNode = findMarkerAtScreen(sceneLayer, elfMarker.screen);

      // Per-race normalization brings all three bodies to dwarf 48, human 54, dark-elf 58, scaled by worldScale.
      expect(dwarfNode.sprite.scale.x).toBeCloseTo(
        (AVATAR_SPRITE_RACE_TARGET_HEIGHT.dwarf / 60) * worldScale,
        6,
      );
      expect(dwarfNode.sprite.scale.y).toBeCloseTo(
        (AVATAR_SPRITE_RACE_TARGET_HEIGHT.dwarf / 60) * worldScale,
        6,
      );
      expect(humanNode.sprite.scale.x).toBeCloseTo(
        (AVATAR_SPRITE_RACE_TARGET_HEIGHT.human / 50) * worldScale,
        6,
      );
      expect(humanNode.sprite.scale.y).toBeCloseTo(
        (AVATAR_SPRITE_RACE_TARGET_HEIGHT.human / 50) * worldScale,
        6,
      );
      expect(elfNode.sprite.scale.x).toBeCloseTo(
        (AVATAR_SPRITE_RACE_TARGET_HEIGHT["dark-elf"] / 55) * worldScale,
        6,
      );
      expect(elfNode.sprite.scale.y).toBeCloseTo(
        (AVATAR_SPRITE_RACE_TARGET_HEIGHT["dark-elf"] / 55) * worldScale,
        6,
      );

      expect(dwarfNode.sprite.position.y).toBeCloseTo(expectedFootY, 6);
      expect(humanNode.sprite.position.y).toBeCloseTo(expectedFootY, 6);
      expect(elfNode.sprite.position.y).toBeCloseTo(expectedFootY, 6);

      const mediumHumanTexture = humanNode.sprite.texture;

      // Change human height to short, then tall: display scale updates about the foot, Texture is reused.
      renderer.render(
        makeSnapshot(
          [
            makeWorldBot({ id: "bot-dwarf", name: "Dwarf", state: "idle", appearance: dwarfApp }),
            makeWorldBot({
              id: "bot-human",
              name: "Human",
              state: "idle",
              appearance: { ...humanApp, height: "short" },
            }),
            makeWorldBot({ id: "bot-elf", name: "Elf", state: "idle", appearance: elfApp }),
          ],
          baseTime + 5_000,
        ),
        baseTime + 5_000,
      );
      expect(humanNode.sprite.texture).toBe(mediumHumanTexture);
      expect(humanNode.sprite.scale.y).toBeCloseTo(
        (AVATAR_SPRITE_RACE_TARGET_HEIGHT.human / 50) * AVATAR_SPRITE_HEIGHT_SCALE.short * worldScale,
        6,
      );
      expect(humanNode.sprite.position.y).toBeCloseTo(expectedFootY, 6);

      renderer.render(
        makeSnapshot(
          [
            makeWorldBot({ id: "bot-dwarf", name: "Dwarf", state: "idle", appearance: dwarfApp }),
            makeWorldBot({
              id: "bot-human",
              name: "Human",
              state: "idle",
              appearance: { ...humanApp, height: "tall" },
            }),
            makeWorldBot({ id: "bot-elf", name: "Elf", state: "idle", appearance: elfApp }),
          ],
          baseTime + 10_000,
        ),
        baseTime + 10_000,
      );
      expect(humanNode.sprite.texture).toBe(mediumHumanTexture);
      expect(humanNode.sprite.scale.y).toBeCloseTo(
        (AVATAR_SPRITE_RACE_TARGET_HEIGHT.human / 50) * AVATAR_SPRITE_HEIGHT_SCALE.tall * worldScale,
        6,
      );
      expect(humanNode.sprite.position.y).toBeCloseTo(expectedFootY, 6);
    } finally {
      renderer.destroy();
      harness.destroy();
    }
  });

  it("caches remapped textures across polls, state changes, walking ticks, resizes, and shared-appearance removals", async () => {
    const sharedBody: AvatarBodyKey = { race: "human", sex: "female", build: "medium" };
    const sharedBodyId = formatAvatarBodyId(sharedBody);
    const harness = createControlledSpriteCache({
      [sharedBodyId]: { minX: 18, maxX: 42, minY: 25, maxY: 74 },
    });
    const appShort: AvatarAppearance = {
      ...sharedBody,
      height: "short",
      hair: "blonde",
      skin: "fair",
      clothing: "gold",
    };
    const appTall: AvatarAppearance = { ...appShort, height: "tall" };
    await harness.preloadAppearance(appShort);

    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const renderer = new WorldRenderer(
      stage,
      DEFAULT_WORLD_LAYOUT,
      ticker,
      undefined,
      harness.cache,
    );

    try {
      const { sceneLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;
      const projection960 = fitMapProjection(
        renderer,
        DEFAULT_WORLD_LAYOUT.cols,
        DEFAULT_WORLD_LAYOUT.rows,
        960,
        640,
      );

      const snap1 = makeSnapshot(
        [
          makeWorldBot({ id: "bot-a", name: "Alpha", state: "idle", appearance: appShort }),
          makeWorldBot({ id: "bot-b", name: "Beta", state: "working", appearance: appTall }),
        ],
        baseTime,
      );
      renderer.render(snap1, baseTime);

      const view1 = buildWorldViewModel(snap1, DEFAULT_WORLD_LAYOUT, projection960, baseTime);
      const markerA = view1.markers.find((m) => m.id === "bot-a");
      const markerB = view1.markers.find((m) => m.id === "bot-b");
      if (markerA === undefined || markerB === undefined) {
        throw new Error("Expected view markers for bot-a and bot-b");
      }
      const nodeA = findMarkerAtScreen(sceneLayer, markerA.screen);
      const nodeB = findMarkerAtScreen(sceneLayer, markerB.screen);

      // Two bots with the same body + colors share the exact same cached remapped Texture.
      const sharedTexture = nodeA.sprite.texture;
      expect(nodeB.sprite.texture).toBe(sharedTexture);
      expect(nodeA.sprite.scale.y).toBeLessThan(nodeB.sprite.scale.y);

      const startPosA = { x: nodeA.container.position.x, y: nodeA.container.position.y };

      // Repeated polls + state transition + walking ticks never rebuild the cached texture.
      renderer.render(
        makeSnapshot(
          [
            makeWorldBot({ id: "bot-a", name: "Alpha", state: "working", appearance: appShort }),
            makeWorldBot({ id: "bot-b", name: "Beta", state: "working", appearance: appTall }),
          ],
          baseTime + 5_000,
        ),
        baseTime + 5_000,
      );
      for (let frame = 0; frame < 6; frame += 1) {
        advance(100);
        expect(nodeA.sprite.texture).toBe(sharedTexture);
      }
      expect(
        Math.hypot(nodeA.container.position.x - startPosA.x, nodeA.container.position.y - startPosA.y),
      ).toBeGreaterThan(1);

      // Resize updates footY without rebuilding the cached texture.
      renderer.resize(1440, 900);
      const projection1440 = fitMapProjection(
        renderer,
        DEFAULT_WORLD_LAYOUT.cols,
        DEFAULT_WORLD_LAYOUT.rows,
        1440,
        900,
      );
      expect(nodeA.sprite.texture).toBe(sharedTexture);
      expect(nodeA.sprite.position.y).toBeCloseTo(avatarFootY(markerRadius(projection1440)), 6);

      // Removing bot-b leaves bot-a's shared cached texture intact.
      renderer.render(
        makeSnapshot(
          [makeWorldBot({ id: "bot-a", name: "Alpha", state: "off", appearance: appShort })],
          baseTime + 10_000,
        ),
        baseTime + 10_000,
      );
      expect(nodeA.sprite.texture).toBe(sharedTexture);
      expect(sharedTexture.destroyed).toBe(false);
      expect(harness.getLoadCount(sharedBodyId)).toBe(1);
    } finally {
      renderer.destroy();
      ticker.destroy();
      harness.destroy();
    }
  });

  it("lays out working ring, waiting/off badges, dim, collab links, selection halo, hit areas, and roster-only privacy with sprites", async () => {
    const synthElfId = "bot-elf-synth";
    const privateBotId = "bot-private";
    const elfBody: AvatarBodyKey = { race: "dark-elf", sex: "female", build: "medium" };
    const dwarfBody: AvatarBodyKey = { race: "dwarf", sex: "male", build: "stocky" };
    const humanBody: AvatarBodyKey = { race: "human", sex: "male", build: "medium" };
    const elfRect = { minX: 17, maxX: 41, minY: 17, maxY: 74 } as const;
    const dwarfRect = { minX: 14, maxX: 53, minY: 26, maxY: 74 } as const;
    const humanRect = { minX: 18, maxX: 46, minY: 21, maxY: 74 } as const;

    const harness = createControlledSpriteCache({
      [formatAvatarBodyId(elfBody)]: elfRect,
      [formatAvatarBodyId(dwarfBody)]: dwarfRect,
      [formatAvatarBodyId(humanBody)]: humanRect,
    });
    const elfApp: AvatarAppearance = {
      ...elfBody,
      height: "tall",
      hair: "silver",
      skin: "pale",
      clothing: "violet",
    };
    const dwarfApp: AvatarAppearance = {
      ...dwarfBody,
      height: "medium",
      hair: "red",
      skin: "tan",
      clothing: "crimson",
    };
    const humanApp: AvatarAppearance = {
      ...humanBody,
      height: "short",
      hair: "brown",
      skin: "fair",
      clothing: "teal",
    };

    await Promise.all([
      harness.preloadAppearance(elfApp),
      harness.preloadAppearance(dwarfApp),
      harness.preloadAppearance(humanApp),
    ]);

    const selections: (EditableBot | null)[] = [];
    const stage = new Container();
    const renderer = new WorldRenderer(
      stage,
      DEFAULT_WORLD_LAYOUT,
      undefined,
      (bot) => {
        selections.push(bot);
      },
      harness.cache,
    );

    try {
      renderer.resize(1440, 900);
      const projection = fitMapProjection(
        renderer,
        DEFAULT_WORLD_LAYOUT.cols,
        DEFAULT_WORLD_LAYOUT.rows,
        1440,
        900,
      );
      const radius = markerRadius(projection);
      const worldScale = worldScaleForProjection(projection);
      const { linkLayer, sceneLayer, labelLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;

      const bots: readonly WorldBot[] = [
        makeWorldBot({ id: synthElfId, name: "Vespera", state: "working", appearance: elfApp }),
        makeWorldBot({ id: "bot-wait", name: "Borin", state: "waiting", appearance: dwarfApp }),
        makeWorldBot({ id: "bot-off", name: "Sleeper", state: "off", appearance: humanApp }),
        makeWorldBot({
          id: "bot-c1",
          name: "CollabOne",
          state: "collaborating",
          appearance: humanApp,
          peers: [{ kind: "bot", id: "bot-c2", name: "CollabTwo" }],
        }),
        makeWorldBot({
          id: "bot-c2",
          name: "CollabTwo",
          state: "collaborating",
          appearance: elfApp,
          peers: [{ kind: "bot", id: "bot-c1", name: "CollabOne" }],
        }),
        makeWorldBot({
          id: privateBotId,
          name: "QuietBot",
          state: "idle",
          rosterOnly: true,
          appearance: dwarfApp,
          // Synthetic peers must remain suppressed for roster-only bots.
          peers: [{ kind: "bot", id: synthElfId, name: "Vespera" }],
        }),
      ];

      const snapshot = makeSnapshot(bots, baseTime);
      renderer.render(snapshot, baseTime);
      const view = buildWorldViewModel(snapshot, DEFAULT_WORLD_LAYOUT, projection, baseTime);
      const byId = new Map(view.markers.map((m) => [m.id, m]));

      const elfMarker = byId.get(synthElfId);
      const waitMarker = byId.get("bot-wait");
      const offMarker = byId.get("bot-off");
      const privateMarker = byId.get(privateBotId);
      if (
        elfMarker === undefined ||
        waitMarker === undefined ||
        offMarker === undefined ||
        privateMarker === undefined
      ) {
        throw new Error("Expected rendered markers for sprite cue test");
      }
      const elfNode = findMarkerAtScreen(sceneLayer, elfMarker.screen);
      const waitNode = findMarkerAtScreen(sceneLayer, waitMarker.screen);
      const offNode = findMarkerAtScreen(sceneLayer, offMarker.screen);
      const privateNode = findMarkerAtScreen(sceneLayer, privateMarker.screen);

      // All rendered markers use their pixel sprites.
      expect(elfNode.sprite.visible).toBe(true);
      expect(waitNode.sprite.visible).toBe(true);
      expect(offNode.sprite.visible).toBe(true);
      expect(privateNode.sprite.visible).toBe(true);

      // Working ring wraps sprite-derived metrics and selection halo expands beyond it.
      const elfTextureSource = elfNode.sprite.texture.source;
      expect(elfTextureSource).toBeInstanceOf(BufferImageSource);
      if (
        !(elfTextureSource instanceof BufferImageSource) ||
        !(elfTextureSource.resource instanceof Uint8Array)
      ) {
        throw new Error("Expected Uint8Array BufferImageSource on elf sprite");
      }
      const elfBounds = measureSpriteOpaqueBounds(
        {
          width: AVATAR_SPRITE_FRAME.width,
          height: AVATAR_SPRITE_FRAME.height,
          data: elfTextureSource.resource,
        },
        AVATAR_SPRITE_FOOT,
      );
      if (elfBounds === null) {
        throw new Error("Expected non-empty opaque bounds on elf sprite");
      }
      const elfScale = computeAvatarSpriteScale(
        "dark-elf",
        "tall",
        elfBounds.topToFootHeight,
        worldScale,
      );
      const elfMetrics = computeAvatarSpriteMetrics({
        frame: AVATAR_SPRITE_FRAME,
        foot: AVATAR_SPRITE_FOOT,
        bounds: elfBounds,
        scale: elfScale,
        radius,
      });

      const workingRingBounds = elfNode.cueUnderlay.getLocalBounds();
      expect(strokeColorsOf(elfNode.cueUnderlay)).toContain(STATE_COLORS.working);
      expect(workingRingBounds.maxX).toBeGreaterThanOrEqual(elfMetrics.outerExtent + 3);
      expect(workingRingBounds.minY).toBeLessThanOrEqual(-(elfMetrics.outerExtent + 3));

      const unselectedRingWidth = workingRingBounds.width;
      renderer.setSelectedBotId(synthElfId);
      expect(elfNode.cueUnderlay.getLocalBounds().width).toBeGreaterThan(unselectedRingWidth + 4);
      renderer.setSelectedBotId(null);

      // Hit area covers both top of head and feet of the sprite.
      expect(elfNode.container.hitArea).toBeInstanceOf(Rectangle);
      if (elfNode.container.hitArea instanceof Rectangle) {
        expect(elfNode.container.hitArea.contains(0, elfMetrics.topY)).toBe(true);
        expect(elfNode.container.hitArea.contains(0, elfMetrics.footY)).toBe(true);
        expect(elfNode.container.hitArea.contains(200, 200)).toBe(false);
      }

      // Waiting "!" badge sits top-right of the sprite metrics.
      const waitScale = computeAvatarSpriteScale(
        "dwarf",
        "medium",
        74 - dwarfRect.minY + 1,
        worldScale,
      );
      const waitMetrics = computeAvatarSpriteMetrics({
        frame: AVATAR_SPRITE_FRAME,
        foot: AVATAR_SPRITE_FOOT,
        bounds: { ...dwarfRect, maxY: 74, topToFootHeight: 74 - dwarfRect.minY + 1 },
        scale: waitScale,
        radius,
      });
      expect(waitNode.badgeText.visible).toBe(true);
      expect(waitNode.badgeText.text).toBe("!");
      expect(waitNode.badgeText.position.x).toBeGreaterThanOrEqual(Math.round(waitMetrics.halfWidth));
      expect(waitNode.badgeText.position.y).toBeLessThanOrEqual(Math.round(waitMetrics.topY + 2));

      // Off marker is dimmed with "z" badge.
      expect(offNode.container.alpha).toBe(OFF_MARKER_ALPHA);
      expect(offNode.badgeText.visible).toBe(true);
      expect(offNode.badgeText.text).toBe("z");

      // Collaborating link connects CollabOne and CollabTwo only (never the roster-only bot).
      expect(linkLayer.context.instructions.length).toBeGreaterThan(0);
      expect(view.links).toHaveLength(1);
      expect(view.links[0]?.fromId).toBe("bot-c1");
      expect(view.links[0]?.toId).toBe("bot-c2");

      // Roster-only bot shows its pixel sprite and name only; clicking passes id/name/appearance only.
      expect(findTextChild(labelLayer, "QuietBot").visible).toBe(true);
      expect(privateNode.badgeText.visible).toBe(false);
      const boundary = new EventBoundary(stage);
      privateNode.container.emit("pointertap", new FederatedPointerEvent(boundary));
      expect(selections).toEqual([
        { id: privateBotId, name: "QuietBot", appearance: dwarfApp },
      ]);
      expect(Object.keys(selections[0] ?? {}).sort()).toEqual(["appearance", "id", "name"]);

      // Feed-stale dims sprite markers and links cleanly.
      renderer.render(
        {
          generatedAt: baseTime,
          feedStale: true,
          error: "Stale test",
          bots,
          packages: [],
        },
        baseTime + 90_000,
      );
      expect(elfNode.container.alpha).toBeCloseTo(FEED_STALE_MARKER_ALPHA, 5);
      expect(offNode.container.alpha).toBeCloseTo(OFF_MARKER_ALPHA * FEED_STALE_MARKER_ALPHA, 5);
      expect(linkLayer.alpha).toBeCloseTo(FEED_STALE_MARKER_ALPHA, 5);
    } finally {
      renderer.destroy();
      harness.destroy();
    }
  });

  it("clears the real scaled opaque sprite top for a tall dark-elf (name baseline and peer subline) including after async load", async () => {
    const synthElfId = "bot-elf-67";
    const elfBody: AvatarBodyKey = { race: "dark-elf", sex: "female", build: "medium" };
    const elfBodyId = formatAvatarBodyId(elfBody);
    const elfRect = { minX: 17, maxX: 41, minY: 17, maxY: 74 } as const; // topToFootHeight = 58
    const elfApp: AvatarAppearance = {
      ...elfBody,
      height: "tall",
      hair: "silver",
      skin: "pale",
      clothing: "violet",
    };

    const harness = createControlledSpriteCache({ [elfBodyId]: elfRect }, { deferred: true });
    const stage = new Container();
    const renderer = new WorldRenderer(
      stage,
      COMPACT_FOUR_ZONE_LAYOUT,
      undefined,
      undefined,
      harness.cache,
    );

    try {
      const { labelLayer } = getWorldLayers(stage);
      const baseTime = 1_700_000_000_000;
      const elfWithPeer = makeWorldBot({
        id: synthElfId,
        name: "Vespera",
        state: "working",
        appearance: elfApp,
        peers: [{ kind: "bot", id: "bot-peer", name: "art-pass" }],
      });
      const snapshot = makeSnapshot([elfWithPeer], baseTime);

      // Start on procedural fallback at 1440x900, then resolve the tall dark-elf sprite asynchronously.
      renderer.resize(1440, 900);
      renderer.render(snapshot, baseTime);
      const nameLabel = findTextChild(labelLayer, "Vespera");
      const peersLabel = findTextChild(labelLayer, "with art-pass");
      const proceduralNameY = nameLabel.position.y;

      await harness.resolveBody(elfBodyId);

      // Async sprite load re-runs label layout so the label lifts above the taller pixel sprite.
      expect(nameLabel.position.y).toBeLessThan(proceduralNameY);

      const proj1440 = fitGridProjection(
        COMPACT_FOUR_ZONE_LAYOUT.cols,
        COMPACT_FOUR_ZONE_LAYOUT.rows,
        1440,
        900,
      );
      const radius1440 = markerRadius(proj1440);
      const view1440 = buildWorldViewModel(snapshot, COMPACT_FOUR_ZONE_LAYOUT, proj1440, baseTime);
      const elfMarker = view1440.markers.find((m) => m.id === synthElfId);
      if (elfMarker === undefined) {
        throw new Error("Expected Vespera marker");
      }

      const scale1440 = computeAvatarSpriteScale(
        "dark-elf",
        "tall",
        74 - elfRect.minY + 1,
        worldScaleForProjection(proj1440),
      );
      const metrics1440 = computeAvatarSpriteMetrics({
        frame: AVATAR_SPRITE_FRAME,
        foot: AVATAR_SPRITE_FOOT,
        bounds: { ...elfRect, maxY: 74, topToFootHeight: 74 - elfRect.minY + 1 },
        scale: scale1440,
        radius: radius1440,
      });
      const spriteTop1440 = elfMarker.screen.y + metrics1440.topY;

      expect(nameLabel.visible).toBe(true);
      expect(peersLabel.visible).toBe(true);

      // Name baseline (fontSize 12, anchor.y = 0) and peer subline bottom (fontSize 10 + stroke)
      // must both stay strictly above the tall dark-elf's scaled opaque sprite top.
      expect(nameLabel.position.y + 12).toBeLessThan(spriteTop1440);
      expect(peersLabel.position.y + 14).toBeLessThan(spriteTop1440);

      // Compact viewport (960x640): even when the zone label sits close above, Vespera's
      // name and "with ..." subline must never overlap her sprite head or body.
      renderer.resize(960, 640);
      const proj960 = fitGridProjection(
        COMPACT_FOUR_ZONE_LAYOUT.cols,
        COMPACT_FOUR_ZONE_LAYOUT.rows,
        960,
        640,
      );
      const radius960 = markerRadius(proj960);
      const view960 = buildWorldViewModel(snapshot, COMPACT_FOUR_ZONE_LAYOUT, proj960, baseTime);
      const elf960 = view960.markers.find((m) => m.id === synthElfId);
      if (elf960 === undefined) {
        throw new Error("Expected Vespera marker at 960x640");
      }
      const scale960 = computeAvatarSpriteScale(
        "dark-elf",
        "tall",
        74 - elfRect.minY + 1,
        worldScaleForProjection(proj960),
      );
      const metrics960 = computeAvatarSpriteMetrics({
        frame: AVATAR_SPRITE_FRAME,
        foot: AVATAR_SPRITE_FOOT,
        bounds: { ...elfRect, maxY: 74, topToFootHeight: 74 - elfRect.minY + 1 },
        scale: scale960,
        radius: radius960,
      });
      const placed960 = layoutMarkerLabels(
        [
          {
            id: synthElfId,
            name: "Vespera",
            peersText: "with art-pass",
            screen: elf960.screen,
            metrics: metrics960,
            badgeGlyph: null,
          },
        ],
        view960.zoneLabels,
        proj960,
        COMPACT_FOUR_ZONE_LAYOUT,
      ).get(synthElfId);
      if (placed960 === undefined) {
        throw new Error("Expected placed label for Vespera at 960x640");
      }
      const elfBody960: LabelRect = {
        x: elf960.screen.x - metrics960.halfWidth,
        y: elf960.screen.y + metrics960.topY,
        width: metrics960.halfWidth * 2,
        height: metrics960.bottomY - metrics960.topY,
      };
      expect(rectsIntersect(placed960.rect, elfBody960)).toBe(false);

      // Default 24x24 town map at 1440x900: tall dark-elf label also clears her opaque sprite body
      // and never overlaps any zone heading.
      const townProj1440 = fitGridProjection(
        DEFAULT_WORLD_LAYOUT.cols,
        DEFAULT_WORLD_LAYOUT.rows,
        1440,
        900,
      );
      const townView1440 = buildWorldViewModel(snapshot, DEFAULT_WORLD_LAYOUT, townProj1440, baseTime);
      const townElf = townView1440.markers.find((m) => m.id === synthElfId);
      if (townElf === undefined) {
        throw new Error("Expected Vespera marker on default town map");
      }
      const townScale1440 = computeAvatarSpriteScale(
        "dark-elf",
        "tall",
        74 - elfRect.minY + 1,
        worldScaleForProjection(townProj1440),
      );
      const townMetrics1440 = computeAvatarSpriteMetrics({
        frame: AVATAR_SPRITE_FRAME,
        foot: AVATAR_SPRITE_FOOT,
        bounds: { ...elfRect, maxY: 74, topToFootHeight: 74 - elfRect.minY + 1 },
        scale: townScale1440,
        radius: markerRadius(townProj1440),
      });
      const townPlaced = layoutMarkerLabels(
        [
          {
            id: synthElfId,
            name: "Vespera",
            peersText: "with art-pass",
            screen: townElf.screen,
            metrics: townMetrics1440,
            badgeGlyph: null,
          },
        ],
        townView1440.zoneLabels,
        townProj1440,
        DEFAULT_WORLD_LAYOUT,
      ).get(synthElfId);
      if (townPlaced === undefined) {
        throw new Error("Expected placed label for Vespera on default town map");
      }
      expect(rectsIntersect(townPlaced.rect, spriteBodyRect(townElf.screen, townMetrics1440))).toBe(false);
      assertNoRectIntersections([
        ...townView1440.zoneLabels.map((z) => ({ id: `zone:${z.id}`, rect: z.rect })),
        { id: "bot:vespera", rect: townPlaced.rect },
      ]);

      // Worst-case unobstructed tall dark-elf at 960x640 (smallest radius, tallest negative topY):
      // name-label baseline stays strictly above the sprite's opaque top.
      const unobstructedScreen = tileToScreen({ x: 4, y: 4 }, proj960);
      const worstCasePlaced = layoutMarkerLabels(
        [
          {
            id: "tall-elf-worst-case",
            name: "Vespera",
            peersText: null,
            screen: unobstructedScreen,
            metrics: metrics960,
            badgeGlyph: null,
          },
        ],
        view960.zoneLabels,
        proj960,
        COMPACT_FOUR_ZONE_LAYOUT,
      ).get("tall-elf-worst-case");
      if (worstCasePlaced === undefined) {
        throw new Error("Expected worst-case tall dark-elf label");
      }
      expect(worstCasePlaced.rect.y + 1 + 12).toBeLessThan(
        unobstructedScreen.y + metrics960.topY,
      );

      // Single-line tall dark-elf at 1440x900: name-label baseline stays strictly above sprite top.
      renderer.resize(1440, 900);
      const soloSnap = makeSnapshot(
        [
          makeWorldBot({
            id: synthElfId,
            name: "Vespera",
            state: "working",
            appearance: elfApp,
          }),
        ],
        baseTime + 5_000,
      );
      renderer.render(soloSnap, baseTime + 5_000);
      const soloNameLabel = findTextChild(labelLayer, "Vespera");
      expect(soloNameLabel.position.y + 12).toBeLessThan(spriteTop1440);
    } finally {
      renderer.destroy();
      harness.destroy();
    }
  });

  it("de-crowds home-plot labels so neighboring off bots never overlap each other or their z badges without changing home placement", async () => {
    const humanBody: AvatarBodyKey = { race: "human", sex: "male", build: "medium" };
    const elfBody: AvatarBodyKey = { race: "dark-elf", sex: "female", build: "slim" };
    const dwarfBody: AvatarBodyKey = { race: "dwarf", sex: "male", build: "stocky" };
    const humanRect = { minX: 18, maxX: 46, minY: 21, maxY: 74 } as const;
    const elfRect = { minX: 17, maxX: 41, minY: 17, maxY: 74 } as const;
    const dwarfRect = { minX: 14, maxX: 53, minY: 26, maxY: 74 } as const;

    const projection = fitGridProjection(
      DEFAULT_WORLD_LAYOUT.cols,
      DEFAULT_WORLD_LAYOUT.rows,
      1440,
      900,
    );
    const radius = markerRadius(projection);
    const zoneLabels = buildZoneLabels(DEFAULT_WORLD_LAYOUT, projection);

    const humanMetrics = makeTestSpriteMetrics("human", "medium", humanRect, radius);
    const elfMetrics = makeTestSpriteMetrics("dark-elf", "tall", elfRect, radius);
    const dwarfMetrics = makeTestSpriteMetrics("dwarf", "medium", dwarfRect, radius);

    // Dense cluster of adjacent home-plot bots with long names and z badges.
    const homeCluster = [
      { id: "home-channel", name: "Channel Watch", tile: { x: 3, y: 10 }, metrics: humanMetrics },
      { id: "home-harbor", name: "Harbor Hub PM", tile: { x: 4, y: 10 }, metrics: elfMetrics },
      { id: "home-metric", name: "MetricOp PM", tile: { x: 5, y: 10 }, metrics: humanMetrics },
      { id: "home-atlas", name: "Atlas Core PM", tile: { x: 3, y: 11 }, metrics: dwarfMetrics },
      { id: "home-extra-1", name: "Archive Runner", tile: { x: 4, y: 11 }, metrics: humanMetrics },
      { id: "home-extra-2", name: "Night Ops PM", tile: { x: 5, y: 11 }, metrics: elfMetrics },
      { id: "home-extra-3", name: "Metrics Watch", tile: { x: 3, y: 12 }, metrics: humanMetrics },
      { id: "home-extra-4", name: "Billing Sync", tile: { x: 4, y: 12 }, metrics: dwarfMetrics },
    ].map((entry) => ({
      id: entry.id,
      name: entry.name,
      peersText: null,
      screen: tileToScreen(entry.tile, projection),
      metrics: entry.metrics,
      badgeGlyph: "z",
    }));

    const placed = layoutMarkerLabels(homeCluster, zoneLabels, projection, DEFAULT_WORLD_LAYOUT);

    // 1. No two home labels overlap each other or any zone label (with >= 4px clearance).
    const labelBoxes = [
      ...zoneLabels.map((z) => ({ id: `zone:${z.id}`, rect: z.rect })),
      ...homeCluster.map((m) => {
        const entry = placed.get(m.id);
        if (entry === undefined) {
          throw new Error(`Expected placed label for ${m.id}`);
        }
        return { id: `bot:${m.id}`, rect: entry.rect };
      }),
    ];
    for (let i = 0; i < labelBoxes.length; i += 1) {
      const a = labelBoxes[i];
      if (a === undefined) continue;
      for (let j = i + 1; j < labelBoxes.length; j += 1) {
        const b = labelBoxes[j];
        if (b === undefined) continue;
        expect(
          rectsIntersect(a.rect, b.rect, 4),
          `Expected "${a.id}" and "${b.id}" to have at least 4px clearance`,
        ).toBe(false);
      }
    }

    // 2. No home label touches its own "z" badge, any neighbor's "z" badge, or any sprite body.
    for (const marker of homeCluster) {
      const entry = placed.get(marker.id);
      if (entry === undefined) {
        throw new Error(`Expected placed label for ${marker.id}`);
      }
      for (const other of homeCluster) {
        const badge = computeAvatarBadgeGeometry(other.metrics, radius);
        const badgeRect: LabelRect = {
          x: other.screen.x + badge.x - badge.radius,
          y: other.screen.y + badge.y - badge.radius,
          width: badge.radius * 2,
          height: badge.radius * 2,
        };
        expect(
          rectsIntersect(entry.rect, badgeRect, 1),
          `Expected "${marker.name}" label not to touch "${other.name}" z badge`,
        ).toBe(false);

        const bodyRect = spriteBodyRect(other.screen, other.metrics);
        expect(
          rectsIntersect(entry.rect, bodyRect),
          `Expected "${marker.name}" label not to overlap "${other.name}" sprite`,
        ).toBe(false);
      }
    }

    // 3. Also verify end-to-end through WorldRenderer with real placeBots home assignments untouched.
    const harness = createControlledSpriteCache({
      [formatAvatarBodyId(humanBody)]: humanRect,
      [formatAvatarBodyId(elfBody)]: elfRect,
      [formatAvatarBodyId(dwarfBody)]: dwarfRect,
    });
    const humanApp: AvatarAppearance = {
      ...humanBody,
      height: "medium",
      hair: "brown",
      skin: "fair",
      clothing: "teal",
    };
    const elfApp: AvatarAppearance = {
      ...elfBody,
      height: "tall",
      hair: "silver",
      skin: "pale",
      clothing: "violet",
    };
    const dwarfApp: AvatarAppearance = {
      ...dwarfBody,
      height: "medium",
      hair: "red",
      skin: "tan",
      clothing: "crimson",
    };
    await Promise.all([
      harness.preloadAppearance(humanApp),
      harness.preloadAppearance(elfApp),
      harness.preloadAppearance(dwarfApp),
    ]);

    const offBots: readonly WorldBot[] = [
      makeWorldBot({ id: "bot-channel-watch", name: "Channel Watch", state: "off", appearance: humanApp }),
      makeWorldBot({ id: "bot-harbor-hub", name: "Harbor Hub PM", state: "off", appearance: elfApp }),
      makeWorldBot({ id: "bot-metric-op", name: "MetricOp PM", state: "off", appearance: humanApp }),
      makeWorldBot({ id: "bot-atlas-core", name: "Atlas Core PM", state: "off", appearance: dwarfApp }),
      makeWorldBot({
        id: "bot-private",
        name: "QuietBot",
        state: "off",
        rosterOnly: true,
        appearance: dwarfApp,
      }),
    ];
    const expectedHomes = new Map(
      placeBots(offBots, DEFAULT_WORLD_LAYOUT).map((entry) => [entry.bot.id, entry.homeTile]),
    );

    const stage = new Container();
    const renderer = new WorldRenderer(
      stage,
      DEFAULT_WORLD_LAYOUT,
      undefined,
      undefined,
      harness.cache,
    );
    try {
      renderer.resize(1440, 900);
      const snapshot = makeSnapshot(offBots, 1_700_000_000_000);
      renderer.render(snapshot, 1_700_000_000_000);

      const renderedProjection = fitMapProjection(
        renderer,
        DEFAULT_WORLD_LAYOUT.cols,
        DEFAULT_WORLD_LAYOUT.rows,
        1440,
        900,
      );
      const renderedRadius = markerRadius(renderedProjection);
      const view = buildWorldViewModel(
        snapshot,
        DEFAULT_WORLD_LAYOUT,
        renderedProjection,
        1_700_000_000_000,
      );
      for (const plot of view.homePlots) {
        expect(plot.tile).toEqual(expectedHomes.get(plot.botId));
      }
      const { sceneLayer, labelLayer } = getWorldLayers(stage);
      const atlasMarker = view.markers.find((m) => m.id === "bot-atlas-core");
      if (atlasMarker === undefined) {
        throw new Error("Expected Atlas Core PM marker");
      }
      const atlasNode = findMarkerAtScreen(sceneLayer, atlasMarker.screen);
      const atlasLabel = findTextChild(labelLayer, "Atlas Core PM");
      const atlasBadge = computeAvatarBadgeGeometry(
        makeTestSpriteMetrics(
          "dwarf",
          "medium",
          dwarfRect,
          renderedRadius,
          worldScaleForProjection(renderedProjection),
        ),
        renderedRadius,
      );
      const atlasBadgeRect: LabelRect = {
        x: atlasMarker.screen.x + atlasBadge.x - atlasBadge.radius,
        y: atlasMarker.screen.y + atlasBadge.y - atlasBadge.radius,
        width: atlasBadge.radius * 2,
        height: atlasBadge.radius * 2,
      };
      const atlasLabelRect: LabelRect = {
        x: atlasLabel.position.x - 50,
        y: atlasLabel.position.y - 1,
        width: 100,
        height: 19,
      };
      expect(atlasNode.badgeText.visible).toBe(true);
      expect(atlasNode.badgeText.text).toBe("z");
      expect(rectsIntersect(atlasLabelRect, atlasBadgeRect, 1)).toBe(false);
    } finally {
      renderer.destroy();
      harness.destroy();
    }
  });

  it("keeps adjacent lounge labels horizontally owned and nearest to their own sprite head", () => {
    const privateBotId = "bot-private";
    const humanRect = { minX: 18, maxX: 46, minY: 21, maxY: 74 } as const;
    const dwarfRect = { minX: 14, maxX: 53, minY: 26, maxY: 74 } as const;

    const viewports = [
      { width: 1440, height: 900 },
      { width: 960, height: 640 },
    ] as const;

    const scenarios = [
      {
        label: "same x-column under LOUNGE heading ((3,6) above (5,8))",
        leadTile: { x: 3, y: 6 },
        privateTile: { x: 5, y: 8 },
      },
      {
        label: "orthogonal SE neighbor under LOUNGE heading ((3,6) and (4,6))",
        leadTile: { x: 3, y: 6 },
        privateTile: { x: 4, y: 6 },
      },
      {
        label: "orthogonal SW neighbor under LOUNGE heading ((3,6) and (3,7))",
        leadTile: { x: 3, y: 6 },
        privateTile: { x: 3, y: 7 },
      },
      {
        label: "adjacent lounge pair away from heading ((5,6) and (6,6))",
        leadTile: { x: 5, y: 6 },
        privateTile: { x: 6, y: 6 },
      },
      {
        label: "vertically stacked adjacent lounge pair ((5,6) and (6,7))",
        leadTile: { x: 5, y: 6 },
        privateTile: { x: 6, y: 7 },
      },
    ] as const;

    for (const viewport of viewports) {
      const projection = fitGridProjection(
        COMPACT_FOUR_ZONE_LAYOUT.cols,
        COMPACT_FOUR_ZONE_LAYOUT.rows,
        viewport.width,
        viewport.height,
      );
      const radius = markerRadius(projection);
      const zoneLabels = buildZoneLabels(COMPACT_FOUR_ZONE_LAYOUT, projection);
      const maxHorizontalOffset = projection.tileWidth * 0.6;

      const leadMetrics = makeTestSpriteMetrics("human", "medium", humanRect, radius);
      const privateMetrics = makeTestSpriteMetrics("dwarf", "medium", dwarfRect, radius);

      for (const scenario of scenarios) {
        const markers = [
          {
            id: "bot-beacon-lead",
            name: "Beacon Lead",
            peersText: null,
            screen: tileToScreen(scenario.leadTile, projection),
            metrics: leadMetrics,
            badgeGlyph: null,
          },
          {
            id: privateBotId,
            name: "QuietBot",
            peersText: null,
            screen: tileToScreen(scenario.privateTile, projection),
            metrics: privateMetrics,
            badgeGlyph: null,
          },
        ] as const;

        const placed = layoutMarkerLabels(markers, zoneLabels, projection, COMPACT_FOUR_ZONE_LAYOUT);
        const leadPlaced = placed.get("bot-beacon-lead");
        const privatePlaced = placed.get(privateBotId);
        if (leadPlaced === undefined || privatePlaced === undefined) {
          throw new Error(`Expected placed labels for scenario "${scenario.label}"`);
        }

        // Labels must not overlap each other or any zone label.
        assertNoRectIntersections([
          ...zoneLabels.map((z) => ({ id: `zone:${z.id}`, rect: z.rect })),
          { id: "bot:beacon-lead", rect: leadPlaced.rect },
          { id: "bot:private", rect: privatePlaced.rect },
        ]);

        for (const marker of markers) {
          const entry = placed.get(marker.id);
          if (entry === undefined) {
            throw new Error(`Missing placed label for ${marker.id}`);
          }
          const labelCenterX = entry.rect.x + entry.rect.width / 2;
          const labelCenterY = entry.rect.y + entry.rect.height / 2;

          // 1. Label horizontal center stays tightly bounded to its own sprite's x.
          expect(
            Math.abs(labelCenterX - marker.screen.x),
            `${viewport.width}x${viewport.height} ${scenario.label}: "${marker.name}" horizontal drift`,
          ).toBeLessThanOrEqual(maxHorizontalOffset);

          // 2. Label never overlaps either sprite body.
          for (const other of markers) {
            const bodyRect = spriteBodyRect(other.screen, other.metrics);
            expect(
              rectsIntersect(entry.rect, bodyRect),
              `${viewport.width}x${viewport.height} ${scenario.label}: "${marker.name}" touches "${other.name}" sprite`,
            ).toBe(false);
          }

          // 3. Label is strictly closer to its own sprite head than to the neighbor's sprite head.
          const ownHeadY = marker.screen.y + marker.metrics.topY;
          const ownHeadDist = Math.hypot(
            labelCenterX - marker.screen.x,
            labelCenterY - ownHeadY,
          );
          for (const other of markers) {
            if (other.id === marker.id) {
              continue;
            }
            const otherHeadY = other.screen.y + other.metrics.topY;
            const otherHeadDist = Math.hypot(
              labelCenterX - other.screen.x,
              labelCenterY - otherHeadY,
            );
            expect(
              ownHeadDist,
              `${viewport.width}x${viewport.height} ${scenario.label}: "${marker.name}" label should be closer to own head than "${other.name}" head`,
            ).toBeLessThan(otherHeadDist);
          }
        }

        // When QuietBot's above spot is blocked by Beacon Lead on an adjacent tile,
        // QuietBot flips below centered rather than shifting sideways to the right.
        if (scenario.label.includes("((5,6) and (6,6))")) {
          const privateMarker = markers[1];
          const privateCenterX = privatePlaced.rect.x + privatePlaced.rect.width / 2;
          const privateCenterY = privatePlaced.rect.y + privatePlaced.rect.height / 2;
          expect(privateCenterY).toBeGreaterThan(privateMarker.screen.y);
          expect(Math.abs(privateCenterX - privateMarker.screen.x)).toBeLessThanOrEqual(1);
        }
      }
    }
  });
});

function makePointerEvent(
  boundary: EventBoundary,
  x: number,
  y: number,
  options?: {
    readonly button?: number;
    readonly detail?: number;
    readonly timeStamp?: number;
    readonly nativeTarget?: { readonly tagName: string } | null;
  },
): FederatedPointerEvent {
  const event = new FederatedPointerEvent(boundary);
  event.global.set(x, y);
  event.button = options?.button ?? 0;
  event.detail = options?.detail ?? 1;
  event.timeStamp = options?.timeStamp ?? 0;
  if (options !== undefined && "nativeTarget" in options) {
    Object.defineProperty(event, "nativeEvent", {
      value: { target: options.nativeTarget },
      configurable: true,
    });
  }
  return event;
}

describe("area signs and camera", () => {
  it("keeps all 17 area signs clear of every bot slot sprite, badge, and label (including Park off benches and civic signs off civic slots) with label ownership across zooms", () => {
    const elfRect = { minX: 17, maxX: 41, minY: 17, maxY: 74 } as const;
    const viewports = [
      { width: 960, height: 640 },
      { width: 1440, height: 900 },
    ] as const;
    const zooms = [0.6, 1, 1.8, 3] as const;

    const sampleBots: readonly WorldBot[] = [
      makeWorldBot({ id: "bot-w1", name: "Desk Worker 1", state: "working" }),
      makeWorldBot({ id: "bot-w2", name: "Desk Worker 2", state: "working" }),
      makeWorldBot({
        id: "bot-c1",
        name: "Collab Alpha",
        state: "collaborating",
        peers: [{ kind: "bot", id: "bot-c2", name: "Collab Beta" }],
      }),
      makeWorldBot({
        id: "bot-c2",
        name: "Collab Beta",
        state: "collaborating",
        peers: [{ kind: "bot", id: "bot-c1", name: "Collab Alpha" }],
      }),
      makeWorldBot({ id: "bot-p1", name: "Park Idle 1", state: "idle" }),
      makeWorldBot({ id: "bot-p2", name: "Park Wait 2", state: "waiting" }),
      makeWorldBot({ id: "bot-p3", name: "Park Idle 3", state: "idle" }),
      makeWorldBot({ id: "bot-p4", name: "Park Wait 4", state: "waiting" }),
      makeWorldBot({ id: "bot-p5", name: "Park Idle 5", state: "idle" }),
      makeWorldBot({ id: "bot-p6", name: "Park Wait 6", state: "waiting" }),
      makeWorldBot({ id: "bot-p7", name: "Park Idle 7", state: "idle" }),
      makeWorldBot({ id: "bot-p8", name: "Park Wait 8", state: "waiting" }),
      makeWorldBot({ id: "bot-p9", name: "Park Idle 9", state: "idle" }),
      makeWorldBot({ id: "bot-p10", name: "Park Wait 10", state: "waiting" }),
      makeWorldBot({ id: "bot-h1", name: "Home Off 1", state: "off" }),
      makeWorldBot({ id: "bot-h2", name: "Home Off 2", state: "off" }),
    ];

    for (const viewport of viewports) {
      const baseProjection = fitGridProjection(
        FULL_CATALOG_WORLD_LAYOUT.cols,
        FULL_CATALOG_WORLD_LAYOUT.rows,
        viewport.width,
        viewport.height,
      );

      for (const zoom of zooms) {
        const projection = applyCameraToProjection(baseProjection, { zoom, panX: 0, panY: 0 });
        const radius = markerRadius(projection);
        const worstTallMetrics = makeTestSpriteMetrics(
          "dark-elf",
          "tall",
          elfRect,
          radius,
          worldScaleForProjection(projection),
        );
        const zoneLabels = buildZoneLabels(FULL_CATALOG_WORLD_LAYOUT, projection);
        expect(zoneLabels).toHaveLength(17);

        // 1. No two area signs overlap.
        assertNoRectIntersections(zoneLabels.map((z) => ({ id: `zone:${z.id}`, rect: z.rect })));

        // 2. No area sign covers ANY bot slot tile's worst-case sprite or badge bounds.
        for (const slot of FULL_CATALOG_TOWN_MAP.slots) {
          const screen = tileToScreen(slot.tile, projection);
          const bodyRect = spriteBodyRect(screen, worstTallMetrics);
          const badge = computeAvatarBadgeGeometry(worstTallMetrics, radius);
          const badgeRect: LabelRect = {
            x: screen.x + badge.x - badge.radius,
            y: screen.y + badge.y - badge.radius,
            width: badge.radius * 2,
            height: badge.radius * 2,
          };
          for (const sign of zoneLabels) {
            expect(
              rectsIntersect(sign.rect, bodyRect),
              `${viewport.width}x${viewport.height} @${zoom}x: sign "${sign.text}" overlaps slot "${slot.id}" sprite`,
            ).toBe(false);
            expect(
              rectsIntersect(sign.rect, badgeRect),
              `${viewport.width}x${viewport.height} @${zoom}x: sign "${sign.text}" overlaps slot "${slot.id}" badge`,
            ).toBe(false);
          }
        }

        // 3. Specifically verify Park sign sits clear of every bench tile diamond.
        const parkSign = zoneLabels.find((z) => z.id === "park");
        expect(parkSign).toBeDefined();
        if (parkSign !== undefined) {
          for (const bench of FULL_CATALOG_TOWN_MAP.slots.filter((s) => s.kind === "bench-seat")) {
            const center = tileToScreen(bench.tile, projection);
            const tileRect: LabelRect = {
              x: center.x - projection.tileWidth / 2,
              y: center.y - projection.tileHeight / 2,
              width: projection.tileWidth,
              height: projection.tileHeight,
            };
            expect(
              rectsIntersect(parkSign.rect, tileRect),
              `${viewport.width}x${viewport.height} @${zoom}x: Park sign sits on bench "${bench.id}"`,
            ).toBe(false);
          }
        }

        // 4. With all 10 park benches + office + meeting + homes occupied, labels avoid all signs and keep label ownership.
        const assignedFullLayout = createWorldLayoutFromTownMap(
          compileTownSpec(withAssignedHomes(buildFullCatalogTownSpec(8), ["bot-h1", "bot-h2"])),
        );
        const view = buildWorldViewModel(
          makeSnapshot(sampleBots),
          assignedFullLayout,
          projection,
        );
        const markerInputs = view.markers.map((marker) => ({
          id: marker.id,
          name: marker.name,
          peersText: marker.peersText,
          screen: marker.screen,
          metrics: worstTallMetrics,
          badgeGlyph: marker.badgeText,
        }));
        const placed = layoutMarkerLabels(markerInputs, zoneLabels, projection, assignedFullLayout);
        const maxHorizontalOffset = projection.tileWidth * 0.6 + 0.001;

        assertNoRectIntersections([
          ...zoneLabels.map((z) => ({ id: `zone:${z.id}`, rect: z.rect })),
          ...markerInputs.map((m) => {
            const entry = placed.get(m.id);
            if (entry === undefined) throw new Error(`Missing label for ${m.id}`);
            return { id: `bot:${m.id}`, rect: entry.rect };
          }),
        ]);

        for (const marker of markerInputs) {
          const entry = placed.get(marker.id);
          if (entry === undefined) throw new Error(`Missing label for ${marker.id}`);
          const cx = entry.rect.x + entry.rect.width / 2;
          const cy = entry.rect.y + entry.rect.height / 2;
          expect(
            Math.abs(cx - marker.screen.x),
            `${viewport.width}x${viewport.height} @${zoom}x: "${marker.name}" exceeded horizontal ownership bound`,
          ).toBeLessThanOrEqual(maxHorizontalOffset);

          if (projection.tileWidth >= 48) {
            const ownHeadY = marker.screen.y + marker.metrics.topY;
            const ownHeadDist = Math.hypot(cx - marker.screen.x, cy - ownHeadY);
            for (const other of markerInputs) {
              if (other.id === marker.id) continue;
              const otherHeadY = other.screen.y + other.metrics.topY;
              const otherHeadDist = Math.hypot(cx - other.screen.x, cy - otherHeadY);
              expect(
                ownHeadDist,
                `${viewport.width}x${viewport.height} @${zoom}x: "${marker.name}" label closer to "${other.name}" head`,
              ).toBeLessThan(otherHeadDist);
            }
          }
        }
      }
    }
  });

  it("keeps 3–6 Meeting Room collaborator labels inside the viewport without overlaps at whole-map fit (960x640 and 1440x900)", () => {
    const layoutSpy = vi.mocked(layoutMarkerLabels);
    const viewports = [
      { width: 960, height: 640 },
      { width: 1440, height: 900 },
    ] as const;

    const layout13 = buildFullCatalogWorldLayout(13);
    const scenarios = [
      { label: "8-home", layout: FULL_CATALOG_WORLD_LAYOUT },
      { label: "13-home", layout: layout13 },
    ] as const;

    for (const scenario of scenarios) {
      for (const viewport of viewports) {
        for (const collabCount of [3, 4, 5, 6] as const) {
          const stage = new Container();
          const renderer = new WorldRenderer(stage, scenario.layout);
          try {
            renderer.resize(viewport.width, viewport.height);
            const names = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"].slice(0, collabCount);
            const bots: WorldBot[] = names.map((name, idx) => {
              const id = `bot-meet-${idx + 1}`;
              const peers = names
                .map((peerName, peerIdx) => ({
                  kind: "bot" as const,
                  id: `bot-meet-${peerIdx + 1}`,
                  name: peerName,
                }))
                .filter((peer) => peer.id !== id);
              return makeWorldBot({
                id,
                name,
                state: "collaborating",
                peers,
              });
            });

            layoutSpy.mockClear();
            renderer.render(makeSnapshot(bots, 1_700_000_000_000), 1_700_000_000_000);

            // Zoom out repeatedly to reach exact whole-map fit (no-op if 1x already fits).
            for (let i = 0; i < 6; i += 1) {
              renderer.zoomAt(wheelZoomFactor(50, true), {
                x: viewport.width / 2,
                y: viewport.height / 2,
              });
            }

            const lastCallArgs = layoutSpy.mock.calls.at(-1);
            const lastCallResult = layoutSpy.mock.results.at(-1);
            const lastResult =
              lastCallResult !== undefined && lastCallResult.type === "return"
                ? lastCallResult.value
                : undefined;
            if (lastResult === undefined || lastCallArgs === undefined) {
              throw new Error(
                `Expected layoutMarkerLabels result for ${scenario.label} ${collabCount} collaborators at ${viewport.width}x${viewport.height}`,
              );
            }

            const markerRects: { readonly id: string; readonly rect: LabelRect }[] = [];
            for (const bot of bots) {
              const placed = lastResult.get(bot.id);
              if (placed === undefined) {
                throw new Error(`Missing placed label for ${bot.id}`);
              }
              const tag = `${scenario.label} ${viewport.width}x${viewport.height} n=${collabCount} ${bot.id}`;
              expect(placed.rect.x, `${tag} left`).toBeGreaterThanOrEqual(0);
              expect(placed.rect.y, `${tag} top`).toBeGreaterThanOrEqual(0);
              expect(placed.rect.x + placed.rect.width, `${tag} right`).toBeLessThanOrEqual(
                viewport.width,
              );
              expect(placed.rect.y + placed.rect.height, `${tag} bottom`).toBeLessThanOrEqual(
                viewport.height,
              );
              markerRects.push({ id: `bot:${bot.id}`, rect: placed.rect });
            }

            const zoneSignRects = lastCallArgs[1].map((z) => ({ id: `zone:${z.id}`, rect: z.rect }));
            assertNoRectIntersections([...zoneSignRects, ...markerRects]);

            const { labelLayer } = getWorldLayers(stage);
            const visibleTexts = labelLayer.children.filter(
              (child): child is Text => child instanceof Text && child.visible,
            );
            expect(visibleTexts).toHaveLength(collabCount * 2);
            for (const textNode of visibleTexts) {
              expect(textNode.position.y).toBeGreaterThanOrEqual(0);
              expect(textNode.position.y).toBeLessThanOrEqual(viewport.height);
            }
          } finally {
            renderer.destroy();
          }
        }
      }
    }

    // Bottom viewport pad check: a marker near the bottom edge falls back above/side instead of clipping off-bottom.
    const bottomViewport = { width: 960, height: 640 };
    const bottomPlaced = layoutMarkerLabels(
      [
        {
          id: "bot-bottom-edge",
          name: "BottomEdge",
          peersText: "with Partner",
          screen: { x: 480, y: 632 },
        },
        {
          id: "bot-top-edge",
          name: "TopEdge",
          peersText: "with Partner",
          screen: { x: 480, y: 8 },
        },
      ],
      [],
      TEST_PROJECTION,
      undefined,
      bottomViewport,
    );
    for (const id of ["bot-bottom-edge", "bot-top-edge"] as const) {
      const entry = bottomPlaced.get(id);
      if (entry === undefined) {
        throw new Error(`Expected placed label for ${id}`);
      }
      expect(entry.rect.y, `${id} top`).toBeGreaterThanOrEqual(0);
      expect(entry.rect.y + entry.rect.height, `${id} bottom`).toBeLessThanOrEqual(
        bottomViewport.height,
      );
      expect(entry.rect.x, `${id} left`).toBeGreaterThanOrEqual(0);
      expect(entry.rect.x + entry.rect.width, `${id} right`).toBeLessThanOrEqual(
        bottomViewport.width,
      );
    }
  });

  it("supports cursor-anchored wheel zoom, clamped ground drag pan, double-click reset, drag-vs-click guard, and sensible resize", () => {
    const stage = new Container();
    const selections: (EditableBot | null)[] = [];
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT, undefined, (bot) => {
      selections.push(bot);
    });

    try {
      renderer.resize(1440, 900);
      const baseTime = 1_700_000_000_000;
      const alpha = makeWorldBot({ id: "bot-alpha", name: "Alpha", state: "working" });
      const beta = makeWorldBot({ id: "bot-beta", name: "Beta", state: "waiting" });
      renderer.render(makeSnapshot([alpha, beta], baseTime), baseTime);

      const { root, floorLayer, sceneLayer } = getWorldLayers(stage);
      const boundary = new EventBoundary(stage);
      const baseProjection = fitMapProjection(
        renderer,
        DEFAULT_WORLD_LAYOUT.cols,
        DEFAULT_WORLD_LAYOUT.rows,
        1440,
        900,
      );

      // 1. Zoom about cursor pins the underlying tile under the cursor and clamps to [fitZoom, 3].
      const cursor = { x: 860, y: 380 };
      const tileUnderCursorBefore = screenToTile(cursor, baseProjection);
      renderer.zoomAt(2, cursor);
      const camZoomed = renderer.getCamera();
      expect(camZoomed.zoom).toBe(2);
      expect(floorLayer.scale.x).toBeCloseTo(2, 6);
      expect(sceneLayer.scale.x).toBeCloseTo(2, 6);
      expect(floorLayer.position.x).toBeCloseTo(camZoomed.panX, 6);
      expect(sceneLayer.position.y).toBeCloseTo(camZoomed.panY, 6);

      const zoomedProj = applyCameraToProjection(baseProjection, camZoomed);
      const tileUnderCursorAfter = screenToTile(cursor, zoomedProj);
      expect(tileUnderCursorAfter.x).toBeCloseTo(tileUnderCursorBefore.x, 5);
      expect(tileUnderCursorAfter.y).toBeCloseTo(tileUnderCursorBefore.y, 5);

      renderer.zoomAt(10, cursor);
      expect(renderer.getCamera().zoom).toBe(3);
      renderer.zoomAt(0.05, cursor);
      expect(renderer.getCamera().zoom).toBe(1);
      renderer.resetCamera();
      expect(renderer.getCamera()).toEqual(DEFAULT_CAMERA_STATE);

      // 2. Click on a bot selects it; dragging empty ground pans without clearing or re-selecting.
      const alphaMarker = sceneLayer.children.find(
        (c): c is Container => c instanceof Container && c.label === "bot:bot-alpha",
      );
      if (alphaMarker === undefined) throw new Error("Expected Alpha marker");

      alphaMarker.emit("pointerdown", makePointerEvent(boundary, 200, 200));
      root.emit("pointerup", makePointerEvent(boundary, 201, 201));
      alphaMarker.emit("pointertap", makePointerEvent(boundary, 201, 201));
      expect(selections).toHaveLength(1);
      expect(selections[0]?.id).toBe("bot-alpha");

      renderer.zoomAt(2, { x: 720, y: 450 });
      const panBefore = renderer.getCamera();
      root.emit("pointerdown", makePointerEvent(boundary, 400, 300));
      root.emit("pointermove", makePointerEvent(boundary, 460, 340));
      root.emit("pointerup", makePointerEvent(boundary, 460, 340));
      root.emit("pointertap", makePointerEvent(boundary, 460, 340));

      const panAfter = renderer.getCamera();
      expect(panAfter.panX).toBeCloseTo(panBefore.panX + 60, 5);
      expect(panAfter.panY).toBeCloseTo(panBefore.panY + 40, 5);
      // Drag did not dismiss selection or trigger an extra onSelectBot call.
      expect(selections).toHaveLength(1);

      // 3. Dragging starting on a bot marker must NOT select the bot or open the editor.
      const betaMarker = sceneLayer.children.find(
        (c): c is Container => c instanceof Container && c.label === "bot:bot-beta",
      );
      if (betaMarker === undefined) throw new Error("Expected Beta marker");

      betaMarker.emit("pointerdown", makePointerEvent(boundary, 500, 400));
      root.emit("pointermove", makePointerEvent(boundary, 530, 415));
      root.emit("pointerup", makePointerEvent(boundary, 530, 415));
      betaMarker.emit("pointertap", makePointerEvent(boundary, 530, 415));
      expect(selections).toHaveLength(1);

      // A genuine click on Beta afterwards still selects Beta!
      betaMarker.emit("pointerdown", makePointerEvent(boundary, 500, 400));
      root.emit("pointerup", makePointerEvent(boundary, 501, 401));
      betaMarker.emit("pointertap", makePointerEvent(boundary, 501, 401));
      expect(selections).toHaveLength(2);
      expect(selections[1]?.id).toBe("bot-beta");

      // 4. Resize keeps relative zoom and centered tile sensible.
      const beforeResizeCam = renderer.getCamera();
      const mapHeightBeforeResize = 900 - renderer.getFooterHeight();
      const centerTileBeforeResize = screenToTile(
        { x: 720, y: mapHeightBeforeResize / 2 },
        applyCameraToProjection(baseProjection, beforeResizeCam),
      );
      renderer.resize(960, 640);
      const afterResizeCam = renderer.getCamera();
      expect(afterResizeCam.zoom).toBeCloseTo(beforeResizeCam.zoom, 6);
      const resizedBase = fitMapProjection(
        renderer,
        DEFAULT_WORLD_LAYOUT.cols,
        DEFAULT_WORLD_LAYOUT.rows,
        960,
        640,
      );
      const mapHeightAfterResize = 640 - renderer.getFooterHeight();
      const centerTileAfterResize = screenToTile(
        { x: 480, y: mapHeightAfterResize / 2 },
        applyCameraToProjection(resizedBase, afterResizeCam),
      );
      expect(centerTileAfterResize.x).toBeCloseTo(centerTileBeforeResize.x, 1);
      expect(centerTileAfterResize.y).toBeCloseTo(centerTileBeforeResize.y, 1);

      // 5. Double-click on empty ground resets camera (both via two quick taps and via detail = 2).
      root.emit("pointertap", makePointerEvent(boundary, 300, 300, { detail: 1, timeStamp: 1_000 }));
      expect(renderer.getCamera().zoom).toBeCloseTo(beforeResizeCam.zoom, 6);
      root.emit("pointertap", makePointerEvent(boundary, 302, 301, { detail: 1, timeStamp: 1_150 }));
      expect(renderer.getCamera()).toEqual(DEFAULT_CAMERA_STATE);

      renderer.zoomAt(2.4, { x: 480, y: 320 });
      expect(renderer.getCamera().zoom).toBeCloseTo(2.4, 6);
      root.emit("pointertap", makePointerEvent(boundary, 300, 300, { detail: 2, timeStamp: 2_000 }));
      expect(renderer.getCamera()).toEqual(DEFAULT_CAMERA_STATE);

      // Reset view fits the full 24x24 default map inside the viewport.
      const resetProjection = applyCameraToProjection(resizedBase, renderer.getCamera());
      for (const civicTile of [
        { x: 0, y: 0 },
        { x: 23, y: 0 },
        { x: 0, y: 23 },
        { x: 23, y: 23 },
        { x: 1, y: 1 },
        { x: 12, y: 11 },
        { x: 18, y: 17 },
      ]) {
        for (const corner of tileDiamondPoints(civicTile, resetProjection)) {
          expect(corner.x).toBeGreaterThanOrEqual(0);
          expect(corner.x).toBeLessThanOrEqual(960);
          expect(corner.y).toBeGreaterThanOrEqual(0);
          expect(corner.y).toBeLessThanOrEqual(640);
        }
      }
    } finally {
      renderer.destroy();
    }
  });

  it("scales world layers while keeping signs, labels, HUD, and state cues crisp in screen space with zero static rebuilds during zoom, pan, or idle ticks", () => {
    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT, ticker);

    try {
      renderer.resize(1440, 900);
      const baseTime = 1_700_000_000_000;
      const snapshot = makeSnapshot(
        [
          makeWorldBot({ id: "bot-work", name: "Worker", state: "working" }),
          makeWorldBot({ id: "bot-wait", name: "Waiter", state: "waiting" }),
          makeWorldBot({ id: "bot-off", name: "Sleeper", state: "off" }),
        ],
        baseTime,
      );
      renderer.render(snapshot, baseTime);

      const { floorLayer, linkLayer, sceneLayer, leaderLayer, signLayer, labelLayer, hudLayer } =
        getWorldLayers(stage);
      const floorGraphics = floorLayer.children[0];
      if (!(floorGraphics instanceof Graphics)) {
        throw new Error("Expected static floor Graphics");
      }
      const initialFloorInstructionCount = floorGraphics.context.instructions.length;
      const initialStaticSceneNodes = new Set(
        sceneLayer.children.filter((c) => !c.label.startsWith("bot:")),
      );
      const initialSigns = [...signLayer.children];
      const hudPanel = hudLayer.children[0];
      const waiterLabel = findTextChild(labelLayer, "Waiter");
      const waiterNode = sceneLayer.children.find(
        (c): c is Container => c instanceof Container && c.label === "bot:bot-wait",
      );
      if (waiterNode === undefined || !(hudPanel instanceof Graphics)) {
        throw new Error("Expected Waiter marker and HUD panel");
      }
      const waiterCueOverlay = waiterNode.children[2];
      const waiterBadgeText = waiterNode.children[3];
      if (!(waiterCueOverlay instanceof Graphics) || !(waiterBadgeText instanceof Text)) {
        throw new Error("Expected Waiter cueOverlay and badgeText");
      }

      const layoutSpy = vi.mocked(layoutMarkerLabels);
      layoutSpy.mockClear();

      // Zoom in to 2.5x: world layers scale, screen-space layers stay unscaled, labels re-layout.
      renderer.zoomAt(2.5, { x: 720, y: 450 });
      const cam = renderer.getCamera();
      expect(cam.zoom).toBeCloseTo(2.5, 6);
      expect(layoutSpy).toHaveBeenCalledTimes(1);

      expect(floorLayer.scale.x).toBeCloseTo(2.5, 6);
      expect(sceneLayer.scale.x).toBeCloseTo(2.5, 6);
      expect(linkLayer.scale.x).toBe(1);
      expect(leaderLayer.scale.x).toBe(1);
      expect(signLayer.scale.x).toBe(1);
      expect(labelLayer.scale.x).toBe(1);
      expect(hudLayer.scale.x).toBe(1);
      expect(hudLayer.position.x).toBe(0);
      expect(hudLayer.position.y).toBe(0);
      expect(Number(waiterLabel.style.fontSize)).toBe(12);

      // State cues counter-scale so their net screen scale is 1.0 (crisp text & screen-sized badge).
      expect(waiterCueOverlay.scale.x * sceneLayer.scale.x).toBeCloseTo(1, 6);
      expect(waiterBadgeText.scale.x * sceneLayer.scale.x).toBeCloseTo(1, 6);
      expect(Number(waiterBadgeText.style.fontSize)).toBeLessThanOrEqual(13);

      // Badge text remains centered on the badge circle in screen space.
      const badgeCircleBounds = waiterCueOverlay.getLocalBounds();
      const badgeCircleCenterScreen = worldToScreen(
        {
          x: waiterNode.position.x + ((badgeCircleBounds.minX + badgeCircleBounds.maxX) / 2) * waiterCueOverlay.scale.x,
          y: waiterNode.position.y + ((badgeCircleBounds.minY + badgeCircleBounds.maxY) / 2) * waiterCueOverlay.scale.y,
        },
        cam,
      );
      const badgeTextScreen = worldToScreen(
        {
          x: waiterNode.position.x + waiterBadgeText.position.x,
          y: waiterNode.position.y + waiterBadgeText.position.y,
        },
        cam,
      );
      expect(badgeTextScreen.x).toBeCloseTo(badgeCircleCenterScreen.x, 1);
      expect(badgeTextScreen.y).toBeCloseTo(badgeCircleCenterScreen.y, 1);

      // Pan and run idle ticks: zero rebuilds of static floors, environment props, or signs.
      renderer.panBy(-80, 45);
      advance(500);
      expect(floorGraphics.context.instructions.length).toBe(initialFloorInstructionCount);
      expect(new Set(sceneLayer.children.filter((c) => !c.label.startsWith("bot:")))).toEqual(
        initialStaticSceneNodes,
      );
      expect([...signLayer.children]).toEqual(initialSigns);
    } finally {
      renderer.destroy();
      ticker.destroy();
    }
  });
});

describe("campus walking", () => {
  it("keeps bots strictly on campus tiles end-to-end when walking between office desk and Review Desk wing in both directions through the real renderer motion path", () => {
    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const renderer = new WorldRenderer(stage, FULL_CATALOG_WORLD_LAYOUT, ticker);
    const baseProjection = fitMapProjection(
      renderer,
      FULL_CATALOG_WORLD_LAYOUT.cols,
      FULL_CATALOG_WORLD_LAYOUT.rows,
      960,
      640,
    );

    const assertFractionalTileOnCampus = (tile: TileCoord, legLabel: string): void => {
      const eps = 1e-4;
      const minX = Math.floor(tile.x + eps);
      const maxX = Math.ceil(tile.x - eps);
      const minY = Math.floor(tile.y + eps);
      const maxY = Math.ceil(tile.y - eps);
      for (let y = minY; y <= maxY; y += 1) {
        for (let x = minX; x <= maxX; x += 1) {
          expect(
            isCampusTile(FULL_CATALOG_TOWN_MAP, { x, y }),
            `${legLabel}: sampled tile (${tile.x.toFixed(3)}, ${tile.y.toFixed(3)}) touched off-campus tile (${x},${y})`,
          ).toBe(true);
        }
      }
    };

    try {
      const { sceneLayer } = getWorldLayers(stage);
      let now = 1_700_000_000_000;

      const renderActivity = (activity: WorldBot["activity"]): void => {
        now += 5_000;
        renderer.render(
          makeSnapshot(
            [
              makeWorldBot({
                id: "bot-campus",
                name: "CampusBot",
                state: "working",
                activity,
                activitySince: activity === null ? null : now - 1_000,
              }),
            ],
            now,
          ),
          now,
        );
      };

      // Start seated at an office desk.
      renderActivity(null);
      const botNode = sceneLayer.children.find(
        (child): child is Container => child instanceof Container && child.label === "bot:bot-campus",
      );
      if (botNode === undefined) {
        throw new Error("Expected CampusBot marker container");
      }

      const startTile = screenToTile(botNode.position, baseProjection);
      expect(isTileInRect({ x: Math.round(startTile.x), y: Math.round(startTile.y) }, FULL_CATALOG_TOWN_MAP.campus.officeRect)).toBe(
        true,
      );

      const walkLeg = (
        nextActivity: WorldBot["activity"],
        expectedRect: typeof FULL_CATALOG_TOWN_MAP.campus.officeRect,
        legLabel: string,
        requireCorridor: boolean,
      ): void => {
        renderActivity(nextActivity);
        let sawCorridor = false;
        let sawMovement = false;
        const before = { x: botNode.position.x, y: botNode.position.y };

        // Step through the entire walk at 25 ms resolution so every tile crossed is checked.
        for (let elapsed = 0; elapsed < 8_000; elapsed += 25) {
          advance(25, 25);
          const tile = screenToTile(botNode.position, baseProjection);
          assertFractionalTileOnCampus(tile, legLabel);
          if (Math.hypot(botNode.position.x - before.x, botNode.position.y - before.y) > 1) {
            sawMovement = true;
          }
          const rounded: TileCoord = { x: Math.round(tile.x), y: Math.round(tile.y) };
          if (isTileInRect(rounded, FULL_CATALOG_TOWN_MAP.campus.corridorRect)) {
            sawCorridor = true;
          }
        }

        expect(sawMovement, `${legLabel}: expected marker to move`).toBe(true);
        if (requireCorridor) {
          expect(sawCorridor, `${legLabel}: expected route to pass through the link corridor`).toBe(
            true,
          );
        }

        const arrived = screenToTile(botNode.position, baseProjection);
        const arrivedTile: TileCoord = { x: Math.round(arrived.x), y: Math.round(arrived.y) };
        expect(arrived.x).toBeCloseTo(arrivedTile.x, 4);
        expect(arrived.y).toBeCloseTo(arrivedTile.y, 4);
        expect(isTileInRect(arrivedTile, expectedRect)).toBe(true);
      };

      // Office -> Review Desk -> Office (both directions).
      walkLeg("review-desk", FULL_CATALOG_TOWN_MAP.campus.reviewWingRect, "office->review", true);
      walkLeg(null, FULL_CATALOG_TOWN_MAP.campus.officeRect, "review->office", true);

      // Mid-walk retarget inside campus: walk from Office until inside the link corridor,
      // retarget mid-corridor back to Office desk, then walk to Review Desk wing — never leaves campus tiles.
      renderActivity("review-desk");
      let reachedCorridorMidWalk = false;
      for (let elapsed = 0; elapsed < 8_000 && !reachedCorridorMidWalk; elapsed += 25) {
        advance(25, 25);
        const tile = screenToTile(botNode.position, baseProjection);
        assertFractionalTileOnCampus(tile, "mid-walk-office->review");
        if (
          isTileInRect(
            { x: Math.round(tile.x), y: Math.round(tile.y) },
            FULL_CATALOG_TOWN_MAP.campus.corridorRect,
          )
        ) {
          reachedCorridorMidWalk = true;
        }
      }
      expect(reachedCorridorMidWalk).toBe(true);

      renderActivity(null);
      for (let elapsed = 0; elapsed < 1_000; elapsed += 25) {
        advance(25, 25);
        assertFractionalTileOnCampus(
          screenToTile(botNode.position, baseProjection),
          "mid-walk-retarget->office",
        );
      }
      walkLeg("review-desk", FULL_CATALOG_TOWN_MAP.campus.reviewWingRect, "mid-walk-return->review", true);
      walkLeg(null, FULL_CATALOG_TOWN_MAP.campus.officeRect, "mid-walk-final->office", true);
    } finally {
      renderer.destroy();
      ticker.destroy();
    }
  });

  it("walks a post-office visitor from its office desk to a post-spot slot and back when the visit ends", () => {
    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const renderer = new WorldRenderer(stage, FULL_CATALOG_WORLD_LAYOUT, ticker);
    const baseProjection = fitMapProjection(
      renderer,
      FULL_CATALOG_WORLD_LAYOUT.cols,
      FULL_CATALOG_WORLD_LAYOUT.rows,
      960,
      640,
    );
    const postSpotKeys = new Set(FULL_CATALOG_WORLD_LAYOUT.postOfficeSlots.map(tileKey));

    try {
      const { sceneLayer } = getWorldLayers(stage);
      let now = 1_700_000_000_000;
      const renderActivity = (activity: WorldBot["activity"]): void => {
        now += 5_000;
        renderer.render(
          makeSnapshot(
            [
              makeWorldBot({
                id: "bot-post-visitor",
                name: "PostVisitor",
                state: "working",
                activity,
                activitySince: activity === null ? null : now - 1_000,
              }),
            ],
            now,
          ),
          now,
        );
      };

      renderActivity(null);
      const botNode = sceneLayer.children.find(
        (child): child is Container =>
          child instanceof Container && child.label === "bot:bot-post-visitor",
      );
      if (botNode === undefined) {
        throw new Error("Expected PostVisitor marker container");
      }
      const deskTile = screenToTile(botNode.position, baseProjection);
      const roundedDesk: TileCoord = { x: Math.round(deskTile.x), y: Math.round(deskTile.y) };
      expect(isTileInRect(roundedDesk, FULL_CATALOG_TOWN_MAP.campus.officeRect)).toBe(true);

      // Start post-office visit -> walks to a post-spot slot.
      renderActivity("post-office");
      advance(8_000, 50);
      const postTile = screenToTile(botNode.position, baseProjection);
      const roundedPost: TileCoord = { x: Math.round(postTile.x), y: Math.round(postTile.y) };
      expect(postTile.x).toBeCloseTo(roundedPost.x, 4);
      expect(postTile.y).toBeCloseTo(roundedPost.y, 4);
      expect(postSpotKeys.has(tileKey(roundedPost))).toBe(true);

      // Clear activity -> walks back to a free office desk seat.
      renderActivity(null);
      advance(8_000, 50);
      const returnedTile = screenToTile(botNode.position, baseProjection);
      const roundedReturned: TileCoord = {
        x: Math.round(returnedTile.x),
        y: Math.round(returnedTile.y),
      };
      expect(returnedTile.x).toBeCloseTo(roundedReturned.x, 4);
      expect(returnedTile.y).toBeCloseTo(roundedReturned.y, 4);
      expect(FULL_CATALOG_WORLD_LAYOUT.deskSeats).toContainEqual(roundedReturned);
      expect(isTileInRect(roundedReturned, FULL_CATALOG_TOWN_MAP.campus.officeRect)).toBe(true);
    } finally {
      renderer.destroy();
      ticker.destroy();
    }
  });
});

describe("DynamicWorldRenderer", () => {
  function makeSyntheticRoster(count: number, state: WorldBot["state"] = "off"): WorldBot[] {
    const bots: WorldBot[] = [];
    for (let index = 0; index < count; index += 1) {
      bots.push(
        makeWorldBot({
          id: `bot-${String(index + 1).padStart(2, "0")}`,
          name: `Bot ${index + 1}`,
          state,
        }),
      );
    }
    return bots;
  }

  function stageLayers(stage: Container): {
    readonly root: Container;
    readonly floorLayer: Container;
    readonly sceneLayer: Container;
    readonly signLayer: Container;
  } {
    const root = stage.children[0];
    if (!(root instanceof Container)) {
      throw new Error("Expected root Container on stage");
    }
    const floorLayer = root.children.find((child) => child.label === "floor-layer");
    const sceneLayer = root.children.find((child) => child.label === "scene-layer");
    const signLayer = root.children.find((child) => child.label === "sign-layer");
    if (
      !(floorLayer instanceof Container) ||
      !(sceneLayer instanceof Container) ||
      !(signLayer instanceof Container)
    ) {
      throw new Error("Expected floor, scene, and sign layers");
    }
    return { root, floorLayer, sceneLayer, signLayer };
  }

  function footerHeightOnStage(stage: Container): number {
    const { root } = stageLayers(stage);
    const hudLayer = root.children.find((child) => child.label === "hud-layer");
    const hudPanel = hudLayer instanceof Container ? hudLayer.children[0] : undefined;
    return hudPanel instanceof Graphics ? hudPanel.getLocalBounds().height : 0;
  }

  function hoverTileOnStage(
    stage: Container,
    tile: TileCoord,
    map: TownMap,
    viewportWidth = 1440,
    viewportHeight = 900,
  ): void {
    const { root, floorLayer } = stageLayers(stage);
    const mapHeight = Math.max(1, viewportHeight - footerHeightOnStage(stage));
    const baseProj = fitGridProjection(map.cols, map.rows, viewportWidth, mapHeight);
    const screen = worldToScreen(tileToScreen(tile, baseProj), {
      zoom: floorLayer.scale.x,
      panX: floorLayer.position.x,
      panY: floorLayer.position.y,
    });
    const boundary = new EventBoundary(root);
    root.emit("pointermove", makePointerEvent(boundary, screen.x, screen.y));
  }

  function leaveStagePointer(stage: Container): void {
    const { root } = stageLayers(stage);
    root.emit("pointerleave", makePointerEvent(new EventBoundary(root), 0, 0));
  }

  function hoveredSignTextsForMap(
    stage: Container,
    map: TownMap,
    viewportWidth = 1440,
    viewportHeight = 900,
  ): string[] {
    const { signLayer } = stageLayers(stage);
    expect(signLayer.children).toHaveLength(0);
    const titles: string[] = [];
    for (const region of townMapRegions(map)) {
      if (region.roomType === "corridor") {
        continue;
      }
      hoverTileOnStage(
        stage,
        { x: region.rect.x, y: region.rect.y },
        map,
        viewportWidth,
        viewportHeight,
      );
      expect(signLayer.children).toHaveLength(1);
      const sign = signLayer.children[0];
      if (!(sign instanceof Container)) {
        throw new Error("Expected sign Container");
      }
      const text = sign.children.find((child): child is Text => child instanceof Text);
      if (text === undefined) {
        throw new Error("Expected sign Text");
      }
      titles.push(text.text);
    }
    leaveStagePointer(stage);
    expect(signLayer.children).toHaveLength(0);
    return titles;
  }

  function extractBotTilesFromScene(
    sceneLayer: Container,
    projection: GridProjection,
  ): Map<string, TileCoord> {
    const tiles = new Map<string, TileCoord>();
    for (const child of sceneLayer.children) {
      if (!child.label.startsWith("bot:")) {
        continue;
      }
      const botId = child.label.slice("bot:".length);
      const rawTile = screenToTile({ x: child.position.x, y: child.position.y }, projection);
      tiles.set(botId, { x: Math.round(rawTile.x), y: Math.round(rawTile.y) });
    }
    return tiles;
  }

  function assertPinchZoomOutFitsMap(
    dynamicRenderer: DynamicWorldRenderer,
    floorLayer: Container,
    layout: WorldLayout,
    baseProj: GridProjection,
    viewportWidth: number,
    viewportHeight: number,
  ): void {
    for (let i = 0; i < 6; i += 1) {
      dynamicRenderer.zoomAt(wheelZoomFactor(50, true), {
        x: viewportWidth / 2,
        y: viewportHeight / 2,
      });
    }
    const fittedProjection = applyCameraToProjection(baseProj, {
      zoom: floorLayer.scale.x,
      panX: floorLayer.position.x,
      panY: floorLayer.position.y,
    });
    for (const corner of [
      { x: 0, y: 0 },
      { x: layout.cols - 1, y: 0 },
      { x: 0, y: layout.rows - 1 },
      { x: layout.cols - 1, y: layout.rows - 1 },
    ] as const) {
      for (const pt of tileDiamondPoints(corner, fittedProjection)) {
        expect(pt.x).toBeGreaterThanOrEqual(0);
        expect(pt.x).toBeLessThanOrEqual(viewportWidth);
        expect(pt.y).toBeGreaterThanOrEqual(0);
        expect(pt.y).toBeLessThanOrEqual(viewportHeight);
      }
    }
  }

  it("supports ground-drag pan to the bottom plot and ctrlKey pinch zoom out to whole-map fit on a 30-home map at 960x640", () => {
    const stage = new Container();
    const dynamicRenderer = new DynamicWorldRenderer(stage);
    try {
      dynamicRenderer.resize(960, 640);
      const spec30 = buildFullCatalogTownSpec(30);
      dynamicRenderer.setTownSpec(spec30);
      const baseTime = 1_700_000_000_000;
      dynamicRenderer.render(makeSnapshot(makeSyntheticRoster(30, "off"), baseTime), baseTime);

      const { root, floorLayer } = stageLayers(stage);
      const layout30 = buildFullCatalogWorldLayout(30);
      const mapHeight = 640 - dynamicRenderer.getFooterHeight();
      const baseProj = fitGridProjection(layout30.cols, layout30.rows, 960, mapHeight);
      expect(baseProj.tileHeight).toBe(12);

      // Drag ground down-right / up-left to pan toward Home 30 at the bottom of the map.
      const boundary = new EventBoundary(root);
      root.emit("pointerdown", makePointerEvent(boundary, 200, 500));
      root.emit("pointermove", makePointerEvent(boundary, 1200, 50));
      root.emit("pointerup", makePointerEvent(boundary, 1200, 50));

      const pannedProjection = applyCameraToProjection(baseProj, {
        zoom: floorLayer.scale.x,
        panX: floorLayer.position.x,
        panY: floorLayer.position.y,
      });
      const home30Region = (layout30.townMap.regions ?? []).filter(
        (region) => region.roomType === "home",
      )[29];
      if (home30Region === undefined) {
        throw new Error("Expected Home 30 region");
      }
      const home30Center = tileToScreen(
        {
          x: home30Region.rect.x + (home30Region.rect.width - 1) / 2,
          y: home30Region.rect.y + (home30Region.rect.height - 1) / 2,
        },
        pannedProjection,
      );
      expect(home30Center.x).toBeGreaterThanOrEqual(0);
      expect(home30Center.x).toBeLessThanOrEqual(960);
      expect(home30Center.y).toBeGreaterThanOrEqual(0);
      expect(home30Center.y).toBeLessThanOrEqual(mapHeight);

      // Pinch zoom out (ctrlKey wheel) reaches whole-map fit so all 4 map corners lie inside the map viewport above the footer.
      assertPinchZoomOutFitsMap(dynamicRenderer, floorLayer, layout30, baseProj, 960, mapHeight);
      expect(floorLayer.scale.x).toBeLessThan(0.6);
    } finally {
      dynamicRenderer.destroy();
    }
  });

  it("carries camera pan and zoom across DynamicWorldRenderer rebuilds when specs change", () => {
    const stage = new Container();
    const dynamicRenderer = new DynamicWorldRenderer(stage);
    try {
      dynamicRenderer.resize(1440, 900);
      const baseTime = 1_700_000_000_000;

      // Start on the 24x24 default town, zoom in and drag-pan to a custom viewport framing.
      dynamicRenderer.render(makeSnapshot(makeSyntheticRoster(8, "idle"), baseTime), baseTime);
      const initial = stageLayers(stage);
      const mapHeight = 900 - dynamicRenderer.getFooterHeight();
      const baseProjDefault = fitGridProjection(
        DEFAULT_TOWN_MAP.cols,
        DEFAULT_TOWN_MAP.rows,
        1440,
        mapHeight,
      );

      dynamicRenderer.zoomAt(2, { x: 820, y: 410 });
      const boundary = new EventBoundary(initial.root);
      initial.root.emit("pointerdown", makePointerEvent(boundary, 500, 400));
      initial.root.emit("pointermove", makePointerEvent(boundary, 590, 345));
      initial.root.emit("pointerup", makePointerEvent(boundary, 590, 345));

      const zoomBefore = initial.floorLayer.scale.x;
      const panXBefore = initial.floorLayer.position.x;
      const panYBefore = initial.floorLayer.position.y;
      expect(zoomBefore).toBeCloseTo(2, 6);
      expect(Math.hypot(panXBefore, panYBefore)).toBeGreaterThan(10);

      const centerTileBefore = screenToTile(
        { x: 720, y: mapHeight / 2 },
        applyCameraToProjection(baseProjDefault, { zoom: zoomBefore, panX: panXBefore, panY: panYBefore }),
      );

      // Same-dimensions spec swap: exact zoom and pan carry over.
      const withLibrary = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
      dynamicRenderer.setTownSpec(withLibrary);
      const afterSameSize = stageLayers(stage);
      expect(afterSameSize.root).not.toBe(initial.root);
      expect(afterSameSize.floorLayer.scale.x).toBeCloseTo(zoomBefore, 6);
      expect(afterSameSize.sceneLayer.scale.x).toBeCloseTo(zoomBefore, 6);
      expect(afterSameSize.floorLayer.position.x).toBeCloseTo(panXBefore, 5);
      expect(afterSameSize.floorLayer.position.y).toBeCloseTo(panYBefore, 5);
      expect(afterSameSize.sceneLayer.position.x).toBeCloseTo(panXBefore, 5);
      expect(afterSameSize.sceneLayer.position.y).toBeCloseTo(panYBefore, 5);

      // Expanded-dimensions spec swap (adds rows and rescales base projection): zoom and centered tile carry over.
      const expanded = expandTown(withLibrary, "S", 10);
      dynamicRenderer.setTownSpec(expanded);
      const afterExpanded = stageLayers(stage);
      expect(afterExpanded.root).not.toBe(afterSameSize.root);
      expect(afterExpanded.floorLayer.scale.x).toBeCloseTo(zoomBefore, 6);
      expect(afterExpanded.sceneLayer.scale.x).toBeCloseTo(zoomBefore, 6);
      const baseProjExpanded = fitGridProjection(expanded.cols, expanded.rows, 1440, mapHeight);
      const centerTileAfterExpanded = screenToTile(
        { x: 720, y: mapHeight / 2 },
        applyCameraToProjection(baseProjExpanded, {
          zoom: afterExpanded.floorLayer.scale.x,
          panX: afterExpanded.floorLayer.position.x,
          panY: afterExpanded.floorLayer.position.y,
        }),
      );
      expect(centerTileAfterExpanded.x).toBeCloseTo(centerTileBefore.x, 1);
      expect(centerTileAfterExpanded.y).toBeCloseTo(centerTileBefore.y, 1);

      // Pan-only (zoom = 1) on a 13-home map at 960x640 also carries across a same-dimensions rebuild.
      const panStage = new Container();
      const panRenderer = new DynamicWorldRenderer(panStage);
      try {
        panRenderer.resize(960, 640);
        const spec13 = buildFullCatalogTownSpec(13);
        panRenderer.setTownSpec(spec13);
        panRenderer.render(makeSnapshot(makeSyntheticRoster(13, "off"), baseTime), baseTime);
        const beforeSwap = stageLayers(panStage);
        const boundary13 = new EventBoundary(beforeSwap.root);
        beforeSwap.root.emit("pointerdown", makePointerEvent(boundary13, 300, 450));
        beforeSwap.root.emit("pointermove", makePointerEvent(boundary13, 420, 320));
        beforeSwap.root.emit("pointerup", makePointerEvent(boundary13, 420, 320));

        const panOnlyX = beforeSwap.floorLayer.position.x;
        const panOnlyY = beforeSwap.floorLayer.position.y;
        expect(beforeSwap.floorLayer.scale.x).toBe(1);
        expect(Math.hypot(panOnlyX, panOnlyY)).toBeGreaterThan(10);

        panRenderer.setTownSpec(placeRoom(spec13, "library", 1, 12));
        const afterSwap = stageLayers(panStage);
        expect(afterSwap.root).not.toBe(beforeSwap.root);
        expect(afterSwap.floorLayer.scale.x).toBe(1);
        expect(afterSwap.floorLayer.position.x).toBeCloseTo(panOnlyX, 5);
        expect(afterSwap.floorLayer.position.y).toBeCloseTo(panOnlyY, 5);
      } finally {
        panRenderer.destroy();
      }
    } finally {
      dynamicRenderer.destroy();
    }
  });

  function getHudBannerLayer(stage: Container): {
    readonly hudLayer: Container;
    readonly hudBannerLayer: Container;
  } {
    const { root } = stageLayers(stage);
    const hudLayer = root.children.find((child) => child.label === "hud-layer");
    if (!(hudLayer instanceof Container)) {
      throw new Error("Expected hud-layer Container");
    }
    const hudBannerLayer = hudLayer.children[4];
    if (!(hudBannerLayer instanceof Container)) {
      throw new Error("Expected HUD banner container");
    }
    return { hudLayer, hudBannerLayer };
  }

  function hasSelectionRing(sceneLayer: Container, botId: string): boolean {
    const marker = sceneLayer.children.find((child) => child.label === `bot:${botId}`);
    if (!(marker instanceof Container)) {
      throw new Error(`Expected marker container for ${botId}`);
    }
    const underlay = marker.children.find((child) => child.label === "cue-underlay");
    if (!(underlay instanceof Graphics)) {
      throw new Error(`Expected cue-underlay Graphics for ${botId}`);
    }
    return strokeColorsOf(underlay).includes(MARKER_STROKE_COLOR);
  }

  function collectAllTexts(container: Container): string[] {
    const texts: string[] = [];
    for (const child of container.children) {
      if (child instanceof Text) {
        texts.push(child.text);
      } else if (child instanceof Container) {
        texts.push(...collectAllTexts(child));
      }
    }
    return texts;
  }

  it("swaps specs via setTownSpec keeping camera, sticky homes, and selection, skips unchanged rebuilds, and never auto-grows homes on larger rosters", () => {
    const stage = new Container();
    const dynamicRenderer = new DynamicWorldRenderer(stage);

    try {
      dynamicRenderer.resize(1440, 900);
      const baseTime = 1_700_000_000_000;
      const roster2 = makeSyntheticRoster(2, "off");
      dynamicRenderer.render(makeSnapshot(roster2, baseTime), baseTime);

      const initial = stageLayers(stage);
      const defaultProj = fitMapProjection(
        dynamicRenderer,
        DEFAULT_TOWN_MAP.cols,
        DEFAULT_TOWN_MAP.rows,
        1440,
        900,
      );
      const tilesBefore = extractBotTilesFromScene(initial.sceneLayer, defaultProj);
      expect(hoveredSignTextsForMap(stage, DEFAULT_TOWN_MAP).sort()).toEqual([
        "Café",
        "Home 1",
        "Office",
        "Park",
      ]);

      // Rendering a 13-bot roster does NOT auto-grow homes or rebuild the renderer.
      dynamicRenderer.render(makeSnapshot(makeSyntheticRoster(13, "off"), baseTime + 1_000), baseTime + 1_000);
      expect(stageLayers(stage).root).toBe(initial.root);
      expect(
        hoveredSignTextsForMap(stage, DEFAULT_TOWN_MAP).filter((text) => text.startsWith("Home ")),
      ).toHaveLength(1);

      // Return to 2 bots, zoom, drag-pan, and select bot-01.
      dynamicRenderer.render(makeSnapshot(roster2, baseTime + 2_000), baseTime + 2_000);
      dynamicRenderer.zoomAt(1.8, { x: 760, y: 420 });
      const boundary = new EventBoundary(initial.root);
      initial.root.emit("pointerdown", makePointerEvent(boundary, 500, 400));
      initial.root.emit("pointermove", makePointerEvent(boundary, 610, 330));
      initial.root.emit("pointerup", makePointerEvent(boundary, 610, 330));
      dynamicRenderer.setSelectedBotId("bot-01");

      const zoomBefore = initial.floorLayer.scale.x;
      const panXBefore = initial.floorLayer.position.x;
      const panYBefore = initial.floorLayer.position.y;
      expect(zoomBefore).toBeCloseTo(1.8, 6);
      expect(Math.hypot(panXBefore, panYBefore)).toBeGreaterThan(10);
      expect(hasSelectionRing(initial.sceneLayer, "bot-01")).toBe(true);
      expect(hasSelectionRing(initial.sceneLayer, "bot-02")).toBe(false);

      // Equivalent specs (null and DEFAULT_FREEFORM_TOWN_SPEC()) compile identically -> no rebuild.
      dynamicRenderer.setTownSpec(null);
      expect(stageLayers(stage).root).toBe(initial.root);
      dynamicRenderer.setTownSpec(DEFAULT_FREEFORM_TOWN_SPEC());
      expect(stageLayers(stage).root).toBe(initial.root);

      // Swap to an edited spec with a second Café on the southwest lawn (1, 17).
      const editedSpec = placeRoom(DEFAULT_TOWN_SPEC(), "cafe", 1, 17);
      const editedMap = compileTownSpec(editedSpec);
      dynamicRenderer.setTownSpec(editedSpec);

      const afterEdited = stageLayers(stage);
      expect(afterEdited.root).not.toBe(initial.root);
      expect(
        afterEdited.sceneLayer.children.some((child) => child.label.startsWith("wall:cafe-1-17:")),
      ).toBe(true);
      expect(
        hoveredSignTextsForMap(stage, editedMap).filter((text) => text === "Café"),
      ).toHaveLength(2);

      // Camera, sticky home, and selection carried across the spec swap.
      expect(afterEdited.floorLayer.scale.x).toBeCloseTo(zoomBefore, 6);
      expect(afterEdited.floorLayer.position.x).toBeCloseTo(panXBefore, 5);
      expect(afterEdited.floorLayer.position.y).toBeCloseTo(panYBefore, 5);
      expect(hasSelectionRing(afterEdited.sceneLayer, "bot-01")).toBe(true);
      expect(hasSelectionRing(afterEdited.sceneLayer, "bot-02")).toBe(false);

      const editedLayout = createWorldLayoutFromTownMap(editedMap);
      const editedProj = fitMapProjection(
        dynamicRenderer,
        editedLayout.cols,
        editedLayout.rows,
        1440,
        900,
      );
      const tilesAfterEdited = extractBotTilesFromScene(afterEdited.sceneLayer, editedProj);
      expect(tilesAfterEdited).toEqual(tilesBefore);

      // Re-applying the same compiled spec does not rebuild.
      dynamicRenderer.setTownSpec(placeRoom(DEFAULT_TOWN_SPEC(), "cafe", 1, 17));
      expect(stageLayers(stage).root).toBe(afterEdited.root);

      // Swapping back to null restores the 24x24 default while keeping camera, homes, and selection.
      dynamicRenderer.setTownSpec(null);
      const afterReset = stageLayers(stage);
      expect(afterReset.root).not.toBe(afterEdited.root);
      expect(
        afterReset.sceneLayer.children.some((child) => child.label.startsWith("wall:cafe-1-17:")),
      ).toBe(false);
      expect(
        hoveredSignTextsForMap(stage, DEFAULT_TOWN_MAP).filter((text) => text === "Café"),
      ).toHaveLength(1);
      expect(afterReset.floorLayer.scale.x).toBeCloseTo(zoomBefore, 6);
      expect(afterReset.floorLayer.position.x).toBeCloseTo(panXBefore, 5);
      expect(afterReset.floorLayer.position.y).toBeCloseTo(panYBefore, 5);
      expect(hasSelectionRing(afterReset.sceneLayer, "bot-01")).toBe(true);
      expect(extractBotTilesFromScene(afterReset.sceneLayer, defaultProj)).toEqual(tilesBefore);
    } finally {
      dynamicRenderer.destroy();
    }
  });

  it("renders the default path (setTownSpec(null)) identically across 1 and 13 bots without auto-growing homes", () => {
    const baselineStage = new Container();
    const explicitNullStage = new Container();
    const baseline = new DynamicWorldRenderer(baselineStage);
    const explicitNull = new DynamicWorldRenderer(explicitNullStage);

    try {
      baseline.resize(1440, 900);
      explicitNull.resize(1440, 900);
      explicitNull.setTownSpec(null);
      const baseTime = 1_700_000_000_000;

      for (const count of [1, 13]) {
        const snapshot = makeSnapshot(makeSyntheticRoster(count, "off"), baseTime + count * 1_000);
        baseline.render(snapshot, baseTime + count * 1_000);
        explicitNull.render(snapshot, baseTime + count * 1_000);

        const baseLayers = stageLayers(baselineStage);
        const nullLayers = stageLayers(explicitNullStage);
        const explicitSigns = hoveredSignTextsForMap(explicitNullStage, DEFAULT_TOWN_MAP);
        expect(explicitSigns).toEqual(hoveredSignTextsForMap(baselineStage, DEFAULT_TOWN_MAP));
        expect(explicitSigns.filter((t) => t.startsWith("Home "))).toHaveLength(1);
        expect(nullLayers.sceneLayer.children.map((child) => child.label)).toEqual(
          baseLayers.sceneLayer.children.map((child) => child.label),
        );
        expect(getHudBannerLayer(explicitNullStage).hudBannerLayer.children).toHaveLength(0);
      }
    } finally {
      baseline.destroy();
      explicitNull.destroy();
    }
  });

  it("shows and hides a non-blocking legend warning banner when /api/town reports an error without leaking file contents", async () => {
    const stage = new Container();
    const dynamicRenderer = new DynamicWorldRenderer(stage);
    const secretFileSnippet = "SECRET_BAD_TOWN_FILE_CONTENTS";

    try {
      dynamicRenderer.resize(1440, 900);
      const baseTime = 1_700_000_000_000;
      const roster8 = makeSyntheticRoster(8, "idle");
      dynamicRenderer.render(makeSnapshot(roster8, baseTime), baseTime);

      const savedSpec = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
      const fetchSpy = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              spec: null,
              source: "default",
              error: `Invalid JSON: ${secretFileSnippet}`,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ spec: savedSpec, source: "saved", error: null }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );

      const loader = createTownLoader(dynamicRenderer, { fetchImpl: fetchSpy });
      const rootBefore = stageLayers(stage).root;

      // 1. /api/town reports an error: default stays rendered and legend warning banner appears.
      await loader.reloadTown();
      expect(stageLayers(stage).root).toBe(rootBefore);

      const { hudLayer, hudBannerLayer } = getHudBannerLayer(stage);
      expect(hudBannerLayer.children.length).toBeGreaterThan(0);
      expect(findTextChild(hudBannerLayer, "SAVED TOWN NOT LOADED")).toBeInstanceOf(Text);
      expect(
        findTextChild(
          hudBannerLayer,
          "The saved town could not be loaded. Showing the default town.",
        ),
      ).toBeInstanceOf(Text);
      expect(collectAllTexts(hudLayer).join(" ")).not.toContain(secretFileSnippet);

      // Banner is non-blocking: dragging the map still pans normally.
      const beforePanX = stageLayers(stage).floorLayer.position.x;
      const boundary = new EventBoundary(rootBefore);
      rootBefore.emit("pointerdown", makePointerEvent(boundary, 500, 400));
      rootBefore.emit("pointermove", makePointerEvent(boundary, 580, 420));
      rootBefore.emit("pointerup", makePointerEvent(boundary, 580, 420));
      expect(stageLayers(stage).floorLayer.position.x).not.toBeCloseTo(beforePanX, 2);

      // Coexists cleanly with feed-stale banner and clears feed-stale independently.
      dynamicRenderer.render(
        {
          generatedAt: baseTime,
          feedStale: true,
          error: "Feed offline",
          bots: roster8,
          packages: [],
        },
        baseTime + 5_000,
      );
      expect(findTextChild(hudBannerLayer, "FEED STALE — last known state")).toBeInstanceOf(Text);
      expect(findTextChild(hudBannerLayer, "SAVED TOWN NOT LOADED")).toBeInstanceOf(Text);

      dynamicRenderer.render(makeSnapshot(roster8, baseTime + 10_000), baseTime + 10_000);
      expect(collectAllTexts(hudBannerLayer)).not.toContain("FEED STALE — last known state");
      expect(findTextChild(hudBannerLayer, "SAVED TOWN NOT LOADED")).toBeInstanceOf(Text);

      // Warning banner survives renderer rebuild on spec change.
      dynamicRenderer.setTownSpec(expandTown(DEFAULT_TOWN_SPEC(), "S", 10));
      expect(stageLayers(stage).root).not.toBe(rootBefore);
      const rebuiltBanner = getHudBannerLayer(stage).hudBannerLayer;
      expect(findTextChild(rebuiltBanner, "SAVED TOWN NOT LOADED")).toBeInstanceOf(Text);

      // 2. Subsequent reload succeeds with a valid saved town -> warning banner clears.
      await loader.reloadTown();
      expect(getHudBannerLayer(stage).hudBannerLayer.children).toHaveLength(0);
      expect(
        stageLayers(stage).sceneLayer.children.some((child) =>
          child.label.startsWith("wall:library-1-17:"),
        ),
      ).toBe(true);
    } finally {
      dynamicRenderer.destroy();
    }
  });

  it("restores the exact 24x24 default town and size when reset runs after Expand and added homes", () => {
    const stage = new Container();
    const dynamicRenderer = new DynamicWorldRenderer(stage);

    try {
      dynamicRenderer.resize(1440, 900);
      const baseTime = 1_700_000_000_000;

      // 1. Start on the 24x24 default town with 1 home, then expand and add a second home.
      const roster2 = makeSyntheticRoster(2, "off");
      dynamicRenderer.render(makeSnapshot(roster2, baseTime), baseTime);
      const expandedWithSecondHome = placeRoom(expandTown(DEFAULT_TOWN_SPEC(), "S", 10), "home", 1, 16);
      const expandedMap = compileTownSpec(expandedWithSecondHome);
      dynamicRenderer.setTownSpec(expandedWithSecondHome);
      expect(
        hoveredSignTextsForMap(stage, expandedMap).filter((text) => text.startsWith("Home")),
      ).toHaveLength(2);

      // 2. Reset restores the exact 24x24 default town (1 home, original size).
      dynamicRenderer.setTownSpec(DEFAULT_TOWN_SPEC());
      expect(hoveredSignTextsForMap(stage, DEFAULT_TOWN_MAP).sort()).toEqual([
        "Café",
        "Home 1",
        "Office",
        "Park",
      ]);
      expect(
        stageLayers(stage).sceneLayer.children.some((child) =>
          child.label.startsWith("wall:home-1-16:"),
        ),
      ).toBe(false);
    } finally {
      dynamicRenderer.destroy();
    }
  });

  it("shows each house's owner name or Unassigned on its hover sign, updates live on rename or reassignment, and keeps unassigned off bots sleeping in the park", () => {
    const hoveredSignSubtitleForRoom = (
      stage: Container,
      roomId: string,
      map: TownMap,
      keepHover = false,
    ): string | null => {
      const region = townMapRegions(map).find((entry) => entry.id === roomId);
      if (region === undefined) {
        throw new Error(`Expected region ${roomId}`);
      }
      hoverTileOnStage(stage, { x: region.rect.x, y: region.rect.y }, map);
      const { signLayer } = stageLayers(stage);
      expect(signLayer.children).toHaveLength(1);
      const sign = signLayer.children[0];
      if (!(sign instanceof Container) || sign.label !== `sign:${roomId}`) {
        throw new Error(`Expected hovered sign:${roomId}`);
      }
      const subtitle = sign.children.find(
        (child): child is Text => child instanceof Text && child.label === "sign-subtitle",
      );
      const result = subtitle?.text ?? null;
      if (!keepHover) {
        leaveStagePointer(stage);
        expect(signLayer.children).toHaveLength(0);
      }
      return result;
    };

    const stage = new Container();
    const dynamicRenderer = new DynamicWorldRenderer(stage);

    try {
      dynamicRenderer.resize(1440, 900);
      const baseTime = 1_700_000_000_000;
      const alpha = makeWorldBot({ id: "bot-synth-alpha", name: "Synth Alpha", state: "off" });
      const beta = makeWorldBot({ id: "bot-synth-beta", name: "Synth Beta", state: "off" });

      // Default 24x24 town has one unassigned Home 1 (shared pool): one off bot claims the
      // unassigned bed and the other spawns in the Park. No sign is drawn until hovered.
      dynamicRenderer.render(makeSnapshot([alpha, beta], baseTime), baseTime);
      expect(stageLayers(stage).signLayer.children).toHaveLength(0);
      expect(hoveredSignSubtitleForRoom(stage, "home-1", DEFAULT_TOWN_MAP)).toBe("Unassigned");
      expect(hoveredSignSubtitleForRoom(stage, "office-desks", DEFAULT_TOWN_MAP)).toBeNull();

      const defaultProj = fitMapProjection(
        dynamicRenderer,
        DEFAULT_TOWN_MAP.cols,
        DEFAULT_TOWN_MAP.rows,
        1440,
        900,
      );
      const tilesUnassigned = extractBotTilesFromScene(stageLayers(stage).sceneLayer, defaultProj);
      const alphaUnassignedTile = tilesUnassigned.get("bot-synth-alpha");
      const betaUnassignedTile = tilesUnassigned.get("bot-synth-beta");
      expect(alphaUnassignedTile).toBeDefined();
      expect(betaUnassignedTile).toBeDefined();
      const defaultHome1Region = DEFAULT_TOWN_MAP.regions?.find((region) => region.id === "home-1");
      const defaultParkRects = roomRectsOfType(DEFAULT_TOWN_MAP, "park");
      expect(defaultHome1Region).toBeDefined();
      expect(defaultParkRects).toHaveLength(1);
      if (
        defaultHome1Region !== undefined &&
        alphaUnassignedTile !== undefined &&
        betaUnassignedTile !== undefined
      ) {
        expect(isTileInRect(alphaUnassignedTile, defaultHome1Region.rect)).toBe(true);
        expect(defaultParkRects.some((rect) => isTileInRect(betaUnassignedTile, rect))).toBe(true);
      }

      // Place a second home and assign Synth Alpha to Home 1 (second home stays Unassigned).
      const twoHomes = placeRoom(DEFAULT_TOWN_SPEC(), "home", 1, 16);
      const withAlphaAssigned = assignHomeBot(twoHomes, "home-1", "bot-synth-alpha");
      const compiledTwoHomes = compileTownSpec(withAlphaAssigned);
      dynamicRenderer.setTownSpec(withAlphaAssigned);

      expect(stageLayers(stage).signLayer.children).toHaveLength(0);
      expect(hoveredSignSubtitleForRoom(stage, "home-1-16", compiledTwoHomes)).toBe("Unassigned");
      expect(hoveredSignSubtitleForRoom(stage, "home-1", compiledTwoHomes, true)).toBe("Synth Alpha");

      // Synth Alpha sleeps in its assigned Home 1 while unassigned Synth Beta claims the unassigned second home.
      const tilesAssigned = extractBotTilesFromScene(stageLayers(stage).sceneLayer, defaultProj);
      const home1Region = compiledTwoHomes.regions?.find((region) => region.id === "home-1");
      const home2Region = compiledTwoHomes.regions?.find((region) => region.id === "home-1-16");
      expect(home1Region).toBeDefined();
      expect(home2Region).toBeDefined();
      const alphaAssignedTile = tilesAssigned.get("bot-synth-alpha");
      const betaSecondHomeTile = tilesAssigned.get("bot-synth-beta");
      expect(alphaAssignedTile).toBeDefined();
      expect(betaSecondHomeTile).toBeDefined();
      if (
        home1Region !== undefined &&
        home2Region !== undefined &&
        alphaAssignedTile !== undefined &&
        betaSecondHomeTile !== undefined
      ) {
        expect(isTileInRect(alphaAssignedTile, home1Region.rect)).toBe(true);
        expect(isTileInRect(betaSecondHomeTile, home2Region.rect)).toBe(true);
      }

      // Renaming Synth Alpha updates the currently hovered Home 1 sign immediately.
      const alphaRenamed = makeWorldBot({
        id: "bot-synth-alpha",
        name: "Synth Alpha Prime",
        state: "off",
      });
      dynamicRenderer.render(makeSnapshot([alphaRenamed, beta], baseTime + 5_000), baseTime + 5_000);
      const renamedSign = stageLayers(stage).signLayer.children[0];
      if (!(renamedSign instanceof Container) || renamedSign.label !== "sign:home-1") {
        throw new Error("Expected live-updated hovered sign:home-1");
      }
      const renamedSubtitle = renamedSign.children.find(
        (child): child is Text => child instanceof Text && child.label === "sign-subtitle",
      );
      expect(renamedSubtitle?.text).toBe("Synth Alpha Prime");
      expect(hoveredSignSubtitleForRoom(stage, "home-1-16", compiledTwoHomes)).toBe("Unassigned");

      // Unassigning Home 1 reverts the house sign back to "Unassigned".
      const unassignedSpec = assignHomeBot(withAlphaAssigned, "home-1", null);
      const compiledUnassigned = compileTownSpec(unassignedSpec);
      dynamicRenderer.setTownSpec(unassignedSpec);
      expect(stageLayers(stage).signLayer.children).toHaveLength(0);
      expect(hoveredSignSubtitleForRoom(stage, "home-1", compiledUnassigned)).toBe("Unassigned");
      expect(hoveredSignSubtitleForRoom(stage, "home-1-16", compiledUnassigned)).toBe("Unassigned");
    } finally {
      dynamicRenderer.destroy();
    }
  });

  function getEditOverlayNodes(stage: Container): {
    readonly ghostGraphics: Graphics;
    readonly reasonLayer: Container;
    readonly reasonText: Text;
  } {
    const { root } = stageLayers(stage);
    const editOverlay = root.children.find((child) => child.label === "edit-overlay-layer");
    if (!(editOverlay instanceof Container)) {
      throw new Error("Expected edit-overlay-layer Container");
    }
    const ghostWorld = editOverlay.children.find((child) => child.label === "edit-ghost-world");
    const reasonLayer = editOverlay.children.find((child) => child.label === "edit-reason");
    if (!(ghostWorld instanceof Container) || !(reasonLayer instanceof Container)) {
      throw new Error("Expected edit ghost world and reason layers");
    }
    const ghostGraphics = ghostWorld.children.find((child) => child.label === "edit-ghost");
    const reasonText = reasonLayer.children.find((child) => child instanceof Text);
    if (!(ghostGraphics instanceof Graphics) || !(reasonText instanceof Text)) {
      throw new Error("Expected edit-ghost Graphics and reason Text");
    }
    return { ghostGraphics, reasonLayer, reasonText };
  }

  it("keeps bots walking underneath while disabling bot selection in edit mode", () => {
    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const onSelectBot = vi.fn();
    const dynamicRenderer = new DynamicWorldRenderer(stage, ticker, onSelectBot);

    try {
      dynamicRenderer.resize(1440, 900);
      const baseTime = 1_700_000_000_000;
      const walker = makeWorldBot({ id: "bot-walker", name: "Walker", state: "off" });
      dynamicRenderer.render(makeSnapshot([walker], baseTime), baseTime);

      // Select bot before editing; entering edit mode clears selection and disables bot hit-testing.
      dynamicRenderer.setSelectedBotId("bot-walker");
      dynamicRenderer.setEditMode(true);
      expect(onSelectBot).toHaveBeenCalledWith(null);
      onSelectBot.mockClear();

      const { sceneLayer } = stageLayers(stage);
      const marker = sceneLayer.children.find((c) => c.label === "bot:bot-walker");
      if (!(marker instanceof Container)) {
        throw new Error("Expected bot-walker container");
      }
      expect(marker.eventMode).toBe("none");

      const boundary = new EventBoundary(stage);
      marker.emit("pointertap", makePointerEvent(boundary, marker.position.x, marker.position.y));
      expect(onSelectBot).not.toHaveBeenCalled();

      // Trigger a walk to the office while still in edit mode and advance the ticker.
      const startPos = { x: marker.position.x, y: marker.position.y };
      const workingWalker = makeWorldBot({ id: "bot-walker", name: "Walker", state: "working" });
      dynamicRenderer.render(makeSnapshot([workingWalker], baseTime + 5_000), baseTime + 5_000);

      advance(800, 100);

      const movedPx = Math.hypot(marker.position.x - startPos.x, marker.position.y - startPos.y);
      expect(movedPx).toBeGreaterThan(5);
      expect(marker.eventMode).toBe("none");

      // Leaving edit mode re-enables bot selection.
      dynamicRenderer.setEditMode(false);
      expect(marker.eventMode).toBe("static");
      marker.emit("pointertap", makePointerEvent(boundary, marker.position.x, marker.position.y));
      expect(onSelectBot).toHaveBeenCalledWith(
        expect.objectContaining({ id: "bot-walker", name: "Walker" }),
      );
    } finally {
      dynamicRenderer.destroy();
      ticker.destroy();
    }
  });

  it("picks tiles via camera screenToTile, renders green/red ghost with reason, applies click placement and multi-tile path drag across rebuilds", () => {
    const stage = new Container();
    const dynamicRenderer = new DynamicWorldRenderer(stage);

    const controller = createMapEditorController({
      onActiveChange: (active) => {
        dynamicRenderer.setEditMode(active);
      },
      onGhostChange: (ghost) => {
        dynamicRenderer.setEditGhost(ghost);
      },
      onPreviewSpec: (spec) => {
        dynamicRenderer.setTownSpec(spec);
      },
    });

    dynamicRenderer.setEditPointerHandlers({
      onHoverTile: (tile) => controller.hover(tile),
      onClickTile: (tile) => {
        controller.applyAt(tile, "click");
      },
      onDragTile: (tile) => {
        controller.applyAt(tile, "drag");
      },
      shouldDragPaintTile: (tile) => controller.shouldDragPaintTile(tile),
    });

    try {
      dynamicRenderer.resize(1440, 900);
      const baseTime = 1_700_000_000_000;
      dynamicRenderer.render(makeSnapshot(makeSyntheticRoster(8, "idle"), baseTime), baseTime);

      controller.enter(null);
      controller.setTool({ kind: "place-room", roomType: "cafe" });

      const baseProj = fitMapProjection(
        dynamicRenderer,
        DEFAULT_TOWN_MAP.cols,
        DEFAULT_TOWN_MAP.rows,
        1440,
        900,
      );

      // Hover valid tile (1, 17) -> green ghost, no invalid reason tooltip.
      const validScreen = tileToScreen({ x: 1, y: 17 }, baseProj);
      let { root } = stageLayers(stage);
      root.emit("pointermove", makePointerEvent(new EventBoundary(root), validScreen.x, validScreen.y));
      let overlay = getEditOverlayNodes(stage);
      expect(fillColorsOf(overlay.ghostGraphics)).toContain(STATE_COLORS.idle);
      expect(overlay.reasonLayer.visible).toBe(false);

      // Hover invalid overlap tile (1, 11) -> red ghost + friendly reason pill.
      const invalidScreen = tileToScreen({ x: 1, y: 11 }, baseProj);
      root.emit("pointermove", makePointerEvent(new EventBoundary(root), invalidScreen.x, invalidScreen.y));
      overlay = getEditOverlayNodes(stage);
      expect(fillColorsOf(overlay.ghostGraphics)).toContain(STATE_COLORS["feed-stale"]);
      expect(overlay.reasonLayer.visible).toBe(true);
      expect(overlay.reasonText.text).toBe("Overlaps the Café");

      // Click valid tile (1, 17) -> places Café stamp and redraws via setTownSpec while keeping edit mode.
      root.emit("pointerdown", makePointerEvent(new EventBoundary(root), validScreen.x, validScreen.y));
      root.emit("pointerup", makePointerEvent(new EventBoundary(root), validScreen.x, validScreen.y));
      expect(controller.getState().draft?.regions?.some((r) => r.id === "cafe-1-17")).toBe(true);
      expect(
        controller
          .getState()
          .draft?.items.some((item) => item.id.startsWith("cafe-1-17-") && item.kind === "snack-counter"),
      ).toBe(true);
      expect(stageLayers(stage).root).not.toBe(root);
      expect(
        stageLayers(stage).sceneLayer.children.some((c) => c.label === "wall:freeform:north:1,17"),
      ).toBe(true);

      // Switch to Path tool and drag across 3 grass tiles -> survives setTownSpec rebuilds continuously.
      controller.setTool({ kind: "path" });
      const dragTiles: readonly TileCoord[] = [
        { x: 0, y: 17 },
        { x: 0, y: 18 },
        { x: 0, y: 19 },
      ];
      const firstPt = tileToScreen(dragTiles[0] ?? { x: 0, y: 17 }, baseProj);
      root = stageLayers(stage).root;
      root.emit("pointerdown", makePointerEvent(new EventBoundary(root), firstPt.x, firstPt.y));

      for (const nextTile of dragTiles.slice(1)) {
        const pt = tileToScreen(nextTile, baseProj);
        root = stageLayers(stage).root;
        root.emit("pointermove", makePointerEvent(new EventBoundary(root), pt.x, pt.y));
      }
      root = stageLayers(stage).root;
      const lastPt = tileToScreen(dragTiles[2] ?? { x: 0, y: 19 }, baseProj);
      root.emit("pointerup", makePointerEvent(new EventBoundary(root), lastPt.x, lastPt.y));

      const pathKeys = new Set(
        (controller.getState().draft?.floors ?? [])
          .filter((cell) => cell.kind === "path")
          .map(tileKey),
      );
      for (const tile of dragTiles) {
        expect(pathKeys.has(tileKey(tile))).toBe(true);
      }

      // Switch to Door tool, hover/click Café's west edge at (1, 12) -> draws edge ghost and places doorway frame.
      controller.setTool({ kind: "door" });
      dynamicRenderer.setEditPointerHandlers({
        onHoverTile: (tile, edge) => controller.hover(tile, edge ?? null),
        onClickTile: (tile, edge) => {
          controller.applyAt(tile, "click", edge);
        },
        onDragTile: (tile) => {
          controller.applyAt(tile, "drag");
        },
        shouldDragPaintTile: (tile) => controller.shouldDragPaintTile(tile),
      });
      const cafeWestCorners = tileDiamondPoints({ x: 1, y: 12 }, baseProj);
      const cafeWestMid = {
        x: (cafeWestCorners[3].x + cafeWestCorners[0].x) / 2,
        y: (cafeWestCorners[3].y + cafeWestCorners[0].y) / 2,
      };
      const cafeCenter = tileToScreen({ x: 1, y: 12 }, baseProj);
      const cafeWestPoint = {
        x: cafeCenter.x + (cafeWestMid.x - cafeCenter.x) * 0.7,
        y: cafeCenter.y + (cafeWestMid.y - cafeCenter.y) * 0.7,
      };
      root = stageLayers(stage).root;
      root.emit(
        "pointermove",
        makePointerEvent(new EventBoundary(root), cafeWestPoint.x, cafeWestPoint.y),
      );
      expect(controller.getState().ghost).toMatchObject({
        rect: { x: 1, y: 12, width: 1, height: 1 },
        edge: "west",
        valid: true,
      });
      expect(fillColorsOf(getEditOverlayNodes(stage).ghostGraphics)).toContain(STATE_COLORS.idle);

      root.emit(
        "pointerdown",
        makePointerEvent(new EventBoundary(root), cafeWestPoint.x, cafeWestPoint.y),
      );
      root.emit(
        "pointerup",
        makePointerEvent(new EventBoundary(root), cafeWestPoint.x, cafeWestPoint.y),
      );
      expect(
        controller
          .getState()
          .draft?.doors.some((d) => d.x === 1 && d.y === 12 && d.edge === "west"),
      ).toBe(true);
      expect(
        stageLayers(stage).sceneLayer.children.some((c) => c.label === "doorway:freeform:west:1,12"),
      ).toBe(true);

      // Check invalid reason pill clears the right-side edit panel at both 1440x900 and 960x640.
      for (const size of [
        { width: 1440, height: 900 },
        { width: 960, height: 640 },
      ] as const) {
        dynamicRenderer.resize(size.width, size.height);
        dynamicRenderer.setEditGhost({
          rect: { x: 18, y: 11, width: 5, height: 5 },
          valid: false,
          reason: "Keeps a home's yard free (reserved for growing houses)",
        });
        overlay = getEditOverlayNodes(stage);
        expect(overlay.reasonLayer.visible).toBe(true);
        // Right edit panel occupies [width - 296, width - 16]; reason text starts well left of it.
        expect(overlay.reasonText.position.x).toBeGreaterThanOrEqual(12);
        expect(overlay.reasonText.position.x).toBeLessThan(size.width - 296);
      }
    } finally {
      dynamicRenderer.destroy();
    }
  });

  it("clears the edit ghost and places nothing when pointer events target a non-canvas element", () => {
    const stage = new Container();
    const dynamicRenderer = new DynamicWorldRenderer(stage);

    const controller = createMapEditorController({
      onActiveChange: (active) => {
        dynamicRenderer.setEditMode(active);
      },
      onGhostChange: (ghost) => {
        dynamicRenderer.setEditGhost(ghost);
      },
      onPreviewSpec: (spec) => {
        dynamicRenderer.setTownSpec(spec);
      },
    });

    const onHoverTile = vi.fn((tile: TileCoord | null) => {
      controller.hover(tile);
    });
    const onClickTile = vi.fn((tile: TileCoord) => {
      controller.applyAt(tile, "click");
    });
    const onDragTile = vi.fn((tile: TileCoord) => {
      controller.applyAt(tile, "drag");
    });

    dynamicRenderer.setEditPointerHandlers({
      onHoverTile,
      onClickTile,
      onDragTile,
      shouldDragPaintTile: (tile) => controller.shouldDragPaintTile(tile),
    });

    const canvasTarget = { tagName: "CANVAS" } as const;
    const panelDivTarget = { tagName: "DIV" } as const;

    try {
      dynamicRenderer.resize(1440, 900);
      const baseTime = 1_700_000_000_000;
      dynamicRenderer.render(makeSnapshot(makeSyntheticRoster(8, "idle"), baseTime), baseTime);

      controller.enter(null);
      controller.setTool({ kind: "place-room", roomType: "cafe" });

      const baseProj = fitMapProjection(
        dynamicRenderer,
        DEFAULT_TOWN_MAP.cols,
        DEFAULT_TOWN_MAP.rows,
        1440,
        900,
      );
      const validScreen = tileToScreen({ x: 1, y: 17 }, baseProj);
      const { root } = stageLayers(stage);

      // Moving over the canvas shows the valid green ghost.
      root.emit(
        "pointermove",
        makePointerEvent(new EventBoundary(root), validScreen.x, validScreen.y, {
          nativeTarget: canvasTarget,
        }),
      );
      expect(controller.getState().ghost).not.toBeNull();
      expect(fillColorsOf(getEditOverlayNodes(stage).ghostGraphics)).toContain(STATE_COLORS.idle);

      // Moving over a non-canvas overlay (e.g. the edit panel div) clears the ghost.
      onHoverTile.mockClear();
      root.emit(
        "pointermove",
        makePointerEvent(new EventBoundary(root), validScreen.x, validScreen.y, {
          nativeTarget: panelDivTarget,
        }),
      );
      expect(onHoverTile).toHaveBeenCalledWith(null);
      expect(controller.getState().ghost).toBeNull();
      expect(fillColorsOf(getEditOverlayNodes(stage).ghostGraphics)).toEqual([]);

      // Clicking on the non-canvas element places nothing and keeps the ghost cleared.
      const regionCountBefore = controller.getState().draft?.regions?.length ?? 0;
      root.emit(
        "pointerdown",
        makePointerEvent(new EventBoundary(root), validScreen.x, validScreen.y, {
          nativeTarget: panelDivTarget,
        }),
      );
      root.emit(
        "pointerup",
        makePointerEvent(new EventBoundary(root), validScreen.x, validScreen.y, {
          nativeTarget: panelDivTarget,
        }),
      );
      expect(onClickTile).not.toHaveBeenCalled();
      expect(onDragTile).not.toHaveBeenCalled();
      expect(controller.getState().draft?.regions?.length).toBe(regionCountBefore);
      expect(controller.getState().draft?.regions?.some((r) => r.id === "cafe-1-17")).toBe(false);
      expect(controller.getState().ghost).toBeNull();

      // Path drag-paint tool also ignores pointerdown on a non-canvas element.
      controller.setTool({ kind: "path" });
      const grassPt = tileToScreen({ x: 0, y: 17 }, baseProj);
      const pathCountBefore = (controller.getState().draft?.floors ?? []).filter(
        (cell) => cell.kind === "path",
      ).length;
      root.emit(
        "pointerdown",
        makePointerEvent(new EventBoundary(root), grassPt.x, grassPt.y, {
          nativeTarget: panelDivTarget,
        }),
      );
      root.emit(
        "pointerup",
        makePointerEvent(new EventBoundary(root), grassPt.x, grassPt.y, {
          nativeTarget: panelDivTarget,
        }),
      );
      expect(onDragTile).not.toHaveBeenCalled();
      expect(
        (controller.getState().draft?.floors ?? []).filter((cell) => cell.kind === "path").length,
      ).toBe(pathCountBefore);
    } finally {
      dynamicRenderer.destroy();
    }
  });

  it("translates carried stay-put bot tiles on north and west town expands and restores them on cancel", () => {
    const stage = new Container();
    const dynamicRenderer = new DynamicWorldRenderer(stage);
    const controller = createMapEditorController({
      onActiveChange: (active) => {
        dynamicRenderer.setEditMode(active);
      },
      onPreviewSpec: (spec) => {
        dynamicRenderer.setTownSpec(spec);
      },
    });

    const floors: { x: number; y: number; kind: "office-carpet" }[] = [];
    for (let y = 2; y <= 6; y += 1) {
      for (let x = 3; x <= 9; x += 1) {
        floors.push({ x, y, kind: "office-carpet" });
      }
    }
    const initialSpec: FreeformTownSpec = {
      cols: 14,
      rows: 12,
      floors,
      wallEdges: [],
      doors: [{ x: 6, y: 6, edge: "south" }],
      items: [
        {
          id: "desk-anchor",
          kind: "desk",
          origin: { x: 5, y: 3 },
          footprint: { width: 1, height: 1 },
          facing: "west",
        },
      ],
    };

    try {
      dynamicRenderer.resize(1280, 800);
      dynamicRenderer.setTownSpec(initialSpec);

      const baseTime = 1_700_000_000_000;
      const workingBot = makeWorldBot({
        id: "bot-stay",
        name: "Stay Bot",
        state: "working",
      });
      // Poll 1: bot-stay sits at desk-anchor's seat (4, 3).
      dynamicRenderer.render(makeSnapshot([workingBot], baseTime), baseTime);
      const projInitial = fitMapProjection(dynamicRenderer, 14, 12, 1280, 800);
      expect(
        extractBotTilesFromScene(stageLayers(stage).sceneLayer, projInitial).get("bot-stay"),
      ).toEqual({ x: 4, y: 3 });

      // Poll 2: bot-stay turns off (0 beds in town) -> stays put at (4, 3).
      const offBot = makeWorldBot({
        id: "bot-stay",
        name: "Stay Bot",
        state: "off",
      });
      dynamicRenderer.render(makeSnapshot([offBot], baseTime + 5_000), baseTime + 5_000);
      expect(
        extractBotTilesFromScene(stageLayers(stage).sceneLayer, projInitial).get("bot-stay"),
      ).toEqual({ x: 4, y: 3 });

      // Expand north by 4 via editor -> coordinates shift by (0, +4); stay-put bot stays on its true tile (4, 7).
      controller.enter(initialSpec);
      expect(controller.expand("N", 4)).toBe(true);
      const projAfterNorth = fitMapProjection(dynamicRenderer, 14, 16, 1280, 800);
      expect(
        extractBotTilesFromScene(stageLayers(stage).sceneLayer, projAfterNorth).get("bot-stay"),
      ).toEqual({ x: 4, y: 7 });

      // Expand west by 3 via editor -> coordinates shift by (+3, 0); stay-put bot stays on its true tile (7, 7).
      expect(controller.expand("W", 3)).toBe(true);
      const projAfterWest = fitMapProjection(dynamicRenderer, 17, 16, 1280, 800);
      expect(
        extractBotTilesFromScene(stageLayers(stage).sceneLayer, projAfterWest).get("bot-stay"),
      ).toEqual({ x: 7, y: 7 });

      // Cancel restores the original 14x12 spec -> stay-put bot returns to its original true tile (4, 3).
      controller.cancel();
      expect(
        extractBotTilesFromScene(stageLayers(stage).sceneLayer, projInitial).get("bot-stay"),
      ).toEqual({ x: 4, y: 3 });
    } finally {
      dynamicRenderer.destroy();
    }
  });

  it("renders a blank 24x24 organic grass map with zero crashes, applies live floor-look and map-expansion updates, and preserves camera pan/zoom", () => {
    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const selected: (EditableBot | null)[] = [];
    const dynamicRenderer = new DynamicWorldRenderer(stage, ticker, (bot) => {
      selected.push(bot);
    });

    try {
      dynamicRenderer.resize(1440, 900);
      const blankSpec = BLANK_ORGANIC_TOWN_SPEC();
      dynamicRenderer.setTownSpec(blankSpec);

      const baseTime = 1_760_000_000_000;
      const bots: readonly WorldBot[] = [
        makeWorldBot({ id: "bot-work", name: "Ada", state: "working" }),
        makeWorldBot({
          id: "bot-collab-a",
          name: "Bram",
          state: "collaborating",
          peers: [{ kind: "bot", id: "bot-collab-b", name: "Cora" }],
        }),
        makeWorldBot({
          id: "bot-collab-b",
          name: "Cora",
          state: "collaborating",
          peers: [{ kind: "bot", id: "bot-collab-a", name: "Bram" }],
        }),
        makeWorldBot({ id: "bot-wait", name: "Dina", state: "waiting" }),
        makeWorldBot({ id: "bot-idle", name: "Eli", state: "idle" }),
        makeWorldBot({ id: "bot-off", name: "Finn", state: "off" }),
        makeWorldBot({ id: "bot-private", name: "Notebook", state: "idle", rosterOnly: true }),
      ];
      dynamicRenderer.render(makeSnapshot(bots, baseTime), baseTime);

      // Advance ticker across several frames on the blank map with zero crashes.
      advance(500);
      advance(1_000);
      advance(2_000);

      const initialLayers = stageLayers(stage);
      const botMarkers = initialLayers.sceneLayer.children.filter((c) => c.label.startsWith("bot:"));
      expect(botMarkers).toHaveLength(bots.length);

      // Zoom and drag-pan on the blank map, verify getCamera() reports the user's pan/zoom.
      dynamicRenderer.zoomAt(1.8, { x: 720, y: 420 });
      const boundary = new EventBoundary(initialLayers.root);
      initialLayers.root.emit("pointerdown", makePointerEvent(boundary, 520, 420));
      initialLayers.root.emit("pointermove", makePointerEvent(boundary, 610, 360));
      initialLayers.root.emit("pointerup", makePointerEvent(boundary, 610, 360));
      initialLayers.root.emit("pointertap", makePointerEvent(boundary, 610, 360));

      const camBeforeEdit = dynamicRenderer.getCamera();
      expect(camBeforeEdit.zoom).toBeCloseTo(1.8, 6);
      expect(Math.hypot(camBeforeEdit.panX, camBeforeEdit.panY)).toBeGreaterThan(10);

      // Click a bot on the blank map -> fires selection cleanly.
      const workMarker = botMarkers.find((c) => c.label === "bot:bot-work");
      expect(workMarker).toBeDefined();
      if (workMarker !== undefined) {
        workMarker.emit(
          "pointertap",
          makePointerEvent(boundary, workMarker.position.x, workMarker.position.y),
        );
      }
      expect(selected[selected.length - 1]?.id).toBe("bot-work");

      // Visual-only floor-look update triggers a clean rebuild while preserving exact camera pan/zoom.
      const withLook = setFreeformFloorLook(blankSpec, { x: 5, y: 5 }, { color: "#4d7c4f" });
      dynamicRenderer.setTownSpec(withLook);
      const afterLookLayers = stageLayers(stage);
      expect(afterLookLayers.root).not.toBe(initialLayers.root);
      const camAfterLook = dynamicRenderer.getCamera();
      expect(camAfterLook.zoom).toBeCloseTo(camBeforeEdit.zoom, 6);
      expect(camAfterLook.panX).toBeCloseTo(camBeforeEdit.panX, 5);
      expect(camAfterLook.panY).toBeCloseTo(camBeforeEdit.panY, 5);

      // Live bot build + map expansion (24x24 -> 34x34) rebuilds cleanly and preserves camera zoom.
      const builtAndExpanded = expandFreeformTown(
        stampRoom(withLook, "cafe", 4, 4),
        "S",
        10,
      );
      const expandedBoth = expandFreeformTown(builtAndExpanded, "E", 10);
      dynamicRenderer.setTownSpec(expandedBoth);
      const afterExpandLayers = stageLayers(stage);
      expect(afterExpandLayers.root).not.toBe(afterLookLayers.root);
      expect(dynamicRenderer.getCamera().zoom).toBeCloseTo(camBeforeEdit.zoom, 5);
      expect(
        afterExpandLayers.sceneLayer.children.filter((c) => c.label.startsWith("bot:")),
      ).toHaveLength(bots.length);
      advance(1_000);
    } finally {
      dynamicRenderer.destroy();
      ticker.destroy();
    }
  });
});

describe("external-only Post Office parcels in WorldRenderer", () => {
  it("shows waiting external parcels on the counter, grows the pile, walks the recipient to a post-spot, moves the parcel to them, fades it by 3m, and leaves off-recipient parcels on the counter", () => {
    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const renderer = new WorldRenderer(stage, FULL_CATALOG_WORLD_LAYOUT, ticker);
    const pileSpy = vi.mocked(drawPackagePileProp);
    const baseTime = 1_700_000_000_000;

    try {
      const { sceneLayer } = getWorldLayers(stage);
      const baseProjection = renderer.getBaseProjection();
      const parcelLabels = (): string[] =>
        sceneLayer.children.filter((c) => c.label.startsWith("parcel:")).map((c) => c.label);

      // 1. Quiet Post Office: no external packages -> no parcel nodes and pile stays at empty level 0.
      const quietBot = makeWorldBot({ id: "bot-alpha", name: "Alpha", state: "working" });
      const offBot = makeWorldBot({ id: "bot-off", name: "OffBot", state: "off" });
      const privateBot = makeWorldBot({
        id: "bot-private",
        name: "QuietBot",
        state: "idle",
        rosterOnly: true,
      });

      pileSpy.mockClear();
      renderer.render(makeSnapshot([quietBot, offBot, privateBot], baseTime), baseTime);
      expect(parcelLabels()).toEqual([]);
      expect(pileSpy).not.toHaveBeenCalled();

      // 2. External package arrives for Alpha (walks to post-spot) + one for OffBot (stays on counter).
      // Also pass a roster-only package through parseWorldSnapshot to confirm boundary drops it.
      const arrivalTime = baseTime + 5_000;
      const snapshotWithPackages = parseWorldSnapshot({
        generatedAt: arrivalTime,
        feedStale: false,
        error: null,
        bots: [
          { ...quietBot, activity: "post-office", activitySince: arrivalTime },
          offBot,
          privateBot,
        ],
        packages: [
          { id: "ext-alpha", toBotId: "bot-alpha", receivedAt: arrivalTime },
          { id: "ext-off", toBotId: "bot-off", receivedAt: arrivalTime },
          { id: "ext-private", toBotId: "bot-private", receivedAt: arrivalTime },
        ],
      });
      expect(snapshotWithPackages.packages.map((p) => p.id)).toEqual(["ext-alpha", "ext-off"]);

      const viewAtArrival = buildWorldViewModel(
        snapshotWithPackages,
        FULL_CATALOG_WORLD_LAYOUT,
        baseProjection,
        arrivalTime,
        undefined,
        { currentTiles: renderer.getPlacedTiles() },
      );
      expect(viewAtArrival.packagesInFlight).toBe(2);
      expect(viewAtArrival.parcelViews.map((v) => ({ id: v.id, phase: v.phase }))).toEqual([
        { id: "ext-alpha", phase: "counter" },
        { id: "ext-off", phase: "counter" },
      ]);

      pileSpy.mockClear();
      renderer.render(snapshotWithPackages, arrivalTime);
      expect(parcelLabels().sort()).toEqual(["parcel:ext-alpha", "parcel:ext-off"]);
      // 2 waiting parcels -> pile level 2, and unified sceneLayer stays monotonically depth-sorted.
      expect(pileSpy).toHaveBeenCalledWith(expect.anything(), baseProjection, 2);
      const botTilesAtArrival = new Map<string, TileCoord>();
      for (const child of sceneLayer.children) {
        if (child.label.startsWith("bot:")) {
          botTilesAtArrival.set(
            child.label.slice("bot:".length),
            screenToTile(child.position, baseProjection),
          );
        }
      }
      const parcelStateAtArrival = new Map(
        viewAtArrival.parcelViews.map((v) => [
          v.id,
          { tile: v.tile, onCounter: v.phase === "counter" },
        ]),
      );
      expect(
        isSceneDepthSorted(sceneLayer, botTilesAtArrival, parcelStateAtArrival, FULL_CATALOG_TOWN_MAP),
      ).toBe(true);

      const alphaParcelNode = sceneLayer.children.find((c) => c.label === "parcel:ext-alpha");
      const offParcelNode = sceneLayer.children.find((c) => c.label === "parcel:ext-off");
      if (alphaParcelNode === undefined || offParcelNode === undefined) {
        throw new Error("Expected parcel scene nodes");
      }
      const alphaCounterPos = { x: alphaParcelNode.position.x, y: alphaParcelNode.position.y };
      const offCounterPos = { x: offParcelNode.position.x, y: offParcelNode.position.y };

      // 3. Advance 10 s: Alpha walks to their post-spot while both parcels still wait on the counter.
      advance(10_000);
      const alphaMarkerNode = sceneLayer.children.find((c) => c.label === "bot:bot-alpha");
      if (alphaMarkerNode === undefined) {
        throw new Error("Expected Alpha marker node");
      }
      const alphaSpot = screenToTile(alphaMarkerNode.position, baseProjection);
      expect(FULL_CATALOG_WORLD_LAYOUT.postOfficeSlots).toContainEqual({
        x: Math.round(alphaSpot.x),
        y: Math.round(alphaSpot.y),
      });
      expect(alphaParcelNode.position.x).toBeCloseTo(alphaCounterPos.x, 4);
      expect(alphaParcelNode.position.y).toBeCloseTo(alphaCounterPos.y, 4);

      // 4. Advance +7.5 s (age = 17.5 s): Alpha's parcel is travelling off the counter; OffBot's stays put.
      advance(7_500);
      expect(
        Math.hypot(
          alphaParcelNode.position.x - alphaCounterPos.x,
          alphaParcelNode.position.y - alphaCounterPos.y,
        ),
      ).toBeGreaterThan(2);
      expect(offParcelNode.position.x).toBeCloseTo(offCounterPos.x, 4);
      expect(offParcelNode.position.y).toBeCloseTo(offCounterPos.y, 4);

      // 5. Advance +5 s (age = 22.5 s): Alpha's parcel is delivered -> only 1 waiting parcel remains (pile level 1).
      pileSpy.mockClear();
      advance(5_000);
      expect(pileSpy).toHaveBeenCalledWith(expect.anything(), baseProjection, 1);
      expect(offParcelNode.position.x).toBeCloseTo(offCounterPos.x, 4);
      expect(offParcelNode.position.y).toBeCloseTo(offCounterPos.y, 4);

      // 6. Advance to fade window (age = 177.5 s): both parcels fade to ~0.5 alpha.
      advance(155_000);
      expect(alphaParcelNode.alpha).toBeCloseTo(0.5, 2);
      expect(offParcelNode.alpha).toBeCloseTo(0.5, 2);

      // 7. Advance past 3-minute window (age = 180.5 s): both parcels disappear and pile returns to level 0.
      pileSpy.mockClear();
      advance(3_000);
      expect(parcelLabels()).toEqual([]);
      expect(pileSpy).toHaveBeenCalledWith(expect.anything(), baseProjection, 0);
    } finally {
      renderer.destroy();
      ticker.destroy();
    }
  });

  it("skips computeParcelViews on idle/counter ticks and reuses cached routes across travel ticks", () => {
    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const renderer = new WorldRenderer(stage, FULL_CATALOG_WORLD_LAYOUT, ticker);
    const computeSpy = vi.mocked(computeParcelViews);
    const routeSpy = vi.mocked(findTileRoute);
    const pileSpy = vi.mocked(drawPackagePileProp);
    const baseTime = 1_700_000_000_000;

    try {
      const { sceneLayer } = getWorldLayers(stage);
      const baseProjection = renderer.getBaseProjection();
      const recipient = makeWorldBot({
        id: "bot-recipient",
        name: "Recipient",
        state: "working",
        activity: "post-office",
        activitySince: baseTime - 5_000,
      });

      // 1. Idle frames with no packages: computeParcelViews is never called across ticks.
      renderer.render(makeSnapshot([recipient], baseTime), baseTime);
      computeSpy.mockClear();
      pileSpy.mockClear();
      advance(5_000, 100);
      expect(computeSpy).not.toHaveBeenCalled();
      expect(pileSpy).not.toHaveBeenCalled();
      expect(sceneLayer.children.filter((c) => c.label.startsWith("parcel:"))).toEqual([]);

      // 2. Resting counter parcel (age = 5 s): computeParcelViews is not called across ticks before the 15 s boundary.
      const receivedAt = baseTime - 5_000;
      const pkgSnapshot: WorldSnapshot = {
        ...makeSnapshot([recipient], baseTime),
        packages: [{ id: "pkg-idle-gate", toBotId: "bot-recipient", receivedAt }],
      };
      renderer.render(pkgSnapshot, baseTime);
      const parcelNode = sceneLayer.children.find((c) => c.label === "parcel:pkg-idle-gate");
      if (parcelNode === undefined) {
        throw new Error("Expected counter parcel node");
      }
      const counterPos = { x: parcelNode.position.x, y: parcelNode.position.y };

      computeSpy.mockClear();
      pileSpy.mockClear();
      advance(9_900, 100); // age reaches 14.9 s (< 15 s)
      expect(computeSpy).not.toHaveBeenCalled();
      expect(pileSpy).not.toHaveBeenCalled();
      expect(parcelNode.position.x).toBe(counterPos.x);
      expect(parcelNode.position.y).toBe(counterPos.y);

      // 3. Crossing the 15 s boundary wakes advanceParcels once, primes the route cache,
      // and subsequent travel ticks advance smoothly without re-running BFS (findTileRoute).
      routeSpy.mockClear();
      advance(100, 100); // age reaches exact 15.0 s
      expect(computeSpy).toHaveBeenCalledTimes(1);
      expect(routeSpy).toHaveBeenCalled();

      routeSpy.mockClear();
      computeSpy.mockClear();
      const startTravelPos = { x: parcelNode.position.x, y: parcelNode.position.y };
      for (let step = 0; step < 20; step += 1) {
        advance(100, 100); // age 15.0 s -> 17.0 s (within 15–20 s travel window)
      }
      expect(computeSpy).toHaveBeenCalledTimes(20);
      expect(routeSpy).not.toHaveBeenCalled();
      const movedPx = Math.hypot(
        parcelNode.position.x - startTravelPos.x,
        parcelNode.position.y - startTravelPos.y,
      );
      expect(movedPx).toBeGreaterThan(2);
      const renderedTile = screenToTile(parcelNode.position, baseProjection);
      const reprojected = tileToScreen(renderedTile, baseProjection);
      expect(parcelNode.position.x).toBeCloseTo(reprojected.x, 5);
      expect(parcelNode.position.y).toBeCloseTo(reprojected.y, 5);

      // After travel completes (age > 20 s, well before 175 s fade), resting delivered ticks skip recompute again.
      advance(3_500, 100); // age reaches 20.5 s -> delivered
      computeSpy.mockClear();
      pileSpy.mockClear();
      advance(5_000, 100); // age reaches 25.5 s (< 175 s)
      expect(computeSpy).not.toHaveBeenCalled();
      expect(pileSpy).not.toHaveBeenCalled();

      // After expiry (> 180 s), idle ticks again skip recompute.
      advance(155_000, 100); // age reaches 180.5 s -> expired
      expect(sceneLayer.children.filter((c) => c.label.startsWith("parcel:"))).toEqual([]);
      computeSpy.mockClear();
      advance(2_000, 100);
      expect(computeSpy).not.toHaveBeenCalled();
    } finally {
      renderer.destroy();
      ticker.destroy();
    }
  });
});

describe("usage vault rendering and hover tooltip", () => {
  it("parses usage in parseWorldSnapshot, strips extra fields, and rejects invalid usage shapes", () => {
    const base = {
      generatedAt: 1_760_000_000_000,
      feedStale: false,
      error: null,
      bots: [],
      packages: [],
    };

    expect(parseWorldSnapshot(base).usage).toBeNull();
    expect(parseWorldSnapshot({ ...base, usage: null }).usage).toBeNull();

    const parsed = parseWorldSnapshot({
      ...base,
      usage: {
        percentUsed: 0.35,
        nextResetMs: 1_760_500_000_000,
        onDemand: { usedCents: 120, limitCents: 5000, plan: "STRIPPED" },
        planLabel: "STRIPPED",
        wouldRefuseSend: true,
        readAtMs: 1234,
        expiresAtMs: 5678,
      },
    });
    expect(parsed.usage).toEqual({
      percentUsed: 0.35,
      nextResetMs: 1_760_500_000_000,
    });
    expect(JSON.stringify(parsed.usage)).not.toContain("STRIPPED");
    expect(JSON.stringify(parsed.usage)).not.toContain("usedCents");
    expect(JSON.stringify(parsed.usage)).not.toContain("onDemand");

    expect(() => parseWorldSnapshot({ ...base, usage: "bad" })).toThrow(/usage/i);
    expect(() =>
      parseWorldSnapshot({ ...base, usage: { percentUsed: -0.5, nextResetMs: null } }),
    ).toThrow(/percentUsed/i);
    expect(() =>
      parseWorldSnapshot({
        ...base,
        usage: { percentUsed: 0.5, nextResetMs: "soon" },
      }),
    ).toThrow(/nextResetMs/i);
  });

  it("updates usage vault coins on usage changes and reset, and shows percent and reset time only on hover", () => {
    const stage = new Container();
    const spec = placeRoom(expandTown(DEFAULT_TOWN_SPEC(), "E", 8), "usage-vault", 24, 1);
    const map = compileTownSpec(spec);
    const layout = createWorldLayoutFromTownMap(map);
    const renderer = new WorldRenderer(stage, layout);
    renderer.resize(1280, 720);

    const drawVaultSpy = vi.mocked(drawUsageVaultProp);
    drawVaultSpy.mockClear();

    try {
      const root = stage.children[0];
      if (!(root instanceof Container)) {
        throw new Error("Expected world-root Container");
      }
      const sceneLayer = root.children.find((c) => c.label === "scene-layer");
      const tooltipLayer = root.children.find((c) => c.label === "usage-tooltip");
      if (!(sceneLayer instanceof Container) || !(tooltipLayer instanceof Container)) {
        throw new Error("Expected scene-layer and usage-tooltip Containers");
      }
      const vaultGraphics = sceneLayer.children.find(
        (c) => c.label === "prop:usage-vault-24-1-vault",
      );
      if (!(vaultGraphics instanceof Graphics)) {
        throw new Error("Expected usage-vault Graphics node");
      }
      const percentText = tooltipLayer.children.find((c) => c.label === "usage-tooltip-percent");
      const resetText = tooltipLayer.children.find((c) => c.label === "usage-tooltip-reset");
      if (!(percentText instanceof Text) || !(resetText instanceof Text)) {
        throw new Error("Expected usage tooltip Text nodes");
      }

      const now = 1_760_000_000_000;
      const resetAt = now + 3 * 60 * 60 * 1000;
      const goldColor = 0xfbbf24;
      const warningColor = STATE_COLORS["feed-stale"];
      const unknownColor = STATE_COLORS.off;
      const countGold = (): number =>
        fillColorsOf(vaultGraphics).filter((color) => color === goldColor).length;

      // 1. Unknown usage before first known reading.
      expect(tooltipLayer.visible).toBe(false);
      expect(countGold()).toBe(0);
      expect(fillColorsOf(vaultGraphics)).toContain(unknownColor);

      // 2. Low usage -> rich coin pile, no warning.
      renderer.render(
        {
          generatedAt: now,
          feedStale: false,
          error: null,
          bots: [],
          packages: [],
          usage: {
            percentUsed: 0.15,
            nextResetMs: resetAt,
          },
        },
        now,
      );
      const lowUsageGold = countGold();
      expect(lowUsageGold).toBeGreaterThan(20);
      expect(fillColorsOf(vaultGraphics)).not.toContain(warningColor);

      // Hover over a tile inside the usage-vault plaza shows percent and reset time only.
      const vaultScreen = worldToScreen(
        tileToScreen({ x: 25, y: 2 }, renderer.getBaseProjection()),
        renderer.getCamera(),
      );
      const moveEvent = new FederatedPointerEvent(new EventBoundary(stage));
      moveEvent.global.set(vaultScreen.x, vaultScreen.y);
      root.emit("pointermove", moveEvent);

      expect(tooltipLayer.visible).toBe(true);
      expect(percentText.text).toBe("Weekly usage: 15%");
      expect(resetText.text).toContain("in 3h");
      expect(`${percentText.text} ${resetText.text}`).not.toContain("250");
      expect(`${percentText.text} ${resetText.text}`).not.toContain("5000");

      // 3. Near-empty usage (>= 0.9) shrinks coins and shows warning.
      renderer.render(
        {
          generatedAt: now + 1000,
          feedStale: false,
          error: null,
          bots: [],
          packages: [],
          usage: {
            percentUsed: 0.92,
            nextResetMs: resetAt,
          },
        },
        now + 1000,
      );
      const nearEmptyGold = countGold();
      expect(nearEmptyGold).toBeLessThan(lowUsageGold);
      expect(fillColorsOf(vaultGraphics)).toContain(warningColor);
      expect(percentText.text).toBe("Weekly usage: 92%");

      // 4. Crossing resetAt via refreshClock refills coins and clears near-empty warning.
      renderer.refreshClock(resetAt);
      expect(countGold()).toBeGreaterThan(lowUsageGold);
      expect(fillColorsOf(vaultGraphics)).not.toContain(warningColor);
      expect(percentText.text).toBe("Weekly usage: 0%");
      expect(resetText.text).toBe("Resets now");

      // 5. Stale/missing usage (null) transitions cleanly back to unknown without crashing.
      renderer.render(
        {
          generatedAt: resetAt + 1000,
          feedStale: false,
          error: null,
          bots: [],
          packages: [],
          usage: null,
        },
        resetAt + 1000,
      );
      expect(countGold()).toBe(0);
      expect(fillColorsOf(vaultGraphics)).toContain(unknownColor);
      expect(fillColorsOf(vaultGraphics)).not.toContain(warningColor);
      expect(percentText.text).toBe("Weekly usage: unknown");
      expect(resetText.text).toBe("Reset: unknown");

      // 6. Pointer leave hides the tooltip.
      root.emit("pointerleave", moveEvent);
      expect(tooltipLayer.visible).toBe(false);

      // Re-hover then enter edit mode also hides the tooltip.
      root.emit("pointermove", moveEvent);
      expect(tooltipLayer.visible).toBe(true);
      renderer.setEditMode(true);
      expect(tooltipLayer.visible).toBe(false);
      expect(drawVaultSpy).toHaveBeenCalled();
    } finally {
      renderer.destroy();
    }
  });
});

describe("hover-only building signs", () => {
  function readSingleSign(signLayer: Container): {
    readonly node: Container;
    readonly id: string;
    readonly title: string;
    readonly subtitle: string | null;
  } {
    expect(signLayer.children).toHaveLength(1);
    const node = signLayer.children[0];
    if (!(node instanceof Container)) {
      throw new Error("Expected sign Container in sign-layer");
    }
    const titleNode = node.children.find(
      (child): child is Text => child instanceof Text && child.label === "sign-title",
    );
    if (titleNode === undefined) {
      throw new Error("Expected sign-title Text node");
    }
    const subtitleNode = node.children.find(
      (child): child is Text => child instanceof Text && child.label === "sign-subtitle",
    );
    return {
      node,
      id: node.label,
      title: titleNode.text,
      subtitle: subtitleNode?.text ?? null,
    };
  }

  function emitHoverTile(
    root: Container,
    renderer: WorldRenderer,
    tile: TileCoord,
    options?: { readonly nativeTarget?: { readonly tagName: string } | null },
  ): void {
    const screen = worldToScreen(
      tileToScreen(tile, renderer.getBaseProjection()),
      renderer.getCamera(),
    );
    const boundary = new EventBoundary(root);
    root.emit("pointermove", makePointerEvent(boundary, screen.x, screen.y, options));
  }

  it("hides all room, landmark, and home signs at rest, shows only the hovered region's sign (including home owners), swaps across regions, and hides on empty ground, non-canvas targets, drag-pan, or pointer-leave", () => {
    const baseSpec = expandTown(DEFAULT_TOWN_SPEC(), "E", 10);
    const withHome2 = placeRoom(baseSpec, "home", 1, 16);
    const withLandmark = placeRoom(withHome2, "clock-tower", 24, 1);
    const withOwner = assignHomeBot(withLandmark, "home-1", "bot-alpha");
    const map = compileTownSpec(withOwner);
    const layout = createWorldLayoutFromTownMap(map);

    const stage = new Container();
    const renderer = new WorldRenderer(stage, layout);

    try {
      renderer.resize(1440, 900);
      const now = 1_760_000_000_000;
      const snapshot = makeSnapshot(
        [
          makeWorldBot({ id: "bot-alpha", name: "Alpha", state: "off" }),
          makeWorldBot({ id: "bot-beta", name: "Beta", state: "working" }),
        ],
        now,
      );
      renderer.render(snapshot, now);

      const { root, signLayer } = getWorldLayers(stage);
      const boundary = new EventBoundary(root);

      // 1. At rest nothing is hovered: zero signs drawn, including home owner subtitles.
      expect(signLayer.children).toHaveLength(0);

      const regions = townMapRegions(map);
      const office = regions.find((r) => r.id === "office-desks");
      const homeAssigned = regions.find((r) => r.id === "home-1");
      const homeUnassigned = regions.find((r) => r.id === "home-1-16");
      const clockTower = regions.find((r) => r.id === "clock-tower-24-1");
      if (
        office === undefined ||
        homeAssigned === undefined ||
        homeUnassigned === undefined ||
        clockTower === undefined
      ) {
        throw new Error("Expected office, homes, and clock-tower regions");
      }

      // 2. Hovering an office tile shows only the Office sign at its expected buildZoneLabels position.
      const expectedLabels = buildZoneLabels(
        layout,
        applyCameraToProjection(renderer.getBaseProjection(), renderer.getCamera()),
        { width: 1440, height: 900 },
        new Map([
          ["home-1", { text: "Alpha", assigned: true }],
          ["home-1-16", { text: "Unassigned", assigned: false }],
        ]),
      );
      const expectedOfficeLabel = expectedLabels.find((l) => l.id === office.id);
      if (expectedOfficeLabel === undefined) {
        throw new Error("Expected Office ZoneLabelModel");
      }

      emitHoverTile(root, renderer, { x: office.rect.x, y: office.rect.y });
      const firstOfficeSign = readSingleSign(signLayer);
      expect(firstOfficeSign.id).toBe(`sign:${office.id}`);
      expect(firstOfficeSign.title).toBe("Office");
      expect(firstOfficeSign.subtitle).toBeNull();
      expect(firstOfficeSign.node.position.x).toBeCloseTo(expectedOfficeLabel.rect.x, 4);
      expect(firstOfficeSign.node.position.y).toBeCloseTo(expectedOfficeLabel.rect.y, 4);

      // Moving to another tile in the same region keeps the same sign Container without rebuilding.
      emitHoverTile(root, renderer, { x: office.rect.x + 1, y: office.rect.y + 1 });
      expect(readSingleSign(signLayer).node).toBe(firstOfficeSign.node);

      // Zooming and panning while hovered repositions the sign in place without rebuilding.
      renderer.zoomAt(1.5, { x: 720, y: 450 });
      expect(readSingleSign(signLayer).node).toBe(firstOfficeSign.node);
      const xBeforePan = firstOfficeSign.node.position.x;
      const yBeforePan = firstOfficeSign.node.position.y;
      renderer.panBy(-40, 25);
      expect(readSingleSign(signLayer).node).toBe(firstOfficeSign.node);
      expect(firstOfficeSign.node.position.x).not.toBeCloseTo(xBeforePan, 1);
      expect(firstOfficeSign.node.position.y).not.toBeCloseTo(yBeforePan, 1);
      renderer.resetCamera();

      // Moving to assigned home swaps to Home 1 with owner subtitle "Alpha".
      emitHoverTile(root, renderer, { x: homeAssigned.rect.x, y: homeAssigned.rect.y });
      const assignedSign = readSingleSign(signLayer);
      expect(assignedSign.id).toBe("sign:home-1");
      expect(assignedSign.title).toBe("Home 1");
      expect(assignedSign.subtitle).toBe("Alpha");

      // Moving to unassigned home swaps to Home 2 with subtitle "Unassigned".
      emitHoverTile(root, renderer, { x: homeUnassigned.rect.x, y: homeUnassigned.rect.y });
      const unassignedSign = readSingleSign(signLayer);
      expect(unassignedSign.id).toBe("sign:home-1-16");
      expect(unassignedSign.subtitle).toBe("Unassigned");

      // Moving to a landmark (Clock Tower) swaps to only that landmark's sign.
      emitHoverTile(root, renderer, { x: clockTower.rect.x, y: clockTower.rect.y });
      const landmarkSign = readSingleSign(signLayer);
      expect(landmarkSign.id).toBe("sign:clock-tower-24-1");
      expect(landmarkSign.title).toBe("Clock Tower");
      expect(landmarkSign.subtitle).toBeNull();

      // Moving off any labeled region onto empty grass/border tile hides the sign.
      emitHoverTile(root, renderer, { x: 0, y: 0 });
      expect(signLayer.children).toHaveLength(0);

      // Re-hovering then emitting pointerleave hides the sign.
      emitHoverTile(root, renderer, { x: office.rect.x, y: office.rect.y });
      expect(signLayer.children).toHaveLength(1);
      root.emit("pointerleave", makePointerEvent(boundary, 0, 0));
      expect(signLayer.children).toHaveLength(0);

      // Non-canvas pointer target (DOM panel over canvas) hides the sign.
      emitHoverTile(root, renderer, { x: office.rect.x, y: office.rect.y });
      expect(signLayer.children).toHaveLength(1);
      emitHoverTile(root, renderer, { x: office.rect.x, y: office.rect.y }, {
        nativeTarget: { tagName: "DIV" },
      });
      expect(signLayer.children).toHaveLength(0);

      // Starting a ground drag-pan hides the hovered sign.
      emitHoverTile(root, renderer, { x: office.rect.x, y: office.rect.y });
      expect(signLayer.children).toHaveLength(1);
      root.emit("pointerdown", makePointerEvent(boundary, 400, 400));
      root.emit("pointermove", makePointerEvent(boundary, 440, 420));
      expect(signLayer.children).toHaveLength(0);
      root.emit("pointerup", makePointerEvent(boundary, 440, 420));
    } finally {
      renderer.destroy();
    }
  });

  it("hides any hovered sign when entering edit mode and shows no signs while editing", () => {
    const stage = new Container();
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT);

    try {
      renderer.resize(1440, 900);
      const { root, signLayer } = getWorldLayers(stage);
      const office = townMapRegions(DEFAULT_TOWN_MAP).find((r) => r.id === "office-desks");
      const park = townMapRegions(DEFAULT_TOWN_MAP).find((r) => r.id === "park");
      if (office === undefined || park === undefined) {
        throw new Error("Expected default office and park regions");
      }

      emitHoverTile(root, renderer, { x: office.rect.x, y: office.rect.y });
      expect(readSingleSign(signLayer).id).toBe("sign:office-desks");

      // Entering edit mode hides the sign immediately.
      renderer.setEditMode(true);
      expect(signLayer.children).toHaveLength(0);

      // Moving the pointer over any labeled region while editing shows no sign.
      emitHoverTile(root, renderer, { x: office.rect.x, y: office.rect.y });
      expect(signLayer.children).toHaveLength(0);
      emitHoverTile(root, renderer, { x: park.rect.x, y: park.rect.y });
      expect(signLayer.children).toHaveLength(0);

      // Exiting edit mode stays empty until a region is hovered again.
      renderer.setEditMode(false);
      expect(signLayer.children).toHaveLength(0);
      emitHoverTile(root, renderer, { x: park.rect.x, y: park.rect.y });
      expect(readSingleSign(signLayer).id).toBe("sign:park");
    } finally {
      renderer.destroy();
    }
  });

  it("keeps bot name label layout unchanged by still reserving all sign rects when no sign is drawn", () => {
    const layoutSpy = vi.mocked(layoutMarkerLabels);
    layoutSpy.mockClear();

    const stage = new Container();
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT);

    try {
      renderer.resize(1440, 900);
      const now = 1_760_000_000_000;
      const snapshot = makeSnapshot(
        [
          makeWorldBot({ id: "bot-1", name: "Alpha", state: "working" }),
          makeWorldBot({ id: "bot-2", name: "Beta", state: "idle" }),
          makeWorldBot({ id: "bot-3", name: "Gamma", state: "off" }),
        ],
        now,
      );
      renderer.render(snapshot, now);

      const { root, signLayer, labelLayer } = getWorldLayers(stage);
      expect(signLayer.children).toHaveLength(0);

      // layoutMarkerLabels received the full reserved zone label set (all 4 default regions).
      expect(layoutSpy).toHaveBeenCalledTimes(1);
      const passedZoneLabels = layoutSpy.mock.calls[0]?.[1];
      expect(passedZoneLabels).toBeDefined();
      expect(passedZoneLabels?.map((z) => z.id).sort()).toEqual([
        "cafe",
        "home-1",
        "office-desks",
        "park",
      ]);

      const snapshotLabelPositions = () =>
        labelLayer.children
          .filter((child): child is Text => child instanceof Text && child.visible)
          .map((node) => ({ text: node.text, x: node.position.x, y: node.position.y }));
      const positionsBeforeHover = snapshotLabelPositions();

      // Hovering a building shows its sign without shifting any bot name label.
      const office = townMapRegions(DEFAULT_TOWN_MAP).find((r) => r.id === "office-desks");
      if (office === undefined) {
        throw new Error("Expected office region");
      }
      emitHoverTile(root, renderer, { x: office.rect.x, y: office.rect.y });
      expect(readSingleSign(signLayer).id).toBe("sign:office-desks");
      expect(snapshotLabelPositions()).toEqual(positionsBeforeHover);
    } finally {
      renderer.destroy();
    }
  });

  it("shows both the Usage Vault usage tooltip and its building sign on hover, and hides both on leave or edit mode", () => {
    const spec = placeRoom(expandTown(DEFAULT_TOWN_SPEC(), "E", 8), "usage-vault", 24, 1);
    const map = compileTownSpec(spec);
    const layout = createWorldLayoutFromTownMap(map);
    const stage = new Container();
    const renderer = new WorldRenderer(stage, layout);

    try {
      renderer.resize(1280, 720);
      const now = 1_760_000_000_000;
      renderer.render(
        {
          generatedAt: now,
          feedStale: false,
          error: null,
          bots: [],
          packages: [],
          usage: {
            percentUsed: 0.4,
            nextResetMs: now + 2 * 60 * 60 * 1000,
          },
        },
        now,
      );

      const { root, signLayer } = getWorldLayers(stage);
      const tooltipLayer = root.children.find((c) => c.label === "usage-tooltip");
      if (!(tooltipLayer instanceof Container)) {
        throw new Error("Expected usage-tooltip Container");
      }

      // Neither sign nor usage tooltip visible at rest.
      expect(signLayer.children).toHaveLength(0);
      expect(tooltipLayer.visible).toBe(false);

      // Hovering the Usage Vault tile shows both its tooltip and its sign.
      emitHoverTile(root, renderer, { x: 25, y: 2 });
      expect(tooltipLayer.visible).toBe(true);
      const vaultSign = readSingleSign(signLayer);
      expect(vaultSign.id).toBe("sign:usage-vault-24-1");
      expect(vaultSign.title).toBe("Usage Vault");

      // Pointer leave hides both.
      root.emit("pointerleave", makePointerEvent(new EventBoundary(root), 0, 0));
      expect(tooltipLayer.visible).toBe(false);
      expect(signLayer.children).toHaveLength(0);

      // Re-hover then enter edit mode hides both.
      emitHoverTile(root, renderer, { x: 25, y: 2 });
      expect(tooltipLayer.visible).toBe(true);
      expect(signLayer.children).toHaveLength(1);
      renderer.setEditMode(true);
      expect(tooltipLayer.visible).toBe(false);
      expect(signLayer.children).toHaveLength(0);
    } finally {
      renderer.destroy();
    }
  });
});

describe("footer legend and map viewport", () => {
  function inspectHudNodes(stage: Container): {
    readonly root: Container;
    readonly hudLayer: Container;
    readonly hudPanel: Graphics;
    readonly hudTitle: Text;
    readonly hudUpdatedText: Text;
    readonly hudLegendRowsLayer: Container;
    readonly hudBannerLayer: Container;
  } {
    const { root, hudLayer } = getWorldLayers(stage);
    const hudPanel = hudLayer.children[0];
    const hudTitle = hudLayer.children[1];
    const hudUpdatedText = hudLayer.children[2];
    const hudLegendRowsLayer = hudLayer.children[3];
    const hudBannerLayer = hudLayer.children[4];
    if (
      !(hudPanel instanceof Graphics) ||
      !(hudTitle instanceof Text) ||
      !(hudUpdatedText instanceof Text) ||
      !(hudLegendRowsLayer instanceof Container) ||
      !(hudBannerLayer instanceof Container)
    ) {
      throw new Error("Expected footer HUD children [Graphics, Text, Text, Container, Container]");
    }
    return {
      root,
      hudLayer,
      hudPanel,
      hudTitle,
      hudUpdatedText,
      hudLegendRowsLayer,
      hudBannerLayer,
    };
  }

  it("renders a full-width bottom footer bar with single-row wide layout, wrapped narrow layout, right-end Edit map reserve, and banners above legend", () => {
    const stage = new Container();
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT);
    const reportedHeights: number[] = [];
    renderer.setOnFooterHeightChange((height) => {
      reportedHeights.push(height);
    });

    try {
      const baseTime = 1_700_000_000_000;
      const bots: readonly WorldBot[] = [
        makeWorldBot({ id: "bot-w", name: "Worker", state: "working" }),
        ...makeCollaboratingPair(),
        makeWorldBot({ id: "bot-wait", name: "Waiter", state: "waiting" }),
        makeWorldBot({ id: "bot-idle", name: "Idler", state: "idle" }),
        makeWorldBot({ id: "bot-off", name: "Sleeper", state: "off" }),
      ];

      // 1. Wide (1440x900) and medium (1024x640): full-width bottom bar, 1 legend row, top-left box gone.
      for (const size of [
        { width: 1440, height: 900 },
        { width: 1024, height: 640 },
      ] as const) {
        renderer.resize(size.width, size.height);
        renderer.render(makeSnapshot(bots, baseTime), baseTime + 4_000);

        const { root, hudPanel, hudTitle, hudUpdatedText, hudLegendRowsLayer } =
          inspectHudNodes(stage);
        const footerHeight = renderer.getFooterHeight();
        const footerTop = size.height - footerHeight;
        const panelBounds = hudPanel.getLocalBounds();

        expect(footerHeight).toBeGreaterThan(0);
        expect(panelBounds.minX).toBe(0);
        expect(panelBounds.maxX).toBe(size.width);
        expect(panelBounds.minY).toBe(footerTop);
        expect(panelBounds.maxY).toBe(size.height);

        // Top-left HUD box is gone: title, updated line, and all legend entries sit inside the bottom footer.
        expect(hudTitle.text).toBe("BOT WORLD");
        expect(hudTitle.position.y).toBeGreaterThanOrEqual(footerTop);
        expect(hudTitle.position.y).toBeLessThan(size.height);
        expect(hudUpdatedText.text).toBe("updated 4s ago");
        expect(hudUpdatedText.position.y).toBeGreaterThanOrEqual(footerTop);
        expect(hudUpdatedText.position.y).toBeLessThan(size.height);

        expect(hudLegendRowsLayer.children).toHaveLength(LEGEND_ORDER.length);
        const rowYs = new Set<number>();
        const editButtonReserveLeft = size.width - 116;
        for (let i = 0; i < LEGEND_ORDER.length; i += 1) {
          const rowContainer = hudLegendRowsLayer.children[i];
          const row = inspectLegendRow(rowContainer);
          const key = LEGEND_ORDER[i];
          if (!(rowContainer instanceof Container) || key === undefined) {
            throw new Error("Expected legend entry");
          }
          expect(row.labelText.text).toContain(STATE_LABELS[key]);
          expect(rowContainer.position.y).toBeGreaterThanOrEqual(footerTop);
          expect(rowContainer.position.y).toBeLessThan(size.height);
          const rightEdge =
            rowContainer.position.x +
            row.labelText.position.x +
            estimateTextWidth(row.labelText.text, 12);
          expect(rightEdge).toBeLessThanOrEqual(editButtonReserveLeft);
          rowYs.add(rowContainer.position.y);
        }
        // Fits on a single row at 1440 and 1024 px widths.
        expect(rowYs.size).toBe(1);

        // Hit area covers the map viewport strictly above the footer.
        expect(root.hitArea).toBeInstanceOf(Rectangle);
        if (root.hitArea instanceof Rectangle) {
          expect(root.hitArea.x).toBe(0);
          expect(root.hitArea.y).toBe(0);
          expect(root.hitArea.width).toBe(size.width);
          expect(root.hitArea.height).toBe(size.height - footerHeight);
        }

        // All four fitted map corners stay strictly above the footer.
        const proj = renderer.getBaseProjection();
        for (const corner of [
          { x: 0, y: 0 },
          { x: DEFAULT_WORLD_LAYOUT.cols - 1, y: 0 },
          { x: 0, y: DEFAULT_WORLD_LAYOUT.rows - 1 },
          { x: DEFAULT_WORLD_LAYOUT.cols - 1, y: DEFAULT_WORLD_LAYOUT.rows - 1 },
        ] as const) {
          for (const pt of tileDiamondPoints(corner, proj)) {
            expect(pt.y).toBeGreaterThanOrEqual(0);
            expect(pt.y).toBeLessThanOrEqual(footerTop);
          }
        }
      }

      // 2. Narrow window (390x700): legend wraps to multiple rows, footer grows, map viewport shrinks,
      //    and nothing sits under the right-end Edit map button.
      const wideFooterHeight = renderer.getFooterHeight();
      reportedHeights.length = 0;
      renderer.resize(390, 700);
      const narrowFooterHeight = renderer.getFooterHeight();
      expect(narrowFooterHeight).toBeGreaterThan(wideFooterHeight);
      expect(reportedHeights).toContain(narrowFooterHeight);

      const narrow = inspectHudNodes(stage);
      const narrowFooterTop = 700 - narrowFooterHeight;
      const narrowEditReserveLeft = 390 - 116;
      expect(narrow.hudPanel.getLocalBounds().width).toBe(390);
      expect(narrow.hudPanel.getLocalBounds().minY).toBe(narrowFooterTop);
      expect(narrow.hudPanel.getLocalBounds().maxY).toBe(700);

      const narrowRowYs = new Set<number>();
      for (const child of narrow.hudLegendRowsLayer.children) {
        const row = inspectLegendRow(child);
        if (!(child instanceof Container)) {
          throw new Error("Expected Container");
        }
        narrowRowYs.add(child.position.y);
        expect(child.position.y).toBeGreaterThanOrEqual(narrowFooterTop);
        expect(child.position.y).toBeLessThan(700);
        const rightEdge =
          child.position.x +
          row.labelText.position.x +
          estimateTextWidth(row.labelText.text, 12);
        expect(rightEdge).toBeLessThanOrEqual(narrowEditReserveLeft);
      }
      expect(narrowRowYs.size).toBeGreaterThan(1);
      expect(
        narrow.hudTitle.position.x + estimateTextWidth(narrow.hudTitle.text, 11, 1.2),
      ).toBeLessThanOrEqual(narrowEditReserveLeft);
      expect(narrow.root.hitArea).toBeInstanceOf(Rectangle);
      if (narrow.root.hitArea instanceof Rectangle) {
        expect(narrow.root.hitArea.width).toBe(390);
        expect(narrow.root.hitArea.height).toBe(700 - narrowFooterHeight);
      }
      // Whole-map min zoom at 390x700 keeps every corner strictly above the wrapped footer.
      renderer.zoomAt(0.05, { x: 195, y: 200 });
      const narrowFitProj = applyCameraToProjection(
        renderer.getBaseProjection(),
        renderer.getCamera(),
      );
      for (const corner of [
        { x: 0, y: 0 },
        { x: DEFAULT_WORLD_LAYOUT.cols - 1, y: 0 },
        { x: 0, y: DEFAULT_WORLD_LAYOUT.rows - 1 },
        { x: DEFAULT_WORLD_LAYOUT.cols - 1, y: DEFAULT_WORLD_LAYOUT.rows - 1 },
      ] as const) {
        for (const pt of tileDiamondPoints(corner, narrowFitProj)) {
          expect(pt.x).toBeGreaterThanOrEqual(0);
          expect(pt.x).toBeLessThanOrEqual(390);
          expect(pt.y).toBeGreaterThanOrEqual(0);
          expect(pt.y).toBeLessThanOrEqual(narrowFooterTop);
        }
      }

      // 3. Banners sit above the legend inside the footer, grow footerHeight, and shrink back when cleared.
      renderer.resize(1440, 900);
      const baseHeight1440 = renderer.getFooterHeight();
      reportedHeights.length = 0;

      renderer.render(
        {
          generatedAt: baseTime,
          feedStale: true,
          error: "Feed heartbeat stale",
          bots,
          packages: [],
        },
        baseTime + 90_000,
      );
      const staleHeight1440 = renderer.getFooterHeight();
      expect(staleHeight1440).toBeGreaterThan(baseHeight1440);
      expect(reportedHeights[reportedHeights.length - 1]).toBe(staleHeight1440);

      renderer.setTownLoadWarning(true);
      const bothBannersHeight = renderer.getFooterHeight();
      expect(bothBannersHeight).toBeGreaterThan(staleHeight1440);
      expect(reportedHeights[reportedHeights.length - 1]).toBe(bothBannersHeight);

      const withBanners = inspectHudNodes(stage);
      const staleTitle = findTextChild(withBanners.hudBannerLayer, "FEED STALE — last known state");
      const townWarnTitle = findTextChild(withBanners.hudBannerLayer, "SAVED TOWN NOT LOADED");
      const firstLegendRow = withBanners.hudLegendRowsLayer.children[0];
      if (!(firstLegendRow instanceof Container)) {
        throw new Error("Expected legend row Container");
      }
      // Both banners sit inside the footer and strictly above the legend row.
      expect(staleTitle.position.y).toBeGreaterThanOrEqual(900 - bothBannersHeight);
      expect(townWarnTitle.position.y).toBeGreaterThan(staleTitle.position.y);
      expect(townWarnTitle.position.y).toBeLessThan(firstLegendRow.position.y);
      expect(withBanners.root.hitArea).toBeInstanceOf(Rectangle);
      if (withBanners.root.hitArea instanceof Rectangle) {
        expect(withBanners.root.hitArea.height).toBe(900 - bothBannersHeight);
      }

      // Clearing both banners restores exact base footer height and map viewport height.
      renderer.setTownLoadWarning(false);
      renderer.render(makeSnapshot(bots, baseTime + 100_000), baseTime + 100_000);
      expect(renderer.getFooterHeight()).toBe(baseHeight1440);
      if (withBanners.root.hitArea instanceof Rectangle) {
        expect(withBanners.root.hitArea.height).toBe(900 - baseHeight1440);
      }
    } finally {
      renderer.destroy();
    }
  });

  it("clamps Usage Vault tooltip and edit-ghost reason strictly above the footer and ignores footer pointer/wheel interaction", () => {
    const spec = placeRoom(expandTown(DEFAULT_TOWN_SPEC(), "S", 8), "usage-vault", 10, 26);
    const map = compileTownSpec(spec);
    const layout = createWorldLayoutFromTownMap(map);
    const stage = new Container();
    const renderer = new WorldRenderer(stage, layout);

    try {
      renderer.resize(1024, 640);
      const now = 1_760_000_000_000;
      renderer.render(
        {
          generatedAt: now,
          feedStale: true,
          error: "Stale while checking popup clamp",
          bots: [],
          packages: [],
          usage: {
            percentUsed: 0.55,
            nextResetMs: now + 3 * 60 * 60 * 1000,
          },
        },
        now,
      );

      const footerHeight = renderer.getFooterHeight();
      const mapHeight = 640 - footerHeight;
      const { root, signLayer } = getWorldLayers(stage);
      const boundary = new EventBoundary(root);

      // Wheel zoom over the footer bar is ignored.
      const camBefore = renderer.getCamera();
      renderer.zoomAt(2, { x: 512, y: mapHeight + 10 });
      expect(renderer.getCamera()).toEqual(camBefore);

      // Hover the Usage Vault near the bottom of the map -> tooltip stays strictly above mapHeight.
      const vaultScreen = worldToScreen(
        tileToScreen({ x: 11, y: 27 }, renderer.getBaseProjection()),
        renderer.getCamera(),
      );
      root.emit("pointermove", makePointerEvent(boundary, vaultScreen.x, vaultScreen.y));
      const tooltipLayer = root.children.find((c) => c.label === "usage-tooltip");
      const tooltipBg =
        tooltipLayer instanceof Container
          ? tooltipLayer.children.find((c) => c.label === "usage-tooltip-bg")
          : undefined;
      if (!(tooltipLayer instanceof Container) || !(tooltipBg instanceof Graphics)) {
        throw new Error("Expected usage tooltip nodes");
      }
      expect(tooltipLayer.visible).toBe(true);
      expect(signLayer.children).toHaveLength(1);
      expect(tooltipBg.getLocalBounds().maxY).toBeLessThanOrEqual(mapHeight);

      // Moving pointer into the footer hides both hover sign and Usage Vault tooltip.
      root.emit("pointermove", makePointerEvent(boundary, 200, mapHeight + 5));
      expect(tooltipLayer.visible).toBe(false);
      expect(signLayer.children).toHaveLength(0);

      // Edit-ghost invalid reason near the bottom of the map clamps strictly above mapHeight.
      renderer.setEditMode(true);
      renderer.setEditGhost({
        rect: { x: 10, y: 26, width: 3, height: 3 },
        valid: false,
        reason: "Cannot place this room on top of the Usage Vault near the bottom edge",
      });
      const editOverlay = root.children.find((c) => c.label === "edit-overlay-layer");
      const reasonLayer =
        editOverlay instanceof Container
          ? editOverlay.children.find((c) => c.label === "edit-reason")
          : undefined;
      const reasonBg =
        reasonLayer instanceof Container
          ? reasonLayer.children.find((c) => c.label === "edit-reason-bg")
          : undefined;
      if (!(reasonLayer instanceof Container) || !(reasonBg instanceof Graphics)) {
        throw new Error("Expected edit reason pill nodes");
      }
      expect(reasonLayer.visible).toBe(true);
      expect(reasonBg.getLocalBounds().maxY).toBeLessThanOrEqual(mapHeight);
    } finally {
      renderer.destroy();
    }
  });

  it("publishes footer height changes from DynamicWorldRenderer across resizes, banners, and spec swaps", () => {
    const stage = new Container();
    const dynamicRenderer = new DynamicWorldRenderer(stage);
    const changes: number[] = [];

    try {
      dynamicRenderer.resize(1440, 900);
      const initialHeight = dynamicRenderer.getFooterHeight();
      expect(initialHeight).toBeGreaterThan(0);

      dynamicRenderer.setOnFooterHeightChange((height) => {
        changes.push(height);
      });

      const baseTime = 1_700_000_000_000;
      const bots: readonly WorldBot[] = [
        makeWorldBot({ id: "bot-1", name: "Bot 1", state: "idle" }),
        makeWorldBot({ id: "bot-2", name: "Bot 2", state: "working" }),
      ];
      dynamicRenderer.render(makeSnapshot(bots, baseTime), baseTime);
      expect(changes).toHaveLength(0);

      // Narrow resize wraps the footer and notifies the listener once.
      dynamicRenderer.resize(390, 700);
      const narrowHeight = dynamicRenderer.getFooterHeight();
      expect(narrowHeight).toBeGreaterThan(initialHeight);
      expect(changes).toEqual([narrowHeight]);

      // Town-load warning adds a banner row and notifies again.
      dynamicRenderer.setTownLoadWarning(true);
      const narrowWithBanner = dynamicRenderer.getFooterHeight();
      expect(narrowWithBanner).toBeGreaterThan(narrowHeight);
      expect(changes).toEqual([narrowHeight, narrowWithBanner]);

      // Spec swap preserves the footer height without spurious duplicate notifications.
      dynamicRenderer.setTownSpec(placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17));
      expect(dynamicRenderer.getFooterHeight()).toBe(narrowWithBanner);
      expect(changes).toEqual([narrowHeight, narrowWithBanner]);

      // Resizing back to 1440x900 and clearing warning restores the initial single-row height.
      dynamicRenderer.resize(1440, 900);
      dynamicRenderer.setTownLoadWarning(false);
      expect(dynamicRenderer.getFooterHeight()).toBe(initialHeight);
      expect(changes[changes.length - 1]).toBe(initialHeight);
    } finally {
      dynamicRenderer.destroy();
    }
  });
});

describe("organic social speech bubbles, artifact badges, and gathering highlights", () => {
  const baseTime = 1_760_000_000_000;
  const bubbleMaxChars = 72;
  const bubbleHoldOffsetMs = 950;
  const bubbleGapOffsetMs = 6_200;
  const bubbleSlotMs = 7_500;
  const bubbleFadeOutOffsetMs = 5_650;

  function makeOrganicSocialFixture(
    overrides: Partial<OrganicSocialOverview> = {},
  ): OrganicSocialOverview {
    return {
      mode: "organic",
      generatedAt: baseTime,
      dailyBudget: {
        dateKey: "2026-12-21",
        dailyCap: 3,
        usedToday: 1,
        remainingToday: 2,
        lastEncounterAt: baseTime,
        capReached: false,
      },
      bulletinPins: [],
      encounters: [
        {
          id: "enc-1",
          timestamp: baseTime,
          regionLabel: "Park",
          participantIds: ["bot-alpha", "bot-beta"],
          lines: [
            { botId: "bot-alpha", text: "Let's meet by the fountain soon!" },
            { botId: "bot-beta", text: "Bringing the lantern right over." },
          ],
        },
      ],
      artifacts: [
        {
          id: "art-1",
          name: "Brass Compass",
          holderBotId: "bot-alpha",
          history: [{ timestamp: baseTime, botId: "bot-alpha", note: "Picked up in the park" }],
        },
      ],
      gatherings: [
        {
          id: "gath-1",
          createdAt: baseTime - 5_000,
          expiresAt: baseTime + 120_000,
          hostBotId: "bot-alpha",
          regionLabel: "Office",
          title: "Office Tea",
          invitedBotIds: ["bot-beta"],
        },
      ],
      relationshipTags: [],
      ...overrides,
    };
  }

  it("maps speech bubbles, artifact badges, and gathering highlights in buildWorldViewModel while excluding rosterOnly bots and classic mode", () => {
    const bots: readonly WorldBot[] = [
      makeWorldBot({ id: "bot-alpha", name: "Alpha", state: "idle" }),
      makeWorldBot({ id: "bot-beta", name: "Beta", state: "idle" }),
      makeWorldBot({ id: "bot-notebook", name: "Notebook", state: "idle", rosterOnly: true }),
    ];
    const organicSnapshot: WorldSnapshot = {
      ...makeSnapshot(bots, baseTime),
      mode: "organic",
    };

    const social = makeOrganicSocialFixture({
      encounters: [
        {
          id: "enc-notebook",
          timestamp: baseTime + 1_000,
          participantIds: ["bot-notebook", "bot-alpha"],
          lines: [
            { botId: "bot-notebook", text: "Private note should never appear" },
            { botId: "bot-alpha", text: "Should also be excluded because Notebook participated" },
          ],
        },
        {
          id: "enc-public",
          timestamp: baseTime,
          participantIds: ["bot-alpha", "bot-beta"],
          lines: [
            {
              botId: "bot-alpha",
              text: "A".repeat(bubbleMaxChars + 25),
            },
            { botId: "bot-beta", text: "Second line replays next." },
          ],
        },
      ],
      artifacts: [
        {
          id: "art-1",
          name: "Brass Compass",
          holderBotId: "bot-alpha",
          history: [],
        },
        {
          id: "art-notebook",
          name: "Leaked Relic",
          holderBotId: "bot-notebook",
          history: [],
        },
      ],
      gatherings: [
        {
          id: "gath-1",
          createdAt: baseTime - 5_000,
          expiresAt: baseTime + 120_000,
          hostBotId: "bot-alpha",
          regionLabel: "Office",
          title: "Office Tea",
          invitedBotIds: ["bot-beta", "bot-notebook"],
        },
        {
          id: "gath-notebook",
          createdAt: baseTime - 1_000,
          expiresAt: baseTime + 120_000,
          hostBotId: "bot-notebook",
          regionLabel: "Park",
          title: "Private Gathering",
          invitedBotIds: ["bot-alpha"],
        },
      ],
    });

    // At hold phase of line 0: Alpha speaks truncated line 0; Notebook excluded from bubbles, badges, and gatherings.
    const holdTime = baseTime + bubbleHoldOffsetMs;
    const view = buildWorldViewModel(
      organicSnapshot,
      DEFAULT_WORLD_LAYOUT,
      TEST_PROJECTION,
      holdTime,
      undefined,
      undefined,
      social,
    );

    const alphaMarker = view.markers.find((m) => m.id === "bot-alpha");
    const betaMarker = view.markers.find((m) => m.id === "bot-beta");
    const notebookMarker = view.markers.find((m) => m.id === "bot-notebook");
    expect(alphaMarker?.artifactBadge).toEqual({
      artifactId: "art-1",
      artifactName: "Brass Compass",
      count: 1,
    });
    expect(betaMarker?.artifactBadge).toBeNull();
    expect(notebookMarker?.artifactBadge).toBeNull();

    expect(view.speechBubbles).toHaveLength(1);
    expect(view.speechBubbles[0]?.botId).toBe("bot-alpha");
    expect(view.speechBubbles[0]?.alpha).toBe(1);
    expect(view.speechBubbles[0]?.text.length).toBeLessThanOrEqual(bubbleMaxChars);
    expect(view.speechBubbles[0]?.text.endsWith("…")).toBe(true);

    // During inter-line quiet gap: no bubble shown.
    const gapView = buildWorldViewModel(
      organicSnapshot,
      DEFAULT_WORLD_LAYOUT,
      TEST_PROJECTION,
      baseTime + bubbleGapOffsetMs,
      undefined,
      undefined,
      social,
    );
    expect(gapView.speechBubbles).toEqual([]);

    // Next slot replays Beta's line; fade-out reduces alpha smoothly below 1.
    const line2Hold = buildWorldViewModel(
      organicSnapshot,
      DEFAULT_WORLD_LAYOUT,
      TEST_PROJECTION,
      baseTime + bubbleSlotMs + bubbleHoldOffsetMs,
      undefined,
      undefined,
      social,
    );
    expect(line2Hold.speechBubbles).toHaveLength(1);
    expect(line2Hold.speechBubbles[0]?.botId).toBe("bot-beta");
    expect(line2Hold.speechBubbles[0]?.text).toBe("Second line replays next.");

    const line2FadeOut = buildWorldViewModel(
      organicSnapshot,
      DEFAULT_WORLD_LAYOUT,
      TEST_PROJECTION,
      baseTime + bubbleSlotMs + bubbleFadeOutOffsetMs,
      undefined,
      undefined,
      social,
    );
    expect(line2FadeOut.speechBubbles).toHaveLength(1);
    expect(line2FadeOut.speechBubbles[0]?.alpha).toBeGreaterThan(0);
    expect(line2FadeOut.speechBubbles[0]?.alpha).toBeLessThan(1);

    // Gathering highlights include only Alpha's Office gathering (Notebook's Park gathering excluded).
    expect(view.gatheringHighlights).toHaveLength(1);
    expect(view.gatheringHighlights[0]?.gatheringId).toBe("gath-1");
    expect(view.gatheringHighlights[0]?.tiles.length).toBeGreaterThan(0);

    // Classic mode ignores organic social completely.
    const classicSnapshot: WorldSnapshot = { ...makeSnapshot(bots, baseTime), mode: "classic" };
    const classicView = buildWorldViewModel(
      classicSnapshot,
      DEFAULT_WORLD_LAYOUT,
      TEST_PROJECTION,
      holdTime,
      undefined,
      undefined,
      social,
    );
    expect(classicView.speechBubbles).toEqual([]);
    expect(classicView.gatheringHighlights).toEqual([]);
    expect(classicView.markers.every((m) => m.artifactBadge === null)).toBe(true);
  });

  it("renders bubbleLayer above labelLayer with viewport clamping, artifact badges, and gathering highlights", () => {
    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT, ticker);

    try {
      renderer.resize(960, 640);
      const {
        root,
        gatheringHighlightLayer,
        labelLayer,
        bubbleLayer,
        hudLayer,
        sceneLayer,
      } = getWorldLayers(stage);

      expect(root.getChildIndex(bubbleLayer)).toBeGreaterThan(root.getChildIndex(labelLayer));
      expect(root.getChildIndex(bubbleLayer)).toBeLessThan(root.getChildIndex(hudLayer));
      expect(gatheringHighlightLayer.visible).toBe(false);

      const bots: readonly WorldBot[] = [
        makeWorldBot({ id: "bot-alpha", name: "Alpha", state: "idle" }),
        makeWorldBot({ id: "bot-beta", name: "Beta", state: "idle" }),
        makeWorldBot({ id: "bot-notebook", name: "Notebook", state: "idle", rosterOnly: true }),
      ];
      const snapshot: WorldSnapshot = {
        ...makeSnapshot(bots, baseTime),
        mode: "organic",
      };

      const social = makeOrganicSocialFixture();
      renderer.setOrganicSocial(social);
      renderer.render(snapshot, baseTime + bubbleHoldOffsetMs);

      // Speech bubble renders inside bubbleLayer within the map viewport above the footer.
      expect(bubbleLayer.children).toHaveLength(1);
      const alphaBubble = bubbleLayer.children[0];
      if (!(alphaBubble instanceof Container)) {
        throw new Error("Expected speech bubble Container");
      }
      expect(alphaBubble.label).toBe("bubble:bot-alpha");
      const bgNode = alphaBubble.children.find((child) => child.label === "bubble-bg");
      if (!(bgNode instanceof Graphics)) {
        throw new Error("Expected bubble-bg Graphics");
      }
      const mapHeight = 640 - renderer.getFooterHeight();
      const bounds = bgNode.getLocalBounds();
      expect(bounds.minX).toBeGreaterThanOrEqual(0);
      expect(bounds.maxX).toBeLessThanOrEqual(960);
      expect(bounds.minY).toBeGreaterThanOrEqual(0);
      expect(bounds.maxY).toBeLessThanOrEqual(mapHeight);

      // Artifact badge shows only on Alpha, never on Beta or Notebook.
      const findArtifactBadge = (botId: string): Graphics => {
        const marker = botMarkersInScene(sceneLayer).find((m) => m.label === `bot:${botId}`);
        const badge = marker?.children.find((c) => c.label === "artifact-badge");
        if (!(badge instanceof Graphics)) {
          throw new Error(`Expected artifact-badge Graphics for ${botId}`);
        }
        return badge;
      };
      expect(findArtifactBadge("bot-alpha").visible).toBe(true);
      expect(findArtifactBadge("bot-alpha").context.instructions.length).toBeGreaterThan(0);
      expect(findArtifactBadge("bot-beta").visible).toBe(false);
      expect(findArtifactBadge("bot-notebook").visible).toBe(false);

      // Gathering highlight layer draws softly for the active Office gathering.
      expect(gatheringHighlightLayer.visible).toBe(true);
      expect(gatheringHighlightLayer.context.instructions.length).toBeGreaterThan(0);

      // Advancing ticker time replays Beta's line next.
      advance(bubbleSlotMs);
      expect(bubbleLayer.children).toHaveLength(1);
      expect(bubbleLayer.children[0]?.label).toBe("bubble:bot-beta");

      // Zooming in and panning far away suppresses off-screen bubbles or keeps visible ones clamped in viewport.
      renderer.zoomAt(3, { x: 480, y: 320 });
      renderer.panBy(2000, 2000);
      if (bubbleLayer.children.length > 0) {
        const clampedBg = bubbleLayer.children[0]?.children.find((c) => c.label === "bubble-bg");
        if (clampedBg instanceof Graphics) {
          const clampedBounds = clampedBg.getLocalBounds();
          expect(clampedBounds.minX).toBeGreaterThanOrEqual(0);
          expect(clampedBounds.maxX).toBeLessThanOrEqual(960);
          expect(clampedBounds.minY).toBeGreaterThanOrEqual(0);
          expect(clampedBounds.maxY).toBeLessThanOrEqual(mapHeight);
        }
      }
      renderer.resetCamera();
      expect(bubbleLayer.children).toHaveLength(1);

      // Direct viewport-clamping checks: corner speakers clamp inside bounds; far off-screen returns null.
      const estHeight = (): number => 28;
      const topLeftBox = computeSpeechBubbleBoxLayout({
        text: "Corner bubble text",
        speakerScreen: { x: 2, y: 4 },
        anchorTopY: 0,
        anchorBottomY: 20,
        viewport: { width: 400, height: 300 },
        estimateWrappedHeight: estHeight,
      });
      expect(topLeftBox).not.toBeNull();
      if (topLeftBox !== null) {
        expect(topLeftBox.boxX).toBeGreaterThanOrEqual(0);
        expect(topLeftBox.boxY).toBeGreaterThanOrEqual(0);
        expect(topLeftBox.boxX + topLeftBox.boxWidth).toBeLessThanOrEqual(400);
        expect(topLeftBox.boxY + topLeftBox.boxHeight).toBeLessThanOrEqual(300);
        expect(topLeftBox.tailDirection).toBe("up");
      }
      expect(
        computeSpeechBubbleBoxLayout({
          text: "Offscreen speaker",
          speakerScreen: { x: -120, y: 150 },
          anchorTopY: 120,
          anchorBottomY: 160,
          viewport: { width: 400, height: 300 },
          estimateWrappedHeight: estHeight,
        }),
      ).toBeNull();

      // Edit mode hides both speech bubbles and gathering highlights.
      renderer.setEditMode(true);
      expect(bubbleLayer.children).toHaveLength(0);
      expect(gatheringHighlightLayer.visible).toBe(false);

      renderer.setEditMode(false);
      expect(bubbleLayer.children).toHaveLength(1);
      expect(gatheringHighlightLayer.visible).toBe(true);

      // Clearing organic social removes bubbles, artifact badge, and gathering highlight.
      renderer.setOrganicSocial(null);
      expect(bubbleLayer.children).toHaveLength(0);
      expect(gatheringHighlightLayer.visible).toBe(false);
      expect(findArtifactBadge("bot-alpha").visible).toBe(false);
    } finally {
      renderer.destroy();
      ticker.destroy();
    }
  });

  it("preserves organic social overlays across DynamicWorldRenderer town-spec swaps", () => {
    const stage = new Container();
    const dynamicRenderer = new DynamicWorldRenderer(stage);

    try {
      dynamicRenderer.resize(960, 640);
      const bots: readonly WorldBot[] = [
        makeWorldBot({ id: "bot-alpha", name: "Alpha", state: "idle" }),
        makeWorldBot({ id: "bot-beta", name: "Beta", state: "idle" }),
      ];
      const snapshot: WorldSnapshot = { ...makeSnapshot(bots, baseTime), mode: "organic" };
      dynamicRenderer.setOrganicSocial(makeOrganicSocialFixture());
      dynamicRenderer.render(snapshot, baseTime + bubbleHoldOffsetMs);

      dynamicRenderer.setTownSpec(placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17));
      const { bubbleLayer, gatheringHighlightLayer } = getWorldLayers(stage);
      expect(bubbleLayer.children).toHaveLength(1);
      expect(gatheringHighlightLayer.visible).toBe(true);
    } finally {
      dynamicRenderer.destroy();
    }
  });

  it("focuses the camera on a region by case-insensitive label or id, centers and clamps pan, and ignores unknown labels", () => {
    const stage = new Container();
    const renderer = new WorldRenderer(stage, FULL_CATALOG_WORLD_LAYOUT);

    try {
      renderer.resize(960, 640);
      renderer.zoomAt(2.5, { x: 480, y: 320 });
      const before = renderer.getCamera();

      // Unknown or blank labels are no-ops.
      expect(renderer.focusRegionByLabel("")).toBe(false);
      expect(renderer.focusRegionByLabel("Nonexistent Plaza")).toBe(false);
      expect(renderer.getCamera()).toEqual(before);

      // Focusing an interior region by case-insensitive label centers its rect in the map viewport.
      const regions = townMapRegions(FULL_CATALOG_TOWN_MAP);
      const cafeRegion = regions.find((r) => r.label.toLowerCase().includes("caf"));
      const officeRegion = regions.find((r) => r.label.toLowerCase().includes("office"));
      if (cafeRegion === undefined || officeRegion === undefined) {
        throw new Error("Expected cafe and office regions in full-catalog town");
      }

      expect(renderer.focusRegionByLabel(`  ${cafeRegion.label.toUpperCase()}  `)).toBe(true);
      const cafeCam = renderer.getCamera();
      expect(cafeCam.zoom).toBeCloseTo(before.zoom, 6);
      const mapHeight = 640 - renderer.getFooterHeight();
      const cafeCenterWorld = tileToScreen(
        {
          x: cafeRegion.rect.x + cafeRegion.rect.width / 2 - 0.5,
          y: cafeRegion.rect.y + cafeRegion.rect.height / 2 - 0.5,
        },
        renderer.getBaseProjection(),
      );
      const cafeScreen = worldToScreen(cafeCenterWorld, cafeCam);
      expect(cafeScreen.x).toBeGreaterThan(0);
      expect(cafeScreen.x).toBeLessThan(960);
      expect(cafeScreen.y).toBeGreaterThan(0);
      expect(cafeScreen.y).toBeLessThan(mapHeight);

      // Focusing by region id pans to a distinct clamped position while preserving zoom.
      expect(renderer.focusRegionByLabel(officeRegion.id.toUpperCase())).toBe(true);
      const officeCam = renderer.getCamera();
      expect(officeCam.zoom).toBeCloseTo(before.zoom, 6);
      expect(
        Math.hypot(officeCam.panX - cafeCam.panX, officeCam.panY - cafeCam.panY),
      ).toBeGreaterThan(20);
    } finally {
      renderer.destroy();
    }

    // DynamicWorldRenderer forwards focusRegionByLabel and returns false after destroy.
    const dynamicStage = new Container();
    const dynamicRenderer = new DynamicWorldRenderer(dynamicStage);
    try {
      dynamicRenderer.resize(960, 640);
      dynamicRenderer.setTownSpec(placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17));
      expect(dynamicRenderer.focusRegionByLabel("library")).toBe(true);
      expect(dynamicRenderer.focusRegionByLabel("missing")).toBe(false);
    } finally {
      dynamicRenderer.destroy();
    }
    expect(dynamicRenderer.focusRegionByLabel("library")).toBe(false);
  });

  it("renders provider pill tags only when multiple providers are active and shows degraded provider status cleanly in the footer", () => {
    const stage = new Container();
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT);
    renderer.resize(1280, 720);

    try {
      const { labelLayer, sceneLayer, hudLayer } = getWorldLayers(stage);
      const hudLegendRowsLayer = hudLayer.children[3];
      const hudBannerLayer = hudLayer.children[4];
      const hudProviderTooltipLayer = hudLayer.children[5];
      if (
        !(hudLegendRowsLayer instanceof Container) ||
        !(hudBannerLayer instanceof Container) ||
        !(hudProviderTooltipLayer instanceof Container)
      ) {
        throw new Error("Expected HUD legend, banner, and provider tooltip layers");
      }

      const baseTime = 1_700_000_000_000;

      // 1. Single-provider Grok-only snapshot: zero provider pills, clean Feed stale entry.
      const grokOnlySnap: WorldSnapshot = {
        generatedAt: baseTime,
        feedStale: false,
        error: null,
        bots: [
          makeWorldBot({
            id: "grok-qa",
            name: "QA",
            state: "working",
            provider: "grok",
            providerLabel: "Grok Bot",
          }),
          makeWorldBot({
            id: "grok-ada",
            name: "Ada",
            state: "idle",
            provider: "grok",
            providerLabel: "Grok Bot",
          }),
        ],
        packages: [],
        providers: [
          {
            providerId: "grok",
            type: "grok",
            label: "Grok Bot",
            ok: true,
            stale: false,
            botCount: 2,
            lastUpdatedAt: baseTime,
          },
        ],
      };

      renderer.render(grokOnlySnap, baseTime);
      expect(labelLayer.children).toHaveLength(4);
      expect(
        labelLayer.children.filter(
          (child) => typeof child.label === "string" && child.label.startsWith("provider-tag"),
        ),
      ).toHaveLength(0);
      expect(hudBannerLayer.children).toHaveLength(0);
      const staleRowSingle = inspectLegendRow(hudLegendRowsLayer.children[LEGEND_ORDER.indexOf("feed-stale")]);
      expect(staleRowSingle.labelText.text).toBe("Feed stale");

      // 2. Multi-provider snapshot with 1 of 3 providers degraded (feedStale stays false).
      const multiSnap: WorldSnapshot = {
        generatedAt: baseTime + 5_000,
        feedStale: false,
        error: null,
        bots: [
          makeWorldBot({
            id: "grok-qa",
            name: "QA",
            state: "working",
            provider: "grok",
            providerLabel: "Grok Bot",
          }),
          makeWorldBot({
            id: "orca:qa-1",
            name: "QA",
            state: "idle",
            provider: "orca",
            providerLabel: "Orca",
          }),
          makeWorldBot({
            id: "openbot:agent-1",
            name: "Ru'latrixia",
            state: "waiting",
            provider: "openbot",
            providerLabel: "OpenBot",
          }),
          makeWorldBot({
            id: "hermes:default",
            name: "Hermes",
            state: "idle",
            provider: "hermes",
            providerLabel: "Hermes",
          }),
        ],
        packages: [],
        providers: [
          {
            providerId: "grok",
            type: "grok",
            label: "Grok Bot",
            ok: true,
            stale: false,
            botCount: 1,
            lastUpdatedAt: baseTime + 5_000,
          },
          {
            providerId: "orca",
            type: "orca",
            label: "Orca",
            ok: true,
            stale: false,
            botCount: 1,
            lastUpdatedAt: baseTime + 5_000,
          },
          {
            providerId: "hermes",
            type: "hermes",
            label: "Hermes",
            ok: false,
            stale: true,
            botCount: 0,
            lastUpdatedAt: null,
            error: "Hermes data directory not found",
          },
        ],
      };

      renderer.render(multiSnap, baseTime + 5_000);
      const tagTexts = labelLayer.children
        .filter(
          (child): child is Text =>
            child instanceof Text &&
            typeof child.label === "string" &&
            child.label.startsWith("provider-tag:"),
        )
        .map((node) => ({ label: node.label, text: node.text }))
        .sort((a, b) => a.label.localeCompare(b.label));
      expect(tagTexts).toEqual([
        { label: "provider-tag:grok-qa", text: "Grok" },
        { label: "provider-tag:openbot:agent-1", text: "OpenBot" },
        { label: "provider-tag:orca:qa-1", text: "Orca" },
      ]);
      // Unique bot named "Hermes" on Hermes omits redundant "Hermes" pill.
      expect(
        labelLayer.children.find((child) => child.label === "provider-tag:hermes:default"),
      ).toBeUndefined();

      // Healthy bots stay full opacity and no red FEED STALE banner appears.
      expect(hudBannerLayer.children).toHaveLength(0);
      for (const marker of botMarkersInScene(sceneLayer)) {
        expect(marker.alpha).toBe(1);
      }

      // Footer legend shows degraded provider count and hover tooltip with degraded details.
      const staleRowContainer = hudLegendRowsLayer.children[LEGEND_ORDER.indexOf("feed-stale")];
      const staleRowDegraded = inspectLegendRow(staleRowContainer);
      expect(staleRowDegraded.labelText.text).toBe("Feed stale (1/3 degraded)");
      expect(hudProviderTooltipLayer.visible).toBe(false);

      if (staleRowContainer instanceof Container) {
        const boundary = new EventBoundary(stage);
        staleRowContainer.emit("pointerover", new FederatedPointerEvent(boundary));
        expect(hudProviderTooltipLayer.visible).toBe(true);
        expect(
          findTextChild(hudProviderTooltipLayer, "Hermes: Hermes data directory not found"),
        ).toBeInstanceOf(Text);
        staleRowContainer.emit("pointerout", new FederatedPointerEvent(boundary));
        expect(hudProviderTooltipLayer.visible).toBe(false);
      }

      // 3. Returning to single-provider cleans up all provider tag pills and degraded text.
      renderer.render(grokOnlySnap, baseTime + 10_000);
      expect(labelLayer.children).toHaveLength(4);
      expect(
        labelLayer.children.filter(
          (child) => typeof child.label === "string" && child.label.startsWith("provider-tag"),
        ),
      ).toHaveLength(0);
      const staleRowRestored = inspectLegendRow(
        hudLegendRowsLayer.children[LEGEND_ORDER.indexOf("feed-stale")],
      );
      expect(staleRowRestored.labelText.text).toBe("Feed stale");
    } finally {
      renderer.destroy();
    }
  });
});
