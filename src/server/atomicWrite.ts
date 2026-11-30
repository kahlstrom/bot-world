import { randomBytes } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * Writes UTF-8 text atomically to `filePath`: creates parent directories,
 * opens a uniquely named sibling temp file with exclusive creation (`wx`) and
 * mode `0o600`, fsyncs, closes, renames into place, and cleans up the temp
 * file on any error after creation.
 */
export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });

  const tempPath = join(
    dir,
    `.${basename(filePath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );

  let handle: Awaited<ReturnType<typeof open>> | null = null;
  let createdTemp = false;
  try {
    handle = await open(tempPath, "wx", 0o600);
    createdTemp = true;
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tempPath, filePath);
  } catch (error) {
    if (handle !== null) {
      await handle.close().catch(() => undefined);
    }
    if (createdTemp) {
      await rm(tempPath, { force: true }).catch(() => undefined);
    }
    throw error;
  }
}
