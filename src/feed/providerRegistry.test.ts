import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDirTracker, writeSlice } from "../../test/support/feedFixtures.ts";
import { createSqliteProviderTestEnv } from "../../test/support/providerTestSqlite.ts";
import type { FeedProviderConfig } from "./provider.ts";
import { createProvidersFromConfig } from "./providerRegistry.ts";
import { isHttpPushProvider } from "./providers/httpPushProvider.ts";

const NOW = Date.parse("2026-12-21T16:00:00.000Z");

const { makeTempDir, cleanup: cleanupTempDirs } = createTempDirTracker("bot-world-registry-");
const {
  makeTempDir: makeSqliteTempDir,
  openDb,
  cleanup: cleanupSqlite,
} = createSqliteProviderTestEnv("bot-world-registry-sqlite-");

afterEach(async () => {
  await cleanupSqlite();
  await cleanupTempDirs();
});

describe("createProvidersFromConfig", () => {
  it("resolves all 5 provider types (grok, orca, openbot, hermes, http-push) and skips disabled entries", async () => {
    const grokRoot = await makeTempDir();
    const grokCacheDir = join(grokRoot, "sand-client-persistence");
    const grokSessionsDir = join(grokRoot, "dune-reliability", "sessions");
    await mkdir(grokCacheDir, { recursive: true });
    await mkdir(grokSessionsDir, { recursive: true });
    await writeFile(
      join(grokSessionsDir, "sess.running.json"),
      JSON.stringify({ heartbeatAtMs: NOW - 1_000 }),
      "utf8",
    );
    await writeSlice(grokCacheDir, "sand.client.slice.account.acct-r.roster.last-roster", {
      schemaVersion: 4,
      value: { rows: [{ id: "grok-1", name: "GrokOne", lastActivityAt: NOW - 5_000 }] },
    });

    const orcaDir = await makeTempDir();
    await mkdir(join(orcaDir, "bots", "orca-bot"), { recursive: true });
    await writeFile(
      join(orcaDir, "bots", "orca-bot", "bot.json"),
      JSON.stringify({ id: "orca-uuid-1", name: "OrcaOne" }),
      "utf8",
    );
    const openbotDir = await makeSqliteTempDir();
    const openbotDb = openDb(join(openbotDir, "openbot.db"));
    openbotDb.exec(`
      CREATE TABLE projection_agents (
        agent_id TEXT PRIMARY KEY,
        thread_id TEXT,
        updated_at TEXT,
        sort_order INTEGER,
        agent_json TEXT
      );
      INSERT INTO projection_agents (agent_id, thread_id, updated_at, sort_order, agent_json)
      VALUES ('agent-1', NULL, '${new Date(NOW - 5_000).toISOString()}', 0, '{"id":"agent-1","name":"OpenBotOne"}');
    `);

    const hermesDir = await makeTempDir();
    await writeFile(
      join(hermesDir, "gateway_state.json"),
      JSON.stringify({ gateway_state: "running", active_agents: [] }),
      "utf8",
    );

    const configs: readonly FeedProviderConfig[] = [
      { type: "grok", id: "grok", label: "Grok Bot", enabled: true, dataDir: grokRoot },
      { type: "orca", id: "orca", label: "Orca", enabled: true, dataDir: orcaDir },
      { type: "openbot", id: "openbot", label: "OpenBot", enabled: true, dataDir: openbotDir },
      { type: "hermes", id: "hermes", label: "Hermes", enabled: true, dataDir: hermesDir },
      {
        type: "http-push",
        id: "external-push",
        label: "External Push",
        enabled: true,
        tokenEnv: "BOT_WORLD_REGISTRY_TOKEN",
        ttlMs: 90_000,
      },
      {
        type: "hermes",
        id: "hermes-disabled",
        label: "Disabled Hermes",
        enabled: false,
        dataDir: join(hermesDir, "missing"),
      },
    ];

    const jobsDir = await makeTempDir();
    const providers = createProvidersFromConfig(configs, { jobsDir });
    expect(providers.map((p) => ({ id: p.id, type: p.type, label: p.label }))).toEqual([
      { id: "grok", type: "grok", label: "Grok Bot" },
      { id: "orca", type: "orca", label: "Orca" },
      { id: "openbot", type: "openbot", label: "OpenBot" },
      { id: "hermes", type: "hermes", label: "Hermes" },
      { id: "external-push", type: "http-push", label: "External Push" },
    ]);

    const pushProvider = providers[4];
    expect(pushProvider).toBeDefined();
    expect(pushProvider !== undefined && isHttpPushProvider(pushProvider)).toBe(true);
    if (pushProvider !== undefined && isHttpPushProvider(pushProvider)) {
      expect(pushProvider.tokenEnv).toBe("BOT_WORLD_REGISTRY_TOKEN");
      pushProvider.ingest(
        {
          provider: "external-push",
          bots: [{ id: "ext-1", name: "ExternalOne", state: "working" }],
        },
        NOW,
      );
      // Verify configured ttlMs (90_000) is honored.
      expect(pushProvider.poll(NOW + 90_000).bots[0]?.state).toBe("working");
      expect(pushProvider.poll(NOW + 90_001).bots[0]?.state).toBe("idle");
    }

    const [grokRes, orcaRes, openbotRes, hermesRes, pushRes] = await Promise.all(
      providers.map((provider) => provider.poll(NOW)),
    );

    expect(grokRes?.health).toMatchObject({ providerId: "grok", type: "grok", ok: true, botCount: 1 });
    expect(grokRes?.bots[0]?.id).toBe("grok-1");

    expect(orcaRes?.health).toMatchObject({
      providerId: "orca",
      type: "orca",
      ok: true,
      botCount: 1,
    });
    expect(orcaRes?.bots[0]?.id).toBe("orca:orca-uuid-1");

    expect(openbotRes?.health).toMatchObject({
      providerId: "openbot",
      type: "openbot",
      ok: true,
      botCount: 1,
    });
    expect(openbotRes?.bots[0]?.id).toBe("openbot:agent-1");

    expect(hermesRes?.health).toMatchObject({
      providerId: "hermes",
      type: "hermes",
      ok: true,
      botCount: 1,
    });
    expect(hermesRes?.bots[0]?.id).toBe("hermes:default");

    expect(pushRes?.health).toMatchObject({
      providerId: "external-push",
      type: "http-push",
      ok: true,
      botCount: 1,
    });
    expect(pushRes?.bots[0]?.id).toBe("external-push:ext-1");
  });
});
