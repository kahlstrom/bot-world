import type { OrganicSocialOverview } from "../server/organicSocial.ts";
import type { WorldBot } from "../server/server.ts";
import type {
  OrganicSocialState,
  SocialArtifact,
  SocialBulletinPin,
  SocialEncounter,
  SocialGathering,
} from "../server/socialStore.ts";
import { isGatheringActive } from "./placement.ts";
import {
  LABEL_TEXT_COLOR,
  LEGEND_BG_COLOR,
  LEGEND_BORDER_COLOR,
  STATE_COLORS,
  WORLD_BACKGROUND,
  ZONE_LABEL_COLOR,
} from "./theme.ts";
import {
  buildBotNameLookup,
  formatBuildLogTimestamp,
  type WorldLogDomButton,
  type WorldLogDomDocument,
  type WorldLogDomElement,
  type WorldLogHost,
  type WorldLogKeyEvent,
} from "./worldLog.ts";

const STYLE_ELEMENT_ID = "bot-world-social-panel-styles";
const PANEL_ELEMENT_ID = "bw-social-panel";

/** Tab identifiers for the collapsible Town Bulletin & Social panel. */
export type SocialPanelTabId = "bulletin" | "chats" | "gags" | "artifacts" | "gatherings";

interface SocialTabDef {
  readonly id: SocialPanelTabId;
  readonly label: string;
  readonly ariaLabel: string;
  readonly emptyText: string;
}

const SOCIAL_TAB_DEFS: readonly SocialTabDef[] = [
  {
    id: "bulletin",
    label: "Bulletin",
    ariaLabel: "Bulletin pins",
    emptyText: "No bulletin pins yet.",
  },
  {
    id: "chats",
    label: "Chats",
    ariaLabel: "Recent chats",
    emptyText: "No recent chats yet.",
  },
  {
    id: "gags",
    label: "Gags",
    ariaLabel: "Running gags",
    emptyText: "No running gags yet.",
  },
  {
    id: "artifacts",
    label: "Artifacts",
    ariaLabel: "Roaming artifacts",
    emptyText: "No roaming artifacts yet.",
  },
  {
    id: "gatherings",
    label: "Gatherings",
    ariaLabel: "Active gatherings",
    emptyText: "No active gatherings right now.",
  },
];

type SocialRelationshipTag = OrganicSocialState["relationshipTags"][number];

type SocialBotIdentity = Pick<
  WorldBot,
  "id" | "name" | "rosterOnly" | "provider" | "providerLabel"
>;

interface SocialPanelUpdateInput {
  readonly overview: OrganicSocialOverview | null;
  readonly bots?: readonly SocialBotIdentity[];
}

interface SocialPanelOptions {
  readonly visible?: boolean;
  readonly worldLogVisible?: boolean;
  readonly onFocusRegion?: (regionLabel: string) => void;
}

interface SocialPanel {
  readonly update: (input: SocialPanelUpdateInput, nowMs?: number) => void;
  readonly refreshTimestamps: (nowMs?: number) => void;
  readonly getActiveTab: () => SocialPanelTabId;
  readonly setActiveTab: (tab: SocialPanelTabId, nowMs?: number) => void;
  readonly isOpen: () => boolean;
  readonly setOpen: (open: boolean, nowMs?: number) => void;
  readonly isVisible: () => boolean;
  readonly setVisible: (visible: boolean) => void;
  readonly setWorldLogVisible: (worldLogVisible: boolean) => void;
  readonly destroy: () => void;
}

interface FormattedBudget {
  readonly remainingToday: number;
  readonly dailyCap: number;
  readonly capReached: boolean;
  readonly text: string;
}

interface FormattedBulletinPin {
  readonly id: string;
  readonly authorBotId: string;
  readonly authorLabel: string;
  readonly regionLabel: string | null;
  readonly text: string;
  readonly createdAt: number;
  readonly timeLabel: string;
  readonly isoTimestamp: string;
}

interface FormattedEncounterLine {
  readonly botId: string;
  readonly speakerLabel: string;
  readonly text: string;
}

interface FormattedEncounter {
  readonly id: string;
  readonly participantLabels: readonly string[];
  readonly regionLabel: string | null;
  readonly lines: readonly FormattedEncounterLine[];
  readonly timestamp: number;
  readonly timeLabel: string;
  readonly isoTimestamp: string;
}

interface FormattedRelationshipTag {
  readonly id: string;
  readonly pairKey: string;
  readonly pairLabel: string;
  readonly tag: string;
  readonly updatedAt: number;
  readonly timeLabel: string;
  readonly isoTimestamp: string;
}

interface FormattedArtifactNote {
  readonly botId: string;
  readonly authorLabel: string;
  readonly text: string;
  readonly timestamp: number;
  readonly timeLabel: string;
  readonly isoTimestamp: string;
}

interface FormattedArtifact {
  readonly id: string;
  readonly name: string;
  readonly holderBotId: string;
  readonly holderLabel: string;
  readonly latestNote: FormattedArtifactNote | null;
}

interface FormattedGathering {
  readonly id: string;
  readonly title: string;
  readonly regionLabel: string | null;
  readonly hostBotId: string;
  readonly hostLabel: string;
  readonly inviteeLabels: readonly string[];
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly remainingLabel: string;
}

/** Pure formatted display model for all sections of the Town Bulletin & Social panel. */
interface FormattedSocialPanelModel {
  readonly budget: FormattedBudget | null;
  readonly bulletinPins: readonly FormattedBulletinPin[];
  readonly encounters: readonly FormattedEncounter[];
  readonly relationshipTags: readonly FormattedRelationshipTag[];
  readonly artifacts: readonly FormattedArtifact[];
  readonly gatherings: readonly FormattedGathering[];
  readonly totalCount: number;
}

function toCssHex(color: number): string {
  return `#${color.toString(16).padStart(6, "0")}`;
}

function resolveBotLabel(botId: string, namesById: ReadonlyMap<string, string>): string {
  const resolved = namesById.get(botId)?.trim();
  return resolved !== undefined && resolved.length > 0 ? resolved : botId;
}

function normalizeOptionalText(raw: string | undefined): string | null {
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function formatIsoTimestamp(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) {
    return "";
  }
  return new Date(timestampMs).toISOString();
}

function formatGatheringRemaining(expiresAtMs: number, nowMs: number): string {
  if (!Number.isFinite(expiresAtMs) || !Number.isFinite(nowMs)) {
    return "active";
  }
  const remainingSeconds = Math.max(0, Math.floor((expiresAtMs - nowMs) / 1000));
  if (remainingSeconds < 60) {
    return "ending soon";
  }
  const remainingMinutes = Math.floor(remainingSeconds / 60);
  if (remainingMinutes < 60) {
    return `${remainingMinutes}m left`;
  }
  const remainingHours = Math.floor(remainingMinutes / 60);
  if (remainingHours < 24) {
    return `${remainingHours}h left`;
  }
  const remainingDays = Math.floor(remainingHours / 24);
  return `${remainingDays}d left`;
}

function formatBulletinPins(
  pins: readonly SocialBulletinPin[],
  namesById: ReadonlyMap<string, string>,
  rosterOnlyIds: ReadonlySet<string>,
  nowMs: number,
): readonly FormattedBulletinPin[] {
  return pins
    .filter((pin) => !rosterOnlyIds.has(pin.authorBotId))
    .slice()
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
    .map((pin) => ({
      id: pin.id,
      authorBotId: pin.authorBotId,
      authorLabel: resolveBotLabel(pin.authorBotId, namesById),
      regionLabel: normalizeOptionalText(pin.regionLabel),
      text: pin.text.trim(),
      createdAt: pin.createdAt,
      timeLabel: formatBuildLogTimestamp(pin.createdAt, nowMs),
      isoTimestamp: formatIsoTimestamp(pin.createdAt),
    }));
}

function formatEncounters(
  encounters: readonly SocialEncounter[],
  namesById: ReadonlyMap<string, string>,
  rosterOnlyIds: ReadonlySet<string>,
  nowMs: number,
): readonly FormattedEncounter[] {
  return encounters
    .filter(
      (enc) =>
        !enc.participantIds.some((id) => rosterOnlyIds.has(id)) &&
        !enc.lines.some((line) => rosterOnlyIds.has(line.botId)),
    )
    .slice()
    .sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id))
    .map((enc) => ({
      id: enc.id,
      participantLabels: enc.participantIds.map((id) => resolveBotLabel(id, namesById)),
      regionLabel: normalizeOptionalText(enc.regionLabel),
      lines: enc.lines.map((line) => ({
        botId: line.botId,
        speakerLabel: resolveBotLabel(line.botId, namesById),
        text: line.text.trim(),
      })),
      timestamp: enc.timestamp,
      timeLabel: formatBuildLogTimestamp(enc.timestamp, nowMs),
      isoTimestamp: formatIsoTimestamp(enc.timestamp),
    }));
}

function formatRelationshipTags(
  tags: readonly SocialRelationshipTag[],
  namesById: ReadonlyMap<string, string>,
  rosterOnlyIds: ReadonlySet<string>,
  nowMs: number,
): readonly FormattedRelationshipTag[] {
  return tags
    .filter((entry) => !rosterOnlyIds.has(entry.botIds[0]) && !rosterOnlyIds.has(entry.botIds[1]))
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
    .map((entry) => {
      const first = resolveBotLabel(entry.botIds[0], namesById);
      const second = resolveBotLabel(entry.botIds[1], namesById);
      return {
        id: entry.id,
        pairKey: entry.pairKey,
        pairLabel: `${first} & ${second}`,
        tag: entry.tag.trim(),
        updatedAt: entry.updatedAt,
        timeLabel: formatBuildLogTimestamp(entry.updatedAt, nowMs),
        isoTimestamp: formatIsoTimestamp(entry.updatedAt),
      };
    });
}

function formatArtifacts(
  artifacts: readonly SocialArtifact[],
  namesById: ReadonlyMap<string, string>,
  rosterOnlyIds: ReadonlySet<string>,
  nowMs: number,
): readonly FormattedArtifact[] {
  const formatted = artifacts
    .filter((artifact) => !rosterOnlyIds.has(artifact.holderBotId))
    .map((artifact) => {
      let latest: {
        readonly entry: SocialArtifact["history"][number];
        readonly index: number;
      } | null = null;
      for (let i = 0; i < artifact.history.length; i += 1) {
        const entry = artifact.history[i];
        if (entry === undefined || rosterOnlyIds.has(entry.botId)) {
          continue;
        }
        if (
          latest === null ||
          entry.timestamp > latest.entry.timestamp ||
          (entry.timestamp === latest.entry.timestamp && i > latest.index)
        ) {
          latest = { entry, index: i };
        }
      }
      const latestNote: FormattedArtifactNote | null =
        latest !== null
          ? {
              botId: latest.entry.botId,
              authorLabel: resolveBotLabel(latest.entry.botId, namesById),
              text: latest.entry.note.trim(),
              timestamp: latest.entry.timestamp,
              timeLabel: formatBuildLogTimestamp(latest.entry.timestamp, nowMs),
              isoTimestamp: formatIsoTimestamp(latest.entry.timestamp),
            }
          : null;
      return {
        id: artifact.id,
        name: artifact.name.trim(),
        holderBotId: artifact.holderBotId,
        holderLabel: resolveBotLabel(artifact.holderBotId, namesById),
        latestNote,
      };
    });

  formatted.sort(
    (a, b) =>
      (b.latestNote?.timestamp ?? -1) - (a.latestNote?.timestamp ?? -1) ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
  );
  return formatted;
}

function formatGatherings(
  gatherings: readonly SocialGathering[],
  namesById: ReadonlyMap<string, string>,
  rosterOnlyIds: ReadonlySet<string>,
  nowMs: number,
): readonly FormattedGathering[] {
  return gatherings
    .filter((g) => !rosterOnlyIds.has(g.hostBotId) && isGatheringActive(g, nowMs))
    .slice()
    .sort(
      (a, b) =>
        b.createdAt - a.createdAt || a.expiresAt - b.expiresAt || a.id.localeCompare(b.id),
    )
    .map((g) => ({
      id: g.id,
      title: g.title.trim(),
      regionLabel: normalizeOptionalText(g.regionLabel),
      hostBotId: g.hostBotId,
      hostLabel: resolveBotLabel(g.hostBotId, namesById),
      inviteeLabels: g.invitedBotIds
        .filter((id) => !rosterOnlyIds.has(id))
        .map((id) => resolveBotLabel(id, namesById)),
      createdAt: g.createdAt,
      expiresAt: g.expiresAt,
      remainingLabel: formatGatheringRemaining(g.expiresAt, nowMs),
    }));
}

/**
 * Formats an `OrganicSocialOverview` into sorted, privacy-filtered display models for each tab.
 * Reuses `buildBotNameLookup` from `worldLog.ts` to resolve display names and exclude roster-only bots.
 */
export function formatSocialPanelModel(
  overview: OrganicSocialOverview | null,
  bots: readonly SocialBotIdentity[] = [],
  nowMs: number = Date.now(),
): FormattedSocialPanelModel {
  if (overview === null) {
    return {
      budget: null,
      bulletinPins: [],
      encounters: [],
      relationshipTags: [],
      artifacts: [],
      gatherings: [],
      totalCount: 0,
    };
  }

  const { namesById, rosterOnlyIds } = buildBotNameLookup(bots);
  const { remainingToday, dailyCap, capReached } = overview.dailyBudget;
  const budgetText = capReached
    ? `Today's budget: ${remainingToday} / ${dailyCap} (cap reached)`
    : `Today's budget: ${remainingToday} / ${dailyCap}`;

  const bulletinPins = formatBulletinPins(overview.bulletinPins, namesById, rosterOnlyIds, nowMs);
  const encounters = formatEncounters(overview.encounters, namesById, rosterOnlyIds, nowMs);
  const relationshipTags = formatRelationshipTags(
    overview.relationshipTags,
    namesById,
    rosterOnlyIds,
    nowMs,
  );
  const artifacts = formatArtifacts(overview.artifacts, namesById, rosterOnlyIds, nowMs);
  const gatherings = formatGatherings(overview.gatherings, namesById, rosterOnlyIds, nowMs);

  return {
    budget: {
      remainingToday,
      dailyCap,
      capReached,
      text: budgetText,
    },
    bulletinPins,
    encounters,
    relationshipTags,
    artifacts,
    gatherings,
    totalCount:
      bulletinPins.length +
      encounters.length +
      relationshipTags.length +
      artifacts.length +
      gatherings.length,
  };
}

interface SocialContentKeys {
  readonly budget: string;
  readonly tabs: Readonly<Record<SocialPanelTabId, string>>;
}

function buildContentKeys(model: FormattedSocialPanelModel): SocialContentKeys {
  return {
    budget:
      model.budget === null
        ? "null"
        : `${model.budget.remainingToday}/${model.budget.dailyCap}:${model.budget.capReached ? 1 : 0}`,
    tabs: {
      bulletin: JSON.stringify(
        model.bulletinPins.map((pin) => ({
          id: pin.id,
          authorLabel: pin.authorLabel,
          regionLabel: pin.regionLabel,
          text: pin.text,
          createdAt: pin.createdAt,
        })),
      ),
      chats: JSON.stringify(
        model.encounters.map((enc) => ({
          id: enc.id,
          participantLabels: enc.participantLabels,
          regionLabel: enc.regionLabel,
          lines: enc.lines,
          timestamp: enc.timestamp,
        })),
      ),
      gags: JSON.stringify(
        model.relationshipTags.map((tag) => ({
          id: tag.id,
          pairLabel: tag.pairLabel,
          tag: tag.tag,
          updatedAt: tag.updatedAt,
        })),
      ),
      artifacts: JSON.stringify(
        model.artifacts.map((art) => ({
          id: art.id,
          name: art.name,
          holderLabel: art.holderLabel,
          latestNote:
            art.latestNote !== null
              ? {
                  authorLabel: art.latestNote.authorLabel,
                  text: art.latestNote.text,
                  timestamp: art.latestNote.timestamp,
                }
              : null,
        })),
      ),
      gatherings: JSON.stringify(
        model.gatherings.map((g) => ({
          id: g.id,
          title: g.title,
          regionLabel: g.regionLabel,
          hostLabel: g.hostLabel,
          inviteeLabels: g.inviteeLabels,
          createdAt: g.createdAt,
          expiresAt: g.expiresAt,
        })),
      ),
    },
  };
}

function getTabItemCount(model: FormattedSocialPanelModel, tab: SocialPanelTabId): number {
  switch (tab) {
    case "bulletin":
      return model.bulletinPins.length;
    case "chats":
      return model.encounters.length;
    case "gags":
      return model.relationshipTags.length;
    case "artifacts":
      return model.artifacts.length;
    case "gatherings":
      return model.gatherings.length;
    default: {
      const unreachable: never = tab;
      throw new Error(`Unhandled social tab: ${String(unreachable)}`);
    }
  }
}

function buildSocialPanelStyles(): string {
  const bg = toCssHex(LEGEND_BG_COLOR);
  const border = toCssHex(LEGEND_BORDER_COLOR);
  const text = toCssHex(LABEL_TEXT_COLOR);
  const muted = toCssHex(ZONE_LABEL_COLOR);
  const accent = toCssHex(STATE_COLORS.working);
  const warm = toCssHex(STATE_COLORS.waiting);
  const worldBg = toCssHex(WORLD_BACKGROUND);

  return `
.bw-social {
  position: fixed;
  top: 16px;
  left: 156px;
  z-index: 20;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  font-family: system-ui, -apple-system, sans-serif;
  font-size: 12px;
}
.bw-social[data-align="left"] {
  left: 14px;
}
.bw-social[hidden] {
  display: none;
}
.bw-social-toggle {
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid ${border};
  background: rgba(15, 23, 42, 0.92);
  color: ${text};
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
}
.bw-social-toggle:hover {
  border-color: ${muted};
}
.bw-social-toggle[aria-expanded="true"] {
  border-color: ${accent};
  background: rgba(56, 189, 248, 0.2);
  color: #e0f2fe;
}
.bw-social-toggle:focus-visible,
.bw-social-close:focus-visible,
.bw-social-tab:focus-visible,
.bw-social-focus-btn:focus-visible {
  outline: 2px solid ${accent};
  outline-offset: 2px;
}
.bw-social-panel {
  width: 344px;
  max-width: calc(100vw - 172px);
  max-height: calc(100vh - var(--bw-footer-height, 0px) - 72px);
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  padding: 12px 14px;
  border-radius: 8px;
  background: rgba(15, 23, 42, 0.94);
  border: 1px solid ${border};
  color: ${text};
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
}
.bw-social[data-align="left"] .bw-social-panel {
  max-width: calc(100vw - 28px);
}
.bw-social-panel[hidden] {
  display: none;
}
.bw-social-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}
.bw-social-title {
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  color: ${text};
}
.bw-social-close {
  flex: 0 0 auto;
  width: 26px;
  height: 26px;
  border-radius: 6px;
  border: 1px solid ${border};
  background: ${bg};
  color: ${text};
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
}
.bw-social-close:hover {
  border-color: ${muted};
}
.bw-social-budget {
  margin: 0 0 8px;
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid ${border};
  background: ${worldBg};
  font-size: 11px;
  font-weight: 600;
  color: ${muted};
}
.bw-social-budget[data-cap-reached="true"] {
  border-color: ${warm};
  color: ${warm};
}
.bw-social-tablist {
  flex: 0 0 auto;
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 10px;
  padding-bottom: 8px;
  border-bottom: 1px solid ${border};
}
.bw-social-tab {
  padding: 5px 8px;
  border-radius: 6px;
  border: 1px solid ${border};
  background: ${worldBg};
  color: ${muted};
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
}
.bw-social-tab:hover {
  border-color: ${muted};
  color: ${text};
}
.bw-social-tab[aria-selected="true"] {
  border-color: ${accent};
  background: rgba(56, 189, 248, 0.2);
  color: #e0f2fe;
  font-weight: 700;
  box-shadow: inset 0 -2px 0 ${accent};
}
.bw-social-tabpanels {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
}
.bw-social-tabpanel[hidden] {
  display: none;
}
.bw-social-empty {
  margin: 4px 0 0;
  font-size: 11px;
  color: ${muted};
}
.bw-social-empty[hidden] {
  display: none;
}
.bw-social-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.bw-social-list[hidden] {
  display: none;
}
.bw-social-entry {
  padding: 8px 9px;
  border-radius: 6px;
  background: rgba(30, 41, 59, 0.72);
  border: 1px solid ${border};
}
.bw-social-focus-btn {
  display: block;
  width: 100%;
  box-sizing: border-box;
  padding: 8px 9px;
  border-radius: 6px;
  background: rgba(30, 41, 59, 0.72);
  border: 1px solid ${border};
  color: ${text};
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.bw-social-focus-btn:hover {
  border-color: ${accent};
  background: rgba(56, 189, 248, 0.14);
}
.bw-social-meta {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}
.bw-social-heading {
  font-weight: 700;
  color: ${accent};
  word-break: break-word;
}
.bw-social-time {
  flex: 0 0 auto;
  font-size: 10px;
  color: ${muted};
  white-space: nowrap;
}
.bw-social-text {
  margin: 0;
  font-size: 11px;
  line-height: 1.4;
  color: ${text};
  white-space: pre-wrap;
  word-break: break-word;
}
.bw-social-subtext {
  margin: 4px 0 0;
  font-size: 11px;
  line-height: 1.35;
  color: ${muted};
  white-space: pre-wrap;
  word-break: break-word;
}
.bw-social-region {
  display: inline-block;
  margin-top: 5px;
  padding: 2px 6px;
  border-radius: 4px;
  border: 1px solid ${border};
  background: ${worldBg};
  font-size: 10px;
  font-weight: 600;
  color: ${warm};
}
.bw-social-lines {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.bw-social-line {
  margin: 0;
  font-size: 11px;
  line-height: 1.35;
  color: ${text};
  white-space: pre-wrap;
  word-break: break-word;
}
.bw-social-speaker {
  font-weight: 700;
  color: ${accent};
}
`;
}

function ensureSocialPanelStyles<
  TElement extends WorldLogDomElement<TElement>,
  TButton extends TElement & WorldLogDomButton<TElement>,
>(doc: WorldLogDomDocument<TElement, TButton>): void {
  if (doc.head === null || doc.getElementById(STYLE_ELEMENT_ID) !== null) {
    return;
  }
  const style = doc.createElement("style");
  style.id = STYLE_ELEMENT_ID;
  style.textContent = buildSocialPanelStyles();
  doc.head.appendChild(style);
}

interface DynamicTimeNode<TElement> {
  readonly kind: "relative" | "remaining";
  readonly el: TElement;
  readonly timestamp: number;
}

interface TabDomSlot<TElement, TButton> {
  readonly def: SocialTabDef;
  readonly button: TButton;
  readonly panel: TElement;
  readonly emptyEl: TElement;
  readonly listEl: TElement;
  items: TElement[];
  timeNodes: DynamicTimeNode<TElement>[];
  itemCleanups: (() => void)[];
  renderedKey: string | null;
}

function setTextIfChanged<TElement extends WorldLogDomElement<TElement>>(
  el: TElement,
  nextText: string,
): void {
  if (el.textContent !== nextText) {
    el.textContent = nextText;
  }
}

function createTimeElement<
  TElement extends WorldLogDomElement<TElement>,
  TButton extends TElement & WorldLogDomButton<TElement>,
>(
  doc: WorldLogDomDocument<TElement, TButton>,
  label: string,
  isoTimestamp: string,
  fieldName: string,
): TElement {
  const timeEl = doc.createElement("time");
  timeEl.className = "bw-social-time";
  timeEl.setAttribute("data-social-field", fieldName);
  if (isoTimestamp.length > 0) {
    timeEl.setAttribute("datetime", isoTimestamp);
    timeEl.setAttribute("title", isoTimestamp);
  }
  timeEl.textContent = label;
  return timeEl;
}

/**
 * Mounts the collapsible Town Bulletin & Social toggle and panel in `host` (collapsed by default).
 * Displays bulletin pins, recent chats, running gags, roaming artifacts, active gatherings, and
 * today's encounter budget, skipping DOM rebuilds when content is unchanged.
 */
export function createSocialPanel<
  TElement extends WorldLogDomElement<TElement>,
  TButton extends TElement & WorldLogDomButton<TElement>,
>(host: WorldLogHost<TElement, TButton>, options: SocialPanelOptions = {}): SocialPanel {
  const doc = host.ownerDocument;
  ensureSocialPanelStyles(doc);

  let visible = options.visible ?? true;
  let worldLogVisible = options.worldLogVisible ?? true;
  const onFocusRegion = options.onFocusRegion;

  const root = doc.createElement("div");
  root.className = "bw-social";
  root.hidden = !visible;
  root.setAttribute("data-align", worldLogVisible ? "beside-log" : "left");

  const toggleButton = doc.createElement("button");
  toggleButton.type = "button";
  toggleButton.className = "bw-social-toggle";
  toggleButton.setAttribute("aria-expanded", "false");
  toggleButton.setAttribute("aria-controls", PANEL_ELEMENT_ID);
  toggleButton.textContent = "Town Social";

  const panel = doc.createElement("section");
  panel.id = PANEL_ELEMENT_ID;
  panel.className = "bw-social-panel";
  panel.setAttribute("aria-label", "Town Bulletin and Social");
  panel.hidden = true;

  const header = doc.createElement("div");
  header.className = "bw-social-header";

  const titleEl = doc.createElement("h2");
  titleEl.className = "bw-social-title";
  titleEl.textContent = "Town Bulletin & Social";

  const closeButton = doc.createElement("button");
  closeButton.type = "button";
  closeButton.className = "bw-social-close";
  closeButton.setAttribute("aria-label", "Close town bulletin and social panel");
  closeButton.textContent = "×";

  header.appendChild(titleEl);
  header.appendChild(closeButton);
  panel.appendChild(header);

  const budgetEl = doc.createElement("p");
  budgetEl.className = "bw-social-budget";
  budgetEl.setAttribute("data-social-field", "budget");
  budgetEl.setAttribute("data-cap-reached", "false");
  budgetEl.textContent = "Today's budget: —";
  panel.appendChild(budgetEl);

  const tablist = doc.createElement("div");
  tablist.className = "bw-social-tablist";
  tablist.setAttribute("role", "tablist");
  tablist.setAttribute("aria-label", "Town social sections");

  const tabpanels = doc.createElement("div");
  tabpanels.className = "bw-social-tabpanels";

  let activeTab: SocialPanelTabId = "bulletin";
  const tabSlots = new Map<SocialPanelTabId, TabDomSlot<TElement, TButton>>();
  const tabListenerCleanups: (() => void)[] = [];

  for (let i = 0; i < SOCIAL_TAB_DEFS.length; i += 1) {
    const def = SOCIAL_TAB_DEFS[i];
    if (def === undefined) {
      continue;
    }
    const isInitial = def.id === activeTab;
    const tabButtonId = `bw-social-tab-${def.id}`;
    const tabPanelId = `bw-social-tabpanel-${def.id}`;

    const tabButton = doc.createElement("button");
    tabButton.type = "button";
    tabButton.id = tabButtonId;
    tabButton.className = "bw-social-tab";
    tabButton.setAttribute("role", "tab");
    tabButton.setAttribute("data-social-tab", def.id);
    tabButton.setAttribute("aria-label", def.ariaLabel);
    tabButton.setAttribute("aria-controls", tabPanelId);
    tabButton.setAttribute("aria-selected", isInitial ? "true" : "false");
    tabButton.setAttribute("tabindex", isInitial ? "0" : "-1");
    tabButton.textContent = def.label;

    const tabPanel = doc.createElement("div");
    tabPanel.id = tabPanelId;
    tabPanel.className = "bw-social-tabpanel";
    tabPanel.setAttribute("role", "tabpanel");
    tabPanel.setAttribute("data-social-tabpanel", def.id);
    tabPanel.setAttribute("aria-labelledby", tabButtonId);
    tabPanel.hidden = !isInitial;

    const emptyEl = doc.createElement("p");
    emptyEl.className = "bw-social-empty";
    emptyEl.textContent = def.emptyText;

    const listEl = doc.createElement("ul");
    listEl.className = "bw-social-list";
    listEl.hidden = true;

    tabPanel.appendChild(emptyEl);
    tabPanel.appendChild(listEl);
    tablist.appendChild(tabButton);
    tabpanels.appendChild(tabPanel);

    tabSlots.set(def.id, {
      def,
      button: tabButton,
      panel: tabPanel,
      emptyEl,
      listEl,
      items: [],
      timeNodes: [],
      itemCleanups: [],
      renderedKey: null,
    });
  }

  panel.appendChild(tablist);
  panel.appendChild(tabpanels);
  root.appendChild(toggleButton);
  root.appendChild(panel);
  host.appendChild(root);

  let destroyed = false;
  let open = false;
  let rawOverview: OrganicSocialOverview | null = null;
  let latestBots: readonly SocialBotIdentity[] = [];
  let latestModel: FormattedSocialPanelModel = formatSocialPanelModel(null, [], 0);
  let latestKeys: SocialContentKeys = buildContentKeys(latestModel);
  let lastBudgetKey: string | null = null;

  const clearTabSlot = (slot: TabDomSlot<TElement, TButton>): void => {
    for (const cleanup of slot.itemCleanups) {
      cleanup();
    }
    slot.itemCleanups = [];
    for (const item of slot.items) {
      slot.listEl.removeChild(item);
    }
    slot.items = [];
    slot.timeNodes = [];
  };

  const attachFocusCard = (
    slot: TabDomSlot<TElement, TButton>,
    regionLabel: string | null,
    ariaSummary: string,
  ): TElement => {
    if (regionLabel === null) {
      const card = doc.createElement("div");
      card.className = "bw-social-entry";
      return card;
    }
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "bw-social-focus-btn";
    button.setAttribute("data-focus-region", regionLabel);
    button.setAttribute("aria-label", `Focus camera on ${regionLabel}: ${ariaSummary}`);
    const onClick = (): void => {
      onFocusRegion?.(regionLabel);
    };
    button.addEventListener("click", onClick);
    slot.itemCleanups.push(() => {
      button.removeEventListener("click", onClick);
    });
    return button;
  };

  const renderBulletinList = (slot: TabDomSlot<TElement, TButton>): void => {
    for (const pin of latestModel.bulletinPins) {
      const item = doc.createElement("li");
      item.setAttribute("data-pin-id", pin.id);

      const card = attachFocusCard(slot, pin.regionLabel, pin.text);

      const meta = doc.createElement("div");
      meta.className = "bw-social-meta";

      const authorEl = doc.createElement("span");
      authorEl.className = "bw-social-heading";
      authorEl.setAttribute("data-social-field", "author");
      authorEl.textContent = pin.authorLabel;

      const timeEl = createTimeElement(doc, pin.timeLabel, pin.isoTimestamp, "time");
      slot.timeNodes.push({ kind: "relative", el: timeEl, timestamp: pin.createdAt });

      meta.appendChild(authorEl);
      meta.appendChild(timeEl);
      card.appendChild(meta);

      const textEl = doc.createElement("p");
      textEl.className = "bw-social-text";
      textEl.setAttribute("data-social-field", "text");
      textEl.textContent = pin.text;
      card.appendChild(textEl);

      if (pin.regionLabel !== null) {
        const regionEl = doc.createElement("span");
        regionEl.className = "bw-social-region";
        regionEl.setAttribute("data-social-field", "region");
        regionEl.textContent = pin.regionLabel;
        card.appendChild(regionEl);
      }

      item.appendChild(card);
      slot.listEl.appendChild(item);
      slot.items.push(item);
    }
  };

  const renderChatsList = (slot: TabDomSlot<TElement, TButton>): void => {
    for (const enc of latestModel.encounters) {
      const item = doc.createElement("li");
      item.className = "bw-social-entry";
      item.setAttribute("data-encounter-id", enc.id);

      const meta = doc.createElement("div");
      meta.className = "bw-social-meta";

      const participantsEl = doc.createElement("span");
      participantsEl.className = "bw-social-heading";
      participantsEl.setAttribute("data-social-field", "participants");
      participantsEl.textContent = enc.participantLabels.join(", ");

      const timeEl = createTimeElement(doc, enc.timeLabel, enc.isoTimestamp, "time");
      slot.timeNodes.push({ kind: "relative", el: timeEl, timestamp: enc.timestamp });

      meta.appendChild(participantsEl);
      meta.appendChild(timeEl);
      item.appendChild(meta);

      const linesEl = doc.createElement("div");
      linesEl.className = "bw-social-lines";
      for (const line of enc.lines) {
        const lineEl = doc.createElement("p");
        lineEl.className = "bw-social-line";
        lineEl.setAttribute("data-social-field", "line");

        const speakerEl = doc.createElement("span");
        speakerEl.className = "bw-social-speaker";
        speakerEl.textContent = `${line.speakerLabel}: `;

        const speechEl = doc.createElement("span");
        speechEl.textContent = line.text;

        lineEl.appendChild(speakerEl);
        lineEl.appendChild(speechEl);
        linesEl.appendChild(lineEl);
      }
      item.appendChild(linesEl);

      if (enc.regionLabel !== null) {
        const regionEl = doc.createElement("span");
        regionEl.className = "bw-social-region";
        regionEl.setAttribute("data-social-field", "region");
        regionEl.textContent = enc.regionLabel;
        item.appendChild(regionEl);
      }

      slot.listEl.appendChild(item);
      slot.items.push(item);
    }
  };

  const renderGagsList = (slot: TabDomSlot<TElement, TButton>): void => {
    for (const gag of latestModel.relationshipTags) {
      const item = doc.createElement("li");
      item.className = "bw-social-entry";
      item.setAttribute("data-tag-id", gag.id);

      const meta = doc.createElement("div");
      meta.className = "bw-social-meta";

      const pairEl = doc.createElement("span");
      pairEl.className = "bw-social-heading";
      pairEl.setAttribute("data-social-field", "pair");
      pairEl.textContent = gag.pairLabel;

      const timeEl = createTimeElement(doc, gag.timeLabel, gag.isoTimestamp, "time");
      slot.timeNodes.push({ kind: "relative", el: timeEl, timestamp: gag.updatedAt });

      meta.appendChild(pairEl);
      meta.appendChild(timeEl);
      item.appendChild(meta);

      const tagEl = doc.createElement("p");
      tagEl.className = "bw-social-text";
      tagEl.setAttribute("data-social-field", "tag");
      tagEl.textContent = gag.tag;
      item.appendChild(tagEl);

      slot.listEl.appendChild(item);
      slot.items.push(item);
    }
  };

  const renderArtifactsList = (slot: TabDomSlot<TElement, TButton>): void => {
    for (const artifact of latestModel.artifacts) {
      const item = doc.createElement("li");
      item.className = "bw-social-entry";
      item.setAttribute("data-artifact-id", artifact.id);

      const meta = doc.createElement("div");
      meta.className = "bw-social-meta";

      const nameEl = doc.createElement("span");
      nameEl.className = "bw-social-heading";
      nameEl.setAttribute("data-social-field", "name");
      nameEl.textContent = artifact.name;

      meta.appendChild(nameEl);
      if (artifact.latestNote !== null) {
        const timeEl = createTimeElement(
          doc,
          artifact.latestNote.timeLabel,
          artifact.latestNote.isoTimestamp,
          "time",
        );
        slot.timeNodes.push({
          kind: "relative",
          el: timeEl,
          timestamp: artifact.latestNote.timestamp,
        });
        meta.appendChild(timeEl);
      }
      item.appendChild(meta);

      const holderEl = doc.createElement("p");
      holderEl.className = "bw-social-text";
      holderEl.setAttribute("data-social-field", "holder");
      holderEl.textContent = `Held by ${artifact.holderLabel}`;
      item.appendChild(holderEl);

      if (artifact.latestNote !== null) {
        const noteEl = doc.createElement("p");
        noteEl.className = "bw-social-subtext";
        noteEl.setAttribute("data-social-field", "note");
        noteEl.textContent = `"${artifact.latestNote.text}" — ${artifact.latestNote.authorLabel}`;
        item.appendChild(noteEl);
      }

      slot.listEl.appendChild(item);
      slot.items.push(item);
    }
  };

  const renderGatheringsList = (slot: TabDomSlot<TElement, TButton>): void => {
    for (const gathering of latestModel.gatherings) {
      const item = doc.createElement("li");
      item.setAttribute("data-gathering-id", gathering.id);

      const card = attachFocusCard(slot, gathering.regionLabel, gathering.title);

      const meta = doc.createElement("div");
      meta.className = "bw-social-meta";

      const titleNode = doc.createElement("span");
      titleNode.className = "bw-social-heading";
      titleNode.setAttribute("data-social-field", "title");
      titleNode.textContent = gathering.title;

      const remainingEl = doc.createElement("span");
      remainingEl.className = "bw-social-time";
      remainingEl.setAttribute("data-social-field", "remaining");
      remainingEl.textContent = gathering.remainingLabel;
      slot.timeNodes.push({ kind: "remaining", el: remainingEl, timestamp: gathering.expiresAt });

      meta.appendChild(titleNode);
      meta.appendChild(remainingEl);
      card.appendChild(meta);

      const hostEl = doc.createElement("p");
      hostEl.className = "bw-social-text";
      hostEl.setAttribute("data-social-field", "host");
      hostEl.textContent =
        gathering.inviteeLabels.length > 0
          ? `Host: ${gathering.hostLabel} · With ${gathering.inviteeLabels.join(", ")}`
          : `Host: ${gathering.hostLabel}`;
      card.appendChild(hostEl);

      if (gathering.regionLabel !== null) {
        const regionEl = doc.createElement("span");
        regionEl.className = "bw-social-region";
        regionEl.setAttribute("data-social-field", "region");
        regionEl.textContent = gathering.regionLabel;
        card.appendChild(regionEl);
      }

      item.appendChild(card);
      slot.listEl.appendChild(item);
      slot.items.push(item);
    }
  };

  const refreshSlotTimeNodes = (
    slot: TabDomSlot<TElement, TButton>,
    nowMs: number,
  ): void => {
    for (const node of slot.timeNodes) {
      const nextText =
        node.kind === "relative"
          ? formatBuildLogTimestamp(node.timestamp, nowMs)
          : formatGatheringRemaining(node.timestamp, nowMs);
      setTextIfChanged(node.el, nextText);
    }
  };

  const renderTabSlotIfChanged = (tabId: SocialPanelTabId, nowMs: number): void => {
    const slot = tabSlots.get(tabId);
    if (slot === undefined) {
      return;
    }
    const targetKey = latestKeys.tabs[tabId];
    if (slot.renderedKey === targetKey) {
      refreshSlotTimeNodes(slot, nowMs);
      return;
    }

    clearTabSlot(slot);
    slot.renderedKey = targetKey;

    const count = getTabItemCount(latestModel, tabId);
    if (count === 0) {
      slot.emptyEl.hidden = false;
      slot.listEl.hidden = true;
      return;
    }

    slot.emptyEl.hidden = true;
    slot.listEl.hidden = false;

    switch (tabId) {
      case "bulletin":
        renderBulletinList(slot);
        return;
      case "chats":
        renderChatsList(slot);
        return;
      case "gags":
        renderGagsList(slot);
        return;
      case "artifacts":
        renderArtifactsList(slot);
        return;
      case "gatherings":
        renderGatheringsList(slot);
        return;
      default: {
        const unreachable: never = tabId;
        throw new Error(`Unhandled social tab: ${String(unreachable)}`);
      }
    }
  };

  const syncChrome = (): void => {
    const toggleLabel =
      latestModel.totalCount > 0 ? `Town Social (${latestModel.totalCount})` : "Town Social";
    setTextIfChanged(toggleButton, toggleLabel);

    if (lastBudgetKey !== latestKeys.budget) {
      lastBudgetKey = latestKeys.budget;
      if (latestModel.budget === null) {
        setTextIfChanged(budgetEl, "Today's budget: —");
        budgetEl.setAttribute("data-cap-reached", "false");
      } else {
        setTextIfChanged(budgetEl, latestModel.budget.text);
        budgetEl.setAttribute("data-cap-reached", latestModel.budget.capReached ? "true" : "false");
      }
    }

    for (const def of SOCIAL_TAB_DEFS) {
      const slot = tabSlots.get(def.id);
      if (slot === undefined) {
        continue;
      }
      const count = getTabItemCount(latestModel, def.id);
      const tabLabel = count > 0 ? `${def.label} (${count})` : def.label;
      setTextIfChanged(slot.button, tabLabel);
    }
  };

  const applyModel = (nowMs: number): void => {
    latestModel = formatSocialPanelModel(rawOverview, latestBots, nowMs);
    latestKeys = buildContentKeys(latestModel);
    syncChrome();
    if (open) {
      renderTabSlotIfChanged(activeTab, nowMs);
    }
  };

  const setActiveTab = (nextTab: SocialPanelTabId, nowMs: number = Date.now()): void => {
    if (destroyed) {
      return;
    }
    if (activeTab !== nextTab) {
      activeTab = nextTab;
      for (const def of SOCIAL_TAB_DEFS) {
        const slot = tabSlots.get(def.id);
        if (slot === undefined) {
          continue;
        }
        const selected = def.id === activeTab;
        slot.button.setAttribute("aria-selected", selected ? "true" : "false");
        slot.button.setAttribute("tabindex", selected ? "0" : "-1");
        slot.panel.hidden = !selected;
      }
    }
    if (open) {
      renderTabSlotIfChanged(activeTab, nowMs);
    }
  };

  for (let i = 0; i < SOCIAL_TAB_DEFS.length; i += 1) {
    const def = SOCIAL_TAB_DEFS[i];
    if (def === undefined) {
      continue;
    }
    const slot = tabSlots.get(def.id);
    if (slot === undefined) {
      continue;
    }
    const onTabClick = (): void => {
      setActiveTab(def.id);
    };
    const onTabKeyDown = (event: WorldLogKeyEvent): void => {
      let nextIndex: number | null = null;
      if (event.key === "ArrowRight") {
        nextIndex = (i + 1) % SOCIAL_TAB_DEFS.length;
      } else if (event.key === "ArrowLeft") {
        nextIndex = (i - 1 + SOCIAL_TAB_DEFS.length) % SOCIAL_TAB_DEFS.length;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = SOCIAL_TAB_DEFS.length - 1;
      }
      if (nextIndex === null) {
        return;
      }
      const nextDef = SOCIAL_TAB_DEFS[nextIndex];
      if (nextDef === undefined) {
        return;
      }
      event.preventDefault();
      setActiveTab(nextDef.id);
      tabSlots.get(nextDef.id)?.button.focus();
    };
    slot.button.addEventListener("click", onTabClick);
    slot.button.addEventListener("keydown", onTabKeyDown);
    tabListenerCleanups.push(() => {
      slot.button.removeEventListener("click", onTabClick);
      slot.button.removeEventListener("keydown", onTabKeyDown);
    });
  }

  const setOpen = (nextOpen: boolean, nowMs: number = Date.now()): void => {
    if (destroyed || open === nextOpen || (nextOpen && !visible)) {
      return;
    }
    open = nextOpen;
    panel.hidden = !open;
    toggleButton.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      renderTabSlotIfChanged(activeTab, nowMs);
    }
  };

  const setVisible = (nextVisible: boolean): void => {
    if (destroyed || visible === nextVisible) {
      return;
    }
    visible = nextVisible;
    root.hidden = !visible;
    if (!visible && open) {
      setOpen(false);
    }
  };

  const setWorldLogVisible = (nextWorldLogVisible: boolean): void => {
    if (destroyed || worldLogVisible === nextWorldLogVisible) {
      return;
    }
    worldLogVisible = nextWorldLogVisible;
    root.setAttribute("data-align", worldLogVisible ? "beside-log" : "left");
  };

  const onToggleClick = (): void => {
    setOpen(!open);
  };

  const onCloseClick = (): void => {
    setOpen(false);
    toggleButton.focus();
  };

  const onRootKeyDown = (event: WorldLogKeyEvent): void => {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      setOpen(false);
      toggleButton.focus();
    }
  };

  toggleButton.addEventListener("click", onToggleClick);
  closeButton.addEventListener("click", onCloseClick);
  root.addEventListener("keydown", onRootKeyDown);

  const update = (input: SocialPanelUpdateInput, nowMs: number = Date.now()): void => {
    if (destroyed) {
      return;
    }
    rawOverview = input.overview;
    if (input.bots !== undefined) {
      latestBots = input.bots;
    }
    applyModel(nowMs);
  };

  const refreshTimestamps = (nowMs: number = Date.now()): void => {
    if (destroyed || !visible) {
      return;
    }
    const gatheringExpired = latestModel.gatherings.some((g) => !isGatheringActive(g, nowMs));
    if (gatheringExpired) {
      applyModel(nowMs);
      return;
    }
    if (!open) {
      return;
    }
    const slot = tabSlots.get(activeTab);
    if (slot !== undefined) {
      refreshSlotTimeNodes(slot, nowMs);
    }
  };

  const destroy = (): void => {
    if (destroyed) {
      return;
    }
    destroyed = true;
    toggleButton.removeEventListener("click", onToggleClick);
    closeButton.removeEventListener("click", onCloseClick);
    root.removeEventListener("keydown", onRootKeyDown);
    for (const cleanup of tabListenerCleanups) {
      cleanup();
    }
    tabListenerCleanups.length = 0;
    for (const slot of tabSlots.values()) {
      clearTabSlot(slot);
    }
    if (root.parentNode === host) {
      host.removeChild(root);
    }
  };

  return {
    update,
    refreshTimestamps,
    getActiveTab: () => activeTab,
    setActiveTab,
    isOpen: () => open,
    setOpen,
    isVisible: () => visible,
    setVisible,
    setWorldLogVisible,
    destroy,
  };
}
