import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HttpPushValidationError,
  createHttpPushProvider,
  isHttpPushProvider,
} from "./httpPushProvider.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-12-21T15:00:00.000Z");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("createHttpPushProvider", () => {
  it("starts healthy with an empty registry and exposes default metadata", () => {
    const provider = createHttpPushProvider();
    expect(provider.id).toBe("http-push");
    expect(provider.type).toBe("http-push");
    expect(provider.label).toBe("HTTP Push");
    expect(isHttpPushProvider(provider)).toBe(true);

    const initial = provider.poll(NOW);
    expect(initial).toEqual({
      bots: [],
      rosterLoaded: true,
      health: {
        providerId: "http-push",
        type: "http-push",
        label: "HTTP Push",
        ok: true,
        stale: false,
        botCount: 0,
        lastUpdatedAt: null,
      },
    });
  });

  it("ingests valid bots with namespaced IDs, peer resolution, activity, and upserts", () => {
    const provider = createHttpPushProvider({
      id: "claude-push",
      label: "Claude Code",
    });

    const firstIngest = provider.ingest(
      {
        provider: "claude-push",
        bots: [
          {
            id: "worker-b",
            name: "Beta",
            state: "collaborating",
            since: NOW - 15_000,
            lastActivityAt: NOW - 5_000,
            peers: ["worker-a", "worker-b"],
            activity: "review-desk",
          },
          {
            id: "worker-a",
            name: "Alpha",
            state: "working",
            peers: ["worker-b"],
          },
        ],
      },
      NOW,
    );
    expect(firstIngest).toEqual({ count: 2 });

    const polled = provider.poll(NOW + 10_000);
    expect(polled.generatedAt).toBe(NOW);
    expect(polled.health).toEqual({
      providerId: "claude-push",
      type: "http-push",
      label: "Claude Code",
      ok: true,
      stale: false,
      botCount: 2,
      lastUpdatedAt: NOW,
    });
    expect(polled.bots).toEqual([
      {
        id: "claude-push:worker-a",
        name: "Alpha",
        avatar: { color: null, shape: null, version: null, photoKey: null },
        state: "working",
        since: NOW,
        lastActivityAt: NOW,
        peers: [{ kind: "bot", id: "claude-push:worker-b", name: "Beta" }],
        activity: null,
        activitySince: null,
        rosterOnly: false,
        provider: "claude-push",
        providerLabel: "Claude Code",
      },
      {
        id: "claude-push:worker-b",
        name: "Beta",
        avatar: { color: null, shape: null, version: null, photoKey: null },
        state: "collaborating",
        since: NOW - 15_000,
        lastActivityAt: NOW - 5_000,
        peers: [{ kind: "bot", id: "claude-push:worker-a", name: "Alpha" }],
        activity: "review-desk",
        activitySince: NOW - 15_000,
        rosterOnly: false,
        provider: "claude-push",
        providerLabel: "Claude Code",
      },
    ]);

    // Subsequent push updates worker-a in place while keeping worker-b.
    const updateTime = NOW + 30_000;
    expect(
      provider.ingest(
        {
          bots: [{ id: "worker-a", name: "Alpha v2", state: "waiting" }],
        },
        updateTime,
      ),
    ).toEqual({ count: 1 });

    const afterUpdate = provider.poll(updateTime + 1_000);
    expect(afterUpdate.bots).toHaveLength(2);
    expect(afterUpdate.bots[0]).toMatchObject({
      id: "claude-push:worker-a",
      name: "Alpha v2",
      state: "waiting",
      since: updateTime,
    });
    expect(afterUpdate.bots[1]?.id).toBe("claude-push:worker-b");
  });

  it("decays working, waiting, and collaborating bots to idle after ttlMs and to off after offAfterMs", () => {
    const provider = createHttpPushProvider();

    provider.ingest(
      {
        bots: [
          { id: "w", name: "Worker", state: "working", activity: "cafe" },
          { id: "wait", name: "Waiter", state: "waiting" },
          { id: "col", name: "Collab", state: "collaborating", peers: ["w"] },
          { id: "idl", name: "Idler", state: "idle" },
          { id: "off", name: "Sleeper", state: "off", since: NOW - 2 * HOUR },
        ],
      },
      NOW,
    );

    // At exactly ttlMs, active states still hold.
    const atTtl = provider.poll(NOW + 5 * MIN);
    expect(Object.fromEntries(atTtl.bots.map((b) => [b.id, b.state]))).toEqual({
      "http-push:col": "collaborating",
      "http-push:idl": "idle",
      "http-push:off": "off",
      "http-push:w": "working",
      "http-push:wait": "waiting",
    });

    // 1 ms past ttlMs, active states drop to idle and clear transient peers/activity.
    const pastTtl = provider.poll(NOW + 5 * MIN + 1);
    expect(Object.fromEntries(pastTtl.bots.map((b) => [b.id, b.state]))).toEqual({
      "http-push:col": "idle",
      "http-push:idl": "idle",
      "http-push:off": "off",
      "http-push:w": "idle",
      "http-push:wait": "idle",
    });
    const decayedWorker = pastTtl.bots.find((b) => b.id === "http-push:w");
    const decayedCollab = pastTtl.bots.find((b) => b.id === "http-push:col");
    expect(decayedWorker?.since).toBe(NOW + 5 * MIN);
    expect(decayedWorker?.activity).toBeNull();
    expect(decayedCollab?.peers).toEqual([]);

    // Past offAfterMs, all bots drop to off.
    const pastOff = provider.poll(NOW + 24 * HOUR + 1);
    expect(pastOff.bots.every((b) => b.state === "off")).toBe(true);
    expect(pastOff.bots.every((b) => b.peers.length === 0 && b.activity === null)).toBe(true);
  });

  it("strictly validates payloads, rejects invalid fields/unknown keys/overlong values, and enforces the 100-bot cap", () => {
    const provider = createHttpPushProvider({ id: "my-push" });

    const oversizedBatch: { id: string; name: string; state: "idle" }[] = [];
    for (let i = 0; i < 101; i += 1) {
      oversizedBatch.push({ id: `b-${i}`, name: `Bot ${i}`, state: "idle" });
    }
    const invalidPayloads: readonly unknown[] = [
      null,
      "string",
      [],
      {},
      { bots: "not-an-array" },
      { bots: [], extra: true },
      { provider: "wrong-provider", bots: [] },
      { provider: "Bad Provider", bots: [] },
      { bots: [null] },
      { bots: [{ id: "", name: "A", state: "idle" }] },
      { bots: [{ id: "   ", name: "A", state: "idle" }] },
      { bots: [{ id: "a".repeat(129), name: "A", state: "idle" }] },
      { bots: [{ id: "bad\nid", name: "A", state: "idle" }] },
      { bots: [{ id: "a", name: "", state: "idle" }] },
      { bots: [{ id: "a", name: "n".repeat(81), state: "idle" }] },
      { bots: [{ id: "a", name: "A", state: "sleeping" }] },
      { bots: [{ id: "a", name: "A", state: "idle", since: -1 }] },
      { bots: [{ id: "a", name: "A", state: "idle", lastActivityAt: Number.NaN }] },
      { bots: [{ id: "a", name: "A", state: "idle", peers: "b" }] },
      { bots: [{ id: "a", name: "A", state: "idle", peers: [""] }] },
      { bots: [{ id: "a", name: "A", state: "idle", activity: "invalid-room" }] },
      { bots: [{ id: "a", name: "A", state: "idle", text: "must never accept message text" }] },
      {
        bots: [
          { id: "dup", name: "One", state: "idle" },
          { id: "dup", name: "Two", state: "working" },
        ],
      },
      { bots: oversizedBatch },
    ];

    for (const payload of invalidPayloads) {
      expect(() => provider.ingest(payload, NOW)).toThrow(HttpPushValidationError);
    }
    expect(provider.poll(NOW).bots).toHaveLength(0);

    // Fill registry to exact 100-bot cap, allow updating existing bot, reject 101st distinct bot.
    const fullBatch: { id: string; name: string; state: "idle" }[] = [];
    for (let i = 0; i < 100; i += 1) {
      fullBatch.push({ id: `bot-${i}`, name: `Bot ${i}`, state: "idle" });
    }
    expect(provider.ingest({ bots: fullBatch }, NOW)).toEqual({ count: 100 });
    expect(
      provider.ingest({ bots: [{ id: "bot-0", name: "Updated 0", state: "working" }] }, NOW + 1000),
    ).toEqual({ count: 1 });
    expect(() =>
      provider.ingest({ bots: [{ id: "bot-101", name: "Overflow", state: "idle" }] }, NOW + 2000),
    ).toThrow(HttpPushValidationError);
  });

  it("enforces optional constant-time bearer token auth via tokenEnv and fails closed when env var is missing", () => {
    const openProvider = createHttpPushProvider();
    expect(openProvider.authorize(undefined)).toEqual({ ok: true });

    const authedProvider = createHttpPushProvider({ tokenEnv: "BOT_WORLD_TEST_PUSH_TOKEN" });
    vi.stubEnv("BOT_WORLD_TEST_PUSH_TOKEN", "");
    expect(authedProvider.authorize("Bearer anything")).toMatchObject({
      ok: false,
      statusCode: 401,
    });

    vi.stubEnv("BOT_WORLD_TEST_PUSH_TOKEN", "super-secret-push-token-123");
    expect(authedProvider.authorize(undefined)).toMatchObject({ ok: false, statusCode: 401 });
    expect(authedProvider.authorize("Basic dXNlcjpwYXNz")).toMatchObject({
      ok: false,
      statusCode: 401,
    });
    expect(authedProvider.authorize("Bearer wrong-token")).toMatchObject({
      ok: false,
      statusCode: 401,
    });
    expect(authedProvider.authorize("Bearer super-secret-push-token-123")).toEqual({ ok: true });
    expect(authedProvider.authorize("bearer super-secret-push-token-123")).toEqual({ ok: true });
  });
});
