import { describe, expect, it } from "vitest";
import { mergeProviderSnapshots } from "./mergeProviders.ts";
import {
  DEFAULT_PROVIDER_LABELS,
  createUnregisteredProvider,
  formatProviderBotId,
  isFeedProviderType,
  isValidProviderId,
  type FeedProviderType,
  type ProviderBotSnapshot,
  type ProviderPollResult,
} from "./provider.ts";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");

function makeBot(
  id: string,
  name: string,
  overrides: Partial<ProviderBotSnapshot> = {},
): ProviderBotSnapshot {
  return {
    id,
    name,
    avatar: {
      color: null,
      shape: null,
      version: null,
      photoKey: null,
    },
    state: "idle",
    since: NOW - 60_000,
    lastActivityAt: NOW - 60_000,
    peers: [],
    activity: null,
    activitySince: null,
    rosterOnly: false,
    ...overrides,
  };
}

describe("provider helpers", () => {
  it("keeps Grok IDs bare and prefixes all other providers with <provider>:<nativeId>", () => {
    expect(formatProviderBotId("grok", "abc")).toBe("abc");
    expect(formatProviderBotId("grok", "00000000-0000-4000-8000-000000000001")).toBe(
      "00000000-0000-4000-8000-000000000001",
    );
    expect(formatProviderBotId("orca", "abc")).toBe("orca:abc");
    expect(formatProviderBotId("openbot", "bot-1")).toBe("openbot:bot-1");
    expect(formatProviderBotId("hermes", "h-42")).toBe("hermes:h-42");
    expect(formatProviderBotId("http-push", "ext-1")).toBe("http-push:ext-1");
    expect(formatProviderBotId("grok-work", "abc")).toBe("grok-work:abc");
  });

  it("validates provider types and lowercase alphanumeric/hyphen provider ids", () => {
    for (const validType of ["grok", "orca", "openbot", "hermes", "http-push"]) {
      expect(isFeedProviderType(validType)).toBe(true);
    }
    for (const badType of ["", "GROK", "slack", null, 42, {}]) {
      expect(isFeedProviderType(badType)).toBe(false);
    }

    for (const validId of ["a", "grok", "http-push", "orca-2", "my-team-1"]) {
      expect(isValidProviderId(validId)).toBe(true);
    }
    for (const badId of [
      "",
      "-leading",
      "trailing-",
      "Upper",
      "has space",
      "orca:1",
      "under_score",
      "a".repeat(65),
    ]) {
      expect(isValidProviderId(badId)).toBe(false);
    }
  });

  it("creates a non-throwing placeholder for unregistered provider types", () => {
    const provider = createUnregisteredProvider({
      id: "orca",
      type: "orca",
      label: "Orca",
    });
    const result = provider.poll(NOW);
    expect(result).toEqual({
      bots: [],
      rosterLoaded: false,
      health: {
        providerId: "orca",
        type: "orca",
        label: "Orca",
        ok: false,
        stale: true,
        botCount: 0,
        lastUpdatedAt: null,
        error: "Provider not registered",
      },
    });
  });
});

function makeResult(options: {
  readonly type: FeedProviderType;
  readonly providerId?: string;
  readonly label?: string;
  readonly bots?: readonly ProviderBotSnapshot[];
  readonly ok?: boolean;
  readonly stale?: boolean;
  readonly lastUpdatedAt?: number | null;
  readonly generatedAt?: number;
  readonly error?: string;
  readonly rosterLoaded?: boolean;
  readonly packages?: ProviderPollResult["packages"];
  readonly usage?: ProviderPollResult["usage"];
}): ProviderPollResult {
  const bots = options.bots ?? [];
  const ok = options.ok ?? true;
  const stale = options.stale ?? !ok;
  const lastUpdatedAt = options.lastUpdatedAt === undefined ? (ok ? NOW : null) : options.lastUpdatedAt;
  return {
    bots,
    ...(options.packages !== undefined ? { packages: options.packages } : {}),
    ...(options.usage !== undefined ? { usage: options.usage } : {}),
    ...(options.generatedAt !== undefined ? { generatedAt: options.generatedAt } : {}),
    ...(options.rosterLoaded !== undefined ? { rosterLoaded: options.rosterLoaded } : {}),
    health: {
      providerId: options.providerId ?? options.type,
      type: options.type,
      label: options.label ?? DEFAULT_PROVIDER_LABELS[options.type],
      ok,
      stale,
      botCount: bots.length,
      lastUpdatedAt,
      ...(options.error !== undefined ? { error: options.error } : {}),
    },
  };
}

function expectHealthySnapshot(
  merged: ReturnType<typeof mergeProviderSnapshots>,
  expectedGeneratedAt: number,
): void {
  expect(merged.feedStale).toBe(false);
  expect(merged.error).toBeNull();
  expect(merged.generatedAt).toBe(expectedGeneratedAt);
  expect(merged.rosterLoaded).toBe(true);
}

describe("mergeProviderSnapshots", () => {
  it("merges bots from two providers with identical display names without collision", () => {
    const grokResult = makeResult({
      type: "grok",
      bots: [
        makeBot(formatProviderBotId("grok", "uuid-qa-1"), "QA", {
          state: "working",
          provider: "grok",
          providerLabel: "Grok Bot",
        }),
      ],
      packages: [{ id: "pkg-1", toBotId: "uuid-qa-1", receivedAt: NOW - 10_000 }],
      usage: { percentUsed: 0.42, nextResetMs: NOW + 3_600_000 },
      generatedAt: NOW - 1_000,
      lastUpdatedAt: NOW - 1_000,
    });
    const orcaResult = makeResult({
      type: "orca",
      bots: [makeBot(formatProviderBotId("orca", "qa-1"), "QA", { state: "idle" })],
      generatedAt: NOW,
      lastUpdatedAt: NOW,
    });

    const merged = mergeProviderSnapshots([grokResult, orcaResult], NOW);

    expectHealthySnapshot(merged, NOW);
    expect(merged.usage).toEqual({ percentUsed: 0.42, nextResetMs: NOW + 3_600_000 });
    expect(merged.packages).toEqual([
      { id: "pkg-1", toBotId: "uuid-qa-1", receivedAt: NOW - 10_000 },
    ]);
    expect(merged.bots).toHaveLength(2);
    expect(
      merged.bots.map((b) => ({
        id: b.id,
        name: b.name,
        provider: b.provider,
        providerLabel: b.providerLabel,
      })),
    ).toEqual([
      { id: "uuid-qa-1", name: "QA", provider: "grok", providerLabel: "Grok Bot" },
      { id: "orca:qa-1", name: "QA", provider: "orca", providerLabel: "Orca" },
    ]);
    expect(merged.providers).toEqual([grokResult.health, orcaResult.health]);
  });

  it("deduplicates duplicate bot ids deterministically by first provider order", () => {
    const first = makeResult({
      type: "grok",
      bots: [makeBot("shared-id", "FirstVersion", { state: "working" })],
    });
    const second = makeResult({
      type: "orca",
      bots: [
        makeBot("shared-id", "SecondVersion", { state: "off" }),
        makeBot("orca:other", "Other", { state: "idle" }),
      ],
    });

    const merged = mergeProviderSnapshots([first, second], NOW);
    expect(merged.bots.map((b) => ({ id: b.id, name: b.name, state: b.state }))).toEqual([
      { id: "shared-id", name: "FirstVersion", state: "working" },
      { id: "orca:other", name: "Other", state: "idle" },
    ]);
  });

  it("keeps feedStale=false and renders healthy bots when one sibling provider is stale or failing", () => {
    const healthyGrok = makeResult({
      type: "grok",
      bots: [
        makeBot("bot-1", "HealthyBot", {
          state: "working",
          provider: "grok",
          providerLabel: "Grok Bot",
        }),
      ],
      generatedAt: NOW,
    });
    const staleOrca = makeResult({
      type: "orca",
      ok: false,
      stale: true,
      rosterLoaded: false,
      error: "Database not found",
    });

    const merged = mergeProviderSnapshots([healthyGrok, staleOrca], NOW);

    expectHealthySnapshot(merged, NOW);
    expect(merged.bots).toHaveLength(1);
    expect(merged.bots[0]?.id).toBe("bot-1");
    expect(merged.providers).toEqual([healthyGrok.health, staleOrca.health]);
  });

  it("sets feedStale=true when all enabled providers are stale or unhealthy", () => {
    const staleGrok = makeResult({
      type: "grok",
      bots: [makeBot("bot-1", "HeldGrokBot")],
      ok: false,
      stale: true,
      lastUpdatedAt: NOW - 90_000,
      generatedAt: NOW - 90_000,
      rosterLoaded: true,
      error: "Grok Bot heartbeat stale (90s old)",
    });
    const staleOrca = makeResult({
      type: "orca",
      ok: false,
      stale: true,
      rosterLoaded: false,
      error: "Provider not registered",
    });

    const merged = mergeProviderSnapshots([staleGrok, staleOrca], NOW);

    expect(merged.feedStale).toBe(true);
    expect(merged.generatedAt).toBe(NOW - 90_000);
    expect(merged.error).toBe(
      "Grok Bot: Grok Bot heartbeat stale (90s old); Orca: Provider not registered",
    );
    expect(merged.bots.map((b) => b.id)).toEqual(["bot-1"]);
    expect(merged.providers).toEqual([staleGrok.health, staleOrca.health]);
  });

  it("sets feedStale=true when zero providers are enabled", () => {
    const merged = mergeProviderSnapshots([], NOW);
    expect(merged).toEqual({
      generatedAt: NOW,
      feedStale: true,
      error: "No enabled feed providers",
      bots: [],
      packages: [],
      usage: null,
      providers: [],
      rosterLoaded: false,
    });
  });

  it("preserves exact single-provider error string when the sole provider is unhealthy", () => {
    const soleStale = makeResult({
      type: "grok",
      ok: false,
      stale: true,
      rosterLoaded: false,
      error: "No active Grok Bot session",
    });

    const merged = mergeProviderSnapshots([soleStale], NOW);
    expect(merged.feedStale).toBe(true);
    expect(merged.error).toBe("No active Grok Bot session");
    expect(merged.rosterLoaded).toBe(false);
  });
});
