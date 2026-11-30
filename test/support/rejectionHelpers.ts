import { expect, vi } from "vitest";

/**
 * Runs an async test body while stubbing `console.error` and asserting that
 * no `unhandledRejection` fires during or right after the body completes.
 */
export async function withNoUnhandledRejections(
  run: (consoleErrorSpy: ReturnType<typeof vi.spyOn>) => Promise<void>,
): Promise<void> {
  const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown): void => {
    unhandledRejections.push(reason);
  };
  process.on("unhandledRejection", onUnhandledRejection);
  try {
    await run(consoleErrorSpy);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(unhandledRejections).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandledRejection);
    consoleErrorSpy.mockRestore();
  }
}
