import { isRecord } from "../shared/isRecord.ts";

export interface DesktopSettings {
  readonly openAtLogin: boolean;
}

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  openAtLogin: false,
};

/**
 * Parses persisted `settings.json` content. Returns `null` when the JSON is
 * malformed, not an object, or has an invalid `openAtLogin` field.
 */
export function parseDesktopSettings(rawText: string): DesktopSettings | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }

  const openAtLogin = parsed.openAtLogin;
  if (typeof openAtLogin !== "boolean") {
    return null;
  }

  return { openAtLogin };
}

/** Serializes desktop settings to pretty JSON for `userData/settings.json`. */
export function serializeDesktopSettings(settings: DesktopSettings): string {
  return `${JSON.stringify({ openAtLogin: settings.openAtLogin }, null, 2)}\n`;
}
