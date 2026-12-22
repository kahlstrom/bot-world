import type { BuildLogEntry } from "../server/buildLogStore.ts";
import type { WorldBot } from "../server/server.ts";
import {
  LABEL_TEXT_COLOR,
  LEGEND_BG_COLOR,
  LEGEND_BORDER_COLOR,
  STATE_COLORS,
  ZONE_LABEL_COLOR,
} from "./theme.ts";

const STYLE_ELEMENT_ID = "bot-world-log-styles";
const PANEL_ELEMENT_ID = "bw-world-log-panel";

/** Maximum number of recent build-log entries rendered in the collapsible World Log panel. */
export const DEFAULT_WORLD_LOG_MAX_ENTRIES = 50;

/** Formatted display model for one World Log entry. */
interface FormattedBuildLogEntry {
  readonly id: string;
  readonly botLabel: string;
  readonly botId: string;
  readonly action: string;
  readonly summary: string;
  readonly reason: string | null;
  readonly revision: number | null;
  readonly timestamp: number;
  readonly timeLabel: string;
  readonly isoTimestamp: string;
}

interface FormatBuildLogOptions {
  readonly nowMs?: number;
  readonly rosterOnlyIds?: ReadonlySet<string>;
  readonly maxEntries?: number;
}

interface WorldLogBotIdentity {
  readonly id: string;
  readonly name: string;
  readonly rosterOnly?: boolean;
  readonly provider?: string;
  readonly providerLabel?: string;
}

interface WorldLogUpdateInput {
  readonly entries: readonly BuildLogEntry[];
  readonly bots?: readonly WorldLogBotIdentity[];
}

export interface WorldLogKeyEvent {
  readonly key: string;
  readonly preventDefault: () => void;
}

export interface WorldLogDomElement<TNode> {
  id: string;
  className: string;
  hidden: boolean | string;
  textContent: string | null;
  readonly parentNode: unknown;
  setAttribute(name: string, value: string): void;
  appendChild(node: NoInfer<TNode>): unknown;
  removeChild(node: NoInfer<TNode>): unknown;
  addEventListener(type: "keydown", listener: (event: WorldLogKeyEvent) => void): void;
  removeEventListener(type: "keydown", listener: (event: WorldLogKeyEvent) => void): void;
}

export interface WorldLogDomButton<TNode> extends WorldLogDomElement<TNode> {
  type: string;
  focus(): void;
  addEventListener(type: "click", listener: () => void): void;
  addEventListener(type: "keydown", listener: (event: WorldLogKeyEvent) => void): void;
  removeEventListener(type: "click", listener: () => void): void;
  removeEventListener(type: "keydown", listener: (event: WorldLogKeyEvent) => void): void;
}

export interface WorldLogDomDocument<TElement, TButton> {
  readonly head: TElement | null;
  createElement(tagName: "button"): TButton;
  createElement(tagName: string): TElement;
  getElementById(id: string): TElement | null;
}

export interface WorldLogHost<
  TElement extends WorldLogDomElement<TElement>,
  TButton extends TElement & WorldLogDomButton<TElement>,
> extends WorldLogDomElement<TElement> {
  readonly ownerDocument: WorldLogDomDocument<TElement, TButton>;
}

interface WorldLogPanelOptions {
  readonly visible?: boolean;
}

interface WorldLogPanel {
  readonly update: (input: WorldLogUpdateInput, nowMs?: number) => void;
  readonly refreshTimestamps: (nowMs?: number) => void;
  readonly isOpen: () => boolean;
  readonly setOpen: (open: boolean) => void;
  readonly isVisible: () => boolean;
  readonly setVisible: (visible: boolean) => void;
  readonly destroy: () => void;
}

function toCssHex(color: number): string {
  return `#${color.toString(16).padStart(6, "0")}`;
}

/**
 * Formats a build-log Unix ms timestamp into a compact, timezone-independent
 * relative age string (e.g. `"just now"`, `"12s ago"`, `"4m ago"`, `"2h ago"`).
 */
export function formatBuildLogTimestamp(
  timestampMs: number,
  nowMs: number = Date.now(),
): string {
  if (!Number.isFinite(timestampMs) || !Number.isFinite(nowMs)) {
    return "just now";
  }
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (elapsedSeconds < 5) {
    return "just now";
  }
  if (elapsedSeconds < 60) {
    return `${elapsedSeconds}s ago`;
  }
  const elapsedMinutes = Math.floor(elapsedSeconds / 60);
  if (elapsedMinutes < 60) {
    return `${elapsedMinutes}m ago`;
  }
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) {
    return `${elapsedHours}h ago`;
  }
  const elapsedDays = Math.floor(elapsedHours / 24);
  return `${elapsedDays}d ago`;
}

function formatIsoTimestamp(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) {
    return "";
  }
  return new Date(timestampMs).toISOString();
}

const DEFAULT_PROVIDER_BUCKET = "__default__";

/**
 * Returns true when `bots` contains entries from more than one distinct feed provider.
 * Single-provider snapshots (including Grok-only or legacy snapshots without `provider`) return false.
 */
export function hasMultipleProviders(
  bots: readonly { readonly provider?: string }[],
): boolean {
  const seen = new Set<string>();
  for (const bot of bots) {
    const providerId = bot.provider?.trim();
    seen.add(providerId !== undefined && providerId.length > 0 ? providerId : DEFAULT_PROVIDER_BUCKET);
    if (seen.size > 1) {
      return true;
    }
  }
  return false;
}

/** Collects lowercased trimmed display names shared by more than one bot. */
export function collectDuplicateBotNames(
  bots: readonly { readonly name: string }[],
): ReadonlySet<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const bot of bots) {
    const normalized = bot.name.trim().toLowerCase();
    if (normalized.length === 0) {
      continue;
    }
    if (seen.has(normalized)) {
      duplicates.add(normalized);
    } else {
      seen.add(normalized);
    }
  }
  return duplicates;
}

/** Formats a compact display tag for a bot's feed provider (e.g. `"Grok"`, `"Orca"`, `"OpenBot"`). */
function formatShortProviderTag(bot: {
  readonly provider?: string;
  readonly providerLabel?: string;
}): string | null {
  const rawLabel = bot.providerLabel?.trim();
  if (rawLabel !== undefined && rawLabel.length > 0) {
    return rawLabel === "Grok Bot" ? "Grok" : rawLabel;
  }
  const rawProvider = bot.provider?.trim();
  if (rawProvider !== undefined && rawProvider.length > 0) {
    return rawProvider === "grok" ? "Grok" : rawProvider;
  }
  return null;
}

/**
 * Resolves the compact provider tag to display for a bot when multiple providers
 * are active. Returns `null` in single-provider worlds or when the bot's unique
 * display name already equals its provider tag (e.g. `"Hermes"`).
 */
export function resolveBotProviderTag(
  bot: { readonly name: string; readonly provider?: string; readonly providerLabel?: string },
  multiProvider: boolean,
  duplicateNames?: ReadonlySet<string>,
): string | null {
  if (!multiProvider) {
    return null;
  }
  const tag = formatShortProviderTag(bot);
  if (tag === null) {
    return null;
  }
  const normalizedName = bot.name.trim().toLowerCase();
  if (
    normalizedName === tag.toLowerCase() &&
    (duplicateNames === undefined || !duplicateNames.has(normalizedName))
  ) {
    return null;
  }
  return tag;
}

/**
 * Builds a name map and roster-only id set from a list of roster bots.
 * When bots span multiple distinct providers, appends a compact ` · <Provider>` suffix
 * so cross-provider logs and social encounters remain unambiguous.
 */
export function buildBotNameLookup(
  bots:
    | readonly Pick<WorldBot, "id" | "name" | "rosterOnly" | "provider" | "providerLabel">[]
    | readonly WorldLogBotIdentity[],
): {
  readonly namesById: ReadonlyMap<string, string>;
  readonly rosterOnlyIds: ReadonlySet<string>;
} {
  const multiProvider = hasMultipleProviders(bots);
  const duplicateNames = multiProvider ? collectDuplicateBotNames(bots) : undefined;
  const namesById = new Map<string, string>();
  const rosterOnlyIds = new Set<string>();
  for (const bot of bots) {
    const trimmed = bot.name.trim();
    if (trimmed.length > 0) {
      const providerTag = resolveBotProviderTag(bot, multiProvider, duplicateNames);
      namesById.set(bot.id, providerTag !== null ? `${trimmed} · ${providerTag}` : trimmed);
    }
    if (bot.rosterOnly === true) {
      rosterOnlyIds.add(bot.id);
    }
  }
  return { namesById, rosterOnlyIds };
}

/** Formats one build-log entry, resolving bot display name with `botId` fallback. */
export function formatBuildLogEntry(
  entry: BuildLogEntry,
  botNamesById: ReadonlyMap<string, string>,
  nowMs: number = Date.now(),
): FormattedBuildLogEntry {
  const resolvedName = botNamesById.get(entry.botId)?.trim();
  const botLabel = resolvedName !== undefined && resolvedName.length > 0 ? resolvedName : entry.botId;
  const trimmedReason = entry.reason?.trim() ?? "";
  return {
    id: entry.id,
    botLabel,
    botId: entry.botId,
    action: entry.action.trim(),
    summary: entry.summary.trim(),
    reason: trimmedReason.length > 0 ? trimmedReason : null,
    revision: entry.revision ?? null,
    timestamp: entry.timestamp,
    timeLabel: formatBuildLogTimestamp(entry.timestamp, nowMs),
    isoTimestamp: formatIsoTimestamp(entry.timestamp),
  };
}

/**
 * Filters, sorts newest-first, caps, and formats build-log entries for display.
 * Excludes roster-only bots as defense-in-depth alongside server filtering.
 */
export function formatBuildLogEntries(
  entries: readonly BuildLogEntry[],
  botNamesById: ReadonlyMap<string, string>,
  options: FormatBuildLogOptions = {},
): readonly FormattedBuildLogEntry[] {
  const nowMs = options.nowMs ?? Date.now();
  const rosterOnlyIds = options.rosterOnlyIds;
  const maxEntries = Math.max(0, options.maxEntries ?? DEFAULT_WORLD_LOG_MAX_ENTRIES);
  if (maxEntries === 0 || entries.length === 0) {
    return [];
  }

  const indexed: { readonly entry: BuildLogEntry; readonly index: number }[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry === undefined) {
      continue;
    }
    if (rosterOnlyIds !== undefined && rosterOnlyIds.has(entry.botId)) {
      continue;
    }
    indexed.push({ entry, index: i });
  }

  indexed.sort(
    (a, b) =>
      b.entry.timestamp - a.entry.timestamp ||
      (b.entry.revision ?? -1) - (a.entry.revision ?? -1) ||
      b.index - a.index,
  );

  const bounded = indexed.length > maxEntries ? indexed.slice(0, maxEntries) : indexed;
  return bounded.map(({ entry }) => formatBuildLogEntry(entry, botNamesById, nowMs));
}

function buildWorldLogStyles(): string {
  const bg = toCssHex(LEGEND_BG_COLOR);
  const border = toCssHex(LEGEND_BORDER_COLOR);
  const text = toCssHex(LABEL_TEXT_COLOR);
  const muted = toCssHex(ZONE_LABEL_COLOR);
  const accent = toCssHex(STATE_COLORS.working);

  return `
.bw-world-log {
  position: fixed;
  top: 16px;
  left: 16px;
  z-index: 20;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  font-family: system-ui, -apple-system, sans-serif;
  font-size: 12px;
}
.bw-world-log[hidden] {
  display: none;
}
.bw-world-log-toggle {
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
.bw-world-log-toggle:hover {
  border-color: ${muted};
}
.bw-world-log-toggle[aria-expanded="true"] {
  border-color: ${accent};
  background: rgba(56, 189, 248, 0.2);
  color: #e0f2fe;
}
.bw-world-log-toggle:focus-visible,
.bw-world-log-close:focus-visible {
  outline: 2px solid ${accent};
  outline-offset: 2px;
}
.bw-world-log-panel {
  width: 312px;
  max-width: calc(100vw - 32px);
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
.bw-world-log-panel[hidden] {
  display: none;
}
.bw-world-log-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}
.bw-world-log-title {
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  color: ${text};
}
.bw-world-log-close {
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
.bw-world-log-close:hover {
  border-color: ${muted};
}
.bw-world-log-empty {
  margin: 4px 0 0;
  font-size: 11px;
  color: ${muted};
}
.bw-world-log-empty[hidden] {
  display: none;
}
.bw-world-log-list {
  margin: 0;
  padding: 0;
  list-style: none;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.bw-world-log-list[hidden] {
  display: none;
}
.bw-world-log-entry {
  padding: 8px 9px;
  border-radius: 6px;
  background: rgba(30, 41, 59, 0.72);
  border: 1px solid ${border};
}
.bw-world-log-meta {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}
.bw-world-log-bot {
  font-weight: 700;
  color: ${accent};
  word-break: break-word;
}
.bw-world-log-time {
  flex: 0 0 auto;
  font-size: 10px;
  color: ${muted};
  white-space: nowrap;
}
.bw-world-log-summary {
  margin: 0;
  font-size: 11px;
  line-height: 1.4;
  color: ${text};
  white-space: pre-wrap;
  word-break: break-word;
}
.bw-world-log-reason {
  margin: 4px 0 0;
  font-size: 11px;
  line-height: 1.35;
  color: ${muted};
  font-style: italic;
  white-space: pre-wrap;
  word-break: break-word;
}
`;
}

function ensureWorldLogStyles<
  TElement extends WorldLogDomElement<TElement>,
  TButton extends TElement & WorldLogDomButton<TElement>,
>(doc: WorldLogDomDocument<TElement, TButton>): void {
  if (doc.head === null || doc.getElementById(STYLE_ELEMENT_ID) !== null) {
    return;
  }
  const style = doc.createElement("style");
  style.id = STYLE_ELEMENT_ID;
  style.textContent = buildWorldLogStyles();
  doc.head.appendChild(style);
}

/**
 * Mounts the collapsible World Log toggle and panel in `host` (collapsed by default).
 * Lists recent bot build actions newest first with bot name/id, summary, reason, and timestamp.
 */
export function createWorldLogPanel<
  TElement extends WorldLogDomElement<TElement>,
  TButton extends TElement & WorldLogDomButton<TElement>,
>(host: WorldLogHost<TElement, TButton>, options: WorldLogPanelOptions = {}): WorldLogPanel {
  const doc = host.ownerDocument;
  ensureWorldLogStyles(doc);

  let visible = options.visible ?? true;

  const root = doc.createElement("div");
  root.className = "bw-world-log";
  root.hidden = !visible;

  const toggleButton = doc.createElement("button");
  toggleButton.type = "button";
  toggleButton.className = "bw-world-log-toggle";
  toggleButton.setAttribute("aria-expanded", "false");
  toggleButton.setAttribute("aria-controls", PANEL_ELEMENT_ID);
  toggleButton.textContent = "World Log";

  const panel = doc.createElement("section");
  panel.id = PANEL_ELEMENT_ID;
  panel.className = "bw-world-log-panel";
  panel.setAttribute("aria-label", "World Log");
  panel.hidden = true;

  const header = doc.createElement("div");
  header.className = "bw-world-log-header";

  const titleEl = doc.createElement("h2");
  titleEl.className = "bw-world-log-title";
  titleEl.textContent = "World Log";

  const closeButton = doc.createElement("button");
  closeButton.type = "button";
  closeButton.className = "bw-world-log-close";
  closeButton.setAttribute("aria-label", "Close world log");
  closeButton.textContent = "×";

  header.appendChild(titleEl);
  header.appendChild(closeButton);
  panel.appendChild(header);

  const emptyEl = doc.createElement("p");
  emptyEl.className = "bw-world-log-empty";
  emptyEl.textContent = "No build actions yet.";
  panel.appendChild(emptyEl);

  const listEl = doc.createElement("ul");
  listEl.className = "bw-world-log-list";
  listEl.hidden = true;
  panel.appendChild(listEl);

  root.appendChild(toggleButton);
  root.appendChild(panel);
  host.appendChild(root);

  let destroyed = false;
  let open = false;
  let rawEntries: readonly BuildLogEntry[] = [];
  let botNamesById: ReadonlyMap<string, string> = new Map();
  let rosterOnlyIds: ReadonlySet<string> = new Set();
  let renderedItems: TElement[] = [];
  let renderedTimeNodes: { readonly el: TElement; readonly timestamp: number }[] = [];

  const clearList = (): void => {
    for (const item of renderedItems) {
      listEl.removeChild(item);
    }
    renderedItems = [];
    renderedTimeNodes = [];
  };

  const renderContent = (nowMs: number = Date.now()): void => {
    const formatted = formatBuildLogEntries(rawEntries, botNamesById, {
      nowMs,
      rosterOnlyIds,
    });
    toggleButton.textContent =
      formatted.length > 0 ? `World Log (${formatted.length})` : "World Log";

    if (!open) {
      return;
    }

    clearList();
    if (formatted.length === 0) {
      emptyEl.hidden = false;
      listEl.hidden = true;
      return;
    }

    emptyEl.hidden = true;
    listEl.hidden = false;

    for (const entry of formatted) {
      const item = doc.createElement("li");
      item.className = "bw-world-log-entry";
      item.setAttribute("data-entry-id", entry.id);

      const meta = doc.createElement("div");
      meta.className = "bw-world-log-meta";

      const botEl = doc.createElement("span");
      botEl.className = "bw-world-log-bot";
      botEl.setAttribute("data-log-field", "bot");
      botEl.textContent = entry.botLabel;

      const timeEl = doc.createElement("time");
      timeEl.className = "bw-world-log-time";
      timeEl.setAttribute("data-log-field", "time");
      if (entry.isoTimestamp.length > 0) {
        timeEl.setAttribute("datetime", entry.isoTimestamp);
        timeEl.setAttribute("title", entry.isoTimestamp);
      }
      timeEl.textContent = entry.timeLabel;
      renderedTimeNodes.push({ el: timeEl, timestamp: entry.timestamp });

      meta.appendChild(botEl);
      meta.appendChild(timeEl);
      item.appendChild(meta);

      const summaryEl = doc.createElement("p");
      summaryEl.className = "bw-world-log-summary";
      summaryEl.setAttribute("data-log-field", "summary");
      summaryEl.textContent = entry.summary;
      item.appendChild(summaryEl);

      if (entry.reason !== null) {
        const reasonEl = doc.createElement("p");
        reasonEl.className = "bw-world-log-reason";
        reasonEl.setAttribute("data-log-field", "reason");
        reasonEl.textContent = entry.reason;
        item.appendChild(reasonEl);
      }

      listEl.appendChild(item);
      renderedItems.push(item);
    }
  };

  const setOpen = (nextOpen: boolean, nowMs?: number): void => {
    if (destroyed || open === nextOpen || (nextOpen && !visible)) {
      return;
    }
    open = nextOpen;
    panel.hidden = !open;
    toggleButton.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      renderContent(nowMs);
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

  const update = (input: WorldLogUpdateInput, nowMs?: number): void => {
    if (destroyed) {
      return;
    }
    rawEntries = input.entries;
    if (input.bots !== undefined) {
      const lookup = buildBotNameLookup(input.bots);
      botNamesById = lookup.namesById;
      rosterOnlyIds = lookup.rosterOnlyIds;
    }
    renderContent(nowMs);
  };

  const refreshTimestamps = (nowMs: number = Date.now()): void => {
    if (destroyed || !visible || !open || renderedTimeNodes.length === 0) {
      return;
    }
    for (const node of renderedTimeNodes) {
      node.el.textContent = formatBuildLogTimestamp(node.timestamp, nowMs);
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
    clearList();
    if (root.parentNode === host) {
      host.removeChild(root);
    }
  };

  return {
    update,
    refreshTimestamps,
    isOpen: () => open,
    setOpen,
    isVisible: () => visible,
    setVisible,
    destroy,
  };
}
