import { describe, expect, it } from "vitest";
import {
  AVATAR_CLOTHING_COLORS,
  AVATAR_HAIR_COLORS,
  AVATAR_SKIN_TONES,
} from "../shared/avatar.ts";
import {
  AVATAR_BOOT_COLOR,
  AVATAR_CLOTHING_PALETTE,
  AVATAR_HAIR_PALETTE,
  AVATAR_OUTLINE_COLOR,
  AVATAR_SHADOW_COLOR,
  AVATAR_SKIN_PALETTE,
  CAMPUS_FLOOR_BORDER_COLOR,
  CAMPUS_TRIM_ACCENT_COLOR,
  FEED_STALE_MARKER_ALPHA,
  LEGEND_ORDER,
  OFF_MARKER_ALPHA,
  POST_OFFICE_ACCENT_COLOR,
  STATE_COLORS,
  STATE_LABELS,
  STATE_VISUALS,
  WORLD_BACKGROUND,
  ZONE_COLORS,
  type StateCueKind,
  type TileStyle,
} from "./theme.ts";

function expectValidTileStyle(style: TileStyle): void {
  expect(Number.isInteger(style.fill)).toBe(true);
  expect(style.fill).toBeGreaterThanOrEqual(0);
  expect(style.fill).toBeLessThanOrEqual(0xffffff);
  expect(Number.isInteger(style.stroke)).toBe(true);
  expect(style.stroke).toBeGreaterThanOrEqual(0);
  expect(style.stroke).toBeLessThanOrEqual(0xffffff);
}

describe("world theme", () => {
  it("uses a 24-bit RGB background color", () => {
    expect(Number.isInteger(WORLD_BACKGROUND)).toBe(true);
    expect(WORLD_BACKGROUND).toBeGreaterThanOrEqual(0);
    expect(WORLD_BACKGROUND).toBeLessThanOrEqual(0xffffff);
  });

  it("assigns a distinct 24-bit RGB color and label to every state including feed-stale", () => {
    expect(LEGEND_ORDER).toEqual([
      "working",
      "collaborating",
      "waiting",
      "idle",
      "off",
      "feed-stale",
    ]);

    const seenColors = new Set<number>();
    for (const key of LEGEND_ORDER) {
      const color = STATE_COLORS[key];
      expect(Number.isInteger(color)).toBe(true);
      expect(color).toBeGreaterThanOrEqual(0);
      expect(color).toBeLessThanOrEqual(0xffffff);
      expect(seenColors.has(color)).toBe(false);
      seenColors.add(color);
      expect(STATE_LABELS[key].length).toBeGreaterThan(0);
    }
  });

  it("uses valid 24-bit RGB colors for all zones", () => {
    for (const style of Object.values(ZONE_COLORS)) {
      expectValidTileStyle(style);
    }
  });

  it("assigns a distinct non-color shape cue to every state including feed-stale", () => {
    const seenCues = new Set<StateCueKind>();
    for (const key of LEGEND_ORDER) {
      const spec = STATE_VISUALS[key];
      expect(seenCues.has(spec.cue)).toBe(false);
      seenCues.add(spec.cue);
      expect(spec.alpha).toBeGreaterThan(0);
      expect(spec.alpha).toBeLessThanOrEqual(1);
    }

    expect(STATE_VISUALS.working).toEqual({ cue: "ring", badgeText: null, alpha: 1 });
    expect(STATE_VISUALS.collaborating).toEqual({
      cue: "linked",
      badgeText: null,
      alpha: 1,
    });
    expect(STATE_VISUALS.waiting).toEqual({
      cue: "badge-alert",
      badgeText: "!",
      alpha: 1,
    });
    expect(STATE_VISUALS.idle).toEqual({ cue: "plain", badgeText: null, alpha: 1 });
    expect(STATE_VISUALS.off).toEqual({
      cue: "sleep",
      badgeText: "z",
      alpha: OFF_MARKER_ALPHA,
    });
    expect(STATE_VISUALS["feed-stale"]).toEqual({
      cue: "dimmed",
      badgeText: null,
      alpha: FEED_STALE_MARKER_ALPHA,
    });
    expect(OFF_MARKER_ALPHA).toBeLessThan(1);
    expect(FEED_STALE_MARKER_ALPHA).toBeLessThan(1);
  });

  it("assigns a distinct 24-bit RGB color to every avatar skin, hair, and clothing enum value", () => {
    const checkPalette = <K extends string>(
      keys: readonly K[],
      palette: Readonly<Record<K, number>>,
    ): void => {
      const seen = new Set<number>();
      for (const key of keys) {
        const color = palette[key];
        expect(Number.isInteger(color)).toBe(true);
        expect(color).toBeGreaterThanOrEqual(0);
        expect(color).toBeLessThanOrEqual(0xffffff);
        expect(seen.has(color)).toBe(false);
        seen.add(color);
      }
    };

    checkPalette(AVATAR_SKIN_TONES, AVATAR_SKIN_PALETTE);
    checkPalette(AVATAR_HAIR_COLORS, AVATAR_HAIR_PALETTE);
    checkPalette(AVATAR_CLOTHING_COLORS, AVATAR_CLOTHING_PALETTE);

    for (const color of [
      AVATAR_OUTLINE_COLOR,
      AVATAR_SHADOW_COLOR,
      AVATAR_BOOT_COLOR,
      CAMPUS_FLOOR_BORDER_COLOR,
      CAMPUS_TRIM_ACCENT_COLOR,
      POST_OFFICE_ACCENT_COLOR,
    ]) {
      expect(Number.isInteger(color)).toBe(true);
      expect(color).toBeGreaterThanOrEqual(0);
      expect(color).toBeLessThanOrEqual(0xffffff);
    }
  });
});
