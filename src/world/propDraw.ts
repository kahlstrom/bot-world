import type { Graphics } from "pixi.js";
import type { WorldUsage } from "../server/server.ts";
import { fnv1a32 } from "../shared/hash.ts";
import {
  worldScaleForProjection,
  type GridProjection,
  type ScreenPoint,
} from "./grid.ts";
import {
  AVATAR_OUTLINE_COLOR,
  AVATAR_SHADOW_COLOR,
  POST_OFFICE_ACCENT_COLOR,
  STATE_COLORS,
} from "./theme.ts";
import type { FurnitureKind } from "./rooms.ts";
import type { CardinalDirection, FurnitureItem, TownSlot } from "./townMap.ts";

/** Crisp 1 px dark outline shared across all procedural environment props. */
export const PROP_OUTLINE_COLOR = AVATAR_OUTLINE_COLOR;
const PROP_OUTLINE = { color: PROP_OUTLINE_COLOR, width: 1 } as const;

interface IsoBoxSpec {
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
  readonly z0: number;
  readonly z1: number;
}

interface IsoBoxColors {
  readonly top: number;
  readonly east: number;
  readonly south: number;
}

interface IsoContext {
  readonly halfW: number;
  readonly halfH: number;
  readonly scale: number;
  readonly mirror: boolean;
}

function makeIsoContext(projection: GridProjection, mirror = false): IsoContext {
  return {
    halfW: projection.tileWidth / 2,
    halfH: projection.tileHeight / 2,
    scale: worldScaleForProjection(projection),
    mirror,
  };
}

/** Projects a local tile-space offset `(u, v)` and elevation `z` (at unit scale) into local screen pixels. */
function isoPoint(u: number, v: number, z: number, ctx: IsoContext): ScreenPoint {
  const mu = ctx.mirror ? v : u;
  const mv = ctx.mirror ? u : v;
  return {
    x: (mu - mv) * ctx.halfW,
    y: (mu + mv) * ctx.halfH - z * ctx.scale,
  };
}

function drawQuad(
  g: Graphics,
  p0: ScreenPoint,
  p1: ScreenPoint,
  p2: ScreenPoint,
  p3: ScreenPoint,
  fill: number,
  outline = true,
  alpha = 1,
): void {
  g.poly([p0.x, p0.y, p1.x, p1.y, p2.x, p2.y, p3.x, p3.y]).fill({ color: fill, alpha });
  if (outline) {
    g.stroke(PROP_OUTLINE);
  }
}

/** Draws an axis-aligned 3D isometric box with visible top, east (+x), and south (+y) faces. */
function drawIsoBox(
  g: Graphics,
  box: IsoBoxSpec,
  colors: IsoBoxColors,
  ctx: IsoContext,
  outline = true,
): void {
  const { x0, x1, y0, y1, z0, z1 } = box;
  const nw = isoPoint(x0, y0, z1, ctx);
  const ne = isoPoint(x1, y0, z1, ctx);
  const se = isoPoint(x1, y1, z1, ctx);
  const sw = isoPoint(x0, y1, z1, ctx);
  const bNe = isoPoint(x1, y0, z0, ctx);
  const bSe = isoPoint(x1, y1, z0, ctx);
  const bSw = isoPoint(x0, y1, z0, ctx);

  // South (+y) and East (+x) vertical faces first, then Top face on top.
  drawQuad(g, sw, se, bSe, bSw, colors.south, outline);
  drawQuad(g, se, ne, bNe, bSe, colors.east, outline);
  drawQuad(g, nw, ne, se, sw, colors.top, outline);
}

function drawGroundShadow(
  g: Graphics,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  ctx: IsoContext,
  alpha = 0.25,
): void {
  const pt = isoPoint(cx, cy, 0, ctx);
  g.ellipse(pt.x, pt.y, rx * ctx.scale, ry * ctx.scale).fill({
    color: AVATAR_SHADOW_COLOR,
    alpha,
  });
}

const WOOD_OAK: IsoBoxColors = { top: 0xc89d6c, east: 0xa67c4e, south: 0x89623b };
const WOOD_WALNUT: IsoBoxColors = { top: 0x8f6443, east: 0x734e32, south: 0x5c3c25 };
const METAL_DARK: IsoBoxColors = { top: 0x475569, east: 0x334155, south: 0x1e293b };
const BENCH_WOOD: IsoBoxColors = { top: 0xc0834d, east: 0x996335, south: 0x7a4c27 };
const CHAIR_FABRIC: IsoBoxColors = { top: 0x476482, east: 0x364d66, south: 0x293b4f };
const EXECUTIVE_CHAIR_LEATHER: IsoBoxColors = { top: 0x9a5b38, east: 0x7d472a, south: 0x633720 };
const READING_CHAIR_VELVET: IsoBoxColors = { top: 0xa3324b, east: 0x82243a, south: 0x661a2c };
const WAITING_SEAT_FABRIC: IsoBoxColors = { top: 0x5c4f7a, east: 0x483d62, south: 0x382f4e };
const WAITING_TRIM_AMBER: IsoBoxColors = {
  top: 0xfbbf24,
  east: STATE_COLORS.waiting,
  south: 0xb45309,
};
const STONE_LIGHT: IsoBoxColors = { top: 0xcbd5e1, east: 0xa6b3c2, south: 0x8a98a8 };

const BED_BLANKET_PALETTE: readonly [IsoBoxColors, ...IsoBoxColors[]] = [
  { top: 0x4f7cac, east: 0x3d648e, south: 0x2f4f73 },
  { top: 0xb86454, east: 0x964e40, south: 0x783c31 },
  { top: 0x5c8f73, east: 0x48735b, south: 0x385c48 },
  { top: 0x8066a1, east: 0x675085, south: 0x523e6b },
];

const SOFA_FABRIC_PALETTE: readonly [IsoBoxColors, ...IsoBoxColors[]] = [
  { top: 0x5a7d8c, east: 0x466471, south: 0x37505b },
  { top: 0x8c645a, east: 0x714e46, south: 0x5a3d36 },
  { top: 0x678063, east: 0x52674f, south: 0x41533f },
  { top: 0x7c6c8f, east: 0x645675, south: 0x50445e },
];

function pickBoxPalette(
  seed: string,
  palette: readonly [IsoBoxColors, ...IsoBoxColors[]],
): IsoBoxColors {
  return palette[fnv1a32(seed) % palette.length] ?? palette[0];
}

function drawFourLegs(
  g: Graphics,
  xs: readonly [number, number],
  ys: readonly [number, number],
  legW: number,
  zRange: readonly [number, number],
  colors: IsoBoxColors,
  ctx: IsoContext,
): void {
  const [z0, z1] = zRange;
  for (const lx of xs) {
    for (const ly of ys) {
      drawIsoBox(
        g,
        { x0: lx, x1: lx + legW, y0: ly, y1: ly + legW, z0, z1 },
        colors,
        ctx,
      );
    }
  }
}

function drawDesk(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 22, 11, ctx, 0.2);

  // Four metal desk legs.
  drawFourLegs(g, [-0.38, 0.28], [-0.38, 0.28], 0.1, [0, 19], METAL_DARK, ctx);

  // Warm oak tabletop.
  drawIsoBox(g, { x0: -0.42, x1: 0.42, y0: -0.42, y1: 0.42, z0: 19, z1: 23 }, WOOD_OAK, ctx);

  // Keyboard & mouse positioned on the -x (west) half facing the seated bot.
  drawIsoBox(
    g,
    { x0: -0.32, x1: -0.08, y0: -0.22, y1: 0.18, z0: 23, z1: 24.5 },
    { top: 0x334155, east: 0x1e293b, south: 0x1e293b },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.26, x1: -0.14, y0: 0.24, y1: 0.34, z0: 23, z1: 24.5 },
    { top: 0x475569, east: 0x334155, south: 0x1e293b },
    ctx,
  );

  // Subtle cyan screen glow cast toward -x onto the desk surface.
  drawQuad(
    g,
    isoPoint(-0.1, -0.24, 23.2, ctx),
    isoPoint(0.14, -0.24, 23.2, ctx),
    isoPoint(0.14, 0.24, 23.2, ctx),
    isoPoint(-0.1, 0.24, 23.2, ctx),
    0x38bdf8,
    false,
    0.28,
  );

  // Monitor base and neck on the +x half of the desk.
  drawIsoBox(
    g,
    { x0: 0.12, x1: 0.34, y0: -0.14, y1: 0.14, z0: 23, z1: 24.5 },
    METAL_DARK,
    ctx,
  );
  drawIsoBox(
    g,
    { x0: 0.2, x1: 0.28, y0: -0.04, y1: 0.04, z0: 24.5, z1: 30 },
    METAL_DARK,
    ctx,
  );

  // Monitor panel running along y, screen facing -x (toward seated bot), casing back facing +x.
  // Draw the glowing cyan screen rim slightly forward toward -x so the screen orientation reads clearly.
  drawIsoBox(
    g,
    { x0: 0.11, x1: 0.17, y0: -0.3, y1: 0.3, z0: 30, z1: 43 },
    { top: 0x7dd3fc, east: 0x38bdf8, south: 0x0284c7 },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: 0.17, x1: 0.27, y0: -0.32, y1: 0.32, z0: 29.5, z1: 43.5 },
    { top: 0x334155, east: 0x1e293b, south: 0x172033 },
    ctx,
  );
}

/** Draws the east-facing office desk (monitor on -x facing +x toward camera, keyboard on +x). */
function drawDeskEast(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 22, 11, ctx, 0.2);
  drawFourLegs(g, [-0.38, 0.28], [-0.38, 0.28], 0.1, [0, 19], METAL_DARK, ctx);
  drawIsoBox(g, { x0: -0.42, x1: 0.42, y0: -0.42, y1: 0.42, z0: 19, z1: 23 }, WOOD_OAK, ctx);

  // Subtle cyan screen glow cast toward +x onto the desk surface.
  drawQuad(
    g,
    isoPoint(-0.14, -0.24, 23.2, ctx),
    isoPoint(0.1, -0.24, 23.2, ctx),
    isoPoint(0.1, 0.24, 23.2, ctx),
    isoPoint(-0.14, 0.24, 23.2, ctx),
    0x38bdf8,
    false,
    0.28,
  );

  // Monitor base, neck, casing, and glowing cyan screen facing +x (toward seated bot/camera).
  drawIsoBox(
    g,
    { x0: -0.34, x1: -0.12, y0: -0.14, y1: 0.14, z0: 23, z1: 24.5 },
    METAL_DARK,
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.28, x1: -0.2, y0: -0.04, y1: 0.04, z0: 24.5, z1: 30 },
    METAL_DARK,
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.27, x1: -0.17, y0: -0.32, y1: 0.32, z0: 29.5, z1: 43.5 },
    { top: 0x334155, east: 0x1e293b, south: 0x172033 },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.17, x1: -0.11, y0: -0.3, y1: 0.3, z0: 30, z1: 43 },
    { top: 0x7dd3fc, east: 0x38bdf8, south: 0x0284c7 },
    ctx,
  );

  // Keyboard & mouse on the +x half in front of the monitor.
  drawIsoBox(
    g,
    { x0: 0.08, x1: 0.32, y0: -0.18, y1: 0.22, z0: 23, z1: 24.5 },
    { top: 0x334155, east: 0x1e293b, south: 0x1e293b },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: 0.14, x1: 0.26, y0: -0.34, y1: -0.24, z0: 23, z1: 24.5 },
    { top: 0x475569, east: 0x334155, south: 0x1e293b },
    ctx,
  );
}

function drawMeetingTable(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0.5, 0.5, 44, 22, ctx, 0.22);

  // Legs inset under the 2x2 table.
  drawFourLegs(g, [-0.24, 1.12], [-0.24, 1.12], 0.12, [0, 20], METAL_DARK, ctx);

  // Executive walnut 2x2 tabletop.
  drawIsoBox(g, { x0: -0.36, x1: 1.36, y0: -0.36, y1: 1.36, z0: 20, z1: 25 }, WOOD_WALNUT, ctx);

  // Lighter wood inlay + center conference speakerphone + two notepad sheets.
  drawQuad(
    g,
    isoPoint(-0.16, -0.16, 25.1, ctx),
    isoPoint(1.16, -0.16, 25.1, ctx),
    isoPoint(1.16, 1.16, 25.1, ctx),
    isoPoint(-0.16, 1.16, 25.1, ctx),
    0xa1734f,
    true,
  );
  drawIsoBox(
    g,
    { x0: 0.38, x1: 0.62, y0: 0.38, y1: 0.62, z0: 25, z1: 27 },
    METAL_DARK,
    ctx,
  );
  drawQuad(
    g,
    isoPoint(-0.08, 0.62, 25.2, ctx),
    isoPoint(0.14, 0.62, 25.2, ctx),
    isoPoint(0.14, 0.88, 25.2, ctx),
    isoPoint(-0.08, 0.88, 25.2, ctx),
    0xf1f5f9,
    true,
  );
  drawQuad(
    g,
    isoPoint(0.68, -0.06, 25.2, ctx),
    isoPoint(0.92, -0.06, 25.2, ctx),
    isoPoint(0.92, 0.16, 25.2, ctx),
    isoPoint(0.68, 0.16, 25.2, ctx),
    0xf1f5f9,
    true,
  );
}

function drawWhiteboard(g: Graphics, ctx: IsoContext): void {
  // Aluminum frame mounted near the north wall, facing south (+y).
  drawIsoBox(
    g,
    { x0: -0.36, x1: 1.36, y0: -0.46, y1: -0.34, z0: 18, z1: 48 },
    { top: 0x94a3b8, east: 0x64748b, south: 0xf8fafc },
    ctx,
  );

  // Colored diagram lines on the south-facing board surface.
  const b0 = isoPoint(-0.18, -0.34, 41, ctx);
  const b1 = isoPoint(0.42, -0.34, 41, ctx);
  const b2 = isoPoint(0.58, -0.34, 34, ctx);
  const b3 = isoPoint(1.16, -0.34, 34, ctx);
  const b4 = isoPoint(-0.12, -0.34, 28, ctx);
  const b5 = isoPoint(0.84, -0.34, 28, ctx);
  g.moveTo(b0.x, b0.y)
    .lineTo(b1.x, b1.y)
    .stroke({ color: 0x0284c7, width: Math.max(1, 1.5 * ctx.scale) })
    .moveTo(b2.x, b2.y)
    .lineTo(b3.x, b3.y)
    .stroke({ color: 0x16a34a, width: Math.max(1, 1.5 * ctx.scale) })
    .moveTo(b4.x, b4.y)
    .lineTo(b5.x, b5.y)
    .stroke({ color: 0xd97706, width: Math.max(1, 1.5 * ctx.scale) });

  // Marker tray along the bottom edge.
  drawIsoBox(
    g,
    { x0: -0.3, x1: 1.3, y0: -0.36, y1: -0.24, z0: 16, z1: 18.5 },
    { top: 0xcbd5e1, east: 0x94a3b8, south: 0x64748b },
    ctx,
  );
}

/** Draws the north-facing whiteboard back panel (aluminum backing with rear brackets along +y). */
function drawWhiteboardNorth(g: Graphics, ctx: IsoContext): void {
  drawIsoBox(
    g,
    { x0: -0.3, x1: 1.3, y0: 0.24, y1: 0.36, z0: 16, z1: 18.5 },
    { top: 0xcbd5e1, east: 0x94a3b8, south: 0x64748b },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.36, x1: 1.36, y0: 0.34, y1: 0.46, z0: 18, z1: 48 },
    { top: 0x94a3b8, east: 0x64748b, south: 0x475569 },
    ctx,
  );
  for (const [bx0, bx1] of [
    [-0.12, -0.02],
    [1.02, 1.12],
  ] as const) {
    drawQuad(
      g,
      isoPoint(bx0, 0.465, 44, ctx),
      isoPoint(bx1, 0.465, 44, ctx),
      isoPoint(bx1, 0.465, 22, ctx),
      isoPoint(bx0, 0.465, 22, ctx),
      0x334155,
      true,
    );
  }
}

function drawPlant(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 14, 7, ctx, 0.25);

  // Terracotta planter pot.
  drawIsoBox(
    g,
    { x0: -0.22, x1: 0.22, y0: -0.22, y1: 0.22, z0: 0, z1: 13 },
    { top: 0x5c3d2e, east: 0xb45c3c, south: 0x93472c },
    ctx,
  );

  // Layered leafy canopy puffs.
  const base = isoPoint(0, 0, 19, ctx);
  const left = isoPoint(-0.18, 0.06, 22, ctx);
  const right = isoPoint(0.18, -0.06, 22, ctx);
  const crown = isoPoint(0, 0, 28, ctx);

  g.circle(left.x, left.y, 7.5 * ctx.scale)
    .fill(0x1f6e43)
    .stroke(PROP_OUTLINE)
    .circle(right.x, right.y, 7.5 * ctx.scale)
    .fill(0x1f6e43)
    .stroke(PROP_OUTLINE)
    .circle(base.x, base.y, 8.5 * ctx.scale)
    .fill(0x2d8a56)
    .stroke(PROP_OUTLINE)
    .circle(crown.x, crown.y, 6.5 * ctx.scale)
    .fill(0x46ad6f)
    .stroke(PROP_OUTLINE);
}

function drawWaterCooler(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 14, 7, ctx, 0.22);

  // White dispenser cabinet.
  drawIsoBox(
    g,
    { x0: -0.22, x1: 0.22, y0: -0.22, y1: 0.22, z0: 0, z1: 24 },
    { top: 0xf1f5f9, east: 0xd8e1ec, south: 0xcbd5e1 },
    ctx,
  );

  // Hot (red) and cold (blue) taps on the south face.
  const tapHot = isoPoint(-0.08, 0.22, 18, ctx);
  const tapCold = isoPoint(0.08, 0.22, 18, ctx);
  g.circle(tapHot.x, tapHot.y, 1.8 * ctx.scale)
    .fill(0xef4444)
    .stroke(PROP_OUTLINE)
    .circle(tapCold.x, tapCold.y, 1.8 * ctx.scale)
    .fill(0x38bdf8)
    .stroke(PROP_OUTLINE);

  // Translucent sky-blue water jug on top.
  drawIsoBox(
    g,
    { x0: -0.16, x1: 0.16, y0: -0.16, y1: 0.16, z0: 24, z1: 39 },
    { top: 0xbae6fd, east: 0x7dd3fc, south: 0x38bdf8 },
    ctx,
  );
}

/** Draws the north-facing water cooler showing its rear cooling vent grille on the south face. */
function drawWaterCoolerNorth(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 14, 7, ctx, 0.22);
  drawIsoBox(
    g,
    { x0: -0.22, x1: 0.22, y0: -0.22, y1: 0.22, z0: 0, z1: 24 },
    { top: 0xf1f5f9, east: 0xd8e1ec, south: 0xcbd5e1 },
    ctx,
  );
  drawQuad(
    g,
    isoPoint(-0.14, 0.225, 18, ctx),
    isoPoint(0.14, 0.225, 18, ctx),
    isoPoint(0.14, 0.225, 5, ctx),
    isoPoint(-0.14, 0.225, 5, ctx),
    0x475569,
    true,
  );
  for (const vz of [8.5, 11.5, 14.5]) {
    const a = isoPoint(-0.12, 0.228, vz, ctx);
    const b = isoPoint(0.12, 0.228, vz, ctx);
    g.moveTo(a.x, a.y).lineTo(b.x, b.y).stroke(PROP_OUTLINE);
  }
  drawIsoBox(
    g,
    { x0: -0.16, x1: 0.16, y0: -0.16, y1: 0.16, z0: 24, z1: 39 },
    { top: 0xbae6fd, east: 0x7dd3fc, south: 0x38bdf8 },
    ctx,
  );
}

function drawFountain(g: Graphics, ctx: IsoContext): void {
  const center = isoPoint(0.5, 0.5, 0, ctx);
  const waterCenter = isoPoint(0.5, 0.5, 10, ctx);

  // Soft base shadow.
  g.ellipse(center.x, center.y + 3 * ctx.scale, 52 * ctx.scale, 26 * ctx.scale).fill({
    color: AVATAR_SHADOW_COLOR,
    alpha: 0.25,
  });

  // Outer carved stone basin (2x2 footprint).
  drawIsoBox(g, { x0: -0.36, x1: 1.36, y0: -0.36, y1: 1.36, z0: 0, z1: 11 }, STONE_LIGHT, ctx);

  // Sparkling water pool inside the rim.
  drawQuad(
    g,
    isoPoint(-0.2, -0.2, 11.1, ctx),
    isoPoint(1.2, -0.2, 11.1, ctx),
    isoPoint(1.2, 1.2, 11.1, ctx),
    isoPoint(-0.2, 1.2, 11.1, ctx),
    0x38bdf8,
    true,
  );
  g.ellipse(waterCenter.x, waterCenter.y, 26 * ctx.scale, 13 * ctx.scale)
    .fill({ color: 0x7dd3fc, alpha: 0.55 })
    .ellipse(waterCenter.x, waterCenter.y, 15 * ctx.scale, 7.5 * ctx.scale)
    .stroke({ color: 0xe0f2fe, width: 1 });

  // Central pedestal and upper basin.
  drawIsoBox(
    g,
    { x0: 0.34, x1: 0.66, y0: 0.34, y1: 0.66, z0: 11, z1: 24 },
    STONE_LIGHT,
    ctx,
  );
  drawIsoBox(
    g,
    { x0: 0.16, x1: 0.84, y0: 0.16, y1: 0.84, z0: 23, z1: 28 },
    STONE_LIGHT,
    ctx,
  );
  drawQuad(
    g,
    isoPoint(0.24, 0.24, 28.1, ctx),
    isoPoint(0.76, 0.24, 28.1, ctx),
    isoPoint(0.76, 0.76, 28.1, ctx),
    isoPoint(0.24, 0.76, 28.1, ctx),
    0x7dd3fc,
    true,
  );

  // Water jet plume rising from top.
  const jetBase = isoPoint(0.5, 0.5, 29, ctx);
  const jetTop = isoPoint(0.5, 0.5, 42, ctx);
  g.moveTo(jetBase.x, jetBase.y)
    .lineTo(jetTop.x, jetTop.y)
    .stroke({ color: 0xe0f2fe, width: Math.max(1.5, 2.5 * ctx.scale) })
    .circle(jetTop.x, jetTop.y, 4 * ctx.scale)
    .fill(0xe0f2fe)
    .stroke(PROP_OUTLINE)
    .circle(jetTop.x - 5 * ctx.scale, jetTop.y + 4 * ctx.scale, 2.2 * ctx.scale)
    .fill(0xbae6fd)
    .circle(jetTop.x + 5 * ctx.scale, jetTop.y + 4 * ctx.scale, 2.2 * ctx.scale)
    .fill(0xbae6fd);
}

function drawTree(g: Graphics, item: FurnitureItem, ctx: IsoContext): void {
  const hash = fnv1a32(`${item.origin.x},${item.origin.y}`);
  const canopyScale = 0.92 + ((hash % 17) / 100);
  const shadeShift = hash % 3;
  const darkLeaf = shadeShift === 0 ? 0x1e5631 : shadeShift === 1 ? 0x225e36 : 0x1b4f2d;
  const midLeaf = shadeShift === 0 ? 0x2e7d46 : shadeShift === 1 ? 0x35874d : 0x297340;
  const topLeaf = shadeShift === 0 ? 0x4ca460 : shadeShift === 1 ? 0x56b06a : 0x449956;

  drawGroundShadow(g, 0, 0, 20 * canopyScale, 10 * canopyScale, ctx, 0.28);

  // Sturdy trunk.
  drawIsoBox(
    g,
    { x0: -0.1, x1: 0.1, y0: -0.1, y1: 0.1, z0: 0, z1: 23 },
    { top: 0x7c5338, east: 0x6b452d, south: 0x563521 },
    ctx,
  );

  // Layered canopy foliage puffs.
  const lowLeft = isoPoint(-0.22, 0.1, 30, ctx);
  const lowRight = isoPoint(0.22, -0.1, 30, ctx);
  const mid = isoPoint(0, 0, 36, ctx);
  const crown = isoPoint(-0.04, -0.04, 44, ctx);
  const s = ctx.scale * canopyScale;

  g.circle(lowLeft.x, lowLeft.y, 12 * s)
    .fill(darkLeaf)
    .stroke(PROP_OUTLINE)
    .circle(lowRight.x, lowRight.y, 12 * s)
    .fill(darkLeaf)
    .stroke(PROP_OUTLINE)
    .circle(mid.x, mid.y, 14.5 * s)
    .fill(midLeaf)
    .stroke(PROP_OUTLINE)
    .circle(crown.x, crown.y, 10.5 * s)
    .fill(topLeaf)
    .stroke(PROP_OUTLINE);
}

function drawLampPost(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 10, 5, ctx, 0.25);

  // Cast-iron pedestal and slender post.
  drawIsoBox(
    g,
    { x0: -0.14, x1: 0.14, y0: -0.14, y1: 0.14, z0: 0, z1: 7 },
    METAL_DARK,
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.05, x1: 0.05, y0: -0.05, y1: 0.05, z0: 7, z1: 44 },
    METAL_DARK,
    ctx,
  );

  // Warm ambient glow halo around the lantern.
  const lanternCenter = isoPoint(0, 0, 49, ctx);
  g.circle(lanternCenter.x, lanternCenter.y, 12 * ctx.scale).fill({
    color: 0xfde68a,
    alpha: 0.22,
  });

  // Glowing lantern head + dark cap.
  drawIsoBox(
    g,
    { x0: -0.12, x1: 0.12, y0: -0.12, y1: 0.12, z0: 44, z1: 53 },
    { top: 0xfef3c7, east: 0xfde047, south: 0xf59e0b },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.16, x1: 0.16, y0: -0.16, y1: 0.16, z0: 53, z1: 56 },
    METAL_DARK,
    ctx,
  );
}

function drawFlowerBed(g: Graphics, ctx: IsoContext): void {
  // Low timber border filled with dark soil.
  drawIsoBox(
    g,
    { x0: -0.4, x1: 0.4, y0: -0.4, y1: 0.4, z0: 0, z1: 5 },
    { top: 0x593d2b, east: 0x8f6443, south: 0x734e32 },
    ctx,
  );

  // Green foliage mounds and colorful blossoms.
  const blooms: readonly { readonly u: number; readonly v: number; readonly color: number }[] = [
    { u: -0.2, v: -0.18, color: 0xf472b6 },
    { u: 0.16, v: -0.2, color: 0xfacc15 },
    { u: -0.18, v: 0.16, color: 0xc084fc },
    { u: 0.18, v: 0.16, color: 0xfb7185 },
    { u: 0, v: 0, color: 0x38bdf8 },
  ];
  for (const bloom of blooms) {
    const leafPt = isoPoint(bloom.u, bloom.v, 7, ctx);
    const petalPt = isoPoint(bloom.u, bloom.v, 10, ctx);
    g.circle(leafPt.x, leafPt.y, 4.2 * ctx.scale)
      .fill(0x2e8540)
      .stroke(PROP_OUTLINE)
      .circle(petalPt.x, petalPt.y, 2.8 * ctx.scale)
      .fill(bloom.color)
      .stroke(PROP_OUTLINE);
  }
}

function drawFridge(g: Graphics, ctx: IsoContext): void {
  drawIsoBox(
    g,
    { x0: -0.42, x1: 0.28, y0: -0.4, y1: 0.36, z0: 0, z1: 45 },
    { top: 0xe2e8f0, east: 0xcbd5e1, south: 0xb3c0cf },
    ctx,
  );

  // Freezer / fridge door split seam and handles on east (+x) face.
  const seamN = isoPoint(0.28, -0.4, 30, ctx);
  const seamS = isoPoint(0.28, 0.36, 30, ctx);
  g.moveTo(seamN.x, seamN.y).lineTo(seamS.x, seamS.y).stroke(PROP_OUTLINE);

  const hTop1 = isoPoint(0.28, 0.2, 40, ctx);
  const hTop2 = isoPoint(0.28, 0.2, 33, ctx);
  const hBot1 = isoPoint(0.28, 0.2, 26, ctx);
  const hBot2 = isoPoint(0.28, 0.2, 16, ctx);
  g.moveTo(hTop1.x, hTop1.y)
    .lineTo(hTop2.x, hTop2.y)
    .moveTo(hBot1.x, hBot1.y)
    .lineTo(hBot2.x, hBot2.y)
    .stroke({ color: 0x475569, width: Math.max(1.2, 2 * ctx.scale) });
}

/** Draws the west-facing fridge back with a rear condenser grille on the east face. */
function drawFridgeWest(g: Graphics, ctx: IsoContext): void {
  drawIsoBox(
    g,
    { x0: -0.28, x1: 0.42, y0: -0.4, y1: 0.36, z0: 0, z1: 45 },
    { top: 0xe2e8f0, east: 0x94a3b8, south: 0xb3c0cf },
    ctx,
  );
  drawQuad(
    g,
    isoPoint(0.425, -0.28, 36, ctx),
    isoPoint(0.425, 0.24, 36, ctx),
    isoPoint(0.425, 0.24, 6, ctx),
    isoPoint(0.425, -0.28, 6, ctx),
    0x334155,
    true,
  );
  for (const cz of [12, 18, 24, 30]) {
    const a = isoPoint(0.428, -0.24, cz, ctx);
    const b = isoPoint(0.428, 0.2, cz, ctx);
    g.moveTo(a.x, a.y).lineTo(b.x, b.y).stroke({ color: 0x64748b, width: 1 });
  }
}

function drawStove(g: Graphics, ctx: IsoContext): void {
  // Stove cabinet + low backsplash on west (-x) edge.
  drawIsoBox(
    g,
    { x0: -0.42, x1: 0.3, y0: -0.4, y1: 0.4, z0: 0, z1: 23 },
    { top: 0x334155, east: 0xdbe3ec, south: 0xbac6d4 },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.42, x1: -0.32, y0: -0.4, y1: 0.4, z0: 23, z1: 29 },
    { top: 0xe2e8f0, east: 0xcbd5e1, south: 0x94a3b8 },
    ctx,
  );

  // Four dark stovetop burners.
  for (const bx of [-0.18, 0.1]) {
    for (const by of [-0.18, 0.18]) {
      const pt = isoPoint(bx, by, 23.3, ctx);
      g.ellipse(pt.x, pt.y, 4.4 * ctx.scale, 2.2 * ctx.scale)
        .fill(0x0f172a)
        .stroke({ color: 0x64748b, width: 1 });
    }
  }

  // Oven glass window on east (+x) face.
  drawQuad(
    g,
    isoPoint(0.305, -0.24, 17, ctx),
    isoPoint(0.305, 0.24, 17, ctx),
    isoPoint(0.305, 0.24, 6, ctx),
    isoPoint(0.305, -0.24, 6, ctx),
    0x1e293b,
    true,
  );
}

/** Draws the west-facing stove back with rear backsplash and steel service panel on the east face. */
function drawStoveWest(g: Graphics, ctx: IsoContext): void {
  drawIsoBox(
    g,
    { x0: -0.3, x1: 0.42, y0: -0.4, y1: 0.4, z0: 0, z1: 23 },
    { top: 0x334155, east: 0x94a3b8, south: 0xbac6d4 },
    ctx,
  );
  for (const bx of [-0.1, 0.18]) {
    for (const by of [-0.18, 0.18]) {
      const pt = isoPoint(bx, by, 23.3, ctx);
      g.ellipse(pt.x, pt.y, 4.4 * ctx.scale, 2.2 * ctx.scale)
        .fill(0x0f172a)
        .stroke({ color: 0x64748b, width: 1 });
    }
  }
  drawIsoBox(
    g,
    { x0: 0.32, x1: 0.42, y0: -0.4, y1: 0.4, z0: 23, z1: 29 },
    { top: 0xe2e8f0, east: 0xcbd5e1, south: 0x94a3b8 },
    ctx,
  );
  drawQuad(
    g,
    isoPoint(0.425, -0.3, 19, ctx),
    isoPoint(0.425, 0.3, 19, ctx),
    isoPoint(0.425, 0.3, 4, ctx),
    isoPoint(0.425, -0.3, 4, ctx),
    0x64748b,
    true,
  );
}

function drawCounter(g: Graphics, ctx: IsoContext): void {
  // Base cabinet and light granite countertop.
  drawIsoBox(
    g,
    { x0: -0.42, x1: 0.3, y0: -0.42, y1: 0.42, z0: 0, z1: 21 },
    { top: 0xb88b5a, east: 0xa67c4e, south: 0x89623b },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.44, x1: 0.34, y0: -0.44, y1: 0.44, z0: 21, z1: 24 },
    { top: 0xe2e8f0, east: 0xcbd5e1, south: 0x94a3b8 },
    ctx,
  );

  // Inset stainless sink basin on top.
  drawQuad(
    g,
    isoPoint(-0.24, -0.22, 24.2, ctx),
    isoPoint(0.14, -0.22, 24.2, ctx),
    isoPoint(0.14, 0.22, 24.2, ctx),
    isoPoint(-0.24, 0.22, 24.2, ctx),
    0x64748b,
    true,
  );
}

/** Draws the west-facing kitchen counter back pushed toward +x with rear cabinet panel. */
function drawCounterWest(g: Graphics, ctx: IsoContext): void {
  drawIsoBox(
    g,
    { x0: -0.3, x1: 0.42, y0: -0.42, y1: 0.42, z0: 0, z1: 21 },
    { top: 0xb88b5a, east: 0xa67c4e, south: 0x89623b },
    ctx,
  );
  drawQuad(
    g,
    isoPoint(0.425, -0.32, 18, ctx),
    isoPoint(0.425, 0.32, 18, ctx),
    isoPoint(0.425, 0.32, 3, ctx),
    isoPoint(0.425, -0.32, 3, ctx),
    0x89623b,
    true,
  );
  drawIsoBox(
    g,
    { x0: -0.34, x1: 0.44, y0: -0.44, y1: 0.44, z0: 21, z1: 24 },
    { top: 0xe2e8f0, east: 0xcbd5e1, south: 0x94a3b8 },
    ctx,
  );
  drawQuad(
    g,
    isoPoint(-0.14, -0.22, 24.2, ctx),
    isoPoint(0.24, -0.22, 24.2, ctx),
    isoPoint(0.24, 0.22, 24.2, ctx),
    isoPoint(-0.14, 0.22, 24.2, ctx),
    0x64748b,
    true,
  );
}

function drawBed(g: Graphics, item: FurnitureItem, ctx: IsoContext): void {
  const blanket = pickBoxPalette(item.id, BED_BLANKET_PALETTE);

  // Wooden headboard on north (-y) edge.
  drawIsoBox(
    g,
    { x0: -0.42, x1: 0.42, y0: -0.46, y1: -0.34, z0: 0, z1: 27 },
    WOOD_WALNUT,
    ctx,
  );

  // Wooden bed frame & crisp mattress across the 1x2 footprint.
  drawIsoBox(
    g,
    { x0: -0.4, x1: 0.4, y0: -0.34, y1: 1.38, z0: 3, z1: 10 },
    WOOD_OAK,
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.38, x1: 0.38, y0: -0.32, y1: 1.36, z0: 10, z1: 16 },
    { top: 0xf8fafc, east: 0xe2e8f0, south: 0xcbd5e1 },
    ctx,
  );

  // Pillow near the headboard.
  drawIsoBox(
    g,
    { x0: -0.3, x1: 0.3, y0: -0.28, y1: 0.06, z0: 16, z1: 20 },
    { top: 0xffffff, east: 0xe2e8f0, south: 0xd4dde8 },
    ctx,
  );

  // Cozy blanket covering the lower 2/3 of the bed + folded sheet cuff.
  drawIsoBox(
    g,
    { x0: -0.4, x1: 0.4, y0: 0.16, y1: 1.38, z0: 12, z1: 18 },
    blanket,
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.4, x1: 0.4, y0: 0.08, y1: 0.2, z0: 16, z1: 18.5 },
    { top: 0xf8fafc, east: 0xe2e8f0, south: 0xcbd5e1 },
    ctx,
  );

  // Low footboard on south (+y) edge.
  drawIsoBox(
    g,
    { x0: -0.42, x1: 0.42, y0: 1.36, y1: 1.44, z0: 0, z1: 19 },
    WOOD_WALNUT,
    ctx,
  );
}

/** Draws the north-facing bed (low footboard on -y, blanket, pillow, tall headboard in front on +y). */
function drawBedNorth(g: Graphics, item: FurnitureItem, ctx: IsoContext): void {
  const blanket = pickBoxPalette(item.id, BED_BLANKET_PALETTE);
  drawIsoBox(g, { x0: -0.42, x1: 0.42, y0: -0.44, y1: -0.36, z0: 0, z1: 19 }, WOOD_WALNUT, ctx);
  drawIsoBox(g, { x0: -0.4, x1: 0.4, y0: -0.38, y1: 1.34, z0: 3, z1: 10 }, WOOD_OAK, ctx);
  drawIsoBox(
    g,
    { x0: -0.38, x1: 0.38, y0: -0.36, y1: 1.32, z0: 10, z1: 16 },
    { top: 0xf8fafc, east: 0xe2e8f0, south: 0xcbd5e1 },
    ctx,
  );
  drawIsoBox(g, { x0: -0.4, x1: 0.4, y0: -0.38, y1: 0.84, z0: 12, z1: 18 }, blanket, ctx);
  drawIsoBox(
    g,
    { x0: -0.4, x1: 0.4, y0: 0.8, y1: 0.92, z0: 16, z1: 18.5 },
    { top: 0xf8fafc, east: 0xe2e8f0, south: 0xcbd5e1 },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.3, x1: 0.3, y0: 0.94, y1: 1.28, z0: 16, z1: 20 },
    { top: 0xffffff, east: 0xe2e8f0, south: 0xd4dde8 },
    ctx,
  );
  drawIsoBox(g, { x0: -0.42, x1: 0.42, y0: 1.34, y1: 1.46, z0: 0, z1: 27 }, WOOD_WALNUT, ctx);
}

function drawNightstand(g: Graphics, ctx: IsoContext): void {
  drawIsoBox(
    g,
    { x0: -0.28, x1: 0.28, y0: -0.34, y1: 0.24, z0: 0, z1: 16 },
    WOOD_OAK,
    ctx,
  );
  // Drawer seam and brass knob on south face.
  const d0 = isoPoint(-0.24, 0.245, 9, ctx);
  const d1 = isoPoint(0.24, 0.245, 9, ctx);
  const knob = isoPoint(0, 0.25, 12.5, ctx);
  g.moveTo(d0.x, d0.y)
    .lineTo(d1.x, d1.y)
    .stroke(PROP_OUTLINE)
    .circle(knob.x, knob.y, 1.5 * ctx.scale)
    .fill(0xfbbf24)
    .stroke(PROP_OUTLINE);

  // Tiny warm bedside lamp.
  drawIsoBox(
    g,
    { x0: -0.07, x1: 0.07, y0: -0.1, y1: 0.04, z0: 16, z1: 21 },
    METAL_DARK,
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.14, x1: 0.14, y0: -0.17, y1: 0.11, z0: 21, z1: 28 },
    { top: 0xfef3c7, east: 0xfde68a, south: 0xf5d07a },
    ctx,
  );
}

/** Draws the north-facing nightstand back (solid oak rear panel, bedside lamp on top). */
function drawNightstandNorth(g: Graphics, ctx: IsoContext): void {
  drawIsoBox(
    g,
    { x0: -0.28, x1: 0.28, y0: -0.24, y1: 0.34, z0: 0, z1: 16 },
    WOOD_OAK,
    ctx,
  );
  drawQuad(
    g,
    isoPoint(-0.22, 0.345, 13, ctx),
    isoPoint(0.22, 0.345, 13, ctx),
    isoPoint(0.22, 0.345, 3, ctx),
    isoPoint(-0.22, 0.345, 3, ctx),
    0x734e32,
    true,
  );
  drawIsoBox(
    g,
    { x0: -0.07, x1: 0.07, y0: -0.04, y1: 0.1, z0: 16, z1: 21 },
    METAL_DARK,
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.14, x1: 0.14, y0: -0.11, y1: 0.17, z0: 21, z1: 28 },
    { top: 0xfef3c7, east: 0xfde68a, south: 0xf5d07a },
    ctx,
  );
}

function drawSofaBody(g: Graphics, fabric: IsoBoxColors, ctx: IsoContext): void {
  drawGroundShadow(g, 0.5, 0, 38, 16, ctx, 0.2);

  // Backrest along north (-y) edge.
  drawIsoBox(g, { x0: -0.4, x1: 1.4, y0: -0.4, y1: -0.16, z0: 3, z1: 23 }, fabric, ctx);

  // Two seat cushions across the 2x1 width.
  drawIsoBox(g, { x0: -0.32, x1: 0.49, y0: -0.16, y1: 0.36, z0: 3, z1: 13 }, fabric, ctx);
  drawIsoBox(g, { x0: 0.51, x1: 1.32, y0: -0.16, y1: 0.36, z0: 3, z1: 13 }, fabric, ctx);

  // Left (west) and right (east) armrests.
  drawIsoBox(g, { x0: -0.44, x1: -0.3, y0: -0.38, y1: 0.38, z0: 3, z1: 18 }, fabric, ctx);
  drawIsoBox(g, { x0: 1.3, x1: 1.44, y0: -0.38, y1: 0.38, z0: 3, z1: 18 }, fabric, ctx);
}

/** Draws the north-facing sofa back (cushions and arms behind, tall upholstered backrest in front on +y). */
function drawSofaBackBody(g: Graphics, fabric: IsoBoxColors, ctx: IsoContext): void {
  drawGroundShadow(g, 0.5, 0, 38, 16, ctx, 0.2);
  drawIsoBox(g, { x0: -0.44, x1: -0.3, y0: -0.38, y1: 0.18, z0: 3, z1: 18 }, fabric, ctx);
  drawIsoBox(g, { x0: -0.32, x1: 0.49, y0: -0.36, y1: 0.16, z0: 3, z1: 13 }, fabric, ctx);
  drawIsoBox(g, { x0: 0.51, x1: 1.32, y0: -0.36, y1: 0.16, z0: 3, z1: 13 }, fabric, ctx);
  drawIsoBox(g, { x0: 1.3, x1: 1.44, y0: -0.38, y1: 0.18, z0: 3, z1: 18 }, fabric, ctx);
  drawIsoBox(g, { x0: -0.44, x1: 1.44, y0: 0.16, y1: 0.4, z0: 3, z1: 23 }, fabric, ctx);
  const seamL = isoPoint(-0.34, 0.405, 14, ctx);
  const seamR = isoPoint(1.34, 0.405, 14, ctx);
  g.moveTo(seamL.x, seamL.y).lineTo(seamR.x, seamR.y).stroke(PROP_OUTLINE);
}

function drawSofa(g: Graphics, item: FurnitureItem, ctx: IsoContext): void {
  drawSofaBody(g, pickBoxPalette(item.id, SOFA_FABRIC_PALETTE), ctx);
}

function drawSofaNorth(g: Graphics, item: FurnitureItem, ctx: IsoContext): void {
  drawSofaBackBody(g, pickBoxPalette(item.id, SOFA_FABRIC_PALETTE), ctx);
}

function drawWaitingSofa(g: Graphics, ctx: IsoContext): void {
  drawSofaBody(g, WAITING_SEAT_FABRIC, ctx);

  // Amber piping trim along the top backrest edge.
  drawIsoBox(
    g,
    { x0: -0.38, x1: 1.38, y0: -0.38, y1: -0.18, z0: 23, z1: 24.5 },
    WAITING_TRIM_AMBER,
    ctx,
  );
}

function drawWaitingSofaNorth(g: Graphics, ctx: IsoContext): void {
  drawSofaBackBody(g, WAITING_SEAT_FABRIC, ctx);
  drawIsoBox(
    g,
    { x0: -0.4, x1: 1.4, y0: 0.18, y1: 0.38, z0: 23, z1: 24.5 },
    WAITING_TRIM_AMBER,
    ctx,
  );
}

function drawSmallTable(g: Graphics, ctx: IsoContext): void {
  // Woven rug underneath the coffee table.
  drawQuad(
    g,
    isoPoint(-0.46, -0.46, 0.5, ctx),
    isoPoint(0.46, -0.46, 0.5, ctx),
    isoPoint(0.46, 0.46, 0.5, ctx),
    isoPoint(-0.46, 0.46, 0.5, ctx),
    0x7c5b6e,
    true,
  );
  drawQuad(
    g,
    isoPoint(-0.34, -0.34, 0.7, ctx),
    isoPoint(0.34, -0.34, 0.7, ctx),
    isoPoint(0.34, 0.34, 0.7, ctx),
    isoPoint(-0.34, 0.34, 0.7, ctx),
    0x9b778a,
    false,
  );

  // Low oak coffee table.
  drawFourLegs(g, [-0.26, 0.18], [-0.22, 0.14], 0.08, [1, 10], WOOD_WALNUT, ctx);
  drawIsoBox(g, { x0: -0.3, x1: 0.3, y0: -0.26, y1: 0.26, z0: 10, z1: 13 }, WOOD_OAK, ctx);
}

interface ChairBodyOptions {
  readonly facing: CardinalDirection;
  readonly seatColors: IsoBoxColors;
  readonly backColors: IsoBoxColors;
  readonly backThickness: number;
  readonly backZ: readonly [number, number];
  readonly seatZ: readonly [number, number];
}

function drawChairSeatAndBack(g: Graphics, options: ChairBodyOptions, ctx: IsoContext): void {
  const { facing, seatColors, backColors, backThickness, backZ, seatZ } = options;
  const [bz0, bz1] = backZ;
  const [sz0, sz1] = seatZ;
  const outer = 0.22 + backThickness / 2;
  const inner = outer - backThickness;

  // Backrest sits opposite `facing` so it frames the avatar from behind.
  if (facing === "east" || facing === "south") {
    const backBox: IsoBoxSpec =
      facing === "east"
        ? { x0: -outer, x1: -inner, y0: -0.22, y1: 0.22, z0: bz0, z1: bz1 }
        : { x0: -0.22, x1: 0.22, y0: -outer, y1: -inner, z0: bz0, z1: bz1 };
    drawIsoBox(g, backBox, backColors, ctx);
  }

  drawIsoBox(g, { x0: -0.22, x1: 0.22, y0: -0.22, y1: 0.22, z0: sz0, z1: sz1 }, seatColors, ctx);

  if (facing === "west" || facing === "north") {
    const frontBackBox: IsoBoxSpec =
      facing === "west"
        ? { x0: inner, x1: outer, y0: -0.22, y1: 0.22, z0: bz0, z1: bz1 }
        : { x0: -0.22, x1: 0.22, y0: inner, y1: outer, z0: bz0, z1: bz1 };
    drawIsoBox(g, frontBackBox, backColors, ctx);
  }
}

function sideArmBoxes(
  facing: CardinalDirection,
  innerOffset: number,
  outerOffset: number,
  spanHalf: number,
  zRange: readonly [number, number],
): readonly [IsoBoxSpec, IsoBoxSpec] {
  const [z0, z1] = zRange;
  if (facing === "south" || facing === "north") {
    return [
      { x0: -outerOffset, x1: -innerOffset, y0: -spanHalf, y1: spanHalf, z0, z1 },
      { x0: innerOffset, x1: outerOffset, y0: -spanHalf, y1: spanHalf, z0, z1 },
    ];
  }
  return [
    { x0: -spanHalf, x1: spanHalf, y0: -outerOffset, y1: -innerOffset, z0, z1 },
    { x0: -spanHalf, x1: spanHalf, y0: innerOffset, y1: outerOffset, z0, z1 },
  ];
}

/** Draws an executive upholstered armchair oriented according to its `facing`. */
function drawArmchair(
  g: Graphics,
  facing: CardinalDirection,
  upholstery: IsoBoxColors,
  frame: IsoBoxColors,
  ctx: IsoContext,
): void {
  drawGroundShadow(g, 0, 0, 14, 7, ctx, 0.22);
  drawFourLegs(g, [-0.24, 0.16], [-0.24, 0.16], 0.08, [0, 12], frame, ctx);

  const [backArm, frontArm] = sideArmBoxes(facing, 0.2, 0.28, 0.22, [14, 20]);
  drawIsoBox(g, backArm, frame, ctx);
  drawChairSeatAndBack(
    g,
    {
      facing,
      seatColors: upholstery,
      backColors: upholstery,
      backThickness: 0.1,
      backZ: [14, 30],
      seatZ: [12, 16],
    },
    ctx,
  );
  drawIsoBox(g, frontArm, frame, ctx);
}

function drawExecutiveChair(g: Graphics, facing: CardinalDirection, ctx: IsoContext): void {
  drawArmchair(g, facing, EXECUTIVE_CHAIR_LEATHER, WOOD_WALNUT, ctx);
}

/** Draws a waiting-role armchair with plum fabric and amber backrest piping. */
function drawWaitingChair(g: Graphics, facing: CardinalDirection, ctx: IsoContext): void {
  drawArmchair(g, facing, WAITING_SEAT_FABRIC, WOOD_WALNUT, ctx);

  const outer = 0.26;
  const inner = 0.18;
  let trimBox: IsoBoxSpec;
  switch (facing) {
    case "east":
      trimBox = { x0: -outer, x1: -inner, y0: -0.21, y1: 0.21, z0: 30, z1: 31.2 };
      break;
    case "west":
      trimBox = { x0: inner, x1: outer, y0: -0.21, y1: 0.21, z0: 30, z1: 31.2 };
      break;
    case "south":
      trimBox = { x0: -0.21, x1: 0.21, y0: -outer, y1: -inner, z0: 30, z1: 31.2 };
      break;
    case "north":
      trimBox = { x0: -0.21, x1: 0.21, y0: inner, y1: outer, z0: 30, z1: 31.2 };
      break;
    default: {
      const unreachable: never = facing;
      throw new Error(`Unhandled facing: ${String(unreachable)}`);
    }
  }
  drawIsoBox(g, trimBox, WAITING_TRIM_AMBER, ctx);
}

/** Draws a procedural isometric office chair oriented according to its seat `facing`. */
function drawOfficeChair(g: Graphics, facing: CardinalDirection, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 12, 6, ctx, 0.2);

  // Swivel star base & center stem.
  drawIsoBox(g, { x0: -0.18, x1: 0.18, y0: -0.18, y1: 0.18, z0: 0, z1: 2.5 }, METAL_DARK, ctx);
  drawIsoBox(g, { x0: -0.05, x1: 0.05, y0: -0.05, y1: 0.05, z0: 2.5, z1: 12 }, METAL_DARK, ctx);

  drawChairSeatAndBack(
    g,
    {
      facing,
      seatColors: CHAIR_FABRIC,
      backColors: CHAIR_FABRIC,
      backThickness: 0.1,
      backZ: [15, 30],
      seatZ: [12, 16],
    },
    ctx,
  );
}

/** Draws a procedural isometric wooden park bench oriented according to its seat `facing`. */
function drawParkBench(g: Graphics, facing: CardinalDirection, ctx: IsoContext): void {
  const runsAlongY = facing === "east" || facing === "west";
  drawGroundShadow(g, 0, 0, runsAlongY ? 18 : 20, runsAlongY ? 10 : 9, ctx, 0.22);

  if (runsAlongY) {
    // Iron leg frames at both y ends.
    for (const ly of [-0.36, 0.28]) {
      drawIsoBox(
        g,
        { x0: -0.22, x1: 0.22, y0: ly, y1: ly + 0.08, z0: 0, z1: 12 },
        METAL_DARK,
        ctx,
      );
    }
    if (facing === "east") {
      drawIsoBox(
        g,
        { x0: -0.24, x1: -0.14, y0: -0.4, y1: 0.4, z0: 13, z1: 24 },
        BENCH_WOOD,
        ctx,
      );
    }
    drawIsoBox(
      g,
      { x0: -0.22, x1: 0.22, y0: -0.42, y1: 0.42, z0: 10, z1: 14 },
      BENCH_WOOD,
      ctx,
    );
    if (facing === "west") {
      drawIsoBox(
        g,
        { x0: 0.14, x1: 0.24, y0: -0.4, y1: 0.4, z0: 13, z1: 24 },
        BENCH_WOOD,
        ctx,
      );
    }
    return;
  }

  // Runs along X (facing north or south).
  for (const lx of [-0.36, 0.28]) {
    drawIsoBox(
      g,
      { x0: lx, x1: lx + 0.08, y0: -0.22, y1: 0.22, z0: 0, z1: 12 },
      METAL_DARK,
      ctx,
    );
  }
  if (facing === "south") {
    drawIsoBox(
      g,
      { x0: -0.4, x1: 0.4, y0: -0.24, y1: -0.14, z0: 13, z1: 24 },
      BENCH_WOOD,
      ctx,
    );
  }
  drawIsoBox(
    g,
    { x0: -0.42, x1: 0.42, y0: -0.22, y1: 0.22, z0: 10, z1: 14 },
    BENCH_WOOD,
    ctx,
  );
  if (facing === "north") {
    drawIsoBox(
      g,
      { x0: -0.4, x1: 0.4, y0: 0.14, y1: 0.24, z0: 13, z1: 24 },
      BENCH_WOOD,
      ctx,
    );
  }
}

const PARCEL_TAPE_COLOR = 0xfef3c7;
const PARCEL_TWINE_COLOR = 0x785634;
const PARCEL_LABEL_COLOR = 0xf8fafc;
const BRASS_BRIGHT = 0xfbbf24;
const BRASS_SHADE = 0xd97706;

const KRAFT_BOX_PALETTES: readonly [IsoBoxColors, ...IsoBoxColors[]] = [
  { top: 0xd4a373, east: 0xb68657, south: 0x996d43 },
  { top: 0xc99663, east: 0xab7b4c, south: 0x8d6239 },
  { top: 0xd9ad7c, east: 0xbc9060, south: 0x9e7448 },
  { top: 0xb88454, east: 0x9b6b3f, south: 0x7e5430 },
  { top: 0xe0b989, east: 0xc49c6d, south: 0xa88154 },
];

interface ParcelDetailOptions {
  readonly tape?: boolean;
  readonly twine?: boolean;
  readonly labelTag?: boolean;
  readonly stampAccent?: number;
}

/** Draws a kraft cardboard parcel box with optional packing tape, hemp twine, and blank shipping tag. */
function drawParcelBox(
  g: Graphics,
  box: IsoBoxSpec,
  colors: IsoBoxColors,
  ctx: IsoContext,
  details: ParcelDetailOptions,
): void {
  drawIsoBox(g, box, colors, ctx);
  const { x0, x1, y0, y1, z0, z1 } = box;
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const w = x1 - x0;
  const h = y1 - y0;

  if (details.tape) {
    const tapeHalfW = Math.min(0.06, w * 0.16);
    drawQuad(
      g,
      isoPoint(cx - tapeHalfW, y0 + 0.01, z1 + 0.1, ctx),
      isoPoint(cx + tapeHalfW, y0 + 0.01, z1 + 0.1, ctx),
      isoPoint(cx + tapeHalfW, y1 - 0.01, z1 + 0.1, ctx),
      isoPoint(cx - tapeHalfW, y1 - 0.01, z1 + 0.1, ctx),
      PARCEL_TAPE_COLOR,
      false,
    );
    // Tape fold slightly down the south (+y) face.
    const foldDrop = Math.min(3.5, (z1 - z0) * 0.35);
    drawQuad(
      g,
      isoPoint(cx - tapeHalfW, y1 + 0.005, z1, ctx),
      isoPoint(cx + tapeHalfW, y1 + 0.005, z1, ctx),
      isoPoint(cx + tapeHalfW, y1 + 0.005, z1 - foldDrop, ctx),
      isoPoint(cx - tapeHalfW, y1 + 0.005, z1 - foldDrop, ctx),
      PARCEL_TAPE_COLOR,
      false,
    );
  }

  if (details.twine) {
    const twineStroke = { color: PARCEL_TWINE_COLOR, width: Math.max(1, 1.3 * ctx.scale) };
    const topN = isoPoint(cx, y0, z1 + 0.15, ctx);
    const topS = isoPoint(cx, y1, z1 + 0.15, ctx);
    const botS = isoPoint(cx, y1, z0, ctx);
    const topW = isoPoint(x0, cy, z1 + 0.15, ctx);
    const topE = isoPoint(x1, cy, z1 + 0.15, ctx);
    const botE = isoPoint(x1, cy, z0, ctx);
    const knot = isoPoint(cx, cy, z1 + 0.2, ctx);
    g.moveTo(topN.x, topN.y)
      .lineTo(topS.x, topS.y)
      .lineTo(botS.x, botS.y)
      .moveTo(topW.x, topW.y)
      .lineTo(topE.x, topE.y)
      .lineTo(botE.x, botE.y)
      .stroke(twineStroke)
      .circle(knot.x, knot.y, Math.max(1, 1.4 * ctx.scale))
      .fill(0xe7d8b9)
      .stroke(PROP_OUTLINE);
  }

  if (details.labelTag) {
    const lx0 = x0 + w * 0.14;
    const lx1 = x0 + w * 0.44;
    const ly0 = y0 + h * 0.16;
    const ly1 = y0 + h * 0.48;
    drawQuad(
      g,
      isoPoint(lx0, ly0, z1 + 0.2, ctx),
      isoPoint(lx1, ly0, z1 + 0.2, ctx),
      isoPoint(lx1, ly1, z1 + 0.2, ctx),
      isoPoint(lx0, ly1, z1 + 0.2, ctx),
      PARCEL_LABEL_COLOR,
      true,
    );
    if (details.stampAccent !== undefined) {
      const dot = isoPoint((lx0 + lx1) / 2, (ly0 + ly1) / 2, z1 + 0.25, ctx);
      g.circle(dot.x, dot.y, Math.max(0.9, 1.1 * ctx.scale)).fill(details.stampAccent);
    }
  }
}

function drawMailCubbies(g: Graphics, ctx: IsoContext): void {
  // Tall 2x1 parcel shelving unit along the north wall, facing south (+y).
  drawIsoBox(
    g,
    { x0: -0.42, x1: 1.42, y0: -0.44, y1: 0.14, z0: 0, z1: 42 },
    WOOD_WALNUT,
    ctx,
  );
  // Oak crown shelf along the top of the parcel rack.
  drawIsoBox(
    g,
    { x0: -0.44, x1: 1.44, y0: -0.46, y1: 0.18, z0: 42, z1: 45 },
    WOOD_OAK,
    ctx,
  );

  // 4 columns x 3 rows of deep recessed parcel bays packed full of kraft parcels.
  const colStarts = [-0.35, 0.09, 0.53, 0.97];
  const colWidth = 0.37;
  const rowBottoms = [6, 18, 30];
  const rowHeight = 9.5;
  const parcelFills = [0xd4a373, 0xc99663, 0xd9ad7c, 0xb88454, 0xe0b989];

  for (let r = 0; r < rowBottoms.length; r += 1) {
    const z0 = rowBottoms[r] ?? 6;
    const z1 = z0 + rowHeight;
    for (let c = 0; c < colStarts.length; c += 1) {
      const x0 = colStarts[c] ?? -0.35;
      const x1 = x0 + colWidth;
      drawQuad(
        g,
        isoPoint(x0, 0.145, z1, ctx),
        isoPoint(x1, 0.145, z1, ctx),
        isoPoint(x1, 0.145, z0, ctx),
        isoPoint(x0, 0.145, z0, ctx),
        0x3b2618,
        true,
      );

      // Fill every parcel shelf bay with 1 or 2 stacked kraft parcels, tape/twine, and blank tags.
      const parcelFill = parcelFills[(r * 3 + c) % parcelFills.length] ?? 0xd4a373;
      const parcelTop = z0 + ((r + c) % 2 === 0 ? 7.4 : 5.4);
      const px0 = x0 + 0.03;
      const px1 = x1 - 0.03;
      drawQuad(
        g,
        isoPoint(px0, 0.15, parcelTop, ctx),
        isoPoint(px1, 0.15, parcelTop, ctx),
        isoPoint(px1, 0.15, z0 + 0.6, ctx),
        isoPoint(px0, 0.15, z0 + 0.6, ctx),
        parcelFill,
        true,
      );

      // Vertical tape or twine band on the parcel front face.
      const midX = (px0 + px1) / 2;
      const tTop = isoPoint(midX, 0.155, parcelTop, ctx);
      const tBot = isoPoint(midX, 0.155, z0 + 0.6, ctx);
      g.moveTo(tTop.x, tTop.y)
        .lineTo(tBot.x, tBot.y)
        .stroke({
          color: (r + c) % 2 === 0 ? PARCEL_TAPE_COLOR : PARCEL_TWINE_COLOR,
          width: Math.max(1, 1.4 * ctx.scale),
        });

      // Blank white shipping tag on alternating parcels.
      if ((r + c) % 2 === 0) {
        drawQuad(
          g,
          isoPoint(px0 + 0.03, 0.158, parcelTop - 1.2, ctx),
          isoPoint(midX - 0.02, 0.158, parcelTop - 1.2, ctx),
          isoPoint(midX - 0.02, 0.158, parcelTop - 3.6, ctx),
          isoPoint(px0 + 0.03, 0.158, parcelTop - 3.6, ctx),
          PARCEL_LABEL_COLOR,
          false,
        );
      } else {
        // Second smaller parcel stacked on top inside the bay.
        const secondFill = parcelFills[(r + c + 2) % parcelFills.length] ?? 0xe0b989;
        drawQuad(
          g,
          isoPoint(px0 + 0.04, 0.15, z0 + 8.6, ctx),
          isoPoint(px1 - 0.05, 0.15, z0 + 8.6, ctx),
          isoPoint(px1 - 0.05, 0.15, parcelTop, ctx),
          isoPoint(px0 + 0.04, 0.15, parcelTop, ctx),
          secondFill,
          true,
        );
      }
    }
  }

  // Extra parcels stacked neatly along the top crown shelf.
  drawParcelBox(
    g,
    { x0: -0.28, x1: 0.24, y0: -0.34, y1: 0.06, z0: 45, z1: 52 },
    KRAFT_BOX_PALETTES[0],
    ctx,
    { tape: true, labelTag: true },
  );
  drawParcelBox(
    g,
    { x0: 0.64, x1: 1.2, y0: -0.32, y1: 0.08, z0: 45, z1: 51 },
    KRAFT_BOX_PALETTES[2] ?? KRAFT_BOX_PALETTES[0],
    ctx,
    { twine: true, labelTag: true },
  );
}

/** Draws the north-facing mail cubbies back (solid walnut rear panel, crown shelf, top parcels). */
function drawMailCubbiesNorth(g: Graphics, ctx: IsoContext): void {
  drawIsoBox(g, { x0: -0.42, x1: 1.42, y0: -0.14, y1: 0.44, z0: 0, z1: 42 }, WOOD_WALNUT, ctx);
  drawQuad(
    g,
    isoPoint(-0.34, 0.445, 39, ctx),
    isoPoint(1.34, 0.445, 39, ctx),
    isoPoint(1.34, 0.445, 4, ctx),
    isoPoint(-0.34, 0.445, 4, ctx),
    0x4a2f1d,
    true,
  );
  for (const sx of [0.22, 0.78]) {
    const top = isoPoint(sx, 0.448, 39, ctx);
    const bot = isoPoint(sx, 0.448, 4, ctx);
    g.moveTo(top.x, top.y).lineTo(bot.x, bot.y).stroke(PROP_OUTLINE);
  }
  drawIsoBox(g, { x0: -0.44, x1: 1.44, y0: -0.18, y1: 0.46, z0: 42, z1: 45 }, WOOD_OAK, ctx);
  drawParcelBox(
    g,
    { x0: -0.28, x1: 0.24, y0: -0.06, y1: 0.34, z0: 45, z1: 52 },
    KRAFT_BOX_PALETTES[0],
    ctx,
    { tape: true, labelTag: true },
  );
  drawParcelBox(
    g,
    { x0: 0.64, x1: 1.2, y0: -0.08, y1: 0.32, z0: 45, z1: 51 },
    KRAFT_BOX_PALETTES[2] ?? KRAFT_BOX_PALETTES[0],
    ctx,
    { twine: true, labelTag: true },
  );
}

function drawServiceBell(g: Graphics, u: number, v: number, ctx: IsoContext): void {
  const bellBase = isoPoint(u, v, 23.4, ctx);
  const bellDome = isoPoint(u, v, 25.4, ctx);
  const bellButton = isoPoint(u, v, 27.6, ctx);
  g.ellipse(bellBase.x, bellBase.y, 4.6 * ctx.scale, 2.4 * ctx.scale)
    .fill(METAL_DARK.south)
    .stroke(PROP_OUTLINE)
    .circle(bellDome.x, bellDome.y, 3.6 * ctx.scale)
    .fill(BRASS_BRIGHT)
    .stroke(PROP_OUTLINE)
    .circle(bellButton.x, bellButton.y, 1.3 * ctx.scale)
    .fill(0xfef08a)
    .stroke(PROP_OUTLINE);
}

function drawPostalScale(
  g: Graphics,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  ctx: IsoContext,
): void {
  drawIsoBox(g, { x0, x1, y0, y1, z0: 23, z1: 28 }, METAL_DARK, ctx);
  const dialPt = isoPoint((x0 + x1) / 2, y1 + 0.005, 25.5, ctx);
  const needleSign = ctx.mirror ? -1 : 1;
  g.circle(dialPt.x, dialPt.y, 2.4 * ctx.scale)
    .fill(BRASS_BRIGHT)
    .stroke(PROP_OUTLINE)
    .moveTo(dialPt.x, dialPt.y)
    .lineTo(dialPt.x + 1.4 * needleSign * ctx.scale, dialPt.y - 1.2 * ctx.scale)
    .stroke({ color: PROP_OUTLINE_COLOR, width: 1 });
  drawIsoBox(
    g,
    { x0: x0 - 0.03, x1: x1 + 0.03, y0: y0 - 0.03, y1: y1 + 0.03, z0: 28, z1: 29.4 },
    { top: 0xe2e8f0, east: 0xcbd5e1, south: 0x94a3b8 },
    ctx,
  );
}

function drawSortingCounter(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 22, 11, ctx, 0.2);

  // Sturdy Post Office service counter cabinet + postal-navy trim band + oak top.
  drawIsoBox(
    g,
    { x0: -0.36, x1: 0.38, y0: -0.4, y1: 0.4, z0: 0, z1: 19 },
    WOOD_WALNUT,
    ctx,
  );
  // Postal-navy apron strip on the south and east faces.
  drawQuad(
    g,
    isoPoint(-0.34, 0.405, 18.2, ctx),
    isoPoint(0.36, 0.405, 18.2, ctx),
    isoPoint(0.36, 0.405, 14.8, ctx),
    isoPoint(-0.34, 0.405, 14.8, ctx),
    POST_OFFICE_ACCENT_COLOR,
    true,
  );
  // Recessed lower parcel cubby on the south face.
  drawQuad(
    g,
    isoPoint(-0.24, 0.405, 13, ctx),
    isoPoint(0.26, 0.405, 13, ctx),
    isoPoint(0.26, 0.405, 3.5, ctx),
    isoPoint(-0.24, 0.405, 3.5, ctx),
    0x3b2618,
    true,
  );
  drawIsoBox(
    g,
    { x0: -0.4, x1: 0.42, y0: -0.42, y1: 0.42, z0: 19, z1: 23 },
    WOOD_OAK,
    ctx,
  );

  // Brass counter service bell on the -x/-y customer side.
  drawServiceBell(g, -0.18, -0.22, ctx);

  // Postal parcel scale on the +x/-y corner (steel housing, brass dial, silver weighing pan).
  drawPostalScale(g, 0.08, 0.34, -0.34, -0.08, ctx);

  // Blank postal slip pad on the -x/+y side.
  drawIsoBox(
    g,
    { x0: -0.32, x1: -0.04, y0: 0.04, y1: 0.32, z0: 23, z1: 25.2 },
    { top: PARCEL_LABEL_COLOR, east: 0xe2e8f0, south: 0xcbd5e1 },
    ctx,
  );
  const s0 = isoPoint(-0.26, 0.18, 25.4, ctx);
  const s1 = isoPoint(-0.1, 0.18, 25.4, ctx);
  g.moveTo(s0.x, s0.y)
    .lineTo(s1.x, s1.y)
    .stroke({ color: POST_OFFICE_ACCENT_COLOR, width: Math.max(1, 1.4 * ctx.scale) });

  // Kraft cardboard parcel box ready at the counter (+x/+y corner).
  drawParcelBox(
    g,
    { x0: 0.04, x1: 0.34, y0: 0.04, y1: 0.34, z0: 23, z1: 31 },
    KRAFT_BOX_PALETTES[0],
    ctx,
    { tape: true, labelTag: true, stampAccent: BRASS_SHADE },
  );
}

/** Draws the east-facing sorting counter (scale & parcel on -x staff side, bell & slip pad on +x customer side). */
function drawSortingCounterEast(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 22, 11, ctx, 0.2);
  drawIsoBox(g, { x0: -0.38, x1: 0.36, y0: -0.4, y1: 0.4, z0: 0, z1: 19 }, WOOD_WALNUT, ctx);
  drawQuad(
    g,
    isoPoint(-0.36, 0.405, 18.2, ctx),
    isoPoint(0.34, 0.405, 18.2, ctx),
    isoPoint(0.34, 0.405, 14.8, ctx),
    isoPoint(-0.36, 0.405, 14.8, ctx),
    POST_OFFICE_ACCENT_COLOR,
    true,
  );
  drawQuad(
    g,
    isoPoint(-0.26, 0.405, 13, ctx),
    isoPoint(0.24, 0.405, 13, ctx),
    isoPoint(0.24, 0.405, 3.5, ctx),
    isoPoint(-0.26, 0.405, 3.5, ctx),
    0x3b2618,
    true,
  );
  drawIsoBox(g, { x0: -0.42, x1: 0.4, y0: -0.42, y1: 0.42, z0: 19, z1: 23 }, WOOD_OAK, ctx);

  drawPostalScale(g, -0.34, -0.08, -0.34, -0.08, ctx);
  drawServiceBell(g, 0.18, -0.22, ctx);

  drawParcelBox(
    g,
    { x0: -0.34, x1: -0.04, y0: 0.04, y1: 0.34, z0: 23, z1: 31 },
    KRAFT_BOX_PALETTES[0],
    ctx,
    { tape: true, labelTag: true, stampAccent: BRASS_SHADE },
  );

  drawIsoBox(
    g,
    { x0: 0.04, x1: 0.32, y0: 0.04, y1: 0.32, z0: 23, z1: 25.2 },
    { top: PARCEL_LABEL_COLOR, east: 0xe2e8f0, south: 0xcbd5e1 },
    ctx,
  );
  const s0 = isoPoint(0.1, 0.18, 25.4, ctx);
  const s1 = isoPoint(0.26, 0.18, 25.4, ctx);
  g.moveTo(s0.x, s0.y)
    .lineTo(s1.x, s1.y)
    .stroke({ color: POST_OFFICE_ACCENT_COLOR, width: Math.max(1, 1.4 * ctx.scale) });
}

const CREAM_MARBLE_TOP: IsoBoxColors = { top: 0xf5efe6, east: 0xe3d8c7, south: 0xcfc2ae };

function drawCafeCounterBase(
  g: Graphics,
  ctx: IsoContext,
  options: {
    readonly panelHalfW: number;
    readonly panelZ: readonly [number, number];
    readonly panelFill: number;
    readonly topColors: IsoBoxColors;
  },
): void {
  const [pz0, pz1] = options.panelZ;
  drawIsoBox(
    g,
    { x0: -0.44, x1: 0.44, y0: -0.42, y1: 0.34, z0: 0, z1: 21 },
    WOOD_WALNUT,
    ctx,
  );
  drawQuad(
    g,
    isoPoint(-options.panelHalfW, 0.345, pz1, ctx),
    isoPoint(options.panelHalfW, 0.345, pz1, ctx),
    isoPoint(options.panelHalfW, 0.345, pz0, ctx),
    isoPoint(-options.panelHalfW, 0.345, pz0, ctx),
    options.panelFill,
    true,
  );
  drawIsoBox(
    g,
    { x0: -0.46, x1: 0.46, y0: -0.44, y1: 0.38, z0: 21, z1: 24.5 },
    options.topColors,
    ctx,
  );
}

/** Shared back-side cabinet base for north-facing café, snack, and food counters. */
function drawCafeCounterBackBase(g: Graphics, ctx: IsoContext, topColors: IsoBoxColors): void {
  drawIsoBox(g, { x0: -0.44, x1: 0.44, y0: -0.34, y1: 0.42, z0: 0, z1: 21 }, WOOD_WALNUT, ctx);
  drawQuad(
    g,
    isoPoint(-0.34, 0.425, 16, ctx),
    isoPoint(0.34, 0.425, 16, ctx),
    isoPoint(0.34, 0.425, 4, ctx),
    isoPoint(-0.34, 0.425, 4, ctx),
    0x3b2618,
    true,
  );
  drawIsoBox(g, { x0: -0.46, x1: 0.46, y0: -0.38, y1: 0.44, z0: 21, z1: 24.5 }, topColors, ctx);
}

function drawEspressoMachine(
  g: Graphics,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  ctx: IsoContext,
): void {
  drawIsoBox(
    g,
    { x0, x1, y0, y1, z0: 24.5, z1: 36.5 },
    { top: 0x94a3b8, east: 0x64748b, south: 0x475569 },
    ctx,
  );
  drawIsoBox(
    g,
    { x0, x1, y0, y1, z0: 36.5, z1: 38.5 },
    { top: 0xf59e0b, east: 0xd97706, south: 0xb45309 },
    ctx,
  );
}

function drawPastryDome(g: Graphics, u: number, v: number, ctx: IsoContext): void {
  const pastryPt = isoPoint(u, v, 27, ctx);
  g.circle(pastryPt.x, pastryPt.y, 4.2 * ctx.scale)
    .fill(0xd97706)
    .stroke(PROP_OUTLINE)
    .circle(pastryPt.x, pastryPt.y - 1.5 * ctx.scale, 6.2 * ctx.scale)
    .fill({ color: 0xe0f2fe, alpha: 0.45 })
    .stroke(PROP_OUTLINE);
}

function drawGlassShowcase(
  g: Graphics,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  ctx: IsoContext,
): void {
  const nw = isoPoint(x0, y0, 34.5, ctx);
  const ne = isoPoint(x1, y0, 34.5, ctx);
  const se = isoPoint(x1, y1, 34.5, ctx);
  const sw = isoPoint(x0, y1, 34.5, ctx);
  const bSe = isoPoint(x1, y1, 26, ctx);
  const bSw = isoPoint(x0, y1, 26, ctx);
  const bNe = isoPoint(x1, y0, 26, ctx);
  drawQuad(g, sw, se, bSe, bSw, 0xe0f2fe, true, 0.35);
  drawQuad(g, se, ne, bNe, bSe, 0xbae6fd, true, 0.35);
  drawQuad(g, nw, ne, se, sw, 0xf0f9ff, true, 0.38);
}

function drawCafeCounter(g: Graphics, ctx: IsoContext): void {
  // Espresso-wood paneled café service counter along the north wall, facing south (+y).
  drawCafeCounterBase(g, ctx, {
    panelHalfW: 0.34,
    panelZ: [4, 17],
    panelFill: 0x734e32,
    topColors: CREAM_MARBLE_TOP,
  });

  // Brushed-steel espresso machine on the -x side with copper accent bar.
  drawEspressoMachine(g, -0.36, -0.02, -0.32, 0.12, ctx);

  // Warm pastry under a glass display dome on the +x side.
  drawPastryDome(g, 0.22, -0.04, ctx);

  // Small white coffee cup on the front ledge.
  const mugPt = isoPoint(-0.18, 0.24, 26, ctx);
  g.circle(mugPt.x, mugPt.y, 2.3 * ctx.scale)
    .fill(0xf8fafc)
    .stroke(PROP_OUTLINE);
}

/** Draws the north-facing café counter (barista back shelf on +y, espresso & pastry reversed toward -y). */
function drawCafeCounterNorth(g: Graphics, ctx: IsoContext): void {
  drawCafeCounterBackBase(g, ctx, CREAM_MARBLE_TOP);

  const mugPt = isoPoint(0.18, -0.24, 26, ctx);
  g.circle(mugPt.x, mugPt.y, 2.3 * ctx.scale)
    .fill(0xf8fafc)
    .stroke(PROP_OUTLINE);
  drawPastryDome(g, -0.22, 0.04, ctx);
  drawEspressoMachine(g, 0.02, 0.36, -0.12, 0.32, ctx);
}

function drawSnackCounter(g: Graphics, ctx: IsoContext): void {
  // Café walnut counter base with warm amber snack-bar apron and cream marble top.
  drawCafeCounterBase(g, ctx, {
    panelHalfW: 0.36,
    panelZ: [13.5, 18],
    panelFill: 0xd97706,
    topColors: CREAM_MARBLE_TOP,
  });

  // Pastry tray with colorful snacks (croissant, pink frosted donut, berry tart) inside a glass case.
  drawIsoBox(
    g,
    { x0: -0.38, x1: 0.1, y0: -0.34, y1: 0.24, z0: 24.5, z1: 26 },
    { top: 0xfef3c7, east: 0xe2e8f0, south: 0xcbd5e1 },
    ctx,
  );
  const snacks: readonly { readonly u: number; readonly v: number; readonly color: number }[] = [
    { u: -0.26, v: -0.16, color: 0xf59e0b },
    { u: -0.06, v: -0.14, color: 0xf472b6 },
    { u: -0.24, v: 0.08, color: 0xe11d48 },
    { u: -0.04, v: 0.08, color: 0xfbbf24 },
  ];
  for (const snack of snacks) {
    const pt = isoPoint(snack.u, snack.v, 28, ctx);
    g.circle(pt.x, pt.y, 2.8 * ctx.scale).fill(snack.color).stroke(PROP_OUTLINE);
  }

  // Translucent glass pastry showcase cover.
  drawGlassShowcase(g, -0.38, 0.1, -0.34, 0.24, ctx);

  // Cookie jar and wrapped snack bars on the +x side.
  drawIsoBox(
    g,
    { x0: 0.16, x1: 0.36, y0: -0.3, y1: -0.08, z0: 24.5, z1: 33 },
    { top: 0x38bdf8, east: 0xbae6fd, south: 0x7dd3fc },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: 0.16, x1: 0.38, y0: 0.04, y1: 0.28, z0: 24.5, z1: 27 },
    { top: 0x22c55e, east: 0x16a34a, south: 0x15803d },
    ctx,
  );
}

/** Draws the north-facing snack counter (staff back shelf on +y, pastry showcase & cookie jar reversed). */
function drawSnackCounterNorth(g: Graphics, ctx: IsoContext): void {
  drawCafeCounterBackBase(g, ctx, CREAM_MARBLE_TOP);

  drawIsoBox(
    g,
    { x0: -0.38, x1: -0.16, y0: -0.28, y1: -0.04, z0: 24.5, z1: 27 },
    { top: 0x22c55e, east: 0x16a34a, south: 0x15803d },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.36, x1: -0.16, y0: 0.08, y1: 0.3, z0: 24.5, z1: 33 },
    { top: 0x38bdf8, east: 0xbae6fd, south: 0x7dd3fc },
    ctx,
  );

  drawIsoBox(
    g,
    { x0: -0.1, x1: 0.38, y0: -0.24, y1: 0.34, z0: 24.5, z1: 26 },
    { top: 0xfef3c7, east: 0xe2e8f0, south: 0xcbd5e1 },
    ctx,
  );
  for (const snack of [
    { u: 0.26, v: 0.16, color: 0xf59e0b },
    { u: 0.06, v: 0.14, color: 0xf472b6 },
    { u: 0.24, v: -0.08, color: 0xe11d48 },
    { u: 0.04, v: -0.08, color: 0xfbbf24 },
  ] as const) {
    const pt = isoPoint(snack.u, snack.v, 28, ctx);
    g.circle(pt.x, pt.y, 2.8 * ctx.scale).fill(snack.color).stroke(PROP_OUTLINE);
  }
  drawGlassShowcase(g, -0.1, 0.38, -0.24, 0.34, ctx);
}

function drawFoodCounter(g: Graphics, ctx: IsoContext): void {
  // Café hot-food counter with sage-green front band and brushed-slate serving deck.
  drawCafeCounterBase(g, ctx, {
    panelHalfW: 0.36,
    panelZ: [13.5, 18],
    panelFill: 0x15803d,
    topColors: { top: 0xe2e8f0, east: 0xcbd5e1, south: 0x94a3b8 },
  });

  // Recessed stainless steam-table well with three warm meal pans (soup, greens, savory entrée).
  drawQuad(
    g,
    isoPoint(-0.38, -0.34, 24.7, ctx),
    isoPoint(0.38, -0.34, 24.7, ctx),
    isoPoint(0.38, 0.08, 24.7, ctx),
    isoPoint(-0.38, 0.08, 24.7, ctx),
    0x475569,
    true,
  );
  const pans: readonly { readonly x0: number; readonly x1: number; readonly fill: number }[] = [
    { x0: -0.34, x1: -0.14, fill: 0xeab308 },
    { x0: -0.1, x1: 0.1, fill: 0x22c55e },
    { x0: 0.14, x1: 0.34, fill: 0xb45309 },
  ];
  for (const pan of pans) {
    drawQuad(
      g,
      isoPoint(pan.x0, -0.28, 25, ctx),
      isoPoint(pan.x1, -0.28, 25, ctx),
      isoPoint(pan.x1, 0.02, 25, ctx),
      isoPoint(pan.x0, 0.02, 25, ctx),
      pan.fill,
      true,
    );
  }

  // Plated meal resting on the front serving ledge.
  const platePt = isoPoint(-0.08, 0.24, 25.4, ctx);
  g.ellipse(platePt.x, platePt.y, 4.6 * ctx.scale, 2.5 * ctx.scale)
    .fill(0xf8fafc)
    .stroke(PROP_OUTLINE)
    .ellipse(platePt.x, platePt.y, 2.6 * ctx.scale, 1.4 * ctx.scale)
    .fill(0xd97706);

  // Stainless sneeze-guard posts and glass canopy bar above the steam table.
  for (const px of [-0.36, 0.36]) {
    const bot = isoPoint(px, -0.34, 24.5, ctx);
    const top = isoPoint(px, -0.34, 35, ctx);
    g.moveTo(bot.x, bot.y)
      .lineTo(top.x, top.y)
      .stroke({ color: 0x94a3b8, width: Math.max(1.2, 1.8 * ctx.scale) });
  }
  drawQuad(
    g,
    isoPoint(-0.38, -0.36, 35, ctx),
    isoPoint(0.38, -0.36, 35, ctx),
    isoPoint(0.38, 0.02, 33, ctx),
    isoPoint(-0.38, 0.02, 33, ctx),
    0xe0f2fe,
    true,
    0.42,
  );
}

/** Draws the north-facing hot-food counter (staff back shelf on +y, sneeze guard & steam well reversed). */
function drawFoodCounterNorth(g: Graphics, ctx: IsoContext): void {
  drawCafeCounterBackBase(g, ctx, { top: 0xe2e8f0, east: 0xcbd5e1, south: 0x94a3b8 });

  const platePt = isoPoint(0.08, -0.24, 25.4, ctx);
  g.ellipse(platePt.x, platePt.y, 4.6 * ctx.scale, 2.5 * ctx.scale)
    .fill(0xf8fafc)
    .stroke(PROP_OUTLINE)
    .ellipse(platePt.x, platePt.y, 2.6 * ctx.scale, 1.4 * ctx.scale)
    .fill(0xd97706);

  drawQuad(
    g,
    isoPoint(-0.38, -0.08, 24.7, ctx),
    isoPoint(0.38, -0.08, 24.7, ctx),
    isoPoint(0.38, 0.34, 24.7, ctx),
    isoPoint(-0.38, 0.34, 24.7, ctx),
    0x475569,
    true,
  );
  for (const pan of [
    { x0: -0.34, x1: -0.14, fill: 0xb45309 },
    { x0: -0.1, x1: 0.1, fill: 0x22c55e },
    { x0: 0.14, x1: 0.34, fill: 0xeab308 },
  ] as const) {
    drawQuad(
      g,
      isoPoint(pan.x0, -0.02, 25, ctx),
      isoPoint(pan.x1, -0.02, 25, ctx),
      isoPoint(pan.x1, 0.28, 25, ctx),
      isoPoint(pan.x0, 0.28, 25, ctx),
      pan.fill,
      true,
    );
  }
  for (const px of [-0.36, 0.36]) {
    const bot = isoPoint(px, 0.34, 24.5, ctx);
    const top = isoPoint(px, 0.34, 35, ctx);
    g.moveTo(bot.x, bot.y)
      .lineTo(top.x, top.y)
      .stroke({ color: 0x94a3b8, width: Math.max(1.2, 1.8 * ctx.scale) });
  }
  drawQuad(
    g,
    isoPoint(-0.38, -0.02, 33, ctx),
    isoPoint(0.38, -0.02, 33, ctx),
    isoPoint(0.38, 0.36, 35, ctx),
    isoPoint(-0.38, 0.36, 35, ctx),
    0xe0f2fe,
    true,
    0.42,
  );
}

function drawCafeTable(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 18, 9, ctx, 0.22);

  // Cast-iron bistro pedestal foot and column.
  drawIsoBox(
    g,
    { x0: -0.18, x1: 0.18, y0: -0.18, y1: 0.18, z0: 0, z1: 3 },
    METAL_DARK,
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.06, x1: 0.06, y0: -0.06, y1: 0.06, z0: 3, z1: 18 },
    METAL_DARK,
    ctx,
  );

  // Warm oak bistro tabletop with a cream linen runner.
  drawIsoBox(
    g,
    { x0: -0.36, x1: 0.36, y0: -0.36, y1: 0.36, z0: 18, z1: 21.5 },
    WOOD_OAK,
    ctx,
  );
  drawQuad(
    g,
    isoPoint(-0.22, -0.22, 21.7, ctx),
    isoPoint(0.22, -0.22, 21.7, ctx),
    isoPoint(0.22, 0.22, 21.7, ctx),
    isoPoint(-0.22, 0.22, 21.7, ctx),
    0xfef3c7,
    true,
  );

  // Two ceramic coffee cups + a small pastry plate.
  for (const cup of [
    { u: -0.14, v: -0.12 },
    { u: 0.14, v: 0.12 },
  ]) {
    const pt = isoPoint(cup.u, cup.v, 22.8, ctx);
    g.circle(pt.x, pt.y, 2.6 * ctx.scale)
      .fill(0xf8fafc)
      .stroke(PROP_OUTLINE)
      .circle(pt.x, pt.y, 1.4 * ctx.scale)
      .fill(0x5c3a21);
  }
  const platePt = isoPoint(0.14, -0.14, 22.5, ctx);
  g.circle(platePt.x, platePt.y, 3.2 * ctx.scale)
    .fill(0xf8fafc)
    .stroke(PROP_OUTLINE)
    .circle(platePt.x, platePt.y, 1.7 * ctx.scale)
    .fill(0xd97706);
}

function drawReviewTable(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0.5, 0.5, 44, 22, ctx, 0.22);

  // Four dark steel legs under the 2x2 review inspection table.
  drawFourLegs(g, [-0.24, 1.12], [-0.24, 1.12], 0.12, [0, 20], METAL_DARK, ctx);

  // Slate-framed 2x2 review tabletop.
  drawIsoBox(
    g,
    { x0: -0.36, x1: 1.36, y0: -0.36, y1: 1.36, z0: 20, z1: 24.5 },
    { top: 0x64748b, east: 0x475569, south: 0x334155 },
    ctx,
  );

  // Teal-green review inspection mat inlaid across the center.
  drawQuad(
    g,
    isoPoint(-0.2, -0.2, 24.7, ctx),
    isoPoint(1.2, -0.2, 24.7, ctx),
    isoPoint(1.2, 1.2, 24.7, ctx),
    isoPoint(-0.2, 1.2, 24.7, ctx),
    0x1e6b5e,
    true,
  );
  // Crisp inspection grid lines across the mat.
  for (const t of [0.25, 0.75]) {
    const a = isoPoint(-0.18, t, 24.8, ctx);
    const b = isoPoint(1.18, t, 24.8, ctx);
    const c = isoPoint(t, -0.18, 24.8, ctx);
    const d = isoPoint(t, 1.18, 24.8, ctx);
    g.moveTo(a.x, a.y)
      .lineTo(b.x, b.y)
      .moveTo(c.x, c.y)
      .lineTo(d.x, d.y)
      .stroke({ color: 0x5eead4, width: 1, alpha: 0.45 });
  }

  // Two review checklist clipboards with green pass checks.
  for (const board of [
    { x0: -0.06, x1: 0.24, y0: 0.56, y1: 0.94 },
    { x0: 0.68, x1: 0.98, y0: -0.06, y1: 0.32 },
  ]) {
    drawQuad(
      g,
      isoPoint(board.x0, board.y0, 25, ctx),
      isoPoint(board.x1, board.y0, 25, ctx),
      isoPoint(board.x1, board.y1, 25, ctx),
      isoPoint(board.x0, board.y1, 25, ctx),
      0xf8fafc,
      true,
    );
    const checkDot = isoPoint((board.x0 + board.x1) / 2, (board.y0 + board.y1) / 2, 25.2, ctx);
    g.circle(checkDot.x, checkDot.y, 2 * ctx.scale)
      .fill(0x22c55e)
      .stroke(PROP_OUTLINE);
  }

  // Magnifying loupe near the table center.
  const lens = isoPoint(0.5, 0.5, 25.4, ctx);
  const handleEnd = isoPoint(0.7, 0.72, 25.4, ctx);
  g.moveTo(lens.x, lens.y)
    .lineTo(handleEnd.x, handleEnd.y)
    .stroke({ color: 0x1e293b, width: Math.max(1.8, 2.5 * ctx.scale) })
    .circle(lens.x, lens.y, 4.4 * ctx.scale)
    .fill(0xbae6fd)
    .stroke(PROP_OUTLINE);
}

function drawStampDesk(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 21, 10, ctx, 0.2);

  // Dark steel legs + walnut sign-off desk top.
  drawFourLegs(g, [-0.36, 0.26], [-0.36, 0.26], 0.1, [0, 19], METAL_DARK, ctx);
  drawIsoBox(
    g,
    { x0: -0.4, x1: 0.4, y0: -0.4, y1: 0.4, z0: 19, z1: 23 },
    WOOD_WALNUT,
    ctx,
  );

  // White review approval ledger sheet on the -x (bot-facing) half.
  drawQuad(
    g,
    isoPoint(-0.32, -0.22, 23.2, ctx),
    isoPoint(0.02, -0.22, 23.2, ctx),
    isoPoint(0.02, 0.24, 23.2, ctx),
    isoPoint(-0.32, 0.24, 23.2, ctx),
    0xf8fafc,
    true,
  );
  // Green stamped approval mark on the ledger.
  const stampMark = isoPoint(-0.14, 0.04, 23.4, ctx);
  g.circle(stampMark.x, stampMark.y, 2.4 * ctx.scale)
    .fill(0x22c55e)
    .stroke(PROP_OUTLINE);

  // Green (pass) and red (fail) ink pads on the +x half.
  drawIsoBox(
    g,
    { x0: 0.1, x1: 0.32, y0: -0.32, y1: -0.08, z0: 23, z1: 25 },
    { top: 0x22c55e, east: 0x16a34a, south: 0x15803d },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: 0.1, x1: 0.32, y0: 0.04, y1: 0.28, z0: 23, z1: 25 },
    { top: 0xef4444, east: 0xdc2626, south: 0xb91c1c },
    ctx,
  );

  // Upright wooden rubber stamp resting between the pads.
  drawIsoBox(
    g,
    { x0: 0.08, x1: 0.24, y0: -0.08, y1: 0.06, z0: 23, z1: 25.5 },
    METAL_DARK,
    ctx,
  );
  const knob = isoPoint(0.16, -0.01, 29.5, ctx);
  const stemBase = isoPoint(0.16, -0.01, 25.5, ctx);
  g.moveTo(stemBase.x, stemBase.y)
    .lineTo(knob.x, knob.y)
    .stroke({ color: 0x89623b, width: Math.max(1.5, 2.2 * ctx.scale) })
    .circle(knob.x, knob.y, 3 * ctx.scale)
    .fill(WOOD_OAK.top)
    .stroke(PROP_OUTLINE);
}

/** Draws the east-facing review stamp desk (ink pads & stamp on -x, approval ledger on +x). */
function drawStampDeskEast(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 21, 10, ctx, 0.2);
  drawFourLegs(g, [-0.36, 0.26], [-0.36, 0.26], 0.1, [0, 19], METAL_DARK, ctx);
  drawIsoBox(g, { x0: -0.4, x1: 0.4, y0: -0.4, y1: 0.4, z0: 19, z1: 23 }, WOOD_WALNUT, ctx);

  drawIsoBox(
    g,
    { x0: -0.32, x1: -0.1, y0: -0.32, y1: -0.08, z0: 23, z1: 25 },
    { top: 0x22c55e, east: 0x16a34a, south: 0x15803d },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.32, x1: -0.1, y0: 0.04, y1: 0.28, z0: 23, z1: 25 },
    { top: 0xef4444, east: 0xdc2626, south: 0xb91c1c },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.24, x1: -0.08, y0: -0.08, y1: 0.06, z0: 23, z1: 25.5 },
    METAL_DARK,
    ctx,
  );
  const knob = isoPoint(-0.16, -0.01, 29.5, ctx);
  const stemBase = isoPoint(-0.16, -0.01, 25.5, ctx);
  g.moveTo(stemBase.x, stemBase.y)
    .lineTo(knob.x, knob.y)
    .stroke({ color: 0x89623b, width: Math.max(1.5, 2.2 * ctx.scale) })
    .circle(knob.x, knob.y, 3 * ctx.scale)
    .fill(WOOD_OAK.top)
    .stroke(PROP_OUTLINE);

  drawQuad(
    g,
    isoPoint(-0.02, -0.22, 23.2, ctx),
    isoPoint(0.32, -0.22, 23.2, ctx),
    isoPoint(0.32, 0.24, 23.2, ctx),
    isoPoint(-0.02, 0.24, 23.2, ctx),
    0xf8fafc,
    true,
  );
  const stampMark = isoPoint(0.14, 0.04, 23.4, ctx);
  g.circle(stampMark.x, stampMark.y, 2.4 * ctx.scale)
    .fill(0x22c55e)
    .stroke(PROP_OUTLINE);
}

const WOOD_MAHOGANY: IsoBoxColors = { top: 0x6e3529, east: 0x57281e, south: 0x421d16 };
const TOWER_STONE: IsoBoxColors = { top: 0xb9c0cc, east: 0x98a0ae, south: 0x7e8796 };
const TOWER_STONE_DARK: IsoBoxColors = { top: 0x8c94a3, east: 0x727a89, south: 0x5d6574 };
const GYM_FRAME: IsoBoxColors = { top: 0x334155, east: 0x1e293b, south: 0x0f172a };
const GYM_PAD_TEAL: IsoBoxColors = { top: 0x14b8a6, east: 0x0d9488, south: 0x0f766e };
const BOOK_SPINE_COLORS: readonly number[] = [
  0xb91c1c,
  0x15803d,
  0x1d4ed8,
  0xd97706,
  0x7e22ce,
  0x0f766e,
  0x9a3412,
];

function drawBookshelf(g: Graphics, ctx: IsoContext): void {
  // Tall 2x1 mahogany bookcase along the north wall, facing south (+y).
  drawIsoBox(
    g,
    { x0: -0.44, x1: 1.44, y0: -0.44, y1: 0.14, z0: 0, z1: 44 },
    WOOD_MAHOGANY,
    ctx,
  );
  // Crown molding cap along the top of the bookcase.
  drawIsoBox(
    g,
    { x0: -0.46, x1: 1.46, y0: -0.46, y1: 0.18, z0: 44, z1: 47 },
    WOOD_WALNUT,
    ctx,
  );

  // 3 wide shelf bays on the south face packed with colorful book spines.
  const rowBottoms = [6, 19, 32];
  const bayHeight = 10;
  for (let r = 0; r < rowBottoms.length; r += 1) {
    const z0 = rowBottoms[r] ?? 6;
    const z1 = z0 + bayHeight;
    drawQuad(
      g,
      isoPoint(-0.36, 0.145, z1, ctx),
      isoPoint(1.36, 0.145, z1, ctx),
      isoPoint(1.36, 0.145, z0, ctx),
      isoPoint(-0.36, 0.145, z0, ctx),
      0x26130e,
      true,
    );

    const bookCount = 9;
    const span = 1.66;
    const step = span / bookCount;
    for (let b = 0; b < bookCount; b += 1) {
      const bx0 = -0.33 + b * step;
      const bx1 = bx0 + step * 0.86;
      const bookHeight = 6.2 + ((r * 5 + b * 3) % 4) * 0.85;
      const spineColor = BOOK_SPINE_COLORS[(r * 4 + b) % BOOK_SPINE_COLORS.length] ?? 0xb91c1c;
      drawQuad(
        g,
        isoPoint(bx0, 0.15, z0 + bookHeight, ctx),
        isoPoint(bx1, 0.15, z0 + bookHeight, ctx),
        isoPoint(bx1, 0.15, z0 + 0.5, ctx),
        isoPoint(bx0, 0.15, z0 + 0.5, ctx),
        spineColor,
        true,
      );
    }
  }

  // Stacked reference volumes on the top crown shelf.
  drawIsoBox(
    g,
    { x0: -0.24, x1: 0.28, y0: -0.34, y1: 0.04, z0: 47, z1: 50.5 },
    { top: 0x1d4ed8, east: 0x1e40af, south: 0x1e3a8a },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.18, x1: 0.22, y0: -0.3, y1: 0.0, z0: 50.5, z1: 53.5 },
    { top: 0xb91c1c, east: 0x991b1b, south: 0x7f1d1d },
    ctx,
  );
}

/** Draws the north-facing bookshelf back (paneled mahogany rear along +y, crown cap, stacked volumes). */
function drawBookshelfNorth(g: Graphics, ctx: IsoContext): void {
  drawIsoBox(g, { x0: -0.44, x1: 1.44, y0: -0.14, y1: 0.44, z0: 0, z1: 44 }, WOOD_MAHOGANY, ctx);
  drawQuad(
    g,
    isoPoint(-0.36, 0.445, 40, ctx),
    isoPoint(1.36, 0.445, 40, ctx),
    isoPoint(1.36, 0.445, 4, ctx),
    isoPoint(-0.36, 0.445, 4, ctx),
    0x361610,
    true,
  );
  for (const pz of [16, 28]) {
    const a = isoPoint(-0.36, 0.448, pz, ctx);
    const b = isoPoint(1.36, 0.448, pz, ctx);
    g.moveTo(a.x, a.y).lineTo(b.x, b.y).stroke(PROP_OUTLINE);
  }
  const midTop = isoPoint(0.5, 0.448, 40, ctx);
  const midBot = isoPoint(0.5, 0.448, 4, ctx);
  g.moveTo(midTop.x, midTop.y).lineTo(midBot.x, midBot.y).stroke(PROP_OUTLINE);

  drawIsoBox(g, { x0: -0.46, x1: 1.46, y0: -0.18, y1: 0.46, z0: 44, z1: 47 }, WOOD_WALNUT, ctx);
  drawIsoBox(
    g,
    { x0: -0.24, x1: 0.28, y0: -0.04, y1: 0.34, z0: 47, z1: 50.5 },
    { top: 0x1d4ed8, east: 0x1e40af, south: 0x1e3a8a },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: -0.18, x1: 0.22, y0: 0.0, y1: 0.3, z0: 50.5, z1: 53.5 },
    { top: 0xb91c1c, east: 0x991b1b, south: 0x7f1d1d },
    ctx,
  );
}

function drawReadingTable(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 21, 10, ctx, 0.2);

  // Four walnut legs and rich wood tabletop with emerald felt reading inlay.
  drawFourLegs(g, [-0.36, 0.26], [-0.36, 0.26], 0.1, [0, 19], WOOD_MAHOGANY, ctx);
  drawIsoBox(
    g,
    { x0: -0.4, x1: 0.4, y0: -0.4, y1: 0.4, z0: 19, z1: 23 },
    WOOD_WALNUT,
    ctx,
  );
  drawQuad(
    g,
    isoPoint(-0.28, -0.28, 23.15, ctx),
    isoPoint(0.28, -0.28, 23.15, ctx),
    isoPoint(0.28, 0.28, 23.15, ctx),
    isoPoint(-0.28, 0.28, 23.15, ctx),
    0x166534,
    true,
  );

  // Open cream-paged book resting on the -x/+y reading side.
  drawQuad(
    g,
    isoPoint(-0.28, -0.06, 23.4, ctx),
    isoPoint(0.06, -0.06, 23.4, ctx),
    isoPoint(0.06, 0.24, 23.4, ctx),
    isoPoint(-0.28, 0.24, 23.4, ctx),
    0xfef9c3,
    true,
  );
  const spineN = isoPoint(-0.11, -0.06, 23.5, ctx);
  const spineS = isoPoint(-0.11, 0.24, 23.5, ctx);
  g.moveTo(spineN.x, spineN.y).lineTo(spineS.x, spineS.y).stroke(PROP_OUTLINE);

  // Classic brass-and-emerald banker's reading lamp on the +x/-y corner.
  drawIsoBox(
    g,
    { x0: 0.1, x1: 0.26, y0: -0.26, y1: -0.1, z0: 23, z1: 24.8 },
    { top: BRASS_BRIGHT, east: BRASS_SHADE, south: 0xb45309 },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: 0.15, x1: 0.21, y0: -0.21, y1: -0.15, z0: 24.8, z1: 31 },
    { top: BRASS_BRIGHT, east: BRASS_SHADE, south: 0xb45309 },
    ctx,
  );
  drawIsoBox(
    g,
    { x0: 0.04, x1: 0.3, y0: -0.28, y1: -0.06, z0: 31, z1: 35 },
    { top: 0x10b981, east: 0x059669, south: 0x047857 },
    ctx,
  );
}

/** Draws a comfortable plush velvet wingback library reading armchair oriented according to `facing`. */
function drawReadingChair(g: Graphics, facing: CardinalDirection, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 16, 8, ctx, 0.24);
  drawFourLegs(g, [-0.28, 0.2], [-0.28, 0.2], 0.08, [0, 7], WOOD_MAHOGANY, ctx);

  // Plush deep base frame and rolled armrests perpendicular to `facing`.
  const [backArm, frontArm] = sideArmBoxes(facing, 0.22, 0.34, 0.28, [7, 21]);
  drawIsoBox(g, backArm, READING_CHAIR_VELVET, ctx);
  drawChairSeatAndBack(
    g,
    {
      facing,
      seatColors: READING_CHAIR_VELVET,
      backColors: READING_CHAIR_VELVET,
      backThickness: 0.14,
      backZ: [11, 32],
      seatZ: [7, 15],
    },
    ctx,
  );
  // Warm cream throw pillow tucked into the plush armchair seat.
  drawIsoBox(
    g,
    { x0: -0.14, x1: 0.14, y0: -0.14, y1: 0.14, z0: 15, z1: 19.5 },
    { top: 0xfef3c7, east: 0xfde68a, south: 0xf5d07a },
    ctx,
  );
  drawIsoBox(g, frontArm, READING_CHAIR_VELVET, ctx);
}

function drawClockDialOnFace(
  g: Graphics,
  center: ScreenPoint,
  radiusX: number,
  radiusY: number,
  ctx: IsoContext,
): void {
  const rx = radiusX * ctx.scale;
  const ry = radiusY * ctx.scale;
  // Brass outer bezel + warm cream dial.
  g.ellipse(center.x, center.y, rx * 1.18, ry * 1.18)
    .fill(BRASS_BRIGHT)
    .stroke(PROP_OUTLINE)
    .ellipse(center.x, center.y, rx, ry)
    .fill(0xfefce8)
    .stroke(PROP_OUTLINE);

  // Four cardinal hour ticks.
  const tickStroke = { color: PROP_OUTLINE_COLOR, width: Math.max(1, 1.2 * ctx.scale) };
  g.moveTo(center.x, center.y - ry * 0.85)
    .lineTo(center.x, center.y - ry * 0.62)
    .moveTo(center.x, center.y + ry * 0.62)
    .lineTo(center.x, center.y + ry * 0.85)
    .moveTo(center.x - rx * 0.85, center.y)
    .lineTo(center.x - rx * 0.62, center.y)
    .moveTo(center.x + rx * 0.62, center.y)
    .lineTo(center.x + rx * 0.85, center.y)
    .stroke(tickStroke);

  // Hour hand (pointing ~10 o'clock) and minute hand (~2 o'clock) + brass pin.
  g.moveTo(center.x, center.y)
    .lineTo(center.x - rx * 0.48, center.y - ry * 0.34)
    .moveTo(center.x, center.y)
    .lineTo(center.x + rx * 0.56, center.y - ry * 0.48)
    .stroke({ color: 0x0f172a, width: Math.max(1.2, 1.8 * ctx.scale) })
    .circle(center.x, center.y, Math.max(1, 1.6 * ctx.scale))
    .fill(BRASS_SHADE)
    .stroke(PROP_OUTLINE);
}

function drawClockTower(g: Graphics, ctx: IsoContext): void {
  const baseCenter = isoPoint(0, 0, 0, ctx);
  g.ellipse(baseCenter.x, baseCenter.y + 3 * ctx.scale, 34 * ctx.scale, 17 * ctx.scale).fill({
    color: AVATAR_SHADOW_COLOR,
    alpha: 0.26,
  });

  // Two-tier stepped carved stone plinth centered on the 1x1 tower tile (local center 0, 0).
  drawIsoBox(g, { x0: -0.52, x1: 0.52, y0: -0.52, y1: 0.52, z0: 0, z1: 6 }, TOWER_STONE_DARK, ctx);
  drawIsoBox(g, { x0: -0.45, x1: 0.45, y0: -0.45, y1: 0.45, z0: 6, z1: 11 }, TOWER_STONE_DARK, ctx);

  // Tall, narrow ashlar stone tower shaft rising from the flower-bed ring.
  drawIsoBox(g, { x0: -0.42, x1: 0.42, y0: -0.42, y1: 0.42, z0: 11, z1: 64 }, TOWER_STONE, ctx);

  // Recessed arched alcove on the south face and dark lancet slit on the east face.
  drawQuad(
    g,
    isoPoint(-0.17, 0.425, 27, ctx),
    isoPoint(0.17, 0.425, 27, ctx),
    isoPoint(0.17, 0.425, 11.5, ctx),
    isoPoint(-0.17, 0.425, 11.5, ctx),
    0x272c3a,
    true,
  );
  drawQuad(
    g,
    isoPoint(0.425, -0.14, 28, ctx),
    isoPoint(0.425, 0.14, 28, ctx),
    isoPoint(0.425, 0.14, 12, ctx),
    isoPoint(0.425, -0.14, 12, ctx),
    0x272c3a,
    true,
  );

  // Stone belt-course ledge below the clock chamber.
  drawIsoBox(g, { x0: -0.46, x1: 0.46, y0: -0.46, y1: 0.46, z0: 36, z1: 39.5 }, TOWER_STONE_DARK, ctx);

  // Corbeled belfry cornice cap.
  drawIsoBox(g, { x0: -0.48, x1: 0.48, y0: -0.48, y1: 0.48, z0: 64, z1: 72 }, TOWER_STONE_DARK, ctx);
  // Subtle bronze frieze band around the belfry.
  drawQuad(
    g,
    isoPoint(-0.48, 0.485, 70, ctx),
    isoPoint(0.48, 0.485, 70, ctx),
    isoPoint(0.48, 0.485, 67, ctx),
    isoPoint(-0.48, 0.485, 67, ctx),
    BRASS_SHADE,
    true,
  );
  drawQuad(
    g,
    isoPoint(0.485, -0.48, 70, ctx),
    isoPoint(0.485, 0.48, 70, ctx),
    isoPoint(0.485, 0.48, 67, ctx),
    isoPoint(0.485, -0.48, 67, ctx),
    BRASS_BRIGHT,
    true,
  );

  // Clock faces on both the south (+y) and east (+x) visible tower walls.
  drawClockDialOnFace(g, isoPoint(0, 0.425, 51.5, ctx), 8.2, 8.6, ctx);
  drawClockDialOnFace(g, isoPoint(0.425, 0, 51.5, ctx), 8.2, 8.6, ctx);

  // Peaked dark-slate pyramidal spire roof (visible south & east slopes + golden finial).
  const eaveNW = isoPoint(-0.52, -0.52, 72, ctx);
  const eaveNE = isoPoint(0.52, -0.52, 72, ctx);
  const eaveSE = isoPoint(0.52, 0.52, 72, ctx);
  const eaveSW = isoPoint(-0.52, 0.52, 72, ctx);
  const apex = isoPoint(0, 0, 96, ctx);

  g.poly([eaveNW.x, eaveNW.y, eaveSW.x, eaveSW.y, apex.x, apex.y])
    .fill(0x334155)
    .stroke(PROP_OUTLINE)
    .poly([eaveNW.x, eaveNW.y, eaveNE.x, eaveNE.y, apex.x, apex.y])
    .fill(0x475569)
    .stroke(PROP_OUTLINE)
    .poly([eaveSW.x, eaveSW.y, eaveSE.x, eaveSE.y, apex.x, apex.y])
    .fill(0x3b495e)
    .stroke(PROP_OUTLINE)
    .poly([eaveSE.x, eaveSE.y, eaveNE.x, eaveNE.y, apex.x, apex.y])
    .fill(0x283548)
    .stroke(PROP_OUTLINE);

  // Golden spire finial orb & rod.
  const finialTop = isoPoint(0, 0, 102, ctx);
  g.moveTo(apex.x, apex.y)
    .lineTo(finialTop.x, finialTop.y)
    .stroke({ color: BRASS_SHADE, width: Math.max(1.2, 2 * ctx.scale) })
    .circle(finialTop.x, finialTop.y, 3.0 * ctx.scale)
    .fill(BRASS_BRIGHT)
    .stroke(PROP_OUTLINE);
}

function drawWeightRackWeights(
  g: Graphics,
  shelfY0: number,
  shelfY1: number,
  dumbbellV: number,
  barV: number,
  ctx: IsoContext,
): void {
  drawIsoBox(g, { x0: -0.22, x1: 1.22, y0: shelfY0, y1: shelfY1, z0: 8, z1: 11.5 }, METAL_DARK, ctx);
  for (const dx of [-0.06, 0.3, 0.66, 1.02]) {
    const leftBell = isoPoint(dx - 0.08, dumbbellV, 14, ctx);
    const rightBell = isoPoint(dx + 0.08, dumbbellV, 14, ctx);
    g.moveTo(leftBell.x, leftBell.y)
      .lineTo(rightBell.x, rightBell.y)
      .stroke({ color: 0xe2e8f0, width: Math.max(1.2, 2 * ctx.scale) })
      .circle(leftBell.x, leftBell.y, 2.8 * ctx.scale)
      .fill(0x1e293b)
      .stroke(PROP_OUTLINE)
      .circle(rightBell.x, rightBell.y, 2.8 * ctx.scale)
      .fill(0x1e293b)
      .stroke(PROP_OUTLINE);
  }

  const barW = isoPoint(-0.42, barV, 27, ctx);
  const barE = isoPoint(1.42, barV, 27, ctx);
  g.moveTo(barW.x, barW.y)
    .lineTo(barE.x, barE.y)
    .stroke({ color: 0xe2e8f0, width: Math.max(1.6, 2.4 * ctx.scale) });
  for (const px of [-0.32, 1.32]) {
    const platePt = isoPoint(px, barV, 27, ctx);
    g.ellipse(platePt.x, platePt.y, 3.6 * ctx.scale, 6.2 * ctx.scale)
      .fill(0xdc2626)
      .stroke(PROP_OUTLINE)
      .ellipse(platePt.x, platePt.y, 1.6 * ctx.scale, 2.8 * ctx.scale)
      .fill(0x1e293b);
  }
}

function drawWeightRack(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0.5, 0, 38, 15, ctx, 0.22);

  // Twin steel upright squat/rack posts along the 2x1 north-wall footprint.
  drawIsoBox(g, { x0: -0.38, x1: -0.2, y0: -0.34, y1: 0.18, z0: 0, z1: 38 }, GYM_FRAME, ctx);
  drawIsoBox(g, { x0: 1.2, x1: 1.38, y0: -0.34, y1: 0.18, z0: 0, z1: 38 }, GYM_FRAME, ctx);

  // Crossbar + teal gym accent header.
  drawIsoBox(g, { x0: -0.38, x1: 1.38, y0: -0.34, y1: -0.18, z0: 34, z1: 38 }, GYM_PAD_TEAL, ctx);

  // Lower dumbbell storage shelf + loaded chrome barbell across the upper J-hooks.
  drawWeightRackWeights(g, -0.24, 0.16, 0.02, 0.04, ctx);
}

/** Draws the north-facing weight rack (barbell & dumbbells on -y behind uprights, teal crossbar in front on +y). */
function drawWeightRackNorth(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0.5, 0, 38, 15, ctx, 0.22);
  drawWeightRackWeights(g, -0.16, 0.24, -0.02, -0.04, ctx);
  drawIsoBox(g, { x0: -0.38, x1: -0.2, y0: -0.18, y1: 0.34, z0: 0, z1: 38 }, GYM_FRAME, ctx);
  drawIsoBox(g, { x0: 1.2, x1: 1.38, y0: -0.18, y1: 0.34, z0: 0, z1: 38 }, GYM_FRAME, ctx);
  drawIsoBox(g, { x0: -0.38, x1: 1.38, y0: 0.18, y1: 0.34, z0: 34, z1: 38 }, GYM_PAD_TEAL, ctx);
}

function drawTreadmill(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 20, 10, ctx, 0.22);

  // Dark steel running deck base.
  drawIsoBox(g, { x0: -0.4, x1: 0.38, y0: -0.28, y1: 0.28, z0: 0, z1: 5.5 }, GYM_FRAME, ctx);
  // Textured charcoal running belt inlay.
  drawQuad(
    g,
    isoPoint(-0.34, -0.2, 5.7, ctx),
    isoPoint(0.24, -0.2, 5.7, ctx),
    isoPoint(0.24, 0.2, 5.7, ctx),
    isoPoint(-0.34, 0.2, 5.7, ctx),
    0x1e293b,
    true,
  );
  // Subtle athletic stripe ticks across the belt.
  for (const bx of [-0.2, 0.04]) {
    const s0 = isoPoint(bx, -0.18, 5.8, ctx);
    const s1 = isoPoint(bx, 0.18, 5.8, ctx);
    g.moveTo(s0.x, s0.y)
      .lineTo(s1.x, s1.y)
      .stroke({ color: 0x475569, width: 1 });
  }

  // Twin upright front stanchions on the +x side.
  drawIsoBox(g, { x0: 0.22, x1: 0.34, y0: -0.26, y1: -0.16, z0: 5.5, z1: 28 }, METAL_DARK, ctx);
  drawIsoBox(g, { x0: 0.22, x1: 0.34, y0: 0.16, y1: 0.26, z0: 5.5, z1: 28 }, METAL_DARK, ctx);

  // Angled console with glowing emerald pace display facing -x toward the runner.
  drawIsoBox(g, { x0: 0.14, x1: 0.36, y0: -0.28, y1: 0.28, z0: 27, z1: 33 }, GYM_FRAME, ctx);
  drawIsoBox(
    g,
    { x0: 0.1, x1: 0.16, y0: -0.22, y1: 0.22, z0: 28, z1: 32.5 },
    { top: 0x6ee7b7, east: 0x34d399, south: 0x10b981 },
    ctx,
  );
}

/** Draws the east-facing treadmill (stanchions & emerald display on -x facing +x toward runner/camera). */
function drawTreadmillEast(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 20, 10, ctx, 0.22);
  drawIsoBox(g, { x0: -0.38, x1: 0.4, y0: -0.28, y1: 0.28, z0: 0, z1: 5.5 }, GYM_FRAME, ctx);
  drawQuad(
    g,
    isoPoint(-0.24, -0.2, 5.7, ctx),
    isoPoint(0.34, -0.2, 5.7, ctx),
    isoPoint(0.34, 0.2, 5.7, ctx),
    isoPoint(-0.24, 0.2, 5.7, ctx),
    0x1e293b,
    true,
  );
  for (const bx of [-0.04, 0.2]) {
    const s0 = isoPoint(bx, -0.18, 5.8, ctx);
    const s1 = isoPoint(bx, 0.18, 5.8, ctx);
    g.moveTo(s0.x, s0.y)
      .lineTo(s1.x, s1.y)
      .stroke({ color: 0x475569, width: 1 });
  }
  drawIsoBox(g, { x0: -0.34, x1: -0.22, y0: -0.26, y1: -0.16, z0: 5.5, z1: 28 }, METAL_DARK, ctx);
  drawIsoBox(g, { x0: -0.34, x1: -0.22, y0: 0.16, y1: 0.26, z0: 5.5, z1: 28 }, METAL_DARK, ctx);
  drawIsoBox(g, { x0: -0.36, x1: -0.14, y0: -0.28, y1: 0.28, z0: 27, z1: 33 }, GYM_FRAME, ctx);
  drawIsoBox(
    g,
    { x0: -0.16, x1: -0.1, y0: -0.22, y1: 0.22, z0: 28, z1: 32.5 },
    { top: 0x6ee7b7, east: 0x34d399, south: 0x10b981 },
    ctx,
  );
}

function drawWeightBenchBarbell(g: Graphics, x0: number, x1: number, ctx: IsoContext): void {
  drawIsoBox(g, { x0, x1, y0: -0.28, y1: -0.18, z0: 11, z1: 27 }, METAL_DARK, ctx);
  drawIsoBox(g, { x0, x1, y0: 0.18, y1: 0.28, z0: 11, z1: 27 }, METAL_DARK, ctx);
  const barX = (x0 + x1) / 2;
  const barN = isoPoint(barX, -0.38, 26, ctx);
  const barS = isoPoint(barX, 0.38, 26, ctx);
  g.moveTo(barN.x, barN.y)
    .lineTo(barS.x, barS.y)
    .stroke({ color: 0xe2e8f0, width: Math.max(1.5, 2.2 * ctx.scale) });
  for (const py of [-0.34, 0.34]) {
    const plate = isoPoint(barX, py, 26, ctx);
    g.ellipse(plate.x, plate.y, 4.4 * ctx.scale, 5.2 * ctx.scale)
      .fill(0x1e293b)
      .stroke(PROP_OUTLINE)
      .circle(plate.x, plate.y, 1.5 * ctx.scale)
      .fill(0x94a3b8);
  }
}

function drawWeightBench(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 19, 9, ctx, 0.22);

  // Sturdy steel support legs.
  drawFourLegs(g, [-0.34, 0.2], [-0.18, 0.1], 0.08, [0, 11], GYM_FRAME, ctx);

  // Padded teal athletic bench cushion.
  drawIsoBox(
    g,
    { x0: -0.38, x1: 0.3, y0: -0.22, y1: 0.22, z0: 11, z1: 15.5 },
    GYM_PAD_TEAL,
    ctx,
  );

  // Upright barbell rack posts at the +x end holding a loaded barbell.
  drawWeightBenchBarbell(g, 0.22, 0.34, ctx);
}

/** Draws the east-facing weight bench (barbell rack uprights on -x end, teal cushion extending toward +x). */
function drawWeightBenchEast(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0, 0, 19, 9, ctx, 0.22);
  drawFourLegs(g, [-0.28, 0.26], [-0.18, 0.1], 0.08, [0, 11], GYM_FRAME, ctx);
  drawWeightBenchBarbell(g, -0.34, -0.22, ctx);
  drawIsoBox(g, { x0: -0.3, x1: 0.38, y0: -0.22, y1: 0.22, z0: 11, z1: 15.5 }, GYM_PAD_TEAL, ctx);
}

/** Elevation (at unit world scale) of the Post Office sorting-counter tabletop where resting parcels sit. */
export const PARCEL_COUNTER_SURFACE_Z = 23;

/** Discrete visual fill levels for the Post Office package pile: 0 = empty pallet, 1 = 1, 2 = 2–3, 3 = 4+ waiting. */
export type PackagePileLevel = 0 | 1 | 2 | 3;

/** Maps the count of waiting/in-flight parcels (`counter` + `travel`) to the 4 discrete package pile levels. */
export function packagePileLevel(inFlightCount: number): PackagePileLevel {
  if (!Number.isFinite(inFlightCount) || inFlightCount <= 0) {
    return 0;
  }
  if (inFlightCount === 1) {
    return 1;
  }
  if (inFlightCount <= 3) {
    return 2;
  }
  return 3;
}

const PALLET_WOOD: IsoBoxColors = { top: 0xb68b5a, east: 0x946d42, south: 0x765533 };
const PALLET_SKID: IsoBoxColors = { top: 0x7c5836, east: 0x644528, south: 0x4f361f };
const PALLET_Z = 3;

function drawEmptyPallet(g: Graphics, ctx: IsoContext): void {
  drawGroundShadow(g, 0.5, 0, 38, 16, ctx, 0.2);

  // Subtle postal-navy loading-bay corner guide marks on the floor around the pallet.
  const bayColor = POST_OFFICE_ACCENT_COLOR;
  const markW = Math.max(1, 1.3 * ctx.scale);
  const nw = isoPoint(-0.44, -0.38, 0.2, ctx);
  const ne = isoPoint(1.44, -0.38, 0.2, ctx);
  const se = isoPoint(1.44, 0.38, 0.2, ctx);
  const sw = isoPoint(-0.44, 0.38, 0.2, ctx);
  g.poly([nw.x, nw.y, ne.x, ne.y, se.x, se.y, sw.x, sw.y]).stroke({
    color: bayColor,
    width: markW,
    alpha: 0.7,
  });

  // Three dark wooden runner skids supporting the 2x1 shipping pallet.
  for (const sx of [-0.36, 0.44, 1.24]) {
    drawIsoBox(
      g,
      { x0: sx, x1: sx + 0.12, y0: -0.32, y1: 0.32, z0: 0, z1: 1.8 },
      PALLET_SKID,
      ctx,
    );
  }

  // Three slatted wooden pallet deck planks running along X.
  for (const [y0, y1] of [
    [-0.32, -0.14],
    [-0.09, 0.09],
    [0.14, 0.32],
  ] as const) {
    drawIsoBox(
      g,
      { x0: -0.4, x1: 1.4, y0, y1, z0: 1.8, z1: PALLET_Z },
      PALLET_WOOD,
      ctx,
    );
  }
}

function drawPackagePile(g: Graphics, ctx: IsoContext, level: PackagePileLevel): void {
  drawEmptyPallet(g, ctx);
  if (level === 0) {
    return;
  }

  // Level 1 (1 parcel): one kraft carton sitting on the pallet.
  drawParcelBox(
    g,
    { x0: -0.34, x1: 0.34, y0: -0.28, y1: 0.28, z0: PALLET_Z, z1: PALLET_Z + 14 },
    KRAFT_BOX_PALETTES[1] ?? KRAFT_BOX_PALETTES[0],
    ctx,
    { tape: true, labelTag: true, stampAccent: POST_OFFICE_ACCENT_COLOR },
  );
  if (level === 1) {
    return;
  }

  // Level 2 (2–3 parcels): add a second base carton and a stacked middle carton.
  drawParcelBox(
    g,
    { x0: 0.38, x1: 0.98, y0: -0.26, y1: 0.26, z0: PALLET_Z, z1: PALLET_Z + 12 },
    KRAFT_BOX_PALETTES[2] ?? KRAFT_BOX_PALETTES[0],
    ctx,
    { twine: true, labelTag: true },
  );
  drawParcelBox(
    g,
    { x0: -0.2, x1: 0.44, y0: -0.22, y1: 0.2, z0: PALLET_Z + 14, z1: PALLET_Z + 24 },
    KRAFT_BOX_PALETTES[0],
    ctx,
    { tape: true, twine: true, labelTag: true, stampAccent: 0xdc2626 },
  );
  if (level === 2) {
    return;
  }

  // Level 3 (4+ parcels): full busy post-office stack (third base carton, second mid carton, crown box).
  drawParcelBox(
    g,
    { x0: 1.0, x1: 1.36, y0: -0.14, y1: 0.3, z0: PALLET_Z, z1: PALLET_Z + 10 },
    KRAFT_BOX_PALETTES[3] ?? KRAFT_BOX_PALETTES[0],
    ctx,
    { tape: true },
  );
  drawParcelBox(
    g,
    { x0: 0.48, x1: 1.06, y0: -0.2, y1: 0.22, z0: PALLET_Z + 12, z1: PALLET_Z + 21 },
    KRAFT_BOX_PALETTES[1] ?? KRAFT_BOX_PALETTES[0],
    ctx,
    { tape: true, twine: true },
  );
  drawParcelBox(
    g,
    { x0: -0.06, x1: 0.34, y0: -0.18, y1: 0.14, z0: PALLET_Z + 24, z1: PALLET_Z + 32 },
    KRAFT_BOX_PALETTES[4] ?? KRAFT_BOX_PALETTES[0],
    ctx,
    { twine: true, labelTag: true, stampAccent: POST_OFFICE_ACCENT_COLOR },
  );
}

/** Clears and redraws the Post Office package pile prop at the given fill level (`0 | 1 | 2 | 3`) and facing. */
export function drawPackagePileProp(
  graphics: Graphics,
  projection: GridProjection,
  level: PackagePileLevel,
  facing: CardinalDirection = "south",
): void {
  graphics.clear();
  drawMirroredProp(graphics, "package-pile", facing, projection, (g, c) =>
    drawPackagePile(g, c, level),
  );
}

/**
 * Draws one animated parcel sprite (~1/3 of a tile): ground shadow on `shadow` and a small
 * kraft cardboard box with a packing tape band (no text, no content icons) on `box`.
 */
export function drawParcelSpriteLayers(
  shadow: Graphics,
  box: Graphics,
  projection: GridProjection,
): void {
  const ctx = makeIsoContext(projection);
  shadow.clear();
  box.clear();
  drawGroundShadow(shadow, 0, 0, 11.5, 5.8, ctx, 0.28);
  drawParcelBox(
    box,
    { x0: -0.165, x1: 0.165, y0: -0.165, y1: 0.165, z0: 0, z1: 9.5 },
    KRAFT_BOX_PALETTES[0],
    ctx,
    { tape: true },
  );
}

const USAGE_VAULT_NEAR_EMPTY_THRESHOLD = 0.9;
const USAGE_VAULT_COINS_PER_STACK = 10;
const USAGE_VAULT_STACK_COUNT = 10;
const USAGE_VAULT_TOTAL_COINS = USAGE_VAULT_STACK_COUNT * USAGE_VAULT_COINS_PER_STACK;
const USAGE_VAULT_GOLD_COLOR = 0xfbbf24;
const USAGE_VAULT_WARNING_COLOR = STATE_COLORS["feed-stale"];
const USAGE_VAULT_UNKNOWN_COLOR = STATE_COLORS.off;

const VAULT_STEEL_BASE: IsoBoxColors = { top: 0x475569, east: 0x334155, south: 0x1e293b };
const VAULT_STEEL_WALL: IsoBoxColors = { top: 0x94a3b8, east: 0x64748b, south: 0x475569 };
const VAULT_STEEL_CAP: IsoBoxColors = { top: 0xcbd5e1, east: 0x94a3b8, south: 0x64748b };
const VAULT_COIN_SIDE_COLOR = 0xb45309;
const VAULT_COIN_HIGHLIGHT_COLOR = 0xfef08a;
const MAX_VALID_DATE_MS = 8.64e15;

/** Visual display state of the outdoor usage vault derived purely from `WorldUsage` and `nowMs`. */
export type UsageVaultDisplayState =
  | { readonly kind: "unknown" }
  | {
      readonly kind: "known";
      readonly percentUsed: number;
      readonly fillRatio: number;
      readonly visibleCoins: number;
      readonly nearEmpty: boolean;
    };

/** Formatted hover tooltip text for the usage vault (percent used and reset time only). */
interface UsageVaultTooltipModel {
  readonly percentLine: string;
  readonly resetLine: string;
  readonly nearEmpty: boolean;
  readonly unknown: boolean;
}

interface VaultCoinStackSpec {
  readonly u: number;
  readonly v: number;
}

// Ten stacks of 10 coins (100 total) arranged in two rows of five inside the 4x4 bank vault,
// ordered back-to-front by (u + v) so painter's order is exact and every stack reads cleanly.
const VAULT_COIN_STACKS: readonly VaultCoinStackSpec[] = [
  // Back row (stacks 0..4, coins 1..50).
  { u: 0.56, v: 0.78 },
  { u: 1.09, v: 0.78 },
  { u: 1.62, v: 0.78 },
  { u: 2.15, v: 0.78 },
  { u: 2.68, v: 0.78 },
  // Front row (stacks 5..9, coins 51..100).
  { u: 0.56, v: 2.02 },
  { u: 1.09, v: 2.02 },
  { u: 1.62, v: 2.02 },
  { u: 2.15, v: 2.02 },
  { u: 2.68, v: 2.02 },
];

function deriveSpentPercent(percentUsed: number): number {
  const clamped = Math.min(1, Math.max(0, percentUsed));
  const snapped = Math.floor(Math.round(clamped * 1e6) / 1e4);
  return Math.max(0, Math.min(USAGE_VAULT_TOTAL_COINS, snapped));
}

/** Derives the usage vault's visual coin fill and warning state from account weekly usage. */
export function deriveUsageVaultDisplayState(
  usage: WorldUsage | null | undefined,
  nowMs: number = Date.now(),
): UsageVaultDisplayState {
  if (
    usage === null ||
    usage === undefined ||
    !Number.isFinite(usage.percentUsed) ||
    usage.percentUsed < 0
  ) {
    return { kind: "unknown" };
  }

  const hasValidReset = usage.nextResetMs !== null && Number.isFinite(usage.nextResetMs);
  if (hasValidReset && Number.isFinite(nowMs) && usage.nextResetMs !== null && nowMs >= usage.nextResetMs) {
    return {
      kind: "known",
      percentUsed: 0,
      fillRatio: 1,
      visibleCoins: USAGE_VAULT_TOTAL_COINS,
      nearEmpty: false,
    };
  }

  const clamped = Math.min(1, Math.max(0, usage.percentUsed));
  const fillRatio = 1 - clamped;
  const visibleCoins = USAGE_VAULT_TOTAL_COINS - deriveSpentPercent(usage.percentUsed);

  return {
    kind: "known",
    percentUsed: usage.percentUsed,
    fillRatio,
    visibleCoins,
    nearEmpty: clamped >= USAGE_VAULT_NEAR_EMPTY_THRESHOLD,
  };
}

function formatResetDuration(remainingMs: number): string {
  const totalMinutes = Math.floor(remainingMs / 60_000);
  if (totalMinutes < 1) {
    return "<1m";
  }
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return `${minutes}m`;
}

function formatResetTimeLine(nextResetMs: number | null, nowMs: number): string {
  if (
    nextResetMs === null ||
    !Number.isFinite(nextResetMs) ||
    Math.abs(nextResetMs) > MAX_VALID_DATE_MS
  ) {
    return "Reset: unknown";
  }
  if (Number.isFinite(nowMs) && nowMs >= nextResetMs) {
    return "Resets now";
  }
  const formattedDate = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(nextResetMs));
  if (!Number.isFinite(nowMs)) {
    return `Resets ${formattedDate}`;
  }
  return `Resets ${formattedDate} (in ${formatResetDuration(nextResetMs - nowMs)})`;
}

/** Formats the usage vault hover tooltip showing percent used and reset time only. */
export function formatUsageVaultTooltip(
  usage: WorldUsage | null | undefined,
  nowMs: number = Date.now(),
): UsageVaultTooltipModel {
  const display = deriveUsageVaultDisplayState(usage, nowMs);
  if (display.kind === "unknown") {
    return {
      percentLine: "Weekly usage: unknown",
      resetLine: "Reset: unknown",
      nearEmpty: false,
      unknown: true,
    };
  }
  const spentPercent = deriveSpentPercent(display.percentUsed);
  return {
    percentLine: `Weekly usage: ${spentPercent}%`,
    resetLine: formatResetTimeLine(usage?.nextResetMs ?? null, nowMs),
    nearEmpty: display.nearEmpty,
    unknown: false,
  };
}

function distributeCoinsAcrossStacks(visibleCoins: number): number[] {
  let remaining = Math.max(0, Math.min(USAGE_VAULT_TOTAL_COINS, Math.floor(visibleCoins)));
  return VAULT_COIN_STACKS.map(() => {
    const count = Math.min(USAGE_VAULT_COINS_PER_STACK, remaining);
    remaining -= count;
    return count;
  });
}

function drawGoldCoinStack(
  g: Graphics,
  u: number,
  v: number,
  count: number,
  ctx: IsoContext,
): void {
  if (count <= 0) {
    return;
  }
  const rx = 7.2 * ctx.scale;
  const ry = 3.7 * ctx.scale;
  const coinStepZ = 3.0;
  const baseZ = 9.0;

  for (let i = 0; i < count; i += 1) {
    const z = baseZ + i * coinStepZ;
    const sidePt = isoPoint(u, v, z, ctx);
    const topPt = isoPoint(u, v, z + 1.8, ctx);
    const isTopCoin = i === count - 1;

    g.ellipse(sidePt.x, sidePt.y, rx, ry)
      .fill(VAULT_COIN_SIDE_COLOR)
      .stroke(PROP_OUTLINE)
      .ellipse(topPt.x, topPt.y, rx, ry)
      .fill(USAGE_VAULT_GOLD_COLOR)
      .stroke(PROP_OUTLINE);

    if (isTopCoin) {
      g.ellipse(topPt.x - rx * 0.14, topPt.y - ry * 0.14, rx * 0.48, ry * 0.44).fill({
        color: VAULT_COIN_HIGHLIGHT_COLOR,
        alpha: 0.72,
      });
    }
  }
}

function drawIsoSouthDisc(
  g: Graphics,
  uCenter: number,
  vFace: number,
  zCenter: number,
  ru: number,
  rz: number,
  fill: number,
  ctx: IsoContext,
): void {
  const segments = 16;
  const pts: number[] = [];
  for (let i = 0; i < segments; i += 1) {
    const angle = (i / segments) * Math.PI * 2;
    const pt = isoPoint(
      uCenter + Math.cos(angle) * ru,
      vFace,
      zCenter + Math.sin(angle) * rz,
      ctx,
    );
    pts.push(pt.x, pt.y);
  }
  g.poly(pts).fill(fill).stroke(PROP_OUTLINE);
}

function drawVaultDoorFace(g: Graphics, ctx: IsoContext): void {
  const vFace = 3.37;
  const doorU = 0.245;
  const doorZ = 31;

  // Heavy steel barrel hinges along the west edge of the bank vault door.
  for (const [z0, z1] of [
    [17, 23],
    [38, 44],
  ] as const) {
    drawQuad(
      g,
      isoPoint(-0.36, vFace, z1, ctx),
      isoPoint(-0.24, vFace, z1, ctx),
      isoPoint(-0.24, vFace, z0, ctx),
      isoPoint(-0.36, vFace, z0, ctx),
      0xcbd5e1,
      true,
    );
  }

  // Three thick steel locking bolts along the latch edge of the door.
  for (const bz of [21, 31, 41]) {
    drawQuad(
      g,
      isoPoint(0.7, vFace, bz + 1.8, ctx),
      isoPoint(0.84, vFace, bz + 1.8, ctx),
      isoPoint(0.84, vFace, bz - 1.8, ctx),
      isoPoint(0.7, vFace, bz - 1.8, ctx),
      0xe2e8f0,
      true,
    );
  }

  // Heavy circular beveled steel bank-vault door & recessed inner door plate.
  drawIsoSouthDisc(g, doorU, vFace, doorZ, 0.43, 15, 0xcbd5e1, ctx);
  drawIsoSouthDisc(g, doorU, vFace, doorZ, 0.33, 11.5, 0x64748b, ctx);

  // Combination dial face with crisp radial tick marks.
  drawIsoSouthDisc(g, doorU, vFace, doorZ, 0.2, 7.0, 0x1e293b, ctx);
  const tickStroke = { color: 0xcbd5e1, width: Math.max(1, 1.1 * ctx.scale) };
  for (let i = 0; i < 8; i += 1) {
    const angle = (i / 8) * Math.PI * 2;
    const inner = isoPoint(
      doorU + Math.cos(angle) * 0.12,
      vFace,
      doorZ + Math.sin(angle) * 4.2,
      ctx,
    );
    const outer = isoPoint(
      doorU + Math.cos(angle) * 0.18,
      vFace,
      doorZ + Math.sin(angle) * 6.3,
      ctx,
    );
    g.moveTo(inner.x, inner.y).lineTo(outer.x, outer.y).stroke(tickStroke);
  }

  // Four-spoke chrome vault wheel & central spindle hub.
  const spokeStroke = { color: 0xe2e8f0, width: Math.max(1.4, 2.2 * ctx.scale) };
  const hub = isoPoint(doorU, vFace, doorZ, ctx);
  for (let i = 0; i < 4; i += 1) {
    const angle = (i / 4) * Math.PI * 2 + Math.PI / 4;
    const tip = isoPoint(
      doorU + Math.cos(angle) * 0.25,
      vFace,
      doorZ + Math.sin(angle) * 8.6,
      ctx,
    );
    g.moveTo(hub.x, hub.y).lineTo(tip.x, tip.y).stroke(spokeStroke);
  }
  drawIsoSouthDisc(g, doorU, vFace, doorZ, 0.08, 2.8, 0xcbd5e1, ctx);
}

function drawVaultBulkheadFace(g: Graphics, ctx: IsoContext): void {
  const uFace = 3.37;
  // Recessed riveted armored steel bulkhead plate on the front-right wing.
  drawQuad(
    g,
    isoPoint(uFace, -0.24, 49, ctx),
    isoPoint(uFace, 0.72, 49, ctx),
    isoPoint(uFace, 0.72, 13, ctx),
    isoPoint(uFace, -0.24, 13, ctx),
    0x334155,
    true,
  );
  // Horizontal reinforcement steel bands.
  for (const zBand of [22, 31, 40]) {
    const a = isoPoint(uFace, -0.22, zBand, ctx);
    const b = isoPoint(uFace, 0.7, zBand, ctx);
    g.moveTo(a.x, a.y)
      .lineTo(b.x, b.y)
      .stroke({ color: 0x94a3b8, width: Math.max(1.2, 2 * ctx.scale) });
  }
  // Corner steel rivets.
  for (const rv of [-0.14, 0.62]) {
    for (const rz of [16, 46]) {
      const pt = isoPoint(uFace, rv, rz, ctx);
      g.circle(pt.x, pt.y, Math.max(1, 1.5 * ctx.scale)).fill(0xcbd5e1).stroke(PROP_OUTLINE);
    }
  }
}

function drawVaultStatusEmblem(
  g: Graphics,
  center: ScreenPoint,
  bgColor: number,
  glyph: "warning" | "unknown",
  scale: number,
): void {
  const badgeRadius = 9.5 * scale;
  g.circle(center.x, center.y, badgeRadius).fill(bgColor).stroke(PROP_OUTLINE);

  const strokeWidth = Math.max(1.4, 2.2 * scale);
  if (glyph === "warning") {
    g.moveTo(center.x, center.y - 4.8 * scale)
      .lineTo(center.x, center.y + 1.2 * scale)
      .stroke({ color: 0xfef2f2, width: strokeWidth })
      .circle(center.x, center.y + 4.4 * scale, 1.45 * scale)
      .fill(0xfef2f2);
    return;
  }

  // Question-mark curve + dot for unknown usage state.
  g.moveTo(center.x - 2.6 * scale, center.y - 2.8 * scale)
    .lineTo(center.x - 0.9 * scale, center.y - 4.8 * scale)
    .lineTo(center.x + 1.8 * scale, center.y - 4.8 * scale)
    .lineTo(center.x + 2.8 * scale, center.y - 2.7 * scale)
    .lineTo(center.x + 0.1 * scale, center.y - 0.3 * scale)
    .lineTo(center.x + 0.1 * scale, center.y + 1.5 * scale)
    .stroke({ color: 0xf1f5f9, width: strokeWidth })
    .circle(center.x + 0.1 * scale, center.y + 4.5 * scale, 1.4 * scale)
    .fill(0xf1f5f9);
}

function drawUsageVault(
  g: Graphics,
  ctx: IsoContext,
  state: UsageVaultDisplayState,
): void {
  const center = isoPoint(1.5, 1.5, 0, ctx);

  // Soft ground shadow under the full 4x4 bank vault footprint (local center 1.5, 1.5).
  g.ellipse(center.x, center.y + 4 * ctx.scale, 116 * ctx.scale, 58 * ctx.scale).fill({
    color: AVATAR_SHADOW_COLOR,
    alpha: 0.28,
  });

  // Heavy armored steel foundation plinth filling the 4x4 footprint.
  drawIsoBox(g, { x0: -0.42, x1: 3.42, y0: -0.42, y1: 3.42, z0: 0, z1: 8 }, VAULT_STEEL_BASE, ctx);

  // Thick armored steel North and West bank-vault walls with brushed-steel cornice caps.
  drawIsoBox(g, { x0: -0.36, x1: 3.36, y0: -0.36, y1: 0.08, z0: 8, z1: 54 }, VAULT_STEEL_WALL, ctx);
  drawIsoBox(g, { x0: -0.36, x1: 0.08, y0: 0.08, y1: 3.36, z0: 8, z1: 54 }, VAULT_STEEL_WALL, ctx);
  drawIsoBox(g, { x0: -0.4, x1: 3.4, y0: -0.4, y1: 0.12, z0: 54, z1: 58 }, VAULT_STEEL_CAP, ctx);
  drawIsoBox(g, { x0: -0.4, x1: 0.12, y0: 0.12, y1: 3.4, z0: 54, z1: 58 }, VAULT_STEEL_CAP, ctx);

  // Interior dark armored steel wall paneling + vertical steel rib stripes.
  drawQuad(
    g,
    isoPoint(0.14, 0.085, 50, ctx),
    isoPoint(3.04, 0.085, 50, ctx),
    isoPoint(3.04, 0.085, 9, ctx),
    isoPoint(0.14, 0.085, 9, ctx),
    0x273449,
    true,
  );
  drawQuad(
    g,
    isoPoint(0.085, 0.14, 50, ctx),
    isoPoint(0.085, 3.04, 50, ctx),
    isoPoint(0.085, 3.04, 9, ctx),
    isoPoint(0.085, 0.14, 9, ctx),
    0x1e293b,
    true,
  );
  for (const rib of [0.85, 1.6, 2.35]) {
    const nTop = isoPoint(rib, 0.09, 50, ctx);
    const nBot = isoPoint(rib, 0.09, 9, ctx);
    const wTop = isoPoint(0.09, rib, 50, ctx);
    const wBot = isoPoint(0.09, rib, 9, ctx);
    g.moveTo(nTop.x, nTop.y)
      .lineTo(nBot.x, nBot.y)
      .moveTo(wTop.x, wTop.y)
      .lineTo(wBot.x, wBot.y)
      .stroke({ color: 0x475569, width: Math.max(1, 1.4 * ctx.scale) });
  }

  // Recessed dark armored vault chamber floor.
  drawQuad(
    g,
    isoPoint(0.08, 0.08, 8.4, ctx),
    isoPoint(3.16, 0.08, 8.4, ctx),
    isoPoint(3.16, 3.16, 8.4, ctx),
    isoPoint(0.08, 3.16, 8.4, ctx),
    state.kind === "unknown" ? 0x334155 : 0x1e293b,
    true,
  );

  if (state.kind === "unknown") {
    // Heavy sealed steel blast shutter + neutral '?' emblem (no gold coins, no warning).
    drawIsoBox(
      g,
      { x0: 0.28, x1: 2.88, y0: 0.28, y1: 2.88, z0: 8.4, z1: 15 },
      VAULT_STEEL_BASE,
      ctx,
    );
    const badgePos = isoPoint(1.5, 1.5, 34, ctx);
    drawVaultStatusEmblem(g, badgePos, USAGE_VAULT_UNKNOWN_COLOR, "unknown", ctx.scale);
  } else {
    // Ten subtle circular bay pads on the vault floor so spent stacks read clearly as empty slots.
    for (const stack of VAULT_COIN_STACKS) {
      const padPt = isoPoint(stack.u, stack.v, 8.6, ctx);
      g.ellipse(padPt.x, padPt.y, 7.6 * ctx.scale, 3.9 * ctx.scale)
        .fill(0x0f172a)
        .stroke({ color: 0x334155, width: Math.max(1, 1.1 * ctx.scale) });
    }

    const stackCounts = distributeCoinsAcrossStacks(state.visibleCoins);
    let sparkleTarget: { readonly u: number; readonly v: number; readonly count: number } | null =
      null;
    for (let i = 0; i < VAULT_COIN_STACKS.length; i += 1) {
      const stack = VAULT_COIN_STACKS[i];
      const count = stackCounts[i] ?? 0;
      if (stack !== undefined && count > 0) {
        drawGoldCoinStack(g, stack.u, stack.v, count, ctx);
        sparkleTarget = { u: stack.u, v: stack.v, count };
      }
    }

    // Crisp glint accent above the active coin stack when the vault is at least half full.
    if (state.fillRatio >= 0.5 && sparkleTarget !== null) {
      const sparkle = isoPoint(
        sparkleTarget.u,
        sparkleTarget.v,
        13.5 + sparkleTarget.count * 3.0,
        ctx,
      );
      const arm = 3.4 * ctx.scale;
      g.moveTo(sparkle.x - arm, sparkle.y)
        .lineTo(sparkle.x + arm, sparkle.y)
        .moveTo(sparkle.x, sparkle.y - arm)
        .lineTo(sparkle.x, sparkle.y + arm)
        .stroke({ color: VAULT_COIN_HIGHLIGHT_COLOR, width: Math.max(1, 1.4 * ctx.scale) });
    }
  }

  // Front armored steel wings flanking the panoramic display opening:
  // South-West heavy vault door wing (with circular door, dial, wheel, bolts & hinges).
  drawIsoBox(g, { x0: -0.36, x1: 0.85, y0: 3.04, y1: 3.36, z0: 8, z1: 54 }, VAULT_STEEL_WALL, ctx);
  drawIsoBox(g, { x0: -0.4, x1: 0.88, y0: 3.0, y1: 3.4, z0: 54, z1: 58 }, VAULT_STEEL_CAP, ctx);
  drawVaultDoorFace(g, ctx);

  // East-North matching riveted armored steel bulkhead wing.
  drawIsoBox(g, { x0: 3.04, x1: 3.36, y0: -0.36, y1: 0.85, z0: 8, z1: 54 }, VAULT_STEEL_WALL, ctx);
  drawIsoBox(g, { x0: 3.0, x1: 3.4, y0: -0.4, y1: 0.88, z0: 54, z1: 58 }, VAULT_STEEL_CAP, ctx);
  drawVaultBulkheadFace(g, ctx);

  // Low armored steel display-window sill & SE corner post wrapping the open front.
  drawIsoBox(g, { x0: 0.85, x1: 3.36, y0: 3.08, y1: 3.36, z0: 8, z1: 14.5 }, VAULT_STEEL_WALL, ctx);
  drawIsoBox(g, { x0: 3.08, x1: 3.36, y0: 0.85, y1: 3.08, z0: 8, z1: 14.5 }, VAULT_STEEL_WALL, ctx);
  drawIsoBox(g, { x0: 3.04, x1: 3.38, y0: 3.04, y1: 3.38, z0: 8, z1: 18 }, VAULT_STEEL_CAP, ctx);

  // Subtle armored display-glass glint streaks along the low window corners.
  const glassStroke = { color: 0xe0f2fe, width: Math.max(1, 1.3 * ctx.scale), alpha: 0.3 };
  const g1 = isoPoint(1.1, 3.36, 15, ctx);
  const g2 = isoPoint(1.42, 3.36, 21, ctx);
  const g3 = isoPoint(3.36, 1.1, 15, ctx);
  const g4 = isoPoint(3.36, 1.42, 21, ctx);
  g.moveTo(g1.x, g1.y)
    .lineTo(g2.x, g2.y)
    .moveTo(g3.x, g3.y)
    .lineTo(g4.x, g4.y)
    .stroke(glassStroke);

  if (state.kind === "known" && state.nearEmpty) {
    // Near-empty warning highlight along the display window sill and crisp '!' beacon above.
    const swRim = isoPoint(0.88, 3.36, 15.2, ctx);
    const seRim = isoPoint(3.36, 3.36, 15.2, ctx);
    const neRim = isoPoint(3.36, 0.88, 15.2, ctx);
    g.moveTo(swRim.x, swRim.y)
      .lineTo(seRim.x, seRim.y)
      .lineTo(neRim.x, neRim.y)
      .stroke({ color: USAGE_VAULT_WARNING_COLOR, width: Math.max(2, 2.8 * ctx.scale) });

    const warningPos = isoPoint(1.5, 1.5, 56, ctx);
    drawVaultStatusEmblem(g, warningPos, USAGE_VAULT_WARNING_COLOR, "warning", ctx.scale);
  }
}

/** Clears and redraws the usage vault prop for the given display state. */
export function drawUsageVaultProp(
  graphics: Graphics,
  projection: GridProjection,
  state: UsageVaultDisplayState,
): void {
  graphics.clear();
  drawUsageVault(graphics, makeIsoContext(projection), state);
}

export interface FurnitureDrawOptions {
  readonly packagePileLevel?: PackagePileLevel;
  readonly usageVaultState?: UsageVaultDisplayState;
}

type MirroredBaseAxis = "south" | "east" | "west";

type PropFacingCoverageEntry =
  | { readonly mode: "per-facing" }
  | {
      readonly mode: "mirrored";
      readonly variant: "front-and-back";
      readonly baseFacing: MirroredBaseAxis;
    }
  | { readonly mode: "mirrored"; readonly variant: "flip-only" }
  | { readonly mode: "symmetric" };

/**
 * Facing-draw coverage table for every `ITEM_CATALOG` kind:
 * - `"per-facing"`: dedicated 4-facing drawer (`chair`, `waiting-chair`, `reading-chair`, `bench-seat`).
 * - `"mirrored"`: 2:1 iso horizontal mirror swaps map axes (S↔E, N↔W), paired with either a dedicated
 *   procedural back/opposite view (`"front-and-back"`) or horizontal flip only (`"flip-only"`).
 * - `"symmetric"`: rotation-invariant props (`tree`, `lamp-post`, `plant`, `fountain`, `flower-bed`,
 *   `clock-tower`).
 */
export const PROP_FACING_COVERAGE: Readonly<Record<FurnitureKind, PropFacingCoverageEntry>> = {
  "bench-seat": { mode: "per-facing" },
  chair: { mode: "per-facing" },
  "reading-chair": { mode: "per-facing" },
  "waiting-chair": { mode: "per-facing" },

  "clock-tower": { mode: "symmetric" },
  "flower-bed": { mode: "symmetric" },
  fountain: { mode: "symmetric" },
  "lamp-post": { mode: "symmetric" },
  plant: { mode: "symmetric" },
  tree: { mode: "symmetric" },

  bed: { mode: "mirrored", variant: "front-and-back", baseFacing: "south" },
  bookshelf: { mode: "mirrored", variant: "front-and-back", baseFacing: "south" },
  "cafe-counter": { mode: "mirrored", variant: "front-and-back", baseFacing: "south" },
  counter: { mode: "mirrored", variant: "front-and-back", baseFacing: "east" },
  desk: { mode: "mirrored", variant: "front-and-back", baseFacing: "west" },
  "food-counter": { mode: "mirrored", variant: "front-and-back", baseFacing: "south" },
  fridge: { mode: "mirrored", variant: "front-and-back", baseFacing: "east" },
  "mail-cubbies": { mode: "mirrored", variant: "front-and-back", baseFacing: "south" },
  nightstand: { mode: "mirrored", variant: "front-and-back", baseFacing: "south" },
  "snack-counter": { mode: "mirrored", variant: "front-and-back", baseFacing: "south" },
  sofa: { mode: "mirrored", variant: "front-and-back", baseFacing: "south" },
  "sorting-counter": { mode: "mirrored", variant: "front-and-back", baseFacing: "west" },
  "stamp-desk": { mode: "mirrored", variant: "front-and-back", baseFacing: "west" },
  stove: { mode: "mirrored", variant: "front-and-back", baseFacing: "east" },
  treadmill: { mode: "mirrored", variant: "front-and-back", baseFacing: "west" },
  "waiting-sofa": { mode: "mirrored", variant: "front-and-back", baseFacing: "south" },
  "water-cooler": { mode: "mirrored", variant: "front-and-back", baseFacing: "south" },
  "weight-bench": { mode: "mirrored", variant: "front-and-back", baseFacing: "west" },
  "weight-rack": { mode: "mirrored", variant: "front-and-back", baseFacing: "south" },
  whiteboard: { mode: "mirrored", variant: "front-and-back", baseFacing: "south" },

  "cafe-table": { mode: "mirrored", variant: "flip-only" },
  "meeting-table": { mode: "mirrored", variant: "flip-only" },
  "package-pile": { mode: "mirrored", variant: "flip-only" },
  "reading-table": { mode: "mirrored", variant: "flip-only" },
  "review-table": { mode: "mirrored", variant: "flip-only" },
  "small-table": { mode: "mirrored", variant: "flip-only" },
  "usage-vault": { mode: "mirrored", variant: "flip-only" },
};

function drawMirroredProp(
  g: Graphics,
  kind: FurnitureKind,
  facing: CardinalDirection,
  projection: GridProjection,
  drawBase: (g: Graphics, ctx: IsoContext) => void,
  drawOpposite?: (g: Graphics, ctx: IsoContext) => void,
): void {
  const entry = PROP_FACING_COVERAGE[kind];
  if (entry.mode !== "mirrored") {
    throw new Error(`Expected mirrored facing strategy for ${kind}`);
  }
  if (entry.variant === "flip-only") {
    const mirrored = facing === "east" || facing === "west";
    drawBase(g, makeIsoContext(projection, mirrored));
    return;
  }
  if (drawOpposite === undefined) {
    throw new Error(`Missing opposite-facing drawer for ${kind}`);
  }
  const { baseFacing } = entry;
  const mirrored =
    baseFacing === "south"
      ? facing === "east" || facing === "west"
      : baseFacing === "east"
        ? facing === "south" || facing === "north"
        : facing === "north" || facing === "south";
  const useOpposite =
    baseFacing === "south"
      ? facing === "north" || facing === "west"
      : baseFacing === "east"
        ? facing === "west" || facing === "north"
        : facing === "east" || facing === "south";
  const ctx = makeIsoContext(projection, mirrored);
  if (useOpposite) {
    drawOpposite(g, ctx);
  } else {
    drawBase(g, ctx);
  }
}

/** Draws a procedural isometric shape for any `FurnitureItem` in local coordinates around its origin tile. */
export function drawFurnitureProp(
  graphics: Graphics,
  item: FurnitureItem,
  projection: GridProjection,
  options?: FurnitureDrawOptions,
): void {
  const ctx = makeIsoContext(projection);
  switch (item.kind) {
    case "desk":
      drawMirroredProp(graphics, item.kind, item.facing, projection, drawDesk, drawDeskEast);
      return;
    case "meeting-table":
      drawMirroredProp(graphics, item.kind, item.facing, projection, drawMeetingTable);
      return;
    case "whiteboard":
      drawMirroredProp(
        graphics,
        item.kind,
        item.facing,
        projection,
        drawWhiteboard,
        drawWhiteboardNorth,
      );
      return;
    case "plant":
      drawPlant(graphics, ctx);
      return;
    case "water-cooler":
      drawMirroredProp(
        graphics,
        item.kind,
        item.facing,
        projection,
        drawWaterCooler,
        drawWaterCoolerNorth,
      );
      return;
    case "fountain":
      drawFountain(graphics, ctx);
      return;
    case "bench-seat":
      drawParkBench(graphics, item.facing, ctx);
      return;
    case "tree":
      drawTree(graphics, item, ctx);
      return;
    case "lamp-post":
      drawLampPost(graphics, ctx);
      return;
    case "flower-bed":
      drawFlowerBed(graphics, ctx);
      return;
    case "fridge":
      drawMirroredProp(graphics, item.kind, item.facing, projection, drawFridge, drawFridgeWest);
      return;
    case "stove":
      drawMirroredProp(graphics, item.kind, item.facing, projection, drawStove, drawStoveWest);
      return;
    case "counter":
      drawMirroredProp(graphics, item.kind, item.facing, projection, drawCounter, drawCounterWest);
      return;
    case "bed":
      drawMirroredProp(
        graphics,
        item.kind,
        item.facing,
        projection,
        (g, c) => drawBed(g, item, c),
        (g, c) => drawBedNorth(g, item, c),
      );
      return;
    case "nightstand":
      drawMirroredProp(
        graphics,
        item.kind,
        item.facing,
        projection,
        drawNightstand,
        drawNightstandNorth,
      );
      return;
    case "sofa":
      drawMirroredProp(
        graphics,
        item.kind,
        item.facing,
        projection,
        (g, c) => drawSofa(g, item, c),
        (g, c) => drawSofaNorth(g, item, c),
      );
      return;
    case "small-table":
      drawMirroredProp(graphics, item.kind, item.facing, projection, drawSmallTable);
      return;
    case "mail-cubbies":
      drawMirroredProp(
        graphics,
        item.kind,
        item.facing,
        projection,
        drawMailCubbies,
        drawMailCubbiesNorth,
      );
      return;
    case "sorting-counter":
      drawMirroredProp(
        graphics,
        item.kind,
        item.facing,
        projection,
        drawSortingCounter,
        drawSortingCounterEast,
      );
      return;
    case "package-pile":
      drawMirroredProp(graphics, item.kind, item.facing, projection, (g, c) =>
        drawPackagePile(g, c, options?.packagePileLevel ?? 3),
      );
      return;
    case "cafe-counter":
      drawMirroredProp(
        graphics,
        item.kind,
        item.facing,
        projection,
        drawCafeCounter,
        drawCafeCounterNorth,
      );
      return;
    case "snack-counter":
      drawMirroredProp(
        graphics,
        item.kind,
        item.facing,
        projection,
        drawSnackCounter,
        drawSnackCounterNorth,
      );
      return;
    case "food-counter":
      drawMirroredProp(
        graphics,
        item.kind,
        item.facing,
        projection,
        drawFoodCounter,
        drawFoodCounterNorth,
      );
      return;
    case "cafe-table":
      drawMirroredProp(graphics, item.kind, item.facing, projection, drawCafeTable);
      return;
    case "review-table":
      drawMirroredProp(graphics, item.kind, item.facing, projection, drawReviewTable);
      return;
    case "stamp-desk":
      drawMirroredProp(
        graphics,
        item.kind,
        item.facing,
        projection,
        drawStampDesk,
        drawStampDeskEast,
      );
      return;
    case "bookshelf":
      drawMirroredProp(
        graphics,
        item.kind,
        item.facing,
        projection,
        drawBookshelf,
        drawBookshelfNorth,
      );
      return;
    case "reading-table":
      drawMirroredProp(graphics, item.kind, item.facing, projection, drawReadingTable);
      return;
    case "reading-chair":
      drawReadingChair(graphics, item.facing, ctx);
      return;
    case "clock-tower":
      drawClockTower(graphics, ctx);
      return;
    case "weight-rack":
      drawMirroredProp(
        graphics,
        item.kind,
        item.facing,
        projection,
        drawWeightRack,
        drawWeightRackNorth,
      );
      return;
    case "treadmill":
      drawMirroredProp(
        graphics,
        item.kind,
        item.facing,
        projection,
        drawTreadmill,
        drawTreadmillEast,
      );
      return;
    case "weight-bench":
      drawMirroredProp(
        graphics,
        item.kind,
        item.facing,
        projection,
        drawWeightBench,
        drawWeightBenchEast,
      );
      return;
    case "chair":
      drawExecutiveChair(graphics, item.facing, ctx);
      return;
    case "waiting-chair":
      drawWaitingChair(graphics, item.facing, ctx);
      return;
    case "waiting-sofa":
      drawMirroredProp(
        graphics,
        item.kind,
        item.facing,
        projection,
        drawWaitingSofa,
        drawWaitingSofaNorth,
      );
      return;
    case "usage-vault":
      drawMirroredProp(graphics, item.kind, item.facing, projection, (g, c) =>
        drawUsageVault(g, c, options?.usageVaultState ?? { kind: "unknown" }),
      );
      return;
    default: {
      const unreachable: never = item.kind;
      throw new Error(`Unhandled furniture kind: ${String(unreachable)}`);
    }
  }
}

/** Draws a chair under a desk/meeting/waiting chair seat or a bench under a park bench seat. */
export function drawSeatProp(
  graphics: Graphics,
  slot: Extract<
    TownSlot,
    { readonly kind: "desk-seat" | "meeting-seat" | "bench-seat" | "ceo-chair-seat" }
  >,
  projection: GridProjection,
): void {
  const ctx = makeIsoContext(projection);
  switch (slot.kind) {
    case "desk-seat":
    case "meeting-seat":
      drawOfficeChair(graphics, slot.facing, ctx);
      return;
    case "ceo-chair-seat":
      drawWaitingChair(graphics, slot.facing, ctx);
      return;
    case "bench-seat":
      drawParkBench(graphics, slot.facing, ctx);
      return;
    default: {
      const unreachable: never = slot;
      throw new Error(`Unhandled seat slot kind: ${String(unreachable)}`);
    }
  }
}
