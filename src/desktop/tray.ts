import { join, resolve } from "node:path";

interface TrayMenuState {
  readonly isWindowVisible: boolean;
  readonly isPackaged: boolean;
  readonly openAtLogin: boolean;
}

export type TrayMenuItemModel =
  | {
      readonly kind: "normal";
      readonly id: "toggle-window" | "quit";
      readonly label: string;
      readonly enabled: boolean;
    }
  | {
      readonly kind: "checkbox";
      readonly id: "toggle-open-at-login";
      readonly label: string;
      readonly checked: boolean;
      readonly enabled: boolean;
      readonly toolTip: string;
    }
  | {
      readonly kind: "separator";
    };

interface TrayIconPaths {
  readonly icon1x: string;
  readonly icon2x: string;
}

/** Resolves the bundled 1x and 2x monochrome template PNG paths inside `appPath`. */
export function resolveTrayIconPaths(appPath: string): TrayIconPaths {
  const dir = join(resolve(appPath), "assets", "app");
  return {
    icon1x: join(dir, "trayTemplate.png"),
    icon2x: join(dir, "trayTemplate@2x.png"),
  };
}

/**
 * Builds the pure menu model for the menu-bar (Tray) icon from current app state.
 * "Open at login" is disabled and unchecked when not packaged so a dev Electron
 * binary is never registered as a login item.
 */
export function buildTrayMenuModel(state: TrayMenuState): readonly TrayMenuItemModel[] {
  return [
    {
      kind: "normal",
      id: "toggle-window",
      label: state.isWindowVisible ? "Hide Bot World" : "Show Bot World",
      enabled: true,
    },
    {
      kind: "checkbox",
      id: "toggle-open-at-login",
      label: state.isPackaged ? "Open at login" : "Open at login (packaged app only)",
      checked: state.isPackaged ? state.openAtLogin : false,
      enabled: state.isPackaged,
      toolTip: state.isPackaged
        ? "Start Bot World automatically when you log in"
        : "Only available in the packaged Bot World app",
    },
    { kind: "separator" },
    {
      kind: "normal",
      id: "quit",
      label: "Quit Bot World",
      enabled: true,
    },
  ];
}
