import type { WorldBot } from "../server/server.ts";
import { claimStableHashSlot, fnv1a32 } from "../shared/hash.ts";
import { tileDepth, tileKey, type TileCoord } from "./grid.ts";
import type { RoomTypeId } from "./rooms.ts";
import {
  DEFAULT_TOWN_MAP,
  isTileInRect,
  rectTiles,
  roomRectsOfType,
  type TownMap,
} from "./townMap.ts";

export type ZoneKind = "work" | "lounge" | "homes" | "civic";
type PlacedCivicActivity =
  | "post-office"
  | "cafe"
  | "review-desk"
  | "library"
  | "clock-tower"
  | "gym";

type PlacedCivicTarget = PlacedCivicActivity | "ceo-office";

const CIVIC_TARGETS: readonly PlacedCivicTarget[] = [
  "post-office",
  "cafe",
  "review-desk",
  "library",
  "clock-tower",
  "gym",
  "ceo-office",
];

export interface ZoneRegion {
  readonly id: string;
  readonly kind: ZoneKind;
  readonly label: string;
  readonly tiles: readonly TileCoord[];
}

export interface PlacementLayout {
  readonly workTiles: readonly TileCoord[];
  readonly deskSeats?: readonly TileCoord[];
  readonly meetingSeats?: readonly TileCoord[];
  readonly meetingRoomTiles?: readonly TileCoord[];
  readonly loungeTiles: readonly TileCoord[];
  readonly loungeSpots?: readonly TileCoord[];
  readonly homeTiles: readonly TileCoord[];
  /** Explicit persisted bot-id -> bedside-tile assignments from `TownMap.homePlots`. */
  readonly assignedHomeByBotId?: ReadonlyMap<string, TileCoord>;
  readonly postOfficeSlots?: readonly TileCoord[];
  readonly cafeSlots?: readonly TileCoord[];
  readonly reviewDeskSlots?: readonly TileCoord[];
  readonly librarySlots?: readonly TileCoord[];
  readonly clockTowerSlots?: readonly TileCoord[];
  readonly gymSlots?: readonly TileCoord[];
  readonly ceoOfficeSlots?: readonly TileCoord[];
  readonly ceoOfficeTiles?: readonly TileCoord[];
  readonly walkableTiles?: ReadonlySet<string>;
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
  readonly assignedHomeByBotId: ReadonlyMap<string, TileCoord>;
  readonly postOfficeSlots: readonly TileCoord[];
  readonly cafeSlots: readonly TileCoord[];
  readonly reviewDeskSlots: readonly TileCoord[];
  readonly librarySlots: readonly TileCoord[];
  readonly clockTowerSlots: readonly TileCoord[];
  readonly gymSlots: readonly TileCoord[];
  readonly ceoOfficeSlots: readonly TileCoord[];
  readonly ceoOfficeTiles: readonly TileCoord[];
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

interface PlacedBot<T extends PlaceableBot = WorldBot> {
  readonly bot: T;
  readonly tile: TileCoord;
  readonly homeTile: TileCoord | null;
  readonly zone: ZoneKind;
  readonly depth: number;
}

const ORTHOGONAL_STEPS: readonly TileCoord[] = [
  { x: 1, y: 0 },
  { x: 0, y: 1 },
  { x: -1, y: 0 },
  { x: 0, y: -1 },
];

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

/** Derives a `TownWorldLayout` directly from a pure `TownMap` definition. */
export function createWorldLayoutFromTownMap(map: TownMap): TownWorldLayout {
  const deskSeats: TileCoord[] = [];
  const meetingSeats: TileCoord[] = [];
  const loungeSpots: TileCoord[] = [];
  const homeTiles: TileCoord[] = [];
  const bedsideByHouseId = new Map<string, TileCoord>();
  const postOfficeSlots: TileCoord[] = [];
  const cafeSlots: TileCoord[] = [];
  const reviewDeskSlots: TileCoord[] = [];
  const librarySlots: TileCoord[] = [];
  const clockTowerSlots: TileCoord[] = [];
  const gymSlots: TileCoord[] = [];
  const ceoOfficeSlots: TileCoord[] = [];

  for (const slot of map.slots) {
    switch (slot.kind) {
      case "desk-seat":
        deskSeats.push(slot.tile);
        break;
      case "meeting-seat":
        meetingSeats.push(slot.tile);
        break;
      case "bench-seat":
        loungeSpots.push(slot.tile);
        break;
      case "bedside":
        homeTiles.push(slot.tile);
        bedsideByHouseId.set(slot.houseId, slot.tile);
        break;
      case "post-spot":
        postOfficeSlots.push(slot.tile);
        break;
      case "cafe-seat":
        cafeSlots.push(slot.tile);
        break;
      case "review-seat":
        reviewDeskSlots.push(slot.tile);
        break;
      case "library-seat":
        librarySlots.push(slot.tile);
        break;
      case "clock-spot":
        clockTowerSlots.push(slot.tile);
        break;
      case "gym-spot":
        gymSlots.push(slot.tile);
        break;
      case "ceo-sofa-seat":
      case "ceo-chair-seat":
        ceoOfficeSlots.push(slot.tile);
        break;
      default: {
        const unreachable: never = slot;
        throw new Error(`Unhandled town slot kind: ${String(unreachable)}`);
      }
    }
  }

  const assignedHomeByBotId = new Map<string, TileCoord>();
  for (const plot of map.homePlots) {
    if (plot.assignedBotId === undefined) {
      continue;
    }
    const bedside = bedsideByHouseId.get(plot.id);
    if (bedside !== undefined && map.walkableTileKeys.has(tileKey(bedside))) {
      assignedHomeByBotId.set(plot.assignedBotId, bedside);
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
  const ceoOfficeRects = roomRectsOfType(map, "ceo-office");
  const ceoOfficeTiles = dedupeTiles(
    ceoOfficeRects.flatMap((rect) => rectTiles(rect)),
  ).filter((tile) => map.walkableTileKeys.has(tileKey(tile)));

  const zones: readonly ZoneRegion[] = map.rooms.flatMap((room) => {
    const kind = zoneKindForRoomType(room.type);
    if (kind === null) {
      return [];
    }
    return [
      {
        id: room.id,
        kind,
        label: room.label,
        tiles: rectTiles(room.rect),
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
    assignedHomeByBotId,
    postOfficeSlots,
    cafeSlots,
    reviewDeskSlots,
    librarySlots,
    clockTowerSlots,
    gymSlots,
    ceoOfficeSlots,
    ceoOfficeTiles,
    walkableTiles: map.walkableTileKeys,
    townMap: map,
  };
}

export const DEFAULT_WORLD_LAYOUT: TownWorldLayout = createWorldLayoutFromTownMap(DEFAULT_TOWN_MAP);

const ZONE_BY_STATE: Readonly<Record<WorldBot["state"], ZoneKind>> = {
  working: "work",
  collaborating: "work",
  waiting: "lounge",
  idle: "lounge",
  off: "homes",
};

function isWalkable(tile: TileCoord, layout: PlacementLayout): boolean {
  return layout.walkableTiles === undefined || layout.walkableTiles.has(tileKey(tile));
}

function filterWalkable(tiles: readonly TileCoord[], layout: PlacementLayout): TileCoord[] {
  if (layout.walkableTiles === undefined) {
    return [...tiles];
  }
  return tiles.filter((tile) => isWalkable(tile, layout));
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

function findFreeStableSlot(
  botId: string,
  tiles: readonly TileCoord[],
  occupied: Set<string>,
): TileCoord | null {
  return claimStableHashSlot(botId, tiles, occupied, tileKey);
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

function minManhattanToTiles(tile: TileCoord, targets: readonly TileCoord[]): number {
  let best = Number.POSITIVE_INFINITY;
  for (const target of targets) {
    const dist = Math.abs(tile.x - target.x) + Math.abs(tile.y - target.y);
    if (dist < best) {
      best = dist;
    }
  }
  return best;
}

function sortByProximityTo(
  tiles: readonly TileCoord[],
  targets: readonly TileCoord[],
): TileCoord[] {
  return [...tiles].sort(
    (a, b) =>
      minManhattanToTiles(a, targets) - minManhattanToTiles(b, targets) ||
      a.y - b.y ||
      a.x - b.x,
  );
}

function takeFirstFreeTile(
  candidates: readonly TileCoord[],
  occupied: Set<string>,
): TileCoord | null {
  for (const candidate of candidates) {
    const key = tileKey(candidate);
    if (!occupied.has(key)) {
      occupied.add(key);
      return candidate;
    }
  }
  return null;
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
    layout.deskSeats ?? [],
    layout.meetingSeats ?? [],
    layout.meetingRoomTiles ?? [],
    layout.loungeTiles,
    layout.loungeSpots ?? [],
    layout.homeTiles,
    layout.postOfficeSlots ?? [],
    layout.cafeSlots ?? [],
    layout.reviewDeskSlots ?? [],
    layout.librarySlots ?? [],
    layout.clockTowerSlots ?? [],
    layout.gymSlots ?? [],
    layout.ceoOfficeSlots ?? [],
    layout.ceoOfficeTiles ?? [],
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

function buildLoungeOverflowCandidates(
  layout: PlacementLayout,
  loungeAnchorTiles: readonly TileCoord[],
): readonly TileCoord[] {
  const candidates: TileCoord[] = [];
  const seen = new Set<string>([
    ...loungeAnchorTiles.map(tileKey),
    ...(layout.loungeSpots ?? []).map(tileKey),
  ]);

  const appendUnique = (tiles: readonly TileCoord[]): void => {
    for (const tile of tiles) {
      if (!isWalkable(tile, layout)) {
        continue;
      }
      const key = tileKey(tile);
      if (!seen.has(key)) {
        seen.add(key);
        candidates.push(tile);
      }
    }
  };

  // First: nearest free walkable non-zone ground tiles inside the grid (when grid bounds exist).
  if (hasGridBounds(layout)) {
    const zonedKeys = new Set<string>([
      ...seen,
      ...layout.workTiles.map(tileKey),
      ...layout.homeTiles.map(tileKey),
    ]);
    const groundTiles: TileCoord[] = [];
    for (let y = 0; y < layout.rows; y += 1) {
      for (let x = 0; x < layout.cols; x += 1) {
        const tile: TileCoord = { x, y };
        if (isWalkable(tile, layout) && !zonedKeys.has(tileKey(tile))) {
          groundTiles.push(tile);
        }
      }
    }
    appendUnique(sortByProximityTo(groundTiles, loungeAnchorTiles));
  }

  // Next: fall back to the walkable work-zone edge closest to the lounge.
  appendUnique(sortByProximityTo(filterWalkable(layout.workTiles, layout), loungeAnchorTiles));

  return candidates;
}

function buildInGridCandidates(
  layout: PlacementLayout,
  anchorTiles: readonly TileCoord[],
  excludedKeys: ReadonlySet<string>,
): readonly TileCoord[] {
  const { cols, rows } = resolveGridBounds(layout);
  const homeKeys = new Set<string>(layout.homeTiles.map(tileKey));
  const nonHomeTiles: TileCoord[] = [];
  const otherTiles: TileCoord[] = [];

  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      const tile: TileCoord = { x, y };
      if (!isWalkable(tile, layout)) {
        continue;
      }
      const key = tileKey(tile);
      if (excludedKeys.has(key)) {
        continue;
      }
      if (homeKeys.has(key)) {
        otherTiles.push(tile);
      } else {
        nonHomeTiles.push(tile);
      }
    }
  }

  return [
    ...sortByProximityTo(nonHomeTiles, anchorTiles),
    ...sortByProximityTo(otherTiles, anchorTiles),
  ];
}

function takeFallbackInGridTile(
  botHome: TileCoord | undefined,
  layout: PlacementLayout,
  anchorTiles: readonly [TileCoord, ...TileCoord[]],
  standingOccupied: Set<string>,
  errorMessage: string,
): TileCoord {
  if (botHome !== undefined && isWalkable(botHome, layout)) {
    const homeKey = tileKey(botHome);
    if (!standingOccupied.has(homeKey)) {
      standingOccupied.add(homeKey);
      return botHome;
    }
  }
  const anyFreeInGrid = buildInGridCandidates(layout, anchorTiles, standingOccupied);
  const fallback = takeFirstFreeTile(anyFreeInGrid, standingOccupied);
  if (fallback === null) {
    throw new Error(errorMessage);
  }
  return fallback;
}

interface ZonePlacementInput<T extends PlaceableBot> {
  readonly bots: readonly T[];
  readonly layout: PlacementLayout;
  readonly occupiedByStanding: ReadonlySet<string>;
  readonly homeByBotId: ReadonlyMap<string, TileCoord>;
  readonly reservedHomeKeys: ReadonlySet<string>;
}

interface NoParkTilePools {
  readonly outdoorNonRoomTiles: readonly TileCoord[];
  readonly inRoomNonHomeTiles: readonly TileCoord[];
  readonly inRoomHomeTiles: readonly TileCoord[];
  readonly allWalkableTiles: readonly TileCoord[];
}

function collectRoomTileKeys(layout: PlacementLayout): ReadonlySet<string> {
  const keys = new Set<string>();
  if (hasTownMap(layout)) {
    for (const room of layout.townMap.rooms) {
      for (const tile of rectTiles(room.rect)) {
        keys.add(tileKey(tile));
      }
    }
    return keys;
  }

  const tileLists: readonly (readonly TileCoord[])[] = [
    layout.workTiles,
    layout.deskSeats ?? [],
    layout.meetingSeats ?? [],
    layout.meetingRoomTiles ?? [],
    layout.homeTiles,
    layout.postOfficeSlots ?? [],
    layout.cafeSlots ?? [],
    layout.reviewDeskSlots ?? [],
    layout.librarySlots ?? [],
    layout.clockTowerSlots ?? [],
    layout.gymSlots ?? [],
    layout.ceoOfficeSlots ?? [],
    layout.ceoOfficeTiles ?? [],
    ...(hasZones(layout) ? layout.zones.map((zone) => zone.tiles) : []),
  ];
  for (const list of tileLists) {
    for (const tile of list) {
      keys.add(tileKey(tile));
    }
  }
  return keys;
}

function buildNoParkTilePools(layout: PlacementLayout): NoParkTilePools {
  const { cols, rows } = resolveGridBounds(layout);
  const roomTileKeys = collectRoomTileKeys(layout);
  const homeKeys = new Set<string>(layout.homeTiles.map(tileKey));
  const outdoorNonRoomTiles: TileCoord[] = [];
  const inRoomNonHomeTiles: TileCoord[] = [];
  const inRoomHomeTiles: TileCoord[] = [];

  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      const tile: TileCoord = { x, y };
      if (!isWalkable(tile, layout)) {
        continue;
      }
      const key = tileKey(tile);
      if (!roomTileKeys.has(key)) {
        outdoorNonRoomTiles.push(tile);
      } else if (homeKeys.has(key)) {
        inRoomHomeTiles.push(tile);
      } else {
        inRoomNonHomeTiles.push(tile);
      }
    }
  }

  return {
    outdoorNonRoomTiles,
    inRoomNonHomeTiles,
    inRoomHomeTiles,
    allWalkableTiles: [...outdoorNonRoomTiles, ...inRoomNonHomeTiles, ...inRoomHomeTiles],
  };
}

function placeWithoutPark<T extends PlaceableBot>(
  loungeBots: readonly T[],
  layout: PlacementLayout,
  occupied: Set<string>,
  standingOccupied: Set<string>,
  homeByBotId: ReadonlyMap<string, TileCoord>,
): Map<string, TileCoord> {
  const result = new Map<string, TileCoord>();
  const pools = buildNoParkTilePools(layout);
  if (pools.allWalkableTiles.length === 0) {
    throw new Error("No walkable tiles available for placement");
  }

  for (const bot of loungeBots) {
    let tile =
      findFreeStableSlot(bot.id, pools.outdoorNonRoomTiles, occupied) ??
      findFreeStableSlot(bot.id, pools.inRoomNonHomeTiles, occupied) ??
      findFreeStableSlot(bot.id, pools.inRoomHomeTiles, occupied);

    if (tile === null) {
      const botHome = homeByBotId.get(bot.id);
      if (
        botHome !== undefined &&
        isWalkable(botHome, layout) &&
        !standingOccupied.has(tileKey(botHome))
      ) {
        tile = botHome;
        standingOccupied.add(tileKey(tile));
      } else {
        tile = findFreeStableSlot(bot.id, pools.allWalkableTiles, standingOccupied);
      }
      if (tile === null) {
        throw new Error("Not enough distinct in-grid tiles for lounge overflow");
      }
      occupied.add(tileKey(tile));
    } else {
      standingOccupied.add(tileKey(tile));
    }

    result.set(bot.id, tile);
  }

  return result;
}

function placeLoungeBots<T extends PlaceableBot>(
  input: ZonePlacementInput<T>,
): Map<string, TileCoord> {
  const { bots: loungeBots, layout, occupiedByStanding, homeByBotId, reservedHomeKeys } = input;
  const loungeTiles = filterWalkable(layout.loungeTiles, layout);
  const loungeSpots = filterWalkable(layout.loungeSpots ?? [], layout);
  // Reserve every assigned home plot, including plots of bots not standing on them.
  const occupied = new Set<string>([...occupiedByStanding, ...reservedHomeKeys]);
  const standingOccupied = new Set<string>(occupiedByStanding);

  const rawAnchors = loungeTiles.length > 0 ? loungeTiles : loungeSpots;
  const [firstLoungeAnchor, ...restLoungeAnchors] = rawAnchors;
  if (firstLoungeAnchor === undefined) {
    return placeWithoutPark(loungeBots, layout, occupied, standingOccupied, homeByBotId);
  }

  const result = new Map<string, TileCoord>();
  const loungeAnchorTiles: readonly [TileCoord, ...TileCoord[]] = [
    firstLoungeAnchor,
    ...restLoungeAnchors,
  ];

  const spotKeys = new Set(loungeSpots.map(tileKey));
  const remainingLoungeTiles = loungeTiles.filter((tile) => !spotKeys.has(tileKey(tile)));
  let externalOverflow: readonly TileCoord[] | null = null;
  let lastResortInGrid: readonly TileCoord[] | null = null;

  for (const bot of loungeBots) {
    let tile =
      findFreeStableSlot(bot.id, loungeSpots, occupied) ??
      findFreeStableSlot(bot.id, remainingLoungeTiles, occupied);

    if (tile === null) {
      externalOverflow ??= buildLoungeOverflowCandidates(layout, loungeAnchorTiles);
      tile = takeFirstFreeTile(externalOverflow, occupied);
    }

    if (tile === null) {
      lastResortInGrid ??= buildInGridCandidates(layout, loungeAnchorTiles, occupied);
      tile = takeFirstFreeTile(lastResortInGrid, occupied);
    }

    if (tile === null) {
      tile = takeFallbackInGridTile(
        homeByBotId.get(bot.id),
        layout,
        loungeAnchorTiles,
        standingOccupied,
        "Not enough distinct in-grid tiles for lounge overflow",
      );
      occupied.add(tileKey(tile));
    } else {
      standingOccupied.add(tileKey(tile));
    }

    result.set(bot.id, tile);
  }

  return result;
}

function buildWorkPeerGraph<T extends PlaceableBot>(
  workBots: readonly T[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const workIds = new Set(workBots.map((bot) => bot.id));
  const rosterOnlyIds = new Set<string>();
  const adjacency = new Map<string, Set<string>>();
  for (const bot of workBots) {
    adjacency.set(bot.id, new Set<string>());
    if (bot.rosterOnly === true) {
      rosterOnlyIds.add(bot.id);
    }
  }

  for (const bot of workBots) {
    if (rosterOnlyIds.has(bot.id)) {
      continue;
    }
    for (const peer of bot.peers) {
      if (peer.id === bot.id || !workIds.has(peer.id) || rosterOnlyIds.has(peer.id)) {
        continue;
      }
      adjacency.get(bot.id)?.add(peer.id);
      adjacency.get(peer.id)?.add(bot.id);
    }
  }

  return adjacency;
}

function extractPeerComponents<T extends PlaceableBot>(
  workBots: readonly T[],
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
): { readonly groups: T[][]; readonly solos: T[] } {
  const botById = new Map(workBots.map((bot) => [bot.id, bot]));
  const visited = new Set<string>();
  const groups: T[][] = [];
  const solos: T[] = [];

  for (const bot of workBots) {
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

function findAdjacentFreeTile(
  anchorTiles: readonly TileCoord[],
  tileByKey: ReadonlyMap<string, TileCoord>,
  occupied: ReadonlySet<string>,
): TileCoord | null {
  for (const base of anchorTiles) {
    for (const step of ORTHOGONAL_STEPS) {
      const key = tileKey({ x: base.x + step.x, y: base.y + step.y });
      const neighbor = tileByKey.get(key);
      if (neighbor !== undefined && !occupied.has(key)) {
        return neighbor;
      }
    }
  }
  return null;
}

function collectPlacedPeerTiles(
  memberId: string,
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  placed: ReadonlyMap<string, TileCoord>,
): TileCoord[] {
  const peerTiles: TileCoord[] = [];
  const peerIds = Array.from(adjacency.get(memberId) ?? []).sort((a, b) =>
    a.localeCompare(b),
  );
  for (const peerId of peerIds) {
    const peerTile = placed.get(peerId);
    if (peerTile !== undefined) {
      peerTiles.push(peerTile);
    }
  }
  return peerTiles;
}

function tryPlaceOrthogonalCluster<T extends PlaceableBot>(
  group: readonly T[],
  anchorTile: TileCoord,
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  tileByKey: ReadonlyMap<string, TileCoord>,
  occupied: ReadonlySet<string>,
): Map<string, TileCoord> | null {
  const first = group[0];
  if (first === undefined) {
    return null;
  }
  const localOccupied = new Set(occupied);
  const placed = new Map<string, TileCoord>();
  const placedOrder: TileCoord[] = [];

  placed.set(first.id, anchorTile);
  localOccupied.add(tileKey(anchorTile));
  placedOrder.push(anchorTile);

  for (let i = 1; i < group.length; i += 1) {
    const member = group[i];
    if (member === undefined) {
      continue;
    }

    const placedPeerTiles = collectPlacedPeerTiles(member.id, adjacency, placed);
    const spot =
      findAdjacentFreeTile(placedPeerTiles, tileByKey, localOccupied) ??
      findAdjacentFreeTile(placedOrder, tileByKey, localOccupied);

    if (spot === null) {
      return null;
    }

    placed.set(member.id, spot);
    localOccupied.add(tileKey(spot));
    placedOrder.push(spot);
  }

  return placed;
}

function tryPlaceOrthogonalGroup<T extends PlaceableBot>(
  group: readonly T[],
  tiles: readonly TileCoord[],
  tileByKey: ReadonlyMap<string, TileCoord>,
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  occupied: ReadonlySet<string>,
): Map<string, TileCoord> | null {
  const anchor = group[0];
  if (anchor === undefined || tiles.length < group.length) {
    return null;
  }
  const start = fnv1a32(anchor.id) % tiles.length;
  for (let offset = 0; offset < tiles.length; offset += 1) {
    const candidate = tiles[(start + offset) % tiles.length];
    if (candidate === undefined || occupied.has(tileKey(candidate))) {
      continue;
    }
    const attempt = tryPlaceOrthogonalCluster(group, candidate, adjacency, tileByKey, occupied);
    if (attempt !== null) {
      return attempt;
    }
  }
  return null;
}

function tryPlaceNearestCluster<T extends PlaceableBot>(
  group: readonly T[],
  seats: readonly TileCoord[],
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  occupied: ReadonlySet<string>,
): Map<string, TileCoord> | null {
  const first = group[0];
  if (first === undefined) {
    return null;
  }
  const localOccupied = new Set(occupied);
  const anchorTile = findFreeStableSlot(first.id, seats, localOccupied);
  if (anchorTile === null) {
    return null;
  }

  const placed = new Map<string, TileCoord>([[first.id, anchorTile]]);
  const placedOrder: TileCoord[] = [anchorTile];

  for (let i = 1; i < group.length; i += 1) {
    const member = group[i];
    if (member === undefined) {
      continue;
    }
    const freeSeats = seats.filter((seat) => !localOccupied.has(tileKey(seat)));
    if (freeSeats.length === 0) {
      return null;
    }
    const placedPeerTiles = collectPlacedPeerTiles(member.id, adjacency, placed);
    const targets = placedPeerTiles.length > 0 ? placedPeerTiles : placedOrder;
    const nearest = sortByProximityTo(freeSeats, targets)[0];
    if (nearest === undefined) {
      return null;
    }
    placed.set(member.id, nearest);
    localOccupied.add(tileKey(nearest));
    placedOrder.push(nearest);
  }

  return placed;
}

interface MeetingRoomPlacementInput<T extends PlaceableBot> {
  readonly collaboratingBots: readonly T[];
  readonly meetingSeats: readonly TileCoord[];
  readonly standingMeetingTiles: readonly TileCoord[];
  readonly deskSeats: readonly TileCoord[];
  readonly layout: PlacementLayout;
  readonly standingOccupied: Set<string>;
  readonly reservedHomeKeys: ReadonlySet<string>;
  readonly homeByBotId: ReadonlyMap<string, TileCoord>;
  readonly result: Map<string, TileCoord>;
}

function placeCollaboratingInMeetingRoom<T extends PlaceableBot>(
  input: MeetingRoomPlacementInput<T>,
): void {
  const {
    collaboratingBots,
    meetingSeats,
    standingMeetingTiles,
    deskSeats,
    layout,
    standingOccupied,
    reservedHomeKeys,
    homeByBotId,
    result,
  } = input;
  const allMeetingTiles = [...meetingSeats, ...standingMeetingTiles];
  const [firstMeetingAnchor, ...restMeetingAnchors] = allMeetingTiles;
  if (firstMeetingAnchor === undefined) {
    return;
  }
  const meetingAnchors: readonly [TileCoord, ...TileCoord[]] = [
    firstMeetingAnchor,
    ...restMeetingAnchors,
  ];
  const deskSeatKeys = new Set<string>(deskSeats.map(tileKey));
  const officeDeskRects = hasTownMap(layout)
    ? roomRectsOfType(layout.townMap, "office-desks")
    : [];

  const pickNextMeetingTile = (botId: string, targets: readonly TileCoord[]): TileCoord => {
    const freeSeats = meetingSeats.filter((seat) => !standingOccupied.has(tileKey(seat)));
    if (freeSeats.length > 0) {
      const chosen =
        targets.length > 0
          ? sortByProximityTo(freeSeats, targets)[0] ?? null
          : findFreeStableSlot(botId, meetingSeats, standingOccupied);
      if (chosen !== null) {
        standingOccupied.add(tileKey(chosen));
        return chosen;
      }
    }

    const freeStanding = standingMeetingTiles.filter(
      (tile) => !standingOccupied.has(tileKey(tile)),
    );
    if (freeStanding.length > 0) {
      const chosen =
        targets.length > 0
          ? sortByProximityTo(freeStanding, targets)[0] ?? null
          : findFreeStableSlot(botId, standingMeetingTiles, standingOccupied);
      if (chosen !== null) {
        standingOccupied.add(tileKey(chosen));
        return chosen;
      }
    }

    // Overflow beyond the Meeting Room's walkable tiles: keep collaborating bots off desk seats.
    const anchorTargets = targets.length > 0 ? targets : meetingAnchors;
    const excluded = new Set<string>([
      ...standingOccupied,
      ...reservedHomeKeys,
      ...deskSeatKeys,
    ]);
    const inGrid = buildInGridCandidates(layout, anchorTargets, excluded);
    const isInOfficeDesk = (tile: TileCoord): boolean =>
      officeDeskRects.some((rect) => isTileInRect(tile, rect));
    const preferredOverflow =
      officeDeskRects.length === 0
        ? inGrid
        : [
            ...inGrid.filter((tile) => !isInOfficeDesk(tile)),
            ...inGrid.filter((tile) => isInOfficeDesk(tile)),
          ];
    const overflow = takeFirstFreeTile(preferredOverflow, standingOccupied);
    if (overflow !== null) {
      return overflow;
    }

    const botHome = homeByBotId.get(botId);
    if (
      botHome !== undefined &&
      isWalkable(botHome, layout) &&
      !standingOccupied.has(tileKey(botHome)) &&
      !deskSeatKeys.has(tileKey(botHome))
    ) {
      standingOccupied.add(tileKey(botHome));
      return botHome;
    }
    const lastResortExcluded = new Set<string>([...standingOccupied, ...deskSeatKeys]);
    const lastResort = takeFirstFreeTile(
      buildInGridCandidates(layout, anchorTargets, lastResortExcluded),
      standingOccupied,
    );
    if (lastResort !== null) {
      return lastResort;
    }

    throw new Error("Not enough distinct non-desk walkable tiles for collaborating overflow");
  };

  const adjacency = buildWorkPeerGraph(collaboratingBots);
  const { groups, solos } = extractPeerComponents(collaboratingBots, adjacency);
  const standingTileByKey = new Map<string, TileCoord>(
    standingMeetingTiles.map((tile) => [tileKey(tile), tile]),
  );

  for (const group of groups) {
    const hasFreeMeetingSeat = meetingSeats.some(
      (seat) => !standingOccupied.has(tileKey(seat)),
    );
    if (!hasFreeMeetingSeat) {
      const clustered = tryPlaceOrthogonalGroup(
        group,
        standingMeetingTiles,
        standingTileByKey,
        adjacency,
        standingOccupied,
      );
      if (clustered !== null) {
        for (const [id, tile] of clustered) {
          standingOccupied.add(tileKey(tile));
          result.set(id, tile);
        }
        continue;
      }
    }

    const placedInGroup = new Map<string, TileCoord>();
    const placedOrder: TileCoord[] = [];
    for (const member of group) {
      const placedPeerTiles = collectPlacedPeerTiles(member.id, adjacency, placedInGroup);
      const targets = placedPeerTiles.length > 0 ? placedPeerTiles : placedOrder;
      const tile = pickNextMeetingTile(member.id, targets);
      placedInGroup.set(member.id, tile);
      placedOrder.push(tile);
      result.set(member.id, tile);
    }
  }

  for (const solo of solos) {
    result.set(solo.id, pickNextMeetingTile(solo.id, []));
  }
}

interface WorkTilePools {
  readonly deskSeats: readonly TileCoord[];
  readonly meetingSeats: readonly TileCoord[];
  readonly standingMeetingTiles: readonly TileCoord[];
  readonly hasOffice: boolean;
  readonly hasMeetingRoom: boolean;
}

interface WorkPlacementInput<T extends PlaceableBot> extends ZonePlacementInput<T> {
  readonly deskOnlyBotIds: ReadonlySet<string>;
  readonly workPools: WorkTilePools;
}

function resolveWorkTilePools(layout: PlacementLayout): WorkTilePools {
  const deskSeats = dedupeTiles(filterWalkable(layout.deskSeats ?? layout.workTiles, layout));
  const meetingSeats = dedupeTiles(filterWalkable(layout.meetingSeats ?? [], layout));
  const rawMeetingRoomTiles =
    layout.meetingRoomTiles ??
    (hasTownMap(layout)
      ? roomRectsOfType(layout.townMap, "meeting-room").flatMap((rect) => rectTiles(rect))
      : meetingSeats);
  const meetingRoomTiles = dedupeTiles(filterWalkable(rawMeetingRoomTiles, layout));
  const meetingSeatKeys = new Set(meetingSeats.map(tileKey));
  const standingMeetingTiles = meetingRoomTiles.filter(
    (tile) => !meetingSeatKeys.has(tileKey(tile)),
  );
  return {
    deskSeats,
    meetingSeats,
    standingMeetingTiles,
    hasOffice: deskSeats.length > 0,
    hasMeetingRoom: meetingSeats.length > 0 || standingMeetingTiles.length > 0,
  };
}

function placeWorkBots<T extends PlaceableBot>(
  input: WorkPlacementInput<T>,
): Map<string, TileCoord> {
  const {
    bots: workBots,
    layout,
    occupiedByStanding,
    homeByBotId,
    reservedHomeKeys,
    deskOnlyBotIds,
    workPools,
  } = input;
  const result = new Map<string, TileCoord>();
  const { deskSeats, meetingSeats, standingMeetingTiles, hasMeetingRoom } = workPools;
  const allWorkTiles = dedupeTiles([
    ...deskSeats,
    ...meetingSeats,
    ...filterWalkable(layout.workTiles, layout),
  ]);
  const anchorCandidates = allWorkTiles.length > 0 ? allWorkTiles : standingMeetingTiles;
  const [firstWorkAnchor, ...restWorkAnchors] = anchorCandidates;
  if (firstWorkAnchor === undefined) {
    throw new Error("Placement layout zone must have at least one tile");
  }
  const workAnchors: readonly [TileCoord, ...TileCoord[]] = [
    firstWorkAnchor,
    ...restWorkAnchors,
  ];

  const deskTileByKey = new Map<string, TileCoord>(
    deskSeats.map((tile) => [tileKey(tile), tile]),
  );
  const standingOccupied = new Set<string>(occupiedByStanding);

  const commitGroup = (placedGroup: ReadonlyMap<string, TileCoord>): void => {
    for (const [id, tile] of placedGroup) {
      standingOccupied.add(tileKey(tile));
      result.set(id, tile);
    }
  };

  const assignWorkTile = (botId: string): TileCoord => {
    const slot =
      findFreeStableSlot(botId, deskSeats, standingOccupied) ??
      findFreeStableSlot(botId, allWorkTiles, standingOccupied);
    if (slot !== null) {
      return slot;
    }

    const excludedWithHomes = new Set<string>([...standingOccupied, ...reservedHomeKeys]);
    const freeNonHome = buildInGridCandidates(layout, workAnchors, excludedWithHomes);
    const overflow = takeFirstFreeTile(freeNonHome, standingOccupied);
    if (overflow !== null) {
      return overflow;
    }

    return takeFallbackInGridTile(
      homeByBotId.get(botId),
      layout,
      workAnchors,
      standingOccupied,
      "Not enough distinct walkable tiles for work overflow",
    );
  };

  const collaboratingBots: T[] = [];
  const remainingWorkBots: T[] = [];
  for (const bot of workBots) {
    if (
      hasMeetingRoom &&
      bot.state === "collaborating" &&
      bot.rosterOnly !== true &&
      !deskOnlyBotIds.has(bot.id)
    ) {
      collaboratingBots.push(bot);
    } else {
      remainingWorkBots.push(bot);
    }
  }

  if (collaboratingBots.length > 0) {
    placeCollaboratingInMeetingRoom({
      collaboratingBots,
      meetingSeats,
      standingMeetingTiles,
      deskSeats,
      layout,
      standingOccupied,
      reservedHomeKeys,
      homeByBotId,
      result,
    });
  }

  if (remainingWorkBots.length === 0) {
    return result;
  }

  if (hasMeetingRoom) {
    for (const worker of remainingWorkBots) {
      result.set(worker.id, assignWorkTile(worker.id));
    }
    return result;
  }

  const adjacency = buildWorkPeerGraph(remainingWorkBots);
  const { groups, solos } = extractPeerComponents(remainingWorkBots, adjacency);

  for (const group of groups) {
    // Custom layouts without a Meeting Room: cluster collaborating peers on adjacent work tiles.
    let placedGroup = tryPlaceOrthogonalGroup(
      group,
      deskSeats,
      deskTileByKey,
      adjacency,
      standingOccupied,
    );

    if (placedGroup === null && deskSeats.length >= group.length) {
      placedGroup = tryPlaceNearestCluster(group, deskSeats, adjacency, standingOccupied);
    }

    if (placedGroup !== null) {
      commitGroup(placedGroup);
    } else {
      for (const member of group) {
        result.set(member.id, assignWorkTile(member.id));
      }
    }
  }

  for (const solo of solos) {
    result.set(solo.id, assignWorkTile(solo.id));
  }

  return result;
}

function effectiveActivityOf(bot: PlaceableBot): PlacedCivicActivity | null {
  if (bot.rosterOnly === true) {
    return null;
  }
  switch (bot.activity) {
    case "post-office":
    case "cafe":
    case "review-desk":
    case "library":
    case "clock-tower":
    case "gym":
      return bot.activity;
    case null:
    case undefined:
      return null;
    default: {
      const unreachable: never = bot.activity;
      throw new Error(`Unhandled bot activity: ${String(unreachable)}`);
    }
  }
}

function civicSlotsForTarget(
  target: PlacedCivicTarget,
  layout: PlacementLayout,
): readonly TileCoord[] {
  switch (target) {
    case "post-office":
      return layout.postOfficeSlots ?? [];
    case "cafe":
      return layout.cafeSlots ?? [];
    case "review-desk":
      return layout.reviewDeskSlots ?? [];
    case "library":
      return layout.librarySlots ?? [];
    case "clock-tower":
      return layout.clockTowerSlots ?? [];
    case "gym":
      return layout.gymSlots ?? [];
    case "ceo-office":
      return layout.ceoOfficeSlots ?? [];
    default: {
      const unreachable: never = target;
      throw new Error(`Unhandled civic target: ${String(unreachable)}`);
    }
  }
}

function civicBuildingTilesForTarget(
  target: PlacedCivicTarget,
  layout: PlacementLayout,
): readonly TileCoord[] {
  if (target === "ceo-office" && layout.ceoOfficeTiles !== undefined) {
    return layout.ceoOfficeTiles;
  }
  if (hasTownMap(layout)) {
    return layout.townMap.rooms
      .filter((room) => room.type === target)
      .flatMap((room) => rectTiles(room.rect));
  }
  if (hasZones(layout)) {
    return layout.zones
      .filter((candidate) => candidate.kind === "civic" && candidate.id === target)
      .flatMap((region) => region.tiles);
  }
  return [];
}

function hasCivicTarget(
  target: PlacedCivicTarget,
  layout: PlacementLayout,
): boolean {
  if (filterWalkable(civicSlotsForTarget(target, layout), layout).length > 0) {
    return true;
  }
  return filterWalkable(civicBuildingTilesForTarget(target, layout), layout).length > 0;
}

interface CivicPlacementInput<T extends PlaceableBot> {
  readonly botsByTarget: ReadonlyMap<PlacedCivicTarget, readonly T[]>;
  readonly layout: PlacementLayout;
  readonly occupiedByStanding: ReadonlySet<string>;
  readonly homeByBotId: ReadonlyMap<string, TileCoord>;
  readonly reservedHomeKeys: ReadonlySet<string>;
}

interface CivicOverflowEntry<T extends PlaceableBot> {
  readonly bot: T;
  readonly target: PlacedCivicTarget;
  readonly anchors: readonly [TileCoord, ...TileCoord[]];
  readonly buildingKeys: ReadonlySet<string>;
}

function placeCivicBots<T extends PlaceableBot>(
  input: CivicPlacementInput<T>,
): Map<string, TileCoord> {
  const { botsByTarget, layout, occupiedByStanding, homeByBotId, reservedHomeKeys } = input;
  const result = new Map<string, TileCoord>();
  const standingOccupied = new Set<string>(occupiedByStanding);

  const overflowQueue: CivicOverflowEntry<T>[] = [];

  // Pass 1: claim each building's own slots (by id hash) and free interior tiles first
  // so overflow from one civic building cannot steal another building's slots.
  for (const target of CIVIC_TARGETS) {
    const bots = botsByTarget.get(target);
    if (bots === undefined || bots.length === 0) {
      continue;
    }

    const slots = dedupeTiles(filterWalkable(civicSlotsForTarget(target, layout), layout));
    const buildingWalkable = dedupeTiles(
      filterWalkable(civicBuildingTilesForTarget(target, layout), layout),
    );
    const slotKeys = new Set(slots.map(tileKey));
    const remainingInterior = buildingWalkable.filter((tile) => !slotKeys.has(tileKey(tile)));
    const allBuildingTiles = [...slots, ...remainingInterior];
    const [firstAnchor, ...restAnchors] = allBuildingTiles;
    if (firstAnchor === undefined) {
      throw new Error(`Placement layout zone must have at least one tile for target "${target}"`);
    }
    const anchors: readonly [TileCoord, ...TileCoord[]] = [firstAnchor, ...restAnchors];
    const buildingKeys = new Set(allBuildingTiles.map(tileKey));

    for (const bot of bots) {
      const tile =
        findFreeStableSlot(bot.id, slots, standingOccupied) ??
        findFreeStableSlot(bot.id, remainingInterior, standingOccupied);
      if (tile !== null) {
        result.set(bot.id, tile);
      } else {
        overflowQueue.push({ bot, target, anchors, buildingKeys });
      }
    }
  }

  // Pass 2: overflow bots whose building is full onto the nearest free walkable tiles outside it.
  const outsideCandidatesByTarget = new Map<PlacedCivicTarget, readonly TileCoord[]>();
  for (const entry of overflowQueue) {
    let outsideCandidates = outsideCandidatesByTarget.get(entry.target);
    if (outsideCandidates === undefined) {
      const excluded = new Set<string>([
        ...standingOccupied,
        ...reservedHomeKeys,
        ...entry.buildingKeys,
      ]);
      outsideCandidates = buildInGridCandidates(layout, entry.anchors, excluded);
      outsideCandidatesByTarget.set(entry.target, outsideCandidates);
    }

    let tile = takeFirstFreeTile(outsideCandidates, standingOccupied);
    if (tile === null) {
      tile = takeFallbackInGridTile(
        homeByBotId.get(entry.bot.id),
        layout,
        entry.anchors,
        standingOccupied,
        "Not enough distinct walkable tiles for civic overflow",
      );
    }
    result.set(entry.bot.id, tile);
  }

  return result;
}

function resolveHomeAssignments<T extends PlaceableBot>(
  sortedBots: readonly T[],
  layout: PlacementLayout,
): {
  readonly homeByBotId: ReadonlyMap<string, TileCoord>;
  readonly reservedHomeKeys: ReadonlySet<string>;
} {
  const homeByBotId = new Map<string, TileCoord>();
  const reservedHomeKeys = new Set<string>();
  const assignedHomes = layout.assignedHomeByBotId;
  if (assignedHomes === undefined) {
    return { homeByBotId, reservedHomeKeys };
  }
  for (const tile of assignedHomes.values()) {
    if (isWalkable(tile, layout)) {
      reservedHomeKeys.add(tileKey(tile));
    }
  }
  for (const bot of sortedBots) {
    const assigned = assignedHomes.get(bot.id);
    if (assigned !== undefined && isWalkable(assigned, layout)) {
      homeByBotId.set(bot.id, assigned);
    }
  }
  return { homeByBotId, reservedHomeKeys };
}

/**
 * Pure bot placement on furniture slots with full runtime fallbacks:
 * - civic activity (`post-office`, `cafe`, `review-desk`, `library`, `clock-tower`, `gym`; except
 *   roster-only bots) -> civic room slots / interior / overflow; if absent, `review-desk` falls
 *   back to office desks (or park chain) and all other civic activities fall back to the park chain
 * - working -> office desk seats (or park chain if no office)
 * - collaborating -> Meeting Room (or office desks if no Meeting Room, or park chain if neither)
 * - waiting -> CEO Office couch/chair seats / interior / overflow when present, else park chain
 * - idle -> park bench seats / park grass / overflow (or no-park fallback chain)
 * - off -> assigned bedside (or park chain when unassigned / home removed)
 * - no-park fallback: walkable outdoor/path tiles not inside a room, then any walkable tile;
 *   fails loudly if no walkable tile exists.
 * Never stacks two bots on the same tile and only ever returns walkable tiles.
 */
export function placeBots<T extends PlaceableBot>(
  bots: readonly T[],
  layout: PlacementLayout = DEFAULT_WORLD_LAYOUT,
): PlacedBot<T>[] {
  const sortedBots = [...bots].sort((a, b) => a.id.localeCompare(b.id));
  const { homeByBotId, reservedHomeKeys } = resolveHomeAssignments(sortedBots, layout);
  const workPools = resolveWorkTilePools(layout);
  const { hasOffice, hasMeetingRoom } = workPools;
  const hasCeoOffice = hasCivicTarget("ceo-office", layout);

  const civicBots: T[] = [];
  const civicBotsByTarget = new Map<PlacedCivicTarget, T[]>();
  const enqueueCivic = (target: PlacedCivicTarget, bot: T): void => {
    civicBots.push(bot);
    const bucket = civicBotsByTarget.get(target);
    if (bucket === undefined) {
      civicBotsByTarget.set(target, [bot]);
    } else {
      bucket.push(bot);
    }
  };

  const workBots: T[] = [];
  const deskOnlyWorkBotIds = new Set<string>();
  const loungeBots: T[] = [];
  const homeBots: { readonly bot: T; readonly homeTile: TileCoord }[] = [];

  for (const bot of sortedBots) {
    const activity = effectiveActivityOf(bot);
    if (activity !== null) {
      if (hasCivicTarget(activity, layout)) {
        enqueueCivic(activity, bot);
      } else if (activity === "review-desk" && hasOffice) {
        workBots.push(bot);
        deskOnlyWorkBotIds.add(bot.id);
      } else if (bot.state === "waiting" && hasCeoOffice) {
        enqueueCivic("ceo-office", bot);
      } else {
        loungeBots.push(bot);
      }
      continue;
    }

    const zone = ZONE_BY_STATE[bot.state];
    if (zone === "work") {
      if (bot.state === "collaborating" && bot.rosterOnly !== true) {
        if (hasMeetingRoom || hasOffice) {
          workBots.push(bot);
        } else {
          loungeBots.push(bot);
        }
      } else if (hasOffice) {
        workBots.push(bot);
      } else {
        loungeBots.push(bot);
      }
    } else if (zone === "lounge") {
      if (bot.state === "waiting" && bot.rosterOnly !== true && hasCeoOffice) {
        enqueueCivic("ceo-office", bot);
      } else {
        loungeBots.push(bot);
      }
    } else {
      const homeTile = homeByBotId.get(bot.id);
      if (homeTile !== undefined) {
        homeBots.push({ bot, homeTile });
      } else {
        loungeBots.push(bot);
      }
    }
  }

  const occupiedByStanding = new Set<string>();
  for (const { homeTile } of homeBots) {
    occupiedByStanding.add(tileKey(homeTile));
  }

  const civicPlacement =
    civicBots.length > 0
      ? placeCivicBots({
          botsByTarget: civicBotsByTarget,
          layout,
          occupiedByStanding,
          homeByBotId,
          reservedHomeKeys,
        })
      : new Map<string, TileCoord>();
  for (const tile of civicPlacement.values()) {
    occupiedByStanding.add(tileKey(tile));
  }

  const workPlacement =
    workBots.length > 0
      ? placeWorkBots({
          bots: workBots,
          layout,
          occupiedByStanding,
          homeByBotId,
          reservedHomeKeys,
          deskOnlyBotIds: deskOnlyWorkBotIds,
          workPools,
        })
      : new Map<string, TileCoord>();
  for (const tile of workPlacement.values()) {
    occupiedByStanding.add(tileKey(tile));
  }

  const loungePlacement =
    loungeBots.length > 0
      ? placeLoungeBots({
          bots: loungeBots,
          layout,
          occupiedByStanding,
          homeByBotId,
          reservedHomeKeys,
        })
      : new Map<string, TileCoord>();

  const placed: PlacedBot<T>[] = [];
  const pushPlaced = (
    botsInZone: readonly T[],
    placement: ReadonlyMap<string, TileCoord>,
    zone: Exclude<ZoneKind, "homes">,
  ): void => {
    for (const bot of botsInZone) {
      const tile = placement.get(bot.id);
      if (tile !== undefined) {
        const homeTile = homeByBotId.get(bot.id) ?? null;
        placed.push({ bot, tile, homeTile, zone, depth: tileDepth(tile) });
      } else if (import.meta.env?.DEV === true) {
        console.warn(`[placeBots] Skipping bot "${bot.id}" in zone "${zone}": missing tile`);
      }
    }
  };

  pushPlaced(civicBots, civicPlacement, "civic");
  pushPlaced(workBots, workPlacement, "work");
  pushPlaced(loungeBots, loungePlacement, "lounge");

  for (const { bot, homeTile } of homeBots) {
    placed.push({ bot, tile: homeTile, homeTile, zone: "homes", depth: tileDepth(homeTile) });
  }

  return placed.sort(
    (a, b) =>
      a.depth - b.depth ||
      a.tile.x - b.tile.x ||
      a.tile.y - b.tile.y ||
      a.bot.id.localeCompare(b.bot.id),
  );
}
