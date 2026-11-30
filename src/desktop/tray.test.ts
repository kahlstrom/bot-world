import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { buildTrayMenuModel, resolveTrayIconPaths } from "./tray.ts";

function parseSimpleRgbaPng(filePath: string): {
  readonly width: number;
  readonly height: number;
  readonly colorType: number;
  readonly bitDepth: number;
  readonly pixels: Buffer;
} {
  const bytes = readFileSync(filePath);
  const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  expect(bytes.subarray(0, 8).equals(pngSig)).toBe(true);

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];

  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const data = bytes.subarray(dataStart, dataEnd);

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8] ?? 0;
      colorType = data[9] ?? 0;
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  const raw = inflateSync(Buffer.concat(idatChunks));
  const pixels = Buffer.alloc(width * height * 4);
  const stride = width * 4;
  for (let y = 0; y < height; y += 1) {
    const filterType = raw[y * (stride + 1)];
    expect(filterType).toBe(0);
    raw.copy(pixels, y * stride, y * (stride + 1) + 1, (y + 1) * (stride + 1));
  }

  return { width, height, colorType, bitDepth, pixels };
}

describe("buildTrayMenuModel", () => {
  it("shows Hide Bot World and enabled Open at login when packaged and visible", () => {
    const items = buildTrayMenuModel({
      isWindowVisible: true,
      isPackaged: true,
      openAtLogin: false,
    });

    expect(items).toEqual([
      {
        kind: "normal",
        id: "toggle-window",
        label: "Hide Bot World",
        enabled: true,
      },
      {
        kind: "checkbox",
        id: "toggle-open-at-login",
        label: "Open at login",
        checked: false,
        enabled: true,
        toolTip: "Start Bot World automatically when you log in",
      },
      { kind: "separator" },
      {
        kind: "normal",
        id: "quit",
        label: "Quit Bot World",
        enabled: true,
      },
    ]);
  });

  it("shows Show Bot World and checked Open at login when hidden and opted in", () => {
    const items = buildTrayMenuModel({
      isWindowVisible: false,
      isPackaged: true,
      openAtLogin: true,
    });

    expect(items[0]).toEqual({
      kind: "normal",
      id: "toggle-window",
      label: "Show Bot World",
      enabled: true,
    });
    expect(items[1]).toMatchObject({
      kind: "checkbox",
      id: "toggle-open-at-login",
      label: "Open at login",
      checked: true,
      enabled: true,
    });
  });

  it("disables and unchecks Open at login with an explanatory label/tooltip when unpackaged", () => {
    const items = buildTrayMenuModel({
      isWindowVisible: true,
      isPackaged: false,
      openAtLogin: true,
    });

    expect(items[1]).toEqual({
      kind: "checkbox",
      id: "toggle-open-at-login",
      label: "Open at login (packaged app only)",
      checked: false,
      enabled: false,
      toolTip: "Only available in the packaged Bot World app",
    });
  });
});

describe("resolveTrayIconPaths and committed template assets", () => {
  it("resolves 1x and 2x template icon paths inside appPath", () => {
    expect(resolveTrayIconPaths("/tmp/Bot World.app/Contents/Resources/app.asar")).toEqual({
      icon1x: "/tmp/Bot World.app/Contents/Resources/app.asar/assets/app/trayTemplate.png",
      icon2x: "/tmp/Bot World.app/Contents/Resources/app.asar/assets/app/trayTemplate@2x.png",
    });
  });

  it("commits valid 16x16 and 32x32 monochrome RGBA template PNGs", () => {
    const paths = resolveTrayIconPaths(resolve("."));
    const checks: readonly { readonly path: string; readonly size: number }[] = [
      { path: paths.icon1x, size: 16 },
      { path: paths.icon2x, size: 32 },
    ];

    for (const check of checks) {
      const png = parseSimpleRgbaPng(check.path);
      expect(png.width).toBe(check.size);
      expect(png.height).toBe(check.size);
      expect(png.bitDepth).toBe(8);
      expect(png.colorType).toBe(6);

      let opaqueCount = 0;
      let transparentCount = 0;
      for (let i = 0; i < png.pixels.length; i += 4) {
        const r = png.pixels[i] ?? 0;
        const g = png.pixels[i + 1] ?? 0;
        const b = png.pixels[i + 2] ?? 0;
        const a = png.pixels[i + 3] ?? 0;
        if (a > 0) {
          opaqueCount += 1;
          expect(r).toBe(0);
          expect(g).toBe(0);
          expect(b).toBe(0);
        } else {
          transparentCount += 1;
        }
      }
      expect(opaqueCount).toBeGreaterThan(0);
      expect(transparentCount).toBeGreaterThan(0);
    }
  });
});
