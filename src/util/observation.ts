/**
 * What somebody sees at a path. Whatever a build learns from the disk beside the texts of its listed files it sees here,
 * and so does whoever asks later whether the build still stands. So both call one thing the same, and nothing passes for
 * something else: a folder that nobody can list is no empty one, and a file that a build may not read is there.
 */
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import { mapLimit } from "./concurrency.js";
import { OutsideProjectRootError } from "./confined-file.js";
import { isMissingPathError } from "./errors.js";
import { currentProbeCache, currentResolutionProbes, type ResolutionProbeLog } from "./fs-probe-cache.js";
import { isFilePathWithinRoot, isPhysicalPathWithinRoot, normalizePath, stripBom } from "./paths.js";

const CONCURRENCY = 64;

/**
 * - The digest and the length of a text: a file holds it.
 * - `file`: there is one, and nobody asks what it holds.
 * - `absent`: there is none.
 * - `directory`, `no-path`: the resolver saw a directory, or saw neither a file nor a directory.
 * - `excluded`: there is one that leads out of the project, where nobody may follow it.
 * - `unreadable`: somebody asked what it holds, and the system refused.
 * - `unknown`: somebody asked whether there is one, and the system refused.
 * - `moved`: two looks of one build saw different things. No look by itself ever ends like this.
 */
export type Observation = Text | Place | "unreadable" | "moved";
type Text = `${string}:${number}`;
type Place = "file" | "absent" | "excluded" | "unknown" | "directory" | "no-path";

const PLACES: ReadonlySet<Observation> = new Set<Place>([
  "file",
  "absent",
  "excluded",
  "unknown",
  "directory",
  "no-path",
]);
const isPlace = (seen: Observation): boolean => PLACES.has(seen);

/** What somebody saw, by absolute path in `normalizePath` spelling. */
export type Observations = ReadonlyMap<string, Observation>;

/**
 * Whether the same is there for as long as nobody touches it. What the system refuses it can grant at any moment, when
 * another program lets go of a file for example, and nothing on the disk tells of that.
 */
export function isSettled(seen: Observation): boolean {
  return seen !== "unreadable" && seen !== "unknown" && seen !== "moved";
}

/** What two looks at one path say together. Whoever read a file says more about it than whoever only saw that it is there. */
export function joinObservations(one: Observation, other: Observation): Observation {
  if (one === other) return one;
  if (one === "absent" || other === "absent") return "moved";
  if (isPlace(one) && isPlace(other)) return one === "unknown" || other === "unknown" ? "unknown" : "excluded";
  if (isPlace(other)) return one;
  return isPlace(one) ? other : "moved";
}

export function textDigest(text: string): Text {
  const held = stripBom(text);
  return `${createHash("sha256").update(held).digest("hex")}:${Buffer.byteLength(held)}`;
}

/** How many bytes the text of a file had, or 0 where nobody read one. */
export function bytesHeld(seen: Observation): number {
  return Number(seen.split(":")[1] ?? 0);
}

/** What a look saw that failed. */
function failure<T>(error: unknown, refused: T): T | "absent" | "excluded" {
  if (isMissingPathError(error)) return "absent";
  return error instanceof OutsideProjectRootError ? "excluded" : refused;
}

/** Reads the text of a file. `read` rejects where there is none, or where the build may not or cannot read it. */
export async function observeText(
  file: string,
  read: (file: string) => Promise<string> = (from) => fsp.readFile(from, "utf8"),
): Promise<{ text?: string; seen: Observation }> {
  try {
    const text = await read(file);
    const seen = textDigest(text);
    noteRead(file, seen);
    return { text, seen };
  } catch (error) {
    const seen = failure(error, "unreadable" as const);
    noteRead(file, seen);
    return { seen };
  }
}

function noteRead(file: string, seen: Observation): void {
  const log = currentResolutionProbes();
  if (!log) return;
  const before = log.texts.get(file);
  log.texts.set(file, before === undefined ? seen : joinObservations(before, seen));
}

/** Looks which files there are, without a look into them. */
export async function observeFiles(projectRoot: string, files: Iterable<string>): Promise<Map<string, Observation>> {
  return new Map(
    await mapLimit([...files], CONCURRENCY, async (file) => [file, await observeFile(projectRoot, file)] as const),
  );
}

/** Publishes what the resolver saw, checking confinement without treating a racing write as settled. */
export async function collectResolutionProbes(
  root: string,
  { paths, texts }: ResolutionProbeLog,
  inputs: Map<string, Observation>,
): Promise<void> {
  const candidates = [...paths].filter(([file]) => !texts.has(file) && isFilePathWithinRoot(root, file));
  await mapLimit(candidates, CONCURRENCY, async ([file, kind]) => {
    const before = kind === "file" || kind === "directory" || kind === "moved" ? kind : "no-path";
    const now = before === "moved" ? before : await observeResolverPath(root, file);
    const agrees = before === now || (before === "file" && now === "excluded");
    inputs.set(normalizePath(file), agrees || now === "unknown" ? now : "moved");
  });
  for (const [file, seen] of texts) {
    if (isFilePathWithinRoot(root, file)) inputs.set(normalizePath(file), seen);
  }
}

async function observeResolverPath(root: string, file: string): Promise<Place> {
  let kind = await currentProbeCache()?.listedKind(file, true);
  if (kind === undefined) {
    try {
      const stat = await fsp.stat(file);
      if (stat.isDirectory()) return "directory";
      kind = stat.isFile() ? "file" : "other";
    } catch (error) {
      return isMissingPathError(error) ? "no-path" : "unknown";
    }
  }
  if (kind === "directory") return "directory";
  if (kind !== "file") return "no-path";
  return (await isPhysicalPathWithinRoot(root, file)) ? "file" : "excluded";
}

async function observeFile(projectRoot: string, file: string): Promise<Place> {
  // One import can ask for twenty files, and hardly any is there. The list of their folder tells that at once.
  const listed = await currentProbeCache()?.listedKind(file, true);
  if (listed === undefined) {
    try {
      if (!(await fsp.stat(file)).isFile()) return "absent";
    } catch (error) {
      return failure(error, "unknown");
    }
  } else if (listed !== "file") {
    return "absent";
  }
  return (await isPhysicalPathWithinRoot(projectRoot, file)) ? "file" : "excluded";
}

/** Asks once more what somebody asked who saw `before`: what a file holds, or whether there is one. */
export async function observeAgain(projectRoot: string, file: string, before: Observation): Promise<Observation> {
  if (before === "directory" || before === "no-path") return await observeResolverPath(projectRoot, file);
  return isPlace(before) ? await observeFile(projectRoot, file) : (await observeText(file)).seen;
}

/**
 * Which file stands at a path, with its size and its times. A program can write another text of the same size and set the
 * time of the last write back. The change time moves with every write all the same, and ordinary programs cannot set it.
 */
export type FileStamp = { ino: number; size: number; mtimeMs: number; ctimeMs: number };

/** The clock of a disk can be this coarse: a stamp that is younger can also belong to a write that comes after it. */
export const STAMP_GRAIN_MS = 2_000;

/** The stamp of whatever stands at a path, `nothing` for nothing, or undefined where the system does not say. */
export async function readStamp(file: string): Promise<FileStamp | "nothing" | undefined> {
  try {
    const { ino, size, mtimeMs, ctimeMs } = await fsp.stat(file);
    return { ino, size, mtimeMs, ctimeMs };
  } catch (error) {
    return isMissingPathError(error) ? "nothing" : undefined;
  }
}

/** Whether nobody wrote between two stamps of one path. A file system without change times never says so. */
export function isUntouched(before: FileStamp | "nothing", now: FileStamp | "nothing"): boolean {
  if (before === "nothing" || now === "nothing") return before === now;
  const { ino, size, mtimeMs, ctimeMs } = now;
  const isSameFile = before.ino === ino && before.size === size;
  return isSameFile && ctimeMs > 0 && before.ctimeMs === ctimeMs && before.mtimeMs === mtimeMs;
}
