import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { findLeakedText } from "../../../test/support/feedFixtures.ts";
import {
  createSqliteProviderTestEnv,
  expectHealthyPoll,
} from "../../../test/support/providerTestSqlite.ts";
import { createHermesProvider } from "./hermesProvider.ts";

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-12-21T12:00:00.000Z");

const FORBIDDEN_KEYS = new Set([
  "text",
  "content",
  "body",
  "prompt",
  "system_prompt",
  "title",
  "messages",
  "message",
  "active_work",
  "token",
  "secret",
]);

const { makeTempDir, openDb, cleanup } = createSqliteProviderTestEnv(
  "bot-world-hermes-provider-",
);
const lockedPaths: string[] = [];

afterEach(async () => {
  while (lockedPaths.length > 0) {
    const path = lockedPaths.pop();
    if (path !== undefined && existsSync(path)) {
      await chmod(path, 0o600);
    }
  }
  await cleanup();
});

async function writeGatewayState(
  dataDir: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await writeFile(
    join(dataDir, "gateway_state.json"),
    JSON.stringify(payload),
    "utf8",
  );
}

function createFullSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE gateway_heartbeats (
      pid INTEGER,
      last_heartbeat REAL,
      profile TEXT
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      source TEXT,
      profile_name TEXT,
      started_at REAL,
      ended_at REAL,
      end_reason TEXT,
      last_activity_at REAL,
      archived INTEGER DEFAULT 0,
      handoff_state TEXT,
      title TEXT,
      system_prompt TEXT
    );
    CREATE TABLE session_turn_leases (
      session_id TEXT PRIMARY KEY,
      acquired_at REAL,
      expires_at REAL
    );
    CREATE TABLE worker_executions (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      status TEXT,
      started_at REAL
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY,
      session_id TEXT,
      role TEXT,
      content TEXT
    );
  `);
}

describe("createHermesProvider", () => {
  it("reports a single default profile as hermes:default named Hermes with idle state on a fresh heartbeat", async () => {
    const dataDir = await makeTempDir();
    await writeGatewayState(dataDir, {
      gateway_state: "running",
      active_agents: 0,
      active_work: null,
      pid: 4242,
    });

    const db = openDb(join(dataDir, "state.db"));
    createFullSchema(db);
    db.prepare(
      "INSERT INTO gateway_heartbeats (pid, last_heartbeat, profile) VALUES (?, ?, ?)",
    ).run(4242, (NOW - 30 * SEC) / 1000, "default");
    db.prepare(
      `INSERT INTO sessions
        (id, source, profile_name, started_at, ended_at, end_reason, last_activity_at, archived, handoff_state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "sess-1",
      "cli",
      "default",
      (NOW - 20 * MIN) / 1000,
      (NOW - 10 * MIN) / 1000,
      "completed",
      (NOW - 10 * MIN) / 1000,
      0,
      null,
    );
    db.close();

    const provider = createHermesProvider({ dataDir });
    expect(provider.id).toBe("hermes");
    expect(provider.type).toBe("hermes");
    expect(provider.label).toBe("Hermes");

    const result = await provider.poll(NOW);

    expect(result.health).toEqual({
      providerId: "hermes",
      type: "hermes",
      label: "Hermes",
      ok: true,
      stale: false,
      botCount: 1,
      lastUpdatedAt: NOW,
    });
    expect(result.rosterLoaded).toBe(true);
    expect(result.generatedAt).toBe(NOW);
    expect(result.bots).toEqual([
      {
        id: "hermes:default",
        name: "Hermes",
        avatar: { color: null, shape: null, version: null, photoKey: null },
        state: "idle",
        since: NOW - 10 * MIN,
        lastActivityAt: NOW - 10 * MIN,
        peers: [],
        activity: null,
        activitySince: null,
        rosterOnly: false,
        provider: "hermes",
        providerLabel: "Hermes",
      },
    ]);
  });

  it("discovers multiple profiles from gateway_heartbeats and sessions and computes per-profile states", async () => {
    const dataDir = await makeTempDir();
    await writeGatewayState(dataDir, {
      gateway_state: "stopped",
      active_agents: 0,
      pid: 1001,
    });

    const db = openDb(join(dataDir, "state.db"));
    createFullSchema(db);

    // "ops" has a fresh heartbeat -> idle
    db.prepare(
      "INSERT INTO gateway_heartbeats (pid, last_heartbeat, profile) VALUES (?, ?, ?)",
    ).run(2002, (NOW - 60 * SEC) / 1000, "ops");
    // "research" has a stale heartbeat and an old ended session -> off
    db.prepare(
      "INSERT INTO gateway_heartbeats (pid, last_heartbeat, profile) VALUES (?, ?, ?)",
    ).run(3003, (NOW - 20 * MIN) / 1000, "research");
    db.prepare(
      `INSERT INTO sessions
        (id, source, profile_name, started_at, ended_at, last_activity_at, archived)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "sess-research",
      "daemon",
      "research",
      (NOW - 48 * HOUR) / 1000,
      (NOW - 47 * HOUR) / 1000,
      (NOW - 47 * HOUR) / 1000,
      0,
    );
    // "builder" has an active turn lease -> working
    db.prepare(
      `INSERT INTO sessions
        (id, source, profile_name, started_at, ended_at, last_activity_at, archived)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "sess-builder",
      "cli",
      "builder",
      (NOW - 3 * MIN) / 1000,
      null,
      (NOW - 20 * MIN) / 1000,
      0,
    );
    db.prepare(
      "INSERT INTO session_turn_leases (session_id, acquired_at, expires_at) VALUES (?, ?, ?)",
    ).run("sess-builder", (NOW - 45 * SEC) / 1000, (NOW + 5 * MIN) / 1000);
    db.close();

    const provider = createHermesProvider({ dataDir });
    const result = await provider.poll(NOW);

    expectHealthyPoll(result, 4);
    expect(result.bots.map((bot) => ({ id: bot.id, name: bot.name, state: bot.state }))).toEqual([
      { id: "hermes:default", name: "Hermes", state: "off" },
      { id: "hermes:builder", name: "Hermes (builder)", state: "working" },
      { id: "hermes:ops", name: "Hermes (ops)", state: "idle" },
      { id: "hermes:research", name: "Hermes (research)", state: "off" },
    ]);

    const builder = result.bots.find((bot) => bot.id === "hermes:builder");
    expect(builder?.since).toBe(NOW - 45 * SEC);
  });

  it("marks working for active_agents > 0, truthy active_work, active turn leases, active worker_executions, and recent un-ended sessions", async () => {
    // 1) active_agents > 0 in gateway_state.json (without state.db)
    const dirAgents = await makeTempDir();
    await writeGatewayState(dirAgents, {
      gateway_state: "running",
      active_agents: 2,
    });
    const resAgents = await createHermesProvider({ dataDir: dirAgents }).poll(NOW);
    expect(resAgents.health.ok).toBe(true);
    expect(resAgents.bots[0]).toMatchObject({
      id: "hermes:default",
      name: "Hermes",
      state: "working",
    });

    // 2) non-empty active_work in gateway_state.json
    const dirWork = await makeTempDir();
    await writeGatewayState(dirWork, {
      gateway_state: "running",
      active_agents: 0,
      active_work: ["task-1"],
    });
    const resWork = await createHermesProvider({ dataDir: dirWork }).poll(NOW);
    expect(resWork.bots[0]?.state).toBe("working");

    // 3) active worker_executions status ('in_progress') while expired lease is ignored
    const dirWorker = await makeTempDir();
    const dbWorker = openDb(join(dirWorker, "state.db"));
    createFullSchema(dbWorker);
    dbWorker
      .prepare(
        "INSERT INTO session_turn_leases (session_id, acquired_at, expires_at) VALUES (?, ?, ?)",
      )
      .run("expired-sess", (NOW - 10 * MIN) / 1000, (NOW - 1 * MIN) / 1000);
    dbWorker
      .prepare(
        "INSERT INTO worker_executions (id, session_id, status, started_at) VALUES (?, ?, ?, ?)",
      )
      .run("w-1", null, "in_progress", NOW - 90 * SEC);
    dbWorker.close();
    const resWorker = await createHermesProvider({ dataDir: dirWorker }).poll(NOW);
    expect(resWorker.bots[0]).toMatchObject({
      id: "hermes:default",
      state: "working",
      since: NOW - 90 * SEC,
    });

    // 4) un-ended session with last_activity_at within 5 minutes
    const dirSession = await makeTempDir();
    const dbSession = openDb(join(dirSession, "state.db"));
    createFullSchema(dbSession);
    dbSession
      .prepare(
        `INSERT INTO sessions
          (id, profile_name, started_at, ended_at, last_activity_at, archived)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "sess-live",
        "default",
        "2026-12-21T11:50:00.000Z",
        null,
        "2026-12-21T11:57:00.000Z",
        0,
      );
    dbSession.close();
    const providerSession = createHermesProvider({ dataDir: dirSession });
    const resSession = await providerSession.poll(NOW);
    expect(resSession.bots[0]).toMatchObject({
      id: "hermes:default",
      state: "working",
      since: Date.parse("2026-12-21T11:50:00.000Z"),
    });

    // Advancing `now` past the 5-minute window transitions from cached DB snapshot to idle,
    // and advancing past 24 hours transitions to off without touching state.db.
    const laterIdle = await providerSession.poll(NOW + 10 * MIN);
    expect(laterIdle.bots[0]?.state).toBe("idle");
    const laterOff = await providerSession.poll(NOW + 25 * HOUR);
    expect(laterOff.bots[0]?.state).toBe("off");
  });

  it("marks off when gateway is stopped/stale and lastActivityAt is older than 24 hours, and idle when activity is within 24 hours", async () => {
    const dataDir = await makeTempDir();
    await writeGatewayState(dataDir, {
      gateway_state: "stopped",
      active_agents: 0,
      active_work: false,
    });

    const db = openDb(join(dataDir, "state.db"));
    createFullSchema(db);
    db.prepare(
      "INSERT INTO gateway_heartbeats (pid, last_heartbeat, profile) VALUES (?, ?, ?)",
    ).run(5005, (NOW - 30 * MIN) / 1000, "default");
    db.prepare(
      `INSERT INTO sessions
        (id, profile_name, started_at, ended_at, last_activity_at, archived)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      "sess-old",
      "default",
      (NOW - 30 * HOUR) / 1000,
      (NOW - 26 * HOUR) / 1000,
      (NOW - 26 * HOUR) / 1000,
      0,
    );
    db.prepare(
      `INSERT INTO sessions
        (id, profile_name, started_at, ended_at, last_activity_at, archived)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      "sess-recent",
      "recent",
      (NOW - 4 * HOUR) / 1000,
      (NOW - 2 * HOUR) / 1000,
      (NOW - 2 * HOUR) / 1000,
      0,
    );
    db.prepare(
      "INSERT INTO worker_executions (id, session_id, status, started_at) VALUES (?, ?, ?, ?)",
    ).run("w-done", "sess-old", "completed", (NOW - 27 * HOUR) / 1000);
    db.close();

    const result = await createHermesProvider({ dataDir }).poll(NOW);
    expect(result.health.ok).toBe(true);
    expect(result.bots.find((b) => b.id === "hermes:default")?.state).toBe("off");
    expect(result.bots.find((b) => b.id === "hermes:recent")?.state).toBe("idle");
  });

  it("degrades gracefully when dataDir or both Hermes state files are missing, and when optional tables are absent", async () => {
    // 1) Completely missing directory
    const baseDir = await makeTempDir();
    const missingDir = join(baseDir, "does-not-exist");
    const missingResult = await createHermesProvider({ dataDir: missingDir }).poll(NOW);
    expect(missingResult.bots).toEqual([]);
    expect(missingResult.rosterLoaded).toBe(false);
    expect(missingResult.health).toEqual({
      providerId: "hermes",
      type: "hermes",
      label: "Hermes",
      ok: false,
      stale: true,
      botCount: 0,
      lastUpdatedAt: null,
      error: "Hermes data directory not found",
    });

    // 2) Existing empty directory (neither gateway_state.json nor state.db)
    const emptyDir = await makeTempDir();
    const emptyResult = await createHermesProvider({ dataDir: emptyDir }).poll(NOW);
    expect(emptyResult.bots).toEqual([]);
    expect(emptyResult.rosterLoaded).toBe(false);
    expect(emptyResult.health.ok).toBe(false);
    expect(emptyResult.health.stale).toBe(true);
    expect(emptyResult.health.error).toMatch(/gateway_state\.json.*state\.db/i);

    // 3) Minimal state.db missing optional worker_executions and session_turn_leases tables
    const minimalDir = await makeTempDir();
    const db = openDb(join(minimalDir, "state.db"));
    db.exec(`
      CREATE TABLE gateway_heartbeats (
        pid INTEGER,
        last_heartbeat REAL,
        profile TEXT
      );
    `);
    db.prepare(
      "INSERT INTO gateway_heartbeats (pid, last_heartbeat, profile) VALUES (?, ?, ?)",
    ).run(9001, (NOW - 10 * SEC) / 1000, null);
    db.close();

    const minimalResult = await createHermesProvider({
      id: "hermes-local",
      label: "Hermes Local",
      dataDir: minimalDir,
    }).poll(NOW);
    expect(minimalResult.health).toEqual({
      providerId: "hermes-local",
      type: "hermes",
      label: "Hermes Local",
      ok: true,
      stale: false,
      botCount: 1,
      lastUpdatedAt: NOW,
    });
    expect(minimalResult.bots[0]).toMatchObject({
      id: "hermes-local:default",
      name: "Hermes Local",
      state: "idle",
      provider: "hermes-local",
      providerLabel: "Hermes Local",
    });
  });

  it("never reads or leaks messages, title, system_prompt, active_work text, or credential files", async () => {
    const dataDir = await makeTempDir();
    const secretSentinel = "HERMES_SECRET_SENTINEL_DO_NOT_LEAK";

    await writeGatewayState(dataDir, {
      gateway_state: "running",
      active_agents: 0,
      active_work: secretSentinel,
      pid: 7777,
    });

    // Place unreadable credential files to prove they are never opened.
    const authPath = join(dataDir, "auth.json");
    await writeFile(authPath, JSON.stringify({ token: secretSentinel }), "utf8");
    await chmod(authPath, 0o000);
    lockedPaths.push(authPath);

    await mkdir(join(dataDir, "credentials"), { recursive: true });
    const credPath = join(dataDir, "credentials", "api.json");
    await writeFile(credPath, JSON.stringify({ secret: secretSentinel }), "utf8");
    await chmod(credPath, 0o000);
    lockedPaths.push(credPath);

    await mkdir(join(dataDir, "shared"), { recursive: true });
    const nousAuthPath = join(dataDir, "shared", "nous_auth.json");
    await writeFile(nousAuthPath, JSON.stringify({ token: secretSentinel }), "utf8");
    await chmod(nousAuthPath, 0o000);
    lockedPaths.push(nousAuthPath);

    const db = openDb(join(dataDir, "state.db"));
    createFullSchema(db);
    db.prepare(
      `INSERT INTO sessions
        (id, source, profile_name, started_at, ended_at, last_activity_at, archived, title, system_prompt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "sess-secret",
      "cli",
      "default",
      (NOW - 2 * MIN) / 1000,
      null,
      (NOW - 30 * SEC) / 1000,
      0,
      secretSentinel,
      secretSentinel,
    );
    db.prepare(
      "INSERT INTO messages (id, session_id, role, content) VALUES (?, ?, ?, ?)",
    ).run(1, "sess-secret", "user", secretSentinel);
    db.close();

    const result = await createHermesProvider({ dataDir }).poll(NOW);

    expect(result.health.ok).toBe(true);
    expect(result.bots[0]?.state).toBe("working");
    expect(findLeakedText(result, FORBIDDEN_KEYS, secretSentinel)).toEqual([]);
  });

  it("reads active WAL updates, supports minimal table schemas, respects archived sessions, and handles malformed JSON gracefully", async () => {
    // 1) Active WAL updates while writer stays open
    const walDir = await makeTempDir();
    const walDb = openDb(join(walDir, "state.db"));
    walDb.exec("PRAGMA journal_mode = WAL;");
    walDb.exec(`
      CREATE TABLE sessions (profile_name TEXT, last_activity_at REAL, ended_at REAL, archived INTEGER);
      CREATE TABLE session_turn_leases (id INTEGER PRIMARY KEY);
    `);
    // Archived un-ended recent session should be idle (not working)
    walDb
      .prepare(
        "INSERT INTO sessions (profile_name, last_activity_at, ended_at, archived) VALUES (?, ?, ?, ?)",
      )
      .run("default", (NOW - 30 * SEC) / 1000, null, 1);

    const walProvider = createHermesProvider({ dataDir: walDir });
    const first = await walProvider.poll(NOW);
    expect(first.health.ok).toBe(true);
    expect(first.bots[0]?.state).toBe("idle");

    // Write a minimal turn lease row to the open WAL; next poll must detect it and mark working.
    await new Promise((resolve) => setTimeout(resolve, 25));
    walDb.exec("INSERT INTO session_turn_leases (id) VALUES (1);");

    const second = await walProvider.poll(NOW + 5 * SEC);
    expect(second.health.ok).toBe(true);
    expect(second.bots[0]?.state).toBe("working");
    walDb.close();

    // 2) Minimal sessions schema with single timestamp column (last_activity_at only)
    const minSessDir = await makeTempDir();
    const minDb = openDb(join(minSessDir, "state.db"));
    minDb.exec("CREATE TABLE sessions (profile_name TEXT, last_activity_at REAL);");
    minDb
      .prepare("INSERT INTO sessions (profile_name, last_activity_at) VALUES (?, ?)")
      .run("minimal", (NOW - 2 * MIN) / 1000);
    minDb.close();
    const minRes = await createHermesProvider({ dataDir: minSessDir }).poll(NOW);
    expect(minRes.health.ok).toBe(true);
    expect(minRes.bots.find((b) => b.id === "hermes:minimal")?.state).toBe("working");

    // 3) Malformed gateway_state.json -> unhealthy result, never throws
    const badDir = await makeTempDir();
    await writeFile(join(badDir, "gateway_state.json"), "{broken json", "utf8");
    const badRes = await createHermesProvider({ dataDir: badDir }).poll(NOW);
    expect(badRes.bots).toEqual([]);
    expect(badRes.health.ok).toBe(false);
    expect(badRes.health.stale).toBe(true);
    expect(badRes.health.error).toMatch(/gateway_state\.json/i);
  });
});
