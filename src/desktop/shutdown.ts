interface ShutdownDependencies {
  readonly saveWindowState: () => Promise<void>;
  readonly stopServer: () => Promise<void>;
  readonly disposeTray: () => void;
  readonly finishQuit: () => void;
  readonly onError: (step: "saveWindowState" | "stopServer" | "disposeTray", error: unknown) => void;
}

interface ShutdownController {
  readonly isQuitting: () => boolean;
  readonly isComplete: () => boolean;
  readonly run: () => Promise<void>;
}

/**
 * Coordinates a single clean shutdown sequence:
 * 1. Persist window state (and wait for any queued writes)
 * 2. Stop the in-process HTTP server
 * 3. Dispose the menu-bar tray icon
 * 4. Finish exiting the application
 *
 * Concurrent calls (e.g. `before-quit` plus SIGINT/SIGTERM) share one in-flight
 * promise so each step runs at most once, and an error in an earlier step never
 * prevents stopping the server or finishing exit.
 */
export function createShutdownController(deps: ShutdownDependencies): ShutdownController {
  let quitting = false;
  let complete = false;
  let inFlight: Promise<void> | null = null;

  const run = (): Promise<void> => {
    if (inFlight !== null) {
      return inFlight;
    }
    quitting = true;
    inFlight = (async () => {
      try {
        await deps.saveWindowState();
      } catch (error) {
        deps.onError("saveWindowState", error);
      }

      try {
        await deps.stopServer();
      } catch (error) {
        deps.onError("stopServer", error);
      }

      try {
        deps.disposeTray();
      } catch (error) {
        deps.onError("disposeTray", error);
      }

      complete = true;
      deps.finishQuit();
    })();
    return inFlight;
  };

  return {
    isQuitting: () => quitting,
    isComplete: () => complete,
    run,
  };
}

/**
 * Decides whether closing the main window should hide it to the menu bar or
 * allow the window to close as part of an active quit.
 */
export function resolveWindowCloseAction(isQuitting: boolean): "hide" | "allow-close" {
  return isQuitting ? "allow-close" : "hide";
}
