import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { Container, EventBoundary, FederatedPointerEvent, Graphics, Sprite, Text } from "pixi.js";
import { describe, expect, it } from "vitest";
import { createControlledSpriteCache } from "../../test/support/avatarSpriteFixtures.ts";
import {
  createManualTicker,
  depthKeyForStaticLabel,
  isSceneDepthSorted,
  makeTestBot,
  makeTestSnapshot,
} from "../../test/support/environmentTestHelpers.ts";
import { fillColorsOf, strokeColorsOf } from "../../test/support/graphicsHelpers.ts";
import {
  FULL_CATALOG_TOWN_MAP,
  FULL_CATALOG_WORLD_LAYOUT,
  buildFullCatalogTownSpec,
  buildFullCatalogWorldLayout,
  withAssignedHomes,
} from "../../test/support/townFixtures.ts";
import type { WorldBot } from "../server/server.ts";
import type { AvatarAppearance } from "../shared/avatar.ts";
import { isRecord } from "../shared/isRecord.ts";
import { formatAvatarBodyId, type AvatarBodyKey } from "./avatarArtSpec.ts";
import {
  applyCameraToProjection,
  clampCameraPan,
  computeGridWorldBounds,
  worldToScreen,
  type ViewportSize,
} from "./camera.ts";
import {
  buildEnvironmentSceneEntries,
  deriveFloorColorPalette,
  drawTownFloors,
  sortSceneEntries,
  type SceneEntry,
} from "./environmentDraw.ts";
import {
  depthSortKey,
  fitGridProjection,
  tileDiamondPoints,
  tileKey,
  tileToScreen,
  worldScaleForProjection,
  type GridProjection,
} from "./grid.ts";
import { buildZoneLabels, layoutMarkerLabels, rectsIntersect, type LabelRect } from "./labelLayout.ts";
import { EDITOR_ITEM_PALETTE } from "./mapEditor.ts";
import {
  DEFAULT_WORLD_LAYOUT,
  createWorldLayoutFromTownMap,
  type WorldLayout,
} from "./placement.ts";
import {
  PROP_OUTLINE_COLOR,
  deriveUsageVaultDisplayState,
  drawFurnitureProp,
  drawPackagePileProp,
  drawParcelSpriteLayers,
  drawSeatProp,
  drawUsageVaultProp,
  formatUsageVaultTooltip,
  packagePileLevel,
} from "./propDraw.ts";
import { WorldRenderer, buildWorldViewModel } from "./render.ts";
import {
  FLOOR_CATALOG,
  FLOOR_MATERIALS,
  ITEM_CATALOG,
  WALL_PALETTE_KEYS,
  type FloorTileLook,
  type TileRect,
  type WallPaletteKey,
} from "./rooms.ts";
import {
  CAMPUS_FLOOR_BORDER_COLOR,
  CAMPUS_TRIM_ACCENT_COLOR,
  POST_OFFICE_ACCENT_COLOR,
  STATE_COLORS,
  ZONE_COLORS,
} from "./theme.ts";
import { expandTown, placeRoom, validateEditedTownSpec } from "./townEdits.ts";
import {
  CUTAWAY_WALL_HEIGHT,
  rectTiles,
  type FloorKind,
  type FurnitureItem,
} from "./townMap.ts";
import {
  DEFAULT_FREEFORM_TOWN_SPEC,
  DEFAULT_TOWN_SPEC,
  compileFreeformTownSpec,
  compileTownSpec,
  migrateTownSpecToFreeform,
  roomRect,
  validateFreeformTownSpec,
  type FloorTileSpec,
  type FreeformTownSpec,
} from "./townSpec.ts";

const UNIT_PROJECTION: GridProjection = {
  tileWidth: 64,
  tileHeight: 32,
  originX: 400,
  originY: 120,
};

function getLayers(stage: Container): {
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
  const [
    floorLayer,
    gatheringHighlightLayer,
    linkLayer,
    sceneLayer,
    leaderLayer,
    signLayer,
    labelLayer,
    bubbleLayer,
    hudLayer,
  ] = root.children;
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
    throw new Error("Expected environment renderer layer hierarchy");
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

function collectSceneTextNodes(node: Container): Text[] {
  const found: Text[] = [];
  if (node instanceof Text) {
    found.push(node);
  }
  for (const child of node.children) {
    found.push(...collectSceneTextNodes(child));
  }
  return found;
}

function singleFloorLayout(
  kind: FloorKind,
  cols = 1,
  rows = 1,
  look?: FloorTileLook,
): WorldLayout {
  const floorRow = Array.from({ length: cols }, () => kind);
  const floors = Array.from({ length: rows }, () => floorRow);
  let floorLooks: Record<string, FloorTileLook> | undefined;
  if (look !== undefined) {
    floorLooks = {};
    for (let y = 0; y < rows; y += 1) {
      for (let x = 0; x < cols; x += 1) {
        floorLooks[tileKey({ x, y })] = look;
      }
    }
  }
  return createWorldLayoutFromTownMap({
    ...FULL_CATALOG_TOWN_MAP,
    cols,
    rows,
    floors,
    buildings: [],
    rooms: [],
    regions: [],
    furniture: [],
    slots: [],
    ...(floorLooks !== undefined ? { floorLooks } : {}),
  });
}

function hoverRendererTile(
  root: Container,
  renderer: WorldRenderer,
  tile: { readonly x: number; readonly y: number },
  boundary: EventBoundary = new EventBoundary(root),
): void {
  const screen = worldToScreen(
    tileToScreen(tile, renderer.getBaseProjection()),
    renderer.getCamera(),
  );
  const moveEvent = new FederatedPointerEvent(boundary);
  moveEvent.global.set(screen.x, screen.y);
  root.emit("pointermove", moveEvent);
}

describe("environment floors and zone signs", () => {
  it("draws one static floor layer with a distinct look per FloorKind, hash-varied grass, no zone squares or home diamonds, and 17 avoided signs", () => {
    const floorKinds: readonly FloorKind[] = [
      "grass",
      "path",
      "plaza",
      "office-carpet",
      "corridor-carpet",
      "meeting-wood",
      "house-wood",
      "kitchen-tile",
      "post-office-tile",
      "cafe-tile",
      "review-carpet",
      "library-wood",
      "gym-mat",
    ];

    const signatureByKind = new Map<FloorKind, string>();
    for (const kind of floorKinds) {
      const g = new Graphics();
      drawTownFloors(g, singleFloorLayout(kind), UNIT_PROJECTION);
      const fills = fillColorsOf(g);
      const strokes = strokeColorsOf(g);
      expect(fills.length, `Expected fills for floor kind ${kind}`).toBeGreaterThan(0);
      expect(strokes.length, `Expected strokes for floor kind ${kind}`).toBeGreaterThan(0);
      signatureByKind.set(kind, `${fills.join(",")}|${strokes.join(",")}`);
      g.destroy();
    }
    // Every FloorKind has a distinct procedural look.
    expect(new Set(signatureByKind.values()).size).toBe(floorKinds.length);

    // Kitchen and café tiles each draw 4 checkerboard sub-quads with 2 distinct alternating colors.
    const kitchenG = new Graphics();
    drawTownFloors(kitchenG, singleFloorLayout("kitchen-tile"), UNIT_PROJECTION);
    const kitchenFills = fillColorsOf(kitchenG);
    expect(kitchenFills).toHaveLength(4);
    expect(new Set(kitchenFills).size).toBe(2);
    kitchenG.destroy();

    const cafeG = new Graphics();
    drawTownFloors(cafeG, singleFloorLayout("cafe-tile"), UNIT_PROJECTION);
    const cafeFills = fillColorsOf(cafeG);
    expect(cafeFills).toHaveLength(4);
    expect(new Set(cafeFills).size).toBe(2);
    expect(cafeFills).not.toEqual(kitchenFills);
    cafeG.destroy();

    // Grass varies across tiles deterministically by tile coordinate hash.
    const grassG = new Graphics();
    drawTownFloors(grassG, singleFloorLayout("grass", 6, 6), UNIT_PROJECTION);
    expect(new Set(fillColorsOf(grassG)).size).toBeGreaterThan(1);
    grassG.destroy();

    // Full FULL_CATALOG_WORLD_LAYOUT renderer: single static floor layer under everything, no zone-colored squares.
    const stage = new Container();
    const renderer = new WorldRenderer(stage, FULL_CATALOG_WORLD_LAYOUT);
    try {
      renderer.resize(1440, 900);
      const { root, floorLayer, sceneLayer, signLayer } = getLayers(stage);

      expect(root.getChildIndex(floorLayer)).toBe(0);
      expect(root.getChildIndex(sceneLayer)).toBeGreaterThan(root.getChildIndex(floorLayer));
      expect(floorLayer.children).toHaveLength(1);

      const floorGraphics = floorLayer.children[0];
      if (!(floorGraphics instanceof Graphics)) {
        throw new Error("Expected floor Graphics");
      }
      const floorFills = new Set(fillColorsOf(floorGraphics));
      for (const oldStyle of Object.values(ZONE_COLORS)) {
        expect(floorFills.has(oldStyle.fill)).toBe(false);
      }

      // Zone signs are hidden at rest and each of the 17 labeled regions reveals only its own sign on hover.
      expect(signLayer.children).toHaveLength(0);
      const boundary = new EventBoundary(root);
      const signTexts = FULL_CATALOG_WORLD_LAYOUT.zones.map((zone) => {
        const sampleTile = zone.tiles[0];
        if (sampleTile === undefined) {
          throw new Error(`Expected at least one tile in zone ${zone.id}`);
        }
        hoverRendererTile(root, renderer, sampleTile, boundary);

        expect(signLayer.children).toHaveLength(1);
        const sign = signLayer.children[0];
        if (!(sign instanceof Container)) {
          throw new Error("Expected sign Container");
        }
        const textNode = sign.children.find((child): child is Text => child instanceof Text);
        if (textNode === undefined) {
          throw new Error("Expected sign Text");
        }
        return textNode.text;
      });
      root.emit("pointerleave", new FederatedPointerEvent(boundary));
      expect(signLayer.children).toHaveLength(0);
      expect(signTexts).toEqual([
        "Office",
        "Meeting",
        "Park",
        "Home 1",
        "Home 2",
        "Home 3",
        "Home 4",
        "Home 5",
        "Home 6",
        "Home 7",
        "Home 8",
        "Post Office",
        "Café",
        "Review Desk",
        "Library",
        "Clock Tower",
        "Gym",
      ]);

      // Label layout still avoids all 17 zone signs.
      const projection = fitGridProjection(
        FULL_CATALOG_WORLD_LAYOUT.cols,
        FULL_CATALOG_WORLD_LAYOUT.rows,
        1440,
        900,
      );
      const zoneLabels = buildZoneLabels(FULL_CATALOG_WORLD_LAYOUT, projection);
      const bots: readonly WorldBot[] = [
        makeTestBot({ id: "bot-w1", name: "Desk Worker", state: "working" }),
        makeTestBot({
          id: "bot-c1",
          name: "Collab A",
          state: "collaborating",
          peers: [{ kind: "bot", id: "bot-c2", name: "Collab B" }],
        }),
        makeTestBot({
          id: "bot-c2",
          name: "Collab B",
          state: "collaborating",
          peers: [{ kind: "bot", id: "bot-c1", name: "Collab A" }],
        }),
        makeTestBot({ id: "bot-p1", name: "Park Bench", state: "idle" }),
        makeTestBot({ id: "bot-h1", name: "Home Sleeper 1", state: "off" }),
        makeTestBot({ id: "bot-h2", name: "Home Sleeper 2", state: "off" }),
      ];
      const view = buildWorldViewModel(makeTestSnapshot(bots), FULL_CATALOG_WORLD_LAYOUT, projection);
      const placed = layoutMarkerLabels(view.markers, zoneLabels, projection, FULL_CATALOG_WORLD_LAYOUT);
      for (const marker of view.markers) {
        const entry = placed.get(marker.id);
        expect(entry).toBeDefined();
        if (entry === undefined) continue;
        for (const sign of zoneLabels) {
          expect(rectsIntersect(entry.rect, sign.rect)).toBe(false);
        }
      }
    } finally {
      renderer.destroy();
    }
  });
});

describe("cut-away walls and procedural props", () => {
  it("draws 56 px north and west walls with top caps for every building in distinct office and house styles, leaving south and east open", () => {
    const entries = buildEnvironmentSceneEntries(FULL_CATALOG_WORLD_LAYOUT, UNIT_PROJECTION);
    const wallEntries = entries.filter((entry) => entry.id.startsWith("wall:"));

    const expectedWallCount = FULL_CATALOG_TOWN_MAP.buildings.reduce(
      (sum, building) =>
        sum +
        (building.wallEdges.includes("north") ? building.rect.width : 0) +
        (building.wallEdges.includes("west") ? building.rect.height : 0),
      0,
    );
    expect(wallEntries).toHaveLength(expectedWallCount);

    // Every wall is strictly north or west (south and east sides are open).
    for (const wall of wallEntries) {
      const parts = wall.id.split(":");
      expect(["north", "west"]).toContain(parts[2]);
      expect(wall.depthKey.primary).toBeCloseTo(
        depthKeyForStaticLabel(wall.id, FULL_CATALOG_TOWN_MAP).primary,
        6,
      );
      if (!(wall.node instanceof Graphics)) {
        throw new Error("Expected wall Graphics");
      }
      expect(strokeColorsOf(wall.node)).toContain(PROP_OUTLINE_COLOR);
      // At unit scale (tileWidth = 64), wall rises 56 px above the tile diamond edge plus top cap.
      const bounds = wall.node.getLocalBounds();
      expect(bounds.height).toBeGreaterThanOrEqual(CUTAWAY_WALL_HEIGHT);
      expect(bounds.minY).toBeLessThanOrEqual(-CUTAWAY_WALL_HEIGHT);
    }

    // Office, house, and each civic building carry north/west walls with distinct wall palettes.
    const officeWall = wallEntries.find((w) => w.id.startsWith("wall:office:north:"));
    const houseWall = wallEntries.find((w) => w.id.startsWith("wall:home-1:north:"));
    if (
      officeWall === undefined ||
      houseWall === undefined ||
      !(officeWall.node instanceof Graphics) ||
      !(houseWall.node instanceof Graphics)
    ) {
      throw new Error("Expected office and house wall nodes");
    }
    expect(fillColorsOf(officeWall.node)[0]).not.toBe(fillColorsOf(houseWall.node)[0]);

    const civicPrimaryWallFills = new Set<number>();
    for (const civicId of [
      "post-office",
      "cafe",
      "review-desk",
      "library",
      "gym",
    ] as const) {
      const northWalls = wallEntries.filter((w) => w.id.startsWith(`wall:${civicId}:north:`));
      const westWalls = wallEntries.filter((w) => w.id.startsWith(`wall:${civicId}:west:`));
      expect(northWalls).toHaveLength(5);
      expect(westWalls).toHaveLength(civicId === "review-desk" ? 0 : 5);
      const sample = northWalls[0]?.node;
      if (!(sample instanceof Graphics)) {
        throw new Error(`Expected north wall Graphics for ${civicId}`);
      }
      const primaryFill = fillColorsOf(sample)[0];
      if (primaryFill === undefined) {
        throw new Error(`Expected primary fill for ${civicId} wall`);
      }
      civicPrimaryWallFills.add(primaryFill);
    }
    expect(civicPrimaryWallFills.size).toBe(5);

    // Outdoor Clock Tower grass plot draws zero walls while keeping its centered tower and 8-tile flower-bed ring.
    expect(wallEntries.filter((w) => w.id.startsWith("wall:clock-tower:"))).toHaveLength(0);
    expect(entries.some((e) => e.id === "prop:clock-tower-tower")).toBe(true);
    expect(
      entries.filter((e) => e.id.startsWith("prop:clock-tower-flower-bed-")),
    ).toHaveLength(8);

    for (const entry of entries) {
      entry.node.destroy({ children: true });
    }
  });

  it("draws every FurnitureKind with its own procedural shape and 1 px #0F172A outline, desk monitor facing -x, chairs on desk/meeting seats, and benches on bench seats", () => {
    const allKinds: readonly FurnitureItem["kind"][] = [
      "desk",
      "meeting-table",
      "whiteboard",
      "plant",
      "water-cooler",
      "fountain",
      "bench-seat",
      "tree",
      "lamp-post",
      "flower-bed",
      "fridge",
      "stove",
      "counter",
      "bed",
      "nightstand",
      "sofa",
      "small-table",
      "mail-cubbies",
      "sorting-counter",
      "package-pile",
      "cafe-counter",
      "snack-counter",
      "food-counter",
      "cafe-table",
      "review-table",
      "stamp-desk",
      "bookshelf",
      "reading-table",
      "reading-chair",
      "clock-tower",
      "weight-rack",
      "treadmill",
      "weight-bench",
      "chair",
      "waiting-chair",
      "waiting-sofa",
      "usage-vault",
    ];
    expect(new Set(allKinds)).toEqual(new Set(Object.keys(ITEM_CATALOG)));

    const signatureByKind = new Map<FurnitureItem["kind"], string>();
    const fillsByKind = new Map<FurnitureItem["kind"], readonly number[]>();
    for (const kind of allKinds) {
      const item: FurnitureItem = {
        id: `test-${kind}`,
        kind,
        origin: { x: 2, y: 2 },
        footprint:
          kind === "usage-vault"
            ? { width: 4, height: 4 }
            : kind === "meeting-table" || kind === "fountain" || kind === "review-table"
              ? { width: 2, height: 2 }
              : kind === "bed"
                ? { width: 1, height: 2 }
                : kind === "sofa" ||
                    kind === "waiting-sofa" ||
                    kind === "whiteboard" ||
                    kind === "mail-cubbies" ||
                    kind === "package-pile" ||
                    kind === "bookshelf" ||
                    kind === "weight-rack"
                  ? { width: 2, height: 1 }
                  : { width: 1, height: 1 },
        facing:
          kind === "desk" ||
          kind === "sorting-counter" ||
          kind === "stamp-desk" ||
          kind === "treadmill" ||
          kind === "weight-bench"
            ? "west"
            : "south",
      };
      const g = new Graphics();
      drawFurnitureProp(g, item, UNIT_PROJECTION);
      const fills = fillColorsOf(g);
      const strokes = strokeColorsOf(g);
      expect(g.context.instructions.length, `Expected instructions for ${kind}`).toBeGreaterThan(0);
      expect(fills.length, `Expected fills for ${kind}`).toBeGreaterThan(0);
      expect(strokes, `Expected #0F172A outline for ${kind}`).toContain(PROP_OUTLINE_COLOR);
      signatureByKind.set(
        kind,
        `${g.context.instructions.length}|${fills.join(",")}|${strokes.join(",")}`,
      );
      fillsByKind.set(kind, fills);
      g.destroy();
    }

    // Every furniture kind has its own distinct procedural drawing (no fallbacks to existing props or generic boxes).
    expect(new Set(signatureByKind.values()).size).toBe(allKinds.length);

    // Distinct recognizable color cues for each of the civic and new role/decor furniture kinds.
    expect(fillsByKind.get("mail-cubbies")).toContain(0xf8fafc);
    expect(fillsByKind.get("mail-cubbies")).toContain(0x3b2618);
    expect(fillsByKind.get("sorting-counter")).toContain(0xd4a373);
    expect(fillsByKind.get("sorting-counter")).toContain(0xf8fafc);
    expect(fillsByKind.get("cafe-counter")).toContain(0xf5efe6);
    expect(fillsByKind.get("cafe-counter")).toContain(0xf59e0b);
    expect(fillsByKind.get("snack-counter")).toContain(0xf472b6);
    expect(fillsByKind.get("snack-counter")).toContain(0xe11d48);
    expect(fillsByKind.get("food-counter")).toContain(0x15803d);
    expect(fillsByKind.get("food-counter")).toContain(0xeab308);
    expect(fillsByKind.get("cafe-table")).toContain(0xfef3c7);
    expect(fillsByKind.get("cafe-table")).toContain(0x5c3a21);
    expect(fillsByKind.get("review-table")).toContain(0x1e6b5e);
    expect(fillsByKind.get("review-table")).toContain(0xbae6fd);
    expect(fillsByKind.get("stamp-desk")).toContain(0x22c55e);
    expect(fillsByKind.get("stamp-desk")).toContain(0xef4444);
    expect(fillsByKind.get("bookshelf")).toContain(0xb91c1c);
    expect(fillsByKind.get("bookshelf")).toContain(0x1d4ed8);
    expect(fillsByKind.get("reading-table")).toContain(0x166534);
    expect(fillsByKind.get("reading-table")).toContain(0x10b981);
    expect(fillsByKind.get("reading-chair")).toContain(0xa3324b);
    expect(fillsByKind.get("reading-chair")).toContain(0xfef3c7);
    expect(fillsByKind.get("waiting-chair")).toContain(0x5c4f7a);
    expect(fillsByKind.get("waiting-chair")).toContain(STATE_COLORS.waiting);
    expect(fillsByKind.get("waiting-sofa")).toContain(0x5c4f7a);
    expect(fillsByKind.get("waiting-sofa")).toContain(STATE_COLORS.waiting);
    expect(fillsByKind.get("clock-tower")).toContain(0xfefce8);
    expect(fillsByKind.get("clock-tower")).toContain(0xfbbf24);
    expect(fillsByKind.get("weight-rack")).toContain(0xdc2626);
    expect(fillsByKind.get("treadmill")).toContain(0x34d399);
    expect(fillsByKind.get("weight-bench")).toContain(0x14b8a6);

    // Desk draws cyan monitor screen/glow on the -x side toward the seated bot.
    const deskG = new Graphics();
    drawFurnitureProp(
      deskG,
      {
        id: "office-desk-1",
        kind: "desk",
        origin: { x: 3, y: 2 },
        footprint: { width: 1, height: 1 },
        facing: "west",
      },
      UNIT_PROJECTION,
    );
    const deskFills = fillColorsOf(deskG);
    expect(deskFills).toContain(0x38bdf8);
    expect(deskFills).toContain(0x7dd3fc);
    deskG.destroy();

    // Seat props draw office chairs, waiting chairs, and park benches with #0F172A outlines.
    for (const slot of FULL_CATALOG_TOWN_MAP.slots) {
      if (
        slot.kind !== "desk-seat" &&
        slot.kind !== "meeting-seat" &&
        slot.kind !== "bench-seat" &&
        slot.kind !== "ceo-chair-seat"
      ) {
        continue;
      }
      const g = new Graphics();
      drawSeatProp(g, slot, UNIT_PROJECTION);
      expect(fillColorsOf(g).length).toBeGreaterThan(0);
      expect(strokeColorsOf(g)).toContain(PROP_OUTLINE_COLOR);
      g.destroy();
    }

    // Full scene includes every furniture item, every office/meeting/waiting chair, and every park bench.
    const entries = buildEnvironmentSceneEntries(FULL_CATALOG_WORLD_LAYOUT, UNIT_PROJECTION);
    const propEntries = entries.filter((e) => e.id.startsWith("prop:"));
    const chairEntries = entries.filter((e) => e.id.startsWith("chair:"));
    const benchEntries = entries.filter((e) => e.id.startsWith("bench:"));

    const expectedChairCount = FULL_CATALOG_TOWN_MAP.slots.filter(
      (s) => s.kind === "desk-seat" || s.kind === "meeting-seat" || s.kind === "ceo-chair-seat",
    ).length;
    const expectedBenchCount = FULL_CATALOG_TOWN_MAP.slots.filter((s) => s.kind === "bench-seat").length;

    expect(propEntries).toHaveLength(FULL_CATALOG_TOWN_MAP.furniture.length);
    expect(chairEntries).toHaveLength(expectedChairCount);
    expect(benchEntries).toHaveLength(expectedBenchCount);

    for (const entry of entries) {
      entry.node.destroy({ children: true });
    }
  });
});

function indexOfSceneLabel(sceneLayer: Container, label: string): number {
  const idx = sceneLayer.children.findIndex((child) => child.label === label);
  if (idx < 0) {
    throw new Error(`Expected scene child with label "${label}"`);
  }
  return idx;
}

function assertBackWallsBehindInteriorBot(
  sceneLayer: Container,
  botLabel: string,
  tile: { readonly x: number; readonly y: number },
): void {
  const botIdx = indexOfSceneLabel(sceneLayer, botLabel);
  const botNode = sceneLayer.children[botIdx];
  if (botNode === undefined) {
    return;
  }
  const building = FULL_CATALOG_TOWN_MAP.buildings.find(
    (b) =>
      tile.x >= b.rect.x &&
      tile.x < b.rect.x + b.rect.width &&
      tile.y >= b.rect.y &&
      tile.y < b.rect.y + b.rect.height,
  );
  expect(building).toBeDefined();
  if (building === undefined) {
    return;
  }

  const botScreenX = botNode.position.x;
  for (const child of sceneLayer.children) {
    if (!child.label.startsWith(`wall:${building.id}:`)) {
      continue;
    }
    const parts = child.label.split(":");
    const edge = parts[2];
    const [wxStr, wyStr] = (parts[3] ?? "").split(",");
    const wx = Number(wxStr);
    const wy = Number(wyStr);
    const wallBounds = child.getLocalBounds();
    const wallMinX = child.position.x + wallBounds.minX;
    const wallMaxX = child.position.x + wallBounds.maxX;

    const behindOnAxis =
      (edge === "north" && wx <= tile.x) || (edge === "west" && wy <= tile.y);
    const overlapsScreenX = botScreenX >= wallMinX && botScreenX <= wallMaxX;

    if (behindOnAxis || overlapsScreenX) {
      expect(
        sceneLayer.getChildIndex(child),
        `Wall ${child.label} must draw behind interior bot ${botLabel}`,
      ).toBeLessThan(botIdx);
    }
  }
}

describe("unified depth-sorted scene and occlusion", () => {
  it("orders walls, props, chairs, benches, and avatars by compareDepthSortKeys and proves desk, chair, bed, and back-wall occlusion", () => {
    const assignedFullLayout = createWorldLayoutFromTownMap(
      compileTownSpec(withAssignedHomes(buildFullCatalogTownSpec(8), ["bot-sleeper"])),
    );
    const stage = new Container();
    const renderer = new WorldRenderer(stage, assignedFullLayout);

    try {
      renderer.resize(1440, 900);
      const projection = fitGridProjection(
        assignedFullLayout.cols,
        assignedFullLayout.rows,
        1440,
        900,
      );
      const { sceneLayer } = getLayers(stage);
      const baseTime = 1_700_000_000_000;

      const bots: readonly WorldBot[] = [
        makeTestBot({ id: "bot-worker", name: "Worker", state: "working" }),
        makeTestBot({
          id: "bot-c1",
          name: "CollabOne",
          state: "collaborating",
          peers: [{ kind: "bot", id: "bot-c2", name: "CollabTwo" }],
        }),
        makeTestBot({
          id: "bot-c2",
          name: "CollabTwo",
          state: "collaborating",
          peers: [{ kind: "bot", id: "bot-c1", name: "CollabOne" }],
        }),
        makeTestBot({ id: "bot-bench", name: "Bencher", state: "idle" }),
        makeTestBot({ id: "bot-sleeper", name: "Sleeper", state: "off" }),
      ];

      const snapshot = makeTestSnapshot(bots, baseTime);
      renderer.render(snapshot, baseTime);
      const view = buildWorldViewModel(snapshot, assignedFullLayout, projection, baseTime);
      const markerById = new Map(view.markers.map((m) => [m.id, m]));

      // 1. Entire unified sceneLayer is monotonically sorted by compareDepthSortKeys.
      expect(
        isSceneDepthSorted(
          sceneLayer,
          new Map(view.markers.map((m) => [m.id, m.tile])),
          undefined,
          FULL_CATALOG_TOWN_MAP,
        ),
      ).toBe(true);

      const indexOfLabel = (label: string): number => indexOfSceneLabel(sceneLayer, label);

      // 2. Working bot at desk seat: chair sits behind bot, desk occludes bot!
      const workerMarker = markerById.get("bot-worker");
      if (workerMarker === undefined) throw new Error("Expected worker marker");
      const deskSeat = FULL_CATALOG_TOWN_MAP.slots.find(
        (s) => s.kind === "desk-seat" && s.tile.x === workerMarker.tile.x && s.tile.y === workerMarker.tile.y,
      );
      const deskItem = FULL_CATALOG_TOWN_MAP.furniture.find(
        (f) => f.kind === "desk" && f.origin.x === workerMarker.tile.x + 1 && f.origin.y === workerMarker.tile.y,
      );
      expect(deskSeat).toBeDefined();
      expect(deskItem).toBeDefined();
      if (deskSeat !== undefined && deskItem !== undefined) {
        const chairIdx = indexOfLabel(`chair:${deskSeat.id}`);
        const workerIdx = indexOfLabel("bot:bot-worker");
        const deskIdx = indexOfLabel(`prop:${deskItem.id}`);
        expect(chairIdx).toBeLessThan(workerIdx);
        expect(workerIdx).toBeLessThan(deskIdx);
      }

      // 3. Collaborating bots at meeting table: chairs behind bots, meeting table occludes bots!
      const tableIdx = indexOfLabel("prop:office-meeting-table");
      for (const collabId of ["bot-c1", "bot-c2"]) {
        const marker = markerById.get(collabId);
        if (marker === undefined) throw new Error(`Expected marker for ${collabId}`);
        const meetingSeat = FULL_CATALOG_TOWN_MAP.slots.find(
          (s) => s.kind === "meeting-seat" && s.tile.x === marker.tile.x && s.tile.y === marker.tile.y,
        );
        expect(meetingSeat).toBeDefined();
        if (meetingSeat !== undefined) {
          const chairIdx = indexOfLabel(`chair:${meetingSeat.id}`);
          const botIdx = indexOfLabel(`bot:${collabId}`);
          expect(chairIdx).toBeLessThan(botIdx);
          expect(botIdx).toBeLessThan(tableIdx);
        }
      }

      // 4. Idle bot on park bench: bench sits behind bot!
      const benchMarker = markerById.get("bot-bench");
      if (benchMarker === undefined) throw new Error("Expected bench marker");
      const benchSlot = FULL_CATALOG_TOWN_MAP.slots.find(
        (s) => s.kind === "bench-seat" && s.tile.x === benchMarker.tile.x && s.tile.y === benchMarker.tile.y,
      );
      expect(benchSlot).toBeDefined();
      if (benchSlot !== undefined) {
        expect(indexOfLabel(`bench:${benchSlot.id}`)).toBeLessThan(indexOfLabel("bot:bot-bench"));
      }

      // 5. Off bot at bedside: bed occludes the bot at its bedside!
      const sleeperMarker = markerById.get("bot-sleeper");
      if (sleeperMarker === undefined) throw new Error("Expected sleeper marker");
      const bedItem = FULL_CATALOG_TOWN_MAP.furniture.find(
        (f) =>
          f.kind === "bed" &&
          f.origin.x === sleeperMarker.tile.x + 1 &&
          sleeperMarker.tile.y >= f.origin.y &&
          sleeperMarker.tile.y < f.origin.y + f.footprint.height,
      );
      expect(bedItem).toBeDefined();
      if (bedItem !== undefined) {
        expect(indexOfLabel("bot:bot-sleeper")).toBeLessThan(indexOfLabel(`prop:${bedItem.id}`));
      }

      // 6. Back walls never sit above any bot inside their building (checked for both Office and House).
      for (const botId of ["bot-worker", "bot-c1", "bot-c2", "bot-sleeper"]) {
        const marker = markerById.get(botId);
        if (marker === undefined) continue;
        assertBackWallsBehindInteriorBot(sceneLayer, `bot:${botId}`, marker.tile);
      }
    } finally {
      renderer.destroy();
    }
  });

  it("re-keys moving avatars from their current fractional tile during walking ticks without allocating Pixi nodes", () => {
    const stage = new Container();
    const { ticker, advance } = createManualTicker();
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT, ticker);

    try {
      const { sceneLayer } = getLayers(stage);
      const baseTime = 1_700_000_000_000;

      // Start working in the office (low depth), then walk to off at home (high depth).
      renderer.render(
        makeTestSnapshot(
          [makeTestBot({ id: "bot-walker", name: "Walker", state: "working" })],
          baseTime,
        ),
        baseTime,
      );
      const walkerIdxStart = sceneLayer.children.findIndex((c) => c.label === "bot:bot-walker");
      expect(walkerIdxStart).toBeGreaterThanOrEqual(0);
      const walkerNode = sceneLayer.children[walkerIdxStart];
      if (walkerNode === undefined) {
        throw new Error("Expected walker node");
      }

      renderer.render(
        makeTestSnapshot(
          [makeTestBot({ id: "bot-walker", name: "Walker", state: "off" })],
          baseTime + 5_000,
        ),
        baseTime + 5_000,
      );
      const initialChildSet = new Set(sceneLayer.children);
      const seenIndices = new Set<number>([sceneLayer.getChildIndex(walkerNode)]);

      // Advance partway through the walk (1000 ms in 50 ms steps): child index updates mid-walk with zero allocations.
      for (let i = 0; i < 20; i += 1) {
        advance(50);
        expect(new Set(sceneLayer.children)).toEqual(initialChildSet);
        seenIndices.add(sceneLayer.getChildIndex(walkerNode));
      }

      const walkerIdxMid = sceneLayer.getChildIndex(walkerNode);
      expect(walkerIdxMid).toBeGreaterThan(walkerIdxStart);
      expect(seenIndices.size).toBeGreaterThan(2);

      // Finish walk: lands at final bedside depth behind its bed.
      advance(7_000);
      const walkerIdxEnd = sceneLayer.getChildIndex(walkerNode);
      expect(walkerIdxEnd).toBeGreaterThan(walkerIdxMid);
    } finally {
      renderer.destroy();
      ticker.destroy();
    }
  });

  it("sorts civic building props, back walls, and interior avatars so front furniture occludes avatars behind it and back walls stay behind interior avatars", () => {
    const sceneLayer = new Container();
    const envEntries = buildEnvironmentSceneEntries(FULL_CATALOG_WORLD_LAYOUT, UNIT_PROJECTION);
    const civicSlotKinds = new Set<string>([
      "post-spot",
      "cafe-seat",
      "review-seat",
      "library-seat",
      "clock-spot",
      "gym-spot",
    ]);
    const civicSlots = FULL_CATALOG_TOWN_MAP.slots.filter((slot) => civicSlotKinds.has(slot.kind));
    expect(civicSlots.length).toBeGreaterThanOrEqual(36);

    const botEntries: SceneEntry[] = [];
    const botTileById = new Map<string, { readonly x: number; readonly y: number }>();
    for (const slot of civicSlots) {
      const botNode = new Container({ label: `bot:${slot.id}` });
      const pos = tileToScreen(slot.tile, UNIT_PROJECTION);
      botNode.position.set(pos.x, pos.y);
      botTileById.set(slot.id, slot.tile);
      botEntries.push({
        id: `bot:${slot.id}`,
        node: botNode,
        depthKey: depthSortKey({ kind: "avatar", tile: slot.tile }),
      });
    }

    const allEntries: SceneEntry[] = [...envEntries, ...botEntries];
    for (const entry of allEntries) {
      sceneLayer.addChild(entry.node);
    }

    try {
      sortSceneEntries(sceneLayer, allEntries);
      expect(isSceneDepthSorted(sceneLayer, botTileById, undefined, FULL_CATALOG_TOWN_MAP)).toBe(true);
      const idx = (label: string): number => indexOfSceneLabel(sceneLayer, label);

      // 1. Post Office: mail-cubbies and package-pile sit behind bots; sorting-counter (+x) occludes bot behind it.
      expect(idx("prop:post-office-cubbies")).toBeLessThan(idx("bot:post-office-spot-1"));
      expect(idx("prop:post-office-package-pile")).toBeLessThan(idx("bot:post-office-spot-4"));
      expect(idx("bot:post-office-spot-1")).toBeLessThan(idx("prop:post-office-counter-1"));

      // 2. Café: snack/food counters (-y) sit behind bots; cafe-table (+y and +x) occludes bots behind it.
      expect(idx("prop:cafe-snack-counter")).toBeLessThan(idx("bot:cafe-seat-1"));
      expect(idx("prop:cafe-food-counter")).toBeLessThan(idx("bot:cafe-seat-7"));
      expect(idx("bot:cafe-seat-1")).toBeLessThan(idx("prop:cafe-table-1"));
      expect(idx("bot:cafe-seat-4")).toBeLessThan(idx("prop:cafe-table-1"));

      // 3. Review Desk: review-table occludes bots on its north/west seats; stamp-desk occludes bots on its west seats.
      expect(idx("bot:review-desk-seat-1")).toBeLessThan(idx("prop:review-desk-review-table"));
      expect(idx("bot:review-desk-seat-3")).toBeLessThan(idx("prop:review-desk-review-table"));
      expect(idx("prop:review-desk-review-table")).toBeLessThan(idx("bot:review-desk-seat-5"));
      expect(idx("bot:review-desk-seat-5")).toBeLessThan(idx("prop:review-desk-stamp-desk-1"));

      // 4. Library: bookshelves sit behind standing bots; front reading chairs (+y) occlude bots behind them.
      expect(idx("prop:library-bookshelf-1")).toBeLessThan(idx("bot:library-seat-1"));
      expect(idx("bot:library-seat-1")).toBeLessThan(idx("prop:library-reading-chair-1"));
      expect(idx("prop:library-bookshelf-3")).toBeLessThan(idx("bot:library-seat-5"));

      // 5. Clock Tower: centered 1x1 tower sits behind front spots; flower-bed ring sorts between rear and front spots.
      expect(idx("prop:clock-tower-tower")).toBeLessThan(idx("bot:clock-tower-spot-1"));
      expect(idx("prop:clock-tower-tower")).toBeLessThan(idx("bot:clock-tower-spot-3"));
      expect(idx("bot:clock-tower-spot-5")).toBeLessThan(idx("prop:clock-tower-flower-bed-3"));
      expect(idx("prop:clock-tower-flower-bed-8")).toBeLessThan(idx("bot:clock-tower-spot-2"));

      // 6. Gym: weight racks behind north spots; treadmills and weight benches (+x) occlude bots exercising behind them.
      expect(idx("prop:gym-weight-rack-1")).toBeLessThan(idx("bot:gym-spot-1"));
      expect(idx("bot:gym-spot-3")).toBeLessThan(idx("prop:gym-treadmill-1"));
      expect(idx("bot:gym-spot-4")).toBeLessThan(idx("prop:gym-weight-bench-1"));

      // 7. Back walls (north & west) never draw above an avatar standing on any slot inside its walled civic building.
      // Outdoor Clock Tower has no walls at all.
      expect(sceneLayer.children.some((child) => child.label.startsWith("wall:clock-tower:"))).toBe(
        false,
      );
      for (const slot of civicSlots) {
        if (slot.kind === "clock-spot") {
          continue;
        }
        assertBackWallsBehindInteriorBot(sceneLayer, `bot:${slot.id}`, slot.tile);
      }
    } finally {
      sceneLayer.destroy({ children: true });
    }
  });
});

describe("world scale consistency", () => {
  it("scales floors, walls, props, pixel-art sprites, and procedural avatars together by tileWidth/64 while keeping labels, signs, and HUD unscaled", async () => {
    const humanBody: AvatarBodyKey = { race: "human", sex: "male", build: "medium" };
    const humanRect = { minX: 18, maxX: 46, minY: 21, maxY: 74 } as const;
    const harness = createControlledSpriteCache({
      [formatAvatarBodyId(humanBody)]: humanRect,
    });
    const spriteApp: AvatarAppearance = {
      ...humanBody,
      height: "medium",
      hair: "brown",
      skin: "fair",
      clothing: "teal",
    };
    const proceduralApp: AvatarAppearance = {
      race: "dwarf",
      sex: "male",
      height: "medium",
      build: "stocky",
      hair: "red",
      skin: "tan",
      clothing: "crimson",
    };
    await harness.preloadAppearance(spriteApp);

    const stage = new Container();
    const renderer = new WorldRenderer(
      stage,
      DEFAULT_WORLD_LAYOUT,
      undefined,
      undefined,
      harness.cache,
    );

    try {
      const baseTime = 1_700_000_000_000;
      const snapshot = makeTestSnapshot(
        [
          makeTestBot({ id: "bot-sprite", name: "SpriteBot", state: "working", appearance: spriteApp }),
          makeTestBot({ id: "bot-proc", name: "ProcBot", state: "idle", appearance: proceduralApp }),
        ],
        baseTime,
      );

      // Measure at 1200x800 and 1920x1200 where world scale stays in the normal interactive range.
      renderer.resize(1200, 800);
      renderer.render(snapshot, baseTime);

      const footerHeight1 = renderer.getFooterHeight();
      const proj1 = fitGridProjection(
        DEFAULT_WORLD_LAYOUT.cols,
        DEFAULT_WORLD_LAYOUT.rows,
        1200,
        800 - footerHeight1,
      );
      const proj2 = fitGridProjection(
        DEFAULT_WORLD_LAYOUT.cols,
        DEFAULT_WORLD_LAYOUT.rows,
        1920,
        1200 - footerHeight1,
      );
      const s1 = worldScaleForProjection(proj1);
      const s2 = worldScaleForProjection(proj2);
      const ratio = s2 / s1;
      expect(ratio).toBeGreaterThan(1.4);

      const { root, floorLayer, sceneLayer, signLayer, labelLayer, hudLayer } = getLayers(stage);
      // Hover a labeled region so its unscaled sign is visible across both viewport sizes.
      const hoveredZoneTile = DEFAULT_WORLD_LAYOUT.zones[0]?.tiles[0];
      if (hoveredZoneTile === undefined) {
        throw new Error("Expected a default zone tile to hover");
      }
      hoverRendererTile(root, renderer, hoveredZoneTile);

      const measure = () => {
        const floorG = floorLayer.children[0];
        const wall = sceneLayer.children.find((c) => c.label === "wall:freeform:north:3,1");
        const desk = sceneLayer.children.find((c) => c.label === "prop:office-desks-desk-1");
        const spriteBot = sceneLayer.children.find((c) => c.label === "bot:bot-sprite");
        const procBot = sceneLayer.children.find((c) => c.label === "bot:bot-proc");
        const sign = signLayer.children[0];
        const nameLabel = labelLayer.children.find(
          (c): c is Text => c instanceof Text && c.text === "SpriteBot",
        );
        const hudPanel = hudLayer.children[0];
        const hudTitle = hudLayer.children[1];
        if (
          !(floorG instanceof Graphics) ||
          !(wall instanceof Graphics) ||
          !(desk instanceof Graphics) ||
          !(spriteBot instanceof Container) ||
          !(procBot instanceof Container) ||
          !(sign instanceof Container) ||
          nameLabel === undefined ||
          !(hudPanel instanceof Graphics) ||
          !(hudTitle instanceof Text)
        ) {
          throw new Error("Expected scene, sign, label, and HUD nodes for world-scale measurement");
        }
        const spriteAvatarRoot = spriteBot.children[1];
        const procAvatarRoot = procBot.children[1];
        if (!(spriteAvatarRoot instanceof Container) || !(procAvatarRoot instanceof Container)) {
          throw new Error("Expected avatar containers");
        }
        const sprite = spriteAvatarRoot.children[6];
        const procBody = procAvatarRoot.children[1];
        const signBg = sign.children[0];
        const signText = sign.children[1];
        if (
          !(sprite instanceof Sprite) ||
          !(procBody instanceof Graphics) ||
          !(signBg instanceof Graphics) ||
          !(signText instanceof Text)
        ) {
          throw new Error("Expected sprite, procedural body, and sign children");
        }
        return {
          floorWidth: floorG.getLocalBounds().width,
          wallHeight: wall.getLocalBounds().height,
          deskWidth: desk.getLocalBounds().width,
          spriteScale: sprite.scale.x,
          spriteTexture: sprite.texture,
          procBodyWidth: procBody.getLocalBounds().width,
          procAvatarHeight: procAvatarRoot.getLocalBounds().height,
          labelFontSize: Number(nameLabel.style.fontSize),
          signWidth: signBg.getLocalBounds().width,
          signHeight: signBg.getLocalBounds().height,
          signFontSize: Number(signText.style.fontSize),
          hudPanelWidth: hudPanel.getLocalBounds().width,
          hudPanelHeight: hudPanel.getLocalBounds().height,
          hudTitleFontSize: Number(hudTitle.style.fontSize),
        };
      };

      const m1 = measure();
      renderer.resize(1920, 1200);
      const m2 = measure();

      // World geometry and both sprite + procedural avatars scale together by s2 / s1.
      // (1 px constant #0F172A stroke adds constant miter padding — sqrt(5) px across a 2:1 diamond.)
      const diamondStrokeWidth = Math.hypot(1, 2);
      expect((m2.floorWidth - 1) / (m1.floorWidth - 1)).toBeCloseTo(ratio, 2);
      expect(m2.wallHeight / m1.wallHeight).toBeCloseTo(ratio, 1);
      expect((m2.deskWidth - diamondStrokeWidth) / (m1.deskWidth - diamondStrokeWidth)).toBeCloseTo(
        ratio,
        3,
      );
      expect(m2.spriteScale / m1.spriteScale).toBeCloseTo(ratio, 5);
      expect(m2.spriteTexture).toBe(m1.spriteTexture);
      expect((m2.procBodyWidth - 1) / (m1.procBodyWidth - 1)).toBeCloseTo(ratio, 1);
      expect(m2.procAvatarHeight / m1.procAvatarHeight).toBeGreaterThan(ratio * 0.9);
      expect(m2.procAvatarHeight / m1.procAvatarHeight).toBeLessThan(ratio * 1.05);

      // Labels, zone signs, and HUD text/height do NOT scale; the footer spans full window width.
      expect(m2.labelFontSize).toBe(m1.labelFontSize);
      expect(m2.signWidth).toBe(m1.signWidth);
      expect(m2.signHeight).toBe(m1.signHeight);
      expect(m2.signFontSize).toBe(m1.signFontSize);
      expect(m1.hudPanelWidth).toBe(1200);
      expect(m2.hudPanelWidth).toBe(1920);
      expect(m2.hudPanelHeight).toBe(m1.hudPanelHeight);
      expect(m2.hudTitleFontSize).toBe(m1.hudTitleFontSize);
    } finally {
      renderer.destroy();
      harness.destroy();
    }
  });
});

describe("office campus and post office drawing", () => {
  it("shares the office floor border across campus floors while keeping wing accents distinct and trimming the covered corridor", () => {
    const campusFloors: readonly FloorKind[] = [
      "office-carpet",
      "corridor-carpet",
      "review-carpet",
    ];
    const primaryFills = new Set<number>();

    for (const kind of campusFloors) {
      const g = new Graphics();
      drawTownFloors(g, singleFloorLayout(kind), UNIT_PROJECTION);
      const fills = fillColorsOf(g);
      const strokes = strokeColorsOf(g);
      expect(strokes, `${kind} should share CAMPUS_FLOOR_BORDER_COLOR`).toContain(
        CAMPUS_FLOOR_BORDER_COLOR,
      );
      if (kind === "corridor-carpet") {
        expect(strokes).toContain(CAMPUS_TRIM_ACCENT_COLOR);
      }
      const primary = fills[0];
      expect(primary).toBeDefined();
      if (primary !== undefined) {
        primaryFills.add(primary);
      }
      g.destroy();
    }
    expect(primaryFills.size).toBe(campusFloors.length);

    // Full town floor layer draws the raised covered-walkway curb across the street y9..10.
    const fullFloorG = new Graphics();
    drawTownFloors(fullFloorG, FULL_CATALOG_WORLD_LAYOUT, UNIT_PROJECTION);
    const fullFloorStrokes = strokeColorsOf(fullFloorG);
    expect(fullFloorStrokes).toContain(0x94a3b8);
    expect(fullFloorStrokes).toContain(0xcbd5e1);
    fullFloorG.destroy();
  });

  it("draws doorway frames, low interior partitions (<= 20 px), and covered-link trim that never occlude corridor avatars", () => {
    const entries = buildEnvironmentSceneEntries(FULL_CATALOG_WORLD_LAYOUT, UNIT_PROJECTION);
    const doorwayEntries = entries.filter((e) => e.id.startsWith("doorway:"));
    const partitionEntries = entries.filter((e) => e.id.startsWith("partition:"));
    const linkEntries = entries.filter((e) => e.id.startsWith("link:"));

    // One doorway frame per tile in map.campus.doorwayTiles: (6,8) and (7,15).
    expect(doorwayEntries.map((e) => e.id).sort()).toEqual([
      "doorway:office:north:6,8",
      "doorway:review-desk:west:7,15",
    ]);

    // Low interior partition flanks the corridor on the Review Desk edge except doorway row y15.
    expect(partitionEntries.map((e) => e.id).sort()).toEqual([
      "partition:review-desk:west:7,12",
      "partition:review-desk:west:7,13",
      "partition:review-desk:west:7,14",
      "partition:review-desk:west:7,16",
    ]);

    // Covered link canopy & trim spans the exterior corridor rows y8..11 (including street y9..10).
    expect(linkEntries.map((e) => e.id).sort()).toEqual([
      "link:corridor:west:6,10",
      "link:corridor:west:6,11",
      "link:corridor:west:6,8",
      "link:corridor:west:6,9",
    ]);

    const halfH = UNIT_PROJECTION.tileHeight / 2;
    // Every low interior partition rises <= 20 px above the tile diamond apex at unit scale.
    for (const partition of partitionEntries) {
      if (!(partition.node instanceof Graphics)) {
        throw new Error(`Expected Graphics for ${partition.id}`);
      }
      expect(strokeColorsOf(partition.node)).toContain(PROP_OUTLINE_COLOR);
      const bounds = partition.node.getLocalBounds();
      const riseAboveApex = -halfH - bounds.minY;
      expect(riseAboveApex).toBeGreaterThan(0);
      expect(riseAboveApex).toBeLessThanOrEqual(20);
      expect(riseAboveApex).toBeLessThan(CUTAWAY_WALL_HEIGHT);
    }

    // Wing doorway frame also stays <= 20 px above the diamond apex so corridor tiles stay visible.
    const reviewDoorId = "doorway:review-desk:west:7,15";
    const reviewDoor = doorwayEntries.find((e) => e.id === reviewDoorId);
    if (reviewDoor === undefined || !(reviewDoor.node instanceof Graphics)) {
      throw new Error(`Expected Graphics for ${reviewDoorId}`);
    }
    expect(strokeColorsOf(reviewDoor.node)).toContain(PROP_OUTLINE_COLOR);
    const reviewDoorRise = -halfH - reviewDoor.node.getLocalBounds().minY;
    expect(reviewDoorRise).toBeGreaterThan(0);
    expect(reviewDoorRise).toBeLessThanOrEqual(20);

    // Covered link segments stay strictly behind avatars walking along the corridor y8..16.
    const sceneLayer = new Container();
    const corridorBots: SceneEntry[] = [];
    const botTileById = new Map<string, { readonly x: number; readonly y: number }>();
    for (let y = 8; y <= 16; y += 1) {
      const id = `corridor-${y}`;
      const tile = { x: 6, y };
      const node = new Container({ label: `bot:${id}` });
      const pos = tileToScreen(tile, UNIT_PROJECTION);
      node.position.set(pos.x, pos.y);
      botTileById.set(id, tile);
      corridorBots.push({
        id: `bot:${id}`,
        node,
        depthKey: depthSortKey({ kind: "avatar", tile }),
      });
    }

    const allEntries: SceneEntry[] = [...entries, ...corridorBots];
    for (const entry of allEntries) {
      sceneLayer.addChild(entry.node);
    }

    try {
      sortSceneEntries(sceneLayer, allEntries);
      expect(isSceneDepthSorted(sceneLayer, botTileById, undefined, FULL_CATALOG_TOWN_MAP)).toBe(true);
      for (const y of [8, 9, 10, 11]) {
        expect(indexOfSceneLabel(sceneLayer, `link:corridor:west:6,${y}`)).toBeLessThan(
          indexOfSceneLabel(sceneLayer, `bot:corridor-${y}`),
        );
      }
      expect(indexOfSceneLabel(sceneLayer, "doorway:office:north:6,8")).toBeLessThan(
        indexOfSceneLabel(sceneLayer, "bot:corridor-8"),
      );
      expect(indexOfSceneLabel(sceneLayer, "bot:corridor-15")).toBeLessThan(
        indexOfSceneLabel(sceneLayer, "doorway:review-desk:west:7,15"),
      );
    } finally {
      sceneLayer.destroy({ children: true });
    }
  });

  it("draws Post Office parcel pile, post counter with brass bell/scale, parcel shelves, and postal wall palette", () => {
    const drawProp = (item: FurnitureItem): { readonly fills: number[]; readonly strokes: number[]; readonly instructions: number } => {
      const g = new Graphics();
      drawFurnitureProp(g, item, UNIT_PROJECTION);
      const result = {
        fills: fillColorsOf(g),
        strokes: strokeColorsOf(g),
        instructions: g.context.instructions.length,
      };
      g.destroy();
      return result;
    };

    const pile = drawProp({
      id: "post-office-package-pile",
      kind: "package-pile",
      origin: { x: 20, y: 12 },
      footprint: { width: 2, height: 1 },
      facing: "south",
    });
    // Stacked kraft boxes + tape + twine + blank white label tags (no placeholder 2-box stub).
    expect(pile.fills).toContain(0xd4a373);
    expect(pile.fills).toContain(0xc99663);
    expect(pile.fills).toContain(0xfef3c7);
    expect(pile.fills).toContain(0xf8fafc);
    expect(pile.strokes).toContain(0x785634);
    expect(pile.strokes).toContain(PROP_OUTLINE_COLOR);
    expect(pile.instructions).toBeGreaterThan(30);

    const counter = drawProp({
      id: "post-office-counter-1",
      kind: "sorting-counter",
      origin: { x: 19, y: 13 },
      footprint: { width: 1, height: 1 },
      facing: "west",
    });
    // Post counter carries postal-navy apron, brass bell/scale, silver weighing pan, and parcel.
    expect(counter.fills).toContain(POST_OFFICE_ACCENT_COLOR);
    expect(counter.fills).toContain(0xfbbf24);
    expect(counter.fills).toContain(0xe2e8f0);
    expect(counter.fills).toContain(0xd4a373);
    expect(counter.fills).toContain(0xf8fafc);

    const shelves = drawProp({
      id: "post-office-cubbies",
      kind: "mail-cubbies",
      origin: { x: 18, y: 12 },
      footprint: { width: 2, height: 1 },
      facing: "south",
    });
    // Parcel shelves packed with kraft brown boxes, tape/twine, and blank tags.
    expect(shelves.fills).toContain(0x3b2618);
    expect(shelves.fills).toContain(0xd4a373);
    expect(shelves.fills).toContain(0xc99663);
    expect(shelves.fills).toContain(0xf8fafc);
    expect(shelves.strokes).toContain(0xfef3c7);
    expect(shelves.strokes).toContain(0x785634);

    // Package pile fill levels grow monotonically from empty pallet (0) through 1, 2, 3.
    expect(packagePileLevel(0)).toBe(0);
    expect(packagePileLevel(1)).toBe(1);
    expect(packagePileLevel(3)).toBe(2);
    expect(packagePileLevel(4)).toBe(3);
    const pileCounts: number[] = [];
    for (const level of [0, 1, 2, 3] as const) {
      const g = new Graphics();
      drawPackagePileProp(g, UNIT_PROJECTION, level);
      pileCounts.push(g.context.instructions.length);
      if (level === 0) {
        expect(fillColorsOf(g)).not.toContain(0xd4a373);
      }
      g.destroy();
    }
    expect(pileCounts[0] ?? 0).toBeLessThan(pileCounts[1] ?? 0);
    expect(pileCounts[1] ?? 0).toBeLessThan(pileCounts[2] ?? 0);
    expect(pileCounts[2] ?? 0).toBeLessThan(pileCounts[3] ?? 0);

    // Animated parcel sprite draws ground shadow and kraft box with packing tape.
    const parcelShadow = new Graphics();
    const parcelBox = new Graphics();
    drawParcelSpriteLayers(parcelShadow, parcelBox, UNIT_PROJECTION);
    expect(fillColorsOf(parcelShadow).length).toBeGreaterThan(0);
    expect(fillColorsOf(parcelBox)).toContain(0xd4a373);
    expect(fillColorsOf(parcelBox)).toContain(0xfef3c7);
    parcelShadow.destroy();
    parcelBox.destroy();

    // Post Office walls carry the postal-navy top cap accent.
    const entries = buildEnvironmentSceneEntries(FULL_CATALOG_WORLD_LAYOUT, UNIT_PROJECTION);
    try {
      const postWall = entries.find((e) => e.id === "wall:post-office:north:18,12");
      if (postWall === undefined || !(postWall.node instanceof Graphics)) {
        throw new Error("Expected Post Office north wall");
      }
      expect(fillColorsOf(postWall.node)).toContain(POST_OFFICE_ACCENT_COLOR);
    } finally {
      for (const entry of entries) {
        entry.node.destroy({ children: true });
      }
    }
  });

  function wholeMapFitProjection(
    cols: number,
    rows: number,
    viewport: ViewportSize,
  ): GridProjection {
    const base = fitGridProjection(cols, rows, viewport.width, viewport.height);
    const bounds = computeGridWorldBounds(cols, rows, base);
    const fitCamera = clampCameraPan({ zoom: 0, panX: 0, panY: 0 }, bounds, viewport);
    return applyCameraToProjection(base, fitCamera);
  }

  function roomScreenBounds(rect: TileRect, projection: GridProjection): LabelRect {
    const corners = [
      { x: rect.x, y: rect.y },
      { x: rect.x + rect.width - 1, y: rect.y },
      { x: rect.x, y: rect.y + rect.height - 1 },
      { x: rect.x + rect.width - 1, y: rect.y + rect.height - 1 },
    ];
    const pts = corners.flatMap((tile) => tileDiamondPoints(tile, projection));
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
  }

  function centerDistance(a: LabelRect, b: LabelRect): number {
    return Math.hypot(
      a.x + a.width / 2 - (b.x + b.width / 2),
      a.y + a.height / 2 - (b.y + b.height / 2),
    );
  }

  function rectEdgeDistance(a: LabelRect, b: LabelRect): number {
    const dx = Math.max(0, a.x - (b.x + b.width), b.x - (a.x + a.width));
    const dy = Math.max(0, a.y - (b.y + b.height), b.y - (a.y + a.height));
    return Math.hypot(dx, dy);
  }

  function assertRectInsideViewport(
    rect: LabelRect,
    viewport: ViewportSize,
    label: string,
  ): void {
    expect(rect.x, `${label} left edge outside viewport`).toBeGreaterThanOrEqual(0);
    expect(rect.y, `${label} top edge outside viewport`).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.width, `${label} right edge outside viewport`).toBeLessThanOrEqual(
      viewport.width,
    );
    expect(rect.y + rect.height, `${label} bottom edge outside viewport`).toBeLessThanOrEqual(
      viewport.height,
    );
  }

  function assertTownSignsClear(
    layout: ReturnType<typeof createWorldLayoutFromTownMap>,
    projection: GridProjection,
    context: string,
    viewport?: ViewportSize,
  ): ReturnType<typeof buildZoneLabels> {
    const signs = buildZoneLabels(layout, projection, viewport);
    const entries = buildEnvironmentSceneEntries(layout, projection);
    try {
      const corridorRects: LabelRect[] = rectTiles(layout.townMap.campus.corridorRect).map(
        (tile) => {
          const pts = tileDiamondPoints(tile, projection);
          const minX = Math.min(pts[0].x, pts[1].x, pts[2].x, pts[3].x);
          const maxX = Math.max(pts[0].x, pts[1].x, pts[2].x, pts[3].x);
          const minY = Math.min(pts[0].y, pts[1].y, pts[2].y, pts[3].y);
          const maxY = Math.max(pts[0].y, pts[1].y, pts[2].y, pts[3].y);
          return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
        },
      );
      const wallRects: LabelRect[] = entries
        .filter((entry) => entry.id.startsWith("wall:"))
        .map((wall) => {
          const bounds = wall.node.getLocalBounds();
          return {
            x: wall.node.position.x + bounds.minX,
            y: wall.node.position.y + bounds.minY,
            width: bounds.width,
            height: bounds.height,
          };
        });

      for (let i = 0; i < signs.length; i += 1) {
        const sign = signs[i];
        if (sign === undefined) continue;
        for (let j = i + 1; j < signs.length; j += 1) {
          const other = signs[j];
          if (other !== undefined) {
            expect(
              rectsIntersect(sign.rect, other.rect),
              `${context}: "${sign.text}" (${sign.id}) overlaps "${other.text}" (${other.id})`,
            ).toBe(false);
          }
        }
        for (const corridorRect of corridorRects) {
          expect(
            rectsIntersect(sign.rect, corridorRect),
            `${context}: "${sign.text}" (${sign.id}) overlaps corridor`,
          ).toBe(false);
        }
        for (const wallRect of wallRects) {
          expect(
            rectsIntersect(sign.rect, wallRect),
            `${context}: "${sign.text}" (${sign.id}) overlaps wall`,
          ).toBe(false);
        }
      }
      return signs;
    } finally {
      for (const entry of entries) {
        entry.node.destroy({ children: true });
      }
    }
  }

  it("places Office, Review Desk, Café, Post Office, and Home signs clear of walls, corridor, and each other while framing the generated map", () => {
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 960, height: 640 },
    ] as const) {
      const projection = fitGridProjection(
        FULL_CATALOG_WORLD_LAYOUT.cols,
        FULL_CATALOG_WORLD_LAYOUT.rows,
        viewport.width,
        viewport.height,
      );
      const signs = assertTownSignsClear(
        FULL_CATALOG_WORLD_LAYOUT,
        projection,
        `${viewport.width}x${viewport.height}`,
        viewport,
      );

      // Row-0 homes (Home 1 x1..8, Home 2 x11..18, Home 3 x21..28 at y20..27),
      // row-1 home (Home 4 x1..8 at y30..37), and civic buildings (Post Office x18..22, Café x24..28 at y12..16) sit in order.
      const officeSign = signs.find((s) => s.id === "office-desks");
      const home1Sign = signs.find((s) => s.id === "home-1");
      const home2Sign = signs.find((s) => s.id === "home-2");
      const home3Sign = signs.find((s) => s.id === "home-3");
      const home4Sign = signs.find((s) => s.id === "home-4");
      const reviewSign = signs.find((s) => s.id === "review-desk");
      const postSign = signs.find((s) => s.id === "post-office");
      const cafeSign = signs.find((s) => s.id === "cafe");
      expect(officeSign?.text).toBe("Office");
      expect(home1Sign?.text).toBe("Home 1");
      expect(home2Sign?.text).toBe("Home 2");
      expect(home3Sign?.text).toBe("Home 3");
      expect(home4Sign?.text).toBe("Home 4");
      expect(reviewSign?.text).toBe("Review Desk");
      expect(postSign?.text).toBe("Post Office");
      expect(cafeSign?.text).toBe("Café");
      if (
        officeSign !== undefined &&
        home1Sign !== undefined &&
        home2Sign !== undefined &&
        home3Sign !== undefined &&
        home4Sign !== undefined &&
        reviewSign !== undefined &&
        postSign !== undefined &&
        cafeSign !== undefined
      ) {
        expect(home1Sign.rect.x).toBeLessThan(home2Sign.rect.x);
        expect(home2Sign.rect.x).toBeLessThan(home3Sign.rect.x);
        expect(home4Sign.rect.x).toBeLessThan(home1Sign.rect.x);
        expect(home1Sign.rect.y).toBeGreaterThan(officeSign.rect.y);
        expect(home2Sign.rect.y).toBeGreaterThan(reviewSign.rect.y);
        expect(home4Sign.rect.y).toBeGreaterThan(home1Sign.rect.y);

        // Post Office stays near its own room (x18..22, y12..16), east of Review Desk and north of residential plots.
        const postRoom = FULL_CATALOG_WORLD_LAYOUT.townMap.rooms.find(
          (room) => room.id === "post-office",
        );
        expect(postRoom).toBeDefined();
        if (postRoom !== undefined) {
          const postBounds = roomScreenBounds(postRoom.rect, projection);
          expect(rectEdgeDistance(postSign.rect, postBounds)).toBeLessThanOrEqual(
            Math.max(85, projection.tileWidth * 3.5),
          );
          if (viewport.width === 1440) {
            for (const otherRoom of FULL_CATALOG_WORLD_LAYOUT.townMap.rooms) {
              if (otherRoom.id === "post-office" || otherRoom.type === "corridor") {
                continue;
              }
              const otherBounds = roomScreenBounds(otherRoom.rect, projection);
              expect(
                centerDistance(postSign.rect, postBounds),
                `1440x900: Post Office sign closer to ${otherRoom.id} than Post Office`,
              ).toBeLessThan(centerDistance(postSign.rect, otherBounds));
            }
          }
        }
        expect(postSign.rect.x).toBeGreaterThan(reviewSign.rect.x);
        expect(postSign.rect.y).toBeLessThan(home2Sign.rect.y);

        // Café sits at its SE front (x24..28, y12..16), east of Post Office and north of Home 3.
        expect(cafeSign.rect.x).toBeGreaterThan(postSign.rect.x);
        expect(cafeSign.rect.y).toBeLessThan(home3Sign.rect.y);
      }
    }

    // Camera fit/reset on WorldRenderer frames the full generated map and returns to exact fit after zoom+pan.
    const stage = new Container();
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT);
    try {
      renderer.resize(1440, 900);
      expect(renderer.getCamera()).toEqual({ zoom: 1, panX: 0, panY: 0 });
      renderer.zoomAt(1.8, { x: 500, y: 350 });
      expect(renderer.getCamera().zoom).toBeCloseTo(1.8, 5);
      renderer.resetCamera();
      expect(renderer.getCamera()).toEqual({ zoom: 1, panX: 0, panY: 0 });
    } finally {
      renderer.destroy();
    }
  });

  it("places the 4 default 24x24 town signs (Office, Park, Café, Home 1) clear of walls and each other at 1440x900 and 960x640", () => {
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 960, height: 640 },
    ] as const) {
      const projection = fitGridProjection(
        DEFAULT_WORLD_LAYOUT.cols,
        DEFAULT_WORLD_LAYOUT.rows,
        viewport.width,
        viewport.height,
      );
      const signs = assertTownSignsClear(
        DEFAULT_WORLD_LAYOUT,
        projection,
        `default 24x24 @ ${viewport.width}x${viewport.height}`,
        viewport,
      );
      expect(signs.map((s) => s.text).sort()).toEqual(["Café", "Home 1", "Office", "Park"]);
    }
  });

  it.each([1, 8, 13, 30])(
    "keeps all Home signs clear of walls, corridor, and each other at 1440x900 and 960x640 for %i homes",
    (homeCount) => {
      const layout = buildFullCatalogWorldLayout(homeCount);
      const expectedHomes = homeCount;

      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 960, height: 640 },
      ] as const) {
        const projection = fitGridProjection(layout.cols, layout.rows, viewport.width, viewport.height);
        const signs = assertTownSignsClear(
          layout,
          projection,
          `${homeCount} homes @ ${viewport.width}x${viewport.height}`,
          viewport,
        );

        const homeSigns = signs.filter((sign) => sign.id.startsWith("home-"));
        expect(homeSigns).toHaveLength(expectedHomes);
        for (let i = 1; i <= expectedHomes; i += 1) {
          expect(homeSigns.some((sign) => sign.text === `Home ${i}`)).toBe(true);
        }
      }
    },
  );

  it("keeps marker labels and zone signs clear at 1440x900 and 960x640 with Meeting Room collaborators, Review Desk visitors, and Post Office visitors", () => {
    const bots: readonly WorldBot[] = [
      makeTestBot({
        id: "bot-m1",
        name: "MeetOne",
        state: "collaborating",
        peers: [{ kind: "bot", id: "bot-m2", name: "MeetTwo" }],
      }),
      makeTestBot({
        id: "bot-m2",
        name: "MeetTwo",
        state: "collaborating",
        peers: [{ kind: "bot", id: "bot-m1", name: "MeetOne" }],
      }),
      makeTestBot({
        id: "bot-m3",
        name: "MeetThree",
        state: "collaborating",
        peers: [{ kind: "bot", id: "bot-m4", name: "MeetFour" }],
      }),
      makeTestBot({
        id: "bot-m4",
        name: "MeetFour",
        state: "collaborating",
        peers: [{ kind: "bot", id: "bot-m3", name: "MeetThree" }],
      }),
      makeTestBot({
        id: "bot-m5",
        name: "MeetFive",
        state: "collaborating",
        peers: [{ kind: "bot", id: "bot-m6", name: "MeetSix" }],
      }),
      makeTestBot({
        id: "bot-m6",
        name: "MeetSix",
        state: "collaborating",
        peers: [{ kind: "bot", id: "bot-m5", name: "MeetFive" }],
      }),
      makeTestBot({ id: "bot-rev-1", name: "ReviewerA", state: "working", activity: "review-desk" }),
      makeTestBot({ id: "bot-rev-2", name: "ReviewerB", state: "working", activity: "review-desk" }),
      makeTestBot({ id: "bot-post-1", name: "RecipientA", state: "working", activity: "post-office" }),
      makeTestBot({ id: "bot-post-2", name: "RecipientB", state: "idle", activity: "post-office" }),
      makeTestBot({ id: "bot-lib-1", name: "ReaderA", state: "idle", activity: "library" }),
      makeTestBot({ id: "bot-lib-2", name: "ReaderB", state: "working", activity: "library" }),
      makeTestBot({ id: "bot-clock-1", name: "TimerA", state: "idle", activity: "clock-tower" }),
      makeTestBot({ id: "bot-clock-2", name: "TimerB", state: "waiting", activity: "clock-tower" }),
      makeTestBot({ id: "bot-gym-1", name: "RunnerA", state: "working", activity: "gym" }),
      makeTestBot({ id: "bot-gym-2", name: "RunnerB", state: "working", activity: "gym" }),
      makeTestBot({ id: "bot-desk", name: "DeskSolo", state: "working" }),
      makeTestBot({ id: "bot-park", name: "ParkSolo", state: "idle" }),
      makeTestBot({ id: "bot-home", name: "HomeSolo", state: "off" }),
    ];
    const layout = buildFullCatalogWorldLayout(bots.length);
    const snapshot = makeTestSnapshot(bots);

    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 960, height: 640 },
    ] as const) {
      const projection = fitGridProjection(layout.cols, layout.rows, viewport.width, viewport.height);
      const signs = buildZoneLabels(layout, projection, viewport);
      const view = buildWorldViewModel(snapshot, layout, projection, snapshot.generatedAt, signs);
      const placedLabels = layoutMarkerLabels(view.markers, signs, projection, layout);

      expect(signs.some((s) => s.id === "review-desk" && s.text === "Review Desk")).toBe(true);
      expect(signs.some((s) => s.id === "office-meeting" && s.text === "Meeting")).toBe(true);
      expect(signs.some((s) => s.id === "post-office" && s.text === "Post Office")).toBe(true);
      expect(signs.some((s) => s.id === "library" && s.text === "Library")).toBe(true);
      expect(signs.some((s) => s.id === "clock-tower" && s.text === "Clock Tower")).toBe(true);
      expect(signs.some((s) => s.id === "gym" && s.text === "Gym")).toBe(true);

      const labelRects = view.markers.map((marker) => {
        const placed = placedLabels.get(marker.id);
        if (placed === undefined) {
          throw new Error(`Missing label rect for ${marker.id}`);
        }
        return { id: marker.id, rect: placed.rect };
      });

      for (let i = 0; i < labelRects.length; i += 1) {
        const a = labelRects[i];
        if (a === undefined) continue;
        for (let j = i + 1; j < labelRects.length; j += 1) {
          const b = labelRects[j];
          if (b !== undefined) {
            expect(
              rectsIntersect(a.rect, b.rect),
              `${viewport.width}x${viewport.height}: label "${a.id}" overlaps "${b.id}"`,
            ).toBe(false);
          }
        }
        for (const sign of signs) {
          expect(
            rectsIntersect(a.rect, sign.rect),
            `${viewport.width}x${viewport.height}: label "${a.id}" overlaps sign "${sign.text}"`,
          ).toBe(false);
        }
      }
    }
  });

  it("keeps a separate, room-anchored sign for both the Post Office and an editor-placed Library merged with it at (13,12)", () => {
    const baseSpec = buildFullCatalogTownSpec(13);
    const editedSpec = placeRoom(baseSpec, "library", 13, 12);
    validateEditedTownSpec(editedSpec, { previous: baseSpec });
    const compiled = compileTownSpec(editedSpec);
    const layout = createWorldLayoutFromTownMap(compiled);

    // Adjacent rooms still merge into one building, while every labelled room keeps its own zone/sign.
    expect(compiled.buildings.some((b) => b.id === "building-post-office")).toBe(true);

    const labelledRooms = editedSpec.rooms.filter((room) => room.type !== "corridor");
    const postRoom = labelledRooms.find((r) => r.id === "post-office");
    const secondLibRoom = labelledRooms.find((r) => r.id === "library-13-12");
    const firstLibRoom = labelledRooms.find((r) => r.id === "library");
    const officeRoom = labelledRooms.find((r) => r.id === "office-desks");
    expect(postRoom).toBeDefined();
    expect(secondLibRoom).toBeDefined();
    expect(firstLibRoom).toBeDefined();
    expect(officeRoom).toBeDefined();
    if (
      postRoom === undefined ||
      secondLibRoom === undefined ||
      firstLibRoom === undefined ||
      officeRoom === undefined
    ) {
      return;
    }

    const bots: readonly WorldBot[] = [
      makeTestBot({ id: "bot-lib-1", name: "ReaderA", state: "idle", activity: "library" }),
      makeTestBot({ id: "bot-lib-2", name: "ReaderB", state: "working", activity: "library" }),
      makeTestBot({ id: "bot-post-1", name: "MailA", state: "working", activity: "post-office" }),
      makeTestBot({ id: "bot-office-1", name: "WorkerA", state: "working" }),
    ];
    const snapshot = makeTestSnapshot(bots);

    const roomById = new Map(labelledRooms.map((room) => [room.id, room]));

    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 960, height: 640 },
      { width: 1024, height: 640 },
      { width: 1280, height: 800 },
    ] as const) {
      const projection = wholeMapFitProjection(layout.cols, layout.rows, viewport);
      const context = `edited-13 @ ${viewport.width}x${viewport.height} whole-fit`;
      const signs = assertTownSignsClear(layout, projection, context, viewport);

      // Exactly one sign per labelled room, including both Libraries and the Post Office.
      expect(signs, context).toHaveLength(labelledRooms.length);
      const maxNearRoomDist = Math.max(105, projection.tileWidth * 4.5);
      for (const sign of signs) {
        assertRectInsideViewport(sign.rect, viewport, `${context}: sign "${sign.text}" (${sign.id})`);

        const ownerRoom = roomById.get(sign.id);
        expect(ownerRoom, `${context}: missing room for sign "${sign.id}"`).toBeDefined();
        if (ownerRoom !== undefined) {
          const ownerBounds = roomScreenBounds(roomRect(ownerRoom), projection);
          const dist = rectEdgeDistance(sign.rect, ownerBounds);
          expect(
            dist,
            `${context}: sign "${sign.text}" (${sign.id}) drifted too far from its own room (${dist.toFixed(1)}px)`,
          ).toBeLessThanOrEqual(maxNearRoomDist);
        }
      }
      const signById = new Map(signs.map((s) => [s.id, s]));
      const postSign = signById.get("post-office");
      const secondLibSign = signById.get("library-13-12");
      const firstLibSign = signById.get("library");
      expect(postSign?.text, context).toBe("Post Office");
      expect(secondLibSign?.text, context).toBe("Library");
      expect(firstLibSign?.text, context).toBe("Library");
      if (postSign === undefined || secondLibSign === undefined || firstLibSign === undefined) {
        continue;
      }

      const postBounds = roomScreenBounds(roomRect(postRoom), projection);
      const secondLibBounds = roomScreenBounds(roomRect(secondLibRoom), projection);
      const firstLibBounds = roomScreenBounds(roomRect(firstLibRoom), projection);
      const officeBounds = roomScreenBounds(roomRect(officeRoom), projection);

      // Post Office sign stays anchored near the Post Office (not jumping up near the Office).
      const postDist = rectEdgeDistance(postSign.rect, postBounds);
      const officeSign = signById.get("office-desks");
      expect(officeSign).toBeDefined();
      if (officeSign !== undefined) {
        expect(
          postSign.rect.y,
          `${context}: Post Office sign jumped above the Office sign`,
        ).toBeGreaterThan(officeSign.rect.y);
      }
      expect(postDist, `${context}: Post Office sign drifted (${postDist.toFixed(1)}px)`).toBeLessThanOrEqual(
        Math.max(85, projection.tileWidth * 3.5),
      );
      expect(
        centerDistance(postSign.rect, postBounds),
        `${context}: Post Office sign is closer to Office than Post Office`,
      ).toBeLessThanOrEqual(centerDistance(postSign.rect, officeBounds));

      // Both Libraries get their own sign anchored near their own room (not merged into one region).
      const secondLibDist = rectEdgeDistance(secondLibSign.rect, secondLibBounds);
      const firstLibDist = rectEdgeDistance(firstLibSign.rect, firstLibBounds);
      expect(
        secondLibDist,
        `${context}: second Library sign drifted (${secondLibDist.toFixed(1)}px)`,
      ).toBeLessThanOrEqual(Math.max(105, projection.tileWidth * 4.5));
      expect(
        firstLibDist,
        `${context}: first Library sign drifted (${firstLibDist.toFixed(1)}px)`,
      ).toBeLessThanOrEqual(Math.max(70, projection.tileWidth * 3));
      expect(centerDistance(secondLibSign.rect, secondLibBounds)).toBeLessThan(
        centerDistance(secondLibSign.rect, firstLibBounds),
      );
      expect(centerDistance(firstLibSign.rect, firstLibBounds)).toBeLessThan(
        centerDistance(firstLibSign.rect, secondLibBounds),
      );

      // Marker labels stay clear of every sign including the new Library sign.
      const view = buildWorldViewModel(snapshot, layout, projection, snapshot.generatedAt, signs);
      const placedLabels = layoutMarkerLabels(view.markers, signs, projection, layout);
      for (const marker of view.markers) {
        const placed = placedLabels.get(marker.id);
        expect(placed).toBeDefined();
        if (placed === undefined) continue;
        for (const sign of signs) {
          expect(
            rectsIntersect(placed.rect, sign.rect),
            `${context}: marker "${marker.id}" overlaps sign "${sign.text}"`,
          ).toBe(false);
        }
      }
    }
  });

  it.each([8, 13, 30])(
    "keeps all signs clear and Post Office anchored near its room at 1440x900 and 960x640 whole-map fit for %i-home default town",
    (homeCount) => {
      const spec = buildFullCatalogTownSpec(homeCount);
      const layout = createWorldLayoutFromTownMap(compileTownSpec(spec));
      const labelledRooms = spec.rooms.filter((room) => room.type !== "corridor");
      const postRoom = labelledRooms.find((r) => r.id === "post-office");
      const officeRoom = labelledRooms.find((r) => r.id === "office-desks");
      expect(postRoom).toBeDefined();
      expect(officeRoom).toBeDefined();
      if (postRoom === undefined || officeRoom === undefined) {
        return;
      }

      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 960, height: 640 },
      ] as const) {
        const projection = wholeMapFitProjection(layout.cols, layout.rows, viewport);
        const context = `default-${homeCount} @ ${viewport.width}x${viewport.height} whole-fit`;
        const signs = assertTownSignsClear(layout, projection, context, viewport);
        expect(signs, context).toHaveLength(labelledRooms.length);

        const postSign = signs.find((s) => s.id === "post-office");
        const officeSign = signs.find((s) => s.id === "office-desks");
        expect(postSign?.text, context).toBe("Post Office");
        expect(officeSign?.text, context).toBe("Office");
        if (postSign === undefined || officeSign === undefined) continue;
        const postBounds = roomScreenBounds(roomRect(postRoom), projection);
        const officeBounds = roomScreenBounds(roomRect(officeRoom), projection);
        const postDist = rectEdgeDistance(postSign.rect, postBounds);
        expect(postSign.rect.y, `${context}: Post Office sign jumped above Office`).toBeGreaterThan(
          officeSign.rect.y,
        );
        expect(postDist, `${context}: Post Office sign drifted (${postDist.toFixed(1)}px)`).toBeLessThanOrEqual(
          Math.max(85, projection.tileWidth * 3.5),
        );
        expect(
          centerDistance(postSign.rect, postBounds),
          `${context}: Post Office sign closer to Office than Post Office`,
        ).toBeLessThan(centerDistance(postSign.rect, officeBounds));
      }
    },
  );

  it("keeps far-apart duplicate rooms (Library and Office) as separate regions with one sign each near its own room", () => {
    const baseSpec = buildFullCatalogTownSpec(8);
    const expandedSpec = { ...baseSpec, rows: baseSpec.rows + 10 };
    const withSecondLib = placeRoom(expandedSpec, "library", 1, 12);
    const editedSpec = placeRoom(withSecondLib, "office-desks", 1, baseSpec.rows + 1);
    const layout = createWorldLayoutFromTownMap(compileTownSpec(editedSpec));
    const labelledRooms = editedSpec.rooms.filter((room) => room.type !== "corridor");

    const projection = fitGridProjection(layout.cols, layout.rows, 1440, 900);
    const signs = assertTownSignsClear(layout, projection, "far-apart-duplicates @ 1440x900");
    expect(signs).toHaveLength(labelledRooms.length);

    const libraryRooms = editedSpec.rooms.filter((r) => r.type === "library");
    const officeRooms = editedSpec.rooms.filter((r) => r.type === "office-desks");
    expect(libraryRooms).toHaveLength(2);
    expect(officeRooms).toHaveLength(2);

    for (const group of [
      { rooms: libraryRooms, expectedText: "Library" },
      { rooms: officeRooms, expectedText: "Office" },
    ]) {
      const [roomA, roomB] = group.rooms;
      if (roomA === undefined || roomB === undefined) continue;
      const signA = signs.find((s) => s.id === roomA.id);
      const signB = signs.find((s) => s.id === roomB.id);
      expect(signA?.text).toBe(group.expectedText);
      expect(signB?.text).toBe(group.expectedText);
      if (signA === undefined || signB === undefined) continue;

      const boundsA = roomScreenBounds(roomRect(roomA), projection);
      const boundsB = roomScreenBounds(roomRect(roomB), projection);
      expect(rectEdgeDistance(signA.rect, boundsA)).toBeLessThanOrEqual(60);
      expect(rectEdgeDistance(signB.rect, boundsB)).toBeLessThanOrEqual(60);
      expect(centerDistance(signA.rect, boundsA)).toBeLessThan(centerDistance(signA.rect, boundsB));
      expect(centerDistance(signB.rect, boundsB)).toBeLessThan(centerDistance(signB.rect, boundsA));
    }
  });

  it("bounds zone signs inside the viewport and near their room even in a compact viewport where fallback placement is required", () => {
    const baseSpec = buildFullCatalogTownSpec(13);
    const editedSpec = placeRoom(baseSpec, "library", 13, 12);
    const compiled = compileTownSpec(editedSpec);
    const layout = createWorldLayoutFromTownMap(compiled);
    const labelledRooms = editedSpec.rooms.filter((room) => room.type !== "corridor");
    const roomById = new Map(labelledRooms.map((room) => [room.id, room]));

    const compactViewport: ViewportSize = { width: 480, height: 320 };
    const projection = wholeMapFitProjection(layout.cols, layout.rows, compactViewport);
    const signs = buildZoneLabels(layout, projection, compactViewport);
    expect(signs).toHaveLength(labelledRooms.length);

    for (const sign of signs) {
      assertRectInsideViewport(sign.rect, compactViewport, `compact: "${sign.text}" (${sign.id})`);

      const ownerRoom = roomById.get(sign.id);
      expect(ownerRoom).toBeDefined();
      if (ownerRoom !== undefined) {
        const ownerBounds = roomScreenBounds(roomRect(ownerRoom), projection);
        const grownBounds: LabelRect = {
          x: ownerBounds.x - projection.tileWidth,
          y: ownerBounds.y - projection.tileHeight,
          width: ownerBounds.width + projection.tileWidth * 2,
          height: ownerBounds.height + projection.tileHeight * 2,
        };
        // Every sign either sits inside the radial search bound or inside roomBounds grown by 1 tile.
        expect(
          rectEdgeDistance(sign.rect, grownBounds),
          `compact: "${sign.text}" (${sign.id}) escaped bounded placement`,
        ).toBeLessThanOrEqual(Math.max(120, projection.tileWidth * 4.5));
      }
    }
  });

  it("prefers clean own-room sign candidates over spots closer to another room without falling back to wall overlaps", () => {
    // 1. On default 24x24 (1440x900 and 960x640) and full catalog (1440x900), every room sign is both clean
    // and strictly nearer its own room centre than any other room's centre.
    const ownRoomCases: readonly {
      readonly name: string;
      readonly layout: ReturnType<typeof createWorldLayoutFromTownMap>;
      readonly viewport: ViewportSize;
    }[] = [
      { name: "default @ 1440x900", layout: DEFAULT_WORLD_LAYOUT, viewport: { width: 1440, height: 900 } },
      { name: "default @ 960x640", layout: DEFAULT_WORLD_LAYOUT, viewport: { width: 960, height: 640 } },
      { name: "full-8 @ 1440x900", layout: FULL_CATALOG_WORLD_LAYOUT, viewport: { width: 1440, height: 900 } },
    ];

    for (const testCase of ownRoomCases) {
      const projection = fitGridProjection(
        testCase.layout.cols,
        testCase.layout.rows,
        testCase.viewport.width,
        testCase.viewport.height,
      );
      const signs = assertTownSignsClear(testCase.layout, projection, testCase.name, testCase.viewport);
      const labelledRooms = testCase.layout.townMap.rooms.filter((room) => room.type !== "corridor");
      const boundsById = new Map(
        labelledRooms.map((room) => [room.id, roomScreenBounds(room.rect, projection)]),
      );

      for (const sign of signs) {
        const ownBounds = boundsById.get(sign.id);
        expect(ownBounds, `${testCase.name}: missing own room bounds for ${sign.id}`).toBeDefined();
        if (ownBounds === undefined) continue;
        const ownDist = centerDistance(sign.rect, ownBounds);
        for (const [otherId, otherBounds] of boundsById) {
          if (otherId === sign.id) continue;
          expect(
            ownDist,
            `${testCase.name}: sign "${sign.text}" (${sign.id}) closer to "${otherId}" than own room`,
          ).toBeLessThan(centerDistance(sign.rect, otherBounds));
        }
      }
    }

    // 2. When a room's primary NW anchor sits closer to an adjacent northern room (e.g., outdoor Clock Tower
    // placed at (1, 17) just south of Café at (1, 11)), sign placement chooses a clean own-room spot.
    const withClockBelowCafe = placeRoom(DEFAULT_TOWN_SPEC(), "clock-tower", 1, 17);
    const clockLayout = createWorldLayoutFromTownMap(compileTownSpec(withClockBelowCafe));
    const viewport: ViewportSize = { width: 1440, height: 900 };
    const clockProjection = fitGridProjection(
      clockLayout.cols,
      clockLayout.rows,
      viewport.width,
      viewport.height,
    );
    const clockSigns = assertTownSignsClear(
      clockLayout,
      clockProjection,
      "clock-tower-south-of-cafe @ 1440x900",
      viewport,
    );
    const clockSign = clockSigns.find((sign) => sign.id === "clock-tower-1-17");
    const clockRoom = clockLayout.townMap.rooms.find((room) => room.id === "clock-tower-1-17");
    const cafeRoom = clockLayout.townMap.rooms.find((room) => room.id === "cafe");
    expect(clockSign).toBeDefined();
    expect(clockRoom).toBeDefined();
    expect(cafeRoom).toBeDefined();
    if (clockSign !== undefined && clockRoom !== undefined && cafeRoom !== undefined) {
      const clockBounds = roomScreenBounds(clockRoom.rect, clockProjection);
      const cafeBounds = roomScreenBounds(cafeRoom.rect, clockProjection);
      expect(centerDistance(clockSign.rect, clockBounds)).toBeLessThan(
        centerDistance(clockSign.rect, cafeBounds),
      );
    }

    // 3. Even when tightly packed viewports (960x640, 1024x640) leave no wall-free own-room spot for a pinched
    // room, clean candidates are preserved rather than dropping into wall, corridor, or sign overlaps.
    for (const tightViewport of [
      { width: 960, height: 640 },
      { width: 1024, height: 640 },
    ] as const) {
      const tightProjection = fitGridProjection(
        FULL_CATALOG_WORLD_LAYOUT.cols,
        FULL_CATALOG_WORLD_LAYOUT.rows,
        tightViewport.width,
        tightViewport.height,
      );
      assertTownSignsClear(
        FULL_CATALOG_WORLD_LAYOUT,
        tightProjection,
        `tight-clean-fallback @ ${tightViewport.width}x${tightViewport.height}`,
        tightViewport,
      );
    }
  });

  it("draws CEO Office walls, carpet, desk, sofas, chairs, and a clean own-room CEO Office sign", () => {
    const expanded = expandTown(DEFAULT_TOWN_SPEC(), "E", 10);
    const specWithCeo = placeRoom(expanded, "ceo-office", 24, 1);
    const map = compileTownSpec(specWithCeo);
    const layout = createWorldLayoutFromTownMap(map);

    // Procedural waiting sofas, waiting chair slots, and unlabeled chair decor draw filled outlined shapes
    // without any raised dark sign placard.
    const waitingSofaProp = map.furniture.find((item) => item.kind === "waiting-sofa");
    expect(waitingSofaProp).toBeDefined();
    if (waitingSofaProp !== undefined) {
      const g = new Graphics();
      drawFurnitureProp(g, waitingSofaProp, UNIT_PROJECTION);
      expect(fillColorsOf(g).length).toBeGreaterThan(0);
      expect(strokeColorsOf(g)).toContain(PROP_OUTLINE_COLOR);
      expect(fillColorsOf(g)).toContain(STATE_COLORS.waiting);
      expect(fillColorsOf(g)).not.toContain(0x1e293b);
      g.destroy();
    }

    const ceoChairSlots = map.slots.filter((slot) => slot.kind === "ceo-chair-seat");
    expect(ceoChairSlots).toHaveLength(4);
    for (const slot of ceoChairSlots) {
      const g = new Graphics();
      drawSeatProp(g, slot, UNIT_PROJECTION);
      expect(fillColorsOf(g).length).toBeGreaterThan(0);
      expect(strokeColorsOf(g)).toContain(PROP_OUTLINE_COLOR);
      expect(fillColorsOf(g)).toContain(STATE_COLORS.waiting);
      expect(fillColorsOf(g)).not.toContain(0x1e293b);
      g.destroy();
    }

    // Floor layer draws ceo-carpet tiles without error.
    const floorG = new Graphics();
    drawTownFloors(floorG, layout, UNIT_PROJECTION);
    expect(fillColorsOf(floorG)).toContain(0x5c3645);
    floorG.destroy();

    // Scene entries include the CEO Office cutaway walls, desk + desk-seat, and waiting couches & chairs with no in-world text labels.
    const entries = buildEnvironmentSceneEntries(layout, UNIT_PROJECTION);
    const ceoChairEntries = entries.filter((entry) => entry.id.startsWith("chair:ceo-office-24-1-chair-seat-"));
    const ceoSofaEntries = entries.filter((entry) =>
      entry.id.startsWith("prop:ceo-office-24-1-waiting-sofa-"),
    );
    expect(ceoChairEntries).toHaveLength(4);
    expect(ceoSofaEntries).toHaveLength(2);
    expect(entries.some((entry) => entry.id === "prop:ceo-office-24-1-desk")).toBe(true);
    expect(entries.some((entry) => entry.id === "chair:ceo-office-24-1-desk-seat")).toBe(true);
    for (const waitingEntry of [...ceoChairEntries, ...ceoSofaEntries]) {
      expect(
        waitingEntry.node.children.some((child) => child.label === "waiting-response-label"),
        waitingEntry.id,
      ).toBe(false);
      expect(collectSceneTextNodes(waitingEntry.node), waitingEntry.id).toHaveLength(0);
    }
    // Unlabeled home sofa carries no waiting label.
    const homeSofaEntry = entries.find((entry) => entry.id === "prop:home-1-sofa");
    expect(homeSofaEntry).toBeDefined();
    expect(
      homeSofaEntry?.node.children.some((child) => child.label === "waiting-response-label"),
    ).toBe(false);
    for (const entry of entries) {
      entry.node.destroy({ children: true });
    }

    // Schema 4 migrated CEO Office renders waiting couches & chairs with no in-world text labels plus desk seat.
    const freeformMap = compileFreeformTownSpec(migrateTownSpecToFreeform(specWithCeo));
    const freeformEntries = buildEnvironmentSceneEntries(
      createWorldLayoutFromTownMap(freeformMap),
      UNIT_PROJECTION,
    );
    const freeformWaiting = freeformEntries.filter(
      (entry) =>
        entry.id.startsWith("prop:ceo-office-24-1-waiting-sofa-") ||
        entry.id.startsWith("chair:ceo-office-24-1-chair-seat-"),
    );
    expect(freeformWaiting).toHaveLength(6);
    for (const waitingEntry of freeformWaiting) {
      expect(
        waitingEntry.node.children.some((child) => child.label === "waiting-response-label"),
        waitingEntry.id,
      ).toBe(false);
      expect(collectSceneTextNodes(waitingEntry.node), waitingEntry.id).toHaveLength(0);
    }
    expect(
      freeformEntries.some((entry) => entry.id === "chair:ceo-office-24-1-desk-desk-seat-1"),
    ).toBe(true);
    for (const entry of freeformEntries) {
      entry.node.destroy({ children: true });
    }

    // Sign layout keeps the CEO Office sign clean and nearer its own room centre than any other room.
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 960, height: 640 },
    ] as const) {
      const projection = fitGridProjection(layout.cols, layout.rows, viewport.width, viewport.height);
      const signs = assertTownSignsClear(
        layout,
        projection,
        `ceo-office @ ${viewport.width}x${viewport.height}`,
        viewport,
      );
      const ceoSign = signs.find((sign) => sign.id === "ceo-office-24-1");
      const ceoRoom = map.rooms.find((room) => room.id === "ceo-office-24-1");
      expect(ceoSign?.text).toBe("CEO Office");
      expect(ceoRoom).toBeDefined();
      if (ceoSign !== undefined && ceoRoom !== undefined) {
        const ceoBounds = roomScreenBounds(ceoRoom.rect, projection);
        const ownDist = centerDistance(ceoSign.rect, ceoBounds);
        for (const other of map.rooms) {
          if (other.id === ceoRoom.id || other.type === "corridor") continue;
          expect(ownDist).toBeLessThan(
            centerDistance(ceoSign.rect, roomScreenBounds(other.rect, projection)),
          );
        }
      }
    }
  });

  it("renders waiting-chair, waiting-sofa, and ceo-chair-seat without in-world text or placards while keeping Waiting for Response in the Edit map palette", () => {
    const baseMap = compileTownSpec(DEFAULT_TOWN_SPEC());
    const waitingChairItem: FurnitureItem = {
      id: "standalone-waiting-chair",
      kind: "waiting-chair",
      origin: { x: 2, y: 2 },
      footprint: { width: 1, height: 1 },
      facing: "south",
    };
    const waitingSofaItem: FurnitureItem = {
      id: "standalone-waiting-sofa",
      kind: "waiting-sofa",
      origin: { x: 4, y: 2 },
      footprint: { width: 2, height: 1 },
      facing: "south",
    };
    const customMap = {
      ...baseMap,
      furniture: [...baseMap.furniture, waitingChairItem, waitingSofaItem],
      slots: [
        ...baseMap.slots,
        {
          id: "standalone-ceo-chair-seat",
          kind: "ceo-chair-seat" as const,
          tile: { x: 7, y: 2 },
          facing: "south" as const,
        },
      ],
    };
    const entries = buildEnvironmentSceneEntries(
      createWorldLayoutFromTownMap(customMap),
      UNIT_PROJECTION,
    );

    const targetIds = [
      "prop:standalone-waiting-chair",
      "prop:standalone-waiting-sofa",
      "chair:standalone-ceo-chair-seat",
    ] as const;
    for (const targetId of targetIds) {
      const entry = entries.find((candidate) => candidate.id === targetId);
      expect(entry, targetId).toBeDefined();
      if (entry !== undefined) {
        expect(
          entry.node.children.some((child) => child.label === "waiting-response-label"),
          targetId,
        ).toBe(false);
        const textNodes = collectSceneTextNodes(entry.node);
        expect(textNodes, targetId).toHaveLength(0);
        expect(
          textNodes.some((node) => node.text.includes("Waiting for Response")),
          targetId,
        ).toBe(false);
      }
    }

    const allSceneTexts = entries.flatMap((entry) => collectSceneTextNodes(entry.node));
    expect(allSceneTexts.some((node) => node.text.includes("Waiting for Response"))).toBe(false);
    for (const entry of entries) {
      entry.node.destroy({ children: true });
    }

    // Waiting furniture keeps its purple fabric and amber trim coloring without the dark sign placard.
    for (const item of [waitingChairItem, waitingSofaItem]) {
      const g = new Graphics();
      drawFurnitureProp(g, item, UNIT_PROJECTION);
      const fills = fillColorsOf(g);
      expect(fills, item.kind).toContain(0x5c4f7a);
      expect(fills, item.kind).toContain(STATE_COLORS.waiting);
      expect(fills, item.kind).not.toContain(0x1e293b);
      g.destroy();
    }

    // Edit map panel palette and catalog keep the "Waiting for Response" wording for waiting seats only.
    const chairPalette = EDITOR_ITEM_PALETTE.find((entry) => entry.kind === "waiting-chair");
    const sofaPalette = EDITOR_ITEM_PALETTE.find((entry) => entry.kind === "waiting-sofa");
    expect(chairPalette?.role).toBe("waiting");
    expect(sofaPalette?.role).toBe("waiting");
    expect(chairPalette?.label).toContain("Waiting for Response");
    expect(sofaPalette?.label).toContain("Waiting for Response");
    expect(ITEM_CATALOG["waiting-chair"].label).toContain("Waiting for Response");
    expect(ITEM_CATALOG["waiting-sofa"].label).toContain("Waiting for Response");
    expect(ITEM_CATALOG.chair.label).not.toContain("Waiting for Response");
    expect(ITEM_CATALOG.sofa.label).not.toContain("Waiting for Response");
  });

  it("draws Usage Vault plaza floor, shrinking gold coins, near-empty warning, reset refill, unknown state, tooltip, and clean own-room sign", () => {
    const expanded = expandTown(DEFAULT_TOWN_SPEC(), "E", 8);
    const specWithVault = placeRoom(expanded, "usage-vault", 24, 1);
    const map = compileTownSpec(specWithVault);
    const layout = createWorldLayoutFromTownMap(map);

    // Outdoor no-wall plaza: no building entry for usage-vault, one full 4x4 vault prop, vault-stone floor.
    expect(map.buildings.some((b) => b.id === "usage-vault-24-1")).toBe(false);
    const vaultProp = map.furniture.find((item) => item.kind === "usage-vault");
    expect(vaultProp).toEqual({
      id: "usage-vault-24-1-vault",
      kind: "usage-vault",
      origin: { x: 24, y: 1 },
      footprint: { width: 4, height: 4 },
      facing: "south",
    });

    const floorG = new Graphics();
    drawTownFloors(floorG, layout, UNIT_PROJECTION);
    expect(fillColorsOf(floorG)).toContain(0x5c6270);
    floorG.destroy();

    const goldColor = 0xfbbf24;
    const warningColor = STATE_COLORS["feed-stale"];
    const unknownColor = STATE_COLORS.off;
    const countGoldFills = (g: Graphics): number =>
      fillColorsOf(g).filter((color) => color === goldColor).length;

    const now = 1_760_000_000_000;
    const futureReset = now + 2 * 24 * 60 * 60 * 1000 + 5 * 60 * 60 * 1000;

    // 100 coins (10 stacks of 10), one coin gone per whole percent spent, clamped to 0..100.
    const state0 = deriveUsageVaultDisplayState(
      { percentUsed: 0, nextResetMs: futureReset },
      now,
    );
    const state1 = deriveUsageVaultDisplayState(
      { percentUsed: 0.01, nextResetMs: futureReset },
      now,
    );
    const state35 = deriveUsageVaultDisplayState(
      { percentUsed: 0.35, nextResetMs: futureReset },
      now,
    );
    const state50 = deriveUsageVaultDisplayState(
      { percentUsed: 0.5, nextResetMs: futureReset },
      now,
    );
    const state89 = deriveUsageVaultDisplayState(
      { percentUsed: 0.89, nextResetMs: futureReset },
      now,
    );
    const state90 = deriveUsageVaultDisplayState(
      { percentUsed: 0.9, nextResetMs: futureReset },
      now,
    );
    const state99 = deriveUsageVaultDisplayState(
      { percentUsed: 0.99, nextResetMs: futureReset },
      now,
    );
    const state100 = deriveUsageVaultDisplayState(
      { percentUsed: 1.0, nextResetMs: futureReset },
      now,
    );
    const stateOver100 = deriveUsageVaultDisplayState(
      { percentUsed: 1.25, nextResetMs: futureReset },
      now,
    );
    const stateReset = deriveUsageVaultDisplayState(
      { percentUsed: 0.95, nextResetMs: now - 1 },
      now,
    );
    const stateUnknown = deriveUsageVaultDisplayState(null, now);

    expect(state0).toMatchObject({
      kind: "known",
      fillRatio: 1,
      visibleCoins: 100,
      nearEmpty: false,
    });
    expect(state1).toMatchObject({ kind: "known", visibleCoins: 99, nearEmpty: false });
    expect(state35).toMatchObject({ kind: "known", visibleCoins: 65, nearEmpty: false });
    expect(state50).toMatchObject({ kind: "known", visibleCoins: 50, nearEmpty: false });
    expect(state89).toMatchObject({ kind: "known", visibleCoins: 11, nearEmpty: false });
    expect(state90).toMatchObject({ kind: "known", visibleCoins: 10, nearEmpty: true });
    expect(state99).toMatchObject({ kind: "known", visibleCoins: 1, nearEmpty: true });
    expect(state100).toMatchObject({ kind: "known", visibleCoins: 0, nearEmpty: true });
    expect(stateOver100).toMatchObject({ kind: "known", visibleCoins: 0, nearEmpty: true });
    expect(stateReset).toMatchObject({
      kind: "known",
      percentUsed: 0,
      fillRatio: 1,
      visibleCoins: 100,
      nearEmpty: false,
    });
    expect(stateUnknown).toEqual({ kind: "unknown" });

    expect(deriveUsageVaultDisplayState(undefined, now)).toEqual({ kind: "unknown" });
    expect(
      deriveUsageVaultDisplayState({ percentUsed: Number.NaN, nextResetMs: futureReset }, now),
    ).toEqual({ kind: "unknown" });
    expect(
      deriveUsageVaultDisplayState(
        { percentUsed: Number.POSITIVE_INFINITY, nextResetMs: futureReset },
        now,
      ),
    ).toEqual({ kind: "unknown" });
    expect(
      deriveUsageVaultDisplayState({ percentUsed: -0.01, nextResetMs: futureReset }, now),
    ).toEqual({ kind: "unknown" });
    expect(
      deriveUsageVaultDisplayState({ percentUsed: 0.359, nextResetMs: futureReset }, now),
    ).toMatchObject({ kind: "known", visibleCoins: 65 });
    expect(
      formatUsageVaultTooltip({ percentUsed: 0.359, nextResetMs: futureReset }, now).percentLine,
    ).toBe("Weekly usage: 35%");

    // Float-undershoot decimals (0.29/0.57/0.58) and fractional edges (0.995) agree between coins and tooltip.
    for (const [percentUsed, expectedCoins, expectedPercentText] of [
      [0.29, 71, "Weekly usage: 29%"],
      [0.57, 43, "Weekly usage: 57%"],
      [0.58, 42, "Weekly usage: 58%"],
      [0.995, 1, "Weekly usage: 99%"],
    ] as const) {
      const sampleUsage = { percentUsed, nextResetMs: futureReset };
      expect(deriveUsageVaultDisplayState(sampleUsage, now)).toMatchObject({
        kind: "known",
        visibleCoins: expectedCoins,
      });
      expect(formatUsageVaultTooltip(sampleUsage, now).percentLine).toBe(expectedPercentText);
    }

    const g0 = new Graphics();
    const g35 = new Graphics();
    const g50 = new Graphics();
    const g90 = new Graphics();
    const g100 = new Graphics();
    const gReset = new Graphics();
    const gUnknown = new Graphics();
    try {
      drawUsageVaultProp(g0, UNIT_PROJECTION, state0);
      drawUsageVaultProp(g35, UNIT_PROJECTION, state35);
      drawUsageVaultProp(g50, UNIT_PROJECTION, state50);
      drawUsageVaultProp(g90, UNIT_PROJECTION, state90);
      drawUsageVaultProp(g100, UNIT_PROJECTION, state100);
      drawUsageVaultProp(gReset, UNIT_PROJECTION, stateReset);
      drawUsageVaultProp(gUnknown, UNIT_PROJECTION, stateUnknown);

      expect(countGoldFills(g0)).toBe(100);
      expect(countGoldFills(g35)).toBe(65);
      expect(countGoldFills(g50)).toBe(50);
      expect(countGoldFills(g90)).toBe(10);
      expect(countGoldFills(g100)).toBe(0);
      expect(countGoldFills(gReset)).toBe(100);
      expect(countGoldFills(gUnknown)).toBe(0);

      // Heavy steel bank-vault body & dial chrome tones are drawn across the 4x4 footprint.
      expect(fillColorsOf(g0)).toContain(0x94a3b8);
      expect(fillColorsOf(g0)).toContain(0xcbd5e1);
      expect(fillColorsOf(g0)).toContain(0x1e293b);
      expect(g0.getLocalBounds().width).toBeGreaterThanOrEqual(200);

      // Near-empty warning color appears only at >= 0.9 and clears on reset or unknown.
      expect(fillColorsOf(g0)).not.toContain(warningColor);
      expect(fillColorsOf(g35)).not.toContain(warningColor);
      expect(fillColorsOf(g50)).not.toContain(warningColor);
      expect(fillColorsOf(g90)).toContain(warningColor);
      expect(strokeColorsOf(g90)).toContain(warningColor);
      expect(fillColorsOf(g100)).toContain(warningColor);
      expect(fillColorsOf(gReset)).not.toContain(warningColor);
      expect(fillColorsOf(gUnknown)).not.toContain(warningColor);
      expect(fillColorsOf(gUnknown)).toContain(unknownColor);
      expect(strokeColorsOf(g0)).toContain(PROP_OUTLINE_COLOR);
    } finally {
      g0.destroy();
      g35.destroy();
      g50.destroy();
      g90.destroy();
      g100.destroy();
      gReset.destroy();
      gUnknown.destroy();
    }

    // Tooltip shows percent used and reset time only (never onDemand cents, readAtMs, or expiresAtMs).
    const knownTip = formatUsageVaultTooltip(
      { percentUsed: 0.42, nextResetMs: futureReset },
      now,
    );
    expect(knownTip.percentLine).toBe("Weekly usage: 42%");
    expect(knownTip.resetLine).toContain("in 2d 5h");
    expect(knownTip.nearEmpty).toBe(false);
    expect(knownTip.unknown).toBe(false);
    const combinedTip = `${knownTip.percentLine}\n${knownTip.resetLine}`;
    expect(combinedTip).not.toContain("987");
    expect(combinedTip).not.toContain("4321");

    const unknownTip = formatUsageVaultTooltip(null, now);
    expect(unknownTip).toEqual({
      percentLine: "Weekly usage: unknown",
      resetLine: "Reset: unknown",
      nearEmpty: false,
      unknown: true,
    });

    // Scene entries include the usage-vault prop and no walls for it.
    const entries = buildEnvironmentSceneEntries(layout, UNIT_PROJECTION, {
      usageVaultState: state50,
    });
    expect(entries.some((entry) => entry.id === "prop:usage-vault-24-1-vault")).toBe(true);
    expect(entries.some((entry) => entry.id.startsWith("wall:usage-vault-24-1"))).toBe(false);
    for (const entry of entries) {
      entry.node.destroy({ children: true });
    }

    // Sign layout keeps the Usage Vault sign clean and nearer its own room centre than any other room.
    for (const viewport of [
      { width: 1440, height: 900 },
      { width: 960, height: 640 },
    ] as const) {
      const projection = fitGridProjection(layout.cols, layout.rows, viewport.width, viewport.height);
      const signs = assertTownSignsClear(
        layout,
        projection,
        `usage-vault @ ${viewport.width}x${viewport.height}`,
        viewport,
      );
      const vaultSign = signs.find((sign) => sign.id === "usage-vault-24-1");
      const vaultRoom = map.rooms.find((room) => room.id === "usage-vault-24-1");
      expect(vaultSign?.text).toBe("Usage Vault");
      expect(vaultRoom).toBeDefined();
      if (vaultSign !== undefined && vaultRoom !== undefined) {
        const vaultBounds = roomScreenBounds(vaultRoom.rect, projection);
        const ownDist = centerDistance(vaultSign.rect, vaultBounds);
        for (const other of map.rooms) {
          if (other.id === vaultRoom.id || other.type === "corridor") continue;
          expect(ownDist).toBeLessThan(
            centerDistance(vaultSign.rect, roomScreenBounds(other.rect, projection)),
          );
        }
      }
    }
  });
});

const LIVE_TOWN_FIXTURE_PATH = resolve(
  fileURLToPath(new URL("../../test/fixtures/town-v4-live-m16.json", import.meta.url)),
);

function sanitizeDrawValue(value: unknown): unknown {
  if (typeof value === "number") {
    return Object.is(value, -0) ? 0 : Math.round(value * 1e6) / 1e6;
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeDrawValue);
  }
  if (
    isRecord(value) &&
    "a" in value &&
    "b" in value &&
    "c" in value &&
    "d" in value &&
    "tx" in value &&
    "ty" in value
  ) {
    return [value.a, value.b, value.c, value.d, value.tx, value.ty].map(sanitizeDrawValue);
  }
  return value;
}

interface GraphicsSnapshot {
  readonly count: number;
  readonly bounds: readonly unknown[];
  readonly instructions: readonly unknown[];
}

function snapshotGraphics(g: Graphics): GraphicsSnapshot {
  const instructions = g.context.instructions.map((inst) => {
    if (inst.action === "fill") {
      return {
        action: "fill",
        color: inst.data.style.color,
        alpha: sanitizeDrawValue(inst.data.style.alpha),
        path: inst.data.path.instructions.map((p) => ({
          action: p.action,
          data: sanitizeDrawValue(p.data),
        })),
      };
    }
    if (inst.action === "stroke") {
      return {
        action: "stroke",
        color: inst.data.style.color,
        alpha: sanitizeDrawValue(inst.data.style.alpha),
        width: sanitizeDrawValue(inst.data.style.width),
        path: inst.data.path.instructions.map((p) => ({
          action: p.action,
          data: sanitizeDrawValue(p.data),
        })),
      };
    }
    return { action: inst.action };
  });
  const bounds = g.getLocalBounds();
  return {
    count: instructions.length,
    bounds: [bounds.minX, bounds.minY, bounds.maxX, bounds.maxY].map(sanitizeDrawValue),
    instructions,
  };
}

function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function summarizeTownDrawSnapshot(spec: FreeformTownSpec) {
  const map = compileFreeformTownSpec(validateFreeformTownSpec(spec));
  const layout = createWorldLayoutFromTownMap(map);
  const projection = fitGridProjection(map.cols, map.rows, 1440, 900);

  const floorG = new Graphics();
  drawTownFloors(floorG, layout, projection);
  const floorSnap = snapshotGraphics(floorG);
  floorG.destroy();

  const entries = buildEnvironmentSceneEntries(layout, projection);
  const wallEntrySnaps = entries
    .filter(
      (entry) =>
        entry.id.startsWith("wall:") ||
        entry.id.startsWith("partition:") ||
        entry.id.startsWith("doorway:"),
    )
    .map((entry) => ({
      id: entry.id,
      x: sanitizeDrawValue(entry.node.position.x),
      y: sanitizeDrawValue(entry.node.position.y),
      depthKey: entry.depthKey,
      graphics: entry.node instanceof Graphics ? snapshotGraphics(entry.node) : null,
    }));
  const entriesCount = entries.length;
  for (const entry of entries) {
    entry.node.destroy({ children: true });
  }

  return {
    floorInstructionCount: floorSnap.count,
    floorDrawSha: sha256Json(floorSnap),
    entriesCount,
    wallEntriesCount: wallEntrySnaps.length,
    wallDrawSha: sha256Json(wallEntrySnaps),
  };
}

function rgbLuminance(rgb: number): number {
  const r = (rgb >> 16) & 0xff;
  const g = (rgb >> 8) & 0xff;
  const b = rgb & 0xff;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function buildMinimalFreeformRoomSpec(options?: {
  readonly floorKind?: FloorKind;
  readonly wallEdges?: FreeformTownSpec["wallEdges"];
  readonly wallLooks?: FreeformTownSpec["wallLooks"];
  readonly floorLookAt?: Readonly<Record<string, FloorTileLook>>;
}): FreeformTownSpec {
  const floorKind: FloorKind = options?.floorKind ?? "office-carpet";
  const floors: FloorTileSpec[] = [];
  for (let y = 2; y <= 5; y += 1) {
    for (let x = 2; x <= 5; x += 1) {
      const look = options?.floorLookAt?.[tileKey({ x, y })];
      floors.push({
        x,
        y,
        kind: floorKind,
        ...(look?.material !== undefined ? { material: look.material } : {}),
        ...(look?.color !== undefined ? { color: look.color } : {}),
      });
    }
  }
  return {
    cols: 8,
    rows: 8,
    floors,
    wallEdges: options?.wallEdges ?? [],
    doors: [{ x: 3, y: 5, edge: "south" }],
    items: [],
    ...(options?.wallLooks !== undefined ? { wallLooks: options.wallLooks } : {}),
  };
}

function extractWallEntryGraphics(
  spec: FreeformTownSpec,
  entryId: string,
): { readonly snap: GraphicsSnapshot; readonly fills: readonly number[]; readonly strokes: readonly number[]; readonly fillAlphas: readonly number[]; readonly boundsMinY: number } {
  const map = compileFreeformTownSpec(validateFreeformTownSpec(spec));
  const entries = buildEnvironmentSceneEntries(createWorldLayoutFromTownMap(map), UNIT_PROJECTION);
  try {
    const entry = entries.find((candidate) => candidate.id === entryId);
    if (entry === undefined || !(entry.node instanceof Graphics)) {
      throw new Error(`Expected Graphics entry "${entryId}"`);
    }
    const g = entry.node;
    const fillAlphas: number[] = [];
    for (const inst of g.context.instructions) {
      if (inst.action === "fill") {
        fillAlphas.push(inst.data.style.alpha);
      }
    }
    return {
      snap: snapshotGraphics(g),
      fills: fillColorsOf(g),
      strokes: strokeColorsOf(g),
      fillAlphas,
      boundsMinY: g.getLocalBounds().minY,
    };
  } finally {
    for (const entry of entries) {
      entry.node.destroy({ children: true });
    }
  }
}

describe("freeform wall styles, palette overrides, and floor looks", () => {
  it("draws the live v4 fixture and default freeform town identically to the pre-change baseline", () => {
    const rawText = readFileSync(LIVE_TOWN_FIXTURE_PATH, "utf8");
    const parsed: unknown = JSON.parse(rawText);
    expect(isRecord(parsed)).toBe(true);
    if (!isRecord(parsed)) {
      throw new Error("Expected live fixture JSON object");
    }
    const liveSpec = validateFreeformTownSpec(parsed.spec);

    expect(summarizeTownDrawSnapshot(liveSpec)).toEqual({
      floorInstructionCount: 11265,
      floorDrawSha: "eebc85f60675b277b821223287f899da4755d42e431887733a8edf977c70a080",
      entriesCount: 519,
      wallEntriesCount: 252,
      wallDrawSha: "29a2ff965bc3bc3ddb00acea43228588f5fefbcd33e981499ff17503c31ab79b",
    });

    expect(summarizeTownDrawSnapshot(DEFAULT_FREEFORM_TOWN_SPEC())).toEqual({
      floorInstructionCount: 1654,
      floorDrawSha: "16cd776f5c4021660c77d45f84440a7f1f0d5760468ca275a94e5199b3f97d97",
      entriesCount: 110,
      wallEntriesCount: 36,
      wallDrawSha: "3cf2b0e8fff2c0c8c2bcdca70a9d4a484d7afd6ab2f887cae8840d6aac634dc1",
    });
  });

  it("draws windows on tall freeform shell walls, keeps blank/unset identical, and hides south/east cut-away edges", () => {
    const baseSpec = buildMinimalFreeformRoomSpec({ floorKind: "office-carpet" });
    const blankSpec = buildMinimalFreeformRoomSpec({
      floorKind: "office-carpet",
      wallLooks: [
        { x: 3, y: 2, edge: "north", style: "blank" },
        { x: 2, y: 3, edge: "west", style: "blank" },
      ],
    });
    const windowedSpec = buildMinimalFreeformRoomSpec({
      floorKind: "office-carpet",
      wallLooks: [
        { x: 3, y: 2, edge: "north", style: "window" },
        { x: 2, y: 3, edge: "west", style: "window" },
        // Hidden cut-away edges: must still not emit scene entries even when styled.
        { x: 4, y: 5, edge: "south", style: "window", palette: "cafe" },
        { x: 5, y: 3, edge: "east", style: "window", palette: "library" },
      ],
    });

    // Blank and unset styles draw byte-identically with no window glass fill.
    const unsetNorth = extractWallEntryGraphics(baseSpec, "wall:freeform:north:3,2");
    const blankNorth = extractWallEntryGraphics(blankSpec, "wall:freeform:north:3,2");
    expect(blankNorth.snap).toEqual(unsetNorth.snap);
    expect(unsetNorth.fills).not.toContain(0x7dd3fc);

    const unsetWest = extractWallEntryGraphics(baseSpec, "wall:freeform:west:2,3");
    const blankWest = extractWallEntryGraphics(blankSpec, "wall:freeform:west:2,3");
    expect(blankWest.snap).toEqual(unsetWest.snap);
    expect(unsetWest.fills).not.toContain(0x7dd3fc);

    // Tall windowed shell walls reuse drawWallWindow: 1 glass fill + 2 windowFrame strokes (frame + cross mullions).
    const winNorth = extractWallEntryGraphics(windowedSpec, "wall:freeform:north:3,2");
    expect(winNorth.fills).toContain(0x7dd3fc);
    expect(winNorth.strokes.filter((c) => c === 0x334155)).toHaveLength(2);
    expect(winNorth.snap.count).toBe(unsetNorth.snap.count + 3);
    expect(winNorth.boundsMinY).toBeCloseTo(unsetNorth.boundsMinY, 6);

    const winWest = extractWallEntryGraphics(windowedSpec, "wall:freeform:west:2,3");
    expect(winWest.fills).toContain(0x7dd3fc);
    expect(winWest.strokes.filter((c) => c === 0x334155)).toHaveLength(2);
    expect(winWest.snap.count).toBe(unsetWest.snap.count + 3);

    // Compare directly against legacy office north window (same drawWallWindow path and geometry).
    const legacyEntries = buildEnvironmentSceneEntries(FULL_CATALOG_WORLD_LAYOUT, UNIT_PROJECTION);
    try {
      const legacyWindow = legacyEntries.find((entry) => entry.id === "wall:office:north:3,1");
      if (legacyWindow === undefined || !(legacyWindow.node instanceof Graphics)) {
        throw new Error("Expected legacy office north windowed wall");
      }
      expect(winNorth.snap).toEqual(snapshotGraphics(legacyWindow.node));
    } finally {
      for (const entry of legacyEntries) {
        entry.node.destroy({ children: true });
      }
    }

    // Standalone explicit shell wall placed on outdoor grass with style:"window" and palette:"house" draws a tall house window.
    const standaloneWallSpec = buildMinimalFreeformRoomSpec({
      floorKind: "office-carpet",
      wallEdges: [{ x: 1, y: 1, edge: "north", kind: "shell", style: "window", palette: "house" }],
    });
    const standaloneHouseWin = extractWallEntryGraphics(
      standaloneWallSpec,
      "wall:freeform:north:1,1",
    );
    expect(standaloneHouseWin.fills).toContain(0xe4d6be); // house northFace
    expect(standaloneHouseWin.fills).toContain(0x93c5fd); // house windowGlass
    expect(standaloneHouseWin.strokes.filter((c) => c === 0x5c4033)).toHaveLength(2); // house windowFrame + mullions
    expect(standaloneHouseWin.boundsMinY).toBeLessThanOrEqual(-CUTAWAY_WALL_HEIGHT);

    // Hidden south/east cut-away edges still emit zero entries even with style:"window".
    const windowedMap = compileFreeformTownSpec(validateFreeformTownSpec(windowedSpec));
    const allEntries = buildEnvironmentSceneEntries(
      createWorldLayoutFromTownMap(windowedMap),
      UNIT_PROJECTION,
    );
    try {
      const wallAndPartIds = allEntries
        .filter((e) => e.id.startsWith("wall:") || e.id.startsWith("partition:"))
        .map((e) => e.id);
      expect(wallAndPartIds.some((id) => id.includes(":south:") || id.includes(":east:"))).toBe(
        false,
      );
    } finally {
      for (const entry of allEntries) {
        entry.node.destroy({ children: true });
      }
    }
  });

  it("draws a procedural glass band on top of windowed low partitions while keeping blank/unset low partitions unchanged", () => {
    const unsetPartSpec = buildMinimalFreeformRoomSpec({
      floorKind: "office-carpet",
      wallEdges: [
        { x: 3, y: 3, edge: "north", kind: "partition" },
        { x: 3, y: 3, edge: "west", kind: "partition" },
      ],
    });
    const blankPartSpec = buildMinimalFreeformRoomSpec({
      floorKind: "office-carpet",
      wallEdges: [
        { x: 3, y: 3, edge: "north", kind: "partition", style: "blank" },
        { x: 3, y: 3, edge: "west", kind: "partition", style: "blank" },
      ],
    });
    const windowedPartSpec = buildMinimalFreeformRoomSpec({
      floorKind: "office-carpet",
      wallEdges: [
        { x: 3, y: 3, edge: "north", kind: "partition", style: "window" },
        { x: 3, y: 3, edge: "west", kind: "partition", style: "window" },
      ],
    });

    const unsetNorth = extractWallEntryGraphics(unsetPartSpec, "partition:freeform:north:3,3");
    const blankNorth = extractWallEntryGraphics(blankPartSpec, "partition:freeform:north:3,3");
    expect(blankNorth.snap).toEqual(unsetNorth.snap);
    expect(unsetNorth.fills).not.toContain(0x7dd3fc);

    const shellNorth = extractWallEntryGraphics(windowedPartSpec, "wall:freeform:north:3,2");
    const glassNorth = extractWallEntryGraphics(windowedPartSpec, "partition:freeform:north:3,3");
    const glassWest = extractWallEntryGraphics(windowedPartSpec, "partition:freeform:west:3,3");

    // Glass band adds translucent windowGlass fill + 2 windowFrame strokes (frame + center mullion) on top.
    for (const part of [glassNorth, glassWest]) {
      expect(part.fills).toContain(0x7dd3fc);
      expect(part.fillAlphas).toContain(0.72);
      expect(part.strokes.filter((c) => c === 0x334155)).toHaveLength(2);
      expect(part.snap.count).toBe(unsetNorth.snap.count + 3);
      // Glass band rises above the blank low partition cap while staying much shorter than a tall shell wall.
      expect(part.boundsMinY).toBeLessThan(unsetNorth.boundsMinY);
      expect(part.boundsMinY).toBeGreaterThan(shellNorth.boundsMinY);
    }
  });

  it("picks WALL_PALETTES per edge from segment.wallStyle independent of the adjacent floor across all 8 palettes", () => {
    // Unset palette uses the floor-derived palette; overriding palette on an office floor matches a native room of that palette.
    const cafeRoomSpec = buildMinimalFreeformRoomSpec({ floorKind: "cafe-tile" });
    const officeWithCafeWallSpec = buildMinimalFreeformRoomSpec({
      floorKind: "office-carpet",
      wallLooks: [{ x: 3, y: 2, edge: "north", palette: "cafe" }],
    });
    const officeDefaultSpec = buildMinimalFreeformRoomSpec({ floorKind: "office-carpet" });

    const nativeCafeNorth = extractWallEntryGraphics(cafeRoomSpec, "wall:freeform:north:3,2");
    const overriddenOfficeNorth = extractWallEntryGraphics(
      officeWithCafeWallSpec,
      "wall:freeform:north:3,2",
    );
    const defaultOfficeNorth = extractWallEntryGraphics(
      officeDefaultSpec,
      "wall:freeform:north:3,2",
    );

    expect(overriddenOfficeNorth.snap).toEqual(nativeCafeNorth.snap);
    expect(overriddenOfficeNorth.fills).not.toEqual(defaultOfficeNorth.fills);
    // Adjacent unstyled edge on the same office room keeps the floor-derived office palette.
    const adjacentOfficeNorth = extractWallEntryGraphics(
      officeWithCafeWallSpec,
      "wall:freeform:north:4,2",
    );
    expect(adjacentOfficeNorth.fills).toEqual(defaultOfficeNorth.fills);

    // Every WallPaletteKey produces a distinct wall palette when applied on the same office-carpet floor,
    // and partition palette overrides also honor windowGlass/windowFrame for that palette.
    const fillSignatures = new Set<string>();
    const partitionWindowSignatures = new Map<WallPaletteKey, readonly number[]>();
    for (const paletteKey of WALL_PALETTE_KEYS) {
      const spec = buildMinimalFreeformRoomSpec({
        floorKind: "office-carpet",
        wallEdges: [
          { x: 3, y: 3, edge: "north", kind: "partition", style: "window", palette: paletteKey },
        ],
        wallLooks: [{ x: 3, y: 2, edge: "north", style: "window", palette: paletteKey }],
      });
      const wall = extractWallEntryGraphics(spec, "wall:freeform:north:3,2");
      const part = extractWallEntryGraphics(spec, "partition:freeform:north:3,3");
      fillSignatures.add(wall.fills.join(","));
      partitionWindowSignatures.set(paletteKey, part.fills);
    }
    expect(fillSignatures.size).toBe(WALL_PALETTE_KEYS.length);
    // Library partition glass band uses warm amber glass (0xfde68a), distinct from office cyan (0x7dd3fc).
    expect(partitionWindowSignatures.get("library")).toContain(0xfde68a);
    expect(partitionWindowSignatures.get("office")).toContain(0x7dd3fc);
  });

  it("derives deterministic base/light/dark/line palettes from #rrggbb hex colors and rejects invalid hex strings", () => {
    const wood = deriveFloorColorPalette("#a8825a");
    expect(wood).toEqual(deriveFloorColorPalette("#A8825A"));
    expect(wood.base).toBe(0xa8825a);
    expect(rgbLuminance(wood.light)).toBeGreaterThan(rgbLuminance(wood.base));
    expect(rgbLuminance(wood.base)).toBeGreaterThan(rgbLuminance(wood.dark));
    expect(rgbLuminance(wood.dark)).toBeGreaterThan(rgbLuminance(wood.line));

    for (const hex of ["#3b82f6", "#1e293b", "#e8dcc8", "#4a7d4e", "#9333ea"]) {
      const pal = deriveFloorColorPalette(hex);
      expect(pal.base).toBe(Number.parseInt(hex.slice(1), 16));
      for (const shade of [pal.base, pal.light, pal.dark, pal.line]) {
        expect(Number.isInteger(shade)).toBe(true);
        expect(shade).toBeGreaterThanOrEqual(0);
        expect(shade).toBeLessThanOrEqual(0xffffff);
      }
      expect(rgbLuminance(pal.light)).toBeGreaterThan(rgbLuminance(pal.base));
      expect(rgbLuminance(pal.dark)).toBeLessThan(rgbLuminance(pal.base));
      expect(rgbLuminance(pal.line)).toBeLessThanOrEqual(rgbLuminance(pal.dark));
    }

    // Extreme black and white stay valid 24-bit integers with distinct light vs dark for checker contrast.
    const black = deriveFloorColorPalette("#000000");
    expect(black.base).toBe(0x000000);
    expect(black.light).toBeGreaterThan(black.dark);
    const white = deriveFloorColorPalette("#ffffff");
    expect(white.base).toBe(0xffffff);
    expect(white.light).toBeGreaterThan(white.dark);

    for (const bad of ["", "#fff", "a8825a", "#gggggg", "#1234567", "red"]) {
      expect(() => deriveFloorColorPalette(bad), bad).toThrow(RangeError);
    }
  });

  it("renders floorLooks with each material pattern and derived hex palette while keeping tiles without a look unchanged", () => {
    const customHex = "#3b82f6";
    const pal = deriveFloorColorPalette(customHex);

    // All 4 materials produce distinct draw snapshots for the exact same color and base FloorKind.
    const materialSnaps = new Map<string, string>();
    for (const material of FLOOR_MATERIALS) {
      const g = new Graphics();
      drawTownFloors(
        g,
        singleFloorLayout("office-carpet", 1, 1, { material, color: customHex }),
        UNIT_PROJECTION,
      );
      materialSnaps.set(material, sha256Json(snapshotGraphics(g)));
      g.destroy();
    }
    expect(new Set(materialSnaps.values()).size).toBe(FLOOR_MATERIALS.length);

    // 1. wood -> drawWoodPlanks: 1 base fill + 3 line strokes (border + 2 plank seams).
    const woodG = new Graphics();
    drawTownFloors(
      woodG,
      singleFloorLayout("office-carpet", 1, 1, { material: "wood", color: customHex }),
      UNIT_PROJECTION,
    );
    expect(fillColorsOf(woodG)).toEqual([pal.base]);
    expect(strokeColorsOf(woodG)).toEqual([pal.line, pal.line, pal.line]);
    woodG.destroy();

    // 2. tile -> drawCheckerTile: 4 alternating light/dark sub-quads + 4 line grout strokes.
    const tileG = new Graphics();
    drawTownFloors(
      tileG,
      singleFloorLayout("office-carpet", 1, 1, { material: "tile", color: customHex }),
      UNIT_PROJECTION,
    );
    expect(fillColorsOf(tileG)).toEqual([pal.light, pal.dark, pal.light, pal.dark]);
    expect(strokeColorsOf(tileG)).toEqual([pal.line, pal.line, pal.line, pal.line]);
    tileG.destroy();

    // 3. carpet -> drawCarpetTile: even tile uses base, odd tile uses dark; border = line, stripe = light.
    const carpetG = new Graphics();
    drawTownFloors(
      carpetG,
      singleFloorLayout("house-wood", 2, 1, { material: "carpet", color: customHex }),
      UNIT_PROJECTION,
    );
    expect(fillColorsOf(carpetG)).toEqual([pal.base, pal.dark]);
    expect(strokeColorsOf(carpetG)).toEqual([pal.line, pal.light, pal.line, pal.light]);
    carpetG.destroy();

    // 4. stone -> drawBeveledStoneTile: 1 base fill + border (line) + inner concentric bevel polygon (light).
    const stoneG = new Graphics();
    drawTownFloors(
      stoneG,
      singleFloorLayout("office-carpet", 1, 1, { material: "stone", color: customHex }),
      UNIT_PROJECTION,
    );
    expect(fillColorsOf(stoneG)).toEqual([pal.base]);
    expect(strokeColorsOf(stoneG)).toEqual([pal.line, pal.light]);
    stoneG.destroy();

    // Material-only look falls back to FLOOR_CATALOG[kind].defaultColor.
    const materialOnlyG = new Graphics();
    const expectedDefaultColorPal = deriveFloorColorPalette(
      FLOOR_CATALOG["house-wood"].defaultColor,
    );
    drawTownFloors(
      materialOnlyG,
      singleFloorLayout("house-wood", 1, 1, { material: "stone" }),
      UNIT_PROJECTION,
    );
    expect(fillColorsOf(materialOnlyG)).toEqual([expectedDefaultColorPal.base]);
    expect(strokeColorsOf(materialOnlyG)).toEqual([
      expectedDefaultColorPal.line,
      expectedDefaultColorPal.light,
    ]);
    materialOnlyG.destroy();

    // Color-only look falls back to FLOOR_CATALOG[kind].defaultMaterial ("wood" for house-wood).
    const colorOnlyG = new Graphics();
    drawTownFloors(
      colorOnlyG,
      singleFloorLayout("house-wood", 1, 1, { color: customHex }),
      UNIT_PROJECTION,
    );
    expect(fillColorsOf(colorOnlyG)).toEqual([pal.base]);
    expect(strokeColorsOf(colorOnlyG)).toEqual([pal.line, pal.line, pal.line]);
    colorOnlyG.destroy();

    // Outdoor color-only looks also use FLOOR_CATALOG[kind].defaultMaterial (stone for path/plaza, carpet for grass).
    expect(FLOOR_CATALOG.path.defaultMaterial).toBe("stone");
    expect(FLOOR_CATALOG.plaza.defaultMaterial).toBe("stone");
    expect(FLOOR_CATALOG.grass.defaultMaterial).toBe("carpet");
    for (const outdoorKind of ["path", "plaza"] as const) {
      const outdoorColorG = new Graphics();
      drawTownFloors(
        outdoorColorG,
        singleFloorLayout(outdoorKind, 1, 1, { color: customHex }),
        UNIT_PROJECTION,
      );
      expect(fillColorsOf(outdoorColorG)).toEqual([pal.base]);
      expect(strokeColorsOf(outdoorColorG)).toEqual([pal.line, pal.light]);
      expect(sha256Json(snapshotGraphics(outdoorColorG))).toBe(materialSnaps.get("stone"));
      expect(sha256Json(snapshotGraphics(outdoorColorG))).not.toBe(materialSnaps.get("carpet"));
      outdoorColorG.destroy();
    }
    const grassColorG = new Graphics();
    drawTownFloors(
      grassColorG,
      singleFloorLayout("grass", 1, 1, { color: customHex }),
      UNIT_PROJECTION,
    );
    expect(sha256Json(snapshotGraphics(grassColorG))).toBe(materialSnaps.get("carpet"));
    grassColorG.destroy();

    // Tiles without a look (or with an empty look object) draw identically to drawFloorTile's kind switch.
    const noLookG = new Graphics();
    const emptyLookG = new Graphics();
    drawTownFloors(noLookG, singleFloorLayout("kitchen-tile"), UNIT_PROJECTION);
    drawTownFloors(emptyLookG, singleFloorLayout("kitchen-tile", 1, 1, {}), UNIT_PROJECTION);
    expect(snapshotGraphics(emptyLookG)).toEqual(snapshotGraphics(noLookG));
    noLookG.destroy();
    emptyLookG.destroy();

    // Compiled Schema 4 room with floorLooks on 2 tiles updates only those 2 tiles while keeping room kind and unstyled tiles intact.
    const plainRoomSpec = buildMinimalFreeformRoomSpec({ floorKind: "office-carpet" });
    const styledRoomSpec = buildMinimalFreeformRoomSpec({
      floorKind: "office-carpet",
      floorLookAt: {
        "2,2": { material: "wood", color: customHex },
        "3,2": { material: "tile", color: "#d97706" },
      },
    });
    const plainMap = compileFreeformTownSpec(validateFreeformTownSpec(plainRoomSpec));
    const styledMap = compileFreeformTownSpec(validateFreeformTownSpec(styledRoomSpec));
    expect(styledMap.floors).toEqual(plainMap.floors);

    const styledFloorG = new Graphics();
    drawTownFloors(styledFloorG, createWorldLayoutFromTownMap(styledMap), UNIT_PROJECTION);
    const styledFills = fillColorsOf(styledFloorG);
    expect(styledFills).toContain(pal.base);
    expect(styledFills).toContain(deriveFloorColorPalette("#d97706").light);
    expect(styledFills).toContain(0x3d5169); // unstyled office-carpet tiles kept intact
    styledFloorG.destroy();
  });
});
