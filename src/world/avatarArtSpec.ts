import type {
  AvatarAppearance,
  AvatarBuild,
  AvatarHeight,
  AvatarRace,
  AvatarSex,
} from "../shared/avatar.ts";

/** Pixel dimensions of every base-body avatar sprite frame. */
export interface AvatarSpriteFrame {
  readonly width: number;
  readonly height: number;
}

/** Pixel coordinate of the foot anchor inside a sprite frame. */
export interface AvatarSpriteFoot {
  readonly x: number;
  readonly y: number;
}

/** Normalized `(0..1)` Pixi texture anchor corresponding to the foot point. */
export interface AvatarSpriteAnchor {
  readonly x: number;
  readonly y: number;
}

export const AVATAR_SPRITE_FRAME = {
  width: 64,
  height: 80,
} as const satisfies AvatarSpriteFrame;

export const AVATAR_SPRITE_FOOT = {
  x: 32,
  y: 74,
} as const satisfies AvatarSpriteFoot;

export const AVATAR_SPRITE_ANCHOR = {
  x: AVATAR_SPRITE_FOOT.x / AVATAR_SPRITE_FRAME.width,
  y: AVATAR_SPRITE_FOOT.y / AVATAR_SPRITE_FRAME.height,
} as const satisfies AvatarSpriteAnchor;

export const AVATAR_SPRITE_POSE = "idle" as const;
export type AvatarSpritePose = typeof AVATAR_SPRITE_POSE;

export const AVATAR_SPRITE_DIRECTION = "se" as const;
export type AvatarSpriteDirection = typeof AVATAR_SPRITE_DIRECTION;

export const AVATAR_SPRITE_SCALE_MODE = "nearest" as const;

/** Uniform runtime scale applied about the foot anchor per avatar height. */
export const AVATAR_SPRITE_HEIGHT_SCALE = {
  short: 0.86,
  medium: 1.0,
  tall: 1.16,
} as const satisfies Readonly<Record<AvatarHeight, number>>;

/**
 * Target inclusive opaque-top-to-foot (`y = AVATAR_SPRITE_FOOT.y`) pixel height per race
 * before applying `AVATAR_SPRITE_HEIGHT_SCALE`.
 */
export const AVATAR_SPRITE_RACE_TARGET_HEIGHT = {
  dwarf: 48,
  human: 54,
  "dark-elf": 58,
} as const satisfies Readonly<Record<AvatarRace, number>>;

export const COLOR_KEY_CHANNELS = ["skin", "hair", "clothing"] as const;
export type ColorKeyChannel = (typeof COLOR_KEY_CHANNELS)[number];

export const COLOR_KEY_SHADE_COUNT = 4;

export type HexColor = `#${string}`;
export type ColorKeyRamp = readonly [HexColor, HexColor, HexColor, HexColor];
export type AvatarColorKeyRamps = Readonly<Record<ColorKeyChannel, ColorKeyRamp>>;

/**
 * Reserved 4-shade color-key ramps (highlight to shadow) in source base-body art.
 * Palette swapping matches these exact colors and replaces them by shade index.
 */
export const AVATAR_COLOR_KEY_RAMPS = {
  skin: ["#C8FF80", "#88E000", "#50A000", "#306000"],
  hair: ["#FF80FF", "#E000E0", "#A000A0", "#600060"],
  clothing: ["#80FFFF", "#00C8C8", "#008080", "#004040"],
} as const satisfies AvatarColorKeyRamps;

/** Body traits that select one of the 18 base-body sprite files. */
export type AvatarBodyKey = Pick<AvatarAppearance, "race" | "sex" | "build">;

/** Canonical identifier for one base-body combination (`dark-elf` keeps its hyphen). */
export type AvatarBodyId = `${AvatarRace}-${AvatarSex}-${AvatarBuild}`;

/** Canonical PNG file name for one base-body sprite. */
export type AvatarSpriteFileName = `${AvatarBodyId}-${AvatarSpritePose}-${AvatarSpriteDirection}.png`;

/** Formats a body key into its canonical `{race}-{sex}-{build}` identifier. */
export function formatAvatarBodyId(body: AvatarBodyKey): AvatarBodyId {
  return `${body.race}-${body.sex}-${body.build}`;
}

/** Formats a body key into its canonical `{race}-{sex}-{build}-idle-se.png` file name. */
export function formatAvatarSpriteFileName(body: AvatarBodyKey): AvatarSpriteFileName {
  return `${formatAvatarBodyId(body)}-${AVATAR_SPRITE_POSE}-${AVATAR_SPRITE_DIRECTION}.png`;
}
