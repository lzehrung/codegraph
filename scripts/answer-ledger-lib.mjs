import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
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

// Snapshot records are sorted by the snapshot writer. Merge the two lists so duplicate records
// cancel one for one. A changed ref row and its refs summary select the same declaration.
export function diffSnapshotTargets(before, after, collectUnchanged = false) {
  const changed = new Map();
  const unchanged = new Map();
  if (!collectUnchanged && before === after) return { changed: [], unchanged: [] };
  const left = before.split(/\r?\n/u);
  const right = before === after ? left : after.split(/\r?\n/u);
  let a = 0;
  let b = 0;
  while (a < left.length || b < right.length) {
    const l = left[a];
    const r = right[b];
    if (l === r) {
      if (collectUnchanged && l.startsWith("refs ")) {
        const target = snapshotTarget(l);
        unchanged.set(targetKey(target), target);
      }
      a += 1;
      b += 1;
      continue;
    }
    const record = r === undefined || (l !== undefined && l < r) ? left[a++] : right[b++];
    const target = snapshotTarget(record);
    if (target) changed.set(targetKey(target), target);
  }
  if (!collectUnchanged) return { changed: [...changed.values()], unchanged: [] };
  const changedPositions = new Set([...changed.values()].map(positionKey));
  return {
    changed: [...changed.values()],
    unchanged: [...unchanged.values()].filter((target) => !changedPositions.has(positionKey(target))),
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

function snapshotSelections(options) {
  const names = snapshotNames(options.baseAnswers);
  if (!names.length || JSON.stringify(names) !== JSON.stringify(snapshotNames(options.headAnswers))) {
    throw new Error("Snapshot directories must have the same nonempty set of .txt files.");
  }
  const roots = ledgerSnapshotRoots(options.corpusDir, names);
  const byName = new Map(roots.map((root) => [root.name, root]));
  const selections = [];
  const sample = [];
  for (const name of names) {
    const root = byName.get(name);
    if (!root) throw new Error(`Unknown ${options.corpusDir ? "pinned" : "fixture"} answer snapshot: ${name}.txt`);
    if (!options.sample && options.baseAnswers === options.headAnswers) continue;
    const before = fs.readFileSync(path.join(options.baseAnswers, `${name}.txt`), "utf8");
    const after =
      options.baseAnswers === options.headAnswers
        ? before
        : fs.readFileSync(path.join(options.headAnswers, `${name}.txt`), "utf8");
    const diff = diffSnapshotTargets(before, after, Boolean(options.sample));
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
    for (const target of diff.changed) selections.push(select(target, "changed"));
    for (const target of diff.unchanged) {
      const entry = select(target, "sample");
      sample.push({ entry, rank: digest(JSON.stringify([entry.project.label, targetKey(entry.target)])) });
    }
  }
  sample.sort((a, b) => compare(a.rank, b.rank));
  for (const { entry } of sample.slice(0, options.sample)) selections.push(entry);
  return { projects: roots.flatMap((root) => root.projects), selections };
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
  return inputs.selections;
}

export const REPORT_LIST_LIMIT = 50;
const ANSWER_LISTS = [
  ["refs", "references"],
  ["rename", "edits"],
  ["rename", "unsafeSites"],
];

function boundAnswer(answer, other) {
  let bounded = answer;
  for (const [query, list] of ANSWER_LISTS) {
    const items = answer?.[query]?.[list];
    if (!(items?.length > REPORT_LIST_LIMIT)) continue;
    const shared = new Set((other?.[query]?.[list] ?? []).map((item) => JSON.stringify(item)));
    const kept = [];
    // Two passes keep the entries that only this build has ahead of the common ones.
    for (const common of [false, true]) {
      for (const item of items) {
        if (kept.length === REPORT_LIST_LIMIT) break;
        if (shared.has(JSON.stringify(item)) === common) kept.push(item);
      }
    }
    const omitted = `${list}Omitted`;
    bounded = { ...bounded, [query]: { ...bounded[query], [list]: kept, [omitted]: items.length - kept.length } };
  }
  return bounded;
}

function boundPair(pair, final) {
  if (!pair) return pair;
  const side = (name, other) => {
    const bounded = boundAnswer(pair[name], pair[other]);
    // A shortened copy of the final answer adds size, not evidence. Keep its query statuses.
    if (!final || bounded === pair[name] || !isDeepStrictEqual(pair[name], final[name])) return bounded;
    return Object.fromEntries(
      Object.entries(pair[name]).map(([query, { status }]) => [query, { status, sameAsFinal: true }]),
    );
  };
  return { ...pair, base: side("base", "head"), head: side("head", "base") };
}

/** One report row whose long reference and edit lists are shortened, so that a large ledger fits in one JSON file. */
export function boundLedgerRow(row) {
  const final = { base: row.base, head: row.head };
  const { base, head } = boundPair(final);
  const bounded = { ...row, base, head };
  for (const phase of ["batch", "secondBatch", "exactDeclaration"]) {
    if (row[phase]) bounded[phase] = boundPair(row[phase], phase === "exactDeclaration" ? undefined : final);
  }
  if (row.positional) {
    bounded.positional = { ...row.positional };
    for (const phase of ["batch", "secondBatch"]) {
      if (row.positional[phase]) bounded.positional[phase] = boundPair(row.positional[phase], final);
    }
  }
  return bounded;
}
