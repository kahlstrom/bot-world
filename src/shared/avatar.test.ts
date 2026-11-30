import { describe, expect, it } from "vitest";
import {
  AVATAR_BUILDS,
  AVATAR_CLOTHING_COLORS,
  AVATAR_HAIR_COLORS,
  AVATAR_HEIGHTS,
  AVATAR_RACES,
  AVATAR_SEXES,
  AVATAR_SKIN_TONES,
  AvatarValidationError,
  defaultAppearanceForBotId,
  parseAvatarAppearance,
  parsePartialAvatarAppearance,
  type AvatarAppearance,
} from "./avatar.ts";

describe("defaultAppearanceForBotId", () => {
  it("is deterministic and always returns valid closed-enum fields", () => {
    const ids = [
      "bot-alpha",
      "bot-beta",
      "bot-gamma",
      "bot-private",
      "bot-styled",
      "00000000-0000-0000-0000-000000000000",
    ];

    for (const id of ids) {
      const first = defaultAppearanceForBotId(id);
      const second = defaultAppearanceForBotId(id);
      expect(first).toEqual(second);
      expect(parseAvatarAppearance(first)).toEqual(first);
      expect(AVATAR_RACES).toContain(first.race);
      expect(AVATAR_SEXES).toContain(first.sex);
      expect(AVATAR_HEIGHTS).toContain(first.height);
      expect(AVATAR_BUILDS).toContain(first.build);
      expect(AVATAR_HAIR_COLORS).toContain(first.hair);
      expect(AVATAR_SKIN_TONES).toContain(first.skin);
      expect(AVATAR_CLOTHING_COLORS).toContain(first.clothing);
    }
  });

  it("applies partial appearance overrides while keeping other fields hashed deterministically", () => {
    const botId = "bot-styled";
    const base = defaultAppearanceForBotId(botId);
    const overriddenRace = base.race === "dark-elf" ? "dwarf" : "dark-elf";
    const overriddenHair = base.hair === "silver" ? "purple" : "silver";

    const withOverride = defaultAppearanceForBotId(botId, {
      race: overriddenRace,
      hair: overriddenHair,
    });
    expect(withOverride).toEqual({
      ...base,
      race: overriddenRace,
      hair: overriddenHair,
    });
    expect(defaultAppearanceForBotId(botId, {})).toEqual(base);
    expect(parseAvatarAppearance(withOverride)).toEqual(withOverride);
  });

  it("varies defaults across different bot ids", () => {
    const appearances = new Set<string>();
    const races = new Set<string>();
    for (let i = 0; i < 40; i += 1) {
      const appearance = defaultAppearanceForBotId(`synth-bot-${i}`);
      appearances.add(JSON.stringify(appearance));
      races.add(appearance.race);
    }
    expect(appearances.size).toBeGreaterThan(20);
    expect(races.size).toBe(AVATAR_RACES.length);
  });
});

const APPEARANCE_FIELDS: readonly (keyof AvatarAppearance)[] = [
  "race",
  "sex",
  "height",
  "build",
  "hair",
  "skin",
  "clothing",
];

function assertRejectsInvalidEnumFields(
  parse: (input: unknown) => unknown,
  buildInvalid: (field: keyof AvatarAppearance, sentinel: string) => unknown,
  sentinel: string,
): void {
  for (const field of APPEARANCE_FIELDS) {
    let caught: unknown;
    try {
      parse(buildInvalid(field, sentinel));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AvatarValidationError);
    if (caught instanceof Error) {
      expect(caught.message).toContain(field);
      expect(caught.message).not.toContain(sentinel);
    }
  }
}

describe("parseAvatarAppearance", () => {
  const valid: AvatarAppearance = {
    race: "dwarf",
    sex: "male",
    height: "short",
    build: "stocky",
    hair: "red",
    skin: "fair",
    clothing: "crimson",
  };

  it("accepts a valid appearance matching every closed enum", () => {
    expect(parseAvatarAppearance(valid)).toEqual(valid);
  });

  it("rejects non-objects", () => {
    for (const bad of [null, undefined, "human", 42, true, []]) {
      expect(() => parseAvatarAppearance(bad)).toThrow(AvatarValidationError);
    }
  });

  it("rejects invalid enum values for every field without echoing the untrusted value", () => {
    assertRejectsInvalidEnumFields(
      (input) => parseAvatarAppearance(input),
      (field, sentinel) => ({ ...valid, [field]: sentinel }),
      "x-invalid-secret-enum",
    );
  });

  it("rejects missing required fields and unexpected extra fields", () => {
    const missingRace = {
      sex: "female",
      height: "medium",
      build: "slim",
      hair: "black",
      skin: "olive",
      clothing: "teal",
    };
    expect(() => parseAvatarAppearance(missingRace)).toThrow(AvatarValidationError);

    expect(() =>
      parseAvatarAppearance({
        ...valid,
        extraField: "unexpected",
      }),
    ).toThrow(AvatarValidationError);
  });
});

describe("parsePartialAvatarAppearance", () => {
  it("accepts empty, partial, and full valid appearance objects", () => {
    expect(parsePartialAvatarAppearance({})).toEqual({});
    expect(parsePartialAvatarAppearance({ race: "dark-elf" })).toEqual({ race: "dark-elf" });
    expect(
      parsePartialAvatarAppearance({
        race: "dwarf",
        sex: "female",
        height: "short",
        build: "stocky",
        hair: "red",
        skin: "fair",
        clothing: "crimson",
      }),
    ).toEqual({
      race: "dwarf",
      sex: "female",
      height: "short",
      build: "stocky",
      hair: "red",
      skin: "fair",
      clothing: "crimson",
    });
  });

  it("rejects non-objects, unexpected fields, and invalid enum values without echoing untrusted values", () => {
    for (const bad of [null, undefined, "dark-elf", 42, true, []]) {
      expect(() => parsePartialAvatarAppearance(bad)).toThrow(AvatarValidationError);
    }

    expect(() => parsePartialAvatarAppearance({ race: "dark-elf", extra: "bad" })).toThrow(
      AvatarValidationError,
    );

    assertRejectsInvalidEnumFields(
      (input) => parsePartialAvatarAppearance(input),
      (field, sentinel) => ({ [field]: sentinel }),
      "x-invalid-partial-enum",
    );
  });
});
