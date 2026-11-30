import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isErrnoWithCode } from "../feed/persistence.ts";

/** Required icon PNG edge sizes in pixels (64 supplies iconutil's 32x32@2x). */
export const APP_ICON_SIZES = [16, 32, 64, 128, 256, 512, 1024] as const;

type AppIconSize = (typeof APP_ICON_SIZES)[number];

/** Committed macOS `.icns` bundle filename inside `assets/app/`. */
export const APP_ICON_ICNS_FILENAME = "icon.icns";

const DOCK_ICON_PNG_SIZE: AppIconSize = 1024;

/** Returns the committed PNG filename for one icon size inside `assets/app/`. */
export function appIconPngFilename(size: AppIconSize): string {
  return `icon-${size}.png`;
}

/** Resolves the committed PNG used for the unpackaged Darwin Dock icon inside `appPath`. */
export function resolveDockIconPath(appPath: string): string {
  return join(resolve(appPath), "assets", "app", appIconPngFilename(DOCK_ICON_PNG_SIZE));
}

/**
 * Returns true when Electron should apply the committed Dock icon at runtime.
 * Packaged macOS builds already get `assets/app/icon.icns` from the app bundle;
 * only unpackaged Darwin launches (`pnpm app`) need `app.dock.setIcon`.
 */
export function shouldSetDockIcon(options: {
  readonly platform: string;
  readonly isPackaged: boolean;
}): boolean {
  return options.platform === "darwin" && !options.isPackaged;
}

interface DockIconImage {
  readonly isEmpty: () => boolean;
}

interface LoadDockIconOptions<TImage extends DockIconImage> {
  readonly iconPath: string;
  readonly decodeImage: (bytes: Buffer) => TImage;
  readonly onWarning: (message: string) => void;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

async function readDockIconBytes(
  iconPath: string,
  onWarning: (message: string) => void,
): Promise<Buffer | null> {
  let bytes: Buffer;
  try {
    bytes = await readFile(iconPath);
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      onWarning(`Skipped Dock icon (${iconPath}): file not found`);
      return null;
    }
    onWarning(`Skipped Dock icon (${iconPath}): ${errorMessage(error)}`);
    return null;
  }

  if (bytes.length === 0) {
    onWarning(`Skipped Dock icon (${iconPath}): file is empty`);
    return null;
  }

  return bytes;
}

/**
 * Reads and decodes the unpackaged Dock icon safely.
 * Returns `null` and reports a short warning on a missing, unreadable, empty,
 * or undecodable file so app startup can skip `app.dock.setIcon` instead of crashing.
 */
export async function loadDockIcon<TImage extends DockIconImage>(
  options: LoadDockIconOptions<TImage>,
): Promise<TImage | null> {
  const bytes = await readDockIconBytes(options.iconPath, options.onWarning);
  if (bytes === null) {
    return null;
  }

  let image: TImage;
  try {
    image = options.decodeImage(bytes);
  } catch (error) {
    options.onWarning(`Skipped Dock icon (${options.iconPath}): ${errorMessage(error)}`);
    return null;
  }

  if (image.isEmpty()) {
    options.onWarning(`Skipped Dock icon (${options.iconPath}): failed to decode image`);
    return null;
  }

  return image;
}
