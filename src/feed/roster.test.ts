import { chmod } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTempDirTracker,
  findLeakedText,
  writeSlice,
} from "../../test/support/feedFixtures.ts";
import { createFeedSliceCache } from "./persistence.ts";
import { readRoster } from "./roster.ts";

const ALLOWED_BOT_KEYS = [
  "avatarColor",
  "avatarPhotoKey",
  "avatarShape",
  "avatarVersion",
  "awaitingUserResponse",
  "createdAt",
  "id",
  "lastActivityAt",
  "name",
] as const;

const FORBIDDEN_KEYS = new Set([
  "avatarPhoto",
  "lastEntry",
  "sessionPreview",
  "description",
  "text",
  "content",
  "body",
  "prompt",
  "response",
  "isRemovedFromSidebar",
  "isGroup",
]);

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-roster-");
afterEach(cleanup);

describe("readRoster", () => {
  it("picks the *.roster.last-roster slice with the newest mtime across accounts", async () => {
    const dir = await makeTempDir();

    await writeSlice(
      dir,
      "sand.client.slice.account.acct-old.roster.last-roster",
      {
        schemaVersion: 4,
        value: {
          rows: [{ id: "old-bot", name: "Old", createdAt: 1000, lastActivityAt: 2000 }],
        },
      },
      1_700_000_000,
    );

    await writeSlice(
      dir,
      "sand.client.slice.account.acct-new.roster.last-roster",
      {
        schemaVersion: 4,
        value: {
          rows: [{ id: "new-bot", name: "New", createdAt: 3000, lastActivityAt: 4000 }],
        },
      },
      1_700_000_500,
    );

    // Even newer non-roster slice must be ignored.
    await writeSlice(
      dir,
      "sand.client.slice.account.acct-new.replica.new-bot",
      { schemaVersion: 99, value: { text: "x" } },
      1_700_000_999,
    );

    const bots = await readRoster(dir);
    expect(bots.map((b) => b.id)).toEqual(["new-bot"]);
  });

  it("extracts only the allowed fields, reads avatarPhoto.key, drops removed/group rows, and strips all message text", async () => {
    const dir = await makeTempDir();
    const secretSentinel = "x-synthetic-never-leak";

    await writeSlice(dir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [
          {
            id: "bot-001",
            name: "Alpha",
            avatarColor: "#336699",
            avatarShape: "circle",
            avatarVersion: 2,
            avatarPhoto: { kind: "uploaded", key: "photos/alpha.png" },
            createdAt: 1_700_000_000_000,
            lastActivityAt: 1_700_000_100_000,
            awaitingUserResponse: true,
            isRemovedFromSidebar: false,
            isGroup: false,
            lastEntry: {
              id: "entry-1",
              text: secretSentinel,
              sessionPreview: secretSentinel,
              content: secretSentinel,
              body: secretSentinel,
              nested: { text: secretSentinel },
            },
            description: secretSentinel,
            text: secretSentinel,
            content: secretSentinel,
          },
          {
            id: "bot-002",
            name: "Beta",
            avatarColor: null,
            avatarShape: undefined,
            avatarVersion: null,
            avatarPhoto: null,
            createdAt: 1_700_000_000_123,
            lastActivityAt: null,
            awaitingUserResponse: { prompt: secretSentinel, text: secretSentinel },
            lastEntry: { text: secretSentinel },
          },
          {
            id: "bot-003",
            name: "Gamma",
            avatarPhoto: { kind: "none", key: null },
            createdAt: null,
          },
          {
            id: "bot-removed",
            name: "Removed",
            isRemovedFromSidebar: true,
            lastEntry: { text: secretSentinel },
          },
          {
            id: "bot-group",
            name: "Team Chat",
            isGroup: true,
            lastEntry: { text: secretSentinel },
          },
        ],
      },
    });

    const bots = await readRoster(dir);
    expect(bots).toEqual([
      {
        id: "bot-001",
        name: "Alpha",
        avatarColor: "#336699",
        avatarShape: "circle",
        avatarVersion: 2,
        avatarPhotoKey: "photos/alpha.png",
        createdAt: 1_700_000_000_000,
        lastActivityAt: 1_700_000_100_000,
        awaitingUserResponse: true,
      },
      {
        id: "bot-002",
        name: "Beta",
        avatarColor: null,
        avatarShape: null,
        avatarVersion: null,
        avatarPhotoKey: null,
        createdAt: 1_700_000_000_123,
        lastActivityAt: null,
        awaitingUserResponse: true,
      },
      {
        id: "bot-003",
        name: "Gamma",
        avatarColor: null,
        avatarShape: null,
        avatarVersion: null,
        avatarPhotoKey: null,
        createdAt: null,
        lastActivityAt: null,
        awaitingUserResponse: false,
      },
    ]);

    for (const bot of bots) {
      expect(Object.keys(bot).sort()).toEqual([...ALLOWED_BOT_KEYS]);
      expect(typeof bot.awaitingUserResponse).toBe("boolean");
    }

    expect(findLeakedText(bots, FORBIDDEN_KEYS, secretSentinel)).toEqual([]);
  });

  it("ignores legacy flat avatarPhotoKey and throws when avatarPhoto is not an object or null", async () => {
    const dir = await makeTempDir();
    await writeSlice(dir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-1", name: "Alpha", avatarPhotoKey: "flat-ignored" }],
      },
    });
    const bots = await readRoster(dir);
    expect(bots[0]?.avatarPhotoKey).toBeNull();

    await writeSlice(dir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-1", name: "Alpha", avatarPhoto: "not-an-object" }],
      },
    });
    await expect(readRoster(dir)).rejects.toThrow(/avatarPhoto/i);
  });

  it.each([3, 5, "4", null, undefined])(
    "throws a clear error when schemaVersion is %s instead of 4",
    async (badVersion) => {
      const dir = await makeTempDir();
      await writeSlice(dir, "sand.client.slice.account.acct-1.roster.last-roster", {
        schemaVersion: badVersion,
        value: { rows: [] },
      });

      await expect(readRoster(dir)).rejects.toThrow(/schemaVersion.*4/i);
    },
  );

  it("throws a clear error when no roster slice exists in the directory", async () => {
    const dir = await makeTempDir();
    await writeSlice(dir, "sand.client.slice.account.acct-1.other.slice", {
      schemaVersion: 4,
      value: { rows: [] },
    });

    await expect(readRoster(dir)).rejects.toThrow(/No roster slice/i);
  });

  it("throws a clear error on invalid JSON without leaking raw content", async () => {
    const dir = await makeTempDir();
    await writeSlice(
      dir,
      "sand.client.slice.account.acct-1.roster.last-roster",
      "{not-json x-secret-text",
    );

    const err = await readRoster(dir).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    if (!(err instanceof Error)) {
      throw new Error("Expected readRoster to reject with Error");
    }
    expect(err.message).toMatch(/parse roster slice.*JSON/i);
    expect(err.message).not.toContain("x-secret-text");
  });

  it("throws a clear error when value.rows is missing or not an array", async () => {
    const dir = await makeTempDir();
    await writeSlice(dir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: { rows: {} },
    });

    await expect(readRoster(dir)).rejects.toThrow(/value\.rows/i);
  });

  it.each([
    { field: "createdAt", value: "1700000000123" },
    { field: "lastActivityAt", value: "2026-11-27T12:00:00.000Z" },
    { field: "lastActivityAt", value: "not-a-date" },
  ])("throws a clear error when $field is a string timestamp ($value)", async ({ field, value }) => {
    const dir = await makeTempDir();
    await writeSlice(dir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-1", name: "Alpha", [field]: value }],
      },
    });

    await expect(readRoster(dir)).rejects.toThrow(new RegExp(field, "i"));
  });

  it("reuses cached roster metadata when filePath and mtimeNs are unchanged and rereads on update", async () => {
    const dir = await makeTempDir();
    const cache = createFeedSliceCache();
    const rosterKey = "sand.client.slice.account.acct-1.roster.last-roster";
    const filePath = await writeSlice(
      dir,
      rosterKey,
      {
        schemaVersion: 4,
        value: {
          rows: [{ id: "bot-1", name: "Alpha", createdAt: 1000, lastActivityAt: 2000 }],
        },
      },
      1_700_000_000,
    );

    const first = await readRoster(dir, cache);
    expect(first.map((b) => b.name)).toEqual(["Alpha"]);

    await chmod(filePath, 0o000);
    try {
      const cached = await readRoster(dir, cache);
      expect(cached).toEqual(first);
    } finally {
      await chmod(filePath, 0o600);
    }

    await writeSlice(
      dir,
      rosterKey,
      {
        schemaVersion: 4,
        value: {
          rows: [{ id: "bot-1", name: "AlphaUpdated", createdAt: 1000, lastActivityAt: 3000 }],
        },
      },
      1_700_000_005,
    );

    const refreshed = await readRoster(dir, cache);
    expect(refreshed.map((b) => b.name)).toEqual(["AlphaUpdated"]);
  });
});
