import type { TileCoord } from "./grid.ts";

/** Hard ceiling for an unrouted straight-line walk when no nav route is supplied (4 seconds). */
const MAX_STRAIGHT_WALK_DURATION_MS = 4_000;

/** Hard ceiling for any routed multi-waypoint walk across the town map (8 seconds). */
const MAX_ROUTE_WALK_DURATION_MS = 8_000;

/** Nominal walk speed in tile-space units per second. */
const WALK_SPEED_TILES_PER_SECOND = 4;

/** Tile-space distance below which a marker is considered already at its target. */
const ARRIVAL_EPSILON = 1e-6;

/** Upward walk bob amplitude in pixels at unit world scale (64 px tile width). */
const WALK_BOB_AMPLITUDE_AT_UNIT_SCALE = 3;

/** Step bounce cadence in half-sine bounces per second while walking. */
const WALK_BOB_STEPS_PER_SECOND = 5;

const ZERO_DIRECTION: TileCoord = { x: 0, y: 0 };

/** Immutable state for a tile-space straight-line or multi-waypoint walk tween. */
export interface TileTween {
  readonly from: TileCoord;
  readonly to: TileCoord;
  readonly current: TileCoord;
  readonly elapsedMs: number;
  readonly durationMs: number;
  readonly waypoints: readonly TileCoord[];
  readonly cumulativeDistances: readonly number[];
  readonly totalDistance: number;
  readonly direction: TileCoord;
}

/** Procedural walk animation state derived from the active tween and world scale. */
interface WalkPose {
  /** Negative (upward) pixel offset in marker-local space while walking, `0` when settled. */
  readonly bobOffsetY: number;
  /** True when the active leg heads screen-left (`dx - dy < 0`), mirroring the SE sprite. */
  readonly mirrorX: boolean;
}

function normalizeWaypoints(
  from: TileCoord,
  to: TileCoord,
  routeWaypoints: readonly TileCoord[],
): readonly TileCoord[] {
  const first = routeWaypoints[0];
  const last = routeWaypoints[routeWaypoints.length - 1];
  const needsStart =
    first === undefined || Math.hypot(first.x - from.x, first.y - from.y) > ARRIVAL_EPSILON;
  const needsEnd =
    last === undefined || Math.hypot(last.x - to.x, last.y - to.y) > ARRIVAL_EPSILON;

  if (!needsStart && !needsEnd) {
    return routeWaypoints;
  }

  const normalized: TileCoord[] = [];
  if (needsStart) {
    normalized.push(from);
  }
  for (const point of routeWaypoints) {
    normalized.push(point);
  }
  if (needsEnd) {
    normalized.push(to);
  }
  return normalized;
}

function buildWaypointTween(
  from: TileCoord,
  to: TileCoord,
  waypoints: readonly TileCoord[],
  maxDurationMs: number,
): TileTween {
  const cumulativeDistances: number[] = [0];
  let totalDistance = 0;
  let initialDirection: TileCoord = ZERO_DIRECTION;

  for (let i = 1; i < waypoints.length; i += 1) {
    const prev = waypoints[i - 1];
    const curr = waypoints[i];
    if (prev === undefined || curr === undefined) {
      cumulativeDistances.push(totalDistance);
      continue;
    }
    const dx = curr.x - prev.x;
    const dy = curr.y - prev.y;
    const segLen = Math.hypot(dx, dy);
    if (Number.isFinite(segLen) && segLen > ARRIVAL_EPSILON) {
      totalDistance += segLen;
      if (initialDirection === ZERO_DIRECTION) {
        initialDirection = { x: dx, y: dy };
      }
    }
    cumulativeDistances.push(totalDistance);
  }

  if (!Number.isFinite(totalDistance) || totalDistance <= ARRIVAL_EPSILON) {
    return createStationaryTween(to);
  }

  const durationMs = Math.min(maxDurationMs, (totalDistance / WALK_SPEED_TILES_PER_SECOND) * 1000);
  if (durationMs <= 0) {
    return createStationaryTween(to);
  }

  return {
    from,
    to,
    current: from,
    elapsedMs: 0,
    durationMs,
    waypoints,
    cumulativeDistances,
    totalDistance,
    direction: initialDirection,
  };
}

/** Creates a settled tween already resting at `tile`. */
export function createStationaryTween(tile: TileCoord): TileTween {
  return {
    from: tile,
    to: tile,
    current: tile,
    elapsedMs: 0,
    durationMs: 0,
    waypoints: [tile],
    cumulativeDistances: [0],
    totalDistance: 0,
    direction: ZERO_DIRECTION,
  };
}

/** Returns true while the tween has not yet reached its target tile. */
export function isTweenMoving(tween: TileTween): boolean {
  return tween.durationMs > 0 && tween.elapsedMs < tween.durationMs;
}

/**
 * Retargets an existing tween to `target`. Keeps the tween untouched when the
 * target has not changed; otherwise starts a fresh walk from `tween.current`.
 * When `routeWaypoints` is provided, follows those waypoints (capped at 8 s);
 * when `routeWaypoints` is `null` (no walkable route), holds position as a
 * stationary tween at `tween.current` (or snaps if already standing on `target`)
 * so avatars never walk through walls or furniture. When `routeWaypoints` is
 * omitted (`undefined`), performs an unrouted straight-line tween (capped at 4 s).
 */
export function retargetTileTween(
  tween: TileTween,
  target: TileCoord,
  routeWaypoints?: readonly TileCoord[] | null,
): TileTween {
  const remainingTargetDist = Math.hypot(target.x - tween.to.x, target.y - tween.to.y);
  if (Number.isFinite(remainingTargetDist) && remainingTargetDist <= ARRIVAL_EPSILON) {
    return tween;
  }
  if (routeWaypoints === undefined) {
    return buildWaypointTween(
      tween.current,
      target,
      [tween.current, target],
      MAX_STRAIGHT_WALK_DURATION_MS,
    );
  }
  const currentToTargetDist = Math.hypot(target.x - tween.current.x, target.y - tween.current.y);
  if (Number.isFinite(currentToTargetDist) && currentToTargetDist <= ARRIVAL_EPSILON) {
    return createStationaryTween(target);
  }
  if (routeWaypoints === null || routeWaypoints.length < 2) {
    return createStationaryTween(tween.current);
  }
  const waypoints = normalizeWaypoints(tween.current, target, routeWaypoints);
  return buildWaypointTween(tween.current, target, waypoints, MAX_ROUTE_WALK_DURATION_MS);
}

function sampleWaypointPath(
  waypoints: readonly TileCoord[],
  cumulativeDistances: readonly number[],
  distanceAlongPath: number,
  fallbackEnd: TileCoord,
): { readonly current: TileCoord; readonly direction: TileCoord } {
  const lastIndex = waypoints.length - 1;
  for (let i = 0; i < lastIndex; i += 1) {
    const startDist = cumulativeDistances[i] ?? 0;
    const endDist = cumulativeDistances[i + 1] ?? startDist;
    const segLen = endDist - startDist;
    if (segLen <= ARRIVAL_EPSILON) {
      continue;
    }
    if (distanceAlongPath <= endDist || i === lastIndex - 1) {
      const a = waypoints[i];
      const b = waypoints[i + 1];
      if (a === undefined || b === undefined) {
        break;
      }
      const localT = Math.max(0, Math.min(1, (distanceAlongPath - startDist) / segLen));
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      return {
        current: {
          x: a.x + dx * localT,
          y: a.y + dy * localT,
        },
        direction: { x: dx, y: dy },
      };
    }
  }
  return { current: fallbackEnd, direction: ZERO_DIRECTION };
}

/** Advances a tile-space tween by `deltaMs`, arriving exactly on `tween.to`. */
export function stepTileTween(tween: TileTween, deltaMs: number): TileTween {
  if (!isTweenMoving(tween) || !Number.isFinite(deltaMs) || deltaMs <= 0) {
    return tween;
  }

  const nextElapsed = Math.min(tween.durationMs, tween.elapsedMs + deltaMs);
  if (nextElapsed >= tween.durationMs) {
    return {
      from: tween.from,
      to: tween.to,
      current: tween.to,
      elapsedMs: tween.durationMs,
      durationMs: tween.durationMs,
      waypoints: tween.waypoints,
      cumulativeDistances: tween.cumulativeDistances,
      totalDistance: tween.totalDistance,
      direction: ZERO_DIRECTION,
    };
  }

  const progress = nextElapsed / tween.durationMs;
  const eased = progress * progress * (3 - 2 * progress);
  const sampled = sampleWaypointPath(
    tween.waypoints,
    tween.cumulativeDistances,
    tween.totalDistance * eased,
    tween.to,
  );

  return {
    from: tween.from,
    to: tween.to,
    current: sampled.current,
    elapsedMs: nextElapsed,
    durationMs: tween.durationMs,
    waypoints: tween.waypoints,
    cumulativeDistances: tween.cumulativeDistances,
    totalDistance: tween.totalDistance,
    direction: sampled.direction,
  };
}

/**
 * Computes the procedural walk bob offset and horizontal sprite mirror flag for
 * the current tween state. Returns `{ bobOffsetY: 0, mirrorX: false }` when stationary.
 */
export function computeWalkPose(tween: TileTween, worldScale: number): WalkPose {
  if (!isTweenMoving(tween) || !Number.isFinite(worldScale) || worldScale <= 0) {
    return { bobOffsetY: 0, mirrorX: false };
  }

  // Screen X grows with (x - y), so heading -x+y (screen left) has dx - dy < 0.
  const screenDx = tween.direction.x - tween.direction.y;
  const mirrorX = screenDx < -ARRIVAL_EPSILON;
  const phase = (tween.elapsedMs / 1000) * WALK_BOB_STEPS_PER_SECOND * Math.PI;
  const rawBob = -Math.abs(Math.sin(phase)) * WALK_BOB_AMPLITUDE_AT_UNIT_SCALE * worldScale;
  const bobOffsetY = Math.abs(rawBob) < ARRIVAL_EPSILON ? 0 : rawBob;
  return { bobOffsetY, mirrorX };
}
