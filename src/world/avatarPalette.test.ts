import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AVATAR_CLOTHING_COLORS,
  AVATAR_HAIR_COLORS,
  AVATAR_SKIN_TONES,
} from "../shared/avatar.ts";
import {
  AVATAR_COLOR_KEY_RAMPS,
  AVATAR_SPRITE_FRAME,
  COLOR_KEY_CHANNELS,
  type AvatarBodyKey,
  type ColorKeyChannel,
  type HexColor,
} from "./avatarArtSpec.ts";
import {
  deriveAvatarShadeRamp,
  remapAvatarImage,
  remapAvatarRgba,
  resolveAvatarTargetRamps,
  type AvatarPaletteSelection,
} from "./avatarPalette.ts";
import {
  AVATAR_SPRITE_MANIFEST,
  createNearestAvatarTexture,
  loadAvatarSprite,
  type RgbaImageData,
} from "./avatarSprites.ts";
import {
  AVATAR_BOOT_COLOR,
  AVATAR_CLOTHING_PALETTE,
  AVATAR_HAIR_PALETTE,
  AVATAR_OUTLINE_COLOR,
  AVATAR_SKIN_PALETTE,
} from "./theme.ts";

const FIXTURE_DIR = join(process.cwd(), "test", "fixtures", "avatars");
const COMMITTED_AVATARS_DIR = join(process.cwd(), "assets", "avatars");

function rgbToBytes(rgb: number, alpha = 255): [number, number, number, number] {
  return [(rgb >> 16) & 0xff, (rgb >> 8) & 0xff, rgb & 0xff, alpha];
}

function hexToRgb(hex: HexColor): number {
  return Number.parseInt(hex.slice(1), 16);
}

function relativeLuminance(rgb: number): number {
  const r = (rgb >> 16) & 0xff;
  const g = (rgb >> 8) & 0xff;
  const b = rgb & 0xff;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function pixelAt(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const offset = (y * width + x) * 4;
  return [
    rgba[offset] ?? -1,
    rgba[offset + 1] ?? -1,
    rgba[offset + 2] ?? -1,
    rgba[offset + 3] ?? -1,
  ];
}

async function decodeFixturePng(
  filePath: string,
  body: AvatarBodyKey = { race: "human", sex: "female", build: "medium" },
  fileName = "human-female-medium-idle-se.png",
): Promise<RgbaImageData> {
  const bytes = await readFile(filePath);
  const dataUrl = `data:image/png;base64,${bytes.toString("base64")}`;
  const sprite = await loadAvatarSprite(body, { assets: { [fileName]: dataUrl } });
  if (sprite === null) {
    throw new Error(`Expected fixture PNG to decode: ${filePath}`);
  }
  try {
    return {
      width: sprite.frame.width,
      height: sprite.frame.height,
      data: new Uint8Array(sprite.rgba),
    };
  } finally {
    sprite.texture.destroy(true);
  }
}

describe("deriveAvatarShadeRamp and resolveAvatarTargetRamps", () => {
  it("pins known 4-shade output vectors for skin, hair, and clothing channels", () => {
    expect(deriveAvatarShadeRamp(AVATAR_SKIN_PALETTE.tan)).toEqual([
      0xfec899, 0xc68b59, 0x96663d, 0x6b4627,
    ]);
    expect(deriveAvatarShadeRamp(AVATAR_SKIN_PALETTE.pale)).toEqual([
      0xfff4eb, 0xf5e6da, 0xbaaea4, 0x847b73,
    ]);
    expect(deriveAvatarShadeRamp(AVATAR_HAIR_PALETTE.blonde)).toEqual([
      0xffe391, 0xe6c35c, 0xaf923e, 0x7c6626,
    ]);
    expect(deriveAvatarShadeRamp(AVATAR_HAIR_PALETTE.black)).toEqual([
      0x383f4d, 0x1e2430, 0x161b24, 0x0f121a,
    ]);
    expect(deriveAvatarShadeRamp(AVATAR_CLOTHING_PALETTE.teal)).toEqual([
      0x55eedd, 0x14b8a6, 0x058c7d, 0x006358,
    ]);
    expect(deriveAvatarShadeRamp(AVATAR_CLOTHING_PALETTE.crimson)).toEqual([
      0xff6767, 0xdc2626, 0xa71212, 0x770505,
    ]);

    expect(
      resolveAvatarTargetRamps({ skin: "tan", hair: "blonde", clothing: "teal" }),
    ).toEqual({
      skin: [0xfec899, 0xc68b59, 0x96663d, 0x6b4627],
      hair: [0xffe391, 0xe6c35c, 0xaf923e, 0x7c6626],
      clothing: [0x55eedd, 0x14b8a6, 0x058c7d, 0x006358],
    });
  });

  it("derives 4 distinct strictly descending shades with exact theme midtone at index 1 for every theme color", () => {
    const checkPalette = <K extends string>(
      keys: readonly K[],
      palette: Readonly<Record<K, number>>,
    ): void => {
      for (const key of keys) {
        const midtone = palette[key];
        const ramp = deriveAvatarShadeRamp(midtone);
        expect(ramp).toHaveLength(4);
        expect(ramp[1]).toBe(midtone);
        expect(new Set(ramp).size).toBe(4);

        for (const shade of ramp) {
          expect(Number.isInteger(shade)).toBe(true);
          expect(shade).toBeGreaterThanOrEqual(0);
          expect(shade).toBeLessThanOrEqual(0xffffff);
          expect(shade).not.toBe(AVATAR_OUTLINE_COLOR);
          expect(shade).not.toBe(AVATAR_BOOT_COLOR);
        }

        const lumas = ramp.map(relativeLuminance);
        expect(lumas[0]).toBeGreaterThan(lumas[1] ?? -1);
        expect(lumas[1]).toBeGreaterThan(lumas[2] ?? -1);
        expect(lumas[2]).toBeGreaterThan(lumas[3] ?? -1);
      }
    };

    checkPalette(AVATAR_SKIN_TONES, AVATAR_SKIN_PALETTE);
    checkPalette(AVATAR_HAIR_COLORS, AVATAR_HAIR_PALETTE);
    checkPalette(AVATAR_CLOTHING_COLORS, AVATAR_CLOTHING_PALETTE);
  });

  it("handles extreme valid RGB inputs and rejects invalid 24-bit values", () => {
    expect(deriveAvatarShadeRamp(0x000000)).toEqual([0x141414, 0x000000, 0x000000, 0x000000]);
    expect(deriveAvatarShadeRamp(0xffffff)).toEqual([0xffffff, 0xffffff, 0xc2c2c2, 0x8a8a8a]);

    expect(() => deriveAvatarShadeRamp(-1)).toThrow(RangeError);
    expect(() => deriveAvatarShadeRamp(0x1000000)).toThrow(RangeError);
    expect(() => deriveAvatarShadeRamp(12.5)).toThrow(RangeError);
    expect(() => deriveAvatarShadeRamp(Number.NaN)).toThrow(RangeError);
  });
});

describe("remapAvatarRgba and remapAvatarImage", () => {
  it("remaps all 12 keyed shades preserving shade index and leaves outline, boots, transparent, and other opaque pixels untouched", () => {
    const selection: AvatarPaletteSelection = {
      skin: "tan",
      hair: "blonde",
      clothing: "teal",
    };
    const expectedRamps = resolveAvatarTargetRamps(selection);

    const pixels: Array<[number, number, number, number]> = [];
    for (const channel of COLOR_KEY_CHANNELS) {
      for (const hex of AVATAR_COLOR_KEY_RAMPS[channel]) {
        pixels.push(rgbToBytes(hexToRgb(hex), 255));
      }
    }

    const outlinePixel = rgbToBytes(AVATAR_OUTLINE_COLOR, 255);
    const bootPixel = rgbToBytes(AVATAR_BOOT_COLOR, 255);
    const transparentZero: [number, number, number, number] = [0, 0, 0, 0];
    const transparentKeyRgb = rgbToBytes(hexToRgb(AVATAR_COLOR_KEY_RAMPS.skin[0]), 0);
    const arbitraryOpaque1 = rgbToBytes(0xffffff, 255);
    const arbitraryOpaque2 = rgbToBytes(0x336699, 255);
    const nearKeyOpaque = rgbToBytes(0xc8ff81, 255);
    const semiTransparentKey = rgbToBytes(hexToRgb(AVATAR_COLOR_KEY_RAMPS.clothing[2]), 128);

    pixels.push(
      outlinePixel,
      bootPixel,
      transparentZero,
      transparentKeyRgb,
      arbitraryOpaque1,
      arbitraryOpaque2,
      nearKeyOpaque,
      semiTransparentKey,
    );

    const source = new Uint8Array(pixels.flat());
    const sourceSnapshot = new Uint8Array(source);
    const remapped = remapAvatarRgba(source, selection);

    // Source buffer must never be mutated.
    expect(source).toEqual(sourceSnapshot);

    // Verify all 12 keyed shades map in exact order (highlight -> shadow).
    let index = 0;
    for (const channel of COLOR_KEY_CHANNELS) {
      const targetRamp = expectedRamps[channel];
      for (let shade = 0; shade < 4; shade += 1) {
        const expectedRgb = targetRamp[shade];
        expect(expectedRgb).toBeDefined();
        expect(Array.from(remapped.subarray(index * 4, index * 4 + 4))).toEqual(
          rgbToBytes(expectedRgb ?? 0, 255),
        );
        index += 1;
      }
    }

    // Verify every unkeyed pixel is byte-for-byte unchanged.
    expect(Array.from(remapped.subarray(index * 4, index * 4 + 4))).toEqual(outlinePixel);
    index += 1;
    expect(Array.from(remapped.subarray(index * 4, index * 4 + 4))).toEqual(bootPixel);
    index += 1;
    expect(Array.from(remapped.subarray(index * 4, index * 4 + 4))).toEqual(transparentZero);
    index += 1;
    expect(Array.from(remapped.subarray(index * 4, index * 4 + 4))).toEqual(transparentKeyRgb);
    index += 1;
    expect(Array.from(remapped.subarray(index * 4, index * 4 + 4))).toEqual(arbitraryOpaque1);
    index += 1;
    expect(Array.from(remapped.subarray(index * 4, index * 4 + 4))).toEqual(arbitraryOpaque2);
    index += 1;
    expect(Array.from(remapped.subarray(index * 4, index * 4 + 4))).toEqual(nearKeyOpaque);
    index += 1;
    // Semi-transparent key pixel preserves alpha while remapping RGB.
    expect(Array.from(remapped.subarray(index * 4, index * 4 + 4))).toEqual(
      rgbToBytes(expectedRamps.clothing[2], 128),
    );
  });

  it("is deterministic across repeated calls and accepts both Uint8Array and Uint8ClampedArray", () => {
    const selection: AvatarPaletteSelection = {
      skin: "deep",
      hair: "purple",
      clothing: "crimson",
    };
    const rawBytes = [
      ...rgbToBytes(hexToRgb(AVATAR_COLOR_KEY_RAMPS.skin[1])),
      ...rgbToBytes(hexToRgb(AVATAR_COLOR_KEY_RAMPS.hair[3])),
      ...rgbToBytes(hexToRgb(AVATAR_COLOR_KEY_RAMPS.clothing[0])),
      ...rgbToBytes(AVATAR_OUTLINE_COLOR),
    ];

    const typed = new Uint8Array(rawBytes);
    const clamped = new Uint8ClampedArray(rawBytes);

    const first = remapAvatarRgba(typed, selection);
    const second = remapAvatarRgba(typed, selection);
    const fromClamped = remapAvatarRgba(clamped, selection);

    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(fromClamped).toEqual(first);
  });

  it("validates buffer alignment and image dimensions loudly", () => {
    const selection: AvatarPaletteSelection = {
      skin: "fair",
      hair: "brown",
      clothing: "slate",
    };

    expect(() => remapAvatarRgba(new Uint8Array(3), selection)).toThrow(RangeError);
    expect(() => remapAvatarRgba(new Uint8Array(5), selection)).toThrow(RangeError);
    expect(() =>
      remapAvatarImage({ width: 0, height: 1, data: new Uint8Array(0) }, selection),
    ).toThrow(RangeError);
    expect(() =>
      remapAvatarImage({ width: 1, height: -2, data: new Uint8Array(8) }, selection),
    ).toThrow(RangeError);
    expect(() =>
      remapAvatarImage({ width: 2, height: 2, data: new Uint8Array(12) }, selection),
    ).toThrow(RangeError);
  });
});

describe("fixture PNG palette remapping", () => {
  it("remaps existing avatar fixture PNGs and plugs into createNearestAvatarTexture", async () => {
    const selection: AvatarPaletteSelection = {
      skin: "olive",
      hair: "red",
      clothing: "violet",
    };
    const ramps = resolveAvatarTargetRamps(selection);

    const humanImage = await decodeFixturePng(
      join(FIXTURE_DIR, "human-female-medium-idle-se.png"),
    );
    const remappedHuman = remapAvatarImage(humanImage, selection);
    expect(remappedHuman.width).toBe(AVATAR_SPRITE_FRAME.width);
    expect(remappedHuman.height).toBe(AVATAR_SPRITE_FRAME.height);

    // Keyed pixels in human fixture: hair[0] at (32,12), skin[0] at (32,20), clothing[0] at (32,45).
    expect(pixelAt(remappedHuman.data, 64, 32, 12)).toEqual(rgbToBytes(ramps.hair[0]));
    expect(pixelAt(remappedHuman.data, 64, 32, 20)).toEqual(rgbToBytes(ramps.skin[0]));
    expect(pixelAt(remappedHuman.data, 64, 32, 45)).toEqual(rgbToBytes(ramps.clothing[0]));

    // Unkeyed pixels stay unchanged: transparent (0,0), outline (31,20), boots (32,74).
    expect(pixelAt(remappedHuman.data, 64, 0, 0)).toEqual([0, 0, 0, 0]);
    expect(pixelAt(remappedHuman.data, 64, 31, 20)).toEqual(rgbToBytes(AVATAR_OUTLINE_COLOR));
    expect(pixelAt(remappedHuman.data, 64, 32, 74)).toEqual(rgbToBytes(AVATAR_BOOT_COLOR));

    // Dark-elf fixture uses skin shade index 1 (#88E000) at (32,20).
    const darkElfImage = await decodeFixturePng(
      join(FIXTURE_DIR, "dark-elf-female-medium-idle-se.png"),
    );
    const remappedDarkElf = remapAvatarImage(darkElfImage, selection);
    expect(pixelAt(remappedDarkElf.data, 64, 32, 20)).toEqual(rgbToBytes(ramps.skin[1]));
    expect(pixelAt(remappedDarkElf.data, 64, 31, 20)).toEqual(rgbToBytes(AVATAR_OUTLINE_COLOR));
    expect(pixelAt(remappedDarkElf.data, 64, 32, 74)).toEqual(rgbToBytes(AVATAR_BOOT_COLOR));

    // Remapped image builds a nearest-neighbor Pixi texture without requiring WebGL.
    const texture = createNearestAvatarTexture(remappedHuman, { label: "remapped-human" });
    try {
      expect(texture.width).toBe(64);
      expect(texture.height).toBe(80);
      expect(texture.source.scaleMode).toBe("nearest");
    } finally {
      texture.destroy(true);
    }
  });

  it("remaps all 12 shades and preserves unkeyed pixels in the all-shades fixture PNG", async () => {
    const selection: AvatarPaletteSelection = {
      skin: "brown",
      hair: "blue",
      clothing: "gold",
    };
    const ramps = resolveAvatarTargetRamps(selection);
    const fixture = await decodeFixturePng(join(FIXTURE_DIR, "palette-all-shades.png"));
    const remapped = remapAvatarImage(fixture, selection);

    COLOR_KEY_CHANNELS.forEach((channel, rowIndex) => {
      for (let shadeIndex = 0; shadeIndex < 4; shadeIndex += 1) {
        const expectedRgb = ramps[channel][shadeIndex];
        expect(pixelAt(remapped.data, 64, 10 + shadeIndex, 10 + rowIndex)).toEqual(
          rgbToBytes(expectedRgb ?? 0),
        );
      }
    });

    // Unkeyed pixels on row 20 remain exact.
    expect(pixelAt(remapped.data, 64, 10, 20)).toEqual(rgbToBytes(AVATAR_OUTLINE_COLOR));
    expect(pixelAt(remapped.data, 64, 11, 20)).toEqual(rgbToBytes(AVATAR_BOOT_COLOR));
    expect(pixelAt(remapped.data, 64, 12, 20)).toEqual(rgbToBytes(0x336699));
    expect(pixelAt(remapped.data, 64, 13, 20)).toEqual(rgbToBytes(0xc8ff81));
    expect(pixelAt(remapped.data, 64, 14, 20)).toEqual(
      rgbToBytes(hexToRgb(AVATAR_COLOR_KEY_RAMPS.skin[0]), 0),
    );
    expect(pixelAt(remapped.data, 64, 0, 0)).toEqual([0, 0, 0, 0]);
  });

  it("remaps all 12 keyed shades and preserves outline, boots, and transparency across all 18 committed avatar sprites", async () => {
    const selection: AvatarPaletteSelection = {
      skin: "tan",
      hair: "blonde",
      clothing: "teal",
    };
    const ramps = resolveAvatarTargetRamps(selection);
    const keyLookup = new Map<number, { channel: ColorKeyChannel; shadeIndex: number }>();
    for (const channel of COLOR_KEY_CHANNELS) {
      AVATAR_COLOR_KEY_RAMPS[channel].forEach((hex, shadeIndex) => {
        keyLookup.set(hexToRgb(hex), { channel, shadeIndex });
      });
    }

    const bodies = Object.values(AVATAR_SPRITE_MANIFEST.bodies);
    expect(bodies).toHaveLength(18);

    for (const entry of bodies) {
      const spritePath = join(COMMITTED_AVATARS_DIR, entry.fileName);
      const image = await decodeFixturePng(
        spritePath,
        { race: entry.race, sex: entry.sex, build: entry.build },
        entry.fileName,
      );
      const remapped = remapAvatarImage(image, selection);

      let remappedKeyPixels = 0;
      let outlinePixels = 0;
      let bootPixels = 0;
      let transparentPixels = 0;
      const hitChannels = new Set<ColorKeyChannel>();
      const hitKeys = new Set<number>();

      for (let offset = 0; offset < image.data.byteLength; offset += 4) {
        const sr = image.data[offset] ?? 0;
        const sg = image.data[offset + 1] ?? 0;
        const sb = image.data[offset + 2] ?? 0;
        const sa = image.data[offset + 3] ?? 0;

        const dr = remapped.data[offset] ?? 0;
        const dg = remapped.data[offset + 1] ?? 0;
        const db = remapped.data[offset + 2] ?? 0;
        const da = remapped.data[offset + 3] ?? 0;

        if (sa === 0) {
          transparentPixels += 1;
          expect([dr, dg, db, da], entry.fileName).toEqual([sr, sg, sb, sa]);
          continue;
        }

        const srcRgb = (sr << 16) | (sg << 8) | sb;
        const dstRgb = (dr << 16) | (dg << 8) | db;
        const keyHit = keyLookup.get(srcRgb);

        if (keyHit !== undefined) {
          remappedKeyPixels += 1;
          hitChannels.add(keyHit.channel);
          hitKeys.add(srcRgb);
          const expectedRgb = ramps[keyHit.channel][keyHit.shadeIndex];
          expect(dstRgb, entry.fileName).toBe(expectedRgb);
          expect(da, entry.fileName).toBe(sa);
          expect(keyLookup.has(dstRgb), entry.fileName).toBe(false);
        } else {
          if (srcRgb === AVATAR_OUTLINE_COLOR) {
            outlinePixels += 1;
          } else if (srcRgb === AVATAR_BOOT_COLOR) {
            bootPixels += 1;
          }
          expect([dr, dg, db, da], entry.fileName).toEqual([sr, sg, sb, sa]);
        }
      }

      expect(remappedKeyPixels, entry.fileName).toBeGreaterThan(0);
      expect(hitChannels, entry.fileName).toEqual(new Set(COLOR_KEY_CHANNELS));
      expect(hitKeys.size, entry.fileName).toBe(12);
      expect(outlinePixels, entry.fileName).toBeGreaterThan(0);
      expect(bootPixels, entry.fileName).toBeGreaterThan(0);
      expect(transparentPixels, entry.fileName).toBeGreaterThan(0);
    }
  });
});
