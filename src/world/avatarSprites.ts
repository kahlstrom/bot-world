import { BufferImageSource, Texture } from "pixi.js";
import type { AvatarBuild, AvatarRace, AvatarSex } from "../shared/avatar.ts";
import { isRecord } from "../shared/isRecord.ts";
import {
  AVATAR_COLOR_KEY_RAMPS,
  AVATAR_SPRITE_DIRECTION,
  AVATAR_SPRITE_FOOT,
  AVATAR_SPRITE_FRAME,
  AVATAR_SPRITE_SCALE_MODE,
  COLOR_KEY_CHANNELS,
  COLOR_KEY_SHADE_COUNT,
  formatAvatarBodyId,
  formatAvatarSpriteFileName,
  type AvatarBodyId,
  type AvatarBodyKey,
  type AvatarColorKeyRamps,
  type AvatarSpriteAnchor,
  type AvatarSpriteDirection,
  type AvatarSpriteFileName,
  type AvatarSpriteFoot,
  type AvatarSpriteFrame,
  type ColorKeyChannel,
  type ColorKeyRamp,
  type HexColor,
} from "./avatarArtSpec.ts";

const HEX_COLOR_PATTERN = /^#[0-9A-F]{6}$/;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const MAX_DECODED_PNG_DIMENSION = 4096;

const ALLOWED_MANIFEST_KEYS: ReadonlySet<string> = new Set([
  "frame",
  "foot",
  "direction",
  "colorKeys",
  "bodies",
]);
const ALLOWED_FRAME_KEYS: ReadonlySet<string> = new Set(["width", "height"]);
const ALLOWED_FOOT_KEYS: ReadonlySet<string> = new Set(["x", "y"]);
const ALLOWED_COLOR_KEY_CHANNELS: ReadonlySet<string> = new Set(COLOR_KEY_CHANNELS);
const ALLOWED_BODY_ENTRY_KEYS: ReadonlySet<string> = new Set([
  "id",
  "race",
  "sex",
  "build",
  "fileName",
]);

/** Error thrown when an avatar sprite manifest is malformed or incomplete. */
export class AvatarSpriteManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AvatarSpriteManifestError";
  }
}

/** One base-body sprite entry recorded in the avatar sprite manifest. */
export interface AvatarSpriteManifestEntry {
  readonly id: AvatarBodyId;
  readonly race: AvatarRace;
  readonly sex: AvatarSex;
  readonly build: AvatarBuild;
  readonly fileName: AvatarSpriteFileName;
}

/** Complete typed manifest describing the avatar sprite sheet specification. */
export interface AvatarSpriteManifest {
  readonly frame: AvatarSpriteFrame;
  readonly foot: AvatarSpriteFoot;
  readonly direction: AvatarSpriteDirection;
  readonly colorKeys: AvatarColorKeyRamps;
  readonly bodies: Readonly<Record<AvatarBodyId, AvatarSpriteManifestEntry>>;
}

/** Resolved sprite record returned when a base body file is present. */
export interface ResolvedAvatarSprite {
  readonly id: AvatarBodyId;
  readonly race: AvatarRace;
  readonly sex: AvatarSex;
  readonly build: AvatarBuild;
  readonly fileName: AvatarSpriteFileName;
  readonly url: string;
  readonly frame: AvatarSpriteFrame;
  readonly foot: AvatarSpriteFoot;
  readonly anchor: AvatarSpriteAnchor;
  readonly direction: AvatarSpriteDirection;
  readonly colorKeys: AvatarColorKeyRamps;
}

/** Raw 8-bit RGBA pixel buffer paired with its pixel dimensions. */
export interface RgbaImageData {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array | Uint8ClampedArray;
}

/** Loaded sprite record pairing manifest metadata with decoded RGBA pixels and a nearest-neighbor Pixi texture. */
export interface LoadedAvatarSprite extends ResolvedAvatarSprite {
  readonly rgba: Uint8Array;
  readonly texture: Texture;
}

/** Options controlling manifest and asset-map lookup for sprite resolution. */
export interface ResolveAvatarSpriteOptions {
  readonly manifest?: AvatarSpriteManifest;
  readonly assets?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
}

/** Caching base-body sprite resolver and loader with explicit GPU resource cleanup. */
export interface AvatarSpriteLoader {
  readonly manifest: AvatarSpriteManifest;
  readonly resolve: (body: AvatarBodyKey) => ResolvedAvatarSprite | null;
  readonly load: (body: AvatarBodyKey) => Promise<LoadedAvatarSprite | null>;
  readonly destroy: () => void;
}

function buildBodyTable<T>(
  createEntry: (body: AvatarBodyKey) => T,
): Readonly<Record<AvatarBodyId, T>> {
  const entry = (race: AvatarRace, sex: AvatarSex, build: AvatarBuild): T =>
    createEntry({ race, sex, build });
  return {
    "human-female-slim": entry("human", "female", "slim"),
    "human-female-medium": entry("human", "female", "medium"),
    "human-female-stocky": entry("human", "female", "stocky"),
    "human-male-slim": entry("human", "male", "slim"),
    "human-male-medium": entry("human", "male", "medium"),
    "human-male-stocky": entry("human", "male", "stocky"),
    "dark-elf-female-slim": entry("dark-elf", "female", "slim"),
    "dark-elf-female-medium": entry("dark-elf", "female", "medium"),
    "dark-elf-female-stocky": entry("dark-elf", "female", "stocky"),
    "dark-elf-male-slim": entry("dark-elf", "male", "slim"),
    "dark-elf-male-medium": entry("dark-elf", "male", "medium"),
    "dark-elf-male-stocky": entry("dark-elf", "male", "stocky"),
    "dwarf-female-slim": entry("dwarf", "female", "slim"),
    "dwarf-female-medium": entry("dwarf", "female", "medium"),
    "dwarf-female-stocky": entry("dwarf", "female", "stocky"),
    "dwarf-male-slim": entry("dwarf", "male", "slim"),
    "dwarf-male-medium": entry("dwarf", "male", "medium"),
    "dwarf-male-stocky": entry("dwarf", "male", "stocky"),
  };
}

const EXPECTED_BODY_IDS: ReadonlySet<string> = new Set(
  Object.keys(buildBodyTable((body) => formatAvatarBodyId(body))),
);

function assertAllowedKeys(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new AvatarSpriteManifestError(`Invalid ${context}: unexpected field "${key}"`);
    }
  }
}

function parseHexColor(value: unknown, context: string): HexColor {
  if (typeof value !== "string" || !HEX_COLOR_PATTERN.test(value)) {
    throw new AvatarSpriteManifestError(`Invalid ${context}: expected uppercase #RRGGBB hex color`);
  }
  // Safe: regex guarantees a leading '#'.
  return `#${value.slice(1)}`;
}

function parseColorKeyRamp(
  raw: unknown,
  channel: ColorKeyChannel,
  seenColors: Set<string>,
): ColorKeyRamp {
  if (!Array.isArray(raw) || raw.length !== COLOR_KEY_SHADE_COUNT) {
    throw new AvatarSpriteManifestError(
      `Invalid manifest.colorKeys.${channel}: expected ${COLOR_KEY_SHADE_COUNT} shades`,
    );
  }
  const expectedRamp = AVATAR_COLOR_KEY_RAMPS[channel];
  const parsed: HexColor[] = [];
  for (let index = 0; index < COLOR_KEY_SHADE_COUNT; index += 1) {
    const color = parseHexColor(raw[index], `manifest.colorKeys.${channel}[${index}]`);
    const expected = expectedRamp[index];
    if (color !== expected) {
      throw new AvatarSpriteManifestError(
        `Invalid manifest.colorKeys.${channel}[${index}]: expected ${expected}, got ${color}`,
      );
    }
    if (seenColors.has(color)) {
      throw new AvatarSpriteManifestError(
        `Invalid manifest.colorKeys.${channel}[${index}]: duplicate key color ${color}`,
      );
    }
    seenColors.add(color);
    parsed.push(color);
  }
  const [c0, c1, c2, c3] = parsed;
  if (c0 === undefined || c1 === undefined || c2 === undefined || c3 === undefined) {
    throw new AvatarSpriteManifestError(
      `Invalid manifest.colorKeys.${channel}: expected ${COLOR_KEY_SHADE_COUNT} shades`,
    );
  }
  return [c0, c1, c2, c3];
}

function parseFrame(raw: unknown): AvatarSpriteFrame {
  if (!isRecord(raw)) {
    throw new AvatarSpriteManifestError("Invalid manifest.frame: expected object");
  }
  assertAllowedKeys(raw, ALLOWED_FRAME_KEYS, "manifest.frame");
  if (raw.width !== AVATAR_SPRITE_FRAME.width || raw.height !== AVATAR_SPRITE_FRAME.height) {
    throw new AvatarSpriteManifestError(
      `Invalid manifest.frame: expected ${AVATAR_SPRITE_FRAME.width}x${AVATAR_SPRITE_FRAME.height}`,
    );
  }
  return { width: AVATAR_SPRITE_FRAME.width, height: AVATAR_SPRITE_FRAME.height };
}

function parseFoot(raw: unknown): AvatarSpriteFoot {
  if (!isRecord(raw)) {
    throw new AvatarSpriteManifestError("Invalid manifest.foot: expected object");
  }
  assertAllowedKeys(raw, ALLOWED_FOOT_KEYS, "manifest.foot");
  if (raw.x !== AVATAR_SPRITE_FOOT.x || raw.y !== AVATAR_SPRITE_FOOT.y) {
    throw new AvatarSpriteManifestError(
      `Invalid manifest.foot: expected (${AVATAR_SPRITE_FOOT.x}, ${AVATAR_SPRITE_FOOT.y})`,
    );
  }
  return { x: AVATAR_SPRITE_FOOT.x, y: AVATAR_SPRITE_FOOT.y };
}

function parseDirection(raw: unknown): AvatarSpriteDirection {
  if (raw !== AVATAR_SPRITE_DIRECTION) {
    throw new AvatarSpriteManifestError(
      `Invalid manifest.direction: expected "${AVATAR_SPRITE_DIRECTION}"`,
    );
  }
  return AVATAR_SPRITE_DIRECTION;
}

function parseColorKeys(raw: unknown): AvatarColorKeyRamps {
  if (!isRecord(raw)) {
    throw new AvatarSpriteManifestError("Invalid manifest.colorKeys: expected object");
  }
  assertAllowedKeys(raw, ALLOWED_COLOR_KEY_CHANNELS, "manifest.colorKeys");
  const seenColors = new Set<string>();
  return {
    skin: parseColorKeyRamp(raw.skin, "skin", seenColors),
    hair: parseColorKeyRamp(raw.hair, "hair", seenColors),
    clothing: parseColorKeyRamp(raw.clothing, "clothing", seenColors),
  };
}

function parseBodyEntry(
  rawEntry: unknown,
  expectedBody: AvatarBodyKey,
  expectedId: AvatarBodyId,
): AvatarSpriteManifestEntry {
  const context = `manifest.bodies["${expectedId}"]`;
  if (!isRecord(rawEntry)) {
    throw new AvatarSpriteManifestError(`Invalid ${context}: missing or non-object entry`);
  }
  assertAllowedKeys(rawEntry, ALLOWED_BODY_ENTRY_KEYS, context);

  const expectedFileName = formatAvatarSpriteFileName(expectedBody);
  if (rawEntry.id !== expectedId) {
    throw new AvatarSpriteManifestError(`Invalid ${context}.id: expected "${expectedId}"`);
  }
  if (rawEntry.race !== expectedBody.race) {
    throw new AvatarSpriteManifestError(`Invalid ${context}.race: expected "${expectedBody.race}"`);
  }
  if (rawEntry.sex !== expectedBody.sex) {
    throw new AvatarSpriteManifestError(`Invalid ${context}.sex: expected "${expectedBody.sex}"`);
  }
  if (rawEntry.build !== expectedBody.build) {
    throw new AvatarSpriteManifestError(
      `Invalid ${context}.build: expected "${expectedBody.build}"`,
    );
  }
  if (rawEntry.fileName !== expectedFileName) {
    throw new AvatarSpriteManifestError(
      `Invalid ${context}.fileName: expected "${expectedFileName}"`,
    );
  }

  return {
    id: expectedId,
    race: expectedBody.race,
    sex: expectedBody.sex,
    build: expectedBody.build,
    fileName: expectedFileName,
  };
}

/**
 * Validates an untrusted manifest against the avatar sprite specification.
 * Throws `AvatarSpriteManifestError` if any required field, ramp, or body entry is missing or wrong.
 */
export function parseAvatarSpriteManifest(raw: unknown): AvatarSpriteManifest {
  if (!isRecord(raw)) {
    throw new AvatarSpriteManifestError("Invalid avatar sprite manifest: expected object");
  }
  assertAllowedKeys(raw, ALLOWED_MANIFEST_KEYS, "manifest");

  const frame = parseFrame(raw.frame);
  const foot = parseFoot(raw.foot);
  const direction = parseDirection(raw.direction);
  const colorKeys = parseColorKeys(raw.colorKeys);

  if (!isRecord(raw.bodies)) {
    throw new AvatarSpriteManifestError("Invalid manifest.bodies: expected object");
  }
  assertAllowedKeys(raw.bodies, EXPECTED_BODY_IDS, "manifest.bodies");

  const rawBodies = raw.bodies;
  const bodies = buildBodyTable((expectedBody) => {
    const expectedId = formatAvatarBodyId(expectedBody);
    return parseBodyEntry(rawBodies[expectedId], expectedBody, expectedId);
  });

  return { frame, foot, direction, colorKeys, bodies };
}

/** Built-in avatar sprite manifest validated at module initialization. */
export const AVATAR_SPRITE_MANIFEST: AvatarSpriteManifest = parseAvatarSpriteManifest({
  frame: AVATAR_SPRITE_FRAME,
  foot: AVATAR_SPRITE_FOOT,
  direction: AVATAR_SPRITE_DIRECTION,
  colorKeys: AVATAR_COLOR_KEY_RAMPS,
  bodies: buildBodyTable((body) => ({
    id: formatAvatarBodyId(body),
    race: body.race,
    sex: body.sex,
    build: body.build,
    fileName: formatAvatarSpriteFileName(body),
  })),
});

/** Indexes a path-to-URL record (such as Vite `import.meta.glob` output) by file basename. */
export function indexAvatarAssetUrls(
  entries: Readonly<Record<string, string>>,
): ReadonlyMap<string, string> {
  const byFileName = new Map<string, string>();
  for (const [assetPath, url] of Object.entries(entries)) {
    const slashIndex = assetPath.lastIndexOf("/");
    const fileName = slashIndex === -1 ? assetPath : assetPath.slice(slashIndex + 1);
    if (fileName.length > 0 && url.length > 0) {
      byFileName.set(fileName, url);
    }
  }
  return byFileName;
}

const BUNDLED_AVATAR_GLOB: Readonly<Record<string, string>> = import.meta.glob<string>(
  "../../assets/avatars/*.png",
  {
    eager: true,
    import: "default",
    query: "?url",
  },
);

const BUNDLED_AVATAR_ASSETS: ReadonlyMap<string, string> =
  indexAvatarAssetUrls(BUNDLED_AVATAR_GLOB);

function isReadonlyMap(
  value: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): value is ReadonlyMap<string, string> {
  return value instanceof Map;
}

/** Subscription set for sprite-load notifications with safe re-entrant dispatch and disposal. */
interface LoadListenerSet<T> {
  readonly subscribe: (listener: (value: T) => void) => () => void;
  readonly notify: (value: T) => void;
  readonly dispose: () => void;
}

/** Creates a disposable subscriber set shared by sprite caches. */
export function createLoadListenerSet<T>(): LoadListenerSet<T> {
  const listeners = new Set<(value: T) => void>();
  let disposed = false;

  return {
    subscribe: (listener) => {
      if (disposed) {
        return () => {};
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notify: (value) => {
      for (const listener of Array.from(listeners)) {
        if (!disposed) {
          listener(value);
        }
      }
    },
    dispose: () => {
      disposed = true;
      listeners.clear();
    },
  };
}

/** Resolves an optional map or Vite-glob record of asset URLs against a default bundled map. */
function resolveAssetUrlMap(
  assets: ReadonlyMap<string, string> | Readonly<Record<string, string>> | undefined,
  fallback: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  if (assets === undefined) {
    return fallback;
  }
  return isReadonlyMap(assets) ? assets : indexAvatarAssetUrls(assets);
}

function resolveManifest(manifest: AvatarSpriteManifest | undefined): AvatarSpriteManifest {
  if (manifest === undefined || manifest === AVATAR_SPRITE_MANIFEST) {
    return AVATAR_SPRITE_MANIFEST;
  }
  return parseAvatarSpriteManifest(manifest);
}

function resolveAssetMap(
  assets: ReadonlyMap<string, string> | Readonly<Record<string, string>> | undefined,
): ReadonlyMap<string, string> {
  return resolveAssetUrlMap(assets, BUNDLED_AVATAR_ASSETS);
}

/**
 * Resolves a base-body sprite record for `{ race, sex, build }`.
 * Returns `null` (without throwing) when that body's PNG file is not present,
 * allowing the renderer to fall back to the procedural avatar.
 */
export function resolveAvatarSprite(
  body: AvatarBodyKey,
  options: ResolveAvatarSpriteOptions = {},
): ResolvedAvatarSprite | null {
  const manifest = resolveManifest(options.manifest);
  const assetMap = resolveAssetMap(options.assets);
  const entry = manifest.bodies[formatAvatarBodyId(body)];
  const url = assetMap.get(entry.fileName);
  if (url === undefined) {
    return null;
  }

  return {
    id: entry.id,
    race: entry.race,
    sex: entry.sex,
    build: entry.build,
    fileName: entry.fileName,
    url,
    frame: manifest.frame,
    foot: manifest.foot,
    anchor: {
      x: manifest.foot.x / manifest.frame.width,
      y: manifest.foot.y / manifest.frame.height,
    },
    direction: manifest.direction,
    colorKeys: manifest.colorKeys,
  };
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) {
    return a;
  }
  if (pb <= pc) {
    return b;
  }
  return c;
}

function readAsciiTag(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );
}

function bytesPerPixelForColorType(colorType: number): number {
  switch (colorType) {
    case 2:
      return 3;
    case 3:
      return 1;
    case 6:
      return 4;
    default:
      throw new Error(`Unsupported PNG color type: ${colorType}`);
  }
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let totalLength = 0;
  for (const chunk of chunks) {
    totalLength += chunk.byteLength;
  }
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function inflateZlib(compressed: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate"));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

function unfilterScanlines(
  raw: Uint8Array,
  width: number,
  height: number,
  bytesPerPixel: number,
): Uint8Array {
  const stride = width * bytesPerPixel;
  const expectedLength = height * (stride + 1);
  if (raw.byteLength !== expectedLength) {
    throw new Error(
      `Invalid PNG image data length: expected ${expectedLength}, got ${raw.byteLength}`,
    );
  }

  const output = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const rawRowOffset = y * (stride + 1);
    const outRowOffset = y * stride;
    const prevRowOffset = (y - 1) * stride;
    const filterType = raw[rawRowOffset] ?? -1;

    for (let x = 0; x < stride; x += 1) {
      const filt = raw[rawRowOffset + 1 + x] ?? 0;
      const a = x >= bytesPerPixel ? (output[outRowOffset + x - bytesPerPixel] ?? 0) : 0;
      const b = y > 0 ? (output[prevRowOffset + x] ?? 0) : 0;
      const c =
        y > 0 && x >= bytesPerPixel ? (output[prevRowOffset + x - bytesPerPixel] ?? 0) : 0;

      let value: number;
      switch (filterType) {
        case 0:
          value = filt;
          break;
        case 1:
          value = (filt + a) & 0xff;
          break;
        case 2:
          value = (filt + b) & 0xff;
          break;
        case 3:
          value = (filt + ((a + b) >> 1)) & 0xff;
          break;
        case 4:
          value = (filt + paethPredictor(a, b, c)) & 0xff;
          break;
        default:
          throw new Error(`Unsupported PNG scanline filter type: ${filterType}`);
      }
      output[outRowOffset + x] = value;
    }
  }
  return output;
}

function expandToRgba(
  unfiltered: Uint8Array,
  width: number,
  height: number,
  colorType: number,
  palette: Uint8Array | null,
  transparency: Uint8Array | null,
): Uint8Array {
  if (colorType === 6) {
    return unfiltered;
  }

  const pixelCount = width * height;
  const rgba = new Uint8Array(pixelCount * 4);

  if (colorType === 2) {
    for (let i = 0; i < pixelCount; i += 1) {
      const src = i * 3;
      const dst = i * 4;
      rgba[dst] = unfiltered[src] ?? 0;
      rgba[dst + 1] = unfiltered[src + 1] ?? 0;
      rgba[dst + 2] = unfiltered[src + 2] ?? 0;
      rgba[dst + 3] = 255;
    }
    return rgba;
  }

  if (colorType === 3) {
    if (palette === null || palette.byteLength % 3 !== 0) {
      throw new Error("Indexed PNG is missing a valid PLTE chunk");
    }
    const paletteEntries = palette.byteLength / 3;
    for (let i = 0; i < pixelCount; i += 1) {
      const index = unfiltered[i] ?? 0;
      if (index >= paletteEntries) {
        throw new Error(`Indexed PNG palette index out of range: ${index}`);
      }
      const pal = index * 3;
      const dst = i * 4;
      rgba[dst] = palette[pal] ?? 0;
      rgba[dst + 1] = palette[pal + 1] ?? 0;
      rgba[dst + 2] = palette[pal + 2] ?? 0;
      rgba[dst + 3] =
        transparency !== null && index < transparency.byteLength
          ? (transparency[index] ?? 255)
          : 255;
    }
    return rgba;
  }

  throw new Error(`Unsupported PNG color type: ${colorType}`);
}

async function decodePngRgba(buffer: ArrayBuffer): Promise<RgbaImageData> {
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength < PNG_SIGNATURE.length) {
    throw new Error("Invalid PNG: file is shorter than PNG signature");
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      throw new Error("Invalid PNG: signature mismatch");
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = PNG_SIGNATURE.length;
  let width = 0;
  let height = 0;
  let colorType = -1;
  let seenIhdr = false;
  let seenIend = false;
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];

  while (offset < bytes.byteLength) {
    if (offset + 12 > bytes.byteLength) {
      throw new Error("Invalid PNG: truncated chunk header");
    }
    const chunkLength = view.getUint32(offset, false);
    const chunkType = readAsciiTag(bytes, offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLength;
    if (dataEnd + 4 > bytes.byteLength) {
      throw new Error(`Invalid PNG: truncated ${chunkType} chunk`);
    }

    if (!seenIhdr) {
      if (chunkType !== "IHDR" || chunkLength !== 13) {
        throw new Error("Invalid PNG: first chunk must be 13-byte IHDR");
      }
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      const bitDepth = bytes[dataStart + 8] ?? 0;
      colorType = bytes[dataStart + 9] ?? -1;
      const compression = bytes[dataStart + 10] ?? -1;
      const filter = bytes[dataStart + 11] ?? -1;
      const interlace = bytes[dataStart + 12] ?? -1;

      if (
        width <= 0 ||
        height <= 0 ||
        width > MAX_DECODED_PNG_DIMENSION ||
        height > MAX_DECODED_PNG_DIMENSION
      ) {
        throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
      }
      if (bitDepth !== 8) {
        throw new Error(`Unsupported PNG bit depth: ${bitDepth}`);
      }
      if (compression !== 0 || filter !== 0 || interlace !== 0) {
        throw new Error("Unsupported PNG compression, filter, or interlace method");
      }
      bytesPerPixelForColorType(colorType);
      seenIhdr = true;
    } else if (chunkType === "PLTE") {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (chunkType === "tRNS") {
      transparency = bytes.subarray(dataStart, dataEnd);
    } else if (chunkType === "IDAT") {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (chunkType === "IEND") {
      seenIend = true;
      break;
    }

    offset = dataEnd + 4;
  }

  if (!seenIhdr || !seenIend || idatChunks.length === 0) {
    throw new Error("Invalid PNG: missing required IHDR, IDAT, or IEND chunk");
  }

  const bpp = bytesPerPixelForColorType(colorType);
  const inflated = await inflateZlib(concatUint8Arrays(idatChunks));
  const unfiltered = unfilterScanlines(inflated, width, height, bpp);
  const rgba = expandToRgba(unfiltered, width, height, colorType, palette, transparency);
  return { width, height, data: rgba };
}

/** Pixel coordinate of a texture anchor point inside its source canvas. */
interface PixelPoint {
  readonly x: number;
  readonly y: number;
}

/** Pixel dimensions of a sprite canvas. */
interface PixelSize {
  readonly width: number;
  readonly height: number;
}

/**
 * Builds a Pixi `Texture` from RGBA pixel data using nearest-neighbor sampling
 * and anchored at the given pixel coordinate inside the canvas.
 */
function createNearestRgbaTexture(
  image: RgbaImageData,
  options: {
    readonly label?: string;
    readonly anchorPixels: PixelPoint;
  },
): Texture {
  if (!Number.isInteger(image.width) || image.width <= 0) {
    throw new Error(`Invalid sprite texture width: ${image.width}`);
  }
  if (!Number.isInteger(image.height) || image.height <= 0) {
    throw new Error(`Invalid sprite texture height: ${image.height}`);
  }
  const expectedByteLength = image.width * image.height * 4;
  if (image.data.byteLength !== expectedByteLength) {
    throw new Error(
      `Invalid sprite texture RGBA byte length: expected ${expectedByteLength}, got ${image.data.byteLength}`,
    );
  }

  const source = new BufferImageSource({
    resource: image.data,
    width: image.width,
    height: image.height,
    format: "rgba8unorm",
    scaleMode: AVATAR_SPRITE_SCALE_MODE,
    ...(options.label !== undefined ? { label: options.label } : {}),
  });

  return new Texture({
    source,
    ...(options.label !== undefined ? { label: options.label } : {}),
    defaultAnchor: {
      x: options.anchorPixels.x / image.width,
      y: options.anchorPixels.y / image.height,
    },
  });
}

/**
 * Builds a Pixi `Texture` from RGBA pixel data using nearest-neighbor sampling
 * and anchored at the sprite's foot point.
 */
export function createNearestAvatarTexture(
  image: RgbaImageData,
  options: {
    readonly label?: string;
    readonly foot?: AvatarSpriteFoot;
  } = {},
): Texture {
  return createNearestRgbaTexture(image, {
    ...(options.label !== undefined ? { label: options.label } : {}),
    anchorPixels: options.foot ?? AVATAR_SPRITE_FOOT,
  });
}

/**
 * Fetches and decodes a PNG URL, validating its exact canvas dimensions.
 * Returns `null` on HTTP 404, or throws on non-OK HTTP status, decode error, or size mismatch.
 */
async function fetchAndDecodePng(
  url: string,
  fileName: string,
  expectedSize: PixelSize,
): Promise<RgbaImageData | null> {
  const response = await fetch(url);
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Failed to load sprite "${fileName}": HTTP ${response.status}`);
  }

  const decoded = await decodePngRgba(await response.arrayBuffer());
  if (decoded.width !== expectedSize.width || decoded.height !== expectedSize.height) {
    throw new Error(
      `Sprite "${fileName}" has dimensions ${decoded.width}x${decoded.height}, expected ${expectedSize.width}x${expectedSize.height}`,
    );
  }
  return decoded;
}

async function fetchAndDecodeSprite(
  record: ResolvedAvatarSprite,
): Promise<LoadedAvatarSprite | null> {
  const decoded = await fetchAndDecodePng(record.url, record.fileName, record.frame);
  if (decoded === null) {
    return null;
  }

  const rgba =
    decoded.data instanceof Uint8Array
      ? decoded.data
      : new Uint8Array(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength);
  const texture = createNearestAvatarTexture(
    { width: decoded.width, height: decoded.height, data: rgba },
    { label: record.id, foot: record.foot },
  );

  return {
    ...record,
    rgba,
    texture,
  };
}

/**
 * Resolves and loads one base-body sprite into decoded RGBA pixels and a nearest-neighbor Pixi texture.
 * Returns `null` when the sprite file is absent or responds with HTTP 404.
 */
export async function loadAvatarSprite(
  body: AvatarBodyKey,
  options: ResolveAvatarSpriteOptions = {},
): Promise<LoadedAvatarSprite | null> {
  const record = resolveAvatarSprite(body, options);
  if (record === null) {
    return null;
  }
  return await fetchAndDecodeSprite(record);
}

/**
 * Creates a caching sprite loader backed by a validated manifest and asset URL index.
 * Call `destroy()` to release all created Pixi textures and their underlying GPU sources.
 */
export function createAvatarSpriteLoader(
  options: ResolveAvatarSpriteOptions = {},
): AvatarSpriteLoader {
  const manifest = resolveManifest(options.manifest);
  const assetMap = resolveAssetMap(options.assets);
  const pending = new Map<AvatarBodyId, Promise<LoadedAvatarSprite | null>>();
  const loaded = new Map<AvatarBodyId, LoadedAvatarSprite | null>();
  let destroyed = false;

  const resolve = (body: AvatarBodyKey): ResolvedAvatarSprite | null =>
    resolveAvatarSprite(body, { manifest, assets: assetMap });

  const load = async (body: AvatarBodyKey): Promise<LoadedAvatarSprite | null> => {
    if (destroyed) {
      throw new Error("AvatarSpriteLoader has been destroyed");
    }

    const id = formatAvatarBodyId(body);
    if (loaded.has(id)) {
      return loaded.get(id) ?? null;
    }

    const existing = pending.get(id);
    if (existing !== undefined) {
      return await existing;
    }

    const record = resolve(body);
    if (record === null) {
      loaded.set(id, null);
      return null;
    }

    const task = fetchAndDecodeSprite(record)
      .then((result) => {
        if (destroyed) {
          result?.texture.destroy(true);
          return null;
        }
        loaded.set(id, result);
        return result;
      })
      .finally(() => {
        pending.delete(id);
      });

    pending.set(id, task);
    return await task;
  };

  const destroy = (): void => {
    if (destroyed) {
      return;
    }
    destroyed = true;
    for (const sprite of loaded.values()) {
      sprite?.texture.destroy(true);
    }
    loaded.clear();
    pending.clear();
  };

  return {
    manifest,
    resolve,
    load,
    destroy,
  };
}
