import { execFile, type ChildProcess } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker, writeSlice } from "../../test/support/feedFixtures.ts";
import { isRecord } from "../shared/isRecord.ts";
import { BLANK_ORGANIC_TOWN_SPEC, type FreeformTownSpec } from "../world/townSpec.ts";
import { recordOrganicSocialEncounter, selectSocialCandidates } from "./organicSocial.ts";
import { startServer, type RunningServer } from "./server.ts";
import {
  MIN_SOCIAL_INTERVAL_MS,
  SocialRosterOnlyError,
  SocialValidationError,
  createSocialStore,
  type OrganicSocialState,
} from "./socialStore.ts";
import { createTownStore } from "./townStore.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const BUILD_BIN_PATH = join(REPO_ROOT, "bin", "bot-world-build");
const NOTEBOOK_ID = "bot-notebook";

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-organic-social-");
const activeServers: RunningServer[] = [];
const activeChildren = new Set<ChildProcess>();

afterEach(async () => {
  for (const child of activeChildren) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Child already exited.
    }
  }
  activeChildren.clear();
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) {
      await server.stop();
    }
  }
  await cleanup();
});

function expectRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Expected JSON object, got ${typeof value}`);
  }
  return value;
}

function expectArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`Expected JSON array, got ${typeof value}`);
  }
  return value;
}

interface RosterFixtureBot {
  readonly id: string;
  readonly name: string;
  readonly lastActivityAt: number;
}

interface SocialHarness {
  readonly server: RunningServer;
  readonly dir: string;
  readonly socialFile: string;
  readonly personasFile: string;
  readonly townFile: string;
  readonly restart: () => Promise<RunningServer>;
}

async function createSocialHarness(options?: {
  readonly mode?: "classic" | "organic";
  readonly withRoster?: boolean;
  readonly roster?: readonly RosterFixtureBot[];
  readonly townSpec?: FreeformTownSpec;
  readonly initialSocialState?: OrganicSocialState;
  readonly socialMinIntervalMs?: number;
}): Promise<SocialHarness> {
  const dir = await makeTempDir();
  const cacheDir = join(dir, "cache");
  const sessionsDir = join(dir, "sessions");
  const jobsDir = join(dir, "jobs");
  const townFile = join(dir, "organic-town.json");
  const avatarsFile = join(dir, "organic-avatars.json");
  const personasFile = join(dir, "organic-personas.json");
  const buildLogFile = join(dir, "organic-build-log.json");
  const ownershipFile = join(dir, "organic-ownership.json");
  const socialFile = join(dir, "organic-social.json");
  const settingsFile = join(dir, "bot-world.settings.json");
  const configFile = join(dir, "bot-world.config.json");
  const localConfigFile = join(dir, "bot-world.local.json");

  await mkdir(cacheDir, { recursive: true });
  await mkdir(sessionsDir, { recursive: true });
  await writeFile(
    configFile,
    JSON.stringify({ privacy: { rosterOnly: [NOTEBOOK_ID] } }),
    "utf8",
  );

  if (options?.townSpec !== undefined) {
    await createTownStore(townFile, { defaultSpec: BLANK_ORGANIC_TOWN_SPEC }).save(
      options.townSpec,
    );
  }
  if (options?.initialSocialState !== undefined) {
    await writeFile(socialFile, JSON.stringify(options.initialSocialState, null, 2), "utf8");
  }

  const now = Date.now();
  await writeFile(
    join(sessionsDir, "sess.running.json"),
    JSON.stringify({ heartbeatAtMs: now }),
    "utf8",
  );

  if (options?.withRoster !== false) {
    const rows = options?.roster ?? [
      { id: "bot-alpha", name: "Alpha", lastActivityAt: now - 30_000 },
      { id: "bot-beta", name: "Beta", lastActivityAt: now - 40_000 },
      { id: "bot-gamma", name: "Gamma", lastActivityAt: now - 50_000 },
      { id: "bot-delta", name: "Delta", lastActivityAt: now - 60_000 },
      { id: NOTEBOOK_ID, name: "Notebook", lastActivityAt: now - 20_000 },
    ];
    await writeSlice(cacheDir, "sand.client.slice.account.acct-soc.roster.last-roster", {
      schemaVersion: 4,
      value: { rows },
    });
  }

  const start = async (): Promise<RunningServer> => {
    const running = await startServer({
      mode: options?.mode ?? "organic",
      port: 0,
      cacheDir,
      sessionsDir,
      jobsDir,
      townFile,
      avatarsFile,
      personasFile,
      buildLogFile,
      ownershipFile,
      socialFile,
      settingsFile,
      configFile,
      localConfigFile,
      pollMs: 5000,
      ...(options?.socialMinIntervalMs !== undefined
        ? { socialMinIntervalMs: options.socialMinIntervalMs }
        : {}),
    });
    activeServers.push(running);
    return running;
  };

  let server = await start();
  return {
    get server() {
      return server;
    },
    dir,
    socialFile,
    personasFile,
    townFile,
    restart: async () => {
      await server.stop();
      server = await start();
      return server;
    },
  };
}

async function postEncounter(
  url: string,
  body: unknown,
): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
  const res = await fetch(`${url}/api/organic/social/encounters`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: expectRecord(await res.json()) };
}

function runBuildCli(
  args: readonly string[],
  stdinText?: string,
): Promise<{
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  return new Promise((resolveRun) => {
    const child = execFile(
      BUILD_BIN_PATH,
      [...args],
      { encoding: "utf8" },
      (error, stdout, stderr) => {
        activeChildren.delete(child);
        if (error === null) {
          resolveRun({ code: 0, stdout, stderr });
          return;
        }
        const exitCode = typeof error.code === "number" ? error.code : null;
        resolveRun({ code: exitCode, stdout, stderr });
      },
    );
    activeChildren.add(child);
    child.stdin?.end(stdinText ?? "");
  });
}

function makeTeaRoomTownSpec(): FreeformTownSpec {
  const base = BLANK_ORGANIC_TOWN_SPEC();
  return {
    ...base,
    items: [
      {
        id: "bench-tea-1",
        kind: "bench-seat",
        origin: { x: 2, y: 2 },
        footprint: { width: 1, height: 1 },
        facing: "south",
      },
      {
        id: "bench-tea-2",
        kind: "bench-seat",
        origin: { x: 3, y: 2 },
        footprint: { width: 1, height: 1 },
        facing: "south",
      },
      {
        id: "bench-garden-1",
        kind: "bench-seat",
        origin: { x: 8, y: 2 },
        footprint: { width: 1, height: 1 },
        facing: "south",
      },
    ],
    regions: [
      {
        id: "region-tea-room",
        label: "Tea Room",
        rect: { x: 1, y: 1, width: 4, height: 4 },
      },
      {
        id: "region-garden",
        label: "East Garden",
        rect: { x: 7, y: 1, width: 4, height: 4 },
      },
    ],
  };
}

describe("organic social HTTP API", () => {
  it("rejects all three social endpoints outside organic mode with 409", async () => {
    const classic = await createSocialHarness({ mode: "classic" });

    const statusRes = await fetch(`${classic.server.url}/api/organic/social`);
    expect(statusRes.status).toBe(409);
    expect(await statusRes.json()).toEqual({
      error: "Organic endpoints are only available in organic mode",
    });

    const statusHead = await fetch(`${classic.server.url}/api/organic/social`, { method: "HEAD" });
    expect(statusHead.status).toBe(409);
    expect(await statusHead.text()).toBe("");

    const candidatesRes = await fetch(`${classic.server.url}/api/organic/social/candidates`);
    expect(candidatesRes.status).toBe(409);

    const recordRes = await postEncounter(classic.server.url, {
      participantIds: ["bot-alpha", "bot-beta"],
      lines: [{ botId: "bot-alpha", text: "Hello" }],
    });
    expect(recordRes.status).toBe(409);
  });

  it("GET /api/organic/social returns pins, recent encounters, artifacts, active gatherings, and daily budget while filtering rosterOnly bots", async () => {
    const now = Date.now();
    const initialState: OrganicSocialState = {
      schemaVersion: 1,
      dailyCap: 3,
      dailyCounts: {},
      encounters: [
        {
          id: "enc-visible",
          timestamp: now - 10_000,
          regionLabel: "Tea Room",
          participantIds: ["bot-alpha", "bot-beta"],
          lines: [{ botId: "bot-alpha", text: "Lovely tea." }],
        },
        {
          id: "enc-private-leak",
          timestamp: now - 5_000,
          regionLabel: "Tea Room",
          participantIds: ["bot-alpha", NOTEBOOK_ID],
          lines: [{ botId: NOTEBOOK_ID, text: "Must never surface." }],
        },
      ],
      bulletinPins: [
        {
          id: "pin-visible",
          createdAt: now - 9_000,
          authorBotId: "bot-alpha",
          regionLabel: "Tea Room",
          text: "Kettle is warm.",
        },
        {
          id: "pin-private",
          createdAt: now - 4_000,
          authorBotId: NOTEBOOK_ID,
          text: "Secret pin",
        },
      ],
      relationshipTags: [
        {
          id: "tag-visible",
          pairKey: "bot-alpha::bot-beta",
          botIds: ["bot-alpha", "bot-beta"],
          tag: "tea-buddies",
          updatedAt: now - 8_000,
        },
        {
          id: "tag-private",
          pairKey: `bot-alpha::${NOTEBOOK_ID}`,
          botIds: ["bot-alpha", NOTEBOOK_ID],
          tag: "secret-pair",
          updatedAt: now - 3_000,
        },
      ],
      artifacts: [
        {
          id: "art-lantern",
          name: "Brass Lantern",
          holderBotId: "bot-beta",
          history: [
            { timestamp: now - 7_000, botId: "bot-alpha", note: "Crafted it" },
            { timestamp: now - 6_000, botId: NOTEBOOK_ID, note: "Should be stripped" },
          ],
        },
        {
          id: "art-private",
          name: "Hidden Diary",
          holderBotId: NOTEBOOK_ID,
          history: [{ timestamp: now - 2_000, botId: NOTEBOOK_ID, note: "Hidden" }],
        },
      ],
      gatherings: [
        {
          id: "gath-active",
          createdAt: now - 1_000,
          expiresAt: now + 3_600_000,
          hostBotId: "bot-alpha",
          regionLabel: "Tea Room",
          title: "Afternoon Tea",
          invitedBotIds: ["bot-beta", NOTEBOOK_ID],
        },
        {
          id: "gath-expired",
          createdAt: now - 7_200_000,
          expiresAt: now - 1_000,
          hostBotId: "bot-alpha",
          regionLabel: "Tea Room",
          title: "Yesterday's Tea",
          invitedBotIds: ["bot-beta"],
        },
        {
          id: "gath-private-host",
          createdAt: now - 1_000,
          expiresAt: now + 3_600_000,
          hostBotId: NOTEBOOK_ID,
          regionLabel: "Tea Room",
          title: "Private Gathering",
          invitedBotIds: ["bot-alpha"],
        },
      ],
    };

    const harness = await createSocialHarness({ initialSocialState: initialState });
    const res = await fetch(`${harness.server.url}/api/organic/social`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const payload = expectRecord(await res.json());
    expect(payload.mode).toBe("organic");
    expect(payload.dailyBudget).toMatchObject({
      dailyCap: 3,
      usedToday: 0,
      remainingToday: 3,
      capReached: false,
    });
    expect(expectArray(payload.encounters).map((e) => expectRecord(e).id)).toEqual(["enc-visible"]);
    expect(expectArray(payload.bulletinPins).map((p) => expectRecord(p).id)).toEqual([
      "pin-visible",
    ]);
    expect(expectArray(payload.relationshipTags).map((t) => expectRecord(t).id)).toEqual([
      "tag-visible",
    ]);
    const artifacts = expectArray(payload.artifacts).map(expectRecord);
    expect(artifacts.map((a) => a.id)).toEqual(["art-lantern"]);
    expect(expectArray(artifacts[0]?.history)).toHaveLength(1);

    const gatherings = expectArray(payload.gatherings).map(expectRecord);
    expect(gatherings.map((g) => g.id)).toEqual(["gath-active"]);
    expect(gatherings[0]?.invitedBotIds).toEqual(["bot-beta"]);

    // Verify HEAD, invalid limit, and disallowed method.
    const headRes = await fetch(`${harness.server.url}/api/organic/social`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");

    const badLimit = await fetch(`${harness.server.url}/api/organic/social?limit=0`);
    expect(badLimit.status).toBe(400);

    const badMethod = await fetch(`${harness.server.url}/api/organic/social`, { method: "POST" });
    expect(badMethod.status).toBe(405);
  });

  it("POST /api/organic/social/encounters records encounters with all four trace types, enforces 403/404/400/429, and persists across restart", async () => {
    const harness = await createSocialHarness({
      townSpec: makeTeaRoomTownSpec(),
      socialMinIntervalMs: 0,
    });

    // 1) Roster-only bot in participants -> 403, disk untouched.
    const rosterOnlyParticipant = await postEncounter(harness.server.url, {
      participantIds: ["bot-alpha", NOTEBOOK_ID],
      lines: [{ botId: "bot-alpha", text: "Hi Notebook" }],
    });
    expect(rosterOnlyParticipant.status).toBe(403);

    // Roster-only bot in trace -> 403.
    const rosterOnlyTrace = await postEncounter(harness.server.url, {
      participantIds: ["bot-alpha", "bot-beta"],
      lines: [{ botId: "bot-alpha", text: "Planning a note." }],
      trace: { type: "pin", authorBotId: NOTEBOOK_ID, text: "Should fail" },
    });
    expect(rosterOnlyTrace.status).toBe(403);

    // 2) Unknown bot -> 404.
    const unknownBot = await postEncounter(harness.server.url, {
      participantIds: ["bot-alpha", "bot-ghost"],
      lines: [{ botId: "bot-alpha", text: "Anyone there?" }],
    });
    expect(unknownBot.status).toBe(404);

    // Unknown bot in trace -> 404.
    const unknownTraceBot = await postEncounter(harness.server.url, {
      participantIds: ["bot-alpha", "bot-beta"],
      lines: [{ botId: "bot-alpha", text: "Inviting someone." }],
      trace: {
        type: "gathering",
        regionLabel: "Tea Room",
        title: "Tea Chat",
        invitedBotIds: ["bot-ghost"],
      },
    });
    expect(unknownTraceBot.status).toBe(404);

    // 3) Invalid inputs -> 400.
    const wrongContentType = await fetch(`${harness.server.url}/api/organic/social/encounters`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}",
    });
    expect(wrongContentType.status).toBe(400);

    const tooManyParticipants = await postEncounter(harness.server.url, {
      participantIds: ["bot-alpha", "bot-beta", "bot-gamma", "bot-delta"],
      lines: [{ botId: "bot-alpha", text: "Too crowded" }],
    });
    expect(tooManyParticipants.status).toBe(400);

    const speakerNotParticipant = await postEncounter(harness.server.url, {
      participantIds: ["bot-alpha", "bot-beta"],
      lines: [{ botId: "bot-gamma", text: "Not even here" }],
    });
    expect(speakerNotParticipant.status).toBe(400);

    const unknownArtifactWithoutName = await postEncounter(harness.server.url, {
      participantIds: ["bot-alpha", "bot-beta"],
      lines: [{ botId: "bot-alpha", text: "Passing missing relic." }],
      trace: { type: "passArtifact", id: "missing-artifact", toBotId: "bot-beta", note: "Pass" },
    });
    expect(unknownArtifactWithoutName.status).toBe(400);

    const tooFewParticipants = await postEncounter(harness.server.url, {
      participantIds: ["bot-alpha"],
      lines: [{ botId: "bot-alpha", text: "Solo chat" }],
    });
    expect(tooFewParticipants.status).toBe(400);

    const emptyLines = await postEncounter(harness.server.url, {
      participantIds: ["bot-alpha", "bot-beta"],
      lines: [],
    });
    expect(emptyLines.status).toBe(400);

    const tooManyLines = await postEncounter(harness.server.url, {
      participantIds: ["bot-alpha", "bot-beta"],
      lines: [
        { botId: "bot-alpha", text: "One" },
        { botId: "bot-beta", text: "Two" },
        { botId: "bot-alpha", text: "Three" },
        { botId: "bot-beta", text: "Four" },
      ],
    });
    expect(tooManyLines.status).toBe(400);

    const threeBotTagMissingPair = await postEncounter(harness.server.url, {
      participantIds: ["bot-alpha", "bot-beta", "bot-gamma"],
      lines: [{ botId: "bot-alpha", text: "Group chat" }],
      trace: { type: "relationshipTag", tag: "ambiguous-pair" },
    });
    expect(threeBotTagMissingPair.status).toBe(400);

    const gatheringNoRegion = await postEncounter(harness.server.url, {
      participantIds: ["bot-alpha", "bot-beta"],
      lines: [{ botId: "bot-alpha", text: "Meet somewhere" }],
      trace: { type: "gathering", title: "Nowhere" },
    });
    expect(gatheringNoRegion.status).toBe(400);

    const gatheringExpired = await postEncounter(harness.server.url, {
      regionLabel: "Tea Room",
      participantIds: ["bot-alpha", "bot-beta"],
      lines: [{ botId: "bot-alpha", text: "Past meeting" }],
      trace: { type: "gathering", title: "Too Late", expiresAt: 1000 },
    });
    expect(gatheringExpired.status).toBe(400);

    const badMethodEncounters = await fetch(`${harness.server.url}/api/organic/social/encounters`, {
      method: "GET",
    });
    expect(badMethodEncounters.status).toBe(405);

    const badMethodCandidates = await fetch(`${harness.server.url}/api/organic/social/candidates`, {
      method: "POST",
    });
    expect(badMethodCandidates.status).toBe(405);

    const headCandidates = await fetch(`${harness.server.url}/api/organic/social/candidates`, {
      method: "HEAD",
    });
    expect(headCandidates.status).toBe(200);
    expect(await headCandidates.text()).toBe("");

    // Verify none of the failed requests wrote any encounters or used budget.
    const beforeValid = expectRecord(
      await (await fetch(`${harness.server.url}/api/organic/social`)).json(),
    );
    expect(beforeValid.encounters).toEqual([]);
    expect(beforeValid.dailyBudget).toMatchObject({ usedToday: 0, remainingToday: 3 });

    // 4) Record encounter #1 with pin trace.
    const rec1 = await postEncounter(harness.server.url, {
      id: "enc-1",
      regionLabel: "Tea Room",
      participantIds: ["bot-alpha", "bot-beta"],
      lines: [
        { botId: "bot-alpha", text: "Fresh mint tea is ready." },
        { botId: "bot-beta", text: "I will pin a note on the board." },
      ],
      trace: { type: "pin", text: "Fresh mint tea in the Tea Room!" },
    });
    expect(rec1.status).toBe(200);
    expect(rec1.body.ok).toBe(true);
    expect(expectRecord(rec1.body.pin).authorBotId).toBe("bot-alpha");
    expect(expectRecord(rec1.body.pin).regionLabel).toBe("Tea Room");
    expect(rec1.body.dailyBudget).toMatchObject({ usedToday: 1, remainingToday: 2 });

    // Duplicate encounter id -> 400, does not consume daily quota.
    const dupEnc = await postEncounter(harness.server.url, {
      id: "enc-1",
      regionLabel: "Tea Room",
      participantIds: ["bot-alpha", "bot-beta"],
      lines: [{ botId: "bot-alpha", text: "Duplicate" }],
    });
    expect(dupEnc.status).toBe(400);

    // 5) Record encounter #2 with relationshipTag trace (auto-derived pair from 2 participants).
    const rec2 = await postEncounter(harness.server.url, {
      id: "enc-2",
      regionLabel: "East Garden",
      participantIds: ["bot-beta", "bot-gamma"],
      lines: [{ botId: "bot-gamma", text: "We should trade seeds next week." }],
      trace: { type: "relationshipTag", tag: "seed-swappers" },
    });
    expect(rec2.status).toBe(200);
    expect(expectRecord(rec2.body.relationshipTag)).toMatchObject({
      pairKey: "bot-beta::bot-gamma",
      tag: "seed-swappers",
    });
    expect(rec2.body.dailyBudget).toMatchObject({ usedToday: 2, remainingToday: 1 });

    // 6) Record encounter #3 with new passArtifact trace (uses the last daily slot).
    const rec3 = await postEncounter(harness.server.url, {
      id: "enc-3",
      regionLabel: "Tea Room",
      participantIds: ["bot-alpha", "bot-gamma", "bot-delta"],
      lines: [
        { botId: "bot-alpha", text: "Take this compass to the north ridge." },
        { botId: "bot-delta", text: "I will guard it well." },
      ],
      trace: {
        type: "passArtifact",
        id: "art-compass",
        name: "Pocket Compass",
        toBotId: "bot-delta",
        note: "Handed over during tea",
      },
    });
    expect(rec3.status).toBe(200);
    expect(expectRecord(rec3.body.artifact)).toMatchObject({
      id: "art-compass",
      name: "Pocket Compass",
      holderBotId: "bot-delta",
    });
    expect(rec3.body.dailyBudget).toMatchObject({
      usedToday: 3,
      remainingToday: 0,
      capReached: true,
    });

    // 7) Encounter #4 hits daily cap -> 429 and leaves disk unchanged (no partial gathering write).
    const diskBeforeCap = await readFile(harness.socialFile, "utf8");
    const rec4 = await postEncounter(harness.server.url, {
      id: "enc-4",
      regionLabel: "Tea Room",
      participantIds: ["bot-alpha", "bot-beta"],
      lines: [{ botId: "bot-alpha", text: "One too many today." }],
      trace: { type: "gathering", title: "Should not persist" },
    });
    expect(rec4.status).toBe(429);
    expect(rec4.body).toMatchObject({ dailyCap: 3, usedToday: 3, remainingToday: 0 });
    expect(await readFile(harness.socialFile, "utf8")).toBe(diskBeforeCap);

    // 8) Raise cap in store and test artifact transfer + gathering trace + restart durability.
    const store = createSocialStore(harness.socialFile);
    await store.setDailyCap(5);

    const rec5 = await postEncounter(harness.server.url, {
      id: "enc-5",
      regionLabel: "East Garden",
      participantIds: ["bot-delta", "bot-alpha"],
      lines: [{ botId: "bot-delta", text: "Passing the compass back." }],
      trace: {
        type: "passArtifact",
        id: "art-compass",
        toBotId: "bot-alpha",
        note: "Returned after scouting",
      },
    });
    expect(rec5.status).toBe(200);
    const transferred = expectRecord(rec5.body.artifact);
    expect(transferred.holderBotId).toBe("bot-alpha");
    expect(expectArray(transferred.history)).toHaveLength(2);

    const rec6 = await postEncounter(harness.server.url, {
      id: "enc-6",
      regionLabel: "Tea Room",
      participantIds: ["bot-alpha", "bot-beta", "bot-gamma"],
      lines: [{ botId: "bot-alpha", text: "Let us gather at sunset." }],
      trace: {
        type: "gathering",
        title: "Sunset Tea",
        durationMs: 3_600_000,
      },
    });
    expect(rec6.status).toBe(200);
    expect(expectRecord(rec6.body.gathering)).toMatchObject({
      hostBotId: "bot-alpha",
      regionLabel: "Tea Room",
      title: "Sunset Tea",
      invitedBotIds: ["bot-beta", "bot-gamma"],
    });

    // Restart server and verify everything persisted.
    await harness.restart();
    const afterRestart = expectRecord(
      await (await fetch(`${harness.server.url}/api/organic/social`)).json(),
    );
    expect(expectArray(afterRestart.encounters)).toHaveLength(5);
    expect(expectArray(afterRestart.bulletinPins)).toHaveLength(1);
    expect(expectArray(afterRestart.relationshipTags)).toHaveLength(1);
    expect(expectArray(afterRestart.artifacts)).toHaveLength(1);
    expect(expectArray(afterRestart.gatherings)).toHaveLength(1);
  });

  it("serializes concurrent encounter POSTs through the organic action queue without exceeding dailyCap", async () => {
    const harness = await createSocialHarness({ socialMinIntervalMs: 0 });
    const store = createSocialStore(harness.socialFile);
    await store.setDailyCap(2);

    const responses = await Promise.all([
      postEncounter(harness.server.url, {
        id: "race-1",
        participantIds: ["bot-alpha", "bot-beta"],
        lines: [{ botId: "bot-alpha", text: "One" }],
      }),
      postEncounter(harness.server.url, {
        id: "race-2",
        participantIds: ["bot-beta", "bot-gamma"],
        lines: [{ botId: "bot-beta", text: "Two" }],
      }),
      postEncounter(harness.server.url, {
        id: "race-3",
        participantIds: ["bot-gamma", "bot-delta"],
        lines: [{ botId: "bot-gamma", text: "Three" }],
      }),
    ]);

    const okCount = responses.filter((r) => r.status === 200).length;
    const cappedCount = responses.filter((r) => r.status === 429).length;
    expect(okCount).toBe(2);
    expect(cappedCount).toBe(1);
  });

  it("GET /api/organic/social/candidates returns shared-region bots with persona, latest 5 pins, shared tags, held artifacts, and respects cooldown/budget", async () => {
    const harness = await createSocialHarness({
      townSpec: makeTeaRoomTownSpec(),
      roster: [
        { id: "bot-alpha", name: "Alpha", lastActivityAt: Date.now() - 30_000 },
        { id: "bot-beta", name: "Beta", lastActivityAt: Date.now() - 40_000 },
        { id: "bot-gamma", name: "Gamma", lastActivityAt: Date.now() - 50_000 },
        { id: NOTEBOOK_ID, name: "Notebook", lastActivityAt: Date.now() - 20_000 },
      ],
    });

    // Give Alpha a persona so we verify persona inclusion.
    const personaPut = await fetch(`${harness.server.url}/api/personas/bot-alpha`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Tea Host",
        bio: "Brews mint tea.",
        criteria: "Cozy spaces",
      }),
    });
    expect(personaPut.status).toBe(200);

    // Seed 6 pins, 6 pairwise tags (plus an unrelated tag), and 2 artifacts.
    const now = Date.now();
    const store = createSocialStore(harness.socialFile);
    for (let i = 1; i <= 6; i += 1) {
      await store.addBulletinPin({
        id: `pin-${i}`,
        createdAt: now - (10 - i) * 1000,
        authorBotId: "bot-alpha",
        regionLabel: "Tea Room",
        text: `Pin ${i}`,
      });
    }
    for (const pair of [
      ["bot-alpha", "bot-beta"],
      ["bot-alpha", "bot-gamma"],
      ["bot-beta", "bot-gamma"],
    ] as const) {
      for (let i = 1; i <= 2; i += 1) {
        await store.upsertRelationshipTag({
          id: `tag-${pair[0]}-${pair[1]}-${i}`,
          botIds: [pair[0], pair[1]],
          tag: `shared-${pair[0]}-${pair[1]}-${i}`,
          updatedAt: now - 10_000 + i * 100,
        });
      }
    }
    await store.upsertArtifact({
      id: "art-kettle",
      name: "Copper Kettle",
      holderBotId: "bot-alpha",
      history: [{ timestamp: now - 5_000, botId: "bot-alpha", note: "Found it" }],
    });
    await store.upsertArtifact({
      id: "art-other",
      name: "Distant Map",
      holderBotId: "bot-delta",
      history: [{ timestamp: now - 5_000, botId: "bot-delta", note: "Kept elsewhere" }],
    });

    const candRes = await fetch(`${harness.server.url}/api/organic/social/candidates`);
    expect(candRes.status).toBe(200);
    const cand = expectRecord(await candRes.json());
    expect(cand.eligible).toBe(true);
    expect(cand.reason).toBeUndefined();
    expect(cand.regionLabel).toBe("Tea Room");
    expect(cand.remainingToday).toBe(3);

    const participants = expectArray(cand.participants).map(expectRecord);
    expect(participants.length).toBeGreaterThanOrEqual(2);
    expect(participants.length).toBeLessThanOrEqual(3);
    const participantIds = participants.map((p) => String(p.id));
    expect(participantIds).not.toContain(NOTEBOOK_ID);

    const alphaParticipant = participants.find((p) => p.id === "bot-alpha");
    if (alphaParticipant !== undefined) {
      expect(expectRecord(alphaParticipant.persona).title).toBe("Tea Host");
    }

    // Latest 5 pins only (pin-6 down to pin-2, excluding oldest pin-1).
    const recentPins = expectArray(cand.recentPins).map(expectRecord);
    expect(recentPins).toHaveLength(5);
    expect(recentPins.map((p) => p.id)).toEqual(["pin-6", "pin-5", "pin-4", "pin-3", "pin-2"]);

    // Shared tags bounded to <= 5 and only between selected participants.
    const sharedTags = expectArray(cand.sharedTags).map(expectRecord);
    expect(sharedTags.length).toBeGreaterThanOrEqual(1);
    expect(sharedTags.length).toBeLessThanOrEqual(5);
    const participantSet = new Set(participantIds);
    for (const tag of sharedTags) {
      const pair = expectArray(tag.botIds).map(String);
      expect(participantSet.has(pair[0] ?? "")).toBe(true);
      expect(participantSet.has(pair[1] ?? "")).toBe(true);
    }

    // Held artifacts belong only to selected participants.
    const heldArtifacts = expectArray(cand.heldArtifacts).map(expectRecord);
    for (const artifact of heldArtifacts) {
      expect(participantSet.has(String(artifact.holderBotId))).toBe(true);
    }

    // Recording an encounter puts those participants on cooldown -> only 1 idle bot left -> eligible: false!
    const recorded = await postEncounter(harness.server.url, {
      regionLabel: String(cand.regionLabel),
      participantIds,
      lines: [{ botId: participantIds[0] ?? "bot-alpha", text: "Good chat!" }],
    });
    expect(recorded.status).toBe(200);

    const afterCooldownRes = await fetch(`${harness.server.url}/api/organic/social/candidates`);
    expect(afterCooldownRes.status).toBe(200);
    const afterCooldown = expectRecord(await afterCooldownRes.json());
    expect(afterCooldown.eligible).toBe(false);
    expect(String(afterCooldown.reason)).toMatch(/cooldown/i);
    expect(afterCooldown.remainingToday).toBe(2);
  });

  it("returns 503 on POST /api/organic/social/encounters when roster is unavailable", async () => {
    const harness = await createSocialHarness({ withRoster: false });
    const res = await postEncounter(harness.server.url, {
      participantIds: ["bot-alpha", "bot-beta"],
      lines: [{ botId: "bot-alpha", text: "Hello" }],
    });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: "Roster unavailable" });
  });

  it("rejects POST /api/organic/social/encounters with 403 when passArtifact targets an artifact held on disk by a rosterOnly bot without consuming daily quota", async () => {
    const now = Date.now();
    const initialState: OrganicSocialState = {
      schemaVersion: 1,
      dailyCap: 3,
      dailyCounts: {},
      encounters: [],
      bulletinPins: [],
      relationshipTags: [],
      artifacts: [
        {
          id: "art-notebook-relic",
          name: "Private Notebook Relic",
          holderBotId: NOTEBOOK_ID,
          history: [{ timestamp: now - 5_000, botId: NOTEBOOK_ID, note: "Held privately" }],
        },
      ],
      gatherings: [],
    };
    const harness = await createSocialHarness({ initialSocialState: initialState });
    const diskBefore = await readFile(harness.socialFile, "utf8");

    // Passing name + existing rosterOnly artifact id must fail with 403, not overwrite.
    const withNameRes = await postEncounter(harness.server.url, {
      id: "enc-hijack-with-name",
      regionLabel: "Tea Room",
      participantIds: ["bot-alpha", "bot-beta"],
      lines: [{ botId: "bot-alpha", text: "Passing a relic." }],
      trace: {
        type: "passArtifact",
        id: "art-notebook-relic",
        name: "Overwritten Relic",
        toBotId: "bot-beta",
        note: "Attempt overwrite",
      },
    });
    expect(withNameRes.status).toBe(403);

    // Passing existing rosterOnly artifact id without name also fails with 403.
    const withoutNameRes = await postEncounter(harness.server.url, {
      id: "enc-hijack-no-name",
      regionLabel: "Tea Room",
      participantIds: ["bot-alpha", "bot-beta"],
      lines: [{ botId: "bot-alpha", text: "Transferring a relic." }],
      trace: {
        type: "passArtifact",
        id: "art-notebook-relic",
        toBotId: "bot-beta",
        note: "Attempt transfer",
      },
    });
    expect(withoutNameRes.status).toBe(403);

    // Disk file is completely unchanged: artifact untouched, no encounter, dailyCounts empty.
    expect(await readFile(harness.socialFile, "utf8")).toBe(diskBefore);

    const overview = expectRecord(
      await (await fetch(`${harness.server.url}/api/organic/social`)).json(),
    );
    expect(overview.encounters).toEqual([]);
    expect(overview.dailyBudget).toMatchObject({ usedToday: 0, remainingToday: 3 });
  });
});

describe("recordOrganicSocialEncounter atomicity and rosterOnly protection", () => {
  const rosterBots = [
    { id: "bot-alpha", name: "Alpha", state: "idle" as const, peers: [], activity: null, rosterOnly: false },
    { id: "bot-beta", name: "Beta", state: "idle" as const, peers: [], activity: null, rosterOnly: false },
    { id: NOTEBOOK_ID, name: "Notebook", state: "idle" as const, peers: [], activity: null, rosterOnly: true },
  ];

  it("rejects passArtifact targeting a rosterOnly-held artifact and unknown artifact ids without writing encounter or dailyCounts", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "organic-social.json");
    const now = new Date(2026, 11, 21, 15, 0, 0, 0).getTime();
    const seeded: OrganicSocialState = {
      schemaVersion: 1,
      dailyCap: 3,
      dailyCounts: {},
      encounters: [],
      bulletinPins: [],
      relationshipTags: [],
      artifacts: [
        {
          id: "art-nb-hidden",
          name: "Notebook Journal",
          holderBotId: NOTEBOOK_ID,
          history: [{ timestamp: now - 1_000, botId: NOTEBOOK_ID, note: "Private" }],
        },
      ],
      gatherings: [],
    };
    await writeFile(filePath, `${JSON.stringify(seeded, null, 2)}\n`, "utf8");
    const diskBefore = await readFile(filePath, "utf8");
    const socialStore = createSocialStore(filePath, { rosterOnlyIds: new Set([NOTEBOOK_ID]) });

    await expect(
      recordOrganicSocialEncounter({
        request: {
          id: "enc-unit-nb-art",
          regionLabel: "Tea Room",
          participantIds: ["bot-alpha", "bot-beta"],
          lines: [{ botId: "bot-alpha", text: "Passing relic." }],
          trace: {
            type: "passArtifact",
            id: "art-nb-hidden",
            name: "Replaced Journal",
            toBotId: "bot-beta",
            note: "Should be blocked",
          },
        },
        socialStore,
        rosterBots,
        rosterOnlyIds: new Set([NOTEBOOK_ID]),
        nowMs: now,
      }),
    ).rejects.toThrow(SocialRosterOnlyError);

    await expect(
      recordOrganicSocialEncounter({
        request: {
          id: "enc-unit-missing-art",
          regionLabel: "Tea Room",
          participantIds: ["bot-alpha", "bot-beta"],
          lines: [{ botId: "bot-alpha", text: "Passing missing relic." }],
          trace: {
            type: "passArtifact",
            id: "art-missing",
            toBotId: "bot-beta",
            note: "No name provided",
          },
        },
        socialStore,
        rosterBots,
        rosterOnlyIds: new Set([NOTEBOOK_ID]),
        nowMs: now,
      }),
    ).rejects.toThrow(SocialValidationError);

    expect(await readFile(filePath, "utf8")).toBe(diskBefore);
    expect((await socialStore.getDailyStatus(now)).count).toBe(0);
  });

  it("persists every trace type via a single recordEncounterWithTrace store transaction", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "organic-social.json");
    const now = new Date(2026, 11, 21, 16, 0, 0, 0).getTime();
    const baseStore = createSocialStore(filePath, {
      defaultDailyCap: 10,
      rosterOnlyIds: new Set([NOTEBOOK_ID]),
    });

    const recordEncounterWithTrace = vi.fn(baseStore.recordEncounterWithTrace);
    const recordEncounter = vi.fn(baseStore.recordEncounter);
    const addBulletinPin = vi.fn(baseStore.addBulletinPin);
    const upsertRelationshipTag = vi.fn(baseStore.upsertRelationshipTag);
    const upsertArtifact = vi.fn(baseStore.upsertArtifact);
    const transferArtifact = vi.fn(baseStore.transferArtifact);
    const upsertGathering = vi.fn(baseStore.upsertGathering);

    const spiedStore: ReturnType<typeof createSocialStore> = {
      ...baseStore,
      recordEncounterWithTrace,
      recordEncounter,
      addBulletinPin,
      upsertRelationshipTag,
      upsertArtifact,
      transferArtifact,
      upsertGathering,
    };

    const requests = [
      {
        id: "single-tx-1",
        regionLabel: "Tea Room",
        participantIds: ["bot-alpha", "bot-beta"],
        lines: [{ botId: "bot-alpha", text: "Pinning a notice." }],
        trace: { type: "pin" as const, id: "pin-tx", text: "Tea at four." },
      },
      {
        id: "single-tx-2",
        regionLabel: "Tea Room",
        participantIds: ["bot-alpha", "bot-beta"],
        lines: [{ botId: "bot-beta", text: "Good chat." }],
        trace: { type: "relationshipTag" as const, id: "tag-tx", tag: "tea-regulars" },
      },
      {
        id: "single-tx-3",
        regionLabel: "Tea Room",
        participantIds: ["bot-alpha", "bot-beta"],
        lines: [{ botId: "bot-alpha", text: "Keep this kettle." }],
        trace: {
          type: "passArtifact" as const,
          id: "art-tx",
          name: "Silver Kettle",
          toBotId: "bot-beta",
          note: "First handoff",
        },
      },
      {
        id: "single-tx-4",
        regionLabel: "Tea Room",
        participantIds: ["bot-alpha", "bot-beta"],
        lines: [{ botId: "bot-beta", text: "Back to you." }],
        trace: {
          type: "passArtifact" as const,
          id: "art-tx",
          toBotId: "bot-alpha",
          note: "Returned",
        },
      },
      {
        id: "single-tx-5",
        regionLabel: "Tea Room",
        participantIds: ["bot-alpha", "bot-beta"],
        lines: [{ botId: "bot-alpha", text: "Meet again soon." }],
        trace: {
          type: "gathering" as const,
          id: "gath-tx",
          title: "Evening Tea",
          durationMs: 3_600_000,
        },
      },
    ];

    for (let i = 0; i < requests.length; i += 1) {
      const req = requests[i];
      if (req === undefined) {
        continue;
      }
      const res = await recordOrganicSocialEncounter({
        request: req,
        socialStore: spiedStore,
        rosterBots,
        rosterOnlyIds: new Set([NOTEBOOK_ID]),
        nowMs: now + i * MIN_SOCIAL_INTERVAL_MS,
      });
      expect(res.ok).toBe(true);
      expect(res.dailyBudget.usedToday).toBe(i + 1);
    }

    expect(recordEncounterWithTrace).toHaveBeenCalledTimes(requests.length);
    expect(recordEncounter).not.toHaveBeenCalled();
    expect(addBulletinPin).not.toHaveBeenCalled();
    expect(upsertRelationshipTag).not.toHaveBeenCalled();
    expect(upsertArtifact).not.toHaveBeenCalled();
    expect(transferArtifact).not.toHaveBeenCalled();
    expect(upsertGathering).not.toHaveBeenCalled();

    const persisted = await baseStore.readAll();
    expect(persisted.encounters).toHaveLength(5);
    expect(persisted.bulletinPins.map((p) => p.id)).toEqual(["pin-tx"]);
    expect(persisted.relationshipTags.map((t) => t.id)).toEqual(["tag-tx"]);
    expect(persisted.artifacts).toEqual([
      {
        id: "art-tx",
        name: "Silver Kettle",
        holderBotId: "bot-alpha",
        history: [
          { timestamp: now + 2 * MIN_SOCIAL_INTERVAL_MS, botId: "bot-beta", note: "First handoff" },
          { timestamp: now + 3 * MIN_SOCIAL_INTERVAL_MS, botId: "bot-alpha", note: "Returned" },
        ],
      },
    ]);
    expect(persisted.gatherings.map((g) => g.id)).toEqual(["gath-tx"]);
  });
});

describe("selectSocialCandidates unit edge cases", () => {
  const emptyOwnership = { schemaVersion: 1 as const, tiles: {}, items: {}, regions: {}, edges: {} };
  const emptySocialState: OrganicSocialState = {
    schemaVersion: 1,
    dailyCap: 3,
    dailyCounts: {},
    encounters: [],
    bulletinPins: [],
    relationshipTags: [],
    artifacts: [],
    gatherings: [],
  };

  it("falls back to any 2-3 eligible idle bots at a public region when no bots share a region, skipping private homes", () => {
    const base = BLANK_ORGANIC_TOWN_SPEC();
    const spec: FreeformTownSpec = {
      ...base,
      items: [
        {
          id: "bench-west",
          kind: "bench-seat",
          origin: { x: 2, y: 2 },
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
        {
          id: "bench-east",
          kind: "bench-seat",
          origin: { x: 8, y: 2 },
          footprint: { width: 1, height: 1 },
          facing: "south",
        },
      ],
      regions: [
        {
          id: "region-home",
          label: "Alpha Home",
          rect: { x: 1, y: 7, width: 4, height: 4 },
          roomType: "home",
        },
        {
          id: "region-west",
          label: "West Plaza",
          rect: { x: 1, y: 1, width: 3, height: 3 },
        },
        {
          id: "region-east",
          label: "East Patio",
          rect: { x: 7, y: 1, width: 3, height: 3 },
        },
      ],
    };

    const result = selectSocialCandidates({
      spec,
      ownership: emptyOwnership,
      bots: [
        { id: "bot-a", name: "Alpha", state: "idle", peers: [], activity: null, rosterOnly: false },
        { id: "bot-b", name: "Beta", state: "idle", peers: [], activity: null, rosterOnly: false },
        { id: "bot-work", name: "Worker", state: "working", peers: [], activity: null, rosterOnly: false },
        { id: NOTEBOOK_ID, name: "Notebook", state: "idle", peers: [], activity: null, rosterOnly: true },
      ],
      personas: new Map(),
      socialState: emptySocialState,
      rosterOnlyIds: new Set([NOTEBOOK_ID]),
      nowMs: 1_700_000_000_000,
    });

    expect(result.eligible).toBe(true);
    expect(result.regionLabel).toBe("East Patio");
    expect(result.participants.map((p) => p.id)).toEqual(["bot-a", "bot-b"]);
  });

  it("falls back to Town Square on a blank town with no regions and honors cooldown expiry", () => {
    const now = 1_700_000_000_000;
    const fourHoursMs = 4 * 60 * 60 * 1000;
    const socialWithOldEncounter: OrganicSocialState = {
      ...emptySocialState,
      encounters: [
        {
          id: "old-enc",
          timestamp: now - fourHoursMs - 1,
          participantIds: ["bot-a", "bot-b"],
          lines: [{ botId: "bot-a", text: "Earlier" }],
        },
      ],
    };

    const afterCooldown = selectSocialCandidates({
      spec: BLANK_ORGANIC_TOWN_SPEC(),
      ownership: emptyOwnership,
      bots: [
        { id: "bot-a", name: "Alpha", state: "idle", peers: [], activity: null, rosterOnly: false },
        { id: "bot-b", name: "Beta", state: "idle", peers: [], activity: null, rosterOnly: false },
      ],
      personas: new Map(),
      socialState: socialWithOldEncounter,
      rosterOnlyIds: new Set(),
      nowMs: now,
    });
    expect(afterCooldown.eligible).toBe(true);
    expect(afterCooldown.regionLabel).toBe("Town Square");
    expect(afterCooldown.participants.map((p) => p.id)).toEqual(["bot-a", "bot-b"]);

    const duringCooldown = selectSocialCandidates({
      spec: BLANK_ORGANIC_TOWN_SPEC(),
      ownership: emptyOwnership,
      bots: [
        { id: "bot-a", name: "Alpha", state: "idle", peers: [], activity: null, rosterOnly: false },
        { id: "bot-b", name: "Beta", state: "idle", peers: [], activity: null, rosterOnly: false },
      ],
      personas: new Map(),
      socialState: socialWithOldEncounter,
      rosterOnlyIds: new Set(),
      nowMs: now - 10_000,
    });
    expect(duringCooldown.eligible).toBe(false);
    expect(duringCooldown.reason).toMatch(/cooldown/i);
  });

  it("returns eligible: false when daily budget is exhausted or fewer than 2 non-roster-only idle bots exist", () => {
    const now = new Date(2026, 11, 21, 12, 0, 0, 0).getTime();
    const cappedState: OrganicSocialState = {
      ...emptySocialState,
      dailyCap: 1,
      dailyCounts: { "2026-12-21": { count: 1, lastEncounterAt: now - 1000 } },
    };

    const capped = selectSocialCandidates({
      spec: BLANK_ORGANIC_TOWN_SPEC(),
      ownership: emptyOwnership,
      bots: [
        { id: "bot-a", name: "Alpha", state: "idle", peers: [], activity: null, rosterOnly: false },
        { id: "bot-b", name: "Beta", state: "idle", peers: [], activity: null, rosterOnly: false },
      ],
      personas: new Map(),
      socialState: cappedState,
      rosterOnlyIds: new Set(),
      nowMs: now,
    });
    expect(capped.eligible).toBe(false);
    expect(capped.remainingToday).toBe(0);
    expect(capped.reason).toMatch(/cap/i);

    const soloIdle = selectSocialCandidates({
      spec: BLANK_ORGANIC_TOWN_SPEC(),
      ownership: emptyOwnership,
      bots: [
        { id: "bot-a", name: "Alpha", state: "idle", peers: [], activity: null, rosterOnly: false },
        { id: "bot-b", name: "Beta", state: "off", peers: [], activity: null, rosterOnly: false },
        { id: NOTEBOOK_ID, name: "Notebook", state: "idle", peers: [], activity: null, rosterOnly: true },
      ],
      personas: new Map(),
      socialState: emptySocialState,
      rosterOnlyIds: new Set([NOTEBOOK_ID]),
      nowMs: now,
    });
    expect(soloIdle.eligible).toBe(false);
    expect(soloIdle.reason).toMatch(/Fewer than 2/i);
  });

  it("blocks candidate selection when dailyCap is 0 or when minimum 5-minute interval has not elapsed", () => {
    const now = new Date(2026, 11, 21, 12, 0, 0, 0).getTime();
    const bots = [
      { id: "bot-a", name: "Alpha", state: "idle" as const, peers: [], activity: null, rosterOnly: false },
      { id: "bot-b", name: "Beta", state: "idle" as const, peers: [], activity: null, rosterOnly: false },
      { id: "bot-c", name: "Gamma", state: "idle" as const, peers: [], activity: null, rosterOnly: false },
      { id: "bot-d", name: "Delta", state: "idle" as const, peers: [], activity: null, rosterOnly: false },
    ];

    const zeroCap = selectSocialCandidates({
      spec: BLANK_ORGANIC_TOWN_SPEC(),
      ownership: emptyOwnership,
      bots,
      personas: new Map(),
      socialState: { ...emptySocialState, dailyCap: 0 },
      rosterOnlyIds: new Set(),
      nowMs: now,
    });
    expect(zeroCap.eligible).toBe(false);
    expect(zeroCap.remainingToday).toBe(0);
    expect(zeroCap.participants).toEqual([]);
    expect(zeroCap.reason).toMatch(/cap|disabled/i);

    // Even when bot-c and bot-d are off per-bot cooldown and dailyCap is 288,
    // an encounter 4 minutes ago blocks new candidates until 5 minutes elapse.
    const recentState: OrganicSocialState = {
      ...emptySocialState,
      dailyCap: 288,
      dailyCounts: { "2026-12-21": { count: 1, lastEncounterAt: now - (MIN_SOCIAL_INTERVAL_MS - 60_000) } },
      encounters: [
        {
          id: "recent-enc",
          timestamp: now - (MIN_SOCIAL_INTERVAL_MS - 60_000),
          participantIds: ["bot-a", "bot-b"],
          lines: [{ botId: "bot-a", text: "Just chatted." }],
        },
      ],
    };
    const withinInterval = selectSocialCandidates({
      spec: BLANK_ORGANIC_TOWN_SPEC(),
      ownership: emptyOwnership,
      bots,
      personas: new Map(),
      socialState: recentState,
      rosterOnlyIds: new Set(),
      nowMs: now,
    });
    expect(withinInterval.eligible).toBe(false);
    expect(withinInterval.reason).toMatch(/interval|cooldown/i);
    expect(withinInterval.remainingToday).toBe(287);

    const afterInterval = selectSocialCandidates({
      spec: BLANK_ORGANIC_TOWN_SPEC(),
      ownership: emptyOwnership,
      bots,
      personas: new Map(),
      socialState: recentState,
      rosterOnlyIds: new Set(),
      nowMs: now + 60_000,
    });
    expect(afterInterval.eligible).toBe(true);
    expect(afterInterval.participants.map((p) => p.id)).toEqual(["bot-c", "bot-d"]);
  });
});

describe("bin/bot-world-build social subcommands", () => {
  it("supports social status, social candidates, and social record via --file and stdin, enforcing loopback URLs", async () => {
    const harness = await createSocialHarness({
      townSpec: makeTeaRoomTownSpec(),
      socialMinIntervalMs: 0,
    });

    const statusRun = await runBuildCli(["social", "status", "--url", harness.server.url]);
    expect(statusRun.code).toBe(0);
    const statusJson = expectRecord(JSON.parse(statusRun.stdout));
    expect(statusJson.dailyBudget).toMatchObject({ dailyCap: 3, usedToday: 0, remainingToday: 3 });

    const candRun = await runBuildCli(["social", "candidates", "--url", harness.server.url]);
    expect(candRun.code).toBe(0);
    const candJson = expectRecord(JSON.parse(candRun.stdout));
    expect(candJson.eligible).toBe(true);
    const participantIds = expectArray(candJson.participants).map((p) => String(expectRecord(p).id));

    // Record via --file.
    const payloadFile = join(harness.dir, "encounter.json");
    await writeFile(
      payloadFile,
      JSON.stringify({
        regionLabel: candJson.regionLabel,
        participantIds,
        lines: [{ botId: participantIds[0], text: "Recorded from CLI file." }],
        trace: { type: "pin", text: "CLI pin note" },
      }),
      "utf8",
    );
    const fileRecordRun = await runBuildCli([
      "social",
      "record",
      "--url",
      harness.server.url,
      "--file",
      payloadFile,
    ]);
    expect(fileRecordRun.code).toBe(0);
    const fileRecordJson = expectRecord(JSON.parse(fileRecordRun.stdout));
    expect(fileRecordJson.ok).toBe(true);
    expect(fileRecordJson.dailyBudget).toMatchObject({ usedToday: 1, remainingToday: 2 });

    // Record via stdin.
    const stdinPayload = JSON.stringify({
      regionLabel: "East Garden",
      participantIds: ["bot-alpha", "bot-delta"],
      lines: [{ botId: "bot-delta", text: "Recorded from CLI stdin." }],
    });
    const stdinRecordRun = await runBuildCli(
      ["social", "record", "--url", harness.server.url],
      stdinPayload,
    );
    expect(stdinRecordRun.code).toBe(0);
    const stdinRecordJson = expectRecord(JSON.parse(stdinRecordRun.stdout));
    expect(stdinRecordJson.dailyBudget).toMatchObject({ usedToday: 2, remainingToday: 1 });

    // Status with --limit=1 returns only the newest encounter.
    const limitedStatus = await runBuildCli([
      "social",
      "status",
      "--url",
      harness.server.url,
      "--limit",
      "1",
    ]);
    expect(limitedStatus.code).toBe(0);
    expect(expectArray(expectRecord(JSON.parse(limitedStatus.stdout)).encounters)).toHaveLength(1);

    // Rejects non-loopback URL, missing subcommand, bad flag combo, and surfaces HTTP 403.
    const remoteReject = await runBuildCli(["social", "status", "--url", "http://example.com:4310"]);
    expect(remoteReject.code).toBe(2);
    expect(remoteReject.stderr).toMatch(/loopback/i);

    const missingSub = await runBuildCli(["social"]);
    expect(missingSub.code).toBe(2);

    const badFlag = await runBuildCli(["social", "candidates", "--limit", "5"]);
    expect(badFlag.code).toBe(2);

    const rosterOnlyCli = await runBuildCli(
      ["social", "record", "--url", harness.server.url],
      JSON.stringify({
        participantIds: ["bot-alpha", NOTEBOOK_ID],
        lines: [{ botId: "bot-alpha", text: "Blocked" }],
      }),
    );
    expect(rosterOnlyCli.code).toBe(1);
    expect(rosterOnlyCli.stderr).toMatch(/HTTP 403/);
  });
});
