import type { AvatarAppearance } from "../../src/shared/avatar.ts";
import {
  AVATAR_COLOR_KEY_RAMPS,
  AVATAR_SPRITE_ANCHOR,
  AVATAR_SPRITE_FOOT,
  AVATAR_SPRITE_FRAME,
  formatAvatarBodyId,
  formatAvatarSpriteFileName,
  type AvatarBodyId,
  type AvatarBodyKey,
} from "../../src/world/avatarArtSpec.ts";
import {
  createAvatarSpriteCache,
  type AvatarSpriteCache,
} from "../../src/world/avatarSpriteCache.ts";
import {
  AVATAR_SPRITE_MANIFEST,
  createNearestAvatarTexture,
  type AvatarSpriteLoader,
  type LoadedAvatarSprite,
} from "../../src/world/avatarSprites.ts";

interface SyntheticSpriteRect {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY?: number;
}

function makeSyntheticLoadedSprite(
  body: AvatarBodyKey,
  rect: SyntheticSpriteRect,
): LoadedAvatarSprite {
  const maxY = rect.maxY ?? AVATAR_SPRITE_FOOT.y;
  const { width, height } = AVATAR_SPRITE_FRAME;
  const rgba = new Uint8Array(width * height * 4);
  const parseHex = (hex: string): readonly [number, number, number] => {
    const value = Number.parseInt(hex.slice(1), 16);
    return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
  };
  const hairMid = parseHex(AVATAR_COLOR_KEY_RAMPS.hair[1]);
  const skinMid = parseHex(AVATAR_COLOR_KEY_RAMPS.skin[1]);
  const clothingMid = parseHex(AVATAR_COLOR_KEY_RAMPS.clothing[1]);

  for (let y = rect.minY; y <= maxY; y += 1) {
    const rgb = y === rect.minY ? hairMid : y === rect.minY + 1 ? skinMid : clothingMid;
    for (let x = rect.minX; x <= rect.maxX; x += 1) {
      const off = (y * width + x) * 4;
      rgba[off] = rgb[0];
      rgba[off + 1] = rgb[1];
      rgba[off + 2] = rgb[2];
      rgba[off + 3] = 255;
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

/**
 * Controlled in-memory sprite cache harness for deterministic sync/async sprite tests.
 */
export function createControlledSpriteCache(
  specs: Readonly<Partial<Record<AvatarBodyId, SyntheticSpriteRect>>>,
  options: { readonly deferred?: boolean } = {},
): {
  readonly cache: AvatarSpriteCache;
  readonly preloadAppearance: (appearance: AvatarAppearance) => Promise<void>;
  readonly resolveBody: (bodyId: AvatarBodyId) => Promise<void>;
  readonly getLoadCount: (bodyId: AvatarBodyId) => number;
  readonly destroy: () => void;
} {
  const createdSprites = new Map<AvatarBodyId, LoadedAvatarSprite>();
  const resolvers = new Map<AvatarBodyId, (sprite: LoadedAvatarSprite | null) => void>();
  const loadCounts = new Map<AvatarBodyId, number>();

  const getOrBuildSprite = (body: AvatarBodyKey): LoadedAvatarSprite | null => {
    const id = formatAvatarBodyId(body);
    const spec = specs[id];
    if (spec === undefined) {
      return null;
    }
    const existing = createdSprites.get(id);
    if (existing !== undefined) {
      return existing;
    }
    const built = makeSyntheticLoadedSprite(body, spec);
    createdSprites.set(id, built);
    return built;
  };

  const loader: AvatarSpriteLoader = {
    manifest: AVATAR_SPRITE_MANIFEST,
    resolve: (body) => {
      const id = formatAvatarBodyId(body);
      if (specs[id] === undefined) {
        return null;
      }
      const fileName = formatAvatarSpriteFileName(body);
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
      };
    },
    load: (body) => {
      const id = formatAvatarBodyId(body);
      loadCounts.set(id, (loadCounts.get(id) ?? 0) + 1);
      const sprite = getOrBuildSprite(body);
      if (!options.deferred) {
        return Promise.resolve(sprite);
      }
      return new Promise<LoadedAvatarSprite | null>((resolve) => {
        resolvers.set(id, resolve);
      });
    },
    destroy: () => {
      for (const sprite of createdSprites.values()) {
        sprite.texture.destroy(true);
      }
      createdSprites.clear();
    },
  };

  const cache = createAvatarSpriteCache({ loader });
  return {
    cache,
    preloadAppearance: async (appearance: AvatarAppearance) => {
      if (cache.getOrRequest(appearance) !== null) {
        return;
      }
      const targetId = formatAvatarBodyId(appearance);
      await new Promise<void>((resolve) => {
        const unsub = cache.onBodyLoaded((loadedId) => {
          if (loadedId === targetId) {
            unsub();
            resolve();
          }
        });
      });
    },
    resolveBody: async (bodyId: AvatarBodyId) => {
      const resolver = resolvers.get(bodyId);
      if (resolver !== undefined) {
        resolvers.delete(bodyId);
        resolver(createdSprites.get(bodyId) ?? null);
        await Promise.resolve();
        await Promise.resolve();
      }
    },
    getLoadCount: (bodyId: AvatarBodyId) => loadCounts.get(bodyId) ?? 0,
    destroy: () => {
      cache.destroy();
      loader.destroy();
    },
  };
}
