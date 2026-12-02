import { Container, Graphics, Text } from "pixi.js";
import { fnv1a32 } from "../shared/hash.ts";
import { deriveAvatarShadeRamp } from "./avatarPalette.ts";
import {
  compareDepthSortKeys,
  depthSortKey,
  tileDiamondPoints,
  tileKey,
  tileToScreen,
  worldScaleForProjection,
  type DepthSortKey,
  type GridProjection,
  type ScreenPoint,
  type TileCoord,
} from "./grid.ts";
import type { ZoneLabelModel } from "./labelLayout.ts";
import type { WorldLayout, ZoneKind } from "./placement.ts";
import {
  PROP_OUTLINE_COLOR,
  drawFurnitureProp,
  drawSeatProp,
  type FurnitureDrawOptions,
} from "./propDraw.ts";
import {
  FLOOR_CATALOG,
  type FloorMaterial,
  type FloorTileLook,
  type WallEdgeStyle,
  type WallPaletteKey,
} from "./rooms.ts";
import {
  CAMPUS_FLOOR_BORDER_COLOR,
  CAMPUS_TRIM_ACCENT_COLOR,
  LABEL_TEXT_COLOR,
  LEGEND_BG_COLOR,
  LEGEND_BORDER_COLOR,
  POST_OFFICE_ACCENT_COLOR,
  STATE_COLORS,
  ZONE_LABEL_COLOR,
} from "./theme.ts";
import {
  CUTAWAY_WALL_HEIGHT,
  floorAt,
  isTileInRect,
  type BuildingDef,
  type CutawayWallEdge,
  type FloorKind,
  type TownMap,
} from "./townMap.ts";
import { normalizeHexColor } from "./townSpec.ts";

/** One depth-sorted node inside the unified scene container (wall, prop, chair, bench, or bot). */
export interface SceneEntry {
  readonly id: string;
  readonly node: Container;
  depthKey: DepthSortKey;
}

const WALL_THICKNESS_TILES = 0.16;
const WALL_BASEBOARD_UNIT = 7;
const LOW_PARTITION_HEIGHT = 14;
const LOW_PARTITION_BASEBOARD_UNIT = 4;
const LOW_PARTITION_GLASS_BAND_HEIGHT = 8;
const PORTAL_DOORWAY_HEIGHT = 42;
const PORTAL_LINTEL_BOTTOM = 36;
const WING_DOORWAY_HEIGHT = 16;
const LINK_CANOPY_BOTTOM = 48;
const LINK_CANOPY_TOP = 54;
const LINK_CURB_HEIGHT = 12;
const LINK_STREET_LIP_HEIGHT = 4;

interface WallPalette {
  readonly northFace: number;
  readonly westFace: number;
  readonly topCap: number;
  readonly cutEnd: number;
  readonly baseboard: number;
  readonly windowGlass: number;
  readonly windowFrame: number;
}

const OFFICE_WALL_PALETTE: WallPalette = {
  northFace: 0xc2cedd,
  westFace: 0x9fb0c5,
  topCap: 0x3b495e,
  cutEnd: 0x64748b,
  baseboard: 0x475569,
  windowGlass: 0x7dd3fc,
  windowFrame: 0x334155,
};

const HOUSE_WALL_PALETTE: WallPalette = {
  northFace: 0xe4d6be,
  westFace: 0xcab89c,
  topCap: 0x6b4f3d,
  cutEnd: 0x8c6d56,
  baseboard: 0x7c5a43,
  windowGlass: 0x93c5fd,
  windowFrame: 0x5c4033,
};

const WALL_PALETTES: Readonly<Record<WallPaletteKey, WallPalette>> = {
  office: OFFICE_WALL_PALETTE,
  house: HOUSE_WALL_PALETTE,
  "post-office": {
    northFace: 0xdcd4c6,
    westFace: 0xc0b6a5,
    topCap: POST_OFFICE_ACCENT_COLOR,
    cutEnd: 0x4b6a94,
    baseboard: 0x2f435e,
    windowGlass: 0x7dd3fc,
    windowFrame: 0x1e3a5f,
  },
  cafe: {
    northFace: 0xe9d8bc,
    westFace: 0xd1bc99,
    topCap: 0x6f432b,
    cutEnd: 0x8f5b3e,
    baseboard: 0x6b4226,
    windowGlass: 0xfde68a,
    windowFrame: 0x5c3a21,
  },
  "review-desk": {
    northFace: 0xbdd2d4,
    westFace: 0x9ab4b8,
    topCap: 0x284b52,
    cutEnd: 0x436d75,
    baseboard: 0x2f535a,
    windowGlass: 0x7dd3fc,
    windowFrame: 0x1e3a40,
  },
  library: {
    northFace: 0xd8c3b0,
    westFace: 0xbea48e,
    topCap: 0x6e2c2c,
    cutEnd: 0x8b4444,
    baseboard: 0x4f2722,
    windowGlass: 0xfde68a,
    windowFrame: 0x4a2511,
  },
  gym: {
    northFace: 0xc6d6cd,
    westFace: 0xa5bbb0,
    topCap: 0x27594a,
    cutEnd: 0x3b7664,
    baseboard: 0x26483e,
    windowGlass: 0x99f6e4,
    windowFrame: 0x1e3a32,
  },
  "ceo-office": {
    northFace: 0xe3d7c6,
    westFace: 0xc9b9a4,
    topCap: 0x5c2e2e,
    cutEnd: 0x7c4545,
    baseboard: 0x4d2c20,
    windowGlass: 0xfde68a,
    windowFrame: 0x47281e,
  },
};

const GRASS_SHADES: readonly number[] = [0x4a7d4e, 0x4f8453, 0x457649, 0x548a58];
const PATH_SHADES: readonly number[] = [0x6c7582, 0x656e7b, 0x727b88];
const PLAZA_SHADES: readonly number[] = [0xa99f8f, 0xb2a898];

function lerpPoint(a: ScreenPoint, b: ScreenPoint, t: number): ScreenPoint {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
  };
}

function drawTileDiamond(
  g: Graphics,
  corners: readonly [ScreenPoint, ScreenPoint, ScreenPoint, ScreenPoint],
  fill: number,
  strokeColor: number,
  strokeAlpha = 0.35,
): void {
  const [top, right, bottom, left] = corners;
  g.poly([top.x, top.y, right.x, right.y, bottom.x, bottom.y, left.x, left.y])
    .fill(fill)
    .stroke({ color: strokeColor, width: 1, alpha: strokeAlpha });
}

function drawWoodPlanks(
  g: Graphics,
  corners: readonly [ScreenPoint, ScreenPoint, ScreenPoint, ScreenPoint],
  fill: number,
  seamColor: number,
): void {
  const [top, right, bottom, left] = corners;
  drawTileDiamond(g, corners, fill, seamColor, 0.45);
  for (const frac of [0.33, 0.67]) {
    const start = lerpPoint(top, left, frac);
    const end = lerpPoint(right, bottom, frac);
    g.moveTo(start.x, start.y).lineTo(end.x, end.y).stroke({
      color: seamColor,
      width: 1,
      alpha: 0.42,
    });
  }
}

function drawCheckerTile(
  g: Graphics,
  corners: readonly [ScreenPoint, ScreenPoint, ScreenPoint, ScreenPoint],
  light: number,
  dark: number,
  groutColor: number,
): void {
  const [top, right, bottom, left] = corners;
  const center = { x: (top.x + bottom.x) / 2, y: (top.y + bottom.y) / 2 };
  const midNE = lerpPoint(top, right, 0.5);
  const midSE = lerpPoint(right, bottom, 0.5);
  const midSW = lerpPoint(left, bottom, 0.5);
  const midNW = lerpPoint(top, left, 0.5);
  const subQuads: readonly {
    readonly pts: readonly [ScreenPoint, ScreenPoint, ScreenPoint, ScreenPoint];
    readonly fill: number;
  }[] = [
    { pts: [top, midNE, center, midNW], fill: light },
    { pts: [midNE, right, midSE, center], fill: dark },
    { pts: [center, midSE, bottom, midSW], fill: light },
    { pts: [midNW, center, midSW, left], fill: dark },
  ];
  for (const quad of subQuads) {
    const [q0, q1, q2, q3] = quad.pts;
    g.poly([q0.x, q0.y, q1.x, q1.y, q2.x, q2.y, q3.x, q3.y])
      .fill(quad.fill)
      .stroke({ color: groutColor, width: 1, alpha: 0.4 });
  }
}

function drawCarpetTile(
  g: Graphics,
  corners: readonly [ScreenPoint, ScreenPoint, ScreenPoint, ScreenPoint],
  tile: TileCoord,
  palette: {
    readonly even: number;
    readonly odd: number;
    readonly border: number;
    readonly stripe: number;
  },
): void {
  const [top, right, bottom, left] = corners;
  const shade = (tile.x + tile.y) % 2 === 0 ? palette.even : palette.odd;
  drawTileDiamond(g, corners, shade, palette.border, 0.45);
  const p0 = lerpPoint(top, right, 0.35);
  const p1 = lerpPoint(left, bottom, 0.35);
  g.moveTo(p0.x, p0.y).lineTo(p1.x, p1.y).stroke({ color: palette.stripe, width: 1, alpha: 0.28 });
}

function drawBeveledStoneTile(
  g: Graphics,
  corners: readonly [ScreenPoint, ScreenPoint, ScreenPoint, ScreenPoint],
  fill: number,
  borderColor: number,
  bevelColor: number,
  bevelAlpha: number,
): void {
  const [top, right, bottom, left] = corners;
  drawTileDiamond(g, corners, fill, borderColor, 0.55);
  const center = { x: (top.x + bottom.x) / 2, y: (top.y + bottom.y) / 2 };
  const inTop = lerpPoint(center, top, 0.72);
  const inRight = lerpPoint(center, right, 0.72);
  const inBottom = lerpPoint(center, bottom, 0.72);
  const inLeft = lerpPoint(center, left, 0.72);
  g.poly([inTop.x, inTop.y, inRight.x, inRight.y, inBottom.x, inBottom.y, inLeft.x, inLeft.y])
    .stroke({ color: bevelColor, width: 1, alpha: bevelAlpha });
}

function drawCrossJointLines(
  g: Graphics,
  corners: readonly [ScreenPoint, ScreenPoint, ScreenPoint, ScreenPoint],
  color: number,
  alpha: number,
): void {
  const [top, right, bottom, left] = corners;
  const midNW = lerpPoint(top, left, 0.5);
  const midSE = lerpPoint(right, bottom, 0.5);
  const midNE = lerpPoint(top, right, 0.5);
  const midSW = lerpPoint(left, bottom, 0.5);
  g.moveTo(midNW.x, midNW.y)
    .lineTo(midSE.x, midSE.y)
    .moveTo(midNE.x, midNE.y)
    .lineTo(midSW.x, midSW.y)
    .stroke({ color, width: 1, alpha });
}

/** Four-tone floor palette derived from a single `#rrggbb` base hex color. */
interface FloorColorPalette {
  readonly base: number;
  readonly light: number;
  readonly dark: number;
  readonly line: number;
}

/**
 * Derives a deterministic 4-tone floor palette (`base`, `light`, `dark`, `line`)
 * from a `#rrggbb` hex color using the shared HSV shade-ramp helper.
 */
export function deriveFloorColorPalette(hexColor: string): FloorColorPalette {
  const normalized = normalizeHexColor(hexColor);
  if (normalized === undefined) {
    throw new RangeError(`Expected #rrggbb hex color, received "${hexColor}"`);
  }
  const rgb = Number.parseInt(normalized.slice(1), 16);
  const [light, base, dark, line] = deriveAvatarShadeRamp(rgb);
  return { base, light, dark, line };
}

function drawFloorTileWithLook(
  g: Graphics,
  corners: readonly [ScreenPoint, ScreenPoint, ScreenPoint, ScreenPoint],
  tile: TileCoord,
  kind: FloorKind,
  look: FloorTileLook,
): void {
  const defaults = FLOOR_CATALOG[kind];
  const material: FloorMaterial = look.material ?? defaults.defaultMaterial;
  const palette = deriveFloorColorPalette(look.color ?? defaults.defaultColor);

  switch (material) {
    case "wood":
      drawWoodPlanks(g, corners, palette.base, palette.line);
      return;
    case "tile":
      drawCheckerTile(g, corners, palette.light, palette.dark, palette.line);
      return;
    case "carpet":
      drawCarpetTile(g, corners, tile, {
        even: palette.base,
        odd: palette.dark,
        border: palette.line,
        stripe: palette.light,
      });
      return;
    case "stone":
      drawBeveledStoneTile(g, corners, palette.base, palette.line, palette.light, 0.5);
      return;
    default: {
      const unreachable: never = material;
      throw new Error(`Unhandled floor material: ${String(unreachable)}`);
    }
  }
}

function drawFloorTile(
  g: Graphics,
  tile: TileCoord,
  kind: FloorKind,
  projection: GridProjection,
  scale: number,
  look?: FloorTileLook,
): void {
  const corners = tileDiamondPoints(tile, projection);
  if (look !== undefined && (look.material !== undefined || look.color !== undefined)) {
    drawFloorTileWithLook(g, corners, tile, kind, look);
    return;
  }
  const [top, right, bottom, left] = corners;
  const hash = fnv1a32(`${tile.x},${tile.y}`);

  switch (kind) {
    case "grass": {
      const shade = GRASS_SHADES[hash % GRASS_SHADES.length] ?? GRASS_SHADES[0] ?? 0x4a7d4e;
      drawTileDiamond(g, corners, shade, 0x3b663f, 0.28);
      if (hash % 3 === 0) {
        const cx = (top.x + bottom.x) / 2 + (((hash >> 3) % 7) - 3) * 1.8 * scale;
        const cy = (top.y + bottom.y) / 2 + (((hash >> 6) % 5) - 2) * 1.1 * scale;
        const blade = Math.max(1.5, 3 * scale);
        g.moveTo(cx, cy)
          .lineTo(cx - blade * 0.6, cy - blade)
          .moveTo(cx + blade * 0.4, cy)
          .lineTo(cx + blade * 0.8, cy - blade * 0.9)
          .stroke({ color: 0x67a36b, width: 1, alpha: 0.65 });
      }
      return;
    }
    case "path": {
      const shade = PATH_SHADES[hash % PATH_SHADES.length] ?? PATH_SHADES[0] ?? 0x6c7582;
      drawTileDiamond(g, corners, shade, 0x47505c, 0.55);
      // Subtle stone paver joint across the tile.
      drawCrossJointLines(g, corners, 0x4b5563, 0.4);
      return;
    }
    case "plaza": {
      const shade = PLAZA_SHADES[(tile.x + tile.y) % PLAZA_SHADES.length] ?? 0xa99f8f;
      drawBeveledStoneTile(g, corners, shade, 0x7c7265, 0xc9c0b1, 0.5);
      return;
    }
    case "office-carpet": {
      drawCarpetTile(g, corners, tile, {
        even: 0x3d5169,
        odd: 0x384b61,
        border: CAMPUS_FLOOR_BORDER_COLOR,
        stripe: 0x4c6480,
      });
      return;
    }
    case "corridor-carpet": {
      drawCarpetTile(g, corners, tile, {
        even: 0x445a74,
        odd: 0x3e536b,
        border: CAMPUS_FLOOR_BORDER_COLOR,
        stripe: 0x5c7999,
      });
      // Longitudinal runner trim lines along the corridor's west and east edges.
      for (const edgeFrac of [0.15, 0.85]) {
        const start = lerpPoint(top, right, edgeFrac);
        const end = lerpPoint(left, bottom, edgeFrac);
        g.moveTo(start.x, start.y).lineTo(end.x, end.y).stroke({
          color: CAMPUS_TRIM_ACCENT_COLOR,
          width: Math.max(1, 1.3 * scale),
          alpha: 0.55,
        });
      }
      return;
    }
    case "meeting-wood": {
      drawWoodPlanks(g, corners, 0x7d583e, 0x573b27);
      return;
    }
    case "house-wood": {
      drawWoodPlanks(g, corners, 0xa8825a, 0x7a5c3c);
      return;
    }
    case "kitchen-tile": {
      drawCheckerTile(g, corners, 0xd9d3c7, 0x7d8c94, 0x58656c);
      return;
    }
    case "post-office-tile": {
      const shade = (tile.x + tile.y) % 2 === 0 ? 0x918a7c : 0x847d70;
      drawTileDiamond(g, corners, shade, 0x595348, 0.5);
      const midNE = lerpPoint(top, right, 0.5);
      const midSW = lerpPoint(left, bottom, 0.5);
      const midNW = lerpPoint(top, left, 0.5);
      const midSE = lerpPoint(right, bottom, 0.5);
      g.moveTo(midNE.x, midNE.y)
        .lineTo(midSW.x, midSW.y)
        .stroke({ color: 0x6b8299, width: 1, alpha: 0.4 })
        .moveTo(midNW.x, midNW.y)
        .lineTo(midSE.x, midSE.y)
        .stroke({ color: 0xa8a092, width: 1, alpha: 0.35 });
      return;
    }
    case "cafe-tile": {
      drawCheckerTile(g, corners, 0xe8dcc8, 0x9c6644, 0x6b4c35);
      return;
    }
    case "review-carpet": {
      drawCarpetTile(g, corners, tile, {
        even: 0x365561,
        odd: 0x304d58,
        border: CAMPUS_FLOOR_BORDER_COLOR,
        stripe: 0x4b7785,
      });
      return;
    }
    case "library-wood": {
      drawWoodPlanks(g, corners, 0x6b3f2b, 0x4a291a);
      return;
    }
    case "gym-mat": {
      const shade = (tile.x + tile.y) % 2 === 0 ? 0x2d4a46 : 0x28433f;
      drawTileDiamond(g, corners, shade, 0x1c312e, 0.55);
      drawCrossJointLines(g, corners, 0x44756e, 0.42);
      return;
    }
    case "ceo-carpet": {
      drawCarpetTile(g, corners, tile, {
        even: 0x5c3645,
        odd: 0x522f3d,
        border: 0x3b202b,
        stripe: 0x734658,
      });
      return;
    }
    case "vault-stone": {
      const shade = (tile.x + tile.y) % 2 === 0 ? 0x5c6270 : 0x525866;
      drawBeveledStoneTile(g, corners, shade, 0x373c47, 0xb59b5c, 0.45);
      return;
    }
    default: {
      const unreachable: never = kind;
      throw new Error(`Unhandled floor kind: ${String(unreachable)}`);
    }
  }
}

function fallbackFloorKindForZone(zone: ZoneKind | undefined): FloorKind {
  switch (zone) {
    case "work":
      return "office-carpet";
    case "homes":
      return "house-wood";
    case "civic":
      return "plaza";
    case "lounge":
    case undefined:
      return "grass";
    default: {
      const unreachable: never = zone;
      throw new Error(`Unhandled zone kind: ${String(unreachable)}`);
    }
  }
}

function isCorridorFlankedByWing(townMap: TownMap, y: number): boolean {
  const { reviewWingRect } = townMap.campus;
  return y >= reviewWingRect.y && y < reviewWingRect.y + reviewWingRect.height;
}

function isStreetCrossingCorridorRow(townMap: TownMap, x: number, y: number): boolean {
  return (
    floorAt(townMap, { x: x - 1, y }) === "path" ||
    floorAt(townMap, { x: x + 1, y }) === "path"
  );
}

/**
 * Draws the raised walkway edge and curb drop shadow along the exterior link corridor
 * (especially across the street y9..10) on the static floor layer so it never hides avatars.
 */
function drawCorridorWalkwayEdges(
  g: Graphics,
  townMap: TownMap,
  projection: GridProjection,
  scale: number,
): void {
  const { corridorRect } = townMap.campus;
  const dropOffset = Math.max(1.5, 3 * scale);
  const trimWidth = Math.max(1.2, 2.2 * scale);

  for (let y = corridorRect.y; y < corridorRect.y + corridorRect.height; y += 1) {
    if (isCorridorFlankedByWing(townMap, y)) {
      continue;
    }
    const tile: TileCoord = { x: corridorRect.x, y };
    if (floorAt(townMap, tile) !== "corridor-carpet") {
      continue;
    }
    const [top, right, bottom, left] = tileDiamondPoints(tile, projection);
    const streetRow = isStreetCrossingCorridorRow(townMap, tile.x, tile.y);

    // Subtle raised-walkway shadow cast onto the east (+x) street/grass side.
    g.poly([
      right.x,
      right.y,
      bottom.x,
      bottom.y,
      bottom.x,
      bottom.y + dropOffset,
      right.x,
      right.y + dropOffset,
    ]).fill({ color: PROP_OUTLINE_COLOR, alpha: streetRow ? 0.38 : 0.25 });

    // Slightly raised metallic/slate walkway curbs along both outer sides of the link.
    g.moveTo(top.x, top.y)
      .lineTo(left.x, left.y)
      .moveTo(right.x, right.y)
      .lineTo(bottom.x, bottom.y)
      .stroke({ color: 0x1e293b, width: trimWidth + 1, alpha: 0.85 })
      .moveTo(top.x, top.y)
      .lineTo(left.x, left.y)
      .moveTo(right.x, right.y)
      .lineTo(bottom.x, bottom.y)
      .stroke({ color: streetRow ? 0x94a3b8 : CAMPUS_TRIM_ACCENT_COLOR, width: trimWidth, alpha: 0.9 });

    if (streetRow) {
      // Subtle threshold accent ticks marking the covered link across the street.
      const midW = lerpPoint(top, left, 0.5);
      const midE = lerpPoint(right, bottom, 0.5);
      const inW = lerpPoint(midW, midE, 0.14);
      const inE = lerpPoint(midE, midW, 0.14);
      g.moveTo(midW.x, midW.y)
        .lineTo(inW.x, inW.y)
        .moveTo(midE.x, midE.y)
        .lineTo(inE.x, inE.y)
        .stroke({ color: 0xcbd5e1, width: Math.max(1, 1.4 * scale), alpha: 0.7 });
    }
  }
}

/**
 * Draws the static floor layer once for the entire map.
 * Uses `layout.townMap.floors` when present, or falls back to procedural floor kinds for custom layouts.
 */
export function drawTownFloors(
  graphics: Graphics,
  layout: WorldLayout,
  projection: GridProjection,
): void {
  graphics.clear();
  const scale = worldScaleForProjection(projection);
  const townMap = layout.townMap;

  if (townMap !== undefined) {
    const floorLooks = townMap.floorLooks;
    for (let y = 0; y < townMap.rows; y += 1) {
      const row = townMap.floors[y];
      if (row === undefined) {
        continue;
      }
      for (let x = 0; x < townMap.cols; x += 1) {
        const kind = row[x];
        if (kind !== undefined) {
          const tile: TileCoord = { x, y };
          const key = floorLooks !== undefined ? tileKey(tile) : undefined;
          const look =
            floorLooks !== undefined && key !== undefined && Object.hasOwn(floorLooks, key)
              ? floorLooks[key]
              : undefined;
          drawFloorTile(graphics, tile, kind, projection, scale, look);
        }
      }
    }
    drawCorridorWalkwayEdges(graphics, townMap, projection, scale);
    return;
  }

  const zoneByKey = new Map<string, ZoneKind>();
  for (const region of layout.zones) {
    for (const tile of region.tiles) {
      zoneByKey.set(tileKey(tile), region.kind);
    }
  }
  for (let y = 0; y < layout.rows; y += 1) {
    for (let x = 0; x < layout.cols; x += 1) {
      const tile: TileCoord = { x, y };
      const kind = fallbackFloorKindForZone(zoneByKey.get(tileKey(tile)));
      drawFloorTile(graphics, tile, kind, projection, scale);
    }
  }
}

function shouldDrawWallWindow(
  building: BuildingDef,
  edge: CutawayWallEdge,
  localIndex: number,
): boolean {
  switch (building.kind) {
    case "office":
      if (edge === "north") {
        // Keep the whiteboard span (local x 10..11) and corners solid.
        return localIndex === 2 || localIndex === 4 || localIndex === 6 || localIndex === 8;
      }
      return localIndex === 2 || localIndex === 4;
    case "house":
      if (edge === "north") {
        return localIndex === 1;
      }
      // Keep kitchen wall (local y 0..2) solid behind fridge/stove/counter.
      return localIndex === 3;
    case "post-office":
      // Keep north wall solid behind the tall parcel shelves and package pile (local x 0..3).
      return edge === "west" && localIndex === 2;
    case "cafe":
      // Keep north wall (local x 0..2) solid behind the espresso counter.
      return edge === "north" ? localIndex === 3 : localIndex === 1 || localIndex === 3;
    case "review-desk":
      return edge === "north" ? localIndex === 1 || localIndex === 3 : localIndex === 2;
    case "library":
      // Keep north wall (local x 0..3) solid behind the tall bookshelves.
      return edge === "north" ? localIndex === 4 : localIndex === 1 || localIndex === 3;
    case "gym":
      // Keep north wall (local x 0..1 and 3..4) solid behind the weight racks.
      return edge === "north" ? localIndex === 2 : localIndex === 2 || localIndex === 3;
    case "ceo-office":
      // Keep north wall solid behind corner plants (0, 7) and north sofa (4..5).
      return edge === "north" ? localIndex === 2 || localIndex === 6 : localIndex === 2 || localIndex === 4;
    default: {
      const unreachable: never = building.kind;
      throw new Error(`Unhandled building kind: ${String(unreachable)}`);
    }
  }
}

function drawWallWindow(
  g: Graphics,
  p0: ScreenPoint,
  p1: ScreenPoint,
  wallHeight: number,
  palette: WallPalette,
): void {
  const s0 = lerpPoint(p0, p1, 0.2);
  const s1 = lerpPoint(p0, p1, 0.8);
  const botOff = wallHeight * 0.32;
  const topOff = wallHeight * 0.78;
  const b0 = { x: s0.x, y: s0.y - botOff };
  const b1 = { x: s1.x, y: s1.y - botOff };
  const t1 = { x: s1.x, y: s1.y - topOff };
  const t0 = { x: s0.x, y: s0.y - topOff };

  g.poly([b0.x, b0.y, b1.x, b1.y, t1.x, t1.y, t0.x, t0.y])
    .fill(palette.windowGlass)
    .stroke({ color: palette.windowFrame, width: 1.2 });

  // Vertical and horizontal window mullions.
  const midBot = lerpPoint(b0, b1, 0.5);
  const midTop = lerpPoint(t0, t1, 0.5);
  const midLeft = lerpPoint(b0, t0, 0.5);
  const midRight = lerpPoint(b1, t1, 0.5);
  g.moveTo(midBot.x, midBot.y)
    .lineTo(midTop.x, midTop.y)
    .moveTo(midLeft.x, midLeft.y)
    .lineTo(midRight.x, midRight.y)
    .stroke({ color: palette.windowFrame, width: 1 });
}

function drawLowPartitionGlassBand(
  g: Graphics,
  p0Top: ScreenPoint,
  p1Top: ScreenPoint,
  q0Top: ScreenPoint,
  q1Top: ScreenPoint,
  bandHeight: number,
  palette: WallPalette,
): void {
  const b0 = lerpPoint(p0Top, q0Top, 0.5);
  const b1 = lerpPoint(p1Top, q1Top, 0.5);
  const t0: ScreenPoint = { x: b0.x, y: b0.y - bandHeight };
  const t1: ScreenPoint = { x: b1.x, y: b1.y - bandHeight };

  g.poly([b0.x, b0.y, b1.x, b1.y, t1.x, t1.y, t0.x, t0.y])
    .fill({ color: palette.windowGlass, alpha: 0.72 })
    .stroke({ color: palette.windowFrame, width: 1.2 });

  const midBot = lerpPoint(b0, b1, 0.5);
  const midTop = lerpPoint(t0, t1, 0.5);
  g.moveTo(midBot.x, midBot.y)
    .lineTo(midTop.x, midTop.y)
    .stroke({ color: palette.windowFrame, width: 1 });
}

interface WallSegmentOptions {
  readonly building: BuildingDef;
  readonly edge: CutawayWallEdge;
  readonly localIndex: number;
  readonly isCorner: boolean;
  readonly isCutEnd: boolean;
  readonly projection: GridProjection;
}

interface EdgeGeometry {
  readonly p0: ScreenPoint;
  readonly p1: ScreenPoint;
  readonly out: ScreenPoint;
  readonly outCorner: ScreenPoint;
  readonly scale: number;
}

function makeEdgeGeometry(
  edge: CutawayWallEdge,
  projection: GridProjection,
  thicknessTiles: number = WALL_THICKNESS_TILES,
): EdgeGeometry {
  const halfW = projection.tileWidth / 2;
  const halfH = projection.tileHeight / 2;
  const topCorner: ScreenPoint = { x: 0, y: -halfH };
  const rightCorner: ScreenPoint = { x: halfW, y: 0 };
  const leftCorner: ScreenPoint = { x: -halfW, y: 0 };
  const outN: ScreenPoint = { x: halfW * thicknessTiles, y: -halfH * thicknessTiles };
  const outW: ScreenPoint = { x: -halfW * thicknessTiles, y: -halfH * thicknessTiles };
  return {
    p0: topCorner,
    p1: edge === "north" ? rightCorner : leftCorner,
    out: edge === "north" ? outN : outW,
    outCorner: { x: outN.x + outW.x, y: outN.y + outW.y },
    scale: worldScaleForProjection(projection),
  };
}

interface EdgeSubPrismOptions {
  readonly geom: EdgeGeometry;
  readonly t0: number;
  readonly t1: number;
  readonly z0Unit: number;
  readonly z1Unit: number;
  readonly faceColor: number;
  readonly topColor: number;
  readonly endColor: number;
  readonly drawStartEnd?: boolean;
  readonly drawFinishEnd?: boolean;
}

function drawEdgeSubPrism(g: Graphics, options: EdgeSubPrismOptions): void {
  const { geom, t0, t1, z0Unit, z1Unit, faceColor, topColor, endColor } = options;
  const z0 = z0Unit * geom.scale;
  const z1 = z1Unit * geom.scale;
  const a0 = lerpPoint(geom.p0, geom.p1, t0);
  const a1 = lerpPoint(geom.p0, geom.p1, t1);
  const a0Bot: ScreenPoint = { x: a0.x, y: a0.y - z0 };
  const a1Bot: ScreenPoint = { x: a1.x, y: a1.y - z0 };
  const a0Top: ScreenPoint = { x: a0.x, y: a0.y - z1 };
  const a1Top: ScreenPoint = { x: a1.x, y: a1.y - z1 };
  const b0Bot: ScreenPoint = { x: a0Bot.x + geom.out.x, y: a0Bot.y + geom.out.y };
  const b1Bot: ScreenPoint = { x: a1Bot.x + geom.out.x, y: a1Bot.y + geom.out.y };
  const b0Top: ScreenPoint = { x: a0Top.x + geom.out.x, y: a0Top.y + geom.out.y };
  const b1Top: ScreenPoint = { x: a1Top.x + geom.out.x, y: a1Top.y + geom.out.y };
  const outline = { color: PROP_OUTLINE_COLOR, width: 1 } as const;

  if (options.drawStartEnd) {
    g.poly([a0Bot.x, a0Bot.y, b0Bot.x, b0Bot.y, b0Top.x, b0Top.y, a0Top.x, a0Top.y])
      .fill(endColor)
      .stroke(outline);
  }
  g.poly([a0Bot.x, a0Bot.y, a1Bot.x, a1Bot.y, a1Top.x, a1Top.y, a0Top.x, a0Top.y])
    .fill(faceColor)
    .stroke(outline);
  g.poly([a0Top.x, a0Top.y, a1Top.x, a1Top.y, b1Top.x, b1Top.y, b0Top.x, b0Top.y])
    .fill(topColor)
    .stroke(outline);
  if (options.drawFinishEnd) {
    g.poly([a1Bot.x, a1Bot.y, b1Bot.x, b1Bot.y, b1Top.x, b1Top.y, a1Top.x, a1Top.y])
      .fill(endColor)
      .stroke(outline);
  }
}

interface EdgePrismOptions {
  readonly edge: CutawayWallEdge;
  readonly heightUnit: number;
  readonly baseboardUnit: number;
  readonly palette: WallPalette;
  readonly isCorner: boolean;
  readonly isCutEnd: boolean;
  readonly projection: GridProjection;
  readonly drawWindow?: (
    g: Graphics,
    p0: ScreenPoint,
    p1: ScreenPoint,
    wallHeight: number,
    palette: WallPalette,
  ) => void;
  readonly glassBand?: boolean;
}

/**
 * Draws one isometric edge wall/partition prism in local tile coordinates around `(0, 0)`.
 * Shared by 56 px cut-away exterior walls and low (<= 20 px) interior campus partitions.
 */
function drawEdgePrism(g: Graphics, options: EdgePrismOptions): void {
  const { edge, heightUnit, baseboardUnit, palette, isCorner, isCutEnd, projection, drawWindow } =
    options;
  const geom = makeEdgeGeometry(edge, projection);
  const wallHeight = heightUnit * geom.scale;
  const baseboardHeight = baseboardUnit * geom.scale;
  const faceColor = edge === "north" ? palette.northFace : palette.westFace;

  const p0Top: ScreenPoint = { x: geom.p0.x, y: geom.p0.y - wallHeight };
  const p1Top: ScreenPoint = { x: geom.p1.x, y: geom.p1.y - wallHeight };

  // Miter the NW exterior corner so north and west wall top caps meet cleanly.
  const q0: ScreenPoint = isCorner
    ? { x: geom.p0.x + geom.outCorner.x, y: geom.p0.y + geom.outCorner.y }
    : { x: geom.p0.x + geom.out.x, y: geom.p0.y + geom.out.y };
  const q1: ScreenPoint = { x: geom.p1.x + geom.out.x, y: geom.p1.y + geom.out.y };
  const q0Top: ScreenPoint = { x: q0.x, y: q0.y - wallHeight };
  const q1Top: ScreenPoint = { x: q1.x, y: q1.y - wallHeight };
  const outline = { color: PROP_OUTLINE_COLOR, width: 1 } as const;

  // Inner visible wall face.
  g.poly([geom.p0.x, geom.p0.y, geom.p1.x, geom.p1.y, p1Top.x, p1Top.y, p0Top.x, p0Top.y])
    .fill(faceColor)
    .stroke(outline);

  // Baseboard molding strip along the floor line.
  g.poly([
    geom.p0.x,
    geom.p0.y,
    geom.p1.x,
    geom.p1.y,
    geom.p1.x,
    geom.p1.y - baseboardHeight,
    geom.p0.x,
    geom.p0.y - baseboardHeight,
  ])
    .fill(palette.baseboard)
    .stroke(outline);

  if (drawWindow !== undefined) {
    drawWindow(g, geom.p0, geom.p1, wallHeight, palette);
  }

  // Top cut-away cap.
  g.poly([p0Top.x, p0Top.y, p1Top.x, p1Top.y, q1Top.x, q1Top.y, q0Top.x, q0Top.y])
    .fill(palette.topCap)
    .stroke(outline);

  // Exposed solid cut-away cross-section at the open east (north wall) or south (west wall) end.
  if (isCutEnd) {
    g.poly([geom.p1.x, geom.p1.y, q1.x, q1.y, q1Top.x, q1Top.y, p1Top.x, p1Top.y])
      .fill(palette.cutEnd)
      .stroke(outline);
  }

  // Procedural glazed privacy band mounted on top of windowed low partitions.
  if (options.glassBand === true) {
    drawLowPartitionGlassBand(
      g,
      p0Top,
      p1Top,
      q0Top,
      q1Top,
      LOW_PARTITION_GLASS_BAND_HEIGHT * geom.scale,
      palette,
    );
  }
}

/**
 * Draws one cut-away back wall prism segment (56 px tall at unit scale) in local tile coordinates
 * around the tile center `(0, 0)`.
 */
function drawWallSegment(g: Graphics, options: WallSegmentOptions): void {
  const { building, edge, localIndex, isCorner, isCutEnd, projection } = options;
  drawEdgePrism(g, {
    edge,
    heightUnit: CUTAWAY_WALL_HEIGHT,
    baseboardUnit: WALL_BASEBOARD_UNIT,
    palette: WALL_PALETTES[building.kind],
    isCorner,
    isCutEnd,
    projection,
    ...(shouldDrawWallWindow(building, edge, localIndex) ? { drawWindow: drawWallWindow } : {}),
  });
}

type DoorwayFrameStyle = "portal" | "wing";

interface DoorwayFrameOptions {
  readonly edge: CutawayWallEdge;
  readonly style: DoorwayFrameStyle;
  readonly palette: WallPalette;
  readonly projection: GridProjection;
}

/**
 * Draws an architectural doorway frame on a campus threshold edge:
 * - `"portal"` (office <-> corridor): full open-center jambs + overhead lintel + floor threshold sill.
 * - `"wing"` (corridor <-> Review Desk wing): low cut-away framed jamb pilasters (<= 20 px) + floor threshold sill
 *   so corridor traffic is never occluded.
 */
function drawDoorwayFrame(g: Graphics, options: DoorwayFrameOptions): void {
  const { edge, style, palette, projection } = options;
  const thickness = style === "wing" ? 0.14 : WALL_THICKNESS_TILES;
  const geom = makeEdgeGeometry(edge, projection, thickness);
  const jambFace = edge === "north" ? palette.northFace : palette.westFace;

  // Flat brushed-metal threshold plate across the floor opening.
  drawEdgeSubPrism(g, {
    geom,
    t0: 0.04,
    t1: 0.96,
    z0Unit: 0,
    z1Unit: 2,
    faceColor: palette.baseboard,
    topColor: CAMPUS_TRIM_ACCENT_COLOR,
    endColor: palette.cutEnd,
  });

  const jambHeight = style === "portal" ? PORTAL_DOORWAY_HEIGHT : WING_DOORWAY_HEIGHT;
  const jambTopColor = style === "portal" ? palette.topCap : CAMPUS_TRIM_ACCENT_COLOR;

  // Twin vertical jamb posts leaving the center 70% of the doorway completely open.
  drawEdgeSubPrism(g, {
    geom,
    t0: 0,
    t1: 0.15,
    z0Unit: 0,
    z1Unit: jambHeight,
    faceColor: jambFace,
    topColor: jambTopColor,
    endColor: palette.cutEnd,
    drawFinishEnd: true,
  });
  drawEdgeSubPrism(g, {
    geom,
    t0: 0.85,
    t1: 1,
    z0Unit: 0,
    z1Unit: jambHeight,
    faceColor: jambFace,
    topColor: jambTopColor,
    endColor: palette.cutEnd,
    drawStartEnd: true,
    drawFinishEnd: true,
  });

  if (style === "portal") {
    // Overhead lintel header connecting both jambs across the office-to-corridor entrance.
    drawEdgeSubPrism(g, {
      geom,
      t0: 0,
      t1: 1,
      z0Unit: PORTAL_LINTEL_BOTTOM,
      z1Unit: PORTAL_DOORWAY_HEIGHT,
      faceColor: OFFICE_WALL_PALETTE.northFace,
      topColor: OFFICE_WALL_PALETTE.topCap,
      endColor: OFFICE_WALL_PALETTE.cutEnd,
      drawFinishEnd: true,
    });
  }
}

interface CorridorLinkOptions {
  readonly isStreetCrossing: boolean;
  readonly postPosition: "south" | "north" | "none";
  readonly projection: GridProjection;
}

/**
 * Draws one west-edge segment of the covered link corridor bridging the office and Review Desk wing:
 * overhead canopy roof-edge fascia with skylight trim across the full span (including y9..10),
 * low curb + canopy support post flanking the street, and open street-level clearance on y9..10.
 * Always sits on the west edge of the corridor so corridor avatars render strictly in front of it.
 */
function drawCorridorLinkSegment(g: Graphics, options: CorridorLinkOptions): void {
  const { isStreetCrossing, postPosition, projection } = options;
  const geom = makeEdgeGeometry("west", projection);

  if (isStreetCrossing) {
    // Low raised walkway lip along the street crossing while keeping street level open.
    drawEdgeSubPrism(g, {
      geom,
      t0: 0,
      t1: 1,
      z0Unit: 0,
      z1Unit: LINK_STREET_LIP_HEIGHT,
      faceColor: OFFICE_WALL_PALETTE.baseboard,
      topColor: CAMPUS_TRIM_ACCENT_COLOR,
      endColor: OFFICE_WALL_PALETTE.cutEnd,
    });
  } else {
    // Low office-palette curb flanking the street on the grass transition tiles.
    drawEdgePrism(g, {
      edge: "west",
      heightUnit: LINK_CURB_HEIGHT,
      baseboardUnit: LOW_PARTITION_BASEBOARD_UNIT,
      palette: OFFICE_WALL_PALETTE,
      isCorner: false,
      isCutEnd: postPosition === "south",
      projection,
    });
  }

  // Slim canopy support pillar at the street edges (y8 south end, y11 north end).
  if (postPosition !== "none") {
    const t0 = postPosition === "south" ? 0.84 : 0;
    const t1 = postPosition === "south" ? 1 : 0.16;
    drawEdgeSubPrism(g, {
      geom,
      t0,
      t1,
      z0Unit: LINK_CURB_HEIGHT,
      z1Unit: LINK_CANOPY_BOTTOM,
      faceColor: OFFICE_WALL_PALETTE.westFace,
      topColor: OFFICE_WALL_PALETTE.topCap,
      endColor: OFFICE_WALL_PALETTE.cutEnd,
      drawStartEnd: postPosition === "south",
      drawFinishEnd: true,
    });
  }

  // Continuous overhead covered-link roof fascia + skylight glass accent strip.
  drawEdgeSubPrism(g, {
    geom,
    t0: 0,
    t1: 1,
    z0Unit: LINK_CANOPY_BOTTOM,
    z1Unit: LINK_CANOPY_TOP,
    faceColor: OFFICE_WALL_PALETTE.northFace,
    topColor: OFFICE_WALL_PALETTE.topCap,
    endColor: OFFICE_WALL_PALETTE.cutEnd,
    drawFinishEnd: false,
  });

  const stripY0 = (LINK_CANOPY_BOTTOM + 1.5) * geom.scale;
  const stripY1 = (LINK_CANOPY_TOP - 1.5) * geom.scale;
  const s0 = lerpPoint(geom.p0, geom.p1, 0.08);
  const s1 = lerpPoint(geom.p0, geom.p1, 0.92);
  g.poly([
    s0.x,
    s0.y - stripY0,
    s1.x,
    s1.y - stripY0,
    s1.x,
    s1.y - stripY1,
    s0.x,
    s0.y - stripY1,
  ])
    .fill(OFFICE_WALL_PALETTE.windowGlass)
    .stroke({ color: OFFICE_WALL_PALETTE.windowFrame, width: 1 });
}

function appendCampusEntries(
  entries: SceneEntry[],
  townMap: TownMap,
  projection: GridProjection,
): void {
  if (!townMap.buildings.some((building) => building.kind === "office")) {
    return;
  }

  const { officeRect, corridorRect, reviewWingRect, doorwayTiles } = townMap.campus;
  const doorwayKeys = new Set(doorwayTiles.map(tileKey));

  // 1. Doorway frames for every tile in map.campus.doorwayTiles.
  for (const doorway of doorwayTiles) {
    let spec: {
      readonly owner: "office" | "review-desk";
      readonly tile: TileCoord;
      readonly edge: CutawayWallEdge;
      readonly style: DoorwayFrameStyle;
      readonly palette: WallPalette;
    } | null = null;

    if (
      isTileInRect(doorway, corridorRect) &&
      isTileInRect({ x: doorway.x, y: doorway.y - 1 }, officeRect)
    ) {
      spec = {
        owner: "office",
        tile: doorway,
        edge: "north",
        style: "portal",
        palette: OFFICE_WALL_PALETTE,
      };
    } else if (
      isTileInRect(doorway, reviewWingRect) &&
      isTileInRect({ x: doorway.x - 1, y: doorway.y }, corridorRect)
    ) {
      spec = {
        owner: "review-desk",
        tile: doorway,
        edge: "west",
        style: "wing",
        palette: WALL_PALETTES["review-desk"],
      };
    }

    if (spec !== null) {
      const doorwaySpec = spec;
      entries.push(
        createStaticSceneEntry({
          id: `doorway:${doorwaySpec.owner}:${doorwaySpec.edge}:${doorwaySpec.tile.x},${doorwaySpec.tile.y}`,
          tile: doorwaySpec.tile,
          depthKey: depthSortKey({
            kind: "wall",
            tile: doorwaySpec.tile,
            edge: doorwaySpec.edge,
          }),
          projection,
          drawProcedural: (graphics) => {
            drawDoorwayFrame(graphics, {
              edge: doorwaySpec.edge,
              style: doorwaySpec.style,
              palette: doorwaySpec.palette,
              projection,
            });
          },
        }),
      );
    }
  }

  // 2. Low interior partition (<= 20 px) separating the corridor from the Review Desk wing.
  const reviewStartY = Math.max(reviewWingRect.y, corridorRect.y);
  const reviewEndY = Math.min(
    reviewWingRect.y + reviewWingRect.height,
    corridorRect.y + corridorRect.height,
  );
  const reviewWingEdgeX = corridorRect.x + corridorRect.width;
  const reviewPalette = WALL_PALETTES["review-desk"];
  for (let y = reviewStartY; y < reviewEndY; y += 1) {
    if (doorwayKeys.has(tileKey({ x: reviewWingEdgeX, y }))) {
      continue;
    }
    const tile: TileCoord = { x: reviewWingEdgeX, y };
    const isCutEnd =
      y === reviewEndY - 1 || doorwayKeys.has(tileKey({ x: reviewWingEdgeX, y: y + 1 }));
    entries.push(
      createStaticSceneEntry({
        id: `partition:review-desk:west:${tile.x},${tile.y}`,
        tile,
        depthKey: depthSortKey({ kind: "wall", tile, edge: "west" }),
        projection,
        drawProcedural: (graphics) => {
          drawEdgePrism(graphics, {
            edge: "west",
            heightUnit: LOW_PARTITION_HEIGHT,
            baseboardUnit: LOW_PARTITION_BASEBOARD_UNIT,
            palette: reviewPalette,
            isCorner: false,
            isCutEnd,
            projection,
          });
        },
      }),
    );
  }

  // 3. Covered link corridor canopy & trim across the exterior gap (including street y9..10).
  for (let y = corridorRect.y; y < corridorRect.y + corridorRect.height; y += 1) {
    if (isCorridorFlankedByWing(townMap, y)) {
      continue;
    }
    const tile: TileCoord = { x: corridorRect.x, y };
    if (floorAt(townMap, tile) !== "corridor-carpet") {
      continue;
    }
    const streetRow = isStreetCrossingCorridorRow(townMap, tile.x, tile.y);
    const prevStreet = isStreetCrossingCorridorRow(townMap, tile.x, tile.y - 1);
    const nextStreet = isStreetCrossingCorridorRow(townMap, tile.x, tile.y + 1);
    const postPosition: CorridorLinkOptions["postPosition"] = streetRow
      ? "none"
      : nextStreet
        ? "south"
        : prevStreet
          ? "north"
          : "none";

    entries.push(
      createStaticSceneEntry({
        id: `link:corridor:west:${tile.x},${tile.y}`,
        tile,
        depthKey: depthSortKey({ kind: "wall", tile, edge: "west" }),
        projection,
        drawProcedural: (graphics) => {
          drawCorridorLinkSegment(graphics, {
            isStreetCrossing: streetRow,
            postPosition,
            projection,
          });
        },
      }),
    );
  }
}

function createStaticSceneEntry(options: {
  readonly id: string;
  readonly tile: TileCoord;
  readonly depthKey: DepthSortKey;
  readonly projection: GridProjection;
  readonly drawProcedural: (graphics: Graphics) => void;
}): SceneEntry {
  const pos = tileToScreen(options.tile, options.projection);
  const graphics = new Graphics({ label: options.id });
  graphics.position.set(pos.x, pos.y);
  options.drawProcedural(graphics);

  return {
    id: options.id,
    node: graphics,
    depthKey: options.depthKey,
  };
}

function resolveWallWindowMode(
  style: WallEdgeStyle | undefined,
  isShell: boolean,
): "wall-window" | "glass-band" | "none" {
  switch (style) {
    case "window":
      return isShell ? "wall-window" : "glass-band";
    case "blank":
    case undefined:
      return "none";
    default: {
      const unreachable: never = style;
      throw new Error(`Unhandled wall edge style: ${String(unreachable)}`);
    }
  }
}

function appendFreeformWallAndDoorEntries(
  entries: SceneEntry[],
  townMap: TownMap,
  projection: GridProjection,
): void {
  const wallSegments = townMap.wallSegments;
  if (wallSegments === undefined) {
    return;
  }

  const tallNorthKeys = new Set<string>();
  const tallWestKeys = new Set<string>();
  const partitionNorthKeys = new Set<string>();
  const partitionWestKeys = new Set<string>();

  for (const segment of wallSegments) {
    if (segment.edge !== "north" && segment.edge !== "west") {
      continue;
    }
    const key = tileKey(segment.tile);
    if (segment.kind === "shell") {
      if (segment.edge === "north") {
        tallNorthKeys.add(key);
      } else {
        tallWestKeys.add(key);
      }
    } else if (segment.edge === "north") {
      partitionNorthKeys.add(key);
    } else {
      partitionWestKeys.add(key);
    }
  }

  for (const segment of wallSegments) {
    if (segment.edge !== "north" && segment.edge !== "west") {
      continue;
    }
    const edge: CutawayWallEdge = segment.edge;
    const { tile } = segment;
    const key = tileKey(tile);
    const palette = WALL_PALETTES[segment.wallStyle];
    const isShell = segment.kind === "shell";
    const sameNorth = isShell ? tallNorthKeys : partitionNorthKeys;
    const sameWest = isShell ? tallWestKeys : partitionWestKeys;
    const isCorner = sameNorth.has(key) && sameWest.has(key);
    const nextTile: TileCoord =
      edge === "north" ? { x: tile.x + 1, y: tile.y } : { x: tile.x, y: tile.y + 1 };
    const sameEdgeSet = edge === "north" ? sameNorth : sameWest;
    const isCutEnd = !sameEdgeSet.has(tileKey(nextTile));
    const windowMode = resolveWallWindowMode(segment.style, isShell);

    entries.push(
      createStaticSceneEntry({
        id: `${isShell ? "wall" : "partition"}:freeform:${edge}:${tile.x},${tile.y}`,
        tile,
        depthKey: depthSortKey({ kind: "wall", tile, edge }),
        projection,
        drawProcedural: (graphics) => {
          drawEdgePrism(graphics, {
            edge,
            heightUnit: isShell ? CUTAWAY_WALL_HEIGHT : LOW_PARTITION_HEIGHT,
            baseboardUnit: isShell ? WALL_BASEBOARD_UNIT : LOW_PARTITION_BASEBOARD_UNIT,
            palette,
            isCorner,
            isCutEnd,
            projection,
            ...(windowMode === "wall-window" ? { drawWindow: drawWallWindow } : {}),
            ...(windowMode === "glass-band" ? { glassBand: true } : {}),
          });
        },
      }),
    );
  }

  for (const door of townMap.doors ?? []) {
    if (door.edge !== "north" && door.edge !== "west") {
      continue;
    }
    const edge: CutawayWallEdge = door.edge;
    const { tile } = door;
    const palette = WALL_PALETTES[door.wallStyle];
    const style: DoorwayFrameStyle = door.kind === "shell" ? "portal" : "wing";
    entries.push(
      createStaticSceneEntry({
        id: `doorway:freeform:${edge}:${tile.x},${tile.y}`,
        tile,
        depthKey: depthSortKey({ kind: "wall", tile, edge }),
        projection,
        drawProcedural: (graphics) => {
          drawDoorwayFrame(graphics, { edge, style, palette, projection });
        },
      }),
    );
  }
}

/**
 * Builds all static depth-sorted scene entries (cut-away back walls, furniture props,
 * office chairs, and park benches) once for the given layout and projection.
 */
export function buildEnvironmentSceneEntries(
  layout: WorldLayout,
  projection: GridProjection,
  options?: FurnitureDrawOptions,
): SceneEntry[] {
  const townMap = layout.townMap;
  if (townMap === undefined) {
    return [];
  }

  const entries: SceneEntry[] = [];

  if (townMap.wallSegments !== undefined) {
    appendFreeformWallAndDoorEntries(entries, townMap, projection);
  } else {
    for (const building of townMap.buildings) {
      const { rect } = building;
      const hasBothWalls =
        building.wallEdges.includes("north") && building.wallEdges.includes("west");

      for (const edge of building.wallEdges) {
        const span = edge === "north" ? rect.width : rect.height;
        for (let i = 0; i < span; i += 1) {
          const tile: TileCoord =
            edge === "north" ? { x: rect.x + i, y: rect.y } : { x: rect.x, y: rect.y + i };
          entries.push(
            createStaticSceneEntry({
              id: `wall:${building.id}:${edge}:${tile.x},${tile.y}`,
              tile,
              depthKey: depthSortKey({ kind: "wall", tile, edge }),
              projection,
              drawProcedural: (graphics) => {
                drawWallSegment(graphics, {
                  building,
                  edge,
                  localIndex: i,
                  isCorner: i === 0 && hasBothWalls,
                  isCutEnd: i === span - 1,
                  projection,
                });
              },
            }),
          );
        }
      }
    }

    appendCampusEntries(entries, townMap, projection);
  }

  for (const item of townMap.furniture) {
    entries.push(
      createStaticSceneEntry({
        id: `prop:${item.id}`,
        tile: item.origin,
        depthKey: depthSortKey({
          kind: "footprint",
          origin: item.origin,
          width: item.footprint.width,
          height: item.footprint.height,
        }),
        projection,
        drawProcedural: (graphics) => {
          drawFurnitureProp(graphics, item, projection, options);
        },
      }),
    );
  }

  for (const slot of townMap.slots) {
    if (
      slot.kind !== "desk-seat" &&
      slot.kind !== "meeting-seat" &&
      slot.kind !== "bench-seat" &&
      slot.kind !== "ceo-chair-seat"
    ) {
      continue;
    }
    const prefix = slot.kind === "bench-seat" ? "bench" : "chair";
    entries.push(
      createStaticSceneEntry({
        id: `${prefix}:${slot.id}`,
        tile: slot.tile,
        depthKey: depthSortKey({ kind: "chair", tile: slot.tile }),
        projection,
        drawProcedural: (graphics) => {
          drawSeatProp(graphics, slot, projection);
        },
      }),
    );
  }

  return entries;
}

/** Draws unscaled small architectural sign plaques for every zone heading. */
export function drawZoneSigns(
  container: Container,
  zoneLabels: readonly ZoneLabelModel[],
): void {
  const removed = container.removeChildren();
  for (const child of removed) {
    child.destroy({ children: true });
  }

  for (const zoneLabel of zoneLabels) {
    const sign = new Container({ label: `sign:${zoneLabel.id}` });
    sign.position.set(zoneLabel.rect.x, zoneLabel.rect.y);

    const bg = new Graphics({ label: "sign-bg" });
    bg.roundRect(0, 0, zoneLabel.rect.width, zoneLabel.rect.height, 4)
      .fill({ color: LEGEND_BG_COLOR, alpha: 0.84 })
      .stroke({ color: LEGEND_BORDER_COLOR, width: 1 });

    const text = new Text({
      text: zoneLabel.text,
      style: {
        fontFamily: "system-ui, -apple-system, sans-serif",
        fontSize: 10,
        fontWeight: "600",
        letterSpacing: 0.4,
        fill: LABEL_TEXT_COLOR,
      },
    });
    text.label = "sign-title";
    text.anchor.set(0.5, 0.5);

    if (zoneLabel.subtitle !== undefined) {
      text.position.set(zoneLabel.rect.width / 2, 9);
      const subtitle = new Text({
        text: zoneLabel.subtitle,
        style: {
          fontFamily: "system-ui, -apple-system, sans-serif",
          fontSize: 9,
          fontWeight: zoneLabel.subtitleAssigned === true ? "600" : "500",
          letterSpacing: 0.2,
          fill: zoneLabel.subtitleAssigned === true ? STATE_COLORS.working : ZONE_LABEL_COLOR,
        },
      });
      subtitle.label = "sign-subtitle";
      subtitle.anchor.set(0.5, 0.5);
      subtitle.position.set(zoneLabel.rect.width / 2, 21);
      sign.addChild(bg, text, subtitle);
    } else {
      text.position.set(zoneLabel.rect.width / 2, zoneLabel.rect.height / 2);
      sign.addChild(bg, text);
    }
    container.addChild(sign);
  }
}

/**
 * Updates existing zone sign plaque positions in place during camera pan/zoom
 * without rebuilding or re-rasterizing Pixi nodes. Falls back to `drawZoneSigns`
 * if the sign list changed.
 */
export function syncZoneSignPositions(
  container: Container,
  zoneLabels: readonly ZoneLabelModel[],
): void {
  if (container.children.length !== zoneLabels.length) {
    drawZoneSigns(container, zoneLabels);
    return;
  }
  for (let i = 0; i < zoneLabels.length; i += 1) {
    const child = container.children[i];
    const zoneLabel = zoneLabels[i];
    if (child === undefined || zoneLabel === undefined || child.label !== `sign:${zoneLabel.id}`) {
      drawZoneSigns(container, zoneLabels);
      return;
    }
  }
  for (let i = 0; i < zoneLabels.length; i += 1) {
    const child = container.children[i];
    const zoneLabel = zoneLabels[i];
    if (child !== undefined && zoneLabel !== undefined) {
      child.position.set(zoneLabel.rect.x, zoneLabel.rect.y);
    }
  }
}

/**
 * Sorts `entries` in back-to-front painter's order via `compareDepthSortKeys`
 * and updates `sceneLayer` child indices in place without allocating Pixi objects.
 */
export function sortSceneEntries(sceneLayer: Container, entries: SceneEntry[]): void {
  entries.sort(
    (a, b) => compareDepthSortKeys(a.depthKey, b.depthKey) || a.id.localeCompare(b.id),
  );

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry !== undefined && sceneLayer.children[i] !== entry.node) {
      sceneLayer.setChildIndex(entry.node, i);
    }
  }
}
