/**
 * What an index follows beside the texts of its listed files: configs and manifests, which a project can ignore, and the
 * places where imports look for a file that no listing has.
 *
 * Both engines hand over one list of them with what they found, and a place without a file counts like any other. A live
 * session, a reopened index and a saved graph ask this list whether the index still stands for these files.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { compareCodeUnits } from "../util/collections.js";
import { mapLimit } from "../util/concurrency.js";
import {
  bytesHeld,
  isUntouched,
  MOVED,
  NO_FILE,
  readFileState,
  readStamp,
  SOME_FILE,
  STAMP_GRAIN_MS,
  type FileStamp,
  type FileState,
  type FileStates,
} from "../util/file-state.js";
import { runWithProbeCache } from "../util/fs-probe-cache.js";
import { normalizePath } from "../util/paths.js";
import { fileExists } from "../util/workspace.js";
import type { JsonCandidateRecord } from "./build-cache/json-candidates.js";
import { cacheRelativePath } from "./build-cache/module-cache.js";
import type { ResolverConfigInputs } from "./types.js";

const CONCURRENCY = 64;

export type InputSources = {
  configs: ResolverConfigInputs | undefined;
  jsonCandidates: readonly JsonCandidateRecord[] | undefined;
  /** What others read or looked for, as they found it. */
  found: readonly (FileStates | undefined)[];
};

/** The one list of a build. It has to be made while the probes of the build still answer. */
export async function collectIndexInputs(
  projectRoot: string,
  { configs, jsonCandidates, found }: InputSources,
): Promise<FileStates> {
  const inputs = new Map<string, FileState>();
  const add = (file: string, state: FileState): void => {
    // path-identity: spelling -- Everybody spells an input as its importer or its directory leads to it.
    const known = inputs.get(file);
    // Whoever read the file says more than whoever only saw that there is one.
    const saysMore = known === undefined || (known === SOME_FILE && state !== NO_FILE);
    const agrees = known === state || (state === SOME_FILE && known !== NO_FILE);
    // path-identity: spelling -- See above.
    if (saysMore) inputs.set(file, state);
    // path-identity: spelling -- See above.
    else if (!agrees) inputs.set(file, MOVED);
  };
  for (const states of found) for (const [file, state] of states ?? []) add(file, state);
  configs?.readFiles.forEach((file, at) => add(file, configs.readDigests[at]!));
  // Only whether there is a file counts for these. One that nobody may take is there all the same.
  const candidates = jsonCandidates?.map(({ file }) => normalizePath(path.resolve(projectRoot, file))) ?? [];
  // path-identity: spelling -- See above. A file under two spellings is only looked at twice.
  await mapLimit([...new Set([...(configs?.absentFiles ?? []), ...candidates])], CONCURRENCY, async (file) => {
    add(file, (await fileExists(file)) ? SOME_FILE : NO_FILE);
  });
  return inputs;
}

/** Names a list of inputs, and `texts` with it, for what a later process keeps. Nothing for an index without any. */
export function digestIndexInputs(projectRoot: string, inputs: FileStates, texts = ""): string | undefined {
  if (!inputs.size && !texts) return undefined;
  const lines = Array.from(inputs, ([file, state]) => `${cacheRelativePath(projectRoot, file)}\0${state}\n`);
  const hash = createHash("sha256").update(`${texts}\n`);
  for (const line of lines.sort(compareCodeUnits)) hash.update(line);
  return hash.digest("hex");
}

export type InputChange = { file: string; bytes: number };

/** Inputs with one place whose stamp can speak for all of them. */
type InputGroup = { files: string[]; proof?: FileStamp | "nothing" };

export type InputCheck = {
  inputs: FileStates;
  groups: ReadonlyMap<string, InputGroup>;
  /** The inputs that are not as the build found them. */
  changes: () => Promise<InputChange[]>;
};

/**
 * Asks the disk which of some inputs are not as the build found them.
 *
 * A question that finds nothing makes the next one cheap: a file keeps its content as long as nobody touches it, and in a
 * directory that nobody touches no file appears. So the first question compares contents, and later ones take a single
 * look at each file and at each directory where something is missing. What `last` learned about the inputs of an earlier
 * index holds wherever both builds found the same.
 */
export function createInputCheck(
  inputs: FileStates,
  files: Iterable<string> = inputs.keys(),
  last?: InputCheck,
): InputCheck {
  const groups = new Map<string, InputGroup>();
  for (const file of files) {
    const place = inputs.get(file) === NO_FILE ? path.posix.dirname(file) : file;
    // path-identity: spelling -- The places come from one list with one spelling, and are only read.
    const group = groups.get(place);
    if (group) group.files.push(file);
    // path-identity: spelling -- See above.
    else groups.set(place, { files: [file] });
  }
  const isAsBefore = (file: string): boolean => {
    // path-identity: spelling -- See above.
    const before = last?.inputs.get(file);
    // path-identity: spelling -- See above.
    return before === inputs.get(file);
  };
  for (const [place, group] of groups) {
    const proof = last?.groups.get(place)?.proof;
    if (proof && group.files.every(isAsBefore)) group.proof = proof;
  }
  const changedIn = async (place: string, group: InputGroup): Promise<InputChange[]> => {
    const { proof, files: members } = group;
    const stamp = await readStamp(place);
    if (stamp ? typeof proof === "object" && isUntouched(proof, stamp) : proof === "nothing") return [];
    delete group.proof;
    const changed: InputChange[] = [];
    for (const file of members) {
      // path-identity: spelling -- See above.
      const found = inputs.get(file)!;
      if ((await stateNow(file, found)) === found) continue;
      // What a refresh has to take in: the file as it is now, or as it was when it went away.
      changed.push({ file, bytes: (await readStamp(file))?.size ?? bytesHeld(found) });
    }
    if (changed.length) return changed;
    if (!stamp) group.proof = "nothing";
    else if (Date.now() - stamp.ctimeMs > STAMP_GRAIN_MS) group.proof = stamp;
    return changed;
  };
  const changes = (): Promise<InputChange[]> =>
    runWithProbeCache(async () => {
      const changed = await mapLimit([...groups], CONCURRENCY, async ([place, group]) => {
        try {
          return await changedIn(place, group);
        } catch (error) {
          throw new Error(`Unable to verify freshness for ${place}`, { cause: error });
        }
      });
      return changed.flat();
    });
  return { inputs, groups, changes };
}

/** What the file is now, as far as the build looked at it. */
async function stateNow(file: string, found: FileState): Promise<FileState> {
  if (found === NO_FILE || found === SOME_FILE) return (await fileExists(file)) ? SOME_FILE : NO_FILE;
  return (await readFileState(file)).state;
}
