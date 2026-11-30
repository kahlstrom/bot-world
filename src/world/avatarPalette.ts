import type { AvatarAppearance } from "../shared/avatar.ts";
import {
  AVATAR_COLOR_KEY_RAMPS,
  COLOR_KEY_CHANNELS,
  type ColorKeyChannel,
  type HexColor,
} from "./avatarArtSpec.ts";
import type { RgbaImageData } from "./avatarSprites.ts";
import {
  AVATAR_CLOTHING_PALETTE,
  AVATAR_HAIR_PALETTE,
  AVATAR_SKIN_PALETTE,
} from "./theme.ts";

/** Color traits of an `AvatarAppearance` that drive runtime palette remapping. */
export type AvatarPaletteSelection = Pick<AvatarAppearance, "skin" | "hair" | "clothing">;

/** Four 24-bit RGB shades ordered highlight -> midtone -> shadow -> deep shadow. */
type RgbShadeRamp = readonly [number, number, number, number];

/** Derived 4-shade RGB target ramps for each color-key channel. */
type AvatarTargetRamps = Readonly<Record<ColorKeyChannel, RgbShadeRamp>>;

type ShadeIndex = 0 | 1 | 2 | 3;

interface ParsedColorKeyEntry {
  readonly keyRgb: number;
  readonly channel: ColorKeyChannel;
  readonly shadeIndex: ShadeIndex;
}

const SHADE_INDICES: readonly ShadeIndex[] = [0, 1, 2, 3];
const HEX_RGB_PATTERN = /^#[0-9A-Fa-f]{6}$/;

const HIGHLIGHT_SATURATION_SCALE = 0.72;
const HIGHLIGHT_VALUE_SCALE = 1.18;
const HIGHLIGHT_VALUE_LIFT = 0.08;
const SHADOW_SATURATION_SCALE = 1.08;
const SHADOW_VALUE_SCALE = 0.76;
const DEEP_SHADOW_SATURATION_SCALE = 1.16;
const DEEP_SHADOW_VALUE_SCALE = 0.54;

function parseHexRgb(hex: HexColor): number {
  if (!HEX_RGB_PATTERN.test(hex)) {
    throw new RangeError(`Invalid hex color key: ${hex}`);
  }
  return Number.parseInt(hex.slice(1), 16);
}

function buildParsedColorKeyEntries(): readonly ParsedColorKeyEntry[] {
  const entries: ParsedColorKeyEntry[] = [];
  const seenKeys = new Set<number>();

  for (const channel of COLOR_KEY_CHANNELS) {
    const ramp = AVATAR_COLOR_KEY_RAMPS[channel];
    for (const shadeIndex of SHADE_INDICES) {
      const keyRgb = parseHexRgb(ramp[shadeIndex]);
      if (seenKeys.has(keyRgb)) {
        throw new Error(`Duplicate color key RGB in channel "${channel}" at shade ${shadeIndex}`);
      }
      seenKeys.add(keyRgb);
      entries.push({ keyRgb, channel, shadeIndex });
    }
  }

  return entries;
}

const COLOR_KEY_ENTRIES: readonly ParsedColorKeyEntry[] = buildParsedColorKeyEntries();

function clampByte(value: number): number {
  const rounded = Math.round(value);
  if (rounded <= 0) {
    return 0;
  }
  if (rounded >= 255) {
    return 255;
  }
  return rounded;
}

function packRgb(r: number, g: number, b: number): number {
  return ((clampByte(r) << 16) | (clampByte(g) << 8) | clampByte(b)) >>> 0;
}

function rgbToHsv(r: number, g: number, b: number): readonly [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;

  let hue = 0;
  if (delta !== 0) {
    if (max === rn) {
      hue = ((gn - bn) / delta + (gn < bn ? 6 : 0)) / 6;
    } else if (max === gn) {
      hue = ((bn - rn) / delta + 2) / 6;
    } else {
      hue = ((rn - gn) / delta + 4) / 6;
    }
  }

  const saturation = max === 0 ? 0 : delta / max;
  return [hue, saturation, max];
}

function hsvToRgb(h: number, s: number, v: number): readonly [number, number, number] {
  const scaled = h * 6;
  const sector = Math.floor(scaled);
  const fraction = scaled - sector;
  const p = v * (1 - s);
  const q = v * (1 - fraction * s);
  const t = v * (1 - (1 - fraction) * s);

  switch (sector % 6) {
    case 0:
      return [v * 255, t * 255, p * 255];
    case 1:
      return [q * 255, v * 255, p * 255];
    case 2:
      return [p * 255, v * 255, t * 255];
    case 3:
      return [p * 255, q * 255, v * 255];
    case 4:
      return [t * 255, p * 255, v * 255];
    default:
      return [v * 255, p * 255, q * 255];
  }
}

/**
 * Derives a deterministic 4-shade RGB ramp (highlight -> shadow) from a 24-bit theme midtone.
 * Shade index 1 is always the exact input midtone.
 */
export function deriveAvatarShadeRamp(midtoneRgb: number): RgbShadeRamp {
  if (!Number.isInteger(midtoneRgb) || midtoneRgb < 0 || midtoneRgb > 0xffffff) {
    throw new RangeError(`Expected 24-bit RGB integer, received ${String(midtoneRgb)}`);
  }

  const r = (midtoneRgb >> 16) & 0xff;
  const g = (midtoneRgb >> 8) & 0xff;
  const b = midtoneRgb & 0xff;
  const [hue, saturation, value] = rgbToHsv(r, g, b);

  const [hr, hg, hb] = hsvToRgb(
    hue,
    saturation * HIGHLIGHT_SATURATION_SCALE,
    Math.min(1, value * HIGHLIGHT_VALUE_SCALE + HIGHLIGHT_VALUE_LIFT),
  );
  const [sr, sg, sb] = hsvToRgb(
    hue,
    Math.min(1, saturation * SHADOW_SATURATION_SCALE),
    value * SHADOW_VALUE_SCALE,
  );
  const [dr, dg, db] = hsvToRgb(
    hue,
    Math.min(1, saturation * DEEP_SHADOW_SATURATION_SCALE),
    value * DEEP_SHADOW_VALUE_SCALE,
  );

  return [packRgb(hr, hg, hb), midtoneRgb, packRgb(sr, sg, sb), packRgb(dr, dg, db)];
}

/** Resolves the derived 4-shade target RGB ramps for the chosen skin, hair, and clothing palettes. */
export function resolveAvatarTargetRamps(selection: AvatarPaletteSelection): AvatarTargetRamps {
  return {
    skin: deriveAvatarShadeRamp(AVATAR_SKIN_PALETTE[selection.skin]),
    hair: deriveAvatarShadeRamp(AVATAR_HAIR_PALETTE[selection.hair]),
    clothing: deriveAvatarShadeRamp(AVATAR_CLOTHING_PALETTE[selection.clothing]),
  };
}

function buildKeyLookup(selection: AvatarPaletteSelection): ReadonlyMap<number, number> {
  const ramps = resolveAvatarTargetRamps(selection);
  const lookup = new Map<number, number>();
  for (const entry of COLOR_KEY_ENTRIES) {
    lookup.set(entry.keyRgb, ramps[entry.channel][entry.shadeIndex]);
  }
  return lookup;
}

/**
 * Remaps reserved color-key pixels in an RGBA byte buffer to the selected avatar palette,
 * preserving shade index and alpha while leaving transparent and non-key pixels untouched.
 */
export function remapAvatarRgba(
  source: Uint8Array | Uint8ClampedArray,
  selection: AvatarPaletteSelection,
): Uint8Array {
  if (source.byteLength % 4 !== 0) {
    throw new RangeError(
      `Invalid RGBA buffer byte length: expected multiple of 4, got ${source.byteLength}`,
    );
  }

  const lookup = buildKeyLookup(selection);
  const output = new Uint8Array(source.byteLength);
  output.set(source);

  for (let offset = 0; offset < output.byteLength; offset += 4) {
    const alpha = output[offset + 3] ?? 0;
    if (alpha === 0) {
      continue;
    }

    const rgb =
      ((output[offset] ?? 0) << 16) |
      ((output[offset + 1] ?? 0) << 8) |
      (output[offset + 2] ?? 0);
    const mapped = lookup.get(rgb);
    if (mapped !== undefined) {
      output[offset] = (mapped >> 16) & 0xff;
      output[offset + 1] = (mapped >> 8) & 0xff;
      output[offset + 2] = mapped & 0xff;
    }
  }

  return output;
}

/**
 * Remaps reserved color-key pixels in a sized RGBA image buffer, returning a new `RgbaImageData`
 * without mutating the source image.
 */
export function remapAvatarImage(
  image: RgbaImageData,
  selection: AvatarPaletteSelection,
): RgbaImageData {
  if (!Number.isInteger(image.width) || image.width <= 0) {
    throw new RangeError(`Invalid avatar image width: ${image.width}`);
  }
  if (!Number.isInteger(image.height) || image.height <= 0) {
    throw new RangeError(`Invalid avatar image height: ${image.height}`);
  }
  const expectedByteLength = image.width * image.height * 4;
  if (image.data.byteLength !== expectedByteLength) {
    throw new RangeError(
      `Invalid avatar image RGBA byte length: expected ${expectedByteLength}, got ${image.data.byteLength}`,
    );
  }

  return {
    width: image.width,
    height: image.height,
    data: remapAvatarRgba(image.data, selection),
  };
}
