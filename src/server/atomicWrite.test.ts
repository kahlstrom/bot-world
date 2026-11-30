import { Buffer } from "node:buffer";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/support/feedFixtures.ts";

const randomBytesOverride = vi.hoisted((): { next: Buffer | null } => ({
  next: null,
}));

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomBytes: (size: number) => {
      if (randomBytesOverride.next !== null) {
        const value = randomBytesOverride.next;
        randomBytesOverride.next = null;
        return value;
      }
      return actual.randomBytes(size);
    },
  };
});

import { writeFileAtomic } from "./atomicWrite.ts";

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-atomic-write-");

afterEach(async () => {
  randomBytesOverride.next = null;
  await cleanup();
});

describe("writeFileAtomic", () => {
  it("creates parent directories, writes with mode 0o600, replaces via rename, and leaves no temp files", async () => {
    const dir = await makeTempDir();
    const targetDir = join(dir, "nested", "sub");
    const filePath = join(targetDir, "state.json");

    await writeFileAtomic(filePath, '{"v":1}\n');
    const firstStat = await stat(filePath);
    expect(firstStat.mode & 0o777).toBe(0o600);
    expect(await readFile(filePath, "utf8")).toBe('{"v":1}\n');

    await writeFileAtomic(filePath, '{"v":2}\n');
    const secondStat = await stat(filePath);
    expect(secondStat.mode & 0o777).toBe(0o600);
    expect(secondStat.ino).not.toBe(firstStat.ino);
    expect(await readFile(filePath, "utf8")).toBe('{"v":2}\n');
    expect(await readdir(targetDir)).toEqual(["state.json"]);
  });

  it("uses exclusive creation (wx) so a colliding temp file fails with EEXIST and is not overwritten", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "data.json");
    const fixedHex = "0123456789abcdef";
    const collidingTempPath = join(dir, `.data.json.${process.pid}.${fixedHex}.tmp`);
    await writeFile(collidingTempPath, "pre-existing", "utf8");

    randomBytesOverride.next = Buffer.from(fixedHex, "hex");
    await expect(writeFileAtomic(filePath, '{"new":true}\n')).rejects.toMatchObject({
      code: "EEXIST",
    });

    expect(await readFile(collidingTempPath, "utf8")).toBe("pre-existing");
    await expect(stat(filePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("cleans up the temp file when rename fails", async () => {
    const dir = await makeTempDir();
    const targetAsDir = join(dir, "blocked.json");
    await mkdir(targetAsDir);

    await expect(writeFileAtomic(targetAsDir, '{"ok":true}\n')).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["blocked.json"]);
  });
});
