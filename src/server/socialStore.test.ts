import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/support/feedFixtures.ts";
import { writeFileAtomic } from "./atomicWrite.ts";
import {
  DEFAULT_DAILY_ENCOUNTER_CAP,
  DEFAULT_ORGANIC_SOCIAL_FILE,
  MAX_ARTIFACTS,
  MAX_ARTIFACT_HISTORY,
  MAX_BULLETIN_PINS,
  MAX_BULLETIN_PIN_LENGTH,
  MAX_ENCOUNTER_LINES,
  MAX_ENCOUNTER_LINE_LENGTH,
  MAX_GATHERINGS,
  MAX_RELATIONSHIP_TAGS_PER_PAIR,
  MAX_RELATIONSHIP_TAG_LENGTH,
  MAX_SOCIAL_DAILY_CAP,
  MAX_SOCIAL_ENCOUNTERS,
  MIN_SOCIAL_DAILY_CAP,
  MIN_SOCIAL_INTERVAL_MS,
  SOCIAL_STORE_SCHEMA_VERSION,
  SocialDailyCapError,
  SocialMinIntervalError,
  SocialRosterOnlyError,
  SocialValidationError,
  createSocialStore,
  filterActiveGatherings,
  filterSocialStateForPrivacy,
  formatLocalDateKey,
  formatRelationshipPairKey,
  getDailyEncounterStatus,
  type OrganicSocialState,
  type SocialArtifact,
  type SocialBulletinPin,
  type SocialEncounter,
  type SocialGathering,
} from "./socialStore.ts";
import { DEFAULT_AVATARS_FILE } from "./avatarStore.ts";

vi.mock("./atomicWrite.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./atomicWrite.ts")>();
  return {
    ...actual,
    writeFileAtomic: vi.fn(actual.writeFileAtomic),
  };
});

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-social-store-");

afterEach(async () => {
  await cleanup();
});

const NOTEBOOK_ID = "00000000-0000-4000-8000-000000000011";
const ROSTER_ONLY = new Set<string>([NOTEBOOK_ID]);

function localMs(year: number, month: number, day: number, hour: number, minute: number): number {
  return new Date(year, month - 1, day, hour, minute, 0, 0).getTime();
}

function makeEncounter(
  id: string,
  timestamp: number,
  overrides: Partial<SocialEncounter> = {},
): SocialEncounter {
  return {
    id,
    timestamp,
    regionLabel: "Tea Room",
    participantIds: ["bot-alpha", "bot-beta"],
    lines: [
      { botId: "bot-alpha", text: "Good morning by the kettle." },
      { botId: "bot-beta", text: "Fresh mint tea smells great." },
      { botId: "bot-alpha", text: "Let us plan the east garden." },
    ],
    ...overrides,
  };
}

function makePin(
  id: string,
  createdAt: number,
  overrides: Partial<SocialBulletinPin> = {},
): SocialBulletinPin {
  return {
    id,
    createdAt,
    authorBotId: "bot-alpha",
    regionLabel: "Town Square",
    text: `Notice ${id}`,
    ...overrides,
  };
}

function makeGathering(
  id: string,
  createdAt: number,
  expiresAt: number,
  overrides: Partial<SocialGathering> = {},
): SocialGathering {
  return {
    id,
    createdAt,
    expiresAt,
    hostBotId: "bot-alpha",
    regionLabel: "Courtyard",
    title: `Gathering ${id}`,
    invitedBotIds: ["bot-beta"],
    ...overrides,
  };
}

describe("createSocialStore", () => {
  it("places DEFAULT_ORGANIC_SOCIAL_FILE in data/ next to DEFAULT_AVATARS_FILE", () => {
    expect(dirname(DEFAULT_ORGANIC_SOCIAL_FILE)).toBe(dirname(DEFAULT_AVATARS_FILE));
    expect(DEFAULT_ORGANIC_SOCIAL_FILE).toBe(
      join(dirname(DEFAULT_AVATARS_FILE), "organic-social.json"),
    );
  });

  it("recovers safely to schema v1 defaults when organic-social.json is missing without creating it", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "nested", "organic-social.json");
    const store = createSocialStore(filePath);
    const now = localMs(2026, 12, 21, 9, 30);

    const state = await store.readAll();
    expect(state).toEqual({
      schemaVersion: SOCIAL_STORE_SCHEMA_VERSION,
      dailyCap: DEFAULT_DAILY_ENCOUNTER_CAP,
      dailyCounts: {},
      encounters: [],
      bulletinPins: [],
      relationshipTags: [],
      artifacts: [],
      gatherings: [],
    });

    expect(await store.getDailyStatus(now)).toEqual({
      dateKey: "2026-12-21",
      count: 0,
      dailyCap: 3,
      remaining: 3,
      lastEncounterAt: null,
      capReached: false,
    });

    await expect(readFile(filePath, "utf8")).rejects.toThrow();

    const customCapStore = createSocialStore(filePath, { defaultDailyCap: 5 });
    expect((await customCapStore.readAll()).dailyCap).toBe(5);
  });

  it("persists atomically via temp file + rename and cleans up temp files on rename failure", async () => {
    const dir = await makeTempDir();
    const dataDir = join(dir, "data");
    const filePath = join(dataDir, "organic-social.json");
    const store = createSocialStore(filePath);

    const ts1 = localMs(2026, 12, 21, 10, 0);
    const ts2 = localMs(2026, 12, 21, 11, 0);

    const enc1 = await store.recordEncounter(
      makeEncounter("enc-1", ts1, {
        trace: { trigger: "proximity", durationMs: 420, live: true },
      }),
    );
    const firstStat = await stat(filePath);

    const enc2 = await store.recordEncounter(
      makeEncounter("enc-2", ts2, { trace: "manual-run" }),
    );
    const secondStat = await stat(filePath);
    expect(secondStat.ino).not.toBe(firstStat.ino);
    expect(await readdir(dataDir)).toEqual(["organic-social.json"]);

    const reloaded = createSocialStore(filePath);
    const loadedState = await reloaded.readAll();
    expect(loadedState.encounters).toEqual([enc1, enc2]);
    expect(loadedState.dailyCounts).toEqual({
      "2026-12-21": { count: 2, lastEncounterAt: ts2 },
    });

    // Failure during rename leaves no leftover temp files.
    const blockedDir = await makeTempDir();
    const targetAsDir = join(blockedDir, "organic-social.json");
    await mkdir(targetAsDir);
    const failingStore = createSocialStore(targetAsDir);
    await expect(failingStore.recordEncounter(makeEncounter("enc-fail", ts1))).rejects.toThrow();
    expect(await readdir(blockedDir)).toEqual(["organic-social.json"]);
  });

  it("enforces the daily encounter cap with SocialDailyCapError and rolls over cleanly on a new local date", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "organic-social.json");
    const store = createSocialStore(filePath);

    const day1Start = localMs(2026, 12, 21, 9, 0);
    const day1Mid = localMs(2026, 12, 21, 14, 15);
    const day1Late = localMs(2026, 12, 21, 23, 50);
    const day1Blocked = localMs(2026, 12, 21, 23, 59);
    const day2Early = localMs(2026, 12, 22, 0, 5);

    expect(formatLocalDateKey(day1Late)).toBe("2026-12-21");
    expect(formatLocalDateKey(day2Early)).toBe("2026-12-22");

    await store.recordEncounter(makeEncounter("d1-1", day1Start));
    await store.recordEncounter(makeEncounter("d1-2", day1Mid));
    await store.recordEncounter(makeEncounter("d1-3", day1Late));

    expect(await store.getDailyStatus(day1Late)).toEqual({
      dateKey: "2026-12-21",
      count: 3,
      dailyCap: 3,
      remaining: 0,
      lastEncounterAt: day1Late,
      capReached: true,
    });

    const diskBeforeCapReject = await readFile(filePath, "utf8");
    let caught: unknown;
    try {
      await store.recordEncounter(makeEncounter("d1-4", day1Blocked));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SocialDailyCapError);
    if (caught instanceof SocialDailyCapError) {
      expect(caught.dateKey).toBe("2026-12-21");
      expect(caught.count).toBe(3);
      expect(caught.dailyCap).toBe(3);
    }
    expect(await readFile(filePath, "utf8")).toBe(diskBeforeCapReject);

    // Status on the next local calendar day rolls over cleanly to 0/3.
    const statusDay2Before = getDailyEncounterStatus(await store.readAll(), day2Early);
    expect(statusDay2Before).toEqual({
      dateKey: "2026-12-22",
      count: 0,
      dailyCap: 3,
      remaining: 3,
      lastEncounterAt: null,
      capReached: false,
    });

    await store.recordEncounter(makeEncounter("d2-1", day2Early));
    const afterRollover = await store.readAll();
    expect(afterRollover.dailyCounts).toEqual({
      "2026-12-21": { count: 3, lastEncounterAt: day1Late },
      "2026-12-22": { count: 1, lastEncounterAt: day2Early },
    });
    expect(afterRollover.encounters.map((enc) => enc.id)).toEqual([
      "d1-1",
      "d1-2",
      "d1-3",
      "d2-1",
    ]);

    // Raising dailyCap allows additional encounters on day 1; setting to 0 blocks immediately.
    expect(await store.setDailyCap(4)).toBe(4);
    await store.recordEncounter(makeEncounter("d1-4-after-raise", day1Blocked));
    expect((await store.getDailyStatus(day1Blocked)).count).toBe(4);

    expect(await store.setDailyCap(0)).toBe(0);
    await expect(
      store.recordEncounter(makeEncounter("d3-blocked", localMs(2026, 12, 23, 8, 0))),
    ).rejects.toThrow(SocialDailyCapError);
  });

  it("serializes concurrent encounter writes so the daily cap is never exceeded", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "organic-social.json");
    const store = createSocialStore(filePath, { defaultDailyCap: 3 });
    const now = localMs(2026, 12, 21, 12, 0);

    const results = await Promise.allSettled([
      store.recordEncounter(makeEncounter("race-1", now + MIN_SOCIAL_INTERVAL_MS * 1)),
      store.recordEncounter(makeEncounter("race-2", now + MIN_SOCIAL_INTERVAL_MS * 2)),
      store.recordEncounter(makeEncounter("race-3", now + MIN_SOCIAL_INTERVAL_MS * 3)),
      store.recordEncounter(makeEncounter("race-4", now + MIN_SOCIAL_INTERVAL_MS * 4)),
      store.recordEncounter(makeEncounter("race-5", now + MIN_SOCIAL_INTERVAL_MS * 5)),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(3);
    expect(rejected).toHaveLength(2);
    for (const failure of rejected) {
      expect(failure.reason).toBeInstanceOf(SocialDailyCapError);
    }

    const state = await store.readAll();
    expect(state.encounters).toHaveLength(3);
    expect(state.dailyCounts["2026-12-21"]?.count).toBe(3);
  });

  it("enforces caps on encounters, bulletin pins, per-pair relationship tags, artifacts, and active gatherings", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "organic-social.json");

    // 1. Encounters cap (200)
    const seededEncounters: SocialEncounter[] = [];
    const baseTs = localMs(2026, 12, 1, 8, 0);
    for (let i = 0; i < MAX_SOCIAL_ENCOUNTERS; i += 1) {
      seededEncounters.push(makeEncounter(`seed-enc-${i}`, baseTs + i * 1_000));
    }
    const seedState: OrganicSocialState = {
      schemaVersion: SOCIAL_STORE_SCHEMA_VERSION,
      dailyCap: 10,
      dailyCounts: {},
      encounters: seededEncounters,
      bulletinPins: [],
      relationshipTags: [],
      artifacts: [],
      gatherings: [],
    };
    await writeFile(filePath, `${JSON.stringify(seedState, null, 2)}\n`, "utf8");

    const store = createSocialStore(filePath);
    await store.recordEncounter(makeEncounter("newest-enc", localMs(2026, 12, 21, 10, 0)));
    const afterEncCap = await store.readAll();
    expect(afterEncCap.encounters).toHaveLength(MAX_SOCIAL_ENCOUNTERS);
    expect(afterEncCap.encounters[0]?.id).toBe("seed-enc-1");
    expect(afterEncCap.encounters[MAX_SOCIAL_ENCOUNTERS - 1]?.id).toBe("newest-enc");

    // 2. Bulletin pins cap (30) + removal
    for (let i = 0; i < MAX_BULLETIN_PINS + 2; i += 1) {
      await store.addBulletinPin(makePin(`pin-${i}`, baseTs + i * 100));
    }
    const afterPins = await store.readAll();
    expect(afterPins.bulletinPins).toHaveLength(MAX_BULLETIN_PINS);
    expect(afterPins.bulletinPins[0]?.id).toBe("pin-2");
    expect(afterPins.bulletinPins[MAX_BULLETIN_PINS - 1]?.id).toBe(
      `pin-${MAX_BULLETIN_PINS + 1}`,
    );
    expect(await store.removeBulletinPin("pin-2")).toBe(true);
    expect(await store.removeBulletinPin("pin-missing")).toBe(false);
    expect((await store.readAll()).bulletinPins).toHaveLength(MAX_BULLETIN_PINS - 1);

    // 3. Relationship tags cap (5 per sorted pair, independent across pairs)
    const canonicalPair = formatRelationshipPairKey("bot-beta", "bot-alpha");
    expect(canonicalPair).toEqual({
      pairKey: "bot-alpha::bot-beta",
      botIds: ["bot-alpha", "bot-beta"],
    });
    for (let i = 0; i < MAX_RELATIONSHIP_TAGS_PER_PAIR + 2; i += 1) {
      const botIds: readonly [string, string] =
        i % 2 === 0 ? ["bot-alpha", "bot-beta"] : ["bot-beta", "bot-alpha"];
      const savedTag = await store.upsertRelationshipTag({
        id: `rel-ab-${i}`,
        botIds,
        tag: `shared-memory-${i}`,
        updatedAt: baseTs + i * 100,
      });
      expect(savedTag.pairKey).toBe("bot-alpha::bot-beta");
      expect(savedTag.botIds).toEqual(["bot-alpha", "bot-beta"]);
    }
    await store.upsertRelationshipTag({
      id: "rel-ac-0",
      botIds: ["bot-gamma", "bot-alpha"],
      tag: "fellow-gardener",
      updatedAt: baseTs + 9_000,
    });
    const afterTags = await store.readAll();
    const abTags = afterTags.relationshipTags.filter((t) => t.pairKey === "bot-alpha::bot-beta");
    const acTags = afterTags.relationshipTags.filter((t) => t.pairKey === "bot-alpha::bot-gamma");
    expect(abTags.map((t) => t.id)).toEqual([
      "rel-ab-2",
      "rel-ab-3",
      "rel-ab-4",
      "rel-ab-5",
      "rel-ab-6",
    ]);
    expect(acTags.map((t) => t.id)).toEqual(["rel-ac-0"]);

    // 4. Artifacts cap (5) + history cap (20) + transfer
    for (let i = 0; i < MAX_ARTIFACTS + 1; i += 1) {
      const artifact: SocialArtifact = {
        id: `art-${i}`,
        name: `Lantern ${i}`,
        holderBotId: "bot-alpha",
        history: [{ timestamp: baseTs + i, botId: "bot-alpha", note: "Crafted" }],
      };
      await store.upsertArtifact(artifact);
    }
    const afterArtifacts = await store.readAll();
    expect(afterArtifacts.artifacts.map((a) => a.id)).toEqual([
      "art-1",
      "art-2",
      "art-3",
      "art-4",
      "art-5",
    ]);

    for (let step = 0; step < MAX_ARTIFACT_HISTORY + 3; step += 1) {
      await store.transferArtifact({
        id: "art-5",
        toBotId: step % 2 === 0 ? "bot-beta" : "bot-alpha",
        timestamp: baseTs + 10_000 + step,
        note: `Transfer #${step}`,
      });
    }
    const transferred = (await store.readAll()).artifacts.find((a) => a.id === "art-5");
    expect(transferred?.holderBotId).toBe("bot-beta");
    expect(transferred?.history).toHaveLength(MAX_ARTIFACT_HISTORY);
    expect(transferred?.history[0]?.note).toBe("Transfer #3");
    expect(transferred?.history[MAX_ARTIFACT_HISTORY - 1]?.note).toBe(
      `Transfer #${MAX_ARTIFACT_HISTORY + 2}`,
    );

    // 5. Gatherings cap (10 active) + expiration pruning + removal
    const gNow = localMs(2026, 12, 21, 15, 0);
    await store.upsertGathering(
      makeGathering("g-soon-expired", gNow - 10_000, gNow + 1_000),
      { nowMs: gNow },
    );
    const laterNow = gNow + 5_000;
    for (let i = 0; i < MAX_GATHERINGS + 2; i += 1) {
      await store.upsertGathering(
        makeGathering(`g-${i}`, laterNow, laterNow + 60_000 + i * 1_000),
        { nowMs: laterNow },
      );
    }
    const afterGatherings = await store.readAll();
    expect(afterGatherings.gatherings).toHaveLength(MAX_GATHERINGS);
    expect(afterGatherings.gatherings.some((g) => g.id === "g-soon-expired")).toBe(false);
    expect(afterGatherings.gatherings[0]?.id).toBe("g-2");
    expect(
      filterActiveGatherings(afterGatherings.gatherings, laterNow + 65_000).map((g) => g.id),
    ).toEqual(["g-6", "g-7", "g-8", "g-9", "g-10", "g-11"]);
    expect(await store.removeGathering("g-2")).toBe(true);
    expect(await store.removeGathering("g-missing")).toBe(false);
  });

  it("rejects roster-only bots (Notebook) on every write with SocialRosterOnlyError and strips them on read/filter", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "organic-social.json");
    const store = createSocialStore(filePath, { rosterOnlyIds: ROSTER_ONLY });
    const now = localMs(2026, 12, 21, 10, 0);

    // Every write referencing Notebook is rejected with SocialRosterOnlyError before writing to disk.
    await expect(
      store.recordEncounter(
        makeEncounter("enc-nb", now, {
          participantIds: ["bot-alpha", NOTEBOOK_ID],
          lines: [{ botId: "bot-alpha", text: "Hello" }],
        }),
      ),
    ).rejects.toThrow(SocialRosterOnlyError);

    await expect(
      store.addBulletinPin(makePin("pin-nb", now, { authorBotId: NOTEBOOK_ID })),
    ).rejects.toThrow(SocialRosterOnlyError);

    await expect(
      store.upsertRelationshipTag({
        id: "rel-nb",
        botIds: ["bot-alpha", NOTEBOOK_ID],
        tag: "private",
        updatedAt: now,
      }),
    ).rejects.toThrow(SocialRosterOnlyError);

    await expect(
      store.upsertArtifact({
        id: "art-nb-holder",
        name: "Diary",
        holderBotId: NOTEBOOK_ID,
        history: [],
      }),
    ).rejects.toThrow(SocialRosterOnlyError);

    await expect(
      store.upsertArtifact({
        id: "art-nb-hist",
        name: "Compass",
        holderBotId: "bot-alpha",
        history: [{ timestamp: now, botId: NOTEBOOK_ID, note: "Passed along" }],
      }),
    ).rejects.toThrow(SocialRosterOnlyError);

    await store.upsertArtifact({
      id: "art-ok",
      name: "Teapot",
      holderBotId: "bot-alpha",
      history: [{ timestamp: now, botId: "bot-alpha", note: "Created" }],
    });
    await expect(
      store.transferArtifact({
        id: "art-ok",
        toBotId: NOTEBOOK_ID,
        timestamp: now + 1_000,
        note: "Must fail",
      }),
    ).rejects.toThrow(SocialRosterOnlyError);

    await expect(
      store.upsertGathering(makeGathering("g-nb-host", now, now + 60_000, { hostBotId: NOTEBOOK_ID })),
    ).rejects.toThrow(SocialRosterOnlyError);

    await expect(
      store.upsertGathering(
        makeGathering("g-nb-invitee", now, now + 60_000, {
          invitedBotIds: ["bot-beta", NOTEBOOK_ID],
        }),
      ),
    ).rejects.toThrow(SocialRosterOnlyError);

    // No daily encounter count was consumed by the rejected Notebook encounter.
    expect((await store.getDailyStatus(now)).count).toBe(0);

    // Seed a file directly containing Notebook in every entity type alongside valid bots.
    const mixedPair = formatRelationshipPairKey("bot-alpha", NOTEBOOK_ID);
    const validPair = formatRelationshipPairKey("bot-alpha", "bot-beta");
    const seededWithNotebook: OrganicSocialState = {
      schemaVersion: SOCIAL_STORE_SCHEMA_VERSION,
      dailyCap: 3,
      dailyCounts: { "2026-12-21": { count: 1, lastEncounterAt: now } },
      encounters: [
        makeEncounter("enc-valid", now),
        makeEncounter("enc-with-nb", now + 1_000, {
          participantIds: ["bot-alpha", NOTEBOOK_ID],
          lines: [
            { botId: "bot-alpha", text: "Hi" },
            { botId: NOTEBOOK_ID, text: "Private note" },
          ],
        }),
      ],
      bulletinPins: [
        makePin("pin-valid", now),
        makePin("pin-nb-disk", now + 1_000, { authorBotId: NOTEBOOK_ID }),
      ],
      relationshipTags: [
        {
          id: "tag-valid",
          pairKey: validPair.pairKey,
          botIds: validPair.botIds,
          tag: "co-builders",
          updatedAt: now,
        },
        {
          id: "tag-nb-disk",
          pairKey: mixedPair.pairKey,
          botIds: mixedPair.botIds,
          tag: "should-strip",
          updatedAt: now,
        },
      ],
      artifacts: [
        {
          id: "art-mixed-history",
          name: "Brass Bell",
          holderBotId: "bot-alpha",
          history: [
            { timestamp: now, botId: NOTEBOOK_ID, note: "Hidden entry" },
            { timestamp: now + 500, botId: "bot-alpha", note: "Visible entry" },
          ],
        },
        {
          id: "art-held-by-nb",
          name: "Private Key",
          holderBotId: NOTEBOOK_ID,
          history: [{ timestamp: now, botId: NOTEBOOK_ID, note: "Held privately" }],
        },
      ],
      gatherings: [
        makeGathering("g-valid-mixed-invitees", now, now + 60_000, {
          hostBotId: "bot-alpha",
          invitedBotIds: ["bot-beta", NOTEBOOK_ID],
        }),
        makeGathering("g-hosted-by-nb", now, now + 60_000, {
          hostBotId: NOTEBOOK_ID,
          invitedBotIds: ["bot-alpha"],
        }),
      ],
    };
    await writeFile(filePath, `${JSON.stringify(seededWithNotebook, null, 2)}\n`, "utf8");

    const filteredViaHelper = filterSocialStateForPrivacy(seededWithNotebook, ROSTER_ONLY);
    const filteredViaStore = await store.readAll();
    expect(filteredViaStore).toEqual(filteredViaHelper);

    // Zero occurrences of Notebook's ID remain anywhere in the filtered state.
    expect(JSON.stringify(filteredViaStore)).not.toContain(NOTEBOOK_ID);
    expect(filteredViaStore.encounters.map((e) => e.id)).toEqual(["enc-valid"]);
    expect(filteredViaStore.bulletinPins.map((p) => p.id)).toEqual(["pin-valid"]);
    expect(filteredViaStore.relationshipTags.map((t) => t.id)).toEqual(["tag-valid"]);
    expect(filteredViaStore.artifacts).toEqual([
      {
        id: "art-mixed-history",
        name: "Brass Bell",
        holderBotId: "bot-alpha",
        history: [{ timestamp: now + 500, botId: "bot-alpha", note: "Visible entry" }],
      },
    ]);
    expect(filteredViaStore.gatherings).toEqual([
      makeGathering("g-valid-mixed-invitees", now, now + 60_000, {
        hostBotId: "bot-alpha",
        invitedBotIds: ["bot-beta"],
      }),
    ]);

    // Transferring an artifact currently held by Notebook on disk is also rejected.
    const diskBeforeNbWrites = await readFile(filePath, "utf8");
    vi.mocked(writeFileAtomic).mockClear();

    await expect(
      store.transferArtifact({
        id: "art-held-by-nb",
        toBotId: "bot-alpha",
        timestamp: now + 2_000,
        note: "Should not touch Notebook artifact",
      }),
    ).rejects.toThrow(SocialRosterOnlyError);

    // Direct upsertArtifact cannot overwrite an existing artifact held by Notebook on disk.
    await expect(
      store.upsertArtifact({
        id: "art-held-by-nb",
        name: "Attempted Overwrite",
        holderBotId: "bot-alpha",
        history: [{ timestamp: now + 2_000, botId: "bot-alpha", note: "Should fail" }],
      }),
    ).rejects.toThrow(SocialRosterOnlyError);

    // Per-call rosterOnlyIds also guards upsertArtifact when store has no default rosterOnlyIds.
    const dynamicStore = createSocialStore(filePath);
    await expect(
      dynamicStore.upsertArtifact(
        {
          id: "art-held-by-nb",
          name: "Attempted Overwrite",
          holderBotId: "bot-alpha",
          history: [{ timestamp: now + 2_000, botId: "bot-alpha", note: "Should fail" }],
        },
        { rosterOnlyIds: ROSTER_ONLY },
      ),
    ).rejects.toThrow(SocialRosterOnlyError);

    // Direct upserts for pin, relationship tag, and gathering also cannot overwrite Notebook records.
    await expect(
      store.addBulletinPin(makePin("pin-nb-disk", now + 2_000, { authorBotId: "bot-alpha" })),
    ).rejects.toThrow(SocialRosterOnlyError);
    await expect(
      store.upsertRelationshipTag({
        id: "tag-nb-disk",
        botIds: ["bot-alpha", "bot-beta"],
        tag: "overwrite",
        updatedAt: now + 2_000,
      }),
    ).rejects.toThrow(SocialRosterOnlyError);
    await expect(
      store.upsertGathering(
        makeGathering("g-hosted-by-nb", now + 2_000, now + 120_000, { hostBotId: "bot-alpha" }),
        { nowMs: now + 2_000 },
      ),
    ).rejects.toThrow(SocialRosterOnlyError);

    expect(vi.mocked(writeFileAtomic)).not.toHaveBeenCalled();
    expect(await readFile(filePath, "utf8")).toBe(diskBeforeNbWrites);
  });

  it("recordEncounterWithTrace persists encounter and each trace type in a single atomic write", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "organic-social.json");
    const store = createSocialStore(filePath, { defaultDailyCap: 10, rosterOnlyIds: ROSTER_ONLY });
    const now = localMs(2026, 12, 21, 13, 0);

    // 1. Bulletin pin trace
    vi.mocked(writeFileAtomic).mockClear();
    const pinResult = await store.recordEncounterWithTrace(
      {
        encounter: makeEncounter("tx-enc-pin", now),
        trace: { kind: "pin", pin: makePin("tx-pin-1", now) },
      },
      { nowMs: now },
    );
    expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(1);
    expect(pinResult.encounter.trace).toEqual({ pinId: "tx-pin-1", type: "pin" });
    expect(pinResult.pin?.id).toBe("tx-pin-1");
    expect(pinResult.dailyStatus.count).toBe(1);

    // 2. Relationship tag trace
    const ts2 = now + MIN_SOCIAL_INTERVAL_MS;
    vi.mocked(writeFileAtomic).mockClear();
    const tagResult = await store.recordEncounterWithTrace(
      {
        encounter: makeEncounter("tx-enc-tag", ts2),
        trace: {
          kind: "relationshipTag",
          tag: {
            id: "tx-tag-1",
            botIds: ["bot-beta", "bot-alpha"],
            tag: "tea-friends",
            updatedAt: ts2,
          },
        },
      },
      { nowMs: ts2 },
    );
    expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(1);
    expect(tagResult.encounter.trace).toEqual({
      pairKey: "bot-alpha::bot-beta",
      tagId: "tx-tag-1",
      type: "relationshipTag",
    });
    expect(tagResult.relationshipTag?.pairKey).toBe("bot-alpha::bot-beta");
    expect(tagResult.dailyStatus.count).toBe(2);

    // 3. passArtifact create trace
    const ts3 = now + MIN_SOCIAL_INTERVAL_MS * 2;
    vi.mocked(writeFileAtomic).mockClear();
    const createArtResult = await store.recordEncounterWithTrace(
      {
        encounter: makeEncounter("tx-enc-art-create", ts3),
        trace: {
          kind: "passArtifact",
          id: "tx-art-1",
          name: "Pocket Watch",
          toBotId: "bot-beta",
          timestamp: ts3,
          note: "Found in the courtyard",
        },
      },
      { nowMs: ts3 },
    );
    expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(1);
    expect(createArtResult.encounter.trace).toEqual({
      artifactId: "tx-art-1",
      toBotId: "bot-beta",
      type: "passArtifact",
    });
    expect(createArtResult.artifact).toMatchObject({
      id: "tx-art-1",
      name: "Pocket Watch",
      holderBotId: "bot-beta",
    });
    expect(createArtResult.dailyStatus.count).toBe(3);

    // 4. passArtifact transfer trace
    const ts4 = now + MIN_SOCIAL_INTERVAL_MS * 3;
    vi.mocked(writeFileAtomic).mockClear();
    const transferArtResult = await store.recordEncounterWithTrace(
      {
        encounter: makeEncounter("tx-enc-art-transfer", ts4),
        trace: {
          kind: "passArtifact",
          id: "tx-art-1",
          toBotId: "bot-alpha",
          timestamp: ts4,
          note: "Returned after tea",
        },
      },
      { nowMs: ts4 },
    );
    expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(1);
    expect(transferArtResult.encounter.trace).toEqual({
      artifactId: "tx-art-1",
      toBotId: "bot-alpha",
      type: "passArtifact",
    });
    expect(transferArtResult.artifact?.holderBotId).toBe("bot-alpha");
    expect(transferArtResult.artifact?.history).toHaveLength(2);
    expect(transferArtResult.dailyStatus.count).toBe(4);

    // 5. Gathering trace
    const ts5 = now + MIN_SOCIAL_INTERVAL_MS * 4;
    vi.mocked(writeFileAtomic).mockClear();
    const gatheringResult = await store.recordEncounterWithTrace(
      {
        encounter: makeEncounter("tx-enc-gathering", ts5),
        trace: {
          kind: "gathering",
          gathering: makeGathering("tx-gath-1", ts5, ts5 + 60_000),
        },
      },
      { nowMs: ts5 },
    );
    expect(vi.mocked(writeFileAtomic)).toHaveBeenCalledTimes(1);
    expect(gatheringResult.encounter.trace).toEqual({
      gatheringId: "tx-gath-1",
      regionLabel: "Courtyard",
      type: "gathering",
    });
    expect(gatheringResult.gathering?.id).toBe("tx-gath-1");
    expect(gatheringResult.dailyStatus.count).toBe(5);

    const persisted = await createSocialStore(filePath).readAll();
    expect(persisted.encounters).toHaveLength(5);
    expect(persisted.bulletinPins).toHaveLength(1);
    expect(persisted.relationshipTags).toHaveLength(1);
    expect(persisted.artifacts).toHaveLength(1);
    expect(persisted.gatherings).toHaveLength(1);
    expect(persisted.dailyCounts["2026-12-21"]?.count).toBe(5);
  });

  it("recordEncounterWithTrace writes nothing and consumes no daily quota when any trace or encounter invariant fails", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "organic-social.json");
    const now = localMs(2026, 12, 21, 14, 0);
    const seeded: OrganicSocialState = {
      schemaVersion: SOCIAL_STORE_SCHEMA_VERSION,
      dailyCap: 2,
      dailyCounts: { "2026-12-21": { count: 1, lastEncounterAt: now - MIN_SOCIAL_INTERVAL_MS } },
      encounters: [makeEncounter("enc-already-saved", now - MIN_SOCIAL_INTERVAL_MS)],
      bulletinPins: [],
      relationshipTags: [],
      artifacts: [
        {
          id: "art-nb-secret",
          name: "Private Notebook Key",
          holderBotId: NOTEBOOK_ID,
          history: [{ timestamp: now - MIN_SOCIAL_INTERVAL_MS, botId: NOTEBOOK_ID, note: "Private" }],
        },
      ],
      gatherings: [],
    };
    await writeFile(filePath, `${JSON.stringify(seeded, null, 2)}\n`, "utf8");
    const diskBefore = await readFile(filePath, "utf8");
    const store = createSocialStore(filePath, { rosterOnlyIds: ROSTER_ONLY });

    vi.mocked(writeFileAtomic).mockClear();

    // 1. passArtifact with name targeting a rosterOnly-held artifact on disk -> SocialRosterOnlyError
    await expect(
      store.recordEncounterWithTrace(
        {
          encounter: makeEncounter("enc-fail-nb-art-with-name", now),
          trace: {
            kind: "passArtifact",
            id: "art-nb-secret",
            name: "Spoofed Name",
            toBotId: "bot-alpha",
            timestamp: now,
            note: "Attempt overwrite",
          },
        },
        { nowMs: now },
      ),
    ).rejects.toThrow(SocialRosterOnlyError);

    // 2. passArtifact without name targeting an unknown artifact id -> SocialValidationError
    await expect(
      store.recordEncounterWithTrace(
        {
          encounter: makeEncounter("enc-fail-unknown-art", now),
          trace: {
            kind: "passArtifact",
            id: "art-does-not-exist",
            toBotId: "bot-alpha",
            timestamp: now,
            note: "Missing",
          },
        },
        { nowMs: now },
      ),
    ).rejects.toThrow(SocialValidationError);

    // 3. Expired gathering trace -> SocialValidationError
    await expect(
      store.recordEncounterWithTrace(
        {
          encounter: makeEncounter("enc-fail-expired-gath", now),
          trace: {
            kind: "gathering",
            gathering: makeGathering("g-expired", now - 20_000, now - 1_000),
          },
        },
        { nowMs: now },
      ),
    ).rejects.toThrow(SocialValidationError);

    // 4. Duplicate encounter id paired with a valid pin trace -> SocialValidationError, pin NOT persisted
    await expect(
      store.recordEncounterWithTrace(
        {
          encounter: makeEncounter("enc-already-saved", now),
          trace: { kind: "pin", pin: makePin("pin-should-not-write", now) },
        },
        { nowMs: now },
      ),
    ).rejects.toThrow(SocialValidationError);

    expect(vi.mocked(writeFileAtomic)).not.toHaveBeenCalled();
    expect(await readFile(filePath, "utf8")).toBe(diskBefore);
    expect((await store.getDailyStatus(now)).count).toBe(1);

    // Fill the remaining daily slot, then verify cap failure also rolls back trace writes.
    await store.recordEncounterWithTrace(
      { encounter: makeEncounter("enc-slot-2", now + 1_000) },
      { nowMs: now + 1_000 },
    );
    const diskAtCap = await readFile(filePath, "utf8");
    vi.mocked(writeFileAtomic).mockClear();

    await expect(
      store.recordEncounterWithTrace(
        {
          encounter: makeEncounter("enc-over-cap", now + 2_000),
          trace: { kind: "pin", pin: makePin("pin-over-cap", now + 2_000) },
        },
        { nowMs: now + 2_000 },
      ),
    ).rejects.toThrow(SocialDailyCapError);

    expect(vi.mocked(writeFileAtomic)).not.toHaveBeenCalled();
    expect(await readFile(filePath, "utf8")).toBe(diskAtCap);
  });

  it("fails loudly with SocialValidationError on malformed files and invalid inputs", async () => {
    const dir = await makeTempDir();
    const now = localMs(2026, 12, 21, 10, 0);

    const badJsonPath = join(dir, "bad-json.json");
    await writeFile(badJsonPath, "{broken", "utf8");
    await expect(createSocialStore(badJsonPath).readAll()).rejects.toThrow(SocialValidationError);

    const badSchemaPath = join(dir, "bad-schema.json");
    await writeFile(
      badSchemaPath,
      JSON.stringify({
        schemaVersion: 2,
        dailyCap: 3,
        dailyCounts: {},
        encounters: [],
        bulletinPins: [],
        relationshipTags: [],
        artifacts: [],
        gatherings: [],
      }),
      "utf8",
    );
    await expect(createSocialStore(badSchemaPath).readAll()).rejects.toThrow(SocialValidationError);

    const badDatePath = join(dir, "bad-date.json");
    await writeFile(
      badDatePath,
      JSON.stringify({
        schemaVersion: 1,
        dailyCap: 3,
        dailyCounts: { "2026-02-30": { count: 1, lastEncounterAt: now } },
        encounters: [],
        bulletinPins: [],
        relationshipTags: [],
        artifacts: [],
        gatherings: [],
      }),
      "utf8",
    );
    await expect(createSocialStore(badDatePath).readAll()).rejects.toThrow(SocialValidationError);

    const store = createSocialStore(join(dir, "valid.json"));

    // Encounter validations: line count, line length, unknown speaker, duplicate participant.
    await expect(
      store.recordEncounter(
        makeEncounter("enc-too-many-lines", now, {
          lines: Array.from({ length: MAX_ENCOUNTER_LINES + 1 }, () => ({
            botId: "bot-alpha",
            text: "Hi",
          })),
        }),
      ),
    ).rejects.toThrow(SocialValidationError);

    await expect(
      store.recordEncounter(
        makeEncounter("enc-long-line", now, {
          lines: [{ botId: "bot-alpha", text: "x".repeat(MAX_ENCOUNTER_LINE_LENGTH + 1) }],
        }),
      ),
    ).rejects.toThrow(SocialValidationError);

    await expect(
      store.recordEncounter(
        makeEncounter("enc-outsider", now, {
          lines: [{ botId: "bot-gamma", text: "Not a participant" }],
        }),
      ),
    ).rejects.toThrow(SocialValidationError);

    // Bulletin pin length
    await expect(
      store.addBulletinPin(
        makePin("pin-long", now, { text: "p".repeat(MAX_BULLETIN_PIN_LENGTH + 1) }),
      ),
    ).rejects.toThrow(SocialValidationError);

    // Relationship tag self-pair and length
    await expect(
      store.upsertRelationshipTag({
        id: "rel-self",
        botIds: ["bot-alpha", "bot-alpha"],
        tag: "self",
        updatedAt: now,
      }),
    ).rejects.toThrow(SocialValidationError);

    await expect(
      store.upsertRelationshipTag({
        id: "rel-long",
        botIds: ["bot-alpha", "bot-beta"],
        tag: "t".repeat(MAX_RELATIONSHIP_TAG_LENGTH + 1),
        updatedAt: now,
      }),
    ).rejects.toThrow(SocialValidationError);

    // Gathering invalid expiry
    await expect(
      store.upsertGathering(makeGathering("g-bad-expiry", now, now)),
    ).rejects.toThrow(SocialValidationError);

    // Duplicate encounter id does not double-count
    await store.recordEncounter(makeEncounter("enc-dup", now));
    await expect(store.recordEncounter(makeEncounter("enc-dup", now + 1_000))).rejects.toThrow(
      SocialValidationError,
    );
    expect((await store.getDailyStatus(now)).count).toBe(1);
  });

  it("supports dailyCap 0..288, rejects out-of-range caps, and enforces 5-minute spacing between consecutive encounters", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "organic-social.json");
    const dayStart = localMs(2026, 12, 21, 10, 0);

    expect(MIN_SOCIAL_DAILY_CAP).toBe(0);
    expect(MAX_SOCIAL_DAILY_CAP).toBe(288);
    expect(MIN_SOCIAL_INTERVAL_MS).toBe(300_000);

    // Reject out-of-range caps on creation and setDailyCap.
    expect(() => createSocialStore(filePath, { defaultDailyCap: -1 })).toThrow(
      SocialValidationError,
    );
    expect(() => createSocialStore(filePath, { defaultDailyCap: 289 })).toThrow(
      SocialValidationError,
    );
    expect(() => createSocialStore(filePath, { defaultDailyCap: 3.5 })).toThrow(
      SocialValidationError,
    );

    // dailyCap = 0 disables social encounters immediately.
    const disabledStore = createSocialStore(filePath, { defaultDailyCap: 0 });
    expect(await disabledStore.getDailyStatus(dayStart)).toEqual({
      dateKey: "2026-12-21",
      count: 0,
      dailyCap: 0,
      remaining: 0,
      lastEncounterAt: null,
      capReached: true,
    });
    await expect(
      disabledStore.recordEncounter(makeEncounter("enc-zero-cap", dayStart)),
    ).rejects.toThrow(SocialDailyCapError);
    await expect(readFile(filePath, "utf8")).rejects.toThrow();

    // dailyCap = 288 is allowed, while 289 and -1 are rejected.
    const maxStore = createSocialStore(filePath, { defaultDailyCap: MAX_SOCIAL_DAILY_CAP });
    await expect(maxStore.setDailyCap(289)).rejects.toThrow(SocialValidationError);
    await expect(maxStore.setDailyCap(-1)).rejects.toThrow(SocialValidationError);
    expect(await maxStore.setDailyCap(MAX_SOCIAL_DAILY_CAP)).toBe(288);

    // Record encounter 1 at 10:00:00.
    await maxStore.recordEncounter(makeEncounter("spaced-1", dayStart));

    // Attempt encounter 2 at 10:04:59 (299s later) -> rejected with SocialMinIntervalError, disk unchanged.
    const diskAfterFirst = await readFile(filePath, "utf8");
    let caughtInterval: unknown;
    try {
      await maxStore.recordEncounter(
        makeEncounter("spaced-too-soon", dayStart + MIN_SOCIAL_INTERVAL_MS - 1_000),
      );
    } catch (error) {
      caughtInterval = error;
    }
    expect(caughtInterval).toBeInstanceOf(SocialMinIntervalError);
    if (caughtInterval instanceof SocialMinIntervalError) {
      expect(caughtInterval.lastEncounterAt).toBe(dayStart);
      expect(caughtInterval.minIntervalMs).toBe(MIN_SOCIAL_INTERVAL_MS);
      expect(caughtInterval.retryAfterMs).toBe(1_000);
    }
    expect(await readFile(filePath, "utf8")).toBe(diskAfterFirst);

    // Exact 5-minute boundary (10:05:00) succeeds.
    await maxStore.recordEncounter(
      makeEncounter("spaced-2", dayStart + MIN_SOCIAL_INTERVAL_MS),
    );
    expect((await maxStore.getDailyStatus(dayStart + MIN_SOCIAL_INTERVAL_MS)).count).toBe(2);

    // Cross-midnight 5-minute spacing is also enforced.
    const lateDay1 = localMs(2026, 12, 21, 23, 58);
    const earlyDay2TooSoon = localMs(2026, 12, 22, 0, 1);
    const earlyDay2Ok = localMs(2026, 12, 22, 0, 3);

    await maxStore.recordEncounter(makeEncounter("late-d1", lateDay1));
    await expect(
      maxStore.recordEncounter(makeEncounter("early-d2-too-soon", earlyDay2TooSoon)),
    ).rejects.toThrow(SocialMinIntervalError);
    await maxStore.recordEncounter(makeEncounter("early-d2-ok", earlyDay2Ok));
    expect((await maxStore.getDailyStatus(earlyDay2Ok)).count).toBe(1);

    // When dailyCap is lowered to 0, SocialDailyCapError takes precedence over interval checks.
    await maxStore.setDailyCap(0);
    await expect(
      maxStore.recordEncounter(makeEncounter("blocked-by-zero", earlyDay2Ok + 1_000)),
    ).rejects.toThrow(SocialDailyCapError);
  });
});
