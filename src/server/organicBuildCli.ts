import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { isRecord } from "../shared/isRecord.ts";

const DEFAULT_ORGANIC_SERVER_URL = "http://127.0.0.1:4310";
const URL_ENV_VAR = "BOT_WORLD_URL";
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"]);
const MAX_STDIN_BYTES = 512 * 1024;

const USAGE_MESSAGE = [
  "Usage: bot-world-build <catalog|summary|apply> [options]",
  "  catalog [--url <url>]                     List floors, walls, and all 37 items",
  "  summary [--url <url>] [--limit <n>]       Inspect dimensions, regions, ownership, personas, and log",
  "  apply [--url <url>] [--file <path>]       Apply JSON actions from --file or stdin",
].join("\n");

type BuildCliCommand = "catalog" | "summary" | "apply";

interface ParsedBuildCliArgs {
  readonly kind: "run";
  readonly command: BuildCliCommand;
  readonly baseUrl: string;
  readonly limit?: number;
  readonly filePath?: string;
}

type ParseBuildCliResult = { readonly kind: "help" } | ParsedBuildCliArgs;

class BuildCliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuildCliUsageError";
  }
}

function normalizeLoopbackUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BuildCliUsageError(`Invalid --url "${rawUrl}": expected http://127.0.0.1:<port>`);
  }
  if (parsed.protocol !== "http:") {
    throw new BuildCliUsageError(`Invalid --url "${rawUrl}": only http:// URLs are supported`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new BuildCliUsageError(
      `Invalid --url "${rawUrl}": only loopback hosts (127.0.0.1 or localhost) are allowed`,
    );
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

function consumeFlagValue(
  argv: readonly string[],
  index: number,
  flag: string,
): { readonly value: string; readonly nextIndex: number } {
  const arg = argv[index] ?? "";
  if (arg === flag) {
    const next = argv[index + 1];
    if (next === undefined || next.length === 0) {
      throw new BuildCliUsageError(`Missing value for ${flag}`);
    }
    return { value: next, nextIndex: index + 1 };
  }
  const inline = arg.slice(flag.length + 1);
  if (inline.length === 0) {
    throw new BuildCliUsageError(`Missing value for ${flag}`);
  }
  return { value: inline, nextIndex: index };
}

function parseBuildCliArgs(argv: readonly string[]): ParseBuildCliResult {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { kind: "help" };
  }

  let command: BuildCliCommand | null = null;
  let rawUrl = process.env[URL_ENV_VAR]?.trim() || DEFAULT_ORGANIC_SERVER_URL;
  let limit: number | undefined;
  let filePath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--url" || arg.startsWith("--url=")) {
      const { value, nextIndex } = consumeFlagValue(argv, i, "--url");
      rawUrl = value;
      i = nextIndex;
      continue;
    }
    if (arg === "--limit" || arg.startsWith("--limit=")) {
      const { value, nextIndex } = consumeFlagValue(argv, i, "--limit");
      if (!/^\d+$/.test(value)) {
        throw new BuildCliUsageError(`Invalid --limit "${value}": expected positive integer`);
      }
      const parsedLimit = Number(value);
      if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
        throw new BuildCliUsageError(`Invalid --limit "${value}": expected positive integer`);
      }
      limit = parsedLimit;
      i = nextIndex;
      continue;
    }
    if (arg === "--file" || arg.startsWith("--file=") || arg === "-f") {
      const flagName = arg === "-f" ? "-f" : "--file";
      const { value, nextIndex } = consumeFlagValue(argv, i, flagName);
      filePath = value;
      i = nextIndex;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new BuildCliUsageError(`Unknown option "${arg}"`);
    }
    if (command !== null) {
      throw new BuildCliUsageError(`Unexpected positional argument "${arg}"`);
    }
    if (arg === "catalog" || arg === "summary" || arg === "apply") {
      command = arg;
      continue;
    }
    throw new BuildCliUsageError(
      `Unknown command "${arg}": expected catalog, summary, or apply`,
    );
  }

  if (command === null) {
    throw new BuildCliUsageError("Missing command: expected catalog, summary, or apply");
  }
  if (limit !== undefined && command !== "summary") {
    throw new BuildCliUsageError("--limit is only supported with the summary command");
  }
  if (filePath !== undefined && command !== "apply") {
    throw new BuildCliUsageError("--file is only supported with the apply command");
  }

  return {
    kind: "run",
    command,
    baseUrl: normalizeLoopbackUrl(rawUrl),
    ...(limit !== undefined ? { limit } : {}),
    ...(filePath !== undefined ? { filePath } : {}),
  };
}

async function readStdinUtf8(): Promise<string> {
  return await new Promise<string>((resolveText, rejectText) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    process.stdin.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_STDIN_BYTES) {
        rejectText(new BuildCliUsageError("Input JSON exceeds maximum allowed size"));
        process.stdin.destroy();
        return;
      }
      chunks.push(buf);
    });
    process.stdin.on("end", () => {
      resolveText(Buffer.concat(chunks).toString("utf8"));
    });
    process.stdin.on("error", (err: Error) => {
      rejectText(err);
    });
  });
}

async function readApplyPayloadText(filePath: string | undefined): Promise<string> {
  let rawText: string;
  if (filePath !== undefined) {
    try {
      rawText = await readFile(resolve(filePath), "utf8");
    } catch (error) {
      const detail = error instanceof Error ? error.message : "unable to read file";
      throw new BuildCliUsageError(`Failed to read --file "${filePath}": ${detail}`);
    }
  } else {
    rawText = await readStdinUtf8();
  }

  if (rawText.trim().length === 0) {
    throw new BuildCliUsageError("Empty JSON input for apply");
  }
  try {
    JSON.parse(rawText);
  } catch {
    throw new BuildCliUsageError("Invalid JSON input for apply");
  }
  return rawText;
}

function formatErrorPayload(status: number, bodyText: string): string {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (isRecord(parsed) && typeof parsed.error === "string" && parsed.error.length > 0) {
      return `HTTP ${status}: ${parsed.error}`;
    }
  } catch {
    // Non-JSON response body.
  }
  const trimmed = bodyText.trim();
  return trimmed.length > 0 ? `HTTP ${status}: ${trimmed}` : `HTTP ${status}`;
}

/**
 * Entry point for `bin/bot-world-build`. Queries `GET /api/organic/catalog`,
 * `GET /api/organic/summary`, or posts JSON payloads to `POST /api/organic/actions`.
 */
export async function runOrganicBuildCli(
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  let parsed: ParseBuildCliResult;
  try {
    parsed = parseBuildCliArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid arguments";
    process.stderr.write(`bot-world-build: ${message}\n${USAGE_MESSAGE}\n`);
    process.exitCode = 2;
    return;
  }

  if (parsed.kind === "help") {
    process.stdout.write(`${USAGE_MESSAGE}\n`);
    return;
  }

  let endpoint: string;
  let init: RequestInit;
  if (parsed.command === "catalog") {
    endpoint = `${parsed.baseUrl}/api/organic/catalog`;
    init = { method: "GET" };
  } else if (parsed.command === "summary") {
    const query = parsed.limit !== undefined ? `?limit=${parsed.limit}` : "";
    endpoint = `${parsed.baseUrl}/api/organic/summary${query}`;
    init = { method: "GET" };
  } else {
    let payloadText: string;
    try {
      payloadText = await readApplyPayloadText(parsed.filePath);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid apply input";
      process.stderr.write(`bot-world-build: ${message}\n${USAGE_MESSAGE}\n`);
      process.exitCode = 2;
      return;
    }
    endpoint = `${parsed.baseUrl}/api/organic/actions`;
    init = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payloadText,
    };
  }

  let response: Response;
  try {
    response = await fetch(endpoint, init);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "request failed";
    process.stderr.write(`bot-world-build: request failed (${endpoint}): ${detail}\n`);
    process.exitCode = 1;
    return;
  }

  const responseText = await response.text();
  if (!response.ok) {
    process.stderr.write(`bot-world-build: ${formatErrorPayload(response.status, responseText)}\n`);
    process.exitCode = 1;
    return;
  }

  try {
    const parsedResponse: unknown = JSON.parse(responseText);
    process.stdout.write(`${JSON.stringify(parsedResponse, null, 2)}\n`);
  } catch {
    process.stdout.write(responseText.endsWith("\n") ? responseText : `${responseText}\n`);
  }
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await runOrganicBuildCli(process.argv.slice(2));
}
