import { execFile, type ChildProcess } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDirTracker, writeSlice } from "../../test/support/feedFixtures.ts";
import { isRecord } from "../shared/isRecord.ts";
import {
  FLOOR_MATERIALS,
  ITEM_CATALOG,
  WALL_EDGE_STYLES,
  WALL_PALETTE_KEYS,
} from "../world/rooms.ts";
import { PAINTABLE_FLOOR_KINDS } from "../world/townEdits.ts";
import { MAX_TOWN_SIDE } from "../world/townSpec.ts";
import { startServer, type RunningServer } from "./server.ts";

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const BUILD_BIN_PATH = join(REPO_ROOT, "bin", "bot-world-build");

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-organic-actions-");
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

interface OrganicHarness {
  readonly server: RunningServer;
  readonly dir: string;
  readonly cacheDir: string;
  readonly sessionsDir: string;
  readonly jobsDir: string;
  readonly townFile: string;
  readonly avatarsFile: string;
  readonly personasFile: string;
  readonly buildLogFile: string;
  readonly ownershipFile: string;
  readonly configFile: string;
  readonly localConfigFile: string;
  readonly restart: () => Promise<RunningServer>;
}

async function createOrganicHarness(options?: {
  readonly mode?: "classic" | "organic";
  readonly withRoster?: boolean;
}): Promise<OrganicHarness> {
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
  const configFile = join(dir, "bot-world.config.json");
  const localConfigFile = join(dir, "bot-world.local.json");

  await mkdir(cacheDir, { recursive: true });
  await mkdir(sessionsDir, { recursive: true });
  await writeFile(
    configFile,
    JSON.stringify({ privacy: { rosterOnly: ["bot-notebook"] } }),
    "utf8",
  );

  const now = Date.now();
  await writeFile(
    join(sessionsDir, "sess.running.json"),
    JSON.stringify({ heartbeatAtMs: now }),
    "utf8",
  );

  if (options?.withRoster !== false) {
    await writeSlice(cacheDir, "sand.client.slice.account.acct-org.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [
          { id: "bot-alpha", name: "Alpha", lastActivityAt: now - 5_000 },
          { id: "bot-beta", name: "Beta", lastActivityAt: now - 10_000 },
          { id: "bot-notebook", name: "Notebook", lastActivityAt: now - 15_000 },
        ],
      },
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
      configFile,
      localConfigFile,
      pollMs: 5000,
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
    cacheDir,
    sessionsDir,
    jobsDir,
    townFile,
    avatarsFile,
    personasFile,
    buildLogFile,
    ownershipFile,
    configFile,
    localConfigFile,
    restart: async () => {
      await server.stop();
      server = await start();
      return server;
    },
  };
}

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

async function postActions(
  url: string,
  body: unknown,
): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
  const res = await fetch(`${url}/api/organic/actions`, {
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

describe("organic builder API and bin/bot-world-build", () => {
  it("serves GET /api/organic/catalog with paintable floors, materials, wall styles/palettes, and all 37 items, and rejects classic mode", async () => {
    const organic = await createOrganicHarness({ mode: "organic" });
    const res = await fetch(`${organic.server.url}/api/organic/catalog`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const catalog = expectRecord(await res.json());
    const paintableFloors = expectArray(catalog.paintableFloors).map(expectRecord);
    const items = expectArray(catalog.items).map(expectRecord);

    expect(catalog.maxTownSide).toBe(MAX_TOWN_SIDE);
    expect(paintableFloors.map((f) => f.kind)).toEqual(
      PAINTABLE_FLOOR_KINDS.map((f) => f.kind),
    );
    expect(catalog.floorMaterials).toEqual([...FLOOR_MATERIALS]);
    expect(catalog.wallStyles).toEqual([...WALL_EDGE_STYLES]);
    expect(catalog.wallPalettes).toEqual([...WALL_PALETTE_KEYS]);
    expect(items).toHaveLength(37);
    expect(items.length).toBe(Object.keys(ITEM_CATALOG).length);

    const desk = items.find((item) => item.kind === "desk");
    expect(desk).toMatchObject({
      kind: "desk",
      surface: "indoor",
      footprint: { width: 1, height: 1 },
      role: "work",
    });
    const fountain = items.find((item) => item.kind === "fountain");
    expect(fountain).toMatchObject({
      kind: "fountain",
      surface: "outdoor",
      footprint: { width: 2, height: 2 },
      role: "rest",
    });
    const tree = items.find((item) => item.kind === "tree");
    expect(tree).toMatchObject({
      kind: "tree",
      surface: "outdoor-no-path",
      footprint: { width: 1, height: 1 },
      role: null,
    });

    const headRes = await fetch(`${organic.server.url}/api/organic/catalog`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");

    const badMethod = await fetch(`${organic.server.url}/api/organic/catalog`, { method: "POST" });
    expect(badMethod.status).toBe(405);
    expect(badMethod.headers.get("allow")).toBe("GET, HEAD");

    // Classic mode refuses all /api/organic/* routes with 409.
    const classic = await createOrganicHarness({ mode: "classic" });
    expect((await fetch(`${classic.server.url}/api/organic/catalog`)).status).toBe(409);
    expect((await fetch(`${classic.server.url}/api/organic/summary`)).status).toBe(409);
    const classicPost = await postActions(classic.server.url, {
      botId: "bot-alpha",
      reason: "Should fail in classic",
      actions: [{ type: "path", x: 1, y: 1, on: true }],
    });
    expect(classicPost.status).toBe(409);
  });

  it("applies a multi-step build atomically, persists across restarts, updates summary, and records build-log entries", async () => {
    const harness = await createOrganicHarness();

    // Blank organic summary before any builds.
    const initialSummaryRes = await fetch(`${harness.server.url}/api/organic/summary`);
    expect(initialSummaryRes.status).toBe(200);
    expect(await initialSummaryRes.json()).toMatchObject({
      mode: "organic",
      dimensions: { cols: 24, rows: 24, maxSide: 256 },
      revision: 0,
      townSource: "default",
      counts: { floors: 0, items: 0, regions: 0, wallEdges: 0, doors: 0 },
      regions: [],
      items: [],
      personas: {},
      recentBuildLog: [],
    });

    // Step 1: Alpha builds a studio room with floorRect, floor, floorLook, path, wallLook,
    // partition, two doors, placed & assigned items, custom region, persona, and avatar.
    const buildRes = await postActions(harness.server.url, {
      botId: "bot-alpha",
      reason: "Build Alpha's starter studio and garden path",
      persona: {
        title: "Studio Architect",
        bio: "Builds bright wood-floored studios.",
        criteria: "Clean light, open paths, clear signage.",
      },
      avatar: {
        race: "human",
        sex: "female",
        height: "medium",
        build: "slim",
        hair: "brown",
        skin: "fair",
        clothing: "teal",
      },
      actions: [
        { type: "floorRect", x: 2, y: 2, width: 6, height: 5, kind: "house-wood" },
        { type: "floor", x: 2, y: 2, kind: "kitchen-tile" },
        { type: "floorLook", x: 3, y: 3, material: "wood", color: "#8c6239" },
        { type: "door", x: 4, y: 6, edge: "south", open: true },
        { type: "partition", x: 5, y: 2, edge: "west", present: true },
        { type: "partition", x: 5, y: 3, edge: "west", present: true },
        { type: "partition", x: 5, y: 4, edge: "west", present: true },
        { type: "partition", x: 5, y: 5, edge: "west", present: true },
        { type: "partition", x: 5, y: 6, edge: "west", present: true },
        { type: "door", x: 5, y: 4, edge: "west", open: true },
        { type: "wallLook", x: 3, y: 2, edge: "north", style: "window", palette: "cafe" },
        { type: "wall", x: 10, y: 2, edge: "north", present: true, kind: "shell", style: "window", palette: "office" },
        { type: "path", x: 4, y: 7, on: true },
        { type: "placeItem", kind: "desk", x: 3, y: 2, facing: "west", assignedBotId: "bot-alpha" },
        { type: "placeItem", kind: "sofa", x: 6, y: 2, facing: "south" },
        { type: "placeItem", kind: "tree", x: 12, y: 12 },
        { type: "addRegion", id: "alpha-studio", label: "Alpha Studio", rect: { x: 2, y: 2, width: 6, height: 5 } },
      ],
    });

    expect(buildRes.status).toBe(200);
    expect(buildRes.body).toMatchObject({
      ok: true,
      revision: 1,
      dimensions: { cols: 24, rows: 24 },
      createdItemIds: ["desk-3-2", "sofa-6-2", "tree-12-12"],
      createdRegionIds: ["alpha-studio"],
      persona: {
        title: "Studio Architect",
        bio: "Builds bright wood-floored studios.",
        criteria: "Clean light, open paths, clear signage.",
        updatedAt: expect.any(Number),
      },
      avatar: {
        race: "human",
        sex: "female",
        height: "medium",
        build: "slim",
        hair: "brown",
        skin: "fair",
        clothing: "teal",
      },
      buildLogEntry: {
        botId: "bot-alpha",
        action: "batch",
        reason: "Build Alpha's starter studio and garden path",
        revision: 1,
        timestamp: expect.any(Number),
      },
    });

    // Step 2: Alpha rotates the sofa, reassigns the desk to null, removes the tree, and removes/re-adds region.
    const step2Res = await postActions(harness.server.url, {
      botId: "bot-alpha",
      reason: "Rearrange studio furniture and clear outer tree",
      actions: [
        { type: "rotateItem", itemId: "sofa-6-2" },
        { type: "assignItem", itemId: "desk-3-2", assignedBotId: null },
        { type: "removeItem", itemId: "tree-12-12" },
        { type: "removeRegion", regionId: "alpha-studio" },
        { type: "addRegion", id: "alpha-hall", label: "Alpha Hall", rect: { x: 2, y: 2, width: 6, height: 5 } },
      ],
    });
    expect(step2Res.status).toBe(200);
    expect(step2Res.body.revision).toBe(2);

    // Inspect GET /api/organic/summary.
    const summaryRes = await fetch(`${harness.server.url}/api/organic/summary`);
    expect(summaryRes.status).toBe(200);
    const summary = expectRecord(await summaryRes.json());
    const summaryItems = expectArray(summary.items).map(expectRecord);
    const summaryLog = expectArray(summary.recentBuildLog).map(expectRecord);

    expect(summary).toMatchObject({
      dimensions: { cols: 24, rows: 24 },
      revision: 2,
      counts: {
        floors: 31, // 6x5 room + 1 path tile
        floorsByKind: {
          "house-wood": 29,
          "kitchen-tile": 1,
          path: 1,
        },
        items: 2, // desk + sofa (tree removed)
        itemsByKind: { desk: 1, sofa: 1 },
        regions: 1,
      },
      regions: [
        {
          id: "alpha-hall",
          label: "Alpha Hall",
          rect: { x: 2, y: 2, width: 6, height: 5 },
          ownerBotId: "bot-alpha",
          ownerName: "Alpha",
        },
      ],
      ownership: {
        claimedItemCount: 2,
        claimedRegionCount: 1,
        byBot: {
          "bot-alpha": {
            name: "Alpha",
            itemCount: 2,
          },
        },
      },
      personas: {
        "bot-alpha": { title: "Studio Architect" },
      },
    });
    const sofaItem = summaryItems.find((item) => item.id === "sofa-6-2");
    expect(sofaItem?.facing).toBe("west");
    const deskItem = summaryItems.find((item) => item.id === "desk-3-2");
    expect(deskItem?.assignedBotId).toBeUndefined();
    expect(summaryLog).toHaveLength(2);
    expect(summaryLog[0]).toMatchObject({
      botId: "bot-alpha",
      reason: "Build Alpha's starter studio and garden path",
    });
    expect(summaryLog[1]).toMatchObject({
      botId: "bot-alpha",
      reason: "Rearrange studio furniture and clear outer tree",
    });

    // Persists across restart and build-log file matches.
    await harness.restart();
    const afterRestartSummary: unknown = await (
      await fetch(`${harness.server.url}/api/organic/summary`)
    ).json();
    expect(afterRestartSummary).toMatchObject({
      counts: { floors: 31, items: 2, regions: 1 },
      personas: { "bot-alpha": { title: "Studio Architect" } },
    });
    const diskLog = expectArray(JSON.parse(await readFile(harness.buildLogFile, "utf8")));
    expect(diskLog).toHaveLength(2);
  });

  it("enforces ownership protection with 409 naming the owner unless allowShared: true, and leaves files untouched on failure", async () => {
    const harness = await createOrganicHarness();

    // Alpha claims a small room, a desk, and a labeled garden region.
    const setupRes = await postActions(harness.server.url, {
      botId: "bot-alpha",
      reason: "Alpha claims room and garden",
      actions: [
        { type: "floorRect", x: 2, y: 2, width: 4, height: 4, kind: "house-wood" },
        { type: "door", x: 3, y: 5, edge: "south", open: true },
        { type: "placeItem", kind: "desk", x: 3, y: 2 },
        { type: "addRegion", id: "alpha-garden", label: "Alpha Garden", rect: { x: 10, y: 10, width: 4, height: 4 } },
      ],
    });
    expect(setupRes.status).toBe(200);

    const townBefore = await readFile(harness.townFile, "utf8");
    const ownershipBefore = await readFile(harness.ownershipFile, "utf8");
    const logBefore = await readFile(harness.buildLogFile, "utf8");

    // 1. Beta tries to repaint Alpha's tile -> 409 naming Alpha.
    const tileConflict = await postActions(harness.server.url, {
      botId: "bot-beta",
      reason: "Overwrite Alpha's floor",
      actions: [{ type: "floor", x: 2, y: 2, kind: "office-carpet" }],
    });
    expect(tileConflict.status).toBe(409);
    expect(tileConflict.body).toMatchObject({
      ownerBotId: "bot-alpha",
      ownerName: "Alpha",
    });
    expect(String(tileConflict.body.error)).toContain("Alpha");

    // 2. Beta tries to remove Alpha's desk -> 409 naming Alpha.
    const itemConflict = await postActions(harness.server.url, {
      botId: "bot-beta",
      reason: "Delete Alpha's desk",
      actions: [{ type: "removeItem", itemId: "desk-3-2" }],
    });
    expect(itemConflict.status).toBe(409);
    expect(itemConflict.body.ownerBotId).toBe("bot-alpha");
    expect(String(itemConflict.body.error)).toContain("Alpha");

    // 3. Beta tries to paint inside Alpha's claimed grass region -> 409 naming Alpha.
    const insideRegionConflict = await postActions(harness.server.url, {
      botId: "bot-beta",
      reason: "Plant tree in Alpha's garden",
      actions: [{ type: "placeItem", kind: "tree", x: 11, y: 11 }],
    });
    expect(insideRegionConflict.status).toBe(409);
    expect(insideRegionConflict.body.ownerBotId).toBe("bot-alpha");
    expect(String(insideRegionConflict.body.error)).toContain("Alpha");

    // 4. Beta tries to remove Alpha's region -> 409 naming Alpha.
    const removeRegionConflict = await postActions(harness.server.url, {
      botId: "bot-beta",
      reason: "Remove Alpha's garden label",
      actions: [{ type: "removeRegion", regionId: "alpha-garden" }],
    });
    expect(removeRegionConflict.status).toBe(409);
    expect(removeRegionConflict.body.ownerBotId).toBe("bot-alpha");

    // 5. Beta tries to close Alpha's door -> 409 naming Alpha.
    const doorConflict = await postActions(harness.server.url, {
      botId: "bot-beta",
      reason: "Close Alpha's door",
      actions: [{ type: "door", x: 3, y: 5, edge: "south", open: false }],
    });
    expect(doorConflict.status).toBe(409);
    expect(doorConflict.body.ownerBotId).toBe("bot-alpha");

    // None of the 409 conflicts wrote anything to disk.
    expect(await readFile(harness.townFile, "utf8")).toBe(townBefore);
    expect(await readFile(harness.ownershipFile, "utf8")).toBe(ownershipBefore);
    expect(await readFile(harness.buildLogFile, "utf8")).toBe(logBefore);

    // With allowShared: true, Beta can update Alpha's floor and plant a tree in Alpha's garden
    // without stealing Alpha's existing tile/region ownership.
    const sharedRes = await postActions(harness.server.url, {
      botId: "bot-beta",
      reason: "Add shared decoration with consent",
      actions: [
        { type: "floorLook", x: 2, y: 2, material: "wood", color: "#7d583e", allowShared: true },
        { type: "placeItem", kind: "tree", x: 11, y: 11, allowShared: true },
      ],
    });
    expect(sharedRes.status).toBe(200);

    const ownershipAfter = expectRecord(JSON.parse(await readFile(harness.ownershipFile, "utf8")));
    expect(ownershipAfter).toMatchObject({
      tiles: { "2,2": "bot-alpha" },
      regions: { "alpha-garden": "bot-alpha" },
      items: { "tree-11-11": "bot-beta" },
    });
  });

  it("rejects walkability and validation failures with 422 and clear text without writing any files", async () => {
    const harness = await createOrganicHarness();

    // Sealed indoor room with no door -> 422 walkability error, no files created.
    const sealedRes = await postActions(harness.server.url, {
      botId: "bot-alpha",
      reason: "Room without door",
      persona: {
        title: "Should Not Persist",
        bio: "Atomic rollback test",
        criteria: "Never write on 422",
      },
      actions: [{ type: "floorRect", x: 4, y: 4, width: 4, height: 4, kind: "house-wood" }],
    });
    expect(sealedRes.status).toBe(422);
    expect(sealedRes.body.code).toBe("unreachable");
    expect(String(sealedRes.body.error)).toMatch(/unable to reach/i);

    // Verify atomic no-writes: town, ownership, persona, and build-log files do not exist.
    await expect(stat(harness.townFile)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(harness.ownershipFile)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(harness.personasFile)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(harness.buildLogFile)).rejects.toMatchObject({ code: "ENOENT" });

    // Indoor item on grass -> 422.
    const wrongFloorRes = await postActions(harness.server.url, {
      botId: "bot-alpha",
      reason: "Desk on grass",
      actions: [{ type: "placeItem", kind: "desk", x: 5, y: 5 }],
    });
    expect(wrongFloorRes.status).toBe(422);
    expect(wrongFloorRes.body.code).toBe("invalid-item-floor");
    expect(String(wrongFloorRes.body.error)).toMatch(/can't sit on this floor/i);

    // Partition splitting a valid room without a door -> 422.
    const validRoom = await postActions(harness.server.url, {
      botId: "bot-alpha",
      reason: "Build valid 4x3 room",
      actions: [
        { type: "floorRect", x: 4, y: 4, width: 4, height: 3, kind: "house-wood" },
        { type: "door", x: 5, y: 6, edge: "south", open: true },
      ],
    });
    expect(validRoom.status).toBe(200);
    const townBeforeSplit = await readFile(harness.townFile, "utf8");

    const sealedSplit = await postActions(harness.server.url, {
      botId: "bot-alpha",
      reason: "Seal off east half",
      actions: [
        { type: "partition", x: 6, y: 4, edge: "west", present: true },
        { type: "partition", x: 6, y: 5, edge: "west", present: true },
        { type: "partition", x: 6, y: 6, edge: "west", present: true },
      ],
    });
    expect(sealedSplit.status).toBe(422);
    expect(sealedSplit.body.code).toBe("unreachable");
    expect(await readFile(harness.townFile, "utf8")).toBe(townBeforeSplit);
  });

  it("shifts town geometry and ownership on N/W/all expansion and enforces the 256x256 limit", async () => {
    const harness = await createOrganicHarness();

    // Alpha claims a 3x3 room at (2, 2)..(4, 4) with a door at (3, 4) south.
    const buildRes = await postActions(harness.server.url, {
      botId: "bot-alpha",
      reason: "Alpha starter room before expand",
      actions: [
        { type: "floorRect", x: 2, y: 2, width: 3, height: 3, kind: "office-carpet" },
        { type: "door", x: 3, y: 4, edge: "south", open: true },
        { type: "addRegion", id: "alpha-base", label: "Alpha Base", rect: { x: 2, y: 2, width: 3, height: 3 } },
      ],
    });
    expect(buildRes.status).toBe(200);

    // Beta expands N by 5 and W by 4 (total shift dx=4, dy=5 -> 28x29).
    const expandRes = await postActions(harness.server.url, {
      botId: "bot-beta",
      reason: "Expand north and west for Beta's district",
      actions: [
        { type: "expand", direction: "N", amount: 5 },
        { type: "expand", direction: "W", amount: 4 },
      ],
    });
    expect(expandRes.status).toBe(200);
    expect(expandRes.body.dimensions).toEqual({ cols: 28, rows: 29 });

    // Alpha's room and ownership moved to (6, 7)..(8, 9):
    // Beta is blocked (409) at the new shifted coordinate (6, 7)...
    const shiftedConflict = await postActions(harness.server.url, {
      botId: "bot-beta",
      reason: "Try editing shifted Alpha tile",
      actions: [{ type: "floor", x: 6, y: 7, kind: "cafe-tile" }],
    });
    expect(shiftedConflict.status).toBe(409);
    expect(shiftedConflict.body.ownerBotId).toBe("bot-alpha");

    // ...and Beta is ALLOWED to build at the vacated original (2, 2) tile!
    const newlyOpened = await postActions(harness.server.url, {
      botId: "bot-beta",
      reason: "Build in newly added northwest corner",
      actions: [{ type: "path", x: 2, y: 2, on: true }],
    });
    expect(newlyOpened.status).toBe(200);

    // Expand up to 256x256 via multiple expands, then verify exceeding 256 returns 422.
    const growActions: { readonly type: "expand"; readonly direction: "E" | "S"; readonly amount: number }[] = [
      { type: "expand", direction: "E", amount: 50 },
      { type: "expand", direction: "E", amount: 50 },
      { type: "expand", direction: "E", amount: 50 },
      { type: "expand", direction: "E", amount: 50 },
      { type: "expand", direction: "E", amount: 28 }, // 28 + 228 = 256
      { type: "expand", direction: "S", amount: 50 },
      { type: "expand", direction: "S", amount: 50 },
      { type: "expand", direction: "S", amount: 50 },
      { type: "expand", direction: "S", amount: 50 },
      { type: "expand", direction: "S", amount: 27 }, // 29 + 227 = 256
    ];
    const maxRes = await postActions(harness.server.url, {
      botId: "bot-beta",
      reason: "Grow to 256x256 maximum",
      actions: growActions,
    });
    expect(maxRes.status).toBe(200);
    expect(maxRes.body.dimensions).toEqual({ cols: 256, rows: 256 });

    const tooBigRes = await postActions(harness.server.url, {
      botId: "bot-beta",
      reason: "Exceed 256x256",
      actions: [{ type: "expand", direction: "E", amount: 1 }],
    });
    expect(tooBigRes.status).toBe(422);
    expect(tooBigRes.body.code).toBe("map-too-large");
    expect(String(tooBigRes.body.error)).toContain("256");
  });

  it("rejects unknown bots (404), roster-only bots (403), and unavailable roster (503)", async () => {
    const harness = await createOrganicHarness();

    const unknownRes = await postActions(harness.server.url, {
      botId: "bot-ghost",
      reason: "Unknown bot attempt",
      actions: [{ type: "path", x: 1, y: 1, on: true }],
    });
    expect(unknownRes.status).toBe(404);

    const rosterOnlyRes = await postActions(harness.server.url, {
      botId: "bot-notebook",
      reason: "Notebook must never mutate world",
      actions: [{ type: "path", x: 1, y: 1, on: true }],
    });
    expect(rosterOnlyRes.status).toBe(403);

    const assignToRosterOnly = await postActions(harness.server.url, {
      botId: "bot-alpha",
      reason: "Assign desk to Notebook",
      actions: [
        { type: "floorRect", x: 2, y: 2, width: 3, height: 3, kind: "office-carpet" },
        { type: "door", x: 3, y: 4, edge: "south", open: true },
        { type: "placeItem", kind: "desk", x: 3, y: 2, assignedBotId: "bot-notebook" },
      ],
    });
    expect(assignToRosterOnly.status).toBe(403);

    const noRoster = await createOrganicHarness({ withRoster: false });
    const unavailRes = await postActions(noRoster.server.url, {
      botId: "bot-alpha",
      reason: "No roster loaded",
      actions: [{ type: "path", x: 1, y: 1, on: true }],
    });
    expect(unavailRes.status).toBe(503);
  });

  it("supports executable bin/bot-world-build for catalog, summary, and apply (stdin and --file) with --url", async () => {
    const harness = await createOrganicHarness();

    // catalog via CLI
    const catalogRun = await runBuildCli(["catalog", "--url", harness.server.url]);
    expect(catalogRun.code).toBe(0);
    const catalogJson = expectRecord(JSON.parse(catalogRun.stdout));
    expect(expectArray(catalogJson.items)).toHaveLength(37);

    // apply via stdin
    const stdinPayload = JSON.stringify({
      botId: "bot-alpha",
      reason: "Build path via CLI stdin",
      actions: [
        { type: "path", x: 3, y: 3, on: true },
        { type: "placeItem", kind: "tree", x: 5, y: 5 },
      ],
    });
    const applyStdin = await runBuildCli(["apply", "--url", harness.server.url], stdinPayload);
    expect(applyStdin.code).toBe(0);
    expect(JSON.parse(applyStdin.stdout)).toMatchObject({
      ok: true,
      revision: 1,
      createdItemIds: ["tree-5-5"],
    });

    // apply via --file
    const payloadFile = join(harness.dir, "actions.json");
    await writeFile(
      payloadFile,
      JSON.stringify({
        botId: "bot-beta",
        reason: "Add garden via CLI --file",
        actions: [
          { type: "placeItem", kind: "flower-bed", x: 8, y: 8 },
          { type: "addRegion", id: "beta-park", label: "Beta Park", rect: { x: 7, y: 7, width: 3, height: 3 } },
        ],
      }),
      "utf8",
    );
    const applyFile = await runBuildCli([
      "apply",
      "--url",
      harness.server.url,
      "--file",
      payloadFile,
    ]);
    expect(applyFile.code).toBe(0);
    expect(JSON.parse(applyFile.stdout)).toMatchObject({
      ok: true,
      revision: 2,
      createdItemIds: ["flower-bed-8-8"],
      createdRegionIds: ["beta-park"],
    });

    // summary via CLI
    const summaryRun = await runBuildCli(["summary", "--url", harness.server.url, "--limit", "5"]);
    expect(summaryRun.code).toBe(0);
    expect(JSON.parse(summaryRun.stdout)).toMatchObject({
      revision: 2,
      counts: { items: 2, regions: 1, floors: 1 },
      recentBuildLog: [
        { botId: "bot-alpha", reason: "Build path via CLI stdin" },
        { botId: "bot-beta", reason: "Add garden via CLI --file" },
      ],
    });

    // CLI surfaces 409 ownership conflict with exit code 1 and owner name on stderr.
    const conflictRun = await runBuildCli(
      ["apply", "--url", harness.server.url],
      JSON.stringify({
        botId: "bot-beta",
        reason: "Try removing Alpha's tree",
        actions: [{ type: "removeItem", itemId: "tree-5-5" }],
      }),
    );
    expect(conflictRun.code).toBe(1);
    expect(conflictRun.stderr).toContain("409");
    expect(conflictRun.stderr).toContain("Alpha");

    // CLI usage errors exit 2.
    const missingCmd = await runBuildCli([]);
    expect(missingCmd.code).toBe(2);
    expect(missingCmd.stderr).toContain("Usage: bot-world-build");

    const badHost = await runBuildCli(["catalog", "--url", "http://example.com:4310"]);
    expect(badHost.code).toBe(2);
    expect(badHost.stderr).toMatch(/loopback/i);
  });

  it("handles all-direction expand shifting, profile-only actions, validation 400s, summary roster-only filtering, and reset ownership clearing", async () => {
    const harness = await createOrganicHarness();

    // Empty actions with no persona/avatar -> 400.
    const emptyReq = await postActions(harness.server.url, {
      botId: "bot-alpha",
      reason: "Nothing to do",
      actions: [],
    });
    expect(emptyReq.status).toBe(400);

    // Profile-only POST (persona + empty actions) succeeds and appends build-log entry without bumping townRevision.
    const profileOnly = await postActions(harness.server.url, {
      botId: "bot-alpha",
      reason: "Introduce Alpha persona",
      actions: [],
      persona: {
        title: "Caretaker",
        bio: "Tends pathways and lighting.",
        criteria: "Keep all walkways connected.",
      },
    });
    expect(profileOnly.status).toBe(200);
    expect(profileOnly.body).toMatchObject({
      ok: true,
      revision: 0,
      buildLogEntry: {
        botId: "bot-alpha",
        action: "persona",
        reason: "Introduce Alpha persona",
      },
    });

    // Claim (1,1) then expand "all" by 3 -> (1,1) shifts to (4,4) and grid becomes 30x30.
    const claimRes = await postActions(harness.server.url, {
      botId: "bot-alpha",
      reason: "Claim corner path before all-expand",
      actions: [{ type: "path", x: 1, y: 1, on: true }],
    });
    expect(claimRes.status).toBe(200);

    const allExpand = await postActions(harness.server.url, {
      botId: "bot-beta",
      reason: "Expand all sides by 3",
      actions: [{ type: "expand", direction: "all", amount: 3 }],
    });
    expect(allExpand.status).toBe(200);
    expect(allExpand.body.dimensions).toEqual({ cols: 30, rows: 30 });

    // Beta is blocked at shifted (4,4), allowed at vacated (1,1).
    expect(
      (
        await postActions(harness.server.url, {
          botId: "bot-beta",
          reason: "Try editing shifted tile",
          actions: [{ type: "path", x: 4, y: 4, on: false }],
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await postActions(harness.server.url, {
          botId: "bot-beta",
          reason: "Claim vacated (1,1)",
          actions: [{ type: "path", x: 1, y: 1, on: true }],
        })
      ).status,
    ).toBe(200);

    // PUT /api/town { reset: true } in organic mode resets ownership too so Beta can build at (4,4).
    const resetRes = await fetch(`${harness.server.url}/api/town`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reset: true }),
    });
    expect(resetRes.status).toBe(200);

    const afterResetSummary = expectRecord(
      await (await fetch(`${harness.server.url}/api/organic/summary`)).json(),
    );
    expect(expectRecord(afterResetSummary.ownership).claimedTileCount).toBe(0);
    expect(expectRecord(afterResetSummary.personas)).not.toHaveProperty("bot-notebook");

    expect(
      (
        await postActions(harness.server.url, {
          botId: "bot-beta",
          reason: "Build after reset",
          actions: [{ type: "path", x: 4, y: 4, on: true }],
        })
      ).status,
    ).toBe(200);
  });
});
