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
import { runWithProbeCache } from "../util/fs-probe-cache.js";
import type { Observation, Observations } from "../util/observation-types.js";
import {
  bytesHeld,
  isSettled,
  isUntouched,
  joinObservations,
  observeAgain,
  observeFiles,
  observeText,
  readStamp,
  STAMP_GRAIN_MS,
  type FileStamp,
} from "../util/observation.js";
import { directoriesAround, normalizePath } from "../util/paths.js";
import { readGoManifests } from "../util/resolution/go.js";
import type { JsonCandidateRecord } from "./build-cache/json-candidates.js";
import { cacheRelativePath } from "./build-cache/module-cache.js";
import type { ResolverConfigInputs } from "./types.js";

const CONCURRENCY = 64;

export type InputSources = {
  configs: ResolverConfigInputs | undefined;
  jsonCandidates: readonly JsonCandidateRecord[] | undefined;
  /** What others read or looked for, as they saw it. */
  found: readonly (Observations | undefined)[];
  /** The Go files whose imports the TypeScript engine resolves. It reads their manifests where an import needs them. */
  goFiles: readonly string[];
};

/** The one list of a build. It has to be made while the probes of the build still answer. */
export async function collectIndexInputs(
  projectRoot: string,
  { configs, jsonCandidates, found, goFiles }: InputSources,
): Promise<Observations> {
  const inputs = new Map<string, Observation>();
  const add = (file: string, seen: Observation): void => {
    // path-identity: spelling -- Everybody spells an input as its importer or its directory leads to it.
    const known = inputs.get(file);
    // path-identity: spelling -- See above.
    inputs.set(file, known === undefined ? seen : joinObservations(known, seen));
  };
  for (const states of found) for (const [file, seen] of states ?? []) add(file, seen);
  configs?.readFiles.forEach((file, at) => add(file, configs.readDigests[at]!));
  await readGoManifests(directoriesAround(normalizePath(path.resolve(projectRoot)), goFiles), async (wanted) => {
    const manifests = await mapLimit(wanted, CONCURRENCY, async (file) => {
      const { text, seen } = await observeText(file);
      add(file, seen);
      return text === undefined ? [] : [{ path: file, text }];
    });
    return manifests.flat();
  });
  // Only whether there is a file counts for these.
  const candidates = jsonCandidates?.map(({ file }) => normalizePath(path.resolve(projectRoot, file))) ?? [];
  // path-identity: spelling -- See above. A file under two spellings is only looked at twice.
  const places = new Set([...(configs?.absentFiles ?? []), ...candidates]);
  for (const [file, seen] of await observeFiles(projectRoot, places)) add(file, seen);
  return inputs;
}

/** Names a list of inputs, and `texts` with it, for what a later process keeps. Nothing for an index without any. */
export function digestIndexInputs(projectRoot: string, inputs: Observations, texts = ""): string | undefined {
  if (!inputs.size && !texts) return undefined;
  const lines = Array.from(inputs, ([file, seen]) => `${cacheRelativePath(projectRoot, file)}\0${seen}\n`);
  const hash = createHash("sha256").update(`${texts}\n`);
  for (const line of lines.sort(compareCodeUnits)) hash.update(line);
  return hash.digest("hex");
}

export type InputChange = { file: string; bytes: number };

/** Inputs with one place whose stamp can speak for all of them. */
type InputGroup = { files: string[]; proof?: FileStamp | "nothing" };

export type InputCheck = {
  inputs: Observations;
  groups: ReadonlyMap<string, InputGroup>;
  /** The inputs that are not as the build saw them. */
  changes: () => Promise<InputChange[]>;
};

/**
 * The inputs by the place that speaks for them, with the proofs of `last` that still hold. This is no part of
 * `createInputCheck`: a check lives as long as its index, and what it keeps of that function would keep `last` as well,
 * and through it every check before.
 */
function groupInputs(inputs: Observations, files: Iterable<string>, last: InputCheck | undefined) {
  const groups = new Map<string, InputGroup>();
  for (const file of files) {
    const seen = inputs.get(file);
    const place = seen === "absent" || seen === "no-path" ? path.posix.dirname(file) : file;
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
  return groups;
}

/**
 * Asks the disk which of some inputs are not as the build saw them.
 *
 * A question that finds nothing makes the next one cheap: a file keeps its content as long as nobody touches it, and in a
 * directory that nobody touches no file appears. So the first question looks at each input as the build did, and later
 * ones take a single look at each file and at each directory where something is missing. What `last` learned about the
 * inputs of an earlier index holds wherever both builds saw the same.
 */
export function createInputCheck(
  projectRoot: string,
  inputs: Observations,
  files: Iterable<string> = inputs.keys(),
  last?: InputCheck,
): InputCheck {
  const groups = groupInputs(inputs, files, last);
  const changedIn = async (place: string, group: InputGroup): Promise<InputChange[]> => {
    const { proof, files: members } = group;
    const stamp = await readStamp(place);
    if (stamp && proof && isUntouched(proof, stamp)) return [];
    delete group.proof;
    const changed: InputChange[] = [];
    let canProve = !!stamp;
    for (const file of members) {
      // path-identity: spelling -- See above.
      const before = inputs.get(file)!;
      canProve &&= isSettled(before);
      if ((await observeAgain(projectRoot, file, before)) === before) continue;
      const now = await readStamp(file);
      // What a refresh has to take in: the file as it is now, or as it was when it went away.
      changed.push({ file, bytes: now && now !== "nothing" ? now.size : bytesHeld(before) });
    }
    const isYoung = stamp && stamp !== "nothing" && Date.now() - stamp.ctimeMs <= STAMP_GRAIN_MS;
    if (stamp && canProve && !isYoung && !changed.length) group.proof = stamp;
    return changed;
  };
  const changes = (): Promise<InputChange[]> =>
    runWithProbeCache(async () => {
      const changed = await mapLimit([...groups], CONCURRENCY, ([place, group]) => changedIn(place, group));
      return changed.flat();
    });
  return { inputs, groups, changes };
}
