import { describe, expect, it } from "vitest";
import type {
  ActivityByBot,
  ActivityEntry,
  PrivacyPolicy,
  RosterBot,
} from "../feed/types.ts";
import {
  DEFAULT_STATE_THRESHOLDS,
  computePackages,
  computeStates,
  type BotActivityKind,
  type BotPeer,
  type BotState,
  type BotStateKind,
  type StatePolicy,
  type StateThresholds,
} from "./model.ts";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-11-27T14:00:00.000Z");

const SYNTH_PRIVATE_ID = "bot-private";
const SYNTH_REVIEWER_ID = "bot-reviewer-primary";
const SYNTH_REVIEWER_SECOND_ID = "bot-reviewer-secondary";
const EMPTY_PRIVACY: PrivacyPolicy = { rosterOnly: new Set() };
const EMPTY_POLICY: StatePolicy = { privacy: EMPTY_PRIVACY };
const DEFAULT_TEST_PRIVACY: PrivacyPolicy = { rosterOnly: new Set([SYNTH_PRIVATE_ID]) };
const DEFAULT_TEST_POLICY: StatePolicy = {
  privacy: DEFAULT_TEST_PRIVACY,
  roles: { reviewer: new Set([SYNTH_REVIEWER_ID]) },
};

function makeBot(overrides: Partial<RosterBot> & { id: string; name: string }): RosterBot {
  return {
    avatarColor: null,
    avatarShape: null,
    avatarVersion: null,
    avatarPhotoKey: null,
    createdAt: NOW - 7 * 24 * HOUR,
    lastActivityAt: NOW - 30 * MIN,
    awaitingUserResponse: false,
    ...overrides,
  };
}

function makeEntry(overrides: Partial<ActivityEntry> = {}): ActivityEntry {
  return {
    kind: "message",
    role: "user",
    timestampMs: NOW - 5 * MIN,
    fromAgent: null,
    toAgent: null,
    widgetAnswered: null,
    event: null,
    ...overrides,
  };
}

interface StateCase {
  readonly label: string;
  readonly bot: RosterBot;
  readonly extraRoster?: readonly RosterBot[];
  readonly activity?: ActivityByBot;
  readonly expectedState: BotStateKind;
  readonly expectedSince: number | null;
  readonly expectedPeers: readonly BotPeer[];
  readonly expectedActivity?: BotActivityKind | null;
  readonly expectedActivitySince?: number | null;
}

describe("DEFAULT_STATE_THRESHOLDS", () => {
  it("uses expected default values (24h off, 15m working, 5m send-message hold, 10m collab, 2m post-office, 3m packages, 10m review, 5m library, 3m clock-tower, 60m/3m gym, 12 msgs/3m/24h cafe)", () => {
    expect(DEFAULT_STATE_THRESHOLDS).toEqual({
      offAfterMs: 24 * HOUR,
      workingWindowMs: 15 * MIN,
      sendMessageHoldMs: 5 * MIN,
      collaboratingWindowMs: 10 * MIN,
      postOfficeWindowMs: 2 * MIN,
      packageWindowMs: 3 * MIN,
      reviewWindowMs: 10 * MIN,
      libraryWindowMs: 5 * MIN,
      clockTowerWindowMs: 3 * MIN,
      gymIntervalMs: 60 * MIN,
      gymDurationMs: 3 * MIN,
      energyMessagesPerMeal: 12,
      mealDurationMs: 3 * MIN,
      energyLookbackMs: 24 * HOUR,
    });
  });
});

describe("computeStates", () => {
  const cases: readonly StateCase[] = [
    {
      label: "off when lastActivityAt is older than 24h",
      bot: makeBot({ id: "bot-off", name: "Sleepy", lastActivityAt: NOW - 24 * HOUR - 1 }),
      expectedState: "off",
      expectedSince: NOW - 24 * HOUR - 1,
      expectedPeers: [],
    },
    {
      label: "off when lastActivityAt is null and no activity exists",
      bot: makeBot({ id: "bot-new", name: "BrandNew", lastActivityAt: null }),
      expectedState: "off",
      expectedSince: null,
      expectedPeers: [],
    },
    {
      label: "idle when lastActivityAt is within 24h and no active turn/wait/collab",
      bot: makeBot({ id: "bot-idle", name: "IdleBot", lastActivityAt: NOW - 2 * HOUR }),
      activity: {
        "bot-idle": [
          makeEntry({ role: "user", timestampMs: NOW - 3 * HOUR }),
          makeEntry({ role: "assistant", timestampMs: NOW - 2 * HOUR }),
        ],
      },
      expectedState: "idle",
      expectedSince: NOW - 2 * HOUR,
      expectedPeers: [],
    },
    {
      label: "idle when newest inbound entry is older than 15m working window",
      bot: makeBot({ id: "bot-stale-in", name: "StaleIn", lastActivityAt: NOW - 20 * MIN }),
      activity: {
        "bot-stale-in": [makeEntry({ role: "user", timestampMs: NOW - 20 * MIN })],
      },
      expectedState: "idle",
      expectedSince: NOW - 20 * MIN,
      expectedPeers: [],
    },
    {
      label: "working when newest replica entry is inbound and newer than last outbound within 15m",
      bot: makeBot({ id: "bot-work", name: "Worker", lastActivityAt: NOW - 4 * MIN }),
      activity: {
        "bot-work": [
          makeEntry({ role: "assistant", timestampMs: NOW - 10 * MIN }),
          makeEntry({ role: "user", timestampMs: NOW - 4 * MIN }),
        ],
      },
      expectedState: "working",
      expectedSince: NOW - 4 * MIN,
      expectedPeers: [],
    },
    {
      label: "waiting when awaitingUserResponse is set on roster",
      bot: makeBot({
        id: "bot-wait-flag",
        name: "WaitFlag",
        lastActivityAt: NOW - 3 * MIN,
        awaitingUserResponse: true,
      }),
      expectedState: "waiting",
      expectedSince: NOW - 3 * MIN,
      expectedPeers: [],
    },
    {
      label: "waiting when replica has an unanswered widget",
      bot: makeBot({ id: "bot-wait-widget", name: "WaitWidget", lastActivityAt: NOW - 2 * MIN }),
      activity: {
        "bot-wait-widget": [
          makeEntry({
            kind: "send-message",
            role: "assistant",
            timestampMs: NOW - 2 * MIN,
            widgetAnswered: false,
          }),
        ],
      },
      expectedState: "waiting",
      expectedSince: NOW - 2 * MIN,
      expectedPeers: [],
    },
    {
      label: "idle when widget is already answered",
      bot: makeBot({ id: "bot-answered", name: "Answered", lastActivityAt: NOW - 2 * MIN }),
      activity: {
        "bot-answered": [
          makeEntry({
            kind: "send-message",
            role: "assistant",
            timestampMs: NOW - 2 * MIN,
            widgetAnswered: true,
          }),
        ],
      },
      expectedState: "idle",
      expectedSince: NOW - 2 * MIN,
      expectedPeers: [],
    },
    {
      label: "collaborating when fromAgent/toAgent entry occurs within 10m",
      bot: makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 3 * MIN }),
      extraRoster: [
        makeBot({ id: "bot-b", name: "Beta" }),
        makeBot({ id: "bot-c", name: "Gamma" }),
      ],
      activity: {
        "bot-a": [
          makeEntry({
            kind: "message",
            role: "assistant",
            timestampMs: NOW - 8 * MIN,
            toAgent: { id: "bot-b", name: null },
          }),
          makeEntry({
            kind: "message",
            role: "user",
            timestampMs: NOW - 3 * MIN,
            fromAgent: { id: "bot-c", name: "Gamma" },
          }),
        ],
      },
      expectedState: "collaborating",
      expectedSince: NOW - 3 * MIN,
      expectedPeers: [
        { kind: "bot", id: "bot-b", name: "Beta" },
        { kind: "bot", id: "bot-c", name: "Gamma" },
      ],
    },
    {
      label: "not collaborating when fromAgent/toAgent entry is older than 10m",
      bot: makeBot({ id: "bot-old-collab", name: "OldCollab", lastActivityAt: NOW - 12 * MIN }),
      activity: {
        "bot-old-collab": [
          makeEntry({
            kind: "message",
            role: "assistant",
            timestampMs: NOW - 12 * MIN,
            toAgent: { id: "bot-b", name: "Beta" },
          }),
        ],
      },
      expectedState: "idle",
      expectedSince: NOW - 12 * MIN,
      expectedPeers: [],
    },
    {
      label: "roster-only bot is always idle when active within 24h, ignoring activity and awaitingUserResponse",
      bot: makeBot({
        id: SYNTH_PRIVATE_ID,
        name: "PrivateBot",
        lastActivityAt: NOW - 1 * MIN,
        awaitingUserResponse: true,
      }),
      activity: {
        [SYNTH_PRIVATE_ID]: [
          makeEntry({
            kind: "message",
            role: "user",
            timestampMs: NOW - 1 * MIN,
            fromAgent: { id: "bot-b", name: "Beta" },
            widgetAnswered: false,
          }),
        ],
      },
      expectedState: "idle",
      expectedSince: NOW - 1 * MIN,
      expectedPeers: [],
    },
    {
      label: "roster-only bot is off when lastActivityAt is older than 24h, with no peers",
      bot: makeBot({
        id: SYNTH_PRIVATE_ID,
        name: "PrivateBot",
        lastActivityAt: NOW - 30 * HOUR,
        awaitingUserResponse: true,
      }),
      expectedState: "off",
      expectedSince: NOW - 30 * HOUR,
      expectedPeers: [],
    },
  ];

  it.each(cases)(
    "$label",
    ({
      bot,
      extraRoster,
      activity,
      expectedState,
      expectedSince,
      expectedPeers,
      expectedActivity = null,
      expectedActivitySince = null,
    }) => {
      const roster = [bot, ...(extraRoster ?? [])];
      const states: BotState[] = computeStates(
        roster,
        activity ?? {},
        NOW,
        DEFAULT_STATE_THRESHOLDS,
        DEFAULT_TEST_POLICY,
      );

      const botState = states.find((s) => s.id === bot.id);
      expect(botState).toEqual({
        id: bot.id,
        name: bot.name,
        state: expectedState,
        since: expectedSince,
        peers: expectedPeers,
        activity: expectedActivity,
        activitySince: expectedActivitySince,
      });
    },
  );

  it("never includes a roster-only bot as a peer of another bot", () => {
    const alpha = makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 2 * MIN });
    const privateBot = makeBot({
      id: SYNTH_PRIVATE_ID,
      name: "PrivateBot",
      lastActivityAt: NOW - 2 * MIN,
    });

    const states = computeStates(
      [alpha, privateBot],
      {
        "bot-a": [
          makeEntry({
            kind: "message",
            role: "assistant",
            timestampMs: NOW - 2 * MIN,
            toAgent: { id: SYNTH_PRIVATE_ID, name: "PrivateBot" },
          }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      DEFAULT_TEST_POLICY,
    );

    expect(states[0]).toEqual({
      id: "bot-a",
      name: "Alpha",
      state: "idle",
      since: NOW - 2 * MIN,
      peers: [],
      activity: null,
      activitySince: null,
    });
  });

  it("never records non-roster external agents as peers or promotes external-only traffic to collaborating", () => {
    const alpha = makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 1 * MIN });
    const beta = makeBot({ id: "bot-b", name: "Beta", lastActivityAt: NOW - 2 * MIN });

    const states = computeStates(
      [alpha, beta],
      {
        "bot-a": [
          makeEntry({
            kind: "message",
            role: "user",
            timestampMs: NOW - 1 * MIN,
            fromAgent: { id: "ext-cloud-1", name: "CloudHelper" },
          }),
        ],
        "bot-b": [
          makeEntry({
            kind: "message",
            role: "assistant",
            timestampMs: NOW - 2 * MIN,
            toAgent: { id: "ext-cloud-2", name: "ExternalSink" },
          }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      DEFAULT_TEST_POLICY,
    );

    const rosterIds = new Set([alpha.id, beta.id]);
    for (const botState of states) {
      for (const peer of botState.peers) {
        expect(rosterIds.has(peer.id)).toBe(true);
      }
    }

    expect(states.find((s) => s.id === "bot-a")).toEqual({
      id: "bot-a",
      name: "Alpha",
      state: "working",
      since: NOW - 1 * MIN,
      peers: [],
      activity: "post-office",
      activitySince: NOW - 1 * MIN,
    });
    expect(states.find((s) => s.id === "bot-b")).toEqual({
      id: "bot-b",
      name: "Beta",
      state: "idle",
      since: NOW - 2 * MIN,
      peers: [],
      activity: null,
      activitySince: null,
    });
  });

  it("respects custom threshold overrides", () => {
    const bot = makeBot({ id: "bot-1", name: "Alpha", lastActivityAt: NOW - 5 * MIN });
    const custom: StateThresholds = {
      ...DEFAULT_STATE_THRESHOLDS,
      offAfterMs: 2 * MIN,
      workingWindowMs: 1 * MIN,
      collaboratingWindowMs: 1 * MIN,
    };

    const states = computeStates([bot], {}, NOW, custom, EMPTY_POLICY);
    expect(states[0]?.state).toBe("off");
    expect(states[0]?.activity).toBeNull();
    expect(states[0]?.activitySince).toBeNull();
  });

  it("classifies unknown roles, kind substrings, and bare agent-ref directions as other rather than inbound/outbound", () => {
    const bot = makeBot({ id: "bot-other", name: "Other", lastActivityAt: NOW - 2 * MIN });

    const withGuessedKind = computeStates(
      [bot],
      {
        "bot-other": [
          makeEntry({ kind: "user_message", role: null, timestampMs: NOW - 2 * MIN }),
          makeEntry({ kind: "inbound_event", role: null, timestampMs: NOW - 1 * MIN }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
    );
    expect(withGuessedKind[0]?.state).toBe("idle");

    const withBotRole = computeStates(
      [bot],
      {
        "bot-other": [
          makeEntry({ kind: "message", role: "user", timestampMs: NOW - 4 * MIN }),
          makeEntry({ kind: "message", role: "bot", timestampMs: NOW - 2 * MIN }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
    );
    // "bot" role is not treated as outbound, and newest entry is "other" rather than inbound.
    expect(withBotRole[0]?.state).toBe("idle");

    const withGuessedInboundRole = computeStates(
      [bot],
      {
        "bot-other": [
          makeEntry({ kind: "message", role: "inbound", timestampMs: NOW - 2 * MIN }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
    );
    expect(withGuessedInboundRole[0]?.state).toBe("idle");

    const withGuessedOutboundRole = computeStates(
      [bot],
      {
        "bot-other": [
          makeEntry({ kind: "message", role: "outbound", timestampMs: NOW - 2 * MIN }),
          makeEntry({ kind: "message", role: "user", timestampMs: NOW - 2 * MIN }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
    );
    expect(withGuessedOutboundRole[0]?.state).toBe("working");

    const withExpiredFromAgentNullRole = computeStates(
      [bot],
      {
        "bot-other": [
          makeEntry({
            kind: "message",
            role: null,
            timestampMs: NOW - 12 * MIN,
            fromAgent: { id: "bot-peer", name: "Peer" },
          }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
    );
    expect(withExpiredFromAgentNullRole[0]?.state).toBe("idle");
  });

  describe("reciprocal one-sided collaboration", () => {
    interface ExpectedBotOutcome {
      readonly state: BotStateKind;
      readonly since: number | null;
      readonly peers: readonly BotPeer[];
      readonly activity: BotActivityKind | null;
      readonly activitySince: number | null;
    }

    interface ReciprocalCase {
      readonly label: string;
      readonly botA: RosterBot;
      readonly botB: RosterBot;
      readonly activity: ActivityByBot;
      readonly expectedA: ExpectedBotOutcome;
      readonly expectedB: ExpectedBotOutcome;
    }

    const outcome = (
      state: BotStateKind,
      since: number | null,
      peers: readonly BotPeer[] = [],
      visit: BotActivityKind | null = null,
      activitySince: number | null = null,
    ): ExpectedBotOutcome => ({ state, since, peers, activity: visit, activitySince });
    const mutualCollab = (
      since: number,
      visit: BotActivityKind | null = null,
      activitySince: number | null = null,
    ): Pick<ReciprocalCase, "expectedA" | "expectedB"> => ({
      expectedA: outcome(
        "collaborating",
        since,
        [{ kind: "bot", id: "bot-b", name: "Beta" }],
        visit,
        activitySince,
      ),
      expectedB: outcome(
        "collaborating",
        since,
        [{ kind: "bot", id: "bot-a", name: "Alpha" }],
        visit,
        activitySince,
      ),
    });

    const reciprocalCases: readonly ReciprocalCase[] = [
      {
        label: "fromAgent on recipient A makes silent sender B (stale 48h) collaborating with A",
        botA: makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 3 * MIN }),
        botB: makeBot({ id: "bot-b", name: "Beta", lastActivityAt: NOW - 48 * HOUR }),
        activity: {
          "bot-a": [
            makeEntry({ timestampMs: NOW - 3 * MIN, fromAgent: { id: "bot-b", name: "Beta" } }),
          ],
        },
        ...mutualCollab(NOW - 3 * MIN),
      },
      {
        label: "fromAgent on recipient A wakes sender B with null lastActivityAt",
        botA: makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 2 * MIN }),
        botB: makeBot({ id: "bot-b", name: "Beta", lastActivityAt: null }),
        activity: {
          "bot-a": [
            makeEntry({ timestampMs: NOW - 2 * MIN, fromAgent: { id: "bot-b", name: null } }),
          ],
        },
        ...mutualCollab(NOW - 2 * MIN),
      },
      {
        label: "toAgent on sender A makes silent recipient B (idle 2h) collaborating with A",
        botA: makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 4 * MIN }),
        botB: makeBot({ id: "bot-b", name: "Beta", lastActivityAt: NOW - 2 * HOUR }),
        activity: {
          "bot-a": [
            makeEntry({
              role: "assistant",
              timestampMs: NOW - 4 * MIN,
              toAgent: { id: "bot-b", name: "Beta" },
            }),
          ],
        },
        ...mutualCollab(NOW - 4 * MIN),
      },
      {
        label: "toAgent on sender A wakes recipient B (stale 48h) so both collaborate with no post-office visit",
        botA: makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 1 * MIN }),
        botB: makeBot({ id: "bot-b", name: "Beta", lastActivityAt: NOW - 48 * HOUR }),
        activity: {
          "bot-a": [
            makeEntry({
              role: "assistant",
              timestampMs: NOW - 1 * MIN,
              toAgent: { id: "bot-b", name: "Beta" },
            }),
          ],
        },
        ...mutualCollab(NOW - 1 * MIN),
      },
      {
        label: "expired fromAgent entry (> 10m) does not make either bot collaborating or wake off B",
        botA: makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 12 * MIN }),
        botB: makeBot({ id: "bot-b", name: "Beta", lastActivityAt: NOW - 48 * HOUR }),
        activity: {
          "bot-a": [
            makeEntry({ timestampMs: NOW - 12 * MIN, fromAgent: { id: "bot-b", name: "Beta" } }),
          ],
        },
        expectedA: outcome("working", NOW - 12 * MIN),
        expectedB: outcome("off", NOW - 48 * HOUR),
      },
      {
        label: "two-sided entries deduplicate peers and use newest timestamp on both bots",
        botA: makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 5 * MIN }),
        botB: makeBot({ id: "bot-b", name: "Beta", lastActivityAt: NOW - 2 * MIN }),
        activity: {
          "bot-a": [
            makeEntry({ timestampMs: NOW - 5 * MIN, fromAgent: { id: "bot-b", name: "Beta" } }),
          ],
          "bot-b": [
            makeEntry({
              role: "assistant",
              timestampMs: NOW - 2 * MIN,
              toAgent: { id: "bot-a", name: "Alpha" },
            }),
          ],
        },
        ...mutualCollab(NOW - 2 * MIN),
      },
      {
        label: "roster-only bot referenced by fromAgent never gets peers or collaborating state",
        botA: makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 2 * MIN }),
        botB: makeBot({ id: SYNTH_PRIVATE_ID, name: "PrivateBot", lastActivityAt: NOW - 48 * HOUR }),
        activity: {
          "bot-a": [
            makeEntry({
              role: "assistant",
              timestampMs: NOW - 2 * MIN,
              fromAgent: { id: SYNTH_PRIVATE_ID, name: "PrivateBot" },
            }),
          ],
        },
        expectedA: outcome("idle", NOW - 2 * MIN),
        expectedB: outcome("off", NOW - 48 * HOUR),
      },
      {
        label: "synthetic activity on a roster-only bot never creates reciprocal peers on another bot",
        botA: makeBot({ id: SYNTH_PRIVATE_ID, name: "PrivateBot", lastActivityAt: NOW - 2 * MIN }),
        botB: makeBot({ id: "bot-b", name: "Beta", lastActivityAt: NOW - 48 * HOUR }),
        activity: {
          [SYNTH_PRIVATE_ID]: [
            makeEntry({ timestampMs: NOW - 2 * MIN, fromAgent: { id: "bot-b", name: "Beta" } }),
          ],
        },
        expectedA: outcome("idle", NOW - 2 * MIN),
        expectedB: outcome("off", NOW - 48 * HOUR),
      },
    ];

    it.each(reciprocalCases)("$label", ({ botA, botB, activity, expectedA, expectedB }) => {
      const states = computeStates(
        [botA, botB],
        activity,
        NOW,
        DEFAULT_STATE_THRESHOLDS,
        DEFAULT_TEST_POLICY,
      );
      expect(states.find((s) => s.id === botA.id)).toEqual({
        id: botA.id,
        name: botA.name,
        ...expectedA,
      });
      expect(states.find((s) => s.id === botB.id)).toEqual({
        id: botB.id,
        name: botB.name,
        ...expectedB,
      });
    });
  });

  describe("visit activity rules", () => {
    function makeOutboundMessages(
      count: number,
      lastTimestampMs: number,
      stepMs = 10 * MIN,
    ): ActivityEntry[] {
      const entries: ActivityEntry[] = [];
      for (let idx = 0; idx < count; idx += 1) {
        entries.push(
          makeEntry({
            kind: "message",
            role: "assistant",
            timestampMs: lastTimestampMs - (count - 1 - idx) * stepMs,
          }),
        );
      }
      return entries;
    }

    interface VisitRuleCase {
      readonly label: string;
      readonly roster: readonly RosterBot[];
      readonly activity?: ActivityByBot;
      readonly thresholds?: StateThresholds;
      readonly expected: Readonly<
        Record<
          string,
          {
            readonly state: BotStateKind;
            readonly peers?: readonly BotPeer[];
            readonly activity: BotActivityKind | null;
            readonly activitySince: number | null;
          }
        >
      >;
    }

    const activeMealTs = NOW - 1 * MIN;
    const activeMealEntries = makeOutboundMessages(12, activeMealTs);

    const ruleCases: readonly VisitRuleCase[] = [
      {
        label: "post-office: external inbound message under 2m puts recipient at post-office",
        roster: [
          makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 1 * MIN }),
          makeBot({ id: "bot-b", name: "Beta", lastActivityAt: NOW - 1 * HOUR }),
        ],
        activity: {
          "bot-a": [
            makeEntry({
              kind: "message",
              role: "user",
              timestampMs: NOW - 1 * MIN,
              fromAgent: { id: "ext-cloud-1", name: "CloudHelper" },
            }),
          ],
        },
        expected: {
          "bot-a": { state: "working", peers: [], activity: "post-office", activitySince: NOW - 1 * MIN },
          "bot-b": { state: "idle", peers: [], activity: null, activitySince: null },
        },
      },
      {
        label: "post-office: bot-to-bot handoffs under 2m never put sender or recipient at post-office",
        roster: [
          makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 30_000 }),
          makeBot({ id: "bot-b", name: "Beta", lastActivityAt: NOW - 30_000 }),
        ],
        activity: {
          "bot-a": [
            makeEntry({
              kind: "message",
              role: "assistant",
              timestampMs: NOW - 90_000,
              toAgent: { id: "bot-b", name: "Beta" },
            }),
            makeEntry({
              kind: "message",
              role: "user",
              timestampMs: NOW - 30_000,
              fromAgent: { id: "bot-b", name: "Beta" },
            }),
          ],
        },
        expected: {
          "bot-a": { state: "collaborating", activity: null, activitySince: null },
          "bot-b": { state: "collaborating", activity: null, activitySince: null },
        },
      },
      {
        label: "post-office: ignores outbound messages, non-message entries, null fromAgent, and self-references",
        roster: [
          makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 30_000 }),
        ],
        activity: {
          "bot-a": [
            makeEntry({
              kind: "message",
              role: "assistant",
              timestampMs: NOW - 40_000,
              fromAgent: { id: "ext-cloud-1", name: "CloudHelper" },
            }),
            makeEntry({
              kind: "send-message",
              role: "user",
              timestampMs: NOW - 30_000,
              fromAgent: { id: "ext-cloud-2", name: "CloudTwo" },
            }),
            makeEntry({
              kind: "message",
              role: "user",
              timestampMs: NOW - 20_000,
              fromAgent: { id: "bot-a", name: "Alpha" },
            }),
            makeEntry({
              kind: "message",
              role: "user",
              timestampMs: NOW - 10_000,
            }),
          ],
        },
        expected: {
          "bot-a": { state: "working", peers: [], activity: null, activitySince: null },
        },
      },
      {
        label: "review-desk: reciprocal handoff to a configured reviewer id with a different name puts both at review-desk",
        roster: [
          makeBot({ id: "bot-dev", name: "Dev", lastActivityAt: NOW - 5 * MIN }),
          makeBot({ id: SYNTH_REVIEWER_ID, name: "Release Verifier", lastActivityAt: NOW - 2 * HOUR }),
        ],
        activity: {
          "bot-dev": [
            makeEntry({
              kind: "message",
              role: "assistant",
              timestampMs: NOW - 5 * MIN,
              toAgent: { id: SYNTH_REVIEWER_ID, name: null },
            }),
          ],
        },
        expected: {
          "bot-dev": { state: "collaborating", activity: "review-desk", activitySince: NOW - 5 * MIN },
          [SYNTH_REVIEWER_ID]: { state: "collaborating", activity: "review-desk", activitySince: NOW - 5 * MIN },
        },
      },
      {
        label: "review-desk: reciprocal handoff recorded on a configured reviewer replica puts both reviewer and peer at review-desk",
        roster: [
          makeBot({ id: "bot-dev", name: "Dev", lastActivityAt: NOW - 2 * HOUR }),
          makeBot({ id: SYNTH_REVIEWER_ID, name: "Reviewer", lastActivityAt: NOW - 6 * MIN }),
        ],
        activity: {
          [SYNTH_REVIEWER_ID]: [
            makeEntry({
              kind: "message",
              role: "user",
              timestampMs: NOW - 6 * MIN,
              fromAgent: { id: "bot-dev", name: "Dev" },
            }),
          ],
        },
        expected: {
          "bot-dev": { state: "collaborating", activity: "review-desk", activitySince: NOW - 6 * MIN },
          [SYNTH_REVIEWER_ID]: { state: "collaborating", activity: "review-desk", activitySince: NOW - 6 * MIN },
        },
      },
      {
        label: "review-desk: external inbound message to a reviewer triggers post-office, not review-desk",
        roster: [
          makeBot({ id: SYNTH_REVIEWER_ID, name: "Reviewer", lastActivityAt: NOW - 1 * MIN }),
        ],
        activity: {
          [SYNTH_REVIEWER_ID]: [
            makeEntry({
              kind: "message",
              role: "user",
              timestampMs: NOW - 1 * MIN,
              fromAgent: { id: "ext-cloud-9", name: "ExternalAgent" },
            }),
          ],
        },
        expected: {
          [SYNTH_REVIEWER_ID]: {
            state: "working",
            peers: [],
            activity: "post-office",
            activitySince: NOW - 1 * MIN,
          },
        },
      },
      {
        label: "review-desk: bot named 'Reviewer' or 'QA' with an unconfigured id does not trigger review-desk",
        roster: [
          makeBot({ id: "bot-dev", name: "Dev", lastActivityAt: NOW - 1 * MIN }),
          makeBot({ id: "bot-named-reviewer", name: "Reviewer", lastActivityAt: NOW - 1 * MIN }),
          makeBot({ id: "bot-lead", name: "QA Lead", lastActivityAt: NOW - 1 * MIN }),
        ],
        activity: {
          "bot-dev": [
            makeEntry({
              kind: "message",
              role: "assistant",
              timestampMs: NOW - 1 * MIN,
              toAgent: { id: "bot-named-reviewer", name: "Reviewer" },
            }),
            makeEntry({
              kind: "message",
              role: "assistant",
              timestampMs: NOW - 1 * MIN,
              toAgent: { id: "bot-lead", name: "QA Lead" },
            }),
          ],
        },
        expected: {
          "bot-dev": { state: "collaborating", activity: null, activitySince: null },
          "bot-named-reviewer": { state: "collaborating", activity: null, activitySince: null },
          "bot-lead": { state: "collaborating", activity: null, activitySince: null },
        },
      },
      {
        label: "library: user-attachment within 5m triggers library without changing state",
        roster: [makeBot({ id: "bot-reader", name: "Reader", lastActivityAt: NOW - 2 * MIN })],
        activity: {
          "bot-reader": [
            makeEntry({
              kind: "user-attachment",
              role: null,
              timestampMs: NOW - 2 * MIN,
            }),
          ],
        },
        expected: {
          "bot-reader": { state: "idle", activity: "library", activitySince: NOW - 2 * MIN },
        },
      },
      {
        label: "clock-tower: automation-changed event within 3m triggers clock-tower for any action",
        roster: [
          makeBot({ id: "bot-cron-a", name: "CronA", lastActivityAt: NOW - 1 * MIN }),
          makeBot({ id: "bot-cron-b", name: "CronB", lastActivityAt: NOW - 1 * MIN }),
          makeBot({ id: "bot-other-event", name: "OtherEvent", lastActivityAt: NOW - 1 * MIN }),
        ],
        activity: {
          "bot-cron-a": [
            makeEntry({
              kind: "event",
              role: null,
              timestampMs: NOW - 1 * MIN,
              event: { type: "automation-changed" },
            }),
          ],
          "bot-cron-b": [
            makeEntry({
              kind: "event",
              role: null,
              timestampMs: NOW - 2 * MIN,
              event: { type: "automation-changed" },
            }),
          ],
          "bot-other-event": [
            makeEntry({
              kind: "event",
              role: null,
              timestampMs: NOW - 1 * MIN,
              event: { type: "something-else" },
            }),
            makeEntry({
              kind: "event",
              role: null,
              timestampMs: NOW - 30_000,
              event: null,
            }),
          ],
        },
        expected: {
          "bot-cron-a": { state: "idle", activity: "clock-tower", activitySince: NOW - 1 * MIN },
          "bot-cron-b": { state: "idle", activity: "clock-tower", activitySince: NOW - 2 * MIN },
          "bot-other-event": { state: "idle", activity: null, activitySince: null },
        },
      },
      {
        label: "gym: 3m break at each 60m mark of continuous working (from since)",
        roster: [
          makeBot({ id: "bot-gym-1h", name: "GymOne", lastActivityAt: NOW - 61 * MIN }),
          makeBot({ id: "bot-gym-2h", name: "GymTwo", lastActivityAt: NOW - 122 * MIN }),
          makeBot({ id: "bot-gym-idle", name: "GymIdle", lastActivityAt: NOW - 61 * MIN }),
        ],
        activity: {
          "bot-gym-1h": [
            makeEntry({ kind: "message", role: "user", timestampMs: NOW - 61 * MIN }),
          ],
          "bot-gym-2h": [
            makeEntry({ kind: "message", role: "user", timestampMs: NOW - 122 * MIN }),
          ],
          "bot-gym-idle": [
            makeEntry({ kind: "message", role: "assistant", timestampMs: NOW - 61 * MIN }),
          ],
        },
        thresholds: {
          ...DEFAULT_STATE_THRESHOLDS,
          workingWindowMs: 3 * HOUR,
        },
        expected: {
          "bot-gym-1h": { state: "working", activity: "gym", activitySince: NOW - 1 * MIN },
          "bot-gym-2h": { state: "working", activity: "gym", activitySince: NOW - 2 * MIN },
          "bot-gym-idle": { state: "idle", activity: null, activitySince: null },
        },
      },
      {
        label: "cafe: 12 outbound assistant messages in 24h triggers 3m meal without changing state",
        roster: [makeBot({ id: "bot-eat", name: "Eater", lastActivityAt: activeMealTs })],
        activity: {
          "bot-eat": [
            ...activeMealEntries,
            makeEntry({ kind: "message", role: "user", timestampMs: NOW - 10_000 }),
          ],
        },
        expected: {
          "bot-eat": { state: "working", activity: "cafe", activitySince: activeMealTs },
        },
      },
      {
        label: "cafe: ignores inbound messages and non-message assistant entries when counting to 12",
        roster: [makeBot({ id: "bot-no-eat", name: "NotHungry", lastActivityAt: activeMealTs })],
        activity: {
          "bot-no-eat": [
            ...makeOutboundMessages(11, activeMealTs),
            makeEntry({ kind: "send-message", role: "assistant", timestampMs: activeMealTs }),
            makeEntry({ kind: "message", role: "user", timestampMs: activeMealTs }),
          ],
        },
        expected: {
          "bot-no-eat": { state: "idle", activity: null, activitySince: null },
        },
      },
      {
        label: "cafe: unsorted outbound timestamps still trigger meal k at chronological 12*k",
        roster: [makeBot({ id: "bot-unsorted", name: "Unsorted", lastActivityAt: activeMealTs })],
        activity: {
          "bot-unsorted": [...activeMealEntries].reverse(),
        },
        expected: {
          "bot-unsorted": { state: "idle", activity: "cafe", activitySince: activeMealTs },
        },
      },
      {
        label: "off bots never get a visit even if custom thresholds would otherwise match",
        roster: [makeBot({ id: "bot-off", name: "OffBot", lastActivityAt: NOW - 2 * MIN })],
        activity: {
          "bot-off": makeOutboundMessages(12, NOW - 2 * MIN, 1_000),
        },
        thresholds: {
          ...DEFAULT_STATE_THRESHOLDS,
          offAfterMs: 1 * MIN,
          mealDurationMs: 10 * MIN,
        },
        expected: {
          "bot-off": { state: "off", activity: null, activitySince: null },
        },
      },
      {
        label: "waiting bots (awaitingUserResponse) skip cafe only, still visit review-desk, post-office, library, and clock-tower",
        roster: [
          makeBot({
            id: "bot-wait-cafe",
            name: "WaitCafe",
            lastActivityAt: activeMealTs,
            awaitingUserResponse: true,
          }),
          makeBot({
            id: "bot-wait-post",
            name: "WaitPost",
            lastActivityAt: NOW - 1 * MIN,
            awaitingUserResponse: true,
          }),
          makeBot({
            id: "bot-wait-review",
            name: "WaitReview",
            lastActivityAt: NOW - 5 * MIN,
            awaitingUserResponse: true,
          }),
          makeBot({
            id: "bot-wait-library",
            name: "WaitLibrary",
            lastActivityAt: NOW - 2 * MIN,
            awaitingUserResponse: true,
          }),
          makeBot({
            id: "bot-wait-clock",
            name: "WaitClock",
            lastActivityAt: NOW - 1 * MIN,
            awaitingUserResponse: true,
          }),
          makeBot({ id: SYNTH_REVIEWER_ID, name: "Reviewer", lastActivityAt: NOW - 5 * MIN }),
        ],
        activity: {
          "bot-wait-cafe": activeMealEntries,
          "bot-wait-post": [
            makeEntry({
              kind: "message",
              role: "user",
              timestampMs: NOW - 1 * MIN,
              fromAgent: { id: "ext-cloud-1", name: "CloudHelper" },
            }),
          ],
          "bot-wait-review": [
            makeEntry({
              kind: "message",
              role: "assistant",
              timestampMs: NOW - 5 * MIN,
              toAgent: { id: SYNTH_REVIEWER_ID, name: "Reviewer" },
            }),
          ],
          "bot-wait-library": [
            makeEntry({
              kind: "user-attachment",
              role: null,
              timestampMs: NOW - 2 * MIN,
            }),
          ],
          "bot-wait-clock": [
            makeEntry({
              kind: "event",
              role: null,
              timestampMs: NOW - 1 * MIN,
              event: { type: "automation-changed" },
            }),
          ],
        },
        expected: {
          "bot-wait-cafe": { state: "waiting", activity: null, activitySince: null },
          "bot-wait-post": { state: "waiting", activity: "post-office", activitySince: NOW - 1 * MIN },
          "bot-wait-review": { state: "waiting", activity: "review-desk", activitySince: NOW - 5 * MIN },
          "bot-wait-library": { state: "waiting", activity: "library", activitySince: NOW - 2 * MIN },
          "bot-wait-clock": { state: "waiting", activity: "clock-tower", activitySince: NOW - 1 * MIN },
        },
      },
      {
        label: "waiting bot (unanswered widget) also skips cafe",
        roster: [makeBot({ id: "bot-widget-wait", name: "WidgetWait", lastActivityAt: activeMealTs })],
        activity: {
          "bot-widget-wait": [
            ...activeMealEntries,
            makeEntry({
              kind: "send-message",
              role: "assistant",
              timestampMs: NOW - 30_000,
              widgetAnswered: false,
            }),
          ],
        },
        expected: {
          "bot-widget-wait": { state: "waiting", activity: null, activitySince: null },
        },
      },
      {
        label: "roster-only bot never visits (any activity), gets no peers, and is never a visit partner",
        roster: [
          makeBot({ id: SYNTH_PRIVATE_ID, name: "PrivateBot", lastActivityAt: NOW - 30_000 }),
          makeBot({ id: SYNTH_REVIEWER_ID, name: "Reviewer", lastActivityAt: NOW - 30_000 }),
          makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 30_000 }),
        ],
        activity: {
          [SYNTH_PRIVATE_ID]: [
            ...activeMealEntries,
            makeEntry({
              kind: "message",
              role: "user",
              timestampMs: NOW - 30_000,
              fromAgent: { id: "ext-cloud-1", name: "CloudHelper" },
            }),
            makeEntry({
              kind: "user-attachment",
              role: null,
              timestampMs: NOW - 20_000,
            }),
            makeEntry({
              kind: "event",
              role: null,
              timestampMs: NOW - 15_000,
              event: { type: "automation-changed" },
            }),
            makeEntry({
              kind: "message",
              role: "assistant",
              timestampMs: NOW - 10_000,
              toAgent: { id: "bot-a", name: "Alpha" },
            }),
          ],
          [SYNTH_REVIEWER_ID]: [
            makeEntry({
              kind: "message",
              role: "assistant",
              timestampMs: NOW - 30_000,
              toAgent: { id: SYNTH_PRIVATE_ID, name: "PrivateBot" },
            }),
          ],
          "bot-a": [
            makeEntry({
              kind: "message",
              role: "user",
              timestampMs: NOW - 30_000,
              fromAgent: { id: SYNTH_PRIVATE_ID, name: "PrivateBot" },
            }),
          ],
        },
        expected: {
          [SYNTH_PRIVATE_ID]: { state: "idle", activity: null, activitySince: null },
          [SYNTH_REVIEWER_ID]: { state: "idle", activity: null, activitySince: null },
          "bot-a": { state: "working", activity: null, activitySince: null },
        },
      },
    ];

    it.each(ruleCases)("$label", ({ roster, activity, thresholds, expected }) => {
      const states = computeStates(
        roster,
        activity ?? {},
        NOW,
        thresholds ?? DEFAULT_STATE_THRESHOLDS,
        DEFAULT_TEST_POLICY,
      );
      const rosterIds = new Set(roster.map((bot) => bot.id));
      for (const state of states) {
        for (const peer of state.peers) {
          expect(rosterIds.has(peer.id), `non-roster peer ${peer.id} on ${state.id}`).toBe(true);
        }
      }
      for (const [botId, exp] of Object.entries(expected)) {
        const found = states.find((s) => s.id === botId);
        expect(found, `expected state for ${botId}`).toMatchObject(exp);
      }
    });

    it("supports multiple configured reviewer ids, disables review-desk visits when empty, and lets privacy override roles", () => {
      const dev = makeBot({ id: "bot-dev", name: "Dev", lastActivityAt: NOW - 4 * MIN });
      const reviewerOne = makeBot({
        id: SYNTH_REVIEWER_ID,
        name: "ReviewerOne",
        lastActivityAt: NOW - 4 * MIN,
      });
      const reviewerTwo = makeBot({
        id: SYNTH_REVIEWER_SECOND_ID,
        name: "ReviewerTwo",
        lastActivityAt: NOW - 3 * MIN,
      });
      const devTwo = makeBot({ id: "bot-dev-2", name: "DevTwo", lastActivityAt: NOW - 3 * MIN });
      const activity: ActivityByBot = {
        "bot-dev": [
          makeEntry({
            kind: "message",
            role: "assistant",
            timestampMs: NOW - 4 * MIN,
            toAgent: { id: SYNTH_REVIEWER_ID, name: "ReviewerOne" },
          }),
        ],
        "bot-dev-2": [
          makeEntry({
            kind: "message",
            role: "assistant",
            timestampMs: NOW - 3 * MIN,
            toAgent: { id: SYNTH_REVIEWER_SECOND_ID, name: "ReviewerTwo" },
          }),
        ],
      };

      const multiReviewerStates = computeStates(
        [dev, reviewerOne, reviewerTwo, devTwo],
        activity,
        NOW,
        DEFAULT_STATE_THRESHOLDS,
        {
          privacy: EMPTY_PRIVACY,
          roles: { reviewer: new Set([SYNTH_REVIEWER_ID, SYNTH_REVIEWER_SECOND_ID]) },
        },
      );
      expect(multiReviewerStates.find((s) => s.id === "bot-dev")?.activity).toBe("review-desk");
      expect(multiReviewerStates.find((s) => s.id === SYNTH_REVIEWER_ID)?.activity).toBe("review-desk");
      expect(multiReviewerStates.find((s) => s.id === "bot-dev-2")?.activity).toBe("review-desk");
      expect(multiReviewerStates.find((s) => s.id === SYNTH_REVIEWER_SECOND_ID)?.activity).toBe("review-desk");

      // Empty roles.reviewer means zero review-desk visits.
      const noReviewerStates = computeStates(
        [dev, reviewerOne, reviewerTwo, devTwo],
        activity,
        NOW,
        DEFAULT_STATE_THRESHOLDS,
        EMPTY_POLICY,
      );
      for (const state of noReviewerStates) {
        expect(state.activity).toBeNull();
      }

      // If a bot is in both privacy.rosterOnly and roles.reviewer, privacy wins.
      const privacyWinsStates = computeStates(
        [dev, reviewerOne],
        activity,
        NOW,
        DEFAULT_STATE_THRESHOLDS,
        {
          privacy: { rosterOnly: new Set([SYNTH_REVIEWER_ID]) },
          roles: { reviewer: new Set([SYNTH_REVIEWER_ID]) },
        },
      );
      expect(privacyWinsStates.find((s) => s.id === "bot-dev")).toMatchObject({
        state: "idle",
        peers: [],
        activity: null,
      });
      expect(privacyWinsStates.find((s) => s.id === SYNTH_REVIEWER_ID)).toMatchObject({
        state: "idle",
        peers: [],
        activity: null,
      });
    });

    describe("priority chain (review-desk > post-office > library > clock-tower > gym > cafe)", () => {
      const alphaBot = makeBot({ id: "bot-alpha", name: "Alpha", lastActivityAt: NOW - 30_000 });
      const reviewerBot = makeBot({
        id: SYNTH_REVIEWER_ID,
        name: "Reviewer",
        lastActivityAt: NOW - 5 * MIN,
      });

      const reviewHandoffTs = NOW - 5 * MIN;
      const externalTs = NOW - 30_000;
      const libraryTs = NOW - 2 * MIN;
      const clockTs = NOW - 1 * MIN;
      const gymWorkStart = NOW - 61 * MIN;
      const gymBreakStart = NOW - 1 * MIN;

      const reviewHandoffEntry = makeEntry({
        kind: "message",
        role: "assistant",
        timestampMs: reviewHandoffTs,
        toAgent: { id: SYNTH_REVIEWER_ID, name: "Reviewer" },
      });
      const externalEntry = makeEntry({
        kind: "message",
        role: "user",
        timestampMs: externalTs,
        fromAgent: { id: "ext-cloud-1", name: "CloudHelper" },
      });
      const libraryEntry = makeEntry({
        kind: "user-attachment",
        role: null,
        timestampMs: libraryTs,
      });
      const clockEntry = makeEntry({
        kind: "event",
        role: null,
        timestampMs: clockTs,
        event: { type: "automation-changed" },
      });
      const gymWorkingEntry = makeEntry({
        kind: "message",
        role: "user",
        timestampMs: gymWorkStart,
      });
      const gymCafeMealEntries = makeOutboundMessages(12, NOW - 1 * MIN);
      const gymEligibleMealEntries = makeOutboundMessages(12, NOW - 62 * MIN);

      const priorityCases: readonly {
        readonly label: string;
        readonly entries: readonly ActivityEntry[];
        readonly thresholds?: StateThresholds;
        readonly expectedActivity: BotActivityKind;
        readonly expectedActivitySince: number | null;
      }[] = [
        {
          label: "review-desk beats post-office (even when external package is newer)",
          entries: [reviewHandoffEntry, externalEntry],
          expectedActivity: "review-desk",
          expectedActivitySince: reviewHandoffTs,
        },
        {
          label: "review-desk beats library, clock-tower, and cafe",
          entries: [...gymCafeMealEntries, reviewHandoffEntry, libraryEntry, clockEntry],
          expectedActivity: "review-desk",
          expectedActivitySince: reviewHandoffTs,
        },
        {
          label: "post-office beats library, clock-tower, and cafe",
          entries: [...gymCafeMealEntries, externalEntry, libraryEntry, clockEntry],
          expectedActivity: "post-office",
          expectedActivitySince: externalTs,
        },
        {
          label: "library beats clock-tower and cafe",
          entries: [...gymCafeMealEntries, libraryEntry, clockEntry],
          expectedActivity: "library",
          expectedActivitySince: libraryTs,
        },
        {
          label: "clock-tower beats gym and cafe",
          entries: [
            ...gymEligibleMealEntries,
            gymWorkingEntry,
            clockEntry,
          ],
          thresholds: {
            ...DEFAULT_STATE_THRESHOLDS,
            workingWindowMs: 2 * HOUR,
            mealDurationMs: 2 * HOUR,
          },
          expectedActivity: "clock-tower",
          expectedActivitySince: clockTs,
        },
        {
          label: "gym beats cafe when bot is continuously working at 60m mark",
          entries: [
            ...gymEligibleMealEntries,
            gymWorkingEntry,
          ],
          thresholds: {
            ...DEFAULT_STATE_THRESHOLDS,
            workingWindowMs: 2 * HOUR,
            mealDurationMs: 2 * HOUR,
          },
          expectedActivity: "gym",
          expectedActivitySince: gymBreakStart,
        },
      ];

      it.each(priorityCases)(
        "$label",
        ({ entries, thresholds, expectedActivity, expectedActivitySince }) => {
          const states = computeStates(
            [alphaBot, reviewerBot],
            { "bot-alpha": entries },
            NOW,
            thresholds ?? DEFAULT_STATE_THRESHOLDS,
            DEFAULT_TEST_POLICY,
          );
          expect(states.find((s) => s.id === "bot-alpha")).toMatchObject({
            activity: expectedActivity,
            activitySince: expectedActivitySince,
          });
        },
      );
    });

    describe("window edges and meal/gym start/end", () => {
      it.each([
        { label: "post-office at age 0 (ts === now)", ageMs: 0, expected: "post-office" as const },
        { label: "post-office at age 2m - 1ms", ageMs: 2 * MIN - 1, expected: "post-office" as const },
        { label: "post-office expires at exact age 2m", ageMs: 2 * MIN, expected: null },
        { label: "post-office expired at age 2m + 1ms", ageMs: 2 * MIN + 1, expected: null },
        { label: "post-office ignores future timestamp", ageMs: -1, expected: null },
      ])("$label", ({ ageMs, expected }) => {
        const ts = NOW - ageMs;
        const states = computeStates(
          [makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 5 * MIN })],
          {
            "bot-a": [
              makeEntry({
                kind: "message",
                role: "user",
                timestampMs: ts,
                fromAgent: { id: "ext-cloud-1", name: "CloudHelper" },
              }),
            ],
          },
          NOW,
          DEFAULT_STATE_THRESHOLDS,
          EMPTY_POLICY,
        );
        expect(states[0]?.activity).toBe(expected);
        expect(states[0]?.activitySince).toBe(expected === null ? null : ts);
      });

      it.each([
        { label: "review-desk at age 0 (ts === now)", ageMs: 0, expected: "review-desk" as const },
        { label: "review-desk at age 10m - 1ms", ageMs: 10 * MIN - 1, expected: "review-desk" as const },
        { label: "review-desk expires at exact age 10m", ageMs: 10 * MIN, expected: null },
        { label: "review-desk expired at age 10m + 1ms", ageMs: 10 * MIN + 1, expected: null },
        { label: "review-desk ignores future timestamp", ageMs: -1, expected: null },
      ])("$label", ({ ageMs, expected }) => {
        const ts = NOW - ageMs;
        const states = computeStates(
          [
            makeBot({ id: "bot-dev", name: "Dev", lastActivityAt: NOW - 5 * MIN }),
            makeBot({ id: SYNTH_REVIEWER_ID, name: "Reviewer", lastActivityAt: NOW - 5 * MIN }),
          ],
          {
            "bot-dev": [
              makeEntry({
                kind: "message",
                role: "assistant",
                timestampMs: ts,
                toAgent: { id: SYNTH_REVIEWER_ID, name: "Reviewer" },
              }),
            ],
          },
          NOW,
          DEFAULT_STATE_THRESHOLDS,
          DEFAULT_TEST_POLICY,
        );
        expect(states[0]?.activity).toBe(expected);
        expect(states[0]?.activitySince).toBe(expected === null ? null : ts);
        expect(states[1]?.activity).toBe(expected);
        expect(states[1]?.activitySince).toBe(expected === null ? null : ts);
      });

      it.each([
        { label: "library at age 0 (ts === now)", ageMs: 0, expected: "library" as const },
        { label: "library at age 5m - 1ms", ageMs: 5 * MIN - 1, expected: "library" as const },
        { label: "library expires at exact age 5m", ageMs: 5 * MIN, expected: null },
        { label: "library expired at age 5m + 1ms", ageMs: 5 * MIN + 1, expected: null },
        { label: "library ignores future timestamp", ageMs: -1, expected: null },
      ])("$label", ({ ageMs, expected }) => {
        const ts = NOW - ageMs;
        const states = computeStates(
          [makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 5 * MIN })],
          {
            "bot-a": [
              makeEntry({
                kind: "user-attachment",
                role: null,
                timestampMs: ts,
              }),
            ],
          },
          NOW,
          DEFAULT_STATE_THRESHOLDS,
          EMPTY_POLICY,
        );
        expect(states[0]?.activity).toBe(expected);
        expect(states[0]?.activitySince).toBe(expected === null ? null : ts);
      });

      it.each([
        { label: "clock-tower at age 0 (ts === now)", ageMs: 0, expected: "clock-tower" as const },
        { label: "clock-tower at age 3m - 1ms", ageMs: 3 * MIN - 1, expected: "clock-tower" as const },
        { label: "clock-tower expires at exact age 3m", ageMs: 3 * MIN, expected: null },
        { label: "clock-tower expired at age 3m + 1ms", ageMs: 3 * MIN + 1, expected: null },
        { label: "clock-tower ignores future timestamp", ageMs: -1, expected: null },
      ])("$label", ({ ageMs, expected }) => {
        const ts = NOW - ageMs;
        const states = computeStates(
          [makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 5 * MIN })],
          {
            "bot-a": [
              makeEntry({
                kind: "event",
                role: null,
                timestampMs: ts,
                event: { type: "automation-changed" },
              }),
            ],
          },
          NOW,
          DEFAULT_STATE_THRESHOLDS,
          EMPTY_POLICY,
        );
        expect(states[0]?.activity).toBe(expected);
        expect(states[0]?.activitySince).toBe(expected === null ? null : ts);
      });

      it.each([
        { label: "gym inactive at 60m - 1ms", elapsedMs: 60 * MIN - 1, expected: null, offsetMs: null },
        { label: "gym starts at exact 60m", elapsedMs: 60 * MIN, expected: "gym" as const, offsetMs: 60 * MIN },
        { label: "gym active at 63m - 1ms", elapsedMs: 63 * MIN - 1, expected: "gym" as const, offsetMs: 60 * MIN },
        { label: "gym ends at exact 63m", elapsedMs: 63 * MIN, expected: null, offsetMs: null },
        { label: "gym inactive at 120m - 1ms", elapsedMs: 120 * MIN - 1, expected: null, offsetMs: null },
        { label: "gym second break starts at exact 120m", elapsedMs: 120 * MIN, expected: "gym" as const, offsetMs: 120 * MIN },
        { label: "gym second break ends at exact 123m", elapsedMs: 123 * MIN, expected: null, offsetMs: null },
      ])("$label", ({ elapsedMs, expected, offsetMs }) => {
        const since = NOW - elapsedMs;
        const states = computeStates(
          [makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: since })],
          {
            "bot-a": [makeEntry({ kind: "message", role: "user", timestampMs: since })],
          },
          NOW,
          { ...DEFAULT_STATE_THRESHOLDS, workingWindowMs: 3 * HOUR },
          EMPTY_POLICY,
        );
        expect(states[0]?.state).toBe("working");
        expect(states[0]?.activity).toBe(expected);
        expect(states[0]?.activitySince).toBe(offsetMs === null ? null : since + offsetMs);
      });

      it.each([
        {
          label: "11 outbound messages: meal has not started",
          entries: makeOutboundMessages(11, NOW - 1 * MIN),
          expectedActivity: null,
          expectedSince: null,
        },
        {
          label: "meal 1 exact start (12th message at NOW)",
          entries: makeOutboundMessages(12, NOW),
          expectedActivity: "cafe" as const,
          expectedSince: NOW,
        },
        {
          label: "meal 1 active at 3m - 1ms after 12th message",
          entries: makeOutboundMessages(12, NOW - (3 * MIN - 1)),
          expectedActivity: "cafe" as const,
          expectedSince: NOW - (3 * MIN - 1),
        },
        {
          label: "meal 1 ends at exact 3m after 12th message",
          entries: makeOutboundMessages(12, NOW - 3 * MIN),
          expectedActivity: null,
          expectedSince: null,
        },
        {
          label: "meal 1 ended at 3m + 1ms after 12th message",
          entries: makeOutboundMessages(12, NOW - (3 * MIN + 1)),
          expectedActivity: null,
          expectedSince: null,
        },
        {
          label: "13th message does not restart expired meal 1",
          entries: [
            ...makeOutboundMessages(12, NOW - 4 * MIN),
            makeEntry({ kind: "message", role: "assistant", timestampMs: NOW - 10_000 }),
          ],
          expectedActivity: null,
          expectedSince: null,
        },
        {
          label: "13th message keeps active meal 1 anchored to 12th message timestamp",
          entries: [
            ...makeOutboundMessages(12, NOW - 2 * MIN),
            makeEntry({ kind: "message", role: "assistant", timestampMs: NOW - 10_000 }),
          ],
          expectedActivity: "cafe" as const,
          expectedSince: NOW - 2 * MIN,
        },
        {
          label: "meal 2 starts at 24th outbound message",
          entries: [
            ...makeOutboundMessages(12, NOW - 2 * HOUR),
            ...makeOutboundMessages(12, NOW - 1 * MIN, 2 * MIN),
          ],
          expectedActivity: "cafe" as const,
          expectedSince: NOW - 1 * MIN,
        },
        {
          label: "meal 2 ends at exact 3m after 24th outbound message",
          entries: [
            ...makeOutboundMessages(12, NOW - 2 * HOUR),
            ...makeOutboundMessages(12, NOW - 3 * MIN, 2 * MIN),
          ],
          expectedActivity: null,
          expectedSince: null,
        },
        {
          label: "lookback edge: 1st of 12 at exact NOW - 24h stays inside lookback",
          entries: [
            makeEntry({ kind: "message", role: "assistant", timestampMs: NOW - 24 * HOUR }),
            ...makeOutboundMessages(11, NOW - 1 * MIN),
          ],
          expectedActivity: "cafe" as const,
          expectedSince: NOW - 1 * MIN,
        },
        {
          label: "lookback edge: 1st of 12 at NOW - 24h - 1ms drops out leaving 11",
          entries: [
            makeEntry({ kind: "message", role: "assistant", timestampMs: NOW - 24 * HOUR - 1 }),
            ...makeOutboundMessages(11, NOW - 1 * MIN),
          ],
          expectedActivity: null,
          expectedSince: null,
        },
        {
          label: "lookback edge: future outbound message at NOW + 1ms is not counted",
          entries: [
            ...makeOutboundMessages(11, NOW - 1 * MIN),
            makeEntry({ kind: "message", role: "assistant", timestampMs: NOW + 1 }),
          ],
          expectedActivity: null,
          expectedSince: null,
        },
      ])("$label", ({ entries, expectedActivity, expectedSince }) => {
        const bot = makeBot({ id: "bot-cafe", name: "CafeBot", lastActivityAt: NOW - 1 * MIN });
        const states = computeStates(
          [bot],
          { "bot-cafe": entries },
          NOW,
          DEFAULT_STATE_THRESHOLDS,
          EMPTY_POLICY,
        );
        expect(states[0]?.activity).toBe(expectedActivity);
        expect(states[0]?.activitySince).toBe(expectedSince);
      });

      it("cafe ignores handoff-only outbound history (fromAgent/toAgent) and never starts a meal", () => {
        const bot = makeBot({ id: "bot-handoff-only", name: "Courier", lastActivityAt: NOW - 2.5 * MIN });
        const peer = makeBot({ id: "bot-peer", name: "Peer", lastActivityAt: NOW - 2.5 * MIN });
        const lastHandoffTs = NOW - 2.5 * MIN;
        const handoffEntries: ActivityEntry[] = [];
        for (let idx = 0; idx < 12; idx += 1) {
          const ts = lastHandoffTs - (11 - idx) * 5 * MIN;
          handoffEntries.push(
            makeEntry({
              kind: "message",
              role: "assistant",
              timestampMs: ts,
              ...(idx % 2 === 0
                ? { toAgent: { id: "bot-peer", name: "Peer" } }
                : { fromAgent: { id: "bot-peer", name: "Peer" } }),
            }),
          );
        }

        // At 2.5m after the 12th handoff, the 2m post-office window has expired, so a meal
        // started by that 12th message would be visible here if handoffs were counted.
        const states = computeStates(
          [bot, peer],
          { "bot-handoff-only": handoffEntries },
          NOW,
          DEFAULT_STATE_THRESHOLDS,
          EMPTY_POLICY,
        );
        expect(states[0]?.activity).toBeNull();
        expect(states[0]?.activitySince).toBeNull();
      });

      it("cafe ignores handoff outbound messages mixed with non-handoff messages and runs an uninterrupted 3m visit", () => {
        const bot = makeBot({ id: "bot-cafe", name: "CafeBot", lastActivityAt: NOW - 15 * MIN });
        const peer = makeBot({ id: "bot-peer", name: "Peer", lastActivityAt: NOW - 15 * MIN });
        const handoffTs = NOW - 10 * MIN;
        const elevenNormal = makeOutboundMessages(11, NOW - 15 * MIN);
        const toAgentHandoff = makeEntry({
          kind: "message",
          role: "assistant",
          timestampMs: handoffTs,
          toAgent: { id: "bot-peer", name: "Peer" },
        });
        const fromAgentHandoff = makeEntry({
          kind: "message",
          role: "assistant",
          timestampMs: handoffTs + 10_000,
          fromAgent: { id: "bot-peer", name: "Peer" },
        });

        // 11 non-handoff + 2 handoff outbound messages still do not start a meal once post-office ends.
        const afterHandoffs = computeStates(
          [bot, peer],
          { "bot-cafe": [...elevenNormal, toAgentHandoff, fromAgentHandoff] },
          handoffTs + 2.5 * MIN,
          DEFAULT_STATE_THRESHOLDS,
          EMPTY_POLICY,
        );
        expect(afterHandoffs[0]?.activity).toBeNull();
        expect(afterHandoffs[0]?.activitySince).toBeNull();

        // The 12th non-handoff outbound message starts a full 3-minute cafe visit that is not
        // pre-empted by a same-timestamp handoff.
        const mealStart = NOW - 3 * MIN;
        const twelfthNormal = makeEntry({
          kind: "message",
          role: "assistant",
          timestampMs: mealStart,
        });
        const allEntries = [...elevenNormal, toAgentHandoff, fromAgentHandoff, twelfthNormal];

        for (const offsetMs of [0, 1 * MIN, 2 * MIN, 3 * MIN - 1]) {
          const states = computeStates(
            [bot, peer],
            { "bot-cafe": allEntries },
            mealStart + offsetMs,
            DEFAULT_STATE_THRESHOLDS,
            EMPTY_POLICY,
          );
          expect(states[0]?.activity).toBe("cafe");
          expect(states[0]?.activitySince).toBe(mealStart);
        }

        const afterMeal = computeStates(
          [bot, peer],
          { "bot-cafe": allEntries },
          mealStart + 3 * MIN,
          DEFAULT_STATE_THRESHOLDS,
          EMPTY_POLICY,
        );
        expect(afterMeal[0]?.activity).toBeNull();
        expect(afterMeal[0]?.activitySince).toBeNull();
      });
    });

    describe("state invariance with or without a visit", () => {
      it.each([
        {
          label: "cafe visit leaves idle state, since, and peers unchanged",
          withVisit: computeStates(
            [makeBot({ id: "bot-1", name: "Alpha", lastActivityAt: activeMealTs })],
            { "bot-1": makeOutboundMessages(12, activeMealTs) },
            NOW,
            DEFAULT_STATE_THRESHOLDS,
            EMPTY_POLICY,
          )[0],
          withoutVisit: computeStates(
            [makeBot({ id: "bot-1", name: "Alpha", lastActivityAt: activeMealTs })],
            { "bot-1": makeOutboundMessages(11, activeMealTs) },
            NOW,
            DEFAULT_STATE_THRESHOLDS,
            EMPTY_POLICY,
          )[0],
          expectedVisit: "cafe" as const,
        },
        {
          label: "post-office visit leaves state, since, and peers unchanged",
          withVisit: computeStates(
            [makeBot({ id: "bot-1", name: "Alpha", lastActivityAt: NOW - 1 * MIN })],
            {
              "bot-1": [
                makeEntry({
                  kind: "message",
                  role: "user",
                  timestampMs: NOW - 1 * MIN,
                  fromAgent: { id: "ext-cloud-1", name: "CloudHelper" },
                }),
              ],
            },
            NOW,
            DEFAULT_STATE_THRESHOLDS,
            EMPTY_POLICY,
          )[0],
          withoutVisit: computeStates(
            [makeBot({ id: "bot-1", name: "Alpha", lastActivityAt: NOW - 1 * MIN })],
            {
              "bot-1": [
                makeEntry({
                  kind: "message",
                  role: "user",
                  timestampMs: NOW - 1 * MIN,
                  fromAgent: { id: "ext-cloud-1", name: "CloudHelper" },
                }),
              ],
            },
            NOW,
            { ...DEFAULT_STATE_THRESHOLDS, postOfficeWindowMs: 0 },
            EMPTY_POLICY,
          )[0],
          expectedVisit: "post-office" as const,
        },
        {
          label: "review-desk handoff leaves collaborating state, since, and peers unchanged",
          withVisit: computeStates(
            [
              makeBot({ id: "bot-1", name: "Alpha", lastActivityAt: NOW - 5 * MIN }),
              makeBot({ id: SYNTH_REVIEWER_ID, name: "Reviewer", lastActivityAt: NOW - 5 * MIN }),
            ],
            {
              "bot-1": [
                makeEntry({
                  kind: "message",
                  role: "assistant",
                  timestampMs: NOW - 5 * MIN,
                  toAgent: { id: SYNTH_REVIEWER_ID, name: "Reviewer" },
                }),
              ],
            },
            NOW,
            DEFAULT_STATE_THRESHOLDS,
            DEFAULT_TEST_POLICY,
          )[0],
          withoutVisit: computeStates(
            [
              makeBot({ id: "bot-1", name: "Alpha", lastActivityAt: NOW - 5 * MIN }),
              makeBot({ id: SYNTH_REVIEWER_ID, name: "Reviewer", lastActivityAt: NOW - 5 * MIN }),
            ],
            {
              "bot-1": [
                makeEntry({
                  kind: "message",
                  role: "assistant",
                  timestampMs: NOW - 5 * MIN,
                  toAgent: { id: SYNTH_REVIEWER_ID, name: "Reviewer" },
                }),
              ],
            },
            NOW,
            { ...DEFAULT_STATE_THRESHOLDS, reviewWindowMs: 0 },
            DEFAULT_TEST_POLICY,
          )[0],
          expectedVisit: "review-desk" as const,
        },
        {
          label: "library visit leaves idle state, since, and peers unchanged",
          withVisit: computeStates(
            [makeBot({ id: "bot-1", name: "Alpha", lastActivityAt: NOW - 2 * MIN })],
            {
              "bot-1": [makeEntry({ kind: "user-attachment", role: null, timestampMs: NOW - 2 * MIN })],
            },
            NOW,
            DEFAULT_STATE_THRESHOLDS,
            EMPTY_POLICY,
          )[0],
          withoutVisit: computeStates(
            [makeBot({ id: "bot-1", name: "Alpha", lastActivityAt: NOW - 2 * MIN })],
            {
              "bot-1": [makeEntry({ kind: "user-attachment", role: null, timestampMs: NOW - 2 * MIN })],
            },
            NOW,
            { ...DEFAULT_STATE_THRESHOLDS, libraryWindowMs: 0 },
            EMPTY_POLICY,
          )[0],
          expectedVisit: "library" as const,
        },
        {
          label: "clock-tower visit leaves idle state, since, and peers unchanged",
          withVisit: computeStates(
            [makeBot({ id: "bot-1", name: "Alpha", lastActivityAt: NOW - 1 * MIN })],
            {
              "bot-1": [
                makeEntry({
                  kind: "event",
                  role: null,
                  timestampMs: NOW - 1 * MIN,
                  event: { type: "automation-changed" },
                }),
              ],
            },
            NOW,
            DEFAULT_STATE_THRESHOLDS,
            EMPTY_POLICY,
          )[0],
          withoutVisit: computeStates(
            [makeBot({ id: "bot-1", name: "Alpha", lastActivityAt: NOW - 1 * MIN })],
            {
              "bot-1": [
                makeEntry({
                  kind: "event",
                  role: null,
                  timestampMs: NOW - 1 * MIN,
                  event: { type: "automation-changed" },
                }),
              ],
            },
            NOW,
            { ...DEFAULT_STATE_THRESHOLDS, clockTowerWindowMs: 0 },
            EMPTY_POLICY,
          )[0],
          expectedVisit: "clock-tower" as const,
        },
        {
          label: "gym break leaves working state, since, and peers unchanged",
          withVisit: computeStates(
            [makeBot({ id: "bot-1", name: "Alpha", lastActivityAt: NOW - 61 * MIN })],
            {
              "bot-1": [makeEntry({ kind: "message", role: "user", timestampMs: NOW - 61 * MIN })],
            },
            NOW,
            { ...DEFAULT_STATE_THRESHOLDS, workingWindowMs: 2 * HOUR },
            EMPTY_POLICY,
          )[0],
          withoutVisit: computeStates(
            [makeBot({ id: "bot-1", name: "Alpha", lastActivityAt: NOW - 61 * MIN })],
            {
              "bot-1": [makeEntry({ kind: "message", role: "user", timestampMs: NOW - 61 * MIN })],
            },
            NOW,
            { ...DEFAULT_STATE_THRESHOLDS, workingWindowMs: 2 * HOUR, gymDurationMs: 0 },
            EMPTY_POLICY,
          )[0],
          expectedVisit: "gym" as const,
        },
      ])("$label", ({ withVisit, withoutVisit, expectedVisit }) => {
        expect(withVisit).toBeDefined();
        expect(withoutVisit).toBeDefined();
        if (withVisit === undefined || withoutVisit === undefined) return;
        expect(withVisit.activity).toBe(expectedVisit);
        expect(withoutVisit.activity).not.toBe(expectedVisit);
        expect(withVisit.state).toBe(withoutVisit.state);
        expect(withVisit.since).toBe(withoutVisit.since);
        expect(withVisit.peers).toEqual(withoutVisit.peers);
      });
    });

    describe("activity gating by presentRoomTypes", () => {
      const ALL_ACTIVITY_ROOMS: readonly BotActivityKind[] = [
        "review-desk",
        "post-office",
        "library",
        "clock-tower",
        "gym",
        "cafe",
      ];

      const buildMealEntries = (): ActivityEntry[] => {
        const entries: ActivityEntry[] = [];
        for (let idx = 0; idx < 12; idx += 1) {
          entries.push(
            makeEntry({
              kind: "message",
              role: "assistant",
              timestampMs: NOW - (12 - idx) * 10_000,
            }),
          );
        }
        return entries;
      };

      it.each(ALL_ACTIVITY_ROOMS)(
        "skips %s visit when that room type is absent and fires normally when present",
        (roomType) => {
          const reviewer = makeBot({ id: SYNTH_REVIEWER_ID, name: "SynthReviewer", lastActivityAt: NOW - 1 * MIN });
          const worker = makeBot({ id: "bot-gated", name: "SynthGated", lastActivityAt: NOW - 1 * MIN });
          const customThresholds: StateThresholds = {
            ...DEFAULT_STATE_THRESHOLDS,
            workingWindowMs: 2 * HOUR,
          };

          let roster: readonly RosterBot[] = [worker];
          let activity: ActivityByBot;
          if (roomType === "review-desk") {
            roster = [reviewer, worker];
            activity = {
              "bot-gated": [
                makeEntry({
                  kind: "message",
                  role: "user",
                  timestampMs: NOW - 1 * MIN,
                  fromAgent: { id: SYNTH_REVIEWER_ID, name: "SynthReviewer" },
                }),
              ],
            };
          } else if (roomType === "post-office") {
            activity = {
              "bot-gated": [
                makeEntry({
                  kind: "message",
                  role: "user",
                  timestampMs: NOW - 30_000,
                  fromAgent: { id: "ext-cloud-gate", name: "ExternalRunner" },
                }),
              ],
            };
          } else if (roomType === "library") {
            activity = {
              "bot-gated": [
                makeEntry({ kind: "user-attachment", role: "user", timestampMs: NOW - 1 * MIN }),
              ],
            };
          } else if (roomType === "clock-tower") {
            activity = {
              "bot-gated": [
                makeEntry({
                  kind: "event",
                  role: null,
                  timestampMs: NOW - 1 * MIN,
                  event: { type: "automation-changed" },
                }),
              ],
            };
          } else if (roomType === "gym") {
            activity = {
              "bot-gated": [
                makeEntry({ kind: "message", role: "user", timestampMs: NOW - 61 * MIN }),
              ],
            };
          } else {
            activity = { "bot-gated": buildMealEntries() };
          }

          const allPresent = new Set<string>(ALL_ACTIVITY_ROOMS);
          const withoutTarget = new Set<string>(
            ALL_ACTIVITY_ROOMS.filter((candidate) => candidate !== roomType),
          );

          const withRoom = computeStates(roster, activity, NOW, customThresholds, {
            ...DEFAULT_TEST_POLICY,
            presentRoomTypes: allPresent,
          }).find((entry) => entry.id === "bot-gated");

          const withoutRoom = computeStates(roster, activity, NOW, customThresholds, {
            ...DEFAULT_TEST_POLICY,
            presentRoomTypes: withoutTarget,
          }).find((entry) => entry.id === "bot-gated");

          expect(withRoom?.activity).toBe(roomType);
          expect(withRoom?.activitySince).not.toBeNull();
          expect(withoutRoom?.activity).toBeNull();
          expect(withoutRoom?.activitySince).toBeNull();
          // Underlying state, since, and peers remain unchanged when the room is absent.
          expect(withoutRoom?.state).toBe(withRoom?.state);
          expect(withoutRoom?.since).toBe(withRoom?.since);
          expect(withoutRoom?.peers).toEqual(withRoom?.peers);
        },
      );

      it("continues down the priority chain when a higher-priority room is absent", () => {
        const reviewer = makeBot({ id: SYNTH_REVIEWER_ID, name: "SynthReviewer", lastActivityAt: NOW - 1 * MIN });
        const bot = makeBot({ id: "bot-chain", name: "SynthChain", lastActivityAt: NOW - 1 * MIN });
        const activity: ActivityByBot = {
          "bot-chain": [
            ...buildMealEntries(),
            makeEntry({
              kind: "message",
              role: "user",
              timestampMs: NOW - 1 * MIN,
              fromAgent: { id: SYNTH_REVIEWER_ID, name: "SynthReviewer" },
            }),
            makeEntry({
              kind: "message",
              role: "user",
              timestampMs: NOW - 30_000,
              fromAgent: { id: "ext-cloud-chain", name: "ExternalRunner" },
            }),
            makeEntry({ kind: "user-attachment", role: "user", timestampMs: NOW - 20_000 }),
            makeEntry({
              kind: "event",
              role: null,
              timestampMs: NOW - 10_000,
              event: { type: "automation-changed" },
            }),
          ],
        };

        const pick = (present: readonly string[]): BotActivityKind | null =>
          computeStates([reviewer, bot], activity, NOW, DEFAULT_STATE_THRESHOLDS, {
            ...DEFAULT_TEST_POLICY,
            presentRoomTypes: new Set(present),
          }).find((entry) => entry.id === "bot-chain")?.activity ?? null;

        expect(pick(["review-desk", "post-office", "library", "clock-tower", "cafe"])).toBe(
          "review-desk",
        );
        expect(pick(["post-office", "library", "clock-tower", "cafe"])).toBe("post-office");
        expect(pick(["library", "clock-tower", "cafe"])).toBe("library");
        expect(pick(["clock-tower", "cafe"])).toBe("clock-tower");
        expect(pick(["cafe"])).toBe("cafe");
        expect(pick(["office-desks", "park", "home"])).toBeNull();
      });

      it("preserves waiting state, allows higher visits, and skips cafe when ceo-office is in presentRoomTypes", () => {
        const reviewer = makeBot({ id: SYNTH_REVIEWER_ID, name: "SynthReviewer", lastActivityAt: NOW - 1 * MIN });
        const waitingPlain = makeBot({
          id: "bot-ceo-wait",
          name: "SynthCeoWait",
          lastActivityAt: NOW - 1 * MIN,
          awaitingUserResponse: true,
        });
        const waitingWithReview = makeBot({
          id: "bot-ceo-review",
          name: "SynthCeoReview",
          lastActivityAt: NOW - 1 * MIN,
          awaitingUserResponse: true,
        });
        const states = computeStates(
          [reviewer, waitingPlain, waitingWithReview],
          {
            "bot-ceo-wait": buildMealEntries(),
            "bot-ceo-review": [
              ...buildMealEntries(),
              makeEntry({
                kind: "message",
                role: "user",
                timestampMs: NOW - 1 * MIN,
                fromAgent: { id: SYNTH_REVIEWER_ID, name: "SynthReviewer" },
              }),
            ],
          },
          NOW,
          DEFAULT_STATE_THRESHOLDS,
          {
            ...DEFAULT_TEST_POLICY,
            presentRoomTypes: new Set(["office-desks", "park", "ceo-office", "review-desk", "cafe"]),
          },
        );
        const plain = states.find((entry) => entry.id === "bot-ceo-wait");
        const review = states.find((entry) => entry.id === "bot-ceo-review");
        expect(plain?.state).toBe("waiting");
        expect(plain?.activity).toBeNull();
        expect(review?.state).toBe("waiting");
        expect(review?.activity).toBe("review-desk");
      });
    });
  });
});

describe("computePackages", () => {
  const botA = makeBot({ id: "bot-a", name: "Alpha" });
  const botB = makeBot({ id: "bot-b", name: "Beta" });
  const botC = makeBot({ id: "bot-c", name: "Gamma" });
  const privateBot = makeBot({ id: SYNTH_PRIVATE_ID, name: "PrivateBot" });

  it("returns an empty array when there are only bot-to-bot handoffs, non-inbound entries, or non-message entries", () => {
    const packages = computePackages(
      [botA, botB],
      {
        "bot-a": [
          makeEntry({ kind: "message", role: "assistant", timestampMs: NOW - 10_000 }),
          makeEntry({
            kind: "message",
            role: "assistant",
            timestampMs: NOW - 10_000,
            toAgent: { id: "bot-b", name: "Beta" },
          }),
          makeEntry({
            kind: "message",
            role: "user",
            timestampMs: NOW - 10_000,
            fromAgent: { id: "bot-b", name: "Beta" },
          }),
          makeEntry({
            kind: "message",
            role: "assistant",
            timestampMs: NOW - 10_000,
            fromAgent: { id: "ext-cloud-1", name: "CloudHelper" },
          }),
          makeEntry({
            kind: "send-message",
            role: "user",
            timestampMs: NOW - 10_000,
            fromAgent: { id: "ext-cloud-1", name: "CloudHelper" },
          }),
          makeEntry({
            kind: "message",
            role: "user",
            timestampMs: NOW - 10_000,
            fromAgent: { id: "bot-a", name: "Alpha" },
          }),
          makeEntry({
            kind: "message",
            role: "user",
            timestampMs: null,
            fromAgent: { id: "ext-cloud-1", name: "CloudHelper" },
          }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_PRIVACY,
    );
    expect(packages).toEqual([]);
  });

  it("builds external-only packages with stable hashes and never exposes external agent ids or names", () => {
    const receivedAt1 = NOW - 45_000;
    const receivedAt2 = NOW - 20_000;
    const activity: ActivityByBot = {
      "bot-a": [
        makeEntry({
          kind: "message",
          role: "user",
          timestampMs: receivedAt1,
          fromAgent: { id: "ext-cloud-1", name: "SecretCloudOne" },
        }),
      ],
      "bot-c": [
        makeEntry({
          kind: "message",
          role: "user",
          timestampMs: receivedAt2,
          fromAgent: { id: "ext-outside-2", name: "SecretOutsideTwo" },
        }),
      ],
    };

    const first = computePackages(
      [botA, botB, botC],
      activity,
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_PRIVACY,
    );
    const second = computePackages(
      [botC, botB, botA],
      activity,
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_PRIVACY,
    );

    expect(first).toEqual(second);
    expect(first).toHaveLength(2);
    expect(first[0]).toMatchObject({
      toBotId: "bot-a",
      receivedAt: receivedAt1,
    });
    expect(first[1]).toMatchObject({
      toBotId: "bot-c",
      receivedAt: receivedAt2,
    });
    for (const pkg of first) {
      expect(Object.keys(pkg).sort()).toEqual(["id", "receivedAt", "toBotId"]);
      expect(pkg.id).toMatch(/^pkg-[0-9a-f]{8}$/);
    }
    expect(first[0]?.id).not.toBe(first[1]?.id);
    const serialized = JSON.stringify(first);
    expect(serialized).not.toContain("ext-cloud-1");
    expect(serialized).not.toContain("SecretCloudOne");
    expect(serialized).not.toContain("SecretOutsideTwo");
  });

  it("deduplicates identical external entries while keeping distinct external senders at the same timestamp", () => {
    const ts = NOW - 30_000;
    const packages = computePackages(
      [botA],
      {
        "bot-a": [
          makeEntry({
            kind: "message",
            role: "user",
            timestampMs: ts,
            fromAgent: { id: "ext-cloud-1", name: "CloudOne" },
          }),
          makeEntry({
            kind: "message",
            role: "user",
            timestampMs: ts,
            fromAgent: { id: "ext-cloud-1", name: "CloudOne" },
          }),
          makeEntry({
            kind: "message",
            role: "user",
            timestampMs: ts,
            fromAgent: { id: "ext-cloud-2", name: "CloudTwo" },
          }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_PRIVACY,
    );
    expect(packages).toHaveLength(2);
    expect(packages[0]?.id).not.toBe(packages[1]?.id);
  });

  it("enforces the half-open packageWindowMs boundary (default 3m) and custom thresholds", () => {
    const cases = [
      { label: "age 0 (ts === now)", ageMs: 0, included: true },
      { label: "age 3m - 1ms", ageMs: 3 * MIN - 1, included: true },
      { label: "exact age 3m", ageMs: 3 * MIN, included: false },
      { label: "age 3m + 1ms", ageMs: 3 * MIN + 1, included: false },
      { label: "future timestamp", ageMs: -1, included: false },
    ];

    for (const { label, ageMs, included } of cases) {
      const packages = computePackages(
        [botA],
        {
          "bot-a": [
            makeEntry({
              kind: "message",
              role: "user",
              timestampMs: NOW - ageMs,
              fromAgent: { id: "ext-cloud-1", name: "CloudHelper" },
            }),
          ],
        },
        NOW,
        DEFAULT_STATE_THRESHOLDS,
        EMPTY_PRIVACY,
      );
      expect(packages, label).toHaveLength(included ? 1 : 0);
    }

    const withCustomWindow = computePackages(
      [botA],
      {
        "bot-a": [
          makeEntry({
            kind: "message",
            role: "user",
            timestampMs: NOW - 4 * MIN,
            fromAgent: { id: "ext-cloud-1", name: "CloudHelper" },
          }),
        ],
      },
      NOW,
      { ...DEFAULT_STATE_THRESHOLDS, packageWindowMs: 5 * MIN },
      EMPTY_PRIVACY,
    );
    expect(withCustomWindow).toHaveLength(1);
  });

  it("excludes roster-only recipients and never treats a roster-only bot as an external sender", () => {
    const ts = NOW - 30_000;
    const packages = computePackages(
      [botA, privateBot],
      {
        "bot-a": [
          makeEntry({
            kind: "message",
            role: "user",
            timestampMs: ts,
            fromAgent: { id: SYNTH_PRIVATE_ID, name: "PrivateBot" },
          }),
        ],
        [SYNTH_PRIVATE_ID]: [
          makeEntry({
            kind: "message",
            role: "user",
            timestampMs: ts + 1_000,
            fromAgent: { id: "ext-cloud-1", name: "CloudHelper" },
          }),
        ],
        "bot-not-on-roster": [
          makeEntry({
            kind: "message",
            role: "user",
            timestampMs: ts + 2_000,
            fromAgent: { id: "ext-cloud-2", name: "CloudTwo" },
          }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      DEFAULT_TEST_PRIVACY,
    );

    expect(packages).toEqual([]);
  });

  it("sorts by receivedAt ascending then id ascending, and caps at the 20 newest", () => {
    const entries: ActivityEntry[] = [];
    for (let i = 25; i >= 1; i -= 1) {
      entries.push(
        makeEntry({
          kind: "message",
          role: "user",
          timestampMs: NOW - i * 1_000,
          fromAgent: { id: `ext-cloud-${i}`, name: `Cloud ${i}` },
        }),
      );
    }

    const capped = computePackages(
      [botA],
      { "bot-a": entries },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_PRIVACY,
    );
    expect(capped).toHaveLength(20);
    const expectedTimestamps: number[] = [];
    for (let idx = 0; idx < 20; idx += 1) {
      expectedTimestamps.push(NOW - (20 - idx) * 1_000);
    }
    expect(capped.map((p) => p.receivedAt)).toEqual(expectedTimestamps);

    const tiedTs = NOW - 10_000;
    const tied = computePackages(
      [botA, botB, botC],
      {
        "bot-a": [
          makeEntry({
            kind: "message",
            role: "user",
            timestampMs: tiedTs,
            fromAgent: { id: "ext-cloud-1", name: "CloudOne" },
          }),
        ],
        "bot-b": [
          makeEntry({
            kind: "message",
            role: "user",
            timestampMs: tiedTs,
            fromAgent: { id: "ext-cloud-2", name: "CloudTwo" },
          }),
        ],
        "bot-c": [
          makeEntry({
            kind: "message",
            role: "user",
            timestampMs: tiedTs,
            fromAgent: { id: "ext-cloud-3", name: "CloudThree" },
          }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_PRIVACY,
    );
    expect(tied).toHaveLength(3);
    const sortedIds = [...tied.map((p) => p.id)].sort((a, b) => a.localeCompare(b));
    expect(tied.map((p) => p.id)).toEqual(sortedIds);
  });
});

describe("computeStates with live registry jobs", () => {
  it("makes an idle bot working with since equal to the oldest live job startedAt", () => {
    const bot = makeBot({ id: "bot-idle", name: "IdleBot", lastActivityAt: NOW - 2 * HOUR });
    const jobStartedAt = NOW - 12 * MIN;

    const states = computeStates(
      [bot],
      {
        "bot-idle": [
          makeEntry({ role: "user", timestampMs: NOW - 3 * HOUR }),
          makeEntry({ role: "assistant", timestampMs: NOW - 2 * HOUR }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
      new Map([["bot-idle", jobStartedAt]]),
    );

    expect(states).toEqual([
      {
        id: "bot-idle",
        name: "IdleBot",
        state: "working",
        since: jobStartedAt,
        peers: [],
        activity: null,
        activitySince: null,
      },
    ]);
  });

  it("lets a live job beat the 24h off rule and null lastActivityAt", () => {
    const staleBot = makeBot({
      id: "bot-stale",
      name: "StaleBot",
      lastActivityAt: NOW - 48 * HOUR,
    });
    const brandNewBot = makeBot({
      id: "bot-brand-new",
      name: "BrandNew",
      lastActivityAt: null,
    });
    const staleJobStart = NOW - 20 * MIN;
    const newJobStart = NOW - 5 * MIN;

    const states = computeStates(
      [staleBot, brandNewBot],
      {},
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
      new Map([
        ["bot-stale", staleJobStart],
        ["bot-brand-new", newJobStart],
      ]),
    );

    expect(states).toEqual([
      {
        id: "bot-stale",
        name: "StaleBot",
        state: "working",
        since: staleJobStart,
        peers: [],
        activity: null,
        activitySince: null,
      },
      {
        id: "bot-brand-new",
        name: "BrandNew",
        state: "working",
        since: newJobStart,
        peers: [],
        activity: null,
        activitySince: null,
      },
    ]);
  });

  it("lets a live job beat the transcript working window (both expired and active inbound turns)", () => {
    const expiredInboundBot = makeBot({
      id: "bot-expired-in",
      name: "ExpiredIn",
      lastActivityAt: NOW - 30 * MIN,
    });
    const activeInboundBot = makeBot({
      id: "bot-active-in",
      name: "ActiveIn",
      lastActivityAt: NOW - 2 * MIN,
    });
    const expiredJobStart = NOW - 40 * MIN;
    const activeJobStart = NOW - 25 * MIN;

    const states = computeStates(
      [expiredInboundBot, activeInboundBot],
      {
        "bot-expired-in": [makeEntry({ role: "user", timestampMs: NOW - 30 * MIN })],
        "bot-active-in": [makeEntry({ role: "user", timestampMs: NOW - 2 * MIN })],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
      new Map([
        ["bot-expired-in", expiredJobStart],
        ["bot-active-in", activeJobStart],
      ]),
    );

    expect(states).toEqual([
      {
        id: "bot-expired-in",
        name: "ExpiredIn",
        state: "working",
        since: expiredJobStart,
        peers: [],
        activity: null,
        activitySince: null,
      },
      {
        id: "bot-active-in",
        name: "ActiveIn",
        state: "working",
        since: activeJobStart,
        peers: [],
        activity: null,
        activitySince: null,
      },
    ]);
  });

  it("keeps waiting-on-user (awaitingUserResponse and unanswered widget) ahead of a live job", () => {
    const awaitingFlagBot = makeBot({
      id: "bot-awaiting-flag",
      name: "AwaitingFlag",
      lastActivityAt: NOW - 10 * MIN,
      awaitingUserResponse: true,
    });
    const staleAwaitingBot = makeBot({
      id: "bot-stale-awaiting",
      name: "StaleAwaiting",
      lastActivityAt: NOW - 30 * HOUR,
      awaitingUserResponse: true,
    });
    const widgetBot = makeBot({
      id: "bot-widget",
      name: "WidgetBot",
      lastActivityAt: NOW - 8 * MIN,
    });
    const widgetTs = NOW - 8 * MIN;

    const states = computeStates(
      [awaitingFlagBot, staleAwaitingBot, widgetBot],
      {
        "bot-widget": [
          makeEntry({
            kind: "send-message",
            role: "assistant",
            timestampMs: widgetTs,
            widgetAnswered: false,
          }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
      new Map([
        ["bot-awaiting-flag", NOW - 3 * MIN],
        ["bot-stale-awaiting", NOW - 4 * MIN],
        ["bot-widget", NOW - 5 * MIN],
      ]),
    );

    expect(states).toEqual([
      {
        id: "bot-awaiting-flag",
        name: "AwaitingFlag",
        state: "waiting",
        since: NOW - 10 * MIN,
        peers: [],
        activity: null,
        activitySince: null,
      },
      {
        id: "bot-stale-awaiting",
        name: "StaleAwaiting",
        state: "waiting",
        since: NOW - 30 * HOUR,
        peers: [],
        activity: null,
        activitySince: null,
      },
      {
        id: "bot-widget",
        name: "WidgetBot",
        state: "waiting",
        since: widgetTs,
        peers: [],
        activity: null,
        activitySince: null,
      },
    ]);
  });

  it("keeps collaborating ahead of a live job", () => {
    const botA = makeBot({ id: "bot-a", name: "Alpha", lastActivityAt: NOW - 3 * MIN });
    const botB = makeBot({ id: "bot-b", name: "Beta", lastActivityAt: NOW - 3 * MIN });
    const collabTs = NOW - 3 * MIN;

    const states = computeStates(
      [botA, botB],
      {
        "bot-a": [
          makeEntry({
            role: "assistant",
            timestampMs: collabTs,
            toAgent: { id: "bot-b", name: "Beta" },
          }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
      new Map([
        ["bot-a", NOW - 20 * MIN],
        ["bot-b", NOW - 25 * MIN],
      ]),
    );

    expect(states).toEqual([
      {
        id: "bot-a",
        name: "Alpha",
        state: "collaborating",
        since: collabTs,
        peers: [{ kind: "bot", id: "bot-b", name: "Beta" }],
        activity: null,
        activitySince: null,
      },
      {
        id: "bot-b",
        name: "Beta",
        state: "collaborating",
        since: collabTs,
        peers: [{ kind: "bot", id: "bot-a", name: "Alpha" }],
        activity: null,
        activitySince: null,
      },
    ]);
  });

  it("keeps roster-only bots strictly idle or off even if present in the live-job map", () => {
    const privateIdle = makeBot({
      id: SYNTH_PRIVATE_ID,
      name: "NotebookIdle",
      lastActivityAt: NOW - 5 * MIN,
      awaitingUserResponse: true,
    });
    const privateOff = makeBot({
      id: "bot-private-off",
      name: "NotebookOff",
      lastActivityAt: NOW - 48 * HOUR,
    });
    const policy: StatePolicy = {
      privacy: { rosterOnly: new Set([SYNTH_PRIVATE_ID, "bot-private-off"]) },
    };

    const states = computeStates(
      [privateIdle, privateOff],
      {},
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      policy,
      new Map([
        [SYNTH_PRIVATE_ID, NOW - 1 * MIN],
        ["bot-private-off", NOW - 2 * MIN],
      ]),
    );

    expect(states).toEqual([
      {
        id: SYNTH_PRIVATE_ID,
        name: "NotebookIdle",
        state: "idle",
        since: NOW - 5 * MIN,
        peers: [],
        activity: null,
        activitySince: null,
      },
      {
        id: "bot-private-off",
        name: "NotebookOff",
        state: "off",
        since: NOW - 48 * HOUR,
        peers: [],
        activity: null,
        activitySince: null,
      },
    ]);
  });

  it("applies gym breaks and existing working visits using the live job startedAt", () => {
    const bot = makeBot({ id: "bot-gym", name: "LongRunner", lastActivityAt: NOW - 3 * HOUR });
    const jobStartedAt = NOW - 61 * MIN;

    const states = computeStates(
      [bot],
      {},
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
      new Map([["bot-gym", jobStartedAt]]),
    );

    expect(states).toEqual([
      {
        id: "bot-gym",
        name: "LongRunner",
        state: "working",
        since: jobStartedAt,
        peers: [],
        activity: "gym",
        activitySince: jobStartedAt + 60 * MIN,
      },
    ]);
  });
});

describe("computeStates own-turn working through send-message activity", () => {
  it("stays working when a user message is followed ~5s later by kind: send-message with role null", () => {
    const inboundTs = NOW - 10_000;
    const sendMsgTs = NOW - 5_000;
    const bot = makeBot({ id: "bot-turn", name: "TurnBot", lastActivityAt: sendMsgTs });

    const states = computeStates(
      [bot],
      {
        "bot-turn": [
          makeEntry({ kind: "message", role: "user", timestampMs: inboundTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: sendMsgTs }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
    );

    expect(states).toEqual([
      {
        id: "bot-turn",
        name: "TurnBot",
        state: "working",
        since: inboundTs,
        peers: [],
        activity: null,
        activitySince: null,
      },
    ]);

    // A quiet turn within the 15m inbound window still stays working even after the 5m hold passes.
    const quietInboundTs = NOW - 8 * MIN;
    const quietSendMsgTs = quietInboundTs + 5_000;
    const quietBot = makeBot({ id: "bot-quiet", name: "QuietBot", lastActivityAt: quietSendMsgTs });
    const quietStates = computeStates(
      [quietBot],
      {
        "bot-quiet": [
          makeEntry({ kind: "message", role: "user", timestampMs: quietInboundTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: quietSendMsgTs }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
    );

    expect(quietStates[0]?.state).toBe("working");
    expect(quietStates[0]?.since).toBe(quietInboundTs);
  });

  it("keeps working across more than 15m while send-message entries refresh the 5m hold", () => {
    const inboundTs = NOW - 20 * MIN;
    const latestSendTs = NOW - 4 * MIN;
    const bot = makeBot({ id: "bot-long", name: "LongTurn", lastActivityAt: latestSendTs });

    // Unsorted entry order still tracks the newest send-message and original inbound start.
    const states = computeStates(
      [bot],
      {
        "bot-long": [
          makeEntry({ kind: "send-message", role: null, timestampMs: NOW - 9 * MIN }),
          makeEntry({ kind: "message", role: "user", timestampMs: inboundTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: latestSendTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: NOW - 14 * MIN }),
          makeEntry({ kind: "send-message", role: null, timestampMs: inboundTs + 5_000 }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
    );

    expect(states).toEqual([
      {
        id: "bot-long",
        name: "LongTurn",
        state: "working",
        since: inboundTs,
        peers: [],
        activity: null,
        activitySince: null,
      },
    ]);

    // Exact 5m boundary still holds working.
    const boundaryStates = computeStates(
      [makeBot({ id: "bot-boundary", name: "Boundary", lastActivityAt: NOW - 5 * MIN })],
      {
        "bot-boundary": [
          makeEntry({ kind: "message", role: "user", timestampMs: inboundTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: NOW - 5 * MIN }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
    );
    expect(boundaryStates[0]?.state).toBe("working");
    expect(boundaryStates[0]?.since).toBe(inboundTs);

    // Custom sendMessageHoldMs override is respected (shorter hold expires, 0 disables hold).
    const shorterHoldStates = computeStates(
      [bot],
      {
        "bot-long": [
          makeEntry({ kind: "message", role: "user", timestampMs: inboundTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: NOW - 3 * MIN }),
        ],
      },
      NOW,
      { ...DEFAULT_STATE_THRESHOLDS, sendMessageHoldMs: 2 * MIN },
      EMPTY_POLICY,
    );
    expect(shorterHoldStates[0]?.state).toBe("idle");

    const disabledHoldStates = computeStates(
      [bot],
      {
        "bot-long": [
          makeEntry({ kind: "message", role: "user", timestampMs: inboundTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: NOW }),
        ],
      },
      NOW,
      { ...DEFAULT_STATE_THRESHOLDS, sendMessageHoldMs: 0 },
      EMPTY_POLICY,
    );
    expect(disabledHoldStates[0]?.state).toBe("idle");
  });

  it("goes idle after 5m with no further send-message and when an unanswered inbound exceeds 15m with no active hold", () => {
    const expiredHoldTs = NOW - 5 * MIN - 1;
    const longInboundTs = NOW - 20 * MIN;
    const staleInboundTs = NOW - 15 * MIN - 1;
    const staleWithOldSendTs = NOW - 16 * MIN;
    const oldSendTs = NOW - 15 * MIN;

    const expiredHoldBot = makeBot({
      id: "bot-hold-expired",
      name: "HoldExpired",
      lastActivityAt: expiredHoldTs,
    });
    const staleInboundBot = makeBot({
      id: "bot-inbound-expired",
      name: "InboundExpired",
      lastActivityAt: staleInboundTs,
    });
    const staleWithOldSendBot = makeBot({
      id: "bot-old-send",
      name: "OldSend",
      lastActivityAt: oldSendTs,
    });
    const bareSendBot = makeBot({
      id: "bot-bare-send",
      name: "BareSend",
      lastActivityAt: NOW - 1 * MIN,
    });

    const states = computeStates(
      [expiredHoldBot, staleInboundBot, staleWithOldSendBot, bareSendBot],
      {
        "bot-hold-expired": [
          makeEntry({ kind: "message", role: "user", timestampMs: longInboundTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: NOW - 14 * MIN }),
          makeEntry({ kind: "send-message", role: null, timestampMs: NOW - 9 * MIN }),
          makeEntry({ kind: "send-message", role: null, timestampMs: expiredHoldTs }),
        ],
        "bot-inbound-expired": [
          makeEntry({ kind: "message", role: "user", timestampMs: staleInboundTs }),
        ],
        "bot-old-send": [
          makeEntry({ kind: "message", role: "user", timestampMs: staleWithOldSendTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: oldSendTs }),
        ],
        "bot-bare-send": [
          makeEntry({ kind: "send-message", role: null, timestampMs: NOW - 1 * MIN }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
    );

    expect(states).toEqual([
      {
        id: "bot-hold-expired",
        name: "HoldExpired",
        state: "idle",
        since: expiredHoldTs,
        peers: [],
        activity: null,
        activitySince: null,
      },
      {
        id: "bot-inbound-expired",
        name: "InboundExpired",
        state: "idle",
        since: staleInboundTs,
        peers: [],
        activity: null,
        activitySince: null,
      },
      {
        id: "bot-old-send",
        name: "OldSend",
        state: "idle",
        since: oldSendTs,
        peers: [],
        activity: null,
        activitySince: null,
      },
      {
        id: "bot-bare-send",
        name: "BareSend",
        state: "idle",
        since: NOW - 1 * MIN,
        peers: [],
        activity: null,
        activitySince: null,
      },
    ]);

    // A send-message recorded before the unanswered inbound does not start a hold for that inbound.
    const priorSendBot = makeBot({
      id: "bot-prior-send",
      name: "PriorSend",
      lastActivityAt: NOW - 2 * MIN,
    });
    const priorSendStates = computeStates(
      [priorSendBot],
      {
        "bot-prior-send": [
          makeEntry({ kind: "send-message", role: null, timestampMs: NOW - 3 * MIN }),
          makeEntry({ kind: "message", role: "user", timestampMs: NOW - 2 * MIN }),
        ],
      },
      NOW,
      { ...DEFAULT_STATE_THRESHOLDS, workingWindowMs: 1 * MIN },
      EMPTY_POLICY,
    );
    expect(priorSendStates[0]?.state).toBe("idle");
  });

  it("ends working immediately on a later assistant message and does not restart on later send-message rows until a new inbound", () => {
    const firstInboundTs = NOW - 4 * MIN;
    const replyTs = NOW - 2 * MIN;
    const trailingSendTs = NOW - 30_000;
    const nextInboundTs = NOW - 10_000;
    const nextSendTs = NOW - 5_000;

    const repliedBot = makeBot({ id: "bot-replied", name: "Replied", lastActivityAt: replyTs });
    const trailingSendBot = makeBot({
      id: "bot-trailing",
      name: "TrailingSend",
      lastActivityAt: trailingSendTs,
    });
    const restartedBot = makeBot({
      id: "bot-restarted",
      name: "Restarted",
      lastActivityAt: nextSendTs,
    });
    const sameTsReplyBot = makeBot({
      id: "bot-same-ts",
      name: "SameTsReply",
      lastActivityAt: trailingSendTs,
    });

    const states = computeStates(
      [repliedBot, trailingSendBot, restartedBot, sameTsReplyBot],
      {
        "bot-replied": [
          makeEntry({ kind: "message", role: "user", timestampMs: firstInboundTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: firstInboundTs + 5_000 }),
          makeEntry({ kind: "message", role: "assistant", timestampMs: replyTs }),
        ],
        "bot-trailing": [
          makeEntry({ kind: "message", role: "user", timestampMs: firstInboundTs }),
          makeEntry({ kind: "message", role: "assistant", timestampMs: replyTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: trailingSendTs }),
        ],
        "bot-restarted": [
          makeEntry({ kind: "message", role: "user", timestampMs: firstInboundTs }),
          makeEntry({ kind: "message", role: "assistant", timestampMs: replyTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: trailingSendTs }),
          makeEntry({ kind: "message", role: "user", timestampMs: nextInboundTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: nextSendTs }),
        ],
        "bot-same-ts": [
          makeEntry({ kind: "message", role: "assistant", timestampMs: firstInboundTs }),
          makeEntry({ kind: "message", role: "user", timestampMs: firstInboundTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: trailingSendTs }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      EMPTY_POLICY,
    );

    expect(states).toEqual([
      {
        id: "bot-replied",
        name: "Replied",
        state: "idle",
        since: replyTs,
        peers: [],
        activity: null,
        activitySince: null,
      },
      {
        id: "bot-trailing",
        name: "TrailingSend",
        state: "idle",
        since: trailingSendTs,
        peers: [],
        activity: null,
        activitySince: null,
      },
      {
        id: "bot-restarted",
        name: "Restarted",
        state: "working",
        since: nextInboundTs,
        peers: [],
        activity: null,
        activitySince: null,
      },
      {
        id: "bot-same-ts",
        name: "SameTsReply",
        state: "idle",
        since: trailingSendTs,
        peers: [],
        activity: null,
        activitySince: null,
      },
    ]);
  });

  it("keeps waiting, collaborating, widgets, live jobs, and roster-only rules unchanged alongside send-message activity", () => {
    const inboundTs = NOW - 2 * MIN;
    const sendTs = NOW - 1 * MIN;
    const widgetTs = NOW - 90_000;
    const collabTs = NOW - 3 * MIN;
    const jobStartedAt = NOW - 25 * MIN;

    const awaitingBot = makeBot({
      id: "bot-awaiting",
      name: "Awaiting",
      lastActivityAt: sendTs,
      awaitingUserResponse: true,
    });
    const widgetBot = makeBot({
      id: "bot-widget",
      name: "Widget",
      lastActivityAt: sendTs,
    });
    const collabA = makeBot({ id: "bot-collab-a", name: "CollabA", lastActivityAt: sendTs });
    const collabB = makeBot({ id: "bot-collab-b", name: "CollabB", lastActivityAt: collabTs });
    const jobBot = makeBot({ id: "bot-job", name: "JobBot", lastActivityAt: sendTs });
    const privateBot = makeBot({
      id: SYNTH_PRIVATE_ID,
      name: "PrivateBot",
      lastActivityAt: sendTs,
    });

    const states = computeStates(
      [awaitingBot, widgetBot, collabA, collabB, jobBot, privateBot],
      {
        "bot-awaiting": [
          makeEntry({ kind: "message", role: "user", timestampMs: inboundTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: sendTs }),
        ],
        "bot-widget": [
          makeEntry({ kind: "message", role: "user", timestampMs: inboundTs }),
          makeEntry({
            kind: "send-message",
            role: null,
            timestampMs: widgetTs,
            widgetAnswered: false,
          }),
          makeEntry({ kind: "send-message", role: null, timestampMs: sendTs }),
        ],
        "bot-collab-a": [
          makeEntry({
            kind: "message",
            role: "assistant",
            timestampMs: collabTs,
            toAgent: { id: "bot-collab-b", name: "CollabB" },
          }),
          makeEntry({ kind: "message", role: "user", timestampMs: inboundTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: sendTs }),
        ],
        "bot-job": [
          makeEntry({ kind: "message", role: "user", timestampMs: inboundTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: sendTs }),
        ],
        [SYNTH_PRIVATE_ID]: [
          makeEntry({ kind: "message", role: "user", timestampMs: inboundTs }),
          makeEntry({ kind: "send-message", role: null, timestampMs: sendTs }),
        ],
      },
      NOW,
      DEFAULT_STATE_THRESHOLDS,
      DEFAULT_TEST_POLICY,
      new Map([["bot-job", jobStartedAt]]),
    );

    expect(states.find((s) => s.id === "bot-awaiting")).toEqual({
      id: "bot-awaiting",
      name: "Awaiting",
      state: "waiting",
      since: sendTs,
      peers: [],
      activity: null,
      activitySince: null,
    });
    expect(states.find((s) => s.id === "bot-widget")).toEqual({
      id: "bot-widget",
      name: "Widget",
      state: "waiting",
      since: widgetTs,
      peers: [],
      activity: null,
      activitySince: null,
    });
    expect(states.find((s) => s.id === "bot-collab-a")).toEqual({
      id: "bot-collab-a",
      name: "CollabA",
      state: "collaborating",
      since: collabTs,
      peers: [{ kind: "bot", id: "bot-collab-b", name: "CollabB" }],
      activity: null,
      activitySince: null,
    });
    expect(states.find((s) => s.id === "bot-job")).toEqual({
      id: "bot-job",
      name: "JobBot",
      state: "working",
      since: jobStartedAt,
      peers: [],
      activity: null,
      activitySince: null,
    });
    expect(states.find((s) => s.id === SYNTH_PRIVATE_ID)).toEqual({
      id: SYNTH_PRIVATE_ID,
      name: "PrivateBot",
      state: "idle",
      since: sendTs,
      peers: [],
      activity: null,
      activitySince: null,
    });
  });
});
