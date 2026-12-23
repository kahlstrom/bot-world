import { Buffer } from "node:buffer";
import * as fsPromises from "node:fs/promises";
import { chmod, mkdir, stat, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PERSISTENCE_DIR,
  createFeedSliceCache,
  decodeSliceName,
  defaultGrokBotDataDir,
  encodeKblobName,
  extractAccountId,
  findActiveAccountSlices,
  findSlices,
  persistenceDirForDataDir,
  pickActiveAccount,
  pickNewestSlice,
  readSlicePayload,
  replicaSliceKey,
} from "./persistence.ts";
import {
  createTempDirTracker,
  encodeSliceName,
  writeKblobSlice,
  writeSlice,
} from "../../test/support/feedFixtures.ts";

vi.mock("node:fs/promises", { spy: true });

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-persistence-");
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup();
});

interface RecordedRead {
  readonly position: number;
  readonly length: number;
  readonly bytesRead: number;
  readonly bytes: Buffer;
}

async function installOpenReadSpy(): Promise<{
  readonly openedPaths: string[];
  readonly readsByPath: Map<string, RecordedRead[]>;
}> {
  const actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const openedPaths: string[] = [];
  const readsByPath = new Map<string, RecordedRead[]>();

  vi.mocked(fsPromises.open).mockImplementation(async (pathLike, flags, mode) => {
    const filePath = String(pathLike);
    openedPaths.push(filePath);
    const handle = await actualFs.open(pathLike, flags, mode);
    const originalRead = handle.read.bind(handle);
    vi.spyOn(handle, "read").mockImplementation(async (...args: unknown[]) => {
      const result = await Reflect.apply(originalRead, handle, args);
      const buffer = args[0];
      const offset = typeof args[1] === "number" ? args[1] : 0;
      const length = typeof args[2] === "number" ? args[2] : 0;
      const position = typeof args[3] === "number" ? args[3] : -1;
      if (Buffer.isBuffer(buffer)) {
        const list = readsByPath.get(filePath) ?? [];
        list.push({
          position,
          length,
          bytesRead: result.bytesRead,
          bytes: Buffer.from(buffer.subarray(offset, offset + result.bytesRead)),
        });
        readsByPath.set(filePath, list);
      }
      return result;
    });
    return handle;
  });

  return { openedPaths, readsByPath };
}

function pickBotIdSortingBefore(accountId: string, otherKey: string): string {
  const otherName = encodeKblobName(otherKey);
  for (let i = 0; i < 1000; i += 1) {
    const candidate = `bot-roster-only-${i}`;
    if (encodeKblobName(replicaSliceKey(accountId, candidate)) < otherName) {
      return candidate;
    }
  }
  throw new Error("Could not find a synthetic bot id whose kblob hash sorts earlier");
}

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
    expect(slices[0]?.format).toBe("blob");
    expect(slices[0]?.fileName).toBe(encodeSliceName(rosterKey));
    expect(slices[0]?.filePath).toBe(join(dir, encodeSliceName(rosterKey)));
    expect(typeof slices[0]?.mtimeNs).toBe("bigint");
  });

  it("discovers both .blob and .kblob slices, ignores malformed .kblob headers, and preserves mtimes", async () => {
    const dir = await makeTempDir();
    const blobKey = "sand.client.slice.account.acct-1.roster.last-roster";
    const kblobKey = "sand.client.slice.account.acct-2.roster.last-roster";
    const customNameKey = "sand.client.slice.account.acct-3.roster.last-roster";

    const blobPath = await writeSlice(dir, blobKey, { schemaVersion: 4, value: { rows: [] } }, 1_700_000_100);
    const kblobPath = await writeKblobSlice(
      dir,
      kblobKey,
      { schemaVersion: 4, value: { rows: [] } },
      1_700_000_200,
    );
    const customPath = await writeKblobSlice(
      dir,
      customNameKey,
      { schemaVersion: 4, value: { rows: [] } },
      1_700_000_300,
      "arbitrary-hash-name.kblob",
    );

    // Malformed .kblob files that must all be ignored cleanly.
    await writeFile(join(dir, "empty.kblob"), "");
    await writeFile(join(dir, "no-newline.kblob"), JSON.stringify(kblobKey));
    await writeFile(join(dir, "non-json.kblob"), "not-a-json-string\n{}");
    await writeFile(join(dir, "object-header.kblob"), '{"key":"x"}\n{}');
    await writeFile(join(dir, "number-header.kblob"), "123\n{}");
    await writeFile(join(dir, "empty-string.kblob"), '""\n{}');
    await writeFile(join(dir, "leading-space.kblob"), ` ${JSON.stringify(kblobKey)}\n{}`);
    await writeFile(join(dir, "bad-utf8.kblob"), Buffer.from([0x22, 0xff, 0xfe, 0x22, 0x0a, 0x7b, 0x7d]));
    await writeFile(join(dir, "oversized.kblob"), `"${"a".repeat(20_000)}"\n{}`);
    await writeFile(join(dir, ".kblob"), `${JSON.stringify(kblobKey)}\n{}`);
    await mkdir(join(dir, "subdir.kblob"));

    const beforeMtimes = await Promise.all(
      [blobPath, kblobPath, customPath].map(async (p) => (await stat(p, { bigint: true })).mtimeNs),
    );

    const slices = await findSlices(dir, (key) => key.endsWith(".roster.last-roster"));
    const byKey = new Map(slices.map((s) => [s.key, s]));

    expect(Array.from(byKey.keys()).sort()).toEqual([blobKey, kblobKey, customNameKey]);
    expect(byKey.get(blobKey)?.format).toBe("blob");
    expect(byKey.get(kblobKey)?.format).toBe("kblob");
    expect(byKey.get(kblobKey)?.fileName).toBe(encodeKblobName(kblobKey));
    expect(byKey.get(customNameKey)?.format).toBe("kblob");
    expect(byKey.get(customNameKey)?.fileName).toBe("arbitrary-hash-name.kblob");

    // Payload reads strip header only for .kblob and leave .blob intact.
    const blobSlice = byKey.get(blobKey);
    const kblobSlice = byKey.get(kblobKey);
    if (blobSlice === undefined || kblobSlice === undefined) {
      throw new Error("Expected both blob and kblob slices");
    }
    expect(JSON.parse(await readSlicePayload(blobSlice))).toEqual({
      schemaVersion: 4,
      value: { rows: [] },
    });
    expect(JSON.parse(await readSlicePayload(kblobSlice))).toEqual({
      schemaVersion: 4,
      value: { rows: [] },
    });

    // Strictly read-only: mtimes untouched.
    const afterMtimes = await Promise.all(
      [blobPath, kblobPath, customPath].map(async (p) => (await stat(p, { bigint: true })).mtimeNs),
    );
    expect(afterMtimes).toEqual(beforeMtimes);
  });

  it("rejects malformed kblob headers on payload read without leaking file contents", async () => {
    const dir = await makeTempDir();
    const key = "sand.client.slice.account.acct-1.roster.last-roster";
    const filePath = await writeKblobSlice(dir, key, { schemaVersion: 4, value: { rows: [] } }, 1_700_000_100);
    const [slice] = await findSlices(dir, (k) => k === key);
    if (slice === undefined) {
      throw new Error("Expected discovered kblob slice");
    }

    await writeFile(filePath, "corrupted-secret-body-without-header", "utf8");
    await utimes(filePath, 1_700_000_100, 1_700_000_100);

    const err = await readSlicePayload(slice).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    if (!(err instanceof Error)) {
      throw new Error("Expected readSlicePayload to reject");
    }
    expect(err.message).toMatch(/Invalid kblob header/i);
    expect(err.message).not.toContain("corrupted-secret-body");
  });
});

describe("account extraction, encodeKblobName, and active-account selection", () => {
  it("encodes .kblob filenames as lowercase unpadded base32(sha256(key)).kblob", () => {
    const name1 = encodeKblobName("sand.client.slice.account.acct-1.roster.last-roster");
    const name2 = encodeKblobName("sand.client.slice.account.acct-2.roster.last-roster");
    expect(name1).toMatch(/^[a-z2-7]{52}\.kblob$/);
    expect(name2).toMatch(/^[a-z2-7]{52}\.kblob$/);
    expect(name1).not.toBe(name2);
    expect(encodeKblobName("sand.client.slice.account.acct-1.roster.last-roster")).toBe(name1);
  });

  it("extracts account ids only from sand.client.slice.account.<acct>.<...> keys", () => {
    expect(extractAccountId("sand.client.slice.account.acct-001.roster.last-roster")).toBe("acct-001");
    expect(extractAccountId("sand.client.slice.account.user_42.transcript.replicas.bot-1")).toBe("user_42");
    expect(extractAccountId("sand.client.slice.client-meta.account-slot")).toBeNull();
    expect(extractAccountId("weekly-usage.cache")).toBeNull();
    expect(extractAccountId("sand.client.slice.account..roster.last-roster")).toBeNull();
    expect(extractAccountId("sand.client.slice.account.acct-1.")).toBeNull();
    expect(extractAccountId("sand.client.slice.account.acct-1")).toBeNull();
  });

  it("picks the active account by newest mtime, ignores non-account slices, and breaks ties deterministically", () => {
    const slices = [
      {
        fileName: "a.blob",
        filePath: "/tmp/a.blob",
        key: "sand.client.slice.account.acct-old.roster.last-roster",
        format: "blob" as const,
        mtimeNs: 100n,
      },
      {
        fileName: "b.kblob",
        filePath: "/tmp/b.kblob",
        key: "sand.client.slice.account.acct-new.other.slice",
        format: "kblob" as const,
        mtimeNs: 200n,
      },
      {
        fileName: "meta.blob",
        filePath: "/tmp/meta.blob",
        key: "sand.client.slice.client-meta.account-slot",
        format: "blob" as const,
        mtimeNs: 999n,
      },
    ];
    expect(pickActiveAccount(slices)).toBe("acct-new");

    // Exact tie is broken deterministically regardless of slice order.
    const tiedA = {
      fileName: "z.blob",
      filePath: "/tmp/z.blob",
      key: "sand.client.slice.account.acct-alpha.roster.last-roster",
      format: "blob" as const,
      mtimeNs: 500n,
    };
    const tiedB = {
      fileName: "a.kblob",
      filePath: "/tmp/a.kblob",
      key: "sand.client.slice.account.acct-beta.roster.last-roster",
      format: "kblob" as const,
      mtimeNs: 500n,
    };
    expect(pickActiveAccount([tiedA, tiedB])).toBe("acct-beta");
    expect(pickActiveAccount([tiedB, tiedA])).toBe("acct-beta");
    expect(pickActiveAccount([])).toBeNull();
  });

  it("breaks pickNewestSlice exact mtime ties deterministically (kblob over blob, then fileName)", () => {
    const blobSlice = {
      fileName: "zzz.blob",
      filePath: "/tmp/zzz.blob",
      key: "sand.client.slice.account.acct-1.roster.last-roster",
      format: "blob" as const,
      mtimeNs: 500n,
    };
    const kblobSlice = {
      fileName: "aaa.kblob",
      filePath: "/tmp/aaa.kblob",
      key: "sand.client.slice.account.acct-1.roster.last-roster",
      format: "kblob" as const,
      mtimeNs: 500n,
    };
    expect(pickNewestSlice([blobSlice, kblobSlice])).toBe(kblobSlice);
    expect(pickNewestSlice([kblobSlice, blobSlice])).toBe(kblobSlice);
  });
});

describe("kblob header privacy, deferred errors, and roster-only active-account voting", () => {
  it("reads kblob headers strictly up to the first newline (zero payload bytes) and caches roster-only keys as skipped", async () => {
    const dir = await makeTempDir();
    const accountId = "acct-kblob-only";
    const rosterKey = `sand.client.slice.account.${accountId}.roster.last-roster`;
    const rosterOnlyBotId = pickBotIdSortingBefore(accountId, rosterKey);
    const rosterOnlyKey = replicaSliceKey(accountId, rosterOnlyBotId);
    const secretPayload = '{"schemaVersion":1,"value":{"entries":[{"text":"NEVER_READ_PAST_NEWLINE"}]}}';

    expect(encodeKblobName(rosterOnlyKey) < encodeKblobName(rosterKey)).toBe(true);

    const rosterPath = await writeKblobSlice(
      dir,
      rosterKey,
      { schemaVersion: 4, value: { rows: [] } },
      1_700_000_100,
    );
    const rosterOnlyPath = await writeKblobSlice(
      dir,
      rosterOnlyKey,
      secretPayload,
      1_700_000_200,
    );
    // Also place a custom-named (non-hash) roster-only kblob sorting after the standard
    // hash so rosterOnlyPath is visited first on poll 1, while verifying path+mtime caching.
    const customPrivateBotId = "bot-custom-name-private";
    const customPrivateKey = replicaSliceKey(accountId, customPrivateBotId);
    const customPrivateName = "zzz-custom-private.kblob";
    expect(encodeKblobName(rosterOnlyKey) < customPrivateName).toBe(true);
    const customPrivatePath = await writeKblobSlice(
      dir,
      customPrivateKey,
      secretPayload,
      1_700_000_150,
      customPrivateName,
    );

    const cache = createFeedSliceCache();
    const privacy = { rosterOnly: new Set([rosterOnlyBotId, customPrivateBotId]) };
    const { openedPaths, readsByPath } = await installOpenReadSpy();

    // First poll: roster-only kblob sorts before roster kblob, so its header is read once,
    // strictly byte-by-byte up to the first '\n' with zero payload bytes read.
    const first = await findActiveAccountSlices(
      dir,
      (key, active) => active !== null && key === `sand.client.slice.account.${active}.roster.last-roster`,
      { cache, privacy },
    );

    expect(first.activeAccount).toBe(accountId);
    expect(first.slices.map((s) => s.filePath)).toEqual([rosterPath]);

    for (const [targetPath, targetKey] of [
      [rosterOnlyPath, rosterOnlyKey],
      [customPrivatePath, customPrivateKey],
    ] as const) {
      const expectedHeaderLine = `${JSON.stringify(targetKey)}\n`;
      const expectedByteLen = Buffer.byteLength(expectedHeaderLine, "utf8");
      const reads = readsByPath.get(targetPath) ?? [];
      expect(reads.length).toBeGreaterThan(0);
      for (const read of reads) {
        expect(read.length).toBe(1);
        expect(read.position + read.bytesRead).toBeLessThanOrEqual(expectedByteLen);
      }
      const allBytesRead = Buffer.concat(reads.map((r) => r.bytes)).toString("utf8");
      expect(allBytesRead).toBe(expectedHeaderLine);
      expect(allBytesRead).not.toContain("NEVER_READ_PAST_NEWLINE");
      expect(allBytesRead).not.toContain("{");
      expect(cache.kblobKeys.get(targetPath)?.value).toEqual({
        status: "skipped",
        key: targetKey,
      });
    }

    // Bump the standard-hashed roster-only file's mtime; on poll 2 it must be skipped by name
    // BEFORE opening, and the custom-named one must be skipped via its cached (path + mtime).
    await utimes(rosterOnlyPath, 1_700_000_300, 1_700_000_300);
    openedPaths.length = 0;
    readsByPath.clear();

    const second = await findActiveAccountSlices(
      dir,
      (key, active) => active !== null && key === `sand.client.slice.account.${active}.roster.last-roster`,
      { cache, privacy },
    );

    expect(second.activeAccount).toBe(accountId);
    expect(second.slices.map((s) => s.filePath)).toEqual([rosterPath]);
    expect(openedPaths).not.toContain(rosterOnlyPath);
    expect(openedPaths).not.toContain(customPrivatePath);
    expect(readsByPath.get(rosterOnlyPath)).toBeUndefined();
    expect(readsByPath.get(customPrivatePath)).toBeUndefined();
  });

  it("defers kblob EACCES errors and throws unless cached keys prove the file belongs to another account", async () => {
    const dir = await makeTempDir();
    const oldRosterKey = "sand.client.slice.account.acct-old.roster.last-roster";
    const activeRosterKey = "sand.client.slice.account.acct-active.roster.last-roster";

    const oldKblobPath = await writeKblobSlice(
      dir,
      oldRosterKey,
      { schemaVersion: 4, value: { rows: [] } },
      1_700_000_100,
    );
    const activeKblobPath = await writeKblobSlice(
      dir,
      activeRosterKey,
      { schemaVersion: 4, value: { rows: [] } },
      1_700_000_500,
    );

    // Uncached unreadable newest active-account kblob must throw EACCES instead of falling back to acct-old.
    await chmod(activeKblobPath, 0o000);
    try {
      await expect(
        findActiveAccountSlices(
          dir,
          (key, active) => active !== null && key === `sand.client.slice.account.${active}.roster.last-roster`,
        ),
      ).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      await chmod(activeKblobPath, 0o600);
    }

    // Warm the cache with both accounts readable.
    const cache = createFeedSliceCache();
    const warmed = await findActiveAccountSlices(
      dir,
      (key, active) => active !== null && key === `sand.client.slice.account.${active}.roster.last-roster`,
      { cache },
    );
    expect(warmed.activeAccount).toBe("acct-active");

    // If the older account's kblob gets a newer mtime (still older than acct-active) and EACCES,
    // the cached key proves it belongs to another account, so active-account lookup succeeds.
    await utimes(oldKblobPath, 1_700_000_200, 1_700_000_200);
    await chmod(oldKblobPath, 0o000);
    try {
      const stillActive = await findActiveAccountSlices(
        dir,
        (key, active) => active !== null && key === `sand.client.slice.account.${active}.roster.last-roster`,
        { cache },
      );
      expect(stillActive.activeAccount).toBe("acct-active");
      expect(stillActive.slices.map((s) => s.key)).toEqual([activeRosterKey]);
    } finally {
      await chmod(oldKblobPath, 0o600);
    }

    // If the active account's kblob gets a new mtime and EACCES, it must throw EACCES.
    await utimes(activeKblobPath, 1_700_000_600, 1_700_000_600);
    await chmod(activeKblobPath, 0o000);
    try {
      await expect(
        findActiveAccountSlices(
          dir,
          (key, active) => active !== null && key === `sand.client.slice.account.${active}.roster.last-roster`,
          { cache },
        ),
      ).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      await chmod(activeKblobPath, 0o600);
    }
  });

  it("ignores EACCES on a roster-only kblob sorting before its account's other kblobs and counts its stat mtime", async () => {
    const dir = await makeTempDir();
    const activeAccount = "acct-active";
    const rosterKey = `sand.client.slice.account.${activeAccount}.roster.last-roster`;
    const rosterOnlyBotId = pickBotIdSortingBefore(activeAccount, rosterKey);
    const rosterOnlyKey = replicaSliceKey(activeAccount, rosterOnlyBotId);

    await writeSlice(
      dir,
      "sand.client.slice.account.acct-old.roster.last-roster",
      { schemaVersion: 4, value: { rows: [] } },
      1_700_000_500,
    );
    await writeKblobSlice(
      dir,
      rosterKey,
      { schemaVersion: 4, value: { rows: [] } },
      1_700_000_100,
    );
    const privateKblobPath = await writeKblobSlice(
      dir,
      rosterOnlyKey,
      '{"secret":"unreadable"}',
      1_700_000_900,
    );
    await chmod(privateKblobPath, 0o000);

    try {
      const cache = createFeedSliceCache();
      const result = await findActiveAccountSlices(
        dir,
        (key, active) => active !== null && key === `sand.client.slice.account.${active}.roster.last-roster`,
        { cache, privacy: { rosterOnly: new Set([rosterOnlyBotId]) } },
      );

      expect(result.activeAccount).toBe(activeAccount);
      expect(result.slices.map((s) => s.key)).toEqual([rosterKey]);
      expect(cache.kblobKeys.get(privateKblobPath)?.value).toEqual({
        status: "skipped",
        key: rosterOnlyKey,
      });
    } finally {
      await chmod(privateKblobPath, 0o600);
    }
  });

  it("counts roster-only .blob and forbidden .kblob mtimes in the active-account vote without opening or returning them", async () => {
    const dir = await makeTempDir();
    const privateBotId = "bot-notebook-vote";
    const privacy = { rosterOnly: new Set([privateBotId]) };

    // Case 1: Roster-only .blob has the newest mtime while acct-old has a newer non-private slice.
    await writeSlice(
      dir,
      "sand.client.slice.account.acct-old.roster.last-roster",
      { schemaVersion: 4, value: { rows: [] } },
      1_700_000_500,
    );
    const activeBlobRosterKey = "sand.client.slice.account.acct-blob-winner.roster.last-roster";
    await writeSlice(
      dir,
      activeBlobRosterKey,
      { schemaVersion: 4, value: { rows: [] } },
      1_700_000_100,
    );
    const privateBlobPath = await writeSlice(
      dir,
      replicaSliceKey("acct-blob-winner", privateBotId),
      "{invalid-private-blob-content",
      1_700_000_900,
    );
    await chmod(privateBlobPath, 0o000);

    const { openedPaths } = await installOpenReadSpy();
    try {
      const blobVote = await findActiveAccountSlices(
        dir,
        (key, active) => active !== null && key.startsWith(`sand.client.slice.account.${active}.`),
        { privacy },
      );
      expect(blobVote.activeAccount).toBe("acct-blob-winner");
      expect(blobVote.slices.map((s) => s.key)).toEqual([activeBlobRosterKey]);
      expect(openedPaths).not.toContain(privateBlobPath);
    } finally {
      await chmod(privateBlobPath, 0o600);
    }

    // Case 2: Forbidden roster-only .kblob (account known from .blob roster) has an even newer mtime.
    const kblobWinnerRosterKey = "sand.client.slice.account.acct-kblob-winner.roster.last-roster";
    await writeSlice(
      dir,
      kblobWinnerRosterKey,
      { schemaVersion: 4, value: { rows: [] } },
      1_700_000_200,
    );
    const privateKblobPath = await writeKblobSlice(
      dir,
      replicaSliceKey("acct-kblob-winner", privateBotId),
      "{invalid-private-kblob-content",
      1_700_001_200,
    );
    await chmod(privateKblobPath, 0o000);
    openedPaths.length = 0;

    try {
      const kblobVote = await findActiveAccountSlices(
        dir,
        (key, active) => active !== null && key.startsWith(`sand.client.slice.account.${active}.`),
        { privacy },
      );
      expect(kblobVote.activeAccount).toBe("acct-kblob-winner");
      expect(kblobVote.slices.map((s) => s.key)).toEqual([kblobWinnerRosterKey]);
      expect(openedPaths).not.toContain(privateKblobPath);
    } finally {
      await chmod(privateKblobPath, 0o600);
    }
  });
});
