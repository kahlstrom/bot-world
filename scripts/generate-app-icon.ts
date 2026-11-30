import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeRgbaPng, renderAppIconRgba } from "../src/desktop/appIconGenerator.ts";
import {
  APP_ICON_ICNS_FILENAME,
  APP_ICON_SIZES,
  appIconPngFilename,
} from "../src/desktop/dockIcon.ts";

type AppIconSize = (typeof APP_ICON_SIZES)[number];

const ICONSET_ENTRIES: readonly { readonly filename: string; readonly size: AppIconSize }[] = [
  { filename: "icon_16x16.png", size: 16 },
  { filename: "icon_16x16@2x.png", size: 32 },
  { filename: "icon_32x32.png", size: 32 },
  { filename: "icon_32x32@2x.png", size: 64 },
  { filename: "icon_128x128.png", size: 128 },
  { filename: "icon_128x128@2x.png", size: 256 },
  { filename: "icon_256x256.png", size: 256 },
  { filename: "icon_256x256@2x.png", size: 512 },
  { filename: "icon_512x512.png", size: 512 },
  { filename: "icon_512x512@2x.png", size: 1024 },
];

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(repoRoot, "assets", "app");

await mkdir(outDir, { recursive: true });

const pngBySize = new Map<AppIconSize, Buffer>();
for (const size of APP_ICON_SIZES) {
  const rgba = renderAppIconRgba(size);
  const png = encodeRgbaPng(size, size, rgba);
  pngBySize.set(size, png);
  await writeFile(join(outDir, appIconPngFilename(size)), png);
}

const tempParent = await mkdtemp(join(outDir, "iconset-tmp-"));
const iconsetDir = join(tempParent, "bot-world.iconset");
try {
  await mkdir(iconsetDir, { recursive: true });
  for (const entry of ICONSET_ENTRIES) {
    const png = pngBySize.get(entry.size);
    if (png === undefined) {
      throw new Error(`Missing rendered PNG for size ${entry.size}`);
    }
    await writeFile(join(iconsetDir, entry.filename), png);
  }

  const icnsPath = join(outDir, APP_ICON_ICNS_FILENAME);
  execFileSync("/usr/bin/iconutil", ["-c", "icns", iconsetDir, "-o", icnsPath], { stdio: "pipe" });
} finally {
  await rm(tempParent, { recursive: true, force: true });
}

process.stdout.write(
  `Generated ${APP_ICON_SIZES.length} app icon PNGs and ${APP_ICON_ICNS_FILENAME} in assets/app/\n`,
);
