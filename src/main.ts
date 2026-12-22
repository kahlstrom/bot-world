import { Application } from "pixi.js";
import type { BuildLogEntry } from "./server/buildLogStore.ts";
import type { OrganicSocialOverview } from "./server/organicSocial.ts";
import type { BotPersona } from "./server/personaStore.ts";
import type { WorldBot, WorldSnapshot } from "./server/server.ts";
import type { BotWorldSettings } from "./server/settingsStore.ts";
import type { AvatarAppearance } from "./shared/avatar.ts";
import { createAvatarEditorPanel } from "./world/avatarEditor.ts";
import { createAvatarSpriteCache } from "./world/avatarSpriteCache.ts";
import { wheelZoomFactor } from "./world/camera.ts";
import { createMapEditorPanel } from "./world/mapEditor.ts";
import { DynamicWorldRenderer, parseWorldSnapshot } from "./world/render.ts";
import { createSettingsDrawer } from "./world/settingsDrawer.ts";
import { createSocialPanel } from "./world/socialPanel.ts";
import { WORLD_BACKGROUND } from "./world/theme.ts";
import {
  DEFAULT_BOT_WORLD_SETTINGS,
  applyDefaultTownFallback,
  createTownLoader,
  createTownRevisionSync,
  fetchBuildLog,
  fetchOrganicSocial,
  fetchPersonas,
  fetchSettings,
  patchSettings,
  resetTown,
  saveTownSpec,
} from "./world/townClient.ts";
import type { FreeformTownSpec, TownSpec } from "./world/townSpec.ts";
import { buildBotNameLookup, createWorldLogPanel } from "./world/worldLog.ts";

const WORLD_API_URL = "/api/world";
const POLL_INTERVAL_MS = 5000;
const CLOCK_REFRESH_MS = 1000;
const FOOTER_HEIGHT_CSS_VAR = "--bw-footer-height";

function formatFetchError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return "Unable to reach /api/world";
}

function makeStaleSnapshot(previous: WorldSnapshot, error: unknown): WorldSnapshot {
  const bots: readonly WorldBot[] = previous.bots;
  return {
    generatedAt: previous.generatedAt,
    feedStale: true,
    error: formatFetchError(error),
    bots,
    packages: previous.packages,
    usage: previous.usage ?? null,
    ...(previous.mode !== undefined ? { mode: previous.mode } : {}),
    ...(previous.townRevision !== undefined ? { townRevision: previous.townRevision } : {}),
    ...(previous.providers !== undefined ? { providers: previous.providers } : {}),
  };
}

function applySavedAppearance(
  current: WorldSnapshot,
  botId: string,
  appearance: AvatarAppearance,
): WorldSnapshot {
  return {
    ...current,
    bots: current.bots.map((bot) => (bot.id === botId ? { ...bot, appearance } : bot)),
  };
}

const app = new Application();
await app.init({
  background: WORLD_BACKGROUND,
  resizeTo: window,
  antialias: true,
  autoDensity: true,
  resolution: window.devicePixelRatio || 1,
});
document.body.appendChild(app.canvas);

let disposed = false;
let pollGeneration = 0;
let socialRefreshGeneration = 0;
let savedTownSpec: TownSpec | FreeformTownSpec | null = null;
let latestPersonas: ReadonlyMap<string, BotPersona> = new Map();
let latestBuildLog: readonly BuildLogEntry[] = [];
let latestOrganicSocial: OrganicSocialOverview | null = null;
let currentSettings: BotWorldSettings = DEFAULT_BOT_WORLD_SETTINGS;
let hasLocalSettingsMutation = false;

let snapshot: WorldSnapshot = {
  generatedAt: Date.now(),
  feedStale: true,
  error: "Loading feed…",
  bots: [],
  packages: [],
  usage: null,
};

const spriteCache = createAvatarSpriteCache({
  onLoadError: (bodyId, error) => {
    console.error(`Failed to load avatar sprite "${bodyId}":`, error);
  },
});

const editorPanel = createAvatarEditorPanel(document.body, {
  spriteCache,
  onSaved: (botId, appearance) => {
    if (disposed) {
      return;
    }
    pollGeneration += 1;
    snapshot = applySavedAppearance(snapshot, botId, appearance);
    renderer.render(snapshot);
    pollOnce();
  },
  onClose: () => {
    renderer.setSelectedBotId(null);
  },
});

const syncFooterHeightCssVar = (height: number): void => {
  if (disposed) {
    return;
  }
  document.documentElement.style.setProperty(FOOTER_HEIGHT_CSS_VAR, `${Math.ceil(height)}px`);
};

const renderer = new DynamicWorldRenderer(
  app.stage,
  app.ticker,
  (selectedBot) => {
    if (selectedBot === null) {
      editorPanel.close();
    } else {
      settingsDrawer.close();
      editorPanel.open(selectedBot);
    }
  },
  spriteCache,
);
renderer.setOnFooterHeightChange(syncFooterHeightCssVar);
renderer.resize(app.screen.width, app.screen.height);
syncFooterHeightCssVar(renderer.getFooterHeight());
renderer.render(snapshot);

const reportTownError = (error: unknown): void => {
  console.error("Failed to load /api/town:", error);
};

const reportPersonasError = (error: unknown): void => {
  console.error("Failed to load /api/personas:", error);
};

const reportBuildLogError = (error: unknown): void => {
  console.error("Failed to load /api/build-log:", error);
};

const reportOrganicSocialError = (error: unknown): void => {
  console.error("Failed to load /api/organic/social:", error);
};

const reportSettingsError = (error: unknown): void => {
  console.error("Failed to load /api/settings:", error);
};

const handleTownLoadFailure = (error: unknown): void => {
  reportTownError(error);
  if (!disposed) {
    savedTownSpec = null;
    applyDefaultTownFallback(renderer, reportTownError);
  }
};

const worldLogPanel = createWorldLogPanel(document.body, { visible: false });
const socialPanel = createSocialPanel(document.body, {
  visible: false,
  worldLogVisible: false,
  onFocusRegion: (regionLabel) => {
    renderer.focusRegionByLabel(regionLabel);
  },
});

const syncHudPanelVisibility = (): void => {
  const isOrganic = snapshot.mode === "organic";
  const showWorldLog = isOrganic && currentSettings.hud.showWorldLog;
  const showTownSocial = isOrganic && currentSettings.hud.showTownSocial;
  worldLogPanel.setVisible(showWorldLog);
  socialPanel.setWorldLogVisible(showWorldLog);
  socialPanel.setVisible(showTownSocial);
};

async function refreshOrganicSocialOnce(): Promise<void> {
  if (disposed || snapshot.mode !== "organic") {
    return;
  }
  const generation = ++socialRefreshGeneration;
  const organicSocialResult = await fetchOrganicSocial({ onError: reportOrganicSocialError });
  if (disposed || generation !== socialRefreshGeneration || snapshot.mode !== "organic") {
    return;
  }
  if (organicSocialResult.ok) {
    latestOrganicSocial = organicSocialResult.overview;
    renderer.setOrganicSocial(latestOrganicSocial);
    socialPanel.update({ overview: latestOrganicSocial, bots: snapshot.bots });
  }
}

const settingsDrawer = createSettingsDrawer(document.body, {
  initialSettings: currentSettings,
  patchSettings: (patch) => patchSettings(patch),
  onOpenChange: (open) => {
    if (open) {
      if (mapEditorPanel.isActive()) {
        settingsDrawer.close();
        return;
      }
      editorPanel.close();
    }
  },
  onSettingsChanged: (nextSettings, change) => {
    if (disposed) {
      return;
    }
    hasLocalSettingsMutation = true;
    currentSettings = nextSettings;
    if (change.hudChanged) {
      syncHudPanelVisibility();
    }
    if (change.providersChanged) {
      pollOnce();
    } else if (change.socialChanged) {
      refreshOrganicSocialOnce();
    }
  },
});
const townRevisionSync = createTownRevisionSync();

let triggerLiveTownReload: (targetRevision?: number) => void = () => undefined;

const mapEditorPanel = createMapEditorPanel(document.body, {
  getSavedSpec: () => savedTownSpec,
  getRosterBots: () => snapshot.bots,
  saveSpec: (spec) => saveTownSpec(spec),
  resetSpec: () => resetTown(),
  onActiveChange: (active) => {
    if (active) {
      editorPanel.close();
      settingsDrawer.close();
    }
    settingsDrawer.setDisabled(active);
    renderer.setEditMode(active);
    if (!active && townRevisionSync.shouldReloadOnEditExit()) {
      triggerLiveTownReload();
    }
  },
  onGhostChange: (ghost) => {
    renderer.setEditGhost(ghost);
  },
  onPreviewSpec: (spec) => {
    renderer.setTownSpec(spec);
  },
  onSaved: (spec) => {
    try {
      renderer.setTownSpec(spec);
      renderer.setTownLoadWarning(false);
      savedTownSpec = spec;
    } catch (error) {
      handleTownLoadFailure(error);
    }
  },
});

const townLoader = createTownLoader(renderer, {
  onError: reportTownError,
  shouldApply: () => !mapEditorPanel.isActive(),
});

triggerLiveTownReload = (targetRevision?: number): void => {
  townLoader
    .reloadTownLive()
    .then((outcome) => {
      if (disposed) {
        return;
      }
      switch (outcome.status) {
        case "applied": {
          savedTownSpec = outcome.result.spec;
          const appliedRev = targetRevision ?? townRevisionSync.getState().latestRevision;
          if (appliedRev !== null) {
            townRevisionSync.markReloadApplied(appliedRev);
          }
          return;
        }
        case "deferred":
        case "failed":
          townRevisionSync.markReloadDeferred();
          return;
        case "superseded":
          return;
        default: {
          const unreachable: never = outcome;
          return unreachable;
        }
      }
    })
    .catch((error: unknown) => {
      townRevisionSync.markReloadDeferred();
      reportTownError(error);
    });
};

renderer.setEditPointerHandlers({
  onHoverTile: (tile, edge) => {
    mapEditorPanel.controller.hover(tile, edge ?? null);
  },
  onClickTile: (tile, edge) => {
    mapEditorPanel.controller.applyAt(tile, "click", edge);
  },
  onDragTile: (tile) => {
    mapEditorPanel.controller.applyAt(tile, "drag");
  },
  shouldDragPaintTile: (tile) => mapEditorPanel.controller.shouldDragPaintTile(tile),
});

/** Re-fetches `/api/town` and applies the saved town (or default fallback) to the renderer. */
export function reloadTown(): Promise<void> {
  return townLoader.reloadTown().then((result) => {
    if (!disposed) {
      savedTownSpec = result.spec;
    }
  });
}

let pollTimer: number | null = null;
let clockTimer: number | null = window.setInterval(() => {
  if (!disposed) {
    renderer.refreshClock();
    worldLogPanel.refreshTimestamps();
    socialPanel.refreshTimestamps();
  }
}, CLOCK_REFRESH_MS);

async function fetchWorldSnapshotOnce(): Promise<
  { readonly ok: true; readonly snapshot: WorldSnapshot } | { readonly ok: false; readonly error: unknown }
> {
  try {
    const response = await fetch(WORLD_API_URL, { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`Feed HTTP ${response.status}`);
    }
    const raw: unknown = await response.json();
    return { ok: true, snapshot: parseWorldSnapshot(raw) };
  } catch (error) {
    return { ok: false, error };
  }
}

async function pollOnce(): Promise<void> {
  const generation = ++pollGeneration;
  const worldResult = await fetchWorldSnapshotOnce();
  if (disposed || generation !== pollGeneration) {
    return;
  }

  const nextSnapshot = worldResult.ok
    ? worldResult.snapshot
    : makeStaleSnapshot(snapshot, worldResult.error);
  snapshot = nextSnapshot;
  renderer.render(snapshot);
  mapEditorPanel.syncRoster(snapshot.bots);
  settingsDrawer.updateProviders(snapshot.providers);

  const openBotId = editorPanel.getBotId();
  if (openBotId !== null) {
    const activeBot = snapshot.bots.find((bot) => bot.id === openBotId);
    if (activeBot === undefined) {
      editorPanel.close();
    } else {
      editorPanel.syncBotName(activeBot.name);
    }
  }

  if (
    worldResult.ok &&
    townRevisionSync.observeRevision(nextSnapshot.townRevision, mapEditorPanel.isActive())
  ) {
    triggerLiveTownReload(nextSnapshot.townRevision);
  }

  const { rosterOnlyIds } = buildBotNameLookup(snapshot.bots);
  const isOrganic = snapshot.mode === "organic";
  syncHudPanelVisibility();

  if (!isOrganic) {
    latestPersonas = new Map();
    latestBuildLog = [];
    latestOrganicSocial = null;
    renderer.setOrganicSocial(null);
    editorPanel.syncPersonas(latestPersonas, rosterOnlyIds);
    worldLogPanel.update({ entries: latestBuildLog, bots: snapshot.bots });
    socialPanel.update({ overview: null, bots: snapshot.bots });
    return;
  }

  if (worldResult.ok) {
    const socialGen = ++socialRefreshGeneration;
    const [personasResult, buildLogResult, organicSocialResult] = await Promise.all([
      fetchPersonas({ onError: reportPersonasError }),
      fetchBuildLog({ onError: reportBuildLogError }),
      fetchOrganicSocial({ onError: reportOrganicSocialError }),
    ]);
    if (disposed || generation !== pollGeneration) {
      return;
    }
    if (personasResult.ok) {
      latestPersonas = personasResult.personas;
    }
    if (buildLogResult.ok) {
      latestBuildLog = buildLogResult.entries;
    }
    if (organicSocialResult.ok && socialGen === socialRefreshGeneration) {
      latestOrganicSocial = organicSocialResult.overview;
      renderer.setOrganicSocial(latestOrganicSocial);
    }
  }

  editorPanel.syncPersonas(latestPersonas, rosterOnlyIds);
  worldLogPanel.update({ entries: latestBuildLog, bots: snapshot.bots });
  socialPanel.update({ overview: latestOrganicSocial, bots: snapshot.bots });
}

function scheduleNextPoll(): void {
  if (disposed) {
    return;
  }
  pollTimer = window.setTimeout(() => {
    pollTimer = null;
    if (disposed) {
      return;
    }
    pollOnce().finally(scheduleNextPoll);
  }, POLL_INTERVAL_MS);
}

const onResize = (): void => {
  app.resize();
  renderer.resize(app.screen.width, app.screen.height);
};
window.addEventListener("resize", onResize);

const onWindowPointerUp = (): void => {
  renderer.endEditDrag();
};
window.addEventListener("pointerup", onWindowPointerUp);
window.addEventListener("pointercancel", onWindowPointerUp);

const onContextMenu = (event: MouseEvent): void => {
  if (mapEditorPanel.isActive()) {
    event.preventDefault();
  }
};
app.canvas.addEventListener("contextmenu", onContextMenu);

const onWheel = (event: WheelEvent): void => {
  event.preventDefault();
  const rect = app.canvas.getBoundingClientRect();
  renderer.zoomAt(wheelZoomFactor(event.deltaY, event.ctrlKey), {
    x: event.clientX - rect.left,
    y: event.clientY - rect.top,
  });
};
app.canvas.addEventListener("wheel", onWheel, { passive: false });

const cleanup = (): void => {
  if (disposed) {
    return;
  }
  disposed = true;
  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (clockTimer !== null) {
    window.clearInterval(clockTimer);
    clockTimer = null;
  }
  window.removeEventListener("resize", onResize);
  window.removeEventListener("pointerup", onWindowPointerUp);
  window.removeEventListener("pointercancel", onWindowPointerUp);
  app.canvas.removeEventListener("contextmenu", onContextMenu);
  app.canvas.removeEventListener("wheel", onWheel);
  renderer.setOnFooterHeightChange(null);
  renderer.setEditPointerHandlers(null);
  document.documentElement.style.removeProperty(FOOTER_HEIGHT_CSS_VAR);
  townLoader.dispose();
  worldLogPanel.destroy();
  socialPanel.destroy();
  settingsDrawer.destroy();
  mapEditorPanel.destroy();
  editorPanel.destroy();
  renderer.destroy();
  spriteCache.destroy();
  app.destroy(true);
};

window.addEventListener("beforeunload", cleanup);
if (import.meta.hot !== undefined) {
  import.meta.hot.dispose(cleanup);
}

fetchSettings({ onError: reportSettingsError }).then((result) => {
  if (disposed || !result.ok || hasLocalSettingsMutation) {
    return;
  }
  currentSettings = result.settings;
  settingsDrawer.setSettings(result.settings);
  syncHudPanelVisibility();
});
reloadTown().catch(handleTownLoadFailure);
pollOnce().finally(scheduleNextPoll);
