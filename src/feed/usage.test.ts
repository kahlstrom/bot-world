import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createTempDirTracker,
  findLeakedText,
  writeSlice,
} from "../../test/support/feedFixtures.ts";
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
            percentUsed: 0.42,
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

  it("supports bare weekly-usage.cache keys, ignores onDemand, and picks the newest slice", async () => {
    const dir = await makeTempDir();
    const now = 1_760_000_000_000;

    await writeSlice(
      dir,
      "weekly-usage.cache",
      {
        schemaVersion: 1,
        value: {
          reading: {
            usage: {
              percentUsed: 0.25,
              nextResetMs: now + 100_000,
            },
          },
        },
      },
      1_700_000_100,
    );
    await writeSlice(
      dir,
      "sand.client.slice.account.acct-002.weekly-usage.cache",
      {
        schemaVersion: 1,
        value: {
          reading: {
            usage: {
              percentUsed: 0.78,
              nextResetMs: null,
              onDemand: null,
            },
          },
        },
      },
      1_700_000_200,
    );

    const result = await readWeeklyUsage(dir, now);
    expect(result).toEqual({
      percentUsed: 0.78,
      nextResetMs: null,
    });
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
            percentUsed: 0.5,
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
            percentUsed: 0.5,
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
              percentUsed: 0.65,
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
            percentUsed: 0.3,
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
});
