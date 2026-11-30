import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const outDir = resolve("dist-desktop");
const packConfig = {
  repoDataDir: resolve("data"),
};

await mkdir(outDir, { recursive: true });
await writeFile(
  resolve(outDir, "pack-config.json"),
  `${JSON.stringify(packConfig, null, 2)}\n`,
  "utf8",
);
