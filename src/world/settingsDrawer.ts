import type { ProviderHealth } from "../feed/provider.ts";
import type { BotWorldSettings } from "../server/settingsStore.ts";
import {
  LABEL_TEXT_COLOR,
  LEGEND_BG_COLOR,
  LEGEND_BORDER_COLOR,
  STATE_COLORS,
  WORLD_BACKGROUND,
  ZONE_LABEL_COLOR,
} from "./theme.ts";
import {
  DEFAULT_BOT_WORLD_SETTINGS,
  MAX_SOCIAL_DAILY_CAP,
  MIN_SOCIAL_DAILY_CAP,
  patchSettings as defaultPatchSettings,
  type BotWorldSettingsPatch,
} from "./townClient.ts";

const STYLE_ELEMENT_ID = "bot-world-settings-drawer-styles";
const TOGGLE_BUTTON_ID = "bw-settings-toggle";
const DRAWER_ELEMENT_ID = "bw-settings-drawer";
const SOCIAL_CAP_INPUT_ID = "bw-settings-social-cap";
const TOGGLE_TITLE_ENABLED = "Settings";
const TOGGLE_TITLE_DISABLED = "Finish editing map to open Settings";
const SVG_NS = "http://www.w3.org/2000/svg";

const GEAR_PATH_D =
  "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 .92-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 .92 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51.92H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51.92z";

type SettingsProviderKey = keyof BotWorldSettings["providers"];
type SettingsHudKey = keyof BotWorldSettings["hud"];

const SETTINGS_PROVIDER_DEFS: readonly {
  readonly key: SettingsProviderKey;
  readonly label: string;
}[] = [
  { key: "grok", label: "Grok Bot" },
  { key: "orca", label: "Orca" },
  { key: "openbot", label: "OpenBot" },
  { key: "hermes", label: "Hermes" },
];

const SETTINGS_HUD_DEFS: readonly {
  readonly key: SettingsHudKey;
  readonly label: string;
}[] = [
  { key: "showWorldLog", label: "World Log" },
  { key: "showTownSocial", label: "Town Social" },
];

/** Quick-select presets for `social.dailyCap` (`0` = None up to `288` = 1 every 5 minutes). */
export const SOCIAL_CAP_PRESETS: readonly {
  readonly value: number;
  readonly label: string;
}[] = [
  { value: 0, label: "None" },
  { value: 3, label: "3/day" },
  { value: 12, label: "12/day" },
  { value: 24, label: "24/day" },
  { value: 288, label: "Every 5m (288)" },
];

/** Change flags reported alongside updated settings. */
export interface SettingsChangeFlags {
  readonly providersChanged: boolean;
  readonly socialChanged: boolean;
  readonly hudChanged: boolean;
}

/** Formatted status hint displayed next to an enabled provider toggle. */
interface ProviderHealthHint {
  readonly text: string;
  readonly tone: "ok" | "warn" | "error";
}

/** Minimal keyboard event surface needed by `createSettingsDrawer`. */
export interface SettingsKeyEvent {
  readonly key: string;
  readonly preventDefault: () => void;
}

/** Minimal base DOM node surface satisfied structurally by both `Element` and `SVGElement`. */
interface SettingsDomNode<TNode> {
  readonly parentNode: unknown;
  setAttribute(name: string, value: string): void;
  appendChild(node: NoInfer<TNode>): unknown;
  removeChild(node: NoInfer<TNode>): unknown;
}

/** Minimal HTML element surface satisfied structurally by `HTMLElement`. */
export interface SettingsDomElement<TNode> extends SettingsDomNode<TNode> {
  id: string;
  className: string;
  hidden: boolean | string;
  textContent: string | null;
}

/** Minimal HTML button surface satisfied structurally by `HTMLButtonElement`. */
export interface SettingsDomButton<TNode> extends SettingsDomElement<TNode> {
  type: string;
  disabled: boolean;
  focus(): void;
  addEventListener(type: "click", listener: () => void): void;
  removeEventListener(type: "click", listener: () => void): void;
}

/** Minimal HTML input surface satisfied structurally by `HTMLInputElement`. */
export interface SettingsDomInput<TNode> extends SettingsDomElement<TNode> {
  type: string;
  value: string;
  min: string;
  max: string;
  step: string;
  disabled: boolean;
  addEventListener(type: "input" | "change", listener: () => void): void;
  addEventListener(type: "keydown", listener: (event: SettingsKeyEvent) => void): void;
  removeEventListener(type: "input" | "change", listener: () => void): void;
  removeEventListener(type: "keydown", listener: (event: SettingsKeyEvent) => void): void;
}

/** Minimal browser document surface satisfied structurally by `Document`. */
export interface SettingsDomDocument<
  TNode extends SettingsDomNode<TNode>,
  TElement extends TNode & SettingsDomElement<TNode>,
  TButton extends TElement & SettingsDomButton<TNode>,
  TInput extends TElement & SettingsDomInput<TNode>,
> {
  readonly head: SettingsDomNode<TNode> | null;
  createElement(tagName: "button"): TButton;
  createElement(tagName: "input"): TInput;
  createElement(tagName: string): TElement;
  createElementNS(namespaceURI: string, qualifiedName: string): TNode;
  getElementById(id: string): TNode | null;
  addEventListener(type: "keydown", listener: (event: SettingsKeyEvent) => void): void;
  removeEventListener(type: "keydown", listener: (event: SettingsKeyEvent) => void): void;
}

/** Minimal host container surface satisfied structurally by `document.body` (`HTMLElement`). */
export interface SettingsDrawerHost<
  TNode extends SettingsDomNode<TNode>,
  TElement extends TNode & SettingsDomElement<TNode>,
  TButton extends TElement & SettingsDomButton<TNode>,
  TInput extends TElement & SettingsDomInput<TNode>,
> extends SettingsDomElement<TNode> {
  readonly ownerDocument: SettingsDomDocument<TNode, TElement, TButton, TInput>;
}

interface SettingsDrawerOptions {
  readonly initialSettings?: BotWorldSettings;
  readonly patchSettings?: (patch: BotWorldSettingsPatch) => Promise<BotWorldSettings>;
  readonly onSettingsChanged?: (settings: BotWorldSettings, change: SettingsChangeFlags) => void;
  readonly onOpenChange?: (open: boolean) => void;
}

interface SettingsDrawer {
  readonly isOpen: () => boolean;
  readonly open: () => void;
  readonly close: () => void;
  readonly setOpen: (open: boolean) => void;
  readonly setDisabled: (disabled: boolean) => void;
  readonly getSettings: () => BotWorldSettings;
  readonly setSettings: (settings: BotWorldSettings) => void;
  readonly updateProviders: (providers: readonly ProviderHealth[] | undefined) => void;
  readonly destroy: () => void;
}

function toCssHex(color: number): string {
  return `#${color.toString(16).padStart(6, "0")}`;
}

function cloneSettings(settings: BotWorldSettings): BotWorldSettings {
  return {
    providers: { ...settings.providers },
    social: { ...settings.social },
    hud: { ...settings.hud },
  };
}

function mergeSettingsOptimistic(
  base: BotWorldSettings,
  patch: BotWorldSettingsPatch,
): BotWorldSettings {
  return {
    providers: {
      ...base.providers,
      ...(patch.providers ?? {}),
    },
    social: {
      ...base.social,
      ...(patch.social ?? {}),
    },
    hud: {
      ...base.hud,
      ...(patch.hud ?? {}),
    },
  };
}

function formatPatchError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  return "Unable to save settings";
}

/** Clamps a numeric social daily cap into `[0, 288]` as an integer. */
export function clampSocialDailyCap(raw: number): number {
  if (!Number.isFinite(raw)) {
    return MIN_SOCIAL_DAILY_CAP;
  }
  return Math.min(MAX_SOCIAL_DAILY_CAP, Math.max(MIN_SOCIAL_DAILY_CAP, Math.round(raw)));
}

/** Parses numeric text for `social.dailyCap` and clamps into `[0, 288]`, or returns `null` if invalid. */
export function parseSocialDailyCapInput(rawText: string): number | null {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return clampSocialDailyCap(parsed);
}

/** Formats a clear live cadence caption for a `social.dailyCap` value (`0..288`). */
export function formatSocialDailyCapCaption(dailyCap: number): string {
  const clamped = clampSocialDailyCap(dailyCap);
  if (clamped === 0) {
    return "Disabled";
  }
  if (clamped === MAX_SOCIAL_DAILY_CAP) {
    return "Up to 1 every 5 min (288/day)";
  }
  if (clamped === 24) {
    return "Up to 1 per hour (24/day)";
  }
  if (clamped < 24) {
    return clamped === 1 ? "Up to 1 per day" : `Up to ${clamped} per day`;
  }
  const everyMinutes = Math.max(5, Math.round(1440 / clamped));
  return `Up to 1 every ${everyMinutes} min (${clamped}/day)`;
}

/**
 * Formats a live health/count hint for one toggleable provider from `WorldSnapshot.providers`.
 * Returns `null` when the provider is disabled or no matching health entry is available yet.
 */
export function formatProviderHealthHint(
  enabled: boolean,
  providerType: SettingsProviderKey,
  providers: readonly ProviderHealth[] | undefined,
): ProviderHealthHint | null {
  if (!enabled || providers === undefined) {
    return null;
  }
  const matching = providers.filter((entry) => entry.type === providerType);
  if (matching.length === 0) {
    return null;
  }
  let totalBots = 0;
  let anyOk = false;
  let anyHealthy = false;
  for (const entry of matching) {
    totalBots += entry.botCount;
    if (entry.ok) {
      anyOk = true;
      if (!entry.stale) {
        anyHealthy = true;
      }
    }
  }
  const botLabel = totalBots === 1 ? "1 bot" : `${totalBots} bots`;
  if (!anyOk) {
    return { text: "offline", tone: "error" };
  }
  if (!anyHealthy) {
    return { text: totalBots > 0 ? `${botLabel} · stale` : "stale", tone: "warn" };
  }
  return { text: botLabel, tone: "ok" };
}

function buildSettingsDrawerStyles(): string {
  const bg = toCssHex(LEGEND_BG_COLOR);
  const worldBg = toCssHex(WORLD_BACKGROUND);
  const border = toCssHex(LEGEND_BORDER_COLOR);
  const text = toCssHex(LABEL_TEXT_COLOR);
  const muted = toCssHex(ZONE_LABEL_COLOR);
  const accent = toCssHex(STATE_COLORS.working);
  const ok = toCssHex(STATE_COLORS.idle);
  const warn = toCssHex(STATE_COLORS.waiting);
  const danger = toCssHex(STATE_COLORS["feed-stale"]);

  return `
.bw-settings-toggle {
  position: fixed;
  right: 16px;
  bottom: 10px;
  z-index: 20;
  width: 32px;
  height: 30px;
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border-radius: 8px;
  border: 1px solid ${border};
  background: rgba(15, 23, 42, 0.92);
  color: ${text};
  cursor: pointer;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
}
.bw-settings-toggle:hover:not(:disabled) {
  border-color: ${muted};
}
.bw-settings-toggle:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.bw-settings-toggle[aria-expanded="true"] {
  border-color: ${accent};
  background: rgba(56, 189, 248, 0.2);
  color: #e0f2fe;
}
.bw-settings-toggle:focus-visible,
.bw-settings-close:focus-visible,
.bw-settings-switch:focus-visible,
.bw-settings-preset:focus-visible,
.bw-settings-cap-input:focus-visible {
  outline: 2px solid ${accent};
  outline-offset: 2px;
}
.bw-settings-drawer {
  position: fixed;
  right: 16px;
  bottom: calc(var(--bw-footer-height, 52px) + 12px);
  z-index: 25;
  width: 316px;
  max-width: calc(100vw - 32px);
  max-height: calc(100vh - var(--bw-footer-height, 52px) - 28px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  box-sizing: border-box;
  padding: 12px 14px;
  border-radius: 8px;
  background: rgba(15, 23, 42, 0.96);
  border: 1px solid ${border};
  color: ${text};
  font-family: system-ui, -apple-system, sans-serif;
  font-size: 12px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
}
.bw-settings-drawer[hidden] {
  display: none;
}
.bw-settings-header {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}
.bw-settings-title {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 1.25;
  color: ${text};
}
.bw-settings-close {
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
.bw-settings-close:hover {
  border-color: ${muted};
}
.bw-settings-error {
  flex: 0 0 auto;
  margin: 0 0 10px;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid ${danger};
  background: rgba(239, 68, 68, 0.14);
  color: #fecaca;
  font-size: 11px;
  line-height: 1.35;
}
.bw-settings-error[hidden] {
  display: none;
}
.bw-settings-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.bw-settings-section {
  padding-top: 10px;
  border-top: 1px solid ${border};
}
.bw-settings-section:first-child {
  padding-top: 0;
  border-top: none;
}
.bw-settings-section-title {
  margin: 0 0 8px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: ${muted};
}
.bw-settings-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.bw-settings-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.bw-settings-row-info {
  min-width: 0;
  display: flex;
  align-items: baseline;
  gap: 6px;
  flex-wrap: wrap;
}
.bw-settings-row-label {
  font-size: 12px;
  font-weight: 600;
  color: ${text};
}
.bw-settings-provider-hint {
  font-size: 10px;
  font-weight: 600;
  color: ${muted};
  white-space: nowrap;
}
.bw-settings-provider-hint[hidden] {
  display: none;
}
.bw-settings-provider-hint[data-tone="ok"] {
  color: ${ok};
}
.bw-settings-provider-hint[data-tone="warn"] {
  color: ${warn};
}
.bw-settings-provider-hint[data-tone="error"] {
  color: ${danger};
}
.bw-settings-switch {
  flex: 0 0 auto;
  position: relative;
  width: 34px;
  height: 20px;
  padding: 2px;
  box-sizing: border-box;
  border-radius: 999px;
  border: 1px solid ${border};
  background: ${worldBg};
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: flex-start;
  transition: background 120ms ease, border-color 120ms ease;
}
.bw-settings-switch:hover {
  border-color: ${muted};
}
.bw-settings-switch[aria-checked="true"] {
  border-color: ${accent};
  background: rgba(56, 189, 248, 0.28);
  justify-content: flex-end;
}
.bw-settings-switch-thumb {
  width: 14px;
  height: 14px;
  border-radius: 999px;
  background: ${muted};
  display: block;
}
.bw-settings-switch[aria-checked="true"] .bw-settings-switch-thumb {
  background: #e0f2fe;
}
.bw-settings-presets {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-bottom: 8px;
}
.bw-settings-preset {
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid ${border};
  background: ${worldBg};
  color: ${text};
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.bw-settings-preset:hover {
  border-color: ${muted};
}
.bw-settings-preset[aria-pressed="true"] {
  border-color: ${accent};
  background: rgba(56, 189, 248, 0.2);
  color: #e0f2fe;
}
.bw-settings-cap-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.bw-settings-cap-label {
  font-size: 11px;
  font-weight: 600;
  color: ${muted};
}
.bw-settings-cap-input {
  width: 80px;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid ${border};
  background: ${worldBg};
  color: ${text};
  font: inherit;
  font-size: 12px;
  text-align: right;
  box-sizing: border-box;
}
.bw-settings-cap-caption {
  margin: 6px 0 0;
  font-size: 11px;
  color: ${muted};
}
`;
}

function ensureSettingsDrawerStyles<
  TNode extends SettingsDomNode<TNode>,
  TElement extends TNode & SettingsDomElement<TNode>,
  TButton extends TElement & SettingsDomButton<TNode>,
  TInput extends TElement & SettingsDomInput<TNode>,
>(doc: SettingsDomDocument<TNode, TElement, TButton, TInput>): void {
  if (doc.head === null || doc.getElementById(STYLE_ELEMENT_ID) !== null) {
    return;
  }
  const style = doc.createElement("style");
  style.id = STYLE_ELEMENT_ID;
  style.textContent = buildSettingsDrawerStyles();
  doc.head.appendChild(style);
}

function createGearSvg<
  TNode extends SettingsDomNode<TNode>,
  TElement extends TNode & SettingsDomElement<TNode>,
  TButton extends TElement & SettingsDomButton<TNode>,
  TInput extends TElement & SettingsDomInput<TNode>,
>(doc: SettingsDomDocument<TNode, TElement, TButton, TInput>): TNode {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");

  const circle = doc.createElementNS(SVG_NS, "circle");
  circle.setAttribute("cx", "12");
  circle.setAttribute("cy", "12");
  circle.setAttribute("r", "3");
  svg.appendChild(circle);

  const path = doc.createElementNS(SVG_NS, "path");
  path.setAttribute("d", GEAR_PATH_D);
  svg.appendChild(path);

  return svg;
}

/**
 * Mounts the bottom-right Settings Wheel toggle (`#bw-settings-toggle`) and right-side
 * Settings Drawer (`#bw-settings-drawer`) in `host`.
 */
export function createSettingsDrawer<
  TNode extends SettingsDomNode<TNode>,
  TElement extends TNode & SettingsDomElement<TNode>,
  TButton extends TElement & SettingsDomButton<TNode>,
  TInput extends TElement & SettingsDomInput<TNode>,
>(
  host: SettingsDrawerHost<TNode, TElement, TButton, TInput>,
  options: SettingsDrawerOptions = {},
): SettingsDrawer {
  const doc = host.ownerDocument;
  ensureSettingsDrawerStyles(doc);

  const patchSettingsImpl = options.patchSettings ?? ((patch) => defaultPatchSettings(patch));
  let confirmedSettings = cloneSettings(options.initialSettings ?? DEFAULT_BOT_WORLD_SETTINGS);
  let displaySettings = cloneSettings(confirmedSettings);
  let latestProviders: readonly ProviderHealth[] | undefined;
  let open = false;
  let disabled = false;
  let destroyed = false;
  let pendingPatches = 0;
  let patchQueue: Promise<void> = Promise.resolve();

  const toggleButton = doc.createElement("button");
  toggleButton.id = TOGGLE_BUTTON_ID;
  toggleButton.type = "button";
  toggleButton.className = "bw-settings-toggle";
  toggleButton.setAttribute("aria-label", TOGGLE_TITLE_ENABLED);
  toggleButton.setAttribute("title", TOGGLE_TITLE_ENABLED);
  toggleButton.setAttribute("aria-expanded", "false");
  toggleButton.setAttribute("aria-disabled", "false");
  toggleButton.setAttribute("aria-controls", DRAWER_ELEMENT_ID);
  toggleButton.appendChild(createGearSvg(doc));

  const drawer = doc.createElement("section");
  drawer.id = DRAWER_ELEMENT_ID;
  drawer.className = "bw-settings-drawer";
  drawer.setAttribute("role", "dialog");
  drawer.setAttribute("aria-label", "Settings");
  drawer.hidden = true;

  const header = doc.createElement("div");
  header.className = "bw-settings-header";

  const titleEl = doc.createElement("h2");
  titleEl.className = "bw-settings-title";
  titleEl.textContent = "Settings";

  const closeButton = doc.createElement("button");
  closeButton.type = "button";
  closeButton.className = "bw-settings-close";
  closeButton.setAttribute("aria-label", "Close settings");
  closeButton.textContent = "×";

  header.appendChild(titleEl);
  header.appendChild(closeButton);
  drawer.appendChild(header);

  const errorEl = doc.createElement("p");
  errorEl.className = "bw-settings-error";
  errorEl.setAttribute("role", "alert");
  errorEl.setAttribute("data-settings-error", "true");
  errorEl.hidden = true;
  drawer.appendChild(errorEl);

  const body = doc.createElement("div");
  body.className = "bw-settings-body";
  drawer.appendChild(body);

  const listenerCleanups: (() => void)[] = [];

  // Section 1 — Bot Providers
  const providersSection = doc.createElement("section");
  providersSection.className = "bw-settings-section";
  const providersHeading = doc.createElement("h3");
  providersHeading.className = "bw-settings-section-title";
  providersHeading.textContent = "Bot Providers";
  providersSection.appendChild(providersHeading);

  const providersList = doc.createElement("div");
  providersList.className = "bw-settings-list";
  providersSection.appendChild(providersList);

  const providerSwitches = new Map<SettingsProviderKey, TButton>();
  const providerHints = new Map<SettingsProviderKey, TElement>();

  const createSwitchButton = (labelId: string, dataAttr: string, dataValue: string): TButton => {
    const switchBtn = doc.createElement("button");
    switchBtn.type = "button";
    switchBtn.className = "bw-settings-switch";
    switchBtn.setAttribute("role", "switch");
    switchBtn.setAttribute("aria-labelledby", labelId);
    switchBtn.setAttribute("aria-checked", "false");
    switchBtn.setAttribute(dataAttr, dataValue);

    const thumb = doc.createElement("span");
    thumb.className = "bw-settings-switch-thumb";
    thumb.setAttribute("aria-hidden", "true");
    switchBtn.appendChild(thumb);
    return switchBtn;
  };

  for (const def of SETTINGS_PROVIDER_DEFS) {
    const row = doc.createElement("div");
    row.className = "bw-settings-row";

    const info = doc.createElement("div");
    info.className = "bw-settings-row-info";

    const labelId = `bw-settings-provider-label-${def.key}`;
    const labelEl = doc.createElement("span");
    labelEl.id = labelId;
    labelEl.className = "bw-settings-row-label";
    labelEl.textContent = def.label;

    const hintEl = doc.createElement("span");
    hintEl.className = "bw-settings-provider-hint";
    hintEl.setAttribute("data-settings-provider-hint", def.key);
    hintEl.hidden = true;

    info.appendChild(labelEl);
    info.appendChild(hintEl);

    const switchBtn = createSwitchButton(labelId, "data-settings-provider", def.key);

    row.appendChild(info);
    row.appendChild(switchBtn);
    providersList.appendChild(row);

    providerSwitches.set(def.key, switchBtn);
    providerHints.set(def.key, hintEl);
  }
  body.appendChild(providersSection);

  // Section 2 — Social Interactions
  const socialSection = doc.createElement("section");
  socialSection.className = "bw-settings-section";
  const socialHeading = doc.createElement("h3");
  socialHeading.className = "bw-settings-section-title";
  socialHeading.textContent = "Social Interactions";
  socialSection.appendChild(socialHeading);

  const presetsRow = doc.createElement("div");
  presetsRow.className = "bw-settings-presets";
  presetsRow.setAttribute("role", "group");
  presetsRow.setAttribute("aria-label", "Social daily cap presets");
  socialSection.appendChild(presetsRow);

  const presetButtons = new Map<number, TButton>();
  for (const preset of SOCIAL_CAP_PRESETS) {
    const presetBtn = doc.createElement("button");
    presetBtn.type = "button";
    presetBtn.className = "bw-settings-preset";
    presetBtn.setAttribute("data-social-cap-preset", String(preset.value));
    presetBtn.setAttribute("aria-pressed", "false");
    presetBtn.textContent = preset.label;
    presetsRow.appendChild(presetBtn);
    presetButtons.set(preset.value, presetBtn);
  }

  const capRow = doc.createElement("div");
  capRow.className = "bw-settings-cap-row";

  const capLabel = doc.createElement("label");
  capLabel.className = "bw-settings-cap-label";
  capLabel.setAttribute("for", SOCIAL_CAP_INPUT_ID);
  capLabel.textContent = "Daily cap (0–288)";

  const capInput = doc.createElement("input");
  capInput.id = SOCIAL_CAP_INPUT_ID;
  capInput.className = "bw-settings-cap-input";
  capInput.type = "number";
  capInput.min = String(MIN_SOCIAL_DAILY_CAP);
  capInput.max = String(MAX_SOCIAL_DAILY_CAP);
  capInput.step = "1";
  capInput.setAttribute("aria-label", "Daily social interactions cap");

  capRow.appendChild(capLabel);
  capRow.appendChild(capInput);
  socialSection.appendChild(capRow);

  const capCaptionEl = doc.createElement("p");
  capCaptionEl.className = "bw-settings-cap-caption";
  capCaptionEl.setAttribute("data-settings-cap-caption", "true");
  capCaptionEl.setAttribute("aria-live", "polite");
  socialSection.appendChild(capCaptionEl);

  body.appendChild(socialSection);

  // Section 3 — Map Panels
  const hudSection = doc.createElement("section");
  hudSection.className = "bw-settings-section";
  const hudHeading = doc.createElement("h3");
  hudHeading.className = "bw-settings-section-title";
  hudHeading.textContent = "Map Panels";
  hudSection.appendChild(hudHeading);

  const hudList = doc.createElement("div");
  hudList.className = "bw-settings-list";
  hudSection.appendChild(hudList);

  const hudSwitches = new Map<SettingsHudKey, TButton>();
  for (const def of SETTINGS_HUD_DEFS) {
    const row = doc.createElement("div");
    row.className = "bw-settings-row";

    const labelId = `bw-settings-hud-label-${def.key}`;
    const labelEl = doc.createElement("span");
    labelEl.id = labelId;
    labelEl.className = "bw-settings-row-label";
    labelEl.textContent = def.label;

    const switchBtn = createSwitchButton(labelId, "data-settings-hud", def.key);

    row.appendChild(labelEl);
    row.appendChild(switchBtn);
    hudList.appendChild(row);

    hudSwitches.set(def.key, switchBtn);
  }
  body.appendChild(hudSection);

  host.appendChild(toggleButton);
  host.appendChild(drawer);

  const setErrorMessage = (message: string | null): void => {
    if (message === null || message.trim().length === 0) {
      errorEl.textContent = "";
      errorEl.hidden = true;
      return;
    }
    errorEl.textContent = message;
    errorEl.hidden = false;
  };

  const renderProviderHints = (): void => {
    for (const def of SETTINGS_PROVIDER_DEFS) {
      const hintEl = providerHints.get(def.key);
      if (hintEl === undefined) {
        continue;
      }
      const hint = formatProviderHealthHint(
        displaySettings.providers[def.key],
        def.key,
        latestProviders,
      );
      if (hint === null) {
        hintEl.textContent = "";
        hintEl.setAttribute("data-tone", "");
        hintEl.hidden = true;
      } else {
        hintEl.textContent = hint.text;
        hintEl.setAttribute("data-tone", hint.tone);
        hintEl.hidden = false;
      }
    }
  };

  const renderSocialControls = (capValue: number): void => {
    capInput.value = String(capValue);
    capCaptionEl.textContent = formatSocialDailyCapCaption(capValue);
    for (const [value, btn] of presetButtons) {
      btn.setAttribute("aria-pressed", capValue === value ? "true" : "false");
    }
  };

  const renderAll = (): void => {
    for (const def of SETTINGS_PROVIDER_DEFS) {
      const btn = providerSwitches.get(def.key);
      if (btn !== undefined) {
        btn.setAttribute("aria-checked", displaySettings.providers[def.key] ? "true" : "false");
      }
    }
    renderProviderHints();
    renderSocialControls(displaySettings.social.dailyCap);
    for (const def of SETTINGS_HUD_DEFS) {
      const btn = hudSwitches.get(def.key);
      if (btn !== undefined) {
        btn.setAttribute("aria-checked", displaySettings.hud[def.key] ? "true" : "false");
      }
    }
  };

  const submitPatch = (patch: BotWorldSettingsPatch, change: SettingsChangeFlags): void => {
    if (destroyed) {
      return;
    }
    pendingPatches += 1;
    displaySettings = mergeSettingsOptimistic(displaySettings, patch);
    setErrorMessage(null);
    renderAll();

    const optimisticHud = change.hudChanged ? { ...displaySettings.hud } : null;
    if (change.hudChanged) {
      options.onSettingsChanged?.(cloneSettings(displaySettings), {
        providersChanged: false,
        socialChanged: false,
        hudChanged: true,
      });
    }

    const run = patchQueue.then(async () => {
      try {
        const updated = await patchSettingsImpl(patch);
        if (destroyed) {
          return;
        }
        confirmedSettings = cloneSettings(updated);
        pendingPatches = Math.max(0, pendingPatches - 1);
        if (pendingPatches === 0) {
          displaySettings = cloneSettings(confirmedSettings);
        }
        setErrorMessage(null);
        renderAll();

        const serverHudDiffers =
          optimisticHud !== null &&
          (updated.hud.showWorldLog !== optimisticHud.showWorldLog ||
            updated.hud.showTownSocial !== optimisticHud.showTownSocial);

        if (change.providersChanged || change.socialChanged || serverHudDiffers) {
          options.onSettingsChanged?.(cloneSettings(updated), {
            providersChanged: change.providersChanged,
            socialChanged: change.socialChanged,
            hudChanged: serverHudDiffers,
          });
        }
      } catch (error) {
        if (destroyed) {
          return;
        }
        pendingPatches = Math.max(0, pendingPatches - 1);
        displaySettings = cloneSettings(confirmedSettings);
        renderAll();
        setErrorMessage(formatPatchError(error));
        if (change.hudChanged) {
          options.onSettingsChanged?.(cloneSettings(confirmedSettings), {
            providersChanged: false,
            socialChanged: false,
            hudChanged: true,
          });
        }
      }
    });

    patchQueue = run.then(
      () => undefined,
      () => undefined,
    );
  };

  const commitDailyCap = (nextCap: number): void => {
    const clamped = clampSocialDailyCap(nextCap);
    if (clamped === displaySettings.social.dailyCap) {
      renderSocialControls(clamped);
      return;
    }
    submitPatch(
      { social: { dailyCap: clamped } },
      { providersChanged: false, socialChanged: true, hudChanged: false },
    );
  };

  const setOpen = (nextOpen: boolean, returnFocus: boolean = false): void => {
    if (destroyed || (nextOpen && disabled) || open === nextOpen) {
      return;
    }
    open = nextOpen;
    drawer.hidden = !open;
    toggleButton.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) {
      closeButton.focus();
    } else if (returnFocus) {
      toggleButton.focus();
    }
    options.onOpenChange?.(open);
  };

  const setDisabled = (nextDisabled: boolean): void => {
    if (destroyed) {
      return;
    }
    disabled = nextDisabled;
    toggleButton.disabled = disabled;
    toggleButton.setAttribute("aria-disabled", disabled ? "true" : "false");
    toggleButton.setAttribute("title", disabled ? TOGGLE_TITLE_DISABLED : TOGGLE_TITLE_ENABLED);
    if (disabled && open) {
      setOpen(false);
    }
  };

  const onToggleClick = (): void => {
    if (disabled) {
      return;
    }
    setOpen(!open);
  };

  const onCloseClick = (): void => {
    setOpen(false, true);
  };

  const onDocumentKeyDown = (event: SettingsKeyEvent): void => {
    if (event.key === "Escape" && open) {
      event.preventDefault();
      setOpen(false, true);
    }
  };

  toggleButton.addEventListener("click", onToggleClick);
  closeButton.addEventListener("click", onCloseClick);
  doc.addEventListener("keydown", onDocumentKeyDown);
  listenerCleanups.push(() => {
    toggleButton.removeEventListener("click", onToggleClick);
    closeButton.removeEventListener("click", onCloseClick);
    doc.removeEventListener("keydown", onDocumentKeyDown);
  });

  for (const def of SETTINGS_PROVIDER_DEFS) {
    const btn = providerSwitches.get(def.key);
    if (btn === undefined) {
      continue;
    }
    const onProviderClick = (): void => {
      const nextValue = !displaySettings.providers[def.key];
      submitPatch(
        { providers: { [def.key]: nextValue } },
        { providersChanged: true, socialChanged: false, hudChanged: false },
      );
    };
    btn.addEventListener("click", onProviderClick);
    listenerCleanups.push(() => {
      btn.removeEventListener("click", onProviderClick);
    });
  }

  for (const preset of SOCIAL_CAP_PRESETS) {
    const btn = presetButtons.get(preset.value);
    if (btn === undefined) {
      continue;
    }
    const onPresetClick = (): void => {
      commitDailyCap(preset.value);
    };
    btn.addEventListener("click", onPresetClick);
    listenerCleanups.push(() => {
      btn.removeEventListener("click", onPresetClick);
    });
  }

  const onCapInput = (): void => {
    const parsed = parseSocialDailyCapInput(capInput.value);
    if (parsed !== null) {
      capCaptionEl.textContent = formatSocialDailyCapCaption(parsed);
    }
  };

  const onCapCommit = (): void => {
    const parsed = parseSocialDailyCapInput(capInput.value);
    if (parsed === null) {
      renderSocialControls(displaySettings.social.dailyCap);
      return;
    }
    commitDailyCap(parsed);
  };

  const onCapKeyDown = (event: SettingsKeyEvent): void => {
    if (event.key === "Enter") {
      event.preventDefault();
      onCapCommit();
    }
  };

  capInput.addEventListener("input", onCapInput);
  capInput.addEventListener("change", onCapCommit);
  capInput.addEventListener("keydown", onCapKeyDown);
  listenerCleanups.push(() => {
    capInput.removeEventListener("input", onCapInput);
    capInput.removeEventListener("change", onCapCommit);
    capInput.removeEventListener("keydown", onCapKeyDown);
  });

  for (const def of SETTINGS_HUD_DEFS) {
    const btn = hudSwitches.get(def.key);
    if (btn === undefined) {
      continue;
    }
    const onHudClick = (): void => {
      const nextValue = !displaySettings.hud[def.key];
      submitPatch(
        { hud: { [def.key]: nextValue } },
        { providersChanged: false, socialChanged: false, hudChanged: true },
      );
    };
    btn.addEventListener("click", onHudClick);
    listenerCleanups.push(() => {
      btn.removeEventListener("click", onHudClick);
    });
  }

  renderAll();

  const setSettings = (settings: BotWorldSettings): void => {
    if (destroyed) {
      return;
    }
    confirmedSettings = cloneSettings(settings);
    if (pendingPatches === 0) {
      displaySettings = cloneSettings(confirmedSettings);
      renderAll();
    }
  };

  const updateProviders = (providers: readonly ProviderHealth[] | undefined): void => {
    if (destroyed) {
      return;
    }
    latestProviders = providers;
    renderProviderHints();
  };

  const destroy = (): void => {
    if (destroyed) {
      return;
    }
    destroyed = true;
    for (const cleanup of listenerCleanups) {
      cleanup();
    }
    listenerCleanups.length = 0;
    if (toggleButton.parentNode === host) {
      host.removeChild(toggleButton);
    }
    if (drawer.parentNode === host) {
      host.removeChild(drawer);
    }
  };

  return {
    isOpen: () => open,
    open: () => setOpen(true),
    close: () => setOpen(false),
    setOpen: (nextOpen) => setOpen(nextOpen),
    setDisabled,
    getSettings: () => cloneSettings(displaySettings),
    setSettings,
    updateProviders,
    destroy,
  };
}
