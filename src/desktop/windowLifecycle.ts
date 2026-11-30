interface ManagedWindow {
  readonly isDestroyed: () => boolean;
  readonly isVisible: () => boolean;
  readonly isMinimized: () => boolean;
  readonly restore: () => void;
  readonly show: () => void;
  readonly hide: () => void;
  readonly focus: () => void;
}

interface WindowLifecycleDependencies<TWindow extends ManagedWindow> {
  readonly getWindow: () => TWindow | null;
  readonly setWindow: (win: TWindow) => void;
  readonly getServerUrl: () => string | null;
  readonly isQuitting: () => boolean;
  readonly createWindow: (serverUrl: string) => TWindow;
  readonly loadWindowUrl: (win: TWindow, serverUrl: string) => void;
  readonly focusApp: () => void;
  readonly onBeforeHide: () => void;
  readonly onWindowChanged: () => void;
}

type WindowLifecycleAction = "focused" | "recreated" | "hidden" | "ignored";

interface WindowLifecycleController {
  readonly isWindowVisible: () => boolean;
  readonly showOrRecreateWindow: () => Exclude<WindowLifecycleAction, "hidden">;
  readonly toggleWindowVisibility: () => WindowLifecycleAction;
}

/**
 * Manages showing, hiding, and recreating the main desktop window for Dock
 * activate, single-instance focus, and tray Show/Hide actions.
 *
 * When the window is missing (`null` or destroyed) and the local server is
 * running, both show and tray toggle recreate it and load the server URL so
 * the app never strands itself in the menu bar.
 */
export function createWindowLifecycleController<TWindow extends ManagedWindow>(
  deps: WindowLifecycleDependencies<TWindow>,
): WindowLifecycleController {
  const isWindowVisible = (): boolean => {
    const win = deps.getWindow();
    return win !== null && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
  };

  const showOrRecreateWindow = (): Exclude<WindowLifecycleAction, "hidden"> => {
    if (deps.isQuitting()) {
      return "ignored";
    }
    const existing = deps.getWindow();
    if (existing !== null && !existing.isDestroyed()) {
      if (existing.isMinimized()) {
        existing.restore();
      }
      if (!existing.isVisible()) {
        existing.show();
      }
      existing.focus();
      deps.focusApp();
      return "focused";
    }

    const serverUrl = deps.getServerUrl();
    if (serverUrl === null) {
      return "ignored";
    }

    const recreated = deps.createWindow(serverUrl);
    deps.setWindow(recreated);
    deps.onWindowChanged();
    deps.loadWindowUrl(recreated, serverUrl);
    deps.focusApp();
    return "recreated";
  };

  const toggleWindowVisibility = (): WindowLifecycleAction => {
    if (deps.isQuitting()) {
      return "ignored";
    }
    const existing = deps.getWindow();
    if (
      existing !== null &&
      !existing.isDestroyed() &&
      existing.isVisible() &&
      !existing.isMinimized()
    ) {
      deps.onBeforeHide();
      existing.hide();
      return "hidden";
    }
    return showOrRecreateWindow();
  };

  return {
    isWindowVisible,
    showOrRecreateWindow,
    toggleWindowVisibility,
  };
}
