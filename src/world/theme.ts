import type { WorldBot } from "../server/server.ts";
import type { AvatarClothing, AvatarHair, AvatarSkin } from "../shared/avatar.ts";

/** Background color of the world canvas. */
export const WORLD_BACKGROUND = 0x1d2330;

/** All visible states listed in the map legend, including feed-stale. */
export type LegendStateKey = WorldBot["state"] | "feed-stale";

export const LEGEND_ORDER: readonly LegendStateKey[] = [
  "working",
  "collaborating",
  "waiting",
  "idle",
  "off",
  "feed-stale",
];

/** One distinct 24-bit RGB color per state. */
export const STATE_COLORS: Readonly<Record<LegendStateKey, number>> = {
  working: 0x38bdf8,
  collaborating: 0xa855f7,
  waiting: 0xf59e0b,
  idle: 0x22c55e,
  off: 0x64748b,
  "feed-stale": 0xef4444,
};

/** Human-readable legend labels for each state. */
export const STATE_LABELS: Readonly<Record<LegendStateKey, string>> = {
  working: "Working",
  collaborating: "Working with others",
  waiting: "Waiting",
  idle: "Idle",
  off: "Off",
  "feed-stale": "Feed stale",
};

/** Non-color shape cue kind distinguishing each state on the map and legend. */
export type StateCueKind = "ring" | "linked" | "badge-alert" | "plain" | "sleep" | "dimmed";

/** Non-color visual specification for one state. */
interface StateVisualSpec {
  readonly cue: StateCueKind;
  readonly badgeText: string | null;
  readonly alpha: number;
}

/** Opacity applied to `off` bot markers. */
export const OFF_MARKER_ALPHA = 0.55;

/** Opacity multiplier applied to every marker and link while the feed is stale. */
export const FEED_STALE_MARKER_ALPHA = 0.45;

/** One distinct non-color shape/opacity cue per state, including feed-stale. */
export const STATE_VISUALS: Readonly<Record<LegendStateKey, StateVisualSpec>> = {
  working: { cue: "ring", badgeText: null, alpha: 1 },
  collaborating: { cue: "linked", badgeText: null, alpha: 1 },
  waiting: { cue: "badge-alert", badgeText: "!", alpha: 1 },
  idle: { cue: "plain", badgeText: null, alpha: 1 },
  off: { cue: "sleep", badgeText: "z", alpha: OFF_MARKER_ALPHA },
  "feed-stale": { cue: "dimmed", badgeText: null, alpha: FEED_STALE_MARKER_ALPHA },
};

export interface TileStyle {
  readonly fill: number;
  readonly stroke: number;
}

export const ZONE_COLORS: Readonly<Record<"ground" | "work" | "lounge" | "homes", TileStyle>> = {
  ground: { fill: 0x252d3d, stroke: 0x313c52 },
  work: { fill: 0x24344d, stroke: 0x3b5780 },
  lounge: { fill: 0x263b36, stroke: 0x3d665b },
  homes: { fill: 0x362d42, stroke: 0x57486b },
};

export const MARKER_STROKE_COLOR = 0xf8fafc;
export const COLLAB_LINK_COLOR = 0xc084fc;
export const LABEL_TEXT_COLOR = 0xf1f5f9;
export const PEERS_TEXT_COLOR = 0xd8b4fe;
export const ZONE_LABEL_COLOR = 0x94a3b8;
export const LEGEND_BG_COLOR = 0x0f172a;
export const LEGEND_BORDER_COLOR = 0x334155;

/** Shared office-campus floor trim and Post Office accent colors. */
export const CAMPUS_FLOOR_BORDER_COLOR = 0x2c3c50;
export const CAMPUS_TRIM_ACCENT_COLOR = 0x7c96b4;
export const POST_OFFICE_ACCENT_COLOR = 0x2b4c7e;

/** Dark outline and ground shadow colors for procedural avatars. */
export const AVATAR_OUTLINE_COLOR = 0x0f172a;
export const AVATAR_SHADOW_COLOR = 0x090d16;
export const AVATAR_BOOT_COLOR = 0x1e293b;

/** Distinct 24-bit RGB tints for each avatar skin tone. */
export const AVATAR_SKIN_PALETTE: Readonly<Record<AvatarSkin, number>> = {
  pale: 0xf5e6da,
  fair: 0xf2ccb0,
  olive: 0xd4b083,
  tan: 0xc68b59,
  brown: 0x8d5524,
  deep: 0x52311f,
};

/** Distinct 24-bit RGB colors for each avatar hair color. */
export const AVATAR_HAIR_PALETTE: Readonly<Record<AvatarHair, number>> = {
  black: 0x1e2430,
  brown: 0x6b4226,
  blonde: 0xe6c35c,
  red: 0xb84228,
  white: 0xf1f5f9,
  silver: 0xb8c4d4,
  blue: 0x3b82f6,
  purple: 0x9333ea,
};

/** Distinct 24-bit RGB colors for each avatar clothing color. */
export const AVATAR_CLOTHING_PALETTE: Readonly<Record<AvatarClothing, number>> = {
  teal: 0x14b8a6,
  crimson: 0xdc2626,
  forest: 0x15803d,
  gold: 0xd97706,
  violet: 0x7c3aed,
  slate: 0x64748b,
  ivory: 0xe7e2d4,
  rust: 0xb45309,
};
