import { spawn, type ChildProcess } from "node:child_process";
import { chmod, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDirTracker } from "../../test/support/feedFixtures.ts";
import { readLiveJobs } from "../feed/jobs.ts";
import type { RosterBot } from "../feed/types.ts";
import {
  MAX_BOT_FIELD_LENGTH,
  MAX_JOB_LABEL_LENGTH,
  parseJobRecord,
  type JobRecord,
} from "./registry.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const BIN_PATH = join(REPO_ROOT, "bin", "bot-world-job");
const EXPECTED_USAGE =
  'Usage: bot-world-job --bot "<name or id>" [--label <text>] -- <command...>';

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-job-cli-");
const activeChildren = new Set<ChildProcess>();

function trackChild(child: ChildProcess): ChildProcess {
  activeChildren.add(child);
  child.once("exit", () => {
    activeChildren.delete(child);
  });
  return child;
}

function waitForExit(
  child: ChildProcess,
): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
  return new Promise((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("exit", (code, signal) => {
      resolveExit({ code, signal });
    });
  });
}

function waitForStdoutLine(child: ChildProcess, expectedLine: string): Promise<void> {
  return new Promise((resolveLine, rejectLine) => {
    let buffer = "";
    const onData = (chunk: Buffer | string): void => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const lines = buffer.split("\n");
      if (lines.includes(expectedLine)) {
        cleanupListeners();
        resolveLine();
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      cleanupListeners();
      rejectLine(
        new Error(
          `Process exited before printing "${expectedLine}" (code=${String(code)}, signal=${String(signal)})`,
        ),
      );
    };
    const onError = (error: Error): void => {
      cleanupListeners();
      rejectLine(error);
    };
    const cleanupListeners = (): void => {
      child.stdout?.off("data", onData);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    child.stdout?.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

function runBin(
  args: readonly string[],
  jobsDir: string,
  stdinText?: string,
): Promise<{
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  return new Promise((resolveRun, rejectRun) => {
    const child = trackChild(
      spawn(BIN_PATH, [...args], {
        env: { ...process.env, BOT_WORLD_JOBS_DIR: jobsDir },
        stdio: ["pipe", "pipe", "pipe"],
      }),
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", rejectRun);
    child.once("close", (code, signal) => {
      resolveRun({ code, signal, stdout, stderr });
    });
    if (stdinText !== undefined) {
      child.stdin?.end(stdinText);
    } else {
      child.stdin?.end();
    }
  });
}

async function spawnReadyWrapper(
  wrapperArgs: readonly string[],
  jobsDir: string,
): Promise<{
  readonly wrapper: ChildProcess;
  readonly exitPromise: Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;
  readonly getStderr: () => string;
}> {
  const wrapper = trackChild(
    spawn(BIN_PATH, [...wrapperArgs], {
      env: { ...process.env, BOT_WORLD_JOBS_DIR: jobsDir },
      stdio: ["pipe", "pipe", "pipe"],
    }),
  );
  let stderr = "";
  wrapper.stderr?.setEncoding("utf8");
  wrapper.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exitPromise = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>((resolveExit, rejectExit) => {
    wrapper.once("error", rejectExit);
    wrapper.once("close", (code, signal) => {
      resolveExit({ code, signal });
    });
  });
  await waitForStdoutLine(wrapper, "READY");
  return { wrapper, exitPromise, getStderr: () => stderr };
}

async function readSingleJobRecord(jobsDir: string): Promise<JobRecord> {
  const entries = await readdir(jobsDir);
  expect(entries).toHaveLength(1);
  const rawText = await readFile(join(jobsDir, entries[0] ?? ""), "utf8");
  return parseJobRecord(JSON.parse(rawText));
}

afterEach(async () => {
  for (const child of activeChildren) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Child already exited.
    }
  }
  activeChildren.clear();
  await cleanup();
});

describe("bin/bot-world-job integration", () => {
  it("exits with code 2 and short usage message only on missing --, missing command, or unknown flag", async () => {
    const base = await makeTempDir();
    const jobsDir = join(base, "jobs");

    const badArgvs: readonly (readonly string[])[] = [
      [],
      ["--bot", "Example Bot", process.execPath, "-e", "process.exit(0)"],
      ["--bot", "Example Bot", "--"],
      ["--bot", "Example Bot", "--", ""],
      ["--bot", "A", "--unknown", "1", "--", process.execPath],
      ["--bot", "A", "stray", "--", process.execPath],
      ["--bot", "", "--unknown", "--", process.execPath],
    ];

    const results = await Promise.all(badArgvs.map((argv) => runBin(argv, jobsDir)));
    for (const result of results) {
      expect(result.code).toBe(2);
      expect(result.signal).toBeNull();
      expect(result.stderr).toContain(EXPECTED_USAGE);
    }

    await expect(stat(jobsDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fails open on registration errors: warns on stderr and passes through child exit code and signal", async () => {
    const base = await makeTempDir();
    const blockingFile = join(base, "not-a-dir");
    await writeFile(blockingFile, "regular file", "utf8");
    const impossibleJobsDir = join(blockingFile, "jobs");

    const exitResult = await runBin(
      ["--bot", "Example Bot", "--", process.execPath, "-e", "process.exit(7)"],
      impossibleJobsDir,
    );
    expect(exitResult.code).toBe(7);
    expect(exitResult.signal).toBeNull();
    const exitWarningLines = exitResult.stderr.trim().split("\n");
    expect(exitWarningLines).toHaveLength(1);
    expect(exitWarningLines[0]).toContain("bot-world-job:");
    expect(exitWarningLines[0]).toContain("failed to register job");

    const signalResult = await runBin(
      [
        "--bot",
        "Example Bot",
        "--",
        process.execPath,
        "-e",
        'process.kill(process.pid, "SIGTERM")',
      ],
      impossibleJobsDir,
    );
    expect(signalResult.code).toBeNull();
    expect(signalResult.signal).toBe("SIGTERM");
    const signalWarningLines = signalResult.stderr.trim().split("\n");
    expect(signalWarningLines).toHaveLength(1);
    expect(signalWarningLines[0]).toContain("failed to register job");
  });

  it("truncates an over-long --label to 80 characters with a warning and still registers and runs", async () => {
    const base = await makeTempDir();
    const jobsDir = join(base, "jobs");
    const overLongLabel = "z".repeat(MAX_JOB_LABEL_LENGTH + 15);
    const childScript =
      'process.stdout.write("READY\\n"); process.stdin.resume(); process.stdin.on("end", () => process.exit(5));';

    const { wrapper, exitPromise, getStderr } = await spawnReadyWrapper(
      ["--bot", "Example Bot", "--label", overLongLabel, "--", process.execPath, "-e", childScript],
      jobsDir,
    );

    const record = await readSingleJobRecord(jobsDir);
    expect(record.botName).toBe("Example Bot");
    expect(record.label).toBe("z".repeat(MAX_JOB_LABEL_LENGTH));

    wrapper.stdin?.end();
    expect(await exitPromise).toEqual({ code: 5, signal: null });
    const warningLines = getStderr().trim().split("\n");
    expect(warningLines).toHaveLength(1);
    expect(warningLines[0]).toContain("--label");
    expect(warningLines[0]).toContain(String(MAX_JOB_LABEL_LENGTH));
    expect(await readdir(jobsDir)).toEqual([]);

    // Empty, whitespace, missing-value, and duplicate --label also warn without exiting 2
    const invalidLabelCases: readonly (readonly string[])[] = [
      ["--bot", "Example Bot", "--label", "", "--", process.execPath, "-e", "process.exit(6)"],
      ["--bot", "Example Bot", "--label", "   ", "--", process.execPath, "-e", "process.exit(6)"],
      ["--bot", "Example Bot", "--label=", "--", process.execPath, "-e", "process.exit(6)"],
      ["--bot", "Example Bot", "--label", "--", process.execPath, "-e", "process.exit(6)"],
      [
        "--bot",
        "Example Bot",
        "--label",
        "first",
        "--label",
        "second",
        "--",
        process.execPath,
        "-e",
        "process.exit(6)",
      ],
    ];
    for (const argv of invalidLabelCases) {
      const result = await runBin(argv, jobsDir);
      expect(result.code).toBe(6);
      expect(result.signal).toBeNull();
      expect(result.stderr.trim()).toContain("--label");
    }
  });

  it("warns and runs unregistered when --bot is missing, empty, over-long, or duplicated", async () => {
    const base = await makeTempDir();
    const jobsDir = join(base, "jobs");

    const invalidBotArgvs: readonly (readonly string[])[] = [
      ["--", process.execPath, "-e", "process.exit(5)"],
      ["--bot", "", "--", process.execPath, "-e", "process.exit(5)"],
      ["--bot", "   ", "--", process.execPath, "-e", "process.exit(5)"],
      ["--bot=", "--", process.execPath, "-e", "process.exit(5)"],
      ["--bot", "--", process.execPath, "-e", "process.exit(5)"],
      [
        "--bot",
        "b".repeat(MAX_BOT_FIELD_LENGTH + 1),
        "--",
        process.execPath,
        "-e",
        "process.exit(5)",
      ],
      ["--bot", "A", "--bot", "B", "--", process.execPath, "-e", "process.exit(5)"],
    ];

    const results = await Promise.all(invalidBotArgvs.map((argv) => runBin(argv, jobsDir)));
    for (const result of results) {
      expect(result.code).toBe(5);
      expect(result.signal).toBeNull();
      const lines = result.stderr.trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("--bot");
    }

    await expect(stat(jobsDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("warns once and preserves the child exit code when job file cleanup fails on exit", async () => {
    const base = await makeTempDir();
    const jobsDir = join(base, "jobs");
    const childScript =
      'process.stdout.write("READY\\n"); process.stdin.resume(); process.stdin.on("end", () => process.exit(9));';

    const { wrapper, exitPromise, getStderr } = await spawnReadyWrapper(
      ["--bot", "Example Bot", "--", process.execPath, "-e", childScript],
      jobsDir,
    );

    expect(await readdir(jobsDir)).toHaveLength(1);
    await chmod(jobsDir, 0o500);
    try {
      wrapper.stdin?.end();
      const exitResult = await exitPromise;
      expect(exitResult).toEqual({ code: 9, signal: null });
      const warningLines = getStderr().trim().split("\n");
      expect(warningLines).toHaveLength(1);
      expect(warningLines[0]).toContain("bot-world-job:");
      expect(warningLines[0]).toContain("failed to remove job file");
    } finally {
      await chmod(jobsDir, 0o700);
    }
  });

  it("matches a non-UUID roster id passed via --bot when read by readLiveJobs", async () => {
    const base = await makeTempDir();
    const jobsDir = join(base, "jobs");
    const nonUuidId = "agent-non-uuid-42";
    const childScript =
      'process.stdout.write("READY\\n"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));';

    const { wrapper, exitPromise } = await spawnReadyWrapper(
      ["--bot", nonUuidId, "--", process.execPath, "-e", childScript],
      jobsDir,
    );

    const roster: readonly RosterBot[] = [
      {
        id: nonUuidId,
        name: "Display Name",
        avatarColor: null,
        avatarShape: null,
        avatarVersion: null,
        avatarPhotoKey: null,
        createdAt: Date.now() - 60_000,
        lastActivityAt: Date.now() - 10_000,
        awaitingUserResponse: false,
      },
    ];
    const liveJobs = await readLiveJobs(jobsDir, roster, { rosterOnly: new Set() });
    expect(liveJobs.has(nonUuidId)).toBe(true);

    wrapper.stdin?.end();
    expect(await exitPromise).toEqual({ code: 0, signal: null });
    expect(await readdir(jobsDir)).toEqual([]);
  });

  it("writes the job file while the child runs (with wrapper pid and no command content) and removes it on exit", async () => {
    const base = await makeTempDir();
    const jobsDir = join(base, "jobs");
    const beforeMs = Date.now();

    const childScript =
      'process.stdout.write("READY\\n"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));';
    const wrapper = trackChild(
      spawn(
        BIN_PATH,
        [
          "--bot",
          "Example Bot",
          "--label",
          "smoke",
          "--",
          process.execPath,
          "-e",
          childScript,
          "--",
          "SENTINEL_SECRET_CMD_ARG",
        ],
        {
          env: { ...process.env, BOT_WORLD_JOBS_DIR: jobsDir },
          stdio: ["pipe", "pipe", "pipe"],
        },
      ),
    );

    const exitPromise = waitForExit(wrapper);
    await waitForStdoutLine(wrapper, "READY");

    const dirInfo = await stat(jobsDir);
    expect(dirInfo.mode & 0o777).toBe(0o700);

    const entries = await readdir(jobsDir);
    expect(entries).toHaveLength(1);
    const fileName = entries[0];
    expect(fileName?.endsWith(".json")).toBe(true);
    if (fileName === undefined) {
      throw new Error("Expected job file while child is running");
    }

    const jobFilePath = join(jobsDir, fileName);
    const fileInfo = await stat(jobFilePath);
    expect(fileInfo.mode & 0o777).toBe(0o600);

    const rawText = await readFile(jobFilePath, "utf8");
    expect(rawText).not.toContain("SENTINEL_SECRET_CMD_ARG");
    expect(rawText).not.toContain(childScript);

    const record = parseJobRecord(JSON.parse(rawText));
    expect(record.schema).toBe(1);
    expect(record.botName).toBe("Example Bot");
    expect(record.botId).toBeUndefined();
    expect(record.label).toBe("smoke");
    expect(record.pid).toBe(wrapper.pid);
    expect(record.startedAt).toBeGreaterThanOrEqual(beforeMs);
    expect(record.startedAt).toBeLessThanOrEqual(Date.now());

    wrapper.stdin?.end();
    const exitResult = await exitPromise;
    expect(exitResult).toEqual({ code: 0, signal: null });
    expect(await readdir(jobsDir)).toEqual([]);
  });

  it("supports --bot=<uuid> and --label=<text> and passes child flags after -- verbatim", async () => {
    const base = await makeTempDir();
    const jobsDir = join(base, "jobs");
    const uuid = "00000000-0000-4000-8000-000000000001";

    const childScript =
      'process.stdout.write("READY\\n" + JSON.stringify(process.argv.slice(1)) + "\\n"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));';
    const wrapper = trackChild(
      spawn(
        BIN_PATH,
        [
          `--label=inline-label`,
          `--bot=${uuid}`,
          "--",
          process.execPath,
          "-e",
          childScript,
          "--",
          "--bot",
          "child-arg",
          "--",
          "trailing",
        ],
        {
          env: { ...process.env, BOT_WORLD_JOBS_DIR: jobsDir },
          stdio: ["pipe", "pipe", "pipe"],
        },
      ),
    );

    let stdout = "";
    wrapper.stdout?.setEncoding("utf8");
    wrapper.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });

    const exitPromise = waitForExit(wrapper);
    await waitForStdoutLine(wrapper, "READY");

    const record = await readSingleJobRecord(jobsDir);
    expect(record.botId).toBe(uuid);
    expect(record.botName).toBeUndefined();
    expect(record.label).toBe("inline-label");

    wrapper.stdin?.end();
    const exitResult = await exitPromise;
    expect(exitResult).toEqual({ code: 0, signal: null });
    expect(stdout).toContain('["--bot","child-arg","--","trailing"]');
    expect(await readdir(jobsDir)).toEqual([]);
  });

  it("passes through stdio and non-zero child exit codes and still removes the job file", async () => {
    const base = await makeTempDir();
    const jobsDir = join(base, "jobs");

    const result = await runBin(
      [
        "--bot",
        "Example Bot",
        "--",
        process.execPath,
        "-e",
        'let d=""; process.stdin.on("data", c => d += c); process.stdin.on("end", () => { process.stdout.write("OUT:" + d); process.stderr.write("ERR:" + d); process.exit(42); });',
      ],
      jobsDir,
      "hello",
    );

    expect(result.code).toBe(42);
    expect(result.signal).toBeNull();
    expect(result.stdout).toBe("OUT:hello");
    expect(result.stderr).toBe("ERR:hello");
    expect(await readdir(jobsDir)).toEqual([]);
  });

  it("forwards SIGTERM, SIGINT, and SIGHUP to the child, removes the job file, and re-raises the signal", async () => {
    const childScript = 'process.stdout.write("READY\\n"); setInterval(() => {}, 10_000);';
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      const base = await makeTempDir();
      const jobsDir = join(base, "jobs");
      const { wrapper, exitPromise } = await spawnReadyWrapper(
        ["--bot", "Example Bot", "--", process.execPath, "-e", childScript],
        jobsDir,
      );

      expect(await readdir(jobsDir)).toHaveLength(1);
      wrapper.kill(signal);
      expect(await exitPromise).toEqual({ code: null, signal });
      expect(await readdir(jobsDir)).toEqual([]);
    }
  });

  it("waits for a child that handles SIGTERM gracefully, removes the file, and exits with the child code", async () => {
    const base = await makeTempDir();
    const jobsDir = join(base, "jobs");
    const childScript =
      'process.on("SIGTERM", () => { process.stdout.write("CAUGHT\\n"); process.exit(17); }); process.stdout.write("READY\\n"); setInterval(() => {}, 10_000);';
    const { wrapper, exitPromise } = await spawnReadyWrapper(
      ["--bot", "Example Bot", "--", process.execPath, "-e", childScript],
      jobsDir,
    );

    expect(await readdir(jobsDir)).toHaveLength(1);
    wrapper.kill("SIGTERM");
    expect(await exitPromise).toEqual({ code: 17, signal: null });
    expect(await readdir(jobsDir)).toEqual([]);
  });

  it("removes the job file and exits non-zero when the command cannot be spawned", async () => {
    const base = await makeTempDir();
    const jobsDir = join(base, "jobs");

    const result = await runBin(
      ["--bot", "Example Bot", "--", join(base, "definitely-missing-binary")],
      jobsDir,
    );

    expect(result.code).toBe(127);
    expect(result.signal).toBeNull();
    expect(result.stderr.length).toBeGreaterThan(0);
    expect(await readdir(jobsDir)).toEqual([]);
  });
});
