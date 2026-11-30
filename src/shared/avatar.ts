import { fnv1a32 } from "./hash.ts";
import { isRecord } from "./isRecord.ts";

export const AVATAR_RACES = ["human", "dark-elf", "dwarf"] as const;
export const AVATAR_SEXES = ["female", "male"] as const;
export const AVATAR_HEIGHTS = ["short", "medium", "tall"] as const;
export const AVATAR_BUILDS = ["slim", "medium", "stocky"] as const;
export const AVATAR_HAIR_COLORS = [
  "black",
  "brown",
  "blonde",
  "red",
  "white",
  "silver",
  "blue",
  "purple",
] as const;
export const AVATAR_SKIN_TONES = [
  "pale",
  "fair",
  "olive",
  "tan",
  "brown",
  "deep",
] as const;
export const AVATAR_CLOTHING_COLORS = [
  "teal",
  "crimson",
  "forest",
  "gold",
  "violet",
  "slate",
  "ivory",
  "rust",
] as const;

export type AvatarRace = (typeof AVATAR_RACES)[number];
export type AvatarSex = (typeof AVATAR_SEXES)[number];
export type AvatarHeight = (typeof AVATAR_HEIGHTS)[number];
export type AvatarBuild = (typeof AVATAR_BUILDS)[number];
export type AvatarHair = (typeof AVATAR_HAIR_COLORS)[number];
export type AvatarSkin = (typeof AVATAR_SKIN_TONES)[number];
export type AvatarClothing = (typeof AVATAR_CLOTHING_COLORS)[number];

export interface AvatarAppearance {
  readonly race: AvatarRace;
  readonly sex: AvatarSex;
  readonly height: AvatarHeight;
  readonly build: AvatarBuild;
  readonly hair: AvatarHair;
  readonly skin: AvatarSkin;
  readonly clothing: AvatarClothing;
}

export type PartialAvatarAppearance = Partial<AvatarAppearance>;

const ALLOWED_APPEARANCE_KEYS: ReadonlySet<string> = new Set([
  "race",
  "sex",
  "height",
  "build",
  "hair",
  "skin",
  "clothing",
]);

/** Error thrown when an avatar appearance payload fails schema or enum validation. */
export class AvatarValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AvatarValidationError";
  }
}

function pickFrom<T>(values: readonly [T, ...T[]], seed: string): T {
  return values[fnv1a32(seed) % values.length] ?? values[0];
}

function parseEnumField<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fieldName: string,
  context: string,
): T {
  if (typeof value === "string") {
    for (const candidate of allowed) {
      if (candidate === value) {
        return candidate;
      }
    }
  }
  throw new AvatarValidationError(
    `Invalid ${context}.${fieldName}: expected one of ${allowed.join(", ")}`,
  );
}

/**
 * Computes a deterministic default `AvatarAppearance` for `botId`, applying any
 * configured field overrides on top of the id-hashed defaults.
 */
export function defaultAppearanceForBotId(
  botId: string,
  overrides?: PartialAvatarAppearance,
): AvatarAppearance {
  const base: AvatarAppearance = {
    race: pickFrom(AVATAR_RACES, `${botId}:race`),
    sex: pickFrom(AVATAR_SEXES, `${botId}:sex`),
    height: pickFrom(AVATAR_HEIGHTS, `${botId}:height`),
    build: pickFrom(AVATAR_BUILDS, `${botId}:build`),
    hair: pickFrom(AVATAR_HAIR_COLORS, `${botId}:hair`),
    skin: pickFrom(AVATAR_SKIN_TONES, `${botId}:skin`),
    clothing: pickFrom(AVATAR_CLOTHING_COLORS, `${botId}:clothing`),
  };
  if (overrides === undefined) {
    return base;
  }
  return {
    race: overrides.race ?? base.race,
    sex: overrides.sex ?? base.sex,
    height: overrides.height ?? base.height,
    build: overrides.build ?? base.build,
    hair: overrides.hair ?? base.hair,
    skin: overrides.skin ?? base.skin,
    clothing: overrides.clothing ?? base.clothing,
  };
}

function validateAppearanceRecord(raw: unknown, context: string): Record<string, unknown> {
  if (!isRecord(raw)) {
    throw new AvatarValidationError(`Invalid ${context}: expected JSON object`);
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_APPEARANCE_KEYS.has(key)) {
      throw new AvatarValidationError(`Invalid ${context}: unexpected field`);
    }
  }

  return raw;
}

/**
 * Validates and narrows an untrusted value into a strict `AvatarAppearance`.
 * Throws `AvatarValidationError` on missing fields, unknown fields, or invalid enum values.
 */
export function parseAvatarAppearance(
  raw: unknown,
  context = "appearance",
): AvatarAppearance {
  const record = validateAppearanceRecord(raw, context);

  return {
    race: parseEnumField(record.race, AVATAR_RACES, "race", context),
    sex: parseEnumField(record.sex, AVATAR_SEXES, "sex", context),
    height: parseEnumField(record.height, AVATAR_HEIGHTS, "height", context),
    build: parseEnumField(record.build, AVATAR_BUILDS, "build", context),
    hair: parseEnumField(record.hair, AVATAR_HAIR_COLORS, "hair", context),
    skin: parseEnumField(record.skin, AVATAR_SKIN_TONES, "skin", context),
    clothing: parseEnumField(record.clothing, AVATAR_CLOTHING_COLORS, "clothing", context),
  };
}

/**
 * Validates and narrows an untrusted value into a `PartialAvatarAppearance`.
 * Every field is optional, but unknown fields or invalid enum values throw `AvatarValidationError`.
 */
export function parsePartialAvatarAppearance(
  raw: unknown,
  context = "appearance",
): PartialAvatarAppearance {
  const record = validateAppearanceRecord(raw, context);

  const result: {
    race?: AvatarRace;
    sex?: AvatarSex;
    height?: AvatarHeight;
    build?: AvatarBuild;
    hair?: AvatarHair;
    skin?: AvatarSkin;
    clothing?: AvatarClothing;
  } = {};

  if (Object.hasOwn(record, "race")) {
    result.race = parseEnumField(record.race, AVATAR_RACES, "race", context);
  }
  if (Object.hasOwn(record, "sex")) {
    result.sex = parseEnumField(record.sex, AVATAR_SEXES, "sex", context);
  }
  if (Object.hasOwn(record, "height")) {
    result.height = parseEnumField(record.height, AVATAR_HEIGHTS, "height", context);
  }
  if (Object.hasOwn(record, "build")) {
    result.build = parseEnumField(record.build, AVATAR_BUILDS, "build", context);
  }
  if (Object.hasOwn(record, "hair")) {
    result.hair = parseEnumField(record.hair, AVATAR_HAIR_COLORS, "hair", context);
  }
  if (Object.hasOwn(record, "skin")) {
    result.skin = parseEnumField(record.skin, AVATAR_SKIN_TONES, "skin", context);
  }
  if (Object.hasOwn(record, "clothing")) {
    result.clothing = parseEnumField(record.clothing, AVATAR_CLOTHING_COLORS, "clothing", context);
  }

  return result;
}
