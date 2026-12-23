import { chmod, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTempDirTracker,
  encodeSliceName,
  findLeakedText,
  writeKblobSlice,
  writeSlice,
} from "../../test/support/feedFixtures.ts";
import { readActivity } from "./activity.ts";
import { createFeedSliceCache, encodeKblobName } from "./persistence.ts";

const ALLOWED_ENTRY_KEYS = [
  "event",
  "fromAgent",
  "kind",
  "role",
  "timestampMs",
  "toAgent",
  "widgetAnswered",
] as const;

const ALLOWED_AGENT_REF_KEYS = ["id", "name"] as const;
const ALLOWED_EVENT_KEYS = ["type"] as const;

const FORBIDDEN_KEYS = new Set([
  "text",
  "content",
  "richText",
  "body",
  "prompt",
  "response",
  "respondedValue",
  "answer",
  "message",
  "widget",
  "payload",
  "messages",
  "bio",
  "secret",
  "automationName",
  "automationId",
  "file_name",
  "file_path",
  "secondaryText",
]);

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-activity-");
afterEach(cleanup);

const EMPTY_PRIVACY = { rosterOnly: new Set<string>() };

function expectSafeActivityShape(
  activity: Awaited<ReturnType<typeof readActivity>>,
  botId: string,
  sentinel: string,
): void {
  for (const entry of activity[botId] ?? []) {
    expect(Object.keys(entry).sort()).toEqual([...ALLOWED_ENTRY_KEYS]);
    if (entry.fromAgent !== null) {
      expect(Object.keys(entry.fromAgent).sort()).toEqual([...ALLOWED_AGENT_REF_KEYS]);
    }
    if (entry.toAgent !== null) {
      expect(Object.keys(entry.toAgent).sort()).toEqual([...ALLOWED_AGENT_REF_KEYS]);
    }
    if (entry.event !== null) {
      expect(Object.keys(entry.event).sort()).toEqual([...ALLOWED_EVENT_KEYS]);
    }
  }
  expect(findLeakedText(activity, FORBIDDEN_KEYS, sentinel)).toEqual([]);
  expect(JSON.stringify(activity)).not.toContain(sentinel);
}

describe("readActivity", () => {
  it("reads requested transcript replica slices, extracts only allowed fields, and strips all message text", async () => {
    const dir = await makeTempDir();
    const secretSentinel = "x-synthetic-transcript-secret";

    await writeSlice(
      dir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-001",
      {
        schemaVersion: 1,
        value: {
          entries: [
            {
              id: "e1",
              kind: "message",
              role: "user",
              timestampMs: 1_700_000_001_000,
              text: secretSentinel,
              content: secretSentinel,
              richText: secretSentinel,
              message: { text: secretSentinel, richText: secretSentinel },
              body: secretSentinel,
              payload: { prompt: secretSentinel },
            },
            {
              id: "e2",
              kind: "message",
              role: "user",
              timestampMs: 1_700_000_002_000,
              fromAgent: { id: "bot-002", name: "Beta", bio: secretSentinel },
              toAgent: { id: "bot-001", name: "Alpha", text: secretSentinel },
              content: [{ text: secretSentinel }],
            },
            {
              id: "e3",
              kind: "send-message",
              role: "assistant",
              timestampMs: 1_700_000_003_000,
              message: {
                type: "widget",
                prompt: secretSentinel,
              },
              respondedValue: null,
              widgetDismissed: false,
              widgetSkipped: false,
              text: secretSentinel,
            },
            {
              id: "e4",
              kind: "send-message",
              role: "assistant",
              timestampMs: 1_700_000_004_000,
              message: {
                type: "widget",
                prompt: secretSentinel,
              },
              respondedValue: { choice: secretSentinel },
              text: secretSentinel,
            },
            {
              id: "e5",
              kind: "send-message",
              role: "assistant",
              timestampMs: 1_700_000_005_000,
              message: {
                type: "widget",
                prompt: secretSentinel,
              },
              widgetDismissed: true,
              text: secretSentinel,
            },
          ],
        },
      },
    );

    // Unrequested bot slice must not be returned.
    await writeSlice(
      dir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-other",
      {
        schemaVersion: 99,
        value: { entries: [{ kind: "message", text: secretSentinel }] },
      },
    );

    const activity = await readActivity(dir, ["bot-001", "bot-missing"], undefined, EMPTY_PRIVACY);

    expect(Object.keys(activity)).toEqual(["bot-001"]);
    expect(activity["bot-001"]).toEqual([
      {
        kind: "message",
        role: "user",
        timestampMs: 1_700_000_001_000,
        fromAgent: null,
        toAgent: null,
        widgetAnswered: null,
        event: null,
      },
      {
        kind: "message",
        role: "user",
        timestampMs: 1_700_000_002_000,
        fromAgent: { id: "bot-002", name: "Beta" },
        toAgent: { id: "bot-001", name: "Alpha" },
        widgetAnswered: null,
        event: null,
      },
      {
        kind: "send-message",
        role: "assistant",
        timestampMs: 1_700_000_003_000,
        fromAgent: null,
        toAgent: null,
        widgetAnswered: false,
        event: null,
      },
      {
        kind: "send-message",
        role: "assistant",
        timestampMs: 1_700_000_004_000,
        fromAgent: null,
        toAgent: null,
        widgetAnswered: true,
        event: null,
      },
      {
        kind: "send-message",
        role: "assistant",
        timestampMs: 1_700_000_005_000,
        fromAgent: null,
        toAgent: null,
        widgetAnswered: true,
        event: null,
      },
    ]);

    expectSafeActivityShape(activity, "bot-001", secretSentinel);
  });

  it("skips roster-only bots without opening or stating their replica files even when their ids are passed", async () => {
    const dir = await makeTempDir();
    const privateBotId = "bot-private-alpha";
    const loopBotId = "bot-private-beta";
    const privacy = { rosterOnly: new Set([privateBotId, loopBotId]) };

    const privateFile = await writeSlice(
      dir,
      `sand.client.slice.account.acct-1.transcript.replicas.${privateBotId}`,
      "{not-json-x-private-roster-only",
    );
    const loopFileName = encodeSliceName(
      `sand.client.slice.account.acct-1.transcript.replicas.${loopBotId}`,
    );
    const loopFilePath = join(dir, loopFileName);
    await symlink(loopFileName, loopFilePath);

    await writeSlice(
      dir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-001",
      {
        schemaVersion: 1,
        value: {
          entries: [{ kind: "message", role: "user", timestampMs: 1_700_000_000_000 }],
        },
      },
    );

    await chmod(privateFile, 0o000);
    try {
      // Prove the files genuinely fail if anything opens or stats them.
      await expect(readFile(privateFile, "utf8")).rejects.toThrow();
      await expect(stat(loopFilePath)).rejects.toMatchObject({ code: "ELOOP" });

      // With an empty rosterOnly set, reading the loop bot fails on stat().
      await expect(
        readActivity(dir, [loopBotId], undefined, EMPTY_PRIVACY),
      ).rejects.toMatchObject({ code: "ELOOP" });

      // With the privacy policy, neither file is opened or stat'ed.
      const activity = await readActivity(
        dir,
        [privateBotId, loopBotId, "bot-001"],
        undefined,
        privacy,
      );
      expect(Object.keys(activity)).toEqual(["bot-001"]);
      expect(activity[privateBotId]).toBeUndefined();
      expect(activity[loopBotId]).toBeUndefined();

      const rosterOnlyOnly = await readActivity(dir, [privateBotId, loopBotId], undefined, privacy);
      expect(rosterOnlyOnly).toEqual({});
    } finally {
      await chmod(privateFile, 0o600);
    }
  });

  it("evaluates send-message widget entries via respondedValue, widgetDismissed, and widgetSkipped", async () => {
    const dir = await makeTempDir();
    const secretSentinel = "x-widget-response-secret";

    await writeSlice(
      dir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-001",
      {
        schemaVersion: 1,
        value: {
          entries: [
            {
              kind: "send-message",
              timestampMs: 1000,
              message: { type: "text", text: secretSentinel },
              respondedValue: secretSentinel,
            },
            {
              kind: "send-message",
              timestampMs: 2000,
              message: { type: "widget", text: secretSentinel },
              answered: true,
              isAnswered: true,
              answeredAt: 2001,
              response: secretSentinel,
              answer: secretSentinel,
              status: "answered",
            },
            {
              kind: "send-message",
              timestampMs: 3000,
              message: { type: "widget", text: secretSentinel },
              respondedValue: "",
            },
            {
              kind: "send-message",
              timestampMs: 4000,
              message: { type: "widget", text: secretSentinel },
              widgetDismissed: true,
            },
            {
              kind: "send-message",
              timestampMs: 5000,
              message: { type: "widget", text: secretSentinel },
              widgetSkipped: true,
            },
          ],
        },
      },
    );

    const activity = await readActivity(dir, ["bot-001"], undefined, EMPTY_PRIVACY);
    expect(activity["bot-001"]?.map((e) => e.widgetAnswered)).toEqual([
      null,
      false,
      true,
      true,
      true,
    ]);
    expect(findLeakedText(activity, FORBIDDEN_KEYS, secretSentinel)).toEqual([]);
  });

  it("restricts replica reads to the active account even when another account has a newer replica for the same bot id", async () => {
    const dir = await makeTempDir();
    await writeSlice(
      dir,
      "sand.client.slice.account.acct-old.transcript.replicas.bot-001",
      {
        schemaVersion: 1,
        value: { entries: [{ kind: "old", role: "user", timestampMs: 1000 }] },
      },
      1_700_000_600,
    );
    await writeSlice(
      dir,
      "sand.client.slice.account.acct-old.transcript.replicas.bot-old-only",
      {
        schemaVersion: 1,
        value: { entries: [{ kind: "old-only", role: "user", timestampMs: 1500 }] },
      },
      1_700_000_650,
    );
    await writeSlice(
      dir,
      "sand.client.slice.account.acct-new.transcript.replicas.bot-001",
      {
        schemaVersion: 1,
        value: { entries: [{ kind: "new", role: "assistant", timestampMs: 2000 }] },
      },
      1_700_000_500,
    );
    await writeSlice(
      dir,
      "sand.client.slice.account.acct-new.roster.last-roster",
      {
        schemaVersion: 4,
        value: { rows: [{ id: "bot-001", name: "Alpha" }] },
      },
      1_700_000_900,
    );

    const activity = await readActivity(
      dir,
      ["bot-001", "bot-old-only"],
      undefined,
      EMPTY_PRIVACY,
    );
    expect(Object.keys(activity)).toEqual(["bot-001"]);
    expect(activity["bot-001"]?.map((e) => e.kind)).toEqual(["new"]);
    expect(activity["bot-old-only"]).toBeUndefined();
  });

  it("reads .kblob replica slices for the active account, ignores malformed .kblob files, and skips roster-only .kblob replicas", async () => {
    const dir = await makeTempDir();
    const secretSentinel = "x-synthetic-kblob-activity-secret";
    const privateBotId = "bot-private-notebook";
    const privacy = { rosterOnly: new Set([privateBotId]) };

    // Stale other account's .blob replica must be ignored.
    await writeSlice(
      dir,
      "sand.client.slice.account.acct-old.transcript.replicas.bot-001",
      {
        schemaVersion: 1,
        value: { entries: [{ kind: "stale-other", role: "user", timestampMs: 1000 }] },
      },
      1_700_000_100,
    );

    // Active account's older .blob replica and newer .kblob replica for the same bot.
    await writeSlice(
      dir,
      "sand.client.slice.account.acct-active.transcript.replicas.bot-001",
      {
        schemaVersion: 1,
        value: { entries: [{ kind: "older-blob", role: "user", timestampMs: 2000 }] },
      },
      1_700_000_200,
    );
    await writeKblobSlice(
      dir,
      "sand.client.slice.account.acct-active.transcript.replicas.bot-001",
      {
        schemaVersion: 1,
        value: {
          entries: [
            {
              kind: "message",
              role: "assistant",
              timestampMs: 3000,
              text: secretSentinel,
            },
          ],
        },
      },
      1_700_000_500,
    );

    // Roster-only bot's .kblob replica (unreadable + broken-header secret payload + symlink loop).
    const privateKblobPath = await writeKblobSlice(
      dir,
      `sand.client.slice.account.acct-active.transcript.replicas.${privateBotId}`,
      `{not-json ${secretSentinel}`,
      1_700_000_900,
    );
    const privateLoopId = "bot-private-loop";
    const loopKblobName = encodeKblobName(
      `sand.client.slice.account.acct-active.transcript.replicas.${privateLoopId}`,
    );
    await symlink(loopKblobName, join(dir, loopKblobName));
    await writeFile(join(dir, "malformed.kblob"), "not-json-header\n{}", "utf8");

    await chmod(privateKblobPath, 0o000);
    try {
      const activity = await readActivity(
        dir,
        ["bot-001", privateBotId, privateLoopId],
        undefined,
        { rosterOnly: new Set([privateBotId, privateLoopId]) },
      );
      expect(Object.keys(activity)).toEqual(["bot-001"]);
      expect(activity["bot-001"]).toEqual([
        {
          kind: "message",
          role: "assistant",
          timestampMs: 3000,
          fromAgent: null,
          toAgent: null,
          widgetAnswered: null,
          event: null,
        },
      ]);
      expect(activity[privateBotId]).toBeUndefined();
      expect(activity[privateLoopId]).toBeUndefined();
      expectSafeActivityShape(activity, "bot-001", secretSentinel);
    } finally {
      await chmod(privateKblobPath, 0o600);
    }

    // Without privateLoopId in rosterOnly, the unreadable symlink loop kblob rejects with ELOOP.
    await expect(
      readActivity(dir, ["bot-001", privateBotId], undefined, privacy),
    ).rejects.toMatchObject({ code: "ELOOP" });

    // Even when readable, roster-only .kblob replica is never included or leaked.
    const activityReadable = await readActivity(
      dir,
      ["bot-001", privateBotId],
      undefined,
      { rosterOnly: new Set([privateBotId, privateLoopId]) },
    );
    expect(Object.keys(activityReadable)).toEqual(["bot-001"]);
    expect(activityReadable[privateBotId]).toBeUndefined();
    expectSafeActivityShape(activityReadable, "bot-001", secretSentinel);
  });

  it.each([0, 2, 4, "1", null, undefined])(
    "throws a clear error when schemaVersion is %s instead of 1",
    async (badVersion) => {
      const dir = await makeTempDir();
      await writeSlice(
        dir,
        "sand.client.slice.account.acct-1.transcript.replicas.bot-001",
        {
          schemaVersion: badVersion,
          value: { entries: [] },
        },
      );

      await expect(readActivity(dir, ["bot-001"], undefined, EMPTY_PRIVACY)).rejects.toThrow(
        /schemaVersion.*1/i,
      );
    },
  );

  it("throws a clear error on invalid JSON without leaking raw content", async () => {
    const dir = await makeTempDir();
    await writeSlice(
      dir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-001",
      "{bad-json x-secret-leak",
    );

    const err = await readActivity(dir, ["bot-001"], undefined, EMPTY_PRIVACY).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    if (!(err instanceof Error)) {
      throw new Error("Expected readActivity to reject with Error");
    }
    expect(err.message).toMatch(/parse activity slice.*JSON/i);
    expect(err.message).not.toContain("x-secret-leak");
  });

  it("throws a clear error when value.entries is missing or an entry is malformed", async () => {
    const dir = await makeTempDir();
    await writeSlice(
      dir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-001",
      {
        schemaVersion: 1,
        value: { entries: {} },
      },
    );
    await expect(readActivity(dir, ["bot-001"], undefined, EMPTY_PRIVACY)).rejects.toThrow(
      /value\.entries/i,
    );

    await writeSlice(
      dir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-001",
      {
        schemaVersion: 1,
        value: { entries: [{ kind: "message", fromAgent: "not-an-object" }] },
      },
    );
    await expect(readActivity(dir, ["bot-001"], undefined, EMPTY_PRIVACY)).rejects.toThrow(
      /fromAgent/i,
    );
  });

  it("ignores guessed non-cache shapes (raw widgetAnswered, widget kind substrings, timestamp/createdAt) and rejects string timestampMs", async () => {
    const dir = await makeTempDir();
    const replicaKey = "sand.client.slice.account.acct-1.transcript.replicas.bot-001";

    await writeSlice(dir, replicaKey, {
      schemaVersion: 1,
      value: {
        entries: [
          {
            kind: "message",
            role: "assistant",
            timestamp: 1_700_000_001_000,
            createdAt: 1_700_000_002_000,
            widgetAnswered: false,
          },
          {
            kind: "custom_widget_prompt",
            role: "assistant",
            timestampMs: 1_700_000_003_000,
          },
        ],
      },
    });

    const activity = await readActivity(dir, ["bot-001"], undefined, EMPTY_PRIVACY);
    expect(activity["bot-001"]).toEqual([
      {
        kind: "message",
        role: "assistant",
        timestampMs: null,
        fromAgent: null,
        toAgent: null,
        widgetAnswered: null,
        event: null,
      },
      {
        kind: "custom_widget_prompt",
        role: "assistant",
        timestampMs: 1_700_000_003_000,
        fromAgent: null,
        toAgent: null,
        widgetAnswered: null,
        event: null,
      },
    ]);

    await writeSlice(dir, replicaKey, {
      schemaVersion: 1,
      value: {
        entries: [{ kind: "message", role: "user", timestampMs: "1700000003000" }],
      },
    });
    await expect(readActivity(dir, ["bot-001"], undefined, EMPTY_PRIVACY)).rejects.toThrow(
      /timestampMs/i,
    );
  });

  it("reuses cached replica metadata when filePath and mtimeNs are unchanged and rereads on update", async () => {
    const dir = await makeTempDir();
    const cache = createFeedSliceCache();
    const replicaKey = "sand.client.slice.account.acct-1.transcript.replicas.bot-001";
    const filePath = await writeSlice(
      dir,
      replicaKey,
      {
        schemaVersion: 1,
        value: {
          entries: [{ kind: "message", role: "user", timestampMs: 1_700_000_001_000 }],
        },
      },
      1_700_000_000,
    );

    const first = await readActivity(dir, ["bot-001"], cache, EMPTY_PRIVACY);
    expect(first["bot-001"]?.[0]?.role).toBe("user");

    await chmod(filePath, 0o000);
    try {
      const cached = await readActivity(dir, ["bot-001"], cache, EMPTY_PRIVACY);
      expect(cached).toEqual(first);
    } finally {
      await chmod(filePath, 0o600);
    }

    await writeSlice(
      dir,
      replicaKey,
      {
        schemaVersion: 1,
        value: {
          entries: [{ kind: "message", role: "assistant", timestampMs: 1_700_000_005_000 }],
        },
      },
      1_700_000_005,
    );

    const refreshed = await readActivity(dir, ["bot-001"], cache, EMPTY_PRIVACY);
    expect(refreshed["bot-001"]?.[0]?.role).toBe("assistant");
  });

  it("parses event type and bare user-attachment metadata while stripping unused agent kind, event action, and sensitive strings", async () => {
    const dir = await makeTempDir();
    const sentinel = "x-feed-sentinel-never-leak";
    const replicaKey = "sand.client.slice.account.acct-1.transcript.replicas.bot-001";

    await writeSlice(dir, replicaKey, {
      schemaVersion: 1,
      value: {
        entries: [
          {
            kind: "message",
            role: "user",
            timestampMs: 1_700_000_100_000,
            fromAgent: {
              id: "ext-cloud-1",
              name: "CloudHelper",
              kind: sentinel,
              secondaryText: sentinel,
            },
            toAgent: {
              id: "bot-001",
              name: "Alpha",
              kind: "agent",
              content: sentinel,
            },
            content: sentinel,
            richText: sentinel,
            secondaryText: sentinel,
            event: {
              type: "automation-changed",
              action: sentinel,
              automationName: sentinel,
            },
          },
          {
            kind: "event",
            timestampMs: 1_700_000_200_000,
            event: {
              type: "automation-changed",
              action: sentinel,
              automationName: sentinel,
              automationId: sentinel,
              secondaryText: sentinel,
              content: sentinel,
              richText: sentinel,
            },
            secondaryText: sentinel,
            content: sentinel,
            richText: sentinel,
          },
          {
            kind: "event",
            timestampMs: 1_700_000_250_000,
            event: null,
            secondaryText: sentinel,
          },
          {
            kind: "user-attachment",
            role: "user",
            timestampMs: 1_700_000_300_000,
            fromAgent: { id: "ext-1", name: sentinel, kind: "cloud-agent" },
            toAgent: { id: "bot-001", name: sentinel, kind: "agent" },
            file_name: sentinel,
            file_path: `/private/tmp/${sentinel}.pdf`,
            content: sentinel,
            richText: sentinel,
            secondaryText: sentinel,
            automationName: sentinel,
            automationId: sentinel,
          },
        ],
      },
    });

    const activity = await readActivity(dir, ["bot-001"], undefined, EMPTY_PRIVACY);
    expect(activity["bot-001"]).toEqual([
      {
        kind: "message",
        role: "user",
        timestampMs: 1_700_000_100_000,
        fromAgent: { id: "ext-cloud-1", name: "CloudHelper" },
        toAgent: { id: "bot-001", name: "Alpha" },
        widgetAnswered: null,
        event: null,
      },
      {
        kind: "event",
        role: null,
        timestampMs: 1_700_000_200_000,
        fromAgent: null,
        toAgent: null,
        widgetAnswered: null,
        event: { type: "automation-changed" },
      },
      {
        kind: "event",
        role: null,
        timestampMs: 1_700_000_250_000,
        fromAgent: null,
        toAgent: null,
        widgetAnswered: null,
        event: null,
      },
      {
        kind: "user-attachment",
        role: null,
        timestampMs: 1_700_000_300_000,
        fromAgent: null,
        toAgent: null,
        widgetAnswered: null,
        event: null,
      },
    ]);

    expectSafeActivityShape(activity, "bot-001", sentinel);
  });

  it("rejects malformed event payloads with clear errors and ignores unread agent kind or event action values", async () => {
    const dir = await makeTempDir();
    const replicaKey = "sand.client.slice.account.acct-1.transcript.replicas.bot-001";

    await writeSlice(dir, replicaKey, {
      schemaVersion: 1,
      value: {
        entries: [
          { kind: "message", fromAgent: { id: "ext-1", kind: 42 } },
          { kind: "event", event: { type: "automation-changed", action: true } },
        ],
      },
    });
    const ignored = await readActivity(dir, ["bot-001"], undefined, EMPTY_PRIVACY);
    expect(ignored["bot-001"]).toEqual([
      {
        kind: "message",
        role: null,
        timestampMs: null,
        fromAgent: { id: "ext-1", name: null },
        toAgent: null,
        widgetAnswered: null,
        event: null,
      },
      {
        kind: "event",
        role: null,
        timestampMs: null,
        fromAgent: null,
        toAgent: null,
        widgetAnswered: null,
        event: { type: "automation-changed" },
      },
    ]);

    await writeSlice(dir, replicaKey, {
      schemaVersion: 1,
      value: {
        entries: [{ kind: "event", event: "not-an-object" }],
      },
    });
    await expect(readActivity(dir, ["bot-001"], undefined, EMPTY_PRIVACY)).rejects.toThrow(
      /\.event/i,
    );

    await writeSlice(dir, replicaKey, {
      schemaVersion: 1,
      value: {
        entries: [{ kind: "event", event: { type: 123 } }],
      },
    });
    await expect(readActivity(dir, ["bot-001"], undefined, EMPTY_PRIVACY)).rejects.toThrow(
      /\.event\.type/i,
    );
  });
});
