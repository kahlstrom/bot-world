import type { WorldBot, WorldPackage } from "../server/server.ts";
import { fnv1a32 } from "../shared/hash.ts";
import { tileKey, type TileCoord } from "./grid.ts";
import { dedupeTiles } from "./placement.ts";
import { findTileRoute, getWalkableNeighbors } from "./route.ts";
import { furnitureFootprintTiles, isTileInRect, type TownMap } from "./townMap.ts";

/** Duration a new external parcel waits on the Post Office counter while the recipient walks over (15 s). */
const PARCEL_COUNTER_DURATION_MS = 15_000;

/** Duration an external parcel moves from the Post Office counter to the recipient (5 s). */
const PARCEL_TRAVEL_DURATION_MS = 5_000;

/** Elapsed time from `receivedAt` when counter-to-recipient travel ends and delivery begins (20 s). */
const PARCEL_TRAVEL_END_MS = PARCEL_COUNTER_DURATION_MS + PARCEL_TRAVEL_DURATION_MS;

/** Total visible lifetime of an external parcel before expiring (3 minutes). */
const PARCEL_TTL_MS = 180_000;

/** Duration at the end of a parcel's lifetime during which alpha fades from 1 to 0 (5 s). */
const PARCEL_FADE_DURATION_MS = 5_000;

type ParcelPhase = "counter" | "travel" | "delivered";

/** Pure, privacy-safe presentation state for one external parcel at a single timestamp. */
export interface ParcelView {
  readonly id: string;
  readonly phase: ParcelPhase;
  readonly tile: TileCoord;
  readonly alpha: number;
}

interface ParcelBot {
  readonly id: string;
  readonly state: WorldBot["state"];
  readonly rosterOnly?: boolean;
}

interface ParcelPlacement {
  readonly bot: { readonly id: string };
  readonly tile: TileCoord;
}

/** Optional per-map route cache (`"fromX,fromY->toX,toY"` -> route or `null`) for cheap per-tick recomputes. */
export type ParcelRouteCache = Map<string, readonly [TileCoord, ...TileCoord[]] | null>;

interface ComputeParcelViewsInput {
  readonly packages: readonly WorldPackage[];
  readonly bots: readonly ParcelBot[];
  readonly placements: readonly ParcelPlacement[] | ReadonlyMap<string, TileCoord>;
  readonly townMap: TownMap;
  readonly now: number;
  readonly routeCache?: ParcelRouteCache;
}

function buildPlacementMap(
  placements: readonly ParcelPlacement[] | ReadonlyMap<string, TileCoord>,
): ReadonlyMap<string, TileCoord> {
  if ("get" in placements) {
    return placements;
  }
  const byBotId = new Map<string, TileCoord>();
  for (const entry of placements) {
    byBotId.set(entry.bot.id, entry.tile);
  }
  return byBotId;
}

function extractCounterTiles(townMap: TownMap): readonly TileCoord[] {
  const postOfficeRects = townMap.rooms
    .filter((room) => room.type === "post-office")
    .map((room) => room.rect);
  if (postOfficeRects.length === 0) {
    return [];
  }
  const counterTiles: TileCoord[] = [];
  for (const item of townMap.furniture) {
    if (
      item.kind !== "sorting-counter" ||
      !postOfficeRects.some((rect) => isTileInRect(item.origin, rect))
    ) {
      continue;
    }
    counterTiles.push(...furnitureFootprintTiles(item));
  }
  return dedupeTiles(counterTiles);
}

function polylineLength(waypoints: readonly TileCoord[]): number {
  let total = 0;
  for (let i = 1; i < waypoints.length; i += 1) {
    const prev = waypoints[i - 1];
    const curr = waypoints[i];
    if (prev !== undefined && curr !== undefined) {
      total += Math.hypot(curr.x - prev.x, curr.y - prev.y);
    }
  }
  return total;
}

function findRouteFromCounter(
  townMap: TownMap,
  counterTile: TileCoord,
  targetTile: TileCoord,
  routeCache?: ParcelRouteCache,
): readonly [TileCoord, ...TileCoord[]] | null {
  const cacheKey =
    routeCache !== undefined
      ? `${counterTile.x},${counterTile.y}->${targetTile.x},${targetTile.y}`
      : null;
  if (cacheKey !== null && routeCache !== undefined) {
    const cached = routeCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
  }

  const launchTiles = getWalkableNeighbors(townMap, counterTile);

  let bestRoute: readonly [TileCoord, ...TileCoord[]] | null = null;
  let bestLength = Number.POSITIVE_INFINITY;

  for (const launch of launchTiles) {
    const route = findTileRoute(townMap, launch, targetTile);
    if (route === null) {
      continue;
    }
    const [routeStart, ...routeRest] = route;
    if (routeStart === undefined) {
      continue;
    }
    const fullPath: readonly [TileCoord, ...TileCoord[]] = [
      counterTile,
      routeStart,
      ...routeRest,
    ];
    const length = polylineLength(fullPath);
    if (length < bestLength) {
      bestLength = length;
      bestRoute = fullPath;
    }
  }

  if (cacheKey !== null && routeCache !== undefined) {
    routeCache.set(cacheKey, bestRoute);
  }

  return bestRoute;
}

function samplePolyline(
  waypoints: readonly [TileCoord, ...TileCoord[]],
  progress: number,
): TileCoord {
  const first = waypoints[0];
  const last = waypoints[waypoints.length - 1] ?? first;
  if (waypoints.length === 1 || progress <= 0) {
    return first;
  }
  if (progress >= 1) {
    return last;
  }

  const totalLength = polylineLength(waypoints);
  if (totalLength <= 1e-9) {
    return last;
  }

  const targetDist = totalLength * progress;
  let accumulated = 0;
  for (let i = 1; i < waypoints.length; i += 1) {
    const a = waypoints[i - 1];
    const b = waypoints[i];
    if (a === undefined || b === undefined) {
      continue;
    }
    const segLen = Math.hypot(b.x - a.x, b.y - a.y);
    if (segLen <= 1e-9) {
      continue;
    }
    if (accumulated + segLen >= targetDist || i === waypoints.length - 1) {
      const localT = Math.max(0, Math.min(1, (targetDist - accumulated) / segLen));
      return {
        x: a.x + (b.x - a.x) * localT,
        y: a.y + (b.y - a.y) * localT,
      };
    }
    accumulated += segLen;
  }

  return last;
}

function computeParcelAlpha(ageMs: number): number {
  const remainingMs = PARCEL_TTL_MS - ageMs;
  if (remainingMs >= PARCEL_FADE_DURATION_MS) {
    return 1;
  }
  return Math.max(0, Math.min(1, remainingMs / PARCEL_FADE_DURATION_MS));
}

function claimCounterTile(
  packageId: string,
  counterTiles: readonly [TileCoord, ...TileCoord[]],
  counterIndexByKey: ReadonlyMap<string, number>,
  useCounts: Int32Array,
  preferredCounterKey: string | null,
): TileCoord {
  let minCount = Number.POSITIVE_INFINITY;
  for (let i = 0; i < counterTiles.length; i += 1) {
    const count = useCounts[i] ?? 0;
    if (count < minCount) {
      minCount = count;
    }
  }

  if (preferredCounterKey !== null) {
    const preferredIdx = counterIndexByKey.get(preferredCounterKey);
    if (preferredIdx !== undefined && (useCounts[preferredIdx] ?? 0) === minCount) {
      useCounts[preferredIdx] = minCount + 1;
      return counterTiles[preferredIdx] ?? counterTiles[0];
    }
  }

  const start = fnv1a32(packageId) % counterTiles.length;
  for (let offset = 0; offset < counterTiles.length; offset += 1) {
    const idx = (start + offset) % counterTiles.length;
    if ((useCounts[idx] ?? 0) === minCount) {
      useCounts[idx] = minCount + 1;
      return counterTiles[idx] ?? counterTiles[0];
    }
  }

  useCounts[0] = (useCounts[0] ?? 0) + 1;
  return counterTiles[0];
}

function pickDeliveredTile(
  recipientTile: TileCoord,
  townMap: TownMap,
  occupiedBotKeys: ReadonlySet<string>,
  usedDeliveredKeys: ReadonlySet<string>,
): TileCoord {
  const neighbors = getWalkableNeighbors(townMap, recipientTile);
  for (const neighbor of neighbors) {
    const key = tileKey(neighbor);
    if (!occupiedBotKeys.has(key) && !usedDeliveredKeys.has(key)) {
      return neighbor;
    }
  }
  for (const neighbor of neighbors) {
    if (!occupiedBotKeys.has(tileKey(neighbor))) {
      return neighbor;
    }
  }
  return neighbors[0] ?? recipientTile;
}

function isReachableFromAnyCounter(
  townMap: TownMap,
  counterTiles: readonly [TileCoord, ...TileCoord[]],
  preferredIndex: number,
  recipientTile: TileCoord,
  routeCache?: ParcelRouteCache,
): boolean {
  for (let offset = 0; offset < counterTiles.length; offset += 1) {
    const candidate = counterTiles[(preferredIndex + offset) % counterTiles.length];
    if (
      candidate !== undefined &&
      findRouteFromCounter(townMap, candidate, recipientTile, routeCache) !== null
    ) {
      return true;
    }
  }
  return false;
}

function isKnownPackage(
  pkg: WorldPackage,
  botById: ReadonlyMap<string, ParcelBot>,
): boolean {
  if (pkg.id.length === 0 || !Number.isFinite(pkg.receivedAt)) {
    return false;
  }
  const recipient = botById.get(pkg.toBotId);
  return recipient !== undefined && recipient.rosterOnly !== true;
}

function canRecipientPickUp(
  recipient: ParcelBot | undefined,
  recipientTile: TileCoord | undefined,
): recipientTile is TileCoord {
  return recipient !== undefined && recipient.state !== "off" && recipientTile !== undefined;
}

/**
 * Computes pure, deterministic external parcel views for a single timestamp `now`.
 * Lifecycle per external package from `age = now - receivedAt`:
 * - `0–15 s`: `counter` on a Post Office sorting counter while the recipient walks to a `post-spot`
 * - `15–20 s`: `travel` from the counter to the recipient
 * - `20 s–3 min`: `delivered` beside the recipient
 * - last `5 s` (`175–180 s`): alpha fades linearly from `1` to `0`; expired at `>= 3 min`
 * Off, unplaced, or unreachable recipients leave the parcel on the counter until expiry.
 * Packages targeting unknown or roster-only bot ids yield no view.
 */
export function computeParcelViews(input: ComputeParcelViewsInput): ParcelView[] {
  const { packages, bots, placements, townMap, now, routeCache } = input;
  if (!Number.isFinite(now) || packages.length === 0) {
    return [];
  }

  const rawCounters = extractCounterTiles(townMap);
  const [firstCounter, ...restCounters] = rawCounters;
  if (firstCounter === undefined) {
    return [];
  }
  const counterTiles: readonly [TileCoord, ...TileCoord[]] = [firstCounter, ...restCounters];
  const counterIndexByKey = new Map<string, number>();
  counterTiles.forEach((tile, idx) => {
    counterIndexByKey.set(tileKey(tile), idx);
  });

  const botById = new Map<string, ParcelBot>();
  for (const bot of bots) {
    botById.set(bot.id, bot);
  }

  const eligiblePackages: WorldPackage[] = [];
  for (const pkg of packages) {
    if (!isKnownPackage(pkg, botById)) {
      continue;
    }
    const ageMs = now - pkg.receivedAt;
    if (ageMs < 0 || ageMs >= PARCEL_TTL_MS) {
      continue;
    }
    eligiblePackages.push(pkg);
  }
  if (eligiblePackages.length === 0) {
    return [];
  }

  eligiblePackages.sort((a, b) => a.receivedAt - b.receivedAt || a.id.localeCompare(b.id));

  const placementByBotId = buildPlacementMap(placements);
  const occupiedBotKeys = new Set<string>();
  for (const tile of placementByBotId.values()) {
    occupiedBotKeys.add(tileKey(tile));
  }

  const counterUseCounts = new Int32Array(counterTiles.length);
  const usedDeliveredKeys = new Set<string>();
  const views: ParcelView[] = [];

  for (const pkg of eligiblePackages) {
    const ageMs = now - pkg.receivedAt;
    const alpha = computeParcelAlpha(ageMs);
    const recipient = botById.get(pkg.toBotId);
    const recipientTile = placementByBotId.get(pkg.toBotId);
    const eligibleForPickup = canRecipientPickUp(recipient, recipientTile);
    const preferredCounterKey = eligibleForPickup
      ? tileKey({ x: recipientTile.x + 1, y: recipientTile.y })
      : null;

    if (ageMs < PARCEL_COUNTER_DURATION_MS || !eligibleForPickup) {
      const counterTile = claimCounterTile(
        pkg.id,
        counterTiles,
        counterIndexByKey,
        counterUseCounts,
        preferredCounterKey,
      );
      views.push({ id: pkg.id, phase: "counter", tile: counterTile, alpha });
      continue;
    }

    if (ageMs >= PARCEL_TRAVEL_END_MS) {
      const preferredIdx =
        counterIndexByKey.get(preferredCounterKey ?? "") ?? fnv1a32(pkg.id) % counterTiles.length;
      if (
        !isReachableFromAnyCounter(townMap, counterTiles, preferredIdx, recipientTile, routeCache)
      ) {
        const counterTile = claimCounterTile(
          pkg.id,
          counterTiles,
          counterIndexByKey,
          counterUseCounts,
          preferredCounterKey,
        );
        views.push({ id: pkg.id, phase: "counter", tile: counterTile, alpha });
        continue;
      }
      const deliveredTile = pickDeliveredTile(
        recipientTile,
        townMap,
        occupiedBotKeys,
        usedDeliveredKeys,
      );
      usedDeliveredKeys.add(tileKey(deliveredTile));
      views.push({ id: pkg.id, phase: "delivered", tile: deliveredTile, alpha });
      continue;
    }

    const counterTile = claimCounterTile(
      pkg.id,
      counterTiles,
      counterIndexByKey,
      counterUseCounts,
      preferredCounterKey,
    );
    const routeToRecipient = findRouteFromCounter(townMap, counterTile, recipientTile, routeCache);
    if (routeToRecipient === null) {
      views.push({ id: pkg.id, phase: "counter", tile: counterTile, alpha });
      continue;
    }

    const deliveredTile = pickDeliveredTile(
      recipientTile,
      townMap,
      occupiedBotKeys,
      usedDeliveredKeys,
    );
    const travelRoute =
      findRouteFromCounter(townMap, counterTile, deliveredTile, routeCache) ?? routeToRecipient;
    const progress = (ageMs - PARCEL_COUNTER_DURATION_MS) / PARCEL_TRAVEL_DURATION_MS;
    const tile = samplePolyline(travelRoute, progress);
    views.push({ id: pkg.id, phase: "travel", tile, alpha });
  }

  return views;
}

interface NextParcelUpdateInput {
  readonly packages: readonly WorldPackage[];
  readonly bots: readonly ParcelBot[];
  readonly placements: readonly ParcelPlacement[] | ReadonlyMap<string, TileCoord>;
  readonly townMap: TownMap;
  readonly views: readonly ParcelView[];
  readonly now: number;
}

/**
 * Returns the earliest timestamp `>= now` at which parcel views can next change for the
 * current snapshot and placements, or `null` when no future parcel updates are needed.
 */
export function nextParcelUpdateAt(input: NextParcelUpdateInput): number | null {
  const { packages, bots, placements, townMap, views, now } = input;
  if (!Number.isFinite(now) || packages.length === 0) {
    return null;
  }
  if (extractCounterTiles(townMap).length === 0) {
    return null;
  }

  for (const view of views) {
    if (view.phase === "travel" || view.alpha < 1) {
      return now;
    }
  }

  const botById = new Map<string, ParcelBot>();
  for (const bot of bots) {
    botById.set(bot.id, bot);
  }
  const placementByBotId = buildPlacementMap(placements);

  let earliest = Number.POSITIVE_INFINITY;
  for (const pkg of packages) {
    if (!isKnownPackage(pkg, botById)) {
      continue;
    }
    const ageMs = now - pkg.receivedAt;
    if (ageMs >= PARCEL_TTL_MS) {
      continue;
    }
    if (ageMs < 0) {
      earliest = Math.min(earliest, pkg.receivedAt);
      continue;
    }

    const fadeStartAt = pkg.receivedAt + (PARCEL_TTL_MS - PARCEL_FADE_DURATION_MS);
    if (now >= fadeStartAt) {
      return now;
    }
    earliest = Math.min(earliest, fadeStartAt);

    if (ageMs < PARCEL_COUNTER_DURATION_MS) {
      const recipient = botById.get(pkg.toBotId);
      const recipientTile = placementByBotId.get(pkg.toBotId);
      if (canRecipientPickUp(recipient, recipientTile)) {
        earliest = Math.min(earliest, pkg.receivedAt + PARCEL_COUNTER_DURATION_MS);
      }
    }
  }

  return Number.isFinite(earliest) ? earliest : null;
}

/**
 * Counts external parcels currently waiting on the counter or moving to their recipient
 * (`counter` or `travel`, excluding `delivered`), driving the Post Office package pile level.
 */
export function packagesInFlight(views: readonly ParcelView[]): number {
  let count = 0;
  for (const view of views) {
    if (view.alpha > 0 && (view.phase === "counter" || view.phase === "travel")) {
      count += 1;
    }
  }
  return count;
}
