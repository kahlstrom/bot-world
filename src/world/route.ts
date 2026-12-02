import { fnv1a32 } from "../shared/hash.ts";
import { tileKey, type TileCoord } from "./grid.ts";
import type { CardinalDirection, TileRect } from "./rooms.ts";
import { isCampusTile, isTileInRect, townMapRegions, type TownMap } from "./townMap.ts";

/** Minimum delay between idle park strolls (20 seconds). */
const MIN_STROLL_INTERVAL_MS = 20_000;

/** Maximum delay between idle park strolls (40 seconds). */
const MAX_STROLL_INTERVAL_MS = 40_000;

/** Default maximum step distance from a bench for an idle park stroll. */
const DEFAULT_STROLL_MAX_DISTANCE = 3;

const EPSILON = 1e-6;

const BIT_NORTH = 1;
const BIT_SOUTH = 2;
const BIT_WEST = 4;
const BIT_EAST = 8;

interface NeighborDelta {
  readonly dx: number;
  readonly dy: number;
  readonly exitBit: number;
}

/** 4-neighbour cardinal step table paired with the wall-edge block bit on the source tile. */
const CARDINAL_STEPS: readonly NeighborDelta[] = [
  { dx: 1, dy: 0, exitBit: BIT_EAST },
  { dx: 0, dy: 1, exitBit: BIT_SOUTH },
  { dx: -1, dy: 0, exitBit: BIT_WEST },
  { dx: 0, dy: -1, exitBit: BIT_NORTH },
];

interface TownNavGrid {
  readonly cols: number;
  readonly rows: number;
  /** `1` if the tile is walkable (not under a furniture footprint), `0` otherwise. */
  readonly walkable: Uint8Array;
  /** `1` if the tile belongs to the connected office campus, `0` otherwise. */
  readonly campus: Uint8Array;
  /** Bitmask of blocked cardinal wall edges for each tile index (`y * cols + x`). */
  readonly blockedEdges: Uint8Array;
}

/** Options for choosing an idle park stroll destination and route from a bench. */
interface ParkStrollOptions {
  readonly map: TownMap;
  readonly origin: TileCoord;
  readonly occupiedTileKeys: ReadonlySet<string>;
  readonly botId: string;
  readonly cycle: number;
  readonly maxDistance?: number;
}

/** Chosen idle park stroll target tile and simplified corner waypoints from the bench. */
interface ParkStrollPlan {
  readonly target: TileCoord;
  readonly waypoints: readonly TileCoord[];
}

const navGridCache = new WeakMap<TownMap, TownNavGrid>();

function isInBounds(cols: number, rows: number, x: number, y: number): boolean {
  return x >= 0 && y >= 0 && x < cols && y < rows;
}

function blockHorizontalEdge(
  blockedEdges: Uint8Array,
  cols: number,
  rows: number,
  leftX: number,
  y: number,
): void {
  if (isInBounds(cols, rows, leftX, y)) {
    blockedEdges[y * cols + leftX] = (blockedEdges[y * cols + leftX] ?? 0) | BIT_EAST;
  }
  if (isInBounds(cols, rows, leftX + 1, y)) {
    blockedEdges[y * cols + (leftX + 1)] = (blockedEdges[y * cols + (leftX + 1)] ?? 0) | BIT_WEST;
  }
}

function blockVerticalEdge(
  blockedEdges: Uint8Array,
  cols: number,
  rows: number,
  x: number,
  topY: number,
): void {
  if (isInBounds(cols, rows, x, topY)) {
    blockedEdges[topY * cols + x] = (blockedEdges[topY * cols + x] ?? 0) | BIT_SOUTH;
  }
  if (isInBounds(cols, rows, x, topY + 1)) {
    blockedEdges[(topY + 1) * cols + x] = (blockedEdges[(topY + 1) * cols + x] ?? 0) | BIT_NORTH;
  }
}

function blockCardinalEdge(
  blockedEdges: Uint8Array,
  cols: number,
  rows: number,
  x: number,
  y: number,
  edge: CardinalDirection,
): void {
  switch (edge) {
    case "north":
      blockVerticalEdge(blockedEdges, cols, rows, x, y - 1);
      return;
    case "south":
      blockVerticalEdge(blockedEdges, cols, rows, x, y);
      return;
    case "west":
      blockHorizontalEdge(blockedEdges, cols, rows, x - 1, y);
      return;
    case "east":
      blockHorizontalEdge(blockedEdges, cols, rows, x, y);
      return;
    default: {
      const unreachable: never = edge;
      throw new Error(`Unhandled wall edge: ${String(unreachable)}`);
    }
  }
}

function buildNavGrid(map: TownMap): TownNavGrid {
  const { cols, rows } = map;
  const total = cols * rows;
  const walkable = new Uint8Array(total);
  const campus = new Uint8Array(total);
  const blockedEdges = new Uint8Array(total);

  for (let y = 0; y < rows; y += 1) {
    for (let x = 0; x < cols; x += 1) {
      const tile: TileCoord = { x, y };
      if (map.walkableTileKeys.has(tileKey(tile))) {
        walkable[y * cols + x] = 1;
      }
      if (isCampusTile(map, tile)) {
        campus[y * cols + x] = 1;
      }
    }
  }

  for (const slot of map.slots) {
    if (isInBounds(cols, rows, slot.tile.x, slot.tile.y)) {
      walkable[slot.tile.y * cols + slot.tile.x] = 1;
    }
  }

  if (map.wallSegments !== undefined) {
    for (const segment of map.wallSegments) {
      blockCardinalEdge(blockedEdges, cols, rows, segment.tile.x, segment.tile.y, segment.edge);
    }
    return { cols, rows, walkable, campus, blockedEdges };
  }

  const doorwayKeys = new Set(map.campus.doorwayTiles.map(tileKey));
  const corridor = map.campus.corridorRect;

  for (const building of map.buildings) {
    const { x: rx, y: ry, width, height } = building.rect;
    if (building.wallEdges.includes("north")) {
      for (let x = rx; x < rx + width; x += 1) {
        blockVerticalEdge(blockedEdges, cols, rows, x, ry - 1);
      }
    }
    if (building.wallEdges.includes("west")) {
      for (let y = ry; y < ry + height; y += 1) {
        blockHorizontalEdge(blockedEdges, cols, rows, rx - 1, y);
      }
    }

    // Route Review Desk wing <-> corridor crossings through the wing doorway tile(s) rather than across partitions.
    if (building.kind === "review-desk") {
      const wingEdgeX =
        rx + width === corridor.x
          ? corridor.x - 1
          : rx === corridor.x + corridor.width
            ? rx
            : null;
      if (wingEdgeX !== null) {
        const leftX = wingEdgeX === rx ? rx - 1 : wingEdgeX;
        const overlapStartY = Math.max(ry, corridor.y);
        const overlapEndY = Math.min(ry + height, corridor.y + corridor.height);
        for (let y = overlapStartY; y < overlapEndY; y += 1) {
          if (!doorwayKeys.has(tileKey({ x: wingEdgeX, y }))) {
            blockHorizontalEdge(blockedEdges, cols, rows, leftX, y);
          }
        }
      }
    }
  }

  return { cols, rows, walkable, campus, blockedEdges };
}

function getNavGrid(map: TownMap): TownNavGrid {
  const cached = navGridCache.get(map);
  if (cached !== undefined) {
    return cached;
  }
  const built = buildNavGrid(map);
  navGridCache.set(map, built);
  return built;
}

function isExactIntegerTile(tile: TileCoord): boolean {
  return (
    Math.abs(tile.x - Math.round(tile.x)) <= EPSILON &&
    Math.abs(tile.y - Math.round(tile.y)) <= EPSILON
  );
}

function resolveStartTile(grid: TownNavGrid, from: TileCoord): TileCoord | null {
  if (!Number.isFinite(from.x) || !Number.isFinite(from.y)) {
    return null;
  }
  if (isExactIntegerTile(from)) {
    const x = Math.round(from.x);
    const y = Math.round(from.y);
    if (!isInBounds(grid.cols, grid.rows, x, y) || grid.walkable[y * grid.cols + x] !== 1) {
      return null;
    }
    return { x, y };
  }

  const fx = Math.floor(from.x);
  const cx = Math.ceil(from.x);
  const fy = Math.floor(from.y);
  const cy = Math.ceil(from.y);
  const candidates: TileCoord[] = [];
  const xs = fx === cx ? [fx] : [fx, cx];
  const ys = fy === cy ? [fy] : [fy, cy];
  for (const x of xs) {
    for (const y of ys) {
      if (isInBounds(grid.cols, grid.rows, x, y) && grid.walkable[y * grid.cols + x] === 1) {
        candidates.push({ x, y });
      }
    }
  }
  if (candidates.length === 0) {
    return null;
  }
  candidates.sort(
    (a, b) =>
      Math.hypot(a.x - from.x, a.y - from.y) - Math.hypot(b.x - from.x, b.y - from.y) ||
      a.y - b.y ||
      a.x - b.x,
  );
  return candidates[0] ?? null;
}

function simplifyTilePath(path: readonly TileCoord[]): TileCoord[] {
  if (path.length <= 2) {
    return [...path];
  }
  const first = path[0];
  const last = path[path.length - 1];
  if (first === undefined || last === undefined) {
    return [];
  }

  const waypoints: TileCoord[] = [first];
  for (let i = 1; i < path.length - 1; i += 1) {
    const prev = path[i - 1];
    const curr = path[i];
    const next = path[i + 1];
    if (prev === undefined || curr === undefined || next === undefined) {
      continue;
    }
    const dx1 = curr.x - prev.x;
    const dy1 = curr.y - prev.y;
    const dx2 = next.x - curr.x;
    const dy2 = next.y - curr.y;
    if (dx1 !== dx2 || dy1 !== dy2) {
      waypoints.push(curr);
    }
  }
  waypoints.push(last);
  return waypoints;
}

/** Reconstructs and corner-simplifies a BFS parent-pointer path from `startIdx` to `endIdx`. */
function reconstructWaypoints(
  parent: Int32Array,
  cols: number,
  startIdx: number,
  endIdx: number,
): TileCoord[] {
  const reversed: TileCoord[] = [];
  let cursor = endIdx;
  while (cursor !== -1) {
    const x = cursor % cols;
    const y = (cursor - x) / cols;
    reversed.push({ x, y });
    if (cursor === startIdx) {
      break;
    }
    cursor = parent[cursor] ?? -1;
  }
  reversed.reverse();
  return simplifyTilePath(reversed);
}

function anchorFractionalStart(from: TileCoord, waypoints: TileCoord[]): TileCoord[] {
  const first = waypoints[0];
  if (first === undefined) {
    return [from];
  }
  if (Math.hypot(from.x - first.x, from.y - first.y) <= EPSILON) {
    return waypoints;
  }
  const second = waypoints[1];
  if (second !== undefined) {
    const sameRow = Math.abs(from.y - first.y) <= EPSILON && Math.abs(second.y - first.y) <= EPSILON;
    if (sameRow) {
      const between =
        (from.x >= Math.min(first.x, second.x) - EPSILON &&
          from.x <= Math.max(first.x, second.x) + EPSILON) ||
        (first.x - from.x) * (second.x - first.x) > 0;
      if (between) {
        return [from, ...waypoints.slice(1)];
      }
    }
    const sameCol = Math.abs(from.x - first.x) <= EPSILON && Math.abs(second.x - first.x) <= EPSILON;
    if (sameCol) {
      const between =
        (from.y >= Math.min(first.y, second.y) - EPSILON &&
          from.y <= Math.max(first.y, second.y) + EPSILON) ||
        (first.y - from.y) * (second.y - first.y) > 0;
      if (between) {
        return [from, ...waypoints.slice(1)];
      }
    }
  }
  return [from, ...waypoints];
}

interface NavBfsOptions {
  readonly startIdx: number;
  readonly stopAtIdx?: number;
  readonly maxDistance?: number;
  readonly boundsRect?: TileRect;
  readonly campusOnly?: boolean;
}

interface NavBfsResult {
  readonly parent: Int32Array;
  readonly visitedIndices: readonly number[];
  readonly reachedStop: boolean;
}

function runNavBfs(grid: TownNavGrid, options: NavBfsOptions): NavBfsResult {
  const { startIdx, stopAtIdx, maxDistance, boundsRect, campusOnly = false } = options;
  const total = grid.cols * grid.rows;
  const parent = new Int32Array(total).fill(-1);
  const distance = new Int16Array(total).fill(-1);
  const queue = new Int32Array(total);
  const visitedIndices: number[] = [];
  let head = 0;
  let tail = 0;

  distance[startIdx] = 0;
  queue[tail] = startIdx;
  tail += 1;

  while (head < tail) {
    const curIdx = queue[head] ?? -1;
    head += 1;
    visitedIndices.push(curIdx);

    if (stopAtIdx !== undefined && curIdx === stopAtIdx) {
      return { parent, visitedIndices, reachedStop: true };
    }

    const curDist = distance[curIdx] ?? -1;
    if (maxDistance !== undefined && curDist >= maxDistance) {
      continue;
    }

    const curX = curIdx % grid.cols;
    const curY = (curIdx - curX) / grid.cols;
    const edgeMask = grid.blockedEdges[curIdx] ?? 0;

    for (const step of CARDINAL_STEPS) {
      if ((edgeMask & step.exitBit) !== 0) {
        continue;
      }
      const nx = curX + step.dx;
      const ny = curY + step.dy;
      if (!isInBounds(grid.cols, grid.rows, nx, ny)) {
        continue;
      }
      if (boundsRect !== undefined && !isTileInRect({ x: nx, y: ny }, boundsRect)) {
        continue;
      }
      const nextIdx = ny * grid.cols + nx;
      if (
        (distance[nextIdx] ?? -1) !== -1 ||
        grid.walkable[nextIdx] !== 1 ||
        (campusOnly && grid.campus[nextIdx] !== 1)
      ) {
        continue;
      }
      distance[nextIdx] = curDist + 1;
      parent[nextIdx] = curIdx;
      queue[tail] = nextIdx;
      tail += 1;
    }
  }

  return { parent, visitedIndices, reachedStop: false };
}

/**
 * Finds a 4-neighbour BFS shortest path on `map`'s walkable tiles from `from` to `to`,
 * blocking building north/west wall edges and furniture footprints, and simplifies the
 * result to corner waypoints. Accepts fractional `from` coordinates (for mid-walk
 * retargets) and returns `null` when `to` is unreachable so callers hold position
 * rather than walking through walls or furniture.
 */
export function findTileRoute(
  map: TownMap,
  from: TileCoord,
  to: TileCoord,
): readonly TileCoord[] | null {
  if (!Number.isFinite(to.x) || !Number.isFinite(to.y) || !isExactIntegerTile(to)) {
    return null;
  }

  const grid = getNavGrid(map);
  const endX = Math.round(to.x);
  const endY = Math.round(to.y);
  if (
    !isInBounds(grid.cols, grid.rows, endX, endY) ||
    grid.walkable[endY * grid.cols + endX] !== 1
  ) {
    return null;
  }

  const startTile = resolveStartTile(grid, from);
  if (startTile === null) {
    return null;
  }

  const endTile: TileCoord = { x: endX, y: endY };
  const startIdx = startTile.y * grid.cols + startTile.x;
  const endIdx = endTile.y * grid.cols + endTile.x;
  if (startIdx === endIdx) {
    return Math.hypot(from.x - endTile.x, from.y - endTile.y) <= EPSILON
      ? [endTile]
      : [from, endTile];
  }

  if (grid.campus[startIdx] === 1 && grid.campus[endIdx] === 1) {
    const campusBfs = runNavBfs(grid, { startIdx, stopAtIdx: endIdx, campusOnly: true });
    if (campusBfs.reachedStop) {
      const waypoints = reconstructWaypoints(campusBfs.parent, grid.cols, startIdx, endIdx);
      return anchorFractionalStart(from, waypoints);
    }
  }

  const bfs = runNavBfs(grid, { startIdx, stopAtIdx: endIdx });
  if (!bfs.reachedStop) {
    return null;
  }

  const waypoints = reconstructWaypoints(bfs.parent, grid.cols, startIdx, endIdx);
  return anchorFractionalStart(from, waypoints);
}

/**
 * Returns all 4-connected walkable neighbours of discrete `tile` reachable in one
 * cardinal step without crossing building walls or campus wing partitions.
 */
export function getWalkableNeighbors(map: TownMap, tile: TileCoord): readonly TileCoord[] {
  if (!Number.isFinite(tile.x) || !Number.isFinite(tile.y) || !isExactIntegerTile(tile)) {
    return [];
  }
  const x = Math.round(tile.x);
  const y = Math.round(tile.y);
  const grid = getNavGrid(map);
  if (!isInBounds(grid.cols, grid.rows, x, y)) {
    return [];
  }

  const idx = y * grid.cols + x;
  const edgeMask = grid.blockedEdges[idx] ?? 0;
  const neighbors: TileCoord[] = [];
  for (const step of CARDINAL_STEPS) {
    if ((edgeMask & step.exitBit) !== 0) {
      continue;
    }
    const nx = x + step.dx;
    const ny = y + step.dy;
    if (isInBounds(grid.cols, grid.rows, nx, ny) && grid.walkable[ny * grid.cols + nx] === 1) {
      neighbors.push({ x: nx, y: ny });
    }
  }
  return neighbors;
}

/**
 * Computes a deterministic idle-stroll wait interval in `[20_000, 40_000]` ms,
 * jittered per `botId` and stroll `cycle`.
 */
export function computeStrollIntervalMs(botId: string, cycle: number): number {
  const span = MAX_STROLL_INTERVAL_MS - MIN_STROLL_INTERVAL_MS + 1;
  const hash = fnv1a32(`${botId}:stroll:${cycle}`);
  return MIN_STROLL_INTERVAL_MS + (hash % span);
}

/**
 * Picks a deterministic free walkable park tile within `maxDistance` (default 3) BFS
 * steps of `origin`, excluding `occupiedTileKeys` and `origin`, and returns both the
 * chosen tile and simplified corner waypoints from `origin`.
 */
export function pickParkStrollTarget(options: ParkStrollOptions): ParkStrollPlan | null {
  const {
    map,
    origin,
    occupiedTileKeys,
    botId,
    cycle,
    maxDistance = DEFAULT_STROLL_MAX_DISTANCE,
  } = options;

  if (maxDistance < 1 || !isExactIntegerTile(origin)) {
    return null;
  }
  const ox = Math.round(origin.x);
  const oy = Math.round(origin.y);
  const grid = getNavGrid(map);
  const originTile: TileCoord = { x: ox, y: oy };
  const parkRect =
    townMapRegions(map).find(
      (region) => region.roomType === "park" && isTileInRect(originTile, region.rect),
    )?.rect ?? null;
  if (
    !isInBounds(grid.cols, grid.rows, ox, oy) ||
    parkRect === null ||
    grid.walkable[oy * grid.cols + ox] !== 1
  ) {
    return null;
  }

  const startIdx = oy * grid.cols + ox;
  const bfs = runNavBfs(grid, {
    startIdx,
    maxDistance,
    boundsRect: parkRect,
  });

  const candidates: TileCoord[] = [];
  for (const idx of bfs.visitedIndices) {
    if (idx === startIdx) {
      continue;
    }
    const x = idx % grid.cols;
    const y = (idx - x) / grid.cols;
    const tile: TileCoord = { x, y };
    if (!occupiedTileKeys.has(tileKey(tile))) {
      candidates.push(tile);
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  candidates.sort((a, b) => a.y - b.y || a.x - b.x);
  const choiceIndex = fnv1a32(`${botId}:stroll-target:${cycle}`) % candidates.length;
  const target = candidates[choiceIndex];
  if (target === undefined) {
    return null;
  }

  const targetIdx = target.y * grid.cols + target.x;
  const waypoints = reconstructWaypoints(bfs.parent, grid.cols, startIdx, targetIdx);
  return { target, waypoints };
}
