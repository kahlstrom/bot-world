import { tileKey, type TileCoord } from "./grid.ts";
import { ROOM_CATALOG, type FootprintSize, type TileRect } from "./rooms.ts";
import {
  LABEL_TEXT_COLOR,
  LEGEND_BG_COLOR,
  LEGEND_BORDER_COLOR,
  STATE_COLORS,
  WORLD_BACKGROUND,
  ZONE_LABEL_COLOR,
} from "./theme.ts";
import {
  EXPAND_DIRECTIONS,
  MAX_EXPAND_AMOUNT,
  MIN_EXPAND_AMOUNT,
  assignHomeBot,
  expandTown,
  formatTownValidationError,
  isExpandDirection,
  isValidExpandAmount,
  placeOutdoorDecor,
  placeRoom,
  removeOutdoorDecor,
  removeRoom,
  resetTownSpec,
  setPathTile,
  validateEditedTownSpec,
  type ExpandDirection,
  type PlaceableRoomTypeId,
} from "./townEdits.ts";
import {
  DEFAULT_TOWN_SPEC,
  OUTDOOR_DECOR_KINDS,
  TownSpecValidationError,
  isTileInRect,
  roomRect,
  type OutdoorDecorItem,
  type OutdoorDecorKind,
  type PlacedHomeRoom,
  type PlacedRoom,
  type TownSpec,
} from "./townSpec.ts";

const STYLE_ELEMENT_ID = "bot-world-map-editor-styles";
const MAX_ERROR_LENGTH = 240;

/** One room entry shown in the map editor palette. */
interface RoomPaletteEntry {
  readonly type: PlaceableRoomTypeId;
  readonly label: string;
  readonly footprint: FootprintSize;
}

/** One outdoor decor entry shown in the map editor palette. */
interface DecorPaletteEntry {
  readonly kind: OutdoorDecorKind;
  readonly label: string;
  readonly footprint: FootprintSize;
}

/** Minimal bot identity passed to the map editor for home assignment (never peers or content). */
export interface HomeAssignableBot {
  readonly id: string;
  readonly name: string;
}

const DECOR_LABEL_BY_KIND: ReadonlyMap<OutdoorDecorKind, string> = new Map(
  OUTDOOR_DECOR_KINDS.map((entry) => [entry.kind, entry.label]),
);

function decorLabel(kind: OutdoorDecorKind): string {
  return DECOR_LABEL_BY_KIND.get(kind) ?? kind;
}

const ONE_BY_ONE_FOOTPRINT: FootprintSize = { width: 1, height: 1 };

/** Placeable room types derived directly from `ROOM_CATALOG` (including Home). */
export const EDITOR_ROOM_PALETTE: readonly RoomPaletteEntry[] = Object.values(ROOM_CATALOG).map(
  (def) => ({
    type: def.type,
    label: def.defaultLabel,
    footprint: def.footprint,
  }),
);

/** Placeable outdoor decor items derived directly from `OUTDOOR_DECOR_KINDS`. */
export const EDITOR_DECOR_PALETTE: readonly DecorPaletteEntry[] = OUTDOOR_DECOR_KINDS.map(
  (entry) => ({
    kind: entry.kind,
    label: entry.label,
    footprint: ONE_BY_ONE_FOOTPRINT,
  }),
);

/** Active editing tool selected in the map editor panel. */
type MapEditorTool =
  | { readonly kind: "place-room"; readonly roomType: PlaceableRoomTypeId }
  | { readonly kind: "place-decor"; readonly decorKind: OutdoorDecorKind }
  | { readonly kind: "path" }
  | { readonly kind: "erase" };

/** Ghost footprint preview rendered on the map under the pointer. */
export interface MapEditGhost {
  readonly rect: TileRect;
  readonly valid: boolean;
  readonly reason: string | null;
  readonly actionLabel: string;
}

/** Pure outcome of evaluating an editor tool at a discrete tile. */
interface MapEditEvaluation {
  readonly ghost: MapEditGhost;
  readonly nextSpec: TownSpec | null;
  readonly changed: boolean;
}

/** Observable state of the map editor state machine. */
interface MapEditorState {
  readonly active: boolean;
  readonly tool: MapEditorTool;
  readonly savedSpec: TownSpec | null;
  readonly baseline: TownSpec | null;
  readonly draft: TownSpec | null;
  readonly dirty: boolean;
  readonly hoverTile: TileCoord | null;
  readonly ghost: MapEditGhost | null;
  readonly confirmingReset: boolean;
  readonly saving: boolean;
  readonly error: string | null;
}

/** Options configuring `createMapEditorController`. */
interface MapEditorControllerOptions {
  readonly saveSpec?: (spec: TownSpec) => Promise<TownSpec>;
  readonly resetSpec?: () => Promise<TownSpec>;
  readonly onPreviewSpec?: (spec: TownSpec | null) => void;
  readonly onGhostChange?: (ghost: MapEditGhost | null) => void;
  readonly onActiveChange?: (active: boolean) => void;
  readonly onSaved?: (spec: TownSpec, meta?: { readonly reset: boolean }) => void;
}

/** Controller interface for the map editor state machine. */
interface MapEditorController {
  readonly getState: () => MapEditorState;
  readonly subscribe: (listener: (state: MapEditorState) => void) => () => void;
  readonly enter: (savedSpec: TownSpec | null) => void;
  readonly cancel: () => void;
  readonly setTool: (tool: MapEditorTool) => void;
  readonly hover: (tile: TileCoord | null) => void;
  readonly shouldDragPaintTile: (tile: TileCoord) => boolean;
  readonly applyAt: (tile: TileCoord, mode?: "click" | "drag") => boolean;
  readonly assignHome: (homeId: string, botId: string | null) => boolean;
  readonly expand: (direction: ExpandDirection, amount: number) => boolean;
  readonly requestReset: () => void;
  readonly cancelReset: () => void;
  readonly confirmReset: () => Promise<boolean>;
  readonly save: () => Promise<boolean>;
  readonly handleKeyDown: (key: string) => boolean;
}

/** Minimal browser DOM event target surface needed by `createMapEditorPanel`. */
interface EditorKeyEvent {
  readonly key: string;
  readonly preventDefault: () => void;
}

/** Minimal browser element surface satisfied structurally by `HTMLElement`. */
export interface MapEditorDomElement<TNode> {
  id: string;
  className: string;
  hidden: boolean | string;
  textContent: string | null;
  readonly parentNode: unknown;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  appendChild(node: NoInfer<TNode>): unknown;
  removeChild(node: NoInfer<TNode>): unknown;
  addEventListener(type: "click", listener: () => void): void;
  removeEventListener(type: "click", listener: () => void): void;
  focus(): void;
}

/** Minimal browser button surface satisfied structurally by `HTMLButtonElement`. */
export interface MapEditorDomButton<TNode> extends MapEditorDomElement<TNode> {
  type: string;
  disabled: boolean;
}

/** Minimal browser input surface satisfied structurally by `HTMLInputElement`. */
export interface MapEditorDomInput<TNode> extends MapEditorDomElement<TNode> {
  type: string;
  value: string;
  min: string;
  max: string;
  step: string;
  disabled: boolean;
  addEventListener(type: "click" | "input" | "change", listener: () => void): void;
  removeEventListener(type: "click" | "input" | "change", listener: () => void): void;
}

/** Minimal browser option surface satisfied structurally by `HTMLOptionElement`. */
export interface MapEditorDomOption<TNode> extends MapEditorDomElement<TNode> {
  value: string;
}

/** Minimal browser select surface satisfied structurally by `HTMLSelectElement`. */
export interface MapEditorDomSelect<TNode> extends MapEditorDomElement<TNode> {
  value: string;
  disabled: boolean;
  addEventListener(type: "click" | "change", listener: () => void): void;
  removeEventListener(type: "click" | "change", listener: () => void): void;
}

/** Minimal browser document surface satisfied structurally by `Document`. */
export interface MapEditorDomDocument<
  TElement extends MapEditorDomElement<TElement>,
  TButton extends TElement & MapEditorDomButton<TElement>,
  TInput extends TElement & MapEditorDomInput<TElement>,
  TSelect extends TElement & MapEditorDomSelect<TElement> = TElement & MapEditorDomSelect<TElement>,
  TOption extends TElement & MapEditorDomOption<TElement> = TElement & MapEditorDomOption<TElement>,
> {
  readonly head: MapEditorDomElement<TElement> | null;
  createElement(tagName: "button"): TButton;
  createElement(tagName: "input"): TInput;
  createElement(tagName: "select"): TSelect;
  createElement(tagName: "option"): TOption;
  createElement(tagName: string): TElement;
  getElementById(id: string): TElement | null;
  addEventListener(type: "keydown", listener: (event: EditorKeyEvent) => void): void;
  removeEventListener(type: "keydown", listener: (event: EditorKeyEvent) => void): void;
}

/** Minimal host element surface satisfied structurally by `document.body` (`HTMLElement`). */
export interface MapEditorHostElement<
  TElement extends MapEditorDomElement<TElement>,
  TButton extends TElement & MapEditorDomButton<TElement>,
  TInput extends TElement & MapEditorDomInput<TElement>,
  TSelect extends TElement & MapEditorDomSelect<TElement> = TElement & MapEditorDomSelect<TElement>,
  TOption extends TElement & MapEditorDomOption<TElement> = TElement & MapEditorDomOption<TElement>,
> extends MapEditorDomElement<TElement> {
  readonly ownerDocument: MapEditorDomDocument<TElement, TButton, TInput, TSelect, TOption>;
}

/** Options for mounting the floating map editor DOM toolbar and panel. */
interface MapEditorPanelOptions extends MapEditorControllerOptions {
  readonly getSavedSpec: () => TownSpec | null;
  readonly getRosterBots?: () => readonly HomeAssignableBot[];
}

/** Mounted map editor DOM toolbar and panel handle. */
interface MapEditorPanel {
  readonly controller: MapEditorController;
  readonly isActive: () => boolean;
  readonly syncRoster: (bots: readonly HomeAssignableBot[]) => void;
  readonly destroy: () => void;
}

const DEFAULT_TOOL: MapEditorTool = { kind: "place-room", roomType: "cafe" };
const DEFAULT_EXPAND_DIRECTION: ExpandDirection = "S";
const DEFAULT_EXPAND_AMOUNT = 10;

const EXPAND_DIRECTION_LABELS: Readonly<
  Record<ExpandDirection, { readonly text: string; readonly ariaLabel: string }>
> = {
  N: { text: "N", ariaLabel: "Expand north" },
  E: { text: "E", ariaLabel: "Expand east" },
  S: { text: "S", ariaLabel: "Expand south" },
  W: { text: "W", ariaLabel: "Expand west" },
  all: { text: "All", ariaLabel: "Expand all four sides" },
};

function parseExpandAmountInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return isValidExpandAmount(parsed) ? parsed : null;
}

function toCssHex(color: number): string {
  return `#${color.toString(16).padStart(6, "0")}`;
}

function formatErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error) {
    const trimmed = error.message.trim();
    if (trimmed.length > 0) {
      return trimmed.length <= MAX_ERROR_LENGTH
        ? trimmed
        : `${trimmed.slice(0, MAX_ERROR_LENGTH - 1)}…`;
    }
  }
  return fallback;
}

function formatFootprint(footprint: FootprintSize): string {
  return `${footprint.width}×${footprint.height}`;
}

function decorRect(decor: OutdoorDecorItem): TileRect {
  return {
    x: decor.origin.x,
    y: decor.origin.y,
    width: decor.footprint.width,
    height: decor.footprint.height,
  };
}

function findOutdoorDecorAtTile(spec: TownSpec, tile: TileCoord): OutdoorDecorItem | undefined {
  return spec.outdoorDecor.find((decor) => isTileInRect(tile, decorRect(decor)));
}

function findRoomAtTile(spec: TownSpec, tile: TileCoord): PlacedRoom | undefined {
  return spec.rooms.find((room) => isTileInRect(tile, roomRect(room)));
}

function hasPathTile(spec: TownSpec, tile: TileCoord): boolean {
  const targetKey = tileKey(tile);
  return spec.pathTiles.some((existing) => tileKey(existing) === targetKey);
}

function tilesEqual(a: TileCoord | null, b: TileCoord | null): boolean {
  if (a === b) {
    return true;
  }
  if (a === null || b === null) {
    return false;
  }
  return a.x === b.x && a.y === b.y;
}

function toolsEqual(a: MapEditorTool, b: MapEditorTool): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === "place-room" && b.kind === "place-room") {
    return a.roomType === b.roomType;
  }
  if (a.kind === "place-decor" && b.kind === "place-decor") {
    return a.decorKind === b.decorKind;
  }
  return true;
}

function ghostsEqual(a: MapEditGhost | null, b: MapEditGhost | null): boolean {
  if (a === b) {
    return true;
  }
  if (a === null || b === null) {
    return false;
  }
  return (
    a.valid === b.valid &&
    a.reason === b.reason &&
    a.actionLabel === b.actionLabel &&
    a.rect.x === b.rect.x &&
    a.rect.y === b.rect.y &&
    a.rect.width === b.rect.width &&
    a.rect.height === b.rect.height
  );
}

function validateCandidateSpec(
  candidate: TownSpec,
  baseline: TownSpec,
  fallbackError: string,
): { readonly ok: true; readonly spec: TownSpec } | { readonly ok: false; readonly reason: string } {
  try {
    const validated = validateEditedTownSpec(candidate, { previous: baseline });
    return { ok: true, spec: validated };
  } catch (error) {
    return { ok: false, reason: formatTownValidationError(error, fallbackError) };
  }
}

function invalidEvaluation(
  rect: TileRect,
  actionLabel: string,
  reason: string,
): MapEditEvaluation {
  return {
    ghost: { rect, valid: false, reason, actionLabel },
    nextSpec: null,
    changed: false,
  };
}

function evaluateSpecEdit(
  rect: TileRect,
  actionLabel: string,
  fallbackError: string,
  baseline: TownSpec,
  buildCandidate: () => TownSpec,
  changed = true,
): MapEditEvaluation {
  let candidate: TownSpec;
  try {
    candidate = buildCandidate();
  } catch (error) {
    return invalidEvaluation(rect, actionLabel, formatTownValidationError(error, fallbackError));
  }
  const checked = validateCandidateSpec(candidate, baseline, fallbackError);
  if (!checked.ok) {
    return invalidEvaluation(rect, actionLabel, checked.reason);
  }
  return {
    ghost: { rect, valid: true, reason: null, actionLabel },
    nextSpec: checked.spec,
    changed,
  };
}

/**
 * Purely evaluates applying `tool` at discrete `tile` against the current `draft`
 * and saved `baseline`, returning the live ghost preview (footprint + valid/invalid + reason)
 * and the validated next `TownSpec` when valid.
 */
export function evaluateMapEditAtTile(
  draft: TownSpec,
  baseline: TownSpec,
  tool: MapEditorTool,
  tile: TileCoord,
): MapEditEvaluation {
  switch (tool.kind) {
    case "place-room": {
      const def = ROOM_CATALOG[tool.roomType];
      const rect: TileRect = {
        x: tile.x,
        y: tile.y,
        width: def.footprint.width,
        height: def.footprint.height,
      };
      const actionLabel = `Place ${def.defaultLabel} (${formatFootprint(def.footprint)})`;
      return evaluateSpecEdit(
        rect,
        actionLabel,
        "Cannot place room here",
        baseline,
        () => placeRoom(draft, tool.roomType, tile.x, tile.y),
      );
    }

    case "place-decor": {
      const rect: TileRect = { x: tile.x, y: tile.y, width: 1, height: 1 };
      const label = decorLabel(tool.decorKind);
      const actionLabel = `Place ${label} (${formatFootprint(ONE_BY_ONE_FOOTPRINT)})`;
      return evaluateSpecEdit(
        rect,
        actionLabel,
        `Cannot place ${label.toLowerCase()} here`,
        baseline,
        () => placeOutdoorDecor(draft, tool.decorKind, tile.x, tile.y),
      );
    }

    case "path": {
      const rect: TileRect = { x: tile.x, y: tile.y, width: 1, height: 1 };
      const coveringRoom = findRoomAtTile(draft, tile);
      if (coveringRoom !== undefined && coveringRoom.type !== "home") {
        const roomName = coveringRoom.label ?? ROOM_CATALOG[coveringRoom.type].defaultLabel;
        return invalidEvaluation(rect, "Paint path", `Cannot paint a path inside "${roomName}"`);
      }
      const alreadyPath = hasPathTile(draft, tile);
      return evaluateSpecEdit(
        rect,
        alreadyPath ? "Path already here" : "Paint path",
        "Cannot paint path here",
        baseline,
        () => setPathTile(draft, tile, true),
        !alreadyPath,
      );
    }

    case "erase": {
      const coveringDecor = findOutdoorDecorAtTile(draft, tile);
      if (coveringDecor !== undefined) {
        const decorName = decorLabel(coveringDecor.kind);
        return evaluateSpecEdit(
          decorRect(coveringDecor),
          `Remove ${decorName}`,
          "Cannot remove decor",
          baseline,
          () => removeOutdoorDecor(draft, coveringDecor.id),
        );
      }

      const coveringRoom = findRoomAtTile(draft, tile);
      if (coveringRoom !== undefined) {
        const roomName = coveringRoom.label ?? ROOM_CATALOG[coveringRoom.type].defaultLabel;
        return evaluateSpecEdit(
          roomRect(coveringRoom),
          `Remove ${roomName}`,
          "Cannot remove room",
          baseline,
          () => removeRoom(draft, coveringRoom.id),
        );
      }

      const rect: TileRect = { x: tile.x, y: tile.y, width: 1, height: 1 };
      if (!hasPathTile(draft, tile)) {
        return invalidEvaluation(rect, "Erase", "No decor, room, or path tile to erase");
      }

      return evaluateSpecEdit(
        rect,
        "Erase path",
        "Cannot erase path tile",
        baseline,
        () => setPathTile(draft, tile, false),
      );
    }

    default: {
      const unreachable: never = tool;
      throw new Error(`Unhandled map editor tool: ${String(unreachable)}`);
    }
  }
}

/**
 * Pure state machine controller for Bot World's map editor.
 * Manages tool selection, draft spec updates, live validity evaluation,
 * map expansion, Save, Cancel, and confirmed Reset.
 */
export function createMapEditorController(
  options: MapEditorControllerOptions = {},
): MapEditorController {
  let state: MapEditorState = {
    active: false,
    tool: DEFAULT_TOOL,
    savedSpec: null,
    baseline: null,
    draft: null,
    dirty: false,
    hoverTile: null,
    ghost: null,
    confirmingReset: false,
    saving: false,
    error: null,
  };
  let requestToken = 0;
  const listeners = new Set<(next: MapEditorState) => void>();

  const emit = (next: MapEditorState): void => {
    const prevActive = state.active;
    const prevGhost = state.ghost;
    state = next;
    if (prevActive !== next.active) {
      options.onActiveChange?.(next.active);
    }
    if (!ghostsEqual(prevGhost, next.ghost)) {
      options.onGhostChange?.(next.ghost);
    }
    for (const listener of listeners) {
      listener(state);
    }
  };

  const evaluateHoverGhost = (
    draft: TownSpec | null,
    baseline: TownSpec | null,
    tool: MapEditorTool,
    hoverTile: TileCoord | null,
  ): MapEditGhost | null => {
    if (draft === null || baseline === null || hoverTile === null) {
      return null;
    }
    return evaluateMapEditAtTile(draft, baseline, tool, hoverTile).ghost;
  };

  const enter = (savedSpec: TownSpec | null): void => {
    const baseline = savedSpec !== null ? savedSpec : DEFAULT_TOWN_SPEC();
    requestToken += 1;
    emit({
      active: true,
      tool: state.tool,
      savedSpec,
      baseline,
      draft: baseline,
      dirty: false,
      hoverTile: null,
      ghost: null,
      confirmingReset: false,
      saving: false,
      error: null,
    });
  };

  const leaveToIdle = (): void => {
    requestToken += 1;
    emit({
      ...state,
      active: false,
      baseline: null,
      draft: null,
      dirty: false,
      hoverTile: null,
      ghost: null,
      confirmingReset: false,
      saving: false,
      error: null,
    });
  };

  const cancel = (): void => {
    if (!state.active || state.saving) {
      return;
    }
    const specToRestore = state.savedSpec;
    leaveToIdle();
    options.onPreviewSpec?.(specToRestore);
  };

  const setTool = (tool: MapEditorTool): void => {
    if (toolsEqual(state.tool, tool) && !state.confirmingReset && state.error === null) {
      return;
    }
    const ghost = state.active
      ? evaluateHoverGhost(state.draft, state.baseline, tool, state.hoverTile)
      : null;
    emit({
      ...state,
      tool,
      ghost,
      confirmingReset: false,
      error: null,
    });
  };

  const hover = (tile: TileCoord | null): void => {
    if (!state.active) {
      return;
    }
    if (tilesEqual(state.hoverTile, tile)) {
      return;
    }
    const ghost = evaluateHoverGhost(state.draft, state.baseline, state.tool, tile);
    emit({
      ...state,
      hoverTile: tile === null ? null : { x: tile.x, y: tile.y },
      ghost,
    });
  };

  const shouldDragPaintTile = (tile: TileCoord): boolean => {
    if (!state.active || state.saving || state.draft === null) {
      return false;
    }
    if (state.tool.kind === "path") {
      return true;
    }
    if (state.tool.kind === "erase") {
      return (
        findOutdoorDecorAtTile(state.draft, tile) === undefined &&
        findRoomAtTile(state.draft, tile) === undefined
      );
    }
    return false;
  };

  const applyAt = (tile: TileCoord, mode: "click" | "drag" = "click"): boolean => {
    if (!state.active || state.saving || state.draft === null || state.baseline === null) {
      return false;
    }
    if (mode === "drag") {
      if (state.tool.kind === "place-room" || state.tool.kind === "place-decor") {
        return false;
      }
      if (
        state.tool.kind === "erase" &&
        (findOutdoorDecorAtTile(state.draft, tile) !== undefined ||
          findRoomAtTile(state.draft, tile) !== undefined)
      ) {
        return false;
      }
    }

    const evaluation = evaluateMapEditAtTile(state.draft, state.baseline, state.tool, tile);
    if (!evaluation.ghost.valid || !evaluation.changed || evaluation.nextSpec === null) {
      emit({
        ...state,
        hoverTile: { x: tile.x, y: tile.y },
        ghost: evaluation.ghost,
      });
      return false;
    }

    const nextDraft = evaluation.nextSpec;
    const nextHover = { x: tile.x, y: tile.y };
    const nextGhost = evaluateHoverGhost(nextDraft, state.baseline, state.tool, nextHover);
    emit({
      ...state,
      draft: nextDraft,
      dirty: true,
      hoverTile: nextHover,
      ghost: nextGhost,
      confirmingReset: false,
      error: null,
    });
    options.onPreviewSpec?.(nextDraft);
    return true;
  };

  const failMutation = (error: string): false => {
    emit({
      ...state,
      confirmingReset: false,
      error,
    });
    return false;
  };

  const applyDraftMutation = (
    buildCandidate: (draft: TownSpec) => TownSpec,
    fallbackError: string,
  ): boolean => {
    if (!state.active || state.saving || state.draft === null || state.baseline === null) {
      return false;
    }
    let candidate: TownSpec;
    try {
      candidate = buildCandidate(state.draft);
    } catch (error) {
      return failMutation(formatTownValidationError(error, fallbackError));
    }
    const checked = validateCandidateSpec(candidate, state.baseline, fallbackError);
    if (!checked.ok) {
      return failMutation(checked.reason);
    }
    const nextDraft = checked.spec;
    const nextGhost = evaluateHoverGhost(nextDraft, state.baseline, state.tool, state.hoverTile);
    emit({
      ...state,
      draft: nextDraft,
      dirty: true,
      ghost: nextGhost,
      confirmingReset: false,
      error: null,
    });
    options.onPreviewSpec?.(nextDraft);
    return true;
  };

  const assignHome = (homeId: string, botId: string | null): boolean => {
    if (!state.active || state.saving || state.draft === null || state.baseline === null) {
      return false;
    }
    const existingHome = state.draft.rooms.find(
      (room): room is PlacedHomeRoom => room.type === "home" && room.id === homeId,
    );
    if (existingHome !== undefined && existingHome.assignedBotId === (botId ?? undefined)) {
      if (state.error !== null || state.confirmingReset) {
        emit({
          ...state,
          confirmingReset: false,
          error: null,
        });
      }
      return true;
    }
    return applyDraftMutation(
      (draft) => assignHomeBot(draft, homeId, botId),
      "Can't assign that home",
    );
  };

  const expand = (direction: ExpandDirection, amount: number): boolean => {
    if (!state.active || state.saving || state.draft === null || state.baseline === null) {
      return false;
    }
    if (!isExpandDirection(direction)) {
      return failMutation("Choose a valid expand direction");
    }
    if (!isValidExpandAmount(amount)) {
      return failMutation(
        `Expand amount must be a whole number from ${MIN_EXPAND_AMOUNT} to ${MAX_EXPAND_AMOUNT}`,
      );
    }
    return applyDraftMutation(
      (draft) => expandTown(draft, direction, amount),
      "Can't expand the map",
    );
  };

  const requestReset = (): void => {
    if (!state.active || state.saving || state.confirmingReset) {
      return;
    }
    emit({
      ...state,
      confirmingReset: true,
      error: null,
    });
  };

  const cancelReset = (): void => {
    if (!state.active || !state.confirmingReset) {
      return;
    }
    emit({
      ...state,
      confirmingReset: false,
    });
  };

  const persistAction = async (
    runPersist: () => Promise<TownSpec>,
    fallbackError: string,
    isReset: boolean,
  ): Promise<boolean> => {
    if (!state.active || state.saving) {
      return false;
    }

    const token = ++requestToken;
    emit({
      ...state,
      saving: true,
      confirmingReset: false,
      error: null,
    });

    let saved: TownSpec;
    try {
      saved = await runPersist();
    } catch (error) {
      if (token !== requestToken || !state.active) {
        return false;
      }
      emit({
        ...state,
        saving: false,
        confirmingReset: false,
        error:
          error instanceof TownSpecValidationError
            ? formatTownValidationError(error, fallbackError)
            : formatErrorMessage(error, fallbackError),
      });
      return false;
    }

    if (token !== requestToken || !state.active) {
      return false;
    }
    state = { ...state, savedSpec: saved };
    leaveToIdle();
    options.onSaved?.(saved, { reset: isReset });
    return true;
  };

  const save = async (): Promise<boolean> => {
    if (!state.active || state.saving || state.draft === null) {
      return false;
    }
    const { saveSpec } = options;
    if (saveSpec === undefined) {
      emit({
        ...state,
        confirmingReset: false,
        error: "Save is not configured",
      });
      return false;
    }
    const draftToSave = state.draft;
    return await persistAction(() => saveSpec(draftToSave), "Unable to save town", false);
  };

  const confirmReset = async (): Promise<boolean> => {
    if (!state.active || state.saving || !state.confirmingReset || state.draft === null) {
      return false;
    }
    const { resetSpec } = options;
    if (resetSpec === undefined) {
      emit({
        ...state,
        confirmingReset: false,
        error: "Reset is not configured",
      });
      return false;
    }
    return await persistAction(() => resetSpec(), "Unable to reset town", true);
  };

  const handleKeyDown = (key: string): boolean => {
    if (key === "Escape" && state.active && !state.saving) {
      cancel();
      return true;
    }
    return false;
  };

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    enter,
    cancel,
    setTool,
    hover,
    shouldDragPaintTile,
    applyAt,
    assignHome,
    expand,
    requestReset,
    cancelReset,
    confirmReset,
    save,
    handleKeyDown,
  };
}

function buildMapEditorStyles(): string {
  const bg = toCssHex(LEGEND_BG_COLOR);
  const worldBg = toCssHex(WORLD_BACKGROUND);
  const border = toCssHex(LEGEND_BORDER_COLOR);
  const text = toCssHex(LABEL_TEXT_COLOR);
  const muted = toCssHex(ZONE_LABEL_COLOR);
  const accent = toCssHex(STATE_COLORS.working);
  const valid = toCssHex(STATE_COLORS.idle);
  const danger = toCssHex(STATE_COLORS["feed-stale"]);
  const warning = toCssHex(STATE_COLORS.waiting);

  return `
.bw-map-toolbar {
  position: fixed;
  top: 16px;
  left: 292px;
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: system-ui, -apple-system, sans-serif;
}
.bw-map-toggle {
  padding: 7px 12px;
  border-radius: 8px;
  border: 1px solid ${border};
  background: rgba(15, 23, 42, 0.92);
  color: ${text};
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
}
.bw-map-toggle:hover {
  border-color: ${muted};
}
.bw-map-toggle[aria-pressed="true"] {
  border-color: ${accent};
  background: rgba(56, 189, 248, 0.2);
  color: #e0f2fe;
}
.bw-map-editor {
  position: fixed;
  top: 16px;
  right: 16px;
  z-index: 20;
  width: 280px;
  max-height: calc(100vh - 32px);
  overflow-y: auto;
  box-sizing: border-box;
  padding: 12px 14px;
  border-radius: 8px;
  background: rgba(15, 23, 42, 0.94);
  border: 1px solid ${border};
  color: ${text};
  font-family: system-ui, -apple-system, sans-serif;
  font-size: 12px;
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
}
.bw-map-editor[hidden] {
  display: none;
}
.bw-map-editor-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}
.bw-map-editor-title {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 1.25;
  color: ${text};
}
.bw-map-editor-meta {
  margin: 2px 0 0;
  font-size: 11px;
  color: ${muted};
}
.bw-map-editor-close {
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
.bw-map-editor-close:hover {
  border-color: ${muted};
}
.bw-map-section {
  margin: 0 0 10px;
  padding: 0;
  border: 0;
}
.bw-map-section-legend {
  padding: 0;
  margin-bottom: 6px;
  font-size: 11px;
  font-weight: 600;
  color: ${muted};
}
.bw-map-tool-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
.bw-map-palette {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 5px;
}
.bw-map-tool-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  width: 100%;
  box-sizing: border-box;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid ${border};
  background: ${worldBg};
  color: ${text};
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}
.bw-map-tool-btn:hover {
  border-color: ${muted};
}
.bw-map-tool-btn[aria-pressed="true"] {
  border-color: ${accent};
  background: rgba(56, 189, 248, 0.18);
  box-shadow: inset 0 0 0 1px ${accent};
}
.bw-map-tool-btn:disabled,
.bw-map-action-btn:disabled,
.bw-map-editor-close:disabled {
  opacity: 0.55;
  cursor: default;
}
.bw-map-footprint {
  flex: 0 0 auto;
  font-size: 10px;
  font-weight: 500;
  color: ${muted};
}
.bw-map-homes-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.bw-map-home-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.bw-map-home-label {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 600;
  color: ${text};
}
.bw-map-home-select {
  flex: 0 0 144px;
  max-width: 144px;
  box-sizing: border-box;
  padding: 4px 6px;
  border-radius: 6px;
  border: 1px solid ${border};
  background: ${worldBg};
  color: ${text};
  font: inherit;
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}
.bw-map-home-select:hover:not(:disabled) {
  border-color: ${muted};
}
.bw-map-home-select:disabled {
  opacity: 0.55;
  cursor: default;
}
.bw-map-homes-empty {
  margin: 0;
  font-size: 11px;
  line-height: 1.35;
  color: ${muted};
}
.bw-map-expand-dirs {
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  gap: 4px;
  margin-bottom: 6px;
}
.bw-map-expand-dir-btn {
  justify-content: center;
  padding: 5px 4px;
  text-align: center;
}
.bw-map-expand-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.bw-map-expand-label {
  flex: 0 0 auto;
  font-size: 11px;
  font-weight: 600;
  color: ${muted};
}
.bw-map-expand-input {
  width: 60px;
  flex: 0 0 auto;
  box-sizing: border-box;
  padding: 5px 6px;
  border-radius: 6px;
  border: 1px solid ${border};
  background: ${worldBg};
  color: ${text};
  font: inherit;
  font-size: 11px;
  font-weight: 600;
}
.bw-map-expand-input[aria-invalid="true"] {
  border-color: ${danger};
}
.bw-map-expand-input:disabled {
  opacity: 0.55;
  cursor: default;
}
.bw-map-expand-btn {
  flex: 1 1 auto;
  justify-content: center;
}
.bw-map-feedback {
  margin: 0 0 8px;
  padding: 7px 8px;
  border-radius: 6px;
  border: 1px solid ${border};
  background: rgba(30, 41, 59, 0.72);
  color: ${muted};
  font-size: 11px;
  line-height: 1.35;
}
.bw-map-feedback[data-state="valid"] {
  border-color: ${valid};
  background: rgba(34, 197, 94, 0.14);
  color: #dcfce7;
}
.bw-map-feedback[data-state="invalid"] {
  border-color: ${danger};
  background: rgba(239, 68, 68, 0.16);
  color: #fecaca;
}
.bw-map-error {
  margin: 0 0 8px;
  padding: 7px 8px;
  border-radius: 6px;
  border: 1px solid ${danger};
  background: rgba(239, 68, 68, 0.18);
  color: #fecaca;
  font-size: 11px;
  line-height: 1.35;
}
.bw-map-error[hidden] {
  display: none;
}
.bw-map-confirm {
  margin: 0 0 10px;
  padding: 8px;
  border-radius: 6px;
  border: 1px solid ${warning};
  background: rgba(245, 158, 11, 0.14);
}
.bw-map-confirm[hidden] {
  display: none;
}
.bw-map-confirm-text {
  margin: 0 0 8px;
  font-size: 11px;
  line-height: 1.35;
  color: #fef3c7;
}
.bw-map-confirm-actions {
  display: flex;
  gap: 6px;
}
.bw-map-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
.bw-map-action-btn {
  padding: 7px 10px;
  border-radius: 6px;
  border: 1px solid ${border};
  background: ${bg};
  color: ${text};
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.bw-map-action-btn:hover:not(:disabled) {
  border-color: ${muted};
}
.bw-map-save {
  border-color: ${accent};
  background: ${accent};
  color: #0f172a;
  font-weight: 700;
}
.bw-map-danger {
  border-color: rgba(239, 68, 68, 0.55);
  color: #fecaca;
}
.bw-map-danger-solid {
  border-color: ${danger};
  background: ${danger};
  color: #0f172a;
  font-weight: 700;
}
.bw-map-reset-row {
  margin-top: 6px;
}
.bw-map-reset-row .bw-map-action-btn {
  width: 100%;
}
.bw-map-toggle:focus-visible,
.bw-map-editor-close:focus-visible,
.bw-map-tool-btn:focus-visible,
.bw-map-home-select:focus-visible,
.bw-map-expand-input:focus-visible,
.bw-map-action-btn:focus-visible {
  outline: 2px solid ${accent};
  outline-offset: 2px;
}
`;
}

function ensureMapEditorStyles<
  TElement extends MapEditorDomElement<TElement>,
  TButton extends TElement & MapEditorDomButton<TElement>,
  TInput extends TElement & MapEditorDomInput<TElement>,
  TSelect extends TElement & MapEditorDomSelect<TElement>,
  TOption extends TElement & MapEditorDomOption<TElement>,
>(doc: MapEditorDomDocument<TElement, TButton, TInput, TSelect, TOption>): void {
  if (doc.head === null || doc.getElementById(STYLE_ELEMENT_ID) !== null) {
    return;
  }
  const style = doc.createElement("style");
  style.id = STYLE_ELEMENT_ID;
  style.textContent = buildMapEditorStyles();
  doc.head.appendChild(style);
}

function formatFeedbackText(state: MapEditorState): {
  readonly kind: "hint" | "valid" | "invalid";
  readonly text: string;
} {
  if (state.ghost !== null && state.hoverTile !== null) {
    const coord = `(${state.hoverTile.x}, ${state.hoverTile.y})`;
    if (state.ghost.valid) {
      return { kind: "valid", text: `✓ ${state.ghost.actionLabel} at ${coord}` };
    }
    return {
      kind: "invalid",
      text: `✕ ${state.ghost.reason ?? "Invalid placement"}`,
    };
  }
  switch (state.tool.kind) {
    case "place-room": {
      const def = ROOM_CATALOG[state.tool.roomType];
      return {
        kind: "hint",
        text: `Click map to place ${def.defaultLabel} (${formatFootprint(def.footprint)}). Drag to pan.`,
      };
    }
    case "place-decor": {
      const label = decorLabel(state.tool.decorKind);
      return {
        kind: "hint",
        text: `Click map to place ${label} (${formatFootprint(ONE_BY_ONE_FOOTPRINT)}). Drag to pan.`,
      };
    }
    case "path":
      return { kind: "hint", text: "Click or drag on the map to paint path tiles." };
    case "erase":
      return {
        kind: "hint",
        text: "Click decor or a room to remove it, or click/drag to erase path tiles.",
      };
    default: {
      const unreachable: never = state.tool;
      throw new Error(`Unhandled tool: ${String(unreachable)}`);
    }
  }
}

function getDraftHomes(draft: TownSpec | null): readonly PlacedHomeRoom[] {
  if (draft === null) {
    return [];
  }
  return draft.rooms.filter((room): room is PlacedHomeRoom => room.type === "home");
}

function formatHomeDisplayName(
  home: PlacedHomeRoom,
  homes: readonly PlacedHomeRoom[],
): string {
  const trimmedLabel = home.label?.trim();
  if (trimmedLabel !== undefined && trimmedLabel.length > 0) {
    const duplicateCount = homes.filter(
      (candidate) => candidate.label?.trim() === trimmedLabel,
    ).length;
    return duplicateCount === 1 ? trimmedLabel : `${trimmedLabel} (${home.x}, ${home.y})`;
  }
  return `Home (${home.x}, ${home.y})`;
}

function computeHomesSectionKey(
  active: boolean,
  homes: readonly PlacedHomeRoom[],
  roster: readonly HomeAssignableBot[],
): string {
  if (!active) {
    return "inactive";
  }
  const homesPart = homes
    .map((home) => `${home.id}\0${home.label ?? ""}\0${home.x},${home.y}\0${home.assignedBotId ?? ""}`)
    .join("\n");
  const rosterPart = roster.map((bot) => `${bot.id}\0${bot.name}`).join("\n");
  return `active\n${homesPart}\n--\n${rosterPart}`;
}

/**
 * Mounts the browser-only map editor toolbar ("Edit map" toggle) and floating edit panel
 * into `host`, styled to match the avatar editor.
 */
export function createMapEditorPanel<
  TElement extends MapEditorDomElement<TElement>,
  TButton extends TElement & MapEditorDomButton<TElement>,
  TInput extends TElement & MapEditorDomInput<TElement>,
  TSelect extends TElement & MapEditorDomSelect<TElement> = TElement & MapEditorDomSelect<TElement>,
  TOption extends TElement & MapEditorDomOption<TElement> = TElement & MapEditorDomOption<TElement>,
>(
  host: MapEditorHostElement<TElement, TButton, TInput, TSelect, TOption>,
  options: MapEditorPanelOptions,
): MapEditorPanel {
  const doc = host.ownerDocument;
  ensureMapEditorStyles(doc);
  const controller = createMapEditorController(options);

  const toolbar = doc.createElement("div");
  toolbar.className = "bw-map-toolbar";
  toolbar.setAttribute("role", "toolbar");
  toolbar.setAttribute("aria-label", "Map controls");

  const toggleButton = doc.createElement("button");
  toggleButton.type = "button";
  toggleButton.className = "bw-map-toggle";
  toggleButton.textContent = "Edit map";
  toggleButton.setAttribute("aria-pressed", "false");
  toggleButton.setAttribute("aria-expanded", "false");
  toggleButton.setAttribute("aria-controls", "bw-map-editor-panel");
  toolbar.appendChild(toggleButton);

  const panel = doc.createElement("aside");
  panel.id = "bw-map-editor-panel";
  panel.className = "bw-map-editor";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-labelledby", "bw-map-editor-title");
  panel.hidden = true;

  const header = doc.createElement("div");
  header.className = "bw-map-editor-header";

  const titleWrap = doc.createElement("div");
  const titleEl = doc.createElement("h2");
  titleEl.id = "bw-map-editor-title";
  titleEl.className = "bw-map-editor-title";
  titleEl.textContent = "Edit map";

  const metaEl = doc.createElement("p");
  metaEl.className = "bw-map-editor-meta";
  metaEl.textContent = "";

  titleWrap.appendChild(titleEl);
  titleWrap.appendChild(metaEl);

  const closeButton = doc.createElement("button");
  closeButton.type = "button";
  closeButton.className = "bw-map-editor-close";
  closeButton.setAttribute("aria-label", "Cancel map editing");
  closeButton.textContent = "×";

  header.appendChild(titleWrap);
  header.appendChild(closeButton);
  panel.appendChild(header);

  const toolsFieldset = doc.createElement("fieldset");
  toolsFieldset.className = "bw-map-section";
  const toolsLegend = doc.createElement("legend");
  toolsLegend.className = "bw-map-section-legend";
  toolsLegend.textContent = "Tools";
  toolsFieldset.appendChild(toolsLegend);

  const toolRow = doc.createElement("div");
  toolRow.className = "bw-map-tool-row";

  const pathButton = doc.createElement("button");
  pathButton.type = "button";
  pathButton.className = "bw-map-tool-btn";
  pathButton.setAttribute("data-tool", "path");
  pathButton.setAttribute("aria-pressed", "false");
  pathButton.textContent = "Path";

  const eraseButton = doc.createElement("button");
  eraseButton.type = "button";
  eraseButton.className = "bw-map-tool-btn";
  eraseButton.setAttribute("data-tool", "erase");
  eraseButton.setAttribute("aria-pressed", "false");
  eraseButton.textContent = "Erase";

  toolRow.appendChild(pathButton);
  toolRow.appendChild(eraseButton);
  toolsFieldset.appendChild(toolRow);
  panel.appendChild(toolsFieldset);

  const paletteFieldset = doc.createElement("fieldset");
  paletteFieldset.className = "bw-map-section";
  const paletteLegend = doc.createElement("legend");
  paletteLegend.className = "bw-map-section-legend";
  paletteLegend.textContent = "Rooms";
  paletteFieldset.appendChild(paletteLegend);

  const paletteGrid = doc.createElement("div");
  paletteGrid.className = "bw-map-palette";

  const paletteClickListeners: {
    readonly button: TButton;
    readonly listener: () => void;
  }[] = [];

  const createPaletteButton = (
    attrName: string,
    attrValue: string,
    label: string,
    footprint: FootprintSize,
    onClick: () => void,
  ): TButton => {
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "bw-map-tool-btn";
    button.setAttribute(attrName, attrValue);
    button.setAttribute("aria-pressed", "false");
    button.setAttribute("aria-label", `${label} (${formatFootprint(footprint)})`);

    const nameSpan = doc.createElement("span");
    nameSpan.textContent = label;
    const sizeSpan = doc.createElement("span");
    sizeSpan.className = "bw-map-footprint";
    sizeSpan.textContent = formatFootprint(footprint);

    button.appendChild(nameSpan);
    button.appendChild(sizeSpan);
    button.addEventListener("click", onClick);
    paletteClickListeners.push({ button, listener: onClick });
    return button;
  };

  const roomButtons = new Map<PlaceableRoomTypeId, TButton>();
  for (const entry of EDITOR_ROOM_PALETTE) {
    const button = createPaletteButton(
      "data-room-type",
      entry.type,
      entry.label,
      entry.footprint,
      () => {
        controller.setTool({ kind: "place-room", roomType: entry.type });
      },
    );
    roomButtons.set(entry.type, button);
    paletteGrid.appendChild(button);
  }

  paletteFieldset.appendChild(paletteGrid);
  panel.appendChild(paletteFieldset);

  const decorFieldset = doc.createElement("fieldset");
  decorFieldset.className = "bw-map-section";
  const decorLegend = doc.createElement("legend");
  decorLegend.className = "bw-map-section-legend";
  decorLegend.textContent = "Outdoor decor";
  decorFieldset.appendChild(decorLegend);

  const decorGrid = doc.createElement("div");
  decorGrid.className = "bw-map-palette";

  const decorButtons = new Map<OutdoorDecorKind, TButton>();
  for (const entry of EDITOR_DECOR_PALETTE) {
    const button = createPaletteButton(
      "data-decor-kind",
      entry.kind,
      entry.label,
      entry.footprint,
      () => {
        controller.setTool({ kind: "place-decor", decorKind: entry.kind });
      },
    );
    decorButtons.set(entry.kind, button);
    decorGrid.appendChild(button);
  }

  decorFieldset.appendChild(decorGrid);
  panel.appendChild(decorFieldset);

  const homesFieldset = doc.createElement("fieldset");
  homesFieldset.className = "bw-map-section";
  const homesLegend = doc.createElement("legend");
  homesLegend.className = "bw-map-section-legend";
  homesLegend.textContent = "Homes";
  homesFieldset.appendChild(homesLegend);

  const homesList = doc.createElement("div");
  homesList.className = "bw-map-homes-list";
  homesFieldset.appendChild(homesList);
  panel.appendChild(homesFieldset);

  let currentRoster: readonly HomeAssignableBot[] = options.getRosterBots?.() ?? [];
  let lastHomesSectionKey = "";
  let mountedHomesEmpty: TElement | null = null;
  const mountedHomeRows: {
    readonly homeId: string;
    readonly row: TElement;
    readonly select: TSelect;
    readonly listener: () => void;
  }[] = [];

  const clearMountedHomes = (): void => {
    for (const entry of mountedHomeRows) {
      entry.select.removeEventListener("change", entry.listener);
      if (entry.row.parentNode === homesList) {
        homesList.removeChild(entry.row);
      }
    }
    mountedHomeRows.length = 0;
    if (mountedHomesEmpty !== null && mountedHomesEmpty.parentNode === homesList) {
      homesList.removeChild(mountedHomesEmpty);
    }
    mountedHomesEmpty = null;
  };

  const syncHomesSection = (state: MapEditorState): void => {
    const homes = getDraftHomes(state.draft);
    const nextKey = computeHomesSectionKey(state.active, homes, currentRoster);
    const disabled = state.saving || !state.active;

    if (nextKey !== lastHomesSectionKey) {
      lastHomesSectionKey = nextKey;
      clearMountedHomes();

      if (state.active) {
        if (homes.length === 0) {
          const emptyEl = doc.createElement("p");
          emptyEl.className = "bw-map-homes-empty";
          emptyEl.textContent = "No homes placed. Pick Home above to add one.";
          homesList.appendChild(emptyEl);
          mountedHomesEmpty = emptyEl;
        } else {
          const sortedBots = [...currentRoster].sort(
            (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
          );
          const rosterIds = new Set(sortedBots.map((bot) => bot.id));
          const displayNameByHomeId = new Map(
            homes.map((home) => [home.id, formatHomeDisplayName(home, homes)]),
          );
          const homeNameByAssignedBotId = new Map<string, string>();
          for (const home of homes) {
            if (home.assignedBotId !== undefined) {
              homeNameByAssignedBotId.set(
                home.assignedBotId,
                displayNameByHomeId.get(home.id) ?? home.id,
              );
            }
          }

          for (const home of homes) {
            const displayName = displayNameByHomeId.get(home.id) ?? home.id;
            const selectId = `bw-map-home-assign-${home.id}`;
            const row = doc.createElement("div");
            row.className = "bw-map-home-row";
            row.setAttribute("data-home-row", home.id);

            const label = doc.createElement("label");
            label.className = "bw-map-home-label";
            label.setAttribute("for", selectId);
            label.textContent = displayName;

            const select = doc.createElement("select");
            select.id = selectId;
            select.className = "bw-map-home-select";
            select.setAttribute("data-home-id", home.id);
            select.setAttribute("aria-label", `Assign bot to ${displayName}`);

            const unassignedOpt = doc.createElement("option");
            unassignedOpt.value = "";
            unassignedOpt.textContent = "Unassigned";
            select.appendChild(unassignedOpt);

            for (const bot of sortedBots) {
              const option = doc.createElement("option");
              option.value = bot.id;
              const otherHomeName =
                home.assignedBotId !== bot.id ? homeNameByAssignedBotId.get(bot.id) : undefined;
              option.textContent =
                otherHomeName !== undefined ? `${bot.name} (${otherHomeName})` : bot.name;
              select.appendChild(option);
            }

            if (home.assignedBotId !== undefined && !rosterIds.has(home.assignedBotId)) {
              const missingOpt = doc.createElement("option");
              missingOpt.value = home.assignedBotId;
              missingOpt.textContent = "Offline / removed bot";
              select.appendChild(missingOpt);
            }

            select.value = home.assignedBotId ?? "";
            select.disabled = disabled;

            const onSelectChange = (): void => {
              const chosen = select.value.trim();
              controller.assignHome(home.id, chosen.length > 0 ? chosen : null);
            };
            select.addEventListener("change", onSelectChange);

            row.appendChild(label);
            row.appendChild(select);
            homesList.appendChild(row);
            mountedHomeRows.push({ homeId: home.id, row, select, listener: onSelectChange });
          }
        }
      }
    } else if (state.active) {
      const assignedByHomeId = new Map(
        homes.map((home) => [home.id, home.assignedBotId ?? ""]),
      );
      for (const entry of mountedHomeRows) {
        const expectedValue = assignedByHomeId.get(entry.homeId) ?? "";
        if (entry.select.value !== expectedValue) {
          entry.select.value = expectedValue;
        }
        entry.select.disabled = disabled;
      }
    }
  };

  const expandFieldset = doc.createElement("fieldset");
  expandFieldset.className = "bw-map-section";
  const expandLegend = doc.createElement("legend");
  expandLegend.className = "bw-map-section-legend";
  expandLegend.textContent = "Expand map";
  expandFieldset.appendChild(expandLegend);

  const expandDirsRow = doc.createElement("div");
  expandDirsRow.className = "bw-map-expand-dirs";
  expandDirsRow.setAttribute("role", "group");
  expandDirsRow.setAttribute("aria-label", "Expand direction");

  let selectedExpandDirection: ExpandDirection = DEFAULT_EXPAND_DIRECTION;
  const expandDirectionButtons = new Map<ExpandDirection, TButton>();
  const expandDirectionListeners: {
    readonly button: TButton;
    readonly listener: () => void;
  }[] = [];

  const syncExpandDirectionButtons = (): void => {
    for (const [direction, button] of expandDirectionButtons) {
      button.setAttribute("aria-pressed", direction === selectedExpandDirection ? "true" : "false");
    }
  };

  for (const direction of EXPAND_DIRECTIONS) {
    const dirMeta = EXPAND_DIRECTION_LABELS[direction];
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "bw-map-tool-btn bw-map-expand-dir-btn";
    button.setAttribute("data-expand-direction", direction);
    button.setAttribute("aria-pressed", direction === selectedExpandDirection ? "true" : "false");
    button.setAttribute("aria-label", dirMeta.ariaLabel);
    button.textContent = dirMeta.text;

    const onDirectionClick = (): void => {
      selectedExpandDirection = direction;
      syncExpandDirectionButtons();
    };
    button.addEventListener("click", onDirectionClick);
    expandDirectionListeners.push({ button, listener: onDirectionClick });
    expandDirectionButtons.set(direction, button);
    expandDirsRow.appendChild(button);
  }
  expandFieldset.appendChild(expandDirsRow);

  const expandRow = doc.createElement("div");
  expandRow.className = "bw-map-expand-row";

  const expandAmountLabel = doc.createElement("label");
  expandAmountLabel.className = "bw-map-expand-label";
  expandAmountLabel.setAttribute("for", "bw-map-expand-amount");
  expandAmountLabel.textContent = "Squares";

  const expandAmountInput = doc.createElement("input");
  expandAmountInput.id = "bw-map-expand-amount";
  expandAmountInput.className = "bw-map-expand-input";
  expandAmountInput.type = "number";
  expandAmountInput.min = String(MIN_EXPAND_AMOUNT);
  expandAmountInput.max = String(MAX_EXPAND_AMOUNT);
  expandAmountInput.step = "1";
  expandAmountInput.value = String(DEFAULT_EXPAND_AMOUNT);
  expandAmountInput.setAttribute("aria-invalid", "false");

  const expandButton = doc.createElement("button");
  expandButton.type = "button";
  expandButton.className = "bw-map-tool-btn bw-map-expand-btn";
  expandButton.setAttribute("data-action", "expand");
  expandButton.textContent = "Expand";

  expandRow.appendChild(expandAmountLabel);
  expandRow.appendChild(expandAmountInput);
  expandRow.appendChild(expandButton);
  expandFieldset.appendChild(expandRow);
  panel.appendChild(expandFieldset);

  const feedbackEl = doc.createElement("p");
  feedbackEl.className = "bw-map-feedback";
  feedbackEl.setAttribute("aria-live", "polite");
  feedbackEl.setAttribute("data-state", "hint");
  panel.appendChild(feedbackEl);

  const errorEl = doc.createElement("p");
  errorEl.className = "bw-map-error";
  errorEl.setAttribute("role", "alert");
  errorEl.hidden = true;
  panel.appendChild(errorEl);

  const confirmBox = doc.createElement("div");
  confirmBox.className = "bw-map-confirm";
  confirmBox.setAttribute("role", "alertdialog");
  confirmBox.setAttribute("aria-label", "Confirm reset to default");
  confirmBox.hidden = true;

  const confirmText = doc.createElement("p");
  confirmText.className = "bw-map-confirm-text";
  confirmBox.appendChild(confirmText);

  const confirmActions = doc.createElement("div");
  confirmActions.className = "bw-map-confirm-actions";

  const confirmResetButton = doc.createElement("button");
  confirmResetButton.type = "button";
  confirmResetButton.className = "bw-map-action-btn bw-map-danger-solid";
  confirmResetButton.setAttribute("data-action", "confirm-reset");
  confirmResetButton.textContent = "Confirm reset";

  const keepEditingButton = doc.createElement("button");
  keepEditingButton.type = "button";
  keepEditingButton.className = "bw-map-action-btn";
  keepEditingButton.setAttribute("data-action", "cancel-reset");
  keepEditingButton.textContent = "Keep editing";

  confirmActions.appendChild(confirmResetButton);
  confirmActions.appendChild(keepEditingButton);
  confirmBox.appendChild(confirmActions);
  panel.appendChild(confirmBox);

  const actionsRow = doc.createElement("div");
  actionsRow.className = "bw-map-actions";

  const saveButton = doc.createElement("button");
  saveButton.type = "button";
  saveButton.className = "bw-map-action-btn bw-map-save";
  saveButton.setAttribute("data-action", "save");
  saveButton.textContent = "Save";

  const cancelButton = doc.createElement("button");
  cancelButton.type = "button";
  cancelButton.className = "bw-map-action-btn";
  cancelButton.setAttribute("data-action", "cancel");
  cancelButton.textContent = "Cancel";

  actionsRow.appendChild(saveButton);
  actionsRow.appendChild(cancelButton);
  panel.appendChild(actionsRow);

  const resetRow = doc.createElement("div");
  resetRow.className = "bw-map-reset-row";

  const resetButton = doc.createElement("button");
  resetButton.type = "button";
  resetButton.className = "bw-map-action-btn bw-map-danger";
  resetButton.setAttribute("data-action", "reset");
  resetButton.textContent = "Reset to default";

  resetRow.appendChild(resetButton);
  panel.appendChild(resetRow);

  host.appendChild(toolbar);
  host.appendChild(panel);

  let destroyed = false;

  const renderState = (state: MapEditorState): void => {
    const wasHidden = panel.hidden;
    const wasConfirming = !confirmBox.hidden;

    panel.hidden = !state.active;
    toggleButton.setAttribute("aria-pressed", state.active ? "true" : "false");
    toggleButton.setAttribute("aria-expanded", state.active ? "true" : "false");
    toggleButton.disabled = state.saving;

    if (state.draft !== null) {
      metaEl.textContent = `${state.draft.cols}×${state.draft.rows} tiles · ${state.draft.rooms.length} rooms`;
    } else {
      metaEl.textContent = "";
    }

    pathButton.setAttribute("aria-pressed", state.tool.kind === "path" ? "true" : "false");
    eraseButton.setAttribute("aria-pressed", state.tool.kind === "erase" ? "true" : "false");
    pathButton.disabled = state.saving;
    eraseButton.disabled = state.saving;

    for (const [roomType, button] of roomButtons) {
      const selected = state.tool.kind === "place-room" && state.tool.roomType === roomType;
      button.setAttribute("aria-pressed", selected ? "true" : "false");
      button.disabled = state.saving;
    }

    for (const [decorKind, button] of decorButtons) {
      const selected = state.tool.kind === "place-decor" && state.tool.decorKind === decorKind;
      button.setAttribute("aria-pressed", selected ? "true" : "false");
      button.disabled = state.saving;
    }

    const expandDisabled = state.saving || !state.active;
    syncHomesSection(state);
    syncExpandDirectionButtons();
    for (const button of expandDirectionButtons.values()) {
      button.disabled = expandDisabled;
    }
    expandAmountInput.disabled = expandDisabled;
    expandButton.disabled = expandDisabled;
    closeButton.disabled = state.saving;
    saveButton.disabled = state.saving || !state.active;
    saveButton.textContent = state.saving ? "Saving…" : "Save";
    cancelButton.disabled = state.saving || !state.active;
    resetButton.disabled = state.saving || !state.active || state.confirmingReset;

    const feedback = formatFeedbackText(state);
    feedbackEl.setAttribute("data-state", feedback.kind);
    feedbackEl.textContent = feedback.text;

    if (state.error !== null && state.error.length > 0) {
      errorEl.textContent = state.error;
      errorEl.hidden = false;
    } else {
      errorEl.textContent = "";
      errorEl.hidden = true;
    }

    confirmBox.hidden = !state.confirmingReset;
    confirmResetButton.disabled = state.saving || !state.confirmingReset;
    keepEditingButton.disabled = state.saving || !state.confirmingReset;
    if (state.confirmingReset && state.draft !== null) {
      const defaultSpec = resetTownSpec();
      confirmText.textContent = `Reset to the default town and default size (${defaultSpec.cols}×${defaultSpec.rows})? Space added with Expand map will be removed.`;
    }

    if (wasHidden && state.active) {
      pathButton.focus();
    } else if (!wasHidden && !state.active) {
      toggleButton.focus();
    } else if (!wasConfirming && state.confirmingReset) {
      confirmResetButton.focus();
    }
  };

  renderState(controller.getState());
  const unsubscribe = controller.subscribe(renderState);

  const onToggleClick = (): void => {
    if (controller.getState().active) {
      controller.cancel();
    } else {
      if (options.getRosterBots !== undefined) {
        currentRoster = options.getRosterBots();
      }
      controller.enter(options.getSavedSpec());
    }
  };
  const onCloseClick = (): void => {
    controller.cancel();
  };
  const onPathClick = (): void => {
    controller.setTool({ kind: "path" });
  };
  const onEraseClick = (): void => {
    controller.setTool({ kind: "erase" });
  };
  const syncExpandAmountValidity = (): number | null => {
    const parsed = parseExpandAmountInput(expandAmountInput.value);
    expandAmountInput.setAttribute("aria-invalid", parsed === null ? "true" : "false");
    return parsed;
  };
  const onExpandAmountChange = (): void => {
    syncExpandAmountValidity();
  };
  const onExpandClick = (): void => {
    const parsed = syncExpandAmountValidity();
    controller.expand(selectedExpandDirection, parsed ?? Number.NaN);
  };
  const onSaveClick = (): void => {
    controller.save().catch((error: unknown) => {
      console.error("Failed to save town:", error);
    });
  };
  const onCancelClick = (): void => {
    controller.cancel();
  };
  const onResetClick = (): void => {
    controller.requestReset();
  };
  const onConfirmResetClick = (): void => {
    controller.confirmReset().catch((error: unknown) => {
      console.error("Failed to reset town:", error);
    });
  };
  const onKeepEditingClick = (): void => {
    controller.cancelReset();
  };
  const onKeyDown = (event: EditorKeyEvent): void => {
    if (controller.handleKeyDown(event.key)) {
      event.preventDefault();
    }
  };

  toggleButton.addEventListener("click", onToggleClick);
  closeButton.addEventListener("click", onCloseClick);
  pathButton.addEventListener("click", onPathClick);
  eraseButton.addEventListener("click", onEraseClick);
  expandAmountInput.addEventListener("input", onExpandAmountChange);
  expandAmountInput.addEventListener("change", onExpandAmountChange);
  expandButton.addEventListener("click", onExpandClick);
  saveButton.addEventListener("click", onSaveClick);
  cancelButton.addEventListener("click", onCancelClick);
  resetButton.addEventListener("click", onResetClick);
  confirmResetButton.addEventListener("click", onConfirmResetClick);
  keepEditingButton.addEventListener("click", onKeepEditingClick);
  doc.addEventListener("keydown", onKeyDown);

  const destroy = (): void => {
    if (destroyed) {
      return;
    }
    destroyed = true;
    unsubscribe();
    toggleButton.removeEventListener("click", onToggleClick);
    closeButton.removeEventListener("click", onCloseClick);
    pathButton.removeEventListener("click", onPathClick);
    eraseButton.removeEventListener("click", onEraseClick);
    expandAmountInput.removeEventListener("input", onExpandAmountChange);
    expandAmountInput.removeEventListener("change", onExpandAmountChange);
    expandButton.removeEventListener("click", onExpandClick);
    saveButton.removeEventListener("click", onSaveClick);
    cancelButton.removeEventListener("click", onCancelClick);
    resetButton.removeEventListener("click", onResetClick);
    confirmResetButton.removeEventListener("click", onConfirmResetClick);
    keepEditingButton.removeEventListener("click", onKeepEditingClick);
    for (const entry of paletteClickListeners) {
      entry.button.removeEventListener("click", entry.listener);
    }
    for (const entry of expandDirectionListeners) {
      entry.button.removeEventListener("click", entry.listener);
    }
    clearMountedHomes();
    doc.removeEventListener("keydown", onKeyDown);
    if (toolbar.parentNode === host) {
      host.removeChild(toolbar);
    }
    if (panel.parentNode === host) {
      host.removeChild(panel);
    }
  };

  const syncRoster = (bots: readonly HomeAssignableBot[]): void => {
    if (destroyed) {
      return;
    }
    currentRoster = bots;
    const state = controller.getState();
    if (state.active) {
      syncHomesSection(state);
    }
  };

  return {
    controller,
    isActive: () => controller.getState().active,
    syncRoster,
    destroy,
  };
}
