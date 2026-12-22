import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { findLeakedText } from "../../../test/support/feedFixtures.ts";
import { createSqliteProviderTestEnv } from "../../../test/support/providerTestSqlite.ts";
import { createOpenbotProvider } from "./openbotProvider.ts";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-12-21T12:00:00.000Z");

const FORBIDDEN_KEYS = new Set([
  "text",
  "content",
  "richText",
  "body",
  "prompt",
  "systemPrompt",
  "response",
  "message",
  "messages",
  "description",
]);

const { makeTempDir, openDb, cleanup } = createSqliteProviderTestEnv(
  "bot-world-openbot-provider-",
);

function isoAt(timestampMs: number): string {
  return new Date(timestampMs).toISOString();
}

async function writeRunMarker(
  dataDir: string,
  payload: unknown,
): Promise<string> {
  const filePath = join(dataDir, "openbot-run-marker-v1.json");
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  await writeFile(filePath, raw, "utf8");
  return filePath;
}

function createFullOpenbotSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE projection_agents (
      agent_id TEXT PRIMARY KEY,
      thread_id TEXT,
      model TEXT,
      updated_at TEXT,
      sort_order INTEGER,
      agent_json TEXT
    );
    CREATE TABLE projection_threads (
      thread_id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      active_turn_id TEXT,
      updated_at TEXT
    );
    CREATE TABLE projection_deliveries (
      delivery_id TEXT PRIMARY KEY,
      recipient_agent_id TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT
    );
    CREATE TABLE agent_waits (
      wait_id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      created_at TEXT,
      woken_at TEXT
    );
    CREATE TABLE projection_mailbox_messages (
      message_id TEXT PRIMARY KEY,
      sender_agent_id TEXT NOT NULL,
      recipient_agent_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      body TEXT,
      content TEXT
    );
    CREATE TABLE projection_turns (
      turn_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      status TEXT,
      started_at TEXT,
      completed_at TEXT,
      prompt TEXT,
      response TEXT
    );
  `);
}

afterEach(cleanup);

describe("createOpenbotProvider", () => {
  it("reads WAL-mode openbot.db with all states, filters openbot-workflow-builder, and never leaks message text", async () => {
    const dataDir = await makeTempDir();
    const dbPath = join(dataDir, "openbot.db");
    const secretSentinel = "SECRET_OPENBOT_PRIVATE_PAYLOAD_999";

    const writer = openDb(dbPath);
    writer.exec("PRAGMA journal_mode = WAL;");
    createFullOpenbotSchema(writer);

    // Base checkpointed rows
    const insertAgent = writer.prepare(
      `INSERT INTO projection_agents (agent_id, thread_id, model, updated_at, sort_order, agent_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insertAgent.run(
      "openbot-workflow-builder",
      "thread-builder",
      "gpt-5",
      isoAt(NOW - MIN),
      0,
      JSON.stringify({
        id: "openbot-workflow-builder",
        name: "Workflow Builder",
        avatarHue: 10,
        prompt: secretSentinel,
      }),
    );
    insertAgent.run(
      "agent-collab",
      "thread-collab",
      "gpt-5",
      isoAt(NOW - 10 * MIN),
      1,
      JSON.stringify({
        id: "agent-collab",
        name: "Atlas",
        title: "Lead Planner",
        avatarHue: 120,
        updatedAt: isoAt(NOW - 10 * MIN),
        systemPrompt: secretSentinel,
        description: secretSentinel,
      }),
    );
    insertAgent.run(
      "agent-worker-turn",
      "thread-worker",
      "gpt-5",
      isoAt(NOW - 30 * MIN),
      2,
      JSON.stringify({
        id: "agent-worker-turn",
        name: "Forge",
        avatarHue: 240,
      }),
    );
    insertAgent.run(
      "agent-worker-delivery",
      "thread-delivery",
      "gpt-5",
      isoAt(NOW - 20 * MIN),
      3,
      JSON.stringify({
        id: "agent-worker-delivery",
        name: "Courier",
      }),
    );
    insertAgent.run(
      "agent-waiting",
      "thread-waiting",
      "gpt-5",
      isoAt(NOW - 15 * MIN),
      4,
      JSON.stringify({
        id: "agent-waiting",
        name: "Sentinel",
        avatarHue: 45,
      }),
    );
    insertAgent.run(
      "agent-idle",
      "thread-idle",
      "gpt-5",
      isoAt(NOW - 5 * HOUR),
      5,
      JSON.stringify({
        id: "agent-idle",
        name: "Spark",
      }),
    );
    insertAgent.run(
      "agent-off",
      "thread-off",
      "gpt-5",
      isoAt(NOW - 48 * HOUR),
      6,
      JSON.stringify({
        id: "agent-off",
        name: "Dormant",
      }),
    );

    writer.exec("PRAGMA wal_checkpoint(TRUNCATE);");

    // Live WAL-only rows written while writer remains open
    const insertThread = writer.prepare(
      `INSERT INTO projection_threads (thread_id, agent_id, active_turn_id, updated_at)
       VALUES (?, ?, ?, ?)`,
    );
    insertThread.run("thread-builder", "openbot-workflow-builder", "turn-builder", isoAt(NOW - MIN));
    insertThread.run("thread-collab", "agent-collab", "turn-collab-active", isoAt(NOW - 2 * MIN));
    insertThread.run("thread-worker", "agent-worker-turn", "turn-worker-active", isoAt(NOW - 3 * MIN));
    insertThread.run("thread-delivery", "agent-worker-delivery", "", isoAt(NOW - 4 * MIN));
    insertThread.run("thread-waiting", "agent-waiting", null, isoAt(NOW - 10 * MIN));
    insertThread.run("thread-idle", "agent-idle", null, isoAt(NOW - 3 * HOUR));
    insertThread.run("thread-off", "agent-off", null, isoAt(NOW - 40 * HOUR));

    const insertTurn = writer.prepare(
      `INSERT INTO projection_turns (turn_id, thread_id, status, started_at, completed_at, prompt, response)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insertTurn.run(
      "turn-collab-active",
      "thread-collab",
      "running",
      isoAt(NOW - 2 * MIN),
      null,
      secretSentinel,
      secretSentinel,
    );
    insertTurn.run(
      "turn-worker-active",
      "thread-worker",
      "running",
      isoAt(NOW - 3 * MIN),
      null,
      secretSentinel,
      null,
    );
    insertTurn.run(
      "turn-idle-done",
      "thread-idle",
      "completed",
      isoAt(NOW - 2 * HOUR - 5 * MIN),
      isoAt(NOW - 2 * HOUR),
      secretSentinel,
      secretSentinel,
    );
    insertTurn.run(
      "turn-off-old",
      "thread-off",
      "completed",
      isoAt(NOW - 36 * HOUR - 5 * MIN),
      isoAt(NOW - 36 * HOUR),
      secretSentinel,
      secretSentinel,
    );

    const insertDelivery = writer.prepare(
      `INSERT INTO projection_deliveries (delivery_id, recipient_agent_id, status, started_at)
       VALUES (?, ?, ?, ?)`,
    );
    insertDelivery.run("del-1", "agent-worker-delivery", "running", isoAt(NOW - 90_000));
    insertDelivery.run("del-2", "agent-idle", "completed", isoAt(NOW - 2 * HOUR));
    insertDelivery.run("del-3", "agent-off", "failed", isoAt(NOW - 30 * HOUR));

    const insertWait = writer.prepare(
      `INSERT INTO agent_waits (wait_id, agent_id, created_at, woken_at)
       VALUES (?, ?, ?, ?)`,
    );
    insertWait.run("wait-open", "agent-waiting", isoAt(NOW - 6 * MIN), null);
    // Closed wait on idle agent should NOT make it waiting.
    insertWait.run("wait-closed", "agent-idle", isoAt(NOW - 3 * HOUR), isoAt(NOW - 2 * HOUR));
    // Open wait on working agent must NOT override working.
    insertWait.run("wait-under-working", "agent-worker-turn", isoAt(NOW - 8 * MIN), null);

    const insertMailbox = writer.prepare(
      `INSERT INTO projection_mailbox_messages (message_id, sender_agent_id, recipient_agent_id, created_at, body, content)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    // Recent peer message between Atlas and Courier -> Atlas is collaborating with Courier, and Courier is collaborating with Atlas
    insertMailbox.run(
      "mail-1",
      "agent-collab",
      "agent-worker-delivery",
      isoAt(NOW - 2 * MIN),
      secretSentinel,
      secretSentinel,
    );
    // Message involving hidden openbot-workflow-builder must be ignored
    insertMailbox.run(
      "mail-hidden",
      "openbot-workflow-builder",
      "agent-worker-turn",
      isoAt(NOW - MIN),
      secretSentinel,
      secretSentinel,
    );
    // Stale message (> 5 min default workingWindowMs) must NOT make agent-worker-turn collaborating
    insertMailbox.run(
      "mail-stale",
      "agent-worker-turn",
      "agent-idle",
      isoAt(NOW - 10 * MIN),
      secretSentinel,
      secretSentinel,
    );

    await writeRunMarker(dataDir, {
      state: "running",
      heartbeatAt: isoAt(NOW - 5_000),
      sleeping: false,
    });

    const provider = createOpenbotProvider({ dataDir });
    expect(provider.id).toBe("openbot");
    expect(provider.type).toBe("openbot");
    expect(provider.label).toBe("OpenBot");

    const result = await provider.poll(NOW);

    expect(result.health).toEqual({
      providerId: "openbot",
      type: "openbot",
      label: "OpenBot",
      ok: true,
      stale: false,
      botCount: 6,
      lastUpdatedAt: NOW,
    });
    expect(result.rosterLoaded).toBe(true);
    expect(result.generatedAt).toBe(NOW);

    // openbot-workflow-builder is filtered out
    expect(result.bots.map((b) => b.id)).toEqual([
      "openbot:agent-collab",
      "openbot:agent-worker-turn",
      "openbot:agent-worker-delivery",
      "openbot:agent-waiting",
      "openbot:agent-idle",
      "openbot:agent-off",
    ]);

    const atlas = result.bots.find((b) => b.id === "openbot:agent-collab");
    expect(atlas).toMatchObject({
      id: "openbot:agent-collab",
      name: "Atlas",
      state: "collaborating",
      since: NOW - 2 * MIN,
      lastActivityAt: NOW - 2 * MIN,
      peers: [{ kind: "bot", id: "openbot:agent-worker-delivery", name: "Courier" }],
      activity: null,
      activitySince: null,
      rosterOnly: false,
      provider: "openbot",
      providerLabel: "OpenBot",
    });

    const forge = result.bots.find((b) => b.id === "openbot:agent-worker-turn");
    expect(forge).toMatchObject({
      id: "openbot:agent-worker-turn",
      name: "Forge",
      state: "working",
      since: NOW - 3 * MIN,
      peers: [],
      provider: "openbot",
      providerLabel: "OpenBot",
    });

    const courier = result.bots.find((b) => b.id === "openbot:agent-worker-delivery");
    expect(courier).toMatchObject({
      id: "openbot:agent-worker-delivery",
      name: "Courier",
      state: "collaborating",
      since: NOW - 90_000,
      peers: [{ kind: "bot", id: "openbot:agent-collab", name: "Atlas" }],
    });

    const sentinel = result.bots.find((b) => b.id === "openbot:agent-waiting");
    expect(sentinel).toMatchObject({
      id: "openbot:agent-waiting",
      name: "Sentinel",
      state: "waiting",
      since: NOW - 6 * MIN,
      peers: [],
    });

    const spark = result.bots.find((b) => b.id === "openbot:agent-idle");
    expect(spark).toMatchObject({
      id: "openbot:agent-idle",
      name: "Spark",
      state: "idle",
      since: NOW - 10 * MIN,
      lastActivityAt: NOW - 10 * MIN,
      peers: [],
    });

    const dormant = result.bots.find((b) => b.id === "openbot:agent-off");
    expect(dormant).toMatchObject({
      id: "openbot:agent-off",
      name: "Dormant",
      state: "off",
      since: NOW - 36 * HOUR,
      lastActivityAt: NOW - 36 * HOUR,
      peers: [],
    });

    // Deterministic hex avatar colors: explicit hue vs hashed from ID
    for (const bot of result.bots) {
      expect(bot.avatar.color).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(atlas?.avatar.color).not.toBe(forge?.avatar.color);

    // Re-polling produces identical deterministic colors and updates time-based windows
    const later = await provider.poll(NOW + 10 * MIN);
    const atlasLater = later.bots.find((b) => b.id === "openbot:agent-collab");
    expect(atlasLater?.avatar.color).toBe(atlas?.avatar.color);
    // Mailbox peer expired (> 5 min), but active turn still running -> drops from collaborating to working
    expect(atlasLater?.state).toBe("working");
    expect(atlasLater?.peers).toEqual([]);

    // Strict privacy: zero forbidden keys or secret sentinel anywhere in output
    expect(findLeakedText(result, FORBIDDEN_KEYS, secretSentinel)).toEqual([]);
  });

  it("treats queued and starting deliveries as working and supports custom provider id and label", async () => {
    const dataDir = await makeTempDir();
    const dbPath = join(dataDir, "openbot.db");
    const writer = openDb(dbPath);
    createFullOpenbotSchema(writer);

    writer.exec(`
      INSERT INTO projection_agents (agent_id, sort_order, agent_json) VALUES
        ('a-queued', 1, '{"id":"a-queued","name":"Queued"}'),
        ('a-starting', 2, '{"id":"a-starting","name":"Starting"}');
      INSERT INTO projection_deliveries (delivery_id, recipient_agent_id, status) VALUES
        ('d1', 'a-queued', 'queued'),
        ('d2', 'a-starting', 'starting');
    `);
    writer.close();

    const provider = createOpenbotProvider({
      id: "openbot-work",
      label: "OpenBot Work",
      dataDir,
    });

    const result = await provider.poll(NOW);
    expect(result.health).toEqual({
      providerId: "openbot-work",
      type: "openbot",
      label: "OpenBot Work",
      ok: true,
      stale: false,
      botCount: 2,
      lastUpdatedAt: NOW,
    });
    expect(result.bots.map((b) => ({ id: b.id, state: b.state, provider: b.provider, providerLabel: b.providerLabel }))).toEqual([
      { id: "openbot-work:a-queued", state: "working", provider: "openbot-work", providerLabel: "OpenBot Work" },
      { id: "openbot-work:a-starting", state: "working", provider: "openbot-work", providerLabel: "OpenBot Work" },
    ]);
  });

  it("uses openbot-run-marker-v1.json for health and liveness of agents with no recorded activity", async () => {
    const dataDir = await makeTempDir();
    const dbPath = join(dataDir, "openbot.db");
    const writer = openDb(dbPath);
    writer.exec(`
      CREATE TABLE projection_agents (
        agent_id TEXT PRIMARY KEY,
        updated_at TEXT,
        agent_json TEXT
      );
      INSERT INTO projection_agents (agent_id, updated_at, agent_json) VALUES
        ('fresh-no-ts', NULL, '{"id":"fresh-no-ts","name":"Newbie"}'),
        ('stale-old', '${isoAt(NOW - 30 * HOUR)}', '{"id":"stale-old","name":"OldOne"}');
    `);
    writer.close();

    const provider = createOpenbotProvider({ dataDir });

    // Without run marker: DB is healthy, timestamp-less agent is off, >24h agent is off
    const withoutMarker = await provider.poll(NOW);
    expect(withoutMarker.health.ok).toBe(true);
    expect(withoutMarker.health.stale).toBe(false);
    expect(withoutMarker.bots.find((b) => b.id === "openbot:fresh-no-ts")?.state).toBe("off");
    expect(withoutMarker.bots.find((b) => b.id === "openbot:stale-old")?.state).toBe("off");

    // With fresh, non-sleeping run marker: timestamp-less agent is idle, >24h agent stays off
    await writeRunMarker(dataDir, {
      state: "running",
      heartbeatAt: isoAt(NOW - 10_000),
      sleeping: false,
    });
    const awake = await provider.poll(NOW);
    expect(awake.health.ok).toBe(true);
    expect(awake.health.stale).toBe(false);
    expect(awake.bots.find((b) => b.id === "openbot:fresh-no-ts")?.state).toBe("idle");
    expect(awake.bots.find((b) => b.id === "openbot:stale-old")?.state).toBe("off");

    // With sleeping marker: healthy heartbeat, but timestamp-less agent is off
    await writeRunMarker(dataDir, {
      state: "running",
      heartbeatAt: isoAt(NOW - 10_000),
      sleeping: true,
    });
    const sleeping = await provider.poll(NOW);
    expect(sleeping.health.ok).toBe(true);
    expect(sleeping.health.stale).toBe(false);
    expect(sleeping.bots.find((b) => b.id === "openbot:fresh-no-ts")?.state).toBe("off");

    // With stale heartbeat: health becomes stale while bots remain visible
    const staleHeartbeatMs = NOW - 5 * MIN;
    await writeRunMarker(dataDir, {
      state: "running",
      heartbeatAt: isoAt(staleHeartbeatMs),
      sleeping: false,
    });
    const stale = await provider.poll(NOW);
    expect(stale.health).toEqual({
      providerId: "openbot",
      type: "openbot",
      label: "OpenBot",
      ok: false,
      stale: true,
      botCount: 2,
      lastUpdatedAt: staleHeartbeatMs,
      error: "OpenBot heartbeat stale (300s old)",
    });
    expect(stale.bots).toHaveLength(2);

    // With stopped state: health becomes unhealthy
    await writeRunMarker(dataDir, {
      state: "stopped",
      heartbeatAt: isoAt(NOW - 5_000),
      sleeping: false,
    });
    const stopped = await provider.poll(NOW);
    expect(stopped.health.ok).toBe(false);
    expect(stopped.health.stale).toBe(true);
    expect(stopped.health.error).toMatch(/not running/i);

    // With corrupt marker JSON: graceful unhealthy health without throwing
    await writeRunMarker(dataDir, "{not valid json");
    const malformed = await provider.poll(NOW);
    expect(malformed.health.ok).toBe(false);
    expect(malformed.health.stale).toBe(true);
    expect(malformed.health.error).toMatch(/parse OpenBot run marker/i);
    expect(malformed.bots).toHaveLength(2);
  });

  it("returns graceful unhealthy ProviderHealth when openbot.db is missing or unreadable", async () => {
    const emptyDir = await makeTempDir();
    const provider = createOpenbotProvider({ dataDir: emptyDir });

    const missing = await provider.poll(NOW);
    expect(missing).toEqual({
      bots: [],
      rosterLoaded: false,
      health: {
        providerId: "openbot",
        type: "openbot",
        label: "OpenBot",
        ok: false,
        stale: true,
        botCount: 0,
        lastUpdatedAt: null,
        error: `OpenBot database not found at ${join(emptyDir, "openbot.db")}`,
      },
    });

    // Invalid non-SQLite bytes at openbot.db should also fail gracefully
    await writeFile(join(emptyDir, "openbot.db"), "this is not a sqlite db", "utf8");
    const corrupt = await provider.poll(NOW);
    expect(corrupt.bots).toEqual([]);
    expect(corrupt.rosterLoaded).toBe(false);
    expect(corrupt.health.ok).toBe(false);
    expect(corrupt.health.stale).toBe(true);
    expect(corrupt.health.error).toBeTruthy();
  });

  it("handles missing optional tables, missing columns, and malformed agent_json without crashing", async () => {
    const dataDir = await makeTempDir();
    const dbPath = join(dataDir, "openbot.db");
    const writer = openDb(dbPath);
    // Minimal DB: only projection_agents + a mailbox table missing expected columns
    writer.exec(`
      CREATE TABLE projection_agents (
        agent_id TEXT PRIMARY KEY,
        updated_at TEXT,
        agent_json TEXT
      );
      CREATE TABLE projection_mailbox_messages (
        message_id TEXT PRIMARY KEY
      );
      INSERT INTO projection_agents (agent_id, updated_at, agent_json) VALUES
        ('minimal-1', '${isoAt(NOW - MIN)}', '{"name":"MinimalBot"}'),
        ('bad-json', '${isoAt(NOW - MIN)}', '{broken'),
        ('openbot-workflow-builder', '${isoAt(NOW - MIN)}', '{"name":"Hidden"}');
    `);
    writer.close();

    const provider = createOpenbotProvider({ dataDir });
    const result = await provider.poll(NOW);

    expect(result.health).toEqual({
      providerId: "openbot",
      type: "openbot",
      label: "OpenBot",
      ok: true,
      stale: false,
      botCount: 2,
      lastUpdatedAt: NOW,
    });
    expect(
      result.bots.map((b) => ({ id: b.id, name: b.name, state: b.state })),
    ).toEqual([
      { id: "openbot:bad-json", name: "bad-json", state: "idle" },
      { id: "openbot:minimal-1", name: "MinimalBot", state: "idle" },
    ]);
  });

  it("refreshes cached snapshots when WAL updates arrive on subsequent polls", async () => {
    const dataDir = await makeTempDir();
    const dbPath = join(dataDir, "openbot.db");
    const writer = openDb(dbPath);
    writer.exec("PRAGMA journal_mode = WAL;");
    createFullOpenbotSchema(writer);
    writer.exec(`
      INSERT INTO projection_agents (agent_id, thread_id, updated_at, sort_order, agent_json)
      VALUES ('a1', 't1', '${isoAt(NOW - MIN)}', 1, '{"id":"a1","name":"Alpha"}');
      INSERT INTO projection_threads (thread_id, agent_id, active_turn_id, updated_at)
      VALUES ('t1', 'a1', NULL, '${isoAt(NOW - MIN)}');
    `);

    const provider = createOpenbotProvider({ dataDir });
    const first = await provider.poll(NOW);
    expect(first.bots[0]?.state).toBe("idle");

    await new Promise((resolve) => setTimeout(resolve, 25));
    writer.exec(`
      UPDATE projection_threads SET active_turn_id = 'turn-live', updated_at = '${isoAt(NOW + 5_000)}' WHERE thread_id = 't1';
    `);

    const second = await provider.poll(NOW + 5_000);
    expect(second.bots[0]?.state).toBe("working");
  });

  it("supports minimal schema columns and numeric avatarHue of 0", async () => {
    const dataDir = await makeTempDir();
    const dbPath = join(dataDir, "openbot.db");
    const writer = openDb(dbPath);
    writer.exec(`
      CREATE TABLE projection_agents (
        agent_id TEXT PRIMARY KEY,
        thread_id TEXT,
        model TEXT,
        updated_at TEXT,
        sort_order INTEGER,
        agent_json TEXT
      );
      CREATE TABLE projection_threads (
        agent_id TEXT NOT NULL,
        active_turn_id TEXT,
        updated_at TEXT
      );
      CREATE TABLE projection_deliveries (
        recipient_agent_id TEXT NOT NULL,
        status TEXT NOT NULL
      );
      CREATE TABLE agent_waits (
        agent_id TEXT NOT NULL,
        woken_at TEXT
      );
      CREATE TABLE projection_turns (
        thread_id TEXT NOT NULL,
        status TEXT,
        started_at TEXT,
        completed_at TEXT
      );
      INSERT INTO projection_agents (agent_id, thread_id, model, updated_at, sort_order, agent_json) VALUES
        ('red-bot', 't-red', 'gpt-5', '${isoAt(NOW - 10 * MIN)}', 1, '{"id":"red-bot","name":"Crimson","avatarHue":0}'),
        ('wait-bot', 't-wait', 'gpt-5', '${isoAt(NOW - 5 * MIN)}', 2, '{"id":"wait-bot","title":"FallbackTitle"}');
      INSERT INTO projection_threads (agent_id, active_turn_id, updated_at) VALUES
        ('red-bot', 'turn-1', '${isoAt(NOW - 2 * MIN)}'),
        ('wait-bot', NULL, '${isoAt(NOW - 4 * MIN)}');
      INSERT INTO projection_turns (thread_id, status, started_at, completed_at) VALUES
        ('t-red', 'running', '${isoAt(NOW - 2 * MIN)}', NULL);
      INSERT INTO agent_waits (agent_id, woken_at) VALUES
        ('wait-bot', NULL);
    `);
    writer.close();

    const provider = createOpenbotProvider({ dataDir });
    const result = await provider.poll(NOW);

    expect(result.health.ok).toBe(true);
    expect(result.health.stale).toBe(false);

    const red = result.bots.find((b) => b.id === "openbot:red-bot");
    expect(red).toMatchObject({
      name: "Crimson",
      state: "working",
      since: NOW - 2 * MIN,
      avatar: { color: "#d43535", shape: null, version: null, photoKey: null },
    });

    const waiter = result.bots.find((b) => b.id === "openbot:wait-bot");
    expect(waiter).toMatchObject({
      name: "FallbackTitle",
      state: "waiting",
      since: NOW - 4 * MIN,
    });
  });

  it("handles large historical turns and mailbox tables with mixed timestamp formats via bounded SQL queries", async () => {
    const dataDir = await makeTempDir();
    const dbPath = join(dataDir, "openbot.db");
    const writer = openDb(dbPath);
    writer.exec("PRAGMA journal_mode = WAL;");
    // Use dynamic affinity on timestamp columns so SQLite genuinely stores mixed
    // ISO-8601 text, Unix seconds, and Unix milliseconds in the same columns.
    writer.exec(`
      CREATE TABLE projection_agents (
        agent_id TEXT PRIMARY KEY,
        thread_id TEXT,
        updated_at,
        sort_order INTEGER,
        agent_json TEXT
      );
      CREATE TABLE projection_threads (
        thread_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        active_turn_id TEXT,
        updated_at
      );
      CREATE TABLE projection_deliveries (
        delivery_id TEXT PRIMARY KEY,
        recipient_agent_id TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at
      );
      CREATE TABLE agent_waits (
        wait_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        created_at,
        woken_at
      );
      CREATE TABLE projection_mailbox_messages (
        message_id TEXT PRIMARY KEY,
        sender_agent_id TEXT NOT NULL,
        recipient_agent_id TEXT NOT NULL,
        created_at NOT NULL,
        body TEXT
      );
      CREATE TABLE projection_turns (
        turn_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        status TEXT,
        started_at,
        completed_at,
        prompt TEXT,
        response TEXT
      );
    `);

    writer.exec(`
      INSERT INTO projection_agents (agent_id, thread_id, sort_order, agent_json) VALUES
        ('busy-bot', 't-busy', 1, '{"id":"busy-bot","name":"BusyBot"}'),
        ('quiet-bot', 't-quiet', 2, '{"id":"quiet-bot","name":"QuietBot"}'),
        ('peer-bot', 't-peer', 3, '{"id":"peer-bot","name":"PeerBot"}');
      INSERT INTO projection_threads (thread_id, agent_id, active_turn_id, updated_at) VALUES
        ('t-busy', 'busy-bot', 'turn-busy-live', '${isoAt(NOW - MIN)}'),
        ('t-quiet', 'quiet-bot', NULL, '${isoAt(NOW - 10 * HOUR)}'),
        ('t-peer', 'peer-bot', NULL, '${isoAt(NOW - 5 * HOUR)}');
    `);

    const insertTurn = writer.prepare(
      `INSERT INTO projection_turns (turn_id, thread_id, status, started_at, completed_at, prompt, response)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertMailbox = writer.prepare(
      `INSERT INTO projection_mailbox_messages (message_id, sender_agent_id, recipient_agent_id, created_at, body)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const insertDelivery = writer.prepare(
      `INSERT INTO projection_deliveries (delivery_id, recipient_agent_id, status, started_at)
       VALUES (?, ?, ?, ?)`,
    );
    const insertWait = writer.prepare(
      `INSERT INTO agent_waits (wait_id, agent_id, created_at, woken_at)
       VALUES (?, ?, ?, ?)`,
    );

    writer.exec("BEGIN;");
    // 2,000 historical completed turns on busy-bot + 2,000 historical mailbox rows + closed deliveries/waits
    for (let i = 0; i < 2000; i += 1) {
      const tsMs = NOW - (40 * HOUR) + i * 10_000;
      // Mix ISO-8601, Unix seconds, and Unix milliseconds across historical rows
      const tsValue =
        i % 3 === 0 ? isoAt(tsMs) : i % 3 === 1 ? Math.floor(tsMs / 1000) : tsMs;
      insertTurn.run(
        `turn-hist-${i}`,
        "t-busy",
        "completed",
        tsValue,
        tsValue,
        "HISTORICAL_SECRET_PROMPT",
        "HISTORICAL_SECRET_RESPONSE",
      );
      insertMailbox.run(
        `mail-hist-${i}`,
        i % 2 === 0 ? "busy-bot" : "peer-bot",
        i % 2 === 0 ? "peer-bot" : "busy-bot",
        tsValue,
        "HISTORICAL_SECRET_MAIL",
      );
    }
    for (let i = 0; i < 500; i += 1) {
      const oldIso = isoAt(NOW - 20 * HOUR - i * 1000);
      insertDelivery.run(`del-done-${i}`, "quiet-bot", "completed", oldIso);
      insertWait.run(`wait-done-${i}`, "quiet-bot", oldIso, isoAt(NOW - 19 * HOUR));
    }

    // Quiet bot has one older turn (2 hours ago, Unix seconds) that must not be drowned out by busy-bot's 2,000 rows.
    const quietTurnSec = Math.floor((NOW - 2 * HOUR) / 1000);
    insertTurn.run("turn-quiet-1", "t-quiet", "completed", quietTurnSec, quietTurnSec, null, null);
    // Busy bot has one active turn (90s ago, ISO) and one recent mailbox message (45s ago, Unix ms).
    insertTurn.run("turn-busy-live", "t-busy", "running", isoAt(NOW - 90_000), null, null, null);
    insertMailbox.run("mail-recent", "busy-bot", "peer-bot", NOW - 45_000, "RECENT_SECRET_MAIL");
    writer.exec("COMMIT;");

    const provider = createOpenbotProvider({ dataDir });
    const result = await provider.poll(NOW);

    expect(result.health.ok).toBe(true);
    expect(result.bots).toHaveLength(3);

    const busy = result.bots.find((b) => b.id === "openbot:busy-bot");
    expect(busy).toMatchObject({
      state: "collaborating",
      since: NOW - 90_000,
      lastActivityAt: NOW - 45_000,
      peers: [{ kind: "bot", id: "openbot:peer-bot", name: "PeerBot" }],
    });

    const quiet = result.bots.find((b) => b.id === "openbot:quiet-bot");
    expect(quiet).toMatchObject({
      state: "idle",
      since: quietTurnSec * 1000,
      lastActivityAt: quietTurnSec * 1000,
      peers: [],
    });

    const peer = result.bots.find((b) => b.id === "openbot:peer-bot");
    expect(peer).toMatchObject({
      state: "idle",
      since: NOW - 45_000,
      lastActivityAt: NOW - 45_000,
      peers: [{ kind: "bot", id: "openbot:busy-bot", name: "BusyBot" }],
    });

    expect(findLeakedText(result, FORBIDDEN_KEYS, "HISTORICAL_SECRET")).toEqual([]);
    expect(findLeakedText(result, FORBIDDEN_KEYS, "RECENT_SECRET")).toEqual([]);
  });
});
