import { isRecord } from "../shared/isRecord.ts";
import {
  accountSliceKey,
  DEFAULT_PERSISTENCE_DIR,
  findActiveAccountSlices,
  pickNewestSlice,
  readSlicePayload,
} from "./persistence.ts";
import type {
  CachedWeeklyUsageEntry,
  FeedSliceCache,
  PrivacyPolicy,
  SliceFile,
  WeeklyUsageReading,
} from "./types.ts";

const WEEKLY_USAGE_SLICE_NAME = "weekly-usage.cache";
const SUPPORTED_SCHEMA_VERSIONS: ReadonlySet<number> = new Set([1, 2, 3]);
const DEFAULT_USAGE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CACHE_PERCENT_SCALE = 100;

function isWeeklyUsageSliceKeyForAccount(
  key: string,
  activeAccount: string | null,
): boolean {
  if (activeAccount !== null) {
    return key === accountSliceKey(activeAccount, WEEKLY_USAGE_SLICE_NAME);
  }
  return key === WEEKLY_USAGE_SLICE_NAME;
}

type ParseOptionalNumberResult =
  | { readonly ok: true; readonly value: number | null }
  | { readonly ok: false };

function parseOptionalFiniteNumber(
  raw: unknown,
  requireNonNegative: boolean,
): ParseOptionalNumberResult {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { ok: false };
  }
  if (requireNonNegative && raw < 0) {
    return { ok: false };
  }
  return { ok: true, value: raw };
}

function parseTimestampCandidates(
  candidates: readonly unknown[],
  combine: (a: number, b: number) => number,
): ParseOptionalNumberResult {
  let resolved: number | null = null;
  for (const candidate of candidates) {
    const parsed = parseOptionalFiniteNumber(candidate, false);
    if (!parsed.ok) {
      return { ok: false };
    }
    if (parsed.value !== null) {
      resolved = resolved === null ? parsed.value : combine(resolved, parsed.value);
    }
  }
  return { ok: true, value: resolved };
}

function parseWeeklyUsagePayload(rawText: string): CachedWeeklyUsageEntry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { status: "invalid" };
  }

  if (
    !isRecord(parsed) ||
    typeof parsed.schemaVersion !== "number" ||
    !SUPPORTED_SCHEMA_VERSIONS.has(parsed.schemaVersion)
  ) {
    return { status: "invalid" };
  }

  const value = parsed.value;
  if (!isRecord(value)) {
    return { status: "invalid" };
  }

  const reading = value.reading;
  if (!isRecord(reading)) {
    return { status: "invalid" };
  }

  const usage = reading.usage;
  if (!isRecord(usage)) {
    return { status: "invalid" };
  }

  const expiresAtMs = parseTimestampCandidates(
    [reading.expiresAtMs, value.expiresAtMs, parsed.expiresAtMs],
    Math.min,
  );
  if (!expiresAtMs.ok) {
    return { status: "invalid" };
  }

  const readAtMs = parseTimestampCandidates(
    [reading.readAtMs, value.readAtMs, parsed.readAtMs],
    (first) => first,
  );
  if (!readAtMs.ok) {
    return { status: "invalid" };
  }

  const rawPercentUsed = parseOptionalFiniteNumber(usage.percentUsed, true);
  if (!rawPercentUsed.ok || rawPercentUsed.value === null) {
    return { status: "invalid" };
  }

  const nextResetMs = parseOptionalFiniteNumber(usage.nextResetMs, false);
  if (!nextResetMs.ok) {
    return { status: "invalid" };
  }

  return {
    status: "valid",
    reading: {
      percentUsed: rawPercentUsed.value / CACHE_PERCENT_SCALE,
      nextResetMs: nextResetMs.value,
    },
    readAtMs: readAtMs.value,
    expiresAtMs: expiresAtMs.value,
  };
}

function resolveFreshUsage(
  entry: CachedWeeklyUsageEntry,
  now: number,
  maxAgeMs: number,
): WeeklyUsageReading | null {
  if (entry.status !== "valid") {
    return null;
  }
  if (entry.expiresAtMs !== null) {
    if (entry.readAtMs !== null && entry.readAtMs > entry.expiresAtMs) {
      return null;
    }
    if (entry.expiresAtMs <= now) {
      return null;
    }
  } else if (entry.readAtMs !== null && now - entry.readAtMs > maxAgeMs) {
    return null;
  }

  return {
    percentUsed: entry.reading.percentUsed,
    nextResetMs: entry.reading.nextResetMs,
  };
}

/**
 * Reads the active account's `weekly-usage.cache` slice (`.blob` or `.kblob`)
 * from Grok Bot's persistence directory (falling back to a bare `weekly-usage.cache`
 * key only when no account-scoped slices exist) and extracts only `percentUsed`
 * (converted from the cache's 0-100 percent scale to a 0-1 fraction) and
 * `nextResetMs`. All other usage fields are ignored.
 *
 * Returns `null` (never throws) when the directory or slice is missing, unreadable,
 * unparsable, uses an unsupported schema, or is stale (`expiresAtMs` in the past).
 */
export async function readWeeklyUsage(
  dir: string = DEFAULT_PERSISTENCE_DIR,
  now: number = Date.now(),
  cache?: FeedSliceCache,
  maxAgeMs: number = DEFAULT_USAGE_MAX_AGE_MS,
  privacy?: PrivacyPolicy,
): Promise<WeeklyUsageReading | null> {
  if (!Number.isFinite(now)) {
    return null;
  }

  let slices: SliceFile[];
  try {
    const discovered = await findActiveAccountSlices(dir, isWeeklyUsageSliceKeyForAccount, {
      cache,
      privacy,
      includeNonAccount: (key) => key === WEEKLY_USAGE_SLICE_NAME,
    });
    slices = discovered.slices;
  } catch {
    cache?.usage.clear();
    return null;
  }

  const [firstSlice, ...restSlices] = slices;
  if (firstSlice === undefined) {
    cache?.usage.clear();
    return null;
  }

  const newest = pickNewestSlice([firstSlice, ...restSlices]);
  const cached = cache?.usage.get(newest.filePath);
  if (cached !== undefined && cached.mtimeNs === newest.mtimeNs) {
    return resolveFreshUsage(cached.value, now, maxAgeMs);
  }

  let rawText: string;
  try {
    rawText = await readSlicePayload(newest);
  } catch {
    return null;
  }

  const entry = parseWeeklyUsagePayload(rawText);
  if (cache !== undefined) {
    cache.usage.clear();
    cache.usage.set(newest.filePath, { mtimeNs: newest.mtimeNs, value: entry });
  }

  return resolveFreshUsage(entry, now, maxAgeMs);
}
