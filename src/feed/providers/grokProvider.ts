import { resolveJobsDir } from "../../jobs/registry.ts";
import {
  DEFAULT_STATE_THRESHOLDS,
  computePackages,
  computeStates,
  type BotState,
  type StateRoles,
  type StateThresholds,
  type WorldPackage,
  type WorldUsage,
} from "../../state/model.ts";
import { readActivity } from "../activity.ts";
import {
  DEFAULT_HEARTBEAT_MAX_AGE_MS,
  DEFAULT_SESSIONS_DIR,
  readAppHeartbeat,
} from "../heartbeat.ts";
import { readLiveJobs } from "../jobs.ts";
import { DEFAULT_PERSISTENCE_DIR, createFeedSliceCache } from "../persistence.ts";
import {
  DEFAULT_PROVIDER_LABELS,
  GROK_PROVIDER_ID,
  formatPollError,
  formatProviderBotId,
  type FeedProvider,
  type ProviderBotSnapshot,
  type ProviderPollResult,
} from "../provider.ts";
import { readRoster } from "../roster.ts";
import type { LiveJobsByBot, PrivacyPolicy, RosterBot } from "../types.ts";
import { readWeeklyUsage } from "../usage.ts";

interface GrokProviderOptions {
  readonly id?: string;
  readonly label?: string;
  readonly cacheDir?: string;
  readonly sessionsDir?: string;
  readonly jobsDir?: string;
  readonly privacy?: PrivacyPolicy;
  readonly roles?: StateRoles;
  readonly thresholds?: StateThresholds;
  readonly heartbeatMaxAgeMs?: number;
  readonly resolvePresentRoomTypes?: (
    rosterIds: readonly string[],
  ) => Promise<ReadonlySet<string> | undefined> | ReadonlySet<string> | undefined;
}

const EMPTY_PRIVACY: PrivacyPolicy = { rosterOnly: new Set() };
const EMPTY_ROLES: StateRoles = { reviewer: new Set() };

function buildNativePolicySet(
  providerId: string,
  roster: readonly RosterBot[],
  configuredIds: ReadonlySet<string>,
): ReadonlySet<string> {
  if (providerId === GROK_PROVIDER_ID || configuredIds.size === 0) {
    return configuredIds;
  }
  const nativeIds = new Set<string>();
  for (const bot of roster) {
    const formattedId = formatProviderBotId(providerId, bot.id);
    if (configuredIds.has(bot.id) || configuredIds.has(formattedId)) {
      nativeIds.add(bot.id);
    }
  }
  return nativeIds;
}

function joinProviderBots(
  providerId: string,
  providerLabel: string,
  roster: readonly RosterBot[],
  states: readonly BotState[],
  nativeRosterOnly: ReadonlySet<string>,
): ProviderBotSnapshot[] {
  const rosterById = new Map<string, RosterBot>();
  for (const bot of roster) {
    rosterById.set(bot.id, bot);
  }

  return states.map((botState) => {
    const rosterBot = rosterById.get(botState.id);
    const formattedId = formatProviderBotId(providerId, botState.id);
    const peers =
      providerId === GROK_PROVIDER_ID
        ? botState.peers
        : botState.peers.map((peer) => ({
            ...peer,
            id: formatProviderBotId(providerId, peer.id),
          }));

    return {
      id: formattedId,
      name: botState.name,
      avatar: {
        color: rosterBot?.avatarColor ?? null,
        shape: rosterBot?.avatarShape ?? null,
        version: rosterBot?.avatarVersion ?? null,
        photoKey: rosterBot?.avatarPhotoKey ?? null,
      },
      state: botState.state,
      since: botState.since,
      lastActivityAt: rosterBot?.lastActivityAt ?? null,
      peers,
      activity: botState.activity,
      activitySince: botState.activitySince,
      rosterOnly: nativeRosterOnly.has(botState.id),
      provider: providerId,
      providerLabel,
    };
  });
}

/**
 * Creates a `FeedProvider` wrapping the local Grok Bot persistence cache,
 * session heartbeat, weekly usage cache, job registry, and pure state model.
 * Keeps Grok Bot IDs bare when `id` is `"grok"` (the default) for backward
 * compatibility with live `data/avatars.json` and `data/organic-*.json`.
 */
export function createGrokProvider(options: GrokProviderOptions = {}): FeedProvider {
  const id = options.id ?? GROK_PROVIDER_ID;
  const label = options.label ?? DEFAULT_PROVIDER_LABELS.grok;
  const cacheDir = options.cacheDir ?? DEFAULT_PERSISTENCE_DIR;
  const sessionsDir = options.sessionsDir ?? DEFAULT_SESSIONS_DIR;
  const jobsDir = options.jobsDir ?? resolveJobsDir();
  const configuredPrivacy = options.privacy ?? EMPTY_PRIVACY;
  const configuredRoles = options.roles ?? EMPTY_ROLES;
  const thresholds = options.thresholds ?? DEFAULT_STATE_THRESHOLDS;
  const heartbeatMaxAgeMs = options.heartbeatMaxAgeMs ?? DEFAULT_HEARTBEAT_MAX_AGE_MS;

  const sliceCache = createFeedSliceCache();
  let hasGoodSnapshot = false;
  let hasLoadedRoster = false;
  let lastBots: readonly ProviderBotSnapshot[] = [];
  let lastPackages: readonly WorldPackage[] = [];
  let lastUsage: WorldUsage | null = null;
  let lastUpdatedAt: number | null = null;

  const readWorldData = async (
    roster: readonly RosterBot[],
    now: number,
  ): Promise<{
    readonly bots: ProviderBotSnapshot[];
    readonly packages: WorldPackage[];
    readonly usage: WorldUsage | null;
  }> => {
    const nativeIds = roster.map((bot) => bot.id);
    const formattedIds =
      id === GROK_PROVIDER_ID
        ? nativeIds
        : nativeIds.map((nativeId) => formatProviderBotId(id, nativeId));
    const nativeRosterOnly = buildNativePolicySet(id, roster, configuredPrivacy.rosterOnly);
    const nativePrivacy: PrivacyPolicy = { rosterOnly: nativeRosterOnly };
    const nativeRoles: StateRoles = {
      reviewer: buildNativePolicySet(id, roster, configuredRoles.reviewer),
    };

    const presentRoomTypes =
      options.resolvePresentRoomTypes !== undefined
        ? await options.resolvePresentRoomTypes(formattedIds)
        : undefined;
    const shouldReadUsage = presentRoomTypes === undefined || presentRoomTypes.has("usage-vault");
    const shouldComputePackages =
      presentRoomTypes === undefined || presentRoomTypes.has("post-office");

    const jobsRoster: readonly RosterBot[] =
      id === GROK_PROVIDER_ID
        ? roster
        : roster.map((bot) => ({ ...bot, id: formatProviderBotId(id, bot.id) }));
    const jobsPrivacy: PrivacyPolicy =
      id === GROK_PROVIDER_ID
        ? nativePrivacy
        : {
            rosterOnly: new Set(
              Array.from(nativeRosterOnly, (nativeId) => formatProviderBotId(id, nativeId)),
            ),
          };

    const [activity, usage, rawLiveJobs] = await Promise.all([
      readActivity(cacheDir, nativeIds, sliceCache, nativePrivacy),
      shouldReadUsage ? readWeeklyUsage(cacheDir, now, sliceCache) : Promise.resolve(null),
      readLiveJobs(jobsDir, jobsRoster, jobsPrivacy, {
        now,
        providerId: id,
      }),
    ]);

    let liveJobs: LiveJobsByBot = rawLiveJobs;
    if (id !== GROK_PROVIDER_ID && rawLiveJobs.size > 0) {
      const nativeJobs = new Map<string, number>();
      for (const bot of roster) {
        const startedAt = rawLiveJobs.get(formatProviderBotId(id, bot.id));
        if (startedAt !== undefined) {
          nativeJobs.set(bot.id, startedAt);
        }
      }
      liveJobs = nativeJobs;
    }

    const states = computeStates(
      roster,
      activity,
      now,
      thresholds,
      {
        privacy: nativePrivacy,
        roles: nativeRoles,
        ...(presentRoomTypes !== undefined ? { presentRoomTypes } : {}),
      },
      liveJobs,
    );

    const rawPackages = shouldComputePackages
      ? computePackages(roster, activity, now, thresholds, nativePrivacy)
      : [];
    const packages =
      id === GROK_PROVIDER_ID
        ? rawPackages
        : rawPackages.map((pkg) => ({
            ...pkg,
            toBotId: formatProviderBotId(id, pkg.toBotId),
          }));

    return {
      bots: joinProviderBots(id, label, roster, states, nativeRosterOnly),
      packages,
      usage,
    };
  };

  const buildResult = (params: {
    readonly bots: readonly ProviderBotSnapshot[];
    readonly packages: readonly WorldPackage[];
    readonly usage: WorldUsage | null;
    readonly ok: boolean;
    readonly stale: boolean;
    readonly updatedAt: number | null;
    readonly rosterLoaded: boolean;
    readonly error?: string;
  }): ProviderPollResult => ({
    bots: params.bots,
    packages: params.packages,
    usage: params.usage,
    ...(params.updatedAt !== null ? { generatedAt: params.updatedAt } : {}),
    rosterLoaded: params.rosterLoaded,
    health: {
      providerId: id,
      type: "grok",
      label,
      ok: params.ok,
      stale: params.stale,
      botCount: params.bots.length,
      lastUpdatedAt: params.updatedAt,
      ...(params.error !== undefined ? { error: params.error } : {}),
    },
  });

  const refreshFromCache = async (
    now: number,
    updatedAt: number | null,
    isGood: boolean,
  ): Promise<void> => {
    const roster = await readRoster(cacheDir, sliceCache);
    const { bots, packages, usage } = await readWorldData(roster, now);
    lastBots = bots;
    lastPackages = packages;
    lastUsage = usage;
    lastUpdatedAt = updatedAt;
    hasLoadedRoster = true;
    if (isGood) {
      hasGoodSnapshot = true;
    }
  };

  return {
    id,
    type: "grok",
    label,
    async poll(now: number): Promise<ProviderPollResult> {
      try {
        const heartbeat = await readAppHeartbeat(sessionsDir, now, heartbeatMaxAgeMs);

        if (!heartbeat.fresh) {
          if (!hasGoodSnapshot && lastBots.length === 0) {
            await refreshFromCache(now, heartbeat.heartbeatAtMs, false);
          }
          return buildResult({
            bots: lastBots,
            packages: lastPackages,
            usage: lastUsage,
            ok: false,
            stale: true,
            updatedAt: lastUpdatedAt,
            rosterLoaded: hasLoadedRoster,
            error: heartbeat.reason,
          });
        }

        await refreshFromCache(now, now, true);
        return buildResult({
          bots: lastBots,
          packages: lastPackages,
          usage: lastUsage,
          ok: true,
          stale: false,
          updatedAt: now,
          rosterLoaded: true,
        });
      } catch (error) {
        return buildResult({
          bots: lastBots,
          packages: lastPackages,
          usage: null,
          ok: false,
          stale: true,
          updatedAt: hasGoodSnapshot ? lastUpdatedAt : null,
          rosterLoaded: hasLoadedRoster,
          error: formatPollError(error),
        });
      }
    },
  };
}
