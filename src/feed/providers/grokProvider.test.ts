import { chmod, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTempDirTracker,
  findLeakedText,
  writeKblobSlice,
  writeSlice,
} from "../../../test/support/feedFixtures.ts";
import { writeJobRecord } from "../../jobs/registry.ts";
import { createGrokProvider } from "./grokProvider.ts";

const MIN = 60 * 1000;
const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const ROSTER_KEY = "sand.client.slice.account.acct-1.roster.last-roster";

const FORBIDDEN_KEYS = new Set([
  "text",
  "content",
  "richText",
  "body",
  "prompt",
  "response",
  "message",
  "messages",
]);

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-grok-provider-");

afterEach(async () => {
  await cleanup();
});

async function writeHeartbeat(sessionsDir: string, heartbeatAtMs: number): Promise<string> {
  const filePath = join(sessionsDir, "session-1.running.json");
  await writeFile(filePath, JSON.stringify({ heartbeatAtMs }), "utf8");
  return filePath;
}

function makeReviewerHandoffReplica(reviewerBotId: string, secretText: string): unknown {
  return {
    schemaVersion: 1,
    value: {
      entries: [
        {
          kind: "message",
          role: "user",
          timestampMs: NOW - 2 * MIN,
          fromAgent: { id: reviewerBotId, name: "QA" },
          text: secretText,
        },
      ],
    },
  };
}

async function expectStaleNoRosterPoll(
  cacheDir: string,
  errorPattern: RegExp,
): Promise<void> {
  const sessionsDir = await makeTempDir();
  const jobsDir = await makeTempDir();
  await writeHeartbeat(sessionsDir, NOW - 1_000);

  const provider = createGrokProvider({ cacheDir, sessionsDir, jobsDir });
  const result = await provider.poll(NOW);
  expect(result.health.ok).toBe(false);
  expect(result.health.stale).toBe(true);
  expect(result.health.error).toMatch(errorPattern);
  expect(result.health.lastUpdatedAt).toBeNull();
  expect(result.bots).toEqual([]);
  expect(result.rosterLoaded).toBe(false);
}

describe("createGrokProvider", () => {
  it("polls Grok Bot data with bare IDs, provider metadata, privacy enforcement, roles, peers, and jobs", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const jobsDir = await makeTempDir();
    const secretSentinel = "SECRET_GROK_PROVIDER_SENTINEL";
    const privateBotId = "bot-private-notebook";
    const reviewerBotId = "bot-reviewer";

    await writeHeartbeat(sessionsDir, NOW - 5_000);
    await writeSlice(cacheDir, ROSTER_KEY, {
      schemaVersion: 4,
      value: {
        rows: [
          {
            id: "bot-worker",
            name: "SynthWorker",
            avatarColor: "#2288cc",
            avatarShape: "circle",
            avatarVersion: 3,
            avatarPhoto: { key: "photos/worker.png" },
            lastActivityAt: NOW - 30 * MIN,
          },
          {
            id: "bot-collab",
            name: "SynthCollab",
            lastActivityAt: NOW - 2 * MIN,
          },
          {
            id: reviewerBotId,
            name: "QA",
            lastActivityAt: NOW - 2 * MIN,
          },
          {
            id: privateBotId,
            name: "SynthPrivate",
            lastActivityAt: NOW - 2 * MIN,
            awaitingUserResponse: true,
          },
        ],
      },
    });

    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-collab",
      makeReviewerHandoffReplica(reviewerBotId, secretSentinel),
    );

    const privateFile = await writeSlice(
      cacheDir,
      `sand.client.slice.account.acct-1.transcript.replicas.${privateBotId}`,
      {
        schemaVersion: 1,
        value: {
          entries: [
            {
              kind: "message",
              role: "user",
              timestampMs: NOW - MIN,
              text: secretSentinel,
            },
          ],
        },
      },
    );
    await chmod(privateFile, 0o000);

    // Job matching SynthWorker by name (default provider = "grok")
    await writeJobRecord(jobsDir, {
      schema: 1,
      botName: "SynthWorker",
      pid: process.pid,
      startedAt: NOW - 4 * MIN,
    });
    // Job scoped to another provider ("orca") with the same name as QA must NOT match Grok's QA
    await writeJobRecord(jobsDir, {
      schema: 1,
      botName: "QA",
      provider: "orca",
      pid: process.pid,
      startedAt: NOW - 3 * MIN,
    });

    try {
      const provider = createGrokProvider({
        cacheDir,
        sessionsDir,
        jobsDir,
        privacy: { rosterOnly: new Set([privateBotId]) },
        roles: { reviewer: new Set([reviewerBotId]) },
      });

      expect(provider.id).toBe("grok");
      expect(provider.type).toBe("grok");
      expect(provider.label).toBe("Grok Bot");

      const result = await provider.poll(NOW);

      expect(result.health).toEqual({
        providerId: "grok",
        type: "grok",
        label: "Grok Bot",
        ok: true,
        stale: false,
        botCount: 4,
        lastUpdatedAt: NOW,
      });
      expect(result.rosterLoaded).toBe(true);
      expect(result.generatedAt).toBe(NOW);

      const worker = result.bots.find((b) => b.id === "bot-worker");
      expect(worker).toMatchObject({
        id: "bot-worker",
        name: "SynthWorker",
        state: "working",
        since: NOW - 4 * MIN,
        rosterOnly: false,
        provider: "grok",
        providerLabel: "Grok Bot",
        avatar: {
          color: "#2288cc",
          shape: "circle",
          version: 3,
          photoKey: "photos/worker.png",
        },
      });

      const collab = result.bots.find((b) => b.id === "bot-collab");
      expect(collab).toMatchObject({
        id: "bot-collab",
        state: "collaborating",
        activity: "review-desk",
        peers: [{ kind: "bot", id: reviewerBotId, name: "QA" }],
        provider: "grok",
        providerLabel: "Grok Bot",
      });

      const priv = result.bots.find((b) => b.id === privateBotId);
      expect(priv).toMatchObject({
        id: privateBotId,
        state: "idle",
        peers: [],
        activity: null,
        rosterOnly: true,
        provider: "grok",
        providerLabel: "Grok Bot",
      });

      expect(findLeakedText(result, FORBIDDEN_KEYS, secretSentinel)).toEqual([]);
    } finally {
      await chmod(privateFile, 0o600);
    }
  });

  it("holds last known bots and timestamp when the heartbeat becomes stale, then recovers", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const jobsDir = await makeTempDir();

    const rosterFile = await writeSlice(cacheDir, ROSTER_KEY, {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-1", name: "Alpha", lastActivityAt: NOW - 2 * MIN }],
      },
    });
    const sessionFile = await writeHeartbeat(sessionsDir, NOW - 5_000);

    const provider = createGrokProvider({
      cacheDir,
      sessionsDir,
      jobsDir,
    });

    const fresh = await provider.poll(NOW);
    expect(fresh.health.ok).toBe(true);
    expect(fresh.health.stale).toBe(false);
    expect(fresh.bots.map((b) => b.id)).toEqual(["bot-1"]);

    // Lock roster file to confirm stale heartbeat short-circuits without rereading cache.
    await chmod(rosterFile, 0o000);
    try {
      await rm(sessionFile);
      const stale = await provider.poll(NOW + 10_000);
      expect(stale.health).toEqual({
        providerId: "grok",
        type: "grok",
        label: "Grok Bot",
        ok: false,
        stale: true,
        botCount: 1,
        lastUpdatedAt: NOW,
        error: "No active Grok Bot session",
      });
      expect(stale.generatedAt).toBe(NOW);
      expect(stale.bots).toEqual(fresh.bots);
    } finally {
      await chmod(rosterFile, 0o600);
    }

    await writeHeartbeat(sessionsDir, NOW + 20_000);
    const recovered = await provider.poll(NOW + 20_000);
    expect(recovered.health.ok).toBe(true);
    expect(recovered.health.stale).toBe(false);
    expect(recovered.generatedAt).toBe(NOW + 20_000);
  });

  it("returns an unhealthy result without throwing when the roster cache is missing", async () => {
    const emptyCacheDir = await makeTempDir();
    await expectStaleNoRosterPoll(emptyCacheDir, /No roster slice/i);
  });

  it("prefixes bot ids when configured with a non-default provider id", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const jobsDir = await makeTempDir();
    await writeHeartbeat(sessionsDir, NOW - 1_000);
    await writeSlice(cacheDir, ROSTER_KEY, {
      schemaVersion: 4,
      value: {
        rows: [{ id: "native-1", name: "Secondary", lastActivityAt: NOW - MIN }],
      },
    });
    await writeJobRecord(jobsDir, {
      schema: 1,
      botName: "Secondary",
      provider: "grok-work",
      pid: process.pid,
      startedAt: NOW - 2 * MIN,
    });

    const provider = createGrokProvider({
      id: "grok-work",
      label: "Grok Work",
      cacheDir,
      sessionsDir,
      jobsDir,
    });

    const result = await provider.poll(NOW);
    expect(result.health.providerId).toBe("grok-work");
    expect(result.health.label).toBe("Grok Work");
    expect(result.bots).toHaveLength(1);
    expect(result.bots[0]).toMatchObject({
      id: "grok-work:native-1",
      name: "Secondary",
      state: "working",
      provider: "grok-work",
      providerLabel: "Grok Work",
    });
  });

  it("follows the active account across .kblob slices, ignores a stale other-account .blob roster, and protects roster-only .kblob replicas", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const jobsDir = await makeTempDir();
    const privateBotId = "bot-private-kblob";
    const secretSentinel = "SECRET_KBLOB_PROVIDER_SENTINEL";
    await writeHeartbeat(sessionsDir, NOW - 2_000);

    // Stale account's .blob roster and usage must be ignored.
    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-stale.roster.last-roster",
      {
        schemaVersion: 4,
        value: {
          rows: [{ id: "stale-bot", name: "StaleBot", lastActivityAt: NOW - MIN }],
        },
      },
      1_700_000_100,
    );
    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-stale.weekly-usage.cache",
      {
        schemaVersion: 3,
        value: {
          expiresAtMs: NOW + 60 * MIN,
          reading: { usage: { percentUsed: 12, nextResetMs: NOW + 60 * MIN } },
        },
      },
      1_700_000_150,
    );

    // Active account uses .kblob roster, activity, and usage.
    await writeKblobSlice(
      cacheDir,
      "sand.client.slice.account.acct-active.roster.last-roster",
      {
        schemaVersion: 4,
        value: {
          rows: [
            { id: "active-bot", name: "ActiveBot", lastActivityAt: NOW - MIN },
            {
              id: privateBotId,
              name: "PrivateBot",
              lastActivityAt: NOW - MIN,
              awaitingUserResponse: true,
            },
          ],
        },
      },
      1_700_000_500,
    );
    await writeKblobSlice(
      cacheDir,
      "sand.client.slice.account.acct-active.transcript.replicas.active-bot",
      {
        schemaVersion: 1,
        value: {
          entries: [
            {
              kind: "message",
              role: "user",
              timestampMs: NOW - 2 * MIN,
              text: secretSentinel,
            },
          ],
        },
      },
      1_700_000_510,
    );
    await writeKblobSlice(
      cacheDir,
      "sand.client.slice.account.acct-active.weekly-usage.cache",
      {
        schemaVersion: 3,
        value: {
          expiresAtMs: NOW + 60 * MIN,
          reading: { usage: { percentUsed: 55, nextResetMs: NOW + 60 * MIN } },
        },
      },
      1_700_000_520,
    );
    const privateKblob = await writeKblobSlice(
      cacheDir,
      `sand.client.slice.account.acct-active.transcript.replicas.${privateBotId}`,
      `{invalid-private ${secretSentinel}`,
      1_700_000_530,
    );
    await chmod(privateKblob, 0o000);

    try {
      const provider = createGrokProvider({
        cacheDir,
        sessionsDir,
        jobsDir,
        privacy: { rosterOnly: new Set([privateBotId]) },
      });

      const result = await provider.poll(NOW);
      expect(result.health.ok).toBe(true);
      expect(result.health.stale).toBe(false);
      expect(result.bots.map((b) => b.id).sort()).toEqual(["active-bot", privateBotId]);
      expect(result.bots.find((b) => b.id === "active-bot")?.state).toBe("working");
      expect(result.bots.find((b) => b.id === privateBotId)).toMatchObject({
        state: "idle",
        rosterOnly: true,
        peers: [],
        activity: null,
      });
      expect(result.usage).toEqual({
        percentUsed: 0.55,
        nextResetMs: NOW + 60 * MIN,
      });
      expect(findLeakedText(result, FORBIDDEN_KEYS, secretSentinel)).toEqual([]);
    } finally {
      await chmod(privateKblob, 0o600);
    }
  });

  it("returns a stale error instead of falling back to another account when the active account lacks a roster", async () => {
    const cacheDir = await makeTempDir();

    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-stale.roster.last-roster",
      {
        schemaVersion: 4,
        value: { rows: [{ id: "stale-bot", name: "StaleBot", lastActivityAt: NOW - MIN }] },
      },
      1_700_000_100,
    );
    await writeKblobSlice(
      cacheDir,
      "sand.client.slice.account.acct-active.transcript.replicas.bot-1",
      { schemaVersion: 1, value: { entries: [] } },
      1_700_000_900,
    );

    await expectStaleNoRosterPoll(cacheDir, /No roster slice.*acct-active/i);
  });

  it("reports stale with EACCES instead of falling back to an older account when the newest active .kblob is unreadable", async () => {
    const cacheDir = await makeTempDir();

    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-old.roster.last-roster",
      {
        schemaVersion: 4,
        value: { rows: [{ id: "old-bot", name: "OldBot", lastActivityAt: NOW - MIN }] },
      },
      1_700_000_100,
    );
    const unreadableActiveKblob = await writeKblobSlice(
      cacheDir,
      "sand.client.slice.account.acct-active.roster.last-roster",
      {
        schemaVersion: 4,
        value: { rows: [{ id: "active-bot", name: "ActiveBot", lastActivityAt: NOW - MIN }] },
      },
      1_700_000_900,
    );
    await chmod(unreadableActiveKblob, 0o000);

    try {
      await expectStaleNoRosterPoll(cacheDir, /EACCES|permission denied/i);
    } finally {
      await chmod(unreadableActiveKblob, 0o600);
    }
  });

  it("lets a roster-only bot's newest replica mtime win the active-account vote without opening its file, and normalizes prefixed privacy/roles", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const jobsDir = await makeTempDir();
    const privateBotId = "bot-notebook";
    const reviewerBotId = "bot-qa";
    const secretSentinel = "SECRET_PREF_PRIVACY_SENTINEL";
    await writeHeartbeat(sessionsDir, NOW - 1_000);

    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-old.roster.last-roster",
      {
        schemaVersion: 4,
        value: { rows: [{ id: "old-bot", name: "OldBot", lastActivityAt: NOW - MIN }] },
      },
      1_700_000_500,
    );
    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-active.roster.last-roster",
      {
        schemaVersion: 4,
        value: {
          rows: [
            { id: "active-bot", name: "ActiveBot", lastActivityAt: NOW - MIN },
            { id: reviewerBotId, name: "QA", lastActivityAt: NOW - MIN },
            {
              id: privateBotId,
              name: "PrivateNotebook",
              lastActivityAt: NOW - MIN,
              awaitingUserResponse: true,
            },
          ],
        },
      },
      1_700_000_100,
    );
    await writeKblobSlice(
      cacheDir,
      "sand.client.slice.account.acct-active.transcript.replicas.active-bot",
      makeReviewerHandoffReplica(reviewerBotId, secretSentinel),
      1_700_000_150,
    );
    // Roster-only replica has the newest mtime overall and is chmod 0o000.
    const privateKblob = await writeKblobSlice(
      cacheDir,
      `sand.client.slice.account.acct-active.transcript.replicas.${privateBotId}`,
      `{unreadable ${secretSentinel}`,
      1_700_000_900,
    );
    await chmod(privateKblob, 0o000);

    try {
      const provider = createGrokProvider({
        id: "grok-work",
        label: "Grok Work",
        cacheDir,
        sessionsDir,
        jobsDir,
        privacy: { rosterOnly: new Set([`grok-work:${privateBotId}`]) },
        roles: { reviewer: new Set([`grok-work:${reviewerBotId}`]) },
      });

      const result = await provider.poll(NOW);
      expect(result.health.ok).toBe(true);
      expect(result.bots.map((b) => b.id).sort()).toEqual([
        "grok-work:active-bot",
        `grok-work:${privateBotId}`,
        `grok-work:${reviewerBotId}`,
      ]);
      expect(result.bots.find((b) => b.id === "grok-work:active-bot")).toMatchObject({
        state: "collaborating",
        activity: "review-desk",
      });
      expect(result.bots.find((b) => b.id === `grok-work:${privateBotId}`)).toMatchObject({
        state: "idle",
        rosterOnly: true,
        peers: [],
        activity: null,
      });
      expect(findLeakedText(result, FORBIDDEN_KEYS, secretSentinel)).toEqual([]);
    } finally {
      await chmod(privateKblob, 0o600);
    }
  });
});
