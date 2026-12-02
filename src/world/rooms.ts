import type { TileCoord } from "./grid.ts";

/** Floor surface kinds supported by rooms, paths, and the compiled town map. */
export type FloorKind =
  | "grass"
  | "path"
  | "plaza"
  | "office-carpet"
  | "corridor-carpet"
  | "meeting-wood"
  | "house-wood"
  | "kitchen-tile"
  | "post-office-tile"
  | "cafe-tile"
  | "review-carpet"
  | "library-wood"
  | "gym-mat"
  | "ceo-carpet"
  | "vault-stone";

/** Canonical single-character encoding used for `TownMap.floorAscii`. */
export const FLOOR_KIND_TO_CHAR: Readonly<Record<FloorKind, string>> = {
  grass: ".",
  path: "=",
  plaza: "p",
  "office-carpet": "o",
  "corridor-carpet": "l",
  "meeting-wood": "m",
  "house-wood": "w",
  "kitchen-tile": "k",
  "post-office-tile": "r",
  "cafe-tile": "c",
  "review-carpet": "v",
  "library-wood": "b",
  "gym-mat": "g",
  "ceo-carpet": "e",
  "vault-stone": "u",
};

/** Paintable floor material textures supported by Schema 4 floor looks. */
export const FLOOR_MATERIALS = ["wood", "tile", "carpet", "stone"] as const;

/** Floor material texture override for a `FloorTileSpec`. */
export type FloorMaterial = (typeof FLOOR_MATERIALS)[number];

const VALID_FLOOR_MATERIALS: ReadonlySet<string> = new Set<FloorMaterial>(FLOOR_MATERIALS);

/** Type guard verifying whether an unknown value is a supported `FloorMaterial`. */
export function isFloorMaterial(value: unknown): value is FloorMaterial {
  return typeof value === "string" && VALID_FLOOR_MATERIALS.has(value);
}

/** Compiled visual override (material and/or hex color) for a single floor tile. */
export interface FloorTileLook {
  readonly material?: FloorMaterial;
  readonly color?: string;
}

/** Whether a floor surface represents an auto-walled interior, open corridor link, or outdoor ground. */
type FloorCategory = "indoor" | "corridor" | "outdoor";

/** Per-floor-kind category, default cut-away wall palette, and default picker material/color. */
interface FloorKindMeta {
  readonly category: FloorCategory;
  readonly wallStyle: BuildingKind | null;
  readonly defaultMaterial: FloorMaterial;
  readonly defaultColor: string;
}

/** Single source of truth for floor surface categories, auto-wall palettes, and default picker looks. */
export const FLOOR_CATALOG: Readonly<Record<FloorKind, FloorKindMeta>> = {
  grass: { category: "outdoor", wallStyle: null, defaultMaterial: "carpet", defaultColor: "#4a7d4e" },
  path: { category: "outdoor", wallStyle: null, defaultMaterial: "stone", defaultColor: "#6c7582" },
  plaza: { category: "outdoor", wallStyle: null, defaultMaterial: "stone", defaultColor: "#a99f8f" },
  "vault-stone": {
    category: "outdoor",
    wallStyle: null,
    defaultMaterial: "stone",
    defaultColor: "#5c6270",
  },
  "corridor-carpet": {
    category: "corridor",
    wallStyle: null,
    defaultMaterial: "carpet",
    defaultColor: "#445a74",
  },
  "office-carpet": {
    category: "indoor",
    wallStyle: "office",
    defaultMaterial: "carpet",
    defaultColor: "#3d5169",
  },
  "meeting-wood": {
    category: "indoor",
    wallStyle: "office",
    defaultMaterial: "wood",
    defaultColor: "#7d583e",
  },
  "house-wood": {
    category: "indoor",
    wallStyle: "house",
    defaultMaterial: "wood",
    defaultColor: "#a8825a",
  },
  "kitchen-tile": {
    category: "indoor",
    wallStyle: "house",
    defaultMaterial: "tile",
    defaultColor: "#d9d3c7",
  },
  "post-office-tile": {
    category: "indoor",
    wallStyle: "post-office",
    defaultMaterial: "tile",
    defaultColor: "#918a7c",
  },
  "cafe-tile": {
    category: "indoor",
    wallStyle: "cafe",
    defaultMaterial: "tile",
    defaultColor: "#e8dcc8",
  },
  "review-carpet": {
    category: "indoor",
    wallStyle: "review-desk",
    defaultMaterial: "carpet",
    defaultColor: "#365561",
  },
  "library-wood": {
    category: "indoor",
    wallStyle: "library",
    defaultMaterial: "wood",
    defaultColor: "#6b3f2b",
  },
  "gym-mat": {
    category: "indoor",
    wallStyle: "gym",
    defaultMaterial: "tile",
    defaultColor: "#2d4a46",
  },
  "ceo-carpet": {
    category: "indoor",
    wallStyle: "ceo-office",
    defaultMaterial: "carpet",
    defaultColor: "#5c3645",
  },
};

/** Type guard verifying whether an unknown value is a registered `FloorKind`. */
export function isFloorKind(value: unknown): value is FloorKind {
  return typeof value === "string" && Object.hasOwn(FLOOR_CATALOG, value);
}

/** Returns true when `kind` is an enclosed indoor floor that generates an auto-walled boundary shell. */
export function isIndoorFloorKind(kind: FloorKind): boolean {
  return FLOOR_CATALOG[kind].category === "indoor";
}

/** Grid-space cardinal direction: north = -y, south = +y, west = -x, east = +x. */
export type CardinalDirection = "north" | "south" | "east" | "west";

/** Cut-away buildings only carry back walls on the north and west edges. */
export type CutawayWallEdge = "north" | "west";

/** Axis-aligned rectangle in discrete tile coordinates. */
export interface TileRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Multi-tile footprint dimensions in discrete tile units. */
export interface FootprintSize {
  readonly width: number;
  readonly height: number;
}

/** Ordered list of all supported wall palette keys (matching `WALL_PALETTES`). */
export const WALL_PALETTE_KEYS = [
  "office",
  "house",
  "post-office",
  "cafe",
  "review-desk",
  "library",
  "gym",
  "ceo-office",
] as const;

export type BuildingKind = (typeof WALL_PALETTE_KEYS)[number];

/** Wall color palette key selectable per wall edge (matches `WALL_PALETTES`). */
export type WallPaletteKey = BuildingKind;

const VALID_WALL_PALETTE_KEYS: ReadonlySet<string> = new Set<WallPaletteKey>(WALL_PALETTE_KEYS);

/** Type guard verifying whether an unknown value is a supported `WallPaletteKey`. */
export function isWallPaletteKey(value: unknown): value is WallPaletteKey {
  return typeof value === "string" && VALID_WALL_PALETTE_KEYS.has(value);
}

/** Wall visual styles supported on shell and partition wall edges. */
export const WALL_EDGE_STYLES = ["blank", "window"] as const;

/** Wall visual style (`"blank"` solid or `"window"` glazed). */
export type WallEdgeStyle = (typeof WALL_EDGE_STYLES)[number];

const VALID_WALL_EDGE_STYLES: ReadonlySet<string> = new Set<WallEdgeStyle>(WALL_EDGE_STYLES);

/** Type guard verifying whether an unknown value is a supported `WallEdgeStyle`. */
export function isWallEdgeStyle(value: unknown): value is WallEdgeStyle {
  return typeof value === "string" && VALID_WALL_EDGE_STYLES.has(value);
}

/** Wall segment classification: exterior auto-shell or interior partition. */
export type WallEdgeKind = "shell" | "partition";

/** One compiled solid wall edge on a discrete tile (door openings already punched out). */
export interface CompiledWallSegment {
  readonly tile: TileCoord;
  readonly edge: CardinalDirection;
  readonly kind: WallEdgeKind;
  readonly wallStyle: BuildingKind;
  readonly style?: WallEdgeStyle;
}

/** One compiled passable doorway opening punched through a shell or partition wall edge. */
export interface CompiledDoorEdge {
  readonly tile: TileCoord;
  readonly edge: CardinalDirection;
  readonly kind: WallEdgeKind;
  readonly wallStyle: BuildingKind;
}

/** Optional labeled region preserved on compiled freeform maps for signs and metadata. */
export interface CompiledRegionDef {
  readonly id: string;
  readonly label: string;
  readonly rect: TileRect;
  readonly roomType?: RoomTypeId;
}

/** Cut-away building footprint with explicit walled edges (north and west only). */
export interface BuildingDef {
  readonly id: string;
  readonly kind: BuildingKind;
  readonly label: string;
  readonly rect: TileRect;
  readonly wallEdges: readonly CutawayWallEdge[];
}

/** Compiled placed-room metadata preserved from `TownSpec` before building merges. */
export interface CompiledRoomDef {
  readonly id: string;
  readonly type: RoomTypeId;
  readonly label: string;
  readonly rect: TileRect;
}

export type FurnitureKind =
  | "desk"
  | "meeting-table"
  | "whiteboard"
  | "plant"
  | "water-cooler"
  | "fountain"
  | "bench-seat"
  | "tree"
  | "lamp-post"
  | "flower-bed"
  | "fridge"
  | "stove"
  | "counter"
  | "bed"
  | "nightstand"
  | "sofa"
  | "small-table"
  | "mail-cubbies"
  | "sorting-counter"
  | "package-pile"
  | "cafe-counter"
  | "snack-counter"
  | "food-counter"
  | "cafe-table"
  | "review-table"
  | "stamp-desk"
  | "bookshelf"
  | "reading-table"
  | "reading-chair"
  | "clock-tower"
  | "weight-rack"
  | "treadmill"
  | "weight-bench"
  | "chair"
  | "waiting-chair"
  | "waiting-sofa"
  | "usage-vault";

/** Action role granted by a role-bearing furniture item (`null` for decor/account-level landmarks). */
export type ItemRoleKind =
  | "work"
  | "collaborate"
  | "library"
  | "cafe"
  | "gym"
  | "review"
  | "waiting"
  | "post-office"
  | "rest"
  | "sleep"
  | "clock-tower";

/** Human-readable display labels for each station role. */
export const ITEM_ROLE_LABELS: Readonly<Record<ItemRoleKind, string>> = {
  sleep: "Sleep",
  work: "Work",
  collaborate: "Co-working",
  library: "Library",
  cafe: "Café",
  gym: "Gym",
  review: "Review",
  waiting: "Waiting",
  "post-office": "Post office",
  rest: "Park / Rest",
  "clock-tower": "Clock Tower",
};

/** Floor surface constraint required under every tile of a placed item's footprint. */
type ItemFloorSurface = "indoor" | "outdoor" | "outdoor-no-path";

/** How derived walkable slots are generated around a placed item in freeform towns. */
type ItemSlotDerivation =
  | { readonly mode: "none" }
  | { readonly mode: "self"; readonly slotKind: Exclude<TownSlot["kind"], "bedside"> }
  | { readonly mode: "front-single"; readonly slotKind: Exclude<TownSlot["kind"], "bedside"> }
  | { readonly mode: "front-edge"; readonly slotKind: Exclude<TownSlot["kind"], "bedside"> }
  | { readonly mode: "bedside" }
  | { readonly mode: "north-west-edges"; readonly slotKind: Exclude<TownSlot["kind"], "bedside"> }
  | { readonly mode: "all-edges"; readonly slotKind: Exclude<TownSlot["kind"], "bedside"> };

/** Metadata describing display label, default geometry, floor compatibility, station role, per-town cap, and slot derivation for each item kind. */
interface ItemCatalogDef {
  readonly label: string;
  readonly defaultFootprint: FootprintSize;
  readonly defaultFacing: CardinalDirection;
  readonly surface: ItemFloorSurface;
  readonly role: ItemRoleKind | null;
  readonly maxPerTown?: number;
  readonly slotDerivation: ItemSlotDerivation;
}

const ONE_BY_ONE: FootprintSize = { width: 1, height: 1 };
const ONE_BY_TWO: FootprintSize = { width: 1, height: 2 };
const TWO_BY_ONE: FootprintSize = { width: 2, height: 1 };
const TWO_BY_TWO: FootprintSize = { width: 2, height: 2 };
const FOUR_BY_FOUR: FootprintSize = { width: 4, height: 4 };

/** Single source of truth for freeform item labels, default geometry, floor constraints, roles, caps, and slot derivation. */
export const ITEM_CATALOG: Readonly<Record<FurnitureKind, ItemCatalogDef>> = {
  desk: {
    label: "Desk",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "west",
    surface: "indoor",
    role: "work",
    slotDerivation: { mode: "front-single", slotKind: "desk-seat" },
  },
  "meeting-table": {
    label: "Meeting table",
    defaultFootprint: TWO_BY_TWO,
    defaultFacing: "south",
    surface: "indoor",
    role: "collaborate",
    slotDerivation: { mode: "north-west-edges", slotKind: "meeting-seat" },
  },
  whiteboard: {
    label: "Whiteboard",
    defaultFootprint: TWO_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: null,
    slotDerivation: { mode: "none" },
  },
  plant: {
    label: "Plant",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: null,
    slotDerivation: { mode: "none" },
  },
  "water-cooler": {
    label: "Water cooler",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: null,
    slotDerivation: { mode: "none" },
  },
  fountain: {
    label: "Fountain",
    defaultFootprint: TWO_BY_TWO,
    defaultFacing: "south",
    surface: "outdoor",
    role: "rest",
    slotDerivation: { mode: "all-edges", slotKind: "rest-spot" },
  },
  "bench-seat": {
    label: "Park bench",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "south",
    surface: "outdoor-no-path",
    role: "rest",
    slotDerivation: { mode: "self", slotKind: "bench-seat" },
  },
  tree: {
    label: "Tree",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "south",
    surface: "outdoor-no-path",
    role: null,
    slotDerivation: { mode: "none" },
  },
  "lamp-post": {
    label: "Lamp post",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "south",
    surface: "outdoor-no-path",
    role: null,
    slotDerivation: { mode: "none" },
  },
  "flower-bed": {
    label: "Flowerbed",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "south",
    surface: "outdoor-no-path",
    role: null,
    slotDerivation: { mode: "none" },
  },
  fridge: {
    label: "Fridge",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "east",
    surface: "indoor",
    role: null,
    slotDerivation: { mode: "none" },
  },
  stove: {
    label: "Stove",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "east",
    surface: "indoor",
    role: null,
    slotDerivation: { mode: "none" },
  },
  counter: {
    label: "Counter",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "east",
    surface: "indoor",
    role: null,
    slotDerivation: { mode: "none" },
  },
  bed: {
    label: "Bed",
    defaultFootprint: ONE_BY_TWO,
    defaultFacing: "south",
    surface: "indoor",
    role: "sleep",
    slotDerivation: { mode: "bedside" },
  },
  nightstand: {
    label: "Nightstand",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: null,
    slotDerivation: { mode: "none" },
  },
  sofa: {
    label: "Sofa",
    defaultFootprint: TWO_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: null,
    slotDerivation: { mode: "none" },
  },
  "small-table": {
    label: "Small table",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "north",
    surface: "indoor",
    role: null,
    slotDerivation: { mode: "none" },
  },
  "mail-cubbies": {
    label: "Mail cubbies",
    defaultFootprint: TWO_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: null,
    slotDerivation: { mode: "none" },
  },
  "sorting-counter": {
    label: "Package desk",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "west",
    surface: "indoor",
    role: "post-office",
    slotDerivation: { mode: "front-single", slotKind: "post-spot" },
  },
  "package-pile": {
    label: "Package pile",
    defaultFootprint: TWO_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: null,
    slotDerivation: { mode: "none" },
  },
  "cafe-counter": {
    label: "Coffee machine",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: null,
    slotDerivation: { mode: "none" },
  },
  "snack-counter": {
    label: "Snack counter",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: "cafe",
    slotDerivation: { mode: "front-edge", slotKind: "cafe-seat" },
  },
  "food-counter": {
    label: "Food counter",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: "cafe",
    slotDerivation: { mode: "front-edge", slotKind: "cafe-seat" },
  },
  "cafe-table": {
    label: "Café table",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: "cafe",
    slotDerivation: { mode: "north-west-edges", slotKind: "cafe-seat" },
  },
  "review-table": {
    label: "Review table",
    defaultFootprint: TWO_BY_TWO,
    defaultFacing: "south",
    surface: "indoor",
    role: "review",
    slotDerivation: { mode: "all-edges", slotKind: "review-seat" },
  },
  "stamp-desk": {
    label: "Stamp desk",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "west",
    surface: "indoor",
    role: null,
    slotDerivation: { mode: "none" },
  },
  bookshelf: {
    label: "Bookshelf",
    defaultFootprint: TWO_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: "library",
    slotDerivation: { mode: "front-edge", slotKind: "library-seat" },
  },
  "reading-table": {
    label: "Reading table",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: null,
    slotDerivation: { mode: "none" },
  },
  "reading-chair": {
    label: "Reading chair",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "east",
    surface: "indoor",
    role: null,
    slotDerivation: { mode: "none" },
  },
  "clock-tower": {
    label: "Clock Tower",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "south",
    surface: "outdoor",
    role: "clock-tower",
    slotDerivation: { mode: "all-edges", slotKind: "clock-spot" },
  },
  "weight-rack": {
    label: "Weight rack",
    defaultFootprint: TWO_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: "gym",
    slotDerivation: { mode: "front-edge", slotKind: "gym-spot" },
  },
  treadmill: {
    label: "Treadmill",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "west",
    surface: "indoor",
    role: "gym",
    slotDerivation: { mode: "front-single", slotKind: "gym-spot" },
  },
  "weight-bench": {
    label: "Weight bench",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "west",
    surface: "indoor",
    role: "gym",
    slotDerivation: { mode: "front-single", slotKind: "gym-spot" },
  },
  chair: {
    label: "Chair",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: null,
    slotDerivation: { mode: "none" },
  },
  "waiting-chair": {
    label: "Waiting for Response chair",
    defaultFootprint: ONE_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: "waiting",
    slotDerivation: { mode: "self", slotKind: "ceo-chair-seat" },
  },
  "waiting-sofa": {
    label: "Waiting for Response sofa",
    defaultFootprint: TWO_BY_ONE,
    defaultFacing: "south",
    surface: "indoor",
    role: "waiting",
    slotDerivation: { mode: "front-edge", slotKind: "ceo-sofa-seat" },
  },
  "usage-vault": {
    label: "Usage Vault",
    defaultFootprint: FOUR_BY_FOUR,
    defaultFacing: "south",
    surface: "outdoor",
    role: null,
    maxPerTown: 1,
    slotDerivation: { mode: "none" },
  },
};

/** Type guard verifying whether an unknown value is a registered `FurnitureKind`. */
export function isFurnitureKind(value: unknown): value is FurnitureKind {
  return typeof value === "string" && Object.hasOwn(ITEM_CATALOG, value);
}

/** Solid furniture or outdoor prop with a non-walkable tile footprint. */
export interface FurnitureItem {
  readonly id: string;
  readonly kind: FurnitureKind;
  readonly origin: TileCoord;
  readonly footprint: FootprintSize;
  readonly facing: CardinalDirection;
  readonly assignedBotId?: string;
}

interface TownSlotBase {
  readonly id: string;
  readonly tile: TileCoord;
  readonly facing: CardinalDirection;
  readonly itemId?: string;
  readonly assignedBotId?: string;
}

/** Standable or seatable slot where a bot may be placed. */
export type TownSlot =
  | (TownSlotBase & { readonly kind: "desk-seat" })
  | (TownSlotBase & { readonly kind: "meeting-seat" })
  | (TownSlotBase & { readonly kind: "bench-seat" })
  | (TownSlotBase & { readonly kind: "rest-spot" })
  | (TownSlotBase & { readonly kind: "bedside"; readonly houseId: string })
  | (TownSlotBase & { readonly kind: "post-spot" })
  | (TownSlotBase & { readonly kind: "cafe-seat" })
  | (TownSlotBase & { readonly kind: "review-seat" })
  | (TownSlotBase & { readonly kind: "library-seat" })
  | (TownSlotBase & { readonly kind: "clock-spot" })
  | (TownSlotBase & { readonly kind: "gym-spot" })
  | (TownSlotBase & { readonly kind: "ceo-sofa-seat" })
  | (TownSlotBase & { readonly kind: "ceo-chair-seat" });

/** Connected office campus footprint: main hall, link corridor, Review Desk wing, and doorway tiles. */
interface CampusDef {
  readonly officeRect: TileRect;
  readonly corridorRect: TileRect;
  readonly reviewWingRect: TileRect;
  readonly doorwayTiles: readonly TileCoord[];
}

/** Pure data representation of the town map compiled from a freeform or legacy town spec. */
export interface TownMap {
  readonly cols: number;
  readonly rows: number;
  readonly floorAscii: readonly string[];
  readonly floors: readonly (readonly FloorKind[])[];
  readonly campus: CampusDef;
  readonly buildings: readonly BuildingDef[];
  readonly rooms: readonly CompiledRoomDef[];
  readonly furniture: readonly FurnitureItem[];
  readonly slots: readonly TownSlot[];
  readonly walkableTileKeys: ReadonlySet<string>;
  /** Freeform compiled wall segments (4-sided shells + interior partitions, doors removed). */
  readonly wallSegments?: readonly CompiledWallSegment[];
  /** Freeform compiled doorway openings punched through wall edges. */
  readonly doors?: readonly CompiledDoorEdge[];
  /** Labeled regions preserved for building signs and metadata. */
  readonly regions?: readonly CompiledRegionDef[];
  /** Optional per-tile visual overrides (`material`/`color`) keyed by `tileKey(tile)`. */
  readonly floorLooks?: Readonly<Record<string, FloorTileLook>>;
}

export type RoomTypeId =
  | "office-desks"
  | "meeting-room"
  | "corridor"
  | "review-desk"
  | "post-office"
  | "cafe"
  | "library"
  | "clock-tower"
  | "gym"
  | "ceo-office"
  | "usage-vault"
  | "home"
  | "park";

type RoomCategory = "indoor" | "corridor" | "outdoor";

/** Rectangular region inside a room that overrides the room's base floor kind. */
interface RoomFloorOverride {
  readonly rect: TileRect;
  readonly floor: FloorKind;
}

/** Door edge declared on a room perimeter relative to its origin. */
export interface RoomDoorEdge {
  readonly edge: CardinalDirection;
  /** 0-based tile offset along the edge (from west on north/south edges, north on east/west edges). */
  readonly offset: number;
}

/** Room-local furniture template positioned relative to the placed room's origin. */
interface RoomFurnitureTemplate {
  readonly idSuffix: string;
  readonly kind: FurnitureKind;
  readonly origin: TileCoord;
  readonly footprint: FootprintSize;
  readonly facing: CardinalDirection;
}

/** Room-local bot slot template positioned relative to the placed room's origin. */
interface RoomSlotTemplate {
  readonly idSuffix: string;
  readonly kind: TownSlot["kind"];
  readonly tile: TileCoord;
  readonly facing: CardinalDirection;
}

/** Fixed-footprint room type catalog entry with room-local floors, walls, doors, furniture, and slots. */
interface RoomTypeDef {
  readonly type: RoomTypeId;
  readonly category: RoomCategory;
  readonly buildingKind: BuildingKind | null;
  readonly defaultLabel: string;
  /** Optional cap on how many rooms of this type may exist in one town. */
  readonly maxPerTown?: number;
  readonly footprint: FootprintSize;
  readonly floor: FloorKind;
  readonly floorOverrides: readonly RoomFloorOverride[];
  readonly wallEdges: readonly CutawayWallEdge[];
  readonly doorEdges: readonly RoomDoorEdge[];
  readonly furniture: readonly RoomFurnitureTemplate[];
  readonly slots: readonly RoomSlotTemplate[];
}

const CUTAWAY_WALLS: readonly CutawayWallEdge[] = ["north", "west"];

const OFFICE_DESK_LOCAL_COLUMNS: readonly number[] = [1, 4, 7];
const OFFICE_DESK_LOCAL_ROWS: readonly number[] = [1, 2, 4, 5];

function buildOfficeDeskTemplates(): {
  readonly furniture: readonly RoomFurnitureTemplate[];
  readonly slots: readonly RoomSlotTemplate[];
} {
  const furniture: RoomFurnitureTemplate[] = [];
  const slots: RoomSlotTemplate[] = [];
  let index = 0;

  for (const x of OFFICE_DESK_LOCAL_COLUMNS) {
    for (const y of OFFICE_DESK_LOCAL_ROWS) {
      index += 1;
      slots.push({
        idSuffix: `desk-seat-${index}`,
        kind: "desk-seat",
        tile: { x, y },
        facing: "east",
      });
      furniture.push({
        idSuffix: `desk-${index}`,
        kind: "desk",
        origin: { x: x + 1, y },
        footprint: ONE_BY_ONE,
        facing: "west",
      });
    }
  }

  furniture.push(
    {
      idSuffix: "plant-nw",
      kind: "plant",
      origin: { x: 0, y: 0 },
      footprint: ONE_BY_ONE,
      facing: "south",
    },
    {
      idSuffix: "plant-sw",
      kind: "plant",
      origin: { x: 0, y: 6 },
      footprint: ONE_BY_ONE,
      facing: "south",
    },
  );

  return { furniture, slots };
}

const OFFICE_DESK_TEMPLATES = buildOfficeDeskTemplates();

/** Fixed-footprint catalog of all room types available in the town spec. */
export const ROOM_CATALOG: Readonly<Record<RoomTypeId, RoomTypeDef>> = {
  "office-desks": {
    type: "office-desks",
    category: "indoor",
    buildingKind: "office",
    defaultLabel: "Office",
    footprint: { width: 9, height: 7 },
    floor: "office-carpet",
    floorOverrides: [],
    wallEdges: CUTAWAY_WALLS,
    doorEdges: [{ edge: "south", offset: 5 }],
    furniture: OFFICE_DESK_TEMPLATES.furniture,
    slots: OFFICE_DESK_TEMPLATES.slots,
  },
  "meeting-room": {
    type: "meeting-room",
    category: "indoor",
    buildingKind: "office",
    defaultLabel: "Meeting",
    footprint: { width: 4, height: 7 },
    floor: "meeting-wood",
    floorOverrides: [],
    wallEdges: CUTAWAY_WALLS,
    doorEdges: [],
    furniture: [
      {
        idSuffix: "meeting-table",
        kind: "meeting-table",
        origin: { x: 1, y: 3 },
        footprint: { width: 2, height: 2 },
        facing: "south",
      },
      {
        idSuffix: "whiteboard",
        kind: "whiteboard",
        origin: { x: 1, y: 0 },
        footprint: { width: 2, height: 1 },
        facing: "south",
      },
      {
        idSuffix: "water-cooler",
        kind: "water-cooler",
        origin: { x: 3, y: 0 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "plant-se",
        kind: "plant",
        origin: { x: 3, y: 6 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
    ],
    slots: [
      { idSuffix: "meeting-seat-1", kind: "meeting-seat", tile: { x: 0, y: 4 }, facing: "east" },
      { idSuffix: "meeting-seat-2", kind: "meeting-seat", tile: { x: 0, y: 3 }, facing: "east" },
      { idSuffix: "meeting-seat-3", kind: "meeting-seat", tile: { x: 1, y: 2 }, facing: "south" },
      { idSuffix: "meeting-seat-4", kind: "meeting-seat", tile: { x: 2, y: 2 }, facing: "south" },
    ],
  },
  corridor: {
    type: "corridor",
    category: "corridor",
    buildingKind: null,
    defaultLabel: "Corridor",
    footprint: { width: 1, height: 9 },
    floor: "corridor-carpet",
    floorOverrides: [],
    wallEdges: [],
    doorEdges: [
      { edge: "north", offset: 0 },
      { edge: "east", offset: 7 },
    ],
    furniture: [],
    slots: [],
  },
  "review-desk": {
    type: "review-desk",
    category: "indoor",
    buildingKind: "review-desk",
    defaultLabel: "Review Desk",
    footprint: { width: 5, height: 5 },
    floor: "review-carpet",
    floorOverrides: [],
    wallEdges: CUTAWAY_WALLS,
    doorEdges: [{ edge: "west", offset: 3 }],
    furniture: [
      {
        idSuffix: "review-table",
        kind: "review-table",
        origin: { x: 1, y: 1 },
        footprint: { width: 2, height: 2 },
        facing: "south",
      },
      {
        idSuffix: "stamp-desk-1",
        kind: "stamp-desk",
        origin: { x: 4, y: 1 },
        footprint: ONE_BY_ONE,
        facing: "west",
      },
      {
        idSuffix: "stamp-desk-2",
        kind: "stamp-desk",
        origin: { x: 4, y: 2 },
        footprint: ONE_BY_ONE,
        facing: "west",
      },
    ],
    slots: [
      { idSuffix: "seat-1", kind: "review-seat", tile: { x: 1, y: 0 }, facing: "south" },
      { idSuffix: "seat-2", kind: "review-seat", tile: { x: 2, y: 0 }, facing: "south" },
      { idSuffix: "seat-3", kind: "review-seat", tile: { x: 0, y: 1 }, facing: "east" },
      { idSuffix: "seat-4", kind: "review-seat", tile: { x: 0, y: 2 }, facing: "east" },
      { idSuffix: "seat-5", kind: "review-seat", tile: { x: 3, y: 1 }, facing: "east" },
      { idSuffix: "seat-6", kind: "review-seat", tile: { x: 3, y: 2 }, facing: "east" },
    ],
  },
  "post-office": {
    type: "post-office",
    category: "indoor",
    buildingKind: "post-office",
    defaultLabel: "Post Office",
    footprint: { width: 5, height: 5 },
    floor: "post-office-tile",
    floorOverrides: [],
    wallEdges: CUTAWAY_WALLS,
    doorEdges: [],
    furniture: [
      {
        idSuffix: "cubbies",
        kind: "mail-cubbies",
        origin: { x: 0, y: 0 },
        footprint: { width: 2, height: 1 },
        facing: "south",
      },
      {
        idSuffix: "package-pile",
        kind: "package-pile",
        origin: { x: 2, y: 0 },
        footprint: { width: 2, height: 1 },
        facing: "south",
      },
      {
        idSuffix: "counter-1",
        kind: "sorting-counter",
        origin: { x: 1, y: 1 },
        footprint: ONE_BY_ONE,
        facing: "west",
      },
      {
        idSuffix: "counter-2",
        kind: "sorting-counter",
        origin: { x: 1, y: 2 },
        footprint: ONE_BY_ONE,
        facing: "west",
      },
      {
        idSuffix: "counter-3",
        kind: "sorting-counter",
        origin: { x: 1, y: 3 },
        footprint: ONE_BY_ONE,
        facing: "west",
      },
      {
        idSuffix: "counter-4",
        kind: "sorting-counter",
        origin: { x: 3, y: 1 },
        footprint: ONE_BY_ONE,
        facing: "west",
      },
      {
        idSuffix: "counter-5",
        kind: "sorting-counter",
        origin: { x: 3, y: 2 },
        footprint: ONE_BY_ONE,
        facing: "west",
      },
      {
        idSuffix: "counter-6",
        kind: "sorting-counter",
        origin: { x: 3, y: 3 },
        footprint: ONE_BY_ONE,
        facing: "west",
      },
    ],
    slots: [
      { idSuffix: "spot-1", kind: "post-spot", tile: { x: 0, y: 1 }, facing: "east" },
      { idSuffix: "spot-2", kind: "post-spot", tile: { x: 0, y: 2 }, facing: "east" },
      { idSuffix: "spot-3", kind: "post-spot", tile: { x: 0, y: 3 }, facing: "east" },
      { idSuffix: "spot-4", kind: "post-spot", tile: { x: 2, y: 1 }, facing: "east" },
      { idSuffix: "spot-5", kind: "post-spot", tile: { x: 2, y: 2 }, facing: "east" },
      { idSuffix: "spot-6", kind: "post-spot", tile: { x: 2, y: 3 }, facing: "east" },
    ],
  },
  cafe: {
    type: "cafe",
    category: "indoor",
    buildingKind: "cafe",
    defaultLabel: "Café",
    footprint: { width: 5, height: 5 },
    floor: "cafe-tile",
    floorOverrides: [],
    wallEdges: CUTAWAY_WALLS,
    doorEdges: [],
    furniture: [
      {
        idSuffix: "counter-1",
        kind: "cafe-counter",
        origin: { x: 0, y: 0 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "snack-counter",
        kind: "snack-counter",
        origin: { x: 1, y: 0 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "food-counter",
        kind: "food-counter",
        origin: { x: 2, y: 0 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "table-1",
        kind: "cafe-table",
        origin: { x: 1, y: 2 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "table-2",
        kind: "cafe-table",
        origin: { x: 3, y: 2 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "table-3",
        kind: "cafe-table",
        origin: { x: 2, y: 4 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
    ],
    slots: [
      { idSuffix: "seat-1", kind: "cafe-seat", tile: { x: 1, y: 1 }, facing: "north" },
      { idSuffix: "seat-2", kind: "cafe-seat", tile: { x: 3, y: 1 }, facing: "south" },
      { idSuffix: "seat-3", kind: "cafe-seat", tile: { x: 2, y: 3 }, facing: "south" },
      { idSuffix: "seat-4", kind: "cafe-seat", tile: { x: 0, y: 2 }, facing: "east" },
      { idSuffix: "seat-5", kind: "cafe-seat", tile: { x: 2, y: 2 }, facing: "east" },
      { idSuffix: "seat-6", kind: "cafe-seat", tile: { x: 1, y: 4 }, facing: "east" },
      { idSuffix: "seat-7", kind: "cafe-seat", tile: { x: 2, y: 1 }, facing: "north" },
    ],
  },
  library: {
    type: "library",
    category: "indoor",
    buildingKind: "library",
    defaultLabel: "Library",
    footprint: { width: 5, height: 5 },
    floor: "library-wood",
    floorOverrides: [],
    wallEdges: CUTAWAY_WALLS,
    doorEdges: [{ edge: "south", offset: 2 }],
    furniture: [
      {
        idSuffix: "bookshelf-1",
        kind: "bookshelf",
        origin: { x: 0, y: 0 },
        footprint: { width: 2, height: 1 },
        facing: "south",
      },
      {
        idSuffix: "bookshelf-2",
        kind: "bookshelf",
        origin: { x: 2, y: 0 },
        footprint: { width: 2, height: 1 },
        facing: "south",
      },
      {
        idSuffix: "bookshelf-3",
        kind: "bookshelf",
        origin: { x: 2, y: 2 },
        footprint: { width: 2, height: 1 },
        facing: "south",
      },
      {
        idSuffix: "reading-chair-1",
        kind: "reading-chair",
        origin: { x: 0, y: 2 },
        footprint: ONE_BY_ONE,
        facing: "east",
      },
      {
        idSuffix: "reading-chair-2",
        kind: "reading-chair",
        origin: { x: 1, y: 4 },
        footprint: ONE_BY_ONE,
        facing: "north",
      },
    ],
    slots: [
      { idSuffix: "seat-1", kind: "library-seat", tile: { x: 0, y: 1 }, facing: "north" },
      { idSuffix: "seat-2", kind: "library-seat", tile: { x: 1, y: 1 }, facing: "north" },
      { idSuffix: "seat-3", kind: "library-seat", tile: { x: 2, y: 1 }, facing: "north" },
      { idSuffix: "seat-4", kind: "library-seat", tile: { x: 3, y: 1 }, facing: "north" },
      { idSuffix: "seat-5", kind: "library-seat", tile: { x: 2, y: 3 }, facing: "north" },
      { idSuffix: "seat-6", kind: "library-seat", tile: { x: 3, y: 3 }, facing: "north" },
    ],
  },
  "clock-tower": {
    type: "clock-tower",
    category: "outdoor",
    buildingKind: null,
    defaultLabel: "Clock Tower",
    footprint: { width: 5, height: 5 },
    floor: "grass",
    floorOverrides: [],
    wallEdges: [],
    doorEdges: [],
    furniture: [
      {
        idSuffix: "tower",
        kind: "clock-tower",
        origin: { x: 2, y: 2 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "flower-bed-1",
        kind: "flower-bed",
        origin: { x: 1, y: 1 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "flower-bed-2",
        kind: "flower-bed",
        origin: { x: 2, y: 1 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "flower-bed-3",
        kind: "flower-bed",
        origin: { x: 3, y: 1 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "flower-bed-4",
        kind: "flower-bed",
        origin: { x: 1, y: 2 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "flower-bed-5",
        kind: "flower-bed",
        origin: { x: 3, y: 2 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "flower-bed-6",
        kind: "flower-bed",
        origin: { x: 1, y: 3 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "flower-bed-7",
        kind: "flower-bed",
        origin: { x: 2, y: 3 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "flower-bed-8",
        kind: "flower-bed",
        origin: { x: 3, y: 3 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
    ],
    slots: [
      { idSuffix: "spot-1", kind: "clock-spot", tile: { x: 4, y: 1 }, facing: "west" },
      { idSuffix: "spot-2", kind: "clock-spot", tile: { x: 4, y: 3 }, facing: "west" },
      { idSuffix: "spot-3", kind: "clock-spot", tile: { x: 1, y: 4 }, facing: "north" },
      { idSuffix: "spot-4", kind: "clock-spot", tile: { x: 3, y: 4 }, facing: "north" },
      { idSuffix: "spot-5", kind: "clock-spot", tile: { x: 3, y: 0 }, facing: "south" },
      { idSuffix: "spot-6", kind: "clock-spot", tile: { x: 0, y: 3 }, facing: "east" },
    ],
  },
  gym: {
    type: "gym",
    category: "indoor",
    buildingKind: "gym",
    defaultLabel: "Gym",
    footprint: { width: 5, height: 5 },
    floor: "gym-mat",
    floorOverrides: [],
    wallEdges: CUTAWAY_WALLS,
    doorEdges: [{ edge: "south", offset: 2 }],
    furniture: [
      {
        idSuffix: "weight-rack-1",
        kind: "weight-rack",
        origin: { x: 0, y: 0 },
        footprint: { width: 2, height: 1 },
        facing: "south",
      },
      {
        idSuffix: "weight-rack-2",
        kind: "weight-rack",
        origin: { x: 3, y: 0 },
        footprint: { width: 2, height: 1 },
        facing: "south",
      },
      {
        idSuffix: "treadmill-1",
        kind: "treadmill",
        origin: { x: 1, y: 2 },
        footprint: ONE_BY_ONE,
        facing: "west",
      },
      {
        idSuffix: "treadmill-2",
        kind: "treadmill",
        origin: { x: 1, y: 3 },
        footprint: ONE_BY_ONE,
        facing: "west",
      },
      {
        idSuffix: "weight-bench-1",
        kind: "weight-bench",
        origin: { x: 4, y: 2 },
        footprint: ONE_BY_ONE,
        facing: "west",
      },
      {
        idSuffix: "weight-bench-2",
        kind: "weight-bench",
        origin: { x: 4, y: 3 },
        footprint: ONE_BY_ONE,
        facing: "west",
      },
    ],
    slots: [
      { idSuffix: "spot-1", kind: "gym-spot", tile: { x: 0, y: 1 }, facing: "north" },
      { idSuffix: "spot-2", kind: "gym-spot", tile: { x: 3, y: 1 }, facing: "north" },
      { idSuffix: "spot-3", kind: "gym-spot", tile: { x: 0, y: 2 }, facing: "east" },
      { idSuffix: "spot-4", kind: "gym-spot", tile: { x: 3, y: 2 }, facing: "east" },
      { idSuffix: "spot-5", kind: "gym-spot", tile: { x: 0, y: 3 }, facing: "east" },
      { idSuffix: "spot-6", kind: "gym-spot", tile: { x: 3, y: 3 }, facing: "east" },
    ],
  },
  "ceo-office": {
    type: "ceo-office",
    category: "indoor",
    buildingKind: "ceo-office",
    defaultLabel: "CEO Office",
    maxPerTown: 1,
    footprint: { width: 8, height: 7 },
    floor: "ceo-carpet",
    floorOverrides: [],
    wallEdges: CUTAWAY_WALLS,
    doorEdges: [{ edge: "south", offset: 3 }],
    furniture: [
      {
        idSuffix: "plant-nw",
        kind: "plant",
        origin: { x: 0, y: 0 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "plant-ne",
        kind: "plant",
        origin: { x: 7, y: 0 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "desk",
        kind: "desk",
        origin: { x: 2, y: 1 },
        footprint: ONE_BY_ONE,
        facing: "west",
      },
      {
        idSuffix: "waiting-sofa-1",
        kind: "waiting-sofa",
        origin: { x: 4, y: 0 },
        footprint: { width: 2, height: 1 },
        facing: "south",
      },
      {
        idSuffix: "waiting-sofa-2",
        kind: "waiting-sofa",
        origin: { x: 1, y: 3 },
        footprint: { width: 2, height: 1 },
        facing: "south",
      },
    ],
    slots: [
      { idSuffix: "desk-seat", kind: "desk-seat", tile: { x: 1, y: 1 }, facing: "east" },
      { idSuffix: "sofa-seat-1", kind: "ceo-sofa-seat", tile: { x: 4, y: 1 }, facing: "south" },
      { idSuffix: "sofa-seat-2", kind: "ceo-sofa-seat", tile: { x: 5, y: 1 }, facing: "south" },
      { idSuffix: "sofa-seat-3", kind: "ceo-sofa-seat", tile: { x: 1, y: 4 }, facing: "south" },
      { idSuffix: "sofa-seat-4", kind: "ceo-sofa-seat", tile: { x: 2, y: 4 }, facing: "south" },
      { idSuffix: "chair-seat-1", kind: "ceo-chair-seat", tile: { x: 4, y: 3 }, facing: "south" },
      { idSuffix: "chair-seat-2", kind: "ceo-chair-seat", tile: { x: 6, y: 3 }, facing: "south" },
      { idSuffix: "chair-seat-3", kind: "ceo-chair-seat", tile: { x: 4, y: 5 }, facing: "east" },
      { idSuffix: "chair-seat-4", kind: "ceo-chair-seat", tile: { x: 6, y: 5 }, facing: "east" },
    ],
  },
  "usage-vault": {
    type: "usage-vault",
    category: "outdoor",
    buildingKind: null,
    defaultLabel: "Usage Vault",
    maxPerTown: 1,
    footprint: { width: 4, height: 4 },
    floor: "vault-stone",
    floorOverrides: [],
    wallEdges: [],
    doorEdges: [],
    furniture: [
      {
        idSuffix: "vault",
        kind: "usage-vault",
        origin: { x: 0, y: 0 },
        footprint: { width: 4, height: 4 },
        facing: "south",
      },
    ],
    slots: [],
  },
  home: {
    type: "home",
    category: "indoor",
    buildingKind: "house",
    defaultLabel: "Home",
    footprint: { width: 5, height: 5 },
    floor: "house-wood",
    floorOverrides: [
      { rect: { x: 0, y: 0, width: 1, height: 3 }, floor: "kitchen-tile" },
    ],
    wallEdges: CUTAWAY_WALLS,
    doorEdges: [],
    furniture: [
      {
        idSuffix: "fridge",
        kind: "fridge",
        origin: { x: 0, y: 0 },
        footprint: ONE_BY_ONE,
        facing: "east",
      },
      {
        idSuffix: "stove",
        kind: "stove",
        origin: { x: 0, y: 1 },
        footprint: ONE_BY_ONE,
        facing: "east",
      },
      {
        idSuffix: "counter",
        kind: "counter",
        origin: { x: 0, y: 2 },
        footprint: ONE_BY_ONE,
        facing: "east",
      },
      {
        idSuffix: "bed",
        kind: "bed",
        origin: { x: 2, y: 0 },
        footprint: { width: 1, height: 2 },
        facing: "south",
      },
      {
        idSuffix: "nightstand",
        kind: "nightstand",
        origin: { x: 3, y: 0 },
        footprint: ONE_BY_ONE,
        facing: "south",
      },
      {
        idSuffix: "sofa",
        kind: "sofa",
        origin: { x: 1, y: 3 },
        footprint: { width: 2, height: 1 },
        facing: "south",
      },
      {
        idSuffix: "small-table",
        kind: "small-table",
        origin: { x: 2, y: 4 },
        footprint: ONE_BY_ONE,
        facing: "north",
      },
    ],
    slots: [
      { idSuffix: "bedside", kind: "bedside", tile: { x: 1, y: 1 }, facing: "east" },
    ],
  },
  park: {
    type: "park",
    category: "outdoor",
    buildingKind: null,
    defaultLabel: "Park",
    footprint: { width: 11, height: 8 },
    floor: "grass",
    floorOverrides: [
      { rect: { x: 4, y: 2, width: 4, height: 4 }, floor: "plaza" },
      { rect: { x: 5, y: 0, width: 2, height: 2 }, floor: "path" },
      { rect: { x: 5, y: 6, width: 2, height: 2 }, floor: "path" },
      { rect: { x: 0, y: 3, width: 4, height: 2 }, floor: "path" },
      { rect: { x: 8, y: 3, width: 3, height: 2 }, floor: "path" },
    ],
    wallEdges: [],
    doorEdges: [],
    furniture: [
      {
        idSuffix: "fountain",
        kind: "fountain",
        origin: { x: 5, y: 3 },
        footprint: { width: 2, height: 2 },
        facing: "south",
      },
    ],
    slots: [
      { idSuffix: "bench-1", kind: "bench-seat", tile: { x: 4, y: 0 }, facing: "east" },
      { idSuffix: "bench-2", kind: "bench-seat", tile: { x: 1, y: 2 }, facing: "south" },
      { idSuffix: "bench-3", kind: "bench-seat", tile: { x: 7, y: 0 }, facing: "south" },
      { idSuffix: "bench-4", kind: "bench-seat", tile: { x: 9, y: 0 }, facing: "south" },
      { idSuffix: "bench-5", kind: "bench-seat", tile: { x: 8, y: 2 }, facing: "west" },
      { idSuffix: "bench-6", kind: "bench-seat", tile: { x: 2, y: 5 }, facing: "east" },
      { idSuffix: "bench-7", kind: "bench-seat", tile: { x: 1, y: 7 }, facing: "north" },
      { idSuffix: "bench-8", kind: "bench-seat", tile: { x: 8, y: 5 }, facing: "west" },
      { idSuffix: "bench-9", kind: "bench-seat", tile: { x: 7, y: 7 }, facing: "north" },
      { idSuffix: "bench-10", kind: "bench-seat", tile: { x: 9, y: 7 }, facing: "north" },
    ],
  },
};

/** Type guard verifying whether an unknown value is a registered `RoomTypeId`. */
export function isRoomTypeId(value: unknown): value is RoomTypeId {
  return typeof value === "string" && Object.hasOwn(ROOM_CATALOG, value);
}
