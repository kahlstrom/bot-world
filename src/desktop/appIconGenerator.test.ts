import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { encodeRgbaPng, renderAppIconRgba } from "./appIconGenerator.ts";
import { APP_ICON_ICNS_FILENAME, APP_ICON_SIZES, appIconPngFilename } from "./dockIcon.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function pixelAt(
  rgba: Uint8Array,
  size: number,
  x: number,
  y: number,
): readonly [number, number, number, number] {
  const idx = (y * size + x) * 4;
  return [
    rgba[idx] ?? 0,
    rgba[idx + 1] ?? 0,
    rgba[idx + 2] ?? 0,
    rgba[idx + 3] ?? 0,
  ];
}

function countOpaqueHexPixels(rgba: Uint8Array, hexColors: readonly number[]): number {
  const targets = new Set(hexColors);
  let count = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    if ((rgba[i + 3] ?? 0) !== 255) {
      continue;
    }
    const rgb = ((rgba[i] ?? 0) << 16) | ((rgba[i + 1] ?? 0) << 8) | (rgba[i + 2] ?? 0);
    if (targets.has(rgb)) {
      count += 1;
    }
  }
  return count;
}

describe("renderAppIconRgba", () => {
  it("covers all required macOS icon sizes including 64 for 32@2x", () => {
    expect(APP_ICON_SIZES).toEqual([16, 32, 64, 128, 256, 512, 1024]);
  });

  it("renders opaque-on-squircle, transparent-outside art with house and grass at every size", () => {
    for (const size of APP_ICON_SIZES) {
      const rgba = renderAppIconRgba(size);
      expect(rgba.length).toBe(size * size * 4);

      // All four outer corners sit outside the squircle and must be fully transparent.
      expect(pixelAt(rgba, size, 0, 0)[3]).toBe(0);
      expect(pixelAt(rgba, size, size - 1, 0)[3]).toBe(0);
      expect(pixelAt(rgba, size, 0, size - 1)[3]).toBe(0);
      expect(pixelAt(rgba, size, size - 1, size - 1)[3]).toBe(0);

      // Center of the icon sits inside the squircle and must be fully opaque.
      expect(pixelAt(rgba, size, Math.floor(size / 2), Math.floor(size / 2))[3]).toBe(255);

      // Squircle background plate uses WORLD_BACKGROUND (#1d2330).
      expect(countOpaqueHexPixels(rgba, [0x1d2330])).toBeGreaterThan(0);

      // Grass diamond shades and house wall shades are present at every size.
      expect(countOpaqueHexPixels(rgba, [0x4a7d4e, 0x4f8453, 0x457649, 0x548a58])).toBeGreaterThan(
        0,
      );
      expect(countOpaqueHexPixels(rgba, [0xe4d6be, 0xcab89c, 0x6b4f3d])).toBeGreaterThan(0);
    }
  });

  it("renders house walls, window, wood floor, grass, and standing avatar at 1024 and drops avatar at 16/32", () => {
    const rgba1024 = renderAppIconRgba(1024);
    expect(countOpaqueHexPixels(rgba1024, [0x1d2330])).toBeGreaterThan(100_000);
    expect(countOpaqueHexPixels(rgba1024, [0x4a7d4e, 0x4f8453, 0x457649, 0x548a58])).toBeGreaterThan(
      20_000,
    );
    expect(countOpaqueHexPixels(rgba1024, [0xe4d6be])).toBeGreaterThan(5_000);
    expect(countOpaqueHexPixels(rgba1024, [0xcab89c])).toBeGreaterThan(5_000);
    expect(countOpaqueHexPixels(rgba1024, [0x6b4f3d])).toBeGreaterThan(2_000);
    expect(countOpaqueHexPixels(rgba1024, [0x93c5fd])).toBeGreaterThan(1_000);
    expect(countOpaqueHexPixels(rgba1024, [0xa8825a])).toBeGreaterThan(5_000);
    expect(countOpaqueHexPixels(rgba1024, [0x14b8a6])).toBeGreaterThan(200);
    expect(countOpaqueHexPixels(rgba1024, [0xf2ccb0])).toBeGreaterThan(100);

    // At 16 and 32 the tiny avatar is omitted so the house silhouette stays readable.
    expect(countOpaqueHexPixels(renderAppIconRgba(16), [0x14b8a6])).toBe(0);
    expect(countOpaqueHexPixels(renderAppIconRgba(32), [0x14b8a6])).toBe(0);
  });

  it("is deterministic across repeated renders and rejects invalid sizes", () => {
    const first = renderAppIconRgba(64);
    const second = renderAppIconRgba(64);
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true);

    expect(() => renderAppIconRgba(0)).toThrow();
    expect(() => renderAppIconRgba(-16)).toThrow();
    expect(() => renderAppIconRgba(32.5)).toThrow();
  });
});

describe("committed app icon PNGs and icns", () => {
  it("matches freshly encoded deterministic RGBA PNGs byte-for-byte for every size", async () => {
    for (const size of APP_ICON_SIZES) {
      const expectedPng = encodeRgbaPng(size, size, renderAppIconRgba(size));
      expect(expectedPng.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
      expect(expectedPng.subarray(12, 16).toString("ascii")).toBe("IHDR");
      expect(expectedPng.readUInt32BE(16)).toBe(size);
      expect(expectedPng.readUInt32BE(20)).toBe(size);
      expect(expectedPng[24]).toBe(8);
      expect(expectedPng[25]).toBe(6);

      const committedPath = resolve(REPO_ROOT, "assets", "app", appIconPngFilename(size));
      const committedBytes = await readFile(committedPath);
      expect(committedBytes.equals(expectedPng)).toBe(true);
    }
  });

  it("commits a valid macOS icon.icns bundle", async () => {
    const icnsPath = resolve(REPO_ROOT, "assets", "app", APP_ICON_ICNS_FILENAME);
    const icnsBytes = await readFile(icnsPath);
    expect(icnsBytes.length).toBeGreaterThan(1000);
    expect(icnsBytes.subarray(0, 4).toString("ascii")).toBe("icns");
    expect(icnsBytes.readUInt32BE(4)).toBe(icnsBytes.length);
  });
});
