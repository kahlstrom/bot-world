import type { WorldBot } from "../server/server.ts";
import { claimStableHashSlot, fnv1a32 } from "../shared/hash.ts";
import { tileDepth, tileKey, type TileCoord } from "./grid.ts";
import type {
  FurnitureItem,
  ItemRoleKind,
  RoomTypeId,
  TownSlot,
} from "./rooms.ts";
import {
  DEFAULT_TOWN_MAP,
  rectTiles,
  roomRectsOfType,
  townMapRegions,
  type TownMap,
} from "./townMap.ts";

export type ZoneKind = "work" | "lounge" | "homes" | "civic";

const ALL_ROLES: readonly ItemRoleKind[] = [
  "work",
  "collaborate",
  "library",
  "cafe",
  "gym",
  "review",
  "waiting",
  "post-office",
  "rest",
  "sleep",
  "clock-tower",
];

/** Softness constant for inverse-distance proximity weights: `1 / (PROXIMITY_SOFTNESS + d)`. */
const PROXIMITY_SOFTNESS = 2;

const ORTHOGONAL_STEPS: readonly TileCoord[] = [
  { x: 1, y: 0 },
  { x: 0, y: 1 },
  { x: -1, y: 0 },
  { x: 0, y: -1 },
];

export interface ZoneRegion {
  readonly id: string;
  readonly kind: ZoneKind;
  readonly label: string;
  readonly tiles: readonly TileCoord[];
}

/** One walkable station tile derived from a role-bearing town object. */
interface RoleStation {
  readonly id: string;
  readonly role: ItemRoleKind;
  readonly tile: TileCoord;
  /** Owning object id (shared across slots of multi-slot objects like meeting tables or sofas). */
  readonly itemId: string;
  /** Optional bot id explicitly assigned to this station object. */
  readonly assignedBotId?: string;
}

export interface PlacementLayout {
  readonly workTiles: readonly TileCoord[];
  readonly loungeTiles: readonly TileCoord[];
  readonly loungeSpots?: readonly TileCoord[];
  readonly homeTiles: readonly TileCoord[];
  readonly walkableTiles?: ReadonlySet<string>;
  /** Role-bearing stations compiled from a `TownMap` (or supplied directly in tests). */
  readonly stations: readonly RoleStation[];
}

export interface WorldLayout extends PlacementLayout {
  readonly cols: number;
  readonly rows: number;
  readonly zones: readonly ZoneRegion[];
  readonly loungeSpots: readonly TileCoord[];
  readonly townMap?: TownMap;
}

interface TownWorldLayout extends WorldLayout {
  readonly deskSeats: readonly TileCoord[];
  readonly meetingSeats: readonly TileCoord[];
  readonly meetingRoomTiles: readonly TileCoord[];
  readonly postOfficeSlots: readonly TileCoord[];
  readonly cafeSlots: readonly TileCoord[];
  readonly reviewDeskSlots: readonly TileCoord[];
  readonly librarySlots: readonly TileCoord[];
  readonly clockTowerSlots: readonly TileCoord[];
  readonly gymSlots: readonly TileCoord[];
  readonly ceoOfficeSlots: readonly TileCoord[];
  readonly walkableTiles: ReadonlySet<string>;
  readonly townMap: TownMap;
}

/** Minimal bot shape needed by pure placement. `WorldBot` satisfies this directly. */
export interface PlaceableBot {
  readonly id: string;
  readonly state: WorldBot["state"];
  readonly peers: WorldBot["peers"];
  readonly activity?: WorldBot["activity"];
  readonly rosterOnly?: boolean;
}

/** Active social gathering target used to steer idle participants toward a region. */
interface SocialGatheringPull {
  readonly id: string;
  readonly regionLabel: string;
  readonly hostBotId: string;
  readonly invitedBotIds: readonly string[];
  readonly createdAt?: number;
  readonly expiresAt?: number;
}

/** Optional runtime context for `placeBots` (last-known tiles and deterministic RNG/seed). */
export interface PlaceBotsOptions {
  /** Last-known standing tile per bot id; used for proximity weighting and stay-put fallback. */
  readonly currentTiles?: ReadonlyMap<string, TileCoord>;
  /** Optional RNG returning values in `[0, 1)` for distance-weighted station selection. */
  readonly rng?: () => number;
  /** Optional integer seed used to derive deterministic per-bot rolls when `rng` is omitted. */
  readonly seed?: number;
  /** Active organic gatherings steering idle host/invited non-roster-only bots toward region tiles. */
  readonly gatherings?: readonly SocialGatheringPull[];
  /** Optional timestamp (Unix ms) used to ignore expired gatherings when `expiresAt` is set. */
  readonly nowMs?: number;
}

interface PlacedBot<T extends PlaceableBot = WorldBot> {
  readonly bot: T;
  readonly tile: TileCoord;
  readonly homeTile: TileCoord | null;
  readonly zone: ZoneKind;
  readonly depth: number;
}

/** Deterministic 32-bit Mulberry32 PRNG returning floats in `[0, 1)`. */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function zoneKindForRoomType(type: RoomTypeId): ZoneKind | null {
  switch (type) {
    case "office-desks":
    case "meeting-room":
      return "work";
    case "park":
      return "lounge";
    case "home":
      return "homes";
    case "post-office":
    case "cafe":
    case "review-desk":
    case "library":
    case "clock-tower":
    case "gym":
    case "ceo-office":
    case "usage-vault":
      return "civic";
    case "corridor":
      return null;
    default: {
      const unreachable: never = type;
      throw new Error(`Unhandled room type: ${String(unreachable)}`);
    }
  }
}

function roleForSlotKind(kind: TownSlot["kind"]): ItemRoleKind {
  switch (kind) {
    case "desk-seat":
      return "work";
    case "meeting-seat":
      return "collaborate";
    case "bench-seat":
    case "rest-spot":
      return "rest";
    case "bedside":
      return "sleep";
    case "post-spot":
      return "post-office";
    case "cafe-seat":
      return "cafe";
    case "review-seat":
      return "review";
    case "library-seat":
      return "library";
    case "clock-spot":
      return "clock-tower";
    case "gym-spot":
      return "gym";
    case "ceo-sofa-seat":
    case "ceo-chair-seat":
      return "waiting";
    default: {
      const unreachable: never = kind;
      throw new Error(`Unhandled town slot kind: ${String(unreachable)}`);
    }
  }
}

function zoneKindForRole(role: ItemRoleKind): ZoneKind {
  switch (role) {
    case "work":
    case "collaborate":
      return "work";
    case "rest":
      return "lounge";
    case "sleep":
      return "homes";
    case "post-office":
    case "cafe":
    case "review":
    case "library":
    case "clock-tower":
    case "gym":
    case "waiting":
      return "civic";
    default: {
      const unreachable: never = role;
      throw new Error(`Unhandled station role: ${String(unreachable)}`);
    }
  }
}

function manhattanDistance(a: TileCoord, b: TileCoord): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function distanceToFurniture(tile: TileCoord, item: FurnitureItem): number {
  const minX = item.origin.x;
  const maxX = item.origin.x + item.footprint.width - 1;
  const minY = item.origin.y;
  const maxY = item.origin.y + item.footprint.height - 1;
  const dx = tile.x < minX ? minX - tile.x : tile.x > maxX ? tile.x - maxX : 0;
  const dy = tile.y < minY ? minY - tile.y : tile.y > maxY ? tile.y - maxY : 0;
  return dx + dy;
}

function findNearestItemId(
  tile: TileCoord,
  items: readonly FurnitureItem[],
): string | undefined {
  let bestId: string | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const item of items) {
    const dist = distanceToFurniture(tile, item);
    if (dist < bestDist) {
      bestDist = dist;
      bestId = item.id;
    }
  }
  return bestId;
}

/** Derives a `TownWorldLayout` directly from a pure `TownMap` definition. */
export function createWorldLayoutFromTownMap(map: TownMap): TownWorldLayout {
  const deskSeats: TileCoord[] = [];
  const meetingSeats: TileCoord[] = [];
  const loungeSpots: TileCoord[] = [];
  const homeTiles: TileCoord[] = [];
  const postOfficeSlots: TileCoord[] = [];
  const cafeSlots: TileCoord[] = [];
  const reviewDeskSlots: TileCoord[] = [];
  const librarySlots: TileCoord[] = [];
  const clockTowerSlots: TileCoord[] = [];
  const gymSlots: TileCoord[] = [];
  const ceoOfficeSlots: TileCoord[] = [];
  const stations: RoleStation[] = [];

  const meetingTables = map.furniture.filter((item) => item.kind === "meeting-table");

  for (const slot of map.slots) {
    const slotKey = tileKey(slot.tile);

    let itemId: string;
    const assignedBotId: string | undefined = slot.assignedBotId;

    switch (slot.kind) {
      case "desk-seat":
        deskSeats.push(slot.tile);
        itemId = slot.itemId ?? slot.id;
        break;
      case "meeting-seat":
        meetingSeats.push(slot.tile);
        itemId = slot.itemId ?? findNearestItemId(slot.tile, meetingTables) ?? slot.id;
        break;
      case "bench-seat":
      case "rest-spot":
        loungeSpots.push(slot.tile);
        itemId = slot.itemId ?? slot.id;
        break;
      case "bedside":
        homeTiles.push(slot.tile);
        itemId = slot.itemId ?? slot.houseId;
        break;
      case "post-spot":
        postOfficeSlots.push(slot.tile);
        itemId = slot.itemId ?? slot.id;
        break;
      case "cafe-seat":
        cafeSlots.push(slot.tile);
        itemId = slot.itemId ?? slot.id;
        break;
      case "review-seat":
        reviewDeskSlots.push(slot.tile);
        itemId = slot.itemId ?? slot.id;
        break;
      case "library-seat":
        librarySlots.push(slot.tile);
        itemId = slot.itemId ?? slot.id;
        break;
      case "clock-spot":
        clockTowerSlots.push(slot.tile);
        itemId = slot.itemId ?? slot.id;
        break;
      case "gym-spot":
        gymSlots.push(slot.tile);
        itemId = slot.itemId ?? slot.id;
        break;
      case "ceo-sofa-seat":
      case "ceo-chair-seat":
        ceoOfficeSlots.push(slot.tile);
        itemId = slot.itemId ?? slot.id;
        break;
      default: {
        const unreachable: never = slot;
        throw new Error(`Unhandled town slot kind: ${String(unreachable)}`);
      }
    }

    if (map.walkableTileKeys.has(slotKey)) {
      stations.push({
        id: slot.id,
        role: roleForSlotKind(slot.kind),
        tile: slot.tile,
        itemId,
        ...(assignedBotId !== undefined ? { assignedBotId } : {}),
      });
    }
  }

  const meetingRoomRects = roomRectsOfType(map, "meeting-room");
  const meetingRoomTiles = dedupeTiles(
    meetingRoomRects.flatMap((rect) => rectTiles(rect)),
  ).filter((tile) => map.walkableTileKeys.has(tileKey(tile)));
  const parkRects = roomRectsOfType(map, "park");
  const loungeTiles = dedupeTiles(parkRects.flatMap((rect) => rectTiles(rect))).filter((tile) =>
    map.walkableTileKeys.has(tileKey(tile)),
  );

  const zones: readonly ZoneRegion[] = townMapRegions(map).flatMap((region) => {
    if (region.roomType === "corridor") {
      return [];
    }
    const kind: ZoneKind =
      region.roomType !== undefined ? (zoneKindForRoomType(region.roomType) ?? "civic") : "civic";
    return [
      {
        id: region.id,
        kind,
        label: region.label,
        tiles: rectTiles(region.rect),
      },
    ];
  });

  return {
    cols: map.cols,
    rows: map.rows,
    zones,
    workTiles: [...deskSeats, ...meetingSeats],
    deskSeats,
    meetingSeats,
    meetingRoomTiles,
    loungeTiles,
    loungeSpots,
    homeTiles,
    postOfficeSlots,
    cafeSlots,
    reviewDeskSlots,
    librarySlots,
    clockTowerSlots,
    gymSlots,
    ceoOfficeSlots,
    walkableTiles: map.walkableTileKeys,
    stations,
    townMap: map,
  };
}

export const DEFAULT_WORLD_LAYOUT: TownWorldLayout = createWorldLayoutFromTownMap(DEFAULT_TOWN_MAP);

function isWalkable(tile: TileCoord, layout: PlacementLayout): boolean {
  return layout.walkableTiles === undefined || layout.walkableTiles.has(tileKey(tile));
}

/** Returns `tiles` deduplicated by discrete coordinate key while preserving first-seen order. */
export function dedupeTiles(tiles: readonly TileCoord[]): TileCoord[] {
  const seen = new Set<string>();
  const unique: TileCoord[] = [];
  for (const tile of tiles) {
    const key = tileKey(tile);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(tile);
    }
  }
  return unique;
}

function hasGridBounds(
  layout: PlacementLayout,
): layout is PlacementLayout & { readonly cols: number; readonly rows: number } {
  return (
    "cols" in layout &&
    "rows" in layout &&
    typeof layout.cols === "number" &&
    typeof layout.rows === "number"
  );
}

function hasTownMap(
  layout: PlacementLayout,
): layout is PlacementLayout & { readonly townMap: TownMap } {
  return (
    "townMap" in layout &&
    layout.townMap !== undefined &&
    typeof layout.townMap === "object" &&
    layout.townMap !== null &&
    "rooms" in layout.townMap &&
    Array.isArray(layout.townMap.rooms)
  );
}

function hasZones(
  layout: PlacementLayout,
): layout is PlacementLayout & { readonly zones: readonly ZoneRegion[] } {
  return "zones" in layout && Array.isArray(layout.zones);
}

function resolveGridBounds(
  layout: PlacementLayout,
): { readonly cols: number; readonly rows: number } {
  if (hasGridBounds(layout)) {
    return { cols: layout.cols, rows: layout.rows };
  }
  let maxX = -1;
  let maxY = -1;
  const tileLists: readonly (readonly TileCoord[])[] = [
    layout.workTiles,
    layout.loungeTiles,
    layout.loungeSpots ?? [],
    layout.homeTiles,
    layout.stations.map((station) => station.tile),
    ...(hasZones(layout) ? layout.zones.map((zone) => zone.tiles) : []),
  ];
  for (const list of tileLists) {
    for (const tile of list) {
      if (tile.x > maxX) {
        maxX = tile.x;
      }
      if (tile.y > maxY) {
        maxY = tile.y;
      }
    }
  }
  return { cols: Math.max(0, maxX + 1), rows: Math.max(0, maxY + 1) };
}

/** Returns true when a gathering has not expired as of `nowMs` (or has no expiry bound). */
export function isGatheringActive(
  gathering: Pick<SocialGatheringPull, "expiresAt">,
  nowMs: number | undefined,
): boolean {
  if (nowMs === undefined || gathering.expiresAt === undefined) {
    return true;
  }
  return gathering.expiresAt > nowMs;
}

/** Resolves matching region ids and deduplicated tiles for a gathering `regionLabel` (case-insensitive). */
export function resolveGatheringRegionMatch(
  layout: PlacementLayout,
  regionLabel: string,
): {
  readonly regionIds: readonly string[];
  readonly tiles: readonly TileCoord[];
} {
  const normalizedTarget = regionLabel.trim().toLowerCase();
  if (normalizedTarget.length === 0) {
    return { regionIds: [], tiles: [] };
  }

  if (hasTownMap(layout)) {
    const regionIds: string[] = [];
    const tiles: TileCoord[] = [];
    for (const region of townMapRegions(layout.townMap)) {
      if (region.label.trim().toLowerCase() !== normalizedTarget) {
        continue;
      }
      regionIds.push(region.id);
      tiles.push(...rectTiles(region.rect));
    }
    return { regionIds, tiles: dedupeTiles(tiles) };
  }

  if (hasZones(layout)) {
    const regionIds: string[] = [];
    const tiles: TileCoord[] = [];
    for (const zone of layout.zones) {
      if (zone.label.trim().toLowerCase() !== normalizedTarget) {
        continue;
      }
      regionIds.push(zone.id);
      tiles.push(...zone.tiles);
    }
    return { regionIds, tiles: dedupeTiles(tiles) };
  }

  return { regionIds: [], tiles: [] };
}

interface ResolvedStationIndex {
  readonly byRole: ReadonlyMap<ItemRoleKind, readonly RoleStation[]>;
  readonly assignedSleepByBotId: ReadonlyMap<string, TileCoord>;
  readonly assignedBotIdByTileKey: ReadonlyMap<string, string>;
  readonly assignedTileKeys: ReadonlySet<string>;
  readonly stationTileKeys: ReadonlySet<string>;
  readonly gatheringPreferredTileKeys: ReadonlySet<string>;
}

function buildStationIndex(layout: PlacementLayout): ResolvedStationIndex {
  const byRole = new Map<ItemRoleKind, RoleStation[]>();
  const seenRoleTile = new Set<string>();
  const assignedSleepByBotId = new Map<string, TileCoord>();
  const assignedBotIdByTileKey = new Map<string, string>();
  const assignedTileKeys = new Set<string>();
  const stationTileKeys = new Set<string>();
  const gatheringPreferredTileKeys = new Set<string>();

  for (const role of ALL_ROLES) {
    byRole.set(role, []);
  }

  for (const station of layout.stations) {
    if (!isWalkable(station.tile, layout)) {
      continue;
    }
    const key = tileKey(station.tile);
    stationTileKeys.add(key);
    if (
      station.assignedBotId === undefined &&
      (station.role === "rest" || station.role === "cafe" || station.role === "collaborate")
    ) {
      gatheringPreferredTileKeys.add(key);
    }
    const dedupeKey = `${station.role}:${key}`;
    if (seenRoleTile.has(dedupeKey)) {
      continue;
    }
    seenRoleTile.add(dedupeKey);
    byRole.get(station.role)?.push(station);

    if (station.assignedBotId !== undefined) {
      assignedTileKeys.add(key);
      if (!assignedBotIdByTileKey.has(key)) {
        assignedBotIdByTileKey.set(key, station.assignedBotId);
      }
      if (station.role === "sleep" && !assignedSleepByBotId.has(station.assignedBotId)) {
        assignedSleepByBotId.set(station.assignedBotId, station.tile);
      }
    }
  }

  return {
    byRole,
    assignedSleepByBotId,
    assignedBotIdByTileKey,
    assignedTileKeys,
    stationTileKeys,
    gatheringPreferredTileKeys,
  };
}

function neededRoleForBot(bot: PlaceableBot): ItemRoleKind {
  if (bot.rosterOnly === true) {
    switch (bot.state) {
      case "working":
      case "collaborating":
        return "work";
      case "waiting":
      case "idle":
        return "rest";
      case "off":
        return "sleep";
      default: {
        const unreachable: never = bot.state;
        throw new Error(`Unhandled bot state: ${String(unreachable)}`);
      }
    }
  }

  switch (bot.activity) {
    case "post-office":
      return "post-office";
    case "cafe":
      return "cafe";
    case "review-desk":
      return "review";
    case "library":
      return "library";
    case "clock-tower":
      return "clock-tower";
    case "gym":
      return "gym";
    case null:
    case undefined:
      break;
    default: {
      const unreachable: never = bot.activity;
      throw new Error(`Unhandled bot activity: ${String(unreachable)}`);
    }
  }

  switch (bot.state) {
    case "working":
      return "work";
    case "collaborating":
      return "collaborate";
    case "waiting":
      return "waiting";
    case "idle":
      return "rest";
    case "off":
      return "sleep";
    default: {
      const unreachable: never = bot.state;
      throw new Error(`Unhandled bot state: ${String(unreachable)}`);
    }
  }
}

function isStationEligibleForBot(
  station: RoleStation,
  botId: string,
  occupied: ReadonlySet<string>,
): boolean {
  if (station.assignedBotId !== undefined && station.assignedBotId !== botId) {
    return false;
  }
  return !occupied.has(tileKey(station.tile));
}

function tileProximityWeight(tile: TileCoord, origin: TileCoord | undefined): number {
  if (origin === undefined) {
    return 1;
  }
  return 1 / (PROXIMITY_SOFTNESS + manhattanDistance(origin, tile));
}

function pickWeightedCandidate<T>(
  candidates: readonly [T, ...T[]],
  getTile: (candidate: T) => TileCoord,
  origin: TileCoord | undefined,
  draw: () => number,
): T {
  if (candidates.length === 1) {
    return candidates[0];
  }

  let totalWeight = 0;
  const weights: number[] = [];
  for (const candidate of candidates) {
    const weight = tileProximityWeight(getTile(candidate), origin);
    weights.push(weight);
    totalWeight += weight;
  }

  const rawRoll = draw();
  const normalizedRoll = Number.isFinite(rawRoll)
    ? Math.min(Math.max(rawRoll, 0), 1 - Number.EPSILON)
    : 0;
  let threshold = normalizedRoll * totalWeight;

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    const weight = weights[i];
    if (candidate === undefined || weight === undefined) {
      continue;
    }
    threshold -= weight;
    if (threshold < 0) {
      return candidate;
    }
  }
  return candidates[candidates.length - 1] ?? candidates[0];
}

function asNonEmpty<T>(items: readonly T[]): readonly [T, ...T[]] | null {
  const [first, ...rest] = items;
  if (first === undefined) {
    return null;
  }
  return [first, ...rest];
}

function minManhattanToTiles(tile: TileCoord, targets: readonly TileCoord[]): number {
  let best = Number.POSITIVE_INFINITY;
  for (const target of targets) {
    const dist = manhattanDistance(tile, target);
    if (dist < best) {
      best = dist;
    }
  }
  return best;
}

function buildPeerGraph<T extends PlaceableBot>(
  bots: readonly T[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const ids = new Set(bots.map((bot) => bot.id));
  const adjacency = new Map<string, Set<string>>();
  for (const bot of bots) {
    adjacency.set(bot.id, new Set<string>());
  }
  for (const bot of bots) {
    if (bot.rosterOnly === true) {
      continue;
    }
    for (const peer of bot.peers) {
      if (peer.id === bot.id || !ids.has(peer.id)) {
        continue;
      }
      adjacency.get(bot.id)?.add(peer.id);
      adjacency.get(peer.id)?.add(bot.id);
    }
  }
  return adjacency;
}

function extractPeerComponents<T extends PlaceableBot>(
  bots: readonly T[],
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
): { readonly groups: T[][]; readonly solos: T[] } {
  const botById = new Map(bots.map((bot) => [bot.id, bot]));
  const visited = new Set<string>();
  const groups: T[][] = [];
  const solos: T[] = [];

  for (const bot of bots) {
    if (visited.has(bot.id)) {
      continue;
    }
    const queue: string[] = [bot.id];
    visited.add(bot.id);
    const ordered: T[] = [];
    let cursor = 0;

    while (cursor < queue.length) {
      const currentId = queue[cursor];
      cursor += 1;
      if (currentId === undefined) {
        continue;
      }
      const currentBot = botById.get(currentId);
      if (currentBot !== undefined) {
        ordered.push(currentBot);
      }
      const neighbors = Array.from(adjacency.get(currentId) ?? []).sort((a, b) =>
        a.localeCompare(b),
      );
      for (const neighborId of neighbors) {
        if (!visited.has(neighborId)) {
          visited.add(neighborId);
          queue.push(neighborId);
        }
      }
    }

    if (ordered.length >= 2) {
      groups.push(ordered);
    } else if (ordered[0] !== undefined) {
      solos.push(ordered[0]);
    }
  }

  return { groups, solos };
}

function collectRoomTileKeys(layout: PlacementLayout): ReadonlySet<string> {
  const keys = new Set<string>();
  if (hasTownMap(layout)) {
    const regions = layout.townMap.regions;
    if (regions !== undefined && regions.length > 0) {
      for (const region of regions) {
        for (const tile of rectTiles(region.rect)) {
          keys.add(tileKey(tile));
        }
      }
      return keys;
    }
    for (const room of layout.townMap.rooms) {
      for (const tile of rectTiles(room.rect)) {
        keys.add(tileKey(tile));
      }
    }
    return keys;
  }
  const tileLists: readonly (readonly TileCoord[])[] = [
    layout.workTiles,
    layout.homeTiles,
    layout.stations.filter((station) => station.role !== "rest").map((station) => station.tile),
    ...(hasZones(layout) ? layout.zones.map((zone) => zone.tiles) : []),
  ];
  for (const list of tileLists) {
    for (const tile of list) {
      keys.add(tileKey(tile));
    }
  }
  return keys;
}

interface InitialSpawnPools {
  readonly openLoungeSpots: readonly TileCoord[];
  readonly openLoungeTiles: readonly TileCoord[];
  readonly openOutdoor: readonly TileCoord[];
  readonly openIndoor: readonly TileCoord[];
  readonly allWalkable: readonly TileCoord[];
}

function buildInitialSpawnPools(
  layout: PlacementLayout,
  assignedTileKeys: ReadonlySet<string>,
): InitialSpawnPools {
  const { cols, rows } = resolveGridBounds(layout);
  const roomTileKeys = collectRoomTileKeys(layout);
  const openLoungeSpots = dedupeTiles(layout.loungeSpots ?? []).filter(
    (tile) => isWalkable(tile, layout) && !assignedTileKeys.has(tileKey(tile)),
  );
  const openLoungeTiles = dedupeTiles(layout.loungeTiles).filter(
    (tile) => isWalkable(tile, layout) && !assignedTileKeys.has(tileKey(tile)),
  );
  const openOutdoor: TileCoord[] = [];
  const openIndoor: TileCoord[] = [];
  const allWalkable: TileCoord[] = [];

  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      const tile: TileCoord = { x, y };
      if (!isWalkable(tile, layout)) {
        continue;
      }
      allWalkable.push(tile);
      const key = tileKey(tile);
      if (assignedTileKeys.has(key)) {
        continue;
      }
      if (!roomTileKeys.has(key)) {
        openOutdoor.push(tile);
      } else {
        openIndoor.push(tile);
      }
    }
  }

  return { openLoungeSpots, openLoungeTiles, openOutdoor, openIndoor, allWalkable };
}

function pickNearestSeatForPeers(
  candidates: readonly [RoleStation, ...RoleStation[]],
  peerTiles: readonly TileCoord[],
): RoleStation {
  if (peerTiles.length === 0 || candidates.length === 1) {
    return candidates[0];
  }
  let best = candidates[0];
  let bestDist = minManhattanToTiles(best.tile, peerTiles);
  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (candidate === undefined) {
      continue;
    }
    const dist = minManhattanToTiles(candidate.tile, peerTiles);
    if (
      dist < bestDist ||
      (dist === bestDist &&
        (candidate.tile.y < best.tile.y ||
          (candidate.tile.y === best.tile.y && candidate.tile.x < best.tile.x)))
    ) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

function isOrthogonallyAdjacentToAny(tile: TileCoord, targets: readonly TileCoord[]): boolean {
  for (const target of targets) {
    for (const step of ORTHOGONAL_STEPS) {
      if (tile.x === target.x + step.x && tile.y === target.y + step.y) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Pure object-station bot placement:
 * 1. An assigned free station of the bot's needed role is always chosen first.
 * 2. Any station assigned to another bot or already occupied is hard-excluded.
 * 3. A bot already standing on a valid, free, non-excluded station of its needed role stays there.
 * 4. Otherwise, picks among remaining eligible stations using a seeded soft distance-weighted
 *    random choice (clustering collaborating peers by `meeting-table`).
 * 5. If every station of the needed role is excluded, the bot remains on its standing tile from
 *    `options.currentTiles` (falling back to the nearest free walkable tile — preferring tiles
 *    that are neither stations nor assigned — if that tile is occupied, or a deterministic free
 *    walkable initial-spawn tile if none was supplied).
 */
interface ResolvedGatheringTarget {
  readonly tiles: readonly TileCoord[];
  readonly tileKeys: ReadonlySet<string>;
}

function buildGatheringTargetsByBotId<T extends PlaceableBot>(
  sortedBots: readonly T[],
  layout: PlacementLayout,
  assignedBotIdByTileKey: ReadonlyMap<string, string>,
  gatherings: readonly SocialGatheringPull[] | undefined,
  nowMs: number | undefined,
): ReadonlyMap<string, ResolvedGatheringTarget> {
  const targets = new Map<string, ResolvedGatheringTarget>();
  if (gatherings === undefined || gatherings.length === 0) {
    return targets;
  }

  const rosterOnlyIds = new Set<string>();
  for (const bot of sortedBots) {
    if (bot.rosterOnly === true) {
      rosterOnlyIds.add(bot.id);
    }
  }

  const activeGatherings = gatherings
    .filter(
      (gathering) =>
        isGatheringActive(gathering, nowMs) && !rosterOnlyIds.has(gathering.hostBotId),
    )
    .sort(
      (a, b) =>
        (b.createdAt ?? 0) - (a.createdAt ?? 0) || a.id.localeCompare(b.id),
    );
  if (activeGatherings.length === 0) {
    return targets;
  }

  const walkableByGatheringId = new Map<string, readonly TileCoord[]>();
  for (const gathering of activeGatherings) {
    const matched = resolveGatheringRegionMatch(layout, gathering.regionLabel);
    const walkable = matched.tiles.filter((tile) => isWalkable(tile, layout));
    if (walkable.length > 0) {
      walkableByGatheringId.set(gathering.id, walkable);
    }
  }
  if (walkableByGatheringId.size === 0) {
    return targets;
  }

  for (const bot of sortedBots) {
    if (
      bot.rosterOnly === true ||
      bot.state !== "idle" ||
      (bot.activity !== undefined && bot.activity !== null)
    ) {
      continue;
    }
    const chosenGathering =
      activeGatherings.find(
        (gathering) =>
          gathering.hostBotId === bot.id && walkableByGatheringId.has(gathering.id),
      ) ??
      activeGatherings.find(
        (gathering) =>
          gathering.invitedBotIds.includes(bot.id) && walkableByGatheringId.has(gathering.id),
      );
    if (chosenGathering === undefined) {
      continue;
    }
    const regionTiles = walkableByGatheringId.get(chosenGathering.id) ?? [];
    const eligibleTiles = regionTiles.filter((tile) => {
      const owner = assignedBotIdByTileKey.get(tileKey(tile));
      return owner === undefined || owner === bot.id;
    });
    if (eligibleTiles.length === 0) {
      continue;
    }
    targets.set(bot.id, {
      tiles: eligibleTiles,
      tileKeys: new Set(eligibleTiles.map((tile) => tileKey(tile))),
    });
  }

  return targets;
}

export function placeBots<T extends PlaceableBot>(
  bots: readonly T[],
  layout: PlacementLayout = DEFAULT_WORLD_LAYOUT,
  options?: PlaceBotsOptions,
): PlacedBot<T>[] {
  const sortedBots = [...bots].sort((a, b) => a.id.localeCompare(b.id));
  const stationIndex = buildStationIndex(layout);
  const {
    byRole,
    assignedSleepByBotId,
    assignedBotIdByTileKey,
    assignedTileKeys,
    stationTileKeys,
    gatheringPreferredTileKeys,
  } = stationIndex;
  const seed = options?.seed ?? 0;
  const explicitRng = options?.rng;
  const gatheringTargetByBotId = buildGatheringTargetsByBotId(
    sortedBots,
    layout,
    assignedBotIdByTileKey,
    options?.gatherings,
    options?.nowMs,
  );

  const roleByBotId = new Map<string, ItemRoleKind>();
  const currentTileByBotId = new Map<string, TileCoord>();
  for (const bot of sortedBots) {
    roleByBotId.set(bot.id, neededRoleForBot(bot));
    const current = options?.currentTiles?.get(bot.id);
    if (current !== undefined) {
      currentTileByBotId.set(bot.id, current);
    }
  }

  const selectCandidate = <C>(
    botId: string,
    candidates: readonly [C, ...C[]],
    getTile: (candidate: C) => TileCoord,
    origin: TileCoord | undefined,
  ): C => {
    if (origin === undefined && explicitRng === undefined && options?.seed === undefined) {
      return candidates[fnv1a32(botId) % candidates.length] ?? candidates[0];
    }
    const draw = explicitRng ?? createSeededRng(fnv1a32(`${seed}:${botId}`));
    return pickWeightedCandidate(candidates, getTile, origin, draw);
  };

  const selectFromCandidates = (
    botId: string,
    candidates: readonly [RoleStation, ...RoleStation[]],
    origin: TileCoord | undefined,
  ): RoleStation => selectCandidate(botId, candidates, (station) => station.tile, origin);

  const occupied = new Set<string>();
  const chosenTileByBotId = new Map<string, TileCoord>();
  const chosenStationByBotId = new Map<string, RoleStation>();
  let cachedWalkableTiles: readonly TileCoord[] | null = null;

  const getWalkableTiles = (): readonly TileCoord[] => {
    if (cachedWalkableTiles === null) {
      const { cols, rows } = resolveGridBounds(layout);
      const walkable: TileCoord[] = [];
      for (let y = 0; y < rows; y += 1) {
        for (let x = 0; x < cols; x += 1) {
          const candidate: TileCoord = { x, y };
          if (isWalkable(candidate, layout)) {
            walkable.push(candidate);
          }
        }
      }
      cachedWalkableTiles = walkable;
    }
    return cachedWalkableTiles;
  };

  const fallbackTilePenalty = (key: string): number => {
    if (assignedTileKeys.has(key)) {
      return 2;
    }
    if (stationTileKeys.has(key)) {
      return 1;
    }
    return 0;
  };

  const claimNearestFreeWalkableTile = (botId: string, origin: TileCoord): TileCoord => {
    const walkable = getWalkableTiles();
    if (walkable.length === 0) {
      throw new Error("No walkable tiles available for placement");
    }
    let bestDist = Number.POSITIVE_INFINITY;
    let bestPenalty = Number.POSITIVE_INFINITY;
    let nearest: TileCoord[] = [];
    for (const candidate of walkable) {
      const key = tileKey(candidate);
      if (occupied.has(key)) {
        continue;
      }
      const dist = manhattanDistance(origin, candidate);
      if (dist > bestDist) {
        continue;
      }
      const penalty = fallbackTilePenalty(key);
      if (dist < bestDist || penalty < bestPenalty) {
        bestDist = dist;
        bestPenalty = penalty;
        nearest = [candidate];
      } else if (penalty === bestPenalty) {
        nearest.push(candidate);
      }
    }
    const claimed = claimStableHashSlot(botId, nearest, occupied, tileKey);
    if (claimed === null) {
      throw new Error("Not enough distinct walkable tiles for stay-put placement");
    }
    return claimed;
  };

  const commitStation = (botId: string, station: RoleStation): void => {
    chosenTileByBotId.set(botId, station.tile);
    chosenStationByBotId.set(botId, station);
    occupied.add(tileKey(station.tile));
  };

  const commitStayPut = (botId: string, tile: TileCoord): void => {
    const key = tileKey(tile);
    if (!occupied.has(key)) {
      chosenTileByBotId.set(botId, tile);
      occupied.add(key);
      return;
    }
    const fallback = claimNearestFreeWalkableTile(botId, tile);
    chosenTileByBotId.set(botId, fallback);
  };

  const commitBotsWithNoEligibleStations = (): void => {
    let changed = true;
    while (changed) {
      changed = false;
      for (const bot of sortedBots) {
        if (chosenTileByBotId.has(bot.id)) {
          continue;
        }
        const role = roleByBotId.get(bot.id);
        const current = currentTileByBotId.get(bot.id);
        if (role === undefined || current === undefined) {
          continue;
        }
        const gatheringTarget = gatheringTargetByBotId.get(bot.id);
        if (
          gatheringTarget !== undefined &&
          gatheringTarget.tiles.some((tile) => !occupied.has(tileKey(tile)))
        ) {
          continue;
        }
        const roleStations = byRole.get(role) ?? [];
        const hasAnyEligible = roleStations.some((station) =>
          isStationEligibleForBot(station, bot.id, occupied),
        );
        if (!hasAnyEligible) {
          commitStayPut(bot.id, current);
          changed = true;
        }
      }
    }
  };

  // Pre-pass: Bots with zero eligible stations for their needed role stay put first, reserving
  // their current tiles in `occupied` so Pass 1 skips squatted assigned stations.
  commitBotsWithNoEligibleStations();

  // Pass 1: Assigned free stations always win first (except idle bots pulled to an active gathering).
  for (const bot of sortedBots) {
    if (chosenTileByBotId.has(bot.id) || gatheringTargetByBotId.has(bot.id)) {
      continue;
    }
    const role = roleByBotId.get(bot.id);
    if (role === undefined) {
      continue;
    }
    const roleStations = byRole.get(role) ?? [];
    const assignedFree = asNonEmpty(
      roleStations.filter(
        (station) => station.assignedBotId === bot.id && !occupied.has(tileKey(station.tile)),
      ),
    );
    if (assignedFree === null) {
      continue;
    }
    const current = currentTileByBotId.get(bot.id);
    if (current !== undefined) {
      const currentKey = tileKey(current);
      const alreadyOnAssigned = assignedFree.find((station) => tileKey(station.tile) === currentKey);
      if (alreadyOnAssigned !== undefined) {
        commitStation(bot.id, alreadyOnAssigned);
        continue;
      }
    }
    const chosen = selectFromCandidates(bot.id, assignedFree, current);
    commitStation(bot.id, chosen);
  }

  // Pass 2: Unassigned bots already on a valid, free, non-excluded station of their needed role keep it;
  // bots pulled to an active gathering stay put if already standing on a free tile in that region.
  for (const bot of sortedBots) {
    if (chosenTileByBotId.has(bot.id)) {
      continue;
    }
    const role = roleByBotId.get(bot.id);
    const current = currentTileByBotId.get(bot.id);
    if (role === undefined || current === undefined) {
      continue;
    }
    const currentKey = tileKey(current);
    const gatheringTarget = gatheringTargetByBotId.get(bot.id);
    if (gatheringTarget !== undefined) {
      if (gatheringTarget.tileKeys.has(currentKey) && !occupied.has(currentKey)) {
        chosenTileByBotId.set(bot.id, current);
        occupied.add(currentKey);
      }
      continue;
    }
    const roleStations = byRole.get(role) ?? [];
    const matching = roleStations.find(
      (station) =>
        tileKey(station.tile) === currentKey && isStationEligibleForBot(station, bot.id, occupied),
    );
    if (matching !== undefined) {
      commitStation(bot.id, matching);
    }
  }

  // Pass 2b: Steer idle non-roster-only gathering hosts/invitees onto free tiles in their gathering region.
  if (gatheringTargetByBotId.size > 0) {
    for (const bot of sortedBots) {
      if (chosenTileByBotId.has(bot.id)) {
        continue;
      }
      const gatheringTarget = gatheringTargetByBotId.get(bot.id);
      if (gatheringTarget === undefined) {
        continue;
      }
      const freeTiles = gatheringTarget.tiles.filter((tile) => !occupied.has(tileKey(tile)));
      const freePreferred = asNonEmpty(
        freeTiles.filter((tile) => gatheringPreferredTileKeys.has(tileKey(tile))),
      );
      const candidates = freePreferred ?? asNonEmpty(freeTiles);
      if (candidates === null) {
        continue;
      }
      const current = currentTileByBotId.get(bot.id);
      const chosenTile = selectCandidate(bot.id, candidates, (tile) => tile, current);
      chosenTileByBotId.set(bot.id, chosenTile);
      occupied.add(tileKey(chosenTile));
    }
  }

  // Pass 3: Any remaining bot whose needed role now has zero eligible stations stays put
  // (or takes the nearest free walkable tile if its current tile was claimed) before other bots pick.
  commitBotsWithNoEligibleStations();

  const deferredInitialSpawns: T[] = [];

  const placeStandardBot = (bot: T, role: ItemRoleKind): void => {
    const roleStations = byRole.get(role) ?? [];
    const eligible = asNonEmpty(
      roleStations.filter((station) => isStationEligibleForBot(station, bot.id, occupied)),
    );
    const current = currentTileByBotId.get(bot.id);
    if (eligible !== null) {
      const chosen = selectFromCandidates(bot.id, eligible, current);
      commitStation(bot.id, chosen);
      return;
    }
    if (current !== undefined) {
      commitStayPut(bot.id, current);
      return;
    }
    deferredInitialSpawns.push(bot);
  };

  // Pass 4a: Place remaining collaborating bots, clustering peer groups by `meeting-table`.
  const allCollabBots = sortedBots.filter((bot) => roleByBotId.get(bot.id) === "collaborate");
  if (allCollabBots.some((bot) => !chosenTileByBotId.has(bot.id))) {
    const collabStations = byRole.get("collaborate") ?? [];
    const adjacency = buildPeerGraph(allCollabBots);
    const { groups, solos } = extractPeerComponents(allCollabBots, adjacency);

    for (const group of groups) {
      const groupTableIds: string[] = [];
      const groupPlacedTiles: TileCoord[] = [];
      for (const member of group) {
        const placedStation = chosenStationByBotId.get(member.id);
        if (placedStation !== undefined) {
          if (!groupTableIds.includes(placedStation.itemId)) {
            groupTableIds.push(placedStation.itemId);
          }
          groupPlacedTiles.push(placedStation.tile);
        }
      }

      const unplacedMembers = group.filter((member) => !chosenTileByBotId.has(member.id));
      let remainingUnplaced = unplacedMembers.length;

      for (const member of unplacedMembers) {
        const eligibleAll = collabStations.filter((station) =>
          isStationEligibleForBot(station, member.id, occupied),
        );
        const current = currentTileByBotId.get(member.id);

        if (eligibleAll.length === 0) {
          if (current !== undefined) {
            commitStayPut(member.id, current);
          } else {
            deferredInitialSpawns.push(member);
          }
          remainingUnplaced -= 1;
          continue;
        }

        // First try to share a `meeting-table` already occupied by a placed peer in this group.
        const directPeerTiles: TileCoord[] = [];
        const directPeerTableIds = new Set<string>();
        for (const peerId of adjacency.get(member.id) ?? []) {
          const peerStation = chosenStationByBotId.get(peerId);
          if (peerStation !== undefined) {
            directPeerTiles.push(peerStation.tile);
            directPeerTableIds.add(peerStation.itemId);
          }
        }

        const sameDirectTable = asNonEmpty(
          eligibleAll.filter((station) => directPeerTableIds.has(station.itemId)),
        );
        const sameGroupTable =
          sameDirectTable ??
          asNonEmpty(eligibleAll.filter((station) => groupTableIds.includes(station.itemId)));

        let chosen: RoleStation;
        if (sameGroupTable !== null) {
          const anchorTiles = directPeerTiles.length > 0 ? directPeerTiles : groupPlacedTiles;
          const adjacentOnTable = asNonEmpty(
            sameGroupTable.filter((station) => isOrthogonallyAdjacentToAny(station.tile, anchorTiles)),
          );
          chosen = pickNearestSeatForPeers(adjacentOnTable ?? sameGroupTable, anchorTiles);
        } else {
          // Anchor of a new table: when placing >= 2 peers, prefer tables with >= 2 free seats if any exist.
          let anchorCandidates = asNonEmpty(eligibleAll);
          if (remainingUnplaced >= 2) {
            const freeCountByTable = new Map<string, number>();
            for (const station of eligibleAll) {
              freeCountByTable.set(
                station.itemId,
                (freeCountByTable.get(station.itemId) ?? 0) + 1,
              );
            }
            const multiSeatTables = asNonEmpty(
              eligibleAll.filter((station) => (freeCountByTable.get(station.itemId) ?? 0) >= 2),
            );
            if (multiSeatTables !== null) {
              anchorCandidates = multiSeatTables;
            }
          }
          if (anchorCandidates === null) {
            if (current !== undefined) {
              commitStayPut(member.id, current);
            } else {
              deferredInitialSpawns.push(member);
            }
            remainingUnplaced -= 1;
            continue;
          }
          chosen = selectFromCandidates(member.id, anchorCandidates, current);
        }

        commitStation(member.id, chosen);
        if (!groupTableIds.includes(chosen.itemId)) {
          groupTableIds.push(chosen.itemId);
        }
        groupPlacedTiles.push(chosen.tile);
        remainingUnplaced -= 1;
      }
    }

    for (const solo of solos) {
      if (!chosenTileByBotId.has(solo.id)) {
        placeStandardBot(solo, "collaborate");
      }
    }
  }

  // Pass 4b: Place remaining non-collaborating bots, resolving scarce roles before abundant roles
  // so stay-put tiles are claimed before abundant roles choose free stations.
  const remainingByRole = new Map<ItemRoleKind, T[]>();
  for (const bot of sortedBots) {
    if (chosenTileByBotId.has(bot.id)) {
      continue;
    }
    const role = roleByBotId.get(bot.id);
    if (role === undefined) {
      continue;
    }
    const bucket = remainingByRole.get(role);
    if (bucket === undefined) {
      remainingByRole.set(role, [bot]);
    } else {
      bucket.push(bot);
    }
  }

  const scarceRoles: ItemRoleKind[] = [];
  const abundantRoles: ItemRoleKind[] = [];
  for (const role of ALL_ROLES) {
    const waiting = remainingByRole.get(role);
    if (waiting === undefined || waiting.length === 0) {
      continue;
    }
    const freeCount = (byRole.get(role) ?? []).filter(
      (station) => station.assignedBotId === undefined && !occupied.has(tileKey(station.tile)),
    ).length;
    if (waiting.length > freeCount) {
      scarceRoles.push(role);
    } else {
      abundantRoles.push(role);
    }
  }

  for (const role of [...scarceRoles, ...abundantRoles]) {
    for (const bot of remainingByRole.get(role) ?? []) {
      if (!chosenTileByBotId.has(bot.id)) {
        placeStandardBot(bot, role);
      }
    }
  }

  // Pass 5: Initial spawn for bots with no standing tile in `currentTiles` and no free station of their needed role.
  if (deferredInitialSpawns.length > 0) {
    const pools = buildInitialSpawnPools(layout, assignedTileKeys);
    if (pools.allWalkable.length === 0) {
      throw new Error("No walkable tiles available for placement");
    }
    for (const bot of deferredInitialSpawns) {
      const tile =
        claimStableHashSlot(bot.id, pools.openLoungeSpots, occupied, tileKey) ??
        claimStableHashSlot(bot.id, pools.openLoungeTiles, occupied, tileKey) ??
        claimStableHashSlot(bot.id, pools.openOutdoor, occupied, tileKey) ??
        claimStableHashSlot(bot.id, pools.openIndoor, occupied, tileKey) ??
        claimStableHashSlot(bot.id, pools.allWalkable, occupied, tileKey);
      if (tile === null) {
        throw new Error("Not enough distinct walkable tiles for initial placement");
      }
      chosenTileByBotId.set(bot.id, tile);
    }
  }

  const placed: PlacedBot<T>[] = [];
  for (const bot of sortedBots) {
    const tile = chosenTileByBotId.get(bot.id);
    const role = roleByBotId.get(bot.id);
    if (tile !== undefined && role !== undefined) {
      const homeTile = assignedSleepByBotId.get(bot.id) ?? null;
      placed.push({
        bot,
        tile,
        homeTile,
        zone: zoneKindForRole(role),
        depth: tileDepth(tile),
      });
    }
  }

  return placed.sort(
    (a, b) =>
      a.depth - b.depth ||
      a.tile.x - b.tile.x ||
      a.tile.y - b.tile.y ||
      a.bot.id.localeCompare(b.bot.id),
  );
}
