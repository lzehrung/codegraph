import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertAnswerScratchDirectory,
  discoverAnswerRoots,
  discoverPinnedAnswerRoots,
  pinnedAnswerManifest,
} from "./answer-snapshot-lib.mjs";
import { buildIdentity, identityKey, reviewInputs } from "./review-evidence-cache.mjs";

const POSITION = String.raw`(.+?):(\d+):(\d+)`;
const QUOTED = String.raw`("(?:[^"\\]|\\.)*")`;
const GOTO = new RegExp(`^goto ${POSITION} ${QUOTED} -> `, "u");
const REFERENCE = new RegExp(`^refs? ${POSITION}-(\\d+):(\\d+) (\\S+) ${QUOTED} -> `, "u");
const DEFINITION = new RegExp(`^${POSITION}-\\d+:\\d+ \\S+ ${QUOTED}`, "u");
export const DEFAULT_MAX_TARGETS = 3000;

function decodeSnapshotText(text, json = false) {
  return text.replace(/(\\+)u\{([0-9a-f]+)\}/gu, (escaped, slashes, hex) => {
    if (json && slashes.length % 2 === 0) return escaped;
    return `${slashes.slice(1)}${String.fromCodePoint(Number.parseInt(hex, 16))}`;
  });
}

function snapshotTarget(record) {
  if (record.startsWith("goto ")) {
    const match = GOTO.exec(record);
    if (!match) throw new Error(`Invalid goto record: ${record}`);
    const [, file, line, column] = match;
    return { file: decodeSnapshotText(file), line: Number(line), column: Number(column) };
  }
  if (!record.startsWith("ref ") && !record.startsWith("refs ")) return undefined;
  const match = REFERENCE.exec(record);
  if (!match) throw new Error(`Invalid reference record: ${record}`);
  const [, file, line, column, endLine, endColumn, kind, name] = match;
  return {
    file: decodeSnapshotText(file),
    line: Number(line),
    column: Number(column),
    declaration: {
      endLine: Number(endLine),
      endColumn: Number(endColumn),
      kind,
      name: JSON.parse(decodeSnapshotText(name, true)),
    },
  };
}

function positionKey({ file, line, column }) {
  return JSON.stringify([file, line, column]);
}

export function targetKey({ file, line, column, declaration }) {
  return JSON.stringify([file, line, column, declaration]);
}

function* lines(text) {
  for (let start = 0; start < text.length; ) {
    const end = text.indexOf("\n", start);
    const stop = end < 0 ? text.length : end;
    yield text.slice(start, text.charCodeAt(stop - 1) === 13 ? stop - 1 : stop);
    start = stop + 1;
  }
}

function answerKind(query, [base, head]) {
  const succeeded = (answer) => answer === "ok" || answer?.startsWith("ok ");
  if (succeeded(head) && !succeeded(base)) return `${query}-gained`;
  if (succeeded(base) && !succeeded(head)) return `${query}-lost`;
  if (!base || !head) return `${query}-record-${head ? "added" : "removed"}`;
  if (!succeeded(base)) return `${query}-unavailable-changed`;
  return `${query}-metadata`;
}

function definitionOf(answer) {
  return DEFINITION.exec(answer?.slice(3))?.[0];
}

function changeKinds({ goto, refs, sites }) {
  const kinds = [];
  for (const [query, pair] of [
    ["goto", goto],
    ["refs", refs],
  ]) {
    if (!pair) continue;
    const kind = answerKind(query, pair);
    if (kind === `${query}-metadata` && definitionOf(pair[0]) !== definitionOf(pair[1])) {
      kinds.push(`${query}-moved`);
    } else {
      kinds.push(kind);
    }
    if (query === "refs" && pair.every((value) => value?.startsWith("ok "))) {
      const coverage = (value) =>
        / coverage=.*?(?= count=\d+(?: |$))/u.exec(value.slice(3 + (definitionOf(value)?.length ?? 0)))?.[0];
      if (coverage(pair[0]) !== coverage(pair[1])) kinds.push("refs-coverage");
    }
  }
  if (sites & 1) kinds.push("reference-site-removed");
  if (sites & 2) kinds.push("reference-site-added");
  if (sites & 4) kinds.push("reference-site-metadata");
  return kinds;
}

// Merge in snapshot order. A declaration can have many adjacent ref rows; parse its target once.
export function diffSnapshotTargets(before, after, collectUnchanged = false, classify = false) {
  const changed = new Map();
  const unchanged = new Map();
  if (!collectUnchanged && before === after) return { changed: [], unchanged: [] };
  const left = lines(before);
  const right = lines(after);
  let l = left.next().value;
  let r = right.next().value;
  let prefix;
  let entry;
  let site;
  let balance = 0;
  function finishSite() {
    if (site !== undefined) {
      if (balance < 0) entry.sites |= 1;
      else if (balance > 0) entry.sites |= 2;
      else entry.sites |= 4;
    }
    site = undefined;
    balance = 0;
  }
  while (l !== undefined || r !== undefined) {
    if (l === r) {
      if (collectUnchanged && l.startsWith("refs ")) {
        const target = snapshotTarget(l);
        unchanged.set(targetKey(target), target);
      }
      l = left.next().value;
      r = right.next().value;
      continue;
    }
    const side = Number(r !== undefined && (l === undefined || r < l));
    const record = side ? r : l;
    if (side) r = right.next().value;
    else l = left.next().value;
    const isSite = record.startsWith("ref ");
    if (!isSite || !prefix || !record.startsWith(prefix)) {
      finishSite();
      const match = (record.startsWith("goto ") ? GOTO : REFERENCE).exec(record);
      if (!match) {
        snapshotTarget(record); // Preserve malformed-record diagnostics.
        continue;
      }
      prefix = match[0];
      const target = snapshotTarget(record);
      const key = targetKey(target);
      entry = changed.get(key);
      if (!entry) {
        entry = { target, sites: 0 };
        changed.set(key, entry);
      }
    }
    if (!classify) continue;
    const answer = record.slice(prefix.length);
    if (isSite) {
      const identity = answer.slice(0, answer.indexOf(" order="));
      if (identity !== site) finishSite();
      site = identity;
      balance += side ? 1 : -1;
    } else {
      const query = record.startsWith("goto ") ? "goto" : "refs";
      (entry[query] ??= [undefined, undefined])[side] = answer;
    }
  }
  finishSite();
  const targets = [...changed.values()].map(({ target }) => target);
  const changedPositions = collectUnchanged ? new Set(targets.map(positionKey)) : undefined;
  return {
    changed: targets,
    unchanged: changedPositions
      ? [...unchanged.values()].filter((target) => !changedPositions.has(positionKey(target)))
      : [],
    ...(classify ? { kinds: [...changed.values()].map(changeKinds) } : {}),
  };
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function fileDigest(file) {
  try {
    return digest(fs.readFileSync(file));
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return "absent";
    throw error;
  }
}

function gitOutput(directory, args) {
  const result = spawnSync("git", ["-C", directory, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    windowsHide: true,
  });
  if (result.error && result.error.code !== "ENOENT") throw result.error;
  return result.status === 0 ? result.stdout.trimEnd() : undefined;
}

function ignoreInputs(directory) {
  const git = gitOutput(directory, [
    "rev-parse",
    "--show-prefix",
    "--path-format=absolute",
    "--git-path",
    "info/exclude",
  ]);
  if (git === undefined) return [];
  const [prefix, localExclude] = git.split(/\r?\n/);
  const configured = gitOutput(directory, ["config", "--path", "--get", "core.excludesFile"]);
  const configuredPath = configured && (path.isAbsolute(configured) ? configured : path.resolve(directory, configured));
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const rules = [fileDigest(localExclude), fileDigest(configuredPath || path.join(configHome, "git", "ignore"))];
  // The project tree already includes its own .gitignore; Git can also use rules above that tree.
  for (const segment of prefix.split("/")) {
    if (!segment) continue;
    directory = path.dirname(directory);
    rules.push(fileDigest(path.join(directory, ".gitignore")));
  }
  return [prefix, rules];
}

function treeDigest(root, skipGit = false) {
  const hash = createHash("sha256");
  function visit(directory, prefix) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => compare(a.name, b.name))) {
      if (skipGit && entry.name === ".git") continue;
      const relative = `${prefix}${entry.name}`;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file, `${relative}/`);
      else if (entry.isFile()) hash.update(JSON.stringify([relative, digest(fs.readFileSync(file))]));
      else throw new Error(`Cannot fingerprint non-regular input: ${file}`);
    }
  }
  visit(root, "");
  return hash.digest("hex");
}

function compare(a, b) {
  if (a < b) return -1;
  return Number(a > b);
}

export async function distIdentity(dist) {
  if (!fs.existsSync(path.join(dist, "index.js"))) throw new Error(`Build the dist directory first: ${dist}`);
  const checkout = path.dirname(dist);
  // Explicit probes also support standalone builds outside Git. A Git checkout needs a clean tree.
  const git = gitOutput(checkout, ["rev-parse", "--is-inside-work-tree"]);
  const tree = git === "true" ? await reviewInputs(checkout).checkoutTree(checkout) : "standalone";
  if (!tree) return null;
  return identityKey({ tree, build: await buildIdentity(checkout, dist) });
}

const CACHE_FORMAT = 4;
let queryRuntime;

function queryRuntimeIdentity() {
  const scripts = ["answer-ledger.mjs", "answer-ledger-lib.mjs", "answer-ledger-worker.mjs", "answer-snapshot-lib.mjs"];
  const environment = Object.entries(process.env)
    .filter(([name]) => /^(?:CODEGRAPH_|NODE_OPTIONS$|NODE_PATH$)/i.test(name))
    .sort(([left], [right]) => compare(left, right));
  return [
    process.versions,
    process.platform,
    process.arch,
    environment,
    scripts.map((name) => fileDigest(fileURLToPath(new URL(name, import.meta.url)))),
  ];
}

export function answerCacheKey(build, revision, target, timeoutMs, phase, context) {
  return digest(
    JSON.stringify([
      CACHE_FORMAT,
      (queryRuntime ??= digest(JSON.stringify(queryRuntimeIdentity()))),
      build,
      revision,
      targetKey(target),
      timeoutMs,
      phase,
      context,
    ]),
  );
}

export function targetCache(directory) {
  const filename = (key) => path.join(directory, `${key}.json`);
  let created = false;
  return {
    read(key) {
      try {
        const entry = JSON.parse(fs.readFileSync(filename(key), "utf8"));
        if (entry?.key === key && entry.answers && entry.digest === digest(JSON.stringify(entry.answers)))
          return entry.answers;
      } catch (error) {
        if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
      }
    },
    write(key, entry) {
      if (!created) {
        fs.mkdirSync(directory, { recursive: true });
        created = true;
      }
      const file = filename(key);
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        const answers = JSON.stringify(entry);
        fs.writeFileSync(temporary, `{"key":"${key}","digest":"${digest(answers)}","answers":${answers}}\n`);
        fs.renameSync(temporary, file);
      } catch (error) {
        fs.rmSync(temporary, { force: true });
        throw error;
      }
    },
  };
}

function validateTarget(target) {
  const { file, line, column } = target ?? {};
  const validFile =
    typeof file === "string" &&
    !file.includes("\\") &&
    !path.win32.parse(file).root &&
    file.split("/").every((part) => part && part !== "." && part !== "..");
  const validPosition = Number.isSafeInteger(line) && line > 0 && Number.isSafeInteger(column) && column > 0;
  if (!validFile || !validPosition)
    throw new Error(`Expected a project-relative file and 1-based position: ${JSON.stringify(target)}`);
  return target;
}

export function snapshotNames(directory) {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".txt"))
    .map((entry) => entry.name.slice(0, -4))
    .sort();
}

export function ledgerSnapshotRoots(corpusDir, names) {
  if (!corpusDir) return discoverAnswerRoots().filter((entry) => names.includes(entry.name));
  return discoverPinnedAnswerRoots(
    corpusDir,
    "",
    pinnedAnswerManifest().filter((entry) => names.includes(entry.id)),
  );
}

// Share the budget evenly among kinds until the smaller kinds run out. A target can
// satisfy multiple kinds, so count it once and refill from the remaining ranked targets.
function sampleChanged(entries, max) {
  const buckets = new Map();
  const ranked = entries.map((entry) => ({
    entry,
    rank: digest(JSON.stringify(["snapshot-replay-v1", entry.project.label, targetKey(entry.target)])),
  }));
  ranked.sort((a, b) => compare(a.rank, b.rank));
  for (const { entry } of ranked) {
    for (const kind of entry.kinds) {
      if (!buckets.has(kind)) buckets.set(kind, []);
      buckets.get(kind).push(entry);
    }
  }
  const selected = new Set();
  const ordered = [...buckets.values()].sort((a, b) => a.length - b.length);
  for (let i = 0; selected.size < max; i += 1) {
    for (const bucket of ordered) {
      if (i < bucket.length) selected.add(bucket[i]);
      if (selected.size === max) break;
    }
  }
  const omittedByKind = {};
  const kept = entries.filter((entry) => {
    if (selected.has(entry)) return true;
    for (const kind of entry.kinds) omittedByKind[kind] = (omittedByKind[kind] ?? 0) + 1;
    return false;
  });
  const project = entries[0].project.label;
  return { kept, coverage: { project, asked: kept.length, changed: entries.length, omittedByKind } };
}

function snapshotSelections(options) {
  const names = snapshotNames(options.baseAnswers);
  if (!names.length || JSON.stringify(names) !== JSON.stringify(snapshotNames(options.headAnswers))) {
    throw new Error("Snapshot directories must have the same nonempty set of .txt files.");
  }
  const roots = ledgerSnapshotRoots(options.corpusDir, names);
  const byName = new Map(roots.map((root) => [root.name, root]));
  const selections = [];
  const coverage = [];
  const sample = [];
  const max = options.maxTargets ?? DEFAULT_MAX_TARGETS;
  for (const name of names) {
    const root = byName.get(name);
    if (!root) throw new Error(`Unknown ${options.corpusDir ? "pinned" : "fixture"} answer snapshot: ${name}.txt`);
    if (!options.sample && options.baseAnswers === options.headAnswers) continue;
    const before = fs.readFileSync(path.join(options.baseAnswers, `${name}.txt`), "utf8");
    const after =
      options.baseAnswers === options.headAnswers
        ? before
        : fs.readFileSync(path.join(options.headAnswers, `${name}.txt`), "utf8");
    const diff = diffSnapshotTargets(before, after, Boolean(options.sample), Boolean(max));
    const pinned = options.corpusDir ? root.description : undefined;
    function select(target, selection) {
      const project = root.projects.find(({ prefix }) => target.file.startsWith(prefix));
      if (!project) throw new Error(`No project for ${name}: ${target.file}`);
      return {
        project,
        pinned,
        selection,
        target: validateTarget({ ...target, file: target.file.slice(project.prefix.length) }),
      };
    }
    const changed = diff.changed.map((target, i) => ({ ...select(target, "changed"), kinds: diff.kinds?.[i] }));
    const groups = new Map();
    if (max && changed.length > max) {
      for (const entry of changed) {
        if (!groups.has(entry.project)) groups.set(entry.project, []);
        groups.get(entry.project).push(entry);
      }
    }
    const limited = new Map();
    for (const [project, group] of groups) {
      if (group.length <= max) continue;
      const sampled = sampleChanged(group, max);
      coverage.push(sampled.coverage);
      limited.set(project, new Set(sampled.kept));
    }
    // The old replay order also determines first-batch companions and report order.
    for (const entry of changed) {
      const kept = limited.get(entry.project);
      if (!kept || kept.has(entry)) selections.push(entry);
    }
    for (const target of diff.unchanged) {
      const entry = select(target, "sample");
      sample.push({ entry, rank: digest(JSON.stringify([entry.project.label, targetKey(entry.target)])) });
    }
  }
  sample.sort((a, b) => compare(a.rank, b.rank));
  for (const { entry } of sample.slice(0, options.sample)) selections.push(entry);
  return { projects: roots.flatMap((root) => root.projects), selections, coverage };
}

export function ledgerInputs(options) {
  let inputs;
  if (options.root) {
    const project = { directory: options.root, label: path.basename(options.root) };
    const targets = JSON.parse(fs.readFileSync(options.targets, "utf8"));
    if (!Array.isArray(targets)) throw new Error("--targets must be a JSON array of {file, line, column} positions.");
    const selections = new Map();
    for (const row of targets) {
      const { file, line, column } = validateTarget(row);
      const target = { file, line, column };
      selections.set(targetKey(target), { project, target, selection: "explicit" });
    }
    inputs = { projects: [project], selections: [...selections.values()] };
  } else {
    inputs = snapshotSelections(options);
  }
  const protectedDirectories = inputs.projects.map((project) => project.directory);
  if (options.baseAnswers) protectedDirectories.push(options.baseAnswers, options.headAnswers);
  for (const directory of [options.out, options.cacheDir]) {
    assertAnswerScratchDirectory(directory, protectedDirectories, options.baseDist);
    if (options.baseDist !== options.headDist)
      assertAnswerScratchDirectory(directory, protectedDirectories, options.headDist);
  }
  if (options.reviewCacheDir) {
    const roots = inputs.projects.map(({ directory }) => directory);
    for (const dist of [options.baseDist, options.headDist])
      assertAnswerScratchDirectory(options.reviewCacheDir, [...roots, options.out], dist);
  }
  const revisions = new Map();
  for (const entry of inputs.selections) {
    const { project, pinned } = entry;
    if (!revisions.has(project)) {
      revisions.set(
        project,
        digest(
          JSON.stringify([
            pinned,
            treeDigest(project.directory, true),
            ignoreInputs(project.directory),
            project.buildOptions,
          ]),
        ),
      );
    }
    entry.revision = revisions.get(project);
  }
  return { entries: inputs.selections, coverage: inputs.coverage ?? [] };
}
