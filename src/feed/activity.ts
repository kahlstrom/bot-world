import { readFile } from "node:fs/promises";
import { isRecord } from "../shared/isRecord.ts";
import {
  describeNonSensitiveValue,
  parseJsonObject,
  parseNullableString,
  parseNullableTimestampMs,
  parseRequiredString,
} from "./parse.ts";
import {
  findSlices,
  isErrnoWithCode,
  pickNewestSlice,
} from "./persistence.ts";
import type {
  ActivityByBot,
  ActivityEntry,
  ActivityEvent,
  AgentRef,
  FeedSliceCache,
  PrivacyPolicy,
  SliceFile,
} from "./types.ts";

const TRANSCRIPT_REPLICA_MARKER = ".transcript.replicas.";
const EXPECTED_SCHEMA_VERSION = 1;

function extractReplicaBotId(key: string): string | null {
  const markerIndex = key.lastIndexOf(TRANSCRIPT_REPLICA_MARKER);
  if (markerIndex <= 0) {
    return null;
  }
  const botId = key.slice(markerIndex + TRANSCRIPT_REPLICA_MARKER.length);
  return botId.length > 0 ? botId : null;
}

function parseAgentRef(value: unknown, context: string): AgentRef | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (!isRecord(value)) {
    throw new Error(`Invalid ${context}: expected object or null`);
  }
  return {
    id: parseRequiredString(value.id, `${context}.id`, false),
    name: parseNullableString(value.name, `${context}.name`),
  };
}

function parseEventMetadata(
  rawEntry: Record<string, unknown>,
  kind: string,
  context: string,
): ActivityEvent | null {
  if (kind !== "event") {
    return null;
  }
  const value = rawEntry.event;
  if (value === undefined || value === null) {
    return null;
  }
  if (!isRecord(value)) {
    throw new Error(`Invalid ${context}.event: expected object or null`);
  }
  return {
    type: parseNullableString(value.type, `${context}.event.type`),
  };
}

function isAnsweredRecord(record: Record<string, unknown>): boolean {
  if (record.respondedValue !== undefined && record.respondedValue !== null) {
    return true;
  }
  return record.widgetDismissed === true || record.widgetSkipped === true;
}

function isWidgetEntry(rawEntry: Record<string, unknown>, kind: string): boolean {
  return (
    kind === "send-message" &&
    isRecord(rawEntry.message) &&
    rawEntry.message.type === "widget"
  );
}

function parseWidgetAnswered(rawEntry: Record<string, unknown>, kind: string): boolean | null {
  if (isWidgetEntry(rawEntry, kind)) {
    return isAnsweredRecord(rawEntry);
  }
  return null;
}

function parseActivityEntry(
  rawEntry: unknown,
  sliceKey: string,
  entryIndex: number,
): ActivityEntry {
  const ctx = `activity entry[${entryIndex}] in ${sliceKey}`;
  if (!isRecord(rawEntry)) {
    throw new Error(`Invalid ${ctx}: expected object`);
  }

  const kind = parseRequiredString(rawEntry.kind, `${ctx}.kind`, false);
  const timestampMs = parseNullableTimestampMs(rawEntry.timestampMs, `${ctx}.timestampMs`);
  if (kind === "user-attachment") {
    return {
      kind,
      role: null,
      timestampMs,
      fromAgent: null,
      toAgent: null,
      widgetAnswered: null,
      event: null,
    };
  }
  return {
    kind,
    role: parseNullableString(rawEntry.role, `${ctx}.role`),
    timestampMs,
    fromAgent: parseAgentRef(rawEntry.fromAgent, `${ctx}.fromAgent`),
    toAgent: parseAgentRef(rawEntry.toAgent, `${ctx}.toAgent`),
    widgetAnswered: parseWidgetAnswered(rawEntry, kind),
    event: parseEventMetadata(rawEntry, kind, ctx),
  };
}

/**
 * Reads `...transcript.replicas.<id>` slices for the requested `botIds` and
 * returns only safe metadata per entry (no message text, content, or payloads).
 * Always skips any bot id in `privacy.rosterOnly` without opening or stating its file.
 */
export async function readActivity(
  dir: string,
  botIds: readonly string[],
  cache: FeedSliceCache | undefined,
  privacy: PrivacyPolicy,
): Promise<ActivityByBot> {
  const { rosterOnly } = privacy;
  const allowedIds = new Set<string>();
  for (const id of botIds) {
    if (id.length > 0 && !rosterOnly.has(id)) {
      allowedIds.add(id);
    }
  }
  if (allowedIds.size === 0) {
    cache?.activity.clear();
    return {};
  }

  const slices = await findSlices(dir, (key) => {
    const botId = extractReplicaBotId(key);
    return botId !== null && !rosterOnly.has(botId) && allowedIds.has(botId);
  });

  const slicesByBot = new Map<string, [SliceFile, ...SliceFile[]]>();
  for (const slice of slices) {
    const botId = extractReplicaBotId(slice.key);
    if (botId === null) {
      continue;
    }
    const existing = slicesByBot.get(botId);
    if (existing === undefined) {
      slicesByBot.set(botId, [slice]);
    } else {
      existing.push(slice);
    }
  }

  const result: Record<string, readonly ActivityEntry[]> = {};
  const activePaths = new Set<string>();
  for (const [botId, botSlices] of slicesByBot) {
    const newest = pickNewestSlice(botSlices);
    const cached = cache?.activity.get(newest.filePath);
    if (cached !== undefined && cached.mtimeNs === newest.mtimeNs) {
      activePaths.add(newest.filePath);
      result[botId] = cached.value;
      continue;
    }

    let rawText: string;
    try {
      rawText = await readFile(newest.filePath, "utf8");
    } catch (error) {
      if (isErrnoWithCode(error, "ENOENT")) {
        continue;
      }
      throw error;
    }

    const parsed = parseJsonObject(rawText, `activity slice (${newest.key})`);
    if (parsed.schemaVersion !== EXPECTED_SCHEMA_VERSION) {
      throw new Error(
        `Unsupported activity schemaVersion: expected ${EXPECTED_SCHEMA_VERSION}, got ${describeNonSensitiveValue(parsed.schemaVersion)} (${newest.key})`,
      );
    }

    if (!isRecord(parsed.value) || !Array.isArray(parsed.value.entries)) {
      throw new Error(
        `Invalid activity slice payload (${newest.key}): expected value.entries array`,
      );
    }

    const entries = parsed.value.entries.map((rawEntry, index) =>
      parseActivityEntry(rawEntry, newest.key, index),
    );
    activePaths.add(newest.filePath);
    cache?.activity.set(newest.filePath, { mtimeNs: newest.mtimeNs, value: entries });
    result[botId] = entries;
  }

  if (cache !== undefined) {
    for (const cachedPath of cache.activity.keys()) {
      if (!activePaths.has(cachedPath)) {
        cache.activity.delete(cachedPath);
      }
    }
  }

  return result;
}
