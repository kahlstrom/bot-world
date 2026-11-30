import { open, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isErrnoWithCode } from "../feed/persistence.ts";

const CONTENT_TYPES: ReadonlyMap<string, string> = new Map([
  [".html", "text/html; charset=utf-8"],
  [".htm", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".cjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".ico", "image/x-icon"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".ttf", "font/ttf"],
  [".otf", "font/otf"],
  [".txt", "text/plain; charset=utf-8"],
  [".wasm", "application/wasm"],
  [".webmanifest", "application/manifest+json; charset=utf-8"],
]);

const DEFAULT_CONTENT_TYPE = "application/octet-stream";
const INDEX_FILE = "index.html";

interface StaticFilePayload {
  readonly kind: "file";
  readonly contentType: string;
  readonly contentLength: number;
  readonly body: Buffer | null;
}

type StaticFileResult =
  | StaticFilePayload
  | { readonly kind: "not-found" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "bad-request" };

export interface StaticFileHandler {
  readonly resolveRequest: (rawUrl: string, headOnly: boolean) => Promise<StaticFileResult>;
}

type ParsedPathResult =
  | { readonly kind: "ok"; readonly segments: readonly string[] }
  | { readonly kind: "forbidden" }
  | { readonly kind: "bad-request" };

type SafeReadResult =
  | StaticFilePayload
  | { readonly kind: "directory" }
  | { readonly kind: "missing" }
  | { readonly kind: "forbidden" };

function contentTypeForPath(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return CONTENT_TYPES.get(ext) ?? DEFAULT_CONTENT_TYPE;
}

function isInsideRoot(canonicalRoot: string, targetPath: string): boolean {
  const rel = relative(canonicalRoot, targetPath);
  if (rel === "") {
    return true;
  }
  if (isAbsolute(rel)) {
    return false;
  }
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

function stripQueryAndHash(rawUrl: string): string {
  const queryIndex = rawUrl.indexOf("?");
  const hashIndex = rawUrl.indexOf("#");
  if (queryIndex === -1 && hashIndex === -1) {
    return rawUrl;
  }
  if (queryIndex === -1) {
    return rawUrl.slice(0, hashIndex);
  }
  if (hashIndex === -1) {
    return rawUrl.slice(0, queryIndex);
  }
  return rawUrl.slice(0, Math.min(queryIndex, hashIndex));
}

function parseSafeRelativeSegments(rawUrl: string): ParsedPathResult {
  const rawPath = stripQueryAndHash(rawUrl);
  if (!rawPath.startsWith("/")) {
    return { kind: "bad-request" };
  }
  if (rawPath.startsWith("//") || rawPath.includes("\\")) {
    return { kind: "forbidden" };
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { kind: "bad-request" };
  }

  if (decoded.includes("\0")) {
    return { kind: "bad-request" };
  }
  if (decoded.startsWith("//") || decoded.includes("\\")) {
    return { kind: "forbidden" };
  }

  const segments: string[] = [];
  for (const part of decoded.split("/")) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      if (segments.length === 0) {
        return { kind: "forbidden" };
      }
      segments.pop();
      continue;
    }
    segments.push(part);
  }

  return { kind: "ok", segments };
}

function looksLikeAssetPath(segments: readonly string[]): boolean {
  const lastSegment = segments[segments.length - 1];
  if (lastSegment === undefined) {
    return false;
  }
  return extname(lastSegment) !== "" || lastSegment.startsWith(".");
}

async function readSafeFile(
  canonicalRoot: string,
  candidatePath: string,
  headOnly: boolean,
): Promise<SafeReadResult> {
  if (!isInsideRoot(canonicalRoot, candidatePath)) {
    return { kind: "forbidden" };
  }

  let realTarget: string;
  try {
    realTarget = await realpath(candidatePath);
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT") || isErrnoWithCode(error, "ENOTDIR")) {
      return { kind: "missing" };
    }
    throw error;
  }

  if (!isInsideRoot(canonicalRoot, realTarget)) {
    return { kind: "forbidden" };
  }

  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(realTarget, "r");
    const info = await handle.stat();
    if (info.isDirectory()) {
      return { kind: "directory" };
    }
    if (!info.isFile()) {
      return { kind: "forbidden" };
    }
    const body = headOnly ? null : await handle.readFile();
    return {
      kind: "file",
      contentType: contentTypeForPath(realTarget),
      contentLength: body === null ? info.size : body.byteLength,
      body,
    };
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT") || isErrnoWithCode(error, "ENOTDIR")) {
      return { kind: "missing" };
    }
    if (isErrnoWithCode(error, "EISDIR")) {
      return { kind: "directory" };
    }
    throw error;
  } finally {
    if (handle !== null) {
      await handle.close();
    }
  }
}

/**
 * Creates a safe static file handler rooted at `rootDir`.
 * Validates that `rootDir` is an existing directory, normalizes request paths,
 * blocks traversal and symlinks that escape the root, and serves `index.html`
 * for `/` and unknown non-file SPA routes while returning 404 for missing assets.
 */
export async function createStaticFileHandler(rootDir: string): Promise<StaticFileHandler> {
  if (rootDir.trim().length === 0) {
    throw new Error("Invalid staticDir: must be a non-empty path");
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(resolve(rootDir));
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT") || isErrnoWithCode(error, "ENOTDIR")) {
      throw new Error(`Invalid staticDir: directory does not exist (${rootDir})`, {
        cause: error,
      });
    }
    throw error;
  }

  const rootInfo = await stat(canonicalRoot);
  if (!rootInfo.isDirectory()) {
    throw new Error(`Invalid staticDir: path is not a directory (${rootDir})`);
  }

  const indexPath = join(canonicalRoot, INDEX_FILE);

  const serveIndex = async (headOnly: boolean): Promise<StaticFileResult> => {
    const result = await readSafeFile(canonicalRoot, indexPath, headOnly);
    switch (result.kind) {
      case "file":
        return result;
      case "forbidden":
        return { kind: "forbidden" };
      case "missing":
      case "directory":
        return { kind: "not-found" };
      default: {
        const unreachable: never = result;
        return unreachable;
      }
    }
  };

  const resolveRequest = async (rawUrl: string, headOnly: boolean): Promise<StaticFileResult> => {
    const parsed = parseSafeRelativeSegments(rawUrl);
    if (parsed.kind !== "ok") {
      return parsed;
    }

    if (parsed.segments.length === 0) {
      return await serveIndex(headOnly);
    }

    const candidatePath = join(canonicalRoot, ...parsed.segments);
    const result = await readSafeFile(canonicalRoot, candidatePath, headOnly);
    switch (result.kind) {
      case "file":
        return result;
      case "forbidden":
        return { kind: "forbidden" };
      case "missing":
      case "directory":
        if (looksLikeAssetPath(parsed.segments)) {
          return { kind: "not-found" };
        }
        return await serveIndex(headOnly);
      default: {
        const unreachable: never = result;
        return unreachable;
      }
    }
  };

  return {
    resolveRequest,
  };
}
