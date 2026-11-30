import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isRecord } from "../shared/isRecord.ts";
import { loadDockIcon, resolveDockIconPath, shouldSetDockIcon } from "./dockIcon.ts";

interface FakeDockImage {
  readonly id: string;
  readonly isEmpty: () => boolean;
}

const DESKTOP_REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "bot-world-dock-icon-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runLoadDockIcon(
  iconPath: string,
  decodeImage: (bytes: Buffer) => FakeDockImage = () => ({ id: "ok", isEmpty: () => false }),
): Promise<{
  readonly result: FakeDockImage | null;
  readonly warnings: readonly string[];
  readonly decodedPayloads: readonly Buffer[];
}> {
  const warnings: string[] = [];
  const decodedPayloads: Buffer[] = [];
  const result = await loadDockIcon({
    iconPath,
    decodeImage: (bytes) => {
      decodedPayloads.push(bytes);
      return decodeImage(bytes);
    },
    onWarning: (message) => {
      warnings.push(message);
    },
  });
  return { result, warnings, decodedPayloads };
}

describe("Dock icon path resolution and packaging config", () => {
  it("resolves the committed 1024 PNG inside appPath and sets Dock icon only on unpackaged Darwin", () => {
    expect(resolveDockIconPath("/Users/example/Dev/bot-world")).toBe(
      "/Users/example/Dev/bot-world/assets/app/icon-1024.png",
    );
    expect(shouldSetDockIcon({ platform: "darwin", isPackaged: false })).toBe(true);
    expect(shouldSetDockIcon({ platform: "darwin", isPackaged: true })).toBe(false);
    expect(shouldSetDockIcon({ platform: "linux", isPackaged: false })).toBe(false);
    expect(shouldSetDockIcon({ platform: "win32", isPackaged: false })).toBe(false);
  });

  it("wires electron-builder.yml mac.icon and package.json icon:generate script", async () => {
    const builderYaml = await readFile(resolve(DESKTOP_REPO_ROOT, "electron-builder.yml"), "utf8");
    expect(builderYaml).toMatch(/^\s*icon:\s*assets\/app\/icon\.icns\s*$/m);

    const pkgText = await readFile(resolve(DESKTOP_REPO_ROOT, "package.json"), "utf8");
    const pkg: unknown = JSON.parse(pkgText);
    const scripts = isRecord(pkg) && isRecord(pkg.scripts) ? pkg.scripts : null;
    const iconScript =
      scripts !== null && typeof scripts["icon:generate"] === "string"
        ? scripts["icon:generate"]
        : "";
    expect(iconScript).toContain("scripts/generate-app-icon.ts");

    const scriptContent = await readFile(
      resolve(DESKTOP_REPO_ROOT, "scripts", "generate-app-icon.ts"),
      "utf8",
    );
    expect(scriptContent).toContain("iconutil");
  });
});

describe("loadDockIcon", () => {
  it("loads and decodes the committed 1024 PNG without warnings", async () => {
    const decodedToken: FakeDockImage = { id: "dock-image", isEmpty: () => false };
    const { result, warnings, decodedPayloads } = await runLoadDockIcon(
      resolveDockIconPath(DESKTOP_REPO_ROOT),
      () => decodedToken,
    );

    expect(result).toBe(decodedToken);
    expect(warnings).toEqual([]);
    expect(decodedPayloads).toHaveLength(1);
    expect(decodedPayloads[0]?.subarray(0, 4).toString("latin1")).toBe("\x89PNG");
  });

  it("returns null with a warning on ENOENT without invoking the decoder", async () => {
    await withTempDir(async (dir) => {
      const { result, warnings, decodedPayloads } = await runLoadDockIcon(
        join(dir, "missing-icon.png"),
      );
      expect(result).toBeNull();
      expect(decodedPayloads).toHaveLength(0);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("not found");
    });
  });

  it("returns null with a warning on an empty file without invoking the decoder", async () => {
    await withTempDir(async (dir) => {
      const emptyPath = join(dir, "empty-icon.png");
      await writeFile(emptyPath, Buffer.alloc(0));

      const { result, warnings, decodedPayloads } = await runLoadDockIcon(emptyPath);
      expect(result).toBeNull();
      expect(decodedPayloads).toHaveLength(0);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("empty");
    });
  });

  it("returns null with a warning when a readable non-image decodes as empty", async () => {
    await withTempDir(async (dir) => {
      const corruptPath = join(dir, "not-a-png.png");
      await writeFile(corruptPath, "not a png");

      const { result, warnings, decodedPayloads } = await runLoadDockIcon(corruptPath, () => ({
        id: "empty",
        isEmpty: () => true,
      }));
      expect(result).toBeNull();
      expect(decodedPayloads).toHaveLength(1);
      expect(decodedPayloads[0]?.toString("utf8")).toBe("not a png");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("failed to decode");
    });
  });

  it("returns null with a warning when the decoder throws", async () => {
    await withTempDir(async (dir) => {
      const badPath = join(dir, "bad-icon.png");
      await writeFile(badPath, Buffer.from([1, 2, 3, 4]));

      const { result, warnings, decodedPayloads } = await runLoadDockIcon(badPath, () => {
        throw new Error("corrupt header");
      });
      expect(result).toBeNull();
      expect(decodedPayloads).toHaveLength(1);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("corrupt header");
    });
  });

  it("returns null with a warning on non-ENOENT read errors such as reading a directory", async () => {
    await withTempDir(async (dir) => {
      const { result, warnings, decodedPayloads } = await runLoadDockIcon(dir);
      expect(result).toBeNull();
      expect(decodedPayloads).toHaveLength(0);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(dir);
    });
  });
});
