import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { open, readdir, readFile, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import { TextDecoder } from "node:util";
import { BASE32_ALPHABET, encodeBase32 } from "./base32.ts";
import { parseJsonObject } from "./parse.ts";
import type { CachedKblobKeyEntry, FeedSliceCache, PrivacyPolicy, SliceFile } from "./types.ts";

const BLOB_SUFFIX = ".blob";
const KBLOB_SUFFIX = ".kblob";
const ACCOUNT_SLICE_PREFIX = "sand.client.slice.account.";
const TRANSCRIPT_REPLICA_MARKER = ".transcript.replicas.";
const GROK_BOT_APP_NAME = "Grok Bot";
const PERSISTENCE_SUBDIR = "sand-client-persistence";
const KBLOB_HEADER_INITIAL_BYTES = 256;
const MAX_KBLOB_HEADER_BYTES = 16 * 1024;
const NEWLINE_BYTE = 0x0a;
const QUOTE_BYTE = 0x22;

/** Creates an empty per-server slice metadata cache. */
export function createFeedSliceCache(): FeedSliceCache {
  return {
    roster: new Map(),
    activity: new Map(),
    usage: new Map(),
    kblobKeys: new Map(),
  };
}

const BASE32_VALUES: ReadonlyMap<string, number> = new Map(
  Array.from(BASE32_ALPHABET, (char, index) => [char, index]),
);
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/**
 * Computes the default Grok Bot desktop data directory for the given platform,
 * environment variables, and home directory.
 *
 * - macOS (`darwin`): `<homedir>/Library/Application Support/Grok Bot`
 * - Windows (`win32`): `<APPDATA>\Grok Bot` (fallback: `<homedir>\AppData\Roaming\Grok Bot`)
 * - Linux / other POSIX: `<XDG_CONFIG_HOME>/Grok Bot` or `<homedir>/.config/Grok Bot`
 */
export function defaultGrokBotDataDir(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
  homeDir: string = homedir(),
): string {
  if (platform === "darwin") {
    return posix.join(homeDir, "Library", "Application Support", GROK_BOT_APP_NAME);
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    if (appData !== undefined && appData.length > 0) {
      return win32.join(appData, GROK_BOT_APP_NAME);
    }
    return win32.join(homeDir, "AppData", "Roaming", GROK_BOT_APP_NAME);
  }
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome !== undefined && xdgConfigHome.length > 0) {
    return posix.join(xdgConfigHome, GROK_BOT_APP_NAME);
  }
  return posix.join(homeDir, ".config", GROK_BOT_APP_NAME);
}

/** Derives the `sand-client-persistence` directory from a Grok Bot data directory. */
export function persistenceDirForDataDir(dataDir: string): string {
  return join(dataDir, PERSISTENCE_SUBDIR);
}

/** Default Grok Bot desktop persistence cache directory for the current OS. */
export const DEFAULT_PERSISTENCE_DIR = persistenceDirForDataDir(defaultGrokBotDataDir());

/**
 * Decodes a `sand-client-persistence/*.blob` filename (lowercase RFC 4648
 * base32, unpadded, `.blob` suffix) to its UTF-8 slice key.
 * Returns `null` for any invalid name.
 */
export function decodeSliceName(fileName: string): string | null {
  if (!fileName.endsWith(BLOB_SUFFIX)) {
    return null;
  }
  const encoded = fileName.slice(0, -BLOB_SUFFIX.length);
  if (encoded.length === 0) {
    return null;
  }

  let bitBuffer = 0;
  let bitCount = 0;
  const bytes: number[] = [];

  for (const char of encoded) {
    const value = BASE32_VALUES.get(char);
    if (value === undefined) {
      return null;
    }
    bitBuffer = (bitBuffer << 5) | value;
    bitCount += 5;
    if (bitCount >= 8) {
      bitCount -= 8;
      bytes.push((bitBuffer >> bitCount) & 0xff);
      bitBuffer &= (1 << bitCount) - 1;
    }
  }

  // RFC 4648 unpadded base32 leaves 0..4 trailing zero bits; 5..7 means invalid length.
  if (bitCount >= 5 || bitBuffer !== 0) {
    return null;
  }

  try {
    return UTF8_DECODER.decode(Uint8Array.from(bytes));
  } catch {
    return null;
  }
}

/** Encodes a slice key to its hashed `.kblob` filename (`base32(sha256(key)).kblob`). */
export function encodeKblobName(key: string): string {
  const digest = createHash("sha256").update(key, "utf8").digest();
  return `${encodeBase32(digest)}${KBLOB_SUFFIX}`;
}

/** Builds an account-scoped slice key `sand.client.slice.account.<acct>.<subKey>`. */
export function accountSliceKey(accountId: string, subKey: string): string {
  return `${ACCOUNT_SLICE_PREFIX}${accountId}.${subKey}`;
}

/** Builds an account-scoped transcript replica slice key for `botId`. */
export function replicaSliceKey(accountId: string, botId: string): string {
  return accountSliceKey(accountId, `transcript.replicas.${botId}`);
}

/**
 * Extracts `<acct>` from an account-scoped slice key
 * `sand.client.slice.account.<acct>.<...>`. Returns `null` for non-account keys.
 */
export function extractAccountId(key: string): string | null {
  if (!key.startsWith(ACCOUNT_SLICE_PREFIX)) {
    return null;
  }
  const dotIndex = key.indexOf(".", ACCOUNT_SLICE_PREFIX.length);
  if (dotIndex <= ACCOUNT_SLICE_PREFIX.length || dotIndex >= key.length - 1) {
    return null;
  }
  return key.slice(ACCOUNT_SLICE_PREFIX.length, dotIndex);
}

/** Extracts `<botId>` from a `...transcript.replicas.<botId>` slice key. */
export function extractReplicaBotId(key: string): string | null {
  const markerIndex = key.lastIndexOf(TRANSCRIPT_REPLICA_MARKER);
  if (markerIndex <= 0) {
    return null;
  }
  const botId = key.slice(markerIndex + TRANSCRIPT_REPLICA_MARKER.length);
  return botId.length > 0 ? botId : null;
}

function isRosterOnlyReplicaKey(key: string, rosterOnly: ReadonlySet<string> | undefined): boolean {
  if (rosterOnly === undefined || rosterOnly.size === 0) {
    return false;
  }
  const botId = extractReplicaBotId(key);
  return botId !== null && rosterOnly.has(botId);
}

function isKblobFileName(fileName: string): boolean {
  return fileName.endsWith(KBLOB_SUFFIX) && fileName.length > KBLOB_SUFFIX.length;
}

function parseKblobHeaderBytes(headerBytes: Uint8Array): string | null {
  if (headerBytes.length < 2) {
    return null;
  }
  let headerText: string;
  try {
    headerText = UTF8_DECODER.decode(headerBytes);
  } catch {
    return null;
  }
  if (!headerText.startsWith("\"") || !headerText.endsWith("\"")) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(headerText);
  } catch {
    return null;
  }
  return typeof parsed === "string" && parsed.length > 0 ? parsed : null;
}

async function readKblobHeaderKey(filePath: string): Promise<string | null> {
  let handle: FileHandle | null = null;
  try {
    handle = await open(filePath, "r");
    let buffer = Buffer.alloc(KBLOB_HEADER_INITIAL_BYTES);
    let totalRead = 0;

    while (totalRead < MAX_KBLOB_HEADER_BYTES) {
      if (totalRead === buffer.length) {
        const nextSize = Math.min(buffer.length * 2, MAX_KBLOB_HEADER_BYTES);
        const expanded = Buffer.alloc(nextSize);
        buffer.copy(expanded, 0, 0, totalRead);
        buffer = expanded;
      }
      // Read 1 byte at a time so no byte past the header newline is ever read.
      const { bytesRead } = await handle.read(buffer, totalRead, 1, totalRead);
      if (bytesRead === 0) {
        return null;
      }
      const byte = buffer[totalRead];
      if (totalRead === 0 && byte !== QUOTE_BYTE) {
        return null;
      }
      if (byte === NEWLINE_BYTE) {
        return parseKblobHeaderBytes(buffer.subarray(0, totalRead));
      }
      totalRead += 1;
    }

    return null;
  } finally {
    if (handle !== null) {
      try {
        await handle.close();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`Bot World kblob header close warning (${filePath}): ${message}\n`);
      }
    }
  }
}

/**
 * Reads the JSON payload text of a `.blob` or `.kblob` slice.
 * For `.kblob`, validates and strips the leading JSON-string header line up to `\n`.
 */
export async function readSlicePayload(slice: SliceFile): Promise<string> {
  if (slice.format === "blob") {
    return readFile(slice.filePath, "utf8");
  }
  const raw = await readFile(slice.filePath);
  const newlineIndex = raw.indexOf(NEWLINE_BYTE);
  if (newlineIndex <= 0 || parseKblobHeaderBytes(raw.subarray(0, newlineIndex)) === null) {
    throw new Error(`Invalid kblob header in slice (${slice.key})`);
  }
  return raw.subarray(newlineIndex + 1).toString("utf8");
}

export function isErrnoWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

/**
 * Picks the slice with the newest mtime, breaking ties deterministically
 * (preferring `.kblob` over `.blob`, then lexicographically by fileName).
 */
export function pickNewestSlice(slices: readonly [SliceFile, ...SliceFile[]]): SliceFile {
  let newest = slices[0];
  for (let i = 1; i < slices.length; i += 1) {
    const candidate = slices[i];
    if (candidate === undefined) continue;
    const candidateFormatRank = candidate.format === "kblob" ? 1 : 0;
    const newestFormatRank = newest.format === "kblob" ? 1 : 0;
    if (
      candidate.mtimeNs > newest.mtimeNs ||
      (candidate.mtimeNs === newest.mtimeNs &&
        (candidateFormatRank > newestFormatRank ||
          (candidateFormatRank === newestFormatRank && candidate.fileName > newest.fileName)))
    ) {
      newest = candidate;
    }
  }
  return newest;
}

interface AccountMtimeVote {
  readonly account: string;
  readonly mtimeNs: bigint;
}

/**
 * Deterministically picks the active account: the `<acct>` in
 * `sand.client.slice.account.<acct>.<...>` whose account-scoped slices have
 * the newest mtime, breaking ties lexicographically by account id.
 */
export function pickActiveAccount(
  slices: readonly SliceFile[],
  extraVotes: readonly AccountMtimeVote[] = [],
): string | null {
  const newestMtimeByAccount = new Map<string, bigint>();
  const record = (accountId: string, mtimeNs: bigint): void => {
    const existing = newestMtimeByAccount.get(accountId);
    if (existing === undefined || mtimeNs > existing) {
      newestMtimeByAccount.set(accountId, mtimeNs);
    }
  };

  for (const slice of slices) {
    const accountId = extractAccountId(slice.key);
    if (accountId !== null) {
      record(accountId, slice.mtimeNs);
    }
  }
  for (const vote of extraVotes) {
    record(vote.account, vote.mtimeNs);
  }

  let bestAccount: string | null = null;
  let bestMtimeNs: bigint | null = null;
  for (const [accountId, mtimeNs] of newestMtimeByAccount) {
    if (
      bestAccount === null ||
      bestMtimeNs === null ||
      mtimeNs > bestMtimeNs ||
      (mtimeNs === bestMtimeNs && accountId > bestAccount)
    ) {
      bestAccount = accountId;
      bestMtimeNs = mtimeNs;
    }
  }
  return bestAccount;
}

interface FindSlicesOptions {
  readonly cache?: FeedSliceCache | undefined;
  readonly privacy?: PrivacyPolicy | undefined;
}

interface FindActiveAccountSlicesOptions extends FindSlicesOptions {
  readonly includeNonAccount?: ((key: string) => boolean) | undefined;
}

interface ActiveAccountSlices {
  readonly activeAccount: string | null;
  readonly slices: SliceFile[];
}

interface DeferredBlobStatError {
  readonly key: string;
  readonly error: unknown;
}

interface DeferredKblobError {
  readonly entryName: string;
  readonly filePath: string;
  readonly mtimeNs: bigint | null;
  readonly cachedKey: string | null;
  readonly error: unknown;
}

interface ForbiddenKblobInfo {
  readonly accountId: string;
  readonly key: string;
}

function cachedKeyFromEntry(entry: CachedKblobKeyEntry | undefined): string | null {
  if (entry === undefined || entry.status === "invalid") {
    return null;
  }
  return entry.key;
}

function isKblobErrorExcludedByAccount(
  cachedKey: string | null,
  activeAccount: string | null,
  match: (key: string, activeAccount: string | null) => boolean,
): boolean {
  if (cachedKey === null) {
    return false;
  }
  const cachedAccount = extractAccountId(cachedKey);
  if (cachedAccount !== null) {
    return activeAccount !== null && cachedAccount !== activeAccount;
  }
  return !match(cachedKey, activeAccount);
}

async function statRosterOnlyFileMtime(filePath: string): Promise<bigint | null> {
  try {
    const info = await stat(filePath, { bigint: true });
    return info.isFile() ? info.mtimeNs : null;
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT") || isErrnoWithCode(error, "ELOOP")) {
      return null;
    }
    throw error;
  }
}

function writeKblobCacheEntry(
  cache: FeedSliceCache | undefined,
  filePath: string,
  mtimeNs: bigint,
  nextEntry: CachedKblobKeyEntry,
): void {
  if (cache === undefined) {
    return;
  }
  const existing = cache.kblobKeys.get(filePath);
  if (
    existing === undefined ||
    existing.mtimeNs !== mtimeNs ||
    existing.value.status !== nextEntry.status
  ) {
    cache.kblobKeys.set(filePath, { mtimeNs, value: nextEntry });
  }
}

async function scanSlices(
  dir: string,
  match: (key: string) => boolean,
  options: FindSlicesOptions & {
    readonly deferErrors: boolean;
    readonly collectAccountMtimes: boolean;
  },
): Promise<{
  readonly slices: SliceFile[];
  readonly accountVotes: AccountMtimeVote[];
  readonly deferredBlobErrors: DeferredBlobStatError[];
  readonly deferredKblobErrors: DeferredKblobError[];
}> {
  const entries = await readdir(dir, { withFileTypes: true });
  const rosterOnly = options.privacy?.rosterOnly;
  const cache = options.cache;

  const blobEntries: { readonly entryName: string; readonly key: string }[] = [];
  const kblobNames: string[] = [];

  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) {
      continue;
    }
    if (entry.name.endsWith(BLOB_SUFFIX)) {
      const key = decodeSliceName(entry.name);
      if (key !== null) {
        blobEntries.push({ entryName: entry.name, key });
      }
      continue;
    }
    if (isKblobFileName(entry.name)) {
      kblobNames.push(entry.name);
    }
  }

  kblobNames.sort();

  const knownAccounts = new Set<string>();
  const forbiddenKblobNames = new Map<string, ForbiddenKblobInfo>();
  const recordKnownAccount = (accountId: string): void => {
    if (knownAccounts.has(accountId)) {
      return;
    }
    knownAccounts.add(accountId);
    if (rosterOnly !== undefined && rosterOnly.size > 0) {
      for (const botId of rosterOnly) {
        const replicaKey = replicaSliceKey(accountId, botId);
        forbiddenKblobNames.set(encodeKblobName(replicaKey), { accountId, key: replicaKey });
      }
    }
  };

  if (cache !== undefined) {
    for (const cached of cache.kblobKeys.values()) {
      const cachedKey = cachedKeyFromEntry(cached.value);
      if (cachedKey !== null) {
        const accountId = extractAccountId(cachedKey);
        if (accountId !== null) {
          recordKnownAccount(accountId);
        }
      }
    }
  }

  for (const blob of blobEntries) {
    const accountId = extractAccountId(blob.key);
    if (accountId !== null) {
      recordKnownAccount(accountId);
    }
  }

  const slices: SliceFile[] = [];
  const accountVotes: AccountMtimeVote[] = [];
  const deferredBlobErrors: DeferredBlobStatError[] = [];

  const recordRosterOnlyKblob = (
    filePath: string,
    mtimeNs: bigint,
    key: string,
    accountId: string | null,
  ): void => {
    if (options.collectAccountMtimes && accountId !== null) {
      accountVotes.push({ account: accountId, mtimeNs });
    }
    writeKblobCacheEntry(cache, filePath, mtimeNs, { status: "skipped", key });
  };

  for (const { entryName, key } of blobEntries) {
    if (isRosterOnlyReplicaKey(key, rosterOnly)) {
      if (options.collectAccountMtimes) {
        const accountId = extractAccountId(key);
        if (accountId !== null) {
          const mtimeNs = await statRosterOnlyFileMtime(join(dir, entryName));
          if (mtimeNs !== null) {
            accountVotes.push({ account: accountId, mtimeNs });
          }
        }
      }
      continue;
    }

    if (!match(key)) {
      continue;
    }

    const filePath = join(dir, entryName);
    try {
      const info = await stat(filePath, { bigint: true });
      if (!info.isFile()) {
        continue;
      }
      slices.push({
        fileName: entryName,
        filePath,
        key,
        format: "blob",
        mtimeNs: info.mtimeNs,
      });
    } catch (error) {
      if (isErrnoWithCode(error, "ENOENT")) {
        continue;
      }
      if (options.deferErrors) {
        deferredBlobErrors.push({ key, error });
        continue;
      }
      throw error;
    }
  }

  const seenKblobPaths = new Set<string>();
  const rawDeferredKblobErrors: DeferredKblobError[] = [];

  for (const entryName of kblobNames) {
    const filePath = join(dir, entryName);
    const forbidden = forbiddenKblobNames.get(entryName);
    if (forbidden !== undefined) {
      seenKblobPaths.add(filePath);
      if (options.collectAccountMtimes) {
        const mtimeNs = await statRosterOnlyFileMtime(filePath);
        if (mtimeNs !== null) {
          recordRosterOnlyKblob(filePath, mtimeNs, forbidden.key, forbidden.accountId);
        }
      }
      continue;
    }

    const cached = cache?.kblobKeys.get(filePath);
    const cachedKey = cachedKeyFromEntry(cached?.value);

    let info;
    try {
      info = await stat(filePath, { bigint: true });
    } catch (error) {
      if (isErrnoWithCode(error, "ENOENT")) {
        continue;
      }
      seenKblobPaths.add(filePath);
      rawDeferredKblobErrors.push({
        entryName,
        filePath,
        mtimeNs: null,
        cachedKey,
        error,
      });
      continue;
    }
    if (!info.isFile()) {
      continue;
    }

    let key: string | null;
    if (cached !== undefined && cached.mtimeNs === info.mtimeNs) {
      key = cachedKey;
    } else {
      try {
        key = await readKblobHeaderKey(filePath);
      } catch (error) {
        if (isErrnoWithCode(error, "ENOENT")) {
          continue;
        }
        seenKblobPaths.add(filePath);
        rawDeferredKblobErrors.push({
          entryName,
          filePath,
          mtimeNs: info.mtimeNs,
          cachedKey,
          error,
        });
        continue;
      }
    }

    seenKblobPaths.add(filePath);

    if (key !== null) {
      const accountId = extractAccountId(key);
      if (accountId !== null) {
        recordKnownAccount(accountId);
      }
      if (isRosterOnlyReplicaKey(key, rosterOnly)) {
        recordRosterOnlyKblob(filePath, info.mtimeNs, key, accountId);
        continue;
      }
    }

    writeKblobCacheEntry(
      cache,
      filePath,
      info.mtimeNs,
      key === null ? { status: "invalid" } : { status: "key", key },
    );

    if (key === null || !match(key)) {
      continue;
    }

    slices.push({
      fileName: entryName,
      filePath,
      key,
      format: "kblob",
      mtimeNs: info.mtimeNs,
    });
  }

  const deferredKblobErrors: DeferredKblobError[] = [];
  for (const deferred of rawDeferredKblobErrors) {
    const forbidden = forbiddenKblobNames.get(deferred.entryName);
    const rosterOnlyKey =
      forbidden !== undefined
        ? forbidden.key
        : deferred.cachedKey !== null && isRosterOnlyReplicaKey(deferred.cachedKey, rosterOnly)
          ? deferred.cachedKey
          : null;
    if (rosterOnlyKey !== null) {
      if (deferred.mtimeNs !== null) {
        const accountId = forbidden?.accountId ?? extractAccountId(rosterOnlyKey);
        recordRosterOnlyKblob(deferred.filePath, deferred.mtimeNs, rosterOnlyKey, accountId);
      } else if (!isErrnoWithCode(deferred.error, "ELOOP")) {
        if (!options.deferErrors) {
          throw deferred.error;
        }
        deferredKblobErrors.push(deferred);
      }
      continue;
    }

    if (deferred.mtimeNs !== null && deferred.cachedKey !== null && options.collectAccountMtimes) {
      const accountId = extractAccountId(deferred.cachedKey);
      if (accountId !== null) {
        accountVotes.push({ account: accountId, mtimeNs: deferred.mtimeNs });
      }
    }

    if (!options.deferErrors) {
      if (deferred.cachedKey === null || match(deferred.cachedKey)) {
        throw deferred.error;
      }
      continue;
    }

    deferredKblobErrors.push(deferred);
  }

  if (cache !== undefined) {
    for (const cachedPath of cache.kblobKeys.keys()) {
      if (!seenKblobPaths.has(cachedPath)) {
        cache.kblobKeys.delete(cachedPath);
      }
    }
  }

  return { slices, accountVotes, deferredBlobErrors, deferredKblobErrors };
}

/**
 * Finds `.blob` and `.kblob` files in `dir` whose slice key satisfies `match`.
 * For `.blob`, only matching files are `stat`ed and `privacy.rosterOnly` replicas
 * are skipped by filename without `stat` or `open`. For `.kblob`, known
 * `privacy.rosterOnly` replica filenames (from cached keys, `.blob` keys, or
 * earlier `.kblob` headers) are skipped without opening; uncached `.kblob` files
 * read strictly up to the first `\n` (never reading payload bytes), cache
 * roster-only keys as skipped so later polls skip them by name before opening,
 * and ignore malformed headers.
 */
export async function findSlices(
  dir: string,
  match: (key: string) => boolean,
  options?: FindSlicesOptions,
): Promise<SliceFile[]> {
  const { slices } = await scanSlices(dir, match, {
    cache: options?.cache,
    privacy: options?.privacy,
    deferErrors: false,
    collectAccountMtimes: false,
  });
  return slices;
}

/**
 * Scans `dir` once across `.blob` and `.kblob` slices, determines the active
 * account by newest account-scoped slice mtime (including `stat`-only mtimes of
 * `privacy.rosterOnly` replicas, which are never opened and never returned),
 * and returns only slices satisfying `match(key, activeAccount)`.
 */
export async function findActiveAccountSlices(
  dir: string,
  match: (key: string, activeAccount: string | null) => boolean,
  options?: FindActiveAccountSlicesOptions,
): Promise<ActiveAccountSlices> {
  const includeNonAccount = options?.includeNonAccount;
  const { slices: allSlices, accountVotes, deferredBlobErrors, deferredKblobErrors } =
    await scanSlices(
      dir,
      (key) => extractAccountId(key) !== null || (includeNonAccount?.(key) ?? false),
      {
        cache: options?.cache,
        privacy: options?.privacy,
        deferErrors: true,
        collectAccountMtimes: true,
      },
    );

  const activeAccount = pickActiveAccount(allSlices, accountVotes);
  for (const deferred of deferredBlobErrors) {
    const effectiveAccount = activeAccount ?? extractAccountId(deferred.key);
    if (match(deferred.key, effectiveAccount)) {
      throw deferred.error;
    }
  }
  for (const deferred of deferredKblobErrors) {
    if (!isKblobErrorExcludedByAccount(deferred.cachedKey, activeAccount, match)) {
      throw deferred.error;
    }
  }

  return {
    activeAccount,
    slices: allSlices.filter((slice) => match(slice.key, activeAccount)),
  };
}

/**
 * Lists regular files / symlinks in `dir` whose names end with `suffix` (with
 * a non-empty stem), sorted lexicographically. Returns `null` if `dir` does
 * not exist (`ENOENT`).
 */
export async function listSuffixedFiles(
  dir: string,
  suffix: string,
): Promise<string[] | null> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  }

  return entries
    .filter(
      (entry) =>
        (entry.isFile() || entry.isSymbolicLink()) &&
        entry.name.endsWith(suffix) &&
        entry.name.length > suffix.length,
    )
    .map((entry) => entry.name)
    .sort();
}

/**
 * Reads a UTF-8 JSON object file, returning `null` if the file vanished
 * (`ENOENT`) between directory listing and read.
 */
export async function readJsonObjectIfPresent(
  filePath: string,
  label: string,
): Promise<Record<string, unknown> | null> {
  let rawText: string;
  try {
    rawText = await readFile(filePath, "utf8");
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  }
  return parseJsonObject(rawText, label);
}
