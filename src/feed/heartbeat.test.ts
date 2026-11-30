import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_HEARTBEAT_MAX_AGE_MS,
  DEFAULT_SESSIONS_DIR,
  readAppHeartbeat,
  sessionsDirForDataDir,
} from "./heartbeat.ts";
import { defaultGrokBotDataDir } from "./persistence.ts";
import { createTempDirTracker, findLeakedText } from "../../test/support/feedFixtures.ts";

const FORBIDDEN_KEYS = new Set(["text", "content", "body", "prompt", "secret", "pid", "path"]);
const { makeTempDir, cleanup } = createTempDirTracker("bot-world-heartbeat-");

afterEach(async () => {
  await cleanup();
});

describe("sessionsDirForDataDir and DEFAULT_SESSIONS_DIR", () => {
  it("derives dune-reliability/sessions from a Grok Bot data directory", () => {
    expect(sessionsDirForDataDir("/custom/grok-bot")).toBe(
      join("/custom/grok-bot", "dune-reliability", "sessions"),
    );
    expect(DEFAULT_SESSIONS_DIR).toBe(sessionsDirForDataDir(defaultGrokBotDataDir()));
  });
});

describe("readAppHeartbeat", () => {
  it("reports stale with a reason when the sessions directory does not exist", async () => {
    const baseDir = await makeTempDir();
    const missingDir = join(baseDir, "does-not-exist");

    const status = await readAppHeartbeat(missingDir, 1_700_000_000_000);
    expect(status).toEqual({
      fresh: false,
      heartbeatAtMs: null,
      ageMs: null,
      reason: "No active Grok Bot session",
    });
  });

  it("reports stale with a reason when no *.running.json session files exist", async () => {
    const dir = await makeTempDir();
    await writeFile(
      join(dir, "session-old.stopped.json"),
      JSON.stringify({ heartbeatAtMs: 1_700_000_000_000 }),
      "utf8",
    );
    await writeFile(join(dir, ".running.json"), JSON.stringify({ heartbeatAtMs: 1_700_000_000_000 }), "utf8");

    const status = await readAppHeartbeat(dir, 1_700_000_000_000);
    expect(status.fresh).toBe(false);
    expect(status.heartbeatAtMs).toBeNull();
    expect(status.reason).toMatch(/No active Grok Bot session/i);
  });

  it("reports fresh when heartbeatAtMs is within 60 s (inclusive) and returns no extra fields", async () => {
    const dir = await makeTempDir();
    const now = 1_700_000_100_000;
    const secretSentinel = "x-heartbeat-secret-never-leak";

    await writeFile(
      join(dir, "sess-1.running.json"),
      JSON.stringify({
        heartbeatAtMs: now - DEFAULT_HEARTBEAT_MAX_AGE_MS,
        secret: secretSentinel,
        text: secretSentinel,
      }),
      "utf8",
    );

    const status = await readAppHeartbeat(dir, now);
    expect(status).toEqual({
      fresh: true,
      heartbeatAtMs: now - DEFAULT_HEARTBEAT_MAX_AGE_MS,
      ageMs: DEFAULT_HEARTBEAT_MAX_AGE_MS,
      reason: null,
    });
    expect(findLeakedText(status, FORBIDDEN_KEYS, secretSentinel)).toEqual([]);
  });

  it("reports stale with a reason when heartbeatAtMs is older than 60 s", async () => {
    const dir = await makeTempDir();
    const now = 1_700_000_200_000;

    await writeFile(
      join(dir, "sess-1.running.json"),
      JSON.stringify({ heartbeatAtMs: now - 60_001 }),
      "utf8",
    );

    const justOver = await readAppHeartbeat(dir, now);
    expect(justOver.fresh).toBe(false);
    expect(justOver.heartbeatAtMs).toBe(now - 60_001);
    expect(justOver.ageMs).toBe(60_001);
    expect(justOver.reason).toMatch(/heartbeat stale/i);

    await writeFile(
      join(dir, "sess-1.running.json"),
      JSON.stringify({ heartbeatAtMs: now - 125_000 }),
      "utf8",
    );

    const older = await readAppHeartbeat(dir, now);
    expect(older.fresh).toBe(false);
    expect(older.reason).toBe("Grok Bot heartbeat stale (125s old)");
  });

  it("picks the newest heartbeatAtMs across multiple *.running.json files", async () => {
    const dir = await makeTempDir();
    const now = 1_700_000_300_000;

    await writeFile(
      join(dir, "sess-crashed.running.json"),
      JSON.stringify({ heartbeatAtMs: now - 600_000 }),
      "utf8",
    );
    await writeFile(
      join(dir, "sess-live.running.json"),
      JSON.stringify({ heartbeatAtMs: now - 5_000 }),
      "utf8",
    );

    const status = await readAppHeartbeat(dir, now);
    expect(status).toEqual({
      fresh: true,
      heartbeatAtMs: now - 5_000,
      ageMs: 5_000,
      reason: null,
    });
  });

  it("fails loudly without leaking raw text on malformed JSON or missing heartbeatAtMs", async () => {
    const dir = await makeTempDir();
    const secret = "x-corrupt-session-secret";
    await writeFile(join(dir, "sess-bad.running.json"), `{bad ${secret}`, "utf8");

    await expect(readAppHeartbeat(dir, 1_700_000_000_000)).rejects.toThrow(
      /Failed to parse session heartbeat.*JSON/i,
    );
    try {
      await readAppHeartbeat(dir, 1_700_000_000_000);
    } catch (error) {
      expect(String(error)).not.toContain(secret);
    }

    await writeFile(join(dir, "sess-bad.running.json"), JSON.stringify({ status: "ok" }), "utf8");
    await expect(readAppHeartbeat(dir, 1_700_000_000_000)).rejects.toThrow(
      /missing heartbeatAtMs/i,
    );
  });
});
