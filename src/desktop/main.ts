import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath } from "node:url";
import {
  BrowserWindow,
  Menu,
  Tray,
  app,
  nativeImage,
  screen,
  type BrowserWindowConstructorOptions,
  type MenuItemConstructorOptions,
  type NativeImage,
} from "electron";
import { isErrnoWithCode } from "../feed/persistence.ts";
import { writeFileAtomic } from "../server/atomicWrite.ts";
import { resolveLocalConfigPath } from "../server/config.ts";
import {
  DEFAULT_FALLBACK_PREFERRED_PORT,
  startServer,
  type RunningServer,
} from "../server/server.ts";
import { loadDockIcon, resolveDockIconPath, shouldSetDockIcon } from "./dockIcon.ts";
import {
  chooseDataPaths,
  isAllowedNavigationUrl,
  parsePackConfig,
  resolveStaticDir,
} from "./desktopConfig.ts";
import {
  DEFAULT_DESKTOP_SETTINGS,
  parseDesktopSettings,
  serializeDesktopSettings,
  type DesktopSettings,
} from "./settings.ts";
import { createShutdownController, resolveWindowCloseAction } from "./shutdown.ts";
import { buildTrayMenuModel, resolveTrayIconPaths, type TrayMenuItemModel } from "./tray.ts";
import { createWindowLifecycleController } from "./windowLifecycle.ts";
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  parseWindowState,
  resolveInitialWindowState,
  serializeWindowState,
  type DisplayWorkArea,
  type PersistedWindowState,
} from "./windowState.ts";

const WINDOW_STATE_FILENAME = "window-state.json";
const SETTINGS_FILENAME = "settings.json";
const PACK_CONFIG_FILENAME = "pack-config.json";
const WINDOW_STATE_SAVE_DEBOUNCE_MS = 250;
const WINDOW_BACKGROUND_HEX = "#1d2330";
const TRAY_TOOLTIP = "Bot World";

function formatError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

async function readOptionalUtf8File(filePath: string, description: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return null;
    }
    process.stderr.write(`Bot World desktop failed to read ${description}: ${formatError(error)}\n`);
    return null;
  }
}

async function readPackedRepoDataDir(): Promise<string | null> {
  const packConfigPath = join(dirname(fileURLToPath(import.meta.url)), PACK_CONFIG_FILENAME);
  const rawText = await readOptionalUtf8File(packConfigPath, "pack config");
  if (rawText === null) {
    return null;
  }
  const parsed = parsePackConfig(rawText);
  if (parsed === null) {
    process.stderr.write("Bot World desktop ignored invalid pack config\n");
    return null;
  }
  return parsed.repoDataDir;
}

async function loadWindowState(filePath: string): Promise<PersistedWindowState | null> {
  const rawText = await readOptionalUtf8File(filePath, "window state");
  if (rawText === null) {
    return null;
  }
  const parsed = parseWindowState(rawText);
  if (parsed === null) {
    process.stderr.write("Bot World desktop ignored invalid window-state.json; using default bounds\n");
  }
  return parsed;
}

async function loadDesktopSettings(filePath: string): Promise<DesktopSettings> {
  const rawText = await readOptionalUtf8File(filePath, "settings");
  if (rawText === null) {
    return DEFAULT_DESKTOP_SETTINGS;
  }
  const parsed = parseDesktopSettings(rawText);
  if (parsed === null) {
    process.stderr.write("Bot World desktop ignored invalid settings.json; using defaults\n");
    return DEFAULT_DESKTOP_SETTINGS;
  }
  return parsed;
}

async function loadTrayIcon(appPath: string): Promise<NativeImage> {
  const paths = resolveTrayIconPaths(appPath);
  const [icon1x, icon2x] = await Promise.all([readFile(paths.icon1x), readFile(paths.icon2x)]);
  const image = nativeImage.createEmpty();
  image.addRepresentation({ scaleFactor: 1, width: 16, height: 16, buffer: icon1x });
  image.addRepresentation({ scaleFactor: 2, width: 32, height: 32, buffer: icon2x });
  image.setTemplateImage(true);
  if (image.isEmpty()) {
    throw new Error(`Failed to decode tray icon from ${paths.icon1x}`);
  }
  return image;
}

async function loadUnpackagedDockIcon(appPath: string): Promise<NativeImage | null> {
  if (
    !shouldSetDockIcon({ platform: process.platform, isPackaged: app.isPackaged }) ||
    app.dock === undefined
  ) {
    return null;
  }
  return loadDockIcon({
    iconPath: resolveDockIconPath(appPath),
    decodeImage: (bytes) => nativeImage.createFromBuffer(bytes),
    onWarning: (message) => {
      process.stderr.write(`Bot World desktop: ${message}\n`);
    },
  });
}

function getDisplayWorkAreas(): {
  readonly displays: readonly DisplayWorkArea[];
  readonly primary: DisplayWorkArea | null;
} {
  const displays = screen.getAllDisplays().map((display) => display.workArea);
  if (displays.length === 0) {
    return { displays, primary: null };
  }
  return {
    displays,
    primary: screen.getPrimaryDisplay().workArea,
  };
}

function createSerializedFileWriter(description: string): {
  readonly enqueue: (filePath: string, content: string) => void;
  readonly flush: () => Promise<void>;
} {
  let pending: Promise<void> = Promise.resolve();
  return {
    enqueue: (filePath, content) => {
      pending = pending.then(async () => {
        try {
          await writeFileAtomic(filePath, content);
        } catch (error) {
          process.stderr.write(
            `Bot World desktop failed to save ${description}: ${formatError(error)}\n`,
          );
        }
      });
    },
    flush: () => pending,
  };
}

let runningServer: RunningServer | null = null;
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let desktopSettings: DesktopSettings = DEFAULT_DESKTOP_SETTINGS;
let settingsFilePath: string | null = null;
let lastWindowState: PersistedWindowState | null = null;
let flushActiveWindowState: (() => void) | null = null;
const windowStateWriter = createSerializedFileWriter("window state");
const settingsWriter = createSerializedFileWriter("settings");

function getWindowStatePath(): string {
  return join(app.getPath("userData"), WINDOW_STATE_FILENAME);
}

function loadMainWindowUrl(win: BrowserWindow, serverUrl: string): void {
  win.loadURL(serverUrl).catch((error: unknown) => {
    if (shutdown.isQuitting() || win.isDestroyed()) {
      return;
    }
    process.stderr.write(`Bot World desktop failed to load ${serverUrl}: ${formatError(error)}\n`);
  });
}

const shutdown = createShutdownController({
  saveWindowState: async () => {
    if (flushActiveWindowState !== null) {
      flushActiveWindowState();
      flushActiveWindowState = null;
    }
    await Promise.all([windowStateWriter.flush(), settingsWriter.flush()]);
  },
  stopServer: async () => {
    if (runningServer !== null) {
      const serverToStop = runningServer;
      runningServer = null;
      await serverToStop.stop();
    }
  },
  disposeTray: () => {
    if (tray !== null) {
      if (!tray.isDestroyed()) {
        tray.destroy();
      }
      tray = null;
    }
  },
  finishQuit: () => {
    app.quit();
  },
  onError: (step, error) => {
    process.stderr.write(`Bot World desktop shutdown error (${step}): ${formatError(error)}\n`);
  },
});

const windowLifecycle = createWindowLifecycleController<BrowserWindow>({
  getWindow: () => mainWindow,
  setWindow: (win) => {
    mainWindow = win;
  },
  getServerUrl: () => runningServer?.url ?? null,
  isQuitting: () => shutdown.isQuitting(),
  createWindow: (serverUrl) => createMainWindow(serverUrl, lastWindowState, getWindowStatePath()),
  loadWindowUrl: loadMainWindowUrl,
  focusApp: () => {
    app.focus({ steal: true });
  },
  onBeforeHide: () => {
    flushActiveWindowState?.();
  },
  onWindowChanged: () => {
    refreshTrayMenu();
  },
});

function handleToggleOpenAtLogin(nextOpenAtLogin: boolean): void {
  if (!app.isPackaged) {
    return;
  }
  try {
    app.setLoginItemSettings({ openAtLogin: nextOpenAtLogin });
  } catch (error) {
    process.stderr.write(
      `Bot World desktop failed to update login item setting: ${formatError(error)}\n`,
    );
    refreshTrayMenu();
    return;
  }
  desktopSettings = { openAtLogin: nextOpenAtLogin };
  if (settingsFilePath !== null) {
    settingsWriter.enqueue(settingsFilePath, serializeDesktopSettings(desktopSettings));
  }
  refreshTrayMenu();
}

function toElectronMenuItem(item: TrayMenuItemModel): MenuItemConstructorOptions {
  switch (item.kind) {
    case "separator":
      return { type: "separator" };
    case "checkbox":
      return {
        type: "checkbox",
        label: item.label,
        checked: item.checked,
        enabled: item.enabled,
        toolTip: item.toolTip,
        click: (menuItem) => {
          handleToggleOpenAtLogin(menuItem.checked);
        },
      };
    case "normal":
      return {
        type: "normal",
        label: item.label,
        enabled: item.enabled,
        click: () => {
          if (item.id === "toggle-window") {
            windowLifecycle.toggleWindowVisibility();
          } else {
            app.quit();
          }
        },
      };
    default: {
      const exhaustive: never = item;
      return exhaustive;
    }
  }
}

function refreshTrayMenu(): void {
  if (tray === null || tray.isDestroyed()) {
    return;
  }
  const model = buildTrayMenuModel({
    isWindowVisible: windowLifecycle.isWindowVisible(),
    isPackaged: app.isPackaged,
    openAtLogin: desktopSettings.openAtLogin,
  });
  tray.setContextMenu(Menu.buildFromTemplate(model.map(toElectronMenuItem)));
}

function createMainWindow(
  serverUrl: string,
  savedState: PersistedWindowState | null,
  windowStatePath: string,
): BrowserWindow {
  const { displays, primary } = getDisplayWorkAreas();
  const initial = resolveInitialWindowState(savedState, displays, primary);

  const windowOptions: BrowserWindowConstructorOptions = {
    title: "Bot World",
    width: initial.width,
    height: initial.height,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    show: false,
    backgroundColor: WINDOW_BACKGROUND_HEX,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
    },
    ...(initial.bounds !== null ? { x: initial.bounds.x, y: initial.bounds.y } : {}),
  };

  const win = new BrowserWindow(windowOptions);

  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, targetUrl) => {
    if (!isAllowedNavigationUrl(targetUrl, serverUrl)) {
      event.preventDefault();
    }
  });
  win.webContents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });

  let saveTimer: ReturnType<typeof setTimeout> | null = null;

  const captureWindowState = (): PersistedWindowState => {
    const normalBounds = win.getNormalBounds();
    const state: PersistedWindowState = {
      x: normalBounds.x,
      y: normalBounds.y,
      width: normalBounds.width,
      height: normalBounds.height,
      isMaximized: win.isMaximized(),
    };
    lastWindowState = state;
    return state;
  };

  const flushWindowState = (): void => {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (win.isDestroyed()) {
      return;
    }
    windowStateWriter.enqueue(windowStatePath, serializeWindowState(captureWindowState()));
  };

  const scheduleWindowStateSave = (): void => {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
    }
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (!win.isDestroyed()) {
        windowStateWriter.enqueue(windowStatePath, serializeWindowState(captureWindowState()));
      }
    }, WINDOW_STATE_SAVE_DEBOUNCE_MS);
  };

  win.on("move", scheduleWindowStateSave);
  win.on("resize", scheduleWindowStateSave);
  win.on("maximize", flushWindowState);
  win.on("unmaximize", flushWindowState);
  win.on("show", refreshTrayMenu);
  win.on("hide", refreshTrayMenu);
  win.on("minimize", refreshTrayMenu);
  win.on("restore", refreshTrayMenu);
  win.on("close", (event) => {
    flushWindowState();
    if (resolveWindowCloseAction(shutdown.isQuitting()) === "hide") {
      event.preventDefault();
      win.hide();
    }
  });
  win.on("closed", () => {
    if (flushActiveWindowState === flushWindowState) {
      flushActiveWindowState = null;
    }
    if (mainWindow === win) {
      mainWindow = null;
    }
    refreshTrayMenu();
  });
  flushActiveWindowState = flushWindowState;

  win.once("ready-to-show", () => {
    if (shutdown.isQuitting() || win.isDestroyed()) {
      return;
    }
    if (initial.isMaximized) {
      win.maximize();
    }
    win.show();
    win.focus();
  });

  return win;
}

async function startDesktopApp(): Promise<void> {
  const userDataDir = app.getPath("userData");
  const windowStatePath = getWindowStatePath();
  settingsFilePath = join(userDataDir, SETTINGS_FILENAME);

  const [packedRepoDataDir, loadedSettings, savedState, trayIcon, dockIcon] = await Promise.all([
    readPackedRepoDataDir(),
    loadDesktopSettings(settingsFilePath),
    loadWindowState(windowStatePath),
    loadTrayIcon(app.getAppPath()),
    loadUnpackagedDockIcon(app.getAppPath()),
  ]);

  if (shutdown.isQuitting()) {
    return;
  }

  if (dockIcon !== null && app.dock !== undefined) {
    app.dock.setIcon(dockIcon);
  }

  desktopSettings = loadedSettings;
  lastWindowState = savedState;

  const dataPaths = chooseDataPaths({
    isPackaged: app.isPackaged,
    appPath: app.getAppPath(),
    packedRepoDataDir,
    userDataDir,
    isExistingDirectory,
  });

  if (dataPaths.usedFallback) {
    process.stderr.write(
      `Bot World data fallback (${dataPaths.reason ?? "missing repo data dir"}); using ${dataPaths.dataDir}\n`,
    );
  }

  const staticDir = resolveStaticDir(app.getAppPath());

  const server = await startServer({
    port: DEFAULT_FALLBACK_PREFERRED_PORT,
    fallbackToFreePort: true,
    staticDir,
    avatarsFile: dataPaths.avatarsFile,
    configFile: dataPaths.configFile,
    townFile: dataPaths.townFile,
    localConfigFile: resolveLocalConfigPath(null, dataPaths.localConfigFile),
  });
  if (shutdown.isQuitting()) {
    await server.stop();
    return;
  }
  runningServer = server;

  if (server.port !== DEFAULT_FALLBACK_PREFERRED_PORT) {
    process.stdout.write(
      `Port ${DEFAULT_FALLBACK_PREFERRED_PORT} is busy; Bot World desktop listening on ${server.url}\n`,
    );
  } else {
    process.stdout.write(`Bot World desktop listening on ${server.url}\n`);
  }

  mainWindow = createMainWindow(server.url, savedState, windowStatePath);

  tray = new Tray(trayIcon);
  tray.setToolTip(TRAY_TOOLTIP);
  refreshTrayMenu();

  await mainWindow.loadURL(server.url);
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    windowLifecycle.showOrRecreateWindow();
  });

  app.on("activate", () => {
    windowLifecycle.showOrRecreateWindow();
  });

  app.on("window-all-closed", () => {
    // Stay resident in the menu bar until an explicit quit.
  });

  app.on("before-quit", (event) => {
    if (shutdown.isComplete()) {
      return;
    }
    event.preventDefault();
    shutdown.run();
  });

  const handleTerminationSignal = (): void => {
    shutdown.run();
  };
  process.on("SIGINT", handleTerminationSignal);
  process.on("SIGTERM", handleTerminationSignal);

  app
    .whenReady()
    .then(async () => {
      await startDesktopApp();
    })
    .catch((error: unknown) => {
      process.stderr.write(`Failed to start Bot World desktop: ${formatError(error)}\n`);
      process.exitCode = 1;
      shutdown.run();
    });
}
