import { describe, expect, it } from "vitest";
import { createWindowLifecycleController } from "./windowLifecycle.ts";

function makeFakeWindow(
  id: string,
  events: string[],
  initial: { destroyed?: boolean; visible?: boolean; minimized?: boolean } = {},
) {
  const destroyed = initial.destroyed ?? false;
  let visible = initial.visible ?? false;
  let minimized = initial.minimized ?? false;
  return {
    id,
    setMinimized: (next: boolean) => {
      minimized = next;
    },
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => minimized,
    restore: () => {
      minimized = false;
      events.push(`${id}:restore`);
    },
    show: () => {
      visible = true;
      events.push(`${id}:show`);
    },
    hide: () => {
      visible = false;
      events.push(`${id}:hide`);
    },
    focus: () => {
      events.push(`${id}:focus`);
    },
  };
}

type FakeWindow = ReturnType<typeof makeFakeWindow>;

function setupHarness(initial: {
  window?: FakeWindow | null;
  serverUrl?: string | null;
  quitting?: boolean;
}) {
  const events: string[] = [];
  let currentWindow: FakeWindow | null = initial.window ?? null;
  const serverUrl: string | null =
    initial.serverUrl === undefined ? "http://127.0.0.1:4320" : initial.serverUrl;
  const quitting = initial.quitting ?? false;
  let createdCount = 0;

  const controller = createWindowLifecycleController<FakeWindow>({
    getWindow: () => currentWindow,
    setWindow: (win) => {
      currentWindow = win;
      events.push(`set:${win.id}`);
    },
    getServerUrl: () => serverUrl,
    isQuitting: () => quitting,
    createWindow: (url) => {
      createdCount += 1;
      const win = makeFakeWindow(`win-${createdCount}`, events);
      events.push(`create:${win.id}:${url}`);
      return win;
    },
    loadWindowUrl: (win, url) => {
      events.push(`load:${win.id}:${url}`);
    },
    focusApp: () => {
      events.push("focusApp");
    },
    onBeforeHide: () => {
      events.push("beforeHide");
    },
    onWindowChanged: () => {
      events.push("windowChanged");
    },
  });

  return {
    events,
    controller,
    getCurrentWindow: () => currentWindow,
    setCurrentWindow: (win: FakeWindow | null) => {
      currentWindow = win;
    },
  };
}

describe("createWindowLifecycleController", () => {
  it("recreates and loads the window on Dock activate when mainWindow is null and server is running", () => {
    const harness = setupHarness({ window: null, serverUrl: "http://127.0.0.1:4320" });

    expect(harness.controller.isWindowVisible()).toBe(false);
    expect(harness.controller.showOrRecreateWindow()).toBe("recreated");
    expect(harness.getCurrentWindow()?.id).toBe("win-1");
    expect(harness.events).toEqual([
      "create:win-1:http://127.0.0.1:4320",
      "set:win-1",
      "windowChanged",
      "load:win-1:http://127.0.0.1:4320",
      "focusApp",
    ]);
  });

  it("recreates and loads the window on tray Show when the previous window was destroyed", () => {
    const events: string[] = [];
    const destroyedWin = makeFakeWindow("old-win", events, { destroyed: true, visible: true });
    const harness = setupHarness({ window: destroyedWin, serverUrl: "http://127.0.0.1:4555" });

    expect(harness.controller.isWindowVisible()).toBe(false);
    expect(harness.controller.toggleWindowVisibility()).toBe("recreated");
    expect(harness.getCurrentWindow()?.id).toBe("win-1");
    expect(harness.events).toEqual([
      "create:win-1:http://127.0.0.1:4555",
      "set:win-1",
      "windowChanged",
      "load:win-1:http://127.0.0.1:4555",
      "focusApp",
    ]);
  });

  it("hides a visible window on tray toggle and restores/focuses a hidden or minimized window without recreating", () => {
    const harness = setupHarness({ window: null });
    const liveWin = makeFakeWindow("live-win", harness.events, { visible: true, minimized: false });
    harness.setCurrentWindow(liveWin);

    expect(harness.controller.isWindowVisible()).toBe(true);
    expect(harness.controller.toggleWindowVisibility()).toBe("hidden");
    expect(harness.controller.isWindowVisible()).toBe(false);
    expect(harness.events).toEqual(["beforeHide", "live-win:hide"]);

    harness.events.length = 0;
    liveWin.setMinimized(true);
    expect(harness.controller.toggleWindowVisibility()).toBe("focused");
    expect(harness.controller.isWindowVisible()).toBe(true);
    expect(harness.events).toEqual([
      "live-win:restore",
      "live-win:show",
      "live-win:focus",
      "focusApp",
    ]);
  });

  it("does not recreate the window when the server is not running or shutdown has started", () => {
    const noServer = setupHarness({ window: null, serverUrl: null });
    expect(noServer.controller.showOrRecreateWindow()).toBe("ignored");
    expect(noServer.controller.toggleWindowVisibility()).toBe("ignored");
    expect(noServer.getCurrentWindow()).toBeNull();
    expect(noServer.events).toEqual([]);

    const quitting = setupHarness({ window: null, serverUrl: "http://127.0.0.1:4320", quitting: true });
    expect(quitting.controller.showOrRecreateWindow()).toBe("ignored");
    expect(quitting.controller.toggleWindowVisibility()).toBe("ignored");
    expect(quitting.getCurrentWindow()).toBeNull();
    expect(quitting.events).toEqual([]);
  });
});
