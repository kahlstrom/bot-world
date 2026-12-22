import { createHash, timingSafeEqual } from "node:crypto";
import { isRecord } from "../../shared/isRecord.ts";
import type { BotActivityKind, BotPeer, BotStateKind } from "../../state/model.ts";
import {
  DEFAULT_PROVIDER_LABELS,
  formatProviderBotId,
  isValidProviderId,
  type FeedProvider,
  type ProviderBotAvatar,
  type ProviderBotSnapshot,
  type ProviderPollResult,
} from "../provider.ts";

const DEFAULT_HTTP_PUSH_PROVIDER_ID = "http-push";
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const DEFAULT_HTTP_PUSH_TTL_MS = 5 * MINUTE_MS;

const DEFAULT_HTTP_PUSH_OFF_AFTER_MS = 24 * HOUR_MS;

const MAX_HTTP_PUSH_BOTS = 100;

const MAX_NATIVE_BOT_ID_LENGTH = 128;
const MAX_BOT_NAME_LENGTH = 80;
const MAX_BOT_PEERS = 20;
const TOKEN_ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BEARER_HEADER_PATTERN = /^Bearer\s+(.+)$/i;

const ALLOWED_PAYLOAD_KEYS: ReadonlySet<string> = new Set(["provider", "bots"]);
const ALLOWED_BOT_KEYS: ReadonlySet<string> = new Set([
  "id",
  "name",
  "state",
  "since",
  "lastActivityAt",
  "peers",
  "activity",
]);

const VALID_STATES: ReadonlySet<string> = new Set<BotStateKind>([
  "working",
  "waiting",
  "idle",
  "off",
  "collaborating",
]);

const VALID_ACTIVITIES: ReadonlySet<string> = new Set<BotActivityKind>([
  "review-desk",
  "post-office",
  "library",
  "clock-tower",
  "gym",
  "cafe",
]);

const EMPTY_AVATAR: ProviderBotAvatar = {
  color: null,
  shape: null,
  version: null,
  photoKey: null,
};

interface HttpPushProviderOptions {
  readonly id?: string;
  readonly label?: string;
  readonly tokenEnv?: string;
  readonly ttlMs?: number;
  readonly offAfterMs?: number;
}

interface HttpPushIngestResult {
  readonly count: number;
}

type HttpPushAuthResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly statusCode: 401; readonly error: string };

export interface HttpPushProvider extends FeedProvider {
  readonly type: "http-push";
  readonly tokenEnv?: string;
  authorize(authHeader: string | undefined): HttpPushAuthResult;
  ingest(payload: unknown, now?: number): HttpPushIngestResult;
  poll(now: number): ProviderPollResult;
}

/** Error thrown when an `http-push` payload fails schema or capacity validation. */
export class HttpPushValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HttpPushValidationError";
  }
}

interface StoredPushBot {
  readonly botId: string;
  readonly nativeId: string;
  readonly name: string;
  readonly state: BotStateKind;
  readonly since: number | null;
  readonly lastActivityAt: number | null;
  readonly peerNativeIds: readonly string[];
  readonly activity: BotActivityKind | null;
  readonly pushedAt: number;
}

function assertPositiveFiniteMs(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid http-push ${name}: expected positive finite number`);
  }
  return value;
}

function constantTimeTokenEquals(provided: string, expected: string): boolean {
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function parseSingleLineString(
  raw: unknown,
  fieldName: string,
  maxLength: number,
  context: string,
): string {
  if (typeof raw !== "string") {
    throw new HttpPushValidationError(`Invalid ${context}.${fieldName}: expected string`);
  }
  if (raw.includes("\0") || /[\r\n]/.test(raw)) {
    throw new HttpPushValidationError(
      `Invalid ${context}.${fieldName}: must be a single-line string without control characters`,
    );
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new HttpPushValidationError(`Invalid ${context}.${fieldName}: must be non-empty`);
  }
  if (trimmed.length > maxLength) {
    throw new HttpPushValidationError(
      `Invalid ${context}.${fieldName}: exceeds ${maxLength} characters`,
    );
  }
  return trimmed;
}

function isBotStateKind(value: unknown): value is BotStateKind {
  return typeof value === "string" && VALID_STATES.has(value);
}

function isBotActivityKind(value: unknown): value is BotActivityKind {
  return typeof value === "string" && VALID_ACTIVITIES.has(value);
}

function parseOptionalTimestamp(
  raw: unknown,
  fieldName: string,
  context: string,
): number | null | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === null) {
    return null;
  }
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new HttpPushValidationError(
      `Invalid ${context}.${fieldName}: expected non-negative finite timestamp`,
    );
  }
  return raw;
}

function parsePeers(raw: unknown, selfNativeId: string, context: string): readonly string[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new HttpPushValidationError(`Invalid ${context}.peers: expected array of bot ids`);
  }
  if (raw.length > MAX_BOT_PEERS) {
    throw new HttpPushValidationError(
      `Invalid ${context}.peers: exceeds maximum of ${MAX_BOT_PEERS} peers`,
    );
  }
  const seen = new Set<string>();
  const peers: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const peerId = parseSingleLineString(
      raw[i],
      `peers[${i}]`,
      MAX_NATIVE_BOT_ID_LENGTH,
      context,
    );
    if (peerId === selfNativeId || seen.has(peerId)) {
      continue;
    }
    seen.add(peerId);
    peers.push(peerId);
  }
  return peers;
}

function parseActivity(raw: unknown, context: string): BotActivityKind | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (!isBotActivityKind(raw)) {
    throw new HttpPushValidationError(
      `Invalid ${context}.activity: expected one of review-desk, post-office, library, clock-tower, gym, cafe`,
    );
  }
  return raw;
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  label: string,
): void {
  const unknownKey = Object.keys(record).find((key) => !allowedKeys.has(key));
  if (unknownKey !== undefined) {
    throw new HttpPushValidationError(`Invalid ${label}: unknown key "${unknownKey}"`);
  }
}

function parsePushBotEntry(
  raw: unknown,
  index: number,
  providerId: string,
  now: number,
): StoredPushBot {
  const context = `bots[${index}]`;
  if (!isRecord(raw)) {
    throw new HttpPushValidationError(`Invalid ${context}: expected JSON object`);
  }
  rejectUnknownKeys(raw, ALLOWED_BOT_KEYS, context);

  const nativeId = parseSingleLineString(raw.id, "id", MAX_NATIVE_BOT_ID_LENGTH, context);
  const name = parseSingleLineString(raw.name, "name", MAX_BOT_NAME_LENGTH, context);
  if (!isBotStateKind(raw.state)) {
    throw new HttpPushValidationError(
      `Invalid ${context}.state: expected one of working, waiting, idle, off, collaborating`,
    );
  }
  const state = raw.state;
  const parsedSince = parseOptionalTimestamp(raw.since, "since", context);
  const parsedLastActivity = parseOptionalTimestamp(
    raw.lastActivityAt,
    "lastActivityAt",
    context,
  );
  const peerNativeIds = parsePeers(raw.peers, nativeId, context);
  const activity = parseActivity(raw.activity, context);

  const since = parsedSince === undefined ? now : parsedSince;
  const lastActivityAt =
    parsedLastActivity === undefined ? (state === "off" ? since : now) : parsedLastActivity;

  return {
    botId: formatProviderBotId(providerId, nativeId),
    nativeId,
    name,
    state,
    since,
    lastActivityAt,
    peerNativeIds,
    activity,
    pushedAt: now,
  };
}

/** Type guard verifying that a `FeedProvider` is an `HttpPushProvider`. */
export function isHttpPushProvider(provider: FeedProvider): provider is HttpPushProvider {
  return (
    provider.type === "http-push" &&
    "ingest" in provider &&
    typeof provider.ingest === "function" &&
    "authorize" in provider &&
    typeof provider.authorize === "function"
  );
}

/**
 * Creates a generic loopback `http-push` `FeedProvider` backed by an in-memory
 * bot registry keyed by `<providerId>:<nativeId>`, supporting strict payload
 * validation, active-state TTL decay (`working`/`waiting`/`collaborating` -> `idle` -> `off`),
 * and optional constant-time bearer token authentication via `tokenEnv`.
 */
export function createHttpPushProvider(
  options: HttpPushProviderOptions = {},
): HttpPushProvider {
  const id = options.id ?? DEFAULT_HTTP_PUSH_PROVIDER_ID;
  if (!isValidProviderId(id)) {
    throw new Error(`Invalid http-push provider id "${id}"`);
  }
  const label = options.label ?? DEFAULT_PROVIDER_LABELS["http-push"];
  const ttlMs = assertPositiveFiniteMs(
    options.ttlMs ?? DEFAULT_HTTP_PUSH_TTL_MS,
    "ttlMs",
  );
  const offAfterMs = assertPositiveFiniteMs(
    options.offAfterMs ?? DEFAULT_HTTP_PUSH_OFF_AFTER_MS,
    "offAfterMs",
  );

  let tokenEnv: string | undefined;
  if (options.tokenEnv !== undefined) {
    if (!TOKEN_ENV_PATTERN.test(options.tokenEnv)) {
      throw new Error(`Invalid http-push tokenEnv "${options.tokenEnv}"`);
    }
    tokenEnv = options.tokenEnv;
  }

  const registry = new Map<string, StoredPushBot>();
  let lastPushAt: number | null = null;

  const authorize = (authHeader: string | undefined): HttpPushAuthResult => {
    if (tokenEnv === undefined) {
      return { ok: true };
    }
    const expected = process.env[tokenEnv];
    if (typeof expected !== "string" || expected.length === 0) {
      return {
        ok: false,
        statusCode: 401,
        error: "Push bearer token is not configured",
      };
    }
    if (typeof authHeader !== "string") {
      return {
        ok: false,
        statusCode: 401,
        error: "Missing Authorization header",
      };
    }
    const match = BEARER_HEADER_PATTERN.exec(authHeader.trim());
    const provided = match?.[1]?.trim() ?? "";
    if (provided.length === 0 || !constantTimeTokenEquals(provided, expected)) {
      return {
        ok: false,
        statusCode: 401,
        error: "Invalid bearer token",
      };
    }
    return { ok: true };
  };

  const ingest = (payload: unknown, now: number = Date.now()): HttpPushIngestResult => {
    if (!Number.isFinite(now) || now < 0) {
      throw new HttpPushValidationError("Invalid ingest timestamp: expected non-negative finite number");
    }
    if (!isRecord(payload)) {
      throw new HttpPushValidationError("Invalid push payload: expected JSON object");
    }
    rejectUnknownKeys(payload, ALLOWED_PAYLOAD_KEYS, "push payload");

    if (Object.hasOwn(payload, "provider") && payload.provider !== undefined) {
      if (typeof payload.provider !== "string" || !isValidProviderId(payload.provider)) {
        throw new HttpPushValidationError(
          "Invalid push payload.provider: expected valid provider id",
        );
      }
      if (payload.provider !== id) {
        throw new HttpPushValidationError(
          `Push payload provider "${payload.provider}" does not match provider "${id}"`,
        );
      }
    }

    if (!Array.isArray(payload.bots)) {
      throw new HttpPushValidationError("Invalid push payload.bots: expected array");
    }
    if (payload.bots.length > MAX_HTTP_PUSH_BOTS) {
      throw new HttpPushValidationError(
        `Invalid push payload.bots: exceeds maximum of ${MAX_HTTP_PUSH_BOTS} bots`,
      );
    }

    const parsedBots: StoredPushBot[] = [];
    const seenIdsInBatch = new Set<string>();
    let newBotCount = 0;

    for (let i = 0; i < payload.bots.length; i += 1) {
      const parsed = parsePushBotEntry(payload.bots[i], i, id, now);
      if (seenIdsInBatch.has(parsed.botId)) {
        throw new HttpPushValidationError(
          `Invalid push payload.bots[${i}].id: duplicate bot id "${parsed.nativeId}"`,
        );
      }
      seenIdsInBatch.add(parsed.botId);
      if (!registry.has(parsed.botId)) {
        newBotCount += 1;
      }
      parsedBots.push(parsed);
    }

    if (registry.size + newBotCount > MAX_HTTP_PUSH_BOTS) {
      throw new HttpPushValidationError(
        `HTTP push registry capacity exceeded (max ${MAX_HTTP_PUSH_BOTS} bots)`,
      );
    }

    for (const bot of parsedBots) {
      registry.set(bot.botId, bot);
    }
    lastPushAt = now;

    return { count: parsedBots.length };
  };

  const poll = (now: number): ProviderPollResult => {
    const entries = Array.from(registry.values()).sort((a, b) =>
      a.botId.localeCompare(b.botId),
    );
    const nameByBotId = new Map<string, string>();
    for (const entry of entries) {
      nameByBotId.set(entry.botId, entry.name);
    }

    const bots: ProviderBotSnapshot[] = entries.map((entry) => {
      const ageSincePush = Math.max(0, now - entry.pushedAt);
      const ageSinceActivity =
        entry.lastActivityAt !== null ? Math.max(0, now - entry.lastActivityAt) : ageSincePush;

      let state: BotStateKind;
      let since: number | null;
      let peers: readonly BotPeer[];
      let activity: BotActivityKind | null;
      let activitySince: number | null;

      if (entry.state === "off") {
        state = "off";
        since = entry.since;
        peers = [];
        activity = null;
        activitySince = null;
      } else if (
        ageSincePush > offAfterMs ||
        (entry.state === "idle" && ageSinceActivity > offAfterMs)
      ) {
        state = "off";
        since = entry.lastActivityAt ?? entry.pushedAt;
        peers = [];
        activity = null;
        activitySince = null;
      } else if (
        (entry.state === "working" ||
          entry.state === "waiting" ||
          entry.state === "collaborating") &&
        ageSincePush > ttlMs
      ) {
        state = "idle";
        since = entry.pushedAt + ttlMs;
        peers = [];
        activity = null;
        activitySince = null;
      } else {
        state = entry.state;
        since = entry.since;
        peers = entry.peerNativeIds
          .map((peerNativeId) => {
            const peerBotId = formatProviderBotId(id, peerNativeId);
            return {
              kind: "bot" as const,
              id: peerBotId,
              name: nameByBotId.get(peerBotId) ?? null,
            };
          })
          .sort((a, b) => a.id.localeCompare(b.id));
        activity = entry.activity;
        activitySince = entry.activity !== null ? entry.since : null;
      }

      return {
        id: entry.botId,
        name: entry.name,
        avatar: EMPTY_AVATAR,
        state,
        since,
        lastActivityAt: entry.lastActivityAt,
        peers,
        activity,
        activitySince,
        rosterOnly: false,
        provider: id,
        providerLabel: label,
      };
    });

    return {
      bots,
      ...(lastPushAt !== null ? { generatedAt: lastPushAt } : {}),
      rosterLoaded: true,
      health: {
        providerId: id,
        type: "http-push",
        label,
        ok: true,
        stale: false,
        botCount: bots.length,
        lastUpdatedAt: lastPushAt,
      },
    };
  };

  return {
    id,
    type: "http-push",
    label,
    ...(tokenEnv !== undefined ? { tokenEnv } : {}),
    authorize,
    ingest,
    poll,
  };
}
