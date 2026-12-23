import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTempDirTracker,
  findLeakedText,
  writeKblobSlice,
  writeSlice,
} from "../../test/support/feedFixtures.ts";
import {
  deriveUsageVaultDisplayState,
  formatUsageVaultTooltip,
} from "../world/propDraw.ts";
import { createFeedSliceCache } from "./persistence.ts";
import { readWeeklyUsage } from "./usage.ts";

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-usage-");
afterEach(cleanup);

const FORBIDDEN_USAGE_KEYS = new Set([
  "plan",
  "planLabel",
  "planName",
  "planTier",
  "tier",
  "wouldRefuseSend",
  "readAtMs",
  "expiresAtMs",
  "accountId",
  "email",
  "message",
  "reason",
  "included",
]);

describe("readWeeklyUsage", () => {
  it("reads only percentUsed and nextResetMs and strips all other fields", async () => {
    const dir = await makeTempDir();
    const now = 1_760_000_000_000;
    const nextResetMs = now + 3 * 24 * 60 * 60 * 1000;
    const sentinel = "SECRET_USAGE_PLAN_SENTINEL_7731";

    await writeSlice(dir, "sand.client.slice.account.acct-001.weekly-usage.cache", {
      schemaVersion: 1,
      value: {
        readAtMs: now - 60_000,
        expiresAtMs: now + 300_000,
        planLabel: sentinel,
        reading: {
          readAtMs: now - 60_000,
          expiresAtMs: now + 300_000,
          usage: {
            percentUsed: 42,
            nextResetMs,
            wouldRefuseSend: true,
            plan: sentinel,
            planName: sentinel,
            tier: sentinel,
            onDemand: {
              usedCents: 350,
              limitCents: 10_000,
              planLabel: sentinel,
              wouldRefuseSend: false,
            },
          },
        },
      },
    });

    const result = await readWeeklyUsage(dir, now);
    expect(result).toEqual({
      percentUsed: 0.42,
      nextResetMs,
    });

    expect(findLeakedText(result, FORBIDDEN_USAGE_KEYS, sentinel)).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(sentinel);
    expect(JSON.stringify(result)).not.toContain("usedCents");
    expect(JSON.stringify(result)).not.toContain("limitCents");
    expect(JSON.stringify(result)).not.toContain("onDemand");
    expect(Object.keys(result ?? {}).sort()).toEqual(["nextResetMs", "percentUsed"]);
  });

  it("reads only the active account's weekly-usage.cache slice and supports bare keys when no account slices exist", async () => {
    const dir = await makeTempDir();
    const now = 1_760_000_000_000;

    // With no account-scoped slices present, bare weekly-usage.cache is read.
    await writeSlice(
      dir,
      "weekly-usage.cache",
      {
        schemaVersion: 1,
        value: {
          reading: {
            usage: {
              percentUsed: 25,
              nextResetMs: now + 100_000,
            },
          },
        },
      },
      1_700_000_400,
    );
    await expect(readWeeklyUsage(dir, now)).resolves.toEqual({
      percentUsed: 0.25,
      nextResetMs: now + 100_000,
    });

    // Once account-scoped slices exist, only the active account's usage slice is read,
    // even when another account or the bare key has a newer mtime.
    await writeSlice(
      dir,
      "sand.client.slice.account.acct-001.weekly-usage.cache",
      {
        schemaVersion: 1,
        value: {
          reading: {
            usage: {
              percentUsed: 91,
              nextResetMs: now + 50_000,
            },
          },
        },
      },
      1_700_000_300,
    );
    await writeSlice(
      dir,
      "sand.client.slice.account.acct-002.weekly-usage.cache",
      {
        schemaVersion: 1,
        value: {
          reading: {
            usage: {
              percentUsed: 78,
              nextResetMs: null,
              onDemand: null,
            },
          },
        },
      },
      1_700_000_200,
    );
    await writeSlice(
      dir,
      "sand.client.slice.account.acct-002.roster.last-roster",
      { schemaVersion: 4, value: { rows: [] } },
      1_700_000_500,
    );

    const result = await readWeeklyUsage(dir, now);
    expect(result).toEqual({
      percentUsed: 0.78,
      nextResetMs: null,
    });

    // If a newer active account has no weekly-usage.cache, never fall back to another account.
    await writeKblobSlice(
      dir,
      "sand.client.slice.account.acct-003.roster.last-roster",
      { schemaVersion: 4, value: { rows: [] } },
      1_700_000_900,
    );
    await expect(readWeeklyUsage(dir, now)).resolves.toBeNull();
  });

  it("reads .kblob weekly-usage.cache for the active account, ignores malformed .kblob files, and strips extra fields", async () => {
    const dir = await makeTempDir();
    const now = 1_760_000_000_000;
    const nextResetMs = now + 2 * 24 * 60 * 60 * 1000;
    const sentinel = "SECRET_KBLOB_USAGE_SENTINEL";

    await writeSlice(
      dir,
      "sand.client.slice.account.acct-old.weekly-usage.cache",
      {
        schemaVersion: 3,
        value: {
          expiresAtMs: now + 3_600_000,
          reading: { usage: { percentUsed: 15, nextResetMs } },
        },
      },
      1_700_000_100,
    );

    await writeKblobSlice(
      dir,
      "sand.client.slice.account.acct-active.weekly-usage.cache",
      {
        schemaVersion: 3,
        value: {
          readAtMs: now - 10_000,
          expiresAtMs: now + 3_600_000,
          planLabel: sentinel,
          reading: {
            usage: {
              percentUsed: 64,
              nextResetMs,
              plan: sentinel,
            },
          },
        },
      },
      1_700_000_500,
    );

    await writeFile(join(dir, "bad.kblob"), "not-a-header\n{}", "utf8");

    const reading = await readWeeklyUsage(dir, now);
    expect(reading).toEqual({
      percentUsed: 0.64,
      nextResetMs,
    });
    expect(findLeakedText(reading, FORBIDDEN_USAGE_KEYS, sentinel)).toEqual([]);
  });

  it("returns null without crashing when directory or slice is missing, unparsable, or unsupported schema", async () => {
    const now = 1_760_000_000_000;

    // Missing directory
    const missingDir = join(await makeTempDir(), "does-not-exist");
    await expect(readWeeklyUsage(missingDir, now)).resolves.toBeNull();

    // Missing slice
    const emptyDir = await makeTempDir();
    await expect(readWeeklyUsage(emptyDir, now)).resolves.toBeNull();

    // Unparsable JSON
    const badJsonDir = await makeTempDir();
    await writeSlice(badJsonDir, "weekly-usage.cache", "{not-valid-json");
    await expect(readWeeklyUsage(badJsonDir, now)).resolves.toBeNull();

    // Unsupported schemaVersion
    const wrongSchemaDir = await makeTempDir();
    await writeSlice(wrongSchemaDir, "weekly-usage.cache", {
      schemaVersion: 99,
      value: {
        reading: {
          usage: {
            percentUsed: 50,
            nextResetMs: now + 60_000,
          },
        },
      },
    });
    await expect(readWeeklyUsage(wrongSchemaDir, now)).resolves.toBeNull();

    // Missing or invalid percentUsed
    const badFieldsDir = await makeTempDir();
    await writeSlice(badFieldsDir, "weekly-usage.cache", {
      schemaVersion: 1,
      value: {
        reading: {
          usage: {
            percentUsed: -0.1,
            nextResetMs: now + 60_000,
          },
        },
      },
    });
    await expect(readWeeklyUsage(badFieldsDir, now)).resolves.toBeNull();

    // Malformed onDemand is ignored; percentUsed and nextResetMs still load.
    const ignoredOnDemandDir = await makeTempDir();
    await writeSlice(ignoredOnDemandDir, "weekly-usage.cache", {
      schemaVersion: 1,
      value: {
        reading: {
          usage: {
            percentUsed: 50,
            nextResetMs: now + 60_000,
            onDemand: { usedCents: "lots", limitCents: 100 },
          },
        },
      },
    });
    await expect(readWeeklyUsage(ignoredOnDemandDir, now)).resolves.toEqual({
      percentUsed: 0.5,
      nextResetMs: now + 60_000,
    });
  });

  it("treats stale caches as unknown when expiresAtMs is in the past or readAtMs exceeds maxAgeMs, even with FeedSliceCache", async () => {
    const dir = await makeTempDir();
    const cache = createFeedSliceCache();
    const baseNow = 1_760_000_000_000;

    await writeSlice(
      dir,
      "sand.client.slice.account.acct-1.weekly-usage.cache",
      {
        schemaVersion: 1,
        value: {
          readAtMs: baseNow - 10_000,
          expiresAtMs: baseNow + 60_000,
          reading: {
            usage: {
              percentUsed: 65,
              nextResetMs: baseNow + 86_400_000,
              onDemand: { usedCents: 0, limitCents: 5000 },
            },
          },
        },
      },
      1_700_000_500,
    );

    // Fresh before expiresAtMs
    const fresh = await readWeeklyUsage(dir, baseNow, cache);
    expect(fresh).toEqual({
      percentUsed: 0.65,
      nextResetMs: baseNow + 86_400_000,
    });

    // Stale once now reaches or passes expiresAtMs, even from the slice cache
    await expect(readWeeklyUsage(dir, baseNow + 60_000, cache)).resolves.toBeNull();
    await expect(readWeeklyUsage(dir, baseNow + 120_000, cache)).resolves.toBeNull();

    // Without expiresAtMs, stale when readAtMs is older than maxAgeMs
    const readOnlyDir = await makeTempDir();
    await writeSlice(readOnlyDir, "weekly-usage.cache", {
      schemaVersion: 1,
      value: {
        reading: {
          readAtMs: baseNow - 120_000,
          usage: {
            percentUsed: 30,
            nextResetMs: baseNow + 86_400_000,
          },
        },
      },
    });
    await expect(readWeeklyUsage(readOnlyDir, baseNow, undefined, 60_000)).resolves.toBeNull();
    await expect(readWeeklyUsage(readOnlyDir, baseNow, undefined, 300_000)).resolves.toEqual({
      percentUsed: 0.3,
      nextResetMs: baseNow + 86_400_000,
    });
  });

  it("accepts fresh schema 3 and schema 2 payloads with the same usage shape and strips extra fields", async () => {
    const now = 1_760_000_000_000;
    const nextResetMs = now + 4 * 24 * 60 * 60 * 1000;
    const sentinel = "SECRET_SCHEMA3_PLAN_SENTINEL_9042";

    for (const schemaVersion of [2, 3]) {
      const dir = await makeTempDir();
      await writeSlice(dir, "sand.client.slice.account.acct-003.weekly-usage.cache", {
        schemaVersion,
        value: {
          readAtMs: now - 30_000,
          expiresAtMs: now + 3_600_000,
          planLabel: sentinel,
          reading: {
            readAtMs: now - 30_000,
            expiresAtMs: now + 3_600_000,
            usage: {
              percentUsed: 37,
              nextResetMs,
              plan: sentinel,
              onDemand: { usedCents: 120, limitCents: 5_000 },
            },
          },
        },
      });

      const result = await readWeeklyUsage(dir, now);
      expect(result).toEqual({
        percentUsed: 0.37,
        nextResetMs,
      });
      expect(findLeakedText(result, FORBIDDEN_USAGE_KEYS, sentinel)).toEqual([]);
      expect(JSON.stringify(result)).not.toContain(sentinel);
      expect(Object.keys(result ?? {}).sort()).toEqual(["nextResetMs", "percentUsed"]);
    }
  });

  it("returns null for unreadable files, missing percentUsed, expired schema 3 caches, and unsupported schema versions", async () => {
    const now = 1_760_000_000_000;

    // Unreadable slice file
    const unreadableDir = await makeTempDir();
    const unreadablePath = await writeSlice(unreadableDir, "weekly-usage.cache", {
      schemaVersion: 3,
      value: {
        expiresAtMs: now + 60_000,
        reading: {
          usage: {
            percentUsed: 20,
            nextResetMs: now + 86_400_000,
          },
        },
      },
    });
    await chmod(unreadablePath, 0o000);
    try {
      await expect(readWeeklyUsage(unreadableDir, now)).resolves.toBeNull();
    } finally {
      await chmod(unreadablePath, 0o600);
    }

    // Missing percentUsed on schema 3
    const missingPercentDir = await makeTempDir();
    await writeSlice(missingPercentDir, "weekly-usage.cache", {
      schemaVersion: 3,
      value: {
        expiresAtMs: now + 60_000,
        reading: {
          usage: {
            nextResetMs: now + 86_400_000,
          },
        },
      },
    });
    await expect(readWeeklyUsage(missingPercentDir, now)).resolves.toBeNull();

    // Expired expiresAtMs on schema 3 (including with FeedSliceCache)
    const expiredDir = await makeTempDir();
    const cache = createFeedSliceCache();
    await writeSlice(expiredDir, "weekly-usage.cache", {
      schemaVersion: 3,
      value: {
        readAtMs: now - 120_000,
        expiresAtMs: now - 1_000,
        reading: {
          usage: {
            percentUsed: 55,
            nextResetMs: now + 86_400_000,
          },
        },
      },
    });
    await expect(readWeeklyUsage(expiredDir, now, cache)).resolves.toBeNull();

    // Unsupported schema versions (0, 4, string, null)
    for (const badVersion of [0, 4, "3", null]) {
      const badSchemaDir = await makeTempDir();
      await writeSlice(badSchemaDir, "weekly-usage.cache", {
        schemaVersion: badVersion,
        value: {
          expiresAtMs: now + 60_000,
          reading: {
            usage: {
              percentUsed: 40,
              nextResetMs: now + 86_400_000,
            },
          },
        },
      });
      await expect(readWeeklyUsage(badSchemaDir, now)).resolves.toBeNull();
    }
  });

  it("converts 0-100 cache percentUsed to a 0-1 fraction for vault display and tooltip", async () => {
    const now = 1_760_000_000_000;
    const nextResetMs = now + 3 * 24 * 60 * 60 * 1000;

    const dir33 = await makeTempDir();
    await writeSlice(dir33, "sand.client.slice.account.acct-33.weekly-usage.cache", {
      schemaVersion: 3,
      value: {
        readAtMs: now - 30_000,
        expiresAtMs: now + 3_600_000,
        reading: {
          usage: {
            percentUsed: 33.102265547432076,
            nextResetMs,
          },
        },
      },
    });

    const reading33 = await readWeeklyUsage(dir33, now);
    expect(reading33).not.toBeNull();
    expect(reading33?.percentUsed).toBeCloseTo(0.331, 3);
    expect(reading33?.nextResetMs).toBe(nextResetMs);

    const tooltip33 = formatUsageVaultTooltip(reading33, now);
    expect(tooltip33.percentLine).toBe("Weekly usage: 33%");
    expect(tooltip33.nearEmpty).toBe(false);
    expect(tooltip33.unknown).toBe(false);

    const display33 = deriveUsageVaultDisplayState(reading33, now);
    expect(display33).toMatchObject({
      kind: "known",
      visibleCoins: 67,
      nearEmpty: false,
    });

    const boundaries: readonly {
      readonly rawPercent: number;
      readonly expectedFraction: number;
      readonly expectedCoins: number;
      readonly expectedNearEmpty: boolean;
      readonly expectedTooltip: string;
    }[] = [
      {
        rawPercent: 0,
        expectedFraction: 0,
        expectedCoins: 100,
        expectedNearEmpty: false,
        expectedTooltip: "Weekly usage: 0%",
      },
      {
        rawPercent: 90,
        expectedFraction: 0.9,
        expectedCoins: 10,
        expectedNearEmpty: true,
        expectedTooltip: "Weekly usage: 90%",
      },
      {
        rawPercent: 100,
        expectedFraction: 1,
        expectedCoins: 0,
        expectedNearEmpty: true,
        expectedTooltip: "Weekly usage: 100%",
      },
      {
        rawPercent: 125,
        expectedFraction: 1.25,
        expectedCoins: 0,
        expectedNearEmpty: true,
        expectedTooltip: "Weekly usage: 100%",
      },
    ];

    for (const boundary of boundaries) {
      const dir = await makeTempDir();
      await writeSlice(dir, "weekly-usage.cache", {
        schemaVersion: 3,
        value: {
          readAtMs: now - 10_000,
          expiresAtMs: now + 3_600_000,
          reading: {
            usage: {
              percentUsed: boundary.rawPercent,
              nextResetMs,
            },
          },
        },
      });

      const reading = await readWeeklyUsage(dir, now);
      expect(reading).toEqual({
        percentUsed: boundary.expectedFraction,
        nextResetMs,
      });
      expect(deriveUsageVaultDisplayState(reading, now)).toMatchObject({
        kind: "known",
        visibleCoins: boundary.expectedCoins,
        nearEmpty: boundary.expectedNearEmpty,
      });
      expect(formatUsageVaultTooltip(reading, now).percentLine).toBe(boundary.expectedTooltip);
    }
  });
});
