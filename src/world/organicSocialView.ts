import type { OrganicSocialOverview } from "../server/organicSocial.ts";
import type {
  SocialArtifact,
  SocialEncounter,
  SocialGathering,
} from "../server/socialStore.ts";
import type { ViewportSize } from "./camera.ts";
import type { ScreenPoint, TileCoord } from "./grid.ts";
import { estimateTextWidth } from "./labelLayout.ts";
import {
  isGatheringActive,
  resolveGatheringRegionMatch,
  type PlacementLayout,
} from "./placement.ts";

/** Maximum age (24 hours) for encounters included in ambient speech-bubble replay. */
const SOCIAL_BUBBLE_RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Maximum number of recent encounters cycled as ambient speech bubbles. */
const MAX_REPLAY_ENCOUNTERS = 3;

/** Maximum characters shown inside a compact speech bubble. */
const MAX_BUBBLE_TEXT_CHARS = 72;

/** Fade-in duration (ms) for an ambient speech bubble. */
const BUBBLE_FADE_IN_MS = 450;

/** Full-opacity hold duration (ms) for an ambient speech bubble. */
const BUBBLE_HOLD_MS = 4_800;

/** Fade-out duration (ms) for an ambient speech bubble. */
const BUBBLE_FADE_OUT_MS = 750;

/** Total visible duration (ms) per replayed speech-bubble line. */
const BUBBLE_VISIBLE_MS = BUBBLE_FADE_IN_MS + BUBBLE_HOLD_MS + BUBBLE_FADE_OUT_MS;

/** Quiet gap (ms) between consecutive replayed lines. */
const BUBBLE_GAP_MS = 1_500;

/** Total time slot (ms) per replayed line (visible + quiet gap). */
const BUBBLE_SLOT_MS = BUBBLE_VISIBLE_MS + BUBBLE_GAP_MS;

/** Ambient rest pause (ms) after cycling through all recent lines before replaying again. */
const BUBBLE_CYCLE_PAUSE_MS = 6_000;

const BUBBLE_FADE_IN_FLOOR_MS = 60;
const BUBBLE_MIN_ALPHA = 0.01;
const BUBBLE_WORD_BREAK_WINDOW = 14;

export const BUBBLE_FONT_SIZE = 11;
export const BUBBLE_LINE_HEIGHT = 14;
const BUBBLE_MAX_WIDTH = 176;
const BUBBLE_MIN_WIDTH = 64;
export const BUBBLE_PAD_X = 8;
export const BUBBLE_PAD_Y = 5;
export const BUBBLE_TAIL_HEIGHT = 6;
const BUBBLE_GAP_Y = 6;
const BUBBLE_VIEWPORT_PAD = 8;
const BUBBLE_OFFSCREEN_MARGIN = 48;

/** Roaming-artifact indicator attached to a non-roster-only bot holding 1+ artifacts. */
export interface BotArtifactBadgeModel {
  readonly artifactId: string;
  readonly artifactName: string;
  readonly count: number;
}

/** Active auto-fading speech bubble currently displayed over a non-roster-only bot. */
export interface SpeechBubbleModel {
  readonly encounterId: string;
  readonly lineIndex: number;
  readonly botId: string;
  readonly text: string;
  readonly alpha: number;
}

/** Region tiles softly highlighted on the floor for an active organic gathering. */
export interface GatheringHighlightModel {
  readonly gatheringId: string;
  readonly title: string;
  readonly regionLabel: string;
  readonly regionIds: readonly string[];
  readonly tiles: readonly TileCoord[];
}

/** Pure presentation model derived from `OrganicSocialOverview` for a given frame timestamp. */
interface OrganicSocialViewModel {
  readonly artifactBadgesByBotId: ReadonlyMap<string, BotArtifactBadgeModel>;
  readonly speechBubbles: readonly SpeechBubbleModel[];
  readonly gatheringHighlights: readonly GatheringHighlightModel[];
  readonly activeGatheringParticipantIds: ReadonlySet<string>;
  readonly nextGatheringExpiryAtMs: number | null;
}

/** Screen-space box and tail geometry for a clamped speech bubble. */
interface SpeechBubbleBoxLayout {
  readonly boxX: number;
  readonly boxY: number;
  readonly boxWidth: number;
  readonly boxHeight: number;
  readonly textWidth: number;
  readonly tailX: number;
  readonly tailDirection: "down" | "up";
}

const EMPTY_ARTIFACT_BADGES: ReadonlyMap<string, BotArtifactBadgeModel> = new Map();
const EMPTY_PARTICIPANT_IDS: ReadonlySet<string> = new Set();

const EMPTY_ORGANIC_SOCIAL_VIEW: OrganicSocialViewModel = {
  artifactBadgesByBotId: EMPTY_ARTIFACT_BADGES,
  speechBubbles: [],
  gatheringHighlights: [],
  activeGatheringParticipantIds: EMPTY_PARTICIPANT_IDS,
  nextGatheringExpiryAtMs: null,
};

/** Collapses whitespace and truncates a dialogue line cleanly to fit a compact speech bubble. */
function formatSpeechBubbleText(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_BUBBLE_TEXT_CHARS) {
    return collapsed;
  }
  const limit = MAX_BUBBLE_TEXT_CHARS - 1;
  let cut = collapsed.slice(0, limit);
  const lastSpace = cut.lastIndexOf(" ");
  if (lastSpace > limit - BUBBLE_WORD_BREAK_WINDOW && lastSpace > 0) {
    cut = cut.slice(0, lastSpace);
  }
  return `${cut.replace(/[\s,.;:!?-]+$/, "")}…`;
}

interface ReplayBubbleLine {
  readonly encounterId: string;
  readonly lineIndex: number;
  readonly botId: string;
  readonly text: string;
}

/**
 * Computes the currently visible ambient speech bubble(s) from recent organic encounters,
 * gently replaying lines with fade-in, hold, fade-out, and quiet pauses while excluding
 * `rosterOnly` bots and bots not present on the map.
 */
export function computeSpeechBubbles(options: {
  readonly encounters: readonly SocialEncounter[];
  readonly presentBotIds: ReadonlySet<string>;
  readonly rosterOnlyIds: ReadonlySet<string>;
  readonly nowMs: number;
}): readonly SpeechBubbleModel[] {
  const { encounters, presentBotIds, rosterOnlyIds, nowMs } = options;
  if (encounters.length === 0 || presentBotIds.size === 0 || !Number.isFinite(nowMs)) {
    return [];
  }

  const eligibleEncounters: {
    readonly encounter: SocialEncounter;
    readonly lines: readonly ReplayBubbleLine[];
  }[] = [];

  for (const encounter of encounters) {
    if (nowMs - encounter.timestamp > SOCIAL_BUBBLE_RECENT_WINDOW_MS) {
      continue;
    }
    if (encounter.participantIds.some((id) => rosterOnlyIds.has(id))) {
      continue;
    }
    const lines: ReplayBubbleLine[] = [];
    for (let i = 0; i < encounter.lines.length; i += 1) {
      const line = encounter.lines[i];
      if (
        line === undefined ||
        rosterOnlyIds.has(line.botId) ||
        !presentBotIds.has(line.botId)
      ) {
        continue;
      }
      const formatted = formatSpeechBubbleText(line.text);
      if (formatted.length === 0) {
        continue;
      }
      lines.push({
        encounterId: encounter.id,
        lineIndex: i,
        botId: line.botId,
        text: formatted,
      });
    }
    if (lines.length > 0) {
      eligibleEncounters.push({ encounter, lines });
    }
  }

  if (eligibleEncounters.length === 0) {
    return [];
  }

  eligibleEncounters.sort(
    (a, b) =>
      b.encounter.timestamp - a.encounter.timestamp ||
      b.encounter.id.localeCompare(a.encounter.id),
  );
  const recent = eligibleEncounters.slice(0, MAX_REPLAY_ENCOUNTERS);
  const newest = recent[0];
  if (newest === undefined) {
    return [];
  }

  const replayQueue: ReplayBubbleLine[] = [];
  for (const entry of recent) {
    replayQueue.push(...entry.lines);
  }
  if (replayQueue.length === 0) {
    return [];
  }

  const elapsed = Math.max(0, nowMs - newest.encounter.timestamp);
  const activeSpanMs = replayQueue.length * BUBBLE_SLOT_MS;
  const cycleMs = activeSpanMs + BUBBLE_CYCLE_PAUSE_MS;
  const phase = elapsed % cycleMs;
  if (phase >= activeSpanMs) {
    return [];
  }

  const slotIndex = Math.floor(phase / BUBBLE_SLOT_MS);
  const slotOffset = phase - slotIndex * BUBBLE_SLOT_MS;
  if (slotOffset >= BUBBLE_VISIBLE_MS) {
    return [];
  }

  const activeLine = replayQueue[slotIndex];
  if (activeLine === undefined) {
    return [];
  }

  let alpha: number;
  if (slotOffset < BUBBLE_FADE_IN_MS) {
    alpha = Math.min(1, (slotOffset + BUBBLE_FADE_IN_FLOOR_MS) / BUBBLE_FADE_IN_MS);
  } else if (slotOffset <= BUBBLE_FADE_IN_MS + BUBBLE_HOLD_MS) {
    alpha = 1;
  } else {
    const fadeOutOffset = slotOffset - (BUBBLE_FADE_IN_MS + BUBBLE_HOLD_MS);
    alpha = Math.max(0, 1 - fadeOutOffset / BUBBLE_FADE_OUT_MS);
  }

  if (alpha <= BUBBLE_MIN_ALPHA) {
    return [];
  }

  return [
    {
      encounterId: activeLine.encounterId,
      lineIndex: activeLine.lineIndex,
      botId: activeLine.botId,
      text: activeLine.text,
      alpha,
    },
  ];
}

/** Maps each non-roster-only bot currently on the map holding 1+ roaming artifacts to a badge model. */
function computeArtifactBadgesByBotId(
  artifacts: readonly SocialArtifact[],
  presentBotIds: ReadonlySet<string>,
  rosterOnlyIds: ReadonlySet<string>,
): ReadonlyMap<string, BotArtifactBadgeModel> {
  if (artifacts.length === 0 || presentBotIds.size === 0) {
    return EMPTY_ARTIFACT_BADGES;
  }
  const badges = new Map<string, BotArtifactBadgeModel>();
  for (const artifact of artifacts) {
    const holderId = artifact.holderBotId;
    if (rosterOnlyIds.has(holderId) || !presentBotIds.has(holderId)) {
      continue;
    }
    const existing = badges.get(holderId);
    if (existing === undefined) {
      badges.set(holderId, {
        artifactId: artifact.id,
        artifactName: artifact.name,
        count: 1,
      });
    } else {
      badges.set(holderId, {
        ...existing,
        count: existing.count + 1,
      });
    }
  }
  return badges;
}

/** Resolves soft region highlights and active non-roster-only participants for active gatherings. */
function computeGatheringHighlights(options: {
  readonly gatherings: readonly SocialGathering[];
  readonly layout: PlacementLayout;
  readonly rosterOnlyIds: ReadonlySet<string>;
  readonly nowMs: number;
}): {
  readonly highlights: readonly GatheringHighlightModel[];
  readonly activeParticipantIds: ReadonlySet<string>;
  readonly nextExpiryAtMs: number | null;
} {
  const { gatherings, layout, rosterOnlyIds, nowMs } = options;
  if (gatherings.length === 0) {
    return {
      highlights: [],
      activeParticipantIds: EMPTY_PARTICIPANT_IDS,
      nextExpiryAtMs: null,
    };
  }

  const highlights: GatheringHighlightModel[] = [];
  const activeParticipantIds = new Set<string>();
  let nextExpiryAtMs: number | null = null;

  for (const gathering of gatherings) {
    if (rosterOnlyIds.has(gathering.hostBotId) || !isGatheringActive(gathering, nowMs)) {
      continue;
    }
    if (nextExpiryAtMs === null || gathering.expiresAt < nextExpiryAtMs) {
      nextExpiryAtMs = gathering.expiresAt;
    }
    const matched = resolveGatheringRegionMatch(layout, gathering.regionLabel);
    if (matched.tiles.length === 0) {
      continue;
    }
    highlights.push({
      gatheringId: gathering.id,
      title: gathering.title,
      regionLabel: gathering.regionLabel,
      regionIds: matched.regionIds,
      tiles: matched.tiles,
    });
    activeParticipantIds.add(gathering.hostBotId);
    for (const inviteeId of gathering.invitedBotIds) {
      if (!rosterOnlyIds.has(inviteeId)) {
        activeParticipantIds.add(inviteeId);
      }
    }
  }

  return { highlights, activeParticipantIds, nextExpiryAtMs };
}

/** Builds the complete pure organic-social presentation view-model for a snapshot frame. */
export function buildOrganicSocialViewModel(options: {
  readonly overview: OrganicSocialOverview | null | undefined;
  readonly layout: PlacementLayout;
  readonly presentBotIds: ReadonlySet<string>;
  readonly rosterOnlyIds: ReadonlySet<string>;
  readonly nowMs: number;
}): OrganicSocialViewModel {
  const { overview, layout, presentBotIds, rosterOnlyIds, nowMs } = options;
  if (overview === null || overview === undefined) {
    return EMPTY_ORGANIC_SOCIAL_VIEW;
  }

  const artifactBadgesByBotId = computeArtifactBadgesByBotId(
    overview.artifacts,
    presentBotIds,
    rosterOnlyIds,
  );
  const speechBubbles = computeSpeechBubbles({
    encounters: overview.encounters,
    presentBotIds,
    rosterOnlyIds,
    nowMs,
  });
  const gatheringResult = computeGatheringHighlights({
    gatherings: overview.gatherings,
    layout,
    rosterOnlyIds,
    nowMs,
  });

  return {
    artifactBadgesByBotId,
    speechBubbles,
    gatheringHighlights: gatheringResult.highlights,
    activeGatheringParticipantIds: gatheringResult.activeParticipantIds,
    nextGatheringExpiryAtMs: gatheringResult.nextExpiryAtMs,
  };
}

/**
 * Computes a viewport-clamped screen-space speech bubble rectangle above (or flipped below)
 * a speaker bot. Returns `null` when the speaker itself is off-screen.
 */
export function computeSpeechBubbleBoxLayout(options: {
  readonly text: string;
  readonly speakerScreen: ScreenPoint;
  readonly anchorTopY: number;
  readonly anchorBottomY: number;
  readonly viewport: ViewportSize;
  readonly estimateWrappedHeight: (
    text: string,
    fontSize: number,
    lineHeight: number,
    maxWidth: number,
  ) => number;
}): SpeechBubbleBoxLayout | null {
  const { text, speakerScreen, anchorTopY, anchorBottomY, viewport, estimateWrappedHeight } =
    options;
  if (viewport.width <= 0 || viewport.height <= 0) {
    return null;
  }
  if (
    speakerScreen.x < -BUBBLE_OFFSCREEN_MARGIN ||
    speakerScreen.x > viewport.width + BUBBLE_OFFSCREEN_MARGIN ||
    speakerScreen.y < -BUBBLE_OFFSCREEN_MARGIN ||
    speakerScreen.y > viewport.height + BUBBLE_OFFSCREEN_MARGIN
  ) {
    return null;
  }

  const maxBoxWidth = Math.max(
    BUBBLE_MIN_WIDTH,
    Math.min(BUBBLE_MAX_WIDTH, viewport.width - BUBBLE_VIEWPORT_PAD * 2),
  );
  const maxTextWidth = Math.max(24, maxBoxWidth - BUBBLE_PAD_X * 2);
  const singleLineWidth = estimateTextWidth(text, BUBBLE_FONT_SIZE);
  const textWidth = Math.min(maxTextWidth, singleLineWidth);
  const boxWidth = Math.max(
    BUBBLE_MIN_WIDTH,
    Math.min(maxBoxWidth, Math.ceil(textWidth) + BUBBLE_PAD_X * 2),
  );
  const wrappedHeight = estimateWrappedHeight(
    text,
    BUBBLE_FONT_SIZE,
    BUBBLE_LINE_HEIGHT,
    boxWidth - BUBBLE_PAD_X * 2,
  );
  const boxHeight = wrappedHeight + BUBBLE_PAD_Y * 2;

  const maxBoxX = Math.max(BUBBLE_VIEWPORT_PAD, viewport.width - boxWidth - BUBBLE_VIEWPORT_PAD);
  const boxX = Math.min(maxBoxX, Math.max(BUBBLE_VIEWPORT_PAD, speakerScreen.x - boxWidth / 2));

  const maxBoxY = Math.max(BUBBLE_VIEWPORT_PAD, viewport.height - boxHeight - BUBBLE_VIEWPORT_PAD);
  const preferredY = anchorTopY - BUBBLE_TAIL_HEIGHT - BUBBLE_GAP_Y - boxHeight;
  const fallbackY = anchorBottomY + BUBBLE_TAIL_HEIGHT + BUBBLE_GAP_Y;

  let boxY: number;
  let tailDirection: "down" | "up";
  if (preferredY >= BUBBLE_VIEWPORT_PAD) {
    boxY = Math.min(maxBoxY, preferredY);
    tailDirection = "down";
  } else {
    boxY = Math.max(BUBBLE_VIEWPORT_PAD, Math.min(maxBoxY, fallbackY));
    tailDirection = "up";
  }

  const tailMinX = boxX + Math.min(12, boxWidth / 2);
  const tailMaxX = boxX + boxWidth - Math.min(12, boxWidth / 2);
  const tailX = Math.min(tailMaxX, Math.max(tailMinX, speakerScreen.x));

  return {
    boxX,
    boxY,
    boxWidth,
    boxHeight,
    textWidth: boxWidth - BUBBLE_PAD_X * 2,
    tailX,
    tailDirection,
  };
}

/** Lightweight fingerprint of visual-relevant fields in `OrganicSocialOverview`. */
export function organicSocialVisualKey(overview: OrganicSocialOverview | null): string {
  if (overview === null) {
    return "null";
  }
  return JSON.stringify({
    encounters: overview.encounters.map((enc) => ({
      id: enc.id,
      timestamp: enc.timestamp,
      participantIds: enc.participantIds,
      lines: enc.lines,
    })),
    artifacts: overview.artifacts.map((art) => ({
      id: art.id,
      name: art.name,
      holderBotId: art.holderBotId,
    })),
    gatherings: overview.gatherings.map((g) => ({
      id: g.id,
      createdAt: g.createdAt,
      expiresAt: g.expiresAt,
      hostBotId: g.hostBotId,
      regionLabel: g.regionLabel,
      title: g.title,
      invitedBotIds: g.invitedBotIds,
    })),
  });
}
