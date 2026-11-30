import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { BufferImageSource } from "pixi.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AVATAR_BUILDS,
  AVATAR_HEIGHTS,
  AVATAR_RACES,
  AVATAR_SEXES,
  type AvatarAppearance,
} from "../shared/avatar.ts";
import {
  AVATAR_COLOR_KEY_RAMPS,
  AVATAR_SPRITE_ANCHOR,
  AVATAR_SPRITE_FOOT,
  AVATAR_SPRITE_FRAME,
  AVATAR_SPRITE_HEIGHT_SCALE,
  AVATAR_SPRITE_RACE_TARGET_HEIGHT,
  AVATAR_SPRITE_SCALE_MODE,
  formatAvatarBodyId,
  formatAvatarSpriteFileName,
  type AvatarBodyKey,
} from "./avatarArtSpec.ts";
import { avatarFootY, createAvatarLayers, drawAvatar } from "./avatarDraw.ts";
import { resolveAvatarTargetRamps } from "./avatarPalette.ts";
import {
  computeAvatarSpriteMetrics,
  computeAvatarSpriteScale,
  createAvatarSpriteCache,
  formatAvatarTextureKey,
  measureSpriteOpaqueBounds,
} from "./avatarSpriteCache.ts";
import {
  AVATAR_SPRITE_MANIFEST,
  createAvatarSpriteLoader,
  createNearestAvatarTexture,
  type AvatarSpriteLoader,
  type LoadedAvatarSprite,
} from "./avatarSprites.ts";

const REAL_ASSETS_DIR = join(process.cwd(), "assets", "avatars");

const activeResources: { destroy: () => void }[] = [];

afterEach(() => {
  while (activeResources.length > 0) {
    activeResources.pop()?.destroy();
  }
});

function parseHexRgb(hex: string): readonly [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function makeSyntheticBodySprite(options: {
  readonly body: AvatarBodyKey;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY?: number;
}): LoadedAvatarSprite {
  const { body, minX, maxX, minY } = options;
  const maxY = options.maxY ?? AVATAR_SPRITE_FOOT.y;
  const { width, height } = AVATAR_SPRITE_FRAME;
  const rgba = new Uint8Array(width * height * 4);

  const skinMid = parseHexRgb(AVATAR_COLOR_KEY_RAMPS.skin[1]);
  const hairMid = parseHexRgb(AVATAR_COLOR_KEY_RAMPS.hair[1]);
  const clothingMid = parseHexRgb(AVATAR_COLOR_KEY_RAMPS.clothing[1]);

  const setPixel = (x: number, y: number, rgb: readonly [number, number, number]): void => {
    const offset = (y * width + x) * 4;
    rgba[offset] = rgb[0];
    rgba[offset + 1] = rgb[1];
    rgba[offset + 2] = rgb[2];
    rgba[offset + 3] = 255;
  };

  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      if (y === minY) {
        setPixel(x, y, hairMid);
      } else if (y === minY + 1) {
        setPixel(x, y, skinMid);
      } else {
        setPixel(x, y, clothingMid);
      }
    }
  }

  const id = formatAvatarBodyId(body);
  const fileName = formatAvatarSpriteFileName(body);
  const texture = createNearestAvatarTexture(
    { width, height, data: rgba },
    { label: id, foot: AVATAR_SPRITE_FOOT },
  );

  return {
    id,
    race: body.race,
    sex: body.sex,
    build: body.build,
    fileName,
    url: `synthetic://${fileName}`,
    frame: AVATAR_SPRITE_FRAME,
    foot: AVATAR_SPRITE_FOOT,
    anchor: AVATAR_SPRITE_ANCHOR,
    direction: "se",
    colorKeys: AVATAR_COLOR_KEY_RAMPS,
    rgba,
    texture,
  };
}

async function startAssetsServer(): Promise<{
  readonly assets: ReadonlyMap<string, string>;
  readonly close: () => Promise<void>;
}> {
  const server = createServer((req, res) => {
    const rawPath = req.url ?? "/";
    const fileName = rawPath.slice(rawPath.lastIndexOf("/") + 1);
    if (!/^[a-z0-9-]+\.png$/.test(fileName)) {
      res.writeHead(404);
      res.end();
      return;
    }
    try {
      const bytes = readFileSync(join(REAL_ASSETS_DIR, fileName));
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end(bytes);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected TCP address for assets server");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const assets = new Map<string, string>();
  for (const race of AVATAR_RACES) {
    for (const sex of AVATAR_SEXES) {
      for (const build of AVATAR_BUILDS) {
        const fileName = formatAvatarSpriteFileName({ race, sex, build });
        assets.set(fileName, `${baseUrl}/${fileName}`);
      }
    }
  }
  const close = async (): Promise<void> => {
    server.closeAllConnections();
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  };
  return { assets, close };
}

describe("avatar sprite height normalization and scale math", () => {
  it("defines the per-race inclusive top-to-foot pixel height targets in the art spec", () => {
    expect(AVATAR_SPRITE_RACE_TARGET_HEIGHT).toEqual({
      dwarf: 48,
      human: 54,
      "dark-elf": 58,
    });
  });

  it("excludes height from the texture cache key while distinguishing body and palette traits", () => {
    const base: AvatarAppearance = {
      race: "dark-elf",
      sex: "female",
      height: "short",
      build: "slim",
      hair: "silver",
      skin: "pale",
      clothing: "violet",
    };

    const medium: AvatarAppearance = { ...base, height: "medium" };
    const tall: AvatarAppearance = { ...base, height: "tall" };
    expect(formatAvatarTextureKey(base)).toBe("dark-elf-female-slim:pale:silver:violet");
    expect(formatAvatarTextureKey(medium)).toBe(formatAvatarTextureKey(base));
    expect(formatAvatarTextureKey(tall)).toBe(formatAvatarTextureKey(base));
    expect(formatAvatarTextureKey({ ...base, hair: "purple" })).not.toBe(
      formatAvatarTextureKey(base),
    );
    expect(formatAvatarTextureKey({ ...base, skin: "deep" })).not.toBe(
      formatAvatarTextureKey(base),
    );
    expect(formatAvatarTextureKey({ ...base, clothing: "crimson" })).not.toBe(
      formatAvatarTextureKey(base),
    );
    expect(formatAvatarTextureKey({ ...base, build: "stocky" })).not.toBe(
      formatAvatarTextureKey(base),
    );
  });

  it("measures inclusive opaque pixel bounds and computes top-to-foot height", () => {
    const empty = new Uint8Array(AVATAR_SPRITE_FRAME.width * AVATAR_SPRITE_FRAME.height * 4);
    expect(measureSpriteOpaqueBounds({ ...AVATAR_SPRITE_FRAME, data: empty })).toBeNull();

    const sprite = makeSyntheticBodySprite({
      body: { race: "dwarf", sex: "female", build: "slim" },
      minX: 19,
      maxX: 46,
      minY: 15,
      maxY: 74,
    });
    try {
      const bounds = measureSpriteOpaqueBounds({
        width: sprite.frame.width,
        height: sprite.frame.height,
        data: sprite.rgba,
      });
      expect(bounds).toEqual({
        minX: 19,
        maxX: 46,
        minY: 15,
        maxY: 74,
        topToFootHeight: 60,
      });
    } finally {
      sprite.texture.destroy(true);
    }

    expect(() =>
      measureSpriteOpaqueBounds({ width: 0, height: 80, data: new Uint8Array(0) }),
    ).toThrow(RangeError);
    expect(() =>
      measureSpriteOpaqueBounds({ width: 4, height: 4, data: new Uint8Array(8) }),
    ).toThrow(RangeError);
  });

  it("normalizes each race to its target pixel height and then applies short/medium/tall scale", () => {
    // Dwarf body with 60px raw height (e.g. dwarf-female-slim) scales down to 48px at medium.
    expect(computeAvatarSpriteScale("dwarf", "medium", 60)).toBeCloseTo(48 / 60, 8);
    expect(computeAvatarSpriteScale("dwarf", "short", 60)).toBeCloseTo((48 / 60) * 0.86, 8);
    expect(computeAvatarSpriteScale("dwarf", "tall", 60)).toBeCloseTo((48 / 60) * 1.16, 8);

    // Human body with 50px raw height scales up to 54px at medium.
    expect(computeAvatarSpriteScale("human", "medium", 50)).toBeCloseTo(54 / 50, 8);
    expect(computeAvatarSpriteScale("human", "short", 50)).toBeCloseTo((54 / 50) * 0.86, 8);
    expect(computeAvatarSpriteScale("human", "tall", 50)).toBeCloseTo((54 / 50) * 1.16, 8);

    // Dark-elf body with 58px raw height stays 1.0x at medium.
    expect(computeAvatarSpriteScale("dark-elf", "medium", 58)).toBeCloseTo(1.0, 8);
    expect(computeAvatarSpriteScale("dark-elf", "short", 58)).toBeCloseTo(0.86, 8);
    expect(computeAvatarSpriteScale("dark-elf", "tall", 58)).toBeCloseTo(1.16, 8);
    expect(computeAvatarSpriteScale("human", "medium", 54, 0.75)).toBeCloseTo(0.75, 8);
    expect(computeAvatarSpriteScale("dark-elf", "tall", 58, 0.5)).toBeCloseTo(0.58, 8);

    expect(() => computeAvatarSpriteScale("human", "medium", 0)).toThrow(RangeError);
    expect(() => computeAvatarSpriteScale("human", "medium", -10)).toThrow(RangeError);
    expect(() => computeAvatarSpriteScale("human", "medium", Number.NaN)).toThrow(RangeError);
    expect(() => computeAvatarSpriteScale("human", "medium", 54, 0)).toThrow(RangeError);
    expect(() => computeAvatarSpriteScale("human", "medium", 54, -1)).toThrow(RangeError);
    expect(() => computeAvatarSpriteScale("human", "medium", 54, Number.NaN)).toThrow(RangeError);
  });

  it("normalizes all 18 committed assets/avatars PNGs to exact per-race targets and preserves race ordering", async () => {
    const { assets, close } = await startAssetsServer();
    const loader = createAvatarSpriteLoader({ assets });
    activeResources.push(loader);

    try {
      const measuredHeights = new Map<string, number>();
      for (const race of AVATAR_RACES) {
        for (const sex of AVATAR_SEXES) {
          for (const build of AVATAR_BUILDS) {
            const loaded = await loader.load({ race, sex, build });
            expect(loaded, `Expected real asset for ${race}-${sex}-${build}`).not.toBeNull();
            if (loaded === null) {
              continue;
            }
            const bounds = measureSpriteOpaqueBounds(
              { width: loaded.frame.width, height: loaded.frame.height, data: loaded.rgba },
              loaded.foot,
            );
            expect(bounds).not.toBeNull();
            if (bounds === null) {
              continue;
            }
            expect(bounds.maxY).toBe(AVATAR_SPRITE_FOOT.y);
            expect(bounds.topToFootHeight).toBeGreaterThan(0);

            for (const height of AVATAR_HEIGHTS) {
              const scale = computeAvatarSpriteScale(race, height, bounds.topToFootHeight);
              const renderedHeight = bounds.topToFootHeight * scale;
              const expectedHeight =
                AVATAR_SPRITE_RACE_TARGET_HEIGHT[race] * AVATAR_SPRITE_HEIGHT_SCALE[height];
              expect(renderedHeight).toBeCloseTo(expectedHeight, 6);
            }

            const mediumScale = computeAvatarSpriteScale(race, "medium", bounds.topToFootHeight);
            measuredHeights.set(loaded.id, bounds.topToFootHeight * mediumScale);

            if (loaded.id === "dwarf-female-slim") {
              expect(bounds.topToFootHeight).toBeGreaterThan(AVATAR_SPRITE_RACE_TARGET_HEIGHT.dwarf);
              expect(mediumScale).toBeLessThan(1);
            }
          }
        }
      }

      expect(measuredHeights.size).toBe(18);
      for (const sex of AVATAR_SEXES) {
        for (const build of AVATAR_BUILDS) {
          const dwarfH = measuredHeights.get(`dwarf-${sex}-${build}`) ?? 0;
          const humanH = measuredHeights.get(`human-${sex}-${build}`) ?? 0;
          const elfH = measuredHeights.get(`dark-elf-${sex}-${build}`) ?? 0;
          expect(dwarfH).toBeCloseTo(48, 6);
          expect(humanH).toBeCloseTo(54, 6);
          expect(elfH).toBeCloseTo(58, 6);
          expect(dwarfH).toBeLessThan(humanH);
          expect(humanH).toBeLessThan(elfH);
        }
      }
    } finally {
      await close();
    }
  });

  it("computes sprite metrics with feet matching procedural footY and height scaling about the foot", () => {
    const radius = 23;
    const layers = createAvatarLayers();
    const procedural = drawAvatar(
      layers,
      {
        race: "human",
        sex: "male",
        height: "medium",
        build: "medium",
        hair: "brown",
        skin: "fair",
        clothing: "teal",
      },
      radius,
    );
    layers.root.destroy({ children: true });

    const bounds = { minX: 18, maxX: 46, minY: 21, maxY: 74, topToFootHeight: 54 };
    const shortScale = computeAvatarSpriteScale("human", "short", bounds.topToFootHeight);
    const mediumScale = computeAvatarSpriteScale("human", "medium", bounds.topToFootHeight);
    const tallScale = computeAvatarSpriteScale("human", "tall", bounds.topToFootHeight);

    const shortMetrics = computeAvatarSpriteMetrics({
      frame: AVATAR_SPRITE_FRAME,
      foot: AVATAR_SPRITE_FOOT,
      bounds,
      scale: shortScale,
      radius,
    });
    const mediumMetrics = computeAvatarSpriteMetrics({
      frame: AVATAR_SPRITE_FRAME,
      foot: AVATAR_SPRITE_FOOT,
      bounds,
      scale: mediumScale,
      radius,
    });
    const tallMetrics = computeAvatarSpriteMetrics({
      frame: AVATAR_SPRITE_FRAME,
      foot: AVATAR_SPRITE_FOOT,
      bounds,
      scale: tallScale,
      radius,
    });

    // Feet sit at the exact procedural footY across every height scale.
    expect(shortMetrics.footY).toBe(procedural.footY);
    expect(mediumMetrics.footY).toBe(procedural.footY);
    expect(tallMetrics.footY).toBe(procedural.footY);
    expect(mediumMetrics.footY).toBe(avatarFootY(radius));

    // Taller heights rise further above the foot (more negative topY) and widen halfWidth/outerExtent.
    expect(tallMetrics.topY).toBeLessThan(mediumMetrics.topY);
    expect(mediumMetrics.topY).toBeLessThan(shortMetrics.topY);
    expect(tallMetrics.halfWidth).toBeGreaterThan(mediumMetrics.halfWidth);
    expect(mediumMetrics.halfWidth).toBeGreaterThan(shortMetrics.halfWidth);
    expect(tallMetrics.outerExtent).toBeGreaterThan(mediumMetrics.outerExtent);

    // Opaque top-to-foot-bottom span equals targetHeight * heightScale.
    const mediumBottomOfFoot = mediumMetrics.footY + 1 * mediumScale;
    expect(mediumBottomOfFoot - mediumMetrics.topY).toBeCloseTo(54, 6);
    const tallBottomOfFoot = tallMetrics.footY + 1 * tallScale;
    expect(tallBottomOfFoot - tallMetrics.topY).toBeCloseTo(54 * 1.16, 6);
  });
});

describe("createAvatarSpriteCache", () => {
  it("returns null while loading, notifies onBodyLoaded, remaps pixels, and caches textures across heights", async () => {
    const body: AvatarBodyKey = { race: "dark-elf", sex: "female", build: "slim" };
    const synthetic = makeSyntheticBodySprite({ body, minX: 16, maxX: 47, minY: 19, maxY: 74 });
    let resolveLoad: ((sprite: LoadedAvatarSprite | null) => void) | null = null;
    const loadSpy = vi.fn(
      () =>
        new Promise<LoadedAvatarSprite | null>((resolve) => {
          resolveLoad = resolve;
        }),
    );

    const mockLoader: AvatarSpriteLoader = {
      manifest: AVATAR_SPRITE_MANIFEST,
      resolve: (requested) =>
        formatAvatarBodyId(requested) === synthetic.id
          ? {
              id: synthetic.id,
              race: synthetic.race,
              sex: synthetic.sex,
              build: synthetic.build,
              fileName: synthetic.fileName,
              url: synthetic.url,
              frame: synthetic.frame,
              foot: synthetic.foot,
              anchor: synthetic.anchor,
              direction: synthetic.direction,
              colorKeys: synthetic.colorKeys,
            }
          : null,
      load: loadSpy,
      destroy: vi.fn(),
    };

    const cache = createAvatarSpriteCache({ loader: mockLoader });
    activeResources.push(cache);

    const loadedEvents: string[] = [];
    const unsubscribe = cache.onBodyLoaded((id) => {
      loadedEvents.push(id);
    });

    const baseAppearance: AvatarAppearance = {
      ...body,
      height: "medium",
      hair: "purple",
      skin: "pale",
      clothing: "crimson",
    };

    // While loading, returns null synchronously and deduplicates concurrent load requests.
    expect(cache.getOrRequest(baseAppearance)).toBeNull();
    expect(cache.getOrRequest({ ...baseAppearance, height: "tall" })).toBeNull();
    expect(loadSpy).toHaveBeenCalledTimes(1);

    // Missing body returns null immediately without calling loader.load.
    expect(
      cache.getOrRequest({
        ...baseAppearance,
        race: "dwarf",
      }),
    ).toBeNull();
    expect(loadSpy).toHaveBeenCalledTimes(1);

    // Resolve the body load: listener fires once and getOrRequest now returns the remapped sprite.
    if (resolveLoad === null) {
      throw new Error("Expected pending load resolver");
    }
    const triggerResolve: (sprite: LoadedAvatarSprite | null) => void = resolveLoad;
    triggerResolve(synthetic);
    await Promise.resolve();
    await Promise.resolve();

    expect(loadedEvents).toEqual([synthetic.id]);

    const mediumReady = cache.getOrRequest(baseAppearance);
    const shortReady = cache.getOrRequest({ ...baseAppearance, height: "short" });
    const tallReady = cache.getOrRequest({ ...baseAppearance, height: "tall" });
    expect(mediumReady).not.toBeNull();
    if (mediumReady === null || shortReady === null || tallReady === null) {
      throw new Error("Expected ready remapped sprites");
    }

    // Nearest-neighbor sampling and foot anchor preserved.
    expect(mediumReady.texture.source.scaleMode).toBe(AVATAR_SPRITE_SCALE_MODE);
    expect(mediumReady.anchor).toEqual(AVATAR_SPRITE_ANCHOR);
    expect(mediumReady.bounds).toEqual({
      minX: 16,
      maxX: 47,
      minY: 19,
      maxY: 74,
      topToFootHeight: 56,
    });

    // Height changes reuse the exact same cached Texture instance.
    expect(shortReady.texture).toBe(mediumReady.texture);
    expect(tallReady.texture).toBe(mediumReady.texture);
    expect(shortReady.textureKey).toBe(mediumReady.textureKey);

    // Verify remapped RGBA pixel colors inside the BufferImageSource.
    const textureSource = mediumReady.texture.source;
    expect(textureSource).toBeInstanceOf(BufferImageSource);
    if (!(textureSource instanceof BufferImageSource) || !(textureSource.resource instanceof Uint8Array)) {
      throw new Error("Expected Uint8Array BufferImageSource for remapped avatar texture");
    }
    const resource = textureSource.resource;
    const expectedRamps = resolveAvatarTargetRamps({
      skin: "pale",
      hair: "purple",
      clothing: "crimson",
    });
    const readRgb = (x: number, y: number): number => {
      const off = (y * AVATAR_SPRITE_FRAME.width + x) * 4;
      return ((resource[off] ?? 0) << 16) | ((resource[off + 1] ?? 0) << 8) | (resource[off + 2] ?? 0);
    };
    expect(readRgb(20, 19)).toBe(expectedRamps.hair[1]);
    expect(readRgb(20, 20)).toBe(expectedRamps.skin[1]);
    expect(readRgb(20, 21)).toBe(expectedRamps.clothing[1]);

    // Changing a palette channel builds a distinct cached texture; reverting hits the original cache entry.
    const violetReady = cache.getOrRequest({ ...baseAppearance, clothing: "violet" });
    expect(violetReady).not.toBeNull();
    expect(violetReady?.texture).not.toBe(mediumReady.texture);
    expect(cache.getOrRequest(baseAppearance)?.texture).toBe(mediumReady.texture);

    unsubscribe();
    cache.destroy();
    expect(mediumReady.texture.destroyed).toBe(true);
    expect(violetReady?.texture.destroyed).toBe(true);
    // Injected loader is owned by the caller, not destroyed by the cache.
    expect(mockLoader.destroy).not.toHaveBeenCalled();
    synthetic.texture.destroy(true);
  });

  it("reports loader errors via onLoadError without unhandled rejections and keeps returning null", async () => {
    const body: AvatarBodyKey = { race: "human", sex: "male", build: "medium" };
    const bodyId = formatAvatarBodyId(body);
    const loadError = new Error("Simulated decode failure");
    const onLoadError = vi.fn();

    const failingLoader: AvatarSpriteLoader = {
      manifest: AVATAR_SPRITE_MANIFEST,
      resolve: () => ({
        id: bodyId,
        race: body.race,
        sex: body.sex,
        build: body.build,
        fileName: formatAvatarSpriteFileName(body),
        url: "http://127.0.0.1/bad.png",
        frame: AVATAR_SPRITE_FRAME,
        foot: AVATAR_SPRITE_FOOT,
        anchor: AVATAR_SPRITE_ANCHOR,
        direction: "se",
        colorKeys: AVATAR_COLOR_KEY_RAMPS,
      }),
      load: vi.fn(async () => {
        throw loadError;
      }),
      destroy: vi.fn(),
    };

    const cache = createAvatarSpriteCache({ loader: failingLoader, onLoadError });
    activeResources.push(cache);

    const appearance: AvatarAppearance = {
      ...body,
      height: "medium",
      hair: "brown",
      skin: "fair",
      clothing: "teal",
    };

    expect(cache.getOrRequest(appearance)).toBeNull();
    await Promise.resolve();
    await Promise.resolve();
    expect(onLoadError).toHaveBeenCalledWith(bodyId, loadError);
    expect(cache.getOrRequest(appearance)).toBeNull();
    // Subsequent calls do not retry the failed load in a tight loop.
    expect(failingLoader.load).toHaveBeenCalledTimes(1);
  });
});
