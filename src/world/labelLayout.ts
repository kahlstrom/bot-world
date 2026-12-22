import {
  AVATAR_SPRITE_HEIGHT_SCALE,
  AVATAR_SPRITE_RACE_TARGET_HEIGHT,
} from "./avatarArtSpec.ts";
import {
  avatarFootY,
  avatarShadowRy,
  computeAvatarBadgeGeometry,
  type AvatarVisualMetrics,
} from "./avatarDraw.ts";
import type { ViewportSize } from "./camera.ts";
import {
  screenToTile,
  tileDiamondPoints,
  tileKey,
  tileToScreen,
  worldScaleForProjection,
  type GridProjection,
  type ScreenPoint,
  type TileCoord,
} from "./grid.ts";
import type { WorldLayout, ZoneKind, ZoneRegion } from "./placement.ts";
import type { CompiledRegionDef, RoomTypeId, TileRect } from "./rooms.ts";
import {
  CUTAWAY_WALL_HEIGHT,
  isTileInRect,
  rectTiles,
  townMapRegions,
  type TownMap,
} from "./townMap.ts";

/** Axis-aligned screen-space rectangle for a rendered label. */
export interface LabelRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Owner indicator rendered beneath a home's sign heading. */
export interface HomeOwnerLabel {
  readonly text: string;
  readonly assigned: boolean;
}

/** Positioned zone heading label on the map. */
export interface ZoneLabelModel {
  readonly id: string;
  readonly text: string;
  readonly subtitle?: string;
  readonly subtitleAssigned?: boolean;
  readonly rect: LabelRect;
}

/** Minimal marker input needed to lay out non-overlapping labels. */
interface MarkerLabelInput {
  readonly id: string;
  readonly name: string;
  readonly providerTag?: string | null;
  readonly peersText: string | null;
  readonly screen: ScreenPoint;
  readonly metrics?: AvatarVisualMetrics;
  readonly badgeGlyph?: string | null;
}

/** Final screen-space box and optional leader line for one bot marker label. */
interface PlacedMarkerLabel {
  readonly id: string;
  readonly rect: LabelRect;
  readonly leaderFrom: ScreenPoint | null;
  readonly leaderTo: ScreenPoint | null;
}

const LABEL_GAP = 6;
const VIEWPORT_LABEL_PAD = 4;
const DEFAULT_LABEL_OFFSET = 5;
const LEADER_THRESHOLD_EXTRA = 3;
const SPRITE_BODY_PAD = 2;
const BADGE_CLEARANCE_PAD = 3;
const MAX_LABEL_HORIZONTAL_OFFSET_RATIO = 0.6;
const HEAD_OWNERSHIP_EPSILON = 0.001;
const HEAD_VIOLATION_PENALTY = 4_000;
const HORIZONTAL_BOUND_PENALTY = 2_000;
const HOME_CROWD_RADIUS_X = 150;
const HOME_CROWD_RADIUS_Y = 90;
const HOME_ROW_NEIGHBOR_X = 110;
const HOME_ROW_NEIGHBOR_Y = 8;
const MAX_SEARCH_RINGS = 16;
const SAME_ZONE_SEARCH_MAX_RING = 3;
const WIDE_FALLBACK_START_RING = 4;
const RING_DIRECTIONS = 12;
const DOT_OVERLAP_PENALTY = 10_000;
const WRONG_ZONE_PENALTY = 500;
const WRONG_ZONE_SAMPLE_STEP = 25;
const BASE_MARKER_RADIUS = 16;

/** Typography and spacing metrics for the compact multi-provider pill tag beside bot names. */
export const PROVIDER_TAG_FONT_SIZE = 9.5;
export const PROVIDER_TAG_GAP_X = 5;
const PROVIDER_TAG_PAD_X = 4;
export const PROVIDER_TAG_HEIGHT = 14;

const NARROW_CHARS = new Set("ilI1.,:;|tfrj!'");
const EXTRA_WIDE_CHARS = new Set("WMmw@%&");

/** Marker scale radius in screen pixels, scaling linearly with `projection.tileWidth / 64`. */
export function markerRadius(projection: GridProjection): number {
  return BASE_MARKER_RADIUS * worldScaleForProjection(projection);
}

/** Returns true if rectangles `a` and `b` overlap (optionally requiring `gap` px clearance). */
export function rectsIntersect(a: LabelRect, b: LabelRect, gap = 0): boolean {
  return (
    a.x < b.x + b.width + gap &&
    a.x + a.width + gap > b.x &&
    a.y < b.y + b.height + gap &&
    a.y + a.height + gap > b.y
  );
}

/** Estimates single-line text width in pixels without requiring a browser canvas. */
export function estimateTextWidth(text: string, fontSize: number, letterSpacing = 0): number {
  let width = 0;
  for (const ch of text) {
    if (ch === " ") {
      width += fontSize * 0.35;
    } else if (NARROW_CHARS.has(ch)) {
      width += fontSize * 0.48;
    } else if (EXTRA_WIDE_CHARS.has(ch)) {
      width += fontSize * 0.9;
    } else if (ch >= "A" && ch <= "Z") {
      width += fontSize * 0.76;
    } else {
      width += fontSize * 0.64;
    }
  }
  const spacing = Math.max(0, text.length - 1) * letterSpacing;
  return Math.ceil(width + spacing);
}

function measureZoneLabel(
  text: string,
  subtitle?: string,
): { readonly width: number; readonly height: number } {
  const titleWidth = estimateTextWidth(text, 10, 0.4) + 12;
  if (subtitle === undefined) {
    return {
      width: Math.max(28, titleWidth),
      height: 18,
    };
  }
  const subtitleWidth = estimateTextWidth(subtitle, 9, 0.2) + 12;
  return {
    width: Math.max(28, titleWidth, subtitleWidth),
    height: 30,
  };
}

/** Measures the pixel width of a compact provider tag pill. */
export function measureProviderTagPillWidth(tag: string): number {
  return estimateTextWidth(tag, PROVIDER_TAG_FONT_SIZE) + PROVIDER_TAG_PAD_X * 2;
}

function measureMarkerLabel(
  name: string,
  peersText: string | null,
  providerTag?: string | null,
): { readonly width: number; readonly height: number } {
  const baseNameWidth = estimateTextWidth(name, 12);
  const tagExtraWidth =
    providerTag !== undefined && providerTag !== null && providerTag.length > 0
      ? PROVIDER_TAG_GAP_X + measureProviderTagPillWidth(providerTag)
      : 0;
  const nameWidth = baseNameWidth + tagExtraWidth + 14;
  if (peersText === null) {
    return {
      width: Math.max(24, nameWidth),
      height: 19,
    };
  }
  const peersWidth = estimateTextWidth(peersText, 10) + 12;
  return {
    width: Math.max(24, nameWidth, peersWidth),
    height: 35,
  };
}

function regionAnchorTile(tiles: readonly [TileCoord, ...TileCoord[]]): TileCoord {
  let best = tiles[0];
  for (const tile of tiles) {
    const tileSum = tile.x + tile.y;
    const bestSum = best.x + best.y;
    if (tileSum < bestSum || (tileSum === bestSum && tile.x < best.x)) {
      best = tile;
    }
  }
  return best;
}

function collidesAny(candidate: LabelRect, occupied: readonly LabelRect[], gap: number): boolean {
  for (const rect of occupied) {
    if (rectsIntersect(candidate, rect, gap)) {
      return true;
    }
  }
  return false;
}

function countCollisions(candidate: LabelRect, rects: readonly LabelRect[]): number {
  let count = 0;
  for (const rect of rects) {
    if (rectsIntersect(candidate, rect, 0)) {
      count += 1;
    }
  }
  return count;
}

function rectFromCenter(
  cx: number,
  cy: number,
  size: { readonly width: number; readonly height: number },
): LabelRect {
  return {
    x: cx - size.width / 2,
    y: cy - size.height / 2,
    width: size.width,
    height: size.height,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isScreenInViewport(point: ScreenPoint, viewport: ViewportSize): boolean {
  return (
    point.x >= 0 &&
    point.x <= viewport.width &&
    point.y >= 0 &&
    point.y <= viewport.height
  );
}

function isRectInsideViewport(
  rect: LabelRect,
  viewport: ViewportSize,
  pad: number,
): boolean {
  const minX = pad;
  const maxX = viewport.width - pad;
  const minY = pad;
  const maxY = viewport.height - pad;
  if (rect.width > maxX - minX || rect.height > maxY - minY) {
    return (
      rect.x >= 0 &&
      rect.x + rect.width <= viewport.width &&
      rect.y >= 0 &&
      rect.y + rect.height <= viewport.height
    );
  }
  return (
    rect.x >= minX &&
    rect.x + rect.width <= maxX &&
    rect.y >= minY &&
    rect.y + rect.height <= maxY
  );
}

function clampRectToViewport(
  rect: LabelRect,
  viewport: ViewportSize,
  pad: number,
): LabelRect {
  const maxX = Math.max(0, viewport.width - rect.width);
  const maxY = Math.max(0, viewport.height - rect.height);
  const minX = Math.min(pad, maxX);
  const minY = Math.min(pad, maxY);
  const upperX = Math.max(minX, viewport.width - pad - rect.width);
  const upperY = Math.max(minY, viewport.height - pad - rect.height);
  return {
    x: clamp(rect.x, minX, upperX),
    y: clamp(rect.y, minY, upperY),
    width: rect.width,
    height: rect.height,
  };
}

interface AvatarBoundsPad {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly ringClearance: number;
}

interface MarkerGeometry {
  readonly pad: AvatarBoundsPad;
  readonly bodyRect: LabelRect;
  readonly badgeRect: LabelRect | null;
  readonly head: ScreenPoint;
}

interface ZoneLookup {
  readonly idByTileKey: ReadonlyMap<string, string>;
  readonly kindByTileKey: ReadonlyMap<string, ZoneKind>;
}

function avatarBoundsPad(radius: number): AvatarBoundsPad {
  const x = Math.round(radius * 1.05) + 2;
  const top = Math.round(radius * 1.1) + 2;
  const bottom = Math.round(radius * 1.15) + 2;
  return {
    left: x,
    right: x,
    top,
    bottom,
    ringClearance: Math.max(x, top, bottom),
  };
}

function resolveMarkerGeometry(
  marker: MarkerLabelInput,
  radius: number,
  defaultPad: AvatarBoundsPad,
): MarkerGeometry {
  const metrics = marker.metrics;
  if (metrics === undefined) {
    return {
      pad: defaultPad,
      bodyRect: {
        x: marker.screen.x - defaultPad.left,
        y: marker.screen.y - defaultPad.top,
        width: defaultPad.left + defaultPad.right,
        height: defaultPad.top + defaultPad.bottom,
      },
      badgeRect: null,
      head: {
        x: marker.screen.x,
        y: marker.screen.y - defaultPad.top,
      },
    };
  }

  const halfX = Math.ceil(Math.max(defaultPad.left, metrics.halfWidth + SPRITE_BODY_PAD));
  const bodyTop = Math.ceil(Math.max(defaultPad.top, -metrics.topY + SPRITE_BODY_PAD));
  const bottom = Math.ceil(Math.max(defaultPad.bottom, metrics.bottomY + SPRITE_BODY_PAD));

  let top = bodyTop;
  let right = halfX;
  let badgeRect: LabelRect | null = null;

  if (marker.badgeGlyph !== undefined && marker.badgeGlyph !== null) {
    const badge = computeAvatarBadgeGeometry(metrics, radius);
    const extent = badge.radius + BADGE_CLEARANCE_PAD;
    badgeRect = {
      x: marker.screen.x + badge.x - extent,
      y: marker.screen.y + badge.y - extent,
      width: extent * 2,
      height: extent * 2,
    };
    const badgeTop = Math.ceil(-(badge.y - extent));
    const badgeRight = Math.ceil(badge.x + extent);
    top = Math.max(top, badgeTop);
    right = Math.max(right, badgeRight);
  }

  return {
    pad: {
      left: halfX,
      right,
      top,
      bottom,
      ringClearance: Math.max(halfX, right, top, bottom),
    },
    bodyRect: {
      x: marker.screen.x - halfX,
      y: marker.screen.y - bodyTop,
      width: halfX * 2,
      height: bodyTop + bottom,
    },
    badgeRect,
    head: {
      x: marker.screen.x,
      y: marker.screen.y + metrics.topY,
    },
  };
}

export function buildZoneLookup(layout: WorldLayout): ZoneLookup {
  const idByTileKey = new Map<string, string>();
  const kindByTileKey = new Map<string, ZoneKind>();
  for (const region of layout.zones) {
    for (const tile of region.tiles) {
      const key = tileKey(tile);
      idByTileKey.set(key, region.id);
      kindByTileKey.set(key, region.kind);
    }
  }
  return { idByTileKey, kindByTileKey };
}

function tileKeyAtScreen(point: ScreenPoint, projection: GridProjection): string {
  const tile = screenToTile(point, projection);
  return tileKey({ x: Math.round(tile.x), y: Math.round(tile.y) });
}

function zoneIdAtScreen(
  point: ScreenPoint,
  zoneByTileKey: ReadonlyMap<string, string>,
  projection: GridProjection,
): string | null {
  return zoneByTileKey.get(tileKeyAtScreen(point, projection)) ?? null;
}

function zoneKindAtScreen(
  point: ScreenPoint,
  kindByTileKey: ReadonlyMap<string, ZoneKind>,
  projection: GridProjection,
): ZoneKind | null {
  return kindByTileKey.get(tileKeyAtScreen(point, projection)) ?? null;
}

function countWrongZoneIntrusions(
  rect: LabelRect,
  markerZoneId: string | null,
  zoneByTileKey: ReadonlyMap<string, string> | null,
  projection: GridProjection,
): number {
  if (zoneByTileKey === null) {
    return 0;
  }
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  const samples: readonly ScreenPoint[] = [
    { x: cx, y: cy },
    { x: rect.x, y: rect.y },
    { x: right, y: rect.y },
    { x: rect.x, y: bottom },
    { x: right, y: bottom },
    { x: cx, y: rect.y },
    { x: cx, y: bottom },
    { x: rect.x + rect.width * 0.25, y: cy },
    { x: rect.x + rect.width * 0.75, y: cy },
  ];

  let intrusions = 0;
  for (const sample of samples) {
    const sampleZoneId = zoneIdAtScreen(sample, zoneByTileKey, projection);
    if (sampleZoneId !== null && sampleZoneId !== markerZoneId) {
      intrusions += 1;
    }
  }
  return intrusions;
}

function rectToRectDistance(a: LabelRect, b: LabelRect): number {
  const dx = Math.max(0, a.x - (b.x + b.width), b.x - (a.x + a.width));
  const dy = Math.max(0, a.y - (b.y + b.height), b.y - (a.y + a.height));
  return Math.hypot(dx, dy);
}

function directionalPlacementBias(
  screen: ScreenPoint,
  rect: LabelRect,
  preferBelow: boolean,
): number {
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const horizontalOffset = Math.abs(cx - screen.x);
  const isCentered = horizontalOffset <= 1;
  const isAbove = cy < screen.y - 1;
  const isBelow = cy > screen.y + 1;

  if (!isAbove && !isBelow) {
    return 28 + horizontalOffset * 0.6;
  }

  const isPreferredSide = preferBelow ? isBelow : isAbove;
  if (isCentered) {
    return isPreferredSide ? 0 : 6;
  }
  return (isPreferredSide ? 10 : 14) + horizontalOffset * 0.6;
}

/**
 * Returns how many pixels closer `rect`'s center is to another bot's sprite head
 * than to `ownerId`'s own sprite head (`0` when `ownerId` is strictly nearest).
 */
function headOwnershipViolation(
  rect: LabelRect,
  ownerId: string,
  ownerHead: ScreenPoint,
  heads: readonly { readonly id: string; readonly head: ScreenPoint }[],
): number {
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const ownDist = Math.hypot(cx - ownerHead.x, cy - ownerHead.y);
  let maxViolation = 0;

  for (const entry of heads) {
    if (entry.id === ownerId) {
      continue;
    }
    const otherDist = Math.hypot(cx - entry.head.x, cy - entry.head.y);
    if (otherDist <= ownDist + HEAD_OWNERSHIP_EPSILON) {
      const violation = Math.max(HEAD_OWNERSHIP_EPSILON, ownDist - otherDist);
      if (violation > maxViolation) {
        maxViolation = violation;
      }
    }
  }

  return maxViolation;
}

function directionalClearance(dx: number, dy: number, pad: AvatarBoundsPad): number {
  const dist = Math.hypot(dx, dy);
  if (dist <= 0.001) {
    return pad.ringClearance;
  }
  const absDx = Math.abs(dx);
  const absDy = Math.abs(dy);
  const hx = dx >= 0 ? pad.right : pad.left;
  const hy = dy >= 0 ? pad.bottom : pad.top;
  const tx = absDx > 0.001 ? hx / absDx : Number.POSITIVE_INFINITY;
  const ty = absDy > 0.001 ? hy / absDy : Number.POSITIVE_INFINITY;
  return Math.min(tx, ty) * dist;
}

function computeLeaderLine(
  screen: ScreenPoint,
  rect: LabelRect,
  pad: AvatarBoundsPad,
  forceLeader: boolean,
): { readonly leaderFrom: ScreenPoint | null; readonly leaderTo: ScreenPoint | null } {
  const nearestX = clamp(screen.x, rect.x, rect.x + rect.width);
  const nearestY = clamp(screen.y, rect.y, rect.y + rect.height);
  const dx = nearestX - screen.x;
  const dy = nearestY - screen.y;
  const dist = Math.hypot(dx, dy);

  const rayClearance = directionalClearance(dx, dy, pad);
  if (!forceLeader && dist <= rayClearance + DEFAULT_LABEL_OFFSET + LEADER_THRESHOLD_EXTRA) {
    return { leaderFrom: null, leaderTo: null };
  }

  if (dist <= 1) {
    return { leaderFrom: null, leaderTo: null };
  }

  const startOffset = Math.max(0, Math.min(rayClearance, dist - 4));

  const ux = dx / dist;
  const uy = dy / dist;
  return {
    leaderFrom: {
      x: screen.x + ux * startOffset,
      y: screen.y + uy * startOffset,
    },
    leaderTo: {
      x: nearestX,
      y: nearestY,
    },
  };
}

const SIGN_SEARCH_STEP = 6;
const SIGN_MAX_SEARCH_STEPS = 20;
const WORST_CASE_AVATAR_HALF_WIDTH = 22;
const WALL_CAP_THICKNESS_TILES = 0.16;
const MAX_RACE_TARGET_HEIGHT = Math.max(...Object.values(AVATAR_SPRITE_RACE_TARGET_HEIGHT));

interface SlotClearanceBoxes {
  readonly spriteRects: readonly LabelRect[];
  readonly labelRects: readonly LabelRect[];
  readonly corridorRects: readonly LabelRect[];
  readonly wallRects: readonly LabelRect[];
}

function buildCampusCorridorAndWallBoxes(
  townMap: TownMap,
  projection: GridProjection,
): { readonly corridorRects: readonly LabelRect[]; readonly wallRects: readonly LabelRect[] } {
  const corridorRects: LabelRect[] = [];
  for (const tile of rectTiles(townMap.campus.corridorRect)) {
    const pts = tileDiamondPoints(tile, projection);
    const minX = Math.min(pts[0].x, pts[1].x, pts[2].x, pts[3].x);
    const maxX = Math.max(pts[0].x, pts[1].x, pts[2].x, pts[3].x);
    const minY = Math.min(pts[0].y, pts[1].y, pts[2].y, pts[3].y);
    const maxY = Math.max(pts[0].y, pts[1].y, pts[2].y, pts[3].y);
    corridorRects.push({ x: minX, y: minY, width: maxX - minX, height: maxY - minY });
  }

  const wallRects: LabelRect[] = [];
  const halfW = projection.tileWidth / 2;
  const halfH = projection.tileHeight / 2;
  const wallHeight = CUTAWAY_WALL_HEIGHT * worldScaleForProjection(projection);
  const capOutX = halfW * WALL_CAP_THICKNESS_TILES;
  const capOutY = halfH * WALL_CAP_THICKNESS_TILES;

  const pushWallBox = (
    tile: TileCoord,
    edge: "north" | "west",
    isCorner: boolean,
  ): void => {
    const pos = tileToScreen(tile, projection);
    const cornerCapExtraY = isCorner ? capOutY * 2 : capOutY;
    const pad = 2;
    const minX =
      (edge === "north" ? pos.x - (isCorner ? capOutX : 0) : pos.x - halfW - capOutX) - pad;
    const maxX =
      (edge === "north" ? pos.x + halfW + capOutX : pos.x + (isCorner ? capOutX : 0)) + pad;
    const minY = pos.y - halfH - wallHeight - cornerCapExtraY - pad;
    const maxY = pos.y + pad;
    wallRects.push({ x: minX, y: minY, width: maxX - minX, height: maxY - minY });
  };

  if (townMap.wallSegments !== undefined) {
    const tallNorthKeys = new Set<string>();
    const tallWestKeys = new Set<string>();
    for (const segment of townMap.wallSegments) {
      if (segment.kind !== "shell") {
        continue;
      }
      if (segment.edge === "north") {
        tallNorthKeys.add(tileKey(segment.tile));
      } else if (segment.edge === "west") {
        tallWestKeys.add(tileKey(segment.tile));
      }
    }
    for (const segment of townMap.wallSegments) {
      if (segment.kind !== "shell" || (segment.edge !== "north" && segment.edge !== "west")) {
        continue;
      }
      const key = tileKey(segment.tile);
      pushWallBox(segment.tile, segment.edge, tallNorthKeys.has(key) && tallWestKeys.has(key));
    }
  } else {
    for (const building of townMap.buildings) {
      const { rect } = building;
      const hasBothWalls =
        building.wallEdges.includes("north") && building.wallEdges.includes("west");
      for (const edge of building.wallEdges) {
        const span = edge === "north" ? rect.width : rect.height;
        for (let i = 0; i < span; i += 1) {
          const tile: TileCoord =
            edge === "north" ? { x: rect.x + i, y: rect.y } : { x: rect.x, y: rect.y + i };
          pushWallBox(tile, edge, i === 0 && hasBothWalls);
        }
      }
    }
  }

  return { corridorRects, wallRects };
}

function buildSlotClearanceBoxes(
  townMap: TownMap,
  projection: GridProjection,
): SlotClearanceBoxes {
  const worldScale = worldScaleForProjection(projection);
  const radius = markerRadius(projection);
  const defaultPad = avatarBoundsPad(radius);
  const footY = avatarFootY(radius);
  const topY = footY - MAX_RACE_TARGET_HEIGHT * AVATAR_SPRITE_HEIGHT_SCALE.tall * worldScale;
  const bottomY = footY + avatarShadowRy(radius);
  const halfWidth = Math.max(defaultPad.left, WORST_CASE_AVATAR_HALF_WIDTH * worldScale);
  const worstMetrics: AvatarVisualMetrics = {
    footY,
    topY,
    bottomY,
    halfWidth,
    outerExtent: Math.max(halfWidth, Math.abs(topY), Math.abs(bottomY)),
  };

  const spriteRects: LabelRect[] = [];
  const labelRects: LabelRect[] = [];
  const reservedLabelWidth = Math.max(48, Math.min(96, Math.round(projection.tileWidth * 1.4)));

  for (const slot of townMap.slots) {
    const screen = tileToScreen(slot.tile, projection);
    const geometry = resolveMarkerGeometry(
      {
        id: slot.id,
        name: "",
        peersText: null,
        screen,
        metrics: worstMetrics,
        badgeGlyph: "!",
      },
      radius,
      defaultPad,
    );
    spriteRects.push(geometry.bodyRect);
    if (geometry.badgeRect !== null) {
      spriteRects.push(geometry.badgeRect);
    }
    const reservedLabelHeight = slot.kind === "meeting-seat" ? 35 : 19;
    labelRects.push({
      x: screen.x - reservedLabelWidth / 2,
      y: screen.y - geometry.pad.top - DEFAULT_LABEL_OFFSET - reservedLabelHeight,
      width: reservedLabelWidth,
      height: reservedLabelHeight,
    });
  }

  const { corridorRects, wallRects } = buildCampusCorridorAndWallBoxes(townMap, projection);
  return { spriteRects, labelRects, corridorRects, wallRects };
}

interface TownSignAnchor {
  readonly x: number;
  readonly baseY: number;
  readonly bidirectional: boolean;
  readonly roomBounds?: LabelRect;
}

const SIGN_LOCAL_SEARCH_STEPS = 4;
const SIGN_RADIAL_MAX_DX = 220;
const SIGN_RADIAL_MAX_DY = 140;
const SIGN_RADIAL_STEP_X = 6;
const SIGN_RADIAL_STEP_Y = 6;
const SIGN_RESERVED_LABEL_PENALTY = 18;
const SIGN_WRONG_ROOM_PENALTY = 3_000;
const SIGN_OTHER_ROOM_OVERLAP_PENALTY = 1_500;
const SIGN_COLLISION_PENALTY = 10_000;
const SIGN_DRIFT_RADIUS_FACTOR = 2;
const SIGN_DRIFT_TILE_FACTOR = 3;
const SIGN_DRIFT_PENALTY_PER_PX = 80;

function growRectByOneTile(rect: LabelRect, projection: GridProjection): LabelRect {
  return {
    x: rect.x - projection.tileWidth,
    y: rect.y - projection.tileHeight,
    width: rect.width + projection.tileWidth * 2,
    height: rect.height + projection.tileHeight * 2,
  };
}

function isRectWithinBounds(rect: LabelRect, bounds: LabelRect): boolean {
  if (rect.width > bounds.width || rect.height > bounds.height) {
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    return (
      cx >= bounds.x &&
      cx <= bounds.x + bounds.width &&
      cy >= bounds.y &&
      cy <= bounds.y + bounds.height
    );
  }
  return (
    rect.x >= bounds.x &&
    rect.x + rect.width <= bounds.x + bounds.width &&
    rect.y >= bounds.y &&
    rect.y + rect.height <= bounds.y + bounds.height
  );
}

function clampRectToBounds(rect: LabelRect, bounds: LabelRect): LabelRect {
  const x =
    rect.width >= bounds.width
      ? bounds.x + (bounds.width - rect.width) / 2
      : clamp(rect.x, bounds.x, bounds.x + bounds.width - rect.width);
  const y =
    rect.height >= bounds.height
      ? bounds.y + (bounds.height - rect.height) / 2
      : clamp(rect.y, bounds.y, bounds.y + bounds.height - rect.height);
  return { x, y, width: rect.width, height: rect.height };
}

function roomRectScreenBounds(rect: TileRect, projection: GridProjection): LabelRect {
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const corners: readonly TileCoord[] = [
    { x: rect.x, y: rect.y },
    { x: rect.x + rect.width - 1, y: rect.y },
    { x: rect.x, y: rect.y + rect.height - 1 },
    { x: rect.x + rect.width - 1, y: rect.y + rect.height - 1 },
  ];
  for (const tile of corners) {
    for (const pt of tileDiamondPoints(tile, projection)) {
      if (pt.x < minX) minX = pt.x;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.y > maxY) maxY = pt.y;
    }
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function anchorForRoomType(
  type: RoomTypeId,
  rect: TileRect,
  size: { readonly width: number; readonly height: number },
  wallClearance: number,
  projection: GridProjection,
): TownSignAnchor | null {
  const roomBounds = roomRectScreenBounds(rect, projection);
  switch (type) {
    case "post-office":
    case "clock-tower": {
      // Post Office and Clock Tower use the NW-corner heading style, clearing back walls or the tall tower spire.
      const nwCorner = tileToScreen({ x: rect.x, y: rect.y }, projection);
      return {
        x: nwCorner.x - size.width / 2,
        baseY: nwCorner.y - wallClearance,
        bidirectional: true,
        roomBounds,
      };
    }
    case "review-desk": {
      // Anchor Review Desk above its north wall (offset east of the corridor) so the wider heading stays clear of walls, corridor, Post Office, and Home 2.
      const northHeading = tileToScreen(
        {
          x: rect.x + Math.floor(rect.width * 0.6),
          y: rect.y,
        },
        projection,
      );
      return {
        x: northHeading.x - size.width / 2,
        baseY: northHeading.y - wallClearance,
        bidirectional: true,
        roomBounds,
      };
    }
    case "home": {
      // Anchor house signs centered in the plot's open SE yard, directly below the house diamond.
      const seYard = tileToScreen({ x: rect.x + rect.width, y: rect.y + rect.height }, projection);
      return {
        x: seYard.x - size.width / 2,
        baseY: seYard.y - size.height / 2,
        bidirectional: true,
        roomBounds,
      };
    }
    case "office-desks":
    case "meeting-room":
    case "park": {
      const nwCorner = tileToScreen({ x: rect.x, y: rect.y }, projection);
      return {
        x: nwCorner.x - size.width / 2,
        baseY: nwCorner.y - wallClearance,
        bidirectional: false,
        roomBounds,
      };
    }
    case "cafe":
    case "library":
    case "gym":
    case "ceo-office":
    case "usage-vault": {
      const frontLawn = tileToScreen(
        {
          x: rect.x + rect.width * 0.5,
          y: rect.y + rect.height - 0.2,
        },
        projection,
      );
      return {
        x: frontLawn.x - size.width / 2,
        baseY: frontLawn.y - size.height / 2,
        bidirectional: true,
        roomBounds,
      };
    }
    case "corridor":
      return null;
    default: {
      const unreachable: never = type;
      throw new Error(`Unhandled room type: ${String(unreachable)}`);
    }
  }
}

function resolveTownSignAnchor(
  region: ZoneRegion,
  firstTile: TileCoord,
  restTiles: readonly TileCoord[],
  size: { readonly width: number; readonly height: number },
  townMap: TownMap,
  regionById: ReadonlyMap<string, CompiledRegionDef>,
  projection: GridProjection,
): TownSignAnchor {
  const worldScale = worldScaleForProjection(projection);
  const wallClearance = projection.tileHeight * 0.75 + CUTAWAY_WALL_HEIGHT * worldScale + size.height + 6;

  // Resolve sign anchors from compiled regions so stamped and custom labeled regions anchor to their own footprint.
  const compiledRegion = regionById.get(region.id);
  if (compiledRegion !== undefined && compiledRegion.roomType !== undefined) {
    const roomAnchor = anchorForRoomType(
      compiledRegion.roomType,
      compiledRegion.rect,
      size,
      wallClearance,
      projection,
    );
    if (roomAnchor !== null) {
      return roomAnchor;
    }
  }

  const anchor =
    compiledRegion !== undefined
      ? { x: compiledRegion.rect.x, y: compiledRegion.rect.y }
      : regionAnchorTile([firstTile, ...restTiles]);
  const pos = tileToScreen(anchor, projection);
  const hasBackWall =
    townMap.wallSegments !== undefined
      ? townMap.wallSegments.some(
          (segment) =>
            segment.kind === "shell" &&
            (segment.edge === "north" || segment.edge === "west") &&
            segment.tile.x === anchor.x &&
            segment.tile.y === anchor.y,
        )
      : townMap.buildings.some(
          (building) => building.wallEdges.length > 0 && isTileInRect(anchor, building.rect),
        );
  return {
    x: pos.x - size.width / 2,
    baseY: hasBackWall ? pos.y - wallClearance : pos.y - projection.tileHeight * 0.72 - size.height,
    bidirectional: false,
    ...(compiledRegion !== undefined
      ? { roomBounds: roomRectScreenBounds(compiledRegion.rect, projection) }
      : {}),
  };
}

interface RankedSignCandidate {
  readonly rect: LabelRect;
  readonly tier: number;
  readonly score: number;
}

interface SignSearchResult {
  readonly exact: LabelRect | null;
  readonly structureClear: LabelRect | null;
  readonly otherRoomClean: ScoredCandidate | null;
  readonly boundedFallback: RankedSignCandidate | null;
}

interface NearestSignSearchResult {
  readonly ownRoomClean: ScoredCandidate | null;
  readonly otherRoomClean: ScoredCandidate | null;
  readonly boundedFallback: RankedSignCandidate | null;
}

interface SignRoomCenter {
  readonly id: string;
  readonly center: ScreenPoint;
}

interface SignSearchContext {
  readonly regionId: string;
  readonly roomCenters: readonly SignRoomCenter[];
  readonly zoneByTileKey: ReadonlyMap<string, string>;
  readonly projection: GridProjection;
  readonly viewport: ViewportSize | null;
}

function pickBetterRanked(
  current: RankedSignCandidate | null,
  next: RankedSignCandidate | null,
): RankedSignCandidate | null {
  if (next === null) {
    return current;
  }
  if (
    current === null ||
    next.tier < current.tier ||
    (next.tier === current.tier && next.score < current.score)
  ) {
    return next;
  }
  return current;
}

function isPointCloserToOtherRoom(
  candCx: number,
  candCy: number,
  ownCenterDist: number,
  context: SignSearchContext,
): boolean {
  for (const entry of context.roomCenters) {
    if (entry.id === context.regionId) {
      continue;
    }
    if (Math.hypot(candCx - entry.center.x, candCy - entry.center.y) < ownCenterDist) {
      return true;
    }
  }
  return false;
}

function isCloserToOtherRoom(
  candidate: LabelRect,
  targetBounds: LabelRect,
  context: SignSearchContext,
): boolean {
  const ownCenterX = targetBounds.x + targetBounds.width / 2;
  const ownCenterY = targetBounds.y + targetBounds.height / 2;
  const candCx = candidate.x + candidate.width / 2;
  const candCy = candidate.y + candidate.height / 2;
  const ownCenterDist = Math.hypot(candCx - ownCenterX, candCy - ownCenterY);
  return isPointCloserToOtherRoom(candCx, candCy, ownCenterDist, context);
}

function scoreTownSignCandidate(
  candidate: LabelRect,
  anchor: TownSignAnchor,
  targetBounds: LabelRect,
  hitsLabel: boolean,
  context: SignSearchContext,
): number {
  const ownCenterX = targetBounds.x + targetBounds.width / 2;
  const ownCenterY = targetBounds.y + targetBounds.height / 2;
  const candCx = candidate.x + candidate.width / 2;
  const candCy = candidate.y + candidate.height / 2;
  const ownCenterDist = Math.hypot(candCx - ownCenterX, candCy - ownCenterY);
  const wrongZoneIntrusions = countWrongZoneIntrusions(
    candidate,
    context.regionId,
    context.zoneByTileKey,
    context.projection,
  );
  const closerToOtherRoom = isPointCloserToOtherRoom(candCx, candCy, ownCenterDist, context);
  const ownershipPenalty =
    (wrongZoneIntrusions > 0 ? SIGN_OTHER_ROOM_OVERLAP_PENALTY : 0) +
    (closerToOtherRoom ? SIGN_WRONG_ROOM_PENALTY : 0);
  const roomRadius = Math.hypot(targetBounds.width / 2, targetBounds.height / 2);
  const maxPreferredCenterDist = Math.max(
    roomRadius * SIGN_DRIFT_RADIUS_FACTOR,
    context.projection.tileWidth * SIGN_DRIFT_TILE_FACTOR,
  );
  const driftPenalty =
    ownCenterDist > maxPreferredCenterDist
      ? (ownCenterDist - maxPreferredCenterDist) * SIGN_DRIFT_PENALTY_PER_PX
      : 0;
  const anchorTiebreak = Math.hypot(candidate.x - anchor.x, candidate.y - anchor.baseY) * 0.05;
  const labelPenalty = hitsLabel ? SIGN_RESERVED_LABEL_PENALTY : 0;
  return ownCenterDist + ownershipPenalty + driftPenalty + labelPenalty + anchorTiebreak;
}

interface SignCandidateHits {
  readonly occupied: boolean;
  readonly sprite: boolean;
  readonly corridor: boolean;
  readonly wall: boolean;
  readonly label: boolean;
}

function measureSignCandidateHits(
  candidate: LabelRect,
  occupied: readonly LabelRect[],
  clearance: SlotClearanceBoxes,
): SignCandidateHits {
  return {
    occupied: collidesAny(candidate, occupied, LABEL_GAP),
    sprite: collidesAny(candidate, clearance.spriteRects, LABEL_GAP),
    corridor: collidesAny(candidate, clearance.corridorRects, 0),
    wall: collidesAny(candidate, clearance.wallRects, 0),
    label: collidesAny(candidate, clearance.labelRects, LABEL_GAP),
  };
}

function rankBoundedFallbackCandidate(
  candidate: LabelRect,
  anchor: TownSignAnchor,
  targetBounds: LabelRect,
  fallbackBounds: LabelRect,
  hits: SignCandidateHits,
  occupied: readonly LabelRect[],
  clearance: SlotClearanceBoxes,
  context: SignSearchContext,
): RankedSignCandidate | null {
  if (!isRectWithinBounds(candidate, fallbackBounds)) {
    return null;
  }
  const baseScore = scoreTownSignCandidate(candidate, anchor, targetBounds, hits.label, context);
  if (!hits.occupied && !hits.sprite && !hits.corridor && !hits.wall) {
    return { rect: candidate, tier: 0, score: baseScore };
  }
  if (!hits.occupied && !hits.sprite && !hits.corridor) {
    return {
      rect: candidate,
      tier: 1,
      score: baseScore + countCollisions(candidate, clearance.wallRects) * 20,
    };
  }
  if (!hits.occupied && !hits.sprite) {
    return {
      rect: candidate,
      tier: 2,
      score:
        baseScore +
        countCollisions(candidate, clearance.corridorRects) * 40 +
        countCollisions(candidate, clearance.wallRects) * 20,
    };
  }
  if (!hits.occupied) {
    return {
      rect: candidate,
      tier: 3,
      score: baseScore + countCollisions(candidate, clearance.spriteRects) * SIGN_COLLISION_PENALTY,
    };
  }
  return {
    rect: candidate,
    tier: 4,
    score:
      baseScore +
      (countCollisions(candidate, occupied) + countCollisions(candidate, clearance.spriteRects)) *
        SIGN_COLLISION_PENALTY,
  };
}

function searchSignAroundPoint(
  point: TownSignAnchor,
  size: { readonly width: number; readonly height: number },
  targetBounds: LabelRect,
  fallbackBounds: LabelRect,
  occupied: readonly LabelRect[],
  clearance: SlotClearanceBoxes,
  maxSteps: number,
  context: SignSearchContext,
): SignSearchResult {
  const dyOffsets: number[] = [0];
  for (let step = 1; step <= maxSteps; step += 1) {
    const delta = step * SIGN_SEARCH_STEP;
    dyOffsets.push(-delta);
    if (point.bidirectional) {
      dyOffsets.push(delta);
    }
  }
  const dxOffsets: readonly number[] = point.bidirectional ? [0, 10, -10, 20, -20, 30, -30] : [0];

  let structureClear: LabelRect | null = null;
  let otherRoomClean: ScoredCandidate | null = null;
  let boundedFallback: RankedSignCandidate | null = null;

  for (const dy of dyOffsets) {
    for (const dx of dxOffsets) {
      const candidate: LabelRect = {
        x: point.x + dx,
        y: point.baseY + dy,
        width: size.width,
        height: size.height,
      };
      if (
        context.viewport !== null &&
        !isRectInsideViewport(candidate, context.viewport, VIEWPORT_LABEL_PAD)
      ) {
        continue;
      }
      const hits = measureSignCandidateHits(candidate, occupied, clearance);

      if (!hits.occupied && !hits.sprite && !hits.corridor && !hits.wall) {
        if (!isCloserToOtherRoom(candidate, targetBounds, context)) {
          if (!hits.label) {
            return { exact: candidate, structureClear, otherRoomClean, boundedFallback };
          }
          structureClear ??= candidate;
        } else {
          const score = scoreTownSignCandidate(candidate, point, targetBounds, hits.label, context);
          otherRoomClean = pickBetter(otherRoomClean, candidate, score);
        }
      }

      boundedFallback = pickBetterRanked(
        boundedFallback,
        rankBoundedFallbackCandidate(
          candidate,
          point,
          targetBounds,
          fallbackBounds,
          hits,
          occupied,
          clearance,
          context,
        ),
      );
    }
  }

  return { exact: null, structureClear, otherRoomClean, boundedFallback };
}

function buildRadialOffsets(
  origin: number,
  maxDelta: number,
  step: number,
  sizeSpan: number,
  viewportSpan: number | null,
): readonly number[] {
  const offsets: number[] = [];
  for (let delta = -maxDelta; delta <= maxDelta; delta += step) {
    offsets.push(delta);
  }
  if (viewportSpan !== null) {
    const minEdgeDelta = VIEWPORT_LABEL_PAD - origin;
    if (minEdgeDelta >= -maxDelta && minEdgeDelta <= maxDelta) {
      offsets.push(minEdgeDelta);
    }
    const maxEdgeDelta = viewportSpan - VIEWPORT_LABEL_PAD - sizeSpan - origin;
    if (maxEdgeDelta >= -maxDelta && maxEdgeDelta <= maxDelta) {
      offsets.push(maxEdgeDelta);
    }
  }
  return offsets;
}

function searchNearestRoomSign(
  anchor: TownSignAnchor,
  size: { readonly width: number; readonly height: number },
  targetBounds: LabelRect,
  fallbackBounds: LabelRect,
  occupied: readonly LabelRect[],
  clearance: SlotClearanceBoxes,
  context: SignSearchContext,
): NearestSignSearchResult {
  const ownCenterX = targetBounds.x + targetBounds.width / 2;
  const ownCenterY = targetBounds.y + targetBounds.height / 2;
  const originX = ownCenterX - size.width / 2;
  const originY = ownCenterY - size.height / 2;
  const dyOffsets = buildRadialOffsets(
    originY,
    SIGN_RADIAL_MAX_DY,
    SIGN_RADIAL_STEP_Y,
    size.height,
    context.viewport?.height ?? null,
  );
  const dxOffsets = buildRadialOffsets(
    originX,
    SIGN_RADIAL_MAX_DX,
    SIGN_RADIAL_STEP_X,
    size.width,
    context.viewport?.width ?? null,
  );

  let bestOwnRoomClean: ScoredCandidate | null = null;
  let bestOtherRoomClean: ScoredCandidate | null = null;
  let boundedFallback: RankedSignCandidate | null = null;

  for (const dy of dyOffsets) {
    for (const dx of dxOffsets) {
      const candidate: LabelRect = {
        x: originX + dx,
        y: originY + dy,
        width: size.width,
        height: size.height,
      };
      if (
        context.viewport !== null &&
        !isRectInsideViewport(candidate, context.viewport, VIEWPORT_LABEL_PAD)
      ) {
        continue;
      }
      const hits = measureSignCandidateHits(candidate, occupied, clearance);

      if (!hits.occupied && !hits.sprite && !hits.corridor && !hits.wall) {
        const score = scoreTownSignCandidate(candidate, anchor, targetBounds, hits.label, context);
        if (!isCloserToOtherRoom(candidate, targetBounds, context)) {
          bestOwnRoomClean = pickBetter(bestOwnRoomClean, candidate, score);
        } else {
          bestOtherRoomClean = pickBetter(bestOtherRoomClean, candidate, score);
        }
      }

      boundedFallback = pickBetterRanked(
        boundedFallback,
        rankBoundedFallbackCandidate(
          candidate,
          anchor,
          targetBounds,
          fallbackBounds,
          hits,
          occupied,
          clearance,
          context,
        ),
      );
    }
  }

  return {
    ownRoomClean: bestOwnRoomClean,
    otherRoomClean: bestOtherRoomClean,
    boundedFallback,
  };
}

function pickBetterScored(
  current: ScoredCandidate | null,
  next: ScoredCandidate | null,
): ScoredCandidate | null {
  if (next === null) {
    return current;
  }
  if (current === null || next.score < current.score) {
    return next;
  }
  return current;
}

function placeTownZoneSignRect(
  anchor: TownSignAnchor,
  size: { readonly width: number; readonly height: number },
  occupied: readonly LabelRect[],
  clearance: SlotClearanceBoxes,
  context: SignSearchContext,
): LabelRect {
  const targetBounds: LabelRect = anchor.roomBounds ?? {
    x: anchor.x,
    y: anchor.baseY,
    width: size.width,
    height: size.height,
  };
  const fallbackBounds = growRectByOneTile(targetBounds, context.projection);

  // 1. Try tight local search around the primary anchor first so rooms stay on their preferred edge.
  const primaryLocal = searchSignAroundPoint(
    anchor,
    size,
    targetBounds,
    fallbackBounds,
    occupied,
    clearance,
    anchor.bidirectional ? SIGN_LOCAL_SEARCH_STEPS : SIGN_MAX_SEARCH_STEPS,
    context,
  );
  if (primaryLocal.exact !== null) {
    return primaryLocal.exact;
  }
  if (primaryLocal.structureClear !== null) {
    return primaryLocal.structureClear;
  }

  // 2. When the primary edge is pinched or closer to another room, prefer the closest clean own-room spot.
  const nearest = searchNearestRoomSign(
    anchor,
    size,
    targetBounds,
    fallbackBounds,
    occupied,
    clearance,
    context,
  );
  if (nearest.ownRoomClean !== null) {
    return nearest.ownRoomClean.rect;
  }

  // 3. If no clean own-room spot exists, keep the best clean candidate rather than dropping into a wall/sprite overlap.
  const bestCleanFallback = pickBetterScored(primaryLocal.otherRoomClean, nearest.otherRoomClean);
  if (bestCleanFallback !== null) {
    return bestCleanFallback.rect;
  }

  // 4. Bounded fallback: best-scored candidate from both searches within roomBounds grown by 1 tile (walls allowed only as last resort).
  const bestBounded = pickBetterRanked(primaryLocal.boundedFallback, nearest.boundedFallback);
  if (bestBounded !== null) {
    return bestBounded.rect;
  }

  const clampedToRoom = clampRectToBounds(
    { x: anchor.x, y: anchor.baseY, width: size.width, height: size.height },
    fallbackBounds,
  );
  return context.viewport !== null
    ? clampRectToViewport(clampedToRoom, context.viewport, VIEWPORT_LABEL_PAD)
    : clampedToRoom;
}

/**
 * Computes non-overlapping screen rectangles for all zone headings in `layout`.
 * When `layout.townMap` is present, area signs are placed clear of every bot slot's
 * sprite, state badge, and default label region. When `viewport` is provided, signs
 * for in-viewport rooms stay inside the viewport. Deterministic for a given layout,
 * projection, and viewport.
 */
export function buildZoneLabels(
  layout: WorldLayout,
  projection: GridProjection,
  viewport?: ViewportSize,
  homeOwnersByRoomId?: ReadonlyMap<string, HomeOwnerLabel>,
): ZoneLabelModel[] {
  const result: ZoneLabelModel[] = [];
  const occupied: LabelRect[] = [];
  const townMap = layout.townMap;
  const clearance =
    townMap !== undefined ? buildSlotClearanceBoxes(townMap, projection) : null;
  const zoneByTileKey = townMap !== undefined ? buildZoneLookup(layout).idByTileKey : null;
  const regionSource: readonly CompiledRegionDef[] =
    townMap !== undefined ? townMapRegions(townMap) : [];
  const regionById = new Map(regionSource.map((region) => [region.id, region]));
  const roomCenters: readonly SignRoomCenter[] = regionSource
    .filter((region) => region.roomType !== "corridor")
    .map((region) => {
      const bounds = roomRectScreenBounds(region.rect, projection);
      return {
        id: region.id,
        center: {
          x: bounds.x + bounds.width / 2,
          y: bounds.y + bounds.height / 2,
        },
      };
    });

  for (const region of layout.zones) {
    const [firstTile, ...restTiles] = region.tiles;
    if (firstTile === undefined) {
      continue;
    }
    const text = region.label;
    const owner = region.kind === "homes" ? homeOwnersByRoomId?.get(region.id) : undefined;
    const subtitle = owner?.text;
    const size = measureZoneLabel(text, subtitle);

    let rect: LabelRect;
    let regionViewport: ViewportSize | null;
    if (townMap !== undefined && clearance !== null && zoneByTileKey !== null) {
      const anchor = resolveTownSignAnchor(
        region,
        firstTile,
        restTiles,
        size,
        townMap,
        regionById,
        projection,
      );
      const anchorBounds = anchor.roomBounds ?? {
        x: anchor.x,
        y: anchor.baseY,
        width: size.width,
        height: size.height,
      };
      const anchorCenter: ScreenPoint = {
        x: anchorBounds.x + anchorBounds.width / 2,
        y: anchorBounds.y + anchorBounds.height / 2,
      };
      regionViewport =
        viewport !== undefined && isScreenInViewport(anchorCenter, viewport) ? viewport : null;
      rect = placeTownZoneSignRect(anchor, size, occupied, clearance, {
        regionId: region.id,
        roomCenters,
        zoneByTileKey,
        projection,
        viewport: regionViewport,
      });
    } else {
      const anchor = regionAnchorTile([firstTile, ...restTiles]);
      const pos = tileToScreen(anchor, projection);
      regionViewport = viewport !== undefined && isScreenInViewport(pos, viewport) ? viewport : null;
      let y = pos.y - projection.tileHeight * 0.72 - size.height;
      rect = {
        x: pos.x - size.width / 2,
        y,
        width: size.width,
        height: size.height,
      };
      while (collidesAny(rect, occupied, LABEL_GAP)) {
        const nextY = y - (size.height + LABEL_GAP);
        const nextRect: LabelRect = { x: rect.x, y: nextY, width: size.width, height: size.height };
        if (
          regionViewport !== null &&
          !isRectInsideViewport(nextRect, regionViewport, VIEWPORT_LABEL_PAD)
        ) {
          break;
        }
        y = nextY;
        rect = nextRect;
      }
    }

    if (
      regionViewport !== null &&
      !isRectInsideViewport(rect, regionViewport, VIEWPORT_LABEL_PAD)
    ) {
      rect = clampRectToViewport(rect, regionViewport, VIEWPORT_LABEL_PAD);
    }

    occupied.push(rect);
    result.push({
      id: region.id,
      text,
      ...(subtitle !== undefined
        ? { subtitle, subtitleAssigned: owner?.assigned === true }
        : {}),
      rect,
    });
  }

  return result;
}

function buildHomePreferBelowMap(
  markers: readonly MarkerLabelInput[],
  zoneLookup: ZoneLookup | null,
  projection: GridProjection,
): ReadonlySet<string> {
  const preferBelow = new Set<string>();
  if (zoneLookup === null) {
    return preferBelow;
  }

  const homeMarkers = markers
    .filter((marker) => zoneKindAtScreen(marker.screen, zoneLookup.kindByTileKey, projection) === "homes")
    .sort(
      (a, b) =>
        a.screen.x - b.screen.x ||
        a.screen.y - b.screen.y ||
        a.id.localeCompare(b.id),
    );

  if (homeMarkers.length < 2) {
    return preferBelow;
  }

  homeMarkers.forEach((marker, index) => {
    let hasNearby = false;
    let hasAbove = false;
    let hasBelow = false;

    for (const other of homeMarkers) {
      if (other.id === marker.id) {
        continue;
      }
      const dx = Math.abs(other.screen.x - marker.screen.x);
      const dy = other.screen.y - marker.screen.y;
      if (dx <= HOME_CROWD_RADIUS_X && Math.abs(dy) <= HOME_CROWD_RADIUS_Y) {
        hasNearby = true;
      }
      if (dx <= HOME_ROW_NEIGHBOR_X) {
        if (dy < -HOME_ROW_NEIGHBOR_Y) {
          hasAbove = true;
        } else if (dy > HOME_ROW_NEIGHBOR_Y) {
          hasBelow = true;
        }
      }
    }

    if (!hasNearby) {
      return;
    }
    if (hasAbove && !hasBelow) {
      preferBelow.add(marker.id);
    } else if (!hasAbove && hasBelow) {
      return;
    } else if (index % 2 === 1) {
      preferBelow.add(marker.id);
    }
  });

  return preferBelow;
}

function buildHorizontalOffsets(maxHorizontalOffset: number): readonly number[] {
  const maxStep = Math.floor(maxHorizontalOffset);
  if (maxStep <= 0) {
    return [0];
  }
  const step1 = Math.round(maxHorizontalOffset * 0.35);
  const step2 = Math.round(maxHorizontalOffset * 0.7);
  const offsets: number[] = [0];
  const seen = new Set<number>([0]);
  for (const step of [step1, step2, maxStep]) {
    if (step > 0 && !seen.has(step)) {
      seen.add(step);
      offsets.push(-step, step);
    }
  }
  return offsets;
}

function buildRingCandidates(
  screen: ScreenPoint,
  size: { readonly width: number; readonly height: number },
  pad: AvatarBoundsPad,
  ring: number,
  preferBelow: boolean,
  maxHorizontalOffset: number,
): LabelRect[] {
  const halfW = size.width / 2;
  const halfH = size.height / 2;
  const tierStep = size.height + LABEL_GAP;
  const aboveY = screen.y - (pad.top + DEFAULT_LABEL_OFFSET + halfH);
  const belowY = screen.y + (pad.bottom + DEFAULT_LABEL_OFFSET + halfH);
  const padLeft = pad.left + DEFAULT_LABEL_OFFSET + halfW;
  const padRight = pad.right + DEFAULT_LABEL_OFFSET + halfW;
  const horizontalOffsets = buildHorizontalOffsets(maxHorizontalOffset);

  if (ring === 1) {
    const primaryY = preferBelow ? belowY : aboveY;
    const flippedY = preferBelow ? aboveY : belowY;
    const primaryTier2Y = preferBelow ? belowY + tierStep : aboveY - tierStep;
    const flippedTier2Y = preferBelow ? aboveY - tierStep : belowY + tierStep;
    const candidates: LabelRect[] = [
      rectFromCenter(screen.x, primaryY, size),
      rectFromCenter(screen.x, flippedY, size),
      rectFromCenter(screen.x, primaryTier2Y, size),
      rectFromCenter(screen.x, flippedTier2Y, size),
    ];

    for (const dx of horizontalOffsets) {
      if (dx === 0) {
        continue;
      }
      candidates.push(rectFromCenter(screen.x + dx, primaryY, size));
      candidates.push(rectFromCenter(screen.x + dx, flippedY, size));
      candidates.push(rectFromCenter(screen.x + dx, primaryTier2Y, size));
      candidates.push(rectFromCenter(screen.x + dx, flippedTier2Y, size));
    }

    if (padRight <= maxHorizontalOffset) {
      candidates.push(rectFromCenter(screen.x + padRight, screen.y, size));
    }
    if (padLeft <= maxHorizontalOffset) {
      candidates.push(rectFromCenter(screen.x - padLeft, screen.y, size));
    }

    return candidates;
  }

  const tierAboveY = aboveY - ring * tierStep;
  const tierBelowY = belowY + ring * tierStep;
  const primaryY = preferBelow ? tierBelowY : tierAboveY;
  const flippedY = preferBelow ? tierAboveY : tierBelowY;
  const candidates: LabelRect[] = [];

  for (const dx of horizontalOffsets) {
    candidates.push(rectFromCenter(screen.x + dx, primaryY, size));
    candidates.push(rectFromCenter(screen.x + dx, flippedY, size));
  }

  if (ring === 2) {
    candidates.push(rectFromCenter(screen.x + padRight, screen.y, size));
    candidates.push(rectFromCenter(screen.x - padLeft, screen.y, size));
    candidates.push(rectFromCenter(screen.x + padRight, belowY, size));
    candidates.push(rectFromCenter(screen.x - padLeft, belowY, size));
    candidates.push(rectFromCenter(screen.x + padRight, aboveY, size));
    candidates.push(rectFromCenter(screen.x - padLeft, aboveY, size));
  }

  if (ring >= WIDE_FALLBACK_START_RING) {
    const rx = Math.max(pad.left, pad.right) + halfW + (ring - 1) * 20;
    const ry = Math.max(pad.top, pad.bottom) + halfH + (ring - 1) * 16;
    const startAngle = preferBelow ? Math.PI / 2 : -Math.PI / 2;
    for (let i = 0; i < RING_DIRECTIONS; i += 1) {
      const angle = startAngle + (i * 2 * Math.PI) / RING_DIRECTIONS;
      const cx = screen.x + Math.cos(angle) * rx;
      const cy = screen.y + Math.sin(angle) * ry;
      candidates.push(rectFromCenter(cx, cy, size));
    }
  }

  return candidates;
}

interface ScoredCandidate {
  readonly rect: LabelRect;
  readonly score: number;
}

function pickBetter(
  current: ScoredCandidate | null,
  rect: LabelRect,
  score: number,
): ScoredCandidate {
  return current === null || score < current.score ? { rect, score } : current;
}

interface MarkerSearchContext {
  readonly marker: MarkerLabelInput;
  readonly size: { readonly width: number; readonly height: number };
  readonly pad: AvatarBoundsPad;
  readonly padBox: LabelRect;
  readonly ownerHead: ScreenPoint;
  readonly preferBelow: boolean;
  readonly markerZoneId: string | null;
  readonly defaultRect: LabelRect;
  readonly maxHorizontalOffset: number;
  readonly occupied: readonly LabelRect[];
  readonly obstacleRects: readonly LabelRect[];
  readonly markerHeads: readonly { readonly id: string; readonly head: ScreenPoint }[];
  readonly zoneByTileKey: ReadonlyMap<string, string> | null;
  readonly projection: GridProjection;
  readonly viewport: ViewportSize | null;
}

function findBestMarkerLabelRect(ctx: MarkerSearchContext): LabelRect {
  let bestOwnedCrossZone: ScoredCandidate | null = null;
  let bestBoundedClean: ScoredCandidate | null = null;
  let bestClean: ScoredCandidate | null = null;
  let bestFallback: ScoredCandidate | null = null;

  for (let ring = 1; ring <= MAX_SEARCH_RINGS; ring += 1) {
    const candidates = buildRingCandidates(
      ctx.marker.screen,
      ctx.size,
      ctx.pad,
      ring,
      ctx.preferBelow,
      ctx.maxHorizontalOffset,
    );
    let bestOwnedSameZone: ScoredCandidate | null = null;

    for (const candidate of candidates) {
      if (
        ctx.viewport !== null &&
        !isRectInsideViewport(candidate, ctx.viewport, VIEWPORT_LABEL_PAD)
      ) {
        continue;
      }
      if (collidesAny(candidate, ctx.occupied, LABEL_GAP)) {
        continue;
      }
      const cx = candidate.x + candidate.width / 2;
      const horizontalOffset = Math.abs(cx - ctx.marker.screen.x);
      const exceedsHorizontalBound = horizontalOffset > ctx.maxHorizontalOffset + 0.001;
      const headViolation = headOwnershipViolation(
        candidate,
        ctx.marker.id,
        ctx.ownerHead,
        ctx.markerHeads,
      );
      const edgeDist = rectToRectDistance(ctx.padBox, candidate);
      const obstacleCollisions = countCollisions(candidate, ctx.obstacleRects);
      const wrongZoneCount = countWrongZoneIntrusions(
        candidate,
        ctx.markerZoneId,
        ctx.zoneByTileKey,
        ctx.projection,
      );
      const wrongZonePenalty =
        wrongZoneCount > 0 ? WRONG_ZONE_PENALTY + wrongZoneCount * WRONG_ZONE_SAMPLE_STEP : 0;
      const ownershipPenalty =
        (exceedsHorizontalBound
          ? HORIZONTAL_BOUND_PENALTY + (horizontalOffset - ctx.maxHorizontalOffset) * 10
          : 0) +
        (headViolation > 0 ? HEAD_VIOLATION_PENALTY + headViolation * 10 : 0);
      const bias = directionalPlacementBias(ctx.marker.screen, candidate, ctx.preferBelow);
      const score =
        obstacleCollisions * DOT_OVERLAP_PENALTY +
        ownershipPenalty +
        wrongZonePenalty +
        edgeDist +
        bias;

      if (obstacleCollisions === 0 && !exceedsHorizontalBound && headViolation === 0) {
        if (wrongZoneCount === 0) {
          bestOwnedSameZone = pickBetter(bestOwnedSameZone, candidate, score);
        } else {
          bestOwnedCrossZone = pickBetter(bestOwnedCrossZone, candidate, score);
        }
      } else if (obstacleCollisions === 0 && !exceedsHorizontalBound) {
        bestBoundedClean = pickBetter(bestBoundedClean, candidate, score);
      } else if (obstacleCollisions === 0) {
        bestClean = pickBetter(bestClean, candidate, score);
      } else {
        bestFallback = pickBetter(bestFallback, candidate, score);
      }
    }

    if (bestOwnedSameZone !== null) {
      return bestOwnedSameZone.rect;
    }
    if (ring >= SAME_ZONE_SEARCH_MAX_RING && bestOwnedCrossZone !== null) {
      return bestOwnedCrossZone.rect;
    }
  }

  return (
    bestOwnedCrossZone?.rect ??
    bestBoundedClean?.rect ??
    bestClean?.rect ??
    bestFallback?.rect ??
    (ctx.viewport !== null
      ? clampRectToViewport(ctx.defaultRect, ctx.viewport, VIEWPORT_LABEL_PAD)
      : ctx.defaultRect)
  );
}

/**
 * Places marker labels around each bot avatar using each marker's actual visual bounds
 * (scaled opaque sprite top, ground shadow, and any state badge) so no two marker labels
 * intersect, no marker label touches an avatar head, badge, or zone label (with at least
 * 6 px clearance between labels), each label stays horizontally anchored to its own sprite
 * and closer to its own sprite head than to any neighbor's (preferring vertical flips over
 * sideways shifts), labels stay inside the visible viewport when `viewport` is provided,
 * and labels stay out of neighboring zones (drawing a leader line whenever displaced or
 * crossing into another zone).
 */
export function layoutMarkerLabels(
  markers: readonly MarkerLabelInput[],
  zoneLabels: readonly ZoneLabelModel[],
  projection: GridProjection,
  layout?: WorldLayout,
  viewport?: ViewportSize,
): Map<string, PlacedMarkerLabel> {
  const radius = markerRadius(projection);
  const defaultPad = avatarBoundsPad(radius);
  const maxHorizontalOffset = projection.tileWidth * MAX_LABEL_HORIZONTAL_OFFSET_RATIO;
  const zoneLookup = layout !== undefined ? buildZoneLookup(layout) : null;
  const zoneByTileKey = zoneLookup?.idByTileKey ?? null;
  const homePreferBelow = buildHomePreferBelowMap(markers, zoneLookup, projection);
  const occupied: LabelRect[] = zoneLabels.map((zone) => zone.rect);

  const geometryById = new Map<string, MarkerGeometry>();
  const markerHeads: { readonly id: string; readonly head: ScreenPoint }[] = [];
  const obstacleRects: LabelRect[] = [];
  for (const marker of markers) {
    const geometry = resolveMarkerGeometry(marker, radius, defaultPad);
    geometryById.set(marker.id, geometry);
    markerHeads.push({ id: marker.id, head: geometry.head });
    obstacleRects.push(geometry.bodyRect);
    if (geometry.badgeRect !== null) {
      obstacleRects.push(geometry.badgeRect);
    }
  }

  const ordered = [...markers].sort(
    (a, b) =>
      a.screen.y - b.screen.y ||
      a.screen.x - b.screen.x ||
      a.id.localeCompare(b.id),
  );

  const placed = new Map<string, PlacedMarkerLabel>();

  for (const marker of ordered) {
    const geometry = geometryById.get(marker.id);
    const pad = geometry?.pad ?? defaultPad;
    const ownerHead = geometry?.head ?? {
      x: marker.screen.x,
      y: marker.screen.y - defaultPad.top,
    };
    const padBox: LabelRect = {
      x: marker.screen.x - pad.left,
      y: marker.screen.y - pad.top,
      width: pad.left + pad.right,
      height: pad.top + pad.bottom,
    };
    const preferBelow = homePreferBelow.has(marker.id);
    const size = measureMarkerLabel(marker.name, marker.peersText, marker.providerTag);
    const markerZoneId =
      zoneByTileKey !== null ? zoneIdAtScreen(marker.screen, zoneByTileKey, projection) : null;
    const defaultCenterY = preferBelow
      ? marker.screen.y + pad.bottom + DEFAULT_LABEL_OFFSET + size.height / 2
      : marker.screen.y - pad.top - DEFAULT_LABEL_OFFSET - size.height / 2;
    const defaultRect = rectFromCenter(marker.screen.x, defaultCenterY, size);
    const defaultWrongZone = countWrongZoneIntrusions(
      defaultRect,
      markerZoneId,
      zoneByTileKey,
      projection,
    );
    const defaultHeadViolation = headOwnershipViolation(
      defaultRect,
      marker.id,
      ownerHead,
      markerHeads,
    );

    const markerViewport =
      viewport !== undefined && isScreenInViewport(marker.screen, viewport) ? viewport : null;
    const defaultInViewport =
      markerViewport === null ||
      isRectInsideViewport(defaultRect, markerViewport, VIEWPORT_LABEL_PAD);

    const chosen =
      defaultInViewport &&
      defaultWrongZone === 0 &&
      defaultHeadViolation === 0 &&
      !collidesAny(defaultRect, occupied, LABEL_GAP) &&
      countCollisions(defaultRect, obstacleRects) === 0
        ? defaultRect
        : findBestMarkerLabelRect({
            marker,
            size,
            pad,
            padBox,
            ownerHead,
            preferBelow,
            markerZoneId,
            defaultRect,
            maxHorizontalOffset,
            occupied,
            obstacleRects,
            markerHeads,
            zoneByTileKey,
            projection,
            viewport: markerViewport,
          });

    occupied.push(chosen);
    const crossesZone =
      countWrongZoneIntrusions(chosen, markerZoneId, zoneByTileKey, projection) > 0;
    const { leaderFrom, leaderTo } = computeLeaderLine(
      marker.screen,
      chosen,
      pad,
      crossesZone,
    );
    placed.set(marker.id, {
      id: marker.id,
      rect: chosen,
      leaderFrom,
      leaderTo,
    });
  }

  return placed;
}
