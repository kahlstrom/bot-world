import { spawn, type ChildProcess } from "node:child_process";
import { unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isErrnoWithCode } from "../feed/persistence.ts";
import {
  formatSingleLineError,
  JOB_RECORD_SCHEMA,
  MAX_BOT_FIELD_LENGTH,
  MAX_JOB_LABEL_LENGTH,
  parseJobRecord,
  removeJobRecord,
  resolveJobsDir,
  writeJobRecord,
  type JobRecord,
} from "./registry.ts";

const USAGE_MESSAGE =
  'Usage: bot-world-job --bot "<name or id>" [--label <text>] -- <command...>';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

interface ParsedJobCliArgs {
  readonly bot: string | null;
  readonly label?: string;
  readonly warnings: readonly string[];
  readonly command: string;
  readonly commandArgs: readonly string[];
}

type ChildOutcome =
  | { readonly kind: "exit"; readonly code: number }
  | { readonly kind: "signal"; readonly signal: NodeJS.Signals }
  | { readonly kind: "spawn-error"; readonly error: unknown };

function consumeOptionValue(
  optionArgs: readonly string[],
  index: number,
  flag: "--bot" | "--label",
): { readonly value: string | null; readonly nextIndex: number } {
  const arg = optionArgs[index] ?? "";
  if (arg === flag) {
    const nextValue = optionArgs[index + 1];
    if (nextValue === undefined) {
      return { value: null, nextIndex: index };
    }
    return { value: nextValue, nextIndex: index + 1 };
  }
  return { value: arg.slice(flag.length + 1), nextIndex: index };
}

function parseJobCliArgs(argv: readonly string[]): ParsedJobCliArgs {
  const separatorIndex = argv.indexOf("--");
  if (separatorIndex === -1) {
    throw new CliUsageError("Missing `--` separator before command");
  }

  const optionArgs = argv.slice(0, separatorIndex);
  const commandParts = argv.slice(separatorIndex + 1);
  const [command, ...commandArgs] = commandParts;
  if (command === undefined || command.length === 0) {
    throw new CliUsageError("Missing command after `--`");
  }

  let bot: string | null = null;
  let seenBot = false;
  let botInvalid = false;
  let label: string | undefined;
  let seenLabel = false;
  const warnings: string[] = [];

  for (let i = 0; i < optionArgs.length; i += 1) {
    const arg = optionArgs[i];
    if (arg === undefined) {
      continue;
    }

    if (arg === "--bot" || arg.startsWith("--bot=")) {
      const { value, nextIndex } = consumeOptionValue(optionArgs, i, "--bot");
      i = nextIndex;
      if (seenBot) {
        if (!botInvalid) {
          warnings.push("Duplicate --bot option; running unregistered");
        }
        botInvalid = true;
        bot = null;
        continue;
      }
      seenBot = true;
      if (value === null || value.trim().length === 0) {
        warnings.push("Invalid --bot option; running unregistered");
        botInvalid = true;
        bot = null;
        continue;
      }
      if (value.length > MAX_BOT_FIELD_LENGTH) {
        warnings.push(
          `--bot exceeds ${MAX_BOT_FIELD_LENGTH} characters; running unregistered`,
        );
        botInvalid = true;
        bot = null;
        continue;
      }
      bot = value;
      continue;
    }

    if (arg === "--label" || arg.startsWith("--label=")) {
      const { value, nextIndex } = consumeOptionValue(optionArgs, i, "--label");
      i = nextIndex;
      if (seenLabel) {
        warnings.push("Duplicate --label option; ignoring extra value");
        continue;
      }
      seenLabel = true;
      if (value === null || value.trim().length === 0) {
        warnings.push("Invalid --label option; omitting label");
        continue;
      }
      if (value.length > MAX_JOB_LABEL_LENGTH) {
        const truncated = value.slice(0, MAX_JOB_LABEL_LENGTH);
        if (truncated.trim().length === 0) {
          warnings.push(
            `--label exceeds ${MAX_JOB_LABEL_LENGTH} characters and truncates to whitespace; omitting label`,
          );
          continue;
        }
        warnings.push(
          `--label exceeds ${MAX_JOB_LABEL_LENGTH} characters; truncating to ${MAX_JOB_LABEL_LENGTH} characters`,
        );
        label = truncated;
        continue;
      }
      label = value;
      continue;
    }

    throw new CliUsageError(`Unknown argument "${arg}"`);
  }

  if (!seenBot) {
    warnings.push("Missing --bot option; running unregistered");
  }

  return {
    bot: botInvalid ? null : bot,
    ...(label !== undefined ? { label } : {}),
    warnings,
    command,
    commandArgs,
  };
}

/**
 * Entry point for `bin/bot-world-job`. Registers a job record for the wrapper's
 * PID when possible (failing open on any registration or cleanup error), runs
 * the wrapped command with inherited stdio, forwards termination signals,
 * removes the job file on every exit path, and mirrors the child's exit code or
 * terminating signal.
 */
export async function runJobCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  let parsed: ParsedJobCliArgs;
  try {
    parsed = parseJobCliArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid arguments";
    process.stderr.write(`bot-world-job: ${message}\n${USAGE_MESSAGE}\n`);
    process.exitCode = 2;
    return;
  }

  for (const warning of parsed.warnings) {
    process.stderr.write(`bot-world-job: warning: ${warning}\n`);
  }

  let jobFilePath: string | null = null;
  let child: ChildProcess | null = null;
  let earlySignal: NodeJS.Signals | null = null;
  let warnedCleanupFailure = false;

  const warnCleanupFailureOnce = (error: unknown): void => {
    if (warnedCleanupFailure) {
      return;
    }
    warnedCleanupFailure = true;
    process.stderr.write(
      `bot-world-job: warning: failed to remove job file: ${formatSingleLineError(error)}\n`,
    );
  };

  const signalHandlers = new Map<NodeJS.Signals, () => void>();
  for (const signal of FORWARDED_SIGNALS) {
    const handler = (): void => {
      if (child !== null) {
        try {
          child.kill(signal);
        } catch (error) {
          if (!isErrnoWithCode(error, "ESRCH")) {
            process.stderr.write(`bot-world-job: failed to forward ${signal}\n`);
          }
        }
      } else if (earlySignal === null) {
        earlySignal = signal;
      }
    };
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }

  const removeSignalHandlers = (): void => {
    for (const [signal, handler] of signalHandlers) {
      process.off(signal, handler);
    }
    signalHandlers.clear();
  };

  const syncFallbackCleanup = (): void => {
    if (jobFilePath === null) {
      return;
    }
    const target = jobFilePath;
    jobFilePath = null;
    try {
      unlinkSync(target);
    } catch (error) {
      if (!isErrnoWithCode(error, "ENOENT")) {
        warnCleanupFailureOnce(error);
      }
    }
  };
  process.once("exit", syncFallbackCleanup);

  const cleanupJobFile = async (): Promise<void> => {
    if (jobFilePath === null) {
      return;
    }
    const target = jobFilePath;
    jobFilePath = null;
    try {
      await removeJobRecord(target);
    } catch (error) {
      warnCleanupFailureOnce(error);
    }
  };

  let outcome: ChildOutcome;
  try {
    if (parsed.bot !== null) {
      try {
        const jobsDir = resolveJobsDir(process.env);
        const record: JobRecord = parseJobRecord({
          schema: JOB_RECORD_SCHEMA,
          ...(UUID_PATTERN.test(parsed.bot) ? { botId: parsed.bot } : { botName: parsed.bot }),
          pid: process.pid,
          startedAt: Date.now(),
          ...(parsed.label !== undefined ? { label: parsed.label } : {}),
        });
        jobFilePath = await writeJobRecord(jobsDir, record);
      } catch (error) {
        jobFilePath = null;
        process.stderr.write(
          `bot-world-job: warning: failed to register job: ${formatSingleLineError(error)}\n`,
        );
      }
    }

    if (earlySignal !== null) {
      outcome = { kind: "signal", signal: earlySignal };
    } else {
      outcome = await new Promise<ChildOutcome>((resolveOutcome) => {
        const spawned = spawn(parsed.command, [...parsed.commandArgs], {
          stdio: "inherit",
        });
        child = spawned;

        spawned.once("error", (error) => {
          resolveOutcome({ kind: "spawn-error", error });
        });

        spawned.once("exit", (code, signal) => {
          if (signal !== null) {
            resolveOutcome({ kind: "signal", signal });
            return;
          }
          resolveOutcome({ kind: "exit", code: code ?? 1 });
        });
      });
    }
  } finally {
    try {
      await cleanupJobFile();
    } catch (error) {
      warnCleanupFailureOnce(error);
    }
    try {
      removeSignalHandlers();
    } catch (error) {
      process.stderr.write(
        `bot-world-job: warning: failed to remove signal handlers: ${formatSingleLineError(error)}\n`,
      );
    }
    try {
      process.off("exit", syncFallbackCleanup);
    } catch (error) {
      process.stderr.write(
        `bot-world-job: warning: failed to remove exit handler: ${formatSingleLineError(error)}\n`,
      );
    }
  }

  switch (outcome.kind) {
    case "exit": {
      process.exitCode = outcome.code;
      return;
    }
    case "signal": {
      process.kill(process.pid, outcome.signal);
      return;
    }
    case "spawn-error": {
      const err = outcome.error;
      const code = isErrnoWithCode(err, "ENOENT")
        ? 127
        : isErrnoWithCode(err, "EACCES")
          ? 126
          : 1;
      const detail = err instanceof Error ? err.message : "spawn failed";
      process.stderr.write(`bot-world-job: ${detail}\n`);
      process.exitCode = code;
      return;
    }
    default: {
      const unexpectedOutcome: never = outcome;
      throw new Error(`Unexpected child outcome: ${String(unexpectedOutcome)}`);
    }
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  await runJobCli(process.argv.slice(2));
}
