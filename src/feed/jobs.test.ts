import { Buffer } from "node:buffer";
import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/support/feedFixtures.ts";

const closeFailureHook = vi.hoisted(
  (): { nextError: Error | null; failReadError: Error | null } => ({
    nextError: null,
    failReadError: null,
  }),
);

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const wrappedOpen: typeof actual.open = async (path, flags, mode) => {
    const handle = await actual.open(path, flags, mode);
    if (closeFailureHook.nextError === null && closeFailureHook.failReadError === null) {
      return handle;
    }
    const injectedCloseError = closeFailureHook.nextError;
    const injectedReadError = closeFailureHook.failReadError;
    closeFailureHook.nextError = null;
    closeFailureHook.failReadError = null;

    if (injectedReadError !== null) {
      vi.spyOn(handle, "read").mockRejectedValue(injectedReadError);
    }
    if (injectedCloseError !== null) {
      const realClose = handle.close.bind(handle);
      vi.spyOn(handle, "close").mockImplementation(async () => {
        await realClose();
        throw injectedCloseError;
      });
    }
    return handle;
  };
  return {
    ...actual,
    open: wrappedOpen,
  };
});

import { writeJobRecord } from "../jobs/registry.ts";
import { readLiveJobs } from "./jobs.ts";
import type { PrivacyPolicy, RosterBot } from "./types.ts";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const MAX_JOB_FILE_BYTES = 4 * 1024;
const NOW = Date.parse("2026-11-30T19:00:00.000Z");

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-feed-jobs-");
afterEach(async () => {
  closeFailureHook.nextError = null;
  closeFailureHook.failReadError = null;
  vi.restoreAllMocks();
  await cleanup();
});

function spyStderr(): { readonly chunks: string[] } {
  const chunks: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  });
  return { chunks };
}

function makeRosterBot(id: string, name: string): RosterBot {
  return {
    id,
    name,
    avatarColor: null,
    avatarShape: null,
    avatarVersion: null,
    avatarPhotoKey: null,
    createdAt: NOW - 7 * 24 * HOUR,
    lastActivityAt: NOW - 30 * MIN,
    awaitingUserResponse: false,
  };
}

function makeErrnoError(code: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(code);
  err.code = code;
  return err;
}

const EMPTY_PRIVACY: PrivacyPolicy = { rosterOnly: new Set() };

describe("readLiveJobs", () => {
  it("returns an empty map when jobsDir does not exist without throwing", async () => {
    const baseDir = await makeTempDir();
    const missingDir = join(baseDir, "does-not-exist");
    const roster = [makeRosterBot("bot-1", "Alpha")];

    const result = await readLiveJobs(missingDir, roster, EMPTY_PRIVACY, {
      now: NOW,
      killPid: () => undefined,
    });

    expect(result.size).toBe(0);
  });

  it("returns an empty map when jobsDir is unreadable or not a directory without throwing", async () => {
    const stderr = spyStderr();
    const baseDir = await makeTempDir();
    const fileAsDir = join(baseDir, "not-a-dir");
    await writeFile(fileAsDir, "hello", "utf8");
    const roster = [makeRosterBot("bot-1", "Alpha")];

    const fromFile = await readLiveJobs(fileAsDir, roster, EMPTY_PRIVACY, {
      now: NOW,
      killPid: () => undefined,
    });
    expect(fromFile.size).toBe(0);

    const unreadableDir = join(baseDir, "unreadable-dir");
    await mkdir(unreadableDir, { mode: 0o700 });
    await writeJobRecord(unreadableDir, {
      schema: 1,
      botId: "bot-1",
      pid: 1001,
      startedAt: NOW - 5 * MIN,
    });
    await chmod(unreadableDir, 0o000);
    try {
      const fromUnreadable = await readLiveJobs(unreadableDir, roster, EMPTY_PRIVACY, {
        now: NOW,
        killPid: () => undefined,
      });
      expect(fromUnreadable.size).toBe(0);
    } finally {
      await chmod(unreadableDir, 0o700);
    }
    expect(stderr.chunks).toHaveLength(2);
  });

  it("skips non-json entries, unreadable files, >4 KB files, malformed JSON, and wrong-schema files without throwing", async () => {
    const jobsDir = await makeTempDir();
    const roster = [makeRosterBot("bot-1", "Alpha"), makeRosterBot("bot-2", "Beta")];

    // Valid job file
    const validStartedAt = NOW - 10 * MIN;
    await writeFile(
      join(jobsDir, "valid.json"),
      JSON.stringify({
        schema: 1,
        botId: "bot-1",
        pid: 101,
        startedAt: validStartedAt,
        label: "secret-label-not-returned",
      }),
      "utf8",
    );

    // Exactly 4096 bytes valid JSON should be accepted
    const exactBase = JSON.stringify({
      schema: 1,
      botId: "bot-2",
      pid: 102,
      startedAt: NOW - 2 * MIN,
    });
    const exact4096 = `${exactBase}${" ".repeat(MAX_JOB_FILE_BYTES - Buffer.byteLength(exactBase, "utf8"))}`;
    expect(Buffer.byteLength(exact4096, "utf8")).toBe(MAX_JOB_FILE_BYTES);
    await writeFile(join(jobsDir, "exact-4kb.json"), exact4096, "utf8");

    // 4097 bytes (over 4 KB) must be skipped
    const over4096Base = JSON.stringify({
      schema: 1,
      botId: "bot-1",
      pid: 103,
      startedAt: NOW - 30 * MIN,
    });
    const over4096 = `${over4096Base}${" ".repeat(MAX_JOB_FILE_BYTES + 1 - Buffer.byteLength(over4096Base, "utf8"))}`;
    expect(Buffer.byteLength(over4096, "utf8")).toBe(MAX_JOB_FILE_BYTES + 1);
    await writeFile(join(jobsDir, "oversized.json"), over4096, "utf8");

    // Malformed JSON
    await writeFile(join(jobsDir, "malformed.json"), "{not-valid-json", "utf8");

    // Wrong schema version
    await writeFile(
      join(jobsDir, "wrong-schema.json"),
      JSON.stringify({ schema: 2, botId: "bot-1", pid: 104, startedAt: NOW - 40 * MIN }),
      "utf8",
    );

    // Extra forbidden key (rejected by parseJobRecord)
    await writeFile(
      join(jobsDir, "extra-key.json"),
      JSON.stringify({
        schema: 1,
        botId: "bot-1",
        pid: 105,
        startedAt: NOW - 45 * MIN,
        command: "should-not-be-here",
      }),
      "utf8",
    );

    // Missing botId and botName
    await writeFile(
      join(jobsDir, "missing-bot.json"),
      JSON.stringify({ schema: 1, pid: 106, startedAt: NOW - 50 * MIN }),
      "utf8",
    );

    // Non-json files and directory ending in .json
    await writeFile(
      join(jobsDir, "ignored.tmp"),
      JSON.stringify({ schema: 1, botId: "bot-1", pid: 107, startedAt: NOW - 55 * MIN }),
      "utf8",
    );
    await writeFile(
      join(jobsDir, ".json"),
      JSON.stringify({ schema: 1, botId: "bot-1", pid: 108, startedAt: NOW - 56 * MIN }),
      "utf8",
    );
    await mkdir(join(jobsDir, "subdir.json"));

    // Unreadable file
    const unreadableFile = join(jobsDir, "unreadable.json");
    await writeFile(
      unreadableFile,
      JSON.stringify({ schema: 1, botId: "bot-1", pid: 109, startedAt: NOW - 58 * MIN }),
      "utf8",
    );
    await chmod(unreadableFile, 0o000);

    try {
      const result = await readLiveJobs(jobsDir, roster, EMPTY_PRIVACY, {
        now: NOW,
        killPid: () => undefined,
      });

      expect(result).toEqual(
        new Map([
          ["bot-1", validStartedAt],
          ["bot-2", NOW - 2 * MIN],
        ]),
      );
      expect(JSON.stringify(Array.from(result.entries()))).not.toContain(
        "secret-label-not-returned",
      );
    } finally {
      await chmod(unreadableFile, 0o600);
    }
  });

  it("handles pid liveness: alive counts, EPERM counts as alive, ESRCH is skipped, and default uses process.kill(pid, 0)", async () => {
    const jobsDir = await makeTempDir();
    const roster = [
      makeRosterBot("bot-alive", "Alive"),
      makeRosterBot("bot-eperm", "Protected"),
      makeRosterBot("bot-dead", "Dead"),
    ];

    const startedAt = NOW - 3 * MIN;
    await writeFile(
      join(jobsDir, "alive.json"),
      JSON.stringify({ schema: 1, botId: "bot-alive", pid: 2001, startedAt }),
      "utf8",
    );
    await writeFile(
      join(jobsDir, "eperm.json"),
      JSON.stringify({ schema: 1, botId: "bot-eperm", pid: 2002, startedAt }),
      "utf8",
    );
    await writeFile(
      join(jobsDir, "dead.json"),
      JSON.stringify({ schema: 1, botId: "bot-dead", pid: 2003, startedAt }),
      "utf8",
    );

    const probedSignals: Array<{ readonly pid: number; readonly signal: number }> = [];
    const result = await readLiveJobs(jobsDir, roster, EMPTY_PRIVACY, {
      now: NOW,
      killPid: (pid, signal) => {
        probedSignals.push({ pid, signal });
        if (pid === 2002) {
          throw makeErrnoError("EPERM");
        }
        if (pid === 2003) {
          throw makeErrnoError("ESRCH");
        }
      },
    });

    expect(result).toEqual(
      new Map([
        ["bot-alive", startedAt],
        ["bot-eperm", startedAt],
      ]),
    );
    expect(probedSignals).toEqual([
      { pid: 2001, signal: 0 },
      { pid: 2003, signal: 0 },
      { pid: 2002, signal: 0 },
    ]);

    // Verify default process.kill(pid, 0) works for the current live process
    const liveDir = await makeTempDir();
    await writeJobRecord(liveDir, {
      schema: 1,
      botId: "bot-alive",
      pid: process.pid,
      startedAt,
    });
    const withRealKill = await readLiveJobs(liveDir, roster, EMPTY_PRIVACY, { now: NOW });
    expect(withRealKill).toEqual(new Map([["bot-alive", startedAt]]));
  });

  it("enforces the 6-hour age cap and 1-minute future clock-skew limit inclusively at the boundaries", async () => {
    const jobsDir = await makeTempDir();
    const roster = [
      makeRosterBot("bot-at-cap", "AtCap"),
      makeRosterBot("bot-over-cap", "OverCap"),
      makeRosterBot("bot-at-skew", "AtSkew"),
      makeRosterBot("bot-over-skew", "OverSkew"),
    ];

    const atCapTs = NOW - 6 * HOUR;
    const overCapTs = NOW - 6 * HOUR - 1;
    const atSkewTs = NOW + 1 * MIN;
    const overSkewTs = NOW + 1 * MIN + 1;

    await writeFile(
      join(jobsDir, "at-cap.json"),
      JSON.stringify({ schema: 1, botId: "bot-at-cap", pid: 3001, startedAt: atCapTs }),
      "utf8",
    );
    await writeFile(
      join(jobsDir, "over-cap.json"),
      JSON.stringify({ schema: 1, botId: "bot-over-cap", pid: 3002, startedAt: overCapTs }),
      "utf8",
    );
    await writeFile(
      join(jobsDir, "at-skew.json"),
      JSON.stringify({ schema: 1, botId: "bot-at-skew", pid: 3003, startedAt: atSkewTs }),
      "utf8",
    );
    await writeFile(
      join(jobsDir, "over-skew.json"),
      JSON.stringify({ schema: 1, botId: "bot-over-skew", pid: 3004, startedAt: overSkewTs }),
      "utf8",
    );

    const result = await readLiveJobs(jobsDir, roster, EMPTY_PRIVACY, {
      now: NOW,
      killPid: () => undefined,
    });

    expect(result).toEqual(
      new Map([
        ["bot-at-cap", atCapTs],
        ["bot-at-skew", atSkewTs],
      ]),
    );
  });

  it("matches by botId first, then exact case-sensitive unique botName, and ignores unknown or ambiguous names", async () => {
    const jobsDir = await makeTempDir();
    const roster = [
      makeRosterBot("bot-1", "Alpha"),
      makeRosterBot("bot-2", "Beta"),
      makeRosterBot("bot-3", "Gamma"),
      makeRosterBot("bot-dup-a", "Duplicate"),
      makeRosterBot("bot-dup-b", "Duplicate"),
      makeRosterBot("bot-shared-pub", "SharedName"),
      makeRosterBot("bot-shared-priv", "SharedName"),
    ];
    const privacy: PrivacyPolicy = { rosterOnly: new Set(["bot-shared-priv"]) };

    const t1 = NOW - 1 * MIN;
    const t2 = NOW - 2 * MIN;
    const t3 = NOW - 3 * MIN;
    const t4 = NOW - 4 * MIN;

    // botId wins over botName when botId is on the roster
    await writeFile(
      join(jobsDir, "id-wins.json"),
      JSON.stringify({
        schema: 1,
        botId: "bot-1",
        botName: "Beta",
        pid: 4001,
        startedAt: t1,
      }),
      "utf8",
    );

    // Exact unique botName match
    await writeFile(
      join(jobsDir, "name-match.json"),
      JSON.stringify({ schema: 1, botName: "Beta", pid: 4002, startedAt: t2 }),
      "utf8",
    );

    // Unknown botId falls back to exact unique botName
    await writeFile(
      join(jobsDir, "unknown-id-fallback.json"),
      JSON.stringify({
        schema: 1,
        botId: "bot-missing",
        botName: "Gamma",
        pid: 4003,
        startedAt: t3,
      }),
      "utf8",
    );

    // Case mismatch must not match
    await writeFile(
      join(jobsDir, "wrong-case.json"),
      JSON.stringify({ schema: 1, botName: "alpha", pid: 4004, startedAt: t4 }),
      "utf8",
    );

    // Whitespace mismatch must not match
    await writeFile(
      join(jobsDir, "whitespace.json"),
      JSON.stringify({ schema: 1, botName: " Alpha ", pid: 4005, startedAt: t4 }),
      "utf8",
    );

    // Ambiguous name across two normal bots is ignored
    await writeFile(
      join(jobsDir, "ambiguous.json"),
      JSON.stringify({ schema: 1, botName: "Duplicate", pid: 4006, startedAt: t4 }),
      "utf8",
    );

    // Ambiguous name shared with a roster-only bot is also ignored
    await writeFile(
      join(jobsDir, "ambiguous-with-private.json"),
      JSON.stringify({ schema: 1, botName: "SharedName", pid: 4007, startedAt: t4 }),
      "utf8",
    );

    // Unknown botId and unknown botName are ignored
    await writeFile(
      join(jobsDir, "unknown.json"),
      JSON.stringify({ schema: 1, botId: "bot-ghost", pid: 4008, startedAt: t4 }),
      "utf8",
    );

    const result = await readLiveJobs(jobsDir, roster, privacy, {
      now: NOW,
      killPid: () => undefined,
    });

    expect(result).toEqual(
      new Map([
        ["bot-1", t1],
        ["bot-2", t2],
        ["bot-3", t3],
      ]),
    );
  });

  it("skips roster-only bots matched by id or name and does not fall back to botName when botId is roster-only", async () => {
    const jobsDir = await makeTempDir();
    const roster = [
      makeRosterBot("bot-private", "Notebook"),
      makeRosterBot("bot-public", "PublicBot"),
    ];
    const privacy: PrivacyPolicy = { rosterOnly: new Set(["bot-private"]) };

    await writeFile(
      join(jobsDir, "private-by-id.json"),
      JSON.stringify({ schema: 1, botId: "bot-private", pid: 5001, startedAt: NOW - 1 * MIN }),
      "utf8",
    );
    await writeFile(
      join(jobsDir, "private-by-name.json"),
      JSON.stringify({ schema: 1, botName: "Notebook", pid: 5002, startedAt: NOW - 2 * MIN }),
      "utf8",
    );
    // botId matches roster-only bot, botName matches public bot -> botId wins, so skipped
    await writeFile(
      join(jobsDir, "private-id-public-name.json"),
      JSON.stringify({
        schema: 1,
        botId: "bot-private",
        botName: "PublicBot",
        pid: 5003,
        startedAt: NOW - 3 * MIN,
      }),
      "utf8",
    );

    const result = await readLiveJobs(jobsDir, roster, privacy, {
      now: NOW,
      killPid: () => undefined,
    });

    expect(result.size).toBe(0);
  });

  it("returns the oldest live startedAt per bot and never deletes any files", async () => {
    const jobsDir = await makeTempDir();
    const roster = [makeRosterBot("bot-1", "Alpha")];

    const oldestLive = NOW - 45 * MIN;
    const newerLive = NOW - 5 * MIN;
    const deadOlder = NOW - 2 * HOUR;
    const expiredOlder = NOW - 7 * HOUR;

    const files: Record<string, string> = {
      "1-newer.json": JSON.stringify({
        schema: 1,
        botId: "bot-1",
        pid: 6001,
        startedAt: newerLive,
      }),
      "2-oldest.json": JSON.stringify({
        schema: 1,
        botName: "Alpha",
        pid: 6002,
        startedAt: oldestLive,
      }),
      "3-dead.json": JSON.stringify({
        schema: 1,
        botId: "bot-1",
        pid: 6003,
        startedAt: deadOlder,
      }),
      "4-expired.json": JSON.stringify({
        schema: 1,
        botId: "bot-1",
        pid: 6004,
        startedAt: expiredOlder,
      }),
      "5-malformed.json": "{bad-json",
    };

    for (const [name, content] of Object.entries(files)) {
      await writeFile(join(jobsDir, name), content, "utf8");
    }

    const result = await readLiveJobs(jobsDir, roster, EMPTY_PRIVACY, {
      now: NOW,
      killPid: (pid) => {
        if (pid === 6003) {
          throw makeErrnoError("ESRCH");
        }
      },
    });

    expect(result).toEqual(new Map([["bot-1", oldestLive]]));

    // Reader must never delete or modify any job files
    const remaining = (await readdir(jobsDir)).sort();
    expect(remaining).toEqual(Object.keys(files).sort());
    for (const [name, content] of Object.entries(files)) {
      expect(await readFile(join(jobsDir, name), "utf8")).toBe(content);
    }
  });

  it("stays silent on ENOENT, logs one stderr line per distinct non-ENOENT dir error code, and resets after recovery", async () => {
    const stderr = spyStderr();
    const baseDir = await makeTempDir();
    const roster = [makeRosterBot("bot-1", "Alpha")];
    const targetPath = join(baseDir, "jobs-target");
    const pollTarget = () =>
      readLiveJobs(targetPath, roster, EMPTY_PRIVACY, { now: NOW, killPid: () => undefined });

    // ENOENT stays completely silent
    expect((await pollTarget()).size).toBe(0);
    expect(stderr.chunks).toEqual([]);

    // Non-directory (ENOTDIR) logs once and deduplicates repeated polls
    await writeFile(targetPath, "not-a-dir", "utf8");
    expect((await pollTarget()).size).toBe(0);
    expect(stderr.chunks).toHaveLength(1);
    expect(stderr.chunks[0]).toContain("ENOTDIR");
    expect(stderr.chunks[0]?.trim().split("\n")).toHaveLength(1);

    expect((await pollTarget()).size).toBe(0);
    expect(stderr.chunks).toHaveLength(1);

    // Distinct error code (EACCES) on the same path logs one new line, then deduplicates
    await rm(targetPath);
    await mkdir(targetPath, { mode: 0o700 });
    await chmod(targetPath, 0o000);
    try {
      expect((await pollTarget()).size).toBe(0);
      expect(stderr.chunks).toHaveLength(2);
      expect(stderr.chunks[1]).toContain("EACCES");
      expect(stderr.chunks[1]?.trim().split("\n")).toHaveLength(1);

      expect((await pollTarget()).size).toBe(0);
      expect(stderr.chunks).toHaveLength(2);

      // Recovery resets the once-per-reason latch
      await chmod(targetPath, 0o700);
      expect((await pollTarget()).size).toBe(0);
      expect(stderr.chunks).toHaveLength(2);

      await chmod(targetPath, 0o000);
      expect((await pollTarget()).size).toBe(0);
      expect(stderr.chunks).toHaveLength(3);
      expect(stderr.chunks[2]).toContain("EACCES");
    } finally {
      await chmod(targetPath, 0o700);
    }
  });

  it("does not reject readLiveJobs when closing a job file handle fails", async () => {
    const stderr = spyStderr();
    const jobsDir = await makeTempDir();
    const roster = [makeRosterBot("bot-1", "Alpha")];
    const startedAt = NOW - 4 * MIN;

    await writeFile(
      join(jobsDir, "valid.json"),
      JSON.stringify({ schema: 1, botId: "bot-1", pid: 8001, startedAt }),
      "utf8",
    );

    // Close failure after a successful read still returns the live job and warns
    closeFailureHook.nextError = makeErrnoError("EIO");
    const afterSuccessRead = await readLiveJobs(jobsDir, roster, EMPTY_PRIVACY, {
      now: NOW,
      killPid: () => undefined,
    });
    expect(afterSuccessRead).toEqual(new Map([["bot-1", startedAt]]));
    expect(stderr.chunks).toHaveLength(1);
    expect(stderr.chunks[0]).toContain("EIO");

    // Close failure after a read failure skips the file cleanly without rejecting
    closeFailureHook.failReadError = makeErrnoError("EIO");
    closeFailureHook.nextError = makeErrnoError("EBADF");
    const afterFailedRead = await readLiveJobs(jobsDir, roster, EMPTY_PRIVACY, {
      now: NOW,
      killPid: () => undefined,
    });
    expect(afterFailedRead.size).toBe(0);
    expect(stderr.chunks).toHaveLength(2);
    expect(stderr.chunks[1]).toContain("EBADF");
  });

  it("matches botName against non-UUID roster ids before exact unique roster names", async () => {
    const jobsDir = await makeTempDir();
    const roster = [
      makeRosterBot("agent-custom-42", "Custom Agent"),
      makeRosterBot("bot-name-collision", "agent-custom-42"),
      makeRosterBot("private-custom-99", "Secret Agent"),
      makeRosterBot("bot-public-collision", "private-custom-99"),
    ];
    const privacy: PrivacyPolicy = { rosterOnly: new Set(["private-custom-99"]) };
    const t1 = NOW - 2 * MIN;
    const t2 = NOW - 3 * MIN;

    // Non-UUID id written into botName wins over another bot whose display name equals that id
    await writeFile(
      join(jobsDir, "non-uuid-id.json"),
      JSON.stringify({ schema: 1, botName: "agent-custom-42", pid: 9001, startedAt: t1 }),
      "utf8",
    );
    // Roster-only non-UUID id matched via botName is skipped (never falls through to public name collision)
    await writeFile(
      join(jobsDir, "private-non-uuid-id.json"),
      JSON.stringify({ schema: 1, botName: "private-custom-99", pid: 9002, startedAt: t2 }),
      "utf8",
    );

    const result = await readLiveJobs(jobsDir, roster, privacy, {
      now: NOW,
      killPid: () => undefined,
    });

    expect(result).toEqual(new Map([["agent-custom-42", t1]]));
  });

  it("scopes unique display-name matches to providerId while matching explicit botIds directly", async () => {
    const jobsDir = await makeTempDir();
    const grokRoster = [makeRosterBot("grok-qa-uuid", "QA")];
    const orcaRoster = [makeRosterBot("orca:qa-1", "QA")];
    const tDefault = NOW - 1 * MIN;
    const tOrcaName = NOW - 2 * MIN;
    const tDirectId = NOW - 3 * MIN;

    // No provider field -> defaults to "grok" for display-name matching
    await writeFile(
      join(jobsDir, "default-provider.json"),
      JSON.stringify({ schema: 1, botName: "QA", pid: 9101, startedAt: tDefault }),
      "utf8",
    );
    // Explicit provider: "orca" -> matches Orca's QA by name, not Grok's QA
    await writeFile(
      join(jobsDir, "orca-name.json"),
      JSON.stringify({
        schema: 1,
        botName: "QA",
        provider: "orca",
        pid: 9102,
        startedAt: tOrcaName,
      }),
      "utf8",
    );
    // Explicit botId matches directly regardless of provider field
    await writeFile(
      join(jobsDir, "direct-id.json"),
      JSON.stringify({
        schema: 1,
        botId: "orca:qa-1",
        pid: 9103,
        startedAt: tDirectId,
      }),
      "utf8",
    );

    const grokJobs = await readLiveJobs(jobsDir, grokRoster, EMPTY_PRIVACY, {
      now: NOW,
      killPid: () => undefined,
      providerId: "grok",
    });
    expect(grokJobs).toEqual(new Map([["grok-qa-uuid", tDefault]]));

    const orcaJobs = await readLiveJobs(jobsDir, orcaRoster, EMPTY_PRIVACY, {
      now: NOW,
      killPid: () => undefined,
      providerId: "orca",
    });
    expect(orcaJobs).toEqual(new Map([["orca:qa-1", tDirectId]]));
  });
});
