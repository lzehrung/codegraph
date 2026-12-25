/** What stands at a path: its content, and what the file system says without a look at the content. */
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import { isMissingPathError } from "./errors.js";
import { stripBom } from "./paths.js";

/**
 * The size and the times of a file. A program can write another text of the same size and set the time of the last write
 * back. The change time moves with every write all the same, and ordinary programs cannot set it.
 */
export type FileStamp = { size: number; mtimeMs: number; ctimeMs: number };

/** The clock of a disk can be this coarse: a stamp that is younger can also belong to a write that comes after it. */
export const STAMP_GRAIN_MS = 2_000;

/** The stamp of whatever stands at a path, or null for nothing. It rejects where the file system does not say. */
export async function readStamp(file: string): Promise<FileStamp | null> {
  try {
    const { size, mtimeMs, ctimeMs } = await fsp.stat(file);
    return { size, mtimeMs, ctimeMs };
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

/** Whether nobody wrote between two stamps of one file. A file system without change times never says so. */
export function isUntouched(before: FileStamp, now: FileStamp): boolean {
  const { size, mtimeMs, ctimeMs } = now;
  return ctimeMs > 0 && before.ctimeMs === ctimeMs && before.mtimeMs === mtimeMs && before.size === size;
}

/** The digest and the length of the text that a file held, or one of the words below. */
export type FileState = string;
export const NO_FILE: FileState = "";
/** There is a file, and nobody asks what it holds. */
export const SOME_FILE: FileState = "file";
/** There is something that nobody could read. */
export const UNREADABLE: FileState = "unreadable";
/** Two readers of one build saw different things there. No file is ever found in this state. */
export const MOVED: FileState = "moved";

/** What somebody found, by absolute path in `normalizePath` spelling. */
export type FileStates = ReadonlyMap<string, FileState>;

export function textDigest(text: string): FileState {
  const held = stripBom(text);
  return `${createHash("sha256").update(held).digest("hex")}:${Buffer.byteLength(held)}`;
}

/** How many bytes the text of a file had, or 0 where nobody read one. */
export function bytesHeld(state: FileState): number {
  return Number(state.split(":")[1] ?? 0);
}

/** The text of a file, and the state that it leaves behind. */
export async function readFileState(
  file: string,
  read: (file: string) => Promise<string> = (from) => fsp.readFile(from, "utf8"),
): Promise<{ text?: string; state: FileState }> {
  try {
    const text = await read(file);
    return { text, state: textDigest(text) };
  } catch (error) {
    return { state: isMissingPathError(error) ? NO_FILE : UNREADABLE };
  }
}
