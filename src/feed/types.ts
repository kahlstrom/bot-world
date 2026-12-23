type SliceFormat = "blob" | "kblob";

/** A decoded `.blob` or `.kblob` entry inside Grok Bot's `sand-client-persistence` cache. */
export interface SliceFile {
  readonly fileName: string;
  readonly filePath: string;
  readonly key: string;
  readonly format: SliceFormat;
  readonly mtimeNs: bigint;
}

/**
 * Safe metadata for a single live bot from the Grok Bot roster cache.
 * Never carries message text or entry payloads.
 */
export interface RosterBot {
  readonly id: string;
  readonly name: string;
  readonly avatarColor: string | null;
  readonly avatarShape: string | null;
  readonly avatarVersion: number | string | null;
  readonly avatarPhotoKey: string | null;
  /** Unix timestamp in milliseconds, or null when absent. */
  readonly createdAt: number | null;
  /** Unix timestamp in milliseconds, or null when absent. */
  readonly lastActivityAt: number | null;
  readonly awaitingUserResponse: boolean;
}

/** Safe reference to another agent in a transcript replica entry. */
export interface AgentRef {
  readonly id: string;
  readonly name: string | null;
}

/** Safe discriminator metadata for a `kind: "event"` transcript replica entry. */
export interface ActivityEvent {
  readonly type: string | null;
}

/**
 * Safe metadata for a single transcript replica entry.
 * Never carries message text, content, body, prompts, responses,
 * automation names/ids, attachment names/paths, or secondary text.
 */
export interface ActivityEntry {
  readonly kind: string;
  readonly role: string | null;
  /** Unix timestamp in milliseconds, or null when absent. */
  readonly timestampMs: number | null;
  readonly fromAgent: AgentRef | null;
  readonly toAgent: AgentRef | null;
  /**
   * `true` when the entry carries an answered widget,
   * `false` when it carries an unanswered widget,
   * `null` when the entry is not a widget.
   */
  readonly widgetAnswered: boolean | null;
  /** Safe event discriminator metadata when `kind === "event"`, otherwise `null`. */
  readonly event: ActivityEvent | null;
}

/** Safe activity entries keyed by bot id (roster-only bots are never included). */
export type ActivityByBot = Readonly<Record<string, readonly ActivityEntry[]>>;

/**
 * Oldest live job `startedAt` (Unix ms) per matched roster bot id from the job
 * registry. Roster-only bots are never included and no job labels or PIDs leave
 * the reader.
 */
export type LiveJobsByBot = ReadonlyMap<string, number>;

/** Server-side privacy policy for feed reading, state computation, and package derivation. */
export interface PrivacyPolicy {
  /** Bot ids whose transcript replicas are never opened and which never get peers, visits, or packages. */
  readonly rosterOnly: ReadonlySet<string>;
}

/**
 * Safe account-level weekly usage metadata from `weekly-usage.cache`.
 * The cache stores `percentUsed` on a 0-100 percent scale; the feed reader
 * converts it to a 0-1 fraction before returning this reading (values above 1
 * stay valid and are clamped by the renderer). Carries only `percentUsed` and
 * `nextResetMs`. Never includes on-demand spend, plan labels, `wouldRefuseSend`,
 * `readAtMs`, `expiresAtMs`, or any other usage fields.
 */
export interface WeeklyUsageReading {
  /** Included weekly usage as a 0-1 fraction (converted from the cache's 0-100 percent scale). */
  readonly percentUsed: number;
  readonly nextResetMs: number | null;
}

/** Internal cached result of parsing a `weekly-usage.cache` slice (freshness re-checked per poll). */
export type CachedWeeklyUsageEntry =
  | { readonly status: "invalid" }
  | {
      readonly status: "valid";
      readonly reading: WeeklyUsageReading;
      readonly readAtMs: number | null;
      readonly expiresAtMs: number | null;
    };

/** Internal cached header-key result for a `.kblob` slice. */
export type CachedKblobKeyEntry =
  | { readonly status: "key"; readonly key: string }
  | { readonly status: "skipped"; readonly key: string }
  | { readonly status: "invalid" };

/** Cached parsed metadata for a single slice keyed by its mtime. */
interface CachedSliceValue<T> {
  readonly mtimeNs: bigint;
  readonly value: T;
}

/** Per-server cache of parsed roster, activity, usage, and `.kblob` header keys keyed by file path and mtimeNs. */
export interface FeedSliceCache {
  readonly roster: Map<string, CachedSliceValue<readonly RosterBot[]>>;
  readonly activity: Map<string, CachedSliceValue<readonly ActivityEntry[]>>;
  readonly usage: Map<string, CachedSliceValue<CachedWeeklyUsageEntry>>;
  readonly kblobKeys: Map<string, CachedSliceValue<CachedKblobKeyEntry>>;
}

/** Result of checking Grok Bot's app session heartbeat files. */
export type AppHeartbeatStatus =
  | {
      readonly fresh: true;
      readonly heartbeatAtMs: number;
      readonly ageMs: number;
      readonly reason: null;
    }
  | {
      readonly fresh: false;
      readonly heartbeatAtMs: number | null;
      readonly ageMs: number | null;
      readonly reason: string;
    };
