import { describe, expect, it } from "vitest";
import { createShutdownController, resolveWindowCloseAction } from "./shutdown.ts";

describe("createShutdownController", () => {
  it("runs saveWindowState, awaits fake server.stop(), disposes tray, then finishes quit in order", async () => {
    const events: string[] = [];
    const stopGate: { release: (() => void) | null } = { release: null };
    let stopCalls = 0;

    const fakeServer = {
      stop: (): Promise<void> => {
        stopCalls += 1;
        events.push("server.stop:start");
        return new Promise<void>((resolve) => {
          stopGate.release = () => {
            events.push("server.stop:done");
            resolve();
          };
        });
      },
    };

    const controller = createShutdownController({
      saveWindowState: async () => {
        events.push("saveWindowState:start");
        await Promise.resolve();
        events.push("saveWindowState:done");
      },
      stopServer: () => fakeServer.stop(),
      disposeTray: () => {
        events.push("disposeTray");
      },
      finishQuit: () => {
        events.push("finishQuit");
      },
      onError: (step, error) => {
        events.push(`error:${step}:${String(error)}`);
      },
    });

    expect(controller.isQuitting()).toBe(false);
    expect(controller.isComplete()).toBe(false);

    const pending = controller.run();
    expect(controller.isQuitting()).toBe(true);
    expect(controller.isComplete()).toBe(false);

    // Wait for saveWindowState to finish and server.stop to begin.
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual([
      "saveWindowState:start",
      "saveWindowState:done",
      "server.stop:start",
    ]);
    expect(controller.isComplete()).toBe(false);

    // A concurrent shutdown call (e.g. SIGTERM during before-quit) reuses the same promise.
    const duplicate = controller.run();
    expect(duplicate).toBe(pending);
    expect(stopCalls).toBe(1);

    expect(stopGate.release).not.toBeNull();
    stopGate.release?.();
    await pending;

    expect(controller.isComplete()).toBe(true);
    expect(stopCalls).toBe(1);
    expect(events).toEqual([
      "saveWindowState:start",
      "saveWindowState:done",
      "server.stop:start",
      "server.stop:done",
      "disposeTray",
      "finishQuit",
    ]);
  });

  it.each([
    {
      name: "saveWindowState rejects",
      failStep: "saveWindowState" as const,
      errorMessage: "disk full",
      expectedEvents: [
        "saveWindowState",
        "error:saveWindowState:disk full",
        "stopServer",
        "disposeTray",
        "finishQuit",
      ],
    },
    {
      name: "server.stop() rejects",
      failStep: "stopServer" as const,
      errorMessage: "close timeout",
      expectedEvents: [
        "saveWindowState",
        "stopServer",
        "error:stopServer:close timeout",
        "disposeTray",
        "finishQuit",
      ],
    },
  ])("still completes remaining steps when $name", async ({ failStep, errorMessage, expectedEvents }) => {
    const events: string[] = [];

    const controller = createShutdownController({
      saveWindowState: async () => {
        events.push("saveWindowState");
        if (failStep === "saveWindowState") {
          throw new Error(errorMessage);
        }
      },
      stopServer: async () => {
        events.push("stopServer");
        if (failStep === "stopServer") {
          throw new Error(errorMessage);
        }
      },
      disposeTray: () => {
        events.push("disposeTray");
      },
      finishQuit: () => {
        events.push("finishQuit");
      },
      onError: (step, error) => {
        const message = error instanceof Error ? error.message : String(error);
        events.push(`error:${step}:${message}`);
      },
    });

    await controller.run();

    expect(controller.isComplete()).toBe(true);
    expect(events).toEqual(expectedEvents);
  });
});

describe("resolveWindowCloseAction", () => {
  it("hides the window during normal operation and allows closing while quitting", () => {
    expect(resolveWindowCloseAction(false)).toBe("hide");
    expect(resolveWindowCloseAction(true)).toBe("allow-close");
  });
});
