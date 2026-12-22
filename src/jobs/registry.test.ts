import { chmod, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDirTracker } from "../../test/support/feedFixtures.ts";
import { isRecord } from "../shared/isRecord.ts";
import {
  JOB_RECORD_SCHEMA,
  MAX_JOB_LABEL_LENGTH,
  parseJobRecord,
  removeJobRecord,
  resolveJobsDir,
  writeJobRecord,
  type JobRecord,
} from "./registry.ts";

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-job-registry-");

afterEach(async () => {
  await cleanup();
});

describe("resolveJobsDir", () => {
  it("defaults to ~/.bot-world/jobs when BOT_WORLD_JOBS_DIR is unset or blank", () => {
    expect(resolveJobsDir({}, "/Users/example")).toBe(join("/Users/example", ".bot-world", "jobs"));
    expect(resolveJobsDir({ BOT_WORLD_JOBS_DIR: "   " }, "/Users/example")).toBe(
      join("/Users/example", ".bot-world", "jobs"),
    );
  });

  it("uses BOT_WORLD_JOBS_DIR when set to a non-empty path", () => {
    expect(resolveJobsDir({ BOT_WORLD_JOBS_DIR: " /tmp/custom-jobs " }, "/Users/example")).toBe(
      resolve("/tmp/custom-jobs"),
    );
  });
});

describe("parseJobRecord", () => {
  it("accepts valid records with botId, botName, or both, with or without label", () => {
    const byId = parseJobRecord({
      schema: 1,
      botId: "00000000-0000-4000-8000-000000000001",
      pid: 4242,
      startedAt: 1_700_000_000_000,
    });
    expect(byId).toEqual({
      schema: JOB_RECORD_SCHEMA,
      botId: "00000000-0000-4000-8000-000000000001",
      pid: 4242,
      startedAt: 1_700_000_000_000,
    });
    expect("botName" in byId).toBe(false);
    expect("label" in byId).toBe(false);

    const byName = parseJobRecord({
      schema: 1,
      botName: "Example Bot",
      pid: 1,
      startedAt: 0,
      label: "a".repeat(MAX_JOB_LABEL_LENGTH),
    });
    expect(byName).toEqual({
      schema: 1,
      botName: "Example Bot",
      pid: 1,
      startedAt: 0,
      label: "a".repeat(MAX_JOB_LABEL_LENGTH),
    });

    const both = parseJobRecord({
      schema: 1,
      botId: "00000000-0000-4000-8000-000000000001",
      botName: "Example Bot",
      pid: 99,
      startedAt: 1_700_000_001_234,
      label: "build",
    });
    expect(both).toEqual({
      schema: 1,
      botId: "00000000-0000-4000-8000-000000000001",
      botName: "Example Bot",
      pid: 99,
      startedAt: 1_700_000_001_234,
      label: "build",
    });
  });

  it("rejects non-object inputs", () => {
    for (const invalid of [null, undefined, "text", 123, true, []]) {
      expect(() => parseJobRecord(invalid)).toThrow();
    }
  });

  it("rejects wrong or missing schema", () => {
    for (const badSchema of [undefined, null, 0, 2, "1", true]) {
      expect(() =>
        parseJobRecord({
          ...(badSchema !== undefined ? { schema: badSchema } : {}),
          botName: "Example Bot",
          pid: 123,
          startedAt: 1_700_000_000_000,
        }),
      ).toThrow(/schema/i);
    }
  });

  it("rejects missing or invalid botId and botName", () => {
    expect(() =>
      parseJobRecord({
        schema: 1,
        pid: 123,
        startedAt: 1_700_000_000_000,
      }),
    ).toThrow(/botId.*botName|bot/i);

    for (const badBot of ["", "   ", 123, null, "x".repeat(257)]) {
      expect(() =>
        parseJobRecord({
          schema: 1,
          botId: badBot,
          pid: 123,
          startedAt: 1_700_000_000_000,
        }),
      ).toThrow(/botId/i);

      expect(() =>
        parseJobRecord({
          schema: 1,
          botName: badBot,
          pid: 123,
          startedAt: 1_700_000_000_000,
        }),
      ).toThrow(/botName/i);
    }
  });

  it("rejects bad pid values", () => {
    for (const badPid of [
      undefined,
      null,
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "123",
      2_147_483_648,
    ]) {
      expect(() =>
        parseJobRecord({
          schema: 1,
          botName: "Example Bot",
          ...(badPid !== undefined ? { pid: badPid } : {}),
          startedAt: 1_700_000_000_000,
        }),
      ).toThrow(/pid/i);
    }
  });

  it("rejects bad startedAt values", () => {
    for (const badTs of [undefined, null, -1, Number.NaN, Number.POSITIVE_INFINITY, "1700000000000"]) {
      expect(() =>
        parseJobRecord({
          schema: 1,
          botName: "Example Bot",
          pid: 123,
          ...(badTs !== undefined ? { startedAt: badTs } : {}),
        }),
      ).toThrow(/startedAt/i);
    }
  });

  it("rejects overly long, empty, or non-string labels without echoing secret content", () => {
    const sentinel = `SECRET_LABEL_${"x".repeat(MAX_JOB_LABEL_LENGTH)}`;
    let caughtMessage = "";
    try {
      parseJobRecord({
        schema: 1,
        botName: "Example Bot",
        pid: 123,
        startedAt: 1_700_000_000_000,
        label: sentinel,
      });
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }
    expect(caughtMessage).toMatch(/label/i);
    expect(caughtMessage).not.toContain("SECRET_LABEL_");

    for (const badLabel of ["", "   ", 42, null, "a".repeat(MAX_JOB_LABEL_LENGTH + 1)]) {
      expect(() =>
        parseJobRecord({
          schema: 1,
          botName: "Example Bot",
          pid: 123,
          startedAt: 1_700_000_000_000,
          label: badLabel,
        }),
      ).toThrow(/label/i);
    }
  });

  it("accepts optional valid provider slug and rejects invalid provider values without echoing them", () => {
    const withProvider = parseJobRecord({
      schema: 1,
      botName: "QA",
      provider: "orca",
      pid: 42,
      startedAt: 1_700_000_000_000,
    });
    expect(withProvider).toEqual({
      schema: 1,
      botName: "QA",
      provider: "orca",
      pid: 42,
      startedAt: 1_700_000_000_000,
    });

    const sentinel = "SECRET_BAD_PROVIDER";
    for (const badProvider of ["", "   ", sentinel, "-bad", "bad-", "a:b", 42, null]) {
      let message = "";
      try {
        parseJobRecord({
          schema: 1,
          botName: "QA",
          provider: badProvider,
          pid: 42,
          startedAt: 1_700_000_000_000,
        });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toMatch(/provider/i);
      expect(message).not.toContain(sentinel);
    }
  });

  it("rejects any fields beyond the contract (command, args, text, content)", () => {
    for (const extraField of ["command", "args", "text", "content", "prompt", "extra"]) {
      expect(() =>
        parseJobRecord({
          schema: 1,
          botName: "Example Bot",
          pid: 123,
          startedAt: 1_700_000_000_000,
          [extraField]: "SENTINEL_EXTRA_VALUE",
        }),
      ).toThrow(/unknown|unexpected/i);
    }
  });
});

describe("writeJobRecord and removeJobRecord", () => {
  it("creates missing jobs dir with mode 0o700, writes a 0o600 JSON file atomically, and leaves no temp files", async () => {
    const base = await makeTempDir();
    const jobsDir = join(base, "nested", "jobs");
    const record: JobRecord = {
      schema: 1,
      botName: "Example Bot",
      pid: process.pid,
      startedAt: 1_700_000_000_000,
      label: "unit-test",
    };

    const filePath = await writeJobRecord(jobsDir, record);
    expect(filePath.startsWith(jobsDir)).toBe(true);
    expect(filePath.endsWith(".json")).toBe(true);

    const dirInfo = await stat(jobsDir);
    expect(dirInfo.mode & 0o777).toBe(0o700);

    const fileInfo = await stat(filePath);
    expect(fileInfo.mode & 0o777).toBe(0o600);

    const entries = await readdir(jobsDir);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.endsWith(".json")).toBe(true);

    const rawText = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(rawText);
    expect(parseJobRecord(parsed)).toEqual(record);
    expect(isRecord(parsed)).toBe(true);
    if (isRecord(parsed)) {
      expect(Object.keys(parsed).sort()).toEqual([
        "botName",
        "label",
        "pid",
        "schema",
        "startedAt",
      ]);
    }

    await removeJobRecord(filePath);
    expect(await readdir(jobsDir)).toEqual([]);

    // Idempotent removal when file is already absent.
    await expect(removeJobRecord(filePath)).resolves.toBeUndefined();
  });

  it("tightens an existing looser jobs dir to mode 0o700", async () => {
    const base = await makeTempDir();
    const jobsDir = join(base, "jobs");
    await mkdir(jobsDir, { mode: 0o755 });
    await chmod(jobsDir, 0o755);

    const filePath = await writeJobRecord(jobsDir, {
      schema: 1,
      botId: "00000000-0000-4000-8000-000000000001",
      pid: process.pid,
      startedAt: 1_700_000_000_000,
    });

    const dirInfo = await stat(jobsDir);
    expect(dirInfo.mode & 0o777).toBe(0o700);
    const fileInfo = await stat(filePath);
    expect(fileInfo.mode & 0o777).toBe(0o600);
  });

  it("rejects invalid records before creating the jobs directory", async () => {
    const base = await makeTempDir();
    const jobsDir = join(base, "should-not-exist");

    await expect(
      writeJobRecord(jobsDir, {
        schema: 1,
        botName: "Example Bot",
        pid: 0,
        startedAt: 1_700_000_000_000,
      }),
    ).rejects.toThrow(/pid/i);

    await expect(stat(jobsDir)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
