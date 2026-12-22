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
import type { OrganicSocialOverview } from "../server/organicSocial.ts";
import type {
  ProviderHealth,
  WorldBot,
  WorldPackage,
  WorldSnapshot,
  WorldUsage,
} from "../server/server.ts";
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
  clampCameraPan,
  computeGridWorldBounds,
  computeMapViewport,
  panCameraBy,
  pickTileAtScreen,
  pickTileEdgeAtScreen,
  rebaseCameraOnResize,
  worldToScreen,
  zoomCameraAtPoint,
  type CameraState,
  type PickedTileEdge,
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
  PROVIDER_TAG_FONT_SIZE,
  PROVIDER_TAG_GAP_X,
  PROVIDER_TAG_HEIGHT,
  buildZoneLabels,
  buildZoneLookup,
  estimateTextWidth,
  layoutMarkerLabels,
  markerRadius,
  measureProviderTagPillWidth,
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
  BUBBLE_FONT_SIZE,
  BUBBLE_LINE_HEIGHT,
  BUBBLE_PAD_X,
  BUBBLE_PAD_Y,
  BUBBLE_TAIL_HEIGHT,
  buildOrganicSocialViewModel,
  computeSpeechBubbleBoxLayout,
  computeSpeechBubbles,
  organicSocialVisualKey,
  type BotArtifactBadgeModel,
  type GatheringHighlightModel,
  type SpeechBubbleModel,
} from "./organicSocialView.ts";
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
  type PlaceBotsOptions,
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
import type { CardinalDirection, TileRect } from "./rooms.ts";
import { DEFAULT_TOWN_MAP, isTileInRect, townMapRegions, type TownMap } from "./townMap.ts";
import {
  compileFreeformTownSpec,
  compileTownSpec,
  isFreeformTownSpec,
  type FreeformTownSpec,
  type TownSpec,
} from "./townSpec.ts";
import {
  collectDuplicateBotNames,
  hasMultipleProviders,
  resolveBotProviderTag,
} from "./worldLog.ts";

/** Minimal bot details passed to the in-world avatar editor (never includes peers or content). */
export interface EditableBot {
  readonly id: string;
  readonly name: string;
  readonly appearance: AvatarAppearance;
}

/** Ghost footprint overlay rendered while hovering tiles or tile edges in map-edit mode. */
interface EditGhostOverlay {
  readonly rect: TileRect;
  readonly edge?: CardinalDirection;
  readonly valid: boolean;
  readonly reason: string | null;
}

/** Pointer callbacks routed from the world canvas while map-edit mode is active. */
interface EditPointerHandlers {
  readonly onHoverTile: (tile: TileCoord | null, edge?: CardinalDirection | null) => void;
  readonly onClickTile: (tile: TileCoord, edge?: CardinalDirection) => void;
  readonly onDragTile: (tile: TileCoord) => void;
  readonly shouldDragPaintTile: (tile: TileCoord) => boolean;
}

interface BotMarkerModel {
  readonly id: string;
  readonly name: string;
  readonly providerTag: string | null;
  readonly state: WorldBot["state"];
  readonly activity: WorldBot["activity"];
  readonly appearance: AvatarAppearance;
  readonly fillColor: number;
  readonly cue: StateCueKind;
  readonly badgeText: string | null;
  readonly artifactBadge: BotArtifactBadgeModel | null;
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
  readonly degradedCount?: number;
  readonly totalProviders?: number;
  readonly degradedTooltip?: string | null;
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
  readonly speechBubbles: readonly SpeechBubbleModel[];
  readonly gatheringHighlights: readonly GatheringHighlightModel[];
  readonly activeGatheringParticipantIds: ReadonlySet<string>;
  readonly nextGatheringExpiryAtMs: number | null;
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

  let provider: string | undefined;
  if (raw.provider !== undefined) {
    if (typeof raw.provider !== "string" || raw.provider.length === 0) {
      throw new Error("Invalid bot provider in /api/world response");
    }
    provider = raw.provider;
  }

  let providerLabel: string | undefined;
  if (raw.providerLabel !== undefined) {
    if (typeof raw.providerLabel !== "string" || raw.providerLabel.length === 0) {
      throw new Error("Invalid bot providerLabel in /api/world response");
    }
    providerLabel = raw.providerLabel;
  }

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
    ...(provider !== undefined ? { provider } : {}),
    ...(providerLabel !== undefined ? { providerLabel } : {}),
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

function parseWorldMode(raw: unknown): WorldSnapshot["mode"] {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === "classic" || raw === "organic") {
    return raw;
  }
  throw new Error("Invalid mode field in /api/world response");
}

function parseTownRevision(raw: unknown): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
    return raw;
  }
  throw new Error("Invalid townRevision field in /api/world response");
}

function isFeedProviderType(value: unknown): value is ProviderHealth["type"] {
  return (
    value === "grok" ||
    value === "orca" ||
    value === "openbot" ||
    value === "hermes" ||
    value === "http-push"
  );
}

function parseProviderHealth(raw: unknown): ProviderHealth {
  if (!isRecord(raw)) {
    throw new Error("Invalid provider health entry in /api/world response");
  }
  if (
    typeof raw.providerId !== "string" ||
    raw.providerId.length === 0 ||
    !isFeedProviderType(raw.type) ||
    typeof raw.label !== "string" ||
    raw.label.length === 0 ||
    typeof raw.ok !== "boolean" ||
    typeof raw.stale !== "boolean" ||
    typeof raw.botCount !== "number" ||
    !Number.isSafeInteger(raw.botCount) ||
    raw.botCount < 0 ||
    (raw.lastUpdatedAt !== null &&
      (typeof raw.lastUpdatedAt !== "number" || !Number.isFinite(raw.lastUpdatedAt))) ||
    (raw.error !== undefined && typeof raw.error !== "string")
  ) {
    throw new Error("Invalid provider health shape in /api/world response");
  }
  return {
    providerId: raw.providerId,
    type: raw.type,
    label: raw.label,
    ok: raw.ok,
    stale: raw.stale,
    botCount: raw.botCount,
    lastUpdatedAt: raw.lastUpdatedAt,
    ...(raw.error !== undefined ? { error: raw.error } : {}),
  };
}

function parseProviders(raw: unknown): readonly ProviderHealth[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error("Invalid providers field in /api/world response");
  }
  return raw.map(parseProviderHealth);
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

  const mode = parseWorldMode(raw.mode);
  const townRevision = parseTownRevision(raw.townRevision);
  const providers = parseProviders(raw.providers);

  return {
    generatedAt: raw.generatedAt,
    feedStale: raw.feedStale,
    error: raw.error,
    bots,
    packages: parseWorldPackages(raw.packages, rosterOnlyIds),
    usage: parseWorldUsage(raw.usage),
    ...(mode !== undefined ? { mode } : {}),
    ...(townRevision !== undefined ? { townRevision } : {}),
    ...(providers !== undefined ? { providers } : {}),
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

function summarizeDegradedProviders(
  providers: readonly ProviderHealth[] | undefined,
  feedStale: boolean,
): {
  readonly degradedCount: number;
  readonly totalProviders: number;
  readonly degradedTooltip: string | null;
} {
  if (feedStale || providers === undefined || providers.length <= 1) {
    return {
      degradedCount: 0,
      totalProviders: providers?.length ?? 0,
      degradedTooltip: null,
    };
  }
  const degraded = providers.filter((provider) => !provider.ok || provider.stale);
  if (degraded.length === 0) {
    return {
      degradedCount: 0,
      totalProviders: providers.length,
      degradedTooltip: null,
    };
  }
  const lines = degraded.map((provider) => {
    const trimmedError = provider.error?.trim() ?? "";
    return trimmedError.length > 0 ? `${provider.label}: ${trimmedError}` : `${provider.label}: stale`;
  });
  return {
    degradedCount: degraded.length,
    totalProviders: providers.length,
    degradedTooltip: lines.join("\n"),
  };
}

function buildLegendEntries(
  bots: readonly Pick<WorldBot, "state">[],
  feedStale: boolean,
  providers?: readonly ProviderHealth[],
): readonly LegendEntry[] {
  const stateCounts: Record<WorldBot["state"], number> = {
    working: 0,
    collaborating: 0,
    waiting: 0,
    idle: 0,
    off: 0,
  };
  for (const bot of bots) {
    stateCounts[bot.state] += 1;
  }
  const degradedSummary = summarizeDegradedProviders(providers, feedStale);
  return LEGEND_ORDER.map((key) => {
    const visual = STATE_VISUALS[key];
    const count = key === "feed-stale" ? null : stateCounts[key];
    const hasPartialDegraded =
      key === "feed-stale" && !feedStale && degradedSummary.degradedCount > 0;
    return {
      key,
      label: STATE_LABELS[key],
      color: STATE_COLORS[key],
      cue: visual.cue,
      badgeText: visual.badgeText,
      alpha: visual.alpha,
      active: count === null ? feedStale : count > 0,
      count,
      ...(hasPartialDegraded
        ? {
            degradedCount: degradedSummary.degradedCount,
            totalProviders: degradedSummary.totalProviders,
            degradedTooltip: degradedSummary.degradedTooltip,
          }
        : {}),
    };
  });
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
  if (townMap === null || townMap === undefined) {
    return owners;
  }
  const homeRegions = townMapRegions(townMap).filter((region) => region.roomType === "home");
  if (homeRegions.length === 0) {
    return owners;
  }
  const nameById = new Map<string, string>();
  if (bots !== null) {
    for (const bot of bots) {
      nameById.set(bot.id, bot.name);
    }
  }
  const beds = townMap.furniture.filter((item) => item.kind === "bed");
  for (const region of homeRegions) {
    const bed = beds.find((item) => isTileInRect(item.origin, region.rect));
    const ownerName =
      bed?.assignedBotId !== undefined ? nameById.get(bed.assignedBotId)?.trim() : undefined;
    if (ownerName !== undefined && ownerName.length > 0) {
      owners.set(region.id, { text: ownerName, assigned: true });
    } else {
      owners.set(region.id, { text: UNASSIGNED_HOME_OWNER_TEXT, assigned: false });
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
  placementOptions?: PlaceBotsOptions,
  organicSocial?: OrganicSocialOverview | null,
): WorldViewModel {
  const effectiveSocial = snapshot.mode === "classic" ? null : (organicSocial ?? null);
  const effectivePlacementOptions: PlaceBotsOptions | undefined =
    effectiveSocial !== null && effectiveSocial.gatherings.length > 0
      ? {
          ...placementOptions,
          gatherings: placementOptions?.gatherings ?? effectiveSocial.gatherings,
          nowMs: placementOptions?.nowMs ?? nowMs,
        }
      : placementOptions;

  const placed = placeBots(snapshot.bots, layout, effectivePlacementOptions);
  const zoneLabels =
    precomputedZoneLabels ??
    buildZoneLabels(
      layout,
      projection,
      undefined,
      resolveHomeOwnersByRoomId(layout.townMap, snapshot.bots),
    );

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
  const presentBotIds = new Set(placed.map((entry) => entry.bot.id));
  const socialView = buildOrganicSocialViewModel({
    overview: effectiveSocial,
    layout,
    presentBotIds,
    rosterOnlyIds,
    nowMs,
  });

  const multiProvider = hasMultipleProviders(snapshot.bots);
  const duplicateNames = multiProvider ? collectDuplicateBotNames(snapshot.bots) : undefined;
  const markerById = new Map<string, BotMarkerModel>();
  const markers: BotMarkerModel[] = placed.map((entry) => {
    const visual = STATE_VISUALS[entry.bot.state];
    const alpha = snapshot.feedStale
      ? visual.alpha * FEED_STALE_MARKER_ALPHA
      : visual.alpha;
    const marker: BotMarkerModel = {
      id: entry.bot.id,
      name: entry.bot.name,
      providerTag: resolveBotProviderTag(entry.bot, multiProvider, duplicateNames),
      state: entry.bot.state,
      activity: entry.bot.rosterOnly ? null : entry.bot.activity,
      appearance: entry.bot.appearance,
      fillColor: STATE_COLORS[entry.bot.state],
      cue: visual.cue,
      badgeText: visual.badgeText,
      artifactBadge: entry.bot.rosterOnly
        ? null
        : (socialView.artifactBadgesByBotId.get(entry.bot.id) ?? null),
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

  const legend = buildLegendEntries(snapshot.bots, snapshot.feedStale, snapshot.providers);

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
    speechBubbles: socialView.speechBubbles,
    gatheringHighlights: socialView.gatheringHighlights,
    activeGatheringParticipantIds: socialView.activeGatheringParticipantIds,
    nextGatheringExpiryAtMs: socialView.nextGatheringExpiryAtMs,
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
  readonly artifactBadgeNode: Graphics;
  readonly nameLabel: Text;
  readonly peersLabel: Text;
  name: string;
  providerTag: string | null;
  providerTagBg: Graphics | null;
  providerTagLabel: Text | null;
  state: WorldBot["state"];
  activity: WorldBot["activity"];
  placedTile: TileCoord;
  stroll: IdleStrollState;
  peersText: string | null;
  appearance: AvatarAppearance;
  metrics: AvatarVisualMetrics;
  cue: StateCueKind;
  badgeGlyph: string | null;
  artifactBadge: BotArtifactBadgeModel | null;
  fillColor: number;
  radius: number;
  worldScale: number;
  tween: TileTween;
  screen: ScreenPoint;
  labelRect: LabelRect;
  leaderFrom: ScreenPoint | null;
  leaderTo: ScreenPoint | null;
}

interface SpeechBubbleNodes {
  readonly botId: string;
  readonly container: Container;
  readonly bg: Graphics;
  readonly text: Text;
  lastDrawKey: string;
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

const FOOTER_PAD_X = 16;
const FOOTER_PAD_Y = 10;
const FOOTER_TITLE_TEXT = "BOT WORLD";
const FOOTER_TITLE_FONT_SIZE = 11;
const FOOTER_TITLE_LETTER_SPACING = 1.2;
const FOOTER_UPDATED_FONT_SIZE = 11;
const FOOTER_LEGEND_FONT_SIZE = 12;
const FOOTER_HEADER_WIDTH = 104;
const FOOTER_HEADER_GAP_X = 12;
const FOOTER_HEADER_INLINE_UPDATED_GAP_X = 12;
const FOOTER_HEADER_STACKED_LINE_HEIGHT = 16;
const FOOTER_HEADER_STACKED_GAP_Y = 6;
const FOOTER_ROW_HEIGHT = 22;
const FOOTER_ROW_GAP_Y = 4;
const FOOTER_ITEM_ICON_CENTER_X = 10;
const FOOTER_ITEM_TEXT_OFFSET_X = 24;
const FOOTER_ITEM_GAP_X = 10;
const FOOTER_MIN_LEGEND_BLOCK_HEIGHT = 32;
const FOOTER_ACTION_RESERVE_RIGHT = 156;
const FOOTER_BANNER_PAD_X = 10;
const FOOTER_BANNER_PAD_Y = 6;
const FOOTER_BANNER_LINE_HEIGHT = 14;
const FOOTER_BANNER_TITLE_GAP_X = 12;
const FOOTER_BANNER_TITLE_GAP_Y = 3;
const FOOTER_BANNER_GAP_Y = 8;

const TOWN_LOAD_WARNING_BANNER: StaleBannerModel = {
  title: "SAVED TOWN NOT LOADED",
  reason: "The saved town could not be loaded. Showing the default town.",
};

interface FooterBannerPlacement {
  readonly banner: StaleBannerModel;
  readonly accentColor: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly textWidth: number;
  readonly inlineReasonX: number | null;
  readonly titleHeight: number;
}

interface FooterLayout {
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly titlePos: ScreenPoint;
  readonly updatedPos: ScreenPoint;
  readonly items: readonly ScreenPoint[];
  readonly banners: readonly FooterBannerPlacement[];
}

function formatLegendEntryText(entry: LegendEntry): string {
  if (entry.count !== null) {
    return `${entry.label} (${entry.count})`;
  }
  if (entry.active) {
    return `${entry.label} — ACTIVE`;
  }
  if (
    entry.degradedCount !== undefined &&
    entry.degradedCount > 0 &&
    entry.totalProviders !== undefined
  ) {
    return `${entry.label} (${entry.degradedCount}/${entry.totalProviders} degraded)`;
  }
  return entry.label;
}

function computeFooterLayout(
  windowWidth: number,
  windowHeight: number,
  legend: readonly LegendEntry[],
  staleBanner: StaleBannerModel | null,
  townLoadWarning: boolean,
): FooterLayout {
  const safeWidth = Math.max(1, windowWidth);
  const safeHeight = Math.max(1, windowHeight);

  const activeBanners: { readonly banner: StaleBannerModel; readonly accentColor: number }[] = [];
  if (staleBanner !== null) {
    activeBanners.push({ banner: staleBanner, accentColor: STATE_COLORS["feed-stale"] });
  }
  if (townLoadWarning) {
    activeBanners.push({
      banner: TOWN_LOAD_WARNING_BANNER,
      accentColor: STATE_COLORS.waiting,
    });
  }

  const bannerWidth = Math.max(80, safeWidth - FOOTER_PAD_X * 2);
  const bannerTextWidth = Math.max(40, bannerWidth - FOOTER_BANNER_PAD_X * 2);
  const bannerMeasures = activeBanners.map(({ banner, accentColor }) => {
    const titleSingleWidth = estimateTextWidth(banner.title, 11);
    const reasonSingleWidth = estimateTextWidth(banner.reason, 11);
    const fitsInline =
      !banner.title.includes("\n") &&
      !banner.reason.includes("\n") &&
      titleSingleWidth + FOOTER_BANNER_TITLE_GAP_X + reasonSingleWidth <= bannerTextWidth;
    if (fitsInline) {
      return {
        banner,
        accentColor,
        width: bannerWidth,
        height: FOOTER_BANNER_PAD_Y * 2 + FOOTER_BANNER_LINE_HEIGHT,
        textWidth: bannerTextWidth,
        inlineReasonX: FOOTER_BANNER_PAD_X + titleSingleWidth + FOOTER_BANNER_TITLE_GAP_X,
        titleHeight: FOOTER_BANNER_LINE_HEIGHT,
      };
    }
    const titleHeight = estimateWrappedTextHeight(
      banner.title,
      11,
      FOOTER_BANNER_LINE_HEIGHT,
      bannerTextWidth,
    );
    const reasonHeight = estimateWrappedTextHeight(
      banner.reason,
      11,
      FOOTER_BANNER_LINE_HEIGHT,
      bannerTextWidth,
    );
    return {
      banner,
      accentColor,
      width: bannerWidth,
      height: FOOTER_BANNER_PAD_Y * 2 + titleHeight + FOOTER_BANNER_TITLE_GAP_Y + reasonHeight,
      textWidth: bannerTextWidth,
      inlineReasonX: null,
      titleHeight,
    };
  });

  let bannersTotalHeight = 0;
  for (const measure of bannerMeasures) {
    bannersTotalHeight += measure.height + FOOTER_BANNER_GAP_Y;
  }

  const contentLeft = FOOTER_PAD_X;
  const contentRight = Math.max(contentLeft + 80, safeWidth - FOOTER_ACTION_RESERVE_RIGHT);
  const availableWidth = contentRight - contentLeft;

  const itemWidths = legend.map(
    (entry) =>
      FOOTER_ITEM_TEXT_OFFSET_X +
      estimateTextWidth(formatLegendEntryText(entry), FOOTER_LEGEND_FONT_SIZE),
  );
  const totalItemsSingleRowWidth =
    itemWidths.reduce((sum, width) => sum + width, 0) +
    Math.max(0, itemWidths.length - 1) * FOOTER_ITEM_GAP_X;

  const inlineItemsStartX = contentLeft + FOOTER_HEADER_WIDTH + FOOTER_HEADER_GAP_X;
  const inlineAvailableWidth = contentRight - inlineItemsStartX;
  const fitsSingleRowInline = totalItemsSingleRowWidth <= inlineAvailableWidth;

  let relativeTitlePos: ScreenPoint;
  let relativeUpdatedPos: ScreenPoint;
  const relativeItems: ScreenPoint[] = [];
  let legendBlockHeight: number;

  if (fitsSingleRowInline) {
    relativeTitlePos = { x: contentLeft, y: 1 };
    relativeUpdatedPos = { x: contentLeft, y: 16 };
    const rowY = Math.floor((FOOTER_MIN_LEGEND_BLOCK_HEIGHT - FOOTER_ROW_HEIGHT) / 2);
    let cursorX = inlineItemsStartX;
    for (const width of itemWidths) {
      relativeItems.push({ x: cursorX, y: rowY });
      cursorX += width + FOOTER_ITEM_GAP_X;
    }
    legendBlockHeight = FOOTER_MIN_LEGEND_BLOCK_HEIGHT;
  } else {
    const titleWidth = estimateTextWidth(
      FOOTER_TITLE_TEXT,
      FOOTER_TITLE_FONT_SIZE,
      FOOTER_TITLE_LETTER_SPACING,
    );
    let headerHeight: number;
    if (
      titleWidth + FOOTER_HEADER_INLINE_UPDATED_GAP_X + FOOTER_HEADER_WIDTH <=
      availableWidth
    ) {
      relativeTitlePos = { x: contentLeft, y: 1 };
      relativeUpdatedPos = {
        x: contentLeft + titleWidth + FOOTER_HEADER_INLINE_UPDATED_GAP_X,
        y: 1,
      };
      headerHeight = FOOTER_HEADER_STACKED_LINE_HEIGHT;
    } else {
      relativeTitlePos = { x: contentLeft, y: 1 };
      relativeUpdatedPos = { x: contentLeft, y: 16 };
      headerHeight = 30;
    }

    const rowsStartY = headerHeight + FOOTER_HEADER_STACKED_GAP_Y;
    let rowIndex = 0;
    let cursorX = contentLeft;
    let cursorY = rowsStartY;
    for (const width of itemWidths) {
      if (cursorX > contentLeft && cursorX + width > contentRight) {
        rowIndex += 1;
        cursorX = contentLeft;
        cursorY = rowsStartY + rowIndex * (FOOTER_ROW_HEIGHT + FOOTER_ROW_GAP_Y);
      }
      relativeItems.push({ x: cursorX, y: cursorY });
      cursorX += width + FOOTER_ITEM_GAP_X;
    }
    const rowCount = itemWidths.length > 0 ? rowIndex + 1 : 0;
    const rowsHeight =
      rowCount > 0 ? rowCount * FOOTER_ROW_HEIGHT + (rowCount - 1) * FOOTER_ROW_GAP_Y : 0;
    legendBlockHeight = Math.max(
      FOOTER_MIN_LEGEND_BLOCK_HEIGHT,
      headerHeight + FOOTER_HEADER_STACKED_GAP_Y + rowsHeight,
    );
  }

  const totalHeight = FOOTER_PAD_Y + bannersTotalHeight + legendBlockHeight + FOOTER_PAD_Y;
  const footerY = safeHeight - totalHeight;

  const banners: FooterBannerPlacement[] = [];
  let bannerCursorY = footerY + FOOTER_PAD_Y;
  for (const measure of bannerMeasures) {
    banners.push({
      banner: measure.banner,
      accentColor: measure.accentColor,
      x: FOOTER_PAD_X,
      y: bannerCursorY,
      width: measure.width,
      height: measure.height,
      textWidth: measure.textWidth,
      inlineReasonX: measure.inlineReasonX,
      titleHeight: measure.titleHeight,
    });
    bannerCursorY += measure.height + FOOTER_BANNER_GAP_Y;
  }

  const legendTopY = bannerCursorY;
  return {
    y: footerY,
    width: safeWidth,
    height: totalHeight,
    titlePos: {
      x: relativeTitlePos.x,
      y: legendTopY + relativeTitlePos.y,
    },
    updatedPos: {
      x: relativeUpdatedPos.x,
      y: legendTopY + relativeUpdatedPos.y,
    },
    items: relativeItems.map((item) => ({
      x: item.x,
      y: legendTopY + item.y,
    })),
    banners,
  };
}

function legendStateKey(legend: readonly LegendEntry[]): string {
  return legend
    .map(
      (entry) =>
        `${entry.key}:${entry.count ?? (entry.active ? 1 : 0)}:${entry.degradedCount ?? 0}/${entry.totalProviders ?? 0}:${entry.degradedTooltip ?? ""}`,
    )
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

const ARTIFACT_BADGE_FILL = 0xfbbf24;
const ARTIFACT_BADGE_HIGHLIGHT = 0xfef3c7;
const GATHERING_HIGHLIGHT_FILL = 0xfbbf24;
const GATHERING_HIGHLIGHT_FILL_ALPHA = 0.16;
const GATHERING_HIGHLIGHT_STROKE = 0xfde68a;
const GATHERING_HIGHLIGHT_STROKE_ALPHA = 0.45;
const SPEECH_BUBBLE_BORDER_COLOR = 0x94a3b8;
const SPEECH_BUBBLE_RADIUS = 7;
const SPEECH_BUBBLE_TAIL_HALF_WIDTH = 5;

function drawArtifactBadge(
  graphics: Graphics,
  metrics: AvatarVisualMetrics,
  radius: number,
  artifactBadge: BotArtifactBadgeModel | null,
): void {
  graphics.clear();
  if (artifactBadge === null) {
    graphics.visible = false;
    return;
  }
  const badge = computeAvatarBadgeGeometry(metrics, radius);
  const x = -badge.x;
  const y = badge.y;
  const size = Math.max(3.5, Math.min(7.5, badge.radius * 0.92));
  const glint = Math.max(1.4, size * 0.38);

  graphics
    .poly([x, y - size, x + size, y, x, y + size, x - size, y])
    .fill(ARTIFACT_BADGE_FILL)
    .stroke({ color: LEGEND_BG_COLOR, width: 1.2 })
    .poly([x, y - glint, x + glint, y, x, y + glint, x - glint, y])
    .fill(ARTIFACT_BADGE_HIGHLIGHT);
  graphics.visible = true;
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
  readonly editClickEdge: CardinalDirection | null;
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
  private readonly zoneIdByTileKey: ReadonlyMap<string, string>;
  private readonly root: Container;
  private readonly floorLayer: Container;
  private readonly floorGraphics: Graphics;
  private readonly gatheringHighlightLayer: Graphics;
  private readonly linkLayer: Graphics;
  private readonly sceneLayer: Container;
  private readonly leaderLayer: Graphics;
  private readonly signLayer: Container;
  private readonly labelLayer: Container;
  private readonly bubbleLayer: Container;
  private readonly hudLayer: Container;
  private readonly hudPanel: Graphics;
  private readonly hudTitle: Text;
  private readonly hudUpdatedText: Text;
  private readonly hudLegendRowsLayer: Container;
  private readonly hudBannerLayer: Container;
  private readonly hudProviderTooltipLayer: Container;
  private readonly hudProviderTooltipBg: Graphics;
  private readonly hudProviderTooltipText: Text;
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
  private hoveredVaultRoom: { readonly id: string; readonly rect: TileRect } | null = null;
  private hoveredZoneId: string | null = null;
  private sceneEntries: SceneEntry[] = [];
  private readonly markerNodes = new Map<string, MarkerNodes>();
  private orderedMarkers: MarkerNodes[] = [];
  private readonly bubbleNodes = new Map<string, SpeechBubbleNodes>();
  private readonly parcelNodes = new Map<string, ParcelNodes>();
  private readonly parcelRouteCache: ParcelRouteCache = new Map();
  private placedByBotId: ReadonlyMap<string, TileCoord> = new Map();
  private activeLinks: readonly LinkPair[] = [];
  private organicSocial: OrganicSocialOverview | null = null;
  private lastOrganicSocialKey = "null";
  private activeGatheringHighlights: readonly GatheringHighlightModel[] = [];
  private activeGatheringParticipantIds: ReadonlySet<string> = new Set();
  private gatheringNextExpiryAtMs: number | null = null;
  private lastRosterOnlyIds: ReadonlySet<string> = new Set();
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
  private windowWidth = 960;
  private windowHeight = 640;
  private footerHeight = 0;
  private lastFooterLayout: FooterLayout;
  private lastLegendEntries: readonly LegendEntry[] = buildLegendEntries([], false);
  private onFooterHeightChange: ((height: number) => void) | null = null;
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
    if (event.global.y >= this.getViewportSize().height) {
      if (this.editMode) {
        this.editPointerHandlers?.onHoverTile(null);
      } else {
        this.clearHoverPopups();
      }
      return;
    }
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
          editClickEdge: null,
        };
        return;
      }
      if (event.button !== 0) {
        return;
      }
      const picked = this.pickTileEdgeAt(event.global);
      this.notifyEditHover(picked);
      if (picked !== null && this.editPointerHandlers?.shouldDragPaintTile(picked.tile)) {
        this.editDragStroke.active = true;
        this.editDragStroke.lastTileKey = tileKey(picked.tile);
        this.editPointerHandlers.onDragTile(picked.tile);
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
        editClickTile: picked?.tile ?? null,
        editClickEdge: picked?.edge ?? null,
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
      editClickEdge: null,
    };
  };
  private readonly onRootPointerMove = (event: FederatedPointerEvent): void => {
    const x = event.global.x;
    const y = event.global.y;
    const aboveFooter = y < this.getViewportSize().height;
    if (this.editMode && this.groundDrag === null) {
      if (!isCanvasPointerEvent(event) || !aboveFooter) {
        this.editPointerHandlers?.onHoverTile(null);
        return;
      }
      const picked = this.pickTileEdgeAt(event.global);
      this.notifyEditHover(picked);
      if (this.editDragStroke.active && picked !== null) {
        const key = tileKey(picked.tile);
        if (key !== this.editDragStroke.lastTileKey) {
          this.editDragStroke.lastTileKey = key;
          this.editPointerHandlers?.onDragTile(picked.tile);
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
      if (!isCanvasPointerEvent(event) || !aboveFooter) {
        this.clearHoverPopups();
      } else {
        const tile = this.pickTileAt(event.global);
        this.setHoveredVaultRoom(this.findUsageVaultRoomAtTile(tile));
        this.setHoveredZoneId(this.findZoneIdAtTile(tile));
      }
      return;
    }
    if (!this.groundDrag.moved) {
      if (Math.hypot(x - this.groundDrag.startX, y - this.groundDrag.startY) < DRAG_THRESHOLD_PX) {
        return;
      }
      this.groundDrag.moved = true;
      this.lastEmptyTap = null;
      this.clearHoverPopups();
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
        this.editPointerHandlers?.onClickTile(
          drag.editClickTile,
          drag.editClickEdge ?? undefined,
        );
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
    this.clearHoverPopups();
    if (this.editMode && !this.editDragStroke.active) {
      this.editPointerHandlers?.onHoverTile(null);
    }
  };
  private readonly onBackgroundTap = (event: FederatedPointerEvent): void => {
    if (this.editMode) {
      return;
    }
    if (event.global.y >= this.getViewportSize().height) {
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
      layout.stations
        .filter((station) => station.role === "rest")
        .map((station) => tileKey(station.tile)),
    );
    this.zoneIdByTileKey = buildZoneLookup(layout).idByTileKey;
    this.ticker = ticker ?? null;
    this.onSelectBot = onSelectBot ?? null;
    this.ownsSpriteCache = spriteCache === undefined;
    this.spriteCache = spriteCache ?? createAvatarSpriteCache();
    this.unsubscribeSpriteLoad = this.spriteCache.onBodyLoaded(this.onSpriteBodyLoaded);
    this.lastFooterLayout = computeFooterLayout(
      this.windowWidth,
      this.windowHeight,
      this.lastLegendEntries,
      null,
      false,
    );
    this.footerHeight = this.lastFooterLayout.height;
    const initialMapViewport = this.getViewportSize();
    this.baseProjection = fitGridProjection(
      layout.cols,
      layout.rows,
      initialMapViewport.width,
      initialMapViewport.height,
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
    this.gatheringHighlightLayer = new Graphics({ label: "gathering-highlight-layer" });
    this.gatheringHighlightLayer.visible = false;
    this.linkLayer = new Graphics({ label: "link-layer" });
    this.sceneLayer = new Container({ label: "scene-layer" });
    this.leaderLayer = new Graphics({ label: "leader-layer" });
    this.signLayer = new Container({ label: "sign-layer" });
    this.labelLayer = new Container({ label: "label-layer" });
    this.bubbleLayer = new Container({ label: "bubble-layer" });
    this.hudLayer = new Container({ label: "hud-layer" });

    this.hudPanel = new Graphics();
    this.hudTitle = new Text({
      text: FOOTER_TITLE_TEXT,
      style: {
        fontFamily: "system-ui, -apple-system, sans-serif",
        fontSize: FOOTER_TITLE_FONT_SIZE,
        fontWeight: "700",
        letterSpacing: FOOTER_TITLE_LETTER_SPACING,
        fill: ZONE_LABEL_COLOR,
      },
    });

    this.hudUpdatedText = new Text({
      text: "",
      style: {
        fontFamily: "system-ui, -apple-system, sans-serif",
        fontSize: FOOTER_UPDATED_FONT_SIZE,
        fill: ZONE_LABEL_COLOR,
      },
    });

    this.hudLegendRowsLayer = new Container();
    this.hudBannerLayer = new Container();
    this.hudProviderTooltipLayer = new Container({ label: "provider-tooltip" });
    this.hudProviderTooltipBg = new Graphics({ label: "provider-tooltip-bg" });
    this.hudProviderTooltipText = new Text({
      text: "",
      style: {
        fontFamily: "system-ui, -apple-system, sans-serif",
        fontSize: 11,
        lineHeight: 15,
        fill: LABEL_TEXT_COLOR,
      },
    });
    this.hudProviderTooltipLayer.addChild(
      this.hudProviderTooltipBg,
      this.hudProviderTooltipText,
    );
    this.hudProviderTooltipLayer.visible = false;
    this.hudLayer.addChild(
      this.hudPanel,
      this.hudTitle,
      this.hudUpdatedText,
      this.hudLegendRowsLayer,
      this.hudBannerLayer,
      this.hudProviderTooltipLayer,
    );
    this.positionFooterHeader(this.lastFooterLayout);
    this.drawFooterPanel(this.lastFooterLayout, false);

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
      this.gatheringHighlightLayer,
      this.linkLayer,
      this.sceneLayer,
      this.leaderLayer,
      this.signLayer,
      this.labelLayer,
      this.bubbleLayer,
      this.hudLayer,
      this.usageTooltipLayer,
      this.editOverlayLayer,
    );
    this.root.eventMode = "static";
    this.root.hitArea = new Rectangle(0, 0, initialMapViewport.width, initialMapViewport.height);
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

  /** Returns the current placed tile per bot id. */
  getPlacedTiles(): ReadonlyMap<string, TileCoord> {
    return this.placedByBotId;
  }

  /**
   * Seeds last-known walkable bot tiles from a prior renderer (e.g. across a town-spec swap),
   * optionally translating each coordinate by `offset` (for north/west town expands and cancels).
   */
  carryPlacedTilesFrom(
    previousPlacedTiles: ReadonlyMap<string, TileCoord>,
    offset: TileOffset = { dx: 0, dy: 0 },
  ): void {
    const carried = new Map<string, TileCoord>();
    for (const [botId, tile] of previousPlacedTiles) {
      const shifted: TileCoord =
        offset.dx === 0 && offset.dy === 0
          ? tile
          : { x: tile.x + offset.dx, y: tile.y + offset.dy };
      if (
        shifted.x >= 0 &&
        shifted.y >= 0 &&
        shifted.x < this.layout.cols &&
        shifted.y < this.layout.rows &&
        (this.layout.walkableTiles === undefined ||
          this.layout.walkableTiles.has(tileKey(shifted)))
      ) {
        carried.set(botId, shifted);
      }
    }
    this.placedByBotId = carried;
  }

  /** Returns the current fitted base projection before interactive camera pan/zoom. */
  getBaseProjection(): GridProjection {
    return this.baseProjection;
  }

  /** Returns the current height (in CSS px) reserved by the bottom footer legend bar. */
  getFooterHeight(): number {
    return this.footerHeight;
  }

  /** Registers a listener invoked whenever the bottom footer bar's height changes. */
  setOnFooterHeightChange(listener: ((height: number) => void) | null): void {
    this.onFooterHeightChange = listener;
  }

  /**
   * Re-applies a camera from a previous layout/base projection onto this renderer's
   * current layout and viewport, preserving zoom and centered tile (or exact pan when
   * the base projection did not change).
   */
  carryCameraFrom(
    previousCamera: CameraState,
    previousBaseProjection: GridProjection,
    previousViewport: ViewportSize = this.getViewportSize(),
  ): void {
    const viewport = this.getViewportSize();
    const nextCamera = rebaseCameraOnResize({
      camera: previousCamera,
      previousBaseProjection,
      nextBaseProjection: this.baseProjection,
      previousViewport,
      nextViewport: viewport,
      nextBounds: this.worldBounds,
    });
    this.setCamera(nextCamera);
  }

  /** Zooms the camera by multiplicative `factor` about `screenPoint`, re-laying out screen-space overlays. */
  zoomAt(factor: number, screenPoint: ScreenPoint): void {
    const viewport = this.getViewportSize();
    if (screenPoint.y >= viewport.height) {
      return;
    }
    const nextCamera = zoomCameraAtPoint(
      this.camera,
      factor,
      screenPoint,
      this.worldBounds,
      viewport,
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

  /**
   * Centers the camera on the region matching `label` (case-insensitive match on region
   * `label` or `id`), clamping pan to the map bounds. No-op and returns `false` if unknown.
   */
  focusRegionByLabel(label: string): boolean {
    const target = label.trim().toLowerCase();
    if (target.length === 0 || this.townMap === null) {
      return false;
    }
    const regions = townMapRegions(this.townMap);
    const matched =
      regions.find((region) => region.label.trim().toLowerCase() === target) ??
      regions.find((region) => region.id.trim().toLowerCase() === target);
    if (matched === undefined) {
      return false;
    }
    const { rect } = matched;
    const centerWorld = tileToScreen(
      { x: rect.x + rect.width / 2 - 0.5, y: rect.y + rect.height / 2 - 0.5 },
      this.baseProjection,
    );
    const viewport = this.getViewportSize();
    const nextCamera = clampCameraPan(
      {
        zoom: this.camera.zoom,
        panX: viewport.width / 2 - centerWorld.x * this.camera.zoom,
        panY: viewport.height / 2 - centerWorld.y * this.camera.zoom,
      },
      this.worldBounds,
      viewport,
    );
    this.setCamera(nextCamera);
    return true;
  }

  resize(width: number, height: number): void {
    const previousViewport = this.getViewportSize();
    const previousFooterHeight = this.footerHeight;

    this.windowWidth = Math.max(1, width);
    this.windowHeight = Math.max(1, height);
    this.relayoutFooter();

    this.applyMapViewportChange(previousViewport);
    if (this.lastSnapshot !== null) {
      this.render(this.lastSnapshot, this.currentNowMs);
    }
    if (this.footerHeight !== previousFooterHeight) {
      this.onFooterHeightChange?.(this.footerHeight);
    }
  }

  private relayoutFooter(): void {
    this.hudProviderTooltipLayer.visible = false;
    const nextFooterLayout = computeFooterLayout(
      this.windowWidth,
      this.windowHeight,
      this.lastLegendEntries,
      this.lastStaleBanner,
      this.townLoadWarning,
    );
    this.lastFooterLayout = nextFooterLayout;
    this.footerHeight = nextFooterLayout.height;
    this.positionFooterHeader(nextFooterLayout);
    this.positionLegendRows(nextFooterLayout.items);
    this.rebuildPanelAndBanner(nextFooterLayout, this.feedStale);
  }

  private applyMapViewportChange(previousViewport: ViewportSize): void {
    const previousBaseProjection = this.baseProjection;
    const nextViewport = this.getViewportSize();

    this.root.hitArea = new Rectangle(0, 0, nextViewport.width, nextViewport.height);
    this.baseProjection = fitGridProjection(
      this.layout.cols,
      this.layout.rows,
      nextViewport.width,
      nextViewport.height,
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
    this.redrawGatheringHighlights();
    this.redrawEditGhost();
    this.redrawUsageTooltip();
  }

  /** Picks the discrete map tile under `screenPoint` via the camera's `screenToTile`. */
  private pickTileAt(screenPoint: ScreenPoint): TileCoord | null {
    return pickTileAtScreen(screenPoint, this.baseProjection, this.camera, {
      cols: this.layout.cols,
      rows: this.layout.rows,
    });
  }

  /** Picks the discrete map tile and nearest cardinal edge under `screenPoint`. */
  private pickTileEdgeAt(screenPoint: ScreenPoint): PickedTileEdge | null {
    return pickTileEdgeAtScreen(screenPoint, this.baseProjection, this.camera, {
      cols: this.layout.cols,
      rows: this.layout.rows,
    });
  }

  private notifyEditHover(picked: PickedTileEdge | null): void {
    if (picked === null) {
      this.editPointerHandlers?.onHoverTile(null);
    } else {
      this.editPointerHandlers?.onHoverTile(picked.tile, picked.edge);
    }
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
      this.clearHoverPopups();
    } else {
      this.endEditDrag();
      this.setEditGhost(null);
    }
    for (const nodes of this.markerNodes.values()) {
      nodes.container.eventMode = enabled ? "none" : "static";
      nodes.container.cursor = enabled ? "default" : "pointer";
    }
    this.redrawGatheringHighlights();
    this.syncSpeechBubbles();
  }

  /** Updates the organic social overview (encounters, roaming artifacts, and active gatherings). */
  setOrganicSocial(overview: OrganicSocialOverview | null): void {
    const nextKey = organicSocialVisualKey(overview);
    if (nextKey === this.lastOrganicSocialKey) {
      this.organicSocial = overview;
      return;
    }
    this.organicSocial = overview;
    this.lastOrganicSocialKey = nextKey;
    if (this.lastSnapshot !== null) {
      const nowMs = this.currentNowMs > 0 ? this.currentNowMs : Date.now();
      this.render(this.lastSnapshot, nowMs);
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

  /** Computes and applies the footer height for `snapshot` before projection-dependent work. */
  syncFooterForSnapshot(snapshot: WorldSnapshot): FooterLayout {
    const nextLegend = buildLegendEntries(
      snapshot.bots,
      snapshot.feedStale,
      snapshot.providers,
    );
    const nextStaleBanner = buildStaleBanner(snapshot);
    const nextFooterLayout = computeFooterLayout(
      this.windowWidth,
      this.windowHeight,
      nextLegend,
      nextStaleBanner,
      this.townLoadWarning,
    );
    const previousFooterHeight = this.footerHeight;
    if (nextFooterLayout.height !== previousFooterHeight) {
      const previousViewport = this.getViewportSize();
      this.footerHeight = nextFooterLayout.height;
      this.applyMapViewportChange(previousViewport);
      this.onFooterHeightChange?.(this.footerHeight);
    }
    return nextFooterLayout;
  }

  render(snapshot: WorldSnapshot, nowMs: number = Date.now()): void {
    const nextFooterLayout = this.syncFooterForSnapshot(snapshot);

    const nextHomeOwners = resolveHomeOwnersByRoomId(this.townMap, snapshot.bots);
    const nextHomeOwnersKey = homeOwnersStateKey(nextHomeOwners);
    if (nextHomeOwnersKey !== this.lastHomeOwnersKey) {
      this.homeOwnersByRoomId = nextHomeOwners;
      this.lastHomeOwnersKey = nextHomeOwnersKey;
      this.zoneLabels = this.computeZoneLabels();
      drawZoneSigns(this.signLayer, this.visibleZoneLabels());
    }

    const effectiveSocial = snapshot.mode === "classic" ? null : this.organicSocial;
    const view = buildWorldViewModel(
      snapshot,
      this.layout,
      this.viewProjection,
      nowMs,
      this.zoneLabels,
      this.placedByBotId.size > 0 ? { currentTiles: this.placedByBotId } : undefined,
      effectiveSocial,
    );
    this.lastSnapshot = snapshot;
    this.currentNowMs = nowMs;
    this.feedStale = view.feedStale;
    this.lastRosterOnlyIds = collectRosterOnlyIds(snapshot.bots);
    this.activeGatheringHighlights = view.gatheringHighlights;
    this.activeGatheringParticipantIds = view.activeGatheringParticipantIds;
    this.gatheringNextExpiryAtMs = view.nextGatheringExpiryAtMs;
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
    this.redrawGatheringHighlights();
    this.reconcileMarkers(view.markers);
    this.reconcileParcels(view.parcelViews, nowMs);
    this.syncPackagePile(view.packagesInFlight);
    this.syncUsageVault(snapshot.usage ?? null, nowMs);
    this.syncSceneWithLabelLayout();
    this.drawLegend(view, nextFooterLayout);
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
    const previousFooterHeight = this.footerHeight;
    const previousViewport = this.getViewportSize();
    this.lastHudTownLoadWarning = visible;
    this.relayoutFooter();

    if (this.footerHeight !== previousFooterHeight) {
      this.applyMapViewportChange(previousViewport);
      if (this.lastSnapshot !== null) {
        this.render(this.lastSnapshot, this.currentNowMs);
      }
      this.onFooterHeightChange?.(this.footerHeight);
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
    this.onFooterHeightChange = null;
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
    this.hoveredZoneId = null;
    this.sceneEntries = [];
    this.markerNodes.clear();
    this.orderedMarkers = [];
    this.bubbleNodes.clear();
    this.parcelNodes.clear();
    this.parcelRouteCache.clear();
    this.placedByBotId = new Map();
    this.activeLinks = [];
    this.organicSocial = null;
    this.lastOrganicSocialKey = "null";
    this.activeGatheringHighlights = [];
    this.activeGatheringParticipantIds = new Set();
    this.gatheringNextExpiryAtMs = null;
    this.lastRosterOnlyIds = new Set();
    this.currentNowMs = 0;
    this.parcelNextUpdateAtMs = null;
    this.root.removeFromParent();
    this.root.destroy({ children: true });
    if (this.ownsSpriteCache) {
      this.spriteCache.destroy();
    }
  }

  private getViewportSize(): ViewportSize {
    return computeMapViewport(this.windowWidth, this.windowHeight, this.footerHeight);
  }

  private computeZoneLabels(): readonly ZoneLabelModel[] {
    return buildZoneLabels(
      this.layout,
      this.viewProjection,
      this.getViewportSize(),
      this.homeOwnersByRoomId,
    );
  }

  private visibleZoneLabels(): readonly ZoneLabelModel[] {
    if (this.editMode || this.hoveredZoneId === null) {
      return [];
    }
    const match = this.zoneLabels.find((label) => label.id === this.hoveredZoneId);
    return match !== undefined ? [match] : [];
  }

  private findZoneIdAtTile(tile: TileCoord | null): string | null {
    if (tile === null) {
      return null;
    }
    return this.zoneIdByTileKey.get(tileKey(tile)) ?? null;
  }

  private setHoveredZoneId(zoneId: string | null): void {
    const nextId = this.editMode ? null : zoneId;
    if (nextId === this.hoveredZoneId) {
      return;
    }
    this.hoveredZoneId = nextId;
    drawZoneSigns(this.signLayer, this.visibleZoneLabels());
  }

  private clearHoverPopups(): void {
    this.setHoveredVaultRoom(null);
    this.setHoveredZoneId(null);
  }

  private applyWorldLayerTransform(): void {
    this.floorLayer.position.set(this.camera.panX, this.camera.panY);
    this.floorLayer.scale.set(this.camera.zoom, this.camera.zoom);
    this.gatheringHighlightLayer.position.set(this.camera.panX, this.camera.panY);
    this.gatheringHighlightLayer.scale.set(this.camera.zoom, this.camera.zoom);
    this.sceneLayer.position.set(this.camera.panX, this.camera.panY);
    this.sceneLayer.scale.set(this.camera.zoom, this.camera.zoom);
    this.editGhostWorldLayer.position.set(this.camera.panX, this.camera.panY);
    this.editGhostWorldLayer.scale.set(this.camera.zoom, this.camera.zoom);
  }

  private redrawGatheringHighlights(): void {
    this.gatheringHighlightLayer.clear();
    if (this.editMode || this.activeGatheringHighlights.length === 0) {
      this.gatheringHighlightLayer.visible = false;
      return;
    }

    const drawnKeys = new Set<string>();
    for (const highlight of this.activeGatheringHighlights) {
      for (const tile of highlight.tiles) {
        const key = tileKey(tile);
        if (drawnKeys.has(key)) {
          continue;
        }
        drawnKeys.add(key);
        const [north, east, south, west] = tileDiamondPoints(tile, this.baseProjection);
        this.gatheringHighlightLayer
          .poly([north.x, north.y, east.x, east.y, south.x, south.y, west.x, west.y])
          .fill({ color: GATHERING_HIGHLIGHT_FILL, alpha: GATHERING_HIGHLIGHT_FILL_ALPHA })
          .stroke({
            color: GATHERING_HIGHLIGHT_STROKE,
            width: 1.25,
            alpha: GATHERING_HIGHLIGHT_STROKE_ALPHA,
          });
      }
    }

    this.gatheringHighlightLayer.alpha = this.feedStale ? FEED_STALE_MARKER_ALPHA : 1;
    this.gatheringHighlightLayer.visible = drawnKeys.size > 0;
  }

  private clearSpeechBubbles(): void {
    if (this.bubbleNodes.size === 0) {
      return;
    }
    for (const nodes of this.bubbleNodes.values()) {
      this.bubbleLayer.removeChild(nodes.container);
      nodes.container.destroy({ children: true });
    }
    this.bubbleNodes.clear();
  }

  private syncSpeechBubbles(): void {
    if (
      this.editMode ||
      this.organicSocial === null ||
      this.lastSnapshot === null ||
      this.lastSnapshot.mode === "classic" ||
      this.orderedMarkers.length === 0
    ) {
      this.clearSpeechBubbles();
      return;
    }

    const presentBotIds = new Set(this.markerNodes.keys());
    const nowMs = this.currentNowMs > 0 ? this.currentNowMs : Date.now();
    const activeBubbles = computeSpeechBubbles({
      encounters: this.organicSocial.encounters,
      presentBotIds,
      rosterOnlyIds: this.lastRosterOnlyIds,
      nowMs,
    });
    if (activeBubbles.length === 0) {
      this.clearSpeechBubbles();
      return;
    }

    const viewport = this.getViewportSize();
    const zoom = this.camera.zoom;
    const keptIds = new Set<string>();

    for (const bubble of activeBubbles) {
      const speaker = this.markerNodes.get(bubble.botId);
      if (speaker === undefined) {
        continue;
      }
      const anchorTopY = Math.min(speaker.screen.y + speaker.metrics.topY * zoom, speaker.labelRect.y);
      const anchorBottomY = Math.max(
        speaker.screen.y + speaker.metrics.bottomY * zoom,
        speaker.labelRect.y + speaker.labelRect.height,
      );
      const box = computeSpeechBubbleBoxLayout({
        text: bubble.text,
        speakerScreen: speaker.screen,
        anchorTopY,
        anchorBottomY,
        viewport,
        estimateWrappedHeight: estimateWrappedTextHeight,
      });
      if (box === null) {
        continue;
      }

      keptIds.add(bubble.botId);
      let nodes = this.bubbleNodes.get(bubble.botId);
      if (nodes === undefined) {
        const container = new Container({ label: `bubble:${bubble.botId}` });
        const bg = new Graphics({ label: "bubble-bg" });
        const text = new Text({
          text: "",
          style: {
            fontFamily: "system-ui, -apple-system, sans-serif",
            fontSize: BUBBLE_FONT_SIZE,
            lineHeight: BUBBLE_LINE_HEIGHT,
            fontWeight: "500",
            fill: LABEL_TEXT_COLOR,
            wordWrap: true,
            wordWrapWidth: box.textWidth,
          },
        });
        text.label = "bubble-text";
        container.addChild(bg, text);
        this.bubbleLayer.addChild(container);
        nodes = { botId: bubble.botId, container, bg, text, lastDrawKey: "" };
        this.bubbleNodes.set(bubble.botId, nodes);
      }

      const drawKey = `${bubble.text}\0${Math.round(box.boxX * 2)}:${Math.round(box.boxY * 2)}:${box.boxWidth}:${box.boxHeight}:${Math.round(box.tailX * 2)}:${box.tailDirection}`;
      if (drawKey !== nodes.lastDrawKey) {
        nodes.lastDrawKey = drawKey;
        nodes.text.style.wordWrapWidth = box.textWidth;
        if (nodes.text.text !== bubble.text) {
          nodes.text.text = bubble.text;
        }
        nodes.text.position.set(box.boxX + BUBBLE_PAD_X, box.boxY + BUBBLE_PAD_Y);

        const tailBaseY = box.tailDirection === "down" ? box.boxY + box.boxHeight : box.boxY;
        const tailTipY =
          box.tailDirection === "down"
            ? tailBaseY + BUBBLE_TAIL_HEIGHT
            : tailBaseY - BUBBLE_TAIL_HEIGHT;
        nodes.bg
          .clear()
          .roundRect(box.boxX, box.boxY, box.boxWidth, box.boxHeight, SPEECH_BUBBLE_RADIUS)
          .fill({ color: LEGEND_BG_COLOR, alpha: 0.94 })
          .stroke({ color: SPEECH_BUBBLE_BORDER_COLOR, width: 1.2, alpha: 0.85 })
          .poly([
            box.tailX - SPEECH_BUBBLE_TAIL_HALF_WIDTH,
            tailBaseY,
            box.tailX + SPEECH_BUBBLE_TAIL_HALF_WIDTH,
            tailBaseY,
            box.tailX,
            tailTipY,
          ])
          .fill({ color: LEGEND_BG_COLOR, alpha: 0.94 });
      }

      nodes.container.alpha = this.feedStale
        ? bubble.alpha * FEED_STALE_MARKER_ALPHA
        : bubble.alpha;
    }

    for (const [botId, nodes] of this.bubbleNodes) {
      if (keptIds.has(botId)) {
        continue;
      }
      this.bubbleLayer.removeChild(nodes.container);
      nodes.container.destroy({ children: true });
      this.bubbleNodes.delete(botId);
    }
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

    if (ghost.edge !== undefined) {
      this.editGhostGraphics
        .poly([north.x, north.y, east.x, east.y, south.x, south.y, west.x, west.y])
        .fill({ color: fillColor, alpha: 0.12 })
        .stroke({ color: strokeColor, width: 1 * invZoom, alpha: 0.45 });

      const edgeEndpoints =
        ghost.edge === "north"
          ? ([north, east] as const)
          : ghost.edge === "east"
            ? ([east, south] as const)
            : ghost.edge === "south"
              ? ([south, west] as const)
              : ([west, north] as const);
      this.editGhostGraphics
        .moveTo(edgeEndpoints[0].x, edgeEndpoints[0].y)
        .lineTo(edgeEndpoints[1].x, edgeEndpoints[1].y)
        .stroke({ color: strokeColor, width: 4.5 * invZoom, alpha: 0.98 });
    } else {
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
    }

    if (!valid && reason !== null && reason.trim().length > 0) {
      const text = reason.trim();
      const maxTextWidth = EDIT_REASON_MAX_WIDTH - EDIT_REASON_PAD_X * 2;
      const estimatedLineWidth = Math.min(maxTextWidth, estimateTextWidth(text, 11));
      const textHeight = estimateWrappedTextHeight(text, 11, 14, maxTextWidth);
      const boxWidth = Math.max(80, estimatedLineWidth + EDIT_REASON_PAD_X * 2);
      const boxHeight = textHeight + EDIT_REASON_PAD_Y * 2;

      const viewport = this.getViewportSize();
      const northScreen = worldToScreen(north, this.camera);
      const southScreen = worldToScreen(south, this.camera);
      const maxRight =
        viewport.width >= 640
          ? Math.max(12, viewport.width - EDIT_PANEL_RESERVE_RIGHT - boxWidth)
          : Math.max(12, viewport.width - boxWidth - 12);
      const boxX = Math.min(maxRight, Math.max(12, northScreen.x - boxWidth / 2));
      const preferredY = northScreen.y - boxHeight - EDIT_REASON_GAP_Y;
      const fallbackY = southScreen.y + EDIT_REASON_GAP_Y;
      const boxY = Math.min(
        Math.max(12, viewport.height - boxHeight - 12),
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
      syncZoneSignPositions(this.signLayer, this.visibleZoneLabels());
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
    syncZoneSignPositions(this.signLayer, this.visibleZoneLabels());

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
    nodes.artifactBadgeNode.scale.set(invZoom, invZoom);

    drawAvatarStateCue(nodes.cueUnderlay, nodes.cueOverlay, nodes.badgeText, {
      cue: nodes.cue,
      badgeGlyph: nodes.badgeGlyph,
      fillColor: nodes.fillColor,
      radius: screenRadius,
      metrics: screenMetrics,
      selected: this.selectedBotId === nodes.id,
    });
    drawArtifactBadge(nodes.artifactBadgeNode, screenMetrics, screenRadius, nodes.artifactBadge);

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
    drawZoneSigns(this.signLayer, this.visibleZoneLabels());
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

  private findUsageVaultRoomAtTile(
    tile: TileCoord | null,
  ): { readonly id: string; readonly rect: TileRect } | null {
    if (tile === null || this.townMap === null) {
      return null;
    }
    const vaultItem = this.townMap.furniture.find(
      (item) =>
        item.kind === "usage-vault" &&
        isTileInRect(tile, {
          x: item.origin.x,
          y: item.origin.y,
          width: item.footprint.width,
          height: item.footprint.height,
        }),
    );
    if (vaultItem !== undefined) {
      return {
        id: vaultItem.id,
        rect: {
          x: vaultItem.origin.x,
          y: vaultItem.origin.y,
          width: vaultItem.footprint.width,
          height: vaultItem.footprint.height,
        },
      };
    }
    const vaultRegion = this.townMap.regions?.find(
      (region) => region.roomType === "usage-vault" && isTileInRect(tile, region.rect),
    );
    if (vaultRegion !== undefined) {
      return { id: vaultRegion.id, rect: vaultRegion.rect };
    }
    return (
      this.townMap.rooms.find(
        (room) => room.type === "usage-vault" && isTileInRect(tile, room.rect),
      ) ?? null
    );
  }

  private setHoveredVaultRoom(
    room: { readonly id: string; readonly rect: TileRect } | null,
  ): void {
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

    const viewport = this.getViewportSize();
    const maxX = Math.max(12, viewport.width - boxWidth - 12);
    const boxX = Math.min(maxX, Math.max(12, centerScreen.x - boxWidth / 2));
    const preferredY = centerScreen.y - liftPx - boxHeight - USAGE_TOOLTIP_GAP_Y;
    const fallbackY = centerScreen.y + liftPx * 0.6 + USAGE_TOOLTIP_GAP_Y;
    const boxY = Math.min(
      Math.max(12, viewport.height - boxHeight - 12),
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
    botId: string,
    state: WorldBot["state"],
    activity: WorldBot["activity"],
    tile: TileCoord,
  ): boolean {
    return (
      !this.feedStale &&
      this.townMap !== null &&
      activity === null &&
      state === "idle" &&
      !this.activeGatheringParticipantIds.has(botId) &&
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
    if (!this.isStrollEligible(botId, state, activity, tile)) {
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
          !this.isStrollEligible(nodes.id, nodes.state, nodes.activity, nodes.placedTile) ||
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
        if (!this.isStrollEligible(nodes.id, nodes.state, nodes.activity, nodes.placedTile)) {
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

    if (
      this.gatheringNextExpiryAtMs !== null &&
      this.currentNowMs >= this.gatheringNextExpiryAtMs &&
      this.lastSnapshot !== null
    ) {
      this.render(this.lastSnapshot, this.currentNowMs);
      return;
    }

    if (
      this.organicSocial !== null &&
      this.organicSocial.encounters.length > 0 &&
      !moved
    ) {
      this.syncSpeechBubbles();
    }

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
      if (nodes.providerTagBg !== null) {
        this.labelLayer.removeChild(nodes.providerTagBg);
        nodes.providerTagBg.destroy();
      }
      if (nodes.providerTagLabel !== null) {
        this.labelLayer.removeChild(nodes.providerTagLabel);
        nodes.providerTagLabel.destroy();
      }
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
        const artifactBadgeNode = new Graphics({ label: "artifact-badge" });
        artifactBadgeNode.visible = false;
        const metrics = applyAvatarVisual(
          avatar,
          sprite,
          marker.appearance,
          radius,
          this.spriteCache,
          worldScale,
        );
        container.addChild(cueUnderlay, avatar.root, cueOverlay, badgeText, artifactBadgeNode);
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
          artifactBadgeNode,
          nameLabel,
          peersLabel,
          name: marker.name,
          providerTag: null,
          providerTagBg: null,
          providerTagLabel: null,
          state: marker.state,
          activity: marker.activity,
          placedTile: marker.tile,
          stroll: this.createInitialStroll(marker.id, marker.state, marker.activity, marker.tile),
          peersText: marker.peersText,
          appearance: marker.appearance,
          metrics,
          cue: marker.cue,
          badgeGlyph: marker.badgeText,
          artifactBadge: marker.artifactBadge,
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
        this.syncMarkerProviderTagNodes(nodes, marker.providerTag);
        this.markerNodes.set(marker.id, nodes);
        sceneMembershipChanged = true;
      } else {
        const appearanceChanged = !appearancesEqual(existing.appearance, marker.appearance);
        const artifactBadgeChanged =
          existing.artifactBadge?.artifactId !== marker.artifactBadge?.artifactId ||
          existing.artifactBadge?.count !== marker.artifactBadge?.count;
        const cueChanged =
          existing.cue !== marker.cue ||
          existing.badgeGlyph !== marker.badgeText ||
          existing.fillColor !== marker.fillColor ||
          artifactBadgeChanged;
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
          existing.artifactBadge = marker.artifactBadge;
          existing.fillColor = marker.fillColor;
          this.redrawMarkerCue(existing);
        }
        existing.container.alpha = marker.alpha;
        existing.name = marker.name;
        if (existing.nameLabel.text !== marker.name) {
          existing.nameLabel.text = marker.name;
        }
        if (existing.providerTag !== marker.providerTag) {
          this.syncMarkerProviderTagNodes(existing, marker.providerTag);
        }
        existing.peersText = marker.peersText;
        if (marker.peersText !== null && existing.peersLabel.text !== marker.peersText) {
          existing.peersLabel.text = marker.peersText;
        }

        const stateChanged = existing.state !== marker.state;
        const activityChanged = existing.activity !== marker.activity;
        const placedTileChanged =
          existing.placedTile.x !== marker.tile.x || existing.placedTile.y !== marker.tile.y;
        const eligible = this.isStrollEligible(
          marker.id,
          marker.state,
          marker.activity,
          marker.tile,
        );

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
      this.clearSpeechBubbles();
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
            providerTag: nodes.providerTag,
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
      this.clearSpeechBubbles();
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

  private syncMarkerProviderTagNodes(nodes: MarkerNodes, providerTag: string | null): void {
    if (providerTag === null) {
      if (nodes.providerTagBg !== null) {
        this.labelLayer.removeChild(nodes.providerTagBg);
        nodes.providerTagBg.destroy();
        nodes.providerTagBg = null;
      }
      if (nodes.providerTagLabel !== null) {
        this.labelLayer.removeChild(nodes.providerTagLabel);
        nodes.providerTagLabel.destroy();
        nodes.providerTagLabel = null;
      }
      nodes.providerTag = null;
      return;
    }

    const pillWidth = measureProviderTagPillWidth(providerTag);
    if (nodes.providerTagBg === null) {
      const bg = new Graphics({ label: `provider-tag-bg:${nodes.id}` });
      this.labelLayer.addChild(bg);
      nodes.providerTagBg = bg;
    }
    nodes.providerTagBg
      .clear()
      .roundRect(0, 0, pillWidth, PROVIDER_TAG_HEIGHT, 4)
      .fill({ color: LEGEND_BG_COLOR, alpha: 0.88 })
      .stroke({ color: LEGEND_BORDER_COLOR, width: 1, alpha: 0.9 });

    if (nodes.providerTagLabel === null) {
      const label = new Text({
        text: providerTag,
        label: `provider-tag:${nodes.id}`,
        style: {
          fontFamily: "system-ui, -apple-system, sans-serif",
          fontSize: PROVIDER_TAG_FONT_SIZE,
          fontWeight: "600",
          fill: ZONE_LABEL_COLOR,
        },
      });
      label.anchor.set(0.5, 0.5);
      this.labelLayer.addChild(label);
      nodes.providerTagLabel = label;
    } else if (nodes.providerTagLabel.text !== providerTag) {
      nodes.providerTagLabel.text = providerTag;
    }

    nodes.providerTag = providerTag;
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
      if (
        nodes.providerTag !== null &&
        nodes.providerTagBg !== null &&
        nodes.providerTagLabel !== null
      ) {
        const nameWidth = estimateTextWidth(nodes.name, 12);
        const pillWidth = measureProviderTagPillWidth(nodes.providerTag);
        const totalRowWidth = nameWidth + PROVIDER_TAG_GAP_X + pillWidth;
        const rowLeft = labelCenterX - totalRowWidth / 2;
        nodes.nameLabel.position.set(rowLeft + nameWidth / 2, nodes.labelRect.y + 1);
        const pillX = rowLeft + nameWidth + PROVIDER_TAG_GAP_X;
        const pillY = nodes.labelRect.y + 2;
        nodes.providerTagBg.position.set(pillX, pillY);
        nodes.providerTagLabel.position.set(
          pillX + pillWidth / 2,
          pillY + PROVIDER_TAG_HEIGHT / 2,
        );
      } else {
        nodes.nameLabel.position.set(labelCenterX, nodes.labelRect.y + 1);
      }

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

    this.syncSpeechBubbles();
  }

  private positionFooterHeader(layout: FooterLayout): void {
    this.hudTitle.position.set(layout.titlePos.x, layout.titlePos.y);
    this.hudUpdatedText.position.set(layout.updatedPos.x, layout.updatedPos.y);
  }

  private positionLegendRows(items: readonly ScreenPoint[]): void {
    const children = this.hudLegendRowsLayer.children;
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index];
      const placement = items[index];
      if (child !== undefined && placement !== undefined) {
        child.position.set(placement.x, placement.y);
      }
    }
  }

  private drawFooterPanel(layout: FooterLayout, feedStale: boolean): void {
    const borderHeight = feedStale ? 1.5 : 1;
    const borderColor = feedStale ? STATE_COLORS["feed-stale"] : LEGEND_BORDER_COLOR;
    this.hudPanel
      .clear()
      .rect(0, layout.y, layout.width, layout.height)
      .fill({ color: LEGEND_BG_COLOR, alpha: 0.94 })
      .rect(0, layout.y, layout.width, borderHeight)
      .fill({ color: borderColor });
  }

  private drawLegend(view: WorldViewModel, footerLayout: FooterLayout): void {
    if (view.updatedAgoText !== this.lastUpdatedAgoText) {
      this.lastUpdatedAgoText = view.updatedAgoText;
      this.hudUpdatedText.text = view.updatedAgoText;
    }

    const layoutChanged =
      footerLayout.height !== this.lastFooterLayout.height ||
      footerLayout.width !== this.lastFooterLayout.width ||
      footerLayout.y !== this.lastFooterLayout.y;
    this.lastFooterLayout = footerLayout;
    this.lastLegendEntries = view.legend;

    const nextLegendKey = legendStateKey(view.legend);
    if (nextLegendKey !== this.lastLegendKey) {
      this.lastLegendKey = nextLegendKey;
      this.rebuildLegendRows(view.legend, footerLayout.items);
      this.positionFooterHeader(footerLayout);
    } else if (layoutChanged) {
      this.positionFooterHeader(footerLayout);
      this.positionLegendRows(footerLayout.items);
    }

    const nextBannerKey = staleBannerStateKey(view.staleBanner);
    if (
      layoutChanged ||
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
      this.rebuildPanelAndBanner(footerLayout, view.feedStale);
    }
  }

  private showProviderTooltip(anchorX: number, anchorY: number, tooltipText: string): void {
    const lines = tooltipText.split("\n");
    const maxLineWidth = Math.max(
      ...lines.map((line) => estimateTextWidth(line, 11)),
      80,
    );
    const padX = 10;
    const padY = 6;
    const width = maxLineWidth + padX * 2;
    const height = lines.length * 15 + padY * 2;
    const x = Math.max(8, Math.min(this.windowWidth - width - 8, anchorX));
    const y = Math.max(8, anchorY - height - 8);

    this.hudProviderTooltipText.text = tooltipText;
    this.hudProviderTooltipText.position.set(x + padX, y + padY);
    this.hudProviderTooltipBg
      .clear()
      .roundRect(x, y, width, height, 6)
      .fill({ color: LEGEND_BG_COLOR, alpha: 0.96 })
      .stroke({ color: STATE_COLORS.waiting, width: 1, alpha: 0.85 });
    this.hudProviderTooltipLayer.visible = true;
  }

  private rebuildLegendRows(
    legend: readonly LegendEntry[],
    placements: readonly ScreenPoint[],
  ): void {
    this.hudProviderTooltipLayer.visible = false;
    clearContainer(this.hudLegendRowsLayer);

    legend.forEach((entry, index) => {
      const placement = placements[index];
      const row = new Container();
      if (placement !== undefined) {
        row.position.set(placement.x, placement.y);
      }

      const iconContainer = new Container();
      iconContainer.position.set(FOOTER_ITEM_ICON_CENTER_X, 10);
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

      const hasDegradedProviders =
        entry.key === "feed-stale" &&
        !entry.active &&
        entry.degradedCount !== undefined &&
        entry.degradedCount > 0;
      const entryText = formatLegendEntryText(entry);
      const text = new Text({
        text: entryText,
        style: {
          fontFamily: "system-ui, -apple-system, sans-serif",
          fontSize: FOOTER_LEGEND_FONT_SIZE,
          fontWeight:
            entry.key === "feed-stale" && entry.active
              ? "700"
              : hasDegradedProviders
                ? "600"
                : "500",
          fill:
            entry.key === "feed-stale" && entry.active
              ? STATE_COLORS["feed-stale"]
              : hasDegradedProviders
                ? STATE_COLORS.waiting
                : LABEL_TEXT_COLOR,
        },
      });
      text.position.set(FOOTER_ITEM_TEXT_OFFSET_X, 3);
      row.addChild(text);

      const degradedTooltip = entry.degradedTooltip ?? null;
      if (hasDegradedProviders && degradedTooltip !== null) {
        const rowWidth =
          FOOTER_ITEM_TEXT_OFFSET_X + estimateTextWidth(entryText, FOOTER_LEGEND_FONT_SIZE);
        row.eventMode = "static";
        row.cursor = "help";
        row.hitArea = new Rectangle(0, 0, rowWidth, FOOTER_ROW_HEIGHT);
        row.on("pointerover", () => {
          this.showProviderTooltip(row.position.x, row.position.y, degradedTooltip);
        });
        row.on("pointerout", () => {
          this.hudProviderTooltipLayer.visible = false;
        });
      }

      this.hudLegendRowsLayer.addChild(row);
    });
  }

  private appendHudBanner(placement: FooterBannerPlacement): void {
    const { banner, accentColor, x, y, width, height, textWidth, inlineReasonX, titleHeight } =
      placement;
    const bannerTitleText = new Text({
      text: banner.title,
      style: {
        fontFamily: "system-ui, -apple-system, sans-serif",
        fontSize: 11,
        lineHeight: FOOTER_BANNER_LINE_HEIGHT,
        fontWeight: "700",
        fill: accentColor,
        wordWrap: inlineReasonX === null,
        wordWrapWidth: textWidth,
      },
    });
    const bannerReasonText = new Text({
      text: banner.reason,
      style: {
        fontFamily: "system-ui, -apple-system, sans-serif",
        fontSize: 11,
        lineHeight: FOOTER_BANNER_LINE_HEIGHT,
        fill: LABEL_TEXT_COLOR,
        wordWrap: inlineReasonX === null,
        wordWrapWidth: textWidth,
      },
    });

    const bannerBg = new Graphics();
    bannerBg
      .roundRect(x, y, width, height, 6)
      .fill({ color: accentColor, alpha: 0.14 })
      .stroke({ color: accentColor, width: 1, alpha: 0.65 });

    bannerTitleText.position.set(x + FOOTER_BANNER_PAD_X, y + FOOTER_BANNER_PAD_Y);
    if (inlineReasonX !== null) {
      bannerReasonText.position.set(x + inlineReasonX, y + FOOTER_BANNER_PAD_Y);
    } else {
      bannerReasonText.position.set(
        x + FOOTER_BANNER_PAD_X,
        y + FOOTER_BANNER_PAD_Y + titleHeight + FOOTER_BANNER_TITLE_GAP_Y,
      );
    }
    this.hudBannerLayer.addChild(bannerBg, bannerTitleText, bannerReasonText);
  }

  private rebuildPanelAndBanner(layout: FooterLayout, feedStale: boolean): void {
    clearContainer(this.hudBannerLayer);

    for (const bannerPlacement of layout.banners) {
      this.appendHudBanner(bannerPlacement);
    }

    this.drawFooterPanel(layout, feedStale);
  }
}

interface TileOffset {
  readonly dx: number;
  readonly dy: number;
}

function nonGrassFloorBounds(map: TownMap): {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly count: number;
} | null {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = -1;
  let maxY = -1;
  let count = 0;
  for (let y = 0; y < map.rows; y += 1) {
    const row = map.floors[y];
    if (row === undefined) {
      continue;
    }
    for (let x = 0; x < map.cols; x += 1) {
      const floor = row[x];
      if (floor !== undefined && floor !== "grass") {
        count += 1;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  return count > 0 ? { minX, minY, maxX, maxY, count } : null;
}

function inferTownMapTileOffset(
  previousMap: TownMap | undefined,
  nextMap: TownMap,
): TileOffset | null {
  if (previousMap === undefined) {
    return null;
  }
  if (previousMap.cols === nextMap.cols && previousMap.rows === nextMap.rows) {
    return { dx: 0, dy: 0 };
  }

  const dCols = nextMap.cols - previousMap.cols;
  const dRows = nextMap.rows - previousMap.rows;
  const minDx = Math.min(0, dCols);
  const maxDx = Math.max(0, dCols);
  const minDy = Math.min(0, dRows);
  const maxDy = Math.max(0, dRows);
  const isValidShift = (dx: number, dy: number): boolean =>
    dx >= minDx && dx <= maxDx && dy >= minDy && dy <= maxDy;

  let agreedOffset: TileOffset | null = null;
  const recordAnchorDelta = (dx: number, dy: number): boolean => {
    if (!isValidShift(dx, dy)) {
      return false;
    }
    if (agreedOffset === null) {
      agreedOffset = { dx, dy };
      return true;
    }
    return agreedOffset.dx === dx && agreedOffset.dy === dy;
  };

  const nextFurnitureById = new Map(nextMap.furniture.map((item) => [item.id, item]));
  for (const prevItem of previousMap.furniture) {
    const nextItem = nextFurnitureById.get(prevItem.id);
    if (nextItem === undefined || nextItem.kind !== prevItem.kind) {
      continue;
    }
    if (
      !recordAnchorDelta(
        nextItem.origin.x - prevItem.origin.x,
        nextItem.origin.y - prevItem.origin.y,
      )
    ) {
      return null;
    }
  }

  const nextRegionsById = new Map(townMapRegions(nextMap).map((region) => [region.id, region]));
  for (const prevRegion of townMapRegions(previousMap)) {
    const nextRegion = nextRegionsById.get(prevRegion.id);
    if (
      nextRegion === undefined ||
      nextRegion.rect.width !== prevRegion.rect.width ||
      nextRegion.rect.height !== prevRegion.rect.height
    ) {
      continue;
    }
    if (
      !recordAnchorDelta(
        nextRegion.rect.x - prevRegion.rect.x,
        nextRegion.rect.y - prevRegion.rect.y,
      )
    ) {
      return null;
    }
  }

  if (agreedOffset !== null) {
    return agreedOffset;
  }

  // Fallback for itemless/regionless freeform towns: match an exact non-grass floor translation.
  const prevBounds = nonGrassFloorBounds(previousMap);
  const nextBounds = nonGrassFloorBounds(nextMap);
  if (
    prevBounds === null ||
    nextBounds === null ||
    prevBounds.count !== nextBounds.count ||
    prevBounds.maxX - prevBounds.minX !== nextBounds.maxX - nextBounds.minX ||
    prevBounds.maxY - prevBounds.minY !== nextBounds.maxY - nextBounds.minY
  ) {
    return null;
  }
  const dx = nextBounds.minX - prevBounds.minX;
  const dy = nextBounds.minY - prevBounds.minY;
  if (!isValidShift(dx, dy)) {
    return null;
  }
  for (let y = prevBounds.minY; y <= prevBounds.maxY; y += 1) {
    const prevRow = previousMap.floors[y];
    const nextRow = nextMap.floors[y + dy];
    if (prevRow === undefined || nextRow === undefined) {
      return null;
    }
    for (let x = prevBounds.minX; x <= prevBounds.maxX; x += 1) {
      const prevFloor = prevRow[x];
      if (prevFloor !== undefined && prevFloor !== "grass" && nextRow[x + dx] !== prevFloor) {
        return null;
      }
    }
  }
  return { dx, dy };
}

function townMapFingerprint(map: TownMap): string {
  return JSON.stringify({
    cols: map.cols,
    rows: map.rows,
    floorAscii: map.floorAscii,
    campus: map.campus,
    buildings: map.buildings,
    rooms: map.rooms,
    furniture: map.furniture,
    slots: map.slots,
    ...(map.wallSegments !== undefined ? { wallSegments: map.wallSegments } : {}),
    ...(map.doors !== undefined ? { doors: map.doors } : {}),
    ...(map.regions !== undefined ? { regions: map.regions } : {}),
    ...(map.floorLooks !== undefined ? { floorLooks: map.floorLooks } : {}),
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
  private organicSocial: OrganicSocialOverview | null = null;
  private onFooterHeightChange: ((height: number) => void) | null = null;
  private lastReportedFooterHeight: number | null = null;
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

  private emitFooterHeight(height: number): void {
    if (this.disposed || height === this.lastReportedFooterHeight) {
      return;
    }
    this.lastReportedFooterHeight = height;
    this.onFooterHeightChange?.(height);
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
    next.setOnFooterHeightChange((height) => {
      this.emitFooterHeight(height);
    });
    if (this.editPointerHandlers !== null) {
      next.setEditPointerHandlers(this.editPointerHandlers);
    }
    if (this.editMode) {
      next.setEditMode(true);
    }
    if (this.editGhost !== null) {
      next.setEditGhost(this.editGhost);
    }
    if (this.organicSocial !== null) {
      next.setOrganicSocial(this.organicSocial);
    }
    return next;
  }

  private compileMapForSpec(spec: TownSpec | FreeformTownSpec | null): TownMap {
    if (spec === null) {
      return DEFAULT_TOWN_MAP;
    }
    return isFreeformTownSpec(spec) ? compileFreeformTownSpec(spec) : compileTownSpec(spec);
  }

  private swapToTownMap(nextMap: TownMap, activeSnapshot: WorldSnapshot | null): boolean {
    const nextKey =
      nextMap === DEFAULT_TOWN_MAP ? DEFAULT_TOWN_MAP_FINGERPRINT : townMapFingerprint(nextMap);
    if (nextKey === this.compiledMapKey) {
      return false;
    }
    const previousMap = this.layout.townMap;
    const previousCamera = this.renderer.getCamera();
    const previousBaseProjection = this.renderer.getBaseProjection();
    const previousViewport = computeMapViewport(
      this.viewportWidth,
      this.viewportHeight,
      this.renderer.getFooterHeight(),
    );
    const previousPlacedTiles = this.renderer.getPlacedTiles();
    const tileOffset = inferTownMapTileOffset(previousMap, nextMap);
    this.renderer.destroy();
    this.layout = createWorldLayoutFromTownMap(nextMap);
    this.compiledMapKey = nextKey;
    this.renderer = this.createRenderer(this.layout);
    if (activeSnapshot !== null) {
      this.renderer.syncFooterForSnapshot(activeSnapshot);
    }
    this.emitFooterHeight(this.renderer.getFooterHeight());
    this.renderer.carryCameraFrom(previousCamera, previousBaseProjection, previousViewport);
    if (tileOffset !== null) {
      this.renderer.carryPlacedTilesFrom(previousPlacedTiles, tileOffset);
    }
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
  setTownSpec(spec: TownSpec | FreeformTownSpec | null): void {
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

  /** Returns the current height (in CSS px) reserved by the bottom footer legend bar. */
  getFooterHeight(): number {
    return this.renderer.getFooterHeight();
  }

  /** Registers a listener invoked whenever the bottom footer bar's height changes. */
  setOnFooterHeightChange(listener: ((height: number) => void) | null): void {
    this.onFooterHeightChange = listener;
    this.lastReportedFooterHeight = listener === null ? null : this.renderer.getFooterHeight();
  }

  resize(width: number, height: number): void {
    this.viewportWidth = Math.max(1, width);
    this.viewportHeight = Math.max(1, height);
    this.renderer.resize(this.viewportWidth, this.viewportHeight);
  }

  /** Returns the current camera zoom and pan state. */
  getCamera(): CameraState {
    return this.renderer.getCamera();
  }

  zoomAt(factor: number, screenPoint: ScreenPoint): void {
    this.renderer.zoomAt(factor, screenPoint);
  }

  /** Centers the camera on a region by label or id (no-op if unknown or disposed). */
  focusRegionByLabel(label: string): boolean {
    if (this.disposed) {
      return false;
    }
    return this.renderer.focusRegionByLabel(label);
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

  /** Updates organic social overlays and gathering pull across town-spec rebuilds. */
  setOrganicSocial(overview: OrganicSocialOverview | null): void {
    if (this.disposed) {
      return;
    }
    this.organicSocial = overview;
    this.renderer.setOrganicSocial(overview);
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
    this.onFooterHeightChange = null;
    this.lastReportedFooterHeight = null;
    this.renderer.destroy();
    if (this.ownsSpriteCache) {
      this.spriteCache.destroy();
    }
  }
}
