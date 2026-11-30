import { describe, expect, it } from "vitest";
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  parseWindowState,
  resolveInitialWindowState,
  serializeWindowState,
  type DisplayWorkArea,
  type PersistedWindowState,
} from "./windowState.ts";

const PRIMARY_DISPLAY: DisplayWorkArea = {
  x: 0,
  y: 25,
  width: 1728,
  height: 1055,
};

const SECONDARY_DISPLAY: DisplayWorkArea = {
  x: 1728,
  y: 0,
  width: 1920,
  height: 1080,
};

describe("parseWindowState", () => {
  it("parses valid window state JSON and rounds finite numeric fields", () => {
    const raw = JSON.stringify({
      x: 120.4,
      y: 80.6,
      width: 1100.2,
      height: 750.8,
      isMaximized: true,
    });

    expect(parseWindowState(raw)).toEqual({
      x: 120,
      y: 81,
      width: 1100,
      height: 751,
      isMaximized: true,
    });
  });

  it("round-trips through serializeWindowState", () => {
    const state: PersistedWindowState = {
      x: -300,
      y: 40,
      width: 1024,
      height: 700,
      isMaximized: false,
    };

    const serialized = serializeWindowState(state);
    expect(serialized.endsWith("\n")).toBe(true);
    expect(parseWindowState(serialized)).toEqual(state);
  });

  it("returns null for malformed JSON, wrong types, or undersized dimensions", () => {
    expect(parseWindowState("{not-json")).toBeNull();
    expect(parseWindowState("[]")).toBeNull();
    expect(parseWindowState("null")).toBeNull();
    expect(
      parseWindowState(JSON.stringify({ x: 10, y: 20, width: 900, height: 700 })),
    ).toBeNull();
    expect(
      parseWindowState(
        JSON.stringify({ x: "10", y: 20, width: 900, height: 700, isMaximized: false }),
      ),
    ).toBeNull();
    expect(
      parseWindowState(
        JSON.stringify({
          x: 10,
          y: 20,
          width: MIN_WINDOW_WIDTH - 1,
          height: 700,
          isMaximized: false,
        }),
      ),
    ).toBeNull();
    expect(
      parseWindowState(
        JSON.stringify({
          x: 10,
          y: 20,
          width: 900,
          height: MIN_WINDOW_HEIGHT - 1,
          isMaximized: false,
        }),
      ),
    ).toBeNull();
    expect(
      parseWindowState(
        JSON.stringify({ x: 10, y: 20, width: 900, height: 700, isMaximized: "yes" }),
      ),
    ).toBeNull();
  });
});

describe("resolveInitialWindowState", () => {
  it("restores valid saved bounds on the primary or secondary display", () => {
    const savedOnSecondary: PersistedWindowState = {
      x: 1800,
      y: 120,
      width: 1200,
      height: 800,
      isMaximized: true,
    };

    const resolved = resolveInitialWindowState(
      savedOnSecondary,
      [PRIMARY_DISPLAY, SECONDARY_DISPLAY],
      PRIMARY_DISPLAY,
    );

    expect(resolved).toEqual({
      bounds: { x: 1800, y: 120, width: 1200, height: 800 },
      width: 1200,
      height: 800,
      isMaximized: true,
    });
  });

  it("falls back to centered default when saved state is null or off-screen", () => {
    const offScreenSaved: PersistedWindowState = {
      x: 2400,
      y: 100,
      width: 1000,
      height: 700,
      isMaximized: true,
    };

    const fromNull = resolveInitialWindowState(null, [PRIMARY_DISPLAY], PRIMARY_DISPLAY);
    const fromDisconnectedMonitor = resolveInitialWindowState(
      offScreenSaved,
      [PRIMARY_DISPLAY],
      PRIMARY_DISPLAY,
    );

    const expectedCentered = {
      bounds: {
        x: Math.round((1728 - 1280) / 2),
        y: Math.round(25 + (1055 - 840) / 2),
        width: 1280,
        height: 840,
      },
      width: 1280,
      height: 840,
      isMaximized: false,
    };

    expect(fromNull).toEqual(expectedCentered);
    expect(fromDisconnectedMonitor).toEqual(expectedCentered);
  });

  it("rejects saved bounds whose title bar sits above the work area or barely peeks onto screen", () => {
    const aboveMenuBar: PersistedWindowState = {
      x: 100,
      y: 0,
      width: 900,
      height: 700,
      isMaximized: false,
    };
    const barelyVisibleEdge: PersistedWindowState = {
      x: PRIMARY_DISPLAY.width - 20,
      y: 100,
      width: 900,
      height: 700,
      isMaximized: false,
    };

    const resolvedAbove = resolveInitialWindowState(
      aboveMenuBar,
      [PRIMARY_DISPLAY],
      PRIMARY_DISPLAY,
    );
    const resolvedEdge = resolveInitialWindowState(
      barelyVisibleEdge,
      [PRIMARY_DISPLAY],
      PRIMARY_DISPLAY,
    );

    expect(resolvedAbove.bounds?.y).toBeGreaterThanOrEqual(PRIMARY_DISPLAY.y);
    expect(resolvedAbove.bounds?.x).toBe(Math.round((1728 - 1280) / 2));
    expect(resolvedEdge.bounds?.x).toBe(Math.round((1728 - 1280) / 2));
  });

  it("clamps centered default bounds to fit a smaller primary display", () => {
    const smallDisplay: DisplayWorkArea = {
      x: 0,
      y: 25,
      width: 1024,
      height: 600,
    };

    const resolved = resolveInitialWindowState(null, [smallDisplay], smallDisplay);
    expect(resolved).toEqual({
      bounds: { x: 0, y: 25, width: 1024, height: 600 },
      width: 1024,
      height: 600,
      isMaximized: false,
    });
  });

  it("falls back to unpositioned defaults when no display work area is available", () => {
    const resolved = resolveInitialWindowState(null, [], null);
    expect(resolved).toEqual({
      bounds: null,
      width: 1280,
      height: 840,
      isMaximized: false,
    });
  });
});
