import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker, writeSlice } from "../../test/support/feedFixtures.ts";
import { BLANK_ORGANIC_TOWN_SPEC } from "../world/townSpec.ts";
import * as avatarStoreModule from "./avatarStore.ts";
import * as buildLogStoreModule from "./buildLogStore.ts";
import * as ownershipStoreModule from "./organicOwnershipStore.ts";
import * as personaStoreModule from "./personaStore.ts";
import { startServer, type RunningServer } from "./server.ts";
import * as socialStoreModule from "./socialStore.ts";
import * as townStoreModule from "./townStore.ts";

vi.mock("./townStore.ts", { spy: true });
vi.mock("./avatarStore.ts", { spy: true });
vi.mock("./personaStore.ts", { spy: true });
vi.mock("./buildLogStore.ts", { spy: true });
vi.mock("./organicOwnershipStore.ts", { spy: true });
vi.mock("./socialStore.ts", { spy: true });

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-organic-isolation-");
const activeServers: RunningServer[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) {
      await server.stop();
    }
  }
  await cleanup();
});

async function setupFeedFixture(): Promise<{
  readonly cacheDir: string;
  readonly sessionsDir: string;
  readonly jobsDir: string;
  readonly configFile: string;
  readonly localConfigFile: string;
  readonly settingsFile: string;
}> {
  const dir = await makeTempDir();
  const cacheDir = join(dir, "cache");
  const sessionsDir = join(dir, "sessions");
  const jobsDir = join(dir, "jobs");
  const configFile = join(dir, "bot-world.config.json");
  const localConfigFile = join(dir, "bot-world.local.json");
  const settingsFile = join(dir, "bot-world.settings.json");
  const now = Date.now();
  await mkdir(cacheDir, { recursive: true });
  await mkdir(sessionsDir, { recursive: true });
  await writeSlice(cacheDir, "sand.client.slice.account.acct-iso.roster.last-roster", {
    schemaVersion: 4,
    value: {
      rows: [{ id: "bot-iso", name: "IsoBot", lastActivityAt: now - 5_000 }],
    },
  });
  await writeFile(
    join(sessionsDir, "sess.running.json"),
    JSON.stringify({ heartbeatAtMs: now }),
    "utf8",
  );
  return { cacheDir, sessionsDir, jobsDir, configFile, localConfigFile, settingsFile };
}

interface StoreFactoryCalls {
  townFile: string | undefined;
  townHasDefaultSpec: boolean;
  avatarsFile: string | undefined;
  personasFile: string | undefined;
  buildLogFile: string | undefined;
  ownershipFile: string | undefined;
  socialFile: string | undefined;
}

async function redirectStoreFactoriesToTempDir(tempDataDir: string): Promise<{
  readonly calls: StoreFactoryCalls;
}> {
  const calls: StoreFactoryCalls = {
    townFile: undefined,
    townHasDefaultSpec: false,
    avatarsFile: undefined,
    personasFile: undefined,
    buildLogFile: undefined,
    ownershipFile: undefined,
    socialFile: undefined,
  };

  const [actualTown, actualAvatar, actualPersona, actualBuildLog, actualOwnership, actualSocial] =
    await Promise.all([
      vi.importActual<typeof townStoreModule>("./townStore.ts"),
      vi.importActual<typeof avatarStoreModule>("./avatarStore.ts"),
      vi.importActual<typeof personaStoreModule>("./personaStore.ts"),
      vi.importActual<typeof buildLogStoreModule>("./buildLogStore.ts"),
      vi.importActual<typeof ownershipStoreModule>("./organicOwnershipStore.ts"),
      vi.importActual<typeof socialStoreModule>("./socialStore.ts"),
    ]);

  vi.spyOn(townStoreModule, "createTownStore").mockImplementation((filePath, options) => {
    calls.townFile = filePath;
    calls.townHasDefaultSpec = options?.defaultSpec === BLANK_ORGANIC_TOWN_SPEC;
    return actualTown.createTownStore(join(tempDataDir, "town-redirect.json"), options);
  });
  vi.spyOn(avatarStoreModule, "createAvatarStore").mockImplementation((filePath, overrides) => {
    calls.avatarsFile = filePath;
    return actualAvatar.createAvatarStore(join(tempDataDir, "avatars-redirect.json"), overrides);
  });
  vi.spyOn(personaStoreModule, "createPersonaStore").mockImplementation((filePath) => {
    calls.personasFile = filePath;
    return actualPersona.createPersonaStore(join(tempDataDir, "personas-redirect.json"));
  });
  vi.spyOn(buildLogStoreModule, "createBuildLogStore").mockImplementation((filePath) => {
    calls.buildLogFile = filePath;
    return actualBuildLog.createBuildLogStore(join(tempDataDir, "build-log-redirect.json"));
  });
  vi.spyOn(ownershipStoreModule, "createOwnershipStore").mockImplementation((filePath) => {
    calls.ownershipFile = filePath;
    return actualOwnership.createOwnershipStore(join(tempDataDir, "ownership-redirect.json"));
  });
  vi.spyOn(socialStoreModule, "createSocialStore").mockImplementation((filePath, options) => {
    calls.socialFile = filePath;
    return actualSocial.createSocialStore(join(tempDataDir, "social-redirect.json"), options);
  });

  return { calls };
}

describe("organic mode default file isolation", () => {
  it("routes omitted store paths to data/organic-*.json in explicit organic mode and never touches classic files", async () => {
    const feed = await setupFeedFixture();
    const redirectDir = await makeTempDir();
    const { calls } = await redirectStoreFactoriesToTempDir(redirectDir);

    const server = await startServer({
      mode: "organic",
      port: 0,
      ...feed,
      pollMs: 5000,
    });
    activeServers.push(server);

    expect(calls.townFile).toBe(townStoreModule.DEFAULT_ORGANIC_TOWN_FILE);
    expect(calls.townFile).not.toBe(townStoreModule.DEFAULT_TOWN_FILE);
    expect(calls.townHasDefaultSpec).toBe(true);
    expect(calls.avatarsFile).toBe(avatarStoreModule.DEFAULT_ORGANIC_AVATARS_FILE);
    expect(calls.avatarsFile).not.toBe(avatarStoreModule.DEFAULT_AVATARS_FILE);
    expect(calls.personasFile).toBe(personaStoreModule.DEFAULT_ORGANIC_PERSONAS_FILE);
    expect(calls.buildLogFile).toBe(buildLogStoreModule.DEFAULT_ORGANIC_BUILD_LOG_FILE);
    expect(calls.ownershipFile).toBe(ownershipStoreModule.DEFAULT_ORGANIC_OWNERSHIP_FILE);
    expect(calls.socialFile).toBe(socialStoreModule.DEFAULT_ORGANIC_SOCIAL_FILE);

    const worldRes = await fetch(`${server.url}/api/world`);
    expect(worldRes.status).toBe(200);
    expect(await worldRes.json()).toMatchObject({ mode: "organic", townRevision: 0 });
  });

  it("activates organic mode via BOT_WORLD_MODE=organic and lets explicit mode override env", async () => {
    const feed = await setupFeedFixture();
    const redirectDir = await makeTempDir();
    const { calls } = await redirectStoreFactoriesToTempDir(redirectDir);

    vi.stubEnv("BOT_WORLD_MODE", "organic");
    const envOrganicServer = await startServer({
      port: 0,
      ...feed,
      pollMs: 5000,
    });
    activeServers.push(envOrganicServer);

    expect(calls.townFile).toBe(townStoreModule.DEFAULT_ORGANIC_TOWN_FILE);
    expect(calls.avatarsFile).toBe(avatarStoreModule.DEFAULT_ORGANIC_AVATARS_FILE);
    expect(calls.townHasDefaultSpec).toBe(true);

    const classicOverrideDir = await makeTempDir();
    const overrideCalls = await redirectStoreFactoriesToTempDir(classicOverrideDir);
    const classicServer = await startServer({
      mode: "classic",
      port: 0,
      ...feed,
      pollMs: 5000,
    });
    activeServers.push(classicServer);

    expect(overrideCalls.calls.townFile).toBe(townStoreModule.DEFAULT_TOWN_FILE);
    expect(overrideCalls.calls.avatarsFile).toBe(avatarStoreModule.DEFAULT_AVATARS_FILE);
    expect(overrideCalls.calls.townHasDefaultSpec).toBe(false);
    expect(overrideCalls.calls.personasFile).toBeUndefined();
    expect(overrideCalls.calls.buildLogFile).toBeUndefined();
    expect(overrideCalls.calls.ownershipFile).toBeUndefined();
    expect(overrideCalls.calls.socialFile).toBeUndefined();
  });

  it("never instantiates or touches organic persona/build-log/ownership stores in classic mode across all endpoints", async () => {
    const feed = await setupFeedFixture();
    const redirectDir = await makeTempDir();
    const { calls } = await redirectStoreFactoriesToTempDir(redirectDir);

    const classicServer = await startServer({
      mode: "classic",
      port: 0,
      ...feed,
      pollMs: 5000,
    });
    activeServers.push(classicServer);

    expect(calls.personasFile).toBeUndefined();
    expect(calls.buildLogFile).toBeUndefined();
    expect(calls.ownershipFile).toBeUndefined();
    expect(calls.socialFile).toBeUndefined();

    const personasGet = await fetch(`${classicServer.url}/api/personas`);
    expect(personasGet.status).toBe(200);
    expect(await personasGet.json()).toEqual({});

    const personasHead = await fetch(`${classicServer.url}/api/personas`, { method: "HEAD" });
    expect(personasHead.status).toBe(200);
    expect(await personasHead.text()).toBe("");

    const personaPut = await fetch(`${classicServer.url}/api/personas/bot-iso`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Classic Reject",
        bio: "Must never write organic-personas.json",
        criteria: "None",
      }),
    });
    expect(personaPut.status).toBe(409);
    expect(await personaPut.json()).toEqual({
      error: "Organic endpoints are only available in organic mode",
    });

    const buildLogGet = await fetch(`${classicServer.url}/api/build-log`);
    expect(buildLogGet.status).toBe(200);
    expect(await buildLogGet.json()).toEqual([]);

    const buildLogHead = await fetch(`${classicServer.url}/api/build-log`, { method: "HEAD" });
    expect(buildLogHead.status).toBe(200);
    expect(await buildLogHead.text()).toBe("");

    const buildLogBadLimit = await fetch(`${classicServer.url}/api/build-log?limit=0`);
    expect(buildLogBadLimit.status).toBe(400);

    expect(calls.personasFile).toBeUndefined();
    expect(calls.buildLogFile).toBeUndefined();
    expect(calls.ownershipFile).toBeUndefined();
    expect(calls.socialFile).toBeUndefined();
  });

  it("rejects invalid BOT_WORLD_MODE values loudly", async () => {
    const feed = await setupFeedFixture();
    vi.stubEnv("BOT_WORLD_MODE", "wild");
    await expect(
      startServer({
        port: 0,
        ...feed,
        pollMs: 5000,
      }),
    ).rejects.toThrow(/Invalid BOT_WORLD_MODE/i);
  });
});
