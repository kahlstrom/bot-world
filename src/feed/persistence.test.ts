import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PERSISTENCE_DIR,
  decodeSliceName,
  defaultGrokBotDataDir,
  findSlices,
  persistenceDirForDataDir,
} from "./persistence.ts";
import { createTempDirTracker, encodeSliceName } from "../../test/support/feedFixtures.ts";

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-persistence-");
afterEach(cleanup);

describe("defaultGrokBotDataDir and DEFAULT_PERSISTENCE_DIR", () => {
  it("resolves macOS (darwin) Application Support path regardless of XDG/APPDATA", () => {
    expect(
      defaultGrokBotDataDir(
        "darwin",
        { APPDATA: "C:\\Ignored", XDG_CONFIG_HOME: "/ignored" },
        "/Users/alice",
      ),
    ).toBe("/Users/alice/Library/Application Support/Grok Bot");
  });

  it("resolves Windows (win32) path from APPDATA and falls back to AppData\\Roaming", () => {
    expect(
      defaultGrokBotDataDir(
        "win32",
        { APPDATA: "C:\\Users\\alice\\AppData\\Roaming" },
        "C:\\Users\\alice",
      ),
    ).toBe("C:\\Users\\alice\\AppData\\Roaming\\Grok Bot");

    expect(defaultGrokBotDataDir("win32", {}, "C:\\Users\\alice")).toBe(
      "C:\\Users\\alice\\AppData\\Roaming\\Grok Bot",
    );

    expect(defaultGrokBotDataDir("win32", { APPDATA: "   " }, "C:\\Users\\alice")).toBe(
      "C:\\Users\\alice\\AppData\\Roaming\\Grok Bot",
    );
  });

  it("resolves Linux path from XDG_CONFIG_HOME or falls back to ~/.config", () => {
    expect(
      defaultGrokBotDataDir("linux", { XDG_CONFIG_HOME: "/home/alice/.xdg" }, "/home/alice"),
    ).toBe("/home/alice/.xdg/Grok Bot");

    expect(defaultGrokBotDataDir("linux", {}, "/home/alice")).toBe(
      "/home/alice/.config/Grok Bot",
    );

    expect(defaultGrokBotDataDir("linux", { XDG_CONFIG_HOME: "" }, "/home/alice")).toBe(
      "/home/alice/.config/Grok Bot",
    );

    expect(defaultGrokBotDataDir("linux", { XDG_CONFIG_HOME: "   " }, "/home/alice")).toBe(
      "/home/alice/.config/Grok Bot",
    );
  });

  it("derives persistenceDirForDataDir and DEFAULT_PERSISTENCE_DIR from defaultGrokBotDataDir", () => {
    expect(persistenceDirForDataDir("/custom/grok-bot")).toBe(
      join("/custom/grok-bot", "sand-client-persistence"),
    );
    expect(DEFAULT_PERSISTENCE_DIR).toBe(persistenceDirForDataDir(defaultGrokBotDataDir()));

    if (process.platform === "darwin") {
      expect(DEFAULT_PERSISTENCE_DIR).toBe(
        join(
          homedir(),
          "Library",
          "Application Support",
          "Grok Bot",
          "sand-client-persistence",
        ),
      );
    }
  });
});

describe("decodeSliceName", () => {
  it("decodes a roster slice filename to its full key", () => {
    const key = "sand.client.slice.account.acct-001.roster.last-roster";
    const fileName = encodeSliceName(key);
    expect(decodeSliceName(fileName)).toBe(key);
  });

  it("decodes all RFC 4648 byte-length alignments (0..4 mod 5) and UTF-8", () => {
    const samples = ["a", "ab", "abc", "abcd", "abcde", "sand", "bot-λ"];
    for (const sample of samples) {
      expect(decodeSliceName(encodeSliceName(sample))).toBe(sample);
    }
  });

  it("returns null for invalid filenames", () => {
    const valid = encodeSliceName("sand.client.slice.account.a.roster.last-roster");
    const cases = [
      "",
      ".blob",
      valid.slice(0, -5), // missing .blob
      `${valid.slice(0, -5)}.json`,
      `${valid.slice(0, -5)}.BLOB`,
      valid.toUpperCase().replace(".BLOB", ".blob"), // uppercase base32
      "mzxw6===.blob", // padding not allowed
      "onqw4za=.blob", // single pad char
      "a0b1c8d9.blob", // digits outside [2-7]
      "bad-char.blob",
      "dir/onqw4za.blob",
      "a.blob", // len % 8 === 1 (impossible)
      "aaa.blob", // len % 8 === 3 (impossible)
      "aaaaaa.blob", // len % 8 === 6 (impossible)
      "ab.blob", // non-zero trailing padding bits
      "74.blob", // valid base32 for [0xff], invalid UTF-8
    ];

    for (const badName of cases) {
      expect(decodeSliceName(badName), `expected null for ${badName}`).toBeNull();
    }
  });
});

describe("findSlices", () => {
  it("returns only matching .blob files and skips non-files and invalid names", async () => {
    const dir = await makeTempDir();
    const rosterKey = "sand.client.slice.account.acct-1.roster.last-roster";
    const otherKey = "sand.client.slice.account.acct-1.other.slice";

    await writeFile(join(dir, encodeSliceName(rosterKey)), "{}");
    await writeFile(join(dir, encodeSliceName(otherKey)), "{}");
    await writeFile(join(dir, "not-base32.blob"), "{}");
    await writeFile(join(dir, "notes.txt"), "x");
    await mkdir(join(dir, encodeSliceName("sand.client.slice.account.dir.roster.last-roster")));

    const slices = await findSlices(dir, (key) => key.endsWith(".roster.last-roster"));
    expect(slices).toHaveLength(1);
    expect(slices[0]?.key).toBe(rosterKey);
    expect(slices[0]?.fileName).toBe(encodeSliceName(rosterKey));
    expect(slices[0]?.filePath).toBe(join(dir, encodeSliceName(rosterKey)));
    expect(typeof slices[0]?.mtimeNs).toBe("bigint");
  });
});
