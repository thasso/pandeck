import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { fileReadErrorText } from "./errors.ts";

/**
 * The file's text, or `undefined` only when it does not exist. Any other
 * failure (a permission error on the file or a parent directory, a path
 * component that is not a directory) throws: `existsSync` reports those as
 * "absent", and a store that then writes its defaults would replace data it
 * merely could not read.
 */
export function readTextIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Private JSON persistence only. Callers own normalization and any cache. */
export function createPrivateJsonFile(
  path: string,
  label: string,
  options: {
    /** Create parents with 0700; enforce also tightens an existing parent. */
    privateDirectory?: "create" | "enforce";
    /** Keep compact stores' existing JSON representation. */
    compact?: boolean;
    /** Shared stores use unique temp names; callers still own write locking. */
    uniqueTemp?: boolean;
  } = {},
) {
  return {
    read<Stored, Value>(
      normalize: (value: Stored | undefined) => Value,
    ): Value {
      try {
        const text = readTextIfPresent(path);
        return normalize(
          text === undefined ? undefined : (JSON.parse(text) as Stored),
        );
      } catch (err) {
        throw new Error(
          `Failed to read ${label} at ${path}: ${fileReadErrorText(err)}`,
        );
      }
    },
    write(value: unknown): void {
      const directory = dirname(path);
      mkdirSync(directory, {
        recursive: true,
        ...(options.privateDirectory ? { mode: 0o700 } : {}),
      });
      if (options.privateDirectory === "enforce") chmodSync(directory, 0o700);
      const tmp = options.uniqueTemp
        ? `${path}.${randomUUID()}.tmp`
        : `${path}.tmp`;
      const fd = openSync(tmp, options.uniqueTemp ? "wx" : "w", 0o600);
      try {
        try {
          fchmodSync(fd, 0o600);
          writeFileSync(
            fd,
            `${JSON.stringify(value, null, options.compact ? undefined : 2)}\n`,
            "utf8",
          );
        } finally {
          closeSync(fd);
        }
        renameSync(tmp, path);
      } finally {
        if (options.uniqueTemp) rmSync(tmp, { force: true });
      }
    },
  };
}
