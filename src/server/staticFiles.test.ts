import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTempDirTracker } from "../../test/support/feedFixtures.ts";
import { createStaticFileHandler } from "./staticFiles.ts";

const { makeTempDir, cleanup } = createTempDirTracker("bot-world-static-");

afterEach(async () => {
  await cleanup();
});

async function createSampleStaticDir(): Promise<{
  readonly rootDir: string;
  readonly outsideDir: string;
  readonly outsideSecretPath: string;
}> {
  const rootDir = await makeTempDir();
  const outsideDir = await makeTempDir();

  await mkdir(join(rootDir, "assets", "sub"), { recursive: true });
  await mkdir(join(rootDir, "img"), { recursive: true });
  await mkdir(join(rootDir, "data"), { recursive: true });
  await mkdir(join(rootDir, "fonts"), { recursive: true });

  await writeFile(join(rootDir, "index.html"), "<!doctype html><title>Bot World</title>", "utf8");
  await writeFile(join(rootDir, "assets", "app.js"), "console.log('ok');", "utf8");
  await writeFile(join(rootDir, "assets", "style.css"), "body { margin: 0; }", "utf8");
  await writeFile(join(rootDir, "assets", "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
  await writeFile(join(rootDir, "img", "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(join(rootDir, "img", "icon.svg"), "<svg></svg>", "utf8");
  await writeFile(join(rootDir, "data", "config.json"), '{"ok":true}', "utf8");
  await writeFile(join(rootDir, "fonts", "ui.woff2"), Buffer.from("wOF2test"));
  await writeFile(join(rootDir, "my note.txt"), "hello spaces", "utf8");

  const outsideSecretPath = join(outsideDir, "secret.txt");
  await writeFile(outsideSecretPath, "TOP-SECRET-OUTSIDE", "utf8");
  await writeFile(join(outsideDir, "secret-no-ext"), "TOP-SECRET-NO-EXT", "utf8");

  return { rootDir, outsideDir, outsideSecretPath };
}

describe("createStaticFileHandler", () => {
  it("validates that rootDir is a non-empty existing directory", async () => {
    const tempDir = await makeTempDir();
    const regularFile = join(tempDir, "not-a-dir.txt");
    await writeFile(regularFile, "file", "utf8");

    await expect(createStaticFileHandler("")).rejects.toThrow(/non-empty/i);
    await expect(createStaticFileHandler("   ")).rejects.toThrow(/non-empty/i);
    await expect(createStaticFileHandler(join(tempDir, "missing"))).rejects.toThrow(
      /does not exist/i,
    );
    await expect(createStaticFileHandler(regularFile)).rejects.toThrow(/not a directory/i);
  });

  it("serves index.html, static assets with expected content types, normalized paths, and HEAD", async () => {
    const { rootDir } = await createSampleStaticDir();
    const handler = await createStaticFileHandler(rootDir);

    const rootRes = await handler.resolveRequest("/", false);
    expect(rootRes.kind).toBe("file");
    if (rootRes.kind === "file") {
      expect(rootRes.contentType).toBe("text/html; charset=utf-8");
      expect(rootRes.body?.toString("utf8")).toBe("<!doctype html><title>Bot World</title>");
      expect(rootRes.contentLength).toBe(rootRes.body?.byteLength);
    }

    const cases: readonly (readonly [string, string])[] = [
      ["/index.html", "text/html; charset=utf-8"],
      ["/assets/app.js?v=1#hash", "text/javascript; charset=utf-8"],
      ["/assets/style.css", "text/css; charset=utf-8"],
      ["/img/icon.png", "image/png"],
      ["/img/icon.svg", "image/svg+xml"],
      ["/data/config.json", "application/json; charset=utf-8"],
      ["/fonts/ui.woff2", "font/woff2"],
      ["/assets/blob.bin", "application/octet-stream"],
      ["/my%20note.txt", "text/plain; charset=utf-8"],
      ["/assets/./app.js", "text/javascript; charset=utf-8"],
      ["/assets/sub/../app.js", "text/javascript; charset=utf-8"],
    ];

    for (const [url, expectedContentType] of cases) {
      const result = await handler.resolveRequest(url, false);
      expect(result.kind, `expected file for ${url}`).toBe("file");
      if (result.kind === "file") {
        expect(result.contentType, `wrong Content-Type for ${url}`).toBe(expectedContentType);
        expect(result.body).not.toBeNull();
        expect(result.contentLength).toBe(result.body?.byteLength);
      }
    }

    // Binary content integrity check.
    const pngRes = await handler.resolveRequest("/img/icon.png", false);
    expect(pngRes.kind).toBe("file");
    if (pngRes.kind === "file") {
      expect(pngRes.body?.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
    }

    // HEAD returns contentLength and contentType with null body.
    const headRes = await handler.resolveRequest("/assets/app.js", true);
    expect(headRes).toEqual({
      kind: "file",
      contentType: "text/javascript; charset=utf-8",
      contentLength: Buffer.byteLength("console.log('ok');"),
      body: null,
    });
  });

  it("falls back to index.html for unknown non-file paths and returns not-found for missing assets", async () => {
    const { rootDir } = await createSampleStaticDir();
    const handler = await createStaticFileHandler(rootDir);

    for (const spaPath of ["/world", "/bots/abc-123", "/v1.0/settings?tab=1", "/assets", "/a/b/"]) {
      const res = await handler.resolveRequest(spaPath, false);
      expect(res.kind, `expected SPA fallback for ${spaPath}`).toBe("file");
      if (res.kind === "file") {
        expect(res.contentType).toBe("text/html; charset=utf-8");
        expect(res.body?.toString("utf8")).toBe("<!doctype html><title>Bot World</title>");
      }
    }

    for (const missingAsset of [
      "/assets/missing.js",
      "/assets/missing.css?v=2",
      "/favicon.ico",
      "/img/missing.png",
      "/.env",
    ]) {
      const res = await handler.resolveRequest(missingAsset, false);
      expect(res, `expected not-found for ${missingAsset}`).toEqual({ kind: "not-found" });
    }

    // Directory without index.html returns not-found for / and unknown non-file paths.
    const noIndexDir = await makeTempDir();
    const noIndexHandler = await createStaticFileHandler(noIndexDir);
    expect(await noIndexHandler.resolveRequest("/", false)).toEqual({ kind: "not-found" });
    expect(await noIndexHandler.resolveRequest("/unknown-route", false)).toEqual({
      kind: "not-found",
    });
  });

  it("blocks path traversal, encoded traversal, absolute paths, bad encoding, and symlinks outside root", async () => {
    const { rootDir, outsideDir, outsideSecretPath } = await createSampleStaticDir();

    await symlink(outsideSecretPath, join(rootDir, "escape-file.txt"));
    await symlink(join(outsideDir, "secret-no-ext"), join(rootDir, "escape-no-ext"));
    await symlink(outsideDir, join(rootDir, "escape-dir"));
    await symlink(join(rootDir, "my note.txt"), join(rootDir, "inside-link.txt"));

    const handler = await createStaticFileHandler(rootDir);

    for (const forbiddenUrl of [
      "/../secret.txt",
      "/assets/../../secret.txt",
      "/..",
      "/%2e%2e/secret.txt",
      "/%2e%2e%2fsecret.txt",
      "/assets/%2e%2e/%2e%2e/secret.txt",
      "/..%2fsecret.txt",
      "/..%5csecret.txt",
      "/%2e%2e%5csecret.txt",
      "//etc/passwd",
      "/%2fetc/passwd",
      "///etc/passwd",
      "/escape-file.txt",
      "/escape-no-ext",
      "/escape-dir",
      "/escape-dir/secret.txt",
    ]) {
      const res = await handler.resolveRequest(forbiddenUrl, false);
      expect(res, `expected forbidden for ${forbiddenUrl}`).toEqual({ kind: "forbidden" });
    }

    for (const badUrl of ["http://127.0.0.1/secret.txt", "relative/path", "/%E0%A4%A", "/a%00b"]) {
      const res = await handler.resolveRequest(badUrl, false);
      expect(res, `expected bad-request for ${badUrl}`).toEqual({ kind: "bad-request" });
    }

    // Requesting an absolute OS path as a URL path stays rooted inside rootDir.
    const absRes = await handler.resolveRequest(outsideSecretPath, false);
    expect(absRes).toEqual({ kind: "not-found" });

    // A symlink whose target stays inside rootDir is allowed.
    const insideRes = await handler.resolveRequest("/inside-link.txt", false);
    expect(insideRes.kind).toBe("file");
    if (insideRes.kind === "file") {
      expect(insideRes.body?.toString("utf8")).toBe("hello spaces");
    }

    // Even a symlinked index.html pointing outside rootDir is blocked.
    const symlinkIndexRoot = await makeTempDir();
    await symlink(outsideSecretPath, join(symlinkIndexRoot, "index.html"));
    const symlinkIndexHandler = await createStaticFileHandler(symlinkIndexRoot);
    expect(await symlinkIndexHandler.resolveRequest("/", false)).toEqual({ kind: "forbidden" });
    expect(await symlinkIndexHandler.resolveRequest("/spa-route", false)).toEqual({
      kind: "forbidden",
    });
  });
});
