import {
  Container,
  Graphics,
  Rectangle,
  Sprite,
  Text,
  Texture,
  type FederatedPointerEvent,
  type Ticker,
} from "pixi.js";
import type { WorldBot, WorldPackage, WorldSnapshot, WorldUsage } from "../server/server.ts";
import { parseAvatarAppearance, type AvatarAppearance } from "../shared/avatar.ts";
import { isRecord } from "../shared/isRecord.ts";
import { formatAvatarBodyId, type AvatarBodyId } from "./avatarArtSpec.ts";
import {
  appearancesEqual,
  computeAvatarBadgeGeometry,
  computeBadgeSizing,
  createAvatarLayers,
  type AvatarLayerNodes,
  type AvatarVisualMetrics,
} from "./avatarDraw.ts";
import {
  applyAvatarVisual,
  createAvatarSpriteCache,
  type AvatarSpriteCache,
} from "./avatarSpriteCache.ts";
import {
  DEFAULT_CAMERA_STATE,
  DRAG_THRESHOLD_PX,
  applyCameraToProjection,
  camerasEqual,
  computeGridWorldBounds,
  panCameraBy,
  pickTileAtScreen,
  rebaseCameraOnResize,
  worldToScreen,
  zoomCameraAtPoint,
  type CameraState,
  type ViewportSize,
  type WorldBounds,
} from "./camera.ts";
import {
  buildEnvironmentSceneEntries,
  drawTownFloors,
  drawZoneSigns,
  sortSceneEntries,
  syncZoneSignPositions,
  type SceneEntry,
} from "./environmentDraw.ts";
import {
  depthSortKey,
  fitGridProjection,
  tileDiamondPoints,
  tileKey,
  tileToScreen,
  worldScaleForProjection,
  type GridProjection,
  type ScreenPoint,
  type TileCoord,
} from "./grid.ts";
import {
  buildZoneLabels,
  estimateTextWidth,
  layoutMarkerLabels,
  markerRadius,
  type HomeOwnerLabel,
  type LabelRect,
  type ZoneLabelModel,
} from "./labelLayout.ts";
import {
  computeWalkPose,
  createStationaryTween,
  isTweenMoving,
  retargetTileTween,
  stepTileTween,
  type TileTween,
} from "./motion.ts";
import {
  computeParcelViews,
  nextParcelUpdateAt,
  packagesInFlight,
  type ParcelRouteCache,
  type ParcelView,
} from "./parcels.ts";
import {
  DEFAULT_WORLD_LAYOUT,
  createWorldLayoutFromTownMap,
  placeBots,
  type WorldLayout,
} from "./placement.ts";
import {
  PARCEL_COUNTER_SURFACE_Z,
  deriveUsageVaultDisplayState,
  drawPackagePileProp,
  drawParcelSpriteLayers,
  drawUsageVaultProp,
  formatUsageVaultTooltip,
  packagePileLevel,
  type PackagePileLevel,
  type UsageVaultDisplayState,
} from "./propDraw.ts";
import {
  computeStrollIntervalMs,
  findTileRoute,
  pickParkStrollTarget,
} from "./route.ts";
import {
  COLLAB_LINK_COLOR,
  FEED_STALE_MARKER_ALPHA,
  LABEL_TEXT_COLOR,
  LEGEND_BG_COLOR,
  LEGEND_BORDER_COLOR,
  LEGEND_ORDER,
  MARKER_STROKE_COLOR,
  PEERS_TEXT_COLOR,
  STATE_COLORS,
  STATE_LABELS,
  STATE_VISUALS,
  ZONE_LABEL_COLOR,
  type LegendStateKey,
  type StateCueKind,
} from "./theme.ts";
import type { CompiledRoomDef, TileRect } from "./rooms.ts";
import { DEFAULT_TOWN_MAP, isTileInRect, type TownMap } from "./townMap.ts";
import { compileTownSpec, type TownSpec } from "./townSpec.ts";

/** Minimal bot details passed to the in-world avatar editor (never includes peers or content). */
export interface EditableBot {
  readonly id: string;
  readonly name: string;
  readonly appearance: AvatarAppearance;
}

/** Ghost footprint overlay rendered while hovering tiles in map-edit mode. */
interface EditGhostOverlay {
  readonly rect: TileRect;
  readonly valid: boolean;
  readonly reason: string | null;
}

/** Pointer callbacks routed from the world canvas while map-edit mode is active. */
interface EditPointerHandlers {
  readonly onHoverTile: (tile: TileCoord | null) => void;
  readonly onClickTile: (tile: TileCoord) => void;
  readonly onDragTile: (tile: TileCoord) => void;
  readonly shouldDragPaintTile: (tile: TileCoord) => boolean;
}

interface BotMarkerModel {
  readonly id: string;
  readonly name: string;
  readonly state: WorldBot["state"];
  readonly activity: WorldBot["activity"];
  readonly appearance: AvatarAppearance;
  readonly fillColor: number;
  readonly cue: StateCueKind;
  readonly badgeText: string | null;
  readonly alpha: number;
  readonly peersText: string | null;
  readonly tile: TileCoord;
  readonly screen: ScreenPoint;
  readonly depth: number;
}

interface CollaborationLink {
  readonly fromId: string;
  readonly toId: string;
  readonly from: ScreenPoint;
  readonly to: ScreenPoint;
}

interface LegendEntry {
  readonly key: LegendStateKey;
  readonly label: string;
  readonly color: number;
  readonly cue: StateCueKind;
  readonly badgeText: string | null;
  readonly alpha: number;
  readonly active: boolean;
  readonly count: number | null;
}

interface StaleBannerModel {
  readonly title: string;
  readonly reason: string;
}

interface HomePlotModel {
  readonly botId: string;
  readonly tile: TileCoord;
  readonly screen: ScreenPoint;
}

interface WorldViewModel {
  readonly markers: readonly BotMarkerModel[];
  readonly homePlots: readonly HomePlotModel[];
  readonly zoneLabels: readonly ZoneLabelModel[];
  readonly links: readonly CollaborationLink[];
  readonly parcelViews: readonly ParcelView[];
  readonly packagesInFlight: number;
  readonly legend: readonly LegendEntry[];
  readonly updatedAgoText: string;
  readonly staleBanner: StaleBannerModel | null;
  readonly feedStale: boolean;
  readonly error: string | null;
}

function isBotStateKind(value: unknown): value is WorldBot["state"] {
  switch (value) {
    case "working":
    case "waiting":
    case "idle":
    case "off":
    case "collaborating":
      return true;
    default:
      return false;
  }
}

function isBotActivityKind(value: unknown): value is NonNullable<WorldBot["activity"]> {
  switch (value) {
    case "review-desk":
    case "post-office":
    case "library":
    case "clock-tower":
    case "gym":
    case "cafe":
      return true;
    default:
      return false;
  }
}

function parseBotActivity(raw: unknown): WorldBot["activity"] {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (isBotActivityKind(raw)) {
    return raw;
  }
  throw new Error("Invalid bot activity in /api/world response");
}

function parseBotActivitySince(raw: unknown): number | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  throw new Error("Invalid bot activitySince in /api/world response");
}

function parseBotRosterOnly(raw: unknown): boolean {
  if (typeof raw === "boolean") {
    return raw;
  }
  throw new Error("Invalid bot rosterOnly in /api/world response");
}

function collectRosterOnlyIds(bots: readonly WorldBot[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const bot of bots) {
    if (bot.rosterOnly) {
      ids.add(bot.id);
    }
  }
  return ids;
}

function parsePeer(raw: unknown): WorldBot["peers"][number] {
  if (!isRecord(raw) || typeof raw.id !== "string") {
    throw new Error("Invalid peer entry in /api/world response");
  }
  if (raw.kind === "bot") {
    if (raw.name !== null && typeof raw.name !== "string") {
      throw new Error("Invalid bot peer name in /api/world response");
    }
    return { kind: "bot", id: raw.id, name: raw.name };
  }
  throw new Error("Unknown peer kind in /api/world response");
}

function parseWorldBot(raw: unknown): WorldBot {
  if (!isRecord(raw)) {
    throw new Error("Invalid bot entry in /api/world response");
  }
  if (
    typeof raw.id !== "string" ||
    typeof raw.name !== "string" ||
    !isBotStateKind(raw.state) ||
    (raw.since !== null && typeof raw.since !== "number") ||
    (raw.lastActivityAt !== null && typeof raw.lastActivityAt !== "number") ||
    !Array.isArray(raw.peers) ||
    !isRecord(raw.avatar)
  ) {
    throw new Error("Invalid bot shape in /api/world response");
  }

  const avatar = raw.avatar;
  if (
    (avatar.color !== null && typeof avatar.color !== "string") ||
    (avatar.shape !== null && typeof avatar.shape !== "string") ||
    (avatar.version !== null &&
      typeof avatar.version !== "number" &&
      typeof avatar.version !== "string") ||
    (avatar.photoKey !== null && typeof avatar.photoKey !== "string")
  ) {
    throw new Error("Invalid bot avatar shape in /api/world response");
  }

  const parsedActivity = parseBotActivity(raw.activity);
  const parsedActivitySince = parseBotActivitySince(raw.activitySince);
  const parsedRosterOnly = parseBotRosterOnly(raw.rosterOnly);
  const parsedPeers = raw.peers.map(parsePeer);

  return {
    id: raw.id,
    name: raw.name,
    avatar: {
      color: avatar.color,
      shape: avatar.shape,
      version: avatar.version,
      photoKey: avatar.photoKey,
    },
    appearance: parseAvatarAppearance(raw.appearance, "appearance"),
    state: raw.state,
    since: raw.since,
    lastActivityAt: raw.lastActivityAt,
    peers: parsedRosterOnly ? [] : parsedPeers,
    activity: parsedRosterOnly ? null : parsedActivity,
    activitySince: parsedRosterOnly ? null : parsedActivitySince,
    rosterOnly: parsedRosterOnly,
  };
}

function parseWorldPackage(raw: unknown): WorldPackage {
  if (!isRecord(raw)) {
    throw new Error("Invalid package entry in /api/world response");
  }
  if (
    typeof raw.id !== "string" ||
    raw.id.length === 0 ||
    typeof raw.toBotId !== "string" ||
    raw.toBotId.length === 0 ||
    typeof raw.receivedAt !== "number" ||
    !Number.isFinite(raw.receivedAt)
  ) {
    throw new Error("Invalid package shape in /api/world response");
  }
  return {
    id: raw.id,
    toBotId: raw.toBotId,
    receivedAt: raw.receivedAt,
  };
}

function parseWorldPackages(
  raw: unknown,
  rosterOnlyIds: ReadonlySet<string>,
): readonly WorldPackage[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new Error("Invalid packages field in /api/world response");
  }
  const packages: WorldPackage[] = [];
  for (const entry of raw) {
    const pkg = parseWorldPackage(entry);
    if (rosterOnlyIds.has(pkg.toBotId)) {
      continue;
    }
    packages.push(pkg);
  }
  return packages;
}


function parseWorldUsage(raw: unknown): WorldUsage | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (!isRecord(raw)) {
    throw new Error("Invalid usage field in /api/world response");
  }
  if (
    typeof raw.percentUsed !== "number" ||
    !Number.isFinite(raw.percentUsed) ||
    raw.percentUsed < 0
  ) {
    throw new Error("Invalid usage.percentUsed in /api/world response");
  }
  if (
    raw.nextResetMs !== undefined &&
    raw.nextResetMs !== null &&
    (typeof raw.nextResetMs !== "number" || !Number.isFinite(raw.nextResetMs))
  ) {
    throw new Error("Invalid usage.nextResetMs in /api/world response");
  }
  return {
    percentUsed: raw.percentUsed,
    nextResetMs: raw.nextResetMs ?? null,
  };
}

/** Validates raw JSON from `/api/world` into a typed `WorldSnapshot`. */
export function parseWorldSnapshot(raw: unknown): WorldSnapshot {
  if (!isRecord(raw)) {
    throw new Error("Invalid /api/world response: expected JSON object");
  }
  if (
    typeof raw.generatedAt !== "number" ||
    typeof raw.feedStale !== "boolean" ||
    (raw.error !== null && typeof raw.error !== "string") ||
    !Array.isArray(raw.bots)
  ) {
    throw new Error("Invalid /api/world response: missing snapshot fields");
  }

  const parsedBots = raw.bots.map(parseWorldBot);
  const rosterOnlyIds = collectRosterOnlyIds(parsedBots);
  const bots =
    rosterOnlyIds.size === 0
      ? parsedBots
      : parsedBots.map((bot) => {
          if (bot.rosterOnly || bot.peers.length === 0) {
            return bot;
          }
          const filteredPeers = bot.peers.filter((peer) => !rosterOnlyIds.has(peer.id));
          return filteredPeers.length === bot.peers.length ? bot : { ...bot, peers: filteredPeers };
        });

  return {
    generatedAt: raw.generatedAt,
    feedStale: raw.feedStale,
    error: raw.error,
    bots,
    packages: parseWorldPackages(raw.packages, rosterOnlyIds),
    usage: parseWorldUsage(raw.usage),
  };
}

/** Formats elapsed seconds since `generatedAt` as `"updated Ns ago"`. */
export function formatUpdatedAgo(
  generatedAt: number,
  nowMs: number = Date.now(),
): string {
  if (!Number.isFinite(generatedAt) || !Number.isFinite(nowMs)) {
    return "updated 0s ago";
  }
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - generatedAt) / 1000));
  return `updated ${elapsedSeconds}s ago`;
}

function formatPeersText(bot: WorldBot, rosterOnlyIds: ReadonlySet<string>): string | null {
  // Roster-only bots never display a peers line or appear in another bot's peers line.
  if (bot.rosterOnly || bot.peers.length === 0) {
    return null;
  }
  const visiblePeers =
    rosterOnlyIds.size === 0
      ? bot.peers
      : bot.peers.filter((peer) => !rosterOnlyIds.has(peer.id));
  if (visiblePeers.length === 0) {
    return null;
  }
  const labels = visiblePeers.map((peer) => peer.name ?? peer.id);
  if (labels.length <= 2) {
    return `with ${labels.join(", ")}`;
  }
  return `with ${labels.slice(0, 2).join(", ")} +${labels.length - 2}`;
}

function buildStaleBanner(snapshot: WorldSnapshot): StaleBannerModel | null {
  if (!snapshot.feedStale) {
    return null;
  }
  const trimmed = snapshot.error?.trim() ?? "";
  return {
    title: "FEED STALE — last known state",
    reason: trimmed.length > 0 ? trimmed : "Showing last known state",
  };
}

const UNASSIGNED_HOME_OWNER_TEXT = "Unassigned";

function resolveHomeOwnersByRoomId(
  townMap: TownMap | null | undefined,
  bots: readonly Pick<WorldBot, "id" | "name">[] | null,
): ReadonlyMap<string, HomeOwnerLabel> {
  const owners = new Map<string, HomeOwnerLabel>();
  if (townMap === null || townMap === undefined || townMap.homePlots.length === 0) {
    return owners;
  }
  const nameById = new Map<string, string>();
  if (bots !== null) {
    for (const bot of bots) {
      nameById.set(bot.id, bot.name);
    }
  }
  for (const plot of townMap.homePlots) {
    const ownerName =
      plot.assignedBotId !== undefined ? nameById.get(plot.assignedBotId)?.trim() : undefined;
    if (ownerName !== undefined && ownerName.length > 0) {
      owners.set(plot.id, { text: ownerName, assigned: true });
    } else {
      owners.set(plot.id, { text: UNASSIGNED_HOME_OWNER_TEXT, assigned: false });
    }
  }
  return owners;
}

function homeOwnersStateKey(owners: ReadonlyMap<string, HomeOwnerLabel>): string {
  if (owners.size === 0) {
    return "";
  }
  return Array.from(owners.entries())
    .map(([id, owner]) => `${id}\0${owner.assigned ? "1" : "0"}\0${owner.text}`)
    .join("\n");
}

/**
 * Pure presentation model turning a `WorldSnapshot` + layout + projection into
 * back-to-front bot markers, zone labels, peer collaboration links, legend rows,
 * and staleness metadata.
 */
export function buildWorldViewModel(
  snapshot: WorldSnapshot,
  layout: WorldLayout,
  projection: GridProjection,
  nowMs: number = Date.now(),
  precomputedZoneLabels?: readonly ZoneLabelModel[],
): WorldViewModel {
  const placed = placeBots(snapshot.bots, layout);
  const zoneLabels =
    precomputedZoneLabels ??
    buildZoneLabels(
      layout,
      projection,
      undefined,
      resolveHomeOwnersByRoomId(layout.townMap, snapshot.bots),
    );
  const stateCounts: Record<WorldBot["state"], number> = {
    working: 0,
    collaborating: 0,
    waiting: 0,
    idle: 0,
    off: 0,
  };

  const homePlots: HomePlotModel[] = [];
  for (const entry of placed) {
    if (entry.homeTile !== null) {
      homePlots.push({
        botId: entry.bot.id,
        tile: entry.homeTile,
        screen: tileToScreen(entry.homeTile, projection),
      });
    }
  }
  homePlots.sort((a, b) => a.botId.localeCompare(b.botId));

  const rosterOnlyIds = collectRosterOnlyIds(snapshot.bots);
  const markerById = new Map<string, BotMarkerModel>();
  const markers: BotMarkerModel[] = placed.map((entry) => {
    stateCounts[entry.bot.state] += 1;
    const visual = STATE_VISUALS[entry.bot.state];
    const alpha = snapshot.feedStale
      ? visual.alpha * FEED_STALE_MARKER_ALPHA
      : visual.alpha;
    const marker: BotMarkerModel = {
      id: entry.bot.id,
      name: entry.bot.name,
      state: entry.bot.state,
      activity: entry.bot.rosterOnly ? null : entry.bot.activity,
      appearance: entry.bot.appearance,
      fillColor: STATE_COLORS[entry.bot.state],
      cue: visual.cue,
      badgeText: visual.badgeText,
      alpha,
      peersText: formatPeersText(entry.bot, rosterOnlyIds),
      tile: entry.tile,
      screen: tileToScreen(entry.tile, projection),
      depth: entry.depth,
    };
    markerById.set(marker.id, marker);
    return marker;
  });

  const seenLinks = new Set<string>();
  const links: CollaborationLink[] = [];
  for (const entry of placed) {
    if (entry.bot.rosterOnly) {
      continue;
    }
    const fromMarker = markerById.get(entry.bot.id);
    if (fromMarker === undefined) {
      continue;
    }
    for (const peer of entry.bot.peers) {
      if (rosterOnlyIds.has(peer.id) || peer.id === entry.bot.id) {
        continue;
      }
      const toMarker = markerById.get(peer.id);
      if (toMarker === undefined) {
        continue;
      }
      const [idA, idB] =
        entry.bot.id < peer.id ? [entry.bot.id, peer.id] : [peer.id, entry.bot.id];
      const pairKey = `${idA}<->${idB}`;
      if (seenLinks.has(pairKey)) {
        continue;
      }
      seenLinks.add(pairKey);
      links.push({
        fromId: idA,
        toId: idB,
        from: fromMarker.screen,
        to: toMarker.screen,
      });
    }
  }

  const legend: LegendEntry[] = LEGEND_ORDER.map((key) => {
    const visual = STATE_VISUALS[key];
    const count = key === "feed-stale" ? null : stateCounts[key];
    return {
      key,
      label: STATE_LABELS[key],
      color: STATE_COLORS[key],
      cue: visual.cue,
      badgeText: visual.badgeText,
      alpha: visual.alpha,
      active: count === null ? snapshot.feedStale : count > 0,
      count,
    };
  });

  const parcelViews =
    snapshot.packages.length > 0 && layout.townMap !== undefined
      ? computeParcelViews({
          packages: snapshot.packages,
          bots: snapshot.bots,
          placements: placed,
          townMap: layout.townMap,
          now: nowMs,
        })
      : [];

  return {
    markers,
    homePlots,
    zoneLabels,
    links,
    parcelViews,
    packagesInFlight: packagesInFlight(parcelViews),
    legend,
    updatedAgoText: formatUpdatedAgo(snapshot.generatedAt, nowMs),
    staleBanner: buildStaleBanner(snapshot),
    feedStale: snapshot.feedStale,
    error: snapshot.error,
  };
}

function clearContainer(container: Container): void {
  const removed = container.removeChildren();
  for (const child of removed) {
    child.destroy({ children: true });
  }
}

/** Brief pause at the park stroll spot before walking back to the bench. */
const STROLL_PAUSE_MS = 1_500;

const TARGET_MATCH_EPSILON = 1e-6;

function tilesMatch(a: TileCoord, b: TileCoord): boolean {
  return (
    Math.abs(a.x - b.x) <= TARGET_MATCH_EPSILON && Math.abs(a.y - b.y) <= TARGET_MATCH_EPSILON
  );
}

/** Renderer-only idle park stroll state machine (placement stays unchanged). */
type IdleStrollState =
  | { readonly kind: "inactive" }
  | { readonly kind: "waiting"; readonly remainingMs: number; readonly cycle: number }
  | { readonly kind: "outbound"; readonly destination: TileCoord; readonly cycle: number }
  | { readonly kind: "pausing"; readonly remainingMs: number; readonly cycle: number }
  | { readonly kind: "returning"; readonly cycle: number };

interface MarkerNodes {
  readonly id: string;
  readonly container: Container;
  readonly sceneEntry: SceneEntry;
  readonly cueUnderlay: Graphics;
  readonly avatar: AvatarLayerNodes;
  readonly sprite: Sprite;
  readonly cueOverlay: Graphics;
  readonly badgeText: Text;
  readonly nameLabel: Text;
  readonly peersLabel: Text;
  name: string;
  state: WorldBot["state"];
  activity: WorldBot["activity"];
  placedTile: TileCoord;
  stroll: IdleStrollState;
  peersText: string | null;
  appearance: AvatarAppearance;
  metrics: AvatarVisualMetrics;
  cue: StateCueKind;
  badgeGlyph: string | null;
  fillColor: number;
  radius: number;
  worldScale: number;
  tween: TileTween;
  screen: ScreenPoint;
  labelRect: LabelRect;
  leaderFrom: ScreenPoint | null;
  leaderTo: ScreenPoint | null;
}

function applyMarkerWalkPose(nodes: MarkerNodes): void {
  const pose = computeWalkPose(nodes.tween, nodes.worldScale);
  const sign = pose.mirrorX ? -1 : 1;
  const absSpriteScale = Math.abs(nodes.sprite.scale.y);
  nodes.sprite.scale.x = sign * absSpriteScale;
  nodes.sprite.position.y = nodes.metrics.footY + pose.bobOffsetY;
  nodes.avatar.body.scale.x = sign;
  nodes.avatar.ears.scale.x = sign;
  nodes.avatar.head.scale.x = sign;
  nodes.avatar.hair.scale.x = sign;
  nodes.avatar.beard.scale.x = sign;
  nodes.avatar.body.position.y = pose.bobOffsetY;
  nodes.avatar.ears.position.y = pose.bobOffsetY;
  nodes.avatar.head.position.y = pose.bobOffsetY;
  nodes.avatar.hair.position.y = pose.bobOffsetY;
  nodes.avatar.beard.position.y = pose.bobOffsetY;
}

function collectBotOccupiedKeys(other: MarkerNodes, out: Set<string>): void {
  out.add(tileKey(other.placedTile));
  out.add(tileKey(other.tween.to));
  out.add(
    tileKey({
      x: Math.round(other.tween.current.x),
      y: Math.round(other.tween.current.y),
    }),
  );
  if (other.stroll.kind === "outbound") {
    out.add(tileKey(other.stroll.destination));
  }
}

interface LinkPair {
  readonly fromId: string;
  readonly toId: string;
}

const PARCEL_TRAVEL_CARRY_Z = 6;
const PARCEL_TRAVEL_BOB_AMPLITUDE = 2.5;
const PARCEL_TRAVEL_BOB_RAD_PER_MS = 0.008;
const MAX_PARCEL_ROUTE_CACHE_ENTRIES = 256;

interface ParcelNodes {
  readonly id: string;
  readonly container: Container;
  readonly shadow: Graphics;
  readonly box: Graphics;
  readonly sceneEntry: SceneEntry;
  worldScale: number;
}

function applyParcelPose(
  nodes: ParcelNodes,
  view: ParcelView,
  projection: GridProjection,
  feedStale: boolean,
  nowMs: number,
): void {
  const worldScale = worldScaleForProjection(projection);
  if (nodes.worldScale !== worldScale) {
    drawParcelSpriteLayers(nodes.shadow, nodes.box, projection);
    nodes.worldScale = worldScale;
  }

  const pos = tileToScreen(view.tile, projection);
  nodes.container.position.set(pos.x, pos.y);
  nodes.container.alpha = feedStale ? view.alpha * FEED_STALE_MARKER_ALPHA : view.alpha;
  nodes.sceneEntry.depthKey = depthSortKey({
    kind: "parcel",
    tile: view.tile,
    onCounter: view.phase === "counter",
  });

  if (view.phase === "counter") {
    const offsetY = -PARCEL_COUNTER_SURFACE_Z * worldScale;
    nodes.shadow.position.y = offsetY;
    nodes.box.position.y = offsetY;
  } else if (view.phase === "travel") {
    const bob =
      Math.abs(Math.sin(nowMs * PARCEL_TRAVEL_BOB_RAD_PER_MS)) * PARCEL_TRAVEL_BOB_AMPLITUDE;
    nodes.shadow.position.y = 0;
    nodes.box.position.y = -(PARCEL_TRAVEL_CARRY_Z + bob) * worldScale;
  } else {
    nodes.shadow.position.y = 0;
    nodes.box.position.y = 0;
  }
}

const LEGEND_ICON_RADIUS = 4.5;

const HUD_PANEL_X = 16;
const HUD_PANEL_Y = 16;
const HUD_PANEL_WIDTH = 264;
const HUD_ROW_HEIGHT = 24;
const HUD_PADDING = 12;
const HUD_HEADER_HEIGHT = 38;
const HUD_BANNER_TOP_GAP = 8;
const HUD_BANNER_PAD_X = 8;
const HUD_BANNER_PAD_Y = 7;

const TOWN_LOAD_WARNING_BANNER: StaleBannerModel = {
  title: "SAVED TOWN NOT LOADED",
  reason: "The saved town could not be loaded. Showing the default town.",
};

function legendStateKey(legend: readonly LegendEntry[]): string {
  return legend
    .map((entry) => `${entry.key}:${entry.count ?? (entry.active ? 1 : 0)}`)
    .join("|");
}

function staleBannerStateKey(banner: StaleBannerModel | null): string {
  return banner === null ? "" : `${banner.title}\0${banner.reason}`;
}

function estimateWrappedTextHeight(
  text: string,
  fontSize: number,
  lineHeight: number,
  maxWidth: number,
): number {
  const spaceWidth = fontSize * 0.35;
  let totalLines = 0;

  for (const paragraph of text.split("\n")) {
    const words = paragraph.trim().split(/\s+/).filter((word) => word.length > 0);
    if (words.length === 0) {
      totalLines += 1;
      continue;
    }

    let lineWidth = 0;
    let paragraphLines = 1;
    for (const word of words) {
      const wordWidth = estimateTextWidth(word, fontSize);
      if (lineWidth > 0 && lineWidth + spaceWidth + wordWidth <= maxWidth) {
        lineWidth += spaceWidth + wordWidth;
        continue;
      }
      if (lineWidth > 0) {
        paragraphLines += 1;
      }
      if (wordWidth > maxWidth) {
        paragraphLines += Math.ceil(wordWidth / maxWidth) - 1;
        lineWidth = wordWidth % maxWidth;
      } else {
        lineWidth = wordWidth;
      }
    }
    totalLines += paragraphLines;
  }

  return Math.max(1, totalLines) * lineHeight;
}

interface LegendCueDrawOptions {
  readonly cue: StateCueKind;
  readonly badgeGlyph: string | null;
  readonly fillColor: number;
  readonly radius: number;
}

interface AvatarCueDrawOptions {
  readonly cue: StateCueKind;
  readonly badgeGlyph: string | null;
  readonly fillColor: number;
  readonly radius: number;
  readonly metrics: AvatarVisualMetrics;
  readonly selected: boolean;
}

const MIN_HIT_HALF_WIDTH = 14;
const MIN_HIT_HALF_HEIGHT = 16;
const HIT_PADDING = 5;

function buildMarkerHitArea(metrics: AvatarVisualMetrics, radius: number): Rectangle {
  const halfW = Math.max(
    MIN_HIT_HALF_WIDTH,
    metrics.halfWidth + HIT_PADDING,
    radius + HIT_PADDING,
  );
  const minY = Math.min(-MIN_HIT_HALF_HEIGHT, metrics.topY - HIT_PADDING);
  const maxY = Math.max(MIN_HIT_HALF_HEIGHT, metrics.bottomY + HIT_PADDING);
  return new Rectangle(-halfW, minY, halfW * 2, maxY - minY);
}

interface BadgeDrawOptions {
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  readonly glyph: string;
  readonly fillColor: number;
  readonly strokeColor: number;
  readonly textColor: number;
}

function createBadgeText(): Text {
  const text = new Text({
    text: "",
    style: {
      fontFamily: "system-ui, -apple-system, sans-serif",
      fontSize: 9,
      fontWeight: "700",
      fill: LEGEND_BG_COLOR,
    },
  });
  text.label = "badge-text";
  text.anchor.set(0.5, 0.5);
  text.visible = false;
  return text;
}

function drawBaseDot(graphics: Graphics, radius: number, fillColor: number): void {
  graphics
    .circle(0, 0, radius)
    .fill(fillColor)
    .stroke({ color: MARKER_STROKE_COLOR, width: 1.5 });
}

function drawBadge(
  graphics: Graphics,
  badgeText: Text,
  options: BadgeDrawOptions,
): void {
  const { x, y, radius, glyph, fillColor, strokeColor, textColor } = options;
  const { radius: badgeRadius, fontSize } = computeBadgeSizing(radius);

  graphics
    .circle(x, y, badgeRadius)
    .fill(fillColor)
    .stroke({ color: strokeColor, width: 1.2 });

  badgeText.text = glyph;
  badgeText.style.fill = textColor;
  badgeText.style.fontSize = fontSize;
  badgeText.position.set(x, y);
  badgeText.visible = true;
}

function drawAvatarStateCue(
  cueUnderlay: Graphics,
  cueOverlay: Graphics,
  badgeText: Text,
  options: AvatarCueDrawOptions,
): void {
  const { cue, badgeGlyph, fillColor, radius, metrics, selected } = options;
  cueUnderlay.clear();
  cueOverlay.clear();
  badgeText.visible = false;
  badgeText.text = "";

  const baseRingRadius = Math.max(
    radius + Math.max(3, Math.round(radius * 0.22)),
    Math.ceil(metrics.outerExtent) + 3,
  );
  const ringWidth = radius >= 16 ? 2.5 : radius >= 7 ? 2 : 1.5;
  const badge = computeAvatarBadgeGeometry(metrics, radius);

  if (selected) {
    const selectionRadius = cue === "ring" ? baseRingRadius + 4 : baseRingRadius;
    cueUnderlay
      .circle(0, 0, selectionRadius)
      .stroke({ color: MARKER_STROKE_COLOR, width: ringWidth, alpha: 0.95 });
  }

  switch (cue) {
    case "ring": {
      cueUnderlay.circle(0, 0, baseRingRadius).stroke({ color: fillColor, width: ringWidth });
      return;
    }
    case "badge-alert": {
      if (badgeGlyph !== null) {
        drawBadge(cueOverlay, badgeText, {
          x: badge.x,
          y: badge.y,
          radius,
          glyph: badgeGlyph,
          fillColor,
          strokeColor: LEGEND_BG_COLOR,
          textColor: LEGEND_BG_COLOR,
        });
      }
      return;
    }
    case "sleep": {
      if (badgeGlyph !== null) {
        drawBadge(cueOverlay, badgeText, {
          x: badge.x,
          y: badge.y,
          radius,
          glyph: badgeGlyph,
          fillColor: LEGEND_BG_COLOR,
          strokeColor: MARKER_STROKE_COLOR,
          textColor: LABEL_TEXT_COLOR,
        });
      }
      return;
    }
    case "linked":
    case "plain":
    case "dimmed":
      return;
    default: {
      const unreachable: never = cue;
      throw new Error(`Unhandled state cue: ${String(unreachable)}`);
    }
  }
}

function drawLegendStateCue(
  graphics: Graphics,
  badgeText: Text,
  options: LegendCueDrawOptions,
): void {
  const { cue, badgeGlyph, fillColor, radius } = options;
  graphics.clear();
  badgeText.visible = false;
  badgeText.text = "";
  const badgeOffset = Math.round(radius * 0.85);

  switch (cue) {
    case "ring": {
      drawBaseDot(graphics, radius, fillColor);
      const ringRadius = radius + Math.max(2.5, Math.round(radius * 0.3));
      const ringWidth = radius >= 7 ? 2 : 1.5;
      graphics.circle(0, 0, ringRadius).stroke({ color: fillColor, width: ringWidth });
      return;
    }
    case "linked": {
      const miniRadius = Math.max(2.5, radius * 0.68);
      const halfSpan = Math.max(4, radius);
      graphics
        .moveTo(-halfSpan, 0)
        .lineTo(halfSpan, 0)
        .stroke({ color: COLLAB_LINK_COLOR, width: 2 })
        .circle(-halfSpan, 0, miniRadius)
        .fill(fillColor)
        .stroke({ color: MARKER_STROKE_COLOR, width: 1.2 })
        .circle(halfSpan, 0, miniRadius)
        .fill(fillColor)
        .stroke({ color: MARKER_STROKE_COLOR, width: 1.2 });
      return;
    }
    case "badge-alert": {
      drawBaseDot(graphics, radius, fillColor);
      if (badgeGlyph !== null) {
        drawBadge(graphics, badgeText, {
          x: badgeOffset,
          y: -badgeOffset,
          radius,
          glyph: badgeGlyph,
          fillColor,
          strokeColor: LEGEND_BG_COLOR,
          textColor: LEGEND_BG_COLOR,
        });
      }
      return;
    }
    case "sleep": {
      drawBaseDot(graphics, radius, fillColor);
      if (badgeGlyph !== null) {
        drawBadge(graphics, badgeText, {
          x: badgeOffset,
          y: -badgeOffset,
          radius,
          glyph: badgeGlyph,
          fillColor: LEGEND_BG_COLOR,
          strokeColor: MARKER_STROKE_COLOR,
          textColor: LABEL_TEXT_COLOR,
        });
      }
      return;
    }
    case "plain":
    case "dimmed": {
      drawBaseDot(graphics, radius, fillColor);
      return;
    }
    default: {
      const unreachable: never = cue;
      throw new Error(`Unhandled state cue: ${String(unreachable)}`);
    }
  }
}

const DOUBLE_TAP_MAX_MS = 320;
const DOUBLE_TAP_MAX_DIST_PX = 16;
const EDIT_GHOST_VALID_STROKE = 0x4ade80;
const EDIT_GHOST_INVALID_STROKE = 0xf87171;
const EDIT_REASON_MAX_WIDTH = 260;
const EDIT_REASON_PAD_X = 8;
const EDIT_REASON_PAD_Y = 5;
const EDIT_REASON_GAP_Y = 8;
const EDIT_PANEL_RESERVE_RIGHT = 312;
const USAGE_TOOLTIP_PAD_X = 10;
const USAGE_TOOLTIP_PAD_Y = 7;
const USAGE_TOOLTIP_LINE_GAP = 3;
const USAGE_TOOLTIP_GAP_Y = 10;

function usageVaultStateKey(state: UsageVaultDisplayState): string {
  return state.kind === "unknown"
    ? "unknown"
    : `known:${state.visibleCoins}:${state.nearEmpty ? 1 : 0}`;
}

interface GroundDragState {
  readonly startX: number;
  readonly startY: number;
  lastX: number;
  lastY: number;
  moved: boolean;
  readonly editClickTile: TileCoord | null;
}

interface EditDragStrokeState {
  active: boolean;
  lastTileKey: string | null;
}

interface BotPressState {
  readonly startX: number;
  readonly startY: number;
  dragged: boolean;
}

interface EmptyTapRecord {
  readonly timeMs: number;
  readonly x: number;
  readonly y: number;
}

function translateMarkerOverlay(nodes: MarkerNodes, dx: number, dy: number): void {
  nodes.labelRect = {
    x: nodes.labelRect.x + dx,
    y: nodes.labelRect.y + dy,
    width: nodes.labelRect.width,
    height: nodes.labelRect.height,
  };
  if (nodes.leaderFrom !== null && nodes.leaderTo !== null) {
    nodes.leaderFrom = { x: nodes.leaderFrom.x + dx, y: nodes.leaderFrom.y + dy };
    nodes.leaderTo = { x: nodes.leaderTo.x + dx, y: nodes.leaderTo.y + dy };
  }
}

function scaleAvatarMetrics(metrics: AvatarVisualMetrics, zoom: number): AvatarVisualMetrics {
  if (zoom === 1) {
    return metrics;
  }
  return {
    footY: metrics.footY * zoom,
    topY: metrics.topY * zoom,
    bottomY: metrics.bottomY * zoom,
    halfWidth: metrics.halfWidth * zoom,
    outerExtent: metrics.outerExtent * zoom,
  };
}

function isCanvasPointerEvent(event: FederatedPointerEvent): boolean {
  const nativeEvent: { readonly target?: EventTarget | null } | null | undefined =
    event.nativeEvent;
  if (nativeEvent === undefined || nativeEvent === null) {
    return true;
  }
  const target: unknown = nativeEvent.target;
  if (typeof HTMLCanvasElement !== "undefined" && target instanceof HTMLCanvasElement) {
    return true;
  }
  return (
    typeof target === "object" &&
    target !== null &&
    "tagName" in target &&
    typeof target.tagName === "string" &&
    target.tagName.toUpperCase() === "CANVAS"
  );
}

/** Pixi 8 renderer for the isometric town environment, depth-sorted scene, bot markers, and state legend. */
export class WorldRenderer {
  private readonly layout: WorldLayout;
  private readonly townMap: TownMap | null;
  private readonly benchSeatKeys: ReadonlySet<string>;
  private readonly root: Container;
  private readonly floorLayer: Container;
  private readonly floorGraphics: Graphics;
  private readonly linkLayer: Graphics;
  private readonly sceneLayer: Container;
  private readonly leaderLayer: Graphics;
  private readonly signLayer: Container;
  private readonly labelLayer: Container;
  private readonly hudLayer: Container;
  private readonly hudPanel: Graphics;
  private readonly hudTitle: Text;
  private readonly hudUpdatedText: Text;
  private readonly hudLegendRowsLayer: Container;
  private readonly hudBannerLayer: Container;
  private readonly editOverlayLayer: Container;
  private readonly editGhostWorldLayer: Container;
  private readonly editGhostGraphics: Graphics;
  private readonly editReasonLayer: Container;
  private readonly editReasonBg: Graphics;
  private readonly editReasonText: Text;
  private readonly usageTooltipLayer: Container;
  private readonly usageTooltipBg: Graphics;
  private readonly usageTooltipPercentText: Text;
  private readonly usageTooltipResetText: Text;
  private environmentEntries: SceneEntry[] = [];
  private packagePileNodes: Graphics[] = [];
  private packagePileLevel: PackagePileLevel = 0;
  private usageVaultNodes: Graphics[] = [];
  private usageVaultState: UsageVaultDisplayState = { kind: "unknown" };
  private hoveredVaultRoom: CompiledRoomDef | null = null;
  private sceneEntries: SceneEntry[] = [];
  private readonly markerNodes = new Map<string, MarkerNodes>();
  private orderedMarkers: MarkerNodes[] = [];
  private readonly parcelNodes = new Map<string, ParcelNodes>();
  private readonly parcelRouteCache: ParcelRouteCache = new Map();
  private placedByBotId: ReadonlyMap<string, TileCoord> = new Map();
  private activeLinks: readonly LinkPair[] = [];
  private currentNowMs = 0;
  private parcelNextUpdateAtMs: number | null = null;
  private ticker: Ticker | null;
  private readonly onSelectBot: ((bot: EditableBot | null) => void) | null;
  private readonly spriteCache: AvatarSpriteCache;
  private readonly ownsSpriteCache: boolean;
  private readonly unsubscribeSpriteLoad: () => void;
  private selectedBotId: string | null = null;
  private baseProjection: GridProjection;
  private viewProjection: GridProjection;
  private worldBounds: WorldBounds;
  private camera: CameraState = DEFAULT_CAMERA_STATE;
  private groundDrag: GroundDragState | null = null;
  private botPress: BotPressState | null = null;
  private suppressNextTap = false;
  private lastEmptyTap: EmptyTapRecord | null = null;
  private homeOwnersByRoomId: ReadonlyMap<string, HomeOwnerLabel>;
  private lastHomeOwnersKey: string;
  private zoneLabels: readonly ZoneLabelModel[];
  private viewportWidth = 960;
  private viewportHeight = 640;
  private lastSnapshot: WorldSnapshot | null = null;
  private lastUpdatedAgoText = "";
  private lastLegendKey: string | null = null;
  private lastBannerKey: string | null = null;
  private lastStaleBanner: StaleBannerModel | null = null;
  private lastHudFeedStale: boolean | null = null;
  private townLoadWarning = false;
  private lastHudTownLoadWarning = false;
  private feedStale = false;
  private editMode = false;
  private editGhost: EditGhostOverlay | null = null;
  private editPointerHandlers: EditPointerHandlers | null = null;
  private readonly editDragStroke: EditDragStrokeState;
  private readonly onTick = (ticker: Ticker): void => {
    this.advanceMotion(ticker.deltaMS);
  };
  private readonly onRootPointerDown = (event: FederatedPointerEvent): void => {
    if (this.editMode) {
      if (!isCanvasPointerEvent(event)) {
        this.editPointerHandlers?.onHoverTile(null);
        return;
      }
      if (event.button === 1 || event.button === 2 || (event.button === 0 && event.shiftKey)) {
        this.suppressNextTap = false;
        this.botPress = null;
        this.groundDrag = {
          startX: event.global.x,
          startY: event.global.y,
          lastX: event.global.x,
          lastY: event.global.y,
          moved: false,
          editClickTile: null,
        };
        return;
      }
      if (event.button !== 0) {
        return;
      }
      const picked = this.pickTileAt(event.global);
      this.editPointerHandlers?.onHoverTile(picked);
      if (picked !== null && this.editPointerHandlers?.shouldDragPaintTile(picked)) {
        this.editDragStroke.active = true;
        this.editDragStroke.lastTileKey = tileKey(picked);
        this.editPointerHandlers.onDragTile(picked);
        return;
      }
      this.suppressNextTap = false;
      this.botPress = null;
      this.groundDrag = {
        startX: event.global.x,
        startY: event.global.y,
        lastX: event.global.x,
        lastY: event.global.y,
        moved: false,
        editClickTile: picked,
      };
      return;
    }
    if (event.button !== 0) {
      return;
    }
    this.suppressNextTap = false;
    this.botPress = null;
    this.groundDrag = {
      startX: event.global.x,
      startY: event.global.y,
      lastX: event.global.x,
      lastY: event.global.y,
      moved: false,
      editClickTile: null,
    };
  };
  private readonly onRootPointerMove = (event: FederatedPointerEvent): void => {
    const x = event.global.x;
    const y = event.global.y;
    if (this.editMode && this.groundDrag === null) {
      if (!isCanvasPointerEvent(event)) {
        this.editPointerHandlers?.onHoverTile(null);
        return;
      }
      const picked = this.pickTileAt(event.global);
      this.editPointerHandlers?.onHoverTile(picked);
      if (this.editDragStroke.active && picked !== null) {
        const key = tileKey(picked);
        if (key !== this.editDragStroke.lastTileKey) {
          this.editDragStroke.lastTileKey = key;
          this.editPointerHandlers?.onDragTile(picked);
        }
      }
      return;
    }
    if (this.botPress !== null) {
      if (
        !this.botPress.dragged &&
        Math.hypot(x - this.botPress.startX, y - this.botPress.startY) >= DRAG_THRESHOLD_PX
      ) {
        this.botPress.dragged = true;
      }
      return;
    }
    if (this.groundDrag === null) {
      if (!isCanvasPointerEvent(event)) {
        this.setHoveredVaultRoom(null);
      } else {
        this.setHoveredVaultRoom(this.findUsageVaultRoomAtTile(this.pickTileAt(event.global)));
      }
      return;
    }
    if (!this.groundDrag.moved) {
      if (Math.hypot(x - this.groundDrag.startX, y - this.groundDrag.startY) < DRAG_THRESHOLD_PX) {
        return;
      }
      this.groundDrag.moved = true;
      this.lastEmptyTap = null;
      this.setHoveredVaultRoom(null);
      this.root.cursor = "grabbing";
      this.panBy(x - this.groundDrag.startX, y - this.groundDrag.startY);
      this.groundDrag.lastX = x;
      this.groundDrag.lastY = y;
      return;
    }
    const dx = x - this.groundDrag.lastX;
    const dy = y - this.groundDrag.lastY;
    this.groundDrag.lastX = x;
    this.groundDrag.lastY = y;
    if (dx !== 0 || dy !== 0) {
      this.panBy(dx, dy);
    }
  };
  private readonly onRootPointerEnd = (event: FederatedPointerEvent): void => {
    if (this.editDragStroke.active) {
      this.editDragStroke.active = false;
      this.editDragStroke.lastTileKey = null;
    }
    if (this.groundDrag !== null) {
      const drag = this.groundDrag;
      this.groundDrag = null;
      this.root.cursor = "default";
      if (drag.moved) {
        this.suppressNextTap = true;
      } else if (this.editMode && drag.editClickTile !== null) {
        this.suppressNextTap = true;
        this.editPointerHandlers?.onClickTile(drag.editClickTile);
      }
    }
    if (this.botPress !== null) {
      const moved =
        this.botPress.dragged ||
        Math.hypot(event.global.x - this.botPress.startX, event.global.y - this.botPress.startY) >=
          DRAG_THRESHOLD_PX;
      if (moved) {
        this.suppressNextTap = true;
      }
      this.botPress = null;
    }
  };
  private readonly onRootPointerLeave = (): void => {
    this.setHoveredVaultRoom(null);
    if (this.editMode && !this.editDragStroke.active) {
      this.editPointerHandlers?.onHoverTile(null);
    }
  };
  private readonly onBackgroundTap = (event: FederatedPointerEvent): void => {
    if (this.editMode) {
      return;
    }
    if (this.suppressNextTap) {
      this.suppressNextTap = false;
      return;
    }
    this.clearSelection();
    const tapX = event.global.x;
    const tapY = event.global.y;
    const tapTime = event.timeStamp > 0 ? event.timeStamp : Date.now();
    const isDoubleTap =
      event.detail >= 2 ||
      (this.lastEmptyTap !== null &&
        tapTime - this.lastEmptyTap.timeMs <= DOUBLE_TAP_MAX_MS &&
        Math.hypot(tapX - this.lastEmptyTap.x, tapY - this.lastEmptyTap.y) <=
          DOUBLE_TAP_MAX_DIST_PX);
    if (isDoubleTap) {
      this.lastEmptyTap = null;
      this.resetCamera();
      return;
    }
    this.lastEmptyTap = { timeMs: tapTime, x: tapX, y: tapY };
  };
  private readonly onSpriteBodyLoaded = (bodyId: AvatarBodyId): void => {
    let updated = false;
    for (const nodes of this.markerNodes.values()) {
      if (formatAvatarBodyId(nodes.appearance) !== bodyId) {
        continue;
      }
      nodes.metrics = applyAvatarVisual(
        nodes.avatar,
        nodes.sprite,
        nodes.appearance,
        nodes.radius,
        this.spriteCache,
        nodes.worldScale,
      );
      nodes.container.hitArea = buildMarkerHitArea(nodes.metrics, nodes.radius);
      applyMarkerWalkPose(nodes);
      this.redrawMarkerCue(nodes);
      updated = true;
    }
    if (updated) {
      this.syncSceneWithLabelLayout();
    }
  };

  constructor(
    stage: Container,
    layout: WorldLayout = DEFAULT_WORLD_LAYOUT,
    ticker?: Ticker,
    onSelectBot?: (bot: EditableBot | null) => void,
    spriteCache?: AvatarSpriteCache,
    sharedEditDragStroke?: EditDragStrokeState,
  ) {
    this.layout = layout;
    this.editDragStroke = sharedEditDragStroke ?? { active: false, lastTileKey: null };
    this.townMap = layout.townMap ?? null;
    this.benchSeatKeys = new Set(
      this.townMap !== null
        ? this.townMap.slots
            .filter((slot) => slot.kind === "bench-seat")
            .map((slot) => tileKey(slot.tile))
        : layout.loungeSpots.map(tileKey),
    );
    this.ticker = ticker ?? null;
    this.onSelectBot = onSelectBot ?? null;
    this.ownsSpriteCache = spriteCache === undefined;
    this.spriteCache = spriteCache ?? createAvatarSpriteCache();
    this.unsubscribeSpriteLoad = this.spriteCache.onBodyLoaded(this.onSpriteBodyLoaded);
    this.baseProjection = fitGridProjection(
      layout.cols,
      layout.rows,
      this.viewportWidth,
      this.viewportHeight,
    );
    this.worldBounds = computeGridWorldBounds(layout.cols, layout.rows, this.baseProjection);
    this.viewProjection = applyCameraToProjection(this.baseProjection, this.camera);
    this.homeOwnersByRoomId = resolveHomeOwnersByRoomId(this.townMap, null);
    this.lastHomeOwnersKey = homeOwnersStateKey(this.homeOwnersByRoomId);
    this.zoneLabels = this.computeZoneLabels();

    this.root = new Container({ label: "world-root" });
    this.floorLayer = new Container({ label: "floor-layer" });
    this.floorGraphics = new Graphics({ label: "floors" });
    this.floorLayer.addChild(this.floorGraphics);
    this.linkLayer = new Graphics({ label: "link-layer" });
    this.sceneLayer = new Container({ label: "scene-layer" });
    this.leaderLayer = new Graphics({ label: "leader-layer" });
    this.signLayer = new Container({ label: "sign-layer" });
    this.labelLayer = new Container({ label: "label-layer" });
    this.hudLayer = new Container({ label: "hud-layer" });

    this.hudPanel = new Graphics();
    this.hudTitle = new Text({
      text: "BOT WORLD",
      style: {
        fontFamily: "system-ui, -apple-system, sans-serif",
        fontSize: 11,
        fontWeight: "700",
        letterSpacing: 1.2,
        fill: ZONE_LABEL_COLOR,
      },
    });
    this.hudTitle.position.set(HUD_PANEL_X + HUD_PADDING, HUD_PANEL_Y + HUD_PADDING);

    this.hudUpdatedText = new Text({
      text: "",
      style: {
        fontFamily: "system-ui, -apple-system, sans-serif",
        fontSize: 11,
        fill: ZONE_LABEL_COLOR,
      },
    });
    this.hudUpdatedText.position.set(HUD_PANEL_X + HUD_PADDING, HUD_PANEL_Y + HUD_PADDING + 16);

    this.hudLegendRowsLayer = new Container();
    this.hudBannerLayer = new Container();
    this.hudLayer.addChild(
      this.hudPanel,
      this.hudTitle,
      this.hudUpdatedText,
      this.hudLegendRowsLayer,
      this.hudBannerLayer,
    );

    this.editOverlayLayer = new Container({ label: "edit-overlay-layer" });
    this.editGhostWorldLayer = new Container({ label: "edit-ghost-world" });
    this.editGhostGraphics = new Graphics({ label: "edit-ghost" });
    this.editGhostWorldLayer.addChild(this.editGhostGraphics);
    this.editReasonLayer = new Container({ label: "edit-reason" });
    this.editReasonBg = new Graphics({ label: "edit-reason-bg" });
    this.editReasonText = new Text({
      text: "",
      style: {
        fontFamily: "system-ui, -apple-system, sans-serif",
        fontSize: 11,
        lineHeight: 14,
        fontWeight: "600",
        fill: LABEL_TEXT_COLOR,
        wordWrap: true,
        wordWrapWidth: EDIT_REASON_MAX_WIDTH - EDIT_REASON_PAD_X * 2,
      },
    });
    this.editReasonLayer.addChild(this.editReasonBg, this.editReasonText);
    this.editReasonLayer.visible = false;
    this.editOverlayLayer.addChild(this.editGhostWorldLayer, this.editReasonLayer);

    this.usageTooltipLayer = new Container({ label: "usage-tooltip" });
    this.usageTooltipBg = new Graphics({ label: "usage-tooltip-bg" });
    this.usageTooltipPercentText = new Text({
      text: "",
      style: {
        fontFamily: "system-ui, -apple-system, sans-serif",
        fontSize: 11,
        fontWeight: "600",
        fill: LABEL_TEXT_COLOR,
      },
    });
    this.usageTooltipPercentText.label = "usage-tooltip-percent";
    this.usageTooltipResetText = new Text({
      text: "",
      style: {
        fontFamily: "system-ui, -apple-system, sans-serif",
        fontSize: 10,
        fontWeight: "500",
        fill: ZONE_LABEL_COLOR,
      },
    });
    this.usageTooltipResetText.label = "usage-tooltip-reset";
    this.usageTooltipLayer.addChild(
      this.usageTooltipBg,
      this.usageTooltipPercentText,
      this.usageTooltipResetText,
    );
    this.usageTooltipLayer.visible = false;

    this.root.addChild(
      this.floorLayer,
      this.linkLayer,
      this.sceneLayer,
      this.leaderLayer,
      this.signLayer,
      this.labelLayer,
      this.hudLayer,
      this.usageTooltipLayer,
      this.editOverlayLayer,
    );
    this.root.eventMode = "static";
    this.root.hitArea = new Rectangle(0, 0, this.viewportWidth, this.viewportHeight);
    this.root.on("pointerdown", this.onRootPointerDown);
    this.root.on("pointermove", this.onRootPointerMove);
    this.root.on("pointerup", this.onRootPointerEnd);
    this.root.on("pointerupoutside", this.onRootPointerEnd);
    this.root.on("pointercancel", this.onRootPointerEnd);
    this.root.on("pointerleave", this.onRootPointerLeave);
    this.root.on("pointertap", this.onBackgroundTap);
    stage.addChild(this.root);
    this.rebuildStaticEnvironment();
    this.applyWorldLayerTransform();
    if (this.ticker !== null) {
      this.ticker.add(this.onTick);
    }
  }

  /** Returns the current camera zoom and pan state. */
  getCamera(): CameraState {
    return this.camera;
  }

  /** Returns the current fitted base projection before interactive camera pan/zoom. */
  getBaseProjection(): GridProjection {
    return this.baseProjection;
  }

  /**
   * Re-applies a camera from a previous layout/base projection onto this renderer's
   * current layout and viewport, preserving zoom and centered tile (or exact pan when
   * the base projection did not change).
   */
  carryCameraFrom(
    previousCamera: CameraState,
    previousBaseProjection: GridProjection,
  ): void {
    const viewport = this.getViewportSize();
    const nextCamera = rebaseCameraOnResize({
      camera: previousCamera,
      previousBaseProjection,
      nextBaseProjection: this.baseProjection,
      previousViewport: viewport,
      nextViewport: viewport,
      nextBounds: this.worldBounds,
    });
    this.setCamera(nextCamera);
  }

  /** Zooms the camera by multiplicative `factor` about `screenPoint`, re-laying out screen-space overlays. */
  zoomAt(factor: number, screenPoint: ScreenPoint): void {
    const nextCamera = zoomCameraAtPoint(
      this.camera,
      factor,
      screenPoint,
      this.worldBounds,
      this.getViewportSize(),
    );
    this.setCamera(nextCamera);
  }

  /** Pans the camera by `(deltaX, deltaY)` screen pixels, clamped so the map stays on screen. */
  panBy(deltaX: number, deltaY: number): void {
    const nextCamera = panCameraBy(
      this.camera,
      deltaX,
      deltaY,
      this.worldBounds,
      this.getViewportSize(),
    );
    this.setCamera(nextCamera);
  }

  /** Resets the camera back to the default fitted view (`zoom = 1, pan = 0`). */
  resetCamera(): void {
    this.setCamera(DEFAULT_CAMERA_STATE);
  }

  resize(width: number, height: number): void {
    const previousViewport = this.getViewportSize();
    const previousBaseProjection = this.baseProjection;

    this.viewportWidth = Math.max(1, width);
    this.viewportHeight = Math.max(1, height);
    const nextViewport = this.getViewportSize();

    this.root.hitArea = new Rectangle(0, 0, this.viewportWidth, this.viewportHeight);
    this.baseProjection = fitGridProjection(
      this.layout.cols,
      this.layout.rows,
      this.viewportWidth,
      this.viewportHeight,
    );
    this.worldBounds = computeGridWorldBounds(
      this.layout.cols,
      this.layout.rows,
      this.baseProjection,
    );
    this.camera = rebaseCameraOnResize({
      camera: this.camera,
      previousBaseProjection,
      nextBaseProjection: this.baseProjection,
      previousViewport,
      nextViewport,
      nextBounds: this.worldBounds,
    });
    this.viewProjection = applyCameraToProjection(this.baseProjection, this.camera);
    this.zoneLabels = this.computeZoneLabels();
    this.rebuildStaticEnvironment();
    this.applyWorldLayerTransform();
    this.redrawEditGhost();
    this.redrawUsageTooltip();
    if (this.lastSnapshot !== null) {
      this.render(this.lastSnapshot, this.currentNowMs);
    }
  }

  /** Picks the discrete map tile under `screenPoint` via the camera's `screenToTile`. */
  private pickTileAt(screenPoint: ScreenPoint): TileCoord | null {
    return pickTileAtScreen(screenPoint, this.baseProjection, this.camera, {
      cols: this.layout.cols,
      rows: this.layout.rows,
    });
  }

  /** Registers pointer callbacks for map-edit mode. */
  setEditPointerHandlers(handlers: EditPointerHandlers | null): void {
    this.editPointerHandlers = handlers;
  }

  /** Ends any active edit path paint/erase drag stroke. */
  endEditDrag(): void {
    this.editDragStroke.active = false;
    this.editDragStroke.lastTileKey = null;
  }

  /** Draws or clears the live map-edit ghost footprint and invalid reason pill. */
  setEditGhost(ghost: EditGhostOverlay | null): void {
    this.editGhost = ghost;
    this.redrawEditGhost();
  }

  /** Toggles map-edit mode: disables bot selection while keeping bots moving underneath. */
  setEditMode(enabled: boolean): void {
    if (this.editMode === enabled) {
      return;
    }
    this.editMode = enabled;
    this.botPress = null;
    this.groundDrag = null;
    if (enabled) {
      this.clearSelection();
      this.setHoveredVaultRoom(null);
    } else {
      this.endEditDrag();
      this.setEditGhost(null);
    }
    for (const nodes of this.markerNodes.values()) {
      nodes.container.eventMode = enabled ? "none" : "static";
      nodes.container.cursor = enabled ? "default" : "pointer";
    }
  }

  /** Highlights (or clears) the selected bot marker without re-invoking `onSelectBot`. */
  setSelectedBotId(botId: string | null): void {
    if (this.selectedBotId === botId) {
      return;
    }
    const previousId = this.selectedBotId;
    this.selectedBotId = botId;
    if (previousId !== null) {
      const prevNodes = this.markerNodes.get(previousId);
      if (prevNodes !== undefined) {
        this.redrawMarkerCue(prevNodes);
      }
    }
    if (botId !== null) {
      const nextNodes = this.markerNodes.get(botId);
      if (nextNodes !== undefined) {
        this.redrawMarkerCue(nextNodes);
      }
    }
  }

  render(snapshot: WorldSnapshot, nowMs: number = Date.now()): void {
    const nextHomeOwners = resolveHomeOwnersByRoomId(this.townMap, snapshot.bots);
    const nextHomeOwnersKey = homeOwnersStateKey(nextHomeOwners);
    if (nextHomeOwnersKey !== this.lastHomeOwnersKey) {
      this.homeOwnersByRoomId = nextHomeOwners;
      this.lastHomeOwnersKey = nextHomeOwnersKey;
      this.zoneLabels = this.computeZoneLabels();
      drawZoneSigns(this.signLayer, this.zoneLabels);
    }

    const view = buildWorldViewModel(
      snapshot,
      this.layout,
      this.viewProjection,
      nowMs,
      this.zoneLabels,
    );
    this.lastSnapshot = snapshot;
    this.currentNowMs = nowMs;
    this.feedStale = view.feedStale;
    this.placedByBotId = new Map(view.markers.map((marker) => [marker.id, marker.tile]));
    this.activeLinks = view.links.map((link) => ({ fromId: link.fromId, toId: link.toId }));
    if (snapshot.packages.length === 0 || this.parcelRouteCache.size > MAX_PARCEL_ROUTE_CACHE_ENTRIES) {
      this.parcelRouteCache.clear();
    }
    this.parcelNextUpdateAtMs =
      this.townMap !== null
        ? nextParcelUpdateAt({
            packages: snapshot.packages,
            bots: snapshot.bots,
            placements: this.placedByBotId,
            townMap: this.townMap,
            views: view.parcelViews,
            now: nowMs,
          })
        : null;
    this.linkLayer.alpha = view.feedStale ? FEED_STALE_MARKER_ALPHA : 1;
    this.reconcileMarkers(view.markers);
    this.reconcileParcels(view.parcelViews, nowMs);
    this.syncPackagePile(view.packagesInFlight);
    this.syncUsageVault(snapshot.usage ?? null, nowMs);
    this.syncSceneWithLabelLayout();
    this.drawLegend(view);
  }

  /** Refreshes the `"updated Ns ago"` HUD text and usage vault reset state in place. */
  refreshClock(nowMs: number = Date.now()): void {
    if (this.lastSnapshot === null) {
      return;
    }
    this.currentNowMs = nowMs;
    this.syncUsageVault(this.lastSnapshot.usage ?? null, nowMs);
    const updatedAgoText = formatUpdatedAgo(this.lastSnapshot.generatedAt, nowMs);
    if (updatedAgoText === this.lastUpdatedAgoText) {
      return;
    }
    this.lastUpdatedAgoText = updatedAgoText;
    this.hudUpdatedText.text = updatedAgoText;
  }

  /** Shows or hides the non-blocking legend warning when the saved town could not be loaded. */
  setTownLoadWarning(visible: boolean): void {
    if (this.townLoadWarning === visible) {
      return;
    }
    this.townLoadWarning = visible;
    if (this.lastSnapshot !== null) {
      this.lastHudTownLoadWarning = visible;
      this.rebuildPanelAndBanner(this.lastStaleBanner, this.feedStale);
    }
  }

  destroy(): void {
    this.unsubscribeSpriteLoad();
    if (this.ticker !== null) {
      this.ticker.remove(this.onTick);
      this.ticker = null;
    }
    this.root.off("pointerdown", this.onRootPointerDown);
    this.root.off("pointermove", this.onRootPointerMove);
    this.root.off("pointerup", this.onRootPointerEnd);
    this.root.off("pointerupoutside", this.onRootPointerEnd);
    this.root.off("pointercancel", this.onRootPointerEnd);
    this.root.off("pointerleave", this.onRootPointerLeave);
    this.root.off("pointertap", this.onBackgroundTap);
    this.editGhost = null;
    this.editPointerHandlers = null;
    this.selectedBotId = null;
    this.groundDrag = null;
    this.botPress = null;
    this.suppressNextTap = false;
    this.lastEmptyTap = null;
    this.environmentEntries = [];
    this.packagePileNodes = [];
    this.packagePileLevel = 0;
    this.usageVaultNodes = [];
    this.usageVaultState = { kind: "unknown" };
    this.hoveredVaultRoom = null;
    this.sceneEntries = [];
    this.markerNodes.clear();
    this.orderedMarkers = [];
    this.parcelNodes.clear();
    this.parcelRouteCache.clear();
    this.placedByBotId = new Map();
    this.activeLinks = [];
    this.currentNowMs = 0;
    this.parcelNextUpdateAtMs = null;
    this.root.removeFromParent();
    this.root.destroy({ children: true });
    if (this.ownsSpriteCache) {
      this.spriteCache.destroy();
    }
  }

  private getViewportSize(): ViewportSize {
    return { width: this.viewportWidth, height: this.viewportHeight };
  }

  private computeZoneLabels(): readonly ZoneLabelModel[] {
    return buildZoneLabels(
      this.layout,
      this.viewProjection,
      this.getViewportSize(),
      this.homeOwnersByRoomId,
    );
  }

  private applyWorldLayerTransform(): void {
    this.floorLayer.position.set(this.camera.panX, this.camera.panY);
    this.floorLayer.scale.set(this.camera.zoom, this.camera.zoom);
    this.sceneLayer.position.set(this.camera.panX, this.camera.panY);
    this.sceneLayer.scale.set(this.camera.zoom, this.camera.zoom);
    this.editGhostWorldLayer.position.set(this.camera.panX, this.camera.panY);
    this.editGhostWorldLayer.scale.set(this.camera.zoom, this.camera.zoom);
  }

  private redrawEditGhost(): void {
    this.editGhostGraphics.clear();
    this.editReasonBg.clear();
    this.editReasonLayer.visible = false;

    const ghost = this.editGhost;
    if (ghost === null || ghost.rect.width <= 0 || ghost.rect.height <= 0) {
      return;
    }

    const { rect, valid, reason } = ghost;
    const north = tileDiamondPoints({ x: rect.x, y: rect.y }, this.baseProjection)[0];
    const east = tileDiamondPoints(
      { x: rect.x + rect.width - 1, y: rect.y },
      this.baseProjection,
    )[1];
    const south = tileDiamondPoints(
      { x: rect.x + rect.width - 1, y: rect.y + rect.height - 1 },
      this.baseProjection,
    )[2];
    const west = tileDiamondPoints(
      { x: rect.x, y: rect.y + rect.height - 1 },
      this.baseProjection,
    )[3];

    const invZoom = 1 / Math.max(0.05, this.camera.zoom);
    const fillColor = valid ? STATE_COLORS.idle : STATE_COLORS["feed-stale"];
    const strokeColor = valid ? EDIT_GHOST_VALID_STROKE : EDIT_GHOST_INVALID_STROKE;

    this.editGhostGraphics
      .poly([north.x, north.y, east.x, east.y, south.x, south.y, west.x, west.y])
      .fill({ color: fillColor, alpha: valid ? 0.28 : 0.3 })
      .stroke({ color: strokeColor, width: 2 * invZoom, alpha: 0.95 });

    if (!valid) {
      this.editGhostGraphics
        .moveTo(north.x, north.y)
        .lineTo(south.x, south.y)
        .moveTo(west.x, west.y)
        .lineTo(east.x, east.y)
        .stroke({ color: strokeColor, width: 1.5 * invZoom, alpha: 0.7 });
    }

    if (!valid && reason !== null && reason.trim().length > 0) {
      const text = reason.trim();
      const maxTextWidth = EDIT_REASON_MAX_WIDTH - EDIT_REASON_PAD_X * 2;
      const estimatedLineWidth = Math.min(maxTextWidth, estimateTextWidth(text, 11));
      const textHeight = estimateWrappedTextHeight(text, 11, 14, maxTextWidth);
      const boxWidth = Math.max(80, estimatedLineWidth + EDIT_REASON_PAD_X * 2);
      const boxHeight = textHeight + EDIT_REASON_PAD_Y * 2;

      const northScreen = worldToScreen(north, this.camera);
      const southScreen = worldToScreen(south, this.camera);
      const maxRight =
        this.viewportWidth >= 640
          ? Math.max(12, this.viewportWidth - EDIT_PANEL_RESERVE_RIGHT - boxWidth)
          : Math.max(12, this.viewportWidth - boxWidth - 12);
      const boxX = Math.min(maxRight, Math.max(12, northScreen.x - boxWidth / 2));
      const preferredY = northScreen.y - boxHeight - EDIT_REASON_GAP_Y;
      const fallbackY = southScreen.y + EDIT_REASON_GAP_Y;
      const boxY = Math.min(
        Math.max(12, this.viewportHeight - boxHeight - 12),
        Math.max(12, preferredY >= 12 ? preferredY : fallbackY),
      );

      this.editReasonBg
        .roundRect(boxX, boxY, boxWidth, boxHeight, 6)
        .fill({ color: LEGEND_BG_COLOR, alpha: 0.94 })
        .stroke({ color: STATE_COLORS["feed-stale"], width: 1.25, alpha: 0.9 });
      this.editReasonText.text = text;
      this.editReasonText.position.set(boxX + EDIT_REASON_PAD_X, boxY + EDIT_REASON_PAD_Y);
      this.editReasonLayer.visible = true;
    }
  }

  private setCamera(nextCamera: CameraState): void {
    if (camerasEqual(this.camera, nextCamera)) {
      return;
    }
    const previousCamera = this.camera;
    const zoomChanged = Math.abs(nextCamera.zoom - previousCamera.zoom) > 1e-6;
    const dPanX = nextCamera.panX - previousCamera.panX;
    const dPanY = nextCamera.panY - previousCamera.panY;

    this.camera = nextCamera;
    this.viewProjection = applyCameraToProjection(this.baseProjection, this.camera);
    this.applyWorldLayerTransform();

    if (zoomChanged) {
      this.zoneLabels = this.computeZoneLabels();
      syncZoneSignPositions(this.signLayer, this.zoneLabels);
      for (const nodes of this.orderedMarkers) {
        this.redrawMarkerCue(nodes);
      }
      this.redrawEditGhost();
      this.redrawUsageTooltip();
      this.syncSceneWithLabelLayout();
      return;
    }

    this.zoneLabels = this.zoneLabels.map((zone) => ({
      ...zone,
      rect: {
        x: zone.rect.x + dPanX,
        y: zone.rect.y + dPanY,
        width: zone.rect.width,
        height: zone.rect.height,
      },
    }));
    syncZoneSignPositions(this.signLayer, this.zoneLabels);

    for (const nodes of this.orderedMarkers) {
      nodes.screen = { x: nodes.screen.x + dPanX, y: nodes.screen.y + dPanY };
      translateMarkerOverlay(nodes, dPanX, dPanY);
    }
    this.redrawEditGhost();
    this.redrawUsageTooltip();
    this.syncLabelsAndLinks();
  }

  private redrawMarkerCue(nodes: MarkerNodes): void {
    const zoom = this.camera.zoom;
    const invZoom = 1 / zoom;
    const screenRadius = markerRadius(this.viewProjection);
    const screenMetrics = scaleAvatarMetrics(nodes.metrics, zoom);

    nodes.cueUnderlay.scale.set(invZoom, invZoom);
    nodes.cueOverlay.scale.set(invZoom, invZoom);
    nodes.badgeText.scale.set(invZoom, invZoom);

    drawAvatarStateCue(nodes.cueUnderlay, nodes.cueOverlay, nodes.badgeText, {
      cue: nodes.cue,
      badgeGlyph: nodes.badgeGlyph,
      fillColor: nodes.fillColor,
      radius: screenRadius,
      metrics: screenMetrics,
      selected: this.selectedBotId === nodes.id,
    });

    if (nodes.badgeText.visible && zoom !== 1) {
      nodes.badgeText.position.set(
        nodes.badgeText.position.x * invZoom,
        nodes.badgeText.position.y * invZoom,
      );
    }
  }

  private selectMarkerById(botId: string): void {
    if (this.editMode) {
      return;
    }
    const nodes = this.markerNodes.get(botId);
    if (nodes === undefined) {
      return;
    }
    this.setSelectedBotId(nodes.id);
    this.onSelectBot?.({
      id: nodes.id,
      name: nodes.name,
      appearance: nodes.appearance,
    });
  }

  private clearSelection(): void {
    this.setSelectedBotId(null);
    this.onSelectBot?.(null);
  }

  private rebuildSceneEntries(): void {
    this.sceneEntries = [
      ...this.environmentEntries,
      ...this.orderedMarkers.map((nodes) => nodes.sceneEntry),
      ...Array.from(this.parcelNodes.values(), (nodes) => nodes.sceneEntry),
    ];
  }

  private rebuildStaticEnvironment(): void {
    drawTownFloors(this.floorGraphics, this.layout, this.baseProjection);

    for (const entry of this.environmentEntries) {
      this.sceneLayer.removeChild(entry.node);
      entry.node.destroy({ children: true });
    }
    this.environmentEntries = buildEnvironmentSceneEntries(this.layout, this.baseProjection, {
      packagePileLevel: this.packagePileLevel,
      usageVaultState: this.usageVaultState,
    });
    const pileEntryIds = new Set(
      this.townMap?.furniture
        .filter((item) => item.kind === "package-pile")
        .map((item) => `prop:${item.id}`) ?? [],
    );
    const vaultEntryIds = new Set(
      this.townMap?.furniture
        .filter((item) => item.kind === "usage-vault")
        .map((item) => `prop:${item.id}`) ?? [],
    );
    this.packagePileNodes = [];
    this.usageVaultNodes = [];
    for (const entry of this.environmentEntries) {
      this.sceneLayer.addChild(entry.node);
      if (pileEntryIds.has(entry.id) && entry.node instanceof Graphics) {
        this.packagePileNodes.push(entry.node);
      }
      if (vaultEntryIds.has(entry.id) && entry.node instanceof Graphics) {
        this.usageVaultNodes.push(entry.node);
      }
    }

    this.rebuildSceneEntries();
    sortSceneEntries(this.sceneLayer, this.sceneEntries);
    drawZoneSigns(this.signLayer, this.zoneLabels);
  }

  private syncPackagePile(inFlightPackages: number): void {
    const nextLevel = packagePileLevel(inFlightPackages);
    if (nextLevel === this.packagePileLevel) {
      return;
    }
    this.packagePileLevel = nextLevel;
    for (const node of this.packagePileNodes) {
      drawPackagePileProp(node, this.baseProjection, nextLevel);
    }
  }

  private syncUsageVault(usage: WorldUsage | null | undefined, nowMs: number): void {
    const nextState = deriveUsageVaultDisplayState(usage, nowMs);
    if (usageVaultStateKey(nextState) !== usageVaultStateKey(this.usageVaultState)) {
      this.usageVaultState = nextState;
      for (const node of this.usageVaultNodes) {
        drawUsageVaultProp(node, this.baseProjection, nextState);
      }
    }
    if (this.hoveredVaultRoom !== null) {
      this.redrawUsageTooltip();
    }
  }

  private findUsageVaultRoomAtTile(tile: TileCoord | null): CompiledRoomDef | null {
    if (tile === null || this.townMap === null) {
      return null;
    }
    return (
      this.townMap.rooms.find(
        (room) => room.type === "usage-vault" && isTileInRect(tile, room.rect),
      ) ?? null
    );
  }

  private setHoveredVaultRoom(room: CompiledRoomDef | null): void {
    if (room?.id === this.hoveredVaultRoom?.id) {
      return;
    }
    this.hoveredVaultRoom = room;
    this.redrawUsageTooltip();
  }

  private redrawUsageTooltip(): void {
    this.usageTooltipBg.clear();
    if (this.hoveredVaultRoom === null || this.editMode) {
      this.usageTooltipLayer.visible = false;
      return;
    }

    const nowMs = this.currentNowMs > 0 ? this.currentNowMs : Date.now();
    const tooltip = formatUsageVaultTooltip(this.lastSnapshot?.usage ?? null, nowMs);
    this.usageTooltipPercentText.text = tooltip.percentLine;
    this.usageTooltipPercentText.style.fill = tooltip.nearEmpty
      ? STATE_COLORS["feed-stale"]
      : tooltip.unknown
        ? ZONE_LABEL_COLOR
        : LABEL_TEXT_COLOR;
    this.usageTooltipResetText.text = tooltip.resetLine;

    const percentWidth = estimateTextWidth(tooltip.percentLine, 11);
    const resetWidth = estimateTextWidth(tooltip.resetLine, 10);
    const boxWidth = Math.max(112, Math.max(percentWidth, resetWidth) + USAGE_TOOLTIP_PAD_X * 2);
    const percentLineHeight = 14;
    const resetLineHeight = 13;
    const boxHeight =
      USAGE_TOOLTIP_PAD_Y * 2 + percentLineHeight + USAGE_TOOLTIP_LINE_GAP + resetLineHeight;

    const { rect } = this.hoveredVaultRoom;
    const centerWorld = tileToScreen(
      { x: rect.x + rect.width / 2 - 0.5, y: rect.y + rect.height / 2 - 0.5 },
      this.baseProjection,
    );
    const centerScreen = worldToScreen(centerWorld, this.camera);
    const liftPx = 36 * worldScaleForProjection(this.viewProjection);

    const maxX = Math.max(12, this.viewportWidth - boxWidth - 12);
    const boxX = Math.min(maxX, Math.max(12, centerScreen.x - boxWidth / 2));
    const preferredY = centerScreen.y - liftPx - boxHeight - USAGE_TOOLTIP_GAP_Y;
    const fallbackY = centerScreen.y + liftPx * 0.6 + USAGE_TOOLTIP_GAP_Y;
    const boxY = Math.min(
      Math.max(12, this.viewportHeight - boxHeight - 12),
      Math.max(12, preferredY >= 12 ? preferredY : fallbackY),
    );

    this.usageTooltipBg
      .roundRect(boxX, boxY, boxWidth, boxHeight, 6)
      .fill({ color: LEGEND_BG_COLOR, alpha: 0.94 })
      .stroke({
        color: tooltip.nearEmpty ? STATE_COLORS["feed-stale"] : LEGEND_BORDER_COLOR,
        width: tooltip.nearEmpty ? 1.5 : 1,
        alpha: 0.95,
      });
    this.usageTooltipPercentText.position.set(
      boxX + USAGE_TOOLTIP_PAD_X,
      boxY + USAGE_TOOLTIP_PAD_Y,
    );
    this.usageTooltipResetText.position.set(
      boxX + USAGE_TOOLTIP_PAD_X,
      boxY + USAGE_TOOLTIP_PAD_Y + percentLineHeight + USAGE_TOOLTIP_LINE_GAP,
    );
    this.usageTooltipLayer.visible = true;
  }

  private reconcileParcels(views: readonly ParcelView[], nowMs: number): boolean {
    if (views.length === 0) {
      if (this.parcelNodes.size === 0) {
        return false;
      }
      for (const nodes of this.parcelNodes.values()) {
        this.sceneLayer.removeChild(nodes.container);
        nodes.container.destroy({ children: true });
      }
      this.parcelNodes.clear();
      this.rebuildSceneEntries();
      return true;
    }

    const activeIds = new Set<string>();
    for (const view of views) {
      if (view.alpha > 0) {
        activeIds.add(view.id);
      }
    }

    let membershipChanged = false;
    for (const [id, nodes] of this.parcelNodes) {
      if (activeIds.has(id)) {
        continue;
      }
      this.sceneLayer.removeChild(nodes.container);
      nodes.container.destroy({ children: true });
      this.parcelNodes.delete(id);
      membershipChanged = true;
    }

    const worldScale = worldScaleForProjection(this.baseProjection);
    for (const view of views) {
      if (view.alpha <= 0) {
        continue;
      }
      let nodes = this.parcelNodes.get(view.id);
      if (nodes === undefined) {
        const container = new Container({ label: `parcel:${view.id}` });
        const shadow = new Graphics({ label: "parcel-shadow" });
        const box = new Graphics({ label: "parcel-box" });
        drawParcelSpriteLayers(shadow, box, this.baseProjection);
        container.addChild(shadow, box);
        this.sceneLayer.addChild(container);
        const sceneEntry: SceneEntry = {
          id: `parcel:${view.id}`,
          node: container,
          depthKey: depthSortKey({
            kind: "parcel",
            tile: view.tile,
            onCounter: view.phase === "counter",
          }),
        };
        nodes = {
          id: view.id,
          container,
          shadow,
          box,
          sceneEntry,
          worldScale,
        };
        this.parcelNodes.set(view.id, nodes);
        membershipChanged = true;
      }
      applyParcelPose(nodes, view, this.baseProjection, this.feedStale, nowMs);
    }

    if (membershipChanged) {
      this.rebuildSceneEntries();
    }
    return membershipChanged || activeIds.size > 0;
  }

  private advanceParcels(): boolean {
    if (
      this.lastSnapshot === null ||
      this.townMap === null ||
      this.parcelNextUpdateAtMs === null ||
      this.currentNowMs < this.parcelNextUpdateAtMs
    ) {
      return false;
    }

    const nextViews = computeParcelViews({
      packages: this.lastSnapshot.packages,
      bots: this.lastSnapshot.bots,
      placements: this.placedByBotId,
      townMap: this.townMap,
      now: this.currentNowMs,
      routeCache: this.parcelRouteCache,
    });
    this.parcelNextUpdateAtMs = nextParcelUpdateAt({
      packages: this.lastSnapshot.packages,
      bots: this.lastSnapshot.bots,
      placements: this.placedByBotId,
      townMap: this.townMap,
      views: nextViews,
      now: this.currentNowMs,
    });

    const changed = this.reconcileParcels(nextViews, this.currentNowMs);
    this.syncPackagePile(packagesInFlight(nextViews));
    return changed;
  }

  private isStrollEligible(
    state: WorldBot["state"],
    activity: WorldBot["activity"],
    tile: TileCoord,
  ): boolean {
    return (
      !this.feedStale &&
      this.townMap !== null &&
      activity === null &&
      state === "idle" &&
      this.benchSeatKeys.has(tileKey(tile))
    );
  }

  private createInitialStroll(
    botId: string,
    state: WorldBot["state"],
    activity: WorldBot["activity"],
    tile: TileCoord,
    cycle = 0,
  ): IdleStrollState {
    if (!this.isStrollEligible(state, activity, tile)) {
      return { kind: "inactive" };
    }
    return {
      kind: "waiting",
      remainingMs: computeStrollIntervalMs(botId, cycle),
      cycle,
    };
  }

  private collectOccupiedTileKeys(excludeBotId: string): Set<string> {
    const occupied = new Set<string>();
    for (const other of this.orderedMarkers) {
      if (other.id === excludeBotId) {
        continue;
      }
      collectBotOccupiedKeys(other, occupied);
    }
    return occupied;
  }

  private retargetMarkerToTile(
    nodes: MarkerNodes,
    target: TileCoord,
    precomputedRoute?: readonly TileCoord[] | null,
  ): void {
    if (tilesMatch(target, nodes.tween.to)) {
      return;
    }
    const route =
      precomputedRoute !== undefined
        ? precomputedRoute
        : this.townMap !== null
          ? findTileRoute(this.townMap, nodes.tween.current, target)
          : undefined;
    nodes.tween = retargetTileTween(nodes.tween, target, route);
  }

  private onMarkerWalkArrived(nodes: MarkerNodes): void {
    switch (nodes.stroll.kind) {
      case "outbound": {
        const arrivedKey = tileKey({
          x: Math.round(nodes.tween.current.x),
          y: Math.round(nodes.tween.current.y),
        });
        if (this.collectOccupiedTileKeys(nodes.id).has(arrivedKey)) {
          nodes.stroll = { kind: "returning", cycle: nodes.stroll.cycle };
          this.retargetMarkerToTile(nodes, nodes.placedTile);
          return;
        }
        nodes.stroll = {
          kind: "pausing",
          remainingMs: STROLL_PAUSE_MS,
          cycle: nodes.stroll.cycle,
        };
        return;
      }
      case "returning": {
        const nextCycle = nodes.stroll.cycle + 1;
        nodes.stroll = this.createInitialStroll(
          nodes.id,
          nodes.state,
          nodes.activity,
          nodes.placedTile,
          nextCycle,
        );
        return;
      }
      case "inactive":
      case "waiting":
      case "pausing":
        return;
      default: {
        const unreachable: never = nodes.stroll;
        throw new Error(`Unhandled idle stroll state: ${String(unreachable)}`);
      }
    }
  }

  private stepIdleStrollTimer(nodes: MarkerNodes, deltaMs: number): boolean {
    switch (nodes.stroll.kind) {
      case "inactive":
      case "outbound":
      case "returning":
        return false;
      case "waiting": {
        if (
          !this.isStrollEligible(nodes.state, nodes.activity, nodes.placedTile) ||
          this.townMap === null
        ) {
          nodes.stroll = { kind: "inactive" };
          return false;
        }
        if (!tilesMatch(nodes.tween.current, nodes.placedTile)) {
          return false;
        }
        const remainingMs = nodes.stroll.remainingMs - deltaMs;
        if (remainingMs > 0) {
          nodes.stroll = { kind: "waiting", remainingMs, cycle: nodes.stroll.cycle };
          return false;
        }
        const occupied = this.collectOccupiedTileKeys(nodes.id);
        const plan = pickParkStrollTarget({
          map: this.townMap,
          origin: nodes.placedTile,
          occupiedTileKeys: occupied,
          botId: nodes.id,
          cycle: nodes.stroll.cycle,
        });
        if (plan === null) {
          const nextCycle = nodes.stroll.cycle + 1;
          nodes.stroll = this.createInitialStroll(
            nodes.id,
            nodes.state,
            nodes.activity,
            nodes.placedTile,
            nextCycle,
          );
          return false;
        }
        nodes.stroll = {
          kind: "outbound",
          destination: plan.target,
          cycle: nodes.stroll.cycle,
        };
        this.retargetMarkerToTile(nodes, plan.target, plan.waypoints);
        return true;
      }
      case "pausing": {
        if (!this.isStrollEligible(nodes.state, nodes.activity, nodes.placedTile)) {
          nodes.stroll = { kind: "inactive" };
          this.retargetMarkerToTile(nodes, nodes.placedTile);
          return true;
        }
        const remainingMs = nodes.stroll.remainingMs - deltaMs;
        if (remainingMs > 0) {
          nodes.stroll = { kind: "pausing", remainingMs, cycle: nodes.stroll.cycle };
          return false;
        }
        nodes.stroll = { kind: "returning", cycle: nodes.stroll.cycle };
        this.retargetMarkerToTile(nodes, nodes.placedTile);
        return true;
      }
      default: {
        const unreachable: never = nodes.stroll;
        throw new Error(`Unhandled idle stroll state: ${String(unreachable)}`);
      }
    }
  }

  private advanceMotion(deltaMs: number): void {
    if (!Number.isFinite(deltaMs) || deltaMs <= 0) {
      return;
    }

    if (this.lastSnapshot !== null) {
      this.currentNowMs += deltaMs;
    }

    let moved = false;
    let walkEnded = false;
    for (const nodes of this.orderedMarkers) {
      if (isTweenMoving(nodes.tween)) {
        const nextTween = stepTileTween(nodes.tween, deltaMs);
        if (nextTween !== nodes.tween) {
          nodes.tween = nextTween;
          moved = true;
          if (!isTweenMoving(nextTween)) {
            walkEnded = true;
            this.onMarkerWalkArrived(nodes);
          }
        }
        continue;
      }

      if (this.stepIdleStrollTimer(nodes, deltaMs)) {
        moved = true;
      }
    }

    const parcelsUpdated = this.advanceParcels();

    if (!moved && !parcelsUpdated) {
      return;
    }
    if (walkEnded) {
      this.syncSceneWithLabelLayout();
    } else if (moved) {
      this.syncScenePositions();
    } else {
      sortSceneEntries(this.sceneLayer, this.sceneEntries);
    }
  }

  private reconcileMarkers(markers: readonly BotMarkerModel[]): void {
    const worldScale = worldScaleForProjection(this.baseProjection);
    const radius = markerRadius(this.baseProjection);
    const activeIds = new Set(markers.map((marker) => marker.id));
    let selectedRemoved = false;
    let sceneMembershipChanged = false;

    for (const [id, nodes] of this.markerNodes) {
      if (activeIds.has(id)) {
        continue;
      }
      if (id === this.selectedBotId) {
        selectedRemoved = true;
      }
      this.sceneLayer.removeChild(nodes.container);
      nodes.container.destroy({ children: true });
      this.labelLayer.removeChild(nodes.nameLabel);
      nodes.nameLabel.destroy();
      this.labelLayer.removeChild(nodes.peersLabel);
      nodes.peersLabel.destroy();
      this.markerNodes.delete(id);
      sceneMembershipChanged = true;
    }

    for (const marker of markers) {
      const existing = this.markerNodes.get(marker.id);

      if (existing === undefined) {
        const container = new Container({ label: `bot:${marker.id}` });
        const cueUnderlay = new Graphics({ label: "cue-underlay" });
        const avatar = createAvatarLayers();
        const sprite = new Sprite({ texture: Texture.EMPTY, label: "sprite" });
        sprite.visible = false;
        avatar.root.addChild(sprite);
        const cueOverlay = new Graphics({ label: "cue-overlay" });
        const badgeText = createBadgeText();
        const metrics = applyAvatarVisual(
          avatar,
          sprite,
          marker.appearance,
          radius,
          this.spriteCache,
          worldScale,
        );
        container.addChild(cueUnderlay, avatar.root, cueOverlay, badgeText);
        container.alpha = marker.alpha;
        container.eventMode = this.editMode ? "none" : "static";
        container.cursor = this.editMode ? "default" : "pointer";
        container.hitArea = buildMarkerHitArea(metrics, radius);
        container.on("pointerdown", (event: FederatedPointerEvent) => {
          event.stopPropagation();
          this.suppressNextTap = false;
          this.lastEmptyTap = null;
          this.groundDrag = null;
          this.botPress = {
            startX: event.global.x,
            startY: event.global.y,
            dragged: false,
          };
        });
        container.on("pointertap", (event: FederatedPointerEvent) => {
          event.stopPropagation();
          this.lastEmptyTap = null;
          const suppressed = this.suppressNextTap;
          this.suppressNextTap = false;
          const press = this.botPress;
          this.botPress = null;
          if (
            suppressed ||
            (press !== null &&
              (press.dragged ||
                Math.hypot(event.global.x - press.startX, event.global.y - press.startY) >=
                  DRAG_THRESHOLD_PX))
          ) {
            return;
          }
          this.selectMarkerById(marker.id);
        });
        this.sceneLayer.addChild(container);

        const nameLabel = new Text({
          text: marker.name,
          style: {
            fontFamily: "system-ui, -apple-system, sans-serif",
            fontSize: 12,
            fontWeight: "600",
            fill: LABEL_TEXT_COLOR,
            stroke: { color: LEGEND_BG_COLOR, width: 3 },
          },
        });
        nameLabel.anchor.set(0.5, 0);
        this.labelLayer.addChild(nameLabel);

        const peersLabel = new Text({
          text: marker.peersText ?? "",
          style: {
            fontFamily: "system-ui, -apple-system, sans-serif",
            fontSize: 10,
            fill: PEERS_TEXT_COLOR,
            stroke: { color: LEGEND_BG_COLOR, width: 3 },
          },
        });
        peersLabel.anchor.set(0.5, 0);
        this.labelLayer.addChild(peersLabel);

        const initialWorld = tileToScreen(marker.tile, this.baseProjection);
        const initialScreen = worldToScreen(initialWorld, this.camera);
        const sceneEntry: SceneEntry = {
          id: `bot:${marker.id}`,
          node: container,
          depthKey: depthSortKey({ kind: "avatar", tile: marker.tile }),
        };
        const nodes: MarkerNodes = {
          id: marker.id,
          container,
          sceneEntry,
          cueUnderlay,
          avatar,
          sprite,
          cueOverlay,
          badgeText,
          nameLabel,
          peersLabel,
          name: marker.name,
          state: marker.state,
          activity: marker.activity,
          placedTile: marker.tile,
          stroll: this.createInitialStroll(marker.id, marker.state, marker.activity, marker.tile),
          peersText: marker.peersText,
          appearance: marker.appearance,
          metrics,
          cue: marker.cue,
          badgeGlyph: marker.badgeText,
          fillColor: marker.fillColor,
          radius,
          worldScale,
          tween: createStationaryTween(marker.tile),
          screen: initialScreen,
          labelRect: { x: initialScreen.x, y: initialScreen.y, width: 0, height: 0 },
          leaderFrom: null,
          leaderTo: null,
        };
        this.redrawMarkerCue(nodes);
        this.markerNodes.set(marker.id, nodes);
        sceneMembershipChanged = true;
      } else {
        const appearanceChanged = !appearancesEqual(existing.appearance, marker.appearance);
        const cueChanged =
          existing.cue !== marker.cue ||
          existing.badgeGlyph !== marker.badgeText ||
          existing.fillColor !== marker.fillColor;
        const scaleChanged = existing.radius !== radius || existing.worldScale !== worldScale;

        if (appearanceChanged || scaleChanged) {
          existing.metrics = applyAvatarVisual(
            existing.avatar,
            existing.sprite,
            marker.appearance,
            radius,
            this.spriteCache,
            worldScale,
          );
          existing.appearance = marker.appearance;
          existing.radius = radius;
          existing.worldScale = worldScale;
          existing.container.hitArea = buildMarkerHitArea(existing.metrics, radius);
        }
        if (appearanceChanged || cueChanged || scaleChanged) {
          existing.cue = marker.cue;
          existing.badgeGlyph = marker.badgeText;
          existing.fillColor = marker.fillColor;
          this.redrawMarkerCue(existing);
        }
        existing.container.alpha = marker.alpha;
        existing.name = marker.name;
        if (existing.nameLabel.text !== marker.name) {
          existing.nameLabel.text = marker.name;
        }
        existing.peersText = marker.peersText;
        if (marker.peersText !== null && existing.peersLabel.text !== marker.peersText) {
          existing.peersLabel.text = marker.peersText;
        }

        const stateChanged = existing.state !== marker.state;
        const activityChanged = existing.activity !== marker.activity;
        const placedTileChanged =
          existing.placedTile.x !== marker.tile.x || existing.placedTile.y !== marker.tile.y;
        const eligible = this.isStrollEligible(marker.state, marker.activity, marker.tile);

        existing.state = marker.state;
        existing.activity = marker.activity;
        existing.placedTile = marker.tile;

        const waitingOffTarget =
          existing.stroll.kind === "waiting" && !tilesMatch(existing.tween.to, marker.tile);

        if (
          stateChanged ||
          activityChanged ||
          placedTileChanged ||
          !eligible ||
          existing.stroll.kind === "inactive" ||
          waitingOffTarget
        ) {
          existing.stroll = this.createInitialStroll(
            marker.id,
            marker.state,
            marker.activity,
            marker.tile,
          );
          this.retargetMarkerToTile(existing, marker.tile);
        }
      }
    }

    this.orderedMarkers = Array.from(this.markerNodes.values());

    // Abort any active park stroll whose destination is now occupied by another bot.
    for (const nodes of this.orderedMarkers) {
      if (nodes.stroll.kind !== "outbound" && nodes.stroll.kind !== "pausing") {
        continue;
      }
      const strollKey =
        nodes.stroll.kind === "outbound"
          ? tileKey(nodes.stroll.destination)
          : tileKey({
              x: Math.round(nodes.tween.current.x),
              y: Math.round(nodes.tween.current.y),
            });
      if (this.collectOccupiedTileKeys(nodes.id).has(strollKey)) {
        nodes.stroll = { kind: "returning", cycle: nodes.stroll.cycle };
        this.retargetMarkerToTile(nodes, nodes.placedTile);
      }
    }

    if (sceneMembershipChanged) {
      this.rebuildSceneEntries();
    }

    if (selectedRemoved) {
      this.clearSelection();
    }
  }

  private syncSceneWithLabelLayout(): void {
    if (this.orderedMarkers.length === 0) {
      this.leaderLayer.clear();
      this.linkLayer.clear();
      sortSceneEntries(this.sceneLayer, this.sceneEntries);
      return;
    }

    const zoom = this.camera.zoom;
    for (const nodes of this.orderedMarkers) {
      const worldPos = tileToScreen(nodes.tween.current, this.baseProjection);
      nodes.container.position.set(worldPos.x, worldPos.y);
      nodes.screen = worldToScreen(worldPos, this.camera);
      nodes.sceneEntry.depthKey = depthSortKey({ kind: "avatar", tile: nodes.tween.current });
      applyMarkerWalkPose(nodes);
    }

    sortSceneEntries(this.sceneLayer, this.sceneEntries);

    const layoutInputs =
      zoom === 1
        ? this.orderedMarkers
        : this.orderedMarkers.map((nodes) => ({
            id: nodes.id,
            name: nodes.name,
            peersText: nodes.peersText,
            screen: nodes.screen,
            metrics: scaleAvatarMetrics(nodes.metrics, zoom),
            badgeGlyph: nodes.badgeGlyph,
          }));

    const labelByBotId = layoutMarkerLabels(
      layoutInputs,
      this.zoneLabels,
      this.viewProjection,
      this.layout,
      this.getViewportSize(),
    );

    for (const nodes of this.orderedMarkers) {
      const label = labelByBotId.get(nodes.id);
      nodes.labelRect = label?.rect ?? {
        x: nodes.screen.x,
        y: nodes.screen.y,
        width: 0,
        height: 0,
      };
      nodes.leaderFrom = label?.leaderFrom ?? null;
      nodes.leaderTo = label?.leaderTo ?? null;
    }

    this.syncLabelsAndLinks();
  }

  private syncScenePositions(): void {
    if (this.orderedMarkers.length === 0) {
      this.leaderLayer.clear();
      this.linkLayer.clear();
      return;
    }

    for (const nodes of this.orderedMarkers) {
      const nextWorld = tileToScreen(nodes.tween.current, this.baseProjection);
      const nextScreen = worldToScreen(nextWorld, this.camera);
      const dx = nextScreen.x - nodes.screen.x;
      const dy = nextScreen.y - nodes.screen.y;
      if (dx !== 0 || dy !== 0) {
        nodes.screen = nextScreen;
        nodes.container.position.set(nextWorld.x, nextWorld.y);
        nodes.sceneEntry.depthKey = depthSortKey({ kind: "avatar", tile: nodes.tween.current });
        translateMarkerOverlay(nodes, dx, dy);
      }
      applyMarkerWalkPose(nodes);
    }

    sortSceneEntries(this.sceneLayer, this.sceneEntries);
    this.syncLabelsAndLinks();
  }

  private syncLabelsAndLinks(): void {
    this.leaderLayer.clear();
    this.linkLayer.clear();

    for (const nodes of this.orderedMarkers) {
      if (nodes.leaderFrom !== null && nodes.leaderTo !== null) {
        this.leaderLayer
          .moveTo(nodes.leaderFrom.x, nodes.leaderFrom.y)
          .lineTo(nodes.leaderTo.x, nodes.leaderTo.y)
          .stroke({ color: ZONE_LABEL_COLOR, width: 1.25, alpha: 0.8 });
      }

      const labelCenterX = nodes.labelRect.x + nodes.labelRect.width / 2;
      nodes.nameLabel.position.set(labelCenterX, nodes.labelRect.y + 1);

      if (nodes.peersText !== null) {
        nodes.peersLabel.position.set(labelCenterX, nodes.labelRect.y + 17);
        nodes.peersLabel.visible = true;
      } else {
        nodes.peersLabel.visible = false;
      }
    }

    for (const link of this.activeLinks) {
      const from = this.markerNodes.get(link.fromId);
      const to = this.markerNodes.get(link.toId);
      if (from === undefined || to === undefined) {
        continue;
      }
      this.linkLayer
        .moveTo(from.screen.x, from.screen.y)
        .lineTo(to.screen.x, to.screen.y)
        .stroke({ color: COLLAB_LINK_COLOR, width: 2, alpha: 0.7 });
    }
  }

  private drawLegend(view: WorldViewModel): void {
    if (view.updatedAgoText !== this.lastUpdatedAgoText) {
      this.lastUpdatedAgoText = view.updatedAgoText;
      this.hudUpdatedText.text = view.updatedAgoText;
    }

    const nextLegendKey = legendStateKey(view.legend);
    if (nextLegendKey !== this.lastLegendKey) {
      this.lastLegendKey = nextLegendKey;
      this.rebuildLegendRows(view.legend);
    }

    const nextBannerKey = staleBannerStateKey(view.staleBanner);
    if (
      nextBannerKey !== this.lastBannerKey ||
      view.feedStale !== this.lastHudFeedStale ||
      this.townLoadWarning !== this.lastHudTownLoadWarning
    ) {
      this.lastBannerKey = nextBannerKey;
      this.lastStaleBanner = view.staleBanner;
      this.lastHudFeedStale = view.feedStale;
      this.lastHudTownLoadWarning = this.townLoadWarning;
      this.hudUpdatedText.style.fill = view.feedStale
        ? STATE_COLORS["feed-stale"]
        : ZONE_LABEL_COLOR;
      this.rebuildPanelAndBanner(view.staleBanner, view.feedStale);
    }
  }

  private rebuildLegendRows(legend: readonly LegendEntry[]): void {
    clearContainer(this.hudLegendRowsLayer);

    legend.forEach((entry, index) => {
      const rowY = HUD_PANEL_Y + HUD_PADDING + HUD_HEADER_HEIGHT + index * HUD_ROW_HEIGHT;
      const row = new Container();

      const iconContainer = new Container();
      iconContainer.position.set(HUD_PANEL_X + HUD_PADDING + 10, rowY + 9);
      iconContainer.alpha = entry.alpha;
      const iconGraphics = new Graphics();
      const iconBadge = createBadgeText();
      drawLegendStateCue(iconGraphics, iconBadge, {
        cue: entry.cue,
        badgeGlyph: entry.badgeText,
        fillColor: entry.color,
        radius: LEGEND_ICON_RADIUS,
      });
      iconContainer.addChild(iconGraphics, iconBadge);
      row.addChild(iconContainer);

      const suffix =
        entry.count !== null ? ` (${entry.count})` : entry.active ? " — ACTIVE" : "";
      const text = new Text({
        text: `${entry.label}${suffix}`,
        style: {
          fontFamily: "system-ui, -apple-system, sans-serif",
          fontSize: 12,
          fontWeight: entry.key === "feed-stale" && entry.active ? "700" : "500",
          fill:
            entry.key === "feed-stale" && entry.active
              ? STATE_COLORS["feed-stale"]
              : LABEL_TEXT_COLOR,
        },
      });
      text.position.set(HUD_PANEL_X + HUD_PADDING + 26, rowY + 2);
      row.addChild(text);

      this.hudLegendRowsLayer.addChild(row);
    });
  }

  private appendHudBanner(
    bannerY: number,
    banner: StaleBannerModel,
    accentColor: number,
  ): number {
    const bannerWidth = HUD_PANEL_WIDTH - HUD_PADDING * 2;
    const bannerTextWidth = bannerWidth - HUD_BANNER_PAD_X * 2;
    const bannerLineHeight = 14;
    const bannerTitleText = new Text({
      text: banner.title,
      style: {
        fontFamily: "system-ui, -apple-system, sans-serif",
        fontSize: 11,
        lineHeight: bannerLineHeight,
        fontWeight: "700",
        fill: accentColor,
      },
    });
    const bannerReasonText = new Text({
      text: banner.reason,
      style: {
        fontFamily: "system-ui, -apple-system, sans-serif",
        fontSize: 11,
        lineHeight: bannerLineHeight,
        fill: LABEL_TEXT_COLOR,
        wordWrap: true,
        wordWrapWidth: bannerTextWidth,
      },
    });
    const bannerTitleHeight = estimateWrappedTextHeight(
      banner.title,
      11,
      bannerLineHeight,
      bannerTextWidth,
    );
    const reasonH = estimateWrappedTextHeight(
      banner.reason,
      11,
      bannerLineHeight,
      bannerTextWidth,
    );
    const bannerBoxHeight = HUD_BANNER_PAD_Y * 2 + bannerTitleHeight + 3 + reasonH;

    const bannerBg = new Graphics();
    bannerBg
      .roundRect(HUD_PANEL_X + HUD_PADDING, bannerY, bannerWidth, bannerBoxHeight, 6)
      .fill({ color: accentColor, alpha: 0.14 })
      .stroke({ color: accentColor, width: 1, alpha: 0.65 });

    bannerTitleText.position.set(
      HUD_PANEL_X + HUD_PADDING + HUD_BANNER_PAD_X,
      bannerY + HUD_BANNER_PAD_Y,
    );
    bannerReasonText.position.set(
      HUD_PANEL_X + HUD_PADDING + HUD_BANNER_PAD_X,
      bannerY + HUD_BANNER_PAD_Y + bannerTitleHeight + 3,
    );
    this.hudBannerLayer.addChild(bannerBg, bannerTitleText, bannerReasonText);
    return bannerBoxHeight;
  }

  private rebuildPanelAndBanner(
    staleBanner: StaleBannerModel | null,
    feedStale: boolean,
  ): void {
    clearContainer(this.hudBannerLayer);

    let currentBottomY =
      HUD_PANEL_Y + HUD_PADDING + HUD_HEADER_HEIGHT + LEGEND_ORDER.length * HUD_ROW_HEIGHT;

    if (staleBanner !== null) {
      const bannerY = currentBottomY + HUD_BANNER_TOP_GAP;
      const boxHeight = this.appendHudBanner(bannerY, staleBanner, STATE_COLORS["feed-stale"]);
      currentBottomY = bannerY + boxHeight;
    }

    if (this.townLoadWarning) {
      const bannerY = currentBottomY + HUD_BANNER_TOP_GAP;
      const boxHeight = this.appendHudBanner(
        bannerY,
        TOWN_LOAD_WARNING_BANNER,
        STATE_COLORS.waiting,
      );
      currentBottomY = bannerY + boxHeight;
    }

    const panelHeight = currentBottomY - HUD_PANEL_Y + HUD_PADDING;

    this.hudPanel
      .clear()
      .roundRect(HUD_PANEL_X, HUD_PANEL_Y, HUD_PANEL_WIDTH, panelHeight, 8)
      .fill({ color: LEGEND_BG_COLOR, alpha: 0.9 })
      .stroke({
        color: feedStale ? STATE_COLORS["feed-stale"] : LEGEND_BORDER_COLOR,
        width: feedStale ? 1.5 : 1,
      });
  }
}

function townMapFingerprint(map: TownMap): string {
  return JSON.stringify({
    cols: map.cols,
    rows: map.rows,
    floorAscii: map.floorAscii,
    campus: map.campus,
    homePlots: map.homePlots,
    buildings: map.buildings,
    rooms: map.rooms,
    furniture: map.furniture,
    slots: map.slots,
  });
}

const DEFAULT_TOWN_MAP_FINGERPRINT = townMapFingerprint(DEFAULT_TOWN_MAP);

/**
 * Session host around `WorldRenderer` that renders either the default town or a saved
 * `TownSpec` and swaps cleanly across spec updates.
 */
export class DynamicWorldRenderer {
  private readonly stage: Container;
  private readonly ticker: Ticker | undefined;
  private readonly onSelectBot: ((bot: EditableBot | null) => void) | undefined;
  private readonly spriteCache: AvatarSpriteCache;
  private readonly ownsSpriteCache: boolean;
  private layout: WorldLayout;
  private compiledMapKey: string = DEFAULT_TOWN_MAP_FINGERPRINT;
  private renderer: WorldRenderer;
  private viewportWidth = 1024;
  private viewportHeight = 768;
  private selectedBotId: string | null = null;
  private townLoadWarning = false;
  private editMode = false;
  private editGhost: EditGhostOverlay | null = null;
  private editPointerHandlers: EditPointerHandlers | null = null;
  private readonly editDragStroke: EditDragStrokeState = { active: false, lastTileKey: null };
  private lastSnapshot: WorldSnapshot | null = null;
  private lastNowMs: number | undefined = undefined;
  private disposed = false;

  constructor(
    stage: Container,
    ticker?: Ticker,
    onSelectBot?: (bot: EditableBot | null) => void,
    spriteCache?: AvatarSpriteCache,
  ) {
    this.stage = stage;
    this.ticker = ticker;
    this.onSelectBot = onSelectBot;
    this.ownsSpriteCache = spriteCache === undefined;
    this.spriteCache = spriteCache ?? createAvatarSpriteCache();
    this.layout = DEFAULT_WORLD_LAYOUT;
    this.renderer = this.createRenderer(this.layout);
  }

  private createRenderer(layout: WorldLayout): WorldRenderer {
    const next = new WorldRenderer(
      this.stage,
      layout,
      this.ticker,
      (bot) => {
        this.selectedBotId = bot?.id ?? null;
        this.onSelectBot?.(bot);
      },
      this.spriteCache,
      this.editDragStroke,
    );
    next.resize(this.viewportWidth, this.viewportHeight);
    if (this.townLoadWarning) {
      next.setTownLoadWarning(true);
    }
    if (this.editPointerHandlers !== null) {
      next.setEditPointerHandlers(this.editPointerHandlers);
    }
    if (this.editMode) {
      next.setEditMode(true);
    }
    if (this.editGhost !== null) {
      next.setEditGhost(this.editGhost);
    }
    return next;
  }

  private compileMapForSpec(spec: TownSpec | null): TownMap {
    return spec === null ? DEFAULT_TOWN_MAP : compileTownSpec(spec);
  }

  private swapToTownMap(nextMap: TownMap, activeSnapshot: WorldSnapshot | null): boolean {
    const nextKey =
      nextMap === DEFAULT_TOWN_MAP ? DEFAULT_TOWN_MAP_FINGERPRINT : townMapFingerprint(nextMap);
    if (nextKey === this.compiledMapKey) {
      return false;
    }
    const previousCamera = this.renderer.getCamera();
    const previousBaseProjection = this.renderer.getBaseProjection();
    this.renderer.destroy();
    this.layout = createWorldLayoutFromTownMap(nextMap);
    this.compiledMapKey = nextKey;
    this.renderer = this.createRenderer(this.layout);
    this.renderer.carryCameraFrom(previousCamera, previousBaseProjection);
    if (
      this.selectedBotId !== null &&
      (activeSnapshot === null ||
        activeSnapshot.bots.some((bot) => bot.id === this.selectedBotId))
    ) {
      this.renderer.setSelectedBotId(this.selectedBotId);
    } else {
      this.selectedBotId = null;
    }
    return true;
  }

  /**
   * Replaces the active town specification (`null` restores the default 24x24 town)
   * and skips rebuilding when the compiled map is unchanged.
   */
  setTownSpec(spec: TownSpec | null): void {
    if (this.disposed) {
      return;
    }
    const nextMap = this.compileMapForSpec(spec);
    const rebuilt = this.swapToTownMap(nextMap, this.lastSnapshot);
    if (rebuilt && this.lastSnapshot !== null) {
      this.renderer.render(this.lastSnapshot, this.lastNowMs);
    }
  }

  /** Shows or hides the non-blocking saved-town warning banner in the legend area. */
  setTownLoadWarning(visible: boolean): void {
    if (this.disposed) {
      return;
    }
    this.townLoadWarning = visible;
    this.renderer.setTownLoadWarning(visible);
  }

  resize(width: number, height: number): void {
    this.viewportWidth = Math.max(1, width);
    this.viewportHeight = Math.max(1, height);
    this.renderer.resize(this.viewportWidth, this.viewportHeight);
  }

  zoomAt(factor: number, screenPoint: ScreenPoint): void {
    this.renderer.zoomAt(factor, screenPoint);
  }

  setSelectedBotId(botId: string | null): void {
    this.selectedBotId = botId;
    this.renderer.setSelectedBotId(botId);
  }

  /** Toggles map-edit mode across renderer rebuilds without interrupting bot motion. */
  setEditMode(enabled: boolean): void {
    if (this.disposed) {
      return;
    }
    this.editMode = enabled;
    if (enabled) {
      this.selectedBotId = null;
    } else {
      this.editGhost = null;
      this.editDragStroke.active = false;
      this.editDragStroke.lastTileKey = null;
    }
    this.renderer.setEditMode(enabled);
  }

  /** Updates the ghost footprint overlay across renderer rebuilds. */
  setEditGhost(ghost: EditGhostOverlay | null): void {
    if (this.disposed) {
      return;
    }
    this.editGhost = ghost;
    this.renderer.setEditGhost(ghost);
  }

  /** Registers map-edit pointer handlers across renderer rebuilds. */
  setEditPointerHandlers(handlers: EditPointerHandlers | null): void {
    if (this.disposed) {
      return;
    }
    this.editPointerHandlers = handlers;
    this.renderer.setEditPointerHandlers(handlers);
  }

  /** Ends any active edit path paint/erase drag stroke. */
  endEditDrag(): void {
    this.editDragStroke.active = false;
    this.editDragStroke.lastTileKey = null;
    this.renderer.endEditDrag();
  }

  refreshClock(nowMs?: number): void {
    this.renderer.refreshClock(nowMs);
  }

  render(snapshot: WorldSnapshot, nowMs?: number): void {
    if (this.disposed) {
      return;
    }
    this.lastSnapshot = snapshot;
    this.lastNowMs = nowMs;
    this.renderer.render(snapshot, nowMs);
  }

  destroy(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.renderer.destroy();
    if (this.ownsSpriteCache) {
      this.spriteCache.destroy();
    }
  }
}
