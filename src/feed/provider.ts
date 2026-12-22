import type {
  BotActivityKind,
  BotPeer,
  BotStateKind,
  WorldPackage,
  WorldUsage,
} from "../state/model.ts";

/** Canonical provider identifier for the built-in Grok Bot feed. */
export const GROK_PROVIDER_ID = "grok";

/** Supported feed provider types in Bot World. */
const FEED_PROVIDER_TYPES = [
  "grok",
  "orca",
  "openbot",
  "hermes",
  "http-push",
] as const;

export type FeedProviderType = (typeof FEED_PROVIDER_TYPES)[number];

/** Configuration entry for a single feed provider in `bot-world.config.json`. */
export interface FeedProviderConfig {
  readonly type: FeedProviderType;
  readonly id: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly dataDir?: string;
  readonly tokenEnv?: string;
  readonly ttlMs?: number;
}

/** Human-friendly default display labels for each provider type. */
export const DEFAULT_PROVIDER_LABELS: Readonly<Record<FeedProviderType, string>> = {
  grok: "Grok Bot",
  orca: "Orca",
  openbot: "OpenBot",
  hermes: "Hermes",
  "http-push": "HTTP Push",
};

const FEED_PROVIDER_TYPE_SET: ReadonlySet<string> = new Set(FEED_PROVIDER_TYPES);
const PROVIDER_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
export const MAX_PROVIDER_ID_LENGTH = 64;

/** Type guard verifying that a value is a supported `FeedProviderType`. */
export function isFeedProviderType(value: unknown): value is FeedProviderType {
  return typeof value === "string" && FEED_PROVIDER_TYPE_SET.has(value);
}

/** Validates that a provider id is a non-empty lowercase alphanumeric/hyphen slug. */
export function isValidProviderId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_PROVIDER_ID_LENGTH &&
    PROVIDER_ID_PATTERN.test(value)
  );
}

/**
 * Formats a provider-scoped bot id.
 * `"grok"` keeps `nativeId` bare for backward compatibility with live organic
 * world files (`data/organic-*.json`) and `data/avatars.json`; all other
 * providers prefix as `${providerId}:${nativeId}`.
 */
export function formatProviderBotId(providerId: string, nativeId: string): string {
  if (providerId === GROK_PROVIDER_ID) {
    return nativeId;
  }
  return `${providerId}:${nativeId}`;
}

/** Per-provider health metadata included on `/api/world` snapshots. */
export interface ProviderHealth {
  readonly providerId: string;
  readonly type: FeedProviderType;
  readonly label: string;
  readonly ok: boolean;
  readonly stale: boolean;
  readonly botCount: number;
  readonly lastUpdatedAt: number | null;
  readonly error?: string;
}

/** Safe provider-supplied avatar metadata fields (never message text). */
export interface ProviderBotAvatar {
  readonly color: string | null;
  readonly shape: string | null;
  readonly version: number | string | null;
  readonly photoKey: string | null;
}

/** Provider-level bot snapshot before the server attaches persisted avatar appearance. */
export interface ProviderBotSnapshot {
  readonly id: string;
  readonly name: string;
  readonly avatar: ProviderBotAvatar;
  readonly state: BotStateKind;
  readonly since: number | null;
  readonly lastActivityAt: number | null;
  readonly peers: readonly BotPeer[];
  readonly activity: BotActivityKind | null;
  readonly activitySince: number | null;
  readonly rosterOnly: boolean;
  readonly provider?: string;
  readonly providerLabel?: string;
}

/** Result returned by a single `FeedProvider.poll(now)` call. */
export interface ProviderPollResult {
  readonly bots: readonly ProviderBotSnapshot[];
  readonly health: ProviderHealth;
  readonly packages?: readonly WorldPackage[];
  readonly usage?: WorldUsage | null;
  readonly generatedAt?: number;
  /**
   * True once this provider has successfully loaded its roster at least once.
   * When omitted, defaults to `health.ok || bots.length > 0`.
   */
  readonly rosterLoaded?: boolean;
}

/** Read-only bot feed provider polled by the Bot World server. */
export interface FeedProvider {
  readonly id: string;
  readonly type: FeedProviderType;
  readonly label: string;
  poll(now: number): Promise<ProviderPollResult> | ProviderPollResult;
}

/** Formats an error thrown while polling a provider into a non-empty message. */
export function formatPollError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.length > 0 ? error.message : error.name;
  }
  return "Feed poll failed";
}

/**
 * Graceful placeholder provider for configured provider types whose adapter
 * is not registered yet. Never throws and reports an unhealthy `ProviderHealth`.
 */
export function createUnregisteredProvider(options: {
  readonly id: string;
  readonly type: FeedProviderType;
  readonly label: string;
}): FeedProvider {
  return {
    id: options.id,
    type: options.type,
    label: options.label,
    poll(): ProviderPollResult {
      return {
        bots: [],
        rosterLoaded: false,
        health: {
          providerId: options.id,
          type: options.type,
          label: options.label,
          ok: false,
          stale: true,
          botCount: 0,
          lastUpdatedAt: null,
          error: "Provider not registered",
        },
      };
    },
  };
}
