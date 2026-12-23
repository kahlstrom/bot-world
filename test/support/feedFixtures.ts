import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TextEncoder } from "node:util";
import { encodeBase32 } from "../../src/feed/base32.ts";
import { encodeKblobName } from "../../src/feed/persistence.ts";

const UTF8_ENCODER = new TextEncoder();

/** Encodes a slice key to its lowercase unpadded RFC 4648 base32 `.blob` filename. */
export function encodeSliceName(key: string): string {
  return `${encodeBase32(UTF8_ENCODER.encode(key))}.blob`;
}

/** Creates a temp-directory factory and matching cleanup callback for tests. */
export function createTempDirTracker(prefix: string): {
  makeTempDir: () => Promise<string>;
  cleanup: () => Promise<void>;
} {
  const dirs: string[] = [];

  return {
    async makeTempDir(): Promise<string> {
      const dir = await mkdtemp(join(tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    async cleanup(): Promise<void> {
      while (dirs.length > 0) {
        const dir = dirs.pop();
        if (dir !== undefined) {
          await rm(dir, { recursive: true, force: true });
        }
      }
    },
  };
}

/** Writes a synthetic `.blob` slice file into `dir`, optionally pinning its mtime. */
export async function writeSlice(
  dir: string,
  key: string,
  payload: unknown,
  mtimeSeconds?: number,
): Promise<string> {
  const filePath = join(dir, encodeSliceName(key));
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  await writeFile(filePath, raw, "utf8");
  if (mtimeSeconds !== undefined) {
    await utimes(filePath, mtimeSeconds, mtimeSeconds);
  }
  return filePath;
}

/**
 * Writes a synthetic `.kblob` slice file into `dir` (`"<key>"\n<payload>`),
 * using `base32(sha256(key)).kblob` unless `fileName` is overridden,
 * optionally pinning its mtime.
 */
export async function writeKblobSlice(
  dir: string,
  key: string,
  payload: unknown,
  mtimeSeconds?: number,
  fileName?: string,
): Promise<string> {
  const filePath = join(dir, fileName ?? encodeKblobName(key));
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const raw = `${JSON.stringify(key)}\n${body}`;
  await writeFile(filePath, raw, "utf8");
  if (mtimeSeconds !== undefined) {
    await utimes(filePath, mtimeSeconds, mtimeSeconds);
  }
  return filePath;
}

function collectDeepKeysAndStrings(
  value: unknown,
  keys: string[] = [],
  strings: string[] = [],
): { keys: string[]; strings: string[] } {
  if (typeof value === "string") {
    strings.push(value);
    return { keys, strings };
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectDeepKeysAndStrings(item, keys, strings);
    }
    return { keys, strings };
  }
  if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      keys.push(k);
      collectDeepKeysAndStrings(v, keys, strings);
    }
  }
  return { keys, strings };
}

/** Deep-scans `value` and returns any forbidden keys or leaked sentinel strings. */
export function findLeakedText(
  value: unknown,
  forbiddenKeys: ReadonlySet<string>,
  secretSentinel: string,
): string[] {
  const { keys, strings } = collectDeepKeysAndStrings(value);
  const violations: string[] = [];
  for (const key of keys) {
    if (forbiddenKeys.has(key)) {
      violations.push(`forbidden key: ${key}`);
    }
  }
  for (const str of strings) {
    if (str.includes(secretSentinel)) {
      violations.push(`leaked secret sentinel in string`);
    }
  }
  return violations;
}
