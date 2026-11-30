import { describe, expect, it } from "vitest";
import {
  DEFAULT_DESKTOP_SETTINGS,
  parseDesktopSettings,
  serializeDesktopSettings,
} from "./settings.ts";

describe("DEFAULT_DESKTOP_SETTINGS", () => {
  it("defaults openAtLogin to false", () => {
    expect(DEFAULT_DESKTOP_SETTINGS).toEqual({ openAtLogin: false });
  });
});

describe("parseDesktopSettings", () => {
  it("parses valid settings JSON for both false and true", () => {
    expect(parseDesktopSettings(JSON.stringify({ openAtLogin: false }))).toEqual({
      openAtLogin: false,
    });
    expect(parseDesktopSettings(JSON.stringify({ openAtLogin: true }))).toEqual({
      openAtLogin: true,
    });
  });

  it("ignores extra keys while validating openAtLogin", () => {
    expect(parseDesktopSettings(JSON.stringify({ openAtLogin: true, extra: 123 }))).toEqual({
      openAtLogin: true,
    });
  });

  it("round-trips through serializeDesktopSettings", () => {
    const serialized = serializeDesktopSettings({ openAtLogin: true });
    expect(serialized.endsWith("\n")).toBe(true);
    expect(parseDesktopSettings(serialized)).toEqual({ openAtLogin: true });
  });

  it("returns null for malformed JSON, non-objects, missing or wrong-typed openAtLogin", () => {
    expect(parseDesktopSettings("{bad-json")).toBeNull();
    expect(parseDesktopSettings("null")).toBeNull();
    expect(parseDesktopSettings("[]")).toBeNull();
    expect(parseDesktopSettings(JSON.stringify({}))).toBeNull();
    expect(parseDesktopSettings(JSON.stringify({ openAtLogin: "true" }))).toBeNull();
    expect(parseDesktopSettings(JSON.stringify({ openAtLogin: 1 }))).toBeNull();
    expect(parseDesktopSettings(JSON.stringify({ openAtLogin: null }))).toBeNull();
  });
});
