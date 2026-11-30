import { Texture, type Sprite } from "pixi.js";
import type {
  AvatarAppearance,
  AvatarClothing,
  AvatarHair,
  AvatarHeight,
  AvatarRace,
  AvatarSkin,
} from "../shared/avatar.ts";
import {
  AVATAR_SPRITE_FOOT,
  AVATAR_SPRITE_HEIGHT_SCALE,
  AVATAR_SPRITE_RACE_TARGET_HEIGHT,
  formatAvatarBodyId,
  type AvatarBodyId,
  type AvatarBodyKey,
  type AvatarSpriteAnchor,
  type AvatarSpriteFoot,
  type AvatarSpriteFrame,
} from "./avatarArtSpec.ts";
import {
  avatarFootY,
  avatarShadowRy,
  drawAvatar,
  drawAvatarShadow,
  type AvatarLayerNodes,
  type AvatarVisualMetrics,
} from "./avatarDraw.ts";
import { remapAvatarImage } from "./avatarPalette.ts";
import {
  createAvatarSpriteLoader,
  createLoadListenerSet,
  createNearestAvatarTexture,
  type AvatarSpriteLoader,
  type LoadedAvatarSprite,
  type RgbaImageData,
} from "./avatarSprites.ts";

/** Appearance fields that determine a remapped sprite texture (excludes display `height`). */
type AvatarTextureAppearance = Omit<AvatarAppearance, "height">;

/** Canonical cache key for a palette-remapped avatar sprite texture. */
type AvatarTextureKey =
  `${AvatarBodyId}:${AvatarSkin}:${AvatarHair}:${AvatarClothing}`;

/** Inclusive opaque pixel bounds measured from a base-body sprite's RGBA buffer. */
interface AvatarSpriteOpaqueBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  /** Inclusive pixel rows from the topmost opaque pixel to `foot.y` (`foot.y - minY + 1`). */
  readonly topToFootHeight: number;
}

/** Loaded and palette-remapped avatar sprite ready to assign to a Pixi `Sprite`. */
interface ReadyAvatarSprite {
  readonly bodyId: AvatarBodyId;
  readonly textureKey: AvatarTextureKey;
  readonly texture: Texture;
  readonly frame: AvatarSpriteFrame;
  readonly foot: AvatarSpriteFoot;
  readonly anchor: AvatarSpriteAnchor;
  readonly bounds: AvatarSpriteOpaqueBounds | null;
}

/** Options for `createAvatarSpriteCache`. */
interface AvatarSpriteCacheOptions {
  readonly loader?: AvatarSpriteLoader;
  readonly onLoadError?: (bodyId: AvatarBodyId, error: unknown) => void;
}

/** Caching manager for loaded base-body sprites and palette-remapped nearest-neighbor textures. */
export interface AvatarSpriteCache {
  readonly getOrRequest: (appearance: AvatarAppearance) => ReadyAvatarSprite | null;
  readonly onBodyLoaded: (listener: (bodyId: AvatarBodyId) => void) => () => void;
  readonly destroy: () => void;
}

interface CachedBaseBody {
  readonly sprite: LoadedAvatarSprite;
  readonly bounds: AvatarSpriteOpaqueBounds | null;
}

/** Formats the texture cache key for `(race, sex, build, skin, hair, clothing)`, ignoring `height`. */
export function formatAvatarTextureKey(appearance: AvatarTextureAppearance): AvatarTextureKey {
  return `${formatAvatarBodyId(appearance)}:${appearance.skin}:${appearance.hair}:${appearance.clothing}`;
}

/**
 * Scans an RGBA image for its inclusive opaque pixel bounds (`alpha > 0`) and computes
 * the inclusive top-to-foot pixel height relative to `foot.y`.
 * Returns `null` if the image has no opaque pixels.
 */
export function measureSpriteOpaqueBounds(
  image: RgbaImageData,
  foot: AvatarSpriteFoot = AVATAR_SPRITE_FOOT,
): AvatarSpriteOpaqueBounds | null {
  if (!Number.isInteger(image.width) || image.width <= 0) {
    throw new RangeError(`Invalid sprite image width: ${image.width}`);
  }
  if (!Number.isInteger(image.height) || image.height <= 0) {
    throw new RangeError(`Invalid sprite image height: ${image.height}`);
  }
  const expectedByteLength = image.width * image.height * 4;
  if (image.data.byteLength !== expectedByteLength) {
    throw new RangeError(
      `Invalid sprite RGBA byte length: expected ${expectedByteLength}, got ${image.data.byteLength}`,
    );
  }

  let minX = image.width;
  let maxX = -1;
  let minY = image.height;
  let maxY = -1;

  for (let y = 0; y < image.height; y += 1) {
    const rowOffset = y * image.width * 4;
    for (let x = 0; x < image.width; x += 1) {
      const alpha = image.data[rowOffset + x * 4 + 3] ?? 0;
      if (alpha > 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return null;
  }

  return {
    minX,
    maxX,
    minY,
    maxY,
    topToFootHeight: foot.y - minY + 1,
  };
}

/**
 * Computes the uniform display scale about the foot anchor:
 * first normalizes `sourceTopToFootHeight` to the per-race target height (`dwarf: 48`, `human: 54`, `dark-elf: 58`),
 * then multiplies by `AVATAR_SPRITE_HEIGHT_SCALE[height]` (`short: 0.86`, `medium: 1.0`, `tall: 1.16`)
 * and `worldScale` (`projection.tileWidth / 64`, defaulting to `1`).
 */
export function computeAvatarSpriteScale(
  race: AvatarRace,
  height: AvatarHeight,
  sourceTopToFootHeight: number,
  worldScale = 1,
): number {
  if (!Number.isFinite(sourceTopToFootHeight) || sourceTopToFootHeight <= 0) {
    throw new RangeError(
      `Expected positive opaque top-to-foot pixel height, received ${String(sourceTopToFootHeight)}`,
    );
  }
  if (!Number.isFinite(worldScale) || worldScale <= 0) {
    throw new RangeError(`Expected positive finite worldScale, received ${String(worldScale)}`);
  }
  const normalizationScale = AVATAR_SPRITE_RACE_TARGET_HEIGHT[race] / sourceTopToFootHeight;
  return normalizationScale * AVATAR_SPRITE_HEIGHT_SCALE[height] * worldScale;
}

/**
 * Computes sprite-compatible marker metrics (`footY`, `topY`, `bottomY`, `halfWidth`, `outerExtent`)
 * in marker-local coordinates with feet planted at the procedural avatar's `footY`.
 */
export function computeAvatarSpriteMetrics(options: {
  readonly frame: AvatarSpriteFrame;
  readonly foot: AvatarSpriteFoot;
  readonly bounds: AvatarSpriteOpaqueBounds | null;
  readonly scale: number;
  readonly radius: number;
}): AvatarVisualMetrics {
  const { frame, foot, bounds, scale, radius } = options;
  const footY = avatarFootY(radius);
  const shadowRy = avatarShadowRy(radius);

  const minX = bounds !== null ? bounds.minX : 0;
  const maxX = bounds !== null ? bounds.maxX : frame.width - 1;
  const minY = bounds !== null ? bounds.minY : 0;
  const maxY = bounds !== null ? bounds.maxY : foot.y;

  const leftExtent = Math.max(0, foot.x - minX) * scale;
  const rightExtent = Math.max(0, maxX + 1 - foot.x) * scale;
  const halfWidth = Math.max(leftExtent, rightExtent);

  const topY = footY - Math.max(0, foot.y - minY) * scale;
  const opaqueBottomY = footY + Math.max(0, maxY + 1 - foot.y) * scale;
  const bottomY = Math.max(footY + shadowRy, opaqueBottomY);
  const outerExtent = Math.max(halfWidth, Math.abs(topY), Math.abs(bottomY));

  return {
    footY,
    topY,
    bottomY,
    halfWidth,
    outerExtent,
  };
}

function setProceduralBodyLayersVisible(avatar: AvatarLayerNodes, visible: boolean): void {
  avatar.body.visible = visible;
  avatar.ears.visible = visible;
  avatar.head.visible = visible;
  avatar.hair.visible = visible;
  avatar.beard.visible = visible;
}

/**
 * Resolves the uniform runtime scale for a loaded avatar sprite using per-race opaque
 * height normalization, the short/medium/tall scale factor, and `worldScale`.
 */
function resolveAvatarSpriteScale(
  appearance: Pick<AvatarAppearance, "race" | "height">,
  ready: Pick<ReadyAvatarSprite, "bounds">,
  worldScale: number,
): number {
  return ready.bounds !== null && ready.bounds.topToFootHeight > 0
    ? computeAvatarSpriteScale(
        appearance.race,
        appearance.height,
        ready.bounds.topToFootHeight,
        worldScale,
      )
    : AVATAR_SPRITE_HEIGHT_SCALE[appearance.height] * worldScale;
}

/**
 * Applies either the remapped nearest-neighbor pixel sprite (normalized per race and height-scaled
 * about the foot) or the procedural fallback avatar to `avatar` + `sprite`, returning the
 * resulting screen-space metrics. Shared by map markers and the in-world editor preview.
 */
export function applyAvatarVisual(
  avatar: AvatarLayerNodes,
  sprite: Sprite,
  appearance: AvatarAppearance,
  radius: number,
  spriteCache: AvatarSpriteCache,
  worldScale = 1,
): AvatarVisualMetrics {
  const ready = spriteCache.getOrRequest(appearance);
  if (ready !== null) {
    setProceduralBodyLayersVisible(avatar, false);
    const scale = resolveAvatarSpriteScale(appearance, ready, worldScale);
    const metrics = computeAvatarSpriteMetrics({
      frame: ready.frame,
      foot: ready.foot,
      bounds: ready.bounds,
      scale,
      radius,
    });
    const shadowRx = Math.max(radius * 0.45, Math.min(metrics.halfWidth * 0.78, radius * 0.95));
    drawAvatarShadow(avatar.shadow, metrics.footY, shadowRx, avatarShadowRy(radius));
    avatar.shadow.visible = true;
    if (sprite.texture !== ready.texture) {
      sprite.texture = ready.texture;
    }
    sprite.anchor.set(ready.anchor.x, ready.anchor.y);
    sprite.position.set(0, metrics.footY);
    sprite.scale.set(scale, scale);
    sprite.visible = true;
    return metrics;
  }

  sprite.visible = false;
  if (sprite.texture !== Texture.EMPTY) {
    sprite.texture = Texture.EMPTY;
  }
  avatar.shadow.visible = true;
  setProceduralBodyLayersVisible(avatar, true);
  return drawAvatar(avatar, appearance, radius);
}

/**
 * Creates a sprite cache that lazily loads base-body PNGs, measures their opaque bounds once,
 * and caches palette-remapped nearest-neighbor Pixi textures per `(body + skin + hair + clothing)`.
 */
export function createAvatarSpriteCache(
  options: AvatarSpriteCacheOptions = {},
): AvatarSpriteCache {
  const ownLoader = options.loader === undefined;
  const loader = options.loader ?? createAvatarSpriteLoader();
  const onLoadError = options.onLoadError;

  const loadedBodies = new Map<AvatarBodyId, CachedBaseBody | null>();
  const pendingBodies = new Set<AvatarBodyId>();
  const remappedTextures = new Map<AvatarTextureKey, Texture>();
  const loadListeners = createLoadListenerSet<AvatarBodyId>();
  let destroyed = false;

  const requestBody = (body: AvatarBodyKey): void => {
    if (destroyed) {
      return;
    }

    const bodyId = formatAvatarBodyId(body);
    if (loadedBodies.has(bodyId) || pendingBodies.has(bodyId)) {
      return;
    }

    if (loader.resolve(body) === null) {
      loadedBodies.set(bodyId, null);
      return;
    }

    pendingBodies.add(bodyId);
    loader.load(body).then(
      (sprite) => {
        pendingBodies.delete(bodyId);
        if (destroyed) {
          return;
        }
        if (sprite === null) {
          loadedBodies.set(bodyId, null);
          return;
        }
        const bounds = measureSpriteOpaqueBounds(
          { width: sprite.frame.width, height: sprite.frame.height, data: sprite.rgba },
          sprite.foot,
        );
        loadedBodies.set(bodyId, { sprite, bounds });
        loadListeners.notify(bodyId);
      },
      (error: unknown) => {
        pendingBodies.delete(bodyId);
        if (destroyed) {
          return;
        }
        loadedBodies.set(bodyId, null);
        onLoadError?.(bodyId, error);
      },
    );
  };

  const getOrRequest = (appearance: AvatarAppearance): ReadyAvatarSprite | null => {
    if (destroyed) {
      return null;
    }

    const bodyId = formatAvatarBodyId(appearance);
    const cachedBody = loadedBodies.get(bodyId);
    if (cachedBody === undefined) {
      requestBody(appearance);
      return null;
    }
    if (cachedBody === null) {
      return null;
    }

    const textureKey = formatAvatarTextureKey(appearance);
    let texture = remappedTextures.get(textureKey);
    if (texture === undefined) {
      const remapped = remapAvatarImage(
        {
          width: cachedBody.sprite.frame.width,
          height: cachedBody.sprite.frame.height,
          data: cachedBody.sprite.rgba,
        },
        {
          skin: appearance.skin,
          hair: appearance.hair,
          clothing: appearance.clothing,
        },
      );
      texture = createNearestAvatarTexture(remapped, {
        label: textureKey,
        foot: cachedBody.sprite.foot,
      });
      remappedTextures.set(textureKey, texture);
    }

    return {
      bodyId,
      textureKey,
      texture,
      frame: cachedBody.sprite.frame,
      foot: cachedBody.sprite.foot,
      anchor: cachedBody.sprite.anchor,
      bounds: cachedBody.bounds,
    };
  };

  const destroy = (): void => {
    if (destroyed) {
      return;
    }
    destroyed = true;
    loadListeners.dispose();
    for (const texture of remappedTextures.values()) {
      texture.destroy(true);
    }
    remappedTextures.clear();
    loadedBodies.clear();
    pendingBodies.clear();
    if (ownLoader) {
      loader.destroy();
    }
  };

  return {
    getOrRequest,
    onBodyLoaded: loadListeners.subscribe,
    destroy,
  };
}
