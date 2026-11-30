import { crc32, deflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

interface Point2D {
  readonly x: number;
  readonly y: number;
}

function hexToRgb(hex: number): Rgb {
  return {
    r: (hex >> 16) & 0xff,
    g: (hex >> 8) & 0xff,
    b: hex & 0xff,
  };
}

/**
 * Palette values mirrored directly from the live town renderer:
 * `WORLD_BACKGROUND`, `ZONE_COLORS`, `AVATAR_*` in `src/world/theme.ts`,
 * `WALL_PALETTES.house` / `GRASS_SHADES` / `house-wood` in `src/world/environmentDraw.ts`,
 * and `WOOD_OAK` / `BED_BLANKET_PALETTE` in `src/world/propDraw.ts`.
 */
const COLOR_PLATE_BG = hexToRgb(0x1d2330);
const COLOR_PLATE_RIM = hexToRgb(0x313c52);
const COLOR_SHADOW = hexToRgb(0x090d16);
const COLOR_OUTLINE = hexToRgb(0x0f172a);

const GRASS_TILE_SHADES: readonly [Rgb, Rgb, Rgb, Rgb] = [
  hexToRgb(0x4a7d4e),
  hexToRgb(0x4f8453),
  hexToRgb(0x457649),
  hexToRgb(0x548a58),
];
const COLOR_GRASS_EDGE = hexToRgb(0x3b663f);
const COLOR_GRASS_BLADE = hexToRgb(0x67a36b);
const COLOR_SLAB_EAST = hexToRgb(0x5c4033);
const COLOR_SLAB_SOUTH = hexToRgb(0x573b27);

const COLOR_HOUSE_FLOOR = hexToRgb(0xa8825a);
const COLOR_HOUSE_FLOOR_SEAM = hexToRgb(0x7a5c3c);
const COLOR_WALL_NORTH = hexToRgb(0xe4d6be);
const COLOR_WALL_WEST = hexToRgb(0xcab89c);
const COLOR_WALL_TOP_CAP = hexToRgb(0x6b4f3d);
const COLOR_WALL_CUT_END = hexToRgb(0x8c6d56);
const COLOR_WALL_BASEBOARD = hexToRgb(0x7c5a43);
const COLOR_WINDOW_GLASS = hexToRgb(0x93c5fd);
const COLOR_WINDOW_FRAME = hexToRgb(0x5c4033);

const COLOR_OAK_TOP = hexToRgb(0xc89d6c);
const COLOR_OAK_EAST = hexToRgb(0xa67c4e);
const COLOR_OAK_SOUTH = hexToRgb(0x89623b);
const COLOR_BLANKET_TOP = hexToRgb(0x4f7cac);
const COLOR_BLANKET_EAST = hexToRgb(0x3d648e);
const COLOR_BLANKET_SOUTH = hexToRgb(0x2f4f73);
const COLOR_PILLOW = hexToRgb(0xf8fafc);

const COLOR_AVATAR_SKIN = hexToRgb(0xf2ccb0);
const COLOR_AVATAR_HAIR = hexToRgb(0x6b4226);
const COLOR_AVATAR_CLOTHING = hexToRgb(0x14b8a6);
const COLOR_AVATAR_CLOTHING_SHADE = hexToRgb(0x0f8f81);
const COLOR_AVATAR_BOOT = hexToRgb(0x1e293b);

const SQUIRCLE_HALF_EXTENT = 0.43;
const SQUIRCLE_EXPONENT = 4.6;
const SQUIRCLE_RIM_INNER = 0.962;

function squircleNorm(nx: number, ny: number): number {
  const ux = Math.abs(nx - 0.5) / SQUIRCLE_HALF_EXTENT;
  const uy = Math.abs(ny - 0.5) / SQUIRCLE_HALF_EXTENT;
  return (ux ** SQUIRCLE_EXPONENT + uy ** SQUIRCLE_EXPONENT) ** (1 / SQUIRCLE_EXPONENT);
}

/** Computes pixel coverage in `[0, 1]` for the macOS squircle plate. */
function squircleCoverage(px: number, py: number, size: number): number {
  if (size <= 32) {
    const d = squircleNorm((px + 0.5) / size, (py + 0.5) / size);
    return d <= 1 ? 1 : 0;
  }

  const centerDist = squircleNorm((px + 0.5) / size, (py + 0.5) / size);
  const band = 2.2 / (size * SQUIRCLE_HALF_EXTENT);
  if (centerDist <= 1 - band) {
    return 1;
  }
  if (centerDist >= 1 + band) {
    return 0;
  }

  const samples = 4;
  let inside = 0;
  for (let sy = 0; sy < samples; sy += 1) {
    const ny = (py + (sy + 0.5) / samples) / size;
    for (let sx = 0; sx < samples; sx += 1) {
      const nx = (px + (sx + 0.5) / samples) / size;
      if (squircleNorm(nx, ny) <= 1) {
        inside += 1;
      }
    }
  }
  return inside / (samples * samples);
}

class RgbaCanvas {
  readonly size: number;
  readonly pixels: Uint8Array;

  constructor(size: number) {
    this.size = size;
    this.pixels = new Uint8Array(size * size * 4);
  }

  blendPixel(x: number, y: number, color: Rgb, alpha = 1): void {
    if (x < 0 || y < 0 || x >= this.size || y >= this.size || alpha <= 0) {
      return;
    }
    const idx = (y * this.size + x) * 4;
    if (alpha >= 1) {
      this.pixels[idx] = color.r;
      this.pixels[idx + 1] = color.g;
      this.pixels[idx + 2] = color.b;
      this.pixels[idx + 3] = 255;
      return;
    }

    const dstA = (this.pixels[idx + 3] ?? 0) / 255;
    const outA = alpha + dstA * (1 - alpha);
    if (outA <= 0) {
      return;
    }
    const dstR = this.pixels[idx] ?? 0;
    const dstG = this.pixels[idx + 1] ?? 0;
    const dstB = this.pixels[idx + 2] ?? 0;
    this.pixels[idx] = Math.round((color.r * alpha + dstR * dstA * (1 - alpha)) / outA);
    this.pixels[idx + 1] = Math.round((color.g * alpha + dstG * dstA * (1 - alpha)) / outA);
    this.pixels[idx + 2] = Math.round((color.b * alpha + dstB * dstA * (1 - alpha)) / outA);
    this.pixels[idx + 3] = Math.round(outA * 255);
  }

  fillPolygon(points: readonly Point2D[], color: Rgb, alpha = 1): void {
    if (points.length < 3) {
      return;
    }
    let minY = Infinity;
    let maxY = -Infinity;
    for (const pt of points) {
      if (pt.y < minY) minY = pt.y;
      if (pt.y > maxY) maxY = pt.y;
    }
    const yStart = Math.max(0, Math.floor(minY));
    const yEnd = Math.min(this.size - 1, Math.ceil(maxY));
    const xs: number[] = [];

    for (let y = yStart; y <= yEnd; y += 1) {
      const scanY = y + 0.5;
      xs.length = 0;
      for (let i = 0; i < points.length; i += 1) {
        const a = points[i];
        const b = points[(i + 1) % points.length];
        if (a === undefined || b === undefined) {
          continue;
        }
        if ((a.y <= scanY && b.y > scanY) || (b.y <= scanY && a.y > scanY)) {
          const t = (scanY - a.y) / (b.y - a.y);
          xs.push(a.x + t * (b.x - a.x));
        }
      }
      xs.sort((lhs, rhs) => lhs - rhs);
      for (let i = 0; i + 1 < xs.length; i += 2) {
        const x0 = xs[i];
        const x1 = xs[i + 1];
        if (x0 === undefined || x1 === undefined) {
          continue;
        }
        const pxStart = Math.max(0, Math.floor(x0));
        const pxEnd = Math.min(this.size - 1, Math.floor(x1));
        for (let x = pxStart; x <= pxEnd; x += 1) {
          if (x + 0.5 >= x0 && x + 0.5 <= x1) {
            this.blendPixel(x, y, color, alpha);
          }
        }
      }
    }
  }

  strokeLine(a: Point2D, b: Point2D, width: number, color: Rgb, alpha = 1): void {
    const halfW = Math.max(0.5, width / 2);
    const minX = Math.max(0, Math.floor(Math.min(a.x, b.x) - halfW - 1));
    const maxX = Math.min(this.size - 1, Math.ceil(Math.max(a.x, b.x) + halfW + 1));
    const minY = Math.max(0, Math.floor(Math.min(a.y, b.y) - halfW - 1));
    const maxY = Math.min(this.size - 1, Math.ceil(Math.max(a.y, b.y) + halfW + 1));

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    const thresholdSq = halfW * halfW;

    for (let y = minY; y <= maxY; y += 1) {
      const py = y + 0.5;
      for (let x = minX; x <= maxX; x += 1) {
        const px = x + 0.5;
        let t = 0;
        if (lenSq > 0) {
          t = Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / lenSq));
        }
        const cx = a.x + t * dx;
        const cy = a.y + t * dy;
        const distSq = (px - cx) * (px - cx) + (py - cy) * (py - cy);
        if (distSq <= thresholdSq) {
          this.blendPixel(x, y, color, alpha);
        }
      }
    }
  }

  strokePolygon(points: readonly Point2D[], width: number, color: Rgb, alpha = 1): void {
    for (let i = 0; i < points.length; i += 1) {
      const a = points[i];
      const b = points[(i + 1) % points.length];
      if (a !== undefined && b !== undefined) {
        this.strokeLine(a, b, width, color, alpha);
      }
    }
  }

  fillEllipse(cx: number, cy: number, rx: number, ry: number, color: Rgb, alpha = 1): void {
    if (rx <= 0 || ry <= 0) {
      return;
    }
    const minX = Math.max(0, Math.floor(cx - rx - 1));
    const maxX = Math.min(this.size - 1, Math.ceil(cx + rx + 1));
    const minY = Math.max(0, Math.floor(cy - ry - 1));
    const maxY = Math.min(this.size - 1, Math.ceil(cy + ry + 1));
    for (let y = minY; y <= maxY; y += 1) {
      const dy = (y + 0.5 - cy) / ry;
      for (let x = minX; x <= maxX; x += 1) {
        const dx = (x + 0.5 - cx) / rx;
        if (dx * dx + dy * dy <= 1) {
          this.blendPixel(x, y, color, alpha);
        }
      }
    }
  }
}

interface IsoProjector {
  readonly project: (u: number, v: number, z?: number) => Point2D;
}

function createIsoProjector(size: number): IsoProjector {
  const originX = 0.5 * size;
  const originY = 0.405 * size;
  const halfW = 0.092 * size;
  const halfH = halfW / 2;
  const zScale = size;
  return {
    project: (u: number, v: number, z = 0): Point2D => ({
      x: originX + (u - v) * halfW,
      y: originY + (u + v) * halfH - z * zScale,
    }),
  };
}

function drawIsoBox(
  canvas: RgbaCanvas,
  iso: IsoProjector,
  bounds: {
    readonly u0: number;
    readonly u1: number;
    readonly v0: number;
    readonly v1: number;
    readonly z0: number;
    readonly z1: number;
  },
  colors: { readonly top: Rgb; readonly east: Rgb; readonly south: Rgb },
  outlineWidth: number,
): void {
  const { u0, u1, v0, v1, z0, z1 } = bounds;
  const nw = iso.project(u0, v0, z1);
  const ne = iso.project(u1, v0, z1);
  const se = iso.project(u1, v1, z1);
  const sw = iso.project(u0, v1, z1);
  const bNe = iso.project(u1, v0, z0);
  const bSe = iso.project(u1, v1, z0);
  const bSw = iso.project(u0, v1, z0);

  const southFace = [sw, se, bSe, bSw];
  const eastFace = [se, ne, bNe, bSe];
  const topFace = [nw, ne, se, sw];

  canvas.fillPolygon(southFace, colors.south);
  canvas.fillPolygon(eastFace, colors.east);
  canvas.fillPolygon(topFace, colors.top);

  if (outlineWidth > 0) {
    canvas.strokePolygon(southFace, outlineWidth, COLOR_OUTLINE);
    canvas.strokePolygon(eastFace, outlineWidth, COLOR_OUTLINE);
    canvas.strokePolygon(topFace, outlineWidth, COLOR_OUTLINE);
  }
}

/** 11x15 crisp pixel-art standing avatar facing south-east. */
const TINY_AVATAR_PIXELS: readonly string[] = [
  "...ooooo...",
  "..ohhhhho..",
  ".ohhhhhhho.",
  ".ohsssssho.",
  ".osessseso.",
  "..ossssso..",
  "...ooooo...",
  "..ottttto..",
  ".osttttdso.",
  ".osttttdso.",
  "..otttddo..",
  "..ottttdo..",
  "...obobo...",
  "..obbobbo..",
  "..ooooooo..",
];

const TINY_AVATAR_COLORS: Readonly<Record<string, Rgb>> = {
  o: COLOR_OUTLINE,
  h: COLOR_AVATAR_HAIR,
  s: COLOR_AVATAR_SKIN,
  e: COLOR_OUTLINE,
  t: COLOR_AVATAR_CLOTHING,
  d: COLOR_AVATAR_CLOTHING_SHADE,
  b: COLOR_AVATAR_BOOT,
};

function drawTinyAvatar(canvas: RgbaCanvas, footPoint: Point2D, size: number): void {
  const rows = TINY_AVATAR_PIXELS.length;
  const cols = TINY_AVATAR_PIXELS[0]?.length ?? 0;
  const pixelScale = Math.max(1, Math.round((size * 0.19) / rows));
  const spriteW = cols * pixelScale;
  const spriteH = rows * pixelScale;
  const startX = Math.round(footPoint.x - spriteW / 2);
  const startY = Math.round(footPoint.y - spriteH + pixelScale);

  canvas.fillEllipse(
    footPoint.x,
    footPoint.y + pixelScale * 0.4,
    spriteW * 0.46,
    Math.max(1, pixelScale * 1.3),
    COLOR_SHADOW,
    0.45,
  );

  for (let row = 0; row < rows; row += 1) {
    const line = TINY_AVATAR_PIXELS[row] ?? "";
    for (let col = 0; col < cols; col += 1) {
      const ch = line[col];
      if (ch === undefined || ch === ".") {
        continue;
      }
      const color = TINY_AVATAR_COLORS[ch];
      if (color === undefined) {
        continue;
      }
      const baseX = startX + col * pixelScale;
      const baseY = startY + row * pixelScale;
      for (let dy = 0; dy < pixelScale; dy += 1) {
        for (let dx = 0; dx < pixelScale; dx += 1) {
          canvas.blendPixel(baseX + dx, baseY + dy, color);
        }
      }
    }
  }
}

function drawWallWindow(
  canvas: RgbaCanvas,
  iso: IsoProjector,
  edge: "north" | "west",
  spanStart: number,
  spanEnd: number,
  fixedCoord: number,
  wallH: number,
  frameWidth: number,
  drawMullions: boolean,
): void {
  const zBot = wallH * 0.32;
  const zTop = wallH * 0.78;
  const p0 =
    edge === "north" ? iso.project(spanStart, fixedCoord, zBot) : iso.project(fixedCoord, spanStart, zBot);
  const p1 =
    edge === "north" ? iso.project(spanEnd, fixedCoord, zBot) : iso.project(fixedCoord, spanEnd, zBot);
  const p2 =
    edge === "north" ? iso.project(spanEnd, fixedCoord, zTop) : iso.project(fixedCoord, spanEnd, zTop);
  const p3 =
    edge === "north" ? iso.project(spanStart, fixedCoord, zTop) : iso.project(fixedCoord, spanStart, zTop);

  const pane = [p0, p1, p2, p3];
  canvas.fillPolygon(pane, COLOR_WINDOW_GLASS);
  if (frameWidth > 0) {
    canvas.strokePolygon(pane, frameWidth, COLOR_WINDOW_FRAME);
  }

  if (drawMullions) {
    const midSpan = (spanStart + spanEnd) / 2;
    const midZ = (zBot + zTop) / 2;
    const vBot =
      edge === "north" ? iso.project(midSpan, fixedCoord, zBot) : iso.project(fixedCoord, midSpan, zBot);
    const vTop =
      edge === "north" ? iso.project(midSpan, fixedCoord, zTop) : iso.project(fixedCoord, midSpan, zTop);
    const h0 =
      edge === "north" ? iso.project(spanStart, fixedCoord, midZ) : iso.project(fixedCoord, spanStart, midZ);
    const h1 =
      edge === "north" ? iso.project(spanEnd, fixedCoord, midZ) : iso.project(fixedCoord, spanEnd, midZ);
    canvas.strokeLine(vBot, vTop, Math.max(1, frameWidth * 0.75), COLOR_WINDOW_FRAME);
    canvas.strokeLine(h0, h1, Math.max(1, frameWidth * 0.75), COLOR_WINDOW_FRAME);
  }
}

/**
 * Renders the Bot World app icon as a deterministic RGBA byte buffer (`size * size * 4`).
 * Draws a macOS squircle plate filled with `WORLD_BACKGROUND`, transparent outside it,
 * containing an isometric grass diamond, a cut-away house (open south/east), and a tiny
 * standing avatar at the open front (omitted at 16 and 32 px so the house stays legible).
 */
export function renderAppIconRgba(size: number): Uint8Array {
  if (!Number.isInteger(size) || size <= 0) {
    throw new Error(`Icon size must be a positive integer, got ${size}`);
  }

  const canvas = new RgbaCanvas(size);

  // 1. Dark squircle plate base fill (masked cleanly at the end).
  for (let y = 0; y < size; y += 1) {
    const ny = (y + 0.5) / size;
    for (let x = 0; x < size; x += 1) {
      const nx = (x + 0.5) / size;
      const d = squircleNorm(nx, ny);
      if (d <= 1.12) {
        const isRim = size >= 32 && d >= SQUIRCLE_RIM_INNER;
        canvas.blendPixel(x, y, isRim ? COLOR_PLATE_RIM : COLOR_PLATE_BG);
      }
    }
  }

  const iso = createIsoProjector(size);
  const outlineW = size >= 64 ? Math.max(1.1, size / 118) : 0;
  const fineOutlineW = size >= 128 ? Math.max(1, size / 160) : 0;
  const slabDepth = 0.044;
  const grassEdgeBand = 0.016;

  // 2. Soft shadow beneath the floating isometric grass diamond.
  if (size >= 32) {
    const shadowZ = -(slabDepth + 0.018);
    const shadowPoly = [
      iso.project(0.05, 0.05, shadowZ),
      iso.project(4.05, 0.05, shadowZ),
      iso.project(4.05, 4.05, shadowZ),
      iso.project(0.05, 4.05, shadowZ),
    ];
    canvas.fillPolygon(shadowPoly, COLOR_SHADOW, 0.42);
  }

  // 3. Isometric grass diamond slab (bevel sides + 4x4 tiled grass top).
  const southSlab = [
    iso.project(0, 4, 0),
    iso.project(4, 4, 0),
    iso.project(4, 4, -slabDepth),
    iso.project(0, 4, -slabDepth),
  ];
  const eastSlab = [
    iso.project(4, 4, 0),
    iso.project(4, 0, 0),
    iso.project(4, 0, -slabDepth),
    iso.project(4, 4, -slabDepth),
  ];
  canvas.fillPolygon(southSlab, COLOR_SLAB_SOUTH);
  canvas.fillPolygon(eastSlab, COLOR_SLAB_EAST);

  const southGrassLip = [
    iso.project(0, 4, 0),
    iso.project(4, 4, 0),
    iso.project(4, 4, -grassEdgeBand),
    iso.project(0, 4, -grassEdgeBand),
  ];
  const eastGrassLip = [
    iso.project(4, 4, 0),
    iso.project(4, 0, 0),
    iso.project(4, 0, -grassEdgeBand),
    iso.project(4, 4, -grassEdgeBand),
  ];
  canvas.fillPolygon(southGrassLip, COLOR_GRASS_EDGE);
  canvas.fillPolygon(eastGrassLip, COLOR_GRASS_EDGE);

  for (let ty = 0; ty < 4; ty += 1) {
    for (let tx = 0; tx < 4; tx += 1) {
      const shadeIdx = (tx * 3 + ty * 5) % GRASS_TILE_SHADES.length;
      const shade = GRASS_TILE_SHADES[shadeIdx] ?? GRASS_TILE_SHADES[0];
      const tilePoly = [
        iso.project(tx, ty, 0),
        iso.project(tx + 1, ty, 0),
        iso.project(tx + 1, ty + 1, 0),
        iso.project(tx, ty + 1, 0),
      ];
      canvas.fillPolygon(tilePoly, shade);
      if (size >= 64) {
        canvas.strokePolygon(tilePoly, Math.max(1, size / 320), COLOR_GRASS_EDGE, 0.35);
      }
    }
  }

  if (size >= 64) {
    const bladeW = Math.max(1, size / 240);
    const bladeTiles: readonly (readonly [number, number])[] = [
      [0.45, 3.45],
      [3.5, 0.55],
      [3.45, 3.35],
      [1.35, 3.65],
      [3.62, 1.85],
    ];
    for (const [bu, bv] of bladeTiles) {
      const base = iso.project(bu, bv, 0);
      const bladeLen = size * 0.016;
      canvas.strokeLine(
        base,
        { x: base.x - bladeLen * 0.45, y: base.y - bladeLen },
        bladeW,
        COLOR_GRASS_BLADE,
        0.75,
      );
      canvas.strokeLine(
        { x: base.x + bladeLen * 0.3, y: base.y },
        { x: base.x + bladeLen * 0.7, y: base.y - bladeLen * 0.85 },
        bladeW,
        COLOR_GRASS_BLADE,
        0.75,
      );
    }
  }

  if (outlineW > 0) {
    const diamondTop = [
      iso.project(0, 0, 0),
      iso.project(4, 0, 0),
      iso.project(4, 4, 0),
      iso.project(0, 4, 0),
    ];
    canvas.strokePolygon(diamondTop, outlineW, COLOR_OUTLINE);
    canvas.strokePolygon(southSlab, outlineW, COLOR_OUTLINE);
    canvas.strokePolygon(eastSlab, outlineW, COLOR_OUTLINE);
  }

  // 4. Cut-away house floor (`house-wood` with plank seams).
  const houseMin = 0.65;
  const houseMax = 3.05;
  const houseFloor = [
    iso.project(houseMin, houseMin, 0),
    iso.project(houseMax, houseMin, 0),
    iso.project(houseMax, houseMax, 0),
    iso.project(houseMin, houseMax, 0),
  ];
  canvas.fillPolygon(houseFloor, COLOR_HOUSE_FLOOR);
  if (size >= 32) {
    const seamW = Math.max(1, size / 260);
    for (let i = 1; i <= 4; i += 1) {
      const v = houseMin + ((houseMax - houseMin) * i) / 5;
      canvas.strokeLine(
        iso.project(houseMin, v, 0),
        iso.project(houseMax, v, 0),
        seamW,
        COLOR_HOUSE_FLOOR_SEAM,
        0.55,
      );
    }
  }
  if (outlineW > 0) {
    canvas.strokePolygon(houseFloor, outlineW, COLOR_OUTLINE);
  }

  // 5. Cut-away north and west back walls (open south and east).
  const wallH = 0.245;
  const wallThick = 0.3;
  const baseboardH = wallH * 0.13;

  const westInner = [
    iso.project(houseMin, houseMin, 0),
    iso.project(houseMin, houseMax, 0),
    iso.project(houseMin, houseMax, wallH),
    iso.project(houseMin, houseMin, wallH),
  ];
  const northInner = [
    iso.project(houseMin, houseMin, 0),
    iso.project(houseMax, houseMin, 0),
    iso.project(houseMax, houseMin, wallH),
    iso.project(houseMin, houseMin, wallH),
  ];
  canvas.fillPolygon(westInner, COLOR_WALL_WEST);
  canvas.fillPolygon(northInner, COLOR_WALL_NORTH);

  if (size >= 32) {
    const westBaseboard = [
      iso.project(houseMin, houseMin, 0),
      iso.project(houseMin, houseMax, 0),
      iso.project(houseMin, houseMax, baseboardH),
      iso.project(houseMin, houseMin, baseboardH),
    ];
    const northBaseboard = [
      iso.project(houseMin, houseMin, 0),
      iso.project(houseMax, houseMin, 0),
      iso.project(houseMax, houseMin, baseboardH),
      iso.project(houseMin, houseMin, baseboardH),
    ];
    canvas.fillPolygon(westBaseboard, COLOR_WALL_BASEBOARD);
    canvas.fillPolygon(northBaseboard, COLOR_WALL_BASEBOARD);
  }

  const windowFrameW = size >= 64 ? Math.max(1.2, size / 115) : 0;
  drawWallWindow(
    canvas,
    iso,
    "north",
    1.35,
    2.35,
    houseMin,
    wallH,
    windowFrameW,
    size >= 64,
  );
  if (size >= 32) {
    drawWallWindow(
      canvas,
      iso,
      "west",
      1.35,
      2.35,
      houseMin,
      wallH,
      windowFrameW,
      size >= 64,
    );
  }

  // Exposed cut-away wall ends at the open south (west wall) and east (north wall).
  const westCutEnd = [
    iso.project(houseMin, houseMax, 0),
    iso.project(houseMin - wallThick, houseMax, 0),
    iso.project(houseMin - wallThick, houseMax, wallH),
    iso.project(houseMin, houseMax, wallH),
  ];
  const northCutEnd = [
    iso.project(houseMax, houseMin, 0),
    iso.project(houseMax, houseMin - wallThick, 0),
    iso.project(houseMax, houseMin - wallThick, wallH),
    iso.project(houseMax, houseMin, wallH),
  ];
  canvas.fillPolygon(westCutEnd, COLOR_WALL_CUT_END);
  canvas.fillPolygon(northCutEnd, COLOR_WALL_CUT_END);

  // Mitered L-shaped top cut-away cap meeting cleanly at the NW corner.
  const westCap = [
    iso.project(houseMin, houseMin, wallH),
    iso.project(houseMin, houseMax, wallH),
    iso.project(houseMin - wallThick, houseMax, wallH),
    iso.project(houseMin - wallThick, houseMin - wallThick, wallH),
  ];
  const northCap = [
    iso.project(houseMin, houseMin, wallH),
    iso.project(houseMax, houseMin, wallH),
    iso.project(houseMax, houseMin - wallThick, wallH),
    iso.project(houseMin - wallThick, houseMin - wallThick, wallH),
  ];
  canvas.fillPolygon(westCap, COLOR_WALL_TOP_CAP);
  canvas.fillPolygon(northCap, COLOR_WALL_TOP_CAP);

  if (outlineW > 0) {
    canvas.strokePolygon(westInner, outlineW, COLOR_OUTLINE);
    canvas.strokePolygon(northInner, outlineW, COLOR_OUTLINE);
    canvas.strokePolygon(westCutEnd, outlineW, COLOR_OUTLINE);
    canvas.strokePolygon(northCutEnd, outlineW, COLOR_OUTLINE);
    const capOutline = [
      iso.project(houseMin - wallThick, houseMin - wallThick, wallH),
      iso.project(houseMax, houseMin - wallThick, wallH),
      iso.project(houseMax, houseMin, wallH),
      iso.project(houseMin, houseMin, wallH),
      iso.project(houseMin, houseMax, wallH),
      iso.project(houseMin - wallThick, houseMax, wallH),
    ];
    canvas.strokePolygon(capOutline, outlineW, COLOR_OUTLINE);
  }

  // 6. Small cozy bed along the back-west wall (at 128+ so smaller sizes stay uncluttered).
  if (size >= 128) {
    // Oak bed frame base + headboard against the west wall.
    drawIsoBox(
      canvas,
      iso,
      { u0: 0.74, u1: 1.62, v0: 1.0, v1: 1.78, z0: 0, z1: 0.034 },
      { top: COLOR_OAK_TOP, east: COLOR_OAK_EAST, south: COLOR_OAK_SOUTH },
      fineOutlineW,
    );
    drawIsoBox(
      canvas,
      iso,
      { u0: 0.74, u1: 0.86, v0: 1.0, v1: 1.78, z0: 0.034, z1: 0.088 },
      { top: COLOR_OAK_TOP, east: COLOR_OAK_EAST, south: COLOR_OAK_SOUTH },
      fineOutlineW,
    );
    // Pillow + folded blue blanket.
    drawIsoBox(
      canvas,
      iso,
      { u0: 0.88, u1: 1.08, v0: 1.09, v1: 1.69, z0: 0.034, z1: 0.056 },
      { top: COLOR_PILLOW, east: COLOR_WALL_NORTH, south: COLOR_WALL_WEST },
      fineOutlineW,
    );
    drawIsoBox(
      canvas,
      iso,
      { u0: 1.08, u1: 1.58, v0: 1.04, v1: 1.74, z0: 0.034, z1: 0.058 },
      { top: COLOR_BLANKET_TOP, east: COLOR_BLANKET_EAST, south: COLOR_BLANKET_SOUTH },
      fineOutlineW,
    );
  }

  // 7. Tiny standing avatar at the open front of the house (dropped at 16 and 32).
  if (size >= 64) {
    const avatarFoot = iso.project(2.74, 2.74, 0);
    drawTinyAvatar(canvas, avatarFoot, size);
  }

  // 8. Apply macOS squircle alpha mask: opaque inside, cleanly transparent outside.
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const cov = squircleCoverage(x, y, size);
      const idx = (y * size + x) * 4;
      if (cov <= 0) {
        canvas.pixels[idx] = 0;
        canvas.pixels[idx + 1] = 0;
        canvas.pixels[idx + 2] = 0;
        canvas.pixels[idx + 3] = 0;
      } else if (cov < 1) {
        canvas.pixels[idx + 3] = Math.round(cov * 255);
      } else {
        canvas.pixels[idx + 3] = 255;
      }
    }
  }

  return canvas.pixels;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const lengthBytes = Buffer.alloc(4);
  lengthBytes.writeUInt32BE(data.length, 0);

  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBytes = Buffer.alloc(4);
  crcBytes.writeUInt32BE(crc32(crcInput) >>> 0, 0);

  return Buffer.concat([lengthBytes, typeBytes, data, crcBytes]);
}

/** Encodes a raw RGBA byte buffer into a deterministic 8-bit RGBA PNG buffer. */
export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`Invalid PNG dimensions ${width}x${height}`);
  }
  const expectedLength = width * height * 4;
  if (rgba.length !== expectedLength) {
    throw new Error(`Expected ${expectedLength} RGBA bytes, got ${rgba.length}`);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit channel depth
  ihdr[9] = 6; // RGBA color type
  ihdr[10] = 0; // deflate compression
  ihdr[11] = 0; // adaptive filter method 0
  ihdr[12] = 0; // no interlace

  const stride = width * 4;
  const rawScanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const dstOffset = y * (stride + 1);
    rawScanlines[dstOffset] = 0; // filter type 0 (None)
    const srcOffset = y * stride;
    rawScanlines.set(rgba.subarray(srcOffset, srcOffset + stride), dstOffset + 1);
  }

  const compressed = deflateSync(rawScanlines, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}
