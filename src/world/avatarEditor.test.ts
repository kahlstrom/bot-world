import { chmod, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import {
  BufferImageSource,
  Container,
  EventBoundary,
  FederatedPointerEvent,
  Graphics,
  Sprite,
} from "pixi.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createControlledSpriteCache } from "../../test/support/avatarSpriteFixtures.ts";
import { fillColorsOf as fillColors } from "../../test/support/graphicsHelpers.ts";
import {
  createTempDirTracker,
  findLeakedText,
  writeSlice,
} from "../../test/support/feedFixtures.ts";
import {
  startServer,
  type RunningServer,
  type WorldSnapshot,
} from "../server/server.ts";
import {
  AVATAR_BUILDS,
  AVATAR_CLOTHING_COLORS,
  AVATAR_HAIR_COLORS,
  AVATAR_HEIGHTS,
  AVATAR_RACES,
  AVATAR_SEXES,
  AVATAR_SKIN_TONES,
  defaultAppearanceForBotId,
  type AvatarAppearance,
} from "../shared/avatar.ts";
import {
  AVATAR_SPRITE_ANCHOR,
  AVATAR_SPRITE_FRAME,
  AVATAR_SPRITE_HEIGHT_SCALE,
  AVATAR_SPRITE_RACE_TARGET_HEIGHT,
  AVATAR_SPRITE_SCALE_MODE,
  formatAvatarBodyId,
  type AvatarBodyKey,
} from "./avatarArtSpec.ts";
import {
  EDITOR_SELECT_FIELDS,
  EDITOR_SWATCH_FIELDS,
  createAvatarEditorController,
  createAvatarEditorPreview,
  resolvePersonaDisplay,
  saveAvatarAppearance,
} from "./avatarEditor.ts";
import { resolveAvatarTargetRamps } from "./avatarPalette.ts";
import { fitGridProjection, worldScaleForProjection } from "./grid.ts";
import { DEFAULT_WORLD_LAYOUT } from "./placement.ts";
import {
  WorldRenderer,
  buildWorldViewModel,
  parseWorldSnapshot,
} from "./render.ts";
import {
  AVATAR_CLOTHING_PALETTE,
  AVATAR_HAIR_PALETTE,
  AVATAR_SKIN_PALETTE,
} from "./theme.ts";

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-editor-");
const activeServers: RunningServer[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) {
      await server.stop();
    }
  }
  await cleanup();
});

async function writeHeartbeat(sessionsDir: string, heartbeatAtMs: number): Promise<void> {
  await writeFile(
    join(sessionsDir, "sess-1.running.json"),
    JSON.stringify({ heartbeatAtMs }),
    "utf8",
  );
}

async function fetchWorldSnapshot(baseUrl: string): Promise<WorldSnapshot> {
  const response = await fetch(`${baseUrl}/api/world`, { cache: "no-store" });
  expect(response.status).toBe(200);
  const raw: unknown = await response.json();
  return parseWorldSnapshot(raw);
}

function getMarkerGraphics(
  stage: Container,
  snapshot: WorldSnapshot,
  botId: string,
  renderer: WorldRenderer,
): {
  readonly container: Container;
  readonly body: Graphics;
  readonly ears: Graphics;
  readonly head: Graphics;
  readonly hair: Graphics;
  readonly beard: Graphics;
} {
  const projection = fitGridProjection(
    DEFAULT_WORLD_LAYOUT.cols,
    DEFAULT_WORLD_LAYOUT.rows,
    960,
    640 - renderer.getFooterHeight(),
  );
  const view = buildWorldViewModel(snapshot, DEFAULT_WORLD_LAYOUT, projection);
  const screen = view.markers.find((m) => m.id === botId)?.screen;
  if (screen === undefined) {
    throw new Error(`Expected screen position for bot ${botId}`);
  }
  const root = stage.children[0];
  if (!(root instanceof Container)) {
    throw new Error("Expected root Container");
  }
  const sceneLayer = root.children.find((child) => child.label === "scene-layer");
  if (!(sceneLayer instanceof Container)) {
    throw new Error("Expected sceneLayer Container");
  }
  const container = sceneLayer.children.find(
    (child) =>
      child instanceof Container &&
      child.label === `bot:${botId}` &&
      Math.abs(child.position.x - screen.x) < 0.01 &&
      Math.abs(child.position.y - screen.y) < 0.01,
  );
  if (!(container instanceof Container)) {
    throw new Error(`Expected marker container for bot ${botId}`);
  }
  const avatarRoot = container.children[1];
  if (!(avatarRoot instanceof Container)) {
    throw new Error("Expected avatar root Container");
  }
  const body = avatarRoot.children[1];
  const ears = avatarRoot.children[2];
  const head = avatarRoot.children[3];
  const hair = avatarRoot.children[4];
  const beard = avatarRoot.children[5];
  if (
    !(body instanceof Graphics) ||
    !(ears instanceof Graphics) ||
    !(head instanceof Graphics) ||
    !(hair instanceof Graphics) ||
    !(beard instanceof Graphics)
  ) {
    throw new Error("Expected avatar Graphics layers");
  }
  return { container, body, ears, head, hair, beard };
}

describe("avatarEditor field coverage", () => {
  it("exposes controls for every appearance field and every closed enum value", () => {
    const selectFields = new Map<string, readonly string[]>(
      EDITOR_SELECT_FIELDS.map((spec) => [spec.field, spec.options]),
    );
    const swatchFields = new Map<string, readonly string[]>(
      EDITOR_SWATCH_FIELDS.map((spec) => [spec.field, spec.options]),
    );

    expect(selectFields.get("race")).toEqual(AVATAR_RACES);
    expect(selectFields.get("sex")).toEqual(AVATAR_SEXES);
    expect(selectFields.get("height")).toEqual(AVATAR_HEIGHTS);
    expect(selectFields.get("build")).toEqual(AVATAR_BUILDS);
    expect(swatchFields.get("hair")).toEqual(AVATAR_HAIR_COLORS);
    expect(swatchFields.get("skin")).toEqual(AVATAR_SKIN_TONES);
    expect(swatchFields.get("clothing")).toEqual(AVATAR_CLOTHING_COLORS);
  });
});

describe("createAvatarEditorController", () => {
  it("opens on bot click, switches bots, dismisses via close/empty space/Escape, and preserves edits on syncBotName", () => {
    const onSaved = vi.fn();
    const onClose = vi.fn();
    const controller = createAvatarEditorController({ onSaved, onClose });

    expect(controller.getState().open).toBe(false);
    expect(controller.handleKeyDown("Escape")).toBe(false);

    const alphaAppearance = defaultAppearanceForBotId("bot-alpha");
    const betaAppearance = defaultAppearanceForBotId("bot-beta");

    controller.open({ id: "bot-alpha", name: "Alpha", appearance: alphaAppearance });
    expect(controller.getState()).toMatchObject({
      open: true,
      botId: "bot-alpha",
      botName: "Alpha",
      draft: alphaAppearance,
      error: null,
    });

    // Edit every appearance field.
    controller.setField("race", "dwarf");
    controller.setField("sex", "female");
    controller.setField("height", "tall");
    controller.setField("build", "stocky");
    controller.setField("hair", "purple");
    controller.setField("skin", "deep");
    controller.setField("clothing", "gold");

    // Background poll renaming bot does not clobber unsaved edits.
    controller.syncBotName("Alpha Prime");
    expect(controller.getState().botName).toBe("Alpha Prime");
    expect(controller.getState().draft).toEqual({
      race: "dwarf",
      sex: "female",
      height: "tall",
      build: "stocky",
      hair: "purple",
      skin: "deep",
      clothing: "gold",
    });

    // Clicking another bot switches the panel to that bot's appearance.
    controller.open({ id: "bot-beta", name: "Beta", appearance: betaAppearance });
    expect(controller.getState()).toMatchObject({
      open: true,
      botId: "bot-beta",
      botName: "Beta",
      draft: betaAppearance,
      error: null,
    });

    // Non-Escape keys do not dismiss the panel.
    expect(controller.handleKeyDown("Enter")).toBe(false);
    expect(controller.getState().open).toBe(true);

    // Escape dismisses the panel and invokes onClose.
    expect(controller.handleKeyDown("Escape")).toBe(true);
    expect(controller.getState().open).toBe(false);
    expect(controller.getState().botId).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);

    // Re-open and dismiss explicitly via close().
    controller.open({ id: "bot-alpha", name: "Alpha", appearance: alphaAppearance });
    controller.close();
    expect(controller.getState().open).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("shows a short error and does not change the sprite when PUT fails or returns an invalid payload", async () => {
    const stage = new Container();
    const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT);
    const onSaved = vi.fn();

    const initialAppearance: AvatarAppearance = {
      race: "human",
      sex: "male",
      height: "medium",
      build: "medium",
      hair: "black",
      skin: "fair",
      clothing: "teal",
    };
    const snapshot: WorldSnapshot = {
      generatedAt: 1_700_000_000_000,
      feedStale: false,
      error: null,
      bots: [
        {
          id: "bot-err",
          name: "ErrBot",
          avatar: { color: null, shape: null, version: null, photoKey: null },
          appearance: initialAppearance,
          state: "idle",
          since: 1_700_000_000_000,
          lastActivityAt: 1_700_000_000_000,
          peers: [],
          activity: null,
          activitySince: null,
          rosterOnly: false,
        },
      ],
      packages: [],
    };

    try {
      renderer.render(snapshot);
      const before = getMarkerGraphics(stage, snapshot, "bot-err", renderer);
      expect(fillColors(before.body)).toContain(AVATAR_CLOTHING_PALETTE.teal);
      expect(before.beard.context.instructions).toHaveLength(0);

      // Stand up a local loopback mock HTTP server returning bad responses.
      let mode: "http-400" | "bad-json" | "bad-enum" = "http-400";
      const badServer = createServer((req, res) => {
        req.resume();
        if (mode === "http-400") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid appearance.race" }));
          return;
        }
        if (mode === "bad-json") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("{not-json");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ...initialAppearance, race: "orc" }));
      });
      await new Promise<void>((resolve) => {
        badServer.listen(0, "127.0.0.1", () => resolve());
      });
      const address = badServer.address();
      if (address === null || typeof address === "string") {
        throw new Error("Expected bound port for badServer");
      }
      const badBaseUrl = `http://127.0.0.1:${address.port}`;

      try {
        const controller = createAvatarEditorController({
          apiBaseUrl: badBaseUrl,
          onSaved,
        });
        controller.open({ id: "bot-err", name: "ErrBot", appearance: initialAppearance });
        controller.setField("race", "dwarf");
        controller.setField("clothing", "crimson");

        // Case 1: HTTP 400 error JSON
        mode = "http-400";
        expect(await controller.save()).toBe(false);
        expect(controller.getState().error).toBe("Invalid appearance.race");
        expect(onSaved).not.toHaveBeenCalled();

        // Case 2: HTTP 200 with malformed JSON
        mode = "bad-json";
        expect(await controller.save()).toBe(false);
        expect(controller.getState().error).toBe("Invalid server response");
        expect(onSaved).not.toHaveBeenCalled();

        // Case 3: HTTP 200 with invalid enum payload
        mode = "bad-enum";
        expect(await controller.save()).toBe(false);
        expect(controller.getState().error).toBe("Invalid server response");
        expect(onSaved).not.toHaveBeenCalled();

        // Sprite remains completely unchanged on the map.
        expect(fillColors(before.body)).toContain(AVATAR_CLOTHING_PALETTE.teal);
        expect(fillColors(before.body)).not.toContain(AVATAR_CLOTHING_PALETTE.crimson);
        expect(before.beard.context.instructions).toHaveLength(0);
      } finally {
        await new Promise<void>((resolve) => badServer.close(() => resolve()));
      }
    } finally {
      renderer.destroy();
    }
  });

  it("saves via PUT /api/avatars/:botId, updates the sprite in place, persists across a server restart, and keeps roster-only bots private", async () => {
    const synthElfId = "bot-elf-synth";
    const synthPrivateId = "bot-private-synth";
    const cacheDir = await makeTempDir();
    const sessionsDir = await makeTempDir();
    const storeDir = await makeTempDir();
    const avatarsFile = join(storeDir, "avatars.json");
    const configFile = join(storeDir, "bot-world.config.json");
    await writeFile(
      configFile,
      JSON.stringify({
        privacy: { rosterOnly: [synthPrivateId] },
        avatars: { [synthElfId]: { race: "dark-elf" } },
      }),
      "utf8",
    );
    const secretSentinel = "x-editor-private-secret";
    const now = Date.now();

    await writeHeartbeat(sessionsDir, now);
    await writeSlice(cacheDir, "sand.client.slice.account.acct-1.roster.last-roster", {
      schemaVersion: 4,
      value: {
        rows: [
          { id: synthElfId, name: "Vespera", lastActivityAt: now - 10_000 },
          { id: synthPrivateId, name: "QuietBot", lastActivityAt: now - 10_000 },
        ],
      },
    });
    const privateReplica = await writeSlice(
      cacheDir,
      `sand.client.slice.account.acct-1.transcript.replicas.${synthPrivateId}`,
      `{unreadable ${secretSentinel}`,
    );
    await chmod(privateReplica, 0o000);

    try {
      const townFile = join(storeDir, "town.json");
      const server1 = await startServer({
        port: 0,
        cacheDir,
        sessionsDir,
        avatarsFile,
        townFile,
        configFile,
        pollMs: 5000,
      });
      activeServers.push(server1);

      const stage = new Container();
      const fetchedRequests: { readonly url: string; readonly method: string; readonly contentType: string | null }[] = [];
      const realFetch = globalThis.fetch;
      vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const headers = new Headers(init?.headers);
        fetchedRequests.push({
          url,
          method: init?.method ?? "GET",
          contentType: headers.get("content-type"),
        });
        return await realFetch(input, init);
      });

      let currentSnapshot = await fetchWorldSnapshot(server1.url);
      let editorRef: ReturnType<typeof createAvatarEditorController> | null = null;
      const renderer = new WorldRenderer(stage, DEFAULT_WORLD_LAYOUT, undefined, (bot) => {
        if (bot === null) {
          editorRef?.close();
        } else {
          editorRef?.open(bot);
        }
      });

      try {
        editorRef = createAvatarEditorController({
          apiBaseUrl: server1.url,
          onSaved: (botId, appearance) => {
            currentSnapshot = {
              ...currentSnapshot,
              bots: currentSnapshot.bots.map((bot) =>
                bot.id === botId ? { ...bot, appearance } : bot,
              ),
            };
            renderer.render(currentSnapshot);
          },
          onClose: () => {
            renderer.setSelectedBotId(null);
          },
        });

        renderer.render(currentSnapshot);
        const boundary = new EventBoundary(stage);
        const elfMarker = getMarkerGraphics(stage, currentSnapshot, synthElfId, renderer);
        const privateMarker = getMarkerGraphics(stage, currentSnapshot, synthPrivateId, renderer);

        // Click Vespera on the map -> panel opens.
        elfMarker.container.emit("pointertap", new FederatedPointerEvent(boundary));
        expect(editorRef.getState().open).toBe(true);
        expect(editorRef.getState().botId).toBe(synthElfId);

        const nextElf: AvatarAppearance = {
          race: "dark-elf",
          sex: "female",
          height: "tall",
          build: "slim",
          hair: "purple",
          skin: "pale",
          clothing: "crimson",
        };
        editorRef.setField("race", nextElf.race);
        editorRef.setField("sex", nextElf.sex);
        editorRef.setField("height", nextElf.height);
        editorRef.setField("build", nextElf.build);
        editorRef.setField("hair", nextElf.hair);
        editorRef.setField("skin", nextElf.skin);
        editorRef.setField("clothing", nextElf.clothing);

        expect(await editorRef.save()).toBe(true);
        expect(editorRef.getState().status).toBe("Saved");
        expect(editorRef.getState().error).toBeNull();

        // Verify PUT request used application/json on /api/avatars/:botId.
        const putCall = fetchedRequests.find(
          (req) => req.method === "PUT" && req.url.endsWith(`/api/avatars/${synthElfId}`),
        );
        expect(putCall?.contentType).toBe("application/json");

        // Sprite updated in place on the exact same marker container.
        expect(fillColors(elfMarker.hair)).toContain(AVATAR_HAIR_PALETTE.purple);
        expect(fillColors(elfMarker.head)).toContain(AVATAR_SKIN_PALETTE.pale);
        expect(fillColors(elfMarker.body)).toContain(AVATAR_CLOTHING_PALETTE.crimson);
        expect(elfMarker.ears.context.instructions.length).toBeGreaterThan(0);

        // Click roster-only bot on the map -> panel switches to it (name + appearance only) and saves.
        privateMarker.container.emit("pointertap", new FederatedPointerEvent(boundary));
        expect(editorRef.getState().botId).toBe(synthPrivateId);
        expect(editorRef.getState().botName).toBe("QuietBot");
        expect(Object.keys(editorRef.getState()).sort()).toEqual([
          "botId",
          "botName",
          "draft",
          "error",
          "open",
          "saving",
          "status",
        ]);

        const nextPrivate: AvatarAppearance = {
          race: "dwarf",
          sex: "male",
          height: "short",
          build: "stocky",
          hair: "red",
          skin: "tan",
          clothing: "forest",
        };
        const savedPrivate = await saveAvatarAppearance(synthPrivateId, nextPrivate, server1.url);
        expect(savedPrivate).toEqual(nextPrivate);

        // Next poll from /api/world reflects both saved appearances and zero peers/content for the roster-only bot.
        const polledBeforeRestart = await fetchWorldSnapshot(server1.url);
        expect(polledBeforeRestart.bots.find((b) => b.id === synthElfId)?.appearance).toEqual(
          nextElf,
        );
        const privateBefore = polledBeforeRestart.bots.find((b) => b.id === synthPrivateId);
        expect(privateBefore?.appearance).toEqual(nextPrivate);
        expect(privateBefore?.peers).toEqual([]);
        expect(privateBefore?.rosterOnly).toBe(true);
        expect(findLeakedText(polledBeforeRestart, new Set(["text", "content", "body"]), secretSentinel)).toEqual([]);

        renderer.render(polledBeforeRestart);
        expect(privateMarker.beard.context.instructions.length).toBeGreaterThan(0);
        expect(fillColors(privateMarker.body)).toContain(AVATAR_CLOTHING_PALETTE.forest);

        // Stop server 1 and start server 2 on the same temp avatars.json.
        await server1.stop();
        const server2 = await startServer({
          port: 0,
          cacheDir,
          sessionsDir,
          avatarsFile,
          townFile,
          configFile,
          pollMs: 5000,
        });
        activeServers.push(server2);

        // Verify GET /api/avatars/:botId and GET /api/world return the saved appearances after restart.
        const getElfRes = await realFetch(`${server2.url}/api/avatars/${synthElfId}`);
        expect(getElfRes.status).toBe(200);
        expect(await getElfRes.json()).toEqual(nextElf);

        const getPrivateRes = await realFetch(`${server2.url}/api/avatars/${synthPrivateId}`);
        expect(getPrivateRes.status).toBe(200);
        expect(await getPrivateRes.json()).toEqual(nextPrivate);

        const polledAfterRestart = await fetchWorldSnapshot(server2.url);
        expect(polledAfterRestart.bots.find((b) => b.id === synthElfId)?.appearance).toEqual(
          nextElf,
        );
        expect(polledAfterRestart.bots.find((b) => b.id === synthPrivateId)?.appearance).toEqual(
          nextPrivate,
        );
        expect(polledAfterRestart.bots.find((b) => b.id === synthPrivateId)?.peers).toEqual([]);
        expect(polledAfterRestart.bots.find((b) => b.id === synthPrivateId)?.rosterOnly).toBe(true);
      } finally {
        renderer.destroy();
      }
    } finally {
      await chmod(privateReplica, 0o600);
    }
  });
});

function readSpriteRgb(sprite: Sprite, x: number, y: number): number {
  const source = sprite.texture.source;
  expect(source).toBeInstanceOf(BufferImageSource);
  if (!(source instanceof BufferImageSource) || !(source.resource instanceof Uint8Array)) {
    throw new Error("Expected Uint8Array BufferImageSource on preview sprite");
  }
  const off = (y * AVATAR_SPRITE_FRAME.width + x) * 4;
  return (
    ((source.resource[off] ?? 0) << 16) |
    ((source.resource[off + 1] ?? 0) << 8) |
    (source.resource[off + 2] ?? 0)
  );
}

describe("createAvatarEditorPreview", () => {
  it("updates live on draft swatch/select changes without saving, matching map remap and per-race height scaling about the foot", async () => {
    const elfBody: AvatarBodyKey = { race: "dark-elf", sex: "female", build: "slim" };
    const dwarfBody: AvatarBodyKey = { race: "dwarf", sex: "male", build: "stocky" };
    const elfRect = { minX: 17, maxX: 43, minY: 19, maxY: 74 } as const; // topToFootHeight = 56
    const dwarfRect = { minX: 15, maxX: 50, minY: 15, maxY: 74 } as const; // topToFootHeight = 60

    const harness = createControlledSpriteCache({
      [formatAvatarBodyId(elfBody)]: elfRect,
      [formatAvatarBodyId(dwarfBody)]: dwarfRect,
    });

    const initialAppearance: AvatarAppearance = {
      ...elfBody,
      height: "medium",
      hair: "silver",
      skin: "pale",
      clothing: "violet",
    };
    const dwarfAppearance: AvatarAppearance = {
      ...dwarfBody,
      height: "short",
      hair: "red",
      skin: "tan",
      clothing: "crimson",
    };

    await Promise.all([
      harness.preloadAppearance(initialAppearance),
      harness.preloadAppearance(dwarfAppearance),
    ]);

    const onVisualChange = vi.fn();
    const preview = createAvatarEditorPreview({
      spriteCache: harness.cache,
      onVisualChange,
    });
    const onSaved = vi.fn();
    const controller = createAvatarEditorController({ onSaved });
    const unsub = controller.subscribe((state) => {
      preview.update(state.open ? state.draft : null);
    });

    const stage = new Container();
    const renderer = new WorldRenderer(
      stage,
      DEFAULT_WORLD_LAYOUT,
      undefined,
      undefined,
      harness.cache,
    );
    const synthElfId = "bot-elf-preview";
    const snapshot: WorldSnapshot = {
      generatedAt: 1_700_000_000_000,
      feedStale: false,
      error: null,
      bots: [
        {
          id: synthElfId,
          name: "Vespera",
          avatar: { color: null, shape: null, version: null, photoKey: null },
          appearance: initialAppearance,
          state: "working",
          since: 1_700_000_000_000,
          lastActivityAt: 1_700_000_000_000,
          peers: [],
          activity: null,
          activitySince: null,
          rosterOnly: false,
        },
      ],
      packages: [],
    };

    try {
      renderer.render(snapshot);
      const mapContainer = getMarkerGraphics(stage, snapshot, synthElfId, renderer).container;
      const mapAvatarRoot = mapContainer.children[1];
      if (!(mapAvatarRoot instanceof Container)) {
        throw new Error("Expected map avatar root");
      }
      const mapSprite = mapAvatarRoot.children[6];
      if (!(mapSprite instanceof Sprite)) {
        throw new Error("Expected map sprite");
      }
      const initialMapTexture = mapSprite.texture;
      const initialMapScaleY = mapSprite.scale.y;

      const mapProjection = fitGridProjection(
        DEFAULT_WORLD_LAYOUT.cols,
        DEFAULT_WORLD_LAYOUT.rows,
        960,
        640,
      );
      const mapWorldScale = worldScaleForProjection(mapProjection);

      // Open editor: preview renders the exact same cached texture and unit-scale height matching map / worldScale.
      controller.open({ id: synthElfId, name: "Vespera", appearance: initialAppearance });
      expect(preview.avatar.root.visible).toBe(true);
      expect(preview.sprite.visible).toBe(true);
      expect(preview.avatar.body.visible).toBe(false);
      expect(preview.sprite.texture).toBe(initialMapTexture);
      expect(preview.sprite.texture.source.scaleMode).toBe(AVATAR_SPRITE_SCALE_MODE);
      expect(preview.sprite.anchor.x).toBeCloseTo(AVATAR_SPRITE_ANCHOR.x, 6);
      expect(preview.sprite.anchor.y).toBeCloseTo(AVATAR_SPRITE_ANCHOR.y, 6);
      expect(preview.sprite.scale.y).toBeCloseTo(initialMapScaleY / mapWorldScale, 6);
      expect(preview.avatar.root.position.y + preview.sprite.position.y).toBeCloseTo(
        preview.footBaselineY,
        6,
      );

      // Change swatches without saving: preview remaps pixels immediately; map stays untouched.
      controller.setField("hair", "purple");
      controller.setField("skin", "olive");
      controller.setField("clothing", "gold");

      expect(onSaved).not.toHaveBeenCalled();
      expect(preview.sprite.texture).not.toBe(initialMapTexture);
      const expectedRamps = resolveAvatarTargetRamps({
        skin: "olive",
        hair: "purple",
        clothing: "gold",
      });
      expect(readSpriteRgb(preview.sprite, 22, elfRect.minY)).toBe(expectedRamps.hair[1]);
      expect(readSpriteRgb(preview.sprite, 22, elfRect.minY + 1)).toBe(expectedRamps.skin[1]);
      expect(readSpriteRgb(preview.sprite, 22, elfRect.minY + 2)).toBe(expectedRamps.clothing[1]);
      expect(mapSprite.texture).toBe(initialMapTexture);

      // Change height select (short -> tall): scales about the foot baseline and reuses remapped Texture.
      const remappedElfTexture = preview.sprite.texture;
      controller.setField("height", "short");
      expect(preview.sprite.texture).toBe(remappedElfTexture);
      expect(preview.sprite.scale.y).toBeCloseTo(
        (AVATAR_SPRITE_RACE_TARGET_HEIGHT["dark-elf"] / 56) * AVATAR_SPRITE_HEIGHT_SCALE.short,
        6,
      );
      expect(preview.avatar.root.position.y + preview.sprite.position.y).toBeCloseTo(
        preview.footBaselineY,
        6,
      );

      controller.setField("height", "tall");
      expect(preview.sprite.texture).toBe(remappedElfTexture);
      expect(preview.sprite.scale.y).toBeCloseTo(
        (AVATAR_SPRITE_RACE_TARGET_HEIGHT["dark-elf"] / 56) * AVATAR_SPRITE_HEIGHT_SCALE.tall,
        6,
      );
      expect(preview.avatar.root.position.y + preview.sprite.position.y).toBeCloseTo(
        preview.footBaselineY,
        6,
      );

      // Switch body selects (race + sex + build) to dwarf: normalizes to dwarf 48 target about the foot.
      controller.setField("race", dwarfAppearance.race);
      controller.setField("sex", dwarfAppearance.sex);
      controller.setField("build", dwarfAppearance.build);
      controller.setField("height", "medium");
      expect(preview.sprite.visible).toBe(true);
      expect(preview.sprite.scale.y).toBeCloseTo(AVATAR_SPRITE_RACE_TARGET_HEIGHT.dwarf / 60, 6);
      expect(preview.avatar.root.position.y + preview.sprite.position.y).toBeCloseTo(
        preview.footBaselineY,
        6,
      );
      expect(onVisualChange.mock.calls.length).toBeGreaterThanOrEqual(7);

      // Map sprite still untouched until Save.
      expect(mapSprite.texture).toBe(initialMapTexture);
      expect(mapSprite.scale.y).toBeCloseTo(initialMapScaleY, 6);

      // Closing editor hides preview without destroying shared cache textures.
      controller.close();
      expect(preview.avatar.root.visible).toBe(false);
      expect(preview.sprite.visible).toBe(false);
      expect(initialMapTexture.destroyed).toBe(false);
    } finally {
      unsub();
      preview.destroy();
      renderer.destroy();
      // Shared cache textures survive preview destruction while cache is still alive.
      expect(harness.cache.getOrRequest(initialAppearance)?.texture.destroyed).toBe(false);
      harness.destroy();
    }
  });

  it("falls back to procedural avatar while loading or missing, swaps on load, and keeps roster-only preview private", async () => {
    const elfBody: AvatarBodyKey = { race: "dark-elf", sex: "female", build: "slim" };
    const elfBodyId = formatAvatarBodyId(elfBody);
    const harness = createControlledSpriteCache(
      { [elfBodyId]: { minX: 17, maxX: 43, minY: 19, maxY: 74 } },
      { deferred: true },
    );

    const onVisualChange = vi.fn();
    const preview = createAvatarEditorPreview({
      spriteCache: harness.cache,
      onVisualChange,
    });
    const controller = createAvatarEditorController({ onSaved: vi.fn() });
    const unsub = controller.subscribe((state) => {
      preview.update(state.open ? state.draft : null);
    });

    try {
      const elfDraft: AvatarAppearance = {
        ...elfBody,
        height: "tall",
        hair: "purple",
        skin: "pale",
        clothing: "crimson",
      };

      // Body still loading -> procedural dark-elf fallback with ears and draft colors.
      controller.open({ id: "bot-private-preview", name: "QuietBot", appearance: elfDraft });
      expect(Object.keys(controller.getState()).sort()).toEqual([
        "botId",
        "botName",
        "draft",
        "error",
        "open",
        "saving",
        "status",
      ]);
      expect(preview.sprite.visible).toBe(false);
      expect(preview.avatar.body.visible).toBe(true);
      expect(preview.avatar.ears.visible).toBe(true);
      expect(preview.avatar.ears.context.instructions.length).toBeGreaterThan(0);
      expect(fillColors(preview.avatar.body)).toContain(AVATAR_CLOTHING_PALETTE.crimson);
      expect(fillColors(preview.avatar.hair)).toContain(AVATAR_HAIR_PALETTE.purple);

      // Once the pending PNG finishes loading, preview swaps to the remapped sprite automatically.
      const changeCallsBeforeLoad = onVisualChange.mock.calls.length;
      await harness.resolveBody(elfBodyId);
      expect(onVisualChange.mock.calls.length).toBeGreaterThan(changeCallsBeforeLoad);
      expect(preview.sprite.visible).toBe(true);
      expect(preview.avatar.body.visible).toBe(false);
      expect(preview.avatar.ears.visible).toBe(false);
      expect(preview.sprite.scale.y).toBeCloseTo(
        (AVATAR_SPRITE_RACE_TARGET_HEIGHT["dark-elf"] / 56) * AVATAR_SPRITE_HEIGHT_SCALE.tall,
        6,
      );

      // Switching to a missing body falls back cleanly to procedural dwarf with beard.
      controller.setField("race", "dwarf");
      controller.setField("clothing", "forest");
      expect(preview.sprite.visible).toBe(false);
      expect(preview.avatar.body.visible).toBe(true);
      expect(preview.avatar.beard.visible).toBe(true);
      expect(preview.avatar.beard.context.instructions.length).toBeGreaterThan(0);
      expect(fillColors(preview.avatar.body)).toContain(AVATAR_CLOTHING_PALETTE.forest);
    } finally {
      unsub();
      preview.destroy();
      harness.destroy();
    }
  });
});

describe("resolvePersonaDisplay", () => {
  it("returns trimmed title, bio, and criteria when a bot has a persona", () => {
    const personas = new Map([
      [
        "bot-alpha",
        {
          title: "  Park Botanist  ",
          bio: " Plants shade trees near benches.\nPrefers stone paths. ",
          criteria: " Always keep walkways 2 tiles wide. ",
          updatedAt: 1_760_000_000_000,
        },
      ],
    ]);

    expect(resolvePersonaDisplay("bot-alpha", personas)).toEqual({
      title: "Park Botanist",
      bio: "Plants shade trees near benches.\nPrefers stone paths.",
      criteria: "Always keep walkways 2 tiles wide.",
    });
  });

  it("returns null when personas are empty, botId is missing, or bot is roster-only", () => {
    const personas = new Map([
      [
        "bot-notebook",
        {
          title: "Should stay hidden",
          bio: "Private",
          criteria: "Private",
          updatedAt: 1_760_000_000_000,
        },
      ],
      [
        "bot-whitespace",
        {
          title: "   ",
          bio: "\n",
          criteria: "  ",
          updatedAt: 1_760_000_000_000,
        },
      ],
    ]);

    expect(resolvePersonaDisplay(null, personas)).toBeNull();
    expect(resolvePersonaDisplay("   ", personas)).toBeNull();
    expect(resolvePersonaDisplay("bot-unknown", personas)).toBeNull();
    expect(resolvePersonaDisplay("bot-alpha", new Map())).toBeNull();
    expect(resolvePersonaDisplay("bot-whitespace", personas)).toBeNull();
    expect(
      resolvePersonaDisplay("bot-notebook", personas, new Set(["bot-notebook"])),
    ).toBeNull();
  });
});
