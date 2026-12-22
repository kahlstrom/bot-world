import { readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findLeakedText } from "../../../test/support/feedFixtures.ts";
import {
  createSqliteProviderTestEnv,
  expectHealthyPoll,
} from "../../../test/support/providerTestSqlite.ts";
import { createOrcaProvider } from "./orcaProvider.ts";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-12-21T14:00:00.000Z");

const FORBIDDEN_KEYS = new Set([
  "prompt",
  "reply",
  "conversationName",
  "providerConversationTitle",
  "purpose",
  "text",
  "content",
  "body",
  "description",
  "title",
  "message",
  "messages",
  "systemPrompt",
]);

const { makeTempDir, openDb, cleanup } = createSqliteProviderTestEnv(
  "bot-world-orca-provider-",
);

async function writeBotManifest(
  botsDir: string,
  slug: string,
  payload: unknown,
): Promise<void> {
  const dir = join(botsDir, slug);
  await mkdir(dir, { recursive: true });
  const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
  await writeFile(join(dir, "bot.json"), raw, "utf8");
}

afterEach(cleanup);

describe("createOrcaProvider", () => {
  it("loads multiple bots from <slug>/bot.json with orca:<uuid> IDs, deterministic avatars, and skips malformed manifests", async () => {
    const botsDir = await makeTempDir();
    const appSupportDir = await makeTempDir();

    const uuidA = "11111111-1111-4111-8111-111111111111";
    const uuidB = "22222222-2222-4222-8222-222222222222";

    await writeBotManifest(botsDir, "alpha", {
      id: uuidA,
      name: "Orca Alpha",
      agent: "claude",
      avatar: "whale",
      members: ["lead", "helper"],
    });
    await writeBotManifest(botsDir, "beta", {
      id: uuidB,
      name: "Orca Beta",
    });
    // Malformed / incomplete directories should be skipped cleanly.
    await writeBotManifest(botsDir, "broken-json", "{not valid json");
    await writeBotManifest(botsDir, "missing-id", { name: "No ID Bot" });
    await writeBotManifest(botsDir, "array-json", ["not", "an", "object"]);
    await mkdir(join(botsDir, "empty-folder"), { recursive: true });

    const provider = createOrcaProvider({ botsDir, appSupportDir });
    expect(provider.id).toBe("orca");
    expect(provider.type).toBe("orca");
    expect(provider.label).toBe("Orca");

    const first = await provider.poll(NOW);
    const second = await provider.poll(NOW + 5_000);

    expect(first.health).toEqual({
      providerId: "orca",
      type: "orca",
      label: "Orca",
      ok: true,
      stale: false,
      botCount: 2,
      lastUpdatedAt: NOW,
    });
    expect(first.rosterLoaded).toBe(true);
    expect(first.generatedAt).toBe(NOW);

    expect(first.bots.map((b) => b.id)).toEqual([`orca:${uuidA}`, `orca:${uuidB}`]);

    const alpha = first.bots.find((b) => b.id === `orca:${uuidA}`);
    const beta = first.bots.find((b) => b.id === `orca:${uuidB}`);
    expect(alpha).toBeDefined();
    expect(beta).toBeDefined();

    expect(alpha).toMatchObject({
      id: `orca:${uuidA}`,
      name: "Orca Alpha",
      state: "off",
      since: null,
      lastActivityAt: null,
      peers: [],
      activity: null,
      activitySince: null,
      rosterOnly: false,
      provider: "orca",
      providerLabel: "Orca",
    });

    expect(alpha?.avatar.color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(alpha?.avatar.shape).toBeTruthy();
    expect(alpha?.avatar.version).toBeNull();
    expect(alpha?.avatar.photoKey).toBeNull();
    expect(second.bots.find((b) => b.id === `orca:${uuidA}`)?.avatar).toEqual(alpha?.avatar);
  });

  it("computes working, waiting, idle, and off states across all Orca SQLite databases", async () => {
    const botsDir = await makeTempDir();
    const appSupportDir = await makeTempDir();

    const idWork = "00000000-0000-4000-8000-000000000001";
    const idUnclosedWork = "00000000-0000-4000-8000-000000000002";
    const idSessionTurn = "00000000-0000-4000-8000-000000000003";
    const idSessionLease = "00000000-0000-4000-8000-000000000004";
    const idWorkingItem = "00000000-0000-4000-8000-000000000005";
    const idNeedsYou = "00000000-0000-4000-8000-000000000006";
    const idWaitingItem = "00000000-0000-4000-8000-000000000007";
    const idPrompt = "00000000-0000-4000-8000-000000000008";
    const idRecent = "00000000-0000-4000-8000-000000000009";
    const idIdle = "00000000-0000-4000-8000-000000000010";
    const idResting = "00000000-0000-4000-8000-000000000011";
    const idStaleOff = "00000000-0000-4000-8000-000000000012";
    const idNeverActive = "00000000-0000-4000-8000-000000000013";

    await Promise.all([
      writeBotManifest(botsDir, "bot-work", { id: idWork, name: "WorkBot" }),
      writeBotManifest(botsDir, "bot-unclosed", { id: idUnclosedWork, name: "UnclosedBot" }),
      writeBotManifest(botsDir, "bot-session", { id: idSessionTurn, name: "SessionBot" }),
      writeBotManifest(botsDir, "bot-lease", { id: idSessionLease, name: "LeaseBot" }),
      writeBotManifest(botsDir, "bot-working-item", { id: idWorkingItem, name: "WorkingItemBot" }),
      writeBotManifest(botsDir, "bot-needs-you", { id: idNeedsYou, name: "NeedsYouBot" }),
      writeBotManifest(botsDir, "bot-waiting", { id: idWaitingItem, name: "WaitingBot" }),
      writeBotManifest(botsDir, "bot-prompt", { id: idPrompt, name: "PromptBot" }),
      writeBotManifest(botsDir, "bot-recent", { id: idRecent, name: "RecentBot" }),
      writeBotManifest(botsDir, "bot-idle", { id: idIdle, name: "IdleBot" }),
      writeBotManifest(botsDir, "bot-resting", { id: idResting, name: "RestingBot" }),
      writeBotManifest(botsDir, "bot-stale", { id: idStaleOff, name: "StaleBot" }),
      writeBotManifest(botsDir, "bot-never", { id: idNeverActive, name: "NeverBot" }),
    ]);

    // 1. bot-work.sqlite
    const workDb = openDb(join(appSupportDir, "bot-work.sqlite"));
    workDb.exec(`
      CREATE TABLE bot_work (
        bot_id TEXT NOT NULL,
        source TEXT,
        current INTEGER NOT NULL,
        created_at INTEGER,
        closed_at INTEGER
      );
    `);
    const insertWork = workDb.prepare(
      "INSERT INTO bot_work (bot_id, source, current, created_at, closed_at) VALUES (?, ?, ?, ?, ?)",
    );
    // Active via current = 1 (beats needs_you if present)
    insertWork.run(idWork, "chat", 1, NOW - 10 * MIN, NOW - 10 * MIN);
    // Active via closed_at IS NULL even with current = 0
    insertWork.run(idUnclosedWork, "task", 0, NOW - 12 * MIN, null);
    // Closed work 3 hours ago -> idle
    insertWork.run(idIdle, "chat", 0, NOW - 4 * HOUR, NOW - 3 * HOUR);
    // Closed work 30 hours ago -> off
    insertWork.run(idStaleOff, "chat", 0, NOW - 31 * HOUR, NOW - 30 * HOUR);
    workDb.close();

    // 2. bot-items.sqlite
    const itemsDb = openDb(join(appSupportDir, "bot-items.sqlite"));
    itemsDb.exec(`
      CREATE TABLE items (
        owner_bot_id TEXT NOT NULL,
        status TEXT NOT NULL,
        last_activity_at TEXT
      );
    `);
    const insertItem = itemsDb.prepare(
      "INSERT INTO items (owner_bot_id, status, last_activity_at) VALUES (?, ?, ?)",
    );
    insertItem.run(idWorkingItem, "working", new Date(NOW - 8 * MIN).toISOString());
    // Recent needs_you item (1 min ago) MUST still be waiting, not overridden by 5-min recency fallback.
    insertItem.run(idNeedsYou, "needs_you", new Date(NOW - MIN).toISOString());
    insertItem.run(idWaitingItem, "waiting", new Date(NOW - 15 * MIN).toISOString());
    // Explicit active work on idWork beats a needs_you item.
    insertItem.run(idWork, "needs_you", new Date(NOW - 2 * MIN).toISOString());
    // Done item 2 minutes ago -> recent activity within workingWindowMs => working (then idle after 5 min).
    insertItem.run(idRecent, "done", new Date(NOW - 2 * MIN).toISOString());
    itemsDb.close();

    // 3. agent-session-domain.db
    const sessionDb = openDb(join(appSupportDir, "agent-session-domain.db"));
    sessionDb.exec(`
      CREATE TABLE agent_session_records (
        session_id TEXT PRIMARY KEY,
        record_json TEXT NOT NULL
      );
      CREATE TABLE journal_chat_state (
        session_id TEXT,
        last_activity_at INTEGER
      );
      CREATE TABLE journal_provider_activity (
        bot_id TEXT,
        last_activity_at INTEGER
      );
    `);
    const insertSession = sessionDb.prepare(
      "INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)",
    );
    insertSession.run(
      "sess-turn",
      JSON.stringify({
        launchDirectory: "/Users/example/.orca/bots/bot-session/workspace",
        updatedAt: NOW - 8 * MIN,
        lastTurn: {
          state: "streaming",
          outcome: null,
          at: NOW - 8 * MIN,
        },
        lease: { claimStatus: "released" },
      }),
    );
    insertSession.run(
      "sess-lease",
      JSON.stringify({
        launchDirectory: "/Users/example/.orca/bots/bot-lease/",
        updatedAt: NOW - 20 * MIN,
        lastTurn: {
          state: "settled",
          outcome: "completed",
          at: NOW - 20 * MIN,
        },
        lease: { claimStatus: "claimed" },
      }),
    );
    // Malformed rows must be skipped without breaking valid rows.
    insertSession.run("sess-broken", "{broken-json");
    insertSession.run("sess-no-dir", JSON.stringify({ updatedAt: NOW }));
    sessionDb
      .prepare("INSERT INTO journal_chat_state (session_id, last_activity_at) VALUES (?, ?)")
      .run("sess-turn", NOW - 7 * MIN);
    sessionDb
      .prepare("INSERT INTO journal_provider_activity (bot_id, last_activity_at) VALUES (?, ?)")
      .run(idIdle, NOW - 2 * HOUR);
    sessionDb.close();

    // 4. orchestration.db
    const orchDb = openDb(join(appSupportDir, "orchestration.db"));
    orchDb.exec(`
      CREATE TABLE worker_presence (
        bot_id TEXT PRIMARY KEY,
        presence TEXT NOT NULL,
        updated_at INTEGER
      );
    `);
    const insertPresence = orchDb.prepare(
      "INSERT INTO worker_presence (bot_id, presence, updated_at) VALUES (?, ?, ?)",
    );
    insertPresence.run(idPrompt, "prompt", NOW - 30_000);
    insertPresence.run(idResting, "resting", null);
    insertPresence.run(idStaleOff, "gone", NOW - 30 * HOUR);
    orchDb.close();

    const provider = createOrcaProvider({ botsDir, appSupportDir });
    const result = await provider.poll(NOW);

    expectHealthyPoll(result, 13);

    const stateByNativeId = new Map(
      result.bots.map((bot) => [bot.id.replace(/^orca:/, ""), bot]),
    );

    expect(stateByNativeId.get(idWork)?.state).toBe("working");
    expect(stateByNativeId.get(idWork)?.since).toBe(NOW - 10 * MIN);
    expect(stateByNativeId.get(idUnclosedWork)?.state).toBe("working");
    expect(stateByNativeId.get(idSessionTurn)?.state).toBe("working");
    expect(stateByNativeId.get(idSessionLease)?.state).toBe("working");
    expect(stateByNativeId.get(idWorkingItem)?.state).toBe("working");
    expect(stateByNativeId.get(idRecent)?.state).toBe("working");

    expect(stateByNativeId.get(idNeedsYou)?.state).toBe("waiting");
    expect(stateByNativeId.get(idNeedsYou)?.since).toBe(NOW - MIN);
    expect(stateByNativeId.get(idWaitingItem)?.state).toBe("waiting");
    expect(stateByNativeId.get(idPrompt)?.state).toBe("waiting");

    expect(stateByNativeId.get(idIdle)?.state).toBe("idle");
    expect(stateByNativeId.get(idIdle)?.lastActivityAt).toBe(NOW - 2 * HOUR);
    expect(stateByNativeId.get(idResting)?.state).toBe("idle");

    expect(stateByNativeId.get(idStaleOff)?.state).toBe("off");
    expect(stateByNativeId.get(idNeverActive)?.state).toBe("off");

    // Advance `now` by 6 minutes: `idRecent` transitions from working (within 5m) -> idle.
    const later = await provider.poll(NOW + 6 * MIN);
    const laterRecent = later.bots.find((b) => b.id === `orca:${idRecent}`);
    expect(laterRecent?.state).toBe("idle");

    // Advance `now` past 24 hours: `idRecent` transitions to off.
    const nextDay = await provider.poll(NOW + 25 * HOUR);
    const staleRecent = nextDay.bots.find((b) => b.id === `orca:${idRecent}`);
    expect(staleRecent?.state).toBe("off");
  });

  it("reads active WAL orchestration.db without modifying files and builds active peer links", async () => {
    const botsDir = await makeTempDir();
    const appSupportDir = await makeTempDir();

    const idA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const idB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const idC = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

    await writeBotManifest(botsDir, "bot-a", { id: idA, name: "Alpha" });
    await writeBotManifest(botsDir, "bot-b", { id: idB, name: "Beta" });
    await writeBotManifest(botsDir, "bot-c", { id: idC, name: "Gamma" });

    const orchPath = join(appSupportDir, "orchestration.db");
    const writer = openDb(orchPath);
    writer.exec("PRAGMA journal_mode = WAL;");
    writer.exec(`
      CREATE TABLE worker_presence (
        bot_id TEXT PRIMARY KEY,
        presence TEXT NOT NULL,
        updated_at INTEGER
      );
      CREATE TABLE bot_requests (
        id TEXT PRIMARY KEY,
        from_bot_id TEXT NOT NULL,
        to_bot_id TEXT NOT NULL,
        status TEXT NOT NULL,
        purpose TEXT,
        updated_at INTEGER
      );
    `);
    writer
      .prepare("INSERT INTO worker_presence (bot_id, presence, updated_at) VALUES (?, ?, ?)")
      .run(idA, "resting", NOW - 10 * MIN);
    writer.exec("PRAGMA wal_checkpoint(TRUNCATE);");

    // Write uncommitted live frames into the active -wal while writer stays open.
    writer
      .prepare(
        "INSERT OR REPLACE INTO worker_presence (bot_id, presence, updated_at) VALUES (?, ?, ?)",
      )
      .run(idA, "working", NOW - 10_000);
    writer
      .prepare(
        "INSERT OR REPLACE INTO worker_presence (bot_id, presence, updated_at) VALUES (?, ?, ?)",
      )
      .run(idB, "resting", NOW - 15 * MIN);
    writer
      .prepare(
        "INSERT INTO bot_requests (id, from_bot_id, to_bot_id, status, purpose, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("req-1", idA, idB, "open", "SECRET_REQUEST_PURPOSE_SHOULD_NEVER_LEAK", NOW - 10_000);
    // Closed request must NOT link idA and idC.
    writer
      .prepare(
        "INSERT INTO bot_requests (id, from_bot_id, to_bot_id, status, purpose, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("req-2", idA, idC, "done", "SECRET_REQUEST_PURPOSE_SHOULD_NEVER_LEAK", NOW - 10_000);

    const walPath = `${orchPath}-wal`;
    const beforeDbStat = statSync(orchPath, { bigint: true });
    const beforeWalStat = statSync(walPath, { bigint: true });
    const beforeDbBytes = readFileSync(orchPath);
    const beforeWalBytes = readFileSync(walPath);

    await new Promise((resolve) => setTimeout(resolve, 25));

    const provider = createOrcaProvider({
      id: "orca-local",
      label: "Local Orca",
      botsDir,
      dataDir: appSupportDir,
    });
    const result = await provider.poll(NOW);

    // Verify source SQLite and -wal files were never modified.
    const afterDbStat = statSync(orchPath, { bigint: true });
    const afterWalStat = statSync(walPath, { bigint: true });
    expect(afterDbStat.mtimeNs).toBe(beforeDbStat.mtimeNs);
    expect(afterDbStat.size).toBe(beforeDbStat.size);
    expect(readFileSync(orchPath).equals(beforeDbBytes)).toBe(true);
    expect(afterWalStat.mtimeNs).toBe(beforeWalStat.mtimeNs);
    expect(afterWalStat.size).toBe(beforeWalStat.size);
    expect(readFileSync(walPath).equals(beforeWalBytes)).toBe(true);

    const alpha = result.bots.find((b) => b.id === `orca-local:${idA}`);
    const beta = result.bots.find((b) => b.id === `orca-local:${idB}`);
    const gamma = result.bots.find((b) => b.id === `orca-local:${idC}`);

    expect(alpha?.state).toBe("working");
    expect(alpha?.provider).toBe("orca-local");
    expect(alpha?.providerLabel).toBe("Local Orca");
    expect(alpha?.peers).toEqual([
      { kind: "bot", id: `orca-local:${idB}`, name: "Beta" },
    ]);
    expect(beta?.state).toBe("idle");
    expect(beta?.peers).toEqual([
      { kind: "bot", id: `orca-local:${idA}`, name: "Alpha" },
    ]);
    expect(gamma?.state).toBe("off");
    expect(gamma?.peers).toEqual([]);

    // Mutate -wal again and verify snapshot cache invalidates and picks up the new state.
    await new Promise((resolve) => setTimeout(resolve, 25));
    writer
      .prepare("UPDATE worker_presence SET presence = ?, updated_at = ? WHERE bot_id = ?")
      .run("prompt", NOW + 1_000, idA);
    const updated = await provider.poll(NOW + 2_000);
    expect(updated.bots.find((b) => b.id === `orca-local:${idA}`)?.state).toBe("waiting");
  });

  it("never exposes lastTurn.prompt, lastTurn.reply, conversationName, providerConversationTitle, or bot_requests.purpose", async () => {
    const botsDir = await makeTempDir();
    const appSupportDir = await makeTempDir();
    const secretSentinel = "ORCA_TOP_SECRET_PRIVACY_SENTINEL_9942";

    const idA = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const idB = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

    await writeBotManifest(botsDir, "secret-alpha", {
      id: idA,
      name: "Clean Alpha",
      agent: secretSentinel,
      avatar: secretSentinel,
      members: [secretSentinel],
      systemPrompt: secretSentinel,
    });
    await writeBotManifest(botsDir, "secret-beta", {
      id: idB,
      name: "Clean Beta",
    });

    const sessionDb = openDb(join(appSupportDir, "agent-session-domain.db"));
    sessionDb.exec(`
      CREATE TABLE agent_session_records (
        session_id TEXT PRIMARY KEY,
        record_json TEXT NOT NULL
      );
    `);
    sessionDb
      .prepare("INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)")
      .run(
        "sess-secret",
        JSON.stringify({
          launchDirectory: "/Users/ken/.orca/bots/secret-alpha/",
          conversationName: secretSentinel,
          providerConversationTitle: secretSentinel,
          updatedAt: NOW - MIN,
          lastTurn: {
            state: "running",
            outcome: null,
            at: NOW - MIN,
            prompt: secretSentinel,
            reply: secretSentinel,
          },
          lease: { claimStatus: "active" },
        }),
      );
    sessionDb.close();

    const itemsDb = openDb(join(appSupportDir, "bot-items.sqlite"));
    itemsDb.exec(`
      CREATE TABLE items (
        owner_bot_id TEXT NOT NULL,
        status TEXT NOT NULL,
        last_activity_at INTEGER,
        title TEXT,
        description TEXT
      );
    `);
    itemsDb
      .prepare(
        "INSERT INTO items (owner_bot_id, status, last_activity_at, title, description) VALUES (?, ?, ?, ?, ?)",
      )
      .run(idB, "needs_you", NOW - 2 * MIN, secretSentinel, secretSentinel);
    itemsDb.close();

    const orchDb = openDb(join(appSupportDir, "orchestration.db"));
    orchDb.exec(`
      CREATE TABLE bot_requests (
        from_bot_id TEXT NOT NULL,
        to_bot_id TEXT NOT NULL,
        status TEXT NOT NULL,
        purpose TEXT NOT NULL
      );
    `);
    orchDb
      .prepare(
        "INSERT INTO bot_requests (from_bot_id, to_bot_id, status, purpose) VALUES (?, ?, ?, ?)",
      )
      .run(idA, idB, "active", secretSentinel);
    orchDb.close();

    const provider = createOrcaProvider({ botsDir, appSupportDir });
    const result = await provider.poll(NOW);

    expect(result.health.ok).toBe(true);
    expect(result.bots).toHaveLength(2);
    expect(result.bots.find((b) => b.id === `orca:${idA}`)?.state).toBe("working");
    expect(result.bots.find((b) => b.id === `orca:${idB}`)?.state).toBe("waiting");
    expect(findLeakedText(result, FORBIDDEN_KEYS, secretSentinel)).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(secretSentinel);
  });

  it("degrades gracefully when Orca directories are missing or optional SQLite DBs are absent/corrupt", async () => {
    const tempRoot = await makeTempDir();
    const missingBotsDir = join(tempRoot, "no-such-bots");
    const missingAppDir = join(tempRoot, "no-such-app-support");

    const missingProvider = createOrcaProvider({
      botsDir: missingBotsDir,
      appSupportDir: missingAppDir,
    });
    const missingResult = await missingProvider.poll(NOW);

    expect(missingResult.bots).toEqual([]);
    expect(missingResult.rosterLoaded).toBe(false);
    expect(missingResult.health).toEqual({
      providerId: "orca",
      type: "orca",
      label: "Orca",
      ok: false,
      stale: true,
      botCount: 0,
      lastUpdatedAt: null,
      error: "Orca data directories not found",
    });

    // Partial data: botsDir exists with valid bot, appSupportDir has one corrupt DB and others missing.
    const botsDir = await makeTempDir();
    const partialAppDir = await makeTempDir();
    const uuid = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    await writeBotManifest(botsDir, "solo", { id: uuid, name: "Solo Bot" });
    await writeFile(join(partialAppDir, "bot-work.sqlite"), "not a valid sqlite file", "utf8");

    const partialProvider = createOrcaProvider({
      botsDir,
      appSupportDir: partialAppDir,
    });
    const partialResult = await partialProvider.poll(NOW);

    expectHealthyPoll(partialResult, 1);
    expect(partialResult.bots).toHaveLength(1);
    expect(partialResult.bots[0]).toMatchObject({
      id: `orca:${uuid}`,
      name: "Solo Bot",
      state: "off",
    });

    // Partial data when appSupportDir does not exist at all while botsDir exists.
    const botsOnlyProvider = createOrcaProvider({
      botsDir,
      appSupportDir: missingAppDir,
    });
    const botsOnlyResult = await botsOnlyProvider.poll(NOW);
    expect(botsOnlyResult.health.ok).toBe(true);
    expect(botsOnlyResult.health.stale).toBe(false);
    expect(botsOnlyResult.bots).toHaveLength(1);
    expect(botsOnlyResult.bots[0]?.id).toBe(`orca:${uuid}`);
  });

  it("handles large historical SQLite tables with mixed timestamps without JSON.parse on session records", async () => {
    const botsDir = await makeTempDir();
    const appSupportDir = await makeTempDir();

    const idBusy = "10000000-0000-4000-8000-000000000001";
    const idWaiting = "10000000-0000-4000-8000-000000000002";
    const idQuiet = "10000000-0000-4000-8000-000000000003";

    await Promise.all([
      writeBotManifest(botsDir, "busy", { id: idBusy, name: "BusyOrca" }),
      writeBotManifest(botsDir, "waiting", { id: idWaiting, name: "WaitingOrca" }),
      writeBotManifest(botsDir, "quiet", { id: idQuiet, name: "QuietOrca" }),
    ]);

    // 1. agent-session-domain.db with 1,500 historical settled sessions + journal link + 1 active turn
    const sessionDb = openDb(join(appSupportDir, "agent-session-domain.db"));
    sessionDb.exec("PRAGMA journal_mode = WAL;");
    sessionDb.exec(`
      CREATE TABLE agent_session_records (
        session_id TEXT PRIMARY KEY,
        record_json TEXT NOT NULL
      );
      CREATE TABLE journal_chat_state (
        session_id TEXT,
        last_activity_at
      );
    `);
    const insertSession = sessionDb.prepare(
      "INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)",
    );
    sessionDb.exec("BEGIN;");
    for (let i = 0; i < 1500; i += 1) {
      const tsMs = NOW - 48 * HOUR + i * 10_000;
      const tsVal =
        i % 3 === 0 ? new Date(tsMs).toISOString() : i % 3 === 1 ? Math.floor(tsMs / 1000) : tsMs;
      insertSession.run(
        `sess-hist-${i}`,
        JSON.stringify({
          launchDirectory: "/Users/example/.orca/bots/busy/workspace",
          updatedAt: tsVal,
          conversationName: "ORCA_HISTORICAL_SECRET",
          lastTurn: {
            state: "settled",
            at: tsVal,
            prompt: "ORCA_HISTORICAL_SECRET",
            reply: "ORCA_HISTORICAL_SECRET",
          },
          lease: { claimStatus: "released" },
        }),
      );
    }
    // Malformed row mixed in with historical rows
    insertSession.run("sess-malformed", "{not-json");
    // Quiet bot's older settled session + journal activity 2 hours ago (Unix seconds)
    const quietJournalSec = Math.floor((NOW - 2 * HOUR) / 1000);
    insertSession.run(
      "sess-quiet-old",
      JSON.stringify({
        launchDirectory: "/Users/example/.orca/bots/quiet/",
        updatedAt: NOW - 10 * HOUR,
        lastTurn: { state: "settled", at: NOW - 10 * HOUR },
        lease: { claimStatus: "released" },
      }),
    );
    sessionDb
      .prepare("INSERT INTO journal_chat_state (session_id, last_activity_at) VALUES (?, ?)")
      .run("sess-quiet-old", quietJournalSec);
    // Busy bot's active session (2 min ago, ISO string)
    insertSession.run(
      "sess-busy-active",
      JSON.stringify({
        launchDirectory: "/Users/example/.orca/bots/busy/workspace",
        updatedAt: new Date(NOW - 2 * MIN).toISOString(),
        lastTurn: {
          state: "streaming",
          at: new Date(NOW - 2 * MIN).toISOString(),
          prompt: "ORCA_ACTIVE_SECRET",
        },
        lease: { claimStatus: "released" },
      }),
    );
    sessionDb.exec("COMMIT;");

    // 2. bot-work.sqlite with 1,500 historical closed rows
    const workDb = openDb(join(appSupportDir, "bot-work.sqlite"));
    workDb.exec(`
      CREATE TABLE bot_work (
        bot_id TEXT NOT NULL,
        current INTEGER NOT NULL,
        created_at,
        closed_at
      );
    `);
    const insertWork = workDb.prepare(
      "INSERT INTO bot_work (bot_id, current, created_at, closed_at) VALUES (?, ?, ?, ?)",
    );
    workDb.exec("BEGIN;");
    for (let i = 0; i < 1500; i += 1) {
      const tsMs = NOW - 30 * HOUR + i * 10_000;
      insertWork.run(idBusy, 0, Math.floor((tsMs - 5_000) / 1000), tsMs);
    }
    workDb.exec("COMMIT;");
    workDb.close();

    // 3. bot-items.sqlite with 1,500 historical done items + 1 needs_you item
    const itemsDb = openDb(join(appSupportDir, "bot-items.sqlite"));
    itemsDb.exec(`
      CREATE TABLE items (
        owner_bot_id TEXT NOT NULL,
        status TEXT NOT NULL,
        last_activity_at
      );
    `);
    const insertItem = itemsDb.prepare(
      "INSERT INTO items (owner_bot_id, status, last_activity_at) VALUES (?, ?, ?)",
    );
    itemsDb.exec("BEGIN;");
    for (let i = 0; i < 1500; i += 1) {
      const tsMs = NOW - 20 * HOUR + i * 5_000;
      insertItem.run(idWaiting, "done", i % 2 === 0 ? new Date(tsMs).toISOString() : tsMs);
    }
    insertItem.run(idWaiting, "needs_you", NOW - 3 * MIN);
    itemsDb.exec("COMMIT;");
    itemsDb.close();

    // 4. orchestration.db with 1,500 closed bot_requests + 1 open request
    const orchDb = openDb(join(appSupportDir, "orchestration.db"));
    orchDb.exec(`
      CREATE TABLE bot_requests (
        id TEXT PRIMARY KEY,
        from_bot_id TEXT NOT NULL,
        to_bot_id TEXT NOT NULL,
        status TEXT NOT NULL,
        purpose TEXT,
        updated_at
      );
    `);
    const insertReq = orchDb.prepare(
      "INSERT INTO bot_requests (id, from_bot_id, to_bot_id, status, purpose, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    orchDb.exec("BEGIN;");
    for (let i = 0; i < 1500; i += 1) {
      insertReq.run(`req-closed-${i}`, idBusy, idQuiet, "done", "ORCA_HISTORICAL_SECRET", NOW - HOUR - i * 1000);
    }
    insertReq.run("req-open-1", idBusy, idWaiting, "open", "ORCA_ACTIVE_SECRET", NOW - MIN);
    orchDb.exec("COMMIT;");
    orchDb.close();

    const jsonParseSpy = vi.spyOn(JSON, "parse");
    try {
      const provider = createOrcaProvider({ botsDir, appSupportDir });
      const result = await provider.poll(NOW);

      expectHealthyPoll(result, 3);
      // JSON.parse should only run for the 3 bot.json manifests — never on the 1,500+ session rows.
      expect(jsonParseSpy).toHaveBeenCalledTimes(3);

      const busy = result.bots.find((b) => b.id === `orca:${idBusy}`);
      const waiting = result.bots.find((b) => b.id === `orca:${idWaiting}`);
      const quiet = result.bots.find((b) => b.id === `orca:${idQuiet}`);

      expect(busy).toMatchObject({
        state: "working",
        since: NOW - 2 * MIN,
        peers: [{ kind: "bot", id: `orca:${idWaiting}`, name: "WaitingOrca" }],
      });
      expect(waiting).toMatchObject({
        state: "waiting",
        since: NOW - 3 * MIN,
        peers: [{ kind: "bot", id: `orca:${idBusy}`, name: "BusyOrca" }],
      });
      expect(quiet).toMatchObject({
        state: "idle",
        lastActivityAt: quietJournalSec * 1000,
        peers: [],
      });

      expect(findLeakedText(result, FORBIDDEN_KEYS, "ORCA_HISTORICAL_SECRET")).toEqual([]);
      expect(findLeakedText(result, FORBIDDEN_KEYS, "ORCA_ACTIVE_SECRET")).toEqual([]);
    } finally {
      jsonParseSpy.mockRestore();
    }
  });
});
