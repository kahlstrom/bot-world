import { tileKey, type TileCoord } from "./grid.ts";
import {
  FLOOR_CATALOG,
  FLOOR_MATERIALS,
  ITEM_CATALOG,
  ITEM_ROLE_LABELS,
  ROOM_CATALOG,
  WALL_PALETTE_KEYS,
  isFurnitureKind,
  isIndoorFloorKind,
  isWallPaletteKey,
  type CardinalDirection,
  type FloorKind,
  type FloorMaterial,
  type FootprintSize,
  type FurnitureKind,
  type ItemRoleKind,
  type TileRect,
  type WallEdgeStyle,
  type WallPaletteKey,
} from "./rooms.ts";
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
  PAINTABLE_FLOOR_KINDS,
  assignItemBot,
  expandFreeformTown,
  footprintForItemFacing,
  formatTownValidationError,
  isExpandDirection,
  isValidExpandAmount,
  nextClockwiseFacing,
  placeFreeformItem,
  placeFreeformOutdoorDecor,
  removeFreeformItem,
  removeFreeformRegion,
  resetFreeformTownSpec,
  rotateFreeformItem,
  setFreeformDoorEdge,
  setFreeformFloorLook,
  setFreeformFloorTile,
  setFreeformPartitionEdge,
  setFreeformPathTile,
  setFreeformWallEdge,
  setFreeformWallLook,
  stampRoom,
  toFreeformTownSpec,
  validateEditedFreeformTownSpec,
  validateFreeformFloorPaintCandidate,
  type ExpandDirection,
  type PaintableFloorKind,
  type PlaceableRoomTypeId,
} from "./townEdits.ts";
import {
  OUTDOOR_DECOR_KINDS,
  TownSpecValidationError,
  assertItemFloorCompatible,
  canonicalEdgeKey,
  furnitureFootprintTiles,
  isOutdoorDecorKind,
  isTileInBounds,
  isTileInRect,
  neighborTile,
  normalizeHexColor,
  validateFreeformTownSpec,
  type FloorTileSpec,
  type FreeformTownSpec,
  type LabeledRegionSpec,
  type OutdoorDecorKind,
  type PlacedItem,
  type TownSpec,
} from "./townSpec.ts";

const STYLE_ELEMENT_ID = "bot-world-map-editor-styles";
const MAX_ERROR_LENGTH = 240;

const ROLE_DISPLAY_ORDER: readonly ItemRoleKind[] = [
  "sleep",
  "work",
  "collaborate",
  "library",
  "cafe",
  "gym",
  "review",
  "waiting",
  "post-office",
  "rest",
  "clock-tower",
];

/** One room stamp entry shown in the map editor palette. */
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

/** One placeable catalog item entry shown in the map editor item palette. */
interface ItemPaletteEntry {
  readonly kind: FurnitureKind;
  readonly label: string;
  readonly footprint: FootprintSize;
  readonly role: ItemRoleKind | null;
}

/** One paintable floor surface entry shown in the map editor floor brush palette. */
interface FloorPaletteEntry {
  readonly kind: PaintableFloorKind;
  readonly label: string;
  readonly footprint: FootprintSize;
}

/** Minimal bot identity passed to the map editor for station assignment (never peers or content). */
export interface AssignableBot {
  readonly id: string;
  readonly name: string;
}

const DECOR_LABEL_BY_KIND: ReadonlyMap<OutdoorDecorKind, string> = new Map(
  OUTDOOR_DECOR_KINDS.map((entry) => [entry.kind, entry.label]),
);

const FLOOR_LABEL_BY_KIND: ReadonlyMap<PaintableFloorKind, string> = new Map(
  PAINTABLE_FLOOR_KINDS.map((entry) => [entry.kind, entry.label]),
);

function decorLabel(kind: OutdoorDecorKind): string {
  return DECOR_LABEL_BY_KIND.get(kind) ?? kind;
}

function floorLabel(kind: PaintableFloorKind): string {
  return FLOOR_LABEL_BY_KIND.get(kind) ?? kind;
}

const ONE_BY_ONE_FOOTPRINT: FootprintSize = { width: 1, height: 1 };
const DECOR_CATEGORY_LABEL = "Decor";

function compareLabels(a: string, b: string): number {
  return a.localeCompare(b, "en", { sensitivity: "base" }) || a.localeCompare(b, "en");
}

function itemCategoryLabel(role: ItemRoleKind | null): string {
  return role !== null ? ITEM_ROLE_LABELS[role] : DECOR_CATEGORY_LABEL;
}

/** Placeable room stamps derived directly from `ROOM_CATALOG` (including Home), sorted A–Z by label. */
export const EDITOR_ROOM_PALETTE: readonly RoomPaletteEntry[] = Object.values(ROOM_CATALOG)
  .map((def) => ({
    type: def.type,
    label: def.defaultLabel,
    footprint: def.footprint,
  }))
  .sort((a, b) => compareLabels(a.label, b.label));

/** Placeable outdoor decor items derived directly from `OUTDOOR_DECOR_KINDS`, sorted A–Z by label. */
export const EDITOR_DECOR_PALETTE: readonly DecorPaletteEntry[] = OUTDOOR_DECOR_KINDS.map(
  (entry) => ({
    kind: entry.kind,
    label: entry.label,
    footprint: ONE_BY_ONE_FOOTPRINT,
  }),
).sort((a, b) => compareLabels(a.label, b.label));

const ROLE_ORDER_INDEX: ReadonlyMap<ItemRoleKind, number> = new Map(
  ROLE_DISPLAY_ORDER.map((role, index) => [role, index]),
);

/**
 * Placeable catalog stations and furniture derived directly from `ITEM_CATALOG`,
 * sorted by role category label A–Z with role-less items under "Decor" last, and A–Z inside each category.
 */
export const EDITOR_ITEM_PALETTE: readonly ItemPaletteEntry[] = Object.keys(ITEM_CATALOG)
  .filter((key): key is FurnitureKind => isFurnitureKind(key) && !isOutdoorDecorKind(key))
  .map((kind) => {
    const def = ITEM_CATALOG[kind];
    return {
      kind,
      label: def.label,
      footprint: def.defaultFootprint,
      role: def.role,
    };
  })
  .sort((a, b) => {
    if (a.role === null && b.role !== null) {
      return 1;
    }
    if (a.role !== null && b.role === null) {
      return -1;
    }
    if (a.role !== null && b.role !== null && a.role !== b.role) {
      return compareLabels(ITEM_ROLE_LABELS[a.role], ITEM_ROLE_LABELS[b.role]);
    }
    return compareLabels(a.label, b.label);
  });

/** Paintable floor surfaces derived directly from `PAINTABLE_FLOOR_KINDS`, sorted A–Z by label. */
export const EDITOR_FLOOR_PALETTE: readonly FloorPaletteEntry[] = PAINTABLE_FLOOR_KINDS.map(
  (entry) => ({
    kind: entry.kind,
    label: entry.label,
    footprint: ONE_BY_ONE_FOOTPRINT,
  }),
).sort((a, b) => compareLabels(a.label, b.label));

interface ItemPaletteCategoryGroup {
  readonly label: string;
  readonly items: readonly ItemPaletteEntry[];
}

function groupItemPaletteByCategory(
  entries: readonly ItemPaletteEntry[],
): readonly ItemPaletteCategoryGroup[] {
  const groups: { readonly label: string; readonly items: ItemPaletteEntry[] }[] = [];
  const byLabel = new Map<string, ItemPaletteEntry[]>();
  for (const entry of entries) {
    const label = itemCategoryLabel(entry.role);
    const existing = byLabel.get(label);
    if (existing !== undefined) {
      existing.push(entry);
    } else {
      const items = [entry];
      byLabel.set(label, items);
      groups.push({ label, items });
    }
  }
  return groups;
}

/** Wall tool interaction mode: toggle/place wall segments or restyle an existing wall edge. */
type WallToolMode = "place" | "restyle";

/** Active editing tool selected in the map editor panel. */
type MapEditorTool =
  | { readonly kind: "place-room"; readonly roomType: PlaceableRoomTypeId }
  | {
      readonly kind: "place-item";
      readonly itemKind: FurnitureKind;
      readonly facing?: CardinalDirection;
    }
  | {
      readonly kind: "place-decor";
      readonly decorKind: OutdoorDecorKind;
      readonly facing?: CardinalDirection;
    }
  | { readonly kind: "floor"; readonly floorKind: PaintableFloorKind }
  | {
      readonly kind: "floor-look";
      readonly mode: "paint";
      readonly material?: FloorMaterial;
      readonly color?: string;
    }
  | { readonly kind: "floor-look"; readonly mode: "clear" }
  | { readonly kind: "door"; readonly edge?: CardinalDirection }
  | { readonly kind: "partition"; readonly edge?: CardinalDirection }
  | {
      readonly kind: "wall";
      readonly mode: WallToolMode;
      readonly style: WallEdgeStyle;
      readonly palette?: WallPaletteKey;
      readonly edge?: CardinalDirection;
    }
  | { readonly kind: "rotate" }
  | { readonly kind: "path" }
  | { readonly kind: "erase" }
  | { readonly kind: "assign" };

type FloorLookTool = Extract<MapEditorTool, { readonly kind: "floor-look" }>;

/** Ghost footprint or edge preview rendered on the map under the pointer. */
export interface MapEditGhost {
  readonly rect: TileRect;
  readonly edge?: CardinalDirection;
  readonly facing?: CardinalDirection;
  readonly valid: boolean;
  readonly reason: string | null;
  readonly actionLabel: string;
}

/** Pure outcome of evaluating an editor tool at a discrete tile (and optional edge). */
interface MapEditEvaluation {
  readonly ghost: MapEditGhost;
  readonly nextSpec: FreeformTownSpec | null;
  readonly changed: boolean;
  readonly selectedItemId: string | null;
  readonly needsDoor?: boolean;
}

/** Observable state of the map editor state machine. */
interface MapEditorState {
  readonly active: boolean;
  readonly tool: MapEditorTool;
  readonly savedSpec: TownSpec | FreeformTownSpec | null;
  readonly baseline: FreeformTownSpec | null;
  readonly draft: FreeformTownSpec | null;
  readonly dirty: boolean;
  readonly draftNeedsDoor: boolean;
  readonly selectedItemId: string | null;
  readonly hoverTile: TileCoord | null;
  readonly hoverEdge: CardinalDirection | null;
  readonly ghost: MapEditGhost | null;
  readonly confirmingReset: boolean;
  readonly saving: boolean;
  readonly error: string | null;
}

/** Options configuring `createMapEditorController`. */
interface MapEditorControllerOptions {
  readonly saveSpec?: (spec: FreeformTownSpec) => Promise<TownSpec | FreeformTownSpec>;
  readonly resetSpec?: () => Promise<TownSpec | FreeformTownSpec>;
  readonly onPreviewSpec?: (spec: TownSpec | FreeformTownSpec | null) => void;
  readonly onGhostChange?: (ghost: MapEditGhost | null) => void;
  readonly onActiveChange?: (active: boolean) => void;
  readonly onSaved?: (spec: FreeformTownSpec, meta?: { readonly reset: boolean }) => void;
}

/** Optional modifier/focus context passed to `MapEditorController.handleKeyDown`. */
interface HandleKeyDownOptions {
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly isTypingTarget?: boolean;
}

/** Controller interface for the map editor state machine. */
interface MapEditorController {
  readonly getState: () => MapEditorState;
  readonly subscribe: (listener: (state: MapEditorState) => void) => () => void;
  readonly enter: (savedSpec: TownSpec | FreeformTownSpec | null) => void;
  readonly cancel: () => void;
  readonly setTool: (tool: MapEditorTool) => void;
  readonly rotatePlacement: () => boolean;
  readonly hover: (tile: TileCoord | null, edge?: CardinalDirection | null) => void;
  readonly shouldDragPaintTile: (tile: TileCoord) => boolean;
  readonly applyAt: (
    tile: TileCoord,
    mode?: "click" | "drag",
    edge?: CardinalDirection,
  ) => boolean;
  readonly selectItem: (itemId: string | null) => boolean;
  readonly assignItem: (itemId: string, botId: string | null) => boolean;
  readonly expand: (direction: ExpandDirection, amount: number) => boolean;
  readonly requestReset: () => void;
  readonly cancelReset: () => void;
  readonly confirmReset: () => Promise<boolean>;
  readonly save: () => Promise<boolean>;
  readonly handleKeyDown: (key: string, options?: HandleKeyDownOptions) => boolean;
}

/** Minimal browser DOM event target surface needed by `createMapEditorPanel`. */
interface EditorKeyEvent {
  readonly key: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly target?: unknown;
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
  addEventListener(type: "click", listener: () => void): void;
  addEventListener(type: "keydown", listener: (event: EditorKeyEvent) => void): void;
  removeEventListener(type: "click", listener: () => void): void;
  removeEventListener(type: "keydown", listener: (event: EditorKeyEvent) => void): void;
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
  readonly activeElement?: unknown;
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
  readonly getSavedSpec: () => TownSpec | FreeformTownSpec | null;
  readonly getRosterBots?: () => readonly AssignableBot[];
}

/** Mounted map editor DOM toolbar and panel handle. */
interface MapEditorPanel {
  readonly controller: MapEditorController;
  readonly isActive: () => boolean;
  readonly syncRoster: (bots: readonly AssignableBot[]) => void;
  readonly destroy: () => void;
}

const DEFAULT_TOOL: MapEditorTool = { kind: "place-room", roomType: "cafe" };
const DEFAULT_EXPAND_DIRECTION: ExpandDirection = "S";
const DEFAULT_EXPAND_AMOUNT = 10;
const DEFAULT_WALL_STYLE: WallEdgeStyle = "blank";
const INVALID_FLOOR_HEX_REASON = "Enter a 6-digit hex color like #a8825a";

interface FloorColorSwatch {
  readonly hex: string;
  readonly label: string;
  readonly lightText: boolean;
}

const FLOOR_COLOR_SWATCHES: readonly FloorColorSwatch[] = [
  { hex: "#a8825a", label: "Warm oak", lightText: false },
  { hex: "#6b3f2b", label: "Walnut", lightText: true },
  { hex: "#3d5169", label: "Slate blue", lightText: true },
  { hex: "#365561", label: "Teal carpet", lightText: true },
  { hex: "#5c3645", label: "Burgundy", lightText: true },
  { hex: "#e8dcc8", label: "Cream tile", lightText: false },
  { hex: "#6c7582", label: "Stone gray", lightText: true },
  { hex: "#a99f8f", label: "Sandstone", lightText: false },
  { hex: "#2d4a46", label: "Forest mat", lightText: true },
  { hex: "#4a7d4e", label: "Meadow green", lightText: true },
];

const FLOOR_MATERIAL_LABELS: Readonly<Record<FloorMaterial, string>> = {
  wood: "Wood",
  tile: "Tile",
  carpet: "Carpet",
  stone: "Stone",
};

const FACING_SHORT_LABEL: Readonly<Record<CardinalDirection, string>> = {
  north: "N",
  east: "E",
  south: "S",
  west: "W",
};

const WALL_PALETTE_LABELS: Readonly<Record<WallPaletteKey, string>> = {
  office: "Office",
  house: "House",
  "post-office": "Post Office",
  cafe: "Café",
  "review-desk": "Review Desk",
  library: "Library",
  gym: "Gym",
  "ceo-office": "CEO Office",
};

function getRotatablePlacementFacing(tool: MapEditorTool): CardinalDirection | null {
  if (tool.kind === "place-item") {
    return tool.facing ?? ITEM_CATALOG[tool.itemKind].defaultFacing;
  }
  if (tool.kind === "place-decor") {
    return tool.facing ?? "south";
  }
  return null;
}

function isEditableEventTarget(target: unknown): boolean {
  if (typeof target !== "object" || target === null) {
    return false;
  }
  if ("isContentEditable" in target && target.isContentEditable === true) {
    return true;
  }
  if ("tagName" in target && typeof target.tagName === "string") {
    const tag = target.tagName.toUpperCase();
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  }
  return false;
}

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

function itemRect(item: PlacedItem): TileRect {
  return {
    x: item.origin.x,
    y: item.origin.y,
    width: item.footprint.width,
    height: item.footprint.height,
  };
}

interface DraftLookupIndex {
  readonly floorCellByKey: ReadonlyMap<string, FloorTileSpec>;
  readonly itemByKey: ReadonlyMap<string, PlacedItem>;
  readonly doorKeys: ReadonlySet<string>;
  readonly explicitWallKeys: ReadonlySet<string>;
}

const draftIndexCache = new WeakMap<FreeformTownSpec, DraftLookupIndex>();

function getDraftIndex(spec: FreeformTownSpec): DraftLookupIndex {
  const cached = draftIndexCache.get(spec);
  if (cached !== undefined) {
    return cached;
  }
  const floorCellByKey = new Map<string, FloorTileSpec>();
  for (const cell of spec.floors) {
    floorCellByKey.set(tileKey(cell), cell);
  }
  const itemByKey = new Map<string, PlacedItem>();
  for (const item of spec.items) {
    for (const tile of furnitureFootprintTiles(item)) {
      itemByKey.set(tileKey(tile), item);
    }
  }
  const doorKeys = new Set<string>(
    spec.doors.map((door) => canonicalEdgeKey(door.x, door.y, door.edge)),
  );
  const explicitWallKeys = new Set<string>(
    spec.wallEdges.map((wall) => canonicalEdgeKey(wall.x, wall.y, wall.edge)),
  );
  const index: DraftLookupIndex = { floorCellByKey, itemByKey, doorKeys, explicitWallKeys };
  draftIndexCache.set(spec, index);
  return index;
}

function findItemAtTile(spec: FreeformTownSpec, tile: TileCoord): PlacedItem | undefined {
  return getDraftIndex(spec).itemByKey.get(tileKey(tile));
}

function findRegionAtTile(
  spec: FreeformTownSpec,
  tile: TileCoord,
): LabeledRegionSpec | undefined {
  return spec.regions?.find((region) => isTileInRect(tile, region.rect));
}

function getFloorCellAtTile(spec: FreeformTownSpec, tile: TileCoord): FloorTileSpec | undefined {
  return getDraftIndex(spec).floorCellByKey.get(tileKey(tile));
}

function getFloorAtTile(spec: FreeformTownSpec, tile: TileCoord): FloorKind {
  return getFloorCellAtTile(spec, tile)?.kind ?? "grass";
}

function hasPathTile(spec: FreeformTownSpec, tile: TileCoord): boolean {
  return getFloorAtTile(spec, tile) === "path";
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
  if (a.kind === "place-item" && b.kind === "place-item") {
    return a.itemKind === b.itemKind && a.facing === b.facing;
  }
  if (a.kind === "place-decor" && b.kind === "place-decor") {
    return a.decorKind === b.decorKind && a.facing === b.facing;
  }
  if (a.kind === "floor" && b.kind === "floor") {
    return a.floorKind === b.floorKind;
  }
  if (a.kind === "floor-look" && b.kind === "floor-look") {
    if (a.mode !== b.mode) {
      return false;
    }
    if (a.mode === "paint" && b.mode === "paint") {
      return a.material === b.material && a.color === b.color;
    }
    return true;
  }
  if (a.kind === "door" && b.kind === "door") {
    return a.edge === b.edge;
  }
  if (a.kind === "partition" && b.kind === "partition") {
    return a.edge === b.edge;
  }
  if (a.kind === "wall" && b.kind === "wall") {
    return (
      a.mode === b.mode &&
      a.style === b.style &&
      a.palette === b.palette &&
      a.edge === b.edge
    );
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
    a.edge === b.edge &&
    a.facing === b.facing &&
    a.rect.x === b.rect.x &&
    a.rect.y === b.rect.y &&
    a.rect.width === b.rect.width &&
    a.rect.height === b.rect.height
  );
}

function validateCandidateSpec(
  candidate: FreeformTownSpec,
  baseline: FreeformTownSpec,
  fallbackError: string,
):
  | { readonly ok: true; readonly spec: FreeformTownSpec }
  | { readonly ok: false; readonly reason: string } {
  try {
    const validated = validateEditedFreeformTownSpec(candidate, { previous: baseline });
    return { ok: true, spec: validated };
  } catch (error) {
    return { ok: false, reason: formatTownValidationError(error, fallbackError) };
  }
}

function invalidEvaluation(
  rect: TileRect,
  actionLabel: string,
  reason: string,
  options: { readonly edge?: CardinalDirection; readonly facing?: CardinalDirection } = {},
): MapEditEvaluation {
  return {
    ghost: {
      rect,
      ...(options.edge !== undefined ? { edge: options.edge } : {}),
      ...(options.facing !== undefined ? { facing: options.facing } : {}),
      valid: false,
      reason,
      actionLabel,
    },
    nextSpec: null,
    changed: false,
    selectedItemId: null,
  };
}

function evaluateSpecEdit(
  rect: TileRect,
  actionLabel: string,
  fallbackError: string,
  baseline: FreeformTownSpec,
  buildCandidate: () => FreeformTownSpec,
  options: {
    readonly changed?: boolean;
    readonly edge?: CardinalDirection;
    readonly facing?: CardinalDirection;
  } = {},
): MapEditEvaluation {
  const { changed = true, edge, facing } = options;
  const ghostMeta = {
    ...(edge !== undefined ? { edge } : {}),
    ...(facing !== undefined ? { facing } : {}),
  };
  let candidate: FreeformTownSpec;
  try {
    candidate = buildCandidate();
  } catch (error) {
    return invalidEvaluation(
      rect,
      actionLabel,
      formatTownValidationError(error, fallbackError),
      ghostMeta,
    );
  }
  const checked = validateCandidateSpec(candidate, baseline, fallbackError);
  if (!checked.ok) {
    return invalidEvaluation(rect, actionLabel, checked.reason, ghostMeta);
  }
  return {
    ghost: {
      rect,
      ...ghostMeta,
      valid: true,
      reason: null,
      actionLabel,
    },
    nextSpec: checked.spec,
    changed,
    selectedItemId: null,
    needsDoor: false,
  };
}

function formatRegionLabel(region: LabeledRegionSpec): string {
  const trimmed = region.label.trim();
  if (trimmed.length > 0) {
    return trimmed;
  }
  return region.roomType !== undefined ? ROOM_CATALOG[region.roomType].defaultLabel : "room";
}

function checkLocalItemFloorCompatibility(
  spec: FreeformTownSpec,
  tile: TileCoord,
  nextFloor: FloorKind,
): string | null {
  const existingItem = findItemAtTile(spec, tile);
  if (existingItem === undefined) {
    return null;
  }
  try {
    assertItemFloorCompatible(existingItem, nextFloor, tile);
    return null;
  } catch (error) {
    return formatTownValidationError(error, "Overlaps an existing item");
  }
}

function evaluateLocalPathGhost(draft: FreeformTownSpec, tile: TileCoord): {
  readonly ghost: MapEditGhost;
  readonly changed: boolean;
} {
  const rect: TileRect = { x: tile.x, y: tile.y, width: 1, height: 1 };
  if (!isTileInBounds(tile, draft.cols, draft.rows)) {
    return {
      ghost: {
        rect,
        valid: false,
        reason: "Outside the map — expand the map first",
        actionLabel: "Paint path",
      },
      changed: false,
    };
  }
  const coveringRegion = findRegionAtTile(draft, tile);
  if (coveringRegion !== undefined) {
    return {
      ghost: {
        rect,
        valid: false,
        reason: `Cannot paint a path inside "${formatRegionLabel(coveringRegion)}"`,
        actionLabel: "Paint path",
      },
      changed: false,
    };
  }
  const floor = getFloorAtTile(draft, tile);
  if (FLOOR_CATALOG[floor].category !== "outdoor") {
    return {
      ghost: {
        rect,
        valid: false,
        reason: "Cannot paint a path inside a building",
        actionLabel: "Paint path",
      },
      changed: false,
    };
  }
  const itemConflict = checkLocalItemFloorCompatibility(draft, tile, "path");
  if (itemConflict !== null) {
    return {
      ghost: {
        rect,
        valid: false,
        reason: itemConflict,
        actionLabel: "Paint path",
      },
      changed: false,
    };
  }
  const alreadyPath = floor === "path";
  return {
    ghost: {
      rect,
      valid: true,
      reason: null,
      actionLabel: alreadyPath ? "Path already here" : "Paint path",
    },
    changed: !alreadyPath,
  };
}

function evaluateLocalFloorGhost(
  draft: FreeformTownSpec,
  floorKind: PaintableFloorKind,
  tile: TileCoord,
): { readonly ghost: MapEditGhost; readonly changed: boolean } {
  const rect: TileRect = { x: tile.x, y: tile.y, width: 1, height: 1 };
  const label = floorLabel(floorKind);
  const baseAction = floorKind === "grass" ? "Erase floor" : `Paint ${label}`;
  if (!isTileInBounds(tile, draft.cols, draft.rows)) {
    return {
      ghost: {
        rect,
        valid: false,
        reason: "Outside the map — expand the map first",
        actionLabel: baseAction,
      },
      changed: false,
    };
  }
  const itemConflict = checkLocalItemFloorCompatibility(draft, tile, floorKind);
  if (itemConflict !== null) {
    return {
      ghost: {
        rect,
        valid: false,
        reason: itemConflict,
        actionLabel: baseAction,
      },
      changed: false,
    };
  }
  const currentFloor = getFloorAtTile(draft, tile);
  const alreadySame = currentFloor === floorKind;
  return {
    ghost: {
      rect,
      valid: true,
      reason: null,
      actionLabel: alreadySame ? `${label} already here` : baseAction,
    },
    changed: !alreadySame,
  };
}

function formatFloorLookPaintLabel(
  material: FloorMaterial | undefined,
  color: string | undefined,
): string {
  const parts: string[] = [];
  if (material !== undefined) {
    parts.push(FLOOR_MATERIAL_LABELS[material].toLowerCase());
  }
  if (color !== undefined) {
    parts.push(color);
  }
  return parts.length > 0 ? `Paint ${parts.join(" ")}` : "Paint floor look";
}

function evaluateLocalFloorLookGhost(
  draft: FreeformTownSpec,
  tool: FloorLookTool,
  tile: TileCoord,
): { readonly ghost: MapEditGhost; readonly changed: boolean; readonly normalizedColor?: string } {
  const rect: TileRect = { x: tile.x, y: tile.y, width: 1, height: 1 };
  if (tool.mode === "clear") {
    if (!isTileInBounds(tile, draft.cols, draft.rows)) {
      return {
        ghost: {
          rect,
          valid: false,
          reason: "Outside the map — expand the map first",
          actionLabel: "Reset floor look",
        },
        changed: false,
      };
    }
    const existing = getFloorCellAtTile(draft, tile);
    const hasLook = existing?.material !== undefined || existing?.color !== undefined;
    return {
      ghost: {
        rect,
        valid: true,
        reason: null,
        actionLabel: hasLook ? "Reset floor look" : "Default look already here",
      },
      changed: hasLook,
    };
  }

  let normalizedColor: string | undefined;
  if (tool.color !== undefined) {
    normalizedColor = normalizeHexColor(tool.color);
    if (normalizedColor === undefined) {
      return {
        ghost: {
          rect,
          valid: false,
          reason: INVALID_FLOOR_HEX_REASON,
          actionLabel: "Paint floor look",
        },
        changed: false,
      };
    }
  }
  const actionLabel = formatFloorLookPaintLabel(tool.material, normalizedColor);
  if (tool.material === undefined && normalizedColor === undefined) {
    return {
      ghost: {
        rect,
        valid: false,
        reason: "Pick a floor material or color to paint",
        actionLabel,
      },
      changed: false,
    };
  }
  if (!isTileInBounds(tile, draft.cols, draft.rows)) {
    return {
      ghost: {
        rect,
        valid: false,
        reason: "Outside the map — expand the map first",
        actionLabel,
      },
      changed: false,
    };
  }
  const existing = getFloorCellAtTile(draft, tile);
  const nextMaterial = tool.material !== undefined ? tool.material : existing?.material;
  const nextColor = normalizedColor !== undefined ? normalizedColor : existing?.color;
  const alreadySame = existing?.material === nextMaterial && existing?.color === nextColor;
  return {
    ghost: {
      rect,
      valid: true,
      reason: null,
      actionLabel: alreadySame ? "Floor look already here" : actionLabel,
    },
    changed: !alreadySame,
    ...(normalizedColor !== undefined ? { normalizedColor } : {}),
  };
}

function resolveToolEdge(
  toolEdge: CardinalDirection | undefined,
  pointerEdge: CardinalDirection | null | undefined,
): CardinalDirection {
  return toolEdge ?? pointerEdge ?? "south";
}

function hasAutoWallOnEdge(
  spec: FreeformTownSpec,
  tile: TileCoord,
  edge: CardinalDirection,
): boolean {
  const nb = neighborTile(tile, edge);
  const aIndoor = isTileInBounds(tile, spec.cols, spec.rows) && isIndoorFloorKind(getFloorAtTile(spec, tile));
  const bIndoor = isTileInBounds(nb, spec.cols, spec.rows) && isIndoorFloorKind(getFloorAtTile(spec, nb));
  return aIndoor !== bIndoor;
}

/**
 * Fast hover-only ghost evaluation for drag-paintable tools (`path`, `floor`, tile `erase`)
 * and non-destructive edge actions (`door` placement, `partition` removal).
 * Never calls `compileFreeformTownSpec` on hover for paint/erase brushes.
 */
function evaluateMapHoverAtTile(
  draft: FreeformTownSpec,
  baseline: FreeformTownSpec,
  tool: MapEditorTool,
  tile: TileCoord,
  edge?: CardinalDirection | null,
): MapEditGhost {
  switch (tool.kind) {
    case "path":
      return evaluateLocalPathGhost(draft, tile).ghost;

    case "floor":
      return evaluateLocalFloorGhost(draft, tool.floorKind, tile).ghost;

    case "floor-look":
      return evaluateLocalFloorLookGhost(draft, tool, tile).ghost;

    case "erase": {
      if (findItemAtTile(draft, tile) !== undefined || findRegionAtTile(draft, tile) !== undefined) {
        return evaluateMapEditAtTile(draft, baseline, tool, tile, edge ?? undefined).ghost;
      }
      const rect: TileRect = { x: tile.x, y: tile.y, width: 1, height: 1 };
      if (!isTileInBounds(tile, draft.cols, draft.rows)) {
        return {
          rect,
          valid: false,
          reason: "Outside the map — expand the map first",
          actionLabel: "Erase",
        };
      }
      const floor = getFloorAtTile(draft, tile);
      if (isIndoorFloorKind(floor)) {
        const itemConflict = checkLocalItemFloorCompatibility(draft, tile, "grass");
        if (itemConflict !== null) {
          return { rect, valid: false, reason: itemConflict, actionLabel: "Erase floor" };
        }
        return { rect, valid: true, reason: null, actionLabel: "Erase floor" };
      }
      if (floor === "path") {
        return { rect, valid: true, reason: null, actionLabel: "Erase path" };
      }
      return {
        rect,
        valid: false,
        reason: "No decor, room, or path tile to erase",
        actionLabel: "Erase",
      };
    }

    case "door": {
      const targetEdge = resolveToolEdge(tool.edge, edge);
      const rect: TileRect = { x: tile.x, y: tile.y, width: 1, height: 1 };
      const index = getDraftIndex(draft);
      const edgeKey = canonicalEdgeKey(tile.x, tile.y, targetEdge);
      if (index.doorKeys.has(edgeKey)) {
        // Removing a door may split walkability; evaluate fully so red ghost shows immediately.
        return evaluateMapEditAtTile(draft, baseline, tool, tile, targetEdge).ghost;
      }
      if (!isTileInBounds(tile, draft.cols, draft.rows)) {
        return {
          rect,
          edge: targetEdge,
          valid: false,
          reason: "Outside the map — expand the map first",
          actionLabel: "Place door",
        };
      }
      const nb = neighborTile(tile, targetEdge);
      if (!isTileInBounds(nb, draft.cols, draft.rows)) {
        return {
          rect,
          edge: targetEdge,
          valid: false,
          reason: "A door can't open off the map",
          actionLabel: "Place door",
        };
      }
      if (!hasAutoWallOnEdge(draft, tile, targetEdge) && !index.explicitWallKeys.has(edgeKey)) {
        return {
          rect,
          edge: targetEdge,
          valid: false,
          reason: "A door must sit on a wall with walkable space on both sides",
          actionLabel: "Place door",
        };
      }
      if (index.itemByKey.has(tileKey(tile)) || index.itemByKey.has(tileKey(nb))) {
        return {
          rect,
          edge: targetEdge,
          valid: false,
          reason: "A door needs clear walkable space on both sides",
          actionLabel: "Place door",
        };
      }
      return {
        rect,
        edge: targetEdge,
        valid: true,
        reason: null,
        actionLabel: "Place door",
      };
    }

    case "partition": {
      const targetEdge = resolveToolEdge(tool.edge, edge);
      const rect: TileRect = { x: tile.x, y: tile.y, width: 1, height: 1 };
      const index = getDraftIndex(draft);
      const edgeKey = canonicalEdgeKey(tile.x, tile.y, targetEdge);
      if (index.explicitWallKeys.has(edgeKey)) {
        return {
          rect,
          edge: targetEdge,
          valid: true,
          reason: null,
          actionLabel: "Remove partition",
        };
      }
      // Placing a partition may split walkability; evaluate fully so red ghost shows immediately.
      return evaluateMapEditAtTile(draft, baseline, tool, tile, targetEdge).ghost;
    }

    case "wall": {
      const targetEdge = resolveToolEdge(tool.edge, edge);
      const rect: TileRect = { x: tile.x, y: tile.y, width: 1, height: 1 };
      const index = getDraftIndex(draft);
      const edgeKey = canonicalEdgeKey(tile.x, tile.y, targetEdge);
      if (tool.mode === "restyle") {
        if (!isTileInBounds(tile, draft.cols, draft.rows)) {
          return {
            rect,
            edge: targetEdge,
            valid: false,
            reason: "Outside the map — expand the map first",
            actionLabel: "Restyle wall",
          };
        }
        if (
          index.doorKeys.has(edgeKey) ||
          (!index.explicitWallKeys.has(edgeKey) && !hasAutoWallOnEdge(draft, tile, targetEdge))
        ) {
          return {
            rect,
            edge: targetEdge,
            valid: false,
            reason: "There's no wall on that edge",
            actionLabel: "Restyle wall",
          };
        }
        return {
          rect,
          edge: targetEdge,
          valid: true,
          reason: null,
          actionLabel: "Restyle wall",
        };
      }
      if (index.explicitWallKeys.has(edgeKey) && isTileInBounds(tile, draft.cols, draft.rows)) {
        return {
          rect,
          edge: targetEdge,
          valid: true,
          reason: null,
          actionLabel: "Erase wall",
        };
      }
      // Placing a wall may straddle an item or split walkability; evaluate fully for immediate feedback.
      return evaluateMapEditAtTile(draft, baseline, tool, tile, targetEdge).ghost;
    }

    case "place-room":
    case "place-item":
    case "place-decor":
    case "rotate":
    case "assign":
      return evaluateMapEditAtTile(draft, baseline, tool, tile, edge ?? undefined).ghost;

    default: {
      const unreachable: never = tool;
      throw new Error(`Unhandled map editor tool: ${String(unreachable)}`);
    }
  }
}

/**
 * Purely evaluates applying `tool` at discrete `tile` (and optional `edge` for door/partition/wall)
 * against the current Schema 4 `draft` and saved `baseline`, returning the live ghost preview
 * (footprint/edge + valid/invalid + reason) and the validated next `FreeformTownSpec` when valid.
 */
export function evaluateMapEditAtTile(
  draft: FreeformTownSpec,
  baseline: FreeformTownSpec,
  tool: MapEditorTool,
  tile: TileCoord,
  edge?: CardinalDirection,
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
        () => stampRoom(draft, tool.roomType, tile.x, tile.y),
      );
    }

    case "place-item": {
      const def = ITEM_CATALOG[tool.itemKind];
      const facing = tool.facing ?? def.defaultFacing;
      const footprint = footprintForItemFacing(tool.itemKind, facing);
      const rect: TileRect = {
        x: tile.x,
        y: tile.y,
        width: footprint.width,
        height: footprint.height,
      };
      const actionLabel = `Place ${def.label} (${formatFootprint(footprint)}, ${FACING_SHORT_LABEL[facing]})`;
      return evaluateSpecEdit(
        rect,
        actionLabel,
        `Cannot place ${def.label.toLowerCase()} here`,
        baseline,
        () => placeFreeformItem(draft, tool.itemKind, tile.x, tile.y, { facing }),
        { facing },
      );
    }

    case "place-decor": {
      const rect: TileRect = { x: tile.x, y: tile.y, width: 1, height: 1 };
      const label = decorLabel(tool.decorKind);
      const facing = tool.facing;
      const actionLabel =
        facing !== undefined
          ? `Place ${label} (${formatFootprint(ONE_BY_ONE_FOOTPRINT)}, ${FACING_SHORT_LABEL[facing]})`
          : `Place ${label} (${formatFootprint(ONE_BY_ONE_FOOTPRINT)})`;
      return evaluateSpecEdit(
        rect,
        actionLabel,
        `Cannot place ${label.toLowerCase()} here`,
        baseline,
        () =>
          facing !== undefined
            ? placeFreeformItem(draft, tool.decorKind, tile.x, tile.y, { facing })
            : placeFreeformOutdoorDecor(draft, tool.decorKind, tile.x, tile.y),
        facing !== undefined ? { facing } : {},
      );
    }

    case "floor": {
      const local = evaluateLocalFloorGhost(draft, tool.floorKind, tile);
      if (!local.ghost.valid) {
        return {
          ghost: local.ghost,
          nextSpec: null,
          changed: false,
          selectedItemId: null,
        };
      }
      if (!local.changed) {
        return {
          ghost: local.ghost,
          nextSpec: draft,
          changed: false,
          selectedItemId: null,
        };
      }
      const rect: TileRect = { x: tile.x, y: tile.y, width: 1, height: 1 };
      const currentFloor = getFloorAtTile(draft, tile);
      const wasIndoor = isIndoorFloorKind(currentFloor);
      const nextIndoor = isIndoorFloorKind(tool.floorKind);

      let candidate: FreeformTownSpec;
      try {
        candidate = setFreeformFloorTile(draft, tile, tool.floorKind);
      } catch (error) {
        return invalidEvaluation(
          rect,
          local.ghost.actionLabel,
          formatTownValidationError(error, "Cannot paint floor here"),
        );
      }

      // Outdoor <-> outdoor (grass <-> path) or indoor <-> indoor repaint never changes wall topology.
      if (wasIndoor === nextIndoor) {
        try {
          const validated = validateFreeformTownSpec(candidate);
          return {
            ghost: local.ghost,
            nextSpec: validated,
            changed: true,
            selectedItemId: null,
          };
        } catch (error) {
          return invalidEvaluation(
            rect,
            local.ghost.actionLabel,
            formatTownValidationError(error, "Cannot paint floor here"),
          );
        }
      }

      if (nextIndoor) {
        try {
          const checked = validateFreeformFloorPaintCandidate(candidate, draft, baseline, tile);
          return {
            ghost: local.ghost,
            nextSpec: checked.spec,
            changed: true,
            selectedItemId: null,
            needsDoor: checked.needsDoor,
          };
        } catch (error) {
          return invalidEvaluation(
            rect,
            local.ghost.actionLabel,
            formatTownValidationError(error, "Cannot paint floor here"),
          );
        }
      }

      // Erasing indoor floor back to grass enforces full walkability connectivity on commit.
      const checked = validateCandidateSpec(candidate, baseline, "Cannot erase floor here");
      if (!checked.ok) {
        return invalidEvaluation(rect, local.ghost.actionLabel, checked.reason);
      }
      return {
        ghost: local.ghost,
        nextSpec: checked.spec,
        changed: true,
        selectedItemId: null,
        needsDoor: false,
      };
    }

    case "floor-look": {
      const local = evaluateLocalFloorLookGhost(draft, tool, tile);
      if (!local.ghost.valid) {
        return {
          ghost: local.ghost,
          nextSpec: null,
          changed: false,
          selectedItemId: null,
        };
      }
      if (!local.changed) {
        return {
          ghost: local.ghost,
          nextSpec: draft,
          changed: false,
          selectedItemId: null,
        };
      }
      const patch =
        tool.mode === "clear"
          ? { material: null, color: null }
          : {
              ...(tool.material !== undefined ? { material: tool.material } : {}),
              ...(local.normalizedColor !== undefined ? { color: local.normalizedColor } : {}),
            };
      try {
        const candidate = setFreeformFloorLook(draft, tile, patch);
        const validated = validateFreeformTownSpec(candidate);
        return {
          ghost: local.ghost,
          nextSpec: validated,
          changed: true,
          selectedItemId: null,
        };
      } catch (error) {
        return invalidEvaluation(
          local.ghost.rect,
          local.ghost.actionLabel,
          formatTownValidationError(error, "Cannot change floor look here"),
        );
      }
    }

    case "door": {
      const targetEdge = resolveToolEdge(tool.edge, edge);
      const rect: TileRect = { x: tile.x, y: tile.y, width: 1, height: 1 };
      const index = getDraftIndex(draft);
      const edgeKey = canonicalEdgeKey(tile.x, tile.y, targetEdge);
      const alreadyDoor = index.doorKeys.has(edgeKey);
      const actionLabel = alreadyDoor ? "Remove door" : "Place door";
      return evaluateSpecEdit(
        rect,
        actionLabel,
        alreadyDoor ? "Cannot remove door here" : "Cannot place door here",
        baseline,
        () =>
          setFreeformDoorEdge(
            draft,
            { x: tile.x, y: tile.y, edge: targetEdge },
            !alreadyDoor,
            { validate: false },
          ),
        { edge: targetEdge },
      );
    }

    case "partition": {
      const targetEdge = resolveToolEdge(tool.edge, edge);
      const rect: TileRect = { x: tile.x, y: tile.y, width: 1, height: 1 };
      const index = getDraftIndex(draft);
      const edgeKey = canonicalEdgeKey(tile.x, tile.y, targetEdge);
      const alreadyPartition = index.explicitWallKeys.has(edgeKey);
      const actionLabel = alreadyPartition ? "Remove partition" : "Place partition";
      return evaluateSpecEdit(
        rect,
        actionLabel,
        alreadyPartition ? "Cannot remove partition here" : "Cannot place partition here",
        baseline,
        () =>
          setFreeformPartitionEdge(
            draft,
            { x: tile.x, y: tile.y, edge: targetEdge },
            !alreadyPartition,
            { validate: false },
          ),
        { edge: targetEdge },
      );
    }

    case "wall": {
      const targetEdge = resolveToolEdge(tool.edge, edge);
      const rect: TileRect = { x: tile.x, y: tile.y, width: 1, height: 1 };
      if (tool.mode === "restyle") {
        return evaluateSpecEdit(
          rect,
          "Restyle wall",
          "Cannot restyle wall here",
          baseline,
          () =>
            setFreeformWallLook(
              draft,
              { x: tile.x, y: tile.y, edge: targetEdge },
              {
                style: tool.style,
                palette: tool.palette ?? null,
              },
            ),
          { edge: targetEdge },
        );
      }
      const index = getDraftIndex(draft);
      const edgeKey = canonicalEdgeKey(tile.x, tile.y, targetEdge);
      const alreadyStoredWall = index.explicitWallKeys.has(edgeKey);
      const actionLabel = alreadyStoredWall
        ? "Erase wall"
        : tool.style === "window"
          ? "Place window wall"
          : "Place wall";
      return evaluateSpecEdit(
        rect,
        actionLabel,
        alreadyStoredWall ? "Cannot erase wall here" : "Cannot place wall here",
        baseline,
        () =>
          setFreeformWallEdge(
            draft,
            { x: tile.x, y: tile.y, edge: targetEdge },
            !alreadyStoredWall,
            {
              kind: "shell",
              style: tool.style,
              ...(tool.palette !== undefined ? { palette: tool.palette } : {}),
              validate: false,
            },
          ),
        { edge: targetEdge },
      );
    }

    case "rotate": {
      const coveringItem = findItemAtTile(draft, tile);
      if (coveringItem === undefined) {
        return invalidEvaluation(
          { x: tile.x, y: tile.y, width: 1, height: 1 },
          "Rotate item",
          "No item to rotate here",
        );
      }
      const itemDef = ITEM_CATALOG[coveringItem.kind];
      const nextFacing = nextClockwiseFacing(coveringItem.facing);
      const nextRect: TileRect = {
        x: coveringItem.origin.x,
        y: coveringItem.origin.y,
        width: coveringItem.footprint.height,
        height: coveringItem.footprint.width,
      };
      const actionLabel = `Rotate ${itemDef.label} (${FACING_SHORT_LABEL[nextFacing]})`;
      return evaluateSpecEdit(
        nextRect,
        actionLabel,
        `Cannot rotate ${itemDef.label.toLowerCase()} here`,
        baseline,
        () => rotateFreeformItem(draft, coveringItem.id),
        { facing: nextFacing },
      );
    }

    case "path": {
      const local = evaluateLocalPathGhost(draft, tile);
      if (!local.ghost.valid) {
        return {
          ghost: local.ghost,
          nextSpec: null,
          changed: false,
          selectedItemId: null,
        };
      }
      if (!local.changed) {
        return {
          ghost: local.ghost,
          nextSpec: draft,
          changed: false,
          selectedItemId: null,
        };
      }
      try {
        const candidate = setFreeformPathTile(draft, tile, true);
        return {
          ghost: local.ghost,
          nextSpec: candidate,
          changed: true,
          selectedItemId: null,
        };
      } catch (error) {
        return invalidEvaluation(
          local.ghost.rect,
          local.ghost.actionLabel,
          formatTownValidationError(error, "Cannot paint path here"),
        );
      }
    }

    case "erase": {
      const coveringItem = findItemAtTile(draft, tile);
      if (coveringItem !== undefined) {
        const itemName = ITEM_CATALOG[coveringItem.kind].label;
        return evaluateSpecEdit(
          itemRect(coveringItem),
          `Remove ${itemName}`,
          "Cannot remove item",
          baseline,
          () => removeFreeformItem(draft, coveringItem.id),
        );
      }

      const coveringRegion = findRegionAtTile(draft, tile);
      if (coveringRegion !== undefined) {
        const regionName = formatRegionLabel(coveringRegion);
        return evaluateSpecEdit(
          coveringRegion.rect,
          `Remove ${regionName}`,
          "Cannot remove room",
          baseline,
          () => removeFreeformRegion(draft, coveringRegion.id),
        );
      }

      const rect: TileRect = { x: tile.x, y: tile.y, width: 1, height: 1 };
      if (!isTileInBounds(tile, draft.cols, draft.rows)) {
        return invalidEvaluation(rect, "Erase", "Outside the map — expand the map first");
      }

      const floor = getFloorAtTile(draft, tile);
      if (isIndoorFloorKind(floor)) {
        return evaluateSpecEdit(
          rect,
          "Erase floor",
          "Cannot erase floor here",
          baseline,
          () => setFreeformFloorTile(draft, tile, "grass"),
        );
      }

      if (!hasPathTile(draft, tile)) {
        return invalidEvaluation(rect, "Erase", "No decor, room, or path tile to erase");
      }

      try {
        const nextSpec = setFreeformPathTile(draft, tile, false);
        return {
          ghost: { rect, valid: true, reason: null, actionLabel: "Erase path" },
          nextSpec,
          changed: true,
          selectedItemId: null,
        };
      } catch (error) {
        return invalidEvaluation(
          rect,
          "Erase path",
          formatTownValidationError(error, "Cannot erase path tile"),
        );
      }
    }

    case "assign": {
      const coveringItem = findItemAtTile(draft, tile);
      if (coveringItem === undefined) {
        return invalidEvaluation(
          { x: tile.x, y: tile.y, width: 1, height: 1 },
          "Assign station",
          "No assignable station here",
        );
      }
      const itemDef = ITEM_CATALOG[coveringItem.kind];
      if (itemDef.role === null) {
        return invalidEvaluation(
          itemRect(coveringItem),
          "Assign station",
          `${itemDef.label} can't be assigned to a bot`,
        );
      }
      return {
        ghost: {
          rect: itemRect(coveringItem),
          valid: true,
          reason: null,
          actionLabel: `Select ${itemDef.label}`,
        },
        nextSpec: draft,
        changed: false,
        selectedItemId: coveringItem.id,
      };
    }

    default: {
      const unreachable: never = tool;
      throw new Error(`Unhandled map editor tool: ${String(unreachable)}`);
    }
  }
}

/**
 * Pure state machine controller for Bot World's Schema 4 map editor.
 * Manages tool selection, Schema 4 room stamping, role-object assignment,
 * live validity evaluation, map expansion, Save, Cancel, and confirmed Reset.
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
    draftNeedsDoor: false,
    selectedItemId: null,
    hoverTile: null,
    hoverEdge: null,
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
    draft: FreeformTownSpec | null,
    baseline: FreeformTownSpec | null,
    tool: MapEditorTool,
    hoverTile: TileCoord | null,
    hoverEdge: CardinalDirection | null,
  ): MapEditGhost | null => {
    if (draft === null || baseline === null || hoverTile === null) {
      return null;
    }
    return evaluateMapHoverAtTile(draft, baseline, tool, hoverTile, hoverEdge);
  };

  const enter = (savedSpec: TownSpec | FreeformTownSpec | null): void => {
    const baseline = toFreeformTownSpec(savedSpec);
    requestToken += 1;
    emit({
      active: true,
      tool: state.tool,
      savedSpec,
      baseline,
      draft: baseline,
      dirty: false,
      draftNeedsDoor: false,
      selectedItemId: null,
      hoverTile: null,
      hoverEdge: null,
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
      draftNeedsDoor: false,
      selectedItemId: null,
      hoverTile: null,
      hoverEdge: null,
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
      ? evaluateHoverGhost(state.draft, state.baseline, tool, state.hoverTile, state.hoverEdge)
      : null;
    emit({
      ...state,
      tool,
      ghost,
      confirmingReset: false,
      error: null,
    });
  };

  const rotatePlacement = (): boolean => {
    if (!state.active || state.saving) {
      return false;
    }
    if (state.tool.kind === "place-item") {
      const currentFacing = state.tool.facing ?? ITEM_CATALOG[state.tool.itemKind].defaultFacing;
      setTool({
        kind: "place-item",
        itemKind: state.tool.itemKind,
        facing: nextClockwiseFacing(currentFacing),
      });
      return true;
    }
    if (state.tool.kind === "place-decor") {
      const currentFacing = state.tool.facing ?? "south";
      setTool({
        kind: "place-decor",
        decorKind: state.tool.decorKind,
        facing: nextClockwiseFacing(currentFacing),
      });
      return true;
    }
    return false;
  };

  const hover = (tile: TileCoord | null, edge: CardinalDirection | null = null): void => {
    if (!state.active) {
      return;
    }
    const nextEdge = tile === null ? null : edge;
    if (tilesEqual(state.hoverTile, tile) && state.hoverEdge === nextEdge) {
      return;
    }
    const ghost = evaluateHoverGhost(state.draft, state.baseline, state.tool, tile, nextEdge);
    emit({
      ...state,
      hoverTile: tile === null ? null : { x: tile.x, y: tile.y },
      hoverEdge: nextEdge,
      ghost,
    });
  };

  const shouldDragPaintTile = (tile: TileCoord): boolean => {
    if (!state.active || state.saving || state.draft === null) {
      return false;
    }
    if (
      state.tool.kind === "path" ||
      state.tool.kind === "floor" ||
      state.tool.kind === "floor-look"
    ) {
      return true;
    }
    if (state.tool.kind === "erase") {
      return (
        findItemAtTile(state.draft, tile) === undefined &&
        findRegionAtTile(state.draft, tile) === undefined
      );
    }
    return false;
  };

  const applyAt = (
    tile: TileCoord,
    mode: "click" | "drag" = "click",
    edge?: CardinalDirection,
  ): boolean => {
    if (!state.active || state.saving || state.draft === null || state.baseline === null) {
      return false;
    }
    if (mode === "drag") {
      if (
        state.tool.kind === "place-room" ||
        state.tool.kind === "place-item" ||
        state.tool.kind === "place-decor" ||
        state.tool.kind === "door" ||
        state.tool.kind === "partition" ||
        state.tool.kind === "wall" ||
        state.tool.kind === "rotate" ||
        state.tool.kind === "assign"
      ) {
        return false;
      }
      if (
        state.tool.kind === "erase" &&
        (findItemAtTile(state.draft, tile) !== undefined ||
          findRegionAtTile(state.draft, tile) !== undefined)
      ) {
        return false;
      }
    }

    const resolvedEdge = edge ?? state.hoverEdge ?? undefined;
    const evaluation = evaluateMapEditAtTile(
      state.draft,
      state.baseline,
      state.tool,
      tile,
      resolvedEdge,
    );
    const nextHoverEdge = resolvedEdge ?? null;
    if (state.tool.kind === "assign") {
      if (!evaluation.ghost.valid || evaluation.selectedItemId === null) {
        emit({
          ...state,
          hoverTile: { x: tile.x, y: tile.y },
          hoverEdge: nextHoverEdge,
          ghost: evaluation.ghost,
        });
        return false;
      }
      emit({
        ...state,
        selectedItemId: evaluation.selectedItemId,
        hoverTile: { x: tile.x, y: tile.y },
        hoverEdge: nextHoverEdge,
        ghost: evaluation.ghost,
        confirmingReset: false,
        error: null,
      });
      return true;
    }

    if (!evaluation.ghost.valid || !evaluation.changed || evaluation.nextSpec === null) {
      emit({
        ...state,
        hoverTile: { x: tile.x, y: tile.y },
        hoverEdge: nextHoverEdge,
        ghost: evaluation.ghost,
      });
      return false;
    }

    const nextDraft = evaluation.nextSpec;
    const nextHover = { x: tile.x, y: tile.y };
    const nextGhost = evaluateHoverGhost(
      nextDraft,
      state.baseline,
      state.tool,
      nextHover,
      nextHoverEdge,
    );
    const nextSelectedItemId =
      state.selectedItemId !== null &&
      nextDraft.items.some((item) => item.id === state.selectedItemId)
        ? state.selectedItemId
        : null;
    const nextNeedsDoor =
      evaluation.needsDoor !== undefined ? evaluation.needsDoor : state.draftNeedsDoor;
    emit({
      ...state,
      draft: nextDraft,
      dirty: true,
      draftNeedsDoor: nextNeedsDoor,
      selectedItemId: nextSelectedItemId,
      hoverTile: nextHover,
      hoverEdge: nextHoverEdge,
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
    buildCandidate: (draft: FreeformTownSpec) => FreeformTownSpec,
    fallbackError: string,
  ): boolean => {
    if (!state.active || state.saving || state.draft === null || state.baseline === null) {
      return false;
    }
    let candidate: FreeformTownSpec;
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
    const nextGhost = evaluateHoverGhost(
      nextDraft,
      state.baseline,
      state.tool,
      state.hoverTile,
      state.hoverEdge,
    );
    const nextSelectedItemId =
      state.selectedItemId !== null &&
      nextDraft.items.some((item) => item.id === state.selectedItemId)
        ? state.selectedItemId
        : null;
    emit({
      ...state,
      draft: nextDraft,
      dirty: true,
      draftNeedsDoor: false,
      selectedItemId: nextSelectedItemId,
      ghost: nextGhost,
      confirmingReset: false,
      error: null,
    });
    options.onPreviewSpec?.(nextDraft);
    return true;
  };

  const selectItem = (itemId: string | null): boolean => {
    if (!state.active || state.saving || state.draft === null) {
      return false;
    }
    if (itemId === null) {
      if (state.selectedItemId !== null || state.error !== null) {
        emit({ ...state, selectedItemId: null, error: null });
      }
      return true;
    }
    const item = state.draft.items.find((candidate) => candidate.id === itemId);
    if (item === undefined || ITEM_CATALOG[item.kind].role === null) {
      return failMutation(
        item !== undefined
          ? `${ITEM_CATALOG[item.kind].label} can't be assigned to a bot`
          : "That station is no longer on the map",
      );
    }
    emit({
      ...state,
      selectedItemId: item.id,
      confirmingReset: false,
      error: null,
    });
    return true;
  };

  const assignItem = (itemId: string, botId: string | null): boolean => {
    if (!state.active || state.saving || state.draft === null || state.baseline === null) {
      return false;
    }
    const existingItem = state.draft.items.find((item) => item.id === itemId);
    if (
      existingItem !== undefined &&
      ITEM_CATALOG[existingItem.kind].role !== null &&
      existingItem.assignedBotId === (botId ?? undefined)
    ) {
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
      (draft) => assignItemBot(draft, itemId, botId),
      "Can't assign that station",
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
      (draft) => expandFreeformTown(draft, direction, amount),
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
    runPersist: () => Promise<TownSpec | FreeformTownSpec>,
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

    let saved: FreeformTownSpec;
    try {
      saved = toFreeformTownSpec(await runPersist());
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
    if (!state.active || state.saving || state.draft === null || state.baseline === null) {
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
    const checked = validateCandidateSpec(state.draft, state.baseline, "Unable to save town");
    if (!checked.ok) {
      return failMutation(checked.reason);
    }
    const draftToSave = checked.spec;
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

  const handleKeyDown = (key: string, keyOptions?: HandleKeyDownOptions): boolean => {
    if (!state.active || state.saving) {
      return false;
    }
    if (key === "Escape") {
      cancel();
      return true;
    }
    if (
      (key === "r" || key === "R") &&
      keyOptions?.isTypingTarget !== true &&
      keyOptions?.ctrlKey !== true &&
      keyOptions?.metaKey !== true &&
      keyOptions?.altKey !== true
    ) {
      return rotatePlacement();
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
    rotatePlacement,
    hover,
    shouldDragPaintTile,
    applyAt,
    selectItem,
    assignItem,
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

  const swatchColorRules = FLOOR_COLOR_SWATCHES.map(
    (swatch) =>
      `.bw-map-floor-swatch[data-floor-color="${swatch.hex}"] {\n  background: ${swatch.hex};\n  color: ${swatch.lightText ? "#f8fafc" : "#0f172a"};\n}`,
  ).join("\n");

  return `
.bw-map-toolbar {
  position: fixed;
  right: 56px;
  bottom: 10px;
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 8px;
  font-family: system-ui, -apple-system, sans-serif;
}
.bw-map-toggle {
  height: 30px;
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid ${border};
  background: rgba(15, 23, 42, 0.92);
  color: ${text};
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.25;
  white-space: nowrap;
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
  display: flex;
  flex-direction: column;
  width: 280px;
  max-height: calc(100vh - var(--bw-footer-height, 0px) - 32px);
  overflow: hidden;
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
  flex: 0 0 auto;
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
.bw-map-tablist {
  flex: 0 0 auto;
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
  margin-bottom: 10px;
  padding-bottom: 8px;
  border-bottom: 1px solid ${border};
}
.bw-map-tab {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 4px;
  border-radius: 6px;
  border: 1px solid ${border};
  background: ${worldBg};
  color: ${muted};
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  text-align: center;
  cursor: pointer;
}
.bw-map-tab:hover {
  border-color: ${muted};
  color: ${text};
}
.bw-map-tab[aria-selected="true"] {
  border-color: ${accent};
  background: rgba(56, 189, 248, 0.2);
  color: #e0f2fe;
  font-weight: 700;
  box-shadow: inset 0 -2px 0 ${accent};
}
.bw-map-tabpanels {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding-right: 2px;
}
.bw-map-tabpanel[hidden] {
  display: none;
}
.bw-map-tab-hint {
  margin: 0 0 8px;
  font-size: 11px;
  line-height: 1.35;
  color: ${muted};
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
  grid-template-columns: repeat(2, 1fr);
  gap: 6px;
}
.bw-map-palette {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 5px;
}
.bw-map-item-group + .bw-map-item-group {
  margin-top: 8px;
}
.bw-map-item-category {
  margin: 0 0 4px;
  font-size: 10px;
  font-weight: 600;
  color: ${muted};
}
.bw-map-footer {
  flex: 0 0 auto;
  margin-top: 8px;
  padding-top: 10px;
  border-top: 1px solid ${border};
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
.bw-map-stations-filter {
  width: 100%;
  box-sizing: border-box;
  margin-bottom: 6px;
  padding: 4px 6px;
  border-radius: 6px;
  border: 1px solid ${border};
  background: ${worldBg};
  color: ${text};
  font: inherit;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.bw-map-stations-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.bw-map-station-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 2px 3px;
  border-radius: 5px;
  border: 1px solid transparent;
}
.bw-map-station-row[data-selected="true"] {
  border-color: ${accent};
  background: rgba(56, 189, 248, 0.14);
}
.bw-map-station-label {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 600;
  color: ${text};
}
.bw-map-station-select {
  flex: 0 0 132px;
  max-width: 132px;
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
.bw-map-station-select:hover:not(:disabled),
.bw-map-stations-filter:hover:not(:disabled) {
  border-color: ${muted};
}
.bw-map-station-select:disabled,
.bw-map-stations-filter:disabled {
  opacity: 0.55;
  cursor: default;
}
.bw-map-stations-empty {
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
.bw-map-rotate-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-top: 6px;
}
.bw-map-rotate-facing {
  flex: 0 0 auto;
  font-size: 11px;
  font-weight: 600;
  color: ${muted};
}
.bw-map-rotate-btn {
  flex: 1 1 auto;
  justify-content: center;
}
.bw-map-wall-options-row {
  margin-top: 6px;
}
.bw-map-wall-palette-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
}
.bw-map-wall-palette-select {
  flex: 1 1 auto;
  min-width: 0;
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
.bw-map-wall-palette-select:hover:not(:disabled) {
  border-color: ${muted};
}
.bw-map-wall-palette-select:disabled {
  opacity: 0.55;
  cursor: default;
}
.bw-map-floor-swatches {
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  gap: 5px;
  margin-top: 6px;
}
.bw-map-floor-swatch {
  height: 26px;
  padding: 0;
  border-radius: 6px;
  border: 2px solid rgba(15, 23, 42, 0.75);
  box-shadow: inset 0 0 0 1px rgba(248, 250, 252, 0.25);
  font: inherit;
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.bw-map-floor-swatch:hover:not(:disabled) {
  border-color: ${muted};
}
.bw-map-floor-swatch[aria-pressed="true"] {
  border-color: #f8fafc;
  box-shadow: 0 0 0 1px ${accent};
}
.bw-map-floor-swatch:disabled {
  opacity: 0.55;
  cursor: default;
}
${swatchColorRules}
.bw-map-floor-hex-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
}
.bw-map-floor-hex-input {
  flex: 1 1 auto;
  min-width: 0;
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
.bw-map-floor-hex-input[aria-invalid="true"] {
  border-color: ${danger};
}
.bw-map-floor-hex-input:disabled {
  opacity: 0.55;
  cursor: default;
}
.bw-map-floor-hex-error {
  margin: 4px 0 0;
  font-size: 11px;
  line-height: 1.3;
  color: #fecaca;
}
.bw-map-floor-hex-error[hidden] {
  display: none;
}
.bw-map-floor-default-row {
  margin-top: 6px;
}
.bw-map-floor-default-btn {
  justify-content: center;
}
.bw-map-reset-row {
  margin-top: 6px;
}
.bw-map-reset-row .bw-map-action-btn {
  width: 100%;
}
.bw-map-toggle:focus-visible,
.bw-map-editor-close:focus-visible,
.bw-map-tab:focus-visible,
.bw-map-tool-btn:focus-visible,
.bw-map-stations-filter:focus-visible,
.bw-map-station-select:focus-visible,
.bw-map-wall-palette-select:focus-visible,
.bw-map-floor-swatch:focus-visible,
.bw-map-floor-hex-input:focus-visible,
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
    const edgeSuffix = state.ghost.edge !== undefined ? ` ${state.ghost.edge}` : "";
    if (state.ghost.valid) {
      return { kind: "valid", text: `✓ ${state.ghost.actionLabel} at ${coord}${edgeSuffix}` };
    }
    return {
      kind: "invalid",
      text: `✕ ${state.ghost.reason ?? "Invalid placement"}`,
    };
  }
  if (state.draftNeedsDoor) {
    return {
      kind: "hint",
      text: "Add a door on a boundary edge to connect new indoor space before saving.",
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
    case "place-item": {
      const def = ITEM_CATALOG[state.tool.itemKind];
      const facing = state.tool.facing ?? def.defaultFacing;
      const footprint = footprintForItemFacing(state.tool.itemKind, facing);
      return {
        kind: "hint",
        text: `Click map to place ${def.label} (${formatFootprint(footprint)}, ${FACING_SHORT_LABEL[facing]}). Press R to rotate.`,
      };
    }
    case "place-decor": {
      const label = decorLabel(state.tool.decorKind);
      return {
        kind: "hint",
        text: `Click map to place ${label} (${formatFootprint(ONE_BY_ONE_FOOTPRINT)}). Drag to pan.`,
      };
    }
    case "floor": {
      const label = floorLabel(state.tool.floorKind);
      return {
        kind: "hint",
        text:
          state.tool.floorKind === "grass"
            ? "Click or drag on the map to erase floor back to grass."
            : `Click or drag on the map to paint ${label} floor.`,
      };
    }
    case "floor-look": {
      if (state.tool.mode === "clear") {
        return {
          kind: "hint",
          text: "Click or drag on the map to reset floor look to default.",
        };
      }
      const normalized =
        state.tool.color !== undefined ? normalizeHexColor(state.tool.color) : undefined;
      if (state.tool.color !== undefined && normalized === undefined) {
        return {
          kind: "invalid",
          text: `✕ ${INVALID_FLOOR_HEX_REASON}`,
        };
      }
      const paintLabel = formatFloorLookPaintLabel(state.tool.material, normalized).toLowerCase();
      return {
        kind: "hint",
        text: `Click or drag on the map to ${paintLabel} without changing room kind.`,
      };
    }
    case "door":
      return {
        kind: "hint",
        text: "Click any wall edge on the map to place or remove a door.",
      };
    case "partition":
      return {
        kind: "hint",
        text: "Click an interior edge between indoor tiles to place or remove a partition.",
      };
    case "wall":
      return {
        kind: "hint",
        text:
          state.tool.mode === "restyle"
            ? "Click any existing wall edge to apply the selected style and palette."
            : "Click any tile edge on the map to place or erase a wall segment.",
      };
    case "rotate":
      return {
        kind: "hint",
        text: "Click any placed item on the map to rotate it 90° clockwise.",
      };
    case "path":
      return { kind: "hint", text: "Click or drag on the map to paint path tiles." };
    case "erase":
      return {
        kind: "hint",
        text: "Click an item or room to remove it, or click/drag to erase floor or path tiles.",
      };
    case "assign":
      return {
        kind: "hint",
        text: "Click any station object on the map (bed, desk, bench, shelf…) to assign a bot.",
      };
    default: {
      const unreachable: never = state.tool;
      throw new Error(`Unhandled tool: ${String(unreachable)}`);
    }
  }
}

interface AssignableStationEntry {
  readonly item: PlacedItem;
  readonly role: ItemRoleKind;
  readonly displayName: string;
}

function buildAssignableStations(draft: FreeformTownSpec | null): readonly AssignableStationEntry[] {
  if (draft === null) {
    return [];
  }
  const regions = draft.regions ?? [];
  const roleItems = draft.items.filter((item) => ITEM_CATALOG[item.kind].role !== null);

  const regionForItem = (item: PlacedItem): LabeledRegionSpec | undefined =>
    regions.find((region) => isTileInRect(item.origin, region.rect));

  const regionLabelCount = new Map<string, number>();
  for (const region of regions) {
    const label = formatRegionLabel(region);
    regionLabelCount.set(label, (regionLabelCount.get(label) ?? 0) + 1);
  }

  const formatUniqueRegionName = (region: LabeledRegionSpec): string => {
    const label = formatRegionLabel(region);
    return (regionLabelCount.get(label) ?? 0) > 1
      ? `${label} (${region.rect.x}, ${region.rect.y})`
      : label;
  };

  // Group items by (regionId ?? "", kind) in reading order to assign stable #1, #2 labels.
  const groups = new Map<string, PlacedItem[]>();
  const regionByItemId = new Map<string, LabeledRegionSpec | undefined>();
  for (const item of roleItems) {
    const region = regionForItem(item);
    regionByItemId.set(item.id, region);
    const groupKey = `${region?.id ?? ""}\0${item.kind}`;
    const list = groups.get(groupKey);
    if (list !== undefined) {
      list.push(item);
    } else {
      groups.set(groupKey, [item]);
    }
  }

  const indexInGroupById = new Map<string, { readonly index: number; readonly total: number }>();
  for (const list of groups.values()) {
    const sorted = [...list].sort(
      (a, b) => a.origin.y - b.origin.y || a.origin.x - b.origin.x || a.id.localeCompare(b.id),
    );
    for (let i = 0; i < sorted.length; i += 1) {
      const entry = sorted[i];
      if (entry !== undefined) {
        indexInGroupById.set(entry.id, { index: i + 1, total: sorted.length });
      }
    }
  }

  const entries: AssignableStationEntry[] = [];
  for (const item of roleItems) {
    const def = ITEM_CATALOG[item.kind];
    if (def.role === null) {
      continue;
    }
    const region = regionByItemId.get(item.id);
    const groupMeta = indexInGroupById.get(item.id) ?? { index: 1, total: 1 };
    let displayName: string;
    if (region !== undefined) {
      const regionName = formatUniqueRegionName(region);
      displayName =
        groupMeta.total === 1
          ? `${regionName} · ${def.label}`
          : `${regionName} · ${def.label} #${groupMeta.index}`;
    } else {
      displayName = `${def.label} (${item.origin.x}, ${item.origin.y})`;
    }
    entries.push({ item, role: def.role, displayName });
  }

  entries.sort((a, b) => {
    const roleDiff = (ROLE_ORDER_INDEX.get(a.role) ?? 99) - (ROLE_ORDER_INDEX.get(b.role) ?? 99);
    if (roleDiff !== 0) {
      return roleDiff;
    }
    return a.displayName.localeCompare(b.displayName) || a.item.id.localeCompare(b.item.id);
  });

  return entries;
}

type StationFilterValue = "all" | "assigned" | ItemRoleKind;

function computeStationsSectionKey(
  active: boolean,
  filter: StationFilterValue,
  selectedItemId: string | null,
  stations: readonly AssignableStationEntry[],
  roster: readonly AssignableBot[],
): string {
  if (!active) {
    return "inactive";
  }
  const stationsPart = stations
    .map(
      (entry) =>
        `${entry.item.id}\0${entry.role}\0${entry.displayName}\0${entry.item.assignedBotId ?? ""}`,
    )
    .join("\n");
  const rosterPart = roster.map((bot) => `${bot.id}\0${bot.name}`).join("\n");
  return `active\n${filter}\n${selectedItemId ?? ""}\n${stationsPart}\n--\n${rosterPart}`;
}

type MapEditorTabId = "rooms" | "placements" | "assign";

interface MapEditorTabDef {
  readonly id: MapEditorTabId;
  readonly label: string;
  readonly tabId: string;
  readonly panelId: string;
}

const MAP_EDITOR_TABS: readonly MapEditorTabDef[] = [
  { id: "rooms", label: "Rooms", tabId: "bw-map-tab-rooms", panelId: "bw-map-tabpanel-rooms" },
  {
    id: "placements",
    label: "Placements",
    tabId: "bw-map-tab-placements",
    panelId: "bw-map-tabpanel-placements",
  },
  { id: "assign", label: "Assign", tabId: "bw-map-tab-assign", panelId: "bw-map-tabpanel-assign" },
];

/**
 * Mounts the browser-only Schema 4 map editor toolbar ("Edit map" toggle) and floating
 * edit panel into `host`, styled to match the avatar editor.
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

  const tabList = doc.createElement("div");
  tabList.className = "bw-map-tablist";
  tabList.setAttribute("role", "tablist");
  tabList.setAttribute("aria-label", "Map editor sections");

  const tabPanelsWrap = doc.createElement("div");
  tabPanelsWrap.className = "bw-map-tabpanels";

  let activeTab: MapEditorTabId = "rooms";
  const tabButtons = new Map<MapEditorTabId, TButton>();
  const tabPanels = new Map<MapEditorTabId, TElement>();
  const tabListeners: {
    readonly button: TButton;
    readonly onClick: () => void;
    readonly onKeyDown: (event: EditorKeyEvent) => void;
  }[] = [];

  const setActiveTab = (nextTab: MapEditorTabId): void => {
    activeTab = nextTab;
    for (const def of MAP_EDITOR_TABS) {
      const selected = def.id === activeTab;
      const tabBtn = tabButtons.get(def.id);
      if (tabBtn !== undefined) {
        tabBtn.setAttribute("aria-selected", selected ? "true" : "false");
        tabBtn.setAttribute("tabindex", selected ? "0" : "-1");
      }
      const tabPanel = tabPanels.get(def.id);
      if (tabPanel !== undefined) {
        tabPanel.hidden = !selected;
      }
    }
  };

  for (let index = 0; index < MAP_EDITOR_TABS.length; index += 1) {
    const def = MAP_EDITOR_TABS[index];
    if (def === undefined) {
      continue;
    }
    const tabBtn = doc.createElement("button");
    tabBtn.type = "button";
    tabBtn.id = def.tabId;
    tabBtn.className = "bw-map-tab";
    tabBtn.setAttribute("role", "tab");
    tabBtn.setAttribute("data-tab", def.id);
    tabBtn.setAttribute("aria-controls", def.panelId);
    tabBtn.textContent = def.label;

    const tabPanel = doc.createElement("div");
    tabPanel.id = def.panelId;
    tabPanel.className = "bw-map-tabpanel";
    tabPanel.setAttribute("role", "tabpanel");
    tabPanel.setAttribute("data-tabpanel", def.id);
    tabPanel.setAttribute("aria-labelledby", def.tabId);

    const onTabClick = (): void => {
      setActiveTab(def.id);
    };
    const onTabKeyDown = (event: EditorKeyEvent): void => {
      let nextIndex: number | null = null;
      if (event.key === "ArrowRight") {
        nextIndex = (index + 1) % MAP_EDITOR_TABS.length;
      } else if (event.key === "ArrowLeft") {
        nextIndex = (index - 1 + MAP_EDITOR_TABS.length) % MAP_EDITOR_TABS.length;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = MAP_EDITOR_TABS.length - 1;
      }
      if (nextIndex === null) {
        return;
      }
      const targetDef = MAP_EDITOR_TABS[nextIndex];
      if (targetDef === undefined) {
        return;
      }
      event.preventDefault();
      setActiveTab(targetDef.id);
      tabButtons.get(targetDef.id)?.focus();
    };

    tabBtn.addEventListener("click", onTabClick);
    tabBtn.addEventListener("keydown", onTabKeyDown);
    tabListeners.push({ button: tabBtn, onClick: onTabClick, onKeyDown: onTabKeyDown });
    tabButtons.set(def.id, tabBtn);
    tabPanels.set(def.id, tabPanel);
    tabList.appendChild(tabBtn);
    tabPanelsWrap.appendChild(tabPanel);
  }

  setActiveTab("rooms");
  panel.appendChild(tabList);
  panel.appendChild(tabPanelsWrap);

  const roomsPanel = tabPanels.get("rooms");
  const placementsPanel = tabPanels.get("placements");
  const assignPanel = tabPanels.get("assign");
  if (roomsPanel === undefined || placementsPanel === undefined || assignPanel === undefined) {
    throw new Error("Map editor tabs failed to initialize");
  }

  const toolsFieldset = doc.createElement("fieldset");
  toolsFieldset.className = "bw-map-section";
  const toolsLegend = doc.createElement("legend");
  toolsLegend.className = "bw-map-section-legend";
  toolsLegend.textContent = "Tools";
  toolsFieldset.appendChild(toolsLegend);

  const toolRow = doc.createElement("div");
  toolRow.className = "bw-map-tool-row";

  const doorButton = doc.createElement("button");
  doorButton.type = "button";
  doorButton.className = "bw-map-tool-btn";
  doorButton.setAttribute("data-tool", "door");
  doorButton.setAttribute("aria-pressed", "false");
  doorButton.textContent = "Door";

  const eraseButton = doc.createElement("button");
  eraseButton.type = "button";
  eraseButton.className = "bw-map-tool-btn";
  eraseButton.setAttribute("data-tool", "erase");
  eraseButton.setAttribute("aria-pressed", "false");
  eraseButton.textContent = "Erase";

  const partitionButton = doc.createElement("button");
  partitionButton.type = "button";
  partitionButton.className = "bw-map-tool-btn";
  partitionButton.setAttribute("data-tool", "partition");
  partitionButton.setAttribute("aria-pressed", "false");
  partitionButton.textContent = "Partition";

  const pathButton = doc.createElement("button");
  pathButton.type = "button";
  pathButton.className = "bw-map-tool-btn";
  pathButton.setAttribute("data-tool", "path");
  pathButton.setAttribute("aria-pressed", "false");
  pathButton.textContent = "Path";

  const rotateToolButton = doc.createElement("button");
  rotateToolButton.type = "button";
  rotateToolButton.className = "bw-map-tool-btn";
  rotateToolButton.setAttribute("data-tool", "rotate");
  rotateToolButton.setAttribute("aria-pressed", "false");
  rotateToolButton.textContent = "Rotate";

  const assignButton = doc.createElement("button");
  assignButton.type = "button";
  assignButton.className = "bw-map-tool-btn";
  assignButton.setAttribute("data-tool", "assign");
  assignButton.setAttribute("aria-pressed", "false");
  assignButton.textContent = "Assign";

  toolRow.appendChild(doorButton);
  toolRow.appendChild(eraseButton);
  toolRow.appendChild(partitionButton);
  toolRow.appendChild(pathButton);
  toolRow.appendChild(rotateToolButton);
  toolsFieldset.appendChild(toolRow);

  const rotatePlacementRow = doc.createElement("div");
  rotatePlacementRow.className = "bw-map-rotate-row";

  const placementFacingEl = doc.createElement("span");
  placementFacingEl.className = "bw-map-rotate-facing";
  placementFacingEl.setAttribute("data-placement-facing", "");
  placementFacingEl.textContent = "Facing: —";

  const rotatePlacementButton = doc.createElement("button");
  rotatePlacementButton.type = "button";
  rotatePlacementButton.className = "bw-map-tool-btn bw-map-rotate-btn";
  rotatePlacementButton.setAttribute("data-action", "rotate-placement");
  rotatePlacementButton.setAttribute("aria-label", "Rotate placement clockwise (R)");
  rotatePlacementButton.textContent = "Rotate (R)";

  rotatePlacementRow.appendChild(placementFacingEl);
  rotatePlacementRow.appendChild(rotatePlacementButton);
  toolsFieldset.appendChild(rotatePlacementRow);
  placementsPanel.appendChild(toolsFieldset);

  let selectedWallStyle: WallEdgeStyle = DEFAULT_WALL_STYLE;
  let selectedWallPalette: WallPaletteKey | undefined;

  const wallsFieldset = doc.createElement("fieldset");
  wallsFieldset.className = "bw-map-section";
  const wallsLegend = doc.createElement("legend");
  wallsLegend.className = "bw-map-section-legend";
  wallsLegend.textContent = "Walls";
  wallsFieldset.appendChild(wallsLegend);

  const wallModeRow = doc.createElement("div");
  wallModeRow.className = "bw-map-tool-row";
  wallModeRow.setAttribute("role", "group");
  wallModeRow.setAttribute("aria-label", "Wall tool mode");

  const wallButton = doc.createElement("button");
  wallButton.type = "button";
  wallButton.className = "bw-map-tool-btn";
  wallButton.setAttribute("data-tool", "wall");
  wallButton.setAttribute("data-wall-mode", "place");
  wallButton.setAttribute("aria-pressed", "false");
  wallButton.textContent = "Wall";

  const wallRestyleButton = doc.createElement("button");
  wallRestyleButton.type = "button";
  wallRestyleButton.className = "bw-map-tool-btn";
  wallRestyleButton.setAttribute("data-tool", "wall-restyle");
  wallRestyleButton.setAttribute("data-wall-mode", "restyle");
  wallRestyleButton.setAttribute("aria-pressed", "false");
  wallRestyleButton.textContent = "Restyle";

  wallModeRow.appendChild(wallButton);
  wallModeRow.appendChild(wallRestyleButton);
  wallsFieldset.appendChild(wallModeRow);

  const wallStyleRow = doc.createElement("div");
  wallStyleRow.className = "bw-map-tool-row bw-map-wall-options-row";
  wallStyleRow.setAttribute("role", "group");
  wallStyleRow.setAttribute("aria-label", "Wall style");

  const wallBlankButton = doc.createElement("button");
  wallBlankButton.type = "button";
  wallBlankButton.className = "bw-map-tool-btn";
  wallBlankButton.setAttribute("data-wall-style", "blank");
  wallBlankButton.setAttribute("aria-pressed", "true");
  wallBlankButton.textContent = "Blank";

  const wallWindowButton = doc.createElement("button");
  wallWindowButton.type = "button";
  wallWindowButton.className = "bw-map-tool-btn";
  wallWindowButton.setAttribute("data-wall-style", "window");
  wallWindowButton.setAttribute("aria-pressed", "false");
  wallWindowButton.textContent = "Window";

  wallStyleRow.appendChild(wallBlankButton);
  wallStyleRow.appendChild(wallWindowButton);
  wallsFieldset.appendChild(wallStyleRow);

  const wallPaletteRow = doc.createElement("div");
  wallPaletteRow.className = "bw-map-wall-palette-row";

  const wallPaletteLabel = doc.createElement("label");
  wallPaletteLabel.className = "bw-map-expand-label";
  wallPaletteLabel.setAttribute("for", "bw-map-wall-palette");
  wallPaletteLabel.textContent = "Palette";

  const wallPaletteSelect = doc.createElement("select");
  wallPaletteSelect.id = "bw-map-wall-palette";
  wallPaletteSelect.className = "bw-map-wall-palette-select";
  wallPaletteSelect.setAttribute("data-wall-palette", "true");
  wallPaletteSelect.setAttribute("aria-label", "Wall palette");

  const defaultWallPaletteOpt = doc.createElement("option");
  defaultWallPaletteOpt.value = "";
  defaultWallPaletteOpt.textContent = "Default";
  wallPaletteSelect.appendChild(defaultWallPaletteOpt);

  for (const paletteKey of WALL_PALETTE_KEYS) {
    const opt = doc.createElement("option");
    opt.value = paletteKey;
    opt.textContent = WALL_PALETTE_LABELS[paletteKey];
    wallPaletteSelect.appendChild(opt);
  }
  wallPaletteSelect.value = "";

  wallPaletteRow.appendChild(wallPaletteLabel);
  wallPaletteRow.appendChild(wallPaletteSelect);
  wallsFieldset.appendChild(wallPaletteRow);
  placementsPanel.appendChild(wallsFieldset);

  const floorFieldset = doc.createElement("fieldset");
  floorFieldset.className = "bw-map-section";
  const floorLegend = doc.createElement("legend");
  floorLegend.className = "bw-map-section-legend";
  floorLegend.textContent = "Floors";
  floorFieldset.appendChild(floorLegend);

  const floorGrid = doc.createElement("div");
  floorGrid.className = "bw-map-palette";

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

  const floorButtons = new Map<PaintableFloorKind, TButton>();
  for (const entry of EDITOR_FLOOR_PALETTE) {
    const button = createPaletteButton(
      "data-floor-kind",
      entry.kind,
      entry.label,
      entry.footprint,
      () => {
        controller.setTool({ kind: "floor", floorKind: entry.kind });
      },
    );
    floorButtons.set(entry.kind, button);
    floorGrid.appendChild(button);
  }
  floorFieldset.appendChild(floorGrid);
  placementsPanel.appendChild(floorFieldset);

  let selectedFloorMaterial: FloorMaterial | undefined;
  let selectedFloorColor: string | undefined;
  let invalidFloorHex: string | null = null;

  const buildFloorLookPaintTool = (): FloorLookTool => {
    const colorValue = invalidFloorHex !== null ? invalidFloorHex : selectedFloorColor;
    return {
      kind: "floor-look",
      mode: "paint",
      ...(selectedFloorMaterial !== undefined ? { material: selectedFloorMaterial } : {}),
      ...(colorValue !== undefined ? { color: colorValue } : {}),
    };
  };

  const floorLookFieldset = doc.createElement("fieldset");
  floorLookFieldset.className = "bw-map-section";
  const floorLookLegend = doc.createElement("legend");
  floorLookLegend.className = "bw-map-section-legend";
  floorLookLegend.textContent = "Floor look";
  floorLookFieldset.appendChild(floorLookLegend);

  const floorMaterialRow = doc.createElement("div");
  floorMaterialRow.className = "bw-map-tool-row";
  floorMaterialRow.setAttribute("role", "group");
  floorMaterialRow.setAttribute("aria-label", "Floor material");

  const floorMaterialButtons = new Map<FloorMaterial, TButton>();
  for (const material of FLOOR_MATERIALS) {
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "bw-map-tool-btn";
    button.setAttribute("data-floor-material", material);
    button.setAttribute("aria-pressed", "false");
    button.textContent = FLOOR_MATERIAL_LABELS[material];

    const onMaterialClick = (): void => {
      const current = controller.getState().tool;
      if (
        current.kind === "floor-look" &&
        current.mode === "paint" &&
        current.material === material &&
        selectedFloorColor !== undefined &&
        invalidFloorHex === null
      ) {
        selectedFloorMaterial = undefined;
      } else {
        selectedFloorMaterial = material;
      }
      controller.setTool(buildFloorLookPaintTool());
    };
    button.addEventListener("click", onMaterialClick);
    paletteClickListeners.push({ button, listener: onMaterialClick });
    floorMaterialButtons.set(material, button);
    floorMaterialRow.appendChild(button);
  }
  floorLookFieldset.appendChild(floorMaterialRow);

  const floorSwatchesRow = doc.createElement("div");
  floorSwatchesRow.className = "bw-map-floor-swatches";
  floorSwatchesRow.setAttribute("role", "group");
  floorSwatchesRow.setAttribute("aria-label", "Floor color swatches");

  const floorHexRow = doc.createElement("div");
  floorHexRow.className = "bw-map-floor-hex-row";

  const floorHexLabel = doc.createElement("label");
  floorHexLabel.className = "bw-map-expand-label";
  floorHexLabel.setAttribute("for", "bw-map-floor-hex");
  floorHexLabel.textContent = "Hex";

  const floorHexInput = doc.createElement("input");
  floorHexInput.id = "bw-map-floor-hex";
  floorHexInput.className = "bw-map-floor-hex-input";
  floorHexInput.type = "text";
  floorHexInput.value = "";
  floorHexInput.setAttribute("data-floor-hex", "true");
  floorHexInput.setAttribute("placeholder", "#a8825a");
  floorHexInput.setAttribute("maxlength", "7");
  floorHexInput.setAttribute("aria-label", "Floor hex color");
  floorHexInput.setAttribute("aria-invalid", "false");
  floorHexInput.setAttribute("aria-describedby", "bw-map-floor-hex-error");

  const floorHexErrorEl = doc.createElement("p");
  floorHexErrorEl.id = "bw-map-floor-hex-error";
  floorHexErrorEl.className = "bw-map-floor-hex-error";
  floorHexErrorEl.setAttribute("role", "status");
  floorHexErrorEl.setAttribute("aria-live", "polite");
  floorHexErrorEl.hidden = true;

  const floorSwatchButtons = new Map<string, TButton>();
  for (const swatch of FLOOR_COLOR_SWATCHES) {
    const button = doc.createElement("button");
    button.type = "button";
    button.className = "bw-map-floor-swatch";
    button.setAttribute("data-floor-color", swatch.hex);
    button.setAttribute("aria-label", `${swatch.label} (${swatch.hex})`);
    button.setAttribute("title", `${swatch.label} (${swatch.hex})`);
    button.setAttribute("aria-pressed", "false");
    button.textContent = "";

    const onSwatchClick = (): void => {
      const current = controller.getState().tool;
      if (
        current.kind === "floor-look" &&
        current.mode === "paint" &&
        selectedFloorMaterial !== undefined &&
        invalidFloorHex === null &&
        selectedFloorColor === swatch.hex
      ) {
        selectedFloorColor = undefined;
        floorHexInput.value = "";
      } else {
        selectedFloorColor = swatch.hex;
        invalidFloorHex = null;
        floorHexInput.value = swatch.hex;
      }
      controller.setTool(buildFloorLookPaintTool());
    };
    button.addEventListener("click", onSwatchClick);
    paletteClickListeners.push({ button, listener: onSwatchClick });
    floorSwatchButtons.set(swatch.hex, button);
    floorSwatchesRow.appendChild(button);
  }
  floorLookFieldset.appendChild(floorSwatchesRow);

  floorHexRow.appendChild(floorHexLabel);
  floorHexRow.appendChild(floorHexInput);
  floorLookFieldset.appendChild(floorHexRow);
  floorLookFieldset.appendChild(floorHexErrorEl);

  const floorDefaultRow = doc.createElement("div");
  floorDefaultRow.className = "bw-map-floor-default-row";

  const floorDefaultButton = doc.createElement("button");
  floorDefaultButton.type = "button";
  floorDefaultButton.className = "bw-map-tool-btn bw-map-floor-default-btn";
  floorDefaultButton.setAttribute("data-tool", "floor-look-default");
  floorDefaultButton.setAttribute("data-floor-look", "default");
  floorDefaultButton.setAttribute("aria-pressed", "false");
  floorDefaultButton.textContent = "Default look";

  floorDefaultRow.appendChild(floorDefaultButton);
  floorLookFieldset.appendChild(floorDefaultRow);
  placementsPanel.appendChild(floorLookFieldset);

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
  roomsPanel.appendChild(paletteFieldset);

  const decorFieldset = doc.createElement("fieldset");
  decorFieldset.className = "bw-map-section";
  const decorLegend = doc.createElement("legend");
  decorLegend.className = "bw-map-section-legend";
  decorLegend.textContent = "Outdoor";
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
  placementsPanel.appendChild(decorFieldset);

  const itemsFieldset = doc.createElement("fieldset");
  itemsFieldset.className = "bw-map-section";
  const itemsLegend = doc.createElement("legend");
  itemsLegend.className = "bw-map-section-legend";
  itemsLegend.textContent = "Objects";
  itemsFieldset.appendChild(itemsLegend);

  const itemButtons = new Map<FurnitureKind, TButton>();
  for (const group of groupItemPaletteByCategory(EDITOR_ITEM_PALETTE)) {
    const groupEl = doc.createElement("div");
    groupEl.className = "bw-map-item-group";
    groupEl.setAttribute("data-item-category", group.label);

    const headingEl = doc.createElement("h3");
    headingEl.className = "bw-map-item-category";
    headingEl.textContent = group.label;
    groupEl.appendChild(headingEl);

    const groupGrid = doc.createElement("div");
    groupGrid.className = "bw-map-palette";
    for (const entry of group.items) {
      const button = createPaletteButton(
        "data-item-kind",
        entry.kind,
        entry.label,
        entry.footprint,
        () => {
          controller.setTool({ kind: "place-item", itemKind: entry.kind });
        },
      );
      itemButtons.set(entry.kind, button);
      groupGrid.appendChild(button);
    }
    groupEl.appendChild(groupGrid);
    itemsFieldset.appendChild(groupEl);
  }
  placementsPanel.appendChild(itemsFieldset);

  const assignToolSection = doc.createElement("div");
  assignToolSection.className = "bw-map-section";
  assignToolSection.appendChild(assignButton);
  assignPanel.appendChild(assignToolSection);

  const stationsFieldset = doc.createElement("fieldset");
  stationsFieldset.className = "bw-map-section";
  const stationsLegend = doc.createElement("legend");
  stationsLegend.className = "bw-map-section-legend";
  stationsLegend.textContent = "Station assignments";
  stationsFieldset.appendChild(stationsLegend);

  const roleFilterSelect = doc.createElement("select");
  roleFilterSelect.id = "bw-map-role-filter";
  roleFilterSelect.className = "bw-map-stations-filter";
  roleFilterSelect.setAttribute("data-role-filter", "true");
  roleFilterSelect.setAttribute("aria-label", "Filter stations by role");
  stationsFieldset.appendChild(roleFilterSelect);

  const stationsList = doc.createElement("div");
  stationsList.className = "bw-map-stations-list";
  stationsFieldset.appendChild(stationsList);
  assignPanel.appendChild(stationsFieldset);

  let currentRoster: readonly AssignableBot[] = options.getRosterBots?.() ?? [];
  let selectedRoleFilter: StationFilterValue = "all";
  let lastSelectedItemId: string | null = null;
  let lastStationsSectionKey = "";
  let mountedStationsEmpty: TElement | null = null;
  const mountedFilterOptions: TOption[] = [];
  const mountedStationRows: {
    readonly itemId: string;
    readonly row: TElement;
    readonly select: TSelect;
    readonly listener: () => void;
  }[] = [];

  const clearMountedFilterOptions = (): void => {
    for (const opt of mountedFilterOptions) {
      if (opt.parentNode === roleFilterSelect) {
        roleFilterSelect.removeChild(opt);
      }
    }
    mountedFilterOptions.length = 0;
  };

  const clearMountedStations = (): void => {
    for (const entry of mountedStationRows) {
      entry.select.removeEventListener("change", entry.listener);
      if (entry.row.parentNode === stationsList) {
        stationsList.removeChild(entry.row);
      }
    }
    mountedStationRows.length = 0;
    if (mountedStationsEmpty !== null && mountedStationsEmpty.parentNode === stationsList) {
      stationsList.removeChild(mountedStationsEmpty);
    }
    mountedStationsEmpty = null;
  };

  const isRoleKind = (value: string): value is ItemRoleKind =>
    ROLE_DISPLAY_ORDER.some((role) => role === value);

  const syncStationsSection = (state: MapEditorState): void => {
    const stations = buildAssignableStations(state.draft);
    const disabled = state.saving || !state.active;

    // When a new item is clicked on the map with the Assign tool, ensure it is visible in the filter.
    const newlySelected =
      state.selectedItemId !== null && state.selectedItemId !== lastSelectedItemId;
    if (newlySelected) {
      const picked = stations.find((entry) => entry.item.id === state.selectedItemId);
      if (
        picked !== undefined &&
        selectedRoleFilter !== "all" &&
        selectedRoleFilter !== picked.role &&
        !(selectedRoleFilter === "assigned" && picked.item.assignedBotId !== undefined)
      ) {
        selectedRoleFilter = picked.role;
      }
    }

    // Fall back to "all" if the filtered role no longer exists in the draft.
    if (
      selectedRoleFilter !== "all" &&
      selectedRoleFilter !== "assigned" &&
      !stations.some((entry) => entry.role === selectedRoleFilter)
    ) {
      selectedRoleFilter = "all";
    }

    const nextKey = computeStationsSectionKey(
      state.active,
      selectedRoleFilter,
      state.selectedItemId,
      stations,
      currentRoster,
    );

    if (nextKey !== lastStationsSectionKey) {
      lastStationsSectionKey = nextKey;
      clearMountedFilterOptions();
      clearMountedStations();

      if (state.active) {
        const countByRole = new Map<ItemRoleKind, number>();
        let assignedCount = 0;
        for (const entry of stations) {
          countByRole.set(entry.role, (countByRole.get(entry.role) ?? 0) + 1);
          if (entry.item.assignedBotId !== undefined) {
            assignedCount += 1;
          }
        }

        const addFilterOpt = (value: string, label: string): void => {
          const opt = doc.createElement("option");
          opt.value = value;
          opt.textContent = label;
          roleFilterSelect.appendChild(opt);
          mountedFilterOptions.push(opt);
        };
        addFilterOpt("all", `All stations (${stations.length})`);
        addFilterOpt("assigned", `Assigned (${assignedCount})`);
        for (const role of ROLE_DISPLAY_ORDER) {
          const count = countByRole.get(role) ?? 0;
          if (count > 0) {
            addFilterOpt(role, `${ITEM_ROLE_LABELS[role]} (${count})`);
          }
        }
        roleFilterSelect.value = selectedRoleFilter;
        roleFilterSelect.hidden = stations.length === 0;
        roleFilterSelect.disabled = disabled;

        const visibleStations = stations.filter((entry) => {
          if (selectedRoleFilter === "all") {
            return true;
          }
          if (selectedRoleFilter === "assigned") {
            return entry.item.assignedBotId !== undefined;
          }
          return entry.role === selectedRoleFilter;
        });

        if (visibleStations.length === 0) {
          const emptyEl = doc.createElement("p");
          emptyEl.className = "bw-map-stations-empty";
          emptyEl.textContent =
            stations.length === 0
              ? "No assignable stations placed. Pick a room stamp or item above to add one."
              : "No assigned stations yet. Pick All stations or click a station on the map.";
          stationsList.appendChild(emptyEl);
          mountedStationsEmpty = emptyEl;
        } else {
          const sortedBots = [...currentRoster].sort(
            (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
          );
          const rosterIds = new Set(sortedBots.map((bot) => bot.id));
          const stationNameByRoleAndBot = new Map<string, string>();
          for (const entry of stations) {
            if (entry.item.assignedBotId !== undefined) {
              stationNameByRoleAndBot.set(
                `${entry.role}:${entry.item.assignedBotId}`,
                entry.displayName,
              );
            }
          }

          for (const entry of visibleStations) {
            const { item, role, displayName } = entry;
            const selectId = `bw-map-item-assign-${item.id}`;
            const row = doc.createElement("div");
            row.className = "bw-map-station-row";
            row.setAttribute("data-item-row", item.id);
            row.setAttribute("data-item-role", role);
            row.setAttribute("data-selected", item.id === state.selectedItemId ? "true" : "false");

            const label = doc.createElement("label");
            label.className = "bw-map-station-label";
            label.setAttribute("for", selectId);
            label.textContent = displayName;

            const select = doc.createElement("select");
            select.id = selectId;
            select.className = "bw-map-station-select";
            select.setAttribute("data-item-id", item.id);
            select.setAttribute("data-item-role", role);
            select.setAttribute("aria-label", `Assign bot to ${displayName}`);

            const unassignedOpt = doc.createElement("option");
            unassignedOpt.value = "";
            unassignedOpt.textContent = "Unassigned";
            select.appendChild(unassignedOpt);

            for (const bot of sortedBots) {
              const option = doc.createElement("option");
              option.value = bot.id;
              const otherStationName =
                item.assignedBotId !== bot.id
                  ? stationNameByRoleAndBot.get(`${role}:${bot.id}`)
                  : undefined;
              option.textContent =
                otherStationName !== undefined ? `${bot.name} (${otherStationName})` : bot.name;
              select.appendChild(option);
            }

            if (item.assignedBotId !== undefined && !rosterIds.has(item.assignedBotId)) {
              const missingOpt = doc.createElement("option");
              missingOpt.value = item.assignedBotId;
              missingOpt.textContent = "Offline / removed bot";
              select.appendChild(missingOpt);
            }

            select.value = item.assignedBotId ?? "";
            select.disabled = disabled;

            const onSelectChange = (): void => {
              const chosen = select.value.trim();
              controller.assignItem(item.id, chosen.length > 0 ? chosen : null);
            };
            select.addEventListener("change", onSelectChange);

            row.appendChild(label);
            row.appendChild(select);
            stationsList.appendChild(row);
            mountedStationRows.push({ itemId: item.id, row, select, listener: onSelectChange });
          }
        }
      }
    } else if (state.active) {
      roleFilterSelect.disabled = disabled;
      const assignedByItemId = new Map(
        stations.map((entry) => [entry.item.id, entry.item.assignedBotId ?? ""]),
      );
      for (const entry of mountedStationRows) {
        const expectedValue = assignedByItemId.get(entry.itemId) ?? "";
        if (entry.select.value !== expectedValue) {
          entry.select.value = expectedValue;
        }
        entry.select.disabled = disabled;
      }
    }

    if (newlySelected && state.active) {
      const selectedRow = mountedStationRows.find((entry) => entry.itemId === state.selectedItemId);
      selectedRow?.select.focus();
    }
    lastSelectedItemId = state.active ? state.selectedItemId : null;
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
  roomsPanel.appendChild(expandFieldset);

  const eraseHintEl = doc.createElement("p");
  eraseHintEl.className = "bw-map-tab-hint";
  eraseHintEl.textContent = "Use Erase on the Placements tab to remove rooms or objects.";
  roomsPanel.appendChild(eraseHintEl);

  const footer = doc.createElement("div");
  footer.className = "bw-map-footer";

  const feedbackEl = doc.createElement("p");
  feedbackEl.className = "bw-map-feedback";
  feedbackEl.setAttribute("aria-live", "polite");
  feedbackEl.setAttribute("data-state", "hint");
  footer.appendChild(feedbackEl);

  const errorEl = doc.createElement("p");
  errorEl.className = "bw-map-error";
  errorEl.setAttribute("role", "alert");
  errorEl.hidden = true;
  footer.appendChild(errorEl);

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
  footer.appendChild(confirmBox);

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
  footer.appendChild(actionsRow);

  const resetRow = doc.createElement("div");
  resetRow.className = "bw-map-reset-row";

  const resetButton = doc.createElement("button");
  resetButton.type = "button";
  resetButton.className = "bw-map-action-btn bw-map-danger";
  resetButton.setAttribute("data-action", "reset");
  resetButton.textContent = "Reset to default";

  resetRow.appendChild(resetButton);
  footer.appendChild(resetRow);
  panel.appendChild(footer);

  host.appendChild(toolbar);
  host.appendChild(panel);

  let destroyed = false;

  const syncWallOptionControls = (): void => {
    wallBlankButton.setAttribute("aria-pressed", selectedWallStyle === "blank" ? "true" : "false");
    wallWindowButton.setAttribute(
      "aria-pressed",
      selectedWallStyle === "window" ? "true" : "false",
    );
    wallPaletteSelect.value = selectedWallPalette ?? "";
  };

  const syncFloorLookControls = (state: MapEditorState): void => {
    const isFloorLookPaint = state.tool.kind === "floor-look" && state.tool.mode === "paint";
    const isFloorLookClear = state.tool.kind === "floor-look" && state.tool.mode === "clear";
    const lookControlsDisabled = state.saving || !state.active;

    if (isFloorLookPaint) {
      selectedFloorMaterial = state.tool.material;
      if (state.tool.color === undefined) {
        selectedFloorColor = undefined;
        invalidFloorHex = null;
        if (floorHexInput.value !== "") {
          floorHexInput.value = "";
        }
      } else {
        const normalized = normalizeHexColor(state.tool.color);
        if (normalized !== undefined) {
          selectedFloorColor = normalized;
          invalidFloorHex = null;
          if (floorHexInput.value.trim().toLowerCase() !== normalized) {
            floorHexInput.value = normalized;
          }
        } else {
          invalidFloorHex = state.tool.color;
          if (floorHexInput.value !== state.tool.color) {
            floorHexInput.value = state.tool.color;
          }
        }
      }
    }

    for (const [material, button] of floorMaterialButtons) {
      const selected = isFloorLookPaint && state.tool.material === material;
      button.setAttribute("aria-pressed", selected ? "true" : "false");
      button.disabled = lookControlsDisabled;
    }

    for (const [hex, button] of floorSwatchButtons) {
      const selected =
        isFloorLookPaint && invalidFloorHex === null && selectedFloorColor === hex;
      button.setAttribute("aria-pressed", selected ? "true" : "false");
      button.textContent = selected ? "✓" : "";
      button.disabled = lookControlsDisabled;
    }

    const hasHexError = invalidFloorHex !== null;
    floorHexInput.setAttribute("aria-invalid", hasHexError ? "true" : "false");
    floorHexInput.disabled = lookControlsDisabled;
    floorHexErrorEl.textContent = hasHexError ? INVALID_FLOOR_HEX_REASON : "";
    floorHexErrorEl.hidden = !hasHexError;

    floorDefaultButton.setAttribute("aria-pressed", isFloorLookClear ? "true" : "false");
    floorDefaultButton.disabled = lookControlsDisabled;
  };

  const renderState = (state: MapEditorState): void => {
    const wasHidden = panel.hidden;
    const wasConfirming = !confirmBox.hidden;

    panel.hidden = !state.active;
    toggleButton.setAttribute("aria-pressed", state.active ? "true" : "false");
    toggleButton.setAttribute("aria-expanded", state.active ? "true" : "false");
    toggleButton.disabled = state.saving;

    if (state.draft !== null) {
      const regionCount = state.draft.regions?.length ?? 0;
      const stationCount = state.draft.items.filter(
        (item) => ITEM_CATALOG[item.kind].role !== null,
      ).length;
      metaEl.textContent = `${state.draft.cols}×${state.draft.rows} tiles · ${regionCount} rooms · ${stationCount} stations`;
    } else {
      metaEl.textContent = "";
    }

    if (state.tool.kind === "wall") {
      selectedWallStyle = state.tool.style;
      selectedWallPalette = state.tool.palette;
    }

    pathButton.setAttribute("aria-pressed", state.tool.kind === "path" ? "true" : "false");
    eraseButton.setAttribute("aria-pressed", state.tool.kind === "erase" ? "true" : "false");
    assignButton.setAttribute("aria-pressed", state.tool.kind === "assign" ? "true" : "false");
    doorButton.setAttribute("aria-pressed", state.tool.kind === "door" ? "true" : "false");
    partitionButton.setAttribute("aria-pressed", state.tool.kind === "partition" ? "true" : "false");
    rotateToolButton.setAttribute("aria-pressed", state.tool.kind === "rotate" ? "true" : "false");
    wallButton.setAttribute(
      "aria-pressed",
      state.tool.kind === "wall" && state.tool.mode === "place" ? "true" : "false",
    );
    wallRestyleButton.setAttribute(
      "aria-pressed",
      state.tool.kind === "wall" && state.tool.mode === "restyle" ? "true" : "false",
    );
    syncWallOptionControls();

    const placementFacing = getRotatablePlacementFacing(state.tool);
    placementFacingEl.setAttribute("data-placement-facing", placementFacing ?? "");
    placementFacingEl.textContent =
      placementFacing !== null ? `Facing: ${FACING_SHORT_LABEL[placementFacing]}` : "Facing: —";
    rotatePlacementButton.disabled = state.saving || !state.active || placementFacing === null;

    pathButton.disabled = state.saving;
    eraseButton.disabled = state.saving;
    assignButton.disabled = state.saving;
    doorButton.disabled = state.saving;
    partitionButton.disabled = state.saving;
    rotateToolButton.disabled = state.saving;
    wallButton.disabled = state.saving;
    wallRestyleButton.disabled = state.saving;
    wallBlankButton.disabled = state.saving || !state.active;
    wallWindowButton.disabled = state.saving || !state.active;
    wallPaletteSelect.disabled = state.saving || !state.active;

    for (const [floorKind, button] of floorButtons) {
      const selected = state.tool.kind === "floor" && state.tool.floorKind === floorKind;
      button.setAttribute("aria-pressed", selected ? "true" : "false");
      button.disabled = state.saving;
    }
    syncFloorLookControls(state);

    for (const [roomType, button] of roomButtons) {
      const selected = state.tool.kind === "place-room" && state.tool.roomType === roomType;
      button.setAttribute("aria-pressed", selected ? "true" : "false");
      button.disabled = state.saving;
    }

    for (const [itemKind, button] of itemButtons) {
      const selected = state.tool.kind === "place-item" && state.tool.itemKind === itemKind;
      button.setAttribute("aria-pressed", selected ? "true" : "false");
      button.disabled = state.saving;
    }

    for (const [decorKind, button] of decorButtons) {
      const selected = state.tool.kind === "place-decor" && state.tool.decorKind === decorKind;
      button.setAttribute("aria-pressed", selected ? "true" : "false");
      button.disabled = state.saving;
    }

    const expandDisabled = state.saving || !state.active;
    syncStationsSection(state);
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
      const defaultSpec = resetFreeformTownSpec();
      confirmText.textContent = `Reset to the default town and default size (${defaultSpec.cols}×${defaultSpec.rows})? Space added with Expand map will be removed.`;
    }

    if (wasHidden && state.active) {
      setActiveTab("rooms");
      tabButtons.get("rooms")?.focus();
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
  const onAssignClick = (): void => {
    controller.setTool({ kind: "assign" });
  };
  const onDoorClick = (): void => {
    controller.setTool({ kind: "door" });
  };
  const onPartitionClick = (): void => {
    controller.setTool({ kind: "partition" });
  };
  const onRotateToolClick = (): void => {
    controller.setTool({ kind: "rotate" });
  };
  const onRotatePlacementClick = (): void => {
    controller.rotatePlacement();
  };
  const buildWallTool = (mode: WallToolMode, edge?: CardinalDirection): MapEditorTool => ({
    kind: "wall",
    mode,
    style: selectedWallStyle,
    ...(selectedWallPalette !== undefined ? { palette: selectedWallPalette } : {}),
    ...(edge !== undefined ? { edge } : {}),
  });
  const syncWallOptions = (): void => {
    syncWallOptionControls();
    const current = controller.getState().tool;
    if (current.kind === "wall") {
      controller.setTool(buildWallTool(current.mode, current.edge));
    }
  };
  const onWallClick = (): void => {
    controller.setTool(buildWallTool("place"));
  };
  const onWallRestyleClick = (): void => {
    controller.setTool(buildWallTool("restyle"));
  };
  const onWallBlankClick = (): void => {
    selectedWallStyle = "blank";
    syncWallOptions();
  };
  const onWallWindowClick = (): void => {
    selectedWallStyle = "window";
    syncWallOptions();
  };
  const onWallPaletteChange = (): void => {
    const val = wallPaletteSelect.value;
    if (val === "") {
      selectedWallPalette = undefined;
      syncWallOptions();
    } else if (isWallPaletteKey(val)) {
      selectedWallPalette = val;
      syncWallOptions();
    }
  };
  const onFloorHexChange = (): void => {
    const raw = floorHexInput.value.trim();
    if (raw.length === 0) {
      selectedFloorColor = undefined;
      invalidFloorHex = null;
      const current = controller.getState().tool;
      if (current.kind === "floor-look" && current.mode === "paint") {
        controller.setTool(buildFloorLookPaintTool());
      } else {
        syncFloorLookControls(controller.getState());
      }
      return;
    }
    const normalized = normalizeHexColor(raw);
    if (normalized !== undefined) {
      selectedFloorColor = normalized;
      invalidFloorHex = null;
    } else {
      invalidFloorHex = raw;
    }
    controller.setTool(buildFloorLookPaintTool());
  };
  const onFloorDefaultClick = (): void => {
    invalidFloorHex = null;
    floorHexInput.value = selectedFloorColor ?? "";
    controller.setTool({ kind: "floor-look", mode: "clear" });
  };
  const onRoleFilterChange = (): void => {
    const val = roleFilterSelect.value;
    if (val === "all" || val === "assigned" || isRoleKind(val)) {
      selectedRoleFilter = val;
      syncStationsSection(controller.getState());
    }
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
    const isTypingTarget =
      isEditableEventTarget(event.target) || isEditableEventTarget(doc.activeElement);
    if (
      controller.handleKeyDown(event.key, {
        ctrlKey: event.ctrlKey === true,
        metaKey: event.metaKey === true,
        altKey: event.altKey === true,
        isTypingTarget,
      })
    ) {
      event.preventDefault();
    }
  };

  toggleButton.addEventListener("click", onToggleClick);
  closeButton.addEventListener("click", onCloseClick);
  pathButton.addEventListener("click", onPathClick);
  eraseButton.addEventListener("click", onEraseClick);
  assignButton.addEventListener("click", onAssignClick);
  doorButton.addEventListener("click", onDoorClick);
  partitionButton.addEventListener("click", onPartitionClick);
  rotateToolButton.addEventListener("click", onRotateToolClick);
  rotatePlacementButton.addEventListener("click", onRotatePlacementClick);
  wallButton.addEventListener("click", onWallClick);
  wallRestyleButton.addEventListener("click", onWallRestyleClick);
  wallBlankButton.addEventListener("click", onWallBlankClick);
  wallWindowButton.addEventListener("click", onWallWindowClick);
  wallPaletteSelect.addEventListener("change", onWallPaletteChange);
  floorHexInput.addEventListener("input", onFloorHexChange);
  floorHexInput.addEventListener("change", onFloorHexChange);
  floorDefaultButton.addEventListener("click", onFloorDefaultClick);
  roleFilterSelect.addEventListener("change", onRoleFilterChange);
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
    assignButton.removeEventListener("click", onAssignClick);
    doorButton.removeEventListener("click", onDoorClick);
    partitionButton.removeEventListener("click", onPartitionClick);
    rotateToolButton.removeEventListener("click", onRotateToolClick);
    rotatePlacementButton.removeEventListener("click", onRotatePlacementClick);
    wallButton.removeEventListener("click", onWallClick);
    wallRestyleButton.removeEventListener("click", onWallRestyleClick);
    wallBlankButton.removeEventListener("click", onWallBlankClick);
    wallWindowButton.removeEventListener("click", onWallWindowClick);
    wallPaletteSelect.removeEventListener("change", onWallPaletteChange);
    floorHexInput.removeEventListener("input", onFloorHexChange);
    floorHexInput.removeEventListener("change", onFloorHexChange);
    floorDefaultButton.removeEventListener("click", onFloorDefaultClick);
    roleFilterSelect.removeEventListener("change", onRoleFilterChange);
    expandAmountInput.removeEventListener("input", onExpandAmountChange);
    expandAmountInput.removeEventListener("change", onExpandAmountChange);
    expandButton.removeEventListener("click", onExpandClick);
    saveButton.removeEventListener("click", onSaveClick);
    cancelButton.removeEventListener("click", onCancelClick);
    resetButton.removeEventListener("click", onResetClick);
    confirmResetButton.removeEventListener("click", onConfirmResetClick);
    keepEditingButton.removeEventListener("click", onKeepEditingClick);
    for (const entry of tabListeners) {
      entry.button.removeEventListener("click", entry.onClick);
      entry.button.removeEventListener("keydown", entry.onKeyDown);
    }
    for (const entry of paletteClickListeners) {
      entry.button.removeEventListener("click", entry.listener);
    }
    for (const entry of expandDirectionListeners) {
      entry.button.removeEventListener("click", entry.listener);
    }
    clearMountedFilterOptions();
    clearMountedStations();
    doc.removeEventListener("keydown", onKeyDown);
    if (toolbar.parentNode === host) {
      host.removeChild(toolbar);
    }
    if (panel.parentNode === host) {
      host.removeChild(panel);
    }
  };

  const syncRoster = (bots: readonly AssignableBot[]): void => {
    if (destroyed) {
      return;
    }
    currentRoster = bots;
    const state = controller.getState();
    if (state.active) {
      syncStationsSection(state);
    }
  };

  return {
    controller,
    isActive: () => controller.getState().active,
    syncRoster,
    destroy,
  };
}
