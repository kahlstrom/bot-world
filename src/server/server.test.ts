import { execFile } from "node:child_process";
import { chmod, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { Server, request as httpRequest } from "node:http";
import { createServer as createNetServer, type Server as NetServer } from "node:net";
import { join, resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTempDirTracker,
  encodeSliceName,
  findLeakedText,
  writeSlice,
} from "../../test/support/feedFixtures.ts";
import { buildFullCatalogTownSpec } from "../../test/support/townFixtures.ts";
import { readActivity } from "../feed/activity.ts";
import type { FeedProvider } from "../feed/provider.ts";
import { readRoster } from "../feed/roster.ts";
import { readWeeklyUsage } from "../feed/usage.ts";
import { removeJobRecord, writeJobRecord } from "../jobs/registry.ts";
import {
  defaultAppearanceForBotId,
  type AvatarAppearance,
} from "../shared/avatar.ts";
import { computePackages, computeStates } from "../state/model.ts";
import { expandTown, placeRoom, removeRoom } from "../world/townEdits.ts";
import {
  BLANK_ORGANIC_TOWN_SPEC,
  DEFAULT_TOWN_SPEC,
  migrateTownSpecToFreeform,
  validateFreeformTownSpec,
  type FreeformTownSpec,
  type TownSpec,
} from "../world/townSpec.ts";
import { DEFAULT_AVATARS_FILE, DEFAULT_ORGANIC_AVATARS_FILE } from "./avatarStore.ts";
import { DEFAULT_ORGANIC_BUILD_LOG_FILE } from "./buildLogStore.ts";
import { DEFAULT_ORGANIC_SOCIAL_FILE } from "./socialStore.ts";
import { ConfigValidationError } from "./config.ts";
import { DEFAULT_ORGANIC_PERSONAS_FILE } from "./personaStore.ts";
import {
  DEFAULT_FALLBACK_PREFERRED_PORT,
  startServer,
  type RunningServer,
  type WorldSnapshot,
} from "./server.ts";
import { DEFAULT_ORGANIC_TOWN_FILE, DEFAULT_TOWN_FILE } from "./townStore.ts";

vi.mock("../feed/usage.ts", { spy: true });

const execFileAsync = promisify(execFile);
const SERVER_ENTRY_PATH = resolve(fileURLToPath(new URL("./server.ts", import.meta.url)));

const FORBIDDEN_KEYS = new Set([
  "text",
  "content",
  "richText",
  "body",
  "prompt",
  "response",
  "respondedValue",
  "answer",
  "message",
  "messages",
  "widget",
  "payload",
  "lastEntry",
  "sessionPreview",
  "description",
  "output",
  "stdout",
  "stderr",
  "bio",
  "secret",
  "automationName",
  "automationId",
  "file_name",
  "file_path",
  "secondaryText",
  "plan",
  "planLabel",
  "planName",
  "planTier",
  "tier",
  "wouldRefuseSend",
  "readAtMs",
  "expiresAtMs",
]);

const ALLOWED_TOP_LEVEL_KEYS = [
  "bots",
  "error",
  "feedStale",
  "generatedAt",
  "mode",
  "packages",
  "providers",
  "townRevision",
  "usage",
] as const;
const ALLOWED_USAGE_KEYS = ["nextResetMs", "percentUsed"] as const;
const ALLOWED_PACKAGE_KEYS = ["id", "receivedAt", "toBotId"] as const;
const ALLOWED_BOT_KEYS = [
  "activity",
  "activitySince",
  "appearance",
  "avatar",
  "id",
  "lastActivityAt",
  "name",
  "peers",
  "provider",
  "providerLabel",
  "rosterOnly",
  "since",
  "state",
] as const;
const ALLOWED_PROVIDER_HEALTH_KEYS = [
  "botCount",
  "label",
  "lastUpdatedAt",
  "ok",
  "providerId",
  "stale",
  "type",
] as const;
const ALLOWED_AVATAR_KEYS = ["color", "photoKey", "shape", "version"] as const;
const ALLOWED_APPEARANCE_KEYS = [
  "build",
  "clothing",
  "hair",
  "height",
  "race",
  "sex",
  "skin",
] as const;

const DEFAULT_RESERVED_PORTS = new Set([4310, 4311]);

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-server-");
const activeServers: RunningServer[] = [];
const activeBlockers: NetServer[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) {
      await server.stop();
    }
  }
  while (activeBlockers.length > 0) {
    const blocker = activeBlockers.pop();
    if (blocker !== undefined) {
      await new Promise<void>((resolveClose) => {
        blocker.close(() => resolveClose());
      });
    }
  }
  await cleanup();
});

async function occupyEphemeralPort(): Promise<number> {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const blocker = createNetServer();
    const port = await new Promise<number>((resolvePort, rejectPort) => {
      blocker.once("error", rejectPort);
      blocker.listen(0, "127.0.0.1", () => {
        const addr = blocker.address();
        if (addr === null || typeof addr === "string") {
          rejectPort(new Error("Failed to get blocker address"));
          return;
        }
        resolvePort(addr.port);
      });
    });
    if (!DEFAULT_RESERVED_PORTS.has(port)) {
      activeBlockers.push(blocker);
      return port;
    }
    await new Promise<void>((resolveClose) => {
      blocker.close(() => resolveClose());
    });
  }
  throw new Error("Could not occupy a non-reserved ephemeral port");
}

async function startTrackedServer(
  options: Parameters<typeof startServer>[0],
): Promise<RunningServer> {
  const jobsDir = options?.jobsDir ?? join(await makeTempDir(), "jobs");
  const avatarsFile = options?.avatarsFile ?? join(await makeTempDir(), "avatars.json");
  const townFile = options?.townFile ?? join(await makeTempDir(), "town.json");
  const personasFile = options?.personasFile ?? join(await makeTempDir(), "organic-personas.json");
  const buildLogFile = options?.buildLogFile ?? join(await makeTempDir(), "organic-build-log.json");
  const ownershipFile =
    options?.ownershipFile ?? join(await makeTempDir(), "organic-ownership.json");
  const socialFile = options?.socialFile ?? join(await makeTempDir(), "organic-social.json");
  const settingsFile =
    options?.settingsFile ?? join(await makeTempDir(), "bot-world.settings.json");
  const configFile = options?.configFile ?? join(await makeTempDir(), "bot-world.config.json");
  const localConfigFile =
    options?.localConfigFile ?? join(await makeTempDir(), "bot-world.local.json");
  const server = await startServer({
    ...options,
    jobsDir,
    avatarsFile,
    townFile,
    personasFile,
    buildLogFile,
    ownershipFile,
    socialFile,
    settingsFile,
    configFile,
    localConfigFile,
  });
  activeServers.push(server);
  return server;
}

async function writeTempConfig(payload: unknown): Promise<string> {
  const dir = await makeTempDir();
  const configFile = join(dir, "bot-world.config.json");
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  await writeFile(configFile, raw, "utf8");
  return configFile;
}

async function writeTempTownFile(spec: TownSpec): Promise<string> {
  const townFile = join(await makeTempDir(), "town.json");
  await writeFile(townFile, `${JSON.stringify({ schemaVersion: 2, spec }, null, 2)}\n`, "utf8");
  return townFile;
}

function isWorldSnapshot(value: unknown): value is WorldSnapshot {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  return (
    "generatedAt" in value &&
    typeof value.generatedAt === "number" &&
    "feedStale" in value &&
    typeof value.feedStale === "boolean" &&
    "error" in value &&
    (value.error === null || typeof value.error === "string") &&
    "bots" in value &&
    Array.isArray(value.bots) &&
    "packages" in value &&
    Array.isArray(value.packages)
  );
}

async function fetchWorld(baseUrl: string): Promise<{
  readonly status: number;
  readonly contentType: string | null;
  readonly body: WorldSnapshot;
  readonly rawText: string;
}> {
  const res = await fetch(`${baseUrl}/api/world`);
  const rawText = await res.text();
  const parsed: unknown = JSON.parse(rawText);
  if (!isWorldSnapshot(parsed)) {
    throw new Error("Response from /api/world did not match WorldSnapshot shape");
  }
  return {
    status: res.status,
    contentType: res.headers.get("content-type"),
    body: parsed,
    rawText,
  };
}

async function waitForWorld(
  baseUrl: string,
  predicate: (snapshot: WorldSnapshot) => boolean,
  timeoutMs = 2000,
): Promise<WorldSnapshot> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { body } = await fetchWorld(baseUrl);
    if (predicate(body)) {
      return body;
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for expected /api/world state`);
}

async function requestWithHost(
  port: number,
  path: string,
  hostHeader: string,
  options?: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  },
): Promise<{ readonly status: number; readonly rawText: string }> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: options?.method ?? "GET",
        headers: { Host: hostHeader, ...options?.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            rawText: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options?.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

async function writeHeartbeat(
  sessionsDir: string,
  heartbeatAtMs: number,
  sessionName = "sess-1",
): Promise<string> {
  const filePath = join(sessionsDir, `${sessionName}.running.json`);
  await writeFile(filePath, JSON.stringify({ heartbeatAtMs }), "utf8");
  return filePath;
}

async function startRosterServer(
  rows: readonly Readonly<Record<string, unknown>>[] = [],
  avatarsFile?: string,
): Promise<RunningServer> {
  const cacheDir = await makeTempDir();
  const sessionsDir = await makeTempDir();
  await writeHeartbeat(sessionsDir, Date.now());
  await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
    schemaVersion: 4,
    value: { rows },
  });
  return await startTrackedServer({
    port: 0,
    cacheDir,
    sessionsDir,
    ...(avatarsFile !== undefined ? { avatarsFile } : {}),
    pollMs: 5000,
  });
}

describe("startServer", () => {
  it("binds 127.0.0.1, serves the exact /api/world shape, skips roster-only replica, and leaks no message text", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const privateBotId = "bot-private";
    const configFile = await writeTempConfig({
      privacy: { rosterOnly: [privateBotId] },
    });
    const secretSentinel = "x-server-secret-never-leak";
    const now = Date.now();
    await writeHeartbeat(sessionsDir, now);
    const twoMinAgo = now - 2 * 60 * 1000;
    const threeMinAgo = now - 3 * 60 * 1000;
    const twoDaysAgo = now - 48 * 60 * 60 * 1000;

    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [
          {
            id: "bot-worker",
            name: "SynthWorker",
            avatarColor: "#2288cc",
            avatarShape: "circle",
            avatarVersion: 3,
            avatarPhoto: { key: "photos/worker.png" },
            createdAt: twoDaysAgo,
            lastActivityAt: twoMinAgo,
            awaitingUserResponse: false,
            lastEntry: { text: secretSentinel, body: secretSentinel },
          },
          {
            id: "bot-waiter",
            name: "SynthWaiter",
            avatarColor: "#cc6622",
            avatarShape: "square",
            avatarVersion: "v2",
            avatarPhoto: null,
            createdAt: twoDaysAgo,
            lastActivityAt: threeMinAgo,
            awaitingUserResponse: false,
            text: secretSentinel,
          },
          {
            id: "bot-off",
            name: "SynthOff",
            createdAt: twoDaysAgo,
            lastActivityAt: twoDaysAgo,
          },
          {
            id: privateBotId,
            name: "SynthPrivate",
            avatarColor: "#555555",
            avatarShape: "hex",
            avatarVersion: 1,
            avatarPhoto: null,
            createdAt: twoDaysAgo,
            lastActivityAt: twoMinAgo,
            awaitingUserResponse: true,
            lastEntry: { text: secretSentinel },
          },
        ],
      },
    });

    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-worker",
      {
        schemaVersion: 1,
        value: {
          entries: [
            {
              kind: "message",
              role: "user",
              timestampMs: twoMinAgo,
              text: secretSentinel,
              content: secretSentinel,
            },
          ],
        },
      },
    );

    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-waiter",
      {
        schemaVersion: 1,
        value: {
          entries: [
            {
              kind: "send-message",
              role: "assistant",
              timestampMs: threeMinAgo,
              message: { type: "widget", text: secretSentinel },
              respondedValue: null,
              widgetDismissed: false,
              widgetSkipped: false,
            },
          ],
        },
      },
    );

    const privateFile = await writeSlice(
      cacheDir,
      `sand.client.slice.account.acct-1.transcript.replicas.${privateBotId}`,
      `{unreadable ${secretSentinel}`,
    );
    await chmod(privateFile, 0o000);

    try {
      const server = await startTrackedServer({
        port: 0,
        cacheDir,
        sessionsDir,
        configFile,
        pollMs: 5000,
      });

      expect(server.host).toBe("127.0.0.1");
      expect(server.port).toBeGreaterThan(0);
      expect(server.url).toBe(`http://127.0.0.1:${server.port}`);

      const { status, contentType, body, rawText } = await fetchWorld(server.url);
      expect(status).toBe(200);
      expect(contentType).toContain("application/json");
      expect(Object.keys(body).sort()).toEqual([...ALLOWED_TOP_LEVEL_KEYS]);
      expect(body.feedStale).toBe(false);
      expect(body.error).toBeNull();
      expect(typeof body.generatedAt).toBe("number");
      expect(body.packages).toEqual([]);

      expect(body.bots).toEqual([
        {
          id: "bot-worker",
          name: "SynthWorker",
          avatar: {
            color: "#2288cc",
            shape: "circle",
            version: 3,
            photoKey: "photos/worker.png",
          },
          appearance: defaultAppearanceForBotId("bot-worker"),
          state: "working",
          since: twoMinAgo,
          lastActivityAt: twoMinAgo,
          peers: [],
          activity: null,
          activitySince: null,
          rosterOnly: false,
          provider: "grok",
          providerLabel: "Grok Bot",
        },
        {
          id: "bot-waiter",
          name: "SynthWaiter",
          avatar: {
            color: "#cc6622",
            shape: "square",
            version: "v2",
            photoKey: null,
          },
          appearance: defaultAppearanceForBotId("bot-waiter"),
          state: "waiting",
          since: threeMinAgo,
          lastActivityAt: threeMinAgo,
          peers: [],
          activity: null,
          activitySince: null,
          rosterOnly: false,
          provider: "grok",
          providerLabel: "Grok Bot",
        },
        {
          id: "bot-off",
          name: "SynthOff",
          avatar: {
            color: null,
            shape: null,
            version: null,
            photoKey: null,
          },
          appearance: defaultAppearanceForBotId("bot-off"),
          state: "off",
          since: twoDaysAgo,
          lastActivityAt: twoDaysAgo,
          peers: [],
          activity: null,
          activitySince: null,
          rosterOnly: false,
          provider: "grok",
          providerLabel: "Grok Bot",
        },
        {
          id: privateBotId,
          name: "SynthPrivate",
          avatar: {
            color: "#555555",
            shape: "hex",
            version: 1,
            photoKey: null,
          },
          appearance: defaultAppearanceForBotId(privateBotId),
          state: "idle",
          since: twoMinAgo,
          lastActivityAt: twoMinAgo,
          peers: [],
          activity: null,
          activitySince: null,
          rosterOnly: true,
          provider: "grok",
          providerLabel: "Grok Bot",
        },
      ]);

      expect(body.providers).toHaveLength(1);
      for (const providerHealth of body.providers ?? []) {
        expect(Object.keys(providerHealth).sort()).toEqual([...ALLOWED_PROVIDER_HEALTH_KEYS]);
      }

      for (const bot of body.bots) {
        expect(Object.keys(bot).sort()).toEqual([...ALLOWED_BOT_KEYS]);
        expect(Object.keys(bot.avatar).sort()).toEqual([...ALLOWED_AVATAR_KEYS]);
        expect(Object.keys(bot.appearance).sort()).toEqual([...ALLOWED_APPEARANCE_KEYS]);
      }

      expect(findLeakedText(body, FORBIDDEN_KEYS, secretSentinel)).toEqual([]);
      expect(rawText).not.toContain(secretSentinel);
    } finally {
      await chmod(privateFile, 0o600);
    }
  });

  it("polls every pollMs, preserves last good state with feedStale=true on reader error, and recovers", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const rosterKey = "sand.client.slice.account.acct-1.roster.last-roster";
    const recentTs = Date.now() - 60_000;
    await writeHeartbeat(sessionsDir, Date.now());

    await writeSlice(cacheDir, rosterKey, {
      schemaVersion: 4,
      value: {
        rows: [
          { id: "bot-1", name: "SynthOne", lastActivityAt: recentTs },
          { id: "bot-0", name: "SynthZero", lastActivityAt: recentTs },
        ],
      },
    });
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.transcript.replicas.bot-1", {
      schemaVersion: 1,
      value: {
        entries: [
          {
            kind: "message",
            role: "user",
            timestampMs: recentTs,
            fromAgent: { id: "ext-cloud-1", name: "CloudHelper", kind: "cloud-agent" },
          },
        ],
      },
    });

    const townFile = await writeTempTownFile(placeRoom(DEFAULT_TOWN_SPEC(), "post-office", 1, 17));

    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      townFile,
      pollMs: 40,
    });

    const initial = (await fetchWorld(server.url)).body;
    expect(initial.feedStale).toBe(false);
    expect(initial.error).toBeNull();
    expect(initial.bots.map((b) => b.id)).toEqual(["bot-1", "bot-0"]);
    expect(initial.packages).toHaveLength(1);

    // Corrupt the roster slice so the next poll throws.
    await writeSlice(cacheDir, rosterKey, "{bad-json x-corrupt-secret");

    const stale = await waitForWorld(server.url, (s) => s.feedStale === true);
    expect(stale.feedStale).toBe(true);
    expect(stale.error).toMatch(/parse roster slice.*JSON/i);
    expect(stale.error).not.toContain("x-corrupt-secret");
    expect(stale.generatedAt).toBe(initial.generatedAt);
    expect(stale.bots).toEqual(initial.bots);
    expect(stale.packages).toEqual(initial.packages);

    // Restore valid data with a newly added bot; server should recover on next poll.
    await writeSlice(cacheDir, rosterKey, {
      schemaVersion: 4,
      value: {
        rows: [
          { id: "bot-1", name: "SynthOne", lastActivityAt: recentTs },
          { id: "bot-2", name: "SynthTwo", lastActivityAt: recentTs },
        ],
      },
    });

    const recovered = await waitForWorld(
      server.url,
      (s) => s.feedStale === false && s.bots.length === 2,
    );
    expect(recovered.error).toBeNull();
    expect(recovered.generatedAt).toBeGreaterThanOrEqual(initial.generatedAt);
    expect(recovered.bots.map((b) => b.id)).toEqual(["bot-1", "bot-2"]);

    // Remove bot-1 from the roster; next poll should remove it from /api/world.
    await writeSlice(cacheDir, rosterKey, {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-2", name: "SynthTwo", lastActivityAt: recentTs }],
      },
    });

    const afterRemoval = await waitForWorld(
      server.url,
      (s) => s.feedStale === false && s.bots.length === 1 && s.bots[0]?.id === "bot-2",
    );
    expect(afterRemoval.bots.map((b) => b.id)).toEqual(["bot-2"]);
  });

  it("marks feedStale=true with a reason when the app heartbeat is missing or older than 60 s and recovers", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const rosterKey = "sand.client.slice.account.acct-1.roster.last-roster";
    const recentTs = Date.now() - 30_000;

    const rosterFile = await writeSlice(cacheDir, rosterKey, {
      schemaVersion: 4,
      value: {
        rows: [
          { id: "bot-1", name: "SynthOne", lastActivityAt: recentTs },
          { id: "bot-2", name: "SynthTwo", lastActivityAt: recentTs },
        ],
      },
    });
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.transcript.replicas.bot-1", {
      schemaVersion: 1,
      value: {
        entries: [
          {
            kind: "message",
            role: "user",
            timestampMs: recentTs,
            fromAgent: { id: "ext-cloud-2", name: "CloudHelper", kind: "cloud-agent" },
          },
        ],
      },
    });
    const sessionFile = await writeHeartbeat(sessionsDir, Date.now());
    const townFile = await writeTempTownFile(placeRoom(DEFAULT_TOWN_SPEC(), "post-office", 1, 17));

    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      townFile,
      pollMs: 40,
    });

    const fresh = (await fetchWorld(server.url)).body;
    expect(fresh.feedStale).toBe(false);
    expect(fresh.error).toBeNull();
    expect(fresh.bots.map((b) => b.id)).toEqual(["bot-1", "bot-2"]);
    expect(fresh.packages).toHaveLength(1);
    expect(fresh.packages[0]).toMatchObject({
      toBotId: "bot-1",
      receivedAt: recentTs,
    });

    // Make heartbeat older than 60 s and lock the roster file to prove stale polls check heartbeat first without rereading the roster.
    await chmod(rosterFile, 0o000);
    try {
      await writeHeartbeat(sessionsDir, Date.now() - 90_000);
      const staleOld = await waitForWorld(server.url, (s) => s.feedStale === true);
      expect(staleOld.error).toMatch(/heartbeat stale/i);
      expect(staleOld.generatedAt).toBe(fresh.generatedAt);
      expect(staleOld.bots).toEqual(fresh.bots);
      expect(staleOld.packages).toEqual(fresh.packages);

      // Remove the session file completely; reason reflects missing active session.
      await rm(sessionFile);
      const staleMissing = await waitForWorld(
        server.url,
        (s) => s.feedStale === true && (s.error?.includes("No active Grok Bot session") ?? false),
      );
      expect(staleMissing.generatedAt).toBe(fresh.generatedAt);
      expect(staleMissing.bots).toEqual(fresh.bots);
      expect(staleMissing.packages).toEqual(fresh.packages);
    } finally {
      await chmod(rosterFile, 0o600);
    }

    // Restore a fresh heartbeat; feed recovers.
    await writeHeartbeat(sessionsDir, Date.now());
    const recovered = await waitForWorld(server.url, (s) => s.feedStale === false);
    expect(recovered.error).toBeNull();
    expect(recovered.bots.map((b) => b.id)).toEqual(["bot-1", "bot-2"]);
    expect(recovered.packages).toEqual(fresh.packages);
  });

  it("reports feedStale=true with an error when the initial poll fails", async () => {
    const emptyCacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    await writeHeartbeat(sessionsDir, Date.now());

    const server = await startTrackedServer({
      port: 0,
      cacheDir: emptyCacheDir,
      sessionsDir,
      pollMs: 5000,
    });

    const { status, body } = await fetchWorld(server.url);
    expect(status).toBe(200);
    expect(body.feedStale).toBe(true);
    expect(body.error).toMatch(/No roster slice/i);
    expect(body.bots).toEqual([]);
    expect(body.packages).toEqual([]);
  });

  it("refuses to bind any host other than 127.0.0.1", async () => {
    const cacheDir = await makeTempDir();

    await expect(
      startTrackedServer({ host: "0.0.0.0", port: 0, cacheDir }),
    ).rejects.toThrow(/127\.0\.0\.1/);

    await expect(
      startTrackedServer({ host: "localhost", port: 0, cacheDir }),
    ).rejects.toThrow(/127\.0\.0\.1/);
  });

  it("rejects disallowed Host headers with 403 and accepts exact loopback and Vite dev hosts", async () => {
    const server = await startRosterServer();

    const evilFixedPort = await requestWithHost(server.port, "/api/world", "evil.example:4310");
    expect(evilFixedPort.status).toBe(403);
    expect(JSON.parse(evilFixedPort.rawText)).toEqual({ error: "Forbidden host" });

    const evilBoundPort = await requestWithHost(
      server.port,
      "/api/world",
      `evil.example:${server.port}`,
    );
    expect(evilBoundPort.status).toBe(403);

    for (const allowedHost of [
      `127.0.0.1:${server.port}`,
      `localhost:${server.port}`,
      "127.0.0.1:4311",
      "localhost:4311",
    ]) {
      const okRes = await requestWithHost(server.port, "/api/world", allowedHost);
      expect(okRes.status, `expected 200 for Host: ${allowedHost}`).toBe(200);
      const parsed: unknown = JSON.parse(okRes.rawText);
      expect(isWorldSnapshot(parsed)).toBe(true);
    }
  });

  it("returns 404 for unknown routes and 405 for non-GET methods", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();

    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      pollMs: 5000,
    });

    const notFoundRes = await fetch(`${server.url}/api/other`);
    expect(notFoundRes.status).toBe(404);

    const methodRes = await fetch(`${server.url}/api/world`, { method: "POST" });
    expect(methodRes.status).toBe(405);
    expect(methodRes.headers.get("allow")).toBe("GET, HEAD");
  });

  it("serves GET/PUT /api/avatars/:botId, updates /api/world without GET caching, persists across restarts, and keeps roster-only bots private", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const storeDir = await makeTempDir();
    const avatarsFile = join(storeDir, "avatars.json");
    const styledBotId = "bot-styled";
    const privateBotId = "bot-private";
    const baseStyled = defaultAppearanceForBotId(styledBotId);
    const configuredRace: AvatarAppearance["race"] =
      baseStyled.race === "dark-elf" ? "dwarf" : "dark-elf";
    const configuredOverride = { race: configuredRace, clothing: "violet" as const };
    const configFile = await writeTempConfig({
      privacy: { rosterOnly: [privateBotId] },
      avatars: { [styledBotId]: configuredOverride },
    });
    const now = Date.now();
    await writeHeartbeat(sessionsDir, now);
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [
          { id: styledBotId, name: "SynthStyled", lastActivityAt: now - 30_000 },
          { id: privateBotId, name: "SynthPrivate", lastActivityAt: now - 30_000 },
        ],
      },
    });

    const server1 = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      avatarsFile,
      configFile,
      pollMs: 5000,
    });

    // Missing avatars.json yields deterministic defaults with config overrides applied.
    const expectedStyledDefault = defaultAppearanceForBotId(styledBotId, configuredOverride);
    const defaultStyledRes = await fetch(`${server1.url}/api/avatars/${styledBotId}`);
    expect(defaultStyledRes.status).toBe(200);
    expect(defaultStyledRes.headers.get("cache-control")).toBe("no-store");
    const defaultStyled: unknown = await defaultStyledRes.json();
    expect(defaultStyled).toEqual(expectedStyledDefault);

    const worldInitial = (await fetchWorld(server1.url)).body;
    expect(worldInitial.bots.find((b) => b.id === styledBotId)?.appearance).toEqual(
      expectedStyledDefault,
    );

    // PUT updates appearance (saved avatar wins over config), and reflects immediately in /api/world.
    const customStyled: AvatarAppearance = {
      race: "human",
      sex: "female",
      height: "tall",
      build: "slim",
      hair: "silver",
      skin: "pale",
      clothing: "crimson",
    };
    const putStyledRes = await fetch(`${server1.url}/api/avatars/${styledBotId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(customStyled),
    });
    expect(putStyledRes.status).toBe(200);
    expect(putStyledRes.headers.get("cache-control")).toBe("no-store");
    expect(await putStyledRes.json()).toEqual(customStyled);

    const afterPutGet = await fetch(`${server1.url}/api/avatars/${styledBotId}`);
    expect(afterPutGet.status).toBe(200);
    expect(await afterPutGet.json()).toEqual(customStyled);

    // Roster-only bot appearance can be customized while keeping peers empty and no content fields.
    const customPrivate: AvatarAppearance = {
      race: "dwarf",
      sex: "male",
      height: "short",
      build: "stocky",
      hair: "brown",
      skin: "tan",
      clothing: "slate",
    };
    const putPrivateRes = await fetch(`${server1.url}/api/avatars/${privateBotId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(customPrivate),
    });
    expect(putPrivateRes.status).toBe(200);
    expect(await putPrivateRes.json()).toEqual(customPrivate);

    // Unknown bot ids and prototype-like names 404 on GET/PUT and leave avatars.json byte-identical.
    const storeBytesBeforeUnknown = await readFile(avatarsFile);
    const customFuture: AvatarAppearance = {
      race: "dark-elf",
      sex: "male",
      height: "medium",
      build: "medium",
      hair: "blue",
      skin: "deep",
      clothing: "gold",
    };
    for (const unknownId of ["bot-future-99", "__proto__"]) {
      const getUnknownRes = await fetch(`${server1.url}/api/avatars/${unknownId}`);
      expect(getUnknownRes.status, `expected 404 GET for ${unknownId}`).toBe(404);
      expect(await getUnknownRes.json()).toEqual({ error: "Unknown bot id" });

      const putUnknownRes = await fetch(`${server1.url}/api/avatars/${unknownId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(customFuture),
      });
      expect(putUnknownRes.status, `expected 404 PUT for ${unknownId}`).toBe(404);
      expect(await putUnknownRes.json()).toEqual({ error: "Unknown bot id" });
    }
    const storeBytesAfterUnknown = await readFile(avatarsFile);
    expect(storeBytesAfterUnknown.equals(storeBytesBeforeUnknown)).toBe(true);

    // /api/world reflects stored appearances immediately without waiting for pollMs.
    const world1 = (await fetchWorld(server1.url)).body;
    const styledBot = world1.bots.find((b) => b.id === styledBotId);
    const privateBot = world1.bots.find((b) => b.id === privateBotId);
    expect(styledBot?.appearance).toEqual(customStyled);
    expect(styledBot?.rosterOnly).toBe(false);
    expect(privateBot?.appearance).toEqual(customPrivate);
    expect(privateBot?.rosterOnly).toBe(true);
    expect(privateBot?.peers).toEqual([]);
    expect(findLeakedText(world1, FORBIDDEN_KEYS, "x-unused")).toEqual([]);

    // Restarting the server preserves persisted appearances from avatars.json over config overrides.
    await server1.stop();
    const server2 = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      avatarsFile,
      configFile,
      pollMs: 5000,
    });
    const world2 = (await fetchWorld(server2.url)).body;
    expect(world2.bots.find((b) => b.id === styledBotId)?.appearance).toEqual(customStyled);
    expect(world2.bots.find((b) => b.id === privateBotId)?.appearance).toEqual(customPrivate);
  });

  it("returns 503 Roster unavailable on GET/PUT /api/avatars/:botId before any roster loads and does not touch the store", async () => {
    const emptyCacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const storeDir = await makeTempDir();
    const avatarsFile = join(storeDir, "avatars.json");
    await writeHeartbeat(sessionsDir, Date.now());

    const server = await startTrackedServer({
      port: 0,
      cacheDir: emptyCacheDir,
      sessionsDir,
      avatarsFile,
      pollMs: 5000,
    });

    const getRes = await fetch(`${server.url}/api/avatars/bot-1`);
    expect(getRes.status).toBe(503);
    expect(await getRes.json()).toEqual({ error: "Roster unavailable" });

    const putRes = await fetch(`${server.url}/api/avatars/bot-1`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(defaultAppearanceForBotId("bot-1")),
    });
    expect(putRes.status).toBe(503);
    expect(await putRes.json()).toEqual({ error: "Roster unavailable" });

    await expect(readFile(avatarsFile, "utf8")).rejects.toThrow();
  });

  it("rejects invalid Content-Type, oversized bodies, invalid JSON, invalid enums, bad routes, and disallowed Hosts on /api/avatars/:botId", async () => {
    const storeDir = await makeTempDir();
    const avatarsFile = join(storeDir, "avatars.json");
    const server = await startRosterServer(
      [{ id: "bot-1", name: "SynthOne", lastActivityAt: Date.now() }],
      avatarsFile,
    );

    const validAppearance: AvatarAppearance = {
      race: "human",
      sex: "female",
      height: "medium",
      build: "medium",
      hair: "black",
      skin: "fair",
      clothing: "teal",
    };

    // Missing Content-Type -> 400
    const missingCt = await requestWithHost(
      server.port,
      "/api/avatars/bot-1",
      `127.0.0.1:${server.port}`,
      { method: "PUT", body: JSON.stringify(validAppearance) },
    );
    expect(missingCt.status).toBe(400);

    // Non-JSON Content-Type -> 400
    for (const badCt of ["text/plain", "application/x-www-form-urlencoded", "text/html"]) {
      const res = await fetch(`${server.url}/api/avatars/bot-1`, {
        method: "PUT",
        headers: { "Content-Type": badCt },
        body: JSON.stringify(validAppearance),
      });
      expect(res.status, `expected 400 for Content-Type ${badCt}`).toBe(400);
    }

    // Oversized JSON body -> 413
    const oversized = await fetch(`${server.url}/api/avatars/bot-1`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validAppearance, pad: "x".repeat(9 * 1024) }),
    });
    expect(oversized.status).toBe(413);

    // Malformed JSON -> 400
    const badJson = await fetch(`${server.url}/api/avatars/bot-1`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: "{bad-json",
    });
    expect(badJson.status).toBe(400);

    // Invalid enum value -> 400
    const badEnum = await fetch(`${server.url}/api/avatars/bot-1`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validAppearance, race: "goblin" }),
    });
    expect(badEnum.status).toBe(400);

    // Unexpected extra field -> 400
    const extraField = await fetch(`${server.url}/api/avatars/bot-1`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...validAppearance, text: "nope" }),
    });
    expect(extraField.status).toBe(400);

    // Disallowed Host on GET and PUT -> 403
    const evilGet = await requestWithHost(
      server.port,
      "/api/avatars/bot-1",
      `evil.example:${server.port}`,
      { method: "GET" },
    );
    expect(evilGet.status).toBe(403);
    expect(JSON.parse(evilGet.rawText)).toEqual({ error: "Forbidden host" });

    const evilPut = await requestWithHost(
      server.port,
      "/api/avatars/bot-1",
      `evil.example:${server.port}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(validAppearance),
      },
    );
    expect(evilPut.status).toBe(403);
    expect(JSON.parse(evilPut.rawText)).toEqual({ error: "Forbidden host" });

    // Method not allowed / malformed routes
    const postRes = await fetch(`${server.url}/api/avatars/bot-1`, { method: "POST" });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("allow")).toBe("GET, HEAD, PUT");

    const emptyIdRes = await fetch(`${server.url}/api/avatars/`);
    expect(emptyIdRes.status).toBe(404);

    const nestedRes = await fetch(`${server.url}/api/avatars/bot-1/extra`);
    expect(nestedRes.status).toBe(404);

    const badEncodingRes = await fetch(`${server.url}/api/avatars/%E0%A4%A`);
    expect(badEncodingRes.status).toBe(400);

    // None of the rejected PUTs should have created the avatars file on disk.
    await expect(readFile(avatarsFile, "utf8")).rejects.toThrow();
  });

  it("fails loudly when avatars.json is malformed on startup or corrupted while running", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const storeDir = await makeTempDir();
    const badAvatarsFile = join(storeDir, "bad-avatars.json");
    await writeHeartbeat(sessionsDir, Date.now());
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: { rows: [{ id: "bot-1", name: "SynthOne", lastActivityAt: Date.now() }] },
    });
    await writeFile(badAvatarsFile, "{corrupt", "utf8");

    await expect(
      startTrackedServer({
        port: 0,
        cacheDir,
        sessionsDir,
        avatarsFile: badAvatarsFile,
        pollMs: 5000,
      }),
    ).rejects.toThrow(/avatars store/i);

    const liveAvatarsFile = join(storeDir, "live-avatars.json");
    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      avatarsFile: liveAvatarsFile,
      pollMs: 5000,
    });

    await writeFile(liveAvatarsFile, JSON.stringify({ "bot-1": { race: "invalid" } }), "utf8");

    const stderrChunks: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    });

    try {
      const avatarRes = await fetch(`${server.url}/api/avatars/bot-1`);
      const avatarText = await avatarRes.text();
      expect(avatarRes.status).toBe(500);
      expect(JSON.parse(avatarText)).toEqual({ error: "Internal server error" });
      expect(avatarText).not.toContain(storeDir);

      const worldRes = await fetch(`${server.url}/api/world`);
      const worldText = await worldRes.text();
      expect(worldRes.status).toBe(500);
      expect(JSON.parse(worldText)).toEqual({ error: "Internal server error" });
      expect(worldText).not.toContain(storeDir);

      // Unreadable store file produces an OS error containing the filesystem path;
      // details must go to stderr only and never appear in the HTTP JSON body.
      stderrChunks.length = 0;
      await chmod(liveAvatarsFile, 0o000);
      try {
        const unreadableGet = await fetch(`${server.url}/api/avatars/bot-1`);
        const unreadableGetText = await unreadableGet.text();
        expect(unreadableGet.status).toBe(500);
        expect(JSON.parse(unreadableGetText)).toEqual({ error: "Internal server error" });
        expect(unreadableGetText).not.toContain(liveAvatarsFile);
        expect(unreadableGetText).not.toContain(storeDir);

        const unreadablePut = await fetch(`${server.url}/api/avatars/bot-1`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(defaultAppearanceForBotId("bot-1")),
        });
        const unreadablePutText = await unreadablePut.text();
        expect(unreadablePut.status).toBe(500);
        expect(JSON.parse(unreadablePutText)).toEqual({ error: "Internal server error" });
        expect(unreadablePutText).not.toContain(liveAvatarsFile);
        expect(unreadablePutText).not.toContain(storeDir);
      } finally {
        await chmod(liveAvatarsFile, 0o600);
      }

      expect(stderrChunks.join("")).toContain(liveAvatarsFile);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("serves static files, content types, HEAD, SPA fallback, and API on one origin while blocking traversal and bad Hosts", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const staticDir = await makeTempDir();
    const outsideDir = await makeTempDir();
    await writeHeartbeat(sessionsDir, Date.now());
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-1", name: "SynthOne", lastActivityAt: Date.now() }],
      },
    });

    await mkdir(join(staticDir, "assets"), { recursive: true });
    await mkdir(join(staticDir, "img"), { recursive: true });
    await mkdir(join(staticDir, "fonts"), { recursive: true });
    const indexHtml = "<!doctype html><html><body>Bot World UI</body></html>";
    const appJs = "export const ok = true;\n";
    const styleCss = "body{background:#111}";
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const svgText = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
    const jsonText = '{"version":1}';
    const woff2Bytes = Buffer.from("wOF2synthetic");

    await writeFile(join(staticDir, "index.html"), indexHtml, "utf8");
    await writeFile(join(staticDir, "assets", "app.js"), appJs, "utf8");
    await writeFile(join(staticDir, "assets", "style.css"), styleCss, "utf8");
    await writeFile(join(staticDir, "img", "icon.png"), pngBytes);
    await writeFile(join(staticDir, "img", "icon.svg"), svgText, "utf8");
    await writeFile(join(staticDir, "assets", "manifest.json"), jsonText, "utf8");
    await writeFile(join(staticDir, "fonts", "ui.woff2"), woff2Bytes);

    const outsideSecret = "x-outside-secret-never-serve";
    const outsideFile = join(outsideDir, "secret.txt");
    await writeFile(outsideFile, outsideSecret, "utf8");
    await symlink(outsideFile, join(staticDir, "escape-file.txt"));
    await symlink(outsideDir, join(staticDir, "escape-dir"));

    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      staticDir,
      pollMs: 5000,
    });

    // Root and SPA fallback routes serve index.html.
    for (const htmlPath of ["/", "/index.html", "/world", "/bots/123?tab=avatar"]) {
      const res = await fetch(`${server.url}${htmlPath}`);
      expect(res.status, `expected 200 for ${htmlPath}`).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await res.text()).toBe(indexHtml);
    }

    // Static assets serve expected content types and exact bytes.
    const assetChecks: readonly (readonly [string, string, string | Buffer])[] = [
      ["/assets/app.js", "text/javascript; charset=utf-8", appJs],
      ["/assets/style.css", "text/css; charset=utf-8", styleCss],
      ["/img/icon.png", "image/png", pngBytes],
      ["/img/icon.svg", "image/svg+xml", svgText],
      ["/assets/manifest.json", "application/json; charset=utf-8", jsonText],
      ["/fonts/ui.woff2", "font/woff2", woff2Bytes],
    ];
    for (const [assetPath, expectedType, expectedBody] of assetChecks) {
      const res = await fetch(`${server.url}${assetPath}`);
      expect(res.status, `expected 200 for ${assetPath}`).toBe(200);
      expect(res.headers.get("content-type")).toBe(expectedType);
      const buf = Buffer.from(await res.arrayBuffer());
      const expectedBuf = typeof expectedBody === "string" ? Buffer.from(expectedBody) : expectedBody;
      expect(buf.equals(expectedBuf), `body mismatch for ${assetPath}`).toBe(true);
    }

    // HEAD returns headers and Content-Length with empty body.
    const headIndex = await fetch(`${server.url}/`, { method: "HEAD" });
    expect(headIndex.status).toBe(200);
    expect(headIndex.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(headIndex.headers.get("content-length")).toBe(String(Buffer.byteLength(indexHtml)));
    expect(await headIndex.text()).toBe("");

    const headJs = await fetch(`${server.url}/assets/app.js`, { method: "HEAD" });
    expect(headJs.status).toBe(200);
    expect(headJs.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(headJs.headers.get("content-length")).toBe(String(Buffer.byteLength(appJs)));
    expect(await headJs.text()).toBe("");

    // Missing assets and unknown /api routes return 404 (not SPA fallback).
    for (const missingPath of ["/assets/missing.js", "/favicon.ico", "/api", "/api/unknown"]) {
      const res = await fetch(`${server.url}${missingPath}`);
      expect(res.status, `expected 404 for ${missingPath}`).toBe(404);
      expect(res.headers.get("content-type")).toContain("application/json");
    }

    // Non-GET/HEAD on static paths returns 405.
    const postStatic = await fetch(`${server.url}/`, { method: "POST" });
    expect(postStatic.status).toBe(405);
    expect(postStatic.headers.get("allow")).toBe("GET, HEAD");

    // API still works on the same origin.
    const world = await fetchWorld(server.url);
    expect(world.status).toBe(200);
    expect(world.body.bots.map((b) => b.id)).toEqual(["bot-1"]);

    // Raw HTTP traversal, encoded traversal, absolute path, and symlink escape attempts are blocked.
    for (const hostilePath of [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/assets/../../secret.txt",
      "/%2e%2e%2fsecret.txt",
      "//etc/passwd",
      "/%2fetc/passwd",
      "/escape-file.txt",
      "/escape-dir/secret.txt",
    ]) {
      const res = await requestWithHost(server.port, hostilePath, `127.0.0.1:${server.port}`);
      expect(res.status, `expected 403 for ${hostilePath}`).toBe(403);
      expect(res.rawText).not.toContain(outsideSecret);
    }

    const absOsRes = await requestWithHost(server.port, outsideFile, `127.0.0.1:${server.port}`);
    expect(absOsRes.status).toBe(404);
    expect(absOsRes.rawText).not.toContain(outsideSecret);

    // Host allowlist still applies to static routes.
    for (const staticPath of ["/", "/assets/app.js", "/bots/123"]) {
      const evilRes = await requestWithHost(server.port, staticPath, `evil.example:${server.port}`);
      expect(evilRes.status, `expected 403 for evil Host on ${staticPath}`).toBe(403);
      expect(JSON.parse(evilRes.rawText)).toEqual({ error: "Forbidden host" });

      const localhostRes = await requestWithHost(
        server.port,
        staticPath,
        `localhost:${server.port}`,
      );
      expect(localhostRes.status, `expected 200 for localhost Host on ${staticPath}`).toBe(200);
    }

    // Startup fails loudly if staticDir does not exist.
    await expect(
      startTrackedServer({
        port: 0,
        cacheDir,
        sessionsDir,
        staticDir: join(outsideDir, "does-not-exist"),
      }),
    ).rejects.toThrow(/staticDir/i);
  });

  it("keeps default behavior unchanged without staticDir or port fallback", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const busyPort = await occupyEphemeralPort();

    // Without fallbackToFreePort, a busy port rejects with EADDRINUSE.
    await expect(
      startTrackedServer({
        port: busyPort,
        cacheDir,
        sessionsDir,
        pollMs: 5000,
      }),
    ).rejects.toMatchObject({ code: "EADDRINUSE" });

    // Without staticDir, / and non-API paths still return 404 JSON.
    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      pollMs: 5000,
    });
    for (const path of ["/", "/world", "/index.html"]) {
      const res = await fetch(`${server.url}${path}`);
      expect(res.status, `expected 404 for ${path}`).toBe(404);
      expect(await res.json()).toEqual({ error: "Not found" });
    }
  });

  it("falls back to a free non-reserved port when preferred port is busy and refuses reserved ports", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const staticDir = await makeTempDir();
    await writeHeartbeat(sessionsDir, Date.now());
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: { rows: [] },
    });
    await writeFile(join(staticDir, "index.html"), "<!doctype html><title>Fallback</title>", "utf8");

    // Refuses every default reserved app port when fallback is enabled without binding them.
    for (const reservedPort of DEFAULT_RESERVED_PORTS) {
      await expect(
        startTrackedServer({
          port: reservedPort,
          fallbackToFreePort: true,
          cacheDir,
          sessionsDir,
          pollMs: 5000,
        }),
      ).rejects.toThrow(/reserved port/i);
    }

    // When preferred port is busy, falls back to an OS-assigned free port.
    const busyPort = await occupyEphemeralPort();
    const server = await startTrackedServer({
      port: busyPort,
      fallbackToFreePort: true,
      staticDir,
      cacheDir,
      sessionsDir,
      pollMs: 5000,
    });

    expect(server.host).toBe("127.0.0.1");
    expect(server.port).toBeGreaterThan(0);
    expect(server.port).not.toBe(busyPort);
    expect(DEFAULT_RESERVED_PORTS.has(server.port)).toBe(false);
    expect(server.url).toBe(`http://127.0.0.1:${server.port}`);

    // Both static UI and API work on the fallback port, with Host allowlist updated to it.
    const rootRes = await fetch(`${server.url}/`);
    expect(rootRes.status).toBe(200);
    expect(await rootRes.text()).toContain("Fallback");
    expect((await fetchWorld(server.url)).status).toBe(200);

    const evilRes = await requestWithHost(server.port, "/", `evil.example:${server.port}`);
    expect(evilRes.status).toBe(403);

    // If an ephemeral fallback bind lands on a reserved port, it closes and retries until free.
    const realAddress = Server.prototype.address;
    let injectedReservedOnce = false;
    const addressSpy = vi.spyOn(Server.prototype, "address").mockImplementation(function (
      this: Server,
    ) {
      const actual = realAddress.call(this);
      if (!injectedReservedOnce && actual !== null && typeof actual !== "string") {
        injectedReservedOnce = true;
        return { ...actual, port: 4310 };
      }
      return actual;
    });

    try {
      const retried = await startTrackedServer({
        port: busyPort,
        fallbackToFreePort: true,
        cacheDir,
        sessionsDir,
        pollMs: 5000,
      });
      expect(injectedReservedOnce).toBe(true);
      expect(retried.port).not.toBe(4310);
      expect(retried.port).not.toBe(busyPort);
      expect(DEFAULT_RESERVED_PORTS.has(retried.port)).toBe(false);
      expect((await fetchWorld(retried.url)).status).toBe(200);
    } finally {
      addressSpy.mockRestore();
    }
  });

  it("loads extra reserved fallback ports from local config with env and CLI overrides", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const localConfigDir = await makeTempDir();
    await writeHeartbeat(sessionsDir, Date.now());
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: { rows: [] },
    });

    const localConfigPath = join(localConfigDir, "bot-world.local.json");
    await writeFile(
      localConfigPath,
      JSON.stringify({ reservedFallbackPorts: [45101, 45102] }),
      "utf8",
    );

    // Local config ports are refused when fallback is enabled, alongside app default ports.
    for (const reservedPort of [4310, 4311, 45101, 45102]) {
      await expect(
        startTrackedServer({
          port: reservedPort,
          fallbackToFreePort: true,
          localConfigFile: localConfigPath,
          cacheDir,
          sessionsDir,
          pollMs: 5000,
        }),
      ).rejects.toThrow(/reserved port/i);
    }

    // Ephemeral fallback retries when OS returns a port configured in bot-world.local.json.
    const busyPort = await occupyEphemeralPort();
    const realAddress = Server.prototype.address;
    let injectedLocalPortOnce = false;
    const addressSpy = vi.spyOn(Server.prototype, "address").mockImplementation(function (
      this: Server,
    ) {
      const actual = realAddress.call(this);
      if (!injectedLocalPortOnce && actual !== null && typeof actual !== "string") {
        injectedLocalPortOnce = true;
        return { ...actual, port: 45101 };
      }
      return actual;
    });

    try {
      const retried = await startTrackedServer({
        port: busyPort,
        fallbackToFreePort: true,
        localConfigFile: localConfigPath,
        cacheDir,
        sessionsDir,
        pollMs: 5000,
      });
      expect(injectedLocalPortOnce).toBe(true);
      expect(retried.port).not.toBe(45101);
      expect(retried.port).not.toBe(busyPort);
    } finally {
      addressSpy.mockRestore();
    }

    // Malformed bot-world.local.json fails loudly at startup.
    const badLocalConfigPath = join(localConfigDir, "bad.local.json");
    await writeFile(badLocalConfigPath, "{not-valid-json", "utf8");
    await expect(
      startTrackedServer({
        port: 0,
        fallbackToFreePort: true,
        localConfigFile: badLocalConfigPath,
        cacheDir,
        sessionsDir,
        pollMs: 5000,
      }),
    ).rejects.toThrow(ConfigValidationError);

    // Invalid programmatic reservedFallbackPorts option fails loudly.
    await expect(
      startTrackedServer({
        port: 0,
        fallbackToFreePort: true,
        reservedFallbackPorts: [0],
        cacheDir,
        sessionsDir,
        pollMs: 5000,
      }),
    ).rejects.toThrow(ConfigValidationError);

    // BOT_WORLD_LOCAL_CONFIG env var supplies the local config file when no option is given.
    vi.stubEnv("BOT_WORLD_LOCAL_CONFIG", localConfigPath);
    const tempDir = await makeTempDir();
    await expect(
      startServer({
        port: 45101,
        fallbackToFreePort: true,
        cacheDir,
        sessionsDir,
        avatarsFile: join(tempDir, "avatars.json"),
        townFile: join(tempDir, "town.json"),
        configFile: join(tempDir, "bot-world.config.json"),
        pollMs: 5000,
      }),
    ).rejects.toThrow(/reserved port 45101/i);

    // BOT_WORLD_RESERVED_PORTS env var overrides bot-world.local.json.
    vi.stubEnv("BOT_WORLD_RESERVED_PORTS", "45103");
    await expect(
      startTrackedServer({
        port: 45103,
        fallbackToFreePort: true,
        localConfigFile: localConfigPath,
        cacheDir,
        sessionsDir,
        pollMs: 5000,
      }),
    ).rejects.toThrow(/reserved port 45103/i);

    // Empty BOT_WORLD_RESERVED_PORTS clears extra ports while still keeping 4310 and 4311 reserved.
    vi.stubEnv("BOT_WORLD_RESERVED_PORTS", "");
    await expect(
      startTrackedServer({
        port: 4310,
        fallbackToFreePort: true,
        localConfigFile: localConfigPath,
        cacheDir,
        sessionsDir,
        pollMs: 5000,
      }),
    ).rejects.toThrow(/reserved port 4310/i);

    // Explicit reservedFallbackPorts option overrides BOT_WORLD_RESERVED_PORTS env var.
    await expect(
      startTrackedServer({
        port: 45104,
        fallbackToFreePort: true,
        localConfigFile: localConfigPath,
        reservedFallbackPorts: [45104],
        cacheDir,
        sessionsDir,
        pollMs: 5000,
      }),
    ).rejects.toThrow(/reserved port 45104/i);

    vi.unstubAllEnvs();

    // CLI --local-config and --reserved-ports validation and precedence.
    const missingLocalConfigErr = await execFileAsync(process.execPath, [
      "--experimental-strip-types",
      SERVER_ENTRY_PATH,
      "--local-config",
    ]).catch((error: unknown) => error);
    expect(missingLocalConfigErr).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/Missing value for --local-config/i),
    });

    const missingReservedErr = await execFileAsync(process.execPath, [
      "--experimental-strip-types",
      SERVER_ENTRY_PATH,
      "--reserved-ports",
    ]).catch((error: unknown) => error);
    expect(missingReservedErr).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/Missing value for --reserved-ports/i),
    });

    const invalidReservedErr = await execFileAsync(process.execPath, [
      "--experimental-strip-types",
      SERVER_ENTRY_PATH,
      "--reserved-ports",
      "not-a-port",
    ]).catch((error: unknown) => error);
    expect(invalidReservedErr).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/--reserved-ports/i),
    });

    const cliLocalConfigRefused = await execFileAsync(process.execPath, [
      "--experimental-strip-types",
      SERVER_ENTRY_PATH,
      "--local-config",
      localConfigPath,
      "--port",
      "45102",
      "--fallback",
    ]).catch((error: unknown) => error);
    expect(cliLocalConfigRefused).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/Refused to bind reserved port 45102/i),
    });

    // CLI --reserved-ports overrides BOT_WORLD_RESERVED_PORTS and --local-config.
    const cliReservedPortsRefused = await execFileAsync(
      process.execPath,
      [
        "--experimental-strip-types",
        SERVER_ENTRY_PATH,
        "--local-config",
        localConfigPath,
        "--reserved-ports",
        "45105",
        "--port",
        "45105",
        "--fallback",
      ],
      {
        env: { ...process.env, BOT_WORLD_RESERVED_PORTS: "45106" },
      },
    ).catch((error: unknown) => error);
    expect(cliReservedPortsRefused).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/Refused to bind reserved port 45105/i),
    });

    // CLI --reserved-ports "" overrides env/local-config and reaches --static validation without binding.
    const emptyConfigPath = await writeTempConfig({});
    const cliClearReserved = await execFileAsync(
      process.execPath,
      [
        "--experimental-strip-types",
        SERVER_ENTRY_PATH,
        "--config",
        emptyConfigPath,
        "--local-config",
        localConfigPath,
        "--reserved-ports",
        "",
        "--port",
        "45101",
        "--fallback",
        "--static",
        join(localConfigDir, "nonexistent-static"),
      ],
      {
        env: { ...process.env, BOT_WORLD_RESERVED_PORTS: "45101" },
      },
    ).catch((error: unknown) => error);
    expect(cliClearReserved).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/staticDir/i),
    });
  });

  it("skips local reserved-port config when fallbackToFreePort is off so malformed local config does not block startup", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const tempDir = await makeTempDir();
    const townFile = join(tempDir, "town.json");
    const avatarsFile = join(tempDir, "avatars.json");
    const configFile = join(tempDir, "bot-world.config.json");
    const badLocalConfigPath = join(tempDir, "bot-world.local.json");
    await writeHeartbeat(sessionsDir, Date.now());
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: { rows: [] },
    });
    await writeFile(badLocalConfigPath, "{not-valid-json", "utf8");

    const explicitServer = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      townFile,
      avatarsFile,
      configFile,
      localConfigFile: badLocalConfigPath,
      pollMs: 5000,
    });
    const explicitWorld = await fetchWorld(explicitServer.url);
    expect(explicitWorld.status).toBe(200);
    expect(explicitWorld.body.feedStale).toBe(false);

    vi.stubEnv("BOT_WORLD_LOCAL_CONFIG", badLocalConfigPath);
    const envServer = await startServer({
      port: 0,
      cacheDir,
      sessionsDir,
      townFile,
      avatarsFile,
      configFile,
      pollMs: 5000,
    });
    activeServers.push(envServer);
    const envWorld = await fetchWorld(envServer.url);
    expect(envWorld.status).toBe(200);
    expect(envWorld.body.feedStale).toBe(false);
  });

  it("defaults to DEFAULT_FALLBACK_PREFERRED_PORT when fallbackToFreePort is true with no explicit port", async () => {
    expect(DEFAULT_FALLBACK_PREFERRED_PORT).toBe(4320);
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    await writeHeartbeat(sessionsDir, Date.now());
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: { rows: [] },
    });

    const isPortOccupied = async (port: number): Promise<boolean> => {
      const probe = createNetServer();
      return await new Promise<boolean>((resolveProbe, rejectProbe) => {
        probe.once("error", (err: NodeJS.ErrnoException) => {
          if (err.code === "EADDRINUSE") {
            resolveProbe(true);
            return;
          }
          rejectProbe(err);
        });
        probe.once("listening", () => {
          probe.close(() => resolveProbe(false));
        });
        probe.listen(port, "127.0.0.1");
      });
    };

    const first = await startTrackedServer({
      fallbackToFreePort: true,
      cacheDir,
      sessionsDir,
      pollMs: 5000,
    });
    expect(first.host).toBe("127.0.0.1");
    expect(first.port).toBeGreaterThan(0);
    expect(DEFAULT_RESERVED_PORTS.has(first.port)).toBe(false);
    expect((await fetchWorld(first.url)).status).toBe(200);
    if (first.port !== DEFAULT_FALLBACK_PREFERRED_PORT) {
      expect(await isPortOccupied(DEFAULT_FALLBACK_PREFERRED_PORT)).toBe(true);
    }

    // With 4320 now guaranteed occupied, a second no-port fallback server must bind a free non-reserved port.
    const second = await startTrackedServer({
      fallbackToFreePort: true,
      cacheDir,
      sessionsDir,
      pollMs: 5000,
    });
    expect(second.host).toBe("127.0.0.1");
    expect(second.port).toBeGreaterThan(0);
    expect(second.port).not.toBe(DEFAULT_FALLBACK_PREFERRED_PORT);
    expect(second.port).not.toBe(first.port);
    expect(DEFAULT_RESERVED_PORTS.has(second.port)).toBe(false);
    expect((await fetchWorld(second.url)).status).toBe(200);
  });

  it("does not serve desktop main-process artifacts when they live in sibling dist-desktop/", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const appRoot = await makeTempDir();
    const staticDir = join(appRoot, "dist");
    const desktopDir = join(appRoot, "dist-desktop");
    await mkdir(staticDir, { recursive: true });
    await mkdir(desktopDir, { recursive: true });
    await writeFile(join(staticDir, "index.html"), "<!doctype html><title>UI</title>", "utf8");
    await writeFile(join(desktopDir, "main.mjs"), "export const desktop = true;\n", "utf8");
    await writeFile(join(desktopDir, "pack-config.json"), '{"repoDataDir":"/abs/data"}\n', "utf8");

    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      staticDir,
      pollMs: 5000,
    });

    for (const oldDesktopPath of ["/desktop/main.mjs", "/desktop/pack-config.json"]) {
      const res = await fetch(`${server.url}${oldDesktopPath}`);
      expect(res.status, `expected 404 for ${oldDesktopPath}`).toBe(404);
      expect(await res.json()).toEqual({ error: "Not found" });
    }

    for (const traversalPath of ["/../dist-desktop/main.mjs", "/../dist-desktop/pack-config.json"]) {
      const res = await requestWithHost(server.port, traversalPath, `127.0.0.1:${server.port}`);
      expect(res.status, `expected 403 for ${traversalPath}`).toBe(403);
      expect(res.rawText).not.toContain("/abs/data");
    }
  });

  it("exposes visit activity, activitySince, external packages, and rosterOnly on /api/world and enforces config privacy and roles across feed, state, and server", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const synthReviewerId = "bot-reviewer-1";
    const synthPrivateId = "bot-private-1";
    const synthLoopPrivateId = "bot-private-2";
    const privacy = { rosterOnly: new Set([synthPrivateId, synthLoopPrivateId]) };
    const roles = { reviewer: new Set([synthReviewerId]) };
    const configFile = await writeTempConfig({
      privacy: { rosterOnly: [synthPrivateId, synthLoopPrivateId] },
      roles: { reviewer: [synthReviewerId] },
    });
    const sentinel = "x-privacy-sentinel-never-leak-9f4c";
    const now = Date.now();
    const externalTs = now - 30_000;
    const collabTs = now - 25_000;
    const reviewTs = now - 4 * 60 * 1000;
    const libraryTs = now - 2 * 60 * 1000;
    const clockTs = now - 60_000;
    const cafeTs = now - 45_000;
    await writeHeartbeat(sessionsDir, now);

    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [
          {
            id: "bot-ext-recipient",
            name: "SynthExternalRecipient",
            lastActivityAt: externalTs,
            description: sentinel,
            lastEntry: { text: sentinel, sessionPreview: sentinel },
          },
          {
            id: "bot-collab-a",
            name: "SynthCollabA",
            lastActivityAt: collabTs,
            description: sentinel,
            lastEntry: { text: sentinel, sessionPreview: sentinel },
          },
          {
            id: "bot-collab-b",
            name: "SynthCollabB",
            lastActivityAt: now - 30 * 60 * 1000,
            description: sentinel,
            lastEntry: { text: sentinel, sessionPreview: sentinel },
          },
          {
            id: synthReviewerId,
            name: "SynthReviewer",
            lastActivityAt: reviewTs,
            description: sentinel,
            lastEntry: { text: sentinel, sessionPreview: sentinel },
          },
          {
            id: "bot-review-peer",
            name: "SynthReviewPeer",
            lastActivityAt: reviewTs,
            description: sentinel,
            lastEntry: { text: sentinel, sessionPreview: sentinel },
          },
          {
            id: "bot-library",
            name: "SynthLibrary",
            lastActivityAt: libraryTs,
            description: sentinel,
            lastEntry: { text: sentinel, sessionPreview: sentinel },
          },
          {
            id: "bot-clock",
            name: "SynthClock",
            lastActivityAt: clockTs,
            description: sentinel,
            lastEntry: { text: sentinel, sessionPreview: sentinel },
          },
          {
            id: "bot-cafe",
            name: "SynthCafe",
            lastActivityAt: cafeTs,
            description: sentinel,
            lastEntry: { text: sentinel, sessionPreview: sentinel },
          },
          {
            id: "bot-private-caller",
            name: "SynthPrivateCaller",
            lastActivityAt: externalTs,
            description: sentinel,
            lastEntry: { text: sentinel, sessionPreview: sentinel },
          },
          {
            id: synthPrivateId,
            name: "SynthPrivate",
            lastActivityAt: externalTs,
            awaitingUserResponse: true,
            description: sentinel,
            lastEntry: { text: sentinel, sessionPreview: sentinel },
          },
          {
            id: synthLoopPrivateId,
            name: "SynthPrivateLoop",
            lastActivityAt: externalTs,
            description: sentinel,
            lastEntry: { text: sentinel, sessionPreview: sentinel },
          },
        ],
      },
    });

    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-ext-recipient",
      {
        schemaVersion: 1,
        value: {
          entries: [
            {
              kind: "message",
              role: "user",
              timestampMs: externalTs,
              fromAgent: {
                id: "ext-cloud-99",
                name: "CloudRunner",
                kind: "cloud-agent",
                secondaryText: sentinel,
              },
              content: sentinel,
              richText: sentinel,
              secondaryText: sentinel,
              message: { type: "text", text: sentinel, richText: sentinel },
              response: sentinel,
            },
          ],
        },
      },
    );

    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-collab-a",
      {
        schemaVersion: 1,
        value: {
          entries: [
            {
              kind: "message",
              role: "assistant",
              timestampMs: collabTs,
              toAgent: { id: "bot-collab-b", name: "SynthCollabB", kind: "agent" },
              content: sentinel,
              richText: sentinel,
              message: { type: "text", text: sentinel, richText: sentinel },
              response: sentinel,
            },
          ],
        },
      },
    );

    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-collab-b",
      {
        schemaVersion: 1,
        value: {
          entries: [
            {
              kind: "message",
              role: "user",
              timestampMs: collabTs + 2_000,
              fromAgent: { id: "bot-collab-a", name: "SynthCollabA", kind: "agent" },
              content: sentinel,
              richText: sentinel,
              message: { type: "text", text: sentinel, richText: sentinel },
              response: sentinel,
            },
          ],
        },
      },
    );

    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-review-peer",
      {
        schemaVersion: 1,
        value: {
          entries: [
            {
              kind: "message",
              role: "assistant",
              timestampMs: reviewTs,
              toAgent: { id: synthReviewerId, name: "SynthReviewer", kind: "agent" },
              content: sentinel,
              richText: sentinel,
              message: { type: "text", text: sentinel },
            },
          ],
        },
      },
    );

    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-library",
      {
        schemaVersion: 1,
        value: {
          entries: [
            {
              kind: "user-attachment",
              timestampMs: libraryTs,
              file_name: `${sentinel}.pdf`,
              file_path: `/private/tmp/${sentinel}.pdf`,
              content: sentinel,
              richText: sentinel,
              secondaryText: sentinel,
            },
          ],
        },
      },
    );

    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-clock",
      {
        schemaVersion: 1,
        value: {
          entries: [
            {
              kind: "event",
              timestampMs: clockTs,
              event: {
                type: "automation-changed",
                action: "enabled",
                automationName: sentinel,
                automationId: sentinel,
                secondaryText: sentinel,
              },
              content: sentinel,
              richText: sentinel,
              secondaryText: sentinel,
            },
          ],
        },
      },
    );

    const cafeEntries: Record<string, unknown>[] = [];
    for (let idx = 0; idx < 12; idx += 1) {
      cafeEntries.push({
        kind: "message",
        role: "assistant",
        timestampMs: cafeTs - (11 - idx) * 5 * 60 * 1000,
        content: sentinel,
        richText: sentinel,
        message: { type: "text", text: sentinel },
      });
    }

    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-cafe",
      {
        schemaVersion: 1,
        value: {
          entries: cafeEntries,
        },
      },
    );

    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-private-caller",
      {
        schemaVersion: 1,
        value: {
          entries: [
            {
              kind: "message",
              role: "user",
              timestampMs: externalTs,
              fromAgent: { id: synthPrivateId, name: "SynthPrivate", kind: "agent" },
              content: sentinel,
              richText: sentinel,
              message: { type: "text", text: sentinel },
            },
          ],
        },
      },
    );

    const privateFile = await writeSlice(
      cacheDir,
      `sand.client.slice.account.acct-1.transcript.replicas.${synthPrivateId}`,
      `{unreadable-private ${sentinel}`,
    );
    const loopName = encodeSliceName(
      `sand.client.slice.account.acct-1.transcript.replicas.${synthLoopPrivateId}`,
    );
    await symlink(loopName, join(cacheDir, loopName));
    await chmod(privateFile, 0o000);

    try {
      await expect(readFile(privateFile, "utf8")).rejects.toThrow();

      // Verify each layer directly never leaks the sentinel and never opens/stats roster-only files.
      const roster = await readRoster(cacheDir);
      expect(findLeakedText(roster, FORBIDDEN_KEYS, sentinel)).toEqual([]);
      expect(JSON.stringify(roster)).not.toContain(sentinel);

      const activity = await readActivity(
        cacheDir,
        roster.map((bot) => bot.id),
        undefined,
        privacy,
      );
      expect(activity[synthPrivateId]).toBeUndefined();
      expect(activity[synthLoopPrivateId]).toBeUndefined();
      expect(findLeakedText(activity, FORBIDDEN_KEYS, sentinel)).toEqual([]);
      expect(JSON.stringify(activity)).not.toContain(sentinel);

      const computed = computeStates(roster, activity, now, undefined, { privacy, roles });
      expect(findLeakedText(computed, FORBIDDEN_KEYS, sentinel)).toEqual([]);
      expect(JSON.stringify(computed)).not.toContain(sentinel);

      const computedPackages = computePackages(roster, activity, now, undefined, privacy);
      expect(findLeakedText(computedPackages, FORBIDDEN_KEYS, sentinel)).toEqual([]);
      expect(JSON.stringify(computedPackages)).not.toContain(sentinel);
      expect(JSON.stringify(computedPackages)).not.toContain("ext-cloud-99");
      expect(JSON.stringify(computedPackages)).not.toContain("CloudRunner");
      expect(JSON.stringify(computedPackages)).not.toContain("SynthCollabA");
      expect(JSON.stringify(computedPackages)).not.toContain("SynthCollabB");
      expect(JSON.stringify(computedPackages)).not.toContain(synthPrivateId);
      expect(JSON.stringify(computedPackages)).not.toContain(synthLoopPrivateId);

      const fullTownFile = join(await makeTempDir(), "full-town.json");
      await writeFile(
        fullTownFile,
        `${JSON.stringify({ schemaVersion: 2, spec: buildFullCatalogTownSpec(8) }, null, 2)}\n`,
        "utf8",
      );

      const server = await startTrackedServer({
        port: 0,
        cacheDir,
        sessionsDir,
        configFile,
        townFile: fullTownFile,
        pollMs: 5000,
      });

      const { status, body, rawText } = await fetchWorld(server.url);
      expect(status).toBe(200);
      expect(body.feedStale).toBe(false);
      expect(Object.keys(body).sort()).toEqual([...ALLOWED_TOP_LEVEL_KEYS]);
      expect(findLeakedText(body, FORBIDDEN_KEYS, sentinel)).toEqual([]);
      expect(rawText).not.toContain(sentinel);
      expect(rawText).not.toContain("ext-cloud-99");
      expect(rawText).not.toContain("CloudRunner");

      // Only the external inbound message yields a package; bot-to-bot handoffs yield none.
      expect(body.packages).toHaveLength(1);
      expect(body.packages[0]).toMatchObject({
        toBotId: "bot-ext-recipient",
        receivedAt: externalTs,
      });
      for (const pkg of body.packages) {
        expect(Object.keys(pkg).sort()).toEqual([...ALLOWED_PACKAGE_KEYS]);
        expect(pkg.toBotId).not.toBe(synthPrivateId);
      }
      const packagesJson = JSON.stringify(body.packages);
      expect(packagesJson).not.toContain(sentinel);
      expect(packagesJson).not.toContain("ext-cloud-99");
      expect(packagesJson).not.toContain("CloudRunner");
      expect(packagesJson).not.toContain("SynthPrivate");
      expect(packagesJson).not.toContain(synthPrivateId);

      const botById = new Map(body.bots.map((bot) => [bot.id, bot]));
      expect(botById.get("bot-ext-recipient")).toMatchObject({
        state: "working",
        peers: [],
        activity: "post-office",
        activitySince: externalTs,
        rosterOnly: false,
      });
      expect(botById.get("bot-collab-a")).toMatchObject({
        state: "collaborating",
        activity: null,
        activitySince: null,
        rosterOnly: false,
      });
      expect(botById.get("bot-collab-b")).toMatchObject({
        state: "collaborating",
        activity: null,
        activitySince: null,
        rosterOnly: false,
      });
      expect(botById.get(synthReviewerId)).toMatchObject({
        state: "collaborating",
        activity: "review-desk",
        activitySince: reviewTs,
        rosterOnly: false,
      });
      expect(botById.get("bot-review-peer")).toMatchObject({
        state: "collaborating",
        activity: "review-desk",
        activitySince: reviewTs,
        rosterOnly: false,
      });
      expect(botById.get("bot-library")).toMatchObject({
        state: "idle",
        activity: "library",
        activitySince: libraryTs,
        rosterOnly: false,
      });
      expect(botById.get("bot-clock")).toMatchObject({
        state: "idle",
        activity: "clock-tower",
        activitySince: clockTs,
        rosterOnly: false,
      });
      expect(botById.get("bot-cafe")).toMatchObject({
        state: "idle",
        activity: "cafe",
        activitySince: cafeTs,
        rosterOnly: false,
      });
      expect(botById.get("bot-private-caller")).toMatchObject({
        state: "working",
        peers: [],
        activity: null,
        activitySince: null,
        rosterOnly: false,
      });
      expect(botById.get(synthPrivateId)).toMatchObject({
        state: "idle",
        peers: [],
        activity: null,
        activitySince: null,
        rosterOnly: true,
      });
      expect(botById.get(synthLoopPrivateId)).toMatchObject({
        state: "idle",
        peers: [],
        activity: null,
        activitySince: null,
        rosterOnly: true,
      });
    } finally {
      await chmod(privateFile, 0o600);
    }
  });

  it("fails loudly at startup on malformed or schema-invalid configFile and supports CLI --config", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const badJsonConfig = await writeTempConfig("{not-valid-json");
    const unknownKeyConfig = await writeTempConfig({ privacy: { nope: [] } });
    const legacyQaConfig = await writeTempConfig({ roles: { qa: ["bot-qa"] } });
    const badAvatarConfig = await writeTempConfig({ avatars: { "bot-a": { race: "goblin" } } });
    const validConfig = await writeTempConfig({
      privacy: { rosterOnly: ["bot-private"] },
      roles: { reviewer: ["bot-reviewer"] },
      avatars: { "bot-styled": { race: "dark-elf" } },
    });

    for (const badPath of [badJsonConfig, unknownKeyConfig, legacyQaConfig, badAvatarConfig]) {
      await expect(
        startTrackedServer({
          port: 0,
          cacheDir,
          sessionsDir,
          configFile: badPath,
          pollMs: 5000,
        }),
      ).rejects.toThrow(ConfigValidationError);
    }

    // CLI --config missing value exits non-zero with a clear message.
    const missingArgErr = await execFileAsync(process.execPath, [
      "--experimental-strip-types",
      SERVER_ENTRY_PATH,
      "--config",
    ]).catch((error: unknown) => error);
    expect(missingArgErr).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/Missing value for --config/i),
    });

    // CLI --config pointing to an invalid file fails loudly before polling or binding.
    const invalidCliErr = await execFileAsync(process.execPath, [
      "--experimental-strip-types",
      SERVER_ENTRY_PATH,
      "--config",
      unknownKeyConfig,
      "--static",
      join(cacheDir, "nonexistent-static"),
    ]).catch((error: unknown) => error);
    expect(invalidCliErr).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/unknown key/i),
    });

    // CLI --config pointing to a valid file passes config validation and reaches --static validation.
    const validCliErr = await execFileAsync(process.execPath, [
      "--experimental-strip-types",
      SERVER_ENTRY_PATH,
      "--config",
      validConfig,
      "--static",
      join(cacheDir, "nonexistent-static"),
    ]).catch((error: unknown) => error);
    expect(validCliErr).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/staticDir/i),
    });
  });

  it("derives cacheDir and sessionsDir from config.grokBotDataDir unless explicitly overridden", async () => {
    const customDataDir = await makeTempDir();
    const customCacheDir = join(customDataDir, "sand-client-persistence");
    const customSessionsDir = join(customDataDir, "dune-reliability", "sessions");
    await mkdir(customCacheDir, { recursive: true });
    await mkdir(customSessionsDir, { recursive: true });

    const now = Date.now();
    await writeHeartbeat(customSessionsDir, now);
    await writeSlice(customCacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-alpha", name: "Alpha", lastActivityAt: now - 30_000 }],
      },
    });

    const configFile = await writeTempConfig({ grokBotDataDir: customDataDir });

    // Omit cacheDir and sessionsDir so the server resolves both from config.grokBotDataDir.
    const server = await startTrackedServer({
      port: 0,
      configFile,
      pollMs: 5000,
    });

    const { status, body } = await fetchWorld(server.url);
    expect(status).toBe(200);
    expect(body.feedStale).toBe(false);
    expect(body.error).toBeNull();
    expect(body.bots.map((bot) => bot.id)).toEqual(["bot-alpha"]);

    // Explicit cacheDir/sessionsDir options still take precedence over config.grokBotDataDir.
    const overrideCacheDir = await makeTempDir();
    const overrideSessionsDir = await makeTempDir();
    await writeHeartbeat(overrideSessionsDir, now);
    await writeSlice(overrideCacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-beta", name: "Beta", lastActivityAt: now - 30_000 }],
      },
    });

    const overrideServer = await startTrackedServer({
      port: 0,
      cacheDir: overrideCacheDir,
      sessionsDir: overrideSessionsDir,
      configFile,
      pollMs: 5000,
    });

    const overrideWorld = await fetchWorld(overrideServer.url);
    expect(overrideWorld.status).toBe(200);
    expect(overrideWorld.body.feedStale).toBe(false);
    expect(overrideWorld.body.bots.map((bot) => bot.id)).toEqual(["bot-beta"]);

    // Invalid grokBotDataDir fails loudly at startup.
    const badDataDirConfig = await writeTempConfig({ grokBotDataDir: "relative/path" });
    await expect(
      startTrackedServer({
        port: 0,
        configFile: badDataDirConfig,
        pollMs: 5000,
      }),
    ).rejects.toThrow(ConfigValidationError);
  });

  it("serves GET/PUT /api/town for default and saved specs without auto-growing homes, persists across restarts, and writes no bot ids or names", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const storeDir = await makeTempDir();
    const townFile = join(storeDir, "town.json");
    const now = Date.now();
    await writeHeartbeat(sessionsDir, now);

    const syntheticRoster = [
      { id: "bot-alpha", name: "Alpha", lastActivityAt: now - 30_000 },
      { id: "bot-beta", name: "Beta", lastActivityAt: now - 60_000 },
    ];
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: { rows: syntheticRoster },
    });

    const server1 = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      townFile,
      pollMs: 5000,
    });

    // Missing town.json returns default quietly.
    const defaultRes = await fetch(`${server1.url}/api/town`);
    expect(defaultRes.status).toBe(200);
    expect(defaultRes.headers.get("cache-control")).toBe("no-store");
    expect(await defaultRes.json()).toEqual({ spec: null, source: "default", error: null });

    const headDefault = await fetch(`${server1.url}/api/town`, { method: "HEAD" });
    expect(headDefault.status).toBe(200);
    expect(Number(headDefault.headers.get("content-length"))).toBeGreaterThan(0);
    expect(await headDefault.text()).toBe("");

    // Valid PUT saves atomically as schema 4 without writing a backup and returns the saved spec.
    const editedSpec = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const expectedEdited = migrateTownSpecToFreeform(editedSpec);
    const putRes = await fetch(`${server1.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ spec: editedSpec }),
    });
    expect(putRes.status).toBe(200);
    expect(putRes.headers.get("cache-control")).toBe("no-store");
    expect(await putRes.json()).toEqual({
      spec: expectedEdited,
      source: "saved",
      error: null,
    });

    const savedGetRes = await fetch(`${server1.url}/api/town`);
    expect(savedGetRes.status).toBe(200);
    expect(await savedGetRes.json()).toEqual({
      spec: expectedEdited,
      source: "saved",
      error: null,
    });

    // Persisted file has schemaVersion 4, exact spec, no backup file, and zero bot ids or names.
    expect(await readdir(storeDir)).toEqual(["town.json"]);
    const rawDiskText = await readFile(townFile, "utf8");
    expect(JSON.parse(rawDiskText)).toEqual({
      schemaVersion: 4,
      spec: expectedEdited,
    });
    for (const bot of syntheticRoster) {
      expect(rawDiskText).not.toContain(bot.id);
      expect(rawDiskText).not.toContain(bot.name);
    }

    // Restarting preserves the saved town.
    await server1.stop();
    const server2 = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      townFile,
      pollMs: 5000,
    });
    const afterRestartRes = await fetch(`${server2.url}/api/town`);
    expect(afterRestartRes.status).toBe(200);
    expect(await afterRestartRes.json()).toEqual({
      spec: expectedEdited,
      source: "saved",
      error: null,
    });

    // With 13 bots and no saved town yet, PUT does not auto-grow homes and accepts an edited 24x24 spec.
    const largeCacheDir = await makeTempDir();
    const largeTownFile = join(await makeTempDir(), "town.json");
    const thirteenBots: { readonly id: string; readonly name: string; readonly lastActivityAt: number }[] = [];
    for (let index = 0; index < 13; index += 1) {
      thirteenBots.push({
        id: `bot-synth-${index + 1}`,
        name: `SynthBot${index + 1}`,
        lastActivityAt: now - 10_000,
      });
    }
    await writeSlice(largeCacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: { rows: thirteenBots },
    });
    const largeServer = await startTrackedServer({
      port: 0,
      cacheDir: largeCacheDir,
      sessionsDir,
      townFile: largeTownFile,
      pollMs: 5000,
    });

    const valid13 = placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17);
    const ok13Put = await fetch(`${largeServer.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: valid13 }),
    });
    expect(ok13Put.status).toBe(200);
    const disk13Text = await readFile(largeTownFile, "utf8");
    for (const bot of thirteenBots) {
      expect(disk13Text).not.toContain(bot.id);
      expect(disk13Text).not.toContain(bot.name);
    }
  });

  it("returns default with error on GET /api/town for corrupt files, logs one loud stderr line, leaves the file untouched until explicit valid PUT", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const storeDir = await makeTempDir();
    const townFile = join(storeDir, "town.json");
    await writeHeartbeat(sessionsDir, Date.now());
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: { rows: [{ id: "bot-alpha", name: "Alpha", lastActivityAt: Date.now() }] },
    });

    const corruptRaw = '{"schemaVersion": 99, "spec": {}}\n';
    await writeFile(townFile, corruptRaw, "utf8");

    const stderrChunks: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    });

    try {
      const server = await startTrackedServer({
        port: 0,
        cacheDir,
        sessionsDir,
        townFile,
        pollMs: 5000,
      });

      const firstGet = await fetch(`${server.url}/api/town`);
      const firstBody: unknown = await firstGet.json();
      expect(firstGet.status).toBe(200);
      expect(firstBody).toEqual({
        spec: null,
        source: "default",
        error: expect.stringMatching(/schemaVersion.*expected 1/i),
      });
      expect(JSON.stringify(firstBody)).not.toContain(storeDir);

      // Repeated GET returns the same fallback without duplicating the stderr line.
      const secondGet = await fetch(`${server.url}/api/town`);
      expect(secondGet.status).toBe(200);
      expect(await secondGet.json()).toEqual(firstBody);
      expect(stderrChunks).toHaveLength(1);
      expect(stderrChunks[0]).toContain(townFile);
      expect(await readFile(townFile, "utf8")).toBe(corruptRaw);

      // Invalid PUT leaves the corrupt file untouched.
      const invalidSpec = placeRoom(DEFAULT_TOWN_SPEC(), "cafe", 1, 11);
      const badPut = await fetch(`${server.url}/api/town`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ spec: invalidSpec }),
      });
      expect(badPut.status).toBe(422);
      expect(await readFile(townFile, "utf8")).toBe(corruptRaw);

      // Valid explicit PUT replaces the corrupt file and clears the error.
      const validSpec = DEFAULT_TOWN_SPEC();
      const expectedValid = migrateTownSpecToFreeform(validSpec);
      const goodPut = await fetch(`${server.url}/api/town`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ spec: validSpec }),
      });
      expect(goodPut.status).toBe(200);
      expect(await goodPut.json()).toEqual({ spec: expectedValid, source: "saved", error: null });

      const recoveredGet = await fetch(`${server.url}/api/town`);
      expect(recoveredGet.status).toBe(200);
      expect(await recoveredGet.json()).toEqual({ spec: expectedValid, source: "saved", error: null });
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("rejects invalid, shrinking, wrong-Content-Type, oversized, bad-envelope, disallowed-Host, and non-GET/PUT requests on /api/town without touching disk", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const storeDir = await makeTempDir();
    const townFile = join(storeDir, "town.json");
    await writeHeartbeat(sessionsDir, Date.now());
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: { rows: [{ id: "bot-alpha", name: "Alpha", lastActivityAt: Date.now() }] },
    });

    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      townFile,
      pollMs: 5000,
    });

    // Save an expanded town first so shrink checks test against the persisted dimensions.
    const expanded: TownSpec = { ...expandTown(DEFAULT_TOWN_SPEC(), "S", 10), cols: 30 };
    const seedRes = await fetch(`${server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: expanded }),
    });
    expect(seedRes.status).toBe(200);
    const savedBytesBefore = await readFile(townFile);

    // Shrink rows -> 422 with validator message.
    const shrunkRows: TownSpec = { ...expanded, rows: expanded.rows - 1 };
    const shrinkRowsRes = await fetch(`${server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: shrunkRows }),
    });
    expect(shrinkRowsRes.status).toBe(422);
    expect(await shrinkRowsRes.json()).toEqual({
      error: expect.stringMatching(/rows.*cannot shrink/i),
    });

    // Shrink cols -> 422 with validator message.
    const shrunkCols: TownSpec = { ...expanded, cols: expanded.cols - 1 };
    const shrinkColsRes = await fetch(`${server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: shrunkCols }),
    });
    expect(shrinkColsRes.status).toBe(422);
    expect(await shrinkColsRes.json()).toEqual({
      error: expect.stringMatching(/cols.*cannot shrink/i),
    });

    // Overlapping room -> 422 with validator message.
    const overlapping = placeRoom(expanded, "cafe", 1, 11);
    const overlappingRes = await fetch(`${server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: overlapping }),
    });
    expect(overlappingRes.status).toBe(422);
    expect(await overlappingRes.json()).toEqual({
      error: expect.stringMatching(/overlaps room/i),
    });

    // Missing Content-Type -> 400.
    const missingCt = await requestWithHost(
      server.port,
      "/api/town",
      `127.0.0.1:${server.port}`,
      { method: "PUT", body: JSON.stringify({ spec: expanded }) },
    );
    expect(missingCt.status).toBe(400);

    // Non-JSON Content-Type -> 400.
    for (const badCt of ["text/plain", "application/x-www-form-urlencoded", "text/html"]) {
      const res = await fetch(`${server.url}/api/town`, {
        method: "PUT",
        headers: { "Content-Type": badCt },
        body: JSON.stringify({ spec: expanded }),
      });
      expect(res.status, `expected 400 for Content-Type ${badCt}`).toBe(400);
    }

    // Malformed JSON -> 400.
    const badJson = await fetch(`${server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: "{bad-json",
    });
    expect(badJson.status).toBe(400);

    // Bad request envelope (missing spec, non-object, unknown key) -> 400.
    for (const badEnvelope of [{}, [], { spec: expanded, botId: "bot-alpha" }]) {
      const res = await fetch(`${server.url}/api/town`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(badEnvelope),
      });
      expect(res.status).toBe(400);
    }

    // Oversized body (> 256 KiB) -> 413.
    const oversized = await fetch(`${server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: expanded, pad: "x".repeat(260 * 1024) }),
    });
    expect(oversized.status).toBe(413);

    // Disallowed Host on GET and PUT -> 403.
    const evilGet = await requestWithHost(server.port, "/api/town", `evil.example:${server.port}`);
    expect(evilGet.status).toBe(403);
    expect(JSON.parse(evilGet.rawText)).toEqual({ error: "Forbidden host" });

    const evilPut = await requestWithHost(server.port, "/api/town", `evil.example:${server.port}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: expanded }),
    });
    expect(evilPut.status).toBe(403);
    expect(JSON.parse(evilPut.rawText)).toEqual({ error: "Forbidden host" });

    // Non-GET/HEAD/PUT methods -> 405 with Allow: GET, HEAD, PUT.
    for (const method of ["POST", "DELETE", "PATCH"]) {
      const res = await fetch(`${server.url}/api/town`, { method });
      expect(res.status, `expected 405 for ${method}`).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD, PUT");
    }

    // Unknown sub-route -> 404.
    const nestedRes = await fetch(`${server.url}/api/town/extra`);
    expect(nestedRes.status).toBe(404);

    // Saved file stayed byte-identical through every rejected request.
    const savedBytesAfter = await readFile(townFile);
    expect(savedBytesAfter.equals(savedBytesBefore)).toBe(true);
  });

  it("supports explicit PUT /api/town { reset: true } to restore default size while rejecting forged shrink PUT { spec } and bad reset envelopes", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const storeDir = await makeTempDir();
    const townFile = join(storeDir, "town.json");
    const now = Date.now();
    await writeHeartbeat(sessionsDir, now);
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [
          { id: "bot-alpha", name: "Alpha", lastActivityAt: now - 30_000 },
          { id: "bot-beta", name: "Beta", lastActivityAt: now - 60_000 },
        ],
      },
    });

    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      townFile,
      pollMs: 5000,
    });

    // Save an expanded + edited town first.
    const expandedEdited = expandTown(placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17), "S", 10);
    const seedRes = await fetch(`${server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: expandedEdited }),
    });
    expect(seedRes.status).toBe(200);
    const expandedBytes = await readFile(townFile);

    // Forged PUT { spec: DEFAULT_TOWN_SPEC() } without the reset flag is rejected as 422 shrink.
    const forgedDefaultPut = await fetch(`${server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: DEFAULT_TOWN_SPEC() }),
    });
    expect(forgedDefaultPut.status).toBe(422);
    expect(await forgedDefaultPut.json()).toEqual({
      error: expect.stringMatching(/cannot shrink/i),
    });

    // Invalid reset envelopes are rejected as 400 and leave disk untouched.
    for (const badReset of [
      { reset: false },
      { reset: "true" },
      { reset: true, spec: DEFAULT_TOWN_SPEC() },
      { reset: true, extra: 1 },
    ]) {
      const res = await fetch(`${server.url}/api/town`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(badReset),
      });
      expect(res.status, `expected 400 for ${JSON.stringify(badReset)}`).toBe(400);
    }
    expect((await readFile(townFile)).equals(expandedBytes)).toBe(true);

    // Explicit PUT { reset: true } still enforces Content-Type and Host protections.
    const badCtReset = await requestWithHost(
      server.port,
      "/api/town",
      `127.0.0.1:${server.port}`,
      { method: "PUT", body: JSON.stringify({ reset: true }) },
    );
    expect(badCtReset.status).toBe(400);

    const badHostReset = await requestWithHost(
      server.port,
      "/api/town",
      `evil.example:${server.port}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reset: true }),
      },
    );
    expect(badHostReset.status).toBe(403);
    expect((await readFile(townFile)).equals(expandedBytes)).toBe(true);

    // Explicit PUT { reset: true } restores the 24x24 default at its default size as schema 4.
    const expectedDefault = migrateTownSpecToFreeform(DEFAULT_TOWN_SPEC());
    const resetRes = await fetch(`${server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reset: true }),
    });
    expect(resetRes.status).toBe(200);
    expect(resetRes.headers.get("cache-control")).toBe("no-store");
    expect(await resetRes.json()).toEqual({
      spec: expectedDefault,
      source: "saved",
      error: null,
    });
    expect(JSON.parse(await readFile(townFile, "utf8"))).toEqual({
      schemaVersion: 4,
      spec: expectedDefault,
    });

    // Even with 13 bots on the roster, reset restores the fixed 24x24 default spec (not 13 homes).
    const largeCacheDir = await makeTempDir();
    const largeTownFile = join(await makeTempDir(), "town.json");
    const thirteenBots: { readonly id: string; readonly name: string; readonly lastActivityAt: number }[] = [];
    for (let index = 0; index < 13; index += 1) {
      thirteenBots.push({
        id: `bot-synth-${index + 1}`,
        name: `SynthBot${index + 1}`,
        lastActivityAt: now - 10_000,
      });
    }
    await writeSlice(largeCacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: { rows: thirteenBots },
    });
    const largeServer = await startTrackedServer({
      port: 0,
      cacheDir: largeCacheDir,
      sessionsDir,
      townFile: largeTownFile,
      pollMs: 5000,
    });

    const expanded13 = expandTown(DEFAULT_TOWN_SPEC(), "S", 10);
    const seed13Res = await fetch(`${largeServer.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: expanded13 }),
    });
    expect(seed13Res.status).toBe(200);

    // Forged PUT { spec: DEFAULT_TOWN_SPEC() } is still 422.
    const forged13Res = await fetch(`${largeServer.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: DEFAULT_TOWN_SPEC() }),
    });
    expect(forged13Res.status).toBe(422);

    // Explicit reset returns the fixed 24x24 default regardless of bot count.
    const reset13Res = await fetch(`${largeServer.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reset: true }),
    });
    expect(reset13Res.status).toBe(200);
    expect(await reset13Res.json()).toEqual({
      spec: expectedDefault,
      source: "saved",
      error: null,
    });
  });

  it("gates /api/world visit activities by loaded town rooms, updates immediately on PUT /api/town, and migrates legacy v1 home assignments once on startup", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const storeDir = await makeTempDir();
    const townFile = join(storeDir, "town.json");
    const now = Date.now();
    await writeHeartbeat(sessionsDir, now);

    const cafeTs = now - 10_000;
    const libTs = now - 20_000;
    const clockTs = now - 15_000;
    const extTs = now - 12_000;

    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [
          { id: "bot-cafe-gate", name: "CafeBot", lastActivityAt: cafeTs },
          { id: "bot-lib-gate", name: "LibBot", lastActivityAt: libTs },
          { id: "bot-clock-gate", name: "ClockBot", lastActivityAt: clockTs },
          { id: "bot-post-gate", name: "PostBot", lastActivityAt: extTs },
        ],
      },
    });

    const cafeEntries: { readonly kind: string; readonly role: string; readonly timestampMs: number }[] = [];
    for (let idx = 0; idx < 12; idx += 1) {
      cafeEntries.push({
        kind: "message",
        role: "assistant",
        timestampMs: cafeTs - (11 - idx) * 1000,
      });
    }
    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-cafe-gate",
      {
        schemaVersion: 1,
        value: { entries: cafeEntries },
      },
    );
    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-lib-gate",
      {
        schemaVersion: 1,
        value: {
          entries: [{ kind: "user-attachment", role: "user", timestampMs: libTs }],
        },
      },
    );
    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-clock-gate",
      {
        schemaVersion: 1,
        value: {
          entries: [
            { kind: "event", role: null, timestampMs: clockTs, event: { type: "automation-changed" } },
          ],
        },
      },
    );
    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-1.transcript.replicas.bot-post-gate",
      {
        schemaVersion: 1,
        value: {
          entries: [
            {
              kind: "message",
              role: "user",
              timestampMs: extTs,
              fromAgent: { id: "ext-cloud-gate", name: "ExternalRunner" },
            },
          ],
        },
      },
    );

    // Pre-seed a legacy v1 town file with 2 unassigned homes (office, park, cafe, 2 homes; no library/clock-tower/post-office).
    const v1Spec = placeRoom(DEFAULT_TOWN_SPEC(), "home", 1, 16);
    const v1RawText = `${JSON.stringify({ schemaVersion: 1, spec: v1Spec }, null, 2)}\n`;
    await writeFile(townFile, v1RawText, "utf8");

    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      townFile,
      pollMs: 5000,
    });

    // 1. Legacy v1 file was migrated once on startup from sticky hash onto beds, backed up first, and persisted as v4.
    const townRes = await fetch(`${server.url}/api/town`);
    const townBody: unknown = await townRes.json();
    expect(townBody).toMatchObject({ source: "saved", error: null });
    const migratedSpec =
      typeof townBody === "object" && townBody !== null && "spec" in townBody
        ? validateFreeformTownSpec(townBody.spec)
        : null;
    expect(migratedSpec).not.toBeNull();
    const migratedBeds = migratedSpec?.items.filter((item) => item.kind === "bed") ?? [];
    expect(migratedBeds).toHaveLength(2);
    expect(migratedBeds.every((bed) => typeof bed.assignedBotId === "string")).toBe(true);
    expect(new Set(migratedBeds.map((bed) => bed.assignedBotId)).size).toBe(2);

    const v1Backups = (await readdir(storeDir)).filter((name) =>
      /^town\.backup-v1-\d{8}T\d{9}Z(?:-\d+)?\.json$/.test(name),
    );
    expect(v1Backups).toHaveLength(1);
    expect(await readFile(join(storeDir, v1Backups[0] ?? ""), "utf8")).toBe(v1RawText);

    // 2. On this town (has cafe, lacks library/clock-tower/post-office), only cafe fires.
    const initialWorld = await fetchWorld(server.url);
    const byId1 = new Map(initialWorld.body.bots.map((bot) => [bot.id, bot]));
    expect(byId1.get("bot-cafe-gate")?.activity).toBe("cafe");
    expect(byId1.get("bot-lib-gate")?.activity).toBeNull();
    expect(byId1.get("bot-clock-gate")?.activity).toBeNull();
    expect(byId1.get("bot-post-gate")?.activity).toBeNull();

    // 3. Removing the cafe and adding a library immediately updates /api/world activity gating.
    const withoutCafeWithLib = placeRoom(removeRoom(v1Spec, "cafe"), "library", 1, 11);
    const putRes = await fetch(`${server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: withoutCafeWithLib }),
    });
    expect(putRes.status).toBe(200);

    const updatedWorld = await fetchWorld(server.url);
    const byId2 = new Map(updatedWorld.body.bots.map((bot) => [bot.id, bot]));
    expect(byId2.get("bot-cafe-gate")?.activity).toBeNull();
    expect(byId2.get("bot-lib-gate")?.activity).toBe("library");
    expect(byId2.get("bot-clock-gate")?.activity).toBeNull();
    expect(byId2.get("bot-post-gate")?.activity).toBeNull();

    // 4. Resetting restores the 24x24 default (unassigned bed, cafe back, library gone) and stays unassigned on restart.
    const resetRes = await fetch(`${server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reset: true }),
    });
    expect(resetRes.status).toBe(200);

    await server.stop();
    const restarted = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      townFile,
      pollMs: 5000,
    });
    const expectedDefault = migrateTownSpecToFreeform(DEFAULT_TOWN_SPEC());
    const afterRestartTown: unknown = await (await fetch(`${restarted.url}/api/town`)).json();
    expect(afterRestartTown).toEqual({
      spec: expectedDefault,
      source: "saved",
      error: null,
    });
    const restartedSpec =
      typeof afterRestartTown === "object" &&
      afterRestartTown !== null &&
      "spec" in afterRestartTown
        ? validateFreeformTownSpec(afterRestartTown.spec)
        : null;
    const afterRestartBed = restartedSpec?.items.find((item) => item.kind === "bed");
    expect(afterRestartBed?.assignedBotId).toBeUndefined();

    const afterRestartWorld = await fetchWorld(restarted.url);
    const byId3 = new Map(afterRestartWorld.body.bots.map((bot) => [bot.id, bot]));
    expect(byId3.get("bot-cafe-gate")?.activity).toBe("cafe");
    expect(byId3.get("bot-lib-gate")?.activity).toBeNull();
  });

  it("skips package computation and serves [] when the active town has no post-office room", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const townFile = join(await makeTempDir(), "town.json");
    const now = Date.now();
    const externalTs = now - 20_000;

    await writeHeartbeat(sessionsDir, now);
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-parcel", name: "ParcelBot", lastActivityAt: externalTs }],
      },
    });
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.transcript.replicas.bot-parcel", {
      schemaVersion: 1,
      value: {
        entries: [
          {
            kind: "message",
            role: "user",
            timestampMs: externalTs,
            fromAgent: { id: "ext-cloud-parcel", name: "ExternalRunner" },
          },
        ],
      },
    });

    // Default 24x24 town has no post-office room -> /api/world serves packages: [] and no post-office activity.
    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      townFile,
      pollMs: 5000,
    });

    const withoutPostOffice = await fetchWorld(server.url);
    expect(withoutPostOffice.body.feedStale).toBe(false);
    expect(withoutPostOffice.body.packages).toEqual([]);
    expect(withoutPostOffice.body.bots.find((b) => b.id === "bot-parcel")?.activity).toBeNull();

    // Placing a post-office room enables packages immediately on the next snapshot refresh.
    const withPostOfficeSpec = placeRoom(DEFAULT_TOWN_SPEC(), "post-office", 1, 17);
    const putAdd = await fetch(`${server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: withPostOfficeSpec }),
    });
    expect(putAdd.status).toBe(200);

    const withPostOffice = await fetchWorld(server.url);
    expect(withPostOffice.body.packages).toHaveLength(1);
    expect(withPostOffice.body.packages[0]).toMatchObject({
      toBotId: "bot-parcel",
      receivedAt: externalTs,
    });
    expect(withPostOffice.body.bots.find((b) => b.id === "bot-parcel")?.activity).toBe(
      "post-office",
    );

    // Removing the post-office room returns packages to [] again.
    const postOfficeRoom = withPostOfficeSpec.rooms.find((room) => room.type === "post-office");
    expect(postOfficeRoom).toBeDefined();
    if (postOfficeRoom !== undefined) {
      const putRemove = await fetch(`${server.url}/api/town`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ spec: removeRoom(withPostOfficeSpec, postOfficeRoom.id) }),
      });
      expect(putRemove.status).toBe(200);

      const afterRemoval = await fetchWorld(server.url);
      expect(afterRemoval.body.packages).toEqual([]);
      expect(afterRemoval.body.bots.find((b) => b.id === "bot-parcel")?.activity).toBeNull();
    }
  });

  it("migrates a legacy v2 town containing a grouped indoor clock-tower to schemaVersion 4 with a backup on startup and keeps clock-tower activity active", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const townDir = await makeTempDir();
    const townFile = join(townDir, "town.json");
    const now = Date.now();
    const automationTs = now - 30_000;

    await writeHeartbeat(sessionsDir, now);
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-timer", name: "TimerBot", lastActivityAt: automationTs }],
      },
    });
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.transcript.replicas.bot-timer", {
      schemaVersion: 1,
      value: {
        entries: [
          {
            kind: "event",
            role: null,
            timestampMs: automationTs,
            event: { type: "automation-changed" },
          },
        ],
      },
    });

    const legacyV2Spec = {
      ...DEFAULT_TOWN_SPEC(),
      rooms: [
        ...DEFAULT_TOWN_SPEC().rooms,
        { id: "lib-legacy", type: "library", x: 1, y: 17, buildingGroup: "legacy-civic" },
        { id: "clock-legacy", type: "clock-tower", x: 6, y: 17, buildingGroup: "legacy-civic" },
      ],
    };
    const legacyV2RawText = `${JSON.stringify({ schemaVersion: 2, spec: legacyV2Spec }, null, 2)}\n`;
    await writeFile(townFile, legacyV2RawText, "utf8");

    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      townFile,
      pollMs: 5000,
    });

    const townRes = await fetch(`${server.url}/api/town`);
    expect(townRes.status).toBe(200);
    const townRawText = await townRes.text();
    expect(townRawText).not.toContain(townDir);
    const townBody: unknown = JSON.parse(townRawText);
    expect(townBody).toMatchObject({ source: "saved", error: null });

    const v2Backups = (await readdir(townDir)).filter((name) =>
      /^town\.backup-v2-\d{8}T\d{9}Z(?:-\d+)?\.json$/.test(name),
    );
    expect(v2Backups).toHaveLength(1);
    expect(await readFile(join(townDir, v2Backups[0] ?? ""), "utf8")).toBe(legacyV2RawText);

    const onDisk: unknown = JSON.parse(await readFile(townFile, "utf8"));
    expect(onDisk).toMatchObject({ schemaVersion: 4 });
    const parsedDisk =
      typeof onDisk === "object" && onDisk !== null && "spec" in onDisk
        ? validateFreeformTownSpec(onDisk.spec)
        : null;
    expect(parsedDisk?.regions?.find((r) => r.id === "clock-legacy")?.rect).toEqual({
      x: 6,
      y: 17,
      width: 5,
      height: 5,
    });
    expect(parsedDisk?.items.some((item) => item.kind === "clock-tower")).toBe(true);

    // Presence of the outdoor clock-tower still enables clock-tower activity on /api/world.
    const world = await fetchWorld(server.url);
    expect(world.body.feedStale).toBe(false);
    expect(world.body.bots.find((b) => b.id === "bot-timer")?.activity).toBe("clock-tower");
  });

  it("exposes only percentUsed and nextResetMs and strips forbidden fields", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const now = Date.now();
    const nextResetMs = now + 4 * 24 * 60 * 60 * 1000;
    const planSentinel = "SECRET_PLAN_LABEL_SENTINEL_8842";

    await writeFile(
      join(sessionsDir, "sess.running.json"),
      JSON.stringify({ heartbeatAtMs: now }),
      "utf8",
    );
    await writeSlice(cacheDir, "sand.client.slice.account.acct-u.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [
          { id: "bot-u", name: "UsageBot", lastActivityAt: now - 5_000 },
        ],
      },
    });
    await writeSlice(cacheDir, "sand.client.slice.account.acct-u.weekly-usage.cache", {
      schemaVersion: 1,
      value: {
        readAtMs: now - 5_000,
        expiresAtMs: now + 300_000,
        reading: {
          usage: {
            percentUsed: 63,
            nextResetMs,
            wouldRefuseSend: false,
            planLabel: planSentinel,
            plan: planSentinel,
            onDemand: {
              usedCents: 1200,
              limitCents: 5000,
              tier: planSentinel,
            },
          },
        },
      },
    });

    const townFile = await writeTempTownFile(placeRoom(DEFAULT_TOWN_SPEC(), "usage-vault", 1, 17));
    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      townFile,
      pollMs: 5000,
    });

    const { status, body, rawText } = await fetchWorld(server.url);
    expect(status).toBe(200);
    expect(body.feedStale).toBe(false);
    expect(Object.keys(body).sort()).toEqual([...ALLOWED_TOP_LEVEL_KEYS]);
    expect(body.usage).toEqual({
      percentUsed: 0.63,
      nextResetMs,
    });
    expect(Object.keys(body.usage ?? {}).sort()).toEqual([...ALLOWED_USAGE_KEYS]);
    expect(findLeakedText(body, FORBIDDEN_KEYS, planSentinel)).toEqual([]);
    expect(rawText).not.toContain(planSentinel);
    expect(rawText).not.toContain("usedCents");
    expect(rawText).not.toContain("limitCents");
    expect(rawText).not.toContain("onDemand");
  });

  it("returns usage: null without crashing or marking feedStale when weekly-usage.cache is stale or corrupt", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const townFile = await writeTempTownFile(placeRoom(DEFAULT_TOWN_SPEC(), "usage-vault", 1, 17));
    const now = Date.now();

    await writeFile(
      join(sessionsDir, "sess.running.json"),
      JSON.stringify({ heartbeatAtMs: now }),
      "utf8",
    );
    await writeSlice(cacheDir, "sand.client.slice.account.acct-s.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [
          { id: "bot-s", name: "SteadyBot", lastActivityAt: now - 5_000 },
        ],
      },
    });
    await writeSlice(cacheDir, "sand.client.slice.account.acct-s.weekly-usage.cache", {
      schemaVersion: 1,
      value: {
        expiresAtMs: now - 10_000,
        reading: {
          usage: {
            percentUsed: 95,
            nextResetMs: now + 60_000,
          },
        },
      },
    });

    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      townFile,
      pollMs: 5000,
    });

    const staleWorld = await fetchWorld(server.url);
    expect(staleWorld.status).toBe(200);
    expect(staleWorld.body.feedStale).toBe(false);
    expect(staleWorld.body.usage).toBeNull();

    // Corrupt slice also returns usage: null and keeps feed healthy
    const corruptCacheDir = await makeTempDir();
    await writeSlice(corruptCacheDir, "sand.client.slice.account.acct-c.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-c", name: "CorruptUsageBot", lastActivityAt: now - 5_000 }],
      },
    });
    await writeSlice(
      corruptCacheDir,
      "sand.client.slice.account.acct-c.weekly-usage.cache",
      "{corrupt-json",
    );
    const server2 = await startTrackedServer({
      port: 0,
      cacheDir: corruptCacheDir,
      sessionsDir,
      townFile,
      pollMs: 5000,
    });
    const corruptWorld = await fetchWorld(server2.url);
    expect(corruptWorld.status).toBe(200);
    expect(corruptWorld.body.feedStale).toBe(false);
    expect(corruptWorld.body.usage).toBeNull();
  });

  it("skips reading weekly-usage.cache and serves usage: null when no usage-vault is present, and keeps previous usage on stale heartbeat", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const townFile = join(await makeTempDir(), "town.json");
    const now = Date.now();
    const nextResetMs = now + 2 * 24 * 60 * 60 * 1000;

    await writeHeartbeat(sessionsDir, now);
    await writeSlice(cacheDir, "sand.client.slice.account.acct-g.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-g", name: "VaultGateBot", lastActivityAt: now - 5_000 }],
      },
    });
    await writeSlice(cacheDir, "sand.client.slice.account.acct-g.weekly-usage.cache", {
      schemaVersion: 1,
      value: {
        readAtMs: now - 5_000,
        expiresAtMs: now + 300_000,
        reading: {
          usage: {
            percentUsed: 42,
            nextResetMs,
          },
        },
      },
    });

    const usageSpy = vi.mocked(readWeeklyUsage);
    usageSpy.mockClear();

    // Default 24x24 town has no usage-vault -> no usage read and usage: null.
    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      townFile,
      pollMs: 40,
    });

    const withoutVault = await fetchWorld(server.url);
    expect(withoutVault.status).toBe(200);
    expect(withoutVault.body.feedStale).toBe(false);
    expect(withoutVault.body.usage).toBeNull();
    expect(usageSpy).not.toHaveBeenCalled();

    // Placing a usage-vault enables weekly-usage reading on refresh.
    const withVaultSpec = placeRoom(DEFAULT_TOWN_SPEC(), "usage-vault", 1, 17);
    const putAdd = await fetch(`${server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: withVaultSpec }),
    });
    expect(putAdd.status).toBe(200);

    const withVault = await fetchWorld(server.url);
    expect(withVault.body.feedStale).toBe(false);
    expect(withVault.body.usage).toEqual({
      percentUsed: 0.42,
      nextResetMs,
    });
    expect(usageSpy.mock.calls.length).toBeGreaterThanOrEqual(1);

    // When the heartbeat goes stale, keep previous snapshot.usage without re-reading the usage slice.
    await writeHeartbeat(sessionsDir, now - 120_000);
    const stale = await waitForWorld(server.url, (s) => s.feedStale === true);
    const callsAfterStale = usageSpy.mock.calls.length;
    expect(stale.usage).toEqual({
      percentUsed: 0.42,
      nextResetMs,
    });

    await writeSlice(cacheDir, "sand.client.slice.account.acct-g.weekly-usage.cache", {
      schemaVersion: 1,
      value: {
        readAtMs: now - 1_000,
        expiresAtMs: now + 300_000,
        reading: {
          usage: {
            percentUsed: 99,
            nextResetMs,
          },
        },
      },
    });
    // Wait past multiple poll intervals while stale to confirm no re-reads happen.
    await new Promise((resolveWait) => setTimeout(resolveWait, 120));
    const stillStale = await fetchWorld(server.url);
    expect(stillStale.body.feedStale).toBe(true);
    expect(stillStale.body.usage).toEqual({
      percentUsed: 0.42,
      nextResetMs,
    });
    expect(usageSpy.mock.calls.length).toBe(callsAfterStale);
  });

  it("does not enable library activity from a library-labeled region when all bookshelves are removed", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const storeDir = await makeTempDir();
    const townFile = join(storeDir, "town.json");
    const now = Date.now();
    const libTs = now - 60_000;

    await writeHeartbeat(sessionsDir, now);
    await writeSlice(cacheDir, "sand.client.slice.account.acct-lib-obj.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-reader", name: "ReaderBot", lastActivityAt: libTs }],
      },
    });
    await writeSlice(
      cacheDir,
      "sand.client.slice.account.acct-lib-obj.transcript.replicas.bot-reader",
      {
        schemaVersion: 1,
        value: {
          entries: [{ kind: "user-attachment", timestampMs: libTs }],
        },
      },
    );

    const withLibrary = migrateTownSpecToFreeform(placeRoom(DEFAULT_TOWN_SPEC(), "library", 1, 17));
    expect(withLibrary.regions?.some((region) => region.roomType === "library")).toBe(true);
    expect(withLibrary.items.some((item) => item.kind === "bookshelf")).toBe(true);

    // Strip every bookshelf while keeping the library-labeled region and reading-chair decor.
    const libraryRegionNoBookshelves = {
      ...withLibrary,
      items: withLibrary.items.filter((item) => item.kind !== "bookshelf"),
    };
    expect(
      libraryRegionNoBookshelves.regions?.some((region) => region.roomType === "library"),
    ).toBe(true);
    expect(libraryRegionNoBookshelves.items.some((item) => item.kind === "bookshelf")).toBe(false);

    await writeFile(
      townFile,
      `${JSON.stringify({ schemaVersion: 4, spec: libraryRegionNoBookshelves }, null, 2)}\n`,
      "utf8",
    );

    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      townFile,
      pollMs: 5000,
    });

    // Without any bookshelf item, the library-labeled region alone must NOT enable library activity.
    const withoutBookshelf = await fetchWorld(server.url);
    expect(withoutBookshelf.status).toBe(200);
    expect(withoutBookshelf.body.feedStale).toBe(false);
    expect(withoutBookshelf.body.bots.find((bot) => bot.id === "bot-reader")?.activity).toBeNull();

    // Putting the bookshelf items back immediately enables the library activity.
    const putWithBookshelf = await fetch(`${server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ spec: withLibrary }),
    });
    expect(putWithBookshelf.status).toBe(200);

    const restoredWorld = await fetchWorld(server.url);
    expect(restoredWorld.status).toBe(200);
    expect(restoredWorld.body.bots.find((bot) => bot.id === "bot-reader")?.activity).toBe(
      "library",
    );
  });

  it("flips a bot to working when a live job file appears in jobsDir and reverts when removed, while ignoring roster-only bots and leaking no label", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const jobsDir = await makeTempDir();
    const privateBotId = "bot-private-job";
    const configFile = await writeTempConfig({
      privacy: { rosterOnly: [privateBotId] },
    });
    const now = Date.now();
    const twoDaysAgo = now - 48 * 60 * 60 * 1000;
    const jobStartedAt = now - 3 * 60 * 1000;
    const labelSentinel = "x-job-label-sentinel";

    await writeHeartbeat(sessionsDir, now);
    await writeSlice(cacheDir, "sand.client.slice.account.acct-jobs.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [
          { id: "bot-runner", name: "RunnerBot", lastActivityAt: twoDaysAgo },
          { id: privateBotId, name: "PrivateBot", lastActivityAt: twoDaysAgo },
        ],
      },
    });

    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      jobsDir,
      configFile,
      pollMs: 40,
    });

    const initial = await fetchWorld(server.url);
    expect(initial.status).toBe(200);
    expect(initial.body.bots.find((bot) => bot.id === "bot-runner")).toMatchObject({
      state: "off",
      since: twoDaysAgo,
    });
    expect(initial.body.bots.find((bot) => bot.id === privateBotId)).toMatchObject({
      state: "off",
      rosterOnly: true,
    });

    const runnerJobFile = await writeJobRecord(jobsDir, {
      schema: 1,
      botName: "RunnerBot",
      pid: process.pid,
      startedAt: jobStartedAt,
      label: labelSentinel,
    });
    await writeJobRecord(jobsDir, {
      schema: 1,
      botId: privateBotId,
      pid: process.pid,
      startedAt: jobStartedAt,
      label: labelSentinel,
    });

    const workingSnapshot = await waitForWorld(
      server.url,
      (snap) => snap.bots.find((bot) => bot.id === "bot-runner")?.state === "working",
    );
    expect(workingSnapshot.bots.find((bot) => bot.id === "bot-runner")).toMatchObject({
      state: "working",
      since: jobStartedAt,
      peers: [],
    });
    expect(workingSnapshot.bots.find((bot) => bot.id === privateBotId)).toMatchObject({
      state: "off",
      since: twoDaysAgo,
      peers: [],
      activity: null,
      rosterOnly: true,
    });
    const workingRes = await fetchWorld(server.url);
    expect(workingRes.rawText).not.toContain(labelSentinel);

    await removeJobRecord(runnerJobFile);
    const revertedSnapshot = await waitForWorld(
      server.url,
      (snap) => snap.bots.find((bot) => bot.id === "bot-runner")?.state === "off",
    );
    expect(revertedSnapshot.bots.find((bot) => bot.id === "bot-runner")).toMatchObject({
      state: "off",
      since: twoDaysAgo,
    });
  });

  it("defaults to resolveJobsDir() (respecting BOT_WORLD_JOBS_DIR) when jobsDir option is omitted", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const envJobsDir = await makeTempDir();
    const avatarsFile = join(await makeTempDir(), "avatars.json");
    const townFile = join(await makeTempDir(), "town.json");
    const configFile = join(await makeTempDir(), "bot-world.config.json");
    const localConfigFile = join(await makeTempDir(), "bot-world.local.json");
    const now = Date.now();
    const twoDaysAgo = now - 48 * 60 * 60 * 1000;
    const jobStartedAt = now - 2 * 60 * 1000;

    await writeHeartbeat(sessionsDir, now);
    await writeSlice(cacheDir, "sand.client.slice.account.acct-env-jobs.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-env", name: "EnvBot", lastActivityAt: twoDaysAgo }],
      },
    });
    await writeJobRecord(envJobsDir, {
      schema: 1,
      botId: "bot-env",
      pid: process.pid,
      startedAt: jobStartedAt,
    });

    vi.stubEnv("BOT_WORLD_JOBS_DIR", envJobsDir);
    const server = await startServer({
      port: 0,
      cacheDir,
      sessionsDir,
      avatarsFile,
      townFile,
      configFile,
      localConfigFile,
      pollMs: 5000,
    });
    activeServers.push(server);

    const world = await fetchWorld(server.url);
    expect(world.status).toBe(200);
    expect(world.body.mode).toBe("classic");
    expect(world.body.townRevision).toBe(0);
    expect(world.body.bots.find((bot) => bot.id === "bot-env")).toMatchObject({
      state: "working",
      since: jobStartedAt,
    });
  });

  it("serves organic mode with a blank 24x24 grass start, resets to blank grass, bumps townRevision, and stays isolated from classic files", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const dataDir = await makeTempDir();
    const classicTownFile = join(dataDir, "town.json");
    const classicAvatarsFile = join(dataDir, "avatars.json");
    const organicTownFile = join(dataDir, "organic-town.json");
    const organicAvatarsFile = join(dataDir, "organic-avatars.json");
    const organicPersonasFile = join(dataDir, "organic-personas.json");
    const organicBuildLogFile = join(dataDir, "organic-build-log.json");
    const now = Date.now();

    // Seed classic files with distinct sentinel/corrupt data that organic mode must never read or overwrite.
    const classicTownContent = '{"schemaVersion": 99, "spec": "CLASSIC_ONLY_SENTINEL"}\n';
    const classicAvatarsContent = '{"bot-org": "CORRUPT_CLASSIC_AVATAR_SENTINEL"}\n';
    await writeFile(classicTownFile, classicTownContent, "utf8");
    await writeFile(classicAvatarsFile, classicAvatarsContent, "utf8");

    expect(DEFAULT_ORGANIC_TOWN_FILE).not.toBe(DEFAULT_TOWN_FILE);
    expect(DEFAULT_ORGANIC_AVATARS_FILE).not.toBe(DEFAULT_AVATARS_FILE);
    expect(DEFAULT_ORGANIC_PERSONAS_FILE).toMatch(/organic-personas\.json$/);
    expect(DEFAULT_ORGANIC_BUILD_LOG_FILE).toMatch(/organic-build-log\.json$/);
    expect(DEFAULT_ORGANIC_SOCIAL_FILE).toMatch(/organic-social\.json$/);

    await writeHeartbeat(sessionsDir, now);
    await writeSlice(cacheDir, "sand.client.slice.account.acct-org.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-org", name: "OrganicBot", lastActivityAt: now - 10_000 }],
      },
    });
    // Seed 12 outbound messages that would trigger a cafe visit on the classic default town,
    // confirming the blank organic town has no cafe items and triggers no phantom activity.
    const outboundEntries: { kind: "message"; role: "assistant"; timestampMs: number }[] = [];
    for (let index = 0; index < 12; index += 1) {
      outboundEntries.push({
        kind: "message",
        role: "assistant",
        timestampMs: now - (12 - index) * 5_000,
      });
    }
    await writeSlice(cacheDir, "sand.client.slice.account.acct-org.transcript.replicas.bot-org", {
      schemaVersion: 1,
      value: {
        entries: outboundEntries,
      },
    });

    const server = await startTrackedServer({
      mode: "organic",
      port: 0,
      cacheDir,
      sessionsDir,
      townFile: organicTownFile,
      avatarsFile: organicAvatarsFile,
      personasFile: organicPersonasFile,
      buildLogFile: organicBuildLogFile,
      pollMs: 5000,
    });

    const expectedBlank = BLANK_ORGANIC_TOWN_SPEC();
    expect(expectedBlank).toEqual({
      cols: 24,
      rows: 24,
      floors: [],
      wallEdges: [],
      doors: [],
      items: [],
    });

    const initialTownRes = await fetch(`${server.url}/api/town`);
    expect(initialTownRes.status).toBe(200);
    expect(await initialTownRes.json()).toEqual({
      spec: expectedBlank,
      source: "default",
      error: null,
    });
    await expect(readFile(organicTownFile, "utf8")).rejects.toThrow();

    const initialWorld = await fetchWorld(server.url);
    expect(initialWorld.status).toBe(200);
    expect(Object.keys(initialWorld.body).sort()).toEqual([...ALLOWED_TOP_LEVEL_KEYS]);
    expect(initialWorld.body.mode).toBe("organic");
    expect(initialWorld.body.townRevision).toBe(0);
    expect(initialWorld.body.bots[0]?.activity).toBeNull();
    expect(initialWorld.body.bots[0]?.appearance).toEqual(defaultAppearanceForBotId("bot-org"));

    // Editing avatar and town in organic mode writes only organic-* files and bumps townRevision.
    const customAppearance: AvatarAppearance = {
      race: "dark-elf",
      sex: "female",
      height: "tall",
      build: "slim",
      hair: "silver",
      skin: "pale",
      clothing: "violet",
    };
    const putAvatar = await fetch(`${server.url}/api/avatars/bot-org`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(customAppearance),
    });
    expect(putAvatar.status).toBe(200);

    const editedOrganicSpec: FreeformTownSpec = {
      ...expectedBlank,
      items: [
        {
          id: "tree-org-1",
          kind: "tree",
          origin: { x: 6, y: 7 },
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
      ],
    };
    const putTown = await fetch(`${server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ spec: editedOrganicSpec }),
    });
    expect(putTown.status).toBe(200);
    expect(await putTown.json()).toEqual({
      spec: editedOrganicSpec,
      source: "saved",
      error: null,
    });
    expect((await fetchWorld(server.url)).body.townRevision).toBe(1);

    // PUT /api/town { reset: true } resets organic town back to blank 24x24 grass and bumps townRevision.
    const resetTown = await fetch(`${server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reset: true }),
    });
    expect(resetTown.status).toBe(200);
    expect(await resetTown.json()).toEqual({
      spec: expectedBlank,
      source: "saved",
      error: null,
    });
    expect((await fetchWorld(server.url)).body.townRevision).toBe(2);

    const afterResetTown = await fetch(`${server.url}/api/town`);
    expect(await afterResetTown.json()).toEqual({
      spec: expectedBlank,
      source: "saved",
      error: null,
    });

    // Classic files were never read or modified.
    expect(await readFile(classicTownFile, "utf8")).toBe(classicTownContent);
    expect(await readFile(classicAvatarsFile, "utf8")).toBe(classicAvatarsContent);
    expect(JSON.parse(await readFile(organicAvatarsFile, "utf8"))).toEqual({
      "bot-org": customAppearance,
    });
    expect(JSON.parse(await readFile(organicTownFile, "utf8"))).toEqual({
      schemaVersion: 4,
      spec: expectedBlank,
    });
  });

  it("validates and atomically persists personas via GET /api/personas and PUT /api/personas/:botId while rejecting unknown and roster-only bots", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const storeDir = await makeTempDir();
    const personasFile = join(storeDir, "organic-personas.json");
    const privateBotId = "bot-notebook-synth";
    const configFile = await writeTempConfig({ privacy: { rosterOnly: [privateBotId] } });
    const now = Date.now();
    const bioSentinel = "PERSONA_BIO_NEVER_IN_WORLD_SENTINEL_7331";

    await writeHeartbeat(sessionsDir, now);
    await writeSlice(cacheDir, "sand.client.slice.account.acct-p.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [
          { id: "bot-alpha", name: "Alpha", lastActivityAt: now - 5_000 },
          { id: privateBotId, name: "Notebook", lastActivityAt: now - 10_000 },
        ],
      },
    });

    const server1 = await startTrackedServer({
      mode: "organic",
      port: 0,
      cacheDir,
      sessionsDir,
      personasFile,
      configFile,
      pollMs: 5000,
    });

    // Missing personas file returns {} quietly.
    const emptyGet = await fetch(`${server1.url}/api/personas`);
    expect(emptyGet.status).toBe(200);
    expect(emptyGet.headers.get("cache-control")).toBe("no-store");
    expect(await emptyGet.json()).toEqual({});

    const headPersonas = await fetch(`${server1.url}/api/personas`, { method: "HEAD" });
    expect(headPersonas.status).toBe(200);
    expect(await headPersonas.text()).toBe("");

    // Valid PUT persists atomically with { title, bio, criteria, updatedAt }.
    const putOk = await fetch(`${server1.url}/api/personas/bot-alpha`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Garden Keeper",
        bio: bioSentinel,
        criteria: "Keep paths sunny and surrounded by trees.",
      }),
    });
    expect(putOk.status).toBe(200);
    const savedPersona: unknown = await putOk.json();
    expect(savedPersona).toEqual({
      title: "Garden Keeper",
      bio: bioSentinel,
      criteria: "Keep paths sunny and surrounded by trees.",
      updatedAt: expect.any(Number),
    });

    const afterPutGet = await fetch(`${server1.url}/api/personas`);
    expect(afterPutGet.status).toBe(200);
    expect(await afterPutGet.json()).toEqual({ "bot-alpha": savedPersona });

    // Persona bio/title/criteria never leak into /api/world.
    const worldRes = await fetchWorld(server1.url);
    expect(worldRes.rawText).not.toContain(bioSentinel);
    expect(findLeakedText(worldRes.body, FORBIDDEN_KEYS, bioSentinel)).toEqual([]);

    // Reject unknown bot id (404) and roster-only bot id (403).
    const unknownPut = await fetch(`${server1.url}/api/personas/not-on-roster`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Ghost",
        bio: "Not here",
        criteria: "None",
      }),
    });
    expect(unknownPut.status).toBe(404);
    expect(await unknownPut.json()).toEqual({ error: "Unknown bot id" });

    const privatePut = await fetch(`${server1.url}/api/personas/${privateBotId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Private",
        bio: "Should be blocked",
        criteria: "Never",
      }),
    });
    expect(privatePut.status).toBe(403);
    expect(await privatePut.json()).toEqual({
      error: "Roster-only bots cannot set a persona",
    });

    // Reject bad Content-Type, malformed JSON, invalid fields, oversized body, bad methods, bad host, bad encoding.
    const badCt = await fetch(`${server1.url}/api/personas/bot-alpha`, {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ title: "A", bio: "B", criteria: "C" }),
    });
    expect(badCt.status).toBe(400);

    const badJson = await fetch(`${server1.url}/api/personas/bot-alpha`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: "{bad",
    });
    expect(badJson.status).toBe(400);

    const missingField = await fetch(`${server1.url}/api/personas/bot-alpha`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Only Title" }),
    });
    expect(missingField.status).toBe(400);

    const extraField = await fetch(`${server1.url}/api/personas/bot-alpha`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "A", bio: "B", criteria: "C", text: "nope" }),
    });
    expect(extraField.status).toBe(400);

    const oversized = await fetch(`${server1.url}/api/personas/bot-alpha`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "A", bio: "x".repeat(17 * 1024), criteria: "C" }),
    });
    expect(oversized.status).toBe(413);

    const badMethodCollection = await fetch(`${server1.url}/api/personas`, { method: "POST" });
    expect(badMethodCollection.status).toBe(405);
    expect(badMethodCollection.headers.get("allow")).toBe("GET, HEAD");

    const badMethodItem = await fetch(`${server1.url}/api/personas/bot-alpha`, { method: "GET" });
    expect(badMethodItem.status).toBe(405);
    expect(badMethodItem.headers.get("allow")).toBe("PUT");

    const badEncoding = await fetch(`${server1.url}/api/personas/%E0%A4%A`, { method: "PUT" });
    expect(badEncoding.status).toBe(400);

    const evilHost = await requestWithHost(
      server1.port,
      "/api/personas",
      `evil.example:${server1.port}`,
    );
    expect(evilHost.status).toBe(403);

    // Persists across restarts and omits any rosterOnly entry if present on disk.
    await server1.stop();
    const diskWithPrivate = {
      ...JSON.parse(await readFile(personasFile, "utf8")),
      [privateBotId]: {
        title: "Hidden",
        bio: "Must never appear",
        criteria: "Hidden",
        updatedAt: now,
      },
    };
    await writeFile(personasFile, `${JSON.stringify(diskWithPrivate, null, 2)}\n`, "utf8");

    const server2 = await startTrackedServer({
      mode: "organic",
      port: 0,
      cacheDir,
      sessionsDir,
      personasFile,
      configFile,
      pollMs: 5000,
    });
    const afterRestartGet = await fetch(`${server2.url}/api/personas`);
    expect(afterRestartGet.status).toBe(200);
    expect(await afterRestartGet.json()).toEqual({ "bot-alpha": savedPersona });

    // Before roster loads, PUT /api/personas/:botId returns 503 Roster unavailable and does not touch disk.
    const emptyCacheDir = await makeTempDir();
    const untouchedPersonasFile = join(await makeTempDir(), "organic-personas.json");
    const noRosterServer = await startTrackedServer({
      mode: "organic",
      port: 0,
      cacheDir: emptyCacheDir,
      sessionsDir,
      personasFile: untouchedPersonasFile,
      pollMs: 5000,
    });
    const unavailRes = await fetch(`${noRosterServer.url}/api/personas/bot-alpha`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "A", bio: "B", criteria: "C" }),
    });
    expect(unavailRes.status).toBe(503);
    expect(await unavailRes.json()).toEqual({ error: "Roster unavailable" });
    await expect(readFile(untouchedPersonasFile, "utf8")).rejects.toThrow();
  });

  it("serves GET /api/build-log from organic-build-log.json (or [] when missing), supports limit, and filters roster-only bots", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const storeDir = await makeTempDir();
    const buildLogFile = join(storeDir, "organic-build-log.json");
    const privateBotId = "bot-notebook-log";
    const configFile = await writeTempConfig({ privacy: { rosterOnly: [privateBotId] } });
    const now = Date.now();

    await writeHeartbeat(sessionsDir, now);
    await writeSlice(cacheDir, "sand.client.slice.account.acct-log.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [
          { id: "bot-alpha", name: "Alpha", lastActivityAt: now - 5_000 },
          { id: privateBotId, name: "Notebook", lastActivityAt: now - 10_000 },
        ],
      },
    });

    const server = await startTrackedServer({
      mode: "organic",
      port: 0,
      cacheDir,
      sessionsDir,
      buildLogFile,
      configFile,
      pollMs: 5000,
    });

    // Missing build log returns [].
    const emptyRes = await fetch(`${server.url}/api/build-log`);
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.headers.get("cache-control")).toBe("no-store");
    expect(await emptyRes.json()).toEqual([]);

    const entries = [
      {
        id: "log-1",
        timestamp: now - 30_000,
        botId: "bot-alpha",
        action: "paint-floor",
        summary: "Painted a stone square",
        revision: 1,
      },
      {
        id: "log-private",
        timestamp: now - 20_000,
        botId: privateBotId,
        action: "place-item",
        summary: "Must be filtered out",
        revision: 2,
      },
      {
        id: "log-2",
        timestamp: now - 10_000,
        botId: "bot-alpha",
        action: "place-item",
        summary: "Planted a tree",
        reason: "Shade near the plaza",
        revision: 3,
      },
    ];
    await writeFile(buildLogFile, `${JSON.stringify(entries, null, 2)}\n`, "utf8");

    const populatedRes = await fetch(`${server.url}/api/build-log`);
    expect(populatedRes.status).toBe(200);
    expect(await populatedRes.json()).toEqual([entries[0], entries[2]]);

    const limitedRes = await fetch(`${server.url}/api/build-log?limit=1`);
    expect(limitedRes.status).toBe(200);
    expect(await limitedRes.json()).toEqual([entries[2]]);

    const badLimit = await fetch(`${server.url}/api/build-log?limit=0`);
    expect(badLimit.status).toBe(400);

    const badMethod = await fetch(`${server.url}/api/build-log`, { method: "POST" });
    expect(badMethod.status).toBe(405);
    expect(badMethod.headers.get("allow")).toBe("GET, HEAD");

    const evilHost = await requestWithHost(
      server.port,
      "/api/build-log",
      `evil.example:${server.port}`,
    );
    expect(evilHost.status).toBe(403);

    // Corrupt build-log file fails startup loudly in organic mode.
    const corruptBuildLogFile = join(storeDir, "corrupt-build-log.json");
    await writeFile(corruptBuildLogFile, "{bad-json", "utf8");
    await expect(
      startTrackedServer({
        mode: "organic",
        port: 0,
        cacheDir,
        sessionsDir,
        buildLogFile: corruptBuildLogFile,
        configFile,
        pollMs: 5000,
      }),
    ).rejects.toThrow(/malformed JSON/i);

    // Corrupt social file fails startup loudly in organic mode.
    const corruptSocialFile = join(storeDir, "corrupt-social.json");
    await writeFile(corruptSocialFile, "{bad-social-json", "utf8");
    await expect(
      startTrackedServer({
        mode: "organic",
        port: 0,
        cacheDir,
        sessionsDir,
        socialFile: corruptSocialFile,
        configFile,
        pollMs: 5000,
      }),
    ).rejects.toThrow(/Failed to parse social store JSON/i);
  });

  it("isolates classic mode from organic-personas.json and organic-build-log.json: never reads, writes, or creates them", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const storeDir = await makeTempDir();
    const personasFile = join(storeDir, "organic-personas.json");
    const buildLogFile = join(storeDir, "organic-build-log.json");
    const ownershipFile = join(storeDir, "organic-ownership.json");
    const now = Date.now();

    await writeHeartbeat(sessionsDir, now);
    await writeSlice(cacheDir, "sand.client.slice.account.acct-classic-iso.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [{ id: "bot-alpha", name: "Alpha", lastActivityAt: now - 5_000 }],
      },
    });

    // 1. Existing populated organic files are never leaked or mutated in classic mode.
    const seededPersonasRaw = `${JSON.stringify(
      {
        "bot-alpha": {
          title: "Organic Architect",
          bio: "ORGANIC_PERSONA_SENTINEL_MUST_NOT_LEAK",
          criteria: "Organic only",
          updatedAt: now - 1_000,
        },
      },
      null,
      2,
    )}\n`;
    const seededBuildLogRaw = `${JSON.stringify(
      [
        {
          id: "org-log-1",
          timestamp: now - 1_000,
          botId: "bot-alpha",
          action: "place-item",
          summary: "ORGANIC_LOG_SENTINEL_MUST_NOT_LEAK",
          revision: 1,
        },
      ],
      null,
      2,
    )}\n`;
    const seededOwnershipRaw = `${JSON.stringify(
      {
        schemaVersion: 1,
        tiles: { "2,2": "bot-alpha" },
        items: {},
        regions: {},
      },
      null,
      2,
    )}\n`;
    await writeFile(personasFile, seededPersonasRaw, "utf8");
    await writeFile(buildLogFile, seededBuildLogRaw, "utf8");
    await writeFile(ownershipFile, seededOwnershipRaw, "utf8");

    const classicServer = await startTrackedServer({
      mode: "classic",
      port: 0,
      cacheDir,
      sessionsDir,
      personasFile,
      buildLogFile,
      ownershipFile,
      pollMs: 5000,
    });

    const getPersonas = await fetch(`${classicServer.url}/api/personas`);
    expect(getPersonas.status).toBe(200);
    expect(getPersonas.headers.get("cache-control")).toBe("no-store");
    expect(await getPersonas.json()).toEqual({});

    const getBuildLog = await fetch(`${classicServer.url}/api/build-log`);
    expect(getBuildLog.status).toBe(200);
    expect(getBuildLog.headers.get("cache-control")).toBe("no-store");
    expect(await getBuildLog.json()).toEqual([]);

    const putPersona = await fetch(`${classicServer.url}/api/personas/bot-alpha`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Mutated",
        bio: "Should be rejected with 409",
        criteria: "Never written",
      }),
    });
    expect(putPersona.status).toBe(409);
    expect(await putPersona.json()).toEqual({
      error: "Organic endpoints are only available in organic mode",
    });

    const resetClassicTown = await fetch(`${classicServer.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reset: true }),
    });
    expect(resetClassicTown.status).toBe(200);

    expect(await readFile(personasFile, "utf8")).toBe(seededPersonasRaw);
    expect(await readFile(buildLogFile, "utf8")).toBe(seededBuildLogRaw);
    expect(await readFile(ownershipFile, "utf8")).toBe(seededOwnershipRaw);

    // 2. Corrupt organic files do not affect classic startup or requests (proving classic never reads them).
    const corruptDir = await makeTempDir();
    const corruptPersonasFile = join(corruptDir, "organic-personas.json");
    const corruptBuildLogFile = join(corruptDir, "organic-build-log.json");
    const corruptOwnershipFile = join(corruptDir, "organic-ownership.json");
    const corruptSocialFile = join(corruptDir, "organic-social.json");
    await writeFile(corruptPersonasFile, "{corrupt-personas", "utf8");
    await writeFile(corruptBuildLogFile, "{corrupt-log", "utf8");
    await writeFile(corruptOwnershipFile, "{corrupt-ownership", "utf8");
    await writeFile(corruptSocialFile, "{corrupt-social", "utf8");

    const classicWithCorruptOrganic = await startTrackedServer({
      mode: "classic",
      port: 0,
      cacheDir,
      sessionsDir,
      personasFile: corruptPersonasFile,
      buildLogFile: corruptBuildLogFile,
      ownershipFile: corruptOwnershipFile,
      socialFile: corruptSocialFile,
      pollMs: 5000,
    });
    expect(await (await fetch(`${classicWithCorruptOrganic.url}/api/personas`)).json()).toEqual({});
    expect(await (await fetch(`${classicWithCorruptOrganic.url}/api/build-log`)).json()).toEqual(
      [],
    );
    expect(
      (
        await fetch(`${classicWithCorruptOrganic.url}/api/personas/bot-alpha`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: "A", bio: "B", criteria: "C" }),
        })
      ).status,
    ).toBe(409);

    // 3. Missing organic files are never created by classic mode.
    const emptyDir = await makeTempDir();
    const missingPersonasFile = join(emptyDir, "organic-personas.json");
    const missingBuildLogFile = join(emptyDir, "organic-build-log.json");
    const classicMissingOrganic = await startTrackedServer({
      mode: "classic",
      port: 0,
      cacheDir,
      sessionsDir,
      personasFile: missingPersonasFile,
      buildLogFile: missingBuildLogFile,
      pollMs: 5000,
    });
    expect(await (await fetch(`${classicMissingOrganic.url}/api/personas`)).json()).toEqual({});
    expect(await (await fetch(`${classicMissingOrganic.url}/api/build-log`)).json()).toEqual([]);
    expect(
      (
        await fetch(`${classicMissingOrganic.url}/api/personas/bot-alpha`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: "A", bio: "B", criteria: "C" }),
        })
      ).status,
    ).toBe(409);
    await expect(readFile(missingPersonasFile, "utf8")).rejects.toThrow();
    await expect(readFile(missingBuildLogFile, "utf8")).rejects.toThrow();
  });

  it("supports CLI --organic and validates BOT_WORLD_MODE, with a package.json organic script", async () => {
    const dir = await makeTempDir();
    const emptyConfigPath = await writeTempConfig({});

    // Invalid BOT_WORLD_MODE exits 1 with a clear error before binding any port.
    const invalidEnvErr = await execFileAsync(
      process.execPath,
      ["--experimental-strip-types", SERVER_ENTRY_PATH, "--config", emptyConfigPath],
      { env: { ...process.env, BOT_WORLD_MODE: "invalid-mode" } },
    ).catch((error: unknown) => error);
    expect(invalidEnvErr).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/Invalid BOT_WORLD_MODE/i),
    });

    // --organic is accepted by CLI arg parsing and overrides BOT_WORLD_MODE, reaching --static validation cleanly.
    const organicCliErr = await execFileAsync(
      process.execPath,
      [
        "--experimental-strip-types",
        SERVER_ENTRY_PATH,
        "--organic",
        "--config",
        emptyConfigPath,
        "--static",
        join(dir, "nonexistent-static"),
      ],
      { env: { ...process.env, BOT_WORLD_MODE: "invalid-mode" } },
    ).catch((error: unknown) => error);
    expect(organicCliErr).toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/staticDir/i),
    });

    // package.json defines an organic server script passing --organic.
    const pkgRaw: unknown = JSON.parse(
      await readFile(resolve(fileURLToPath(new URL("../../package.json", import.meta.url))), "utf8"),
    );
    expect(pkgRaw).toMatchObject({
      scripts: {
        "serve:organic": expect.stringMatching(/--organic/),
      },
    });
  });

  it("merges configured providers, keeps healthy bots live when a configured provider is unavailable or throws", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const missingOrcaDir = join(await makeTempDir(), "missing-orca");
    const now = Date.now();
    await writeHeartbeat(sessionsDir, now);
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [{ id: "grok-qa-uuid", name: "QA", lastActivityAt: now - 30_000 }],
      },
    });
    const configFile = await writeTempConfig({
      feedProviders: [
        { type: "grok" },
        { type: "orca", label: "Orca Local", dataDir: missingOrcaDir },
        { type: "hermes", enabled: false },
      ],
    });

    const configuredServer = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      configFile,
      pollMs: 5000,
    });

    const configuredWorld = (await fetchWorld(configuredServer.url)).body;
    expect(configuredWorld.feedStale).toBe(false);
    expect(configuredWorld.error).toBeNull();
    expect(configuredWorld.bots.map((b) => ({ id: b.id, name: b.name, provider: b.provider }))).toEqual([
      { id: "grok-qa-uuid", name: "QA", provider: "grok" },
    ]);
    expect(configuredWorld.providers).toEqual([
      expect.objectContaining({
        providerId: "grok",
        type: "grok",
        label: "Grok Bot",
        ok: true,
        stale: false,
        botCount: 1,
      }),
      {
        providerId: "orca",
        type: "orca",
        label: "Orca Local",
        ok: false,
        stale: true,
        botCount: 0,
        lastUpdatedAt: null,
        error: "Orca data directories not found",
      },
    ]);

    // Injected multi-provider server: two healthy providers with colliding display name + one throwing provider.
    const multiServer = await startTrackedServer({
      port: 0,
      pollMs: 5000,
      providers: [
        {
          id: "grok",
          type: "grok",
          label: "Grok Bot",
          poll(pollNow) {
            return {
              bots: [
                {
                  id: "grok-qa-uuid",
                  name: "QA",
                  avatar: { color: null, shape: null, version: null, photoKey: null },
                  state: "working",
                  since: pollNow - 10_000,
                  lastActivityAt: pollNow - 10_000,
                  peers: [],
                  activity: null,
                  activitySince: null,
                  rosterOnly: false,
                  provider: "grok",
                  providerLabel: "Grok Bot",
                },
              ],
              health: {
                providerId: "grok",
                type: "grok",
                label: "Grok Bot",
                ok: true,
                stale: false,
                botCount: 1,
                lastUpdatedAt: pollNow,
              },
            };
          },
        },
        {
          id: "orca",
          type: "orca",
          label: "Orca",
          poll(pollNow) {
            return {
              bots: [
                {
                  id: "orca:qa-1",
                  name: "QA",
                  avatar: { color: null, shape: null, version: null, photoKey: null },
                  state: "idle",
                  since: pollNow - 20_000,
                  lastActivityAt: pollNow - 20_000,
                  peers: [],
                  activity: null,
                  activitySince: null,
                  rosterOnly: false,
                  provider: "orca",
                  providerLabel: "Orca",
                },
              ],
              health: {
                providerId: "orca",
                type: "orca",
                label: "Orca",
                ok: true,
                stale: false,
                botCount: 1,
                lastUpdatedAt: pollNow,
              },
            };
          },
        },
        {
          id: "hermes",
          type: "hermes",
          label: "Hermes",
          poll() {
            throw new Error("Simulated provider crash");
          },
        },
      ],
    });

    const multiWorld = (await fetchWorld(multiServer.url)).body;
    expect(multiWorld.feedStale).toBe(false);
    expect(multiWorld.error).toBeNull();
    expect(
      multiWorld.bots.map((b) => ({
        id: b.id,
        name: b.name,
        provider: b.provider,
        providerLabel: b.providerLabel,
      })),
    ).toEqual([
      { id: "grok-qa-uuid", name: "QA", provider: "grok", providerLabel: "Grok Bot" },
      { id: "orca:qa-1", name: "QA", provider: "orca", providerLabel: "Orca" },
    ]);
    expect(multiWorld.providers).toHaveLength(3);
    expect(multiWorld.providers?.[2]).toEqual({
      providerId: "hermes",
      type: "hermes",
      label: "Hermes",
      ok: false,
      stale: true,
      botCount: 0,
      lastUpdatedAt: null,
      error: "Simulated provider crash",
    });
  });

  it("handles loopback POST /api/providers/push with routing, bearer auth, size caps, and immediate /api/world refresh", async () => {
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const now = Date.now();
    await writeHeartbeat(sessionsDir, now);
    await writeSlice(cacheDir, "sand.client.slice.account.acct-push.roster.last-roster", {
      schemaVersion: 4,
      value: { rows: [{ id: "grok-main", name: "GrokMain", lastActivityAt: now - 5_000 }] },
    });

    // 1. Returns 404 when no http-push provider is configured.
    const noPushServer = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      pollMs: 5000,
    });
    const noPushRes = await fetch(`${noPushServer.url}/api/providers/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bots: [] }),
    });
    expect(noPushRes.status).toBe(404);
    expect(await noPushRes.json()).toEqual({ error: "No http-push provider configured" });

    // 2. Single configured http-push provider with bearer token auth.
    vi.stubEnv("BOT_WORLD_PUSH_SECRET_TEST", "push-token-alpha-999");
    const singlePushConfig = await writeTempConfig({
      feedProviders: [
        { type: "grok" },
        {
          type: "http-push",
          id: "ext-push",
          label: "External Push",
          tokenEnv: "BOT_WORLD_PUSH_SECRET_TEST",
          ttlMs: 120_000,
        },
      ],
    });
    const pushServer = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      configFile: singlePushConfig,
      pollMs: 5000,
    });

    // Rejects non-POST, evil Host, missing/wrong bearer token, invalid JSON/payload, oversized body, unknown provider id.
    const getRes = await fetch(`${pushServer.url}/api/providers/push`);
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");

    const evilHostRes = await requestWithHost(
      pushServer.port,
      "/api/providers/push",
      `evil.example:${pushServer.port}`,
      { method: "POST" },
    );
    expect(evilHostRes.status).toBe(403);

    const missingAuth = await fetch(`${pushServer.url}/api/providers/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bots: [{ id: "w1", name: "W1", state: "working" }] }),
    });
    expect(missingAuth.status).toBe(401);

    const wrongAuth = await fetch(`${pushServer.url}/api/providers/push`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong-secret",
      },
      body: JSON.stringify({ bots: [{ id: "w1", name: "W1", state: "working" }] }),
    });
    expect(wrongAuth.status).toBe(401);

    const badPayload = await fetch(`${pushServer.url}/api/providers/push`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer push-token-alpha-999",
      },
      body: JSON.stringify({ bots: [{ id: "w1", name: "W1", state: "bogus" }] }),
    });
    expect(badPayload.status).toBe(400);

    const unknownProvider = await fetch(`${pushServer.url}/api/providers/push`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer push-token-alpha-999",
      },
      body: JSON.stringify({ provider: "other-push", bots: [] }),
    });
    expect(unknownProvider.status).toBe(404);

    const oversized = await fetch(`${pushServer.url}/api/providers/push`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer push-token-alpha-999",
      },
      body: JSON.stringify({ bots: [{ id: "w1", name: "x".repeat(140 * 1024), state: "idle" }] }),
    });
    expect(oversized.status).toBe(413);

    // Valid push omits provider (routes to sole http-push provider) and updates /api/world immediately.
    const validPush = await fetch(`${pushServer.url}/api/providers/push`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer push-token-alpha-999",
      },
      body: JSON.stringify({
        bots: [
          { id: "worker-1", name: "External Worker", state: "working" },
          { id: "worker-2", name: "External Reviewer", state: "waiting" },
        ],
      }),
    });
    expect(validPush.status).toBe(200);
    expect(await validPush.json()).toEqual({ ok: true, count: 2 });

    const worldAfterPush = (await fetchWorld(pushServer.url)).body;
    expect(worldAfterPush.feedStale).toBe(false);
    expect(
      worldAfterPush.bots.map((b) => ({
        id: b.id,
        name: b.name,
        state: b.state,
        provider: b.provider,
        providerLabel: b.providerLabel,
      })),
    ).toEqual([
      {
        id: "grok-main",
        name: "GrokMain",
        state: "idle",
        provider: "grok",
        providerLabel: "Grok Bot",
      },
      {
        id: "ext-push:worker-1",
        name: "External Worker",
        state: "working",
        provider: "ext-push",
        providerLabel: "External Push",
      },
      {
        id: "ext-push:worker-2",
        name: "External Reviewer",
        state: "waiting",
        provider: "ext-push",
        providerLabel: "External Push",
      },
    ]);

    // 3. Multiple http-push providers require explicit provider id and check each provider's own tokenEnv.
    vi.stubEnv("BOT_WORLD_PUSH_TOKEN_B", "secret-b");
    const multiPushConfig = await writeTempConfig({
      feedProviders: [
        { type: "http-push", id: "push-a", label: "Push A" },
        { type: "http-push", id: "push-b", label: "Push B", tokenEnv: "BOT_WORLD_PUSH_TOKEN_B" },
      ],
    });
    const multiPushServer = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      configFile: multiPushConfig,
      pollMs: 5000,
    });

    const ambiguousPush = await fetch(`${multiPushServer.url}/api/providers/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bots: [{ id: "a", name: "A", state: "idle" }] }),
    });
    expect(ambiguousPush.status).toBe(400);

    const pushBUnauth = await fetch(`${multiPushServer.url}/api/providers/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "push-b",
        bots: [{ id: "b", name: "B", state: "idle" }],
      }),
    });
    expect(pushBUnauth.status).toBe(401);

    const pushAOk = await fetch(`${multiPushServer.url}/api/providers/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "push-a",
        bots: [{ id: "a", name: "Bot A", state: "idle" }],
      }),
    });
    expect(pushAOk.status).toBe(200);

    const pushBOk = await fetch(`${multiPushServer.url}/api/providers/push`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-b",
      },
      body: JSON.stringify({
        provider: "push-b",
        bots: [{ id: "b", name: "Bot B", state: "working" }],
      }),
    });
    expect(pushBOk.status).toBe(200);

    const multiPushWorld = (await fetchWorld(multiPushServer.url)).body;
    expect(multiPushWorld.bots.map((b) => b.id)).toEqual(["push-a:a", "push-b:b"]);
  });

  it("supports cross-provider coexistence across organic avatars, personas, ownership, and social encounters", async () => {
    const storeDir = await makeTempDir();
    const avatarsFile = join(storeDir, "organic-avatars.json");
    const townFile = join(storeDir, "organic-town.json");
    const personasFile = join(storeDir, "organic-personas.json");
    const buildLogFile = join(storeDir, "organic-build-log.json");
    const ownershipFile = join(storeDir, "organic-ownership.json");
    const socialFile = join(storeDir, "organic-social.json");

    const grokId = "11111111-1111-4111-8111-111111111111";
    const orcaId = "orca:abc-123";
    const openbotId = "openbot:agent-1";
    const hermesId = "hermes:default";

    const makeStaticProviders = (): readonly FeedProvider[] => [
      {
        id: "grok",
        type: "grok",
        label: "Grok Bot",
        poll(pollNow) {
          return {
            bots: [
              {
                id: grokId,
                name: "QA",
                avatar: { color: null, shape: null, version: null, photoKey: null },
                state: "idle",
                since: pollNow - 60_000,
                lastActivityAt: pollNow - 60_000,
                peers: [],
                activity: null,
                activitySince: null,
                rosterOnly: false,
                provider: "grok",
                providerLabel: "Grok Bot",
              },
            ],
            rosterLoaded: true,
            health: {
              providerId: "grok",
              type: "grok",
              label: "Grok Bot",
              ok: true,
              stale: false,
              botCount: 1,
              lastUpdatedAt: pollNow,
            },
          };
        },
      },
      {
        id: "orca",
        type: "orca",
        label: "Orca",
        poll(pollNow) {
          return {
            bots: [
              {
                id: orcaId,
                name: "QA",
                avatar: { color: null, shape: null, version: null, photoKey: null },
                state: "idle",
                since: pollNow - 30_000,
                lastActivityAt: pollNow - 30_000,
                peers: [],
                activity: null,
                activitySince: null,
                rosterOnly: false,
                provider: "orca",
                providerLabel: "Orca",
              },
            ],
            rosterLoaded: true,
            health: {
              providerId: "orca",
              type: "orca",
              label: "Orca",
              ok: true,
              stale: false,
              botCount: 1,
              lastUpdatedAt: pollNow,
            },
          };
        },
      },
      {
        id: "openbot",
        type: "openbot",
        label: "OpenBot",
        poll(pollNow) {
          return {
            bots: [
              {
                id: openbotId,
                name: "Ru'latrixia",
                avatar: { color: null, shape: null, version: null, photoKey: null },
                state: "idle",
                since: pollNow - 20_000,
                lastActivityAt: pollNow - 20_000,
                peers: [],
                activity: null,
                activitySince: null,
                rosterOnly: false,
                provider: "openbot",
                providerLabel: "OpenBot",
              },
            ],
            rosterLoaded: true,
            health: {
              providerId: "openbot",
              type: "openbot",
              label: "OpenBot",
              ok: true,
              stale: false,
              botCount: 1,
              lastUpdatedAt: pollNow,
            },
          };
        },
      },
      {
        id: "hermes",
        type: "hermes",
        label: "Hermes",
        poll(pollNow) {
          return {
            bots: [
              {
                id: hermesId,
                name: "Hermes",
                avatar: { color: null, shape: null, version: null, photoKey: null },
                state: "idle",
                since: pollNow - 10_000,
                lastActivityAt: pollNow - 10_000,
                peers: [],
                activity: null,
                activitySince: null,
                rosterOnly: false,
                provider: "hermes",
                providerLabel: "Hermes",
              },
            ],
            rosterLoaded: true,
            health: {
              providerId: "hermes",
              type: "hermes",
              label: "Hermes",
              ok: true,
              stale: false,
              botCount: 1,
              lastUpdatedAt: pollNow,
            },
          };
        },
      },
    ];

    const server1 = await startTrackedServer({
      mode: "organic",
      port: 0,
      avatarsFile,
      townFile,
      personasFile,
      buildLogFile,
      ownershipFile,
      socialFile,
      pollMs: 5000,
      providers: makeStaticProviders(),
    });

    // 1. Avatars store accepts bare Grok UUID + namespaced provider IDs via encoded URL segments.
    const orcaAppearance: AvatarAppearance = {
      race: "dark-elf",
      sex: "female",
      height: "tall",
      build: "slim",
      hair: "silver",
      skin: "pale",
      clothing: "violet",
    };
    const hermesAppearance: AvatarAppearance = {
      race: "dwarf",
      sex: "male",
      height: "short",
      build: "stocky",
      hair: "blonde",
      skin: "tan",
      clothing: "gold",
    };

    const putOrcaAvatar = await fetch(
      `${server1.url}/api/avatars/${encodeURIComponent(orcaId)}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(orcaAppearance),
      },
    );
    expect(putOrcaAvatar.status).toBe(200);
    expect(await putOrcaAvatar.json()).toEqual(orcaAppearance);

    const putHermesAvatar = await fetch(
      `${server1.url}/api/avatars/${encodeURIComponent(hermesId)}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(hermesAppearance),
      },
    );
    expect(putHermesAvatar.status).toBe(200);

    // 2. Personas store accepts bare Grok UUID + namespaced IDs.
    for (const [botId, title] of [
      [grokId, "Grok Reviewer"],
      [orcaId, "Orca Reviewer"],
      [openbotId, "OpenBot Architect"],
      [hermesId, "Hermes Runner"],
    ] as const) {
      const res = await fetch(`${server1.url}/api/personas/${encodeURIComponent(botId)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          bio: `Bio for ${botId}`,
          criteria: "Build welcoming cross-provider spaces.",
        }),
      });
      expect(res.status).toBe(200);
    }

    const personasRes = await fetch(`${server1.url}/api/personas`);
    expect(personasRes.status).toBe(200);
    expect(Object.keys(await personasRes.json()).sort()).toEqual(
      [grokId, hermesId, openbotId, orcaId].sort(),
    );

    // 3. Organic ownership & actions accept bare Grok UUID + namespaced IDs and enforce cross-provider ownership.
    const grokBuild = await fetch(`${server1.url}/api/organic/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        botId: grokId,
        reason: "Place a tree near the plaza",
        actions: [{ type: "placeItem", kind: "tree", x: 5, y: 5 }],
      }),
    });
    expect(grokBuild.status).toBe(200);

    const orcaBuild = await fetch(`${server1.url}/api/organic/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        botId: orcaId,
        reason: "Place a bench for cross-provider chats",
        actions: [{ type: "placeItem", kind: "bench-seat", x: 8, y: 8 }],
      }),
    });
    expect(orcaBuild.status).toBe(200);
    const orcaBuildBody: unknown = await orcaBuild.json();
    const orcaBenchId =
      typeof orcaBuildBody === "object" &&
      orcaBuildBody !== null &&
      "createdItemIds" in orcaBuildBody &&
      Array.isArray(orcaBuildBody.createdItemIds) &&
      typeof orcaBuildBody.createdItemIds[0] === "string"
        ? orcaBuildBody.createdItemIds[0]
        : undefined;
    expect(orcaBenchId).toBeDefined();

    // OpenBot cannot remove Orca's owned bench (409 conflict referencing orca:abc-123).
    const conflictRemove = await fetch(`${server1.url}/api/organic/actions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        botId: openbotId,
        reason: "Try removing another provider bot's item",
        actions: [{ type: "removeItem", itemId: orcaBenchId }],
      }),
    });
    expect(conflictRemove.status).toBe(409);
    expect(await conflictRemove.json()).toMatchObject({ ownerBotId: orcaId });

    // 4. Organic social candidates + cross-provider encounter between bare Grok UUID and orca:abc-123 + openbot:agent-1.
    const candidatesRes = await fetch(`${server1.url}/api/organic/social/candidates`);
    expect(candidatesRes.status).toBe(200);
    const candidates: unknown = await candidatesRes.json();
    expect(candidates).toMatchObject({
      eligible: true,
      participants: expect.arrayContaining([
        expect.objectContaining({ id: expect.any(String) }),
      ]),
    });

    const encounterRes = await fetch(`${server1.url}/api/organic/social/encounters`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        regionLabel: "Town Square",
        participantIds: [grokId, orcaId, openbotId],
        lines: [
          { botId: grokId, text: "Good to see another QA bot in town!" },
          { botId: orcaId, text: "Same here—Orca bench is open anytime." },
          { botId: openbotId, text: "Count OpenBot in for coffee." },
        ],
        trace: {
          type: "relationshipTag",
          botIds: [orcaId, grokId],
          tag: "Cross-provider QA allies",
        },
      }),
    });
    expect(encounterRes.status).toBe(200);
    expect(await encounterRes.json()).toMatchObject({
      ok: true,
      encounter: { participantIds: [grokId, orcaId, openbotId] },
      relationshipTag: {
        pairKey: `${grokId}::${orcaId}`,
        botIds: [grokId, orcaId],
      },
    });

    // Restart server and verify all 4 organic stores reload namespaced IDs cleanly.
    await server1.stop();
    const server2 = await startTrackedServer({
      mode: "organic",
      port: 0,
      avatarsFile,
      townFile,
      personasFile,
      buildLogFile,
      ownershipFile,
      socialFile,
      pollMs: 5000,
      providers: makeStaticProviders(),
    });

    const restartedWorld = (await fetchWorld(server2.url)).body;
    expect(restartedWorld.bots.find((b) => b.id === orcaId)?.appearance).toEqual(orcaAppearance);
    expect(restartedWorld.bots.find((b) => b.id === hermesId)?.appearance).toEqual(
      hermesAppearance,
    );

    const restartedSocial = await fetch(`${server2.url}/api/organic/social`);
    expect(restartedSocial.status).toBe(200);
    expect(await restartedSocial.json()).toMatchObject({
      encounters: [
        expect.objectContaining({ participantIds: [grokId, orcaId, openbotId] }),
      ],
      relationshipTags: [
        expect.objectContaining({
          pairKey: `${grokId}::${orcaId}`,
          tag: "Cross-provider QA allies",
        }),
      ],
    });

    const ownershipOnDisk: unknown = JSON.parse(await readFile(ownershipFile, "utf8"));
    expect(ownershipOnDisk).toMatchObject({
      items: expect.objectContaining({
        [orcaBenchId ?? ""]: orcaId,
      }),
    });
    expect(JSON.stringify(ownershipOnDisk)).toContain(grokId);
  });

  it("serves GET/HEAD/PATCH /api/settings with strict validation, atomic persistence, and config-derived defaults", async () => {
    const dir = await makeTempDir();
    const cacheDir = join(dir, "cache");
    const sessionsDir = join(dir, "sessions");
    const settingsFile = join(dir, "bot-world.settings.json");
    const now = Date.now();
    await mkdir(cacheDir, { recursive: true });
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(
      join(sessionsDir, "sess.running.json"),
      JSON.stringify({ heartbeatAtMs: now }),
      "utf8",
    );
    await writeSlice(cacheDir, "sand.client.slice.account.acct-set.roster.last-roster", {
      schemaVersion: 4,
      value: { rows: [{ id: "bot-set-1", name: "SettingsBot", lastActivityAt: now - 10_000 }] },
    });

    const configFile = await writeTempConfig({
      feedProviders: [
        { type: "grok" },
        { type: "orca", label: "Work Orca", enabled: true, dataDir: join(dir, "missing-orca") },
        { type: "hermes", enabled: false },
      ],
    });

    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      configFile,
      settingsFile,
      pollMs: 5000,
    });

    // GET /api/settings derives initial providers from bot-world.config.json without creating file.
    const initialRes = await fetch(`${server.url}/api/settings`);
    expect(initialRes.status).toBe(200);
    expect(initialRes.headers.get("cache-control")).toBe("no-store");
    expect(await initialRes.json()).toEqual({
      providers: { grok: true, orca: true, openbot: false, hermes: false },
      social: { dailyCap: 3 },
      hud: { showWorldLog: false, showTownSocial: true },
    });
    await expect(readFile(settingsFile, "utf8")).rejects.toThrow();

    // HEAD /api/settings returns 200 with empty body.
    const headRes = await fetch(`${server.url}/api/settings`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");

    // Disallowed method -> 405 with Allow header; disallowed Host -> 403.
    const postRes = await fetch(`${server.url}/api/settings`, { method: "POST" });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("allow")).toBe("GET, HEAD, PATCH");

    const badHostRes = await requestWithHost(server.port, "/api/settings", "evil.example:4310");
    expect(badHostRes.status).toBe(403);

    // Invalid content-type / malformed JSON / schema violations -> 400, file untouched.
    const wrongCt = await fetch(`${server.url}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    expect(wrongCt.status).toBe(400);

    for (const badBody of [
      { unknownKey: true },
      { providers: { "http-push": true } },
      { providers: { grok: "yes" } },
      { social: { dailyCap: -1 } },
      { social: { dailyCap: 289 } },
      { social: { dailyCap: 1.5 } },
      { hud: { showWorldLog: "false" } },
    ]) {
      const badRes = await fetch(`${server.url}/api/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(badBody),
      });
      expect(badRes.status).toBe(400);
    }
    await expect(readFile(settingsFile, "utf8")).rejects.toThrow();

    // Valid partial PATCH persists atomically and returns updated full settings.
    const patchRes = await fetch(`${server.url}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hud: { showWorldLog: true, showTownSocial: false },
        social: { dailyCap: 12 },
      }),
    });
    expect(patchRes.status).toBe(200);
    expect(await patchRes.json()).toEqual({
      providers: { grok: true, orca: true, openbot: false, hermes: false },
      social: { dailyCap: 12 },
      hud: { showWorldLog: true, showTownSocial: false },
    });

    // Persists across server restart.
    await server.stop();
    const restarted = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      configFile,
      settingsFile,
      pollMs: 5000,
    });
    const afterRestart = await fetch(`${restarted.url}/api/settings`);
    expect(afterRestart.status).toBe(200);
    expect(await afterRestart.json()).toEqual({
      providers: { grok: true, orca: true, openbot: false, hermes: false },
      social: { dailyCap: 12 },
      hud: { showWorldLog: true, showTownSocial: false },
    });
  });

  it("hot-reloads feed providers live via PATCH /api/settings, preserves http-push state, and handles all providers disabled gracefully", async () => {
    const dir = await makeTempDir();
    const cacheDir = join(dir, "cache");
    const sessionsDir = join(dir, "sessions");
    const missingOrcaDir = join(dir, "missing-orca");
    const settingsFile = join(dir, "bot-world.settings.json");
    const now = Date.now();
    await mkdir(cacheDir, { recursive: true });
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(
      join(sessionsDir, "sess.running.json"),
      JSON.stringify({ heartbeatAtMs: now }),
      "utf8",
    );
    await writeSlice(cacheDir, "sand.client.slice.account.acct-hot.roster.last-roster", {
      schemaVersion: 4,
      value: { rows: [{ id: "grok-hot-1", name: "GrokHot", lastActivityAt: now - 10_000 }] },
    });

    vi.stubEnv("HOT_RELOAD_PUSH_TOKEN", "hot-secret-token");
    const configWithPush = await writeTempConfig({
      feedProviders: [
        { type: "grok", label: "Custom Grok" },
        { type: "orca", id: "orca-custom", label: "Custom Orca", enabled: false, dataDir: missingOrcaDir },
        { type: "http-push", id: "webhook", label: "Webhook Push", tokenEnv: "HOT_RELOAD_PUSH_TOKEN" },
      ],
    });

    const server = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      configFile: configWithPush,
      settingsFile,
      pollMs: 60_000,
    });

    // Push a bot to http-push so we can verify hot-reload preserves its live in-memory state.
    const pushRes = await fetch(`${server.url}/api/providers/push`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer hot-secret-token",
      },
      body: JSON.stringify({
        bots: [{ id: "ci-1", name: "CI Runner", state: "working" }],
      }),
    });
    expect(pushRes.status).toBe(200);

    const worldInitial = (await fetchWorld(server.url)).body;
    expect(worldInitial.providers?.map((p) => p.providerId)).toEqual(["grok", "webhook"]);
    expect(worldInitial.bots.map((b) => b.id)).toEqual(["grok-hot-1", "webhook:ci-1"]);

    // Toggle Orca ON (reusing configured id/label/dataDir) and Hermes ON (synthesizing default).
    const enableMoreRes = await fetch(`${server.url}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providers: { orca: true, hermes: true } }),
    });
    expect(enableMoreRes.status).toBe(200);

    // Very next GET /api/world immediately reflects Orca + Hermes + preserved http-push bot!
    const worldExpanded = (await fetchWorld(server.url)).body;
    expect(worldExpanded.providers?.map((p) => ({ id: p.providerId, label: p.label }))).toEqual([
      { id: "grok", label: "Custom Grok" },
      { id: "orca-custom", label: "Custom Orca" },
      { id: "webhook", label: "Webhook Push" },
      { id: "hermes", label: "Hermes" },
    ]);
    expect(worldExpanded.bots.map((b) => b.id)).toContain("grok-hot-1");
    expect(worldExpanded.bots.map((b) => b.id)).toContain("webhook:ci-1");

    // Disable Grok -> immediately disappears while http-push bot remains intact.
    const disableGrokRes = await fetch(`${server.url}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providers: { grok: false, orca: false, hermes: false } }),
    });
    expect(disableGrokRes.status).toBe(200);

    const worldPushOnly = (await fetchWorld(server.url)).body;
    expect(worldPushOnly.providers?.map((p) => p.providerId)).toEqual(["webhook"]);
    expect(worldPushOnly.bots.map((b) => b.id)).toEqual(["webhook:ci-1"]);
    expect(worldPushOnly.feedStale).toBe(false);

    await server.stop();

    // Server without http-push: toggling all 4 providers OFF returns bots: [], providers: [], feedStale: false.
    const allOffSettingsFile = join(dir, "all-off.settings.json");
    const grokOnlyServer = await startTrackedServer({
      port: 0,
      cacheDir,
      sessionsDir,
      settingsFile: allOffSettingsFile,
      pollMs: 60_000,
    });

    expect((await fetchWorld(grokOnlyServer.url)).body.bots.map((b) => b.id)).toEqual([
      "grok-hot-1",
    ]);

    const turnAllOff = await fetch(`${grokOnlyServer.url}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        providers: { grok: false, orca: false, openbot: false, hermes: false },
      }),
    });
    expect(turnAllOff.status).toBe(200);

    const worldAllOff = (await fetchWorld(grokOnlyServer.url)).body;
    expect(worldAllOff.bots).toEqual([]);
    expect(worldAllOff.providers).toEqual([]);
    expect(worldAllOff.feedStale).toBe(false);
    expect(worldAllOff.error).toBeNull();

    // Toggling Grok back ON immediately restores its bots on the very next /api/world fetch.
    const turnGrokBackOn = await fetch(`${grokOnlyServer.url}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providers: { grok: true } }),
    });
    expect(turnGrokBackOn.status).toBe(200);

    const worldRestored = (await fetchWorld(grokOnlyServer.url)).body;
    expect(worldRestored.bots.map((b) => b.id)).toEqual(["grok-hot-1"]);
    expect(worldRestored.providers?.map((p) => p.providerId)).toEqual(["grok"]);
    expect(worldRestored.feedStale).toBe(false);
  });

  it("syncs social dailyCap live via PATCH /api/settings, enforces dailyCap=0 and 5-minute spacing, and syncs on startup", async () => {
    const dir = await makeTempDir();
    const cacheDir = join(dir, "cache");
    const sessionsDir = join(dir, "sessions");
    const socialFile = join(dir, "organic-social.json");
    const settingsFile = join(dir, "bot-world.settings.json");
    const now = Date.now();
    await mkdir(cacheDir, { recursive: true });
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(
      join(sessionsDir, "sess.running.json"),
      JSON.stringify({ heartbeatAtMs: now }),
      "utf8",
    );
    await writeSlice(cacheDir, "sand.client.slice.account.acct-soc-sync.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [
          { id: "bot-a", name: "Alpha", lastActivityAt: now - 10_000 },
          { id: "bot-b", name: "Beta", lastActivityAt: now - 15_000 },
          { id: "bot-c", name: "Gamma", lastActivityAt: now - 20_000 },
          { id: "bot-d", name: "Delta", lastActivityAt: now - 25_000 },
        ],
      },
    });

    const server = await startTrackedServer({
      mode: "organic",
      port: 0,
      cacheDir,
      sessionsDir,
      socialFile,
      settingsFile,
      pollMs: 5000,
    });

    // Set dailyCap to 0 via PATCH /api/settings -> immediately disables social encounters & candidates.
    const disableSocialRes = await fetch(`${server.url}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ social: { dailyCap: 0 } }),
    });
    expect(disableSocialRes.status).toBe(200);

    const overviewZero = await (await fetch(`${server.url}/api/organic/social`)).json();
    expect(overviewZero).toMatchObject({
      dailyBudget: { dailyCap: 0, usedToday: 0, remainingToday: 0, capReached: true },
    });

    const candidatesZero = await (await fetch(`${server.url}/api/organic/social/candidates`)).json();
    expect(candidatesZero).toMatchObject({
      eligible: false,
      participants: [],
      remainingToday: 0,
    });

    const blockedEncRes = await fetch(`${server.url}/api/organic/social/encounters`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "enc-blocked-zero",
        participantIds: ["bot-a", "bot-b"],
        lines: [{ botId: "bot-a", text: "Should be blocked." }],
      }),
    });
    expect(blockedEncRes.status).toBe(429);
    expect(await blockedEncRes.json()).toMatchObject({ dailyCap: 0, remainingToday: 0 });

    // Raise dailyCap to 288 via PATCH /api/settings -> first encounter succeeds, immediate second hits 5-min spacing (429).
    const maxCapRes = await fetch(`${server.url}/api/settings`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ social: { dailyCap: 288 } }),
    });
    expect(maxCapRes.status).toBe(200);

    const firstEncRes = await fetch(`${server.url}/api/organic/social/encounters`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "enc-allowed-288",
        participantIds: ["bot-a", "bot-b"],
        lines: [{ botId: "bot-a", text: "First encounter at 288 cap." }],
      }),
    });
    expect(firstEncRes.status).toBe(200);
    expect(await firstEncRes.json()).toMatchObject({
      ok: true,
      dailyBudget: { dailyCap: 288, usedToday: 1, remainingToday: 287 },
    });

    const tooSoonRes = await fetch(`${server.url}/api/organic/social/encounters`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "enc-too-soon-288",
        participantIds: ["bot-c", "bot-d"],
        lines: [{ botId: "bot-c", text: "Too soon after previous encounter." }],
      }),
    });
    expect(tooSoonRes.status).toBe(429);
    expect(await tooSoonRes.json()).toMatchObject({
      minIntervalMs: 300_000,
    });

    // Startup sync: update settings file to dailyCap=7 while socialFile still has 288, restart -> synced to 7.
    await server.stop();
    await writeFile(
      settingsFile,
      `${JSON.stringify(
        {
          providers: { grok: true, orca: false, openbot: false, hermes: false },
          social: { dailyCap: 7 },
          hud: { showWorldLog: false, showTownSocial: true },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const restarted = await startTrackedServer({
      mode: "organic",
      port: 0,
      cacheDir,
      sessionsDir,
      socialFile,
      settingsFile,
      pollMs: 5000,
    });
    const syncedOverview = await (await fetch(`${restarted.url}/api/organic/social`)).json();
    expect(syncedOverview).toMatchObject({
      dailyBudget: { dailyCap: 7, usedToday: 1, remainingToday: 6, capReached: false },
    });
  });
});
