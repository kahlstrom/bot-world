import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { AVATAR_BUILDS, AVATAR_RACES, AVATAR_SEXES } from "../shared/avatar.ts";
import {
  AVATAR_COLOR_KEY_RAMPS,
  AVATAR_SPRITE_ANCHOR,
  AVATAR_SPRITE_DIRECTION,
  AVATAR_SPRITE_FOOT,
  AVATAR_SPRITE_FRAME,
  AVATAR_SPRITE_HEIGHT_SCALE,
  AVATAR_SPRITE_POSE,
  AVATAR_SPRITE_SCALE_MODE,
  COLOR_KEY_CHANNELS,
  COLOR_KEY_SHADE_COUNT,
  formatAvatarBodyId,
  formatAvatarSpriteFileName,
  type AvatarBodyKey,
} from "./avatarArtSpec.ts";
import {
  AVATAR_SPRITE_MANIFEST,
  AvatarSpriteManifestError,
  createAvatarSpriteLoader,
  createNearestAvatarTexture,
  indexAvatarAssetUrls,
  loadAvatarSprite,
  parseAvatarSpriteManifest,
  resolveAvatarSprite,
  type AvatarSpriteLoader,
  type AvatarSpriteManifest,
  type ResolveAvatarSpriteOptions,
  type RgbaImageData,
} from "./avatarSprites.ts";

const FIXTURE_DIR = join(process.cwd(), "test", "fixtures", "avatars");

const FIXTURE_AVATAR_GLOB: Readonly<Record<string, string>> = import.meta.glob<string>(
  "../../test/fixtures/avatars/*.png",
  {
    eager: true,
    import: "default",
    query: "?url",
  },
);

const activeServers: Server[] = [];
const activeLoaders: AvatarSpriteLoader[] = [];

afterEach(async () => {
  while (activeLoaders.length > 0) {
    activeLoaders.pop()?.destroy();
  }
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) {
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    }
  }
});

function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const lengthBytes = Buffer.alloc(4);
  lengthBytes.writeUInt32BE(data.byteLength, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBytes = Buffer.alloc(4);
  crcBytes.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lengthBytes, typeBytes, data, crcBytes]);
}

function encodeFilterByte(
  filterType: number,
  cur: number,
  a: number,
  b: number,
  c: number,
): number {
  if (filterType === 1) {
    return (cur - a) & 0xff;
  }
  if (filterType === 2) {
    return (cur - b) & 0xff;
  }
  if (filterType === 3) {
    return (cur - ((a + b) >> 1)) & 0xff;
  }
  if (filterType === 4) {
    const guess = a + b - c;
    const da = Math.abs(guess - a);
    const db = Math.abs(guess - b);
    const dc = Math.abs(guess - c);
    const predictor = da <= db && da <= dc ? a : db <= dc ? b : c;
    return (cur - predictor) & 0xff;
  }
  return cur;
}

function encodeSyntheticPng(options: {
  readonly width: number;
  readonly height: number;
  readonly colorType: 2 | 3 | 6;
  readonly rawPixels: Uint8Array;
  readonly filterMode?: "none" | "cycle-all";
  readonly palette?: Uint8Array;
  readonly transparency?: Uint8Array;
}): Buffer {
  const { width, height, colorType, rawPixels, filterMode = "none", palette, transparency } =
    options;
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const stride = width * bpp;
  const scanlines = Buffer.alloc(height * (stride + 1));

  for (let y = 0; y < height; y += 1) {
    const filterType = filterMode === "cycle-all" ? y % 5 : 0;
    const dstRow = y * (stride + 1);
    const srcRow = y * stride;
    const prevRow = (y - 1) * stride;
    scanlines[dstRow] = filterType;

    for (let x = 0; x < stride; x += 1) {
      const cur = rawPixels[srcRow + x] ?? 0;
      const a = x >= bpp ? (rawPixels[srcRow + x - bpp] ?? 0) : 0;
      const b = y > 0 ? (rawPixels[prevRow + x] ?? 0) : 0;
      const c = y > 0 && x >= bpp ? (rawPixels[prevRow + x - bpp] ?? 0) : 0;
      scanlines[dstRow + 1 + x] = encodeFilterByte(filterType, cur, a, b, c);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const chunks: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makePngChunk("IHDR", ihdr),
  ];
  if (palette !== undefined) {
    chunks.push(makePngChunk("PLTE", palette));
  }
  if (transparency !== undefined) {
    chunks.push(makePngChunk("tRNS", transparency));
  }
  chunks.push(makePngChunk("IDAT", deflateSync(scanlines)));
  chunks.push(makePngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

async function startFixtureServer(
  handler: (pathname: string) => Promise<{
    readonly status: number;
    readonly body: Buffer;
    readonly contentType?: string;
  }>,
): Promise<{ readonly baseUrl: string; readonly requests: string[] }> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    requests.push(pathname);
    handler(pathname)
      .then((result) => {
        res.writeHead(result.status, {
          "Content-Type": result.contentType ?? "image/png",
          "Content-Length": result.body.byteLength,
        });
        res.end(result.body);
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "Server error";
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end(message);
      });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.once("listening", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
    server.listen(0, "127.0.0.1");
  });

  activeServers.push(server);
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Failed to bind fixture HTTP server");
  }
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests };
}

function cloneManifestJson(): Record<string, unknown> {
  return {
    frame: { ...AVATAR_SPRITE_MANIFEST.frame },
    foot: { ...AVATAR_SPRITE_MANIFEST.foot },
    direction: AVATAR_SPRITE_MANIFEST.direction,
    colorKeys: {
      skin: [...AVATAR_SPRITE_MANIFEST.colorKeys.skin],
      hair: [...AVATAR_SPRITE_MANIFEST.colorKeys.hair],
      clothing: [...AVATAR_SPRITE_MANIFEST.colorKeys.clothing],
    },
    bodies: { ...AVATAR_SPRITE_MANIFEST.bodies },
  };
}

describe("avatar art spec constants", () => {
  it("exports the settled frame, foot, direction, sampling, height scale, and 4-shade color-key ramps", () => {
    expect(AVATAR_SPRITE_FRAME).toEqual({ width: 64, height: 80 });
    expect(AVATAR_SPRITE_FOOT).toEqual({ x: 32, y: 74 });
    expect(AVATAR_SPRITE_ANCHOR).toEqual({ x: 0.5, y: 0.925 });
    expect(AVATAR_SPRITE_POSE).toBe("idle");
    expect(AVATAR_SPRITE_DIRECTION).toBe("se");
    expect(AVATAR_SPRITE_SCALE_MODE).toBe("nearest");
    expect(AVATAR_SPRITE_HEIGHT_SCALE).toEqual({
      short: 0.86,
      medium: 1.0,
      tall: 1.16,
    });

    expect(COLOR_KEY_CHANNELS).toEqual(["skin", "hair", "clothing"]);
    expect(COLOR_KEY_SHADE_COUNT).toBe(4);
    expect(AVATAR_COLOR_KEY_RAMPS).toEqual({
      skin: ["#C8FF80", "#88E000", "#50A000", "#306000"],
      hair: ["#FF80FF", "#E000E0", "#A000A0", "#600060"],
      clothing: ["#80FFFF", "#00C8C8", "#008080", "#004040"],
    });

    const uniqueColors = new Set([
      ...AVATAR_COLOR_KEY_RAMPS.skin,
      ...AVATAR_COLOR_KEY_RAMPS.hair,
      ...AVATAR_COLOR_KEY_RAMPS.clothing,
    ]);
    expect(uniqueColors.size).toBe(12);
  });
});

describe("avatar sprite manifest", () => {
  it("maps all 18 race x sex x build combinations to {race}-{sex}-{build}-idle-se.png preserving dark-elf hyphen", () => {
    const expectedEntries: Array<{
      readonly body: AvatarBodyKey;
      readonly id: string;
      readonly fileName: string;
    }> = [
      {
        body: { race: "human", sex: "female", build: "slim" },
        id: "human-female-slim",
        fileName: "human-female-slim-idle-se.png",
      },
      {
        body: { race: "human", sex: "female", build: "medium" },
        id: "human-female-medium",
        fileName: "human-female-medium-idle-se.png",
      },
      {
        body: { race: "human", sex: "female", build: "stocky" },
        id: "human-female-stocky",
        fileName: "human-female-stocky-idle-se.png",
      },
      {
        body: { race: "human", sex: "male", build: "slim" },
        id: "human-male-slim",
        fileName: "human-male-slim-idle-se.png",
      },
      {
        body: { race: "human", sex: "male", build: "medium" },
        id: "human-male-medium",
        fileName: "human-male-medium-idle-se.png",
      },
      {
        body: { race: "human", sex: "male", build: "stocky" },
        id: "human-male-stocky",
        fileName: "human-male-stocky-idle-se.png",
      },
      {
        body: { race: "dark-elf", sex: "female", build: "slim" },
        id: "dark-elf-female-slim",
        fileName: "dark-elf-female-slim-idle-se.png",
      },
      {
        body: { race: "dark-elf", sex: "female", build: "medium" },
        id: "dark-elf-female-medium",
        fileName: "dark-elf-female-medium-idle-se.png",
      },
      {
        body: { race: "dark-elf", sex: "female", build: "stocky" },
        id: "dark-elf-female-stocky",
        fileName: "dark-elf-female-stocky-idle-se.png",
      },
      {
        body: { race: "dark-elf", sex: "male", build: "slim" },
        id: "dark-elf-male-slim",
        fileName: "dark-elf-male-slim-idle-se.png",
      },
      {
        body: { race: "dark-elf", sex: "male", build: "medium" },
        id: "dark-elf-male-medium",
        fileName: "dark-elf-male-medium-idle-se.png",
      },
      {
        body: { race: "dark-elf", sex: "male", build: "stocky" },
        id: "dark-elf-male-stocky",
        fileName: "dark-elf-male-stocky-idle-se.png",
      },
      {
        body: { race: "dwarf", sex: "female", build: "slim" },
        id: "dwarf-female-slim",
        fileName: "dwarf-female-slim-idle-se.png",
      },
      {
        body: { race: "dwarf", sex: "female", build: "medium" },
        id: "dwarf-female-medium",
        fileName: "dwarf-female-medium-idle-se.png",
      },
      {
        body: { race: "dwarf", sex: "female", build: "stocky" },
        id: "dwarf-female-stocky",
        fileName: "dwarf-female-stocky-idle-se.png",
      },
      {
        body: { race: "dwarf", sex: "male", build: "slim" },
        id: "dwarf-male-slim",
        fileName: "dwarf-male-slim-idle-se.png",
      },
      {
        body: { race: "dwarf", sex: "male", build: "medium" },
        id: "dwarf-male-medium",
        fileName: "dwarf-male-medium-idle-se.png",
      },
      {
        body: { race: "dwarf", sex: "male", build: "stocky" },
        id: "dwarf-male-stocky",
        fileName: "dwarf-male-stocky-idle-se.png",
      },
    ];

    expect(expectedEntries).toHaveLength(
      AVATAR_RACES.length * AVATAR_SEXES.length * AVATAR_BUILDS.length,
    );
    expect(Object.keys(AVATAR_SPRITE_MANIFEST.bodies)).toHaveLength(18);
    expect(AVATAR_SPRITE_MANIFEST.frame).toEqual(AVATAR_SPRITE_FRAME);
    expect(AVATAR_SPRITE_MANIFEST.foot).toEqual(AVATAR_SPRITE_FOOT);
    expect(AVATAR_SPRITE_MANIFEST.direction).toBe(AVATAR_SPRITE_DIRECTION);
    expect(AVATAR_SPRITE_MANIFEST.colorKeys).toEqual(AVATAR_COLOR_KEY_RAMPS);

    for (const expected of expectedEntries) {
      const id = formatAvatarBodyId(expected.body);
      expect(id).toBe(expected.id);
      expect(formatAvatarSpriteFileName(expected.body)).toBe(expected.fileName);

      const entry = AVATAR_SPRITE_MANIFEST.bodies[id];
      expect(entry).toEqual({
        id: expected.id,
        race: expected.body.race,
        sex: expected.body.sex,
        build: expected.body.build,
        fileName: expected.fileName,
      });
    }
  });

  it("fails loudly on bad or incomplete manifests", () => {
    expect(() => parseAvatarSpriteManifest(null)).toThrow(AvatarSpriteManifestError);
    expect(() => parseAvatarSpriteManifest([])).toThrow(AvatarSpriteManifestError);
    expect(() => parseAvatarSpriteManifest({})).toThrow(AvatarSpriteManifestError);

    const extraTopLevel = cloneManifestJson();
    extraTopLevel.extra = true;
    expect(() => parseAvatarSpriteManifest(extraTopLevel)).toThrow(AvatarSpriteManifestError);

    const wrongFrame = cloneManifestJson();
    wrongFrame.frame = { width: 64, height: 64 };
    expect(() => parseAvatarSpriteManifest(wrongFrame)).toThrow(AvatarSpriteManifestError);

    const wrongFoot = cloneManifestJson();
    wrongFoot.foot = { x: 32, y: 70 };
    expect(() => parseAvatarSpriteManifest(wrongFoot)).toThrow(AvatarSpriteManifestError);

    const wrongDirection = cloneManifestJson();
    wrongDirection.direction = "sw";
    expect(() => parseAvatarSpriteManifest(wrongDirection)).toThrow(AvatarSpriteManifestError);

    const shortRamp = cloneManifestJson();
    shortRamp.colorKeys = {
      ...AVATAR_COLOR_KEY_RAMPS,
      skin: ["#C8FF80", "#88E000", "#50A000"],
    };
    expect(() => parseAvatarSpriteManifest(shortRamp)).toThrow(AvatarSpriteManifestError);

    const wrongRampColor = cloneManifestJson();
    wrongRampColor.colorKeys = {
      ...AVATAR_COLOR_KEY_RAMPS,
      hair: ["#FF80FF", "#E000E0", "#A000A0", "#112233"],
    };
    expect(() => parseAvatarSpriteManifest(wrongRampColor)).toThrow(AvatarSpriteManifestError);

    const lowercaseRampColor = cloneManifestJson();
    lowercaseRampColor.colorKeys = {
      ...AVATAR_COLOR_KEY_RAMPS,
      clothing: ["#80ffff", "#00C8C8", "#008080", "#004040"],
    };
    expect(() => parseAvatarSpriteManifest(lowercaseRampColor)).toThrow(AvatarSpriteManifestError);

    const missingChannel = cloneManifestJson();
    missingChannel.colorKeys = {
      skin: AVATAR_COLOR_KEY_RAMPS.skin,
      hair: AVATAR_COLOR_KEY_RAMPS.hair,
    };
    expect(() => parseAvatarSpriteManifest(missingChannel)).toThrow(AvatarSpriteManifestError);

    const incompleteBodies = cloneManifestJson();
    const bodiesCopy: Record<string, unknown> = { ...AVATAR_SPRITE_MANIFEST.bodies };
    delete bodiesCopy["dark-elf-male-stocky"];
    incompleteBodies.bodies = bodiesCopy;
    expect(() => parseAvatarSpriteManifest(incompleteBodies)).toThrow(AvatarSpriteManifestError);

    const extraBody = cloneManifestJson();
    extraBody.bodies = {
      ...AVATAR_SPRITE_MANIFEST.bodies,
      "orc-male-stocky": {
        id: "orc-male-stocky",
        race: "orc",
        sex: "male",
        build: "stocky",
        fileName: "orc-male-stocky-idle-se.png",
      },
    };
    expect(() => parseAvatarSpriteManifest(extraBody)).toThrow(AvatarSpriteManifestError);

    const badDarkElfFileName = cloneManifestJson();
    badDarkElfFileName.bodies = {
      ...AVATAR_SPRITE_MANIFEST.bodies,
      "dark-elf-female-medium": {
        id: "dark-elf-female-medium",
        race: "dark-elf",
        sex: "female",
        build: "medium",
        fileName: "dark_elf-female-medium-idle-se.png",
      },
    };
    expect(() => parseAvatarSpriteManifest(badDarkElfFileName)).toThrow(AvatarSpriteManifestError);

    const badRuntimeManifest: AvatarSpriteManifest = {
      ...AVATAR_SPRITE_MANIFEST,
      frame: { width: 64, height: 64 },
    };
    expect(() =>
      resolveAvatarSprite(
        { race: "human", sex: "female", build: "medium" },
        { manifest: badRuntimeManifest },
      ),
    ).toThrow(AvatarSpriteManifestError);
    expect(() => createAvatarSpriteLoader({ manifest: badRuntimeManifest })).toThrow(
      AvatarSpriteManifestError,
    );
  });
});

describe("resolveAvatarSprite", () => {
  it("resolves present fixture PNGs and returns null without throwing when a body file is missing", () => {
    const fixtureAssets = indexAvatarAssetUrls(FIXTURE_AVATAR_GLOB);
    expect(fixtureAssets.has("human-female-medium-idle-se.png")).toBe(true);
    expect(fixtureAssets.has("dark-elf-female-medium-idle-se.png")).toBe(true);

    const human = resolveAvatarSprite(
      { race: "human", sex: "female", build: "medium" },
      { assets: FIXTURE_AVATAR_GLOB },
    );
    expect(human).not.toBeNull();
    expect(human?.id).toBe("human-female-medium");
    expect(human?.fileName).toBe("human-female-medium-idle-se.png");
    expect(human?.frame).toEqual(AVATAR_SPRITE_FRAME);
    expect(human?.foot).toEqual(AVATAR_SPRITE_FOOT);
    expect(human?.anchor).toEqual(AVATAR_SPRITE_ANCHOR);
    expect(human?.direction).toBe("se");
    expect(human?.colorKeys).toEqual(AVATAR_COLOR_KEY_RAMPS);
    expect(human?.url.length).toBeGreaterThan(0);

    const darkElf = resolveAvatarSprite(
      { race: "dark-elf", sex: "female", build: "medium" },
      { assets: fixtureAssets },
    );
    expect(darkElf?.id).toBe("dark-elf-female-medium");
    expect(darkElf?.fileName).toBe("dark-elf-female-medium-idle-se.png");

    const missingDwarf = resolveAvatarSprite(
      { race: "dwarf", sex: "male", build: "stocky" },
      { assets: fixtureAssets },
    );
    expect(missingDwarf).toBeNull();
  });

  it("returns null against an empty asset map for procedural fallback and resolves all 18 bundled assets/avatars sprites", () => {
    expect(
      resolveAvatarSprite(
        { race: "human", sex: "female", build: "medium" },
        { assets: new Map() },
      ),
    ).toBeNull();

    for (const race of AVATAR_RACES) {
      for (const sex of AVATAR_SEXES) {
        for (const build of AVATAR_BUILDS) {
          const resolved = resolveAvatarSprite({ race, sex, build });
          expect(resolved).not.toBeNull();
          expect(resolved?.fileName).toBe(formatAvatarSpriteFileName({ race, sex, build }));
        }
      }
    }
  });
});

async function startAvatarDirServer(): Promise<{
  readonly baseUrl: string;
  readonly requests: string[];
}> {
  return await startFixtureServer(async (pathname) => {
    const fileName = pathname.replace(/^\//, "");
    try {
      const body = await readFile(join(FIXTURE_DIR, fileName));
      return { status: 200, body };
    } catch {
      return { status: 404, body: Buffer.from("Not found"), contentType: "text/plain" };
    }
  });
}

describe("avatar sprite loader and nearest-neighbor textures", () => {
  it("loads fixture PNGs into nearest-neighbor Pixi textures with exact RGBA pixels and foot anchor", async () => {
    const server = await startAvatarDirServer();

    const options: ResolveAvatarSpriteOptions = {
      assets: {
        "human-female-medium-idle-se.png": `${server.baseUrl}/human-female-medium-idle-se.png`,
        "dark-elf-female-medium-idle-se.png": `${server.baseUrl}/dark-elf-female-medium-idle-se.png`,
        "dwarf-male-stocky-idle-se.png": `${server.baseUrl}/dwarf-male-stocky-idle-se.png`,
      },
    };

    const human = await loadAvatarSprite(
      { race: "human", sex: "female", build: "medium" },
      options,
    );
    expect(human).not.toBeNull();
    if (human === null) {
      return;
    }

    try {
      expect(human.id).toBe("human-female-medium");
      expect(human.fileName).toBe("human-female-medium-idle-se.png");
      expect(human.texture.width).toBe(64);
      expect(human.texture.height).toBe(80);
      expect(human.texture.source.scaleMode).toBe("nearest");
      expect(human.texture.source.style.scaleMode).toBe("nearest");
      expect(human.texture.defaultAnchor?.x).toBeCloseTo(0.5, 6);
      expect(human.texture.defaultAnchor?.y).toBeCloseTo(0.925, 6);
      expect(human.rgba.byteLength).toBe(64 * 80 * 4);

      const pixelAt = (x: number, y: number): [number, number, number, number] => {
        const i = (y * 64 + x) * 4;
        return [
          human.rgba[i] ?? -1,
          human.rgba[i + 1] ?? -1,
          human.rgba[i + 2] ?? -1,
          human.rgba[i + 3] ?? -1,
        ];
      };

      expect(pixelAt(0, 0)).toEqual([0, 0, 0, 0]);
      expect(pixelAt(32, 12)).toEqual([0xff, 0x80, 0xff, 0xff]);
      expect(pixelAt(32, 20)).toEqual([0xc8, 0xff, 0x80, 0xff]);
      expect(pixelAt(32, 45)).toEqual([0x80, 0xff, 0xff, 0xff]);
      expect(pixelAt(31, 20)).toEqual([0x0f, 0x17, 0x2a, 0xff]);
      expect(pixelAt(32, 74)).toEqual([0x1e, 0x29, 0x3b, 0xff]);
    } finally {
      human.texture.destroy(true);
    }

    const darkElf = await loadAvatarSprite(
      { race: "dark-elf", sex: "female", build: "medium" },
      options,
    );
    expect(darkElf).not.toBeNull();
    if (darkElf !== null) {
      expect(darkElf.texture.source.scaleMode).toBe("nearest");
      const skinOffset = (20 * 64 + 32) * 4;
      expect(Array.from(darkElf.rgba.subarray(skinOffset, skinOffset + 4))).toEqual([
        0x88, 0xe0, 0x00, 0xff,
      ]);
      darkElf.texture.destroy(true);
    }

    // Missing file on disk returning 404 resolves to null rather than throwing.
    const missing404 = await loadAvatarSprite(
      { race: "dwarf", sex: "male", build: "stocky" },
      options,
    );
    expect(missing404).toBeNull();

    // Missing from asset map resolves to null without hitting HTTP.
    const requestsBeforeAbsent = server.requests.length;
    const absentFromIndex = await loadAvatarSprite(
      { race: "human", sex: "male", build: "slim" },
      options,
    );
    expect(absentFromIndex).toBeNull();
    expect(server.requests.length).toBe(requestsBeforeAbsent);
  });

  it("decodes all PNG scanline filters (0-4) as well as RGB and indexed PNGs", async () => {
    const rgbaPixels = new Uint8Array(64 * 80 * 4);
    for (let y = 0; y < 80; y += 1) {
      for (let x = 0; x < 64; x += 1) {
        const i = (y * 64 + x) * 4;
        rgbaPixels[i] = (x * 4) & 0xff;
        rgbaPixels[i + 1] = (y * 3) & 0xff;
        rgbaPixels[i + 2] = (x + y) & 0xff;
        rgbaPixels[i + 3] = x === 0 && y === 0 ? 0 : 255;
      }
    }
    const filteredRgbaPng = encodeSyntheticPng({
      width: 64,
      height: 80,
      colorType: 6,
      rawPixels: rgbaPixels,
      filterMode: "cycle-all",
    });

    const rgbPixels = new Uint8Array(64 * 80 * 3);
    rgbPixels[0] = 0xc8;
    rgbPixels[1] = 0xff;
    rgbPixels[2] = 0x80;
    const rgbPng = encodeSyntheticPng({
      width: 64,
      height: 80,
      colorType: 2,
      rawPixels: rgbPixels,
    });

    const indexedPixels = new Uint8Array(64 * 80);
    indexedPixels[0] = 0;
    indexedPixels[1] = 1;
    const indexedPng = encodeSyntheticPng({
      width: 64,
      height: 80,
      colorType: 3,
      rawPixels: indexedPixels,
      palette: new Uint8Array([0x00, 0x00, 0x00, 0x80, 0xff, 0xff]),
      transparency: new Uint8Array([0x00, 0xff]),
    });

    const server = await startFixtureServer(async (pathname) => {
      if (pathname === "/human-female-slim-idle-se.png") {
        return { status: 200, body: filteredRgbaPng };
      }
      if (pathname === "/human-male-medium-idle-se.png") {
        return { status: 200, body: rgbPng };
      }
      if (pathname === "/dwarf-female-stocky-idle-se.png") {
        return { status: 200, body: indexedPng };
      }
      return { status: 404, body: Buffer.alloc(0) };
    });

    const assets = {
      "human-female-slim-idle-se.png": `${server.baseUrl}/human-female-slim-idle-se.png`,
      "human-male-medium-idle-se.png": `${server.baseUrl}/human-male-medium-idle-se.png`,
      "dwarf-female-stocky-idle-se.png": `${server.baseUrl}/dwarf-female-stocky-idle-se.png`,
    };

    const filtered = await loadAvatarSprite(
      { race: "human", sex: "female", build: "slim" },
      { assets },
    );
    expect(filtered?.rgba).toEqual(rgbaPixels);
    filtered?.texture.destroy(true);

    const rgb = await loadAvatarSprite(
      { race: "human", sex: "male", build: "medium" },
      { assets },
    );
    expect(Array.from(rgb?.rgba.subarray(0, 4) ?? [])).toEqual([0xc8, 0xff, 0x80, 0xff]);
    rgb?.texture.destroy(true);

    const indexed = await loadAvatarSprite(
      { race: "dwarf", sex: "female", build: "stocky" },
      { assets },
    );
    expect(Array.from(indexed?.rgba.subarray(0, 8) ?? [])).toEqual([
      0x00, 0x00, 0x00, 0x00, 0x80, 0xff, 0xff, 0xff,
    ]);
    indexed?.texture.destroy(true);
  });

  it("fails loudly on wrong sprite dimensions, corrupt PNGs, and HTTP 500 errors", async () => {
    const wrongSizePng = encodeSyntheticPng({
      width: 32,
      height: 32,
      colorType: 6,
      rawPixels: new Uint8Array(32 * 32 * 4),
    });

    const server = await startFixtureServer(async (pathname) => {
      if (pathname === "/human-female-slim-idle-se.png") {
        return { status: 200, body: wrongSizePng };
      }
      if (pathname === "/human-female-stocky-idle-se.png") {
        return { status: 200, body: Buffer.from("not-a-png") };
      }
      return { status: 500, body: Buffer.from("boom"), contentType: "text/plain" };
    });

    const assets = {
      "human-female-slim-idle-se.png": `${server.baseUrl}/human-female-slim-idle-se.png`,
      "human-female-stocky-idle-se.png": `${server.baseUrl}/human-female-stocky-idle-se.png`,
      "human-male-stocky-idle-se.png": `${server.baseUrl}/human-male-stocky-idle-se.png`,
    };

    await expect(
      loadAvatarSprite({ race: "human", sex: "female", build: "slim" }, { assets }),
    ).rejects.toThrow(/32x32.*64x80/);

    await expect(
      loadAvatarSprite({ race: "human", sex: "female", build: "stocky" }, { assets }),
    ).rejects.toThrow(/Invalid PNG/);

    await expect(
      loadAvatarSprite({ race: "human", sex: "male", build: "stocky" }, { assets }),
    ).rejects.toThrow(/HTTP 500/);
  });

  it("deduplicates concurrent loads, caches misses, and destroys textures on loader.destroy()", async () => {
    const server = await startAvatarDirServer();

    const loader = createAvatarSpriteLoader({
      assets: {
        "human-female-medium-idle-se.png": `${server.baseUrl}/human-female-medium-idle-se.png`,
        "dwarf-male-slim-idle-se.png": `${server.baseUrl}/dwarf-male-slim-idle-se.png`,
      },
    });
    activeLoaders.push(loader);

    const [first, second] = await Promise.all([
      loader.load({ race: "human", sex: "female", build: "medium" }),
      loader.load({ race: "human", sex: "female", build: "medium" }),
    ]);
    expect(first).not.toBeNull();
    expect(first).toBe(second);
    expect(server.requests.filter((r) => r === "/human-female-medium-idle-se.png")).toHaveLength(1);

    const cached = await loader.load({ race: "human", sex: "female", build: "medium" });
    expect(cached).toBe(first);
    expect(server.requests.filter((r) => r === "/human-female-medium-idle-se.png")).toHaveLength(1);

    const miss1 = await loader.load({ race: "dwarf", sex: "male", build: "slim" });
    const miss2 = await loader.load({ race: "dwarf", sex: "male", build: "slim" });
    expect(miss1).toBeNull();
    expect(miss2).toBeNull();
    expect(server.requests.filter((r) => r === "/dwarf-male-slim-idle-se.png")).toHaveLength(1);

    loader.destroy();
    expect(first?.texture.destroyed).toBe(true);
    await expect(
      loader.load({ race: "human", sex: "female", build: "medium" }),
    ).rejects.toThrow(/destroyed/);
  });

  it("creates nearest-neighbor textures directly and validates RGBA buffer bounds", () => {
    const image: RgbaImageData = {
      width: 64,
      height: 80,
      data: new Uint8ClampedArray(64 * 80 * 4),
    };
    const texture = createNearestAvatarTexture(image, { label: "remapped-test" });
    try {
      expect(texture.source.scaleMode).toBe("nearest");
      expect(texture.source.style.scaleMode).toBe("nearest");
      expect(texture.width).toBe(64);
      expect(texture.height).toBe(80);
      expect(texture.defaultAnchor?.x).toBeCloseTo(0.5, 6);
      expect(texture.defaultAnchor?.y).toBeCloseTo(0.925, 6);
    } finally {
      texture.destroy(true);
    }

    expect(() =>
      createNearestAvatarTexture({ width: 0, height: 80, data: new Uint8Array(0) }),
    ).toThrow(/width/);
    expect(() =>
      createNearestAvatarTexture({ width: 64, height: 80, data: new Uint8Array(10) }),
    ).toThrow(/byte length/);
  });
});
