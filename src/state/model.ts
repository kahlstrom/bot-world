import type {
  ActivityByBot,
  ActivityEntry,
  LiveJobsByBot,
  PrivacyPolicy,
  RosterBot,
  WeeklyUsageReading,
} from "../feed/types.ts";
import { fnv1a32 } from "../shared/hash.ts";

/** Safe account-level weekly usage numbers exposed to the world renderer. */
export type WorldUsage = WeeklyUsageReading;

export interface StateRoles {
  /** Bot ids whose recent handoffs trigger Review Desk visits. */
  readonly reviewer: ReadonlySet<string>;
}

export interface StatePolicy {
  readonly privacy: PrivacyPolicy;
  readonly roles?: StateRoles;
  /**
   * Room types present on the loaded town. When supplied, visits whose room type
   * is absent are skipped and the priority chain continues; when omitted, all
   * activity rooms are treated as present.
   */
  readonly presentRoomTypes?: ReadonlySet<string>;
}

const EMPTY_ID_SET: ReadonlySet<string> = new Set();
const EMPTY_LIVE_JOBS: LiveJobsByBot = new Map();

export type BotStateKind = "working" | "waiting" | "idle" | "off" | "collaborating";

export type BotActivityKind =
  | "review-desk"
  | "post-office"
  | "library"
  | "clock-tower"
  | "gym"
  | "cafe";

export interface WorldPackage {
  readonly id: string;
  readonly toBotId: string;
  readonly receivedAt: number;
}

export type BotPeer = {
  readonly kind: "bot";
  readonly id: string;
  readonly name: string | null;
};

export interface BotState {
  readonly id: string;
  readonly name: string;
  readonly state: BotStateKind;
  /** Unix timestamp in milliseconds for the current state or last activity, or null. */
  readonly since: number | null;
  readonly peers: readonly BotPeer[];
  readonly activity: BotActivityKind | null;
  /** Unix timestamp in milliseconds when the current visit activity began, or null. */
  readonly activitySince: number | null;
}

export interface StateThresholds {
  /** Bots with no activity within this window are `off` (default: 24 h). */
  readonly offAfterMs: number;
  /** Inbound entry newer than last outbound within this window => `working` (default: 15 min). */
  readonly workingWindowMs: number;
  /** Latest mid-turn `send-message` after an unanswered inbound holds `working` for this window (default: 5 min). */
  readonly sendMessageHoldMs: number;
  /** `fromAgent`/`toAgent` entry within this window => `collaborating` (default: 10 min). */
  readonly collaboratingWindowMs: number;
  /** External inbound message within this window => `post-office` (default: 2 min). */
  readonly postOfficeWindowMs: number;
  /** External inbound message within this window => listed in `packages` (default: 3 min). */
  readonly packageWindowMs: number;
  /** Reviewer handoff message entry within this window => `review-desk` (default: 10 min). */
  readonly reviewWindowMs: number;
  /** `user-attachment` entry within this window => `library` (default: 5 min). */
  readonly libraryWindowMs: number;
  /** `automation-changed` event within this window => `clock-tower` (default: 3 min). */
  readonly clockTowerWindowMs: number;
  /** Continuous `working` interval between gym breaks (default: 60 min). */
  readonly gymIntervalMs: number;
  /** Duration of each gym break window (default: 3 min). */
  readonly gymDurationMs: number;
  /** Non-handoff outbound assistant `message` entries per café meal (default: 12). */
  readonly energyMessagesPerMeal: number;
  /** Duration of each café meal window (default: 3 min). */
  readonly mealDurationMs: number;
  /** Lookback window for counting non-handoff outbound messages toward café meals (default: 24 h). */
  readonly energyLookbackMs: number;
}

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const MAX_PACKAGES = 20;

/** Default state heuristic thresholds. */
export const DEFAULT_STATE_THRESHOLDS: StateThresholds = {
  offAfterMs: 24 * HOUR_MS,
  workingWindowMs: 15 * MINUTE_MS,
  sendMessageHoldMs: 5 * MINUTE_MS,
  collaboratingWindowMs: 10 * MINUTE_MS,
  postOfficeWindowMs: 2 * MINUTE_MS,
  packageWindowMs: 3 * MINUTE_MS,
  reviewWindowMs: 10 * MINUTE_MS,
  libraryWindowMs: 5 * MINUTE_MS,
  clockTowerWindowMs: 3 * MINUTE_MS,
  gymIntervalMs: 60 * MINUTE_MS,
  gymDurationMs: 3 * MINUTE_MS,
  energyMessagesPerMeal: 12,
  mealDurationMs: 3 * MINUTE_MS,
  energyLookbackMs: 24 * HOUR_MS,
};

type EntryDirection = "inbound" | "outbound" | "other";

function classifyEntryDirection(entry: ActivityEntry): EntryDirection {
  const role = entry.role?.toLowerCase() ?? null;
  if (role === "user") {
    return "inbound";
  }
  if (role === "assistant") {
    return "outbound";
  }
  return "other";
}

function isMidTurnSendMessage(entry: ActivityEntry, direction: EntryDirection): boolean {
  return entry.kind === "send-message" && direction === "other";
}

function pickNewerEntry(
  current: ActivityEntry | null,
  candidate: ActivityEntry,
  candidateTs: number,
): ActivityEntry {
  if (current === null || current.timestampMs === null || candidateTs >= current.timestampMs) {
    return candidate;
  }
  return current;
}

function isExternalInboundMessage(
  entry: ActivityEntry,
  rosterIds: { readonly has: (id: string) => boolean },
): entry is ActivityEntry & { readonly fromAgent: NonNullable<ActivityEntry["fromAgent"]> } {
  return (
    entry.kind === "message" &&
    classifyEntryDirection(entry) === "inbound" &&
    entry.fromAgent !== null &&
    !rosterIds.has(entry.fromAgent.id)
  );
}

function isWithinHalfOpenWindow(now: number, ts: number, windowMs: number): boolean {
  const age = now - ts;
  return age >= 0 && age < windowMs;
}

function maxTimestamp(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

interface ReciprocalSignals {
  newestCollabTs: number | null;
  newestReviewHandoffTs: number | null;
  readonly peerNames: Map<string, string>;
}

interface AnalyzedEntries {
  readonly newestEntry: ActivityEntry | null;
  readonly newestWorkingEntry: ActivityEntry | null;
  readonly lastInboundTs: number | null;
  readonly lastOutboundTs: number | null;
  readonly lastSendMessageTs: number | null;
  readonly latestWidget: ActivityEntry | null;
  readonly newestCollabTs: number | null;
  readonly botPeers: readonly BotPeer[];
  readonly newestReviewHandoffTs: number | null;
  readonly newestExternalPackageTs: number | null;
  readonly newestAttachmentTs: number | null;
  readonly newestAutomationEventTs: number | null;
  readonly outboundMessageTimestamps: readonly number[];
}

function getOrCreateReciprocal(
  map: Map<string, ReciprocalSignals>,
  targetBotId: string,
): ReciprocalSignals {
  let entry = map.get(targetBotId);
  if (entry === undefined) {
    entry = {
      newestCollabTs: null,
      newestReviewHandoffTs: null,
      peerNames: new Map<string, string>(),
    };
    map.set(targetBotId, entry);
  }
  return entry;
}

function entriesForBot(activity: ActivityByBot, botId: string): readonly ActivityEntry[] {
  return Object.hasOwn(activity, botId) ? (activity[botId] ?? []) : [];
}

function forEachTimestampedRosterEntry(
  roster: readonly RosterBot[],
  activity: ActivityByBot,
  rosterOnly: ReadonlySet<string>,
  visit: (bot: RosterBot, entry: ActivityEntry, ts: number) => void,
): void {
  for (const bot of roster) {
    if (rosterOnly.has(bot.id)) {
      continue;
    }
    for (const entry of entriesForBot(activity, bot.id)) {
      if (entry.timestampMs !== null) {
        visit(bot, entry, entry.timestampMs);
      }
    }
  }
}

function collectReciprocalSignals(
  roster: readonly RosterBot[],
  activity: ActivityByBot,
  rosterNameById: ReadonlyMap<string, string>,
  now: number,
  thresholds: StateThresholds,
  rosterOnly: ReadonlySet<string>,
  reviewerBotIds: ReadonlySet<string>,
): ReadonlyMap<string, ReciprocalSignals> {
  const reciprocalByBot = new Map<string, ReciprocalSignals>();

  const isEligibleTarget = (targetBotId: string, sourceBotId: string): boolean =>
    targetBotId !== sourceBotId &&
    !rosterOnly.has(targetBotId) &&
    rosterNameById.has(targetBotId);

  forEachTimestampedRosterEntry(roster, activity, rosterOnly, (bot, entry, ts) => {
    const inCollabWindow = now - ts <= thresholds.collaboratingWindowMs;
    const inReviewWindow =
      entry.kind === "message" && isWithinHalfOpenWindow(now, ts, thresholds.reviewWindowMs);
    if (!inCollabWindow && !inReviewWindow) {
      return;
    }

    for (const agentRef of [entry.fromAgent, entry.toAgent]) {
      if (agentRef === null || !isEligibleTarget(agentRef.id, bot.id)) {
        continue;
      }
      const targetId = agentRef.id;
      if (inCollabWindow) {
        const rec = getOrCreateReciprocal(reciprocalByBot, targetId);
        rec.peerNames.set(bot.id, bot.name);
        rec.newestCollabTs = maxTimestamp(rec.newestCollabTs, ts);
      }
      if (inReviewWindow && (reviewerBotIds.has(bot.id) || reviewerBotIds.has(targetId))) {
        const rec = getOrCreateReciprocal(reciprocalByBot, targetId);
        rec.newestReviewHandoffTs = maxTimestamp(rec.newestReviewHandoffTs, ts);
      }
    }
  });

  return reciprocalByBot;
}

function analyzeEntries(
  botId: string,
  entries: readonly ActivityEntry[],
  reciprocal: ReciprocalSignals | undefined,
  rosterNameById: ReadonlyMap<string, string>,
  now: number,
  thresholds: StateThresholds,
  rosterOnly: ReadonlySet<string>,
  reviewerBotIds: ReadonlySet<string>,
): AnalyzedEntries {
  let newestEntry: ActivityEntry | null = null;
  let newestWorkingEntry: ActivityEntry | null = null;
  let lastInboundTs: number | null = null;
  let lastOutboundTs: number | null = null;
  let lastSendMessageTs: number | null = null;
  let latestWidget: ActivityEntry | null = null;
  let newestCollabTs: number | null = reciprocal?.newestCollabTs ?? null;
  let newestReviewHandoffTs: number | null = reciprocal?.newestReviewHandoffTs ?? null;
  let newestExternalPackageTs: number | null = null;
  let newestAttachmentTs: number | null = null;
  let newestAutomationEventTs: number | null = null;
  const peerNames = new Map<string, string | null>(reciprocal?.peerNames);
  const outboundMessageTimestamps: number[] = [];

  const recordPeer = (peerId: string, peerName: string | null): boolean => {
    if (peerId === botId || rosterOnly.has(peerId) || !rosterNameById.has(peerId)) {
      return false;
    }
    const resolvedName = peerName ?? rosterNameById.get(peerId) ?? null;
    const existing = peerNames.get(peerId);
    if (existing === undefined || (existing === null && resolvedName !== null)) {
      peerNames.set(peerId, resolvedName);
    }
    return true;
  };

  for (const entry of entries) {
    const ts = entry.timestampMs;
    const direction = classifyEntryDirection(entry);

    if (ts !== null) {
      newestEntry = pickNewerEntry(newestEntry, entry, ts);
      if (isMidTurnSendMessage(entry, direction)) {
        lastSendMessageTs = maxTimestamp(lastSendMessageTs, ts);
      } else {
        newestWorkingEntry = pickNewerEntry(newestWorkingEntry, entry, ts);
      }
      if (direction === "inbound") {
        lastInboundTs = maxTimestamp(lastInboundTs, ts);
      } else if (direction === "outbound") {
        lastOutboundTs = maxTimestamp(lastOutboundTs, ts);
      }
    }

    if (entry.widgetAnswered !== null) {
      if (
        latestWidget === null ||
        latestWidget.timestampMs === null ||
        (ts !== null && ts >= latestWidget.timestampMs)
      ) {
        latestWidget = entry;
      }
    }

    if (ts !== null && now - ts <= thresholds.collaboratingWindowMs) {
      let addedPeer = false;
      if (entry.fromAgent !== null) {
        addedPeer = recordPeer(entry.fromAgent.id, entry.fromAgent.name) || addedPeer;
      }
      if (entry.toAgent !== null) {
        addedPeer = recordPeer(entry.toAgent.id, entry.toAgent.name) || addedPeer;
      }
      if (addedPeer) {
        newestCollabTs = maxTimestamp(newestCollabTs, ts);
      }
    }

    if (ts === null) {
      continue;
    }

    if (entry.kind === "message") {
      if (
        direction === "outbound" &&
        entry.fromAgent === null &&
        entry.toAgent === null &&
        ts <= now &&
        now - ts <= thresholds.energyLookbackMs
      ) {
        outboundMessageTimestamps.push(ts);
      }

      if (
        isExternalInboundMessage(entry, rosterNameById) &&
        isWithinHalfOpenWindow(now, ts, thresholds.postOfficeWindowMs)
      ) {
        newestExternalPackageTs = maxTimestamp(newestExternalPackageTs, ts);
      }

      if (isWithinHalfOpenWindow(now, ts, thresholds.reviewWindowMs)) {
        for (const agentRef of [entry.fromAgent, entry.toAgent]) {
          if (
            agentRef === null ||
            agentRef.id === botId ||
            rosterOnly.has(agentRef.id) ||
            !rosterNameById.has(agentRef.id)
          ) {
            continue;
          }
          if (reviewerBotIds.has(botId) || reviewerBotIds.has(agentRef.id)) {
            newestReviewHandoffTs = maxTimestamp(newestReviewHandoffTs, ts);
          }
        }
      }
    } else if (
      entry.kind === "user-attachment" &&
      isWithinHalfOpenWindow(now, ts, thresholds.libraryWindowMs)
    ) {
      newestAttachmentTs = maxTimestamp(newestAttachmentTs, ts);
    } else if (
      entry.kind === "event" &&
      entry.event?.type === "automation-changed" &&
      isWithinHalfOpenWindow(now, ts, thresholds.clockTowerWindowMs)
    ) {
      newestAutomationEventTs = maxTimestamp(newestAutomationEventTs, ts);
    }
  }

  const botPeers: BotPeer[] = Array.from(peerNames.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, name]) => ({ kind: "bot", id, name }));

  return {
    newestEntry,
    newestWorkingEntry,
    lastInboundTs,
    lastOutboundTs,
    lastSendMessageTs,
    latestWidget,
    newestCollabTs,
    botPeers,
    newestReviewHandoffTs,
    newestExternalPackageTs,
    newestAttachmentTs,
    newestAutomationEventTs,
    outboundMessageTimestamps,
  };
}

function findActiveGymBreakStart(
  state: BotStateKind,
  since: number | null,
  now: number,
  thresholds: StateThresholds,
): number | null {
  if (
    state !== "working" ||
    since === null ||
    thresholds.gymIntervalMs <= 0 ||
    thresholds.gymDurationMs <= 0
  ) {
    return null;
  }
  const elapsed = now - since;
  if (elapsed < thresholds.gymIntervalMs) {
    return null;
  }
  const markIndex = Math.floor(elapsed / thresholds.gymIntervalMs);
  const breakStart = since + markIndex * thresholds.gymIntervalMs;
  return isWithinHalfOpenWindow(now, breakStart, thresholds.gymDurationMs) ? breakStart : null;
}

function findActiveCafeMealStart(
  outboundTimestamps: readonly number[],
  now: number,
  thresholds: StateThresholds,
): number | null {
  const perMeal = thresholds.energyMessagesPerMeal;
  if (!Number.isInteger(perMeal) || perMeal <= 0 || thresholds.mealDurationMs <= 0) {
    return null;
  }
  if (outboundTimestamps.length < perMeal) {
    return null;
  }
  const sorted = [...outboundTimestamps].sort((a, b) => a - b);
  const latestMealCount = Math.floor(sorted.length / perMeal);
  const mealStart = sorted[latestMealCount * perMeal - 1];
  if (mealStart === undefined) {
    return null;
  }
  return isWithinHalfOpenWindow(now, mealStart, thresholds.mealDurationMs) ? mealStart : null;
}

function computeBotActivity(
  state: BotStateKind,
  since: number | null,
  analyzed: AnalyzedEntries,
  now: number,
  thresholds: StateThresholds,
  presentRoomTypes?: ReadonlySet<string>,
): { readonly activity: BotActivityKind | null; readonly activitySince: number | null } {
  if (state === "off") {
    return { activity: null, activitySince: null };
  }

  const isRoomPresent = (kind: BotActivityKind): boolean =>
    presentRoomTypes === undefined || presentRoomTypes.has(kind);

  if (isRoomPresent("review-desk") && analyzed.newestReviewHandoffTs !== null) {
    return { activity: "review-desk", activitySince: analyzed.newestReviewHandoffTs };
  }

  if (isRoomPresent("post-office") && analyzed.newestExternalPackageTs !== null) {
    return { activity: "post-office", activitySince: analyzed.newestExternalPackageTs };
  }

  if (isRoomPresent("library") && analyzed.newestAttachmentTs !== null) {
    return { activity: "library", activitySince: analyzed.newestAttachmentTs };
  }

  if (isRoomPresent("clock-tower") && analyzed.newestAutomationEventTs !== null) {
    return { activity: "clock-tower", activitySince: analyzed.newestAutomationEventTs };
  }

  if (isRoomPresent("gym")) {
    const gymBreakStart = findActiveGymBreakStart(state, since, now, thresholds);
    if (gymBreakStart !== null) {
      return { activity: "gym", activitySince: gymBreakStart };
    }
  }

  if (state !== "waiting" && isRoomPresent("cafe")) {
    const mealStart = findActiveCafeMealStart(
      analyzed.outboundMessageTimestamps,
      now,
      thresholds,
    );
    if (mealStart !== null) {
      return { activity: "cafe", activitySince: mealStart };
    }
  }

  return { activity: null, activitySince: null };
}

function computeBaseBotState(
  bot: RosterBot,
  analyzed: AnalyzedEntries,
  effectiveLastActivityAt: number | null,
  liveJobStartedAt: number | null,
  now: number,
  thresholds: StateThresholds,
): {
  readonly state: BotStateKind;
  readonly since: number | null;
  readonly peers: readonly BotPeer[];
} {
  const hasBotCollab = analyzed.botPeers.length > 0 && analyzed.newestCollabTs !== null;

  if (
    liveJobStartedAt === null &&
    (effectiveLastActivityAt === null || now - effectiveLastActivityAt > thresholds.offAfterMs)
  ) {
    return {
      state: "off",
      since: effectiveLastActivityAt,
      peers: [],
    };
  }

  const hasActiveUnansweredWidget =
    analyzed.latestWidget !== null &&
    analyzed.latestWidget.widgetAnswered === false &&
    (analyzed.lastInboundTs === null ||
      analyzed.latestWidget.timestampMs === null ||
      analyzed.latestWidget.timestampMs >= analyzed.lastInboundTs);

  if (bot.awaitingUserResponse || hasActiveUnansweredWidget) {
    const waitingSince =
      hasActiveUnansweredWidget && analyzed.latestWidget.timestampMs !== null
        ? analyzed.latestWidget.timestampMs
        : effectiveLastActivityAt;
    return {
      state: "waiting",
      since: waitingSince,
      peers: analyzed.botPeers,
    };
  }

  if (hasBotCollab) {
    return {
      state: "collaborating",
      since: analyzed.newestCollabTs,
      peers: analyzed.botPeers,
    };
  }

  if (liveJobStartedAt !== null) {
    return {
      state: "working",
      since: liveJobStartedAt,
      peers: [],
    };
  }

  const newestWorking = analyzed.newestWorkingEntry;
  if (
    newestWorking !== null &&
    newestWorking.timestampMs !== null &&
    classifyEntryDirection(newestWorking) === "inbound" &&
    (analyzed.lastOutboundTs === null || newestWorking.timestampMs > analyzed.lastOutboundTs)
  ) {
    const inboundTs = newestWorking.timestampMs;
    const withinWorkingWindow = now - inboundTs <= thresholds.workingWindowMs;
    const withinSendMessageHold =
      thresholds.sendMessageHoldMs > 0 &&
      analyzed.lastSendMessageTs !== null &&
      analyzed.lastSendMessageTs >= inboundTs &&
      now - analyzed.lastSendMessageTs >= 0 &&
      now - analyzed.lastSendMessageTs <= thresholds.sendMessageHoldMs;
    if (withinWorkingWindow || withinSendMessageHold) {
      return {
        state: "working",
        since: inboundTs,
        peers: [],
      };
    }
  }

  return {
    state: "idle",
    since: effectiveLastActivityAt,
    peers: [],
  };
}

function computeSingleBotState(
  bot: RosterBot,
  activity: ActivityByBot,
  liveJobStartedAt: number | null,
  reciprocal: ReciprocalSignals | undefined,
  rosterNameById: ReadonlyMap<string, string>,
  now: number,
  thresholds: StateThresholds,
  rosterOnly: ReadonlySet<string>,
  reviewerBotIds: ReadonlySet<string>,
  presentRoomTypes?: ReadonlySet<string>,
): BotState {
  // Roster-only bots are strictly idle or off, never any peers or visit.
  if (rosterOnly.has(bot.id)) {
    const isOff =
      bot.lastActivityAt === null || now - bot.lastActivityAt > thresholds.offAfterMs;
    return {
      id: bot.id,
      name: bot.name,
      state: isOff ? "off" : "idle",
      since: bot.lastActivityAt,
      peers: [],
      activity: null,
      activitySince: null,
    };
  }

  const entries = entriesForBot(activity, bot.id);
  const analyzed = analyzeEntries(
    bot.id,
    entries,
    reciprocal,
    rosterNameById,
    now,
    thresholds,
    rosterOnly,
    reviewerBotIds,
  );
  const effectiveLastActivityAt = maxTimestamp(
    maxTimestamp(bot.lastActivityAt, analyzed.newestEntry?.timestampMs ?? null),
    analyzed.newestCollabTs,
  );

  const base = computeBaseBotState(
    bot,
    analyzed,
    effectiveLastActivityAt,
    liveJobStartedAt,
    now,
    thresholds,
  );
  const visit = computeBotActivity(
    base.state,
    base.since,
    analyzed,
    now,
    thresholds,
    presentRoomTypes,
  );

  return {
    id: bot.id,
    name: bot.name,
    ...base,
    ...visit,
  };
}

/**
 * Pure state model turning roster metadata, transcript activity metadata, and
 * optional live job-registry start times into one state per bot using the
 * configured thresholds and policy.
 */
export function computeStates(
  roster: readonly RosterBot[],
  activity: ActivityByBot,
  now: number,
  thresholds: StateThresholds = DEFAULT_STATE_THRESHOLDS,
  policy: StatePolicy,
  liveJobs: LiveJobsByBot = EMPTY_LIVE_JOBS,
): BotState[] {
  const rosterOnly = policy.privacy.rosterOnly;
  const reviewerBotIds = policy.roles?.reviewer ?? EMPTY_ID_SET;
  const presentRoomTypes = policy.presentRoomTypes;
  const rosterNameById = new Map<string, string>();
  for (const bot of roster) {
    rosterNameById.set(bot.id, bot.name);
  }
  const reciprocalByBot = collectReciprocalSignals(
    roster,
    activity,
    rosterNameById,
    now,
    thresholds,
    rosterOnly,
    reviewerBotIds,
  );

  return roster.map((bot) =>
    computeSingleBotState(
      bot,
      activity,
      liveJobs.get(bot.id) ?? null,
      reciprocalByBot.get(bot.id),
      rosterNameById,
      now,
      thresholds,
      rosterOnly,
      reviewerBotIds,
      presentRoomTypes,
    ),
  );
}

function computeExternalPackageId(
  fromExternalId: string,
  toBotId: string,
  receivedAt: number,
): string {
  const hash = fnv1a32(`${fromExternalId}\0${toBotId}\0${receivedAt}`);
  return `pkg-${hash.toString(16).padStart(8, "0")}`;
}

/**
 * Pure external package list built from recent inbound `message` entries whose
 * `fromAgent.id` is not a roster bot. Excludes roster-only recipients and
 * bot-to-bot handoffs, deduplicates identical entries, sorts by `receivedAt`
 * then `id`, and caps at the 20 newest.
 */
export function computePackages(
  roster: readonly RosterBot[],
  activity: ActivityByBot,
  now: number,
  thresholds: StateThresholds = DEFAULT_STATE_THRESHOLDS,
  privacy: PrivacyPolicy,
): WorldPackage[] {
  const rosterOnly = privacy.rosterOnly;
  const rosterIds = new Set<string>();
  for (const bot of roster) {
    rosterIds.add(bot.id);
  }

  const seenKeys = new Set<string>();
  const packages: WorldPackage[] = [];

  forEachTimestampedRosterEntry(roster, activity, rosterOnly, (bot, entry, ts) => {
    if (
      !isExternalInboundMessage(entry, rosterIds) ||
      !isWithinHalfOpenWindow(now, ts, thresholds.packageWindowMs)
    ) {
      return;
    }
    const key = `${entry.fromAgent.id}\0${bot.id}\0${ts}`;
    if (seenKeys.has(key)) {
      return;
    }
    seenKeys.add(key);
    packages.push({
      id: computeExternalPackageId(entry.fromAgent.id, bot.id, ts),
      toBotId: bot.id,
      receivedAt: ts,
    });
  });

  packages.sort((a, b) => a.receivedAt - b.receivedAt || a.id.localeCompare(b.id));
  return packages.length > MAX_PACKAGES ? packages.slice(-MAX_PACKAGES) : packages;
}
