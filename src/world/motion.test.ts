import { describe, expect, it } from "vitest";
import type { TileCoord } from "./grid.ts";
import {
  computeWalkPose,
  createStationaryTween,
  isTweenMoving,
  retargetTileTween,
  stepTileTween,
  type TileTween,
} from "./motion.ts";

const MAX_WALK_MS = 4_000;

function startWalk(from: TileCoord, to: TileCoord): TileTween {
  return retargetTileTween(createStationaryTween(from), to);
}

describe("motion tween helpers", () => {
  it("moves along a straight line in tile space and arrives exactly on the target tile", () => {
    const from: TileCoord = { x: 1, y: 2 };
    const to: TileCoord = { x: 5, y: 5 };
    const initial = startWalk(from, to);

    // Distance = 5 tiles -> 1250 ms at 4 tiles/sec.
    expect(initial.durationMs).toBe(1250);
    expect(initial.current).toEqual(from);
    expect(isTweenMoving(initial)).toBe(true);

    // Halfway in time -> exact midpoint along the straight line.
    const half = stepTileTween(initial, initial.durationMs / 2);
    expect(half.current.x).toBeCloseTo(3, 10);
    expect(half.current.y).toBeCloseTo(3.5, 10);
    expect(isTweenMoving(half)).toBe(true);

    // Every intermediate sample stays collinear with the segment from -> to and advances monotonically.
    let current = initial;
    let prevDistToTarget = Math.hypot(to.x - from.x, to.y - from.y);
    const dxTotal = to.x - from.x;
    const dyTotal = to.y - from.y;
    for (let i = 0; i < 20; i += 1) {
      current = stepTileTween(current, 50);
      const cross =
        (current.current.x - from.x) * dyTotal - (current.current.y - from.y) * dxTotal;
      expect(Math.abs(cross)).toBeLessThan(1e-9);
      const distToTarget = Math.hypot(to.x - current.current.x, to.y - current.current.y);
      expect(distToTarget).toBeLessThan(prevDistToTarget);
      prevDistToTarget = distToTarget;
    }

    // Advancing past remaining duration lands strictly on the target tile.
    const arrived = stepTileTween(current, 500);
    expect(arrived.current).toEqual(to);
    expect(arrived.elapsedMs).toBe(initial.durationMs);
    expect(isTweenMoving(arrived)).toBe(false);

    // Subsequent steps are a no-op returning the settled tween.
    expect(stepTileTween(arrived, 100)).toBe(arrived);
  });

  it("caps walk duration at 4 s and arrives exactly on target for any distance on the map", () => {
    const cases: readonly (readonly [TileCoord, TileCoord])[] = [
      [{ x: 0, y: 0 }, { x: 0, y: 0 }],
      [{ x: 2, y: 2 }, { x: 3, y: 2 }],
      [{ x: 1, y: 1 }, { x: 12, y: 12 }],
      [{ x: 0, y: 0 }, { x: 13, y: 13 }],
      [{ x: 0, y: 0 }, { x: 250, y: 400 }],
    ];

    for (const [from, to] of cases) {
      let tween = startWalk(from, to);
      expect(tween.durationMs).toBeLessThanOrEqual(MAX_WALK_MS);

      // Step in realistic 16 ms frames up to exactly 4 000 ms.
      let totalMs = 0;
      while (totalMs < MAX_WALK_MS) {
        tween = stepTileTween(tween, 16);
        totalMs += 16;
      }

      expect(tween.current).toEqual(to);
      expect(isTweenMoving(tween)).toBe(false);
    }
  });

  it("handles zero/negative/non-finite deltas and stationary tweens without moving", () => {
    const resting = createStationaryTween({ x: 4, y: 7 });
    expect(isTweenMoving(resting)).toBe(false);
    expect(stepTileTween(resting, 100)).toBe(resting);

    const walking = startWalk({ x: 1, y: 1 }, { x: 5, y: 1 });
    expect(stepTileTween(walking, 0)).toBe(walking);
    expect(stepTileTween(walking, -50)).toBe(walking);
    expect(stepTileTween(walking, Number.NaN)).toBe(walking);
    expect(stepTileTween(walking, Number.POSITIVE_INFINITY)).toBe(walking);
  });

  it("retargets mid-walk from the current fractional position without snapping, and ignores unchanged targets", () => {
    const start = startWalk({ x: 1, y: 1 }, { x: 9, y: 1 });
    const mid = stepTileTween(start, 1000);
    expect(mid.current.x).toBeCloseTo(5, 10);
    expect(mid.current.y).toBeCloseTo(1, 10);

    // Same target keeps the active tween intact (no reset).
    expect(retargetTileTween(mid, { x: 9, y: 1 })).toBe(mid);

    // New target starts from mid.current with no snap back to start or ahead to target.
    const retargeted = retargetTileTween(mid, { x: 5, y: 9 });
    expect(retargeted.from).toEqual(mid.current);
    expect(retargeted.current).toEqual(mid.current);
    expect(retargeted.to).toEqual({ x: 5, y: 9 });
    expect(retargeted.elapsedMs).toBe(0);
    expect(retargeted.durationMs).toBeLessThanOrEqual(MAX_WALK_MS);
    expect(isTweenMoving(retargeted)).toBe(true);

    const arrived = stepTileTween(retargeted, retargeted.durationMs);
    expect(arrived.current).toEqual({ x: 5, y: 9 });
    expect(isTweenMoving(arrived)).toBe(false);
  });

  it("follows multi-waypoint routes at 4 tiles/s without cutting corners or reallocating waypoints per frame", () => {
    const waypoints: readonly TileCoord[] = [
      { x: 2, y: 2 },
      { x: 2, y: 8 },
      { x: 10, y: 8 },
    ];
    // Total length = 6 + 8 = 14 tiles -> 3 500 ms at 4 tiles/s.
    const tween = retargetTileTween(createStationaryTween({ x: 2, y: 2 }), { x: 10, y: 8 }, waypoints);
    expect(tween.durationMs).toBe(3_500);
    expect(tween.waypoints).toBe(waypoints);

    let current = tween;
    const seenOnLeg1: TileCoord[] = [];
    const seenOnLeg2: TileCoord[] = [];
    for (let elapsed = 0; elapsed < tween.durationMs; elapsed += 50) {
      current = stepTileTween(current, 50);
      // Same array references reused on every frame (zero route/waypoint allocations).
      expect(current.waypoints).toBe(tween.waypoints);
      expect(current.cumulativeDistances).toBe(tween.cumulativeDistances);

      const onLeg1 =
        Math.abs(current.current.x - 2) < 1e-9 &&
        current.current.y >= 2 - 1e-9 &&
        current.current.y <= 8 + 1e-9;
      const onLeg2 =
        Math.abs(current.current.y - 8) < 1e-9 &&
        current.current.x >= 2 - 1e-9 &&
        current.current.x <= 10 + 1e-9;
      expect(onLeg1 || onLeg2).toBe(true);
      if (onLeg1 && current.current.y < 8 - 1e-6) {
        seenOnLeg1.push(current.current);
      }
      if (onLeg2 && current.current.x > 2 + 1e-6) {
        seenOnLeg2.push(current.current);
      }
    }

    expect(seenOnLeg1.length).toBeGreaterThan(0);
    expect(seenOnLeg2.length).toBeGreaterThan(0);
    expect(current.current).toEqual({ x: 10, y: 8 });
    expect(isTweenMoving(current)).toBe(false);
  });

  it("caps long waypoint routes at 8 s, holds position when route is null, and walks once a route is later found", () => {
    const longRoute: readonly TileCoord[] = [
      { x: 0, y: 0 },
      { x: 28, y: 0 },
      { x: 28, y: 25 },
      { x: 0, y: 25 },
    ];
    // Total length = 28 + 25 + 28 = 81 tiles (> 32 tiles) -> capped at 8 000 ms.
    let tween = retargetTileTween(createStationaryTween({ x: 0, y: 0 }), { x: 0, y: 25 }, longRoute);
    expect(tween.durationMs).toBe(8_000);

    for (let t = 0; t < 8_000; t += 100) {
      tween = stepTileTween(tween, 100);
    }
    expect(tween.current).toEqual({ x: 0, y: 25 });
    expect(isTweenMoving(tween)).toBe(false);

    // Null route holds position at the current tile instead of starting a straight-line walk.
    const held = retargetTileTween(createStationaryTween({ x: 1, y: 2 }), { x: 20, y: 20 }, null);
    expect(isTweenMoving(held)).toBe(false);
    expect(held.durationMs).toBe(0);
    expect(held.current).toEqual({ x: 1, y: 2 });
    expect(held.to).toEqual({ x: 1, y: 2 });
    expect(stepTileTween(held, 2_000).current).toEqual({ x: 1, y: 2 });

    // Mid-walk retarget with null route also stops in place at the current fractional position.
    const midWalk = stepTileTween(
      retargetTileTween(createStationaryTween({ x: 1, y: 2 }), { x: 5, y: 2 }, [
        { x: 1, y: 2 },
        { x: 5, y: 2 },
      ]),
      500,
    );
    const midHeld = retargetTileTween(midWalk, { x: 20, y: 20 }, null);
    expect(isTweenMoving(midHeld)).toBe(false);
    expect(midHeld.current).toEqual(midWalk.current);
    expect(midHeld.to).toEqual(midWalk.current);

    // If already standing on the target, retargeting snaps cleanly to the stationary target.
    const alreadyOnTarget = retargetTileTween(midWalk, midWalk.current, null);
    expect(isTweenMoving(alreadyOnTarget)).toBe(false);
    expect(alreadyOnTarget.current).toEqual(midWalk.current);
    expect(alreadyOnTarget.to).toEqual(midWalk.current);

    // Once a later retarget supplies a walkable route, the avatar walks it normally.
    const recoveredRoute: readonly TileCoord[] = [
      { x: 1, y: 2 },
      { x: 1, y: 6 },
      { x: 4, y: 6 },
    ];
    const recovered = retargetTileTween(held, { x: 4, y: 6 }, recoveredRoute);
    expect(isTweenMoving(recovered)).toBe(true);
    expect(recovered.waypoints).toBe(recoveredRoute);
    const arrived = stepTileTween(recovered, recovered.durationMs);
    expect(arrived.current).toEqual({ x: 4, y: 6 });
    expect(isTweenMoving(arrived)).toBe(false);
  });

  it("computes procedural walk bob and horizontal mirror for screen-left (-x+y) legs, resetting on arrival", () => {
    const stationary = createStationaryTween({ x: 5, y: 5 });
    expect(computeWalkPose(stationary, 1)).toEqual({ bobOffsetY: 0, mirrorX: false });

    // Leg 1: +y (screen left: dx=0, dy=+6 -> dx-dy < 0 -> mirrorX = true).
    // Leg 2: +x (screen right: dx=+6, dy=0 -> dx-dy > 0 -> mirrorX = false).
    // Leg 3: -x (screen left: dx=-6, dy=0 -> dx-dy < 0 -> mirrorX = true).
    // Leg 4: -y (screen right: dx=0, dy=-6 -> dx-dy > 0 -> mirrorX = false).
    const loopWaypoints: readonly TileCoord[] = [
      { x: 2, y: 2 },
      { x: 2, y: 8 },
      { x: 8, y: 8 },
      { x: 2, y: 8 },
      { x: 2, y: 2 },
    ];
    let tween = retargetTileTween(
      createStationaryTween({ x: 2, y: 2 }),
      { x: 2, y: 2.001 },
      [...loopWaypoints.slice(0, -1), { x: 2, y: 2.001 }],
    );

    let maxAbsBobUnit = 0;
    let sawMirroredOnPlusY = false;
    let sawNormalOnPlusX = false;
    let sawMirroredOnMinusX = false;
    let sawNormalOnMinusY = false;

    for (let t = 0; t < tween.durationMs; t += 25) {
      tween = stepTileTween(tween, 25);
      if (!isTweenMoving(tween)) {
        break;
      }
      const poseUnit = computeWalkPose(tween, 1);
      const poseHalf = computeWalkPose(tween, 0.5);
      expect(poseUnit.bobOffsetY).toBeLessThanOrEqual(0);
      expect(poseHalf.bobOffsetY).toBeCloseTo(poseUnit.bobOffsetY * 0.5, 6);
      maxAbsBobUnit = Math.max(maxAbsBobUnit, Math.abs(poseUnit.bobOffsetY));

      if (tween.direction.y > 0) {
        expect(poseUnit.mirrorX).toBe(true);
        sawMirroredOnPlusY = true;
      } else if (tween.direction.x > 0) {
        expect(poseUnit.mirrorX).toBe(false);
        sawNormalOnPlusX = true;
      } else if (tween.direction.x < 0) {
        expect(poseUnit.mirrorX).toBe(true);
        sawMirroredOnMinusX = true;
      } else if (tween.direction.y < 0) {
        expect(poseUnit.mirrorX).toBe(false);
        sawNormalOnMinusY = true;
      }
    }

    expect(maxAbsBobUnit).toBeGreaterThanOrEqual(2);
    expect(maxAbsBobUnit).toBeLessThanOrEqual(5);
    expect(sawMirroredOnPlusY).toBe(true);
    expect(sawNormalOnPlusX).toBe(true);
    expect(sawMirroredOnMinusX).toBe(true);
    expect(sawNormalOnMinusY).toBe(true);

    // Arrival returns to normal SE facing with zero bob.
    const arrived = stepTileTween(tween, 1_000);
    expect(isTweenMoving(arrived)).toBe(false);
    expect(computeWalkPose(arrived, 1)).toEqual({ bobOffsetY: 0, mirrorX: false });
  });
});
