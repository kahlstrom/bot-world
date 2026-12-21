import { Application, Container, Graphics, Sprite, Texture } from "pixi.js";
import type { BotPersona } from "../server/personaStore.ts";
import {
  AVATAR_BUILDS,
  AVATAR_CLOTHING_COLORS,
  AVATAR_HAIR_COLORS,
  AVATAR_HEIGHTS,
  AVATAR_RACES,
  AVATAR_SEXES,
  AVATAR_SKIN_TONES,
  parseAvatarAppearance,
  type AvatarAppearance,
} from "../shared/avatar.ts";
import { isRecord } from "../shared/isRecord.ts";
import { formatAvatarBodyId } from "./avatarArtSpec.ts";
import {
  avatarFootY,
  createAvatarLayers,
  type AvatarLayerNodes,
  type AvatarVisualMetrics,
} from "./avatarDraw.ts";
import {
  applyAvatarVisual,
  createAvatarSpriteCache,
  type AvatarSpriteCache,
} from "./avatarSpriteCache.ts";
import type { EditableBot } from "./render.ts";
import {
  AVATAR_CLOTHING_PALETTE,
  AVATAR_HAIR_PALETTE,
  AVATAR_SKIN_PALETTE,
  LABEL_TEXT_COLOR,
  LEGEND_BG_COLOR,
  LEGEND_BORDER_COLOR,
  STATE_COLORS,
  WORLD_BACKGROUND,
  ZONE_COLORS,
  ZONE_LABEL_COLOR,
} from "./theme.ts";

const AVATARS_API_PREFIX = "/api/avatars/";
const STYLE_ELEMENT_ID = "bot-world-avatar-editor-styles";
const MAX_ERROR_LENGTH = 120;
const PREVIEW_WIDTH = 128;
const PREVIEW_HEIGHT = 96;
const PREVIEW_FOOT_Y = 82;
const PREVIEW_RADIUS = 23;

interface AvatarEditorOptions {
  readonly apiBaseUrl?: string;
  readonly onSaved: (botId: string, appearance: AvatarAppearance) => void;
  readonly onClose?: () => void;
}

interface AvatarEditorPanelOptions extends AvatarEditorOptions {
  readonly spriteCache?: AvatarSpriteCache;
}

interface AvatarEditorPreviewOptions {
  readonly spriteCache?: AvatarSpriteCache;
  readonly onVisualChange?: () => void;
}

/** Live Pixi preview stage for the in-world avatar editor draft. */
interface AvatarEditorPreview {
  readonly root: Container;
  readonly avatar: AvatarLayerNodes;
  readonly sprite: Sprite;
  readonly footBaselineY: number;
  readonly update: (appearance: AvatarAppearance | null) => AvatarVisualMetrics | null;
  readonly destroy: () => void;
}

interface AvatarEditorState {
  readonly open: boolean;
  readonly botId: string | null;
  readonly botName: string;
  readonly draft: AvatarAppearance | null;
  readonly saving: boolean;
  readonly error: string | null;
  readonly status: string | null;
}

interface AvatarEditorController {
  readonly getState: () => AvatarEditorState;
  readonly subscribe: (listener: (state: AvatarEditorState) => void) => () => void;
  readonly open: (bot: EditableBot) => void;
  readonly close: () => void;
  readonly syncBotName: (name: string) => void;
  readonly setField: <K extends keyof AvatarAppearance>(
    field: K,
    value: AvatarAppearance[K],
  ) => void;
  readonly handleKeyDown: (key: string) => boolean;
  readonly save: () => Promise<boolean>;
}

/** Safe display fields for a bot's chosen persona in the bot inspector. */
interface PersonaDisplayModel {
  readonly title: string;
  readonly bio: string;
  readonly criteria: string;
}

/**
 * Resolves the displayable persona for `botId`, returning `null` when no persona
 * exists or when the bot is roster-only (e.g. Notebook stays avatar and name only).
 */
export function resolvePersonaDisplay(
  botId: string | null,
  personas: ReadonlyMap<string, BotPersona>,
  rosterOnlyIds?: ReadonlySet<string>,
): PersonaDisplayModel | null {
  if (botId === null || botId.trim().length === 0) {
    return null;
  }
  if (rosterOnlyIds !== undefined && rosterOnlyIds.has(botId)) {
    return null;
  }
  const persona = personas.get(botId);
  if (persona === undefined) {
    return null;
  }
  const title = persona.title.trim();
  const bio = persona.bio.trim();
  const criteria = persona.criteria.trim();
  if (title.length === 0 && bio.length === 0 && criteria.length === 0) {
    return null;
  }
  return { title, bio, criteria };
}

interface AvatarEditorPanel {
  readonly open: (bot: EditableBot) => void;
  readonly close: () => void;
  readonly syncBotName: (name: string) => void;
  readonly syncPersonas: (
    personas: ReadonlyMap<string, BotPersona>,
    rosterOnlyIds?: ReadonlySet<string>,
  ) => void;
  readonly getBotId: () => string | null;
  readonly destroy: () => void;
}

interface SelectFieldSpec<K extends "race" | "sex" | "height" | "build"> {
  readonly field: K;
  readonly label: string;
  readonly options: readonly AvatarAppearance[K][];
}

interface SwatchFieldSpec<K extends "hair" | "skin" | "clothing"> {
  readonly field: K;
  readonly label: string;
  readonly options: readonly AvatarAppearance[K][];
  readonly palette: Readonly<Record<AvatarAppearance[K], number>>;
}

export const EDITOR_SELECT_FIELDS: readonly [
  SelectFieldSpec<"race">,
  SelectFieldSpec<"sex">,
  SelectFieldSpec<"height">,
  SelectFieldSpec<"build">,
] = [
  { field: "race", label: "Race", options: AVATAR_RACES },
  { field: "sex", label: "Sex", options: AVATAR_SEXES },
  { field: "height", label: "Height", options: AVATAR_HEIGHTS },
  { field: "build", label: "Build", options: AVATAR_BUILDS },
];

export const EDITOR_SWATCH_FIELDS: readonly [
  SwatchFieldSpec<"hair">,
  SwatchFieldSpec<"skin">,
  SwatchFieldSpec<"clothing">,
] = [
  {
    field: "hair",
    label: "Hair color",
    options: AVATAR_HAIR_COLORS,
    palette: AVATAR_HAIR_PALETTE,
  },
  {
    field: "skin",
    label: "Skin tone",
    options: AVATAR_SKIN_TONES,
    palette: AVATAR_SKIN_PALETTE,
  },
  {
    field: "clothing",
    label: "Clothing",
    options: AVATAR_CLOTHING_COLORS,
    palette: AVATAR_CLOTHING_PALETTE,
  },
];

function toCssHex(color: number): string {
  return `#${color.toString(16).padStart(6, "0")}`;
}

function contrastTextForHex(color: number): string {
  const r = (color >> 16) & 0xff;
  const g = (color >> 8) & 0xff;
  const b = color & 0xff;
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.62 ? "#0f172a" : "#f8fafc";
}

function formatEnumLabel(value: string): string {
  return value
    .split("-")
    .map((part) => (part.length > 0 ? `${part[0]?.toUpperCase() ?? ""}${part.slice(1)}` : ""))
    .join(" ");
}

function truncateError(message: string): string {
  const trimmed = message.trim();
  if (trimmed.length === 0) {
    return "Save failed";
  }
  if (trimmed.length <= MAX_ERROR_LENGTH) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_ERROR_LENGTH - 1)}…`;
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return truncateError(error.message);
  }
  return "Unable to save avatar";
}

async function readErrorMessage(response: Response): Promise<string> {
  try {
    const raw: unknown = await response.json();
    if (isRecord(raw) && typeof raw.error === "string" && raw.error.trim().length > 0) {
      return truncateError(raw.error);
    }
  } catch {
    // Non-JSON error body; fall through to HTTP status message.
  }
  return `Save failed (HTTP ${response.status})`;
}

/**
 * Persists a bot's avatar appearance via `PUT /api/avatars/:botId` using JSON
 * content-type and validates the returned appearance payload before resolving.
 */
export async function saveAvatarAppearance(
  botId: string,
  appearance: AvatarAppearance,
  apiBaseUrl = "",
): Promise<AvatarAppearance> {
  const validatedInput = parseAvatarAppearance(appearance, "appearance");
  const normalizedBase = apiBaseUrl.endsWith("/") ? apiBaseUrl.slice(0, -1) : apiBaseUrl;
  const url = `${normalizedBase}${AVATARS_API_PREFIX}${encodeURIComponent(botId)}`;

  const response = await fetch(url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(validatedInput),
  });

  if (!response.ok) {
    throw new Error(await readErrorMessage(response));
  }

  let parsedBody: unknown;
  try {
    parsedBody = await response.json();
  } catch {
    throw new Error("Invalid server response");
  }

  try {
    return parseAvatarAppearance(parsedBody, "appearance");
  } catch {
    throw new Error("Invalid server response");
  }
}

/**
 * State controller for the in-world avatar editor. Holds only the selected bot's
 * id, name, and appearance draft — never peers or transcript content.
 */
export function createAvatarEditorController(
  options: AvatarEditorOptions,
): AvatarEditorController {
  let state: AvatarEditorState = {
    open: false,
    botId: null,
    botName: "",
    draft: null,
    saving: false,
    error: null,
    status: null,
  };
  let requestToken = 0;
  const listeners = new Set<(next: AvatarEditorState) => void>();

  const emit = (next: AvatarEditorState): void => {
    state = next;
    for (const listener of listeners) {
      listener(state);
    }
  };

  const open = (bot: EditableBot): void => {
    const switched = !state.open || state.botId !== bot.id;
    if (switched) {
      requestToken += 1;
      emit({
        open: true,
        botId: bot.id,
        botName: bot.name,
        draft: { ...bot.appearance },
        saving: false,
        error: null,
        status: null,
      });
      return;
    }
    if (state.botName !== bot.name) {
      emit({ ...state, botName: bot.name });
    }
  };

  const close = (): void => {
    if (!state.open && state.botId === null) {
      return;
    }
    requestToken += 1;
    emit({
      open: false,
      botId: null,
      botName: "",
      draft: null,
      saving: false,
      error: null,
      status: null,
    });
    options.onClose?.();
  };

  const syncBotName = (name: string): void => {
    if (state.open && state.botId !== null && state.botName !== name) {
      emit({ ...state, botName: name });
    }
  };

  const setField = <K extends keyof AvatarAppearance>(
    field: K,
    value: AvatarAppearance[K],
  ): void => {
    if (!state.open || state.draft === null) {
      return;
    }
    emit({
      ...state,
      draft: { ...state.draft, [field]: value },
      error: null,
      status: null,
    });
  };

  const handleKeyDown = (key: string): boolean => {
    if (key === "Escape" && state.open) {
      close();
      return true;
    }
    return false;
  };

  const save = async (): Promise<boolean> => {
    if (!state.open || state.saving || state.botId === null || state.draft === null) {
      return false;
    }
    const targetBotId = state.botId;
    const payload: AvatarAppearance = { ...state.draft };
    const token = ++requestToken;

    emit({
      ...state,
      saving: true,
      error: null,
      status: null,
    });

    try {
      const saved = await saveAvatarAppearance(targetBotId, payload, options.apiBaseUrl);
      options.onSaved(targetBotId, saved);
      if (token === requestToken && state.open && state.botId === targetBotId) {
        emit({
          ...state,
          draft: { ...saved },
          saving: false,
          error: null,
          status: "Saved",
        });
      }
      return true;
    } catch (error) {
      if (token === requestToken && state.open && state.botId === targetBotId) {
        emit({
          ...state,
          saving: false,
          error: formatError(error),
          status: null,
        });
      }
      return false;
    }
  };

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open,
    close,
    syncBotName,
    setField,
    handleKeyDown,
    save,
  };
}

function formatPreviewLabel(botName: string, appearance: AvatarAppearance): string {
  const summary = [
    formatEnumLabel(appearance.height),
    formatEnumLabel(appearance.build),
    formatEnumLabel(appearance.sex),
    formatEnumLabel(appearance.race),
  ].join(" ");
  return botName.length > 0 ? `Preview of ${botName}: ${summary}` : `Avatar preview: ${summary}`;
}

/**
 * Builds the live Pixi preview stage for the avatar editor. Reuses `applyAvatarVisual`
 * and `spriteCache` so body selection, palette remap, per-race height normalization,
 * short/medium/tall scaling about the foot, and procedural fallback match the map exactly.
 */
export function createAvatarEditorPreview(
  options: AvatarEditorPreviewOptions = {},
): AvatarEditorPreview {
  const ownsSpriteCache = options.spriteCache === undefined;
  const spriteCache = options.spriteCache ?? createAvatarSpriteCache();

  const root = new Container({ label: "editor-preview" });
  const ground = new Graphics({ label: "preview-ground" });
  const centerX = PREVIEW_WIDTH / 2;
  ground
    .poly([
      centerX,
      PREVIEW_FOOT_Y - 10,
      centerX + 26,
      PREVIEW_FOOT_Y,
      centerX,
      PREVIEW_FOOT_Y + 10,
      centerX - 26,
      PREVIEW_FOOT_Y,
    ])
    .fill({ color: ZONE_COLORS.ground.fill, alpha: 0.9 })
    .stroke({ color: ZONE_COLORS.ground.stroke, width: 1 });

  const avatar = createAvatarLayers();
  const sprite = new Sprite({ texture: Texture.EMPTY, label: "sprite" });
  sprite.visible = false;
  avatar.root.addChild(sprite);
  avatar.root.position.set(centerX, PREVIEW_FOOT_Y - avatarFootY(PREVIEW_RADIUS));
  avatar.root.visible = false;
  root.addChild(ground, avatar.root);

  let currentAppearance: AvatarAppearance | null = null;
  let destroyed = false;

  const applyCurrent = (): AvatarVisualMetrics | null => {
    if (destroyed || currentAppearance === null) {
      avatar.root.visible = false;
      sprite.visible = false;
      if (sprite.texture !== Texture.EMPTY) {
        sprite.texture = Texture.EMPTY;
      }
      return null;
    }
    avatar.root.visible = true;
    return applyAvatarVisual(avatar, sprite, currentAppearance, PREVIEW_RADIUS, spriteCache);
  };

  const unsubscribeSpriteLoad = spriteCache.onBodyLoaded((bodyId) => {
    if (
      destroyed ||
      currentAppearance === null ||
      formatAvatarBodyId(currentAppearance) !== bodyId
    ) {
      return;
    }
    applyCurrent();
    options.onVisualChange?.();
  });

  const update = (appearance: AvatarAppearance | null): AvatarVisualMetrics | null => {
    if (destroyed) {
      return null;
    }
    currentAppearance = appearance === null ? null : { ...appearance };
    const metrics = applyCurrent();
    options.onVisualChange?.();
    return metrics;
  };

  const destroy = (): void => {
    if (destroyed) {
      return;
    }
    destroyed = true;
    currentAppearance = null;
    unsubscribeSpriteLoad();
    root.destroy({ children: true });
    if (ownsSpriteCache) {
      spriteCache.destroy();
    }
  };

  return {
    root,
    avatar,
    sprite,
    footBaselineY: PREVIEW_FOOT_Y,
    update,
    destroy,
  };
}

function buildEditorStyles(): string {
  const bg = toCssHex(LEGEND_BG_COLOR);
  const worldBg = toCssHex(WORLD_BACKGROUND);
  const border = toCssHex(LEGEND_BORDER_COLOR);
  const text = toCssHex(LABEL_TEXT_COLOR);
  const muted = toCssHex(ZONE_LABEL_COLOR);
  const accent = toCssHex(STATE_COLORS.working);
  const danger = toCssHex(STATE_COLORS["feed-stale"]);
  const success = toCssHex(STATE_COLORS.idle);

  return `
.bw-avatar-editor {
  position: fixed;
  top: 16px;
  right: 16px;
  z-index: 20;
  width: 280px;
  max-height: calc(100vh - var(--bw-footer-height, 0px) - 32px);
  overflow-y: auto;
  box-sizing: border-box;
  padding: 14px;
  border-radius: 8px;
  background: rgba(15, 23, 42, 0.94);
  border: 1px solid ${border};
  color: ${text};
  font-family: system-ui, -apple-system, sans-serif;
  font-size: 12px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
}
.bw-avatar-editor[hidden] {
  display: none;
}
.bw-editor-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 12px;
}
.bw-editor-preview {
  display: flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 12px;
  padding: 6px;
  border-radius: 6px;
  background: ${worldBg};
  border: 1px solid ${border};
}
.bw-editor-preview-canvas {
  display: block;
  width: ${PREVIEW_WIDTH}px;
  height: ${PREVIEW_HEIGHT}px;
  image-rendering: pixelated;
}
.bw-editor-persona {
  margin-bottom: 12px;
  padding: 9px 10px;
  border-radius: 6px;
  background: rgba(30, 41, 59, 0.72);
  border: 1px solid ${border};
}
.bw-editor-persona[hidden] {
  display: none;
}
.bw-editor-persona-heading {
  margin: 0 0 4px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: ${accent};
}
.bw-editor-persona-title {
  margin: 0 0 6px;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.3;
  color: ${text};
  word-break: break-word;
}
.bw-editor-persona-list {
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.bw-editor-persona-term {
  margin: 0;
  font-size: 10px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: ${muted};
}
.bw-editor-persona-value {
  margin: 2px 0 0;
  font-size: 11px;
  line-height: 1.4;
  color: ${text};
  white-space: pre-wrap;
  word-break: break-word;
}
.bw-editor-title {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 1.25;
  color: ${text};
  word-break: break-word;
}
.bw-editor-subtitle {
  margin: 2px 0 0;
  font-size: 11px;
  color: ${muted};
}
.bw-editor-close {
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  border-radius: 6px;
  border: 1px solid ${border};
  background: ${bg};
  color: ${text};
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
}
.bw-editor-close:hover {
  border-color: ${muted};
}
.bw-editor-close:focus-visible,
.bw-editor-select:focus-visible,
.bw-swatch:focus-visible,
.bw-editor-save:focus-visible {
  outline: 2px solid ${accent};
  outline-offset: 2px;
}
.bw-editor-selects {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  margin-bottom: 12px;
}
.bw-editor-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.bw-editor-label {
  font-size: 11px;
  font-weight: 600;
  color: ${muted};
}
.bw-editor-select {
  width: 100%;
  padding: 5px 6px;
  border-radius: 6px;
  border: 1px solid ${border};
  background: #1e293b;
  color: ${text};
  font: inherit;
}
.bw-swatch-group {
  margin: 0 0 10px;
  padding: 0;
  border: 0;
}
.bw-swatch-legend {
  padding: 0;
  margin-bottom: 6px;
  font-size: 11px;
  font-weight: 600;
  color: ${muted};
}
.bw-swatch-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.bw-swatch {
  width: 26px;
  height: 26px;
  padding: 0;
  border-radius: 6px;
  border: 2px solid rgba(15, 23, 42, 0.75);
  box-shadow: inset 0 0 0 1px rgba(248, 250, 252, 0.25);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  font-weight: 700;
  line-height: 1;
}
.bw-swatch[aria-pressed="true"] {
  border-color: #f8fafc;
  box-shadow: 0 0 0 1px ${accent};
}
.bw-editor-error {
  margin: 8px 0 0;
  padding: 7px 8px;
  border-radius: 6px;
  border: 1px solid ${danger};
  background: rgba(239, 68, 68, 0.16);
  color: #fecaca;
  font-size: 11px;
  line-height: 1.35;
}
.bw-editor-status {
  margin: 8px 0 0;
  font-size: 11px;
  color: ${success};
}
.bw-editor-actions {
  display: flex;
  justify-content: flex-end;
  margin-top: 12px;
}
.bw-editor-save {
  padding: 7px 14px;
  border-radius: 6px;
  border: 1px solid ${accent};
  background: ${accent};
  color: #0f172a;
  font: inherit;
  font-weight: 700;
  cursor: pointer;
}
.bw-editor-save:disabled {
  opacity: 0.6;
  cursor: default;
}
`;
}

function ensureEditorStyles(doc: Document): void {
  if (doc.head === null || doc.getElementById(STYLE_ELEMENT_ID) !== null) {
    return;
  }
  const style = doc.createElement("style");
  style.id = STYLE_ELEMENT_ID;
  style.textContent = buildEditorStyles();
  doc.head.appendChild(style);
}

interface SwatchControlGroup<K extends "hair" | "skin" | "clothing"> {
  readonly spec: SwatchFieldSpec<K>;
  readonly legend: HTMLElement;
  readonly buttons: ReadonlyMap<AvatarAppearance[K], HTMLButtonElement>;
}

/**
 * Mounts the floating in-world avatar editor panel into `host`.
 * Displays only the selected bot's name and appearance fields — never peers or content.
 */
export function createAvatarEditorPanel(
  host: HTMLElement,
  options: AvatarEditorPanelOptions,
): AvatarEditorPanel {
  const doc = host.ownerDocument;
  ensureEditorStyles(doc);
  const controller = createAvatarEditorController(options);

  const panel = doc.createElement("aside");
  panel.className = "bw-avatar-editor";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-labelledby", "bw-avatar-editor-title");
  panel.hidden = true;

  const header = doc.createElement("div");
  header.className = "bw-editor-header";

  const titleWrap = doc.createElement("div");
  const titleEl = doc.createElement("h2");
  titleEl.id = "bw-avatar-editor-title";
  titleEl.className = "bw-editor-title";
  const subtitleEl = doc.createElement("p");
  subtitleEl.className = "bw-editor-subtitle";
  subtitleEl.textContent = "Avatar appearance";
  titleWrap.appendChild(titleEl);
  titleWrap.appendChild(subtitleEl);

  const closeButton = doc.createElement("button");
  closeButton.type = "button";
  closeButton.className = "bw-editor-close";
  closeButton.setAttribute("aria-label", "Close avatar editor");
  closeButton.textContent = "×";

  header.appendChild(titleWrap);
  header.appendChild(closeButton);
  panel.appendChild(header);

  const previewWrap = doc.createElement("div");
  previewWrap.className = "bw-editor-preview";
  const previewCanvas = doc.createElement("canvas");
  previewCanvas.className = "bw-editor-preview-canvas";
  previewCanvas.width = PREVIEW_WIDTH;
  previewCanvas.height = PREVIEW_HEIGHT;
  previewCanvas.setAttribute("role", "img");
  previewCanvas.setAttribute("aria-label", "Avatar preview");
  previewWrap.appendChild(previewCanvas);
  panel.appendChild(previewWrap);

  const personaSection = doc.createElement("section");
  personaSection.className = "bw-editor-persona";
  personaSection.setAttribute("aria-label", "Persona");
  personaSection.hidden = true;

  const personaHeading = doc.createElement("h3");
  personaHeading.className = "bw-editor-persona-heading";
  personaHeading.textContent = "Persona";
  personaSection.appendChild(personaHeading);

  const personaTitleEl = doc.createElement("p");
  personaTitleEl.className = "bw-editor-persona-title";
  personaTitleEl.setAttribute("data-persona-field", "title");
  personaSection.appendChild(personaTitleEl);

  const personaList = doc.createElement("dl");
  personaList.className = "bw-editor-persona-list";

  const personaBioTerm = doc.createElement("dt");
  personaBioTerm.className = "bw-editor-persona-term";
  personaBioTerm.textContent = "Bio";
  const personaBioEl = doc.createElement("dd");
  personaBioEl.className = "bw-editor-persona-value";
  personaBioEl.setAttribute("data-persona-field", "bio");

  const personaCriteriaTerm = doc.createElement("dt");
  personaCriteriaTerm.className = "bw-editor-persona-term";
  personaCriteriaTerm.textContent = "Criteria";
  const personaCriteriaEl = doc.createElement("dd");
  personaCriteriaEl.className = "bw-editor-persona-value";
  personaCriteriaEl.setAttribute("data-persona-field", "criteria");

  personaList.appendChild(personaBioTerm);
  personaList.appendChild(personaBioEl);
  personaList.appendChild(personaCriteriaTerm);
  personaList.appendChild(personaCriteriaEl);
  personaSection.appendChild(personaList);
  panel.appendChild(personaSection);

  let personasByBotId: ReadonlyMap<string, BotPersona> = new Map();
  let rosterOnlyIds: ReadonlySet<string> = new Set();

  const renderPersonaForBot = (botId: string | null): void => {
    const display = resolvePersonaDisplay(botId, personasByBotId, rosterOnlyIds);
    if (display === null) {
      personaSection.hidden = true;
      personaTitleEl.textContent = "";
      personaBioEl.textContent = "";
      personaCriteriaEl.textContent = "";
      return;
    }
    personaSection.hidden = false;
    personaTitleEl.textContent = display.title;
    personaBioEl.textContent = display.bio;
    personaCriteriaEl.textContent = display.criteria;
  };

  let destroyed = false;
  let previewAppReady = false;
  const previewApp = new Application();

  const renderPreviewCanvas = (): void => {
    if (destroyed || !previewAppReady) {
      return;
    }
    previewApp.render();
  };

  const preview = createAvatarEditorPreview({
    ...(options.spriteCache !== undefined ? { spriteCache: options.spriteCache } : {}),
    onVisualChange: renderPreviewCanvas,
  });

  previewApp
    .init({
      canvas: previewCanvas,
      width: PREVIEW_WIDTH,
      height: PREVIEW_HEIGHT,
      backgroundAlpha: 0,
      antialias: true,
      autoDensity: true,
      resolution: doc.defaultView?.devicePixelRatio ?? 1,
      autoStart: false,
      sharedTicker: false,
    })
    .then(() => {
      if (destroyed) {
        previewApp.destroy({ removeView: false }, { children: false, texture: false });
        return;
      }
      previewAppReady = true;
      previewApp.stage.addChild(preview.root);
      previewApp.render();
    })
    .catch((error: unknown) => {
      if (!destroyed) {
        console.error("Failed to initialize avatar editor preview:", error);
      }
    });

  const form = doc.createElement("form");
  form.className = "bw-editor-form";

  const selectsGrid = doc.createElement("div");
  selectsGrid.className = "bw-editor-selects";

  const selectByField = new Map<"race" | "sex" | "height" | "build", HTMLSelectElement>();

  const addSelectField = <K extends "race" | "sex" | "height" | "build">(
    spec: SelectFieldSpec<K>,
  ): void => {
    const fieldWrap = doc.createElement("div");
    fieldWrap.className = "bw-editor-field";

    const selectId = `bw-avatar-field-${spec.field}`;
    const label = doc.createElement("label");
    label.className = "bw-editor-label";
    label.setAttribute("for", selectId);
    label.textContent = spec.label;

    const select = doc.createElement("select");
    select.id = selectId;
    select.name = spec.field;
    select.className = "bw-editor-select";

    for (const optionValue of spec.options) {
      const option = doc.createElement("option");
      option.value = optionValue;
      option.textContent = formatEnumLabel(optionValue);
      select.appendChild(option);
    }

    select.addEventListener("change", () => {
      const matched = spec.options.find((candidate) => candidate === select.value);
      if (matched !== undefined) {
        controller.setField(spec.field, matched);
      }
    });

    selectByField.set(spec.field, select);
    fieldWrap.appendChild(label);
    fieldWrap.appendChild(select);
    selectsGrid.appendChild(fieldWrap);
  };

  addSelectField(EDITOR_SELECT_FIELDS[0]);
  addSelectField(EDITOR_SELECT_FIELDS[1]);
  addSelectField(EDITOR_SELECT_FIELDS[2]);
  addSelectField(EDITOR_SELECT_FIELDS[3]);
  form.appendChild(selectsGrid);

  const createSwatchGroup = <K extends "hair" | "skin" | "clothing">(
    spec: SwatchFieldSpec<K>,
  ): SwatchControlGroup<K> => {
    const fieldset = doc.createElement("fieldset");
    fieldset.className = "bw-swatch-group";

    const legend = doc.createElement("legend");
    legend.className = "bw-swatch-legend";
    legend.textContent = spec.label;
    fieldset.appendChild(legend);

    const row = doc.createElement("div");
    row.className = "bw-swatch-row";
    const buttons = new Map<AvatarAppearance[K], HTMLButtonElement>();

    for (const value of spec.options) {
      const color = spec.palette[value];
      const button = doc.createElement("button");
      button.type = "button";
      button.className = "bw-swatch";
      button.setAttribute("data-field", spec.field);
      button.setAttribute("data-value", value);
      button.setAttribute("aria-pressed", "false");
      button.setAttribute("aria-label", `${spec.label}: ${formatEnumLabel(value)}`);
      button.title = formatEnumLabel(value);
      button.style.backgroundColor = toCssHex(color);
      button.style.color = contrastTextForHex(color);

      button.addEventListener("click", () => {
        controller.setField(spec.field, value);
      });

      buttons.set(value, button);
      row.appendChild(button);
    }

    fieldset.appendChild(row);
    form.appendChild(fieldset);
    return { spec, legend, buttons };
  };

  const swatchGroups: readonly [
    SwatchControlGroup<"hair">,
    SwatchControlGroup<"skin">,
    SwatchControlGroup<"clothing">,
  ] = [
    createSwatchGroup(EDITOR_SWATCH_FIELDS[0]),
    createSwatchGroup(EDITOR_SWATCH_FIELDS[1]),
    createSwatchGroup(EDITOR_SWATCH_FIELDS[2]),
  ];

  const errorEl = doc.createElement("p");
  errorEl.className = "bw-editor-error";
  errorEl.setAttribute("role", "alert");
  errorEl.hidden = true;
  form.appendChild(errorEl);

  const statusEl = doc.createElement("p");
  statusEl.className = "bw-editor-status";
  statusEl.setAttribute("aria-live", "polite");
  statusEl.hidden = true;
  form.appendChild(statusEl);

  const actions = doc.createElement("div");
  actions.className = "bw-editor-actions";

  const saveButton = doc.createElement("button");
  saveButton.type = "submit";
  saveButton.className = "bw-editor-save";
  saveButton.textContent = "Save";
  actions.appendChild(saveButton);
  form.appendChild(actions);

  panel.appendChild(form);
  host.appendChild(panel);

  const renderState = (state: AvatarEditorState): void => {
    const wasHidden = panel.hidden;
    panel.hidden = !state.open;
    titleEl.textContent = state.botName;
    renderPersonaForBot(state.open ? state.botId : null);

    if (state.open && state.draft !== null) {
      preview.update(state.draft);
      previewCanvas.setAttribute("aria-label", formatPreviewLabel(state.botName, state.draft));
      const raceSelect = selectByField.get("race");
      const sexSelect = selectByField.get("sex");
      const heightSelect = selectByField.get("height");
      const buildSelect = selectByField.get("build");
      if (raceSelect !== undefined) raceSelect.value = state.draft.race;
      if (sexSelect !== undefined) sexSelect.value = state.draft.sex;
      if (heightSelect !== undefined) heightSelect.value = state.draft.height;
      if (buildSelect !== undefined) buildSelect.value = state.draft.build;

      for (const group of swatchGroups) {
        const selectedValue = state.draft[group.spec.field];
        group.legend.textContent = `${group.spec.label}: ${formatEnumLabel(selectedValue)}`;
        for (const [value, button] of group.buttons) {
          const selected = value === selectedValue;
          button.setAttribute("aria-pressed", selected ? "true" : "false");
          button.textContent = selected ? "✓" : "";
        }
      }
    } else {
      preview.update(null);
      previewCanvas.setAttribute("aria-label", "Avatar preview");
    }

    if (state.error !== null && state.error.length > 0) {
      errorEl.textContent = state.error;
      errorEl.hidden = false;
    } else {
      errorEl.textContent = "";
      errorEl.hidden = true;
    }

    if (state.status !== null && state.status.length > 0) {
      statusEl.textContent = state.status;
      statusEl.hidden = false;
    } else {
      statusEl.textContent = "";
      statusEl.hidden = true;
    }

    saveButton.disabled = state.saving || !state.open;
    saveButton.textContent = state.saving ? "Saving…" : "Save";

    if (wasHidden && state.open) {
      const firstSelect = selectByField.get("race");
      if (firstSelect !== undefined) {
        firstSelect.focus();
      }
    }
  };

  const unsubscribe = controller.subscribe(renderState);

  const onCloseClick = (): void => {
    controller.close();
  };

  const onFormSubmit = (event: Event): void => {
    event.preventDefault();
    controller.save();
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (controller.handleKeyDown(event.key)) {
      event.preventDefault();
    }
  };

  closeButton.addEventListener("click", onCloseClick);
  form.addEventListener("submit", onFormSubmit);
  doc.addEventListener("keydown", onKeyDown);

  const destroy = (): void => {
    if (destroyed) {
      return;
    }
    destroyed = true;
    unsubscribe();
    closeButton.removeEventListener("click", onCloseClick);
    form.removeEventListener("submit", onFormSubmit);
    doc.removeEventListener("keydown", onKeyDown);
    if (previewAppReady) {
      previewApp.stage.removeChild(preview.root);
      previewApp.destroy({ removeView: false }, { children: false, texture: false });
      previewAppReady = false;
    }
    preview.destroy();
    if (panel.parentNode === host) {
      host.removeChild(panel);
    }
  };

  const syncPersonas = (
    nextPersonas: ReadonlyMap<string, BotPersona>,
    nextRosterOnlyIds?: ReadonlySet<string>,
  ): void => {
    if (destroyed) {
      return;
    }
    personasByBotId = nextPersonas;
    if (nextRosterOnlyIds !== undefined) {
      rosterOnlyIds = nextRosterOnlyIds;
    }
    const state = controller.getState();
    renderPersonaForBot(state.open ? state.botId : null);
  };

  return {
    open: controller.open,
    close: controller.close,
    syncBotName: controller.syncBotName,
    syncPersonas,
    getBotId: () => controller.getState().botId,
    destroy,
  };
}
