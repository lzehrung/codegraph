// Shadow-mode mutation matrix and seeded operation sequences for the incremental detailed symbol graph
// (docs/plans/2026-11-28-incremental-detailed-graph.md, sections 5b and 5c).
//
// Each corpus runs in a scratch copy (a shared Git clone at the source's commit, or a plain copy). A step fails on a
// graph, unit, or key-set mismatch, an exception in the incremental build, or a missing shadow record; a fallback for a
// doubt or a changed base identity is reported, not failed. Every change is undone before the run ends.
//
//   --oracle warm  (default) a library session with a memory cache and the shadow-compare debug flag set: every step
//                  edits the copy, invalidates the session, and loads the project again; the session builds the
//                  detailed graph incrementally from the previous generation's units, as every session does, then in
//                  full on the same index, compares the two, and serves the incremental graph after a match when every
//                  file's language is served incrementally.
//   --oracle cold  every step loads two fresh recording indexes from a disk cache: the incremental graph is built on
//                  one from the previous generation's units, and the full graph on the other, so the incremental build
//                  starts with empty per-index caches and no earlier build's answers (plan section 5a).
//   --answers      no shadow compare: the session serves the incremental graph as a session without the debug flag
//                  does, and after every step the served graph and a fixed set of answers (goto at identifier sites of
//                  the targets and their readers, references with coverage and order, rename previews, callers and
//                  callees) are compared with a request session that builds the detailed graph in full from its own
//                  disk cache. A step fails on any differing answer or graph.
//
//   --matrix      per target (the top hub by importer count, the median importer, a leaf, a base class with subclasses in
//                 other files, a star-export barrel): comment, shift, rename-decl, import-change, export-add,
//                 export-remove, each followed by a restore; delete and restore; rename-file and rename-back. Once per
//                 corpus: star-export, base-remove (a subclass file), add-file, touch, gitignore, two-file, config (a
//                 project manifest), and a C# global using when the corpus has C# files.
//   --seeds 1,2   one fresh session per seed: --steps random operations on random or related files, with restores of
//                 earlier operations drawn among them, then one step that restores everything.
//
// A failing seed prints its operation list; --replay <file> runs a saved list and --shrink drops operations while the
// failure stays. Results are written to --out after every segment.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { mulberry32 } from "../accuracy/accuracy-lib.mjs";
import { identifierSites } from "../answer-snapshot-lib.mjs";
import {
  applyTextEdit,
  CODE_LANGUAGES,
  hasEditSite,
  renamableName,
  stepFailed,
  summarizeShadowSteps,
} from "./detailed-graph-shadow-lib.mjs";
import { resolveCorpusPins } from "./paired-benchmark-lib.mjs";

const USAGE =
  "Usage: node scripts/benchmarks/detailed-graph-shadow-matrix.mjs --checkout <codegraph> " +
  "(--root <project> [--label <name>] | --corpus <id,...> --corpus-dir <dir>) --out <json> " +
  "[--matrix] [--seeds 1,2,3] [--steps 12] [--threads 2] [--native-threads 1] " +
  "[--oracle warm|cold | --answers] [--replay <operations json>] [--shrink] [--shrink-trials 20]";

const { values } = parseArgs({
  options: {
    checkout: { type: "string" },
    root: { type: "string" },
    label: { type: "string" },
    corpus: { type: "string" },
    "corpus-dir": { type: "string" },
    out: { type: "string" },
    matrix: { type: "boolean", default: false },
    seeds: { type: "string", default: "" },
    steps: { type: "string", default: "12" },
    threads: { type: "string", default: "2" },
    "native-threads": { type: "string", default: "1" },
    replay: { type: "string" },
    shrink: { type: "boolean", default: false },
    "shrink-trials": { type: "string", default: "20" },
    oracle: { type: "string", default: "warm" },
    answers: { type: "boolean", default: false },
  },
});
const oneProjectSource = Boolean(values.root) !== Boolean(values.corpus);
if (!values.checkout || !values.out || !oneProjectSource) throw new Error(USAGE);
if (values.corpus && !values["corpus-dir"]) throw new Error(USAGE);
const seeds = values.seeds ? values.seeds.split(",").map(Number) : [];
const stepsPerSeed = Number(values.steps);
const threads = Number(values.threads);
const nativeThreads = Number(values["native-threads"]);
const shrinkTrials = Number(values["shrink-trials"]);
for (const number of [...seeds, stepsPerSeed, threads, nativeThreads, shrinkTrials]) {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`Expected a positive integer, got ${number}.`);
}
if (!values.matrix && !seeds.length && !values.replay) throw new Error("Choose --matrix, --seeds, or --replay.");
if (values.oracle !== "warm" && values.oracle !== "cold") throw new Error(USAGE);
const coldOracle = values.oracle === "cold";
const answersMode = values.answers;
if (answersMode && coldOracle) throw new Error("--answers runs its own cold reference; omit --oracle cold.");

const checkout = path.resolve(values.checkout);
const dist = (file) => pathToFileURL(path.join(checkout, "dist", file)).href;
const { DETAILED_GRAPH_SHADOW_COMPARE_FLAG, detailedGraphRecords } = await import(
  dist("graphs/detailed-graph-shadow.js")
);
// The answer differential serves what a session without the debug flag serves; the timings flag keeps reuse records.
if (answersMode) process.env.CODEGRAPH_DEBUG_DETAILED_GRAPH_TIMINGS = "1";
else process.env[DETAILED_GRAPH_SHADOW_COMPARE_FLAG] = "1";
const { createAgentSession, findCalleesWithSession, findCallersWithSession, previewRenameWithSession } = await import(
  dist("agent.js")
);
const { createRequestSession } = await import(dist("agent/session.js"));
const { takeDetailedGraphDebugRecords } = await import(dist("graphs/detailed-graph-debug.js"));
const { supportForFileWithoutHeaderSample, buildProjectIndex, findReferences, goToDefinition } = await import(
  dist("index.js")
);
const { buildDetailedGraphWithReuse } = await import(dist("graphs/detailed-graph-reuse.js"));
const { enableDependencyRecording } = await import(dist("indexer/dependency-recorder.js"));
const { ensureParsedContextForIndex } = await import(dist("indexer/parsed-cache.js"));
const { fileIdentityKey } = await import(dist("util/paths.js"));

function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true }).trim();
}

function isGitRoot(root) {
  try {
    return path.resolve(git(root, "rev-parse", "--show-toplevel")) === path.resolve(root);
  } catch {
    return false;
  }
}

function readCorpusManifest() {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "detailed-graph-corpus.json"), "utf8"));
  const accuracy = JSON.parse(fs.readFileSync(path.join(directory, "..", "accuracy", "corpus.json"), "utf8"));
  return resolveCorpusPins(manifest, accuracy);
}

/** A pinned corpus under `corpusDir`, cloned at its commit when missing; an existing clone must be at the pin. */
function obtainCorpus(corpus, corpusDir) {
  const root = path.join(corpusDir, corpus.id);
  if (!fs.existsSync(root)) {
    fs.mkdirSync(corpusDir, { recursive: true });
    execFileSync("git", ["clone", "--filter=blob:none", "--no-checkout", "--quiet", corpus.url, root], {
      windowsHide: true,
    });
    git(root, "checkout", "--quiet", "--detach", corpus.commit);
  }
  const head = git(root, "rev-parse", "HEAD");
  if (head !== corpus.commit) throw new Error(`${corpus.id}: clone is at ${head}, pinned ${corpus.commit}.`);
  return root;
}

function selectedProjects() {
  if (values.root) {
    const root = path.resolve(values.root);
    return [{ id: values.label ?? path.basename(root), root }];
  }
  const manifest = readCorpusManifest();
  return values.corpus.split(",").map((id) => {
    const corpus = manifest.find((entry) => entry.id === id);
    if (!corpus) throw new Error(`Unknown corpus ${id}; see scripts/benchmarks/detailed-graph-corpus.json.`);
    return { id, root: obtainCorpus(corpus, path.resolve(values["corpus-dir"])) };
  });
}

/** A scratch copy of `source`: a shared clone at its commit (its tracked files must be unchanged), else a plain copy. */
function createWorkCopy(source, id) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `cg-shadow-${id}-`));
  if (!isGitRoot(source)) {
    fs.cpSync(source, work, { recursive: true });
    return { work };
  }
  execFileSync("git", ["-C", source, "diff", "--quiet", "HEAD", "--"], { windowsHide: true });
  const commit = git(source, "rev-parse", "HEAD");
  fs.rmSync(work, { recursive: true, force: true });
  execFileSync("git", ["clone", "--shared", "--no-checkout", "--quiet", source, work], { windowsHide: true });
  git(work, "checkout", "--quiet", "--detach", commit);
  return { work, commit };
}

/**
 * The scratch copy's changed files and how to undo them: each remembered path keeps its original text, or `null` when
 * it was absent, and a moved file keeps the path it came from, so a case-only rename moves back too.
 */
class WorkTree {
  constructor(root) {
    this.root = root;
    this.originals = new Map();
    this.movedFrom = new Map();
    this.createdDirectories = new Set();
  }

  absolute(relative) {
    return path.join(this.root, relative);
  }

  /** Whether `relative` exists with exactly this spelling, also on a case-insensitive file system. */
  exists(relative) {
    const file = this.absolute(relative);
    if (!fs.existsSync(file)) return false;
    return fs.readdirSync(path.dirname(file)).includes(path.basename(file));
  }

  read(relative) {
    return fs.readFileSync(this.absolute(relative), "utf8");
  }

  remember(relative) {
    if (this.originals.has(relative)) return;
    this.originals.set(relative, this.exists(relative) ? this.read(relative) : null);
  }

  ensureDirectory(relative) {
    const directory = path.dirname(this.absolute(relative));
    if (fs.existsSync(directory)) return;
    fs.mkdirSync(directory, { recursive: true });
    this.createdDirectories.add(directory);
  }

  write(relative, text) {
    this.remember(relative);
    this.ensureDirectory(relative);
    fs.writeFileSync(this.absolute(relative), text);
  }

  remove(relative) {
    this.remember(relative);
    fs.rmSync(this.absolute(relative), { force: true });
  }

  rename(from, to) {
    this.remember(from);
    this.remember(to);
    this.ensureDirectory(to);
    fs.renameSync(this.absolute(from), this.absolute(to));
    this.movedFrom.set(to, from);
  }

  /** Whether `relative` differs from its original. */
  dirty(relative) {
    if (!this.originals.has(relative)) return false;
    const original = this.originals.get(relative);
    if (original === null) return this.exists(relative);
    return !this.exists(relative) || this.read(relative) !== original;
  }

  /** Restores `relatives` (every remembered path when omitted) and forgets them. */
  restore(relatives = [...this.originals.keys()]) {
    const selected = new Set(relatives.filter((relative) => this.originals.has(relative)));
    // A moved file goes back first, so a case-only rename restores the original spelling.
    for (const [to, from] of [...this.movedFrom].reverse()) {
      if (!selected.has(to) || !selected.has(from)) continue;
      this.movedFrom.delete(to);
      if (this.exists(to) && !this.exists(from)) {
        this.ensureDirectory(from);
        fs.renameSync(this.absolute(to), this.absolute(from));
      }
    }
    for (const relative of selected) {
      if (this.originals.get(relative) === null) {
        if (this.exists(relative)) fs.rmSync(this.absolute(relative), { force: true });
        this.movedFrom.delete(relative);
        this.originals.delete(relative);
      }
    }
    for (const relative of selected) {
      const original = this.originals.get(relative);
      if (original === undefined) continue;
      if (!this.exists(relative) || this.read(relative) !== original) this.write(relative, original);
      this.originals.delete(relative);
    }
    for (const directory of [...this.createdDirectories].sort().reverse()) {
      if (fs.existsSync(directory) && !fs.readdirSync(directory).length) {
        fs.rmdirSync(directory);
        this.createdDirectories.delete(directory);
      }
    }
  }
}

function relativePath(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

function addTo(map, key, value) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

function byFile(left, right) {
  if (left.file === right.file) return 0;
  return left.file < right.file ? -1 : 1;
}

/** The facts the operations draw from: code files, import readers, subclass files, and project manifests. */
function describeProject(snapshot, work) {
  const { index, symbolGraph } = snapshot;
  const files = [];
  const entries = new Map();
  for (const module of index.byFile.values()) {
    const language = supportForFileWithoutHeaderSample(module.file, index.languageExtensions)?.id ?? "";
    if (!CODE_LANGUAGES.has(language)) continue;
    const entry = { file: relativePath(work, module.file), key: fileIdentityKey(module.file), language, module };
    files.push(entry);
    entries.set(entry.key, entry);
  }
  files.sort(byFile);
  const importers = new Map();
  const importees = new Map();
  for (const edge of index.graph.edges) {
    if (edge.to.type !== "file") continue;
    const from = fileIdentityKey(edge.from);
    const to = fileIdentityKey(edge.to.path);
    if (from === to || !entries.has(from) || !entries.has(to)) continue;
    addTo(importers, to, from);
    addTo(importees, from, to);
  }
  const subclassFiles = new Map();
  for (const edge of symbolGraph.edges) {
    if (edge.label !== "extends" && edge.label !== "implements") continue;
    const from = symbolGraph.nodes.get(edge.from);
    const to = symbolGraph.nodes.get(edge.to);
    if (!from || !to) continue;
    const baseKey = fileIdentityKey(to.file);
    const subclassKey = fileIdentityKey(from.file);
    if (baseKey !== subclassKey && entries.has(baseKey) && entries.has(subclassKey)) {
      addTo(subclassFiles, baseKey, subclassKey);
    }
  }
  const manifests = (index.projectFiles ?? [])
    .filter((entry) => entry.kind === "file")
    .map((entry) => relativePath(work, entry.path))
    .filter((relative) => !relative.startsWith(".."))
    .sort();
  return { files, entries, importers, importees, subclassFiles, manifests };
}

function middle(items) {
  return items.length ? items[Math.floor((items.length - 1) / 2)] : undefined;
}

/** The matrix targets by role (one file can hold several), a subclass file of the base, and the barrel. */
function selectTargets(project, tree) {
  const importerCount = (entry) => project.importers.get(entry.key)?.size ?? 0;
  const byImporters = project.files
    .filter((entry) => importerCount(entry))
    .sort((left, right) => importerCount(right) - importerCount(left) || byFile(left, right));
  const leaves = project.files.filter(
    (entry) => !importerCount(entry) && hasEditSite("import-change", entry.language, tree.read(entry.file)),
  );
  let base;
  for (const [key, subclasses] of project.subclassFiles) {
    const entry = project.entries.get(key);
    const baseSubclasses = base ? project.subclassFiles.get(base.key).size : 0;
    if (subclasses.size > baseSubclasses || (subclasses.size === baseSubclasses && byFile(entry, base) < 0))
      base = entry;
  }
  const barrel = project.files
    .filter((entry) => hasEditSite("star-export", entry.language, tree.read(entry.file)))
    .sort((left, right) => importerCount(right) - importerCount(left) || byFile(left, right))[0];
  const roles = [
    ["hub", byImporters[0]],
    ["median", middle([...byImporters].reverse())],
    ["leaf", middle(leaves)],
    ["base", base],
    ["barrel", barrel],
  ];
  const targets = new Map();
  for (const [role, entry] of roles) {
    if (!entry) continue;
    const target = targets.get(entry.file) ?? { entry, roles: [] };
    target.roles.push(role);
    targets.set(entry.file, target);
  }
  const subclass = base
    ? [...project.subclassFiles.get(base.key)]
        .map((key) => project.entries.get(key))
        .filter((entry) => hasEditSite("base-remove", entry.language, tree.read(entry.file)))
        .sort(byFile)[0]
    : undefined;
  return { targets: [...targets.values()], subclass, barrel };
}

const DECLARATION_KINDS = new Set(["function", "class", "variable", "interface", "type"]);

/** A top-level named declaration of `entry`'s file: the first one, or a random one when `random` is given. */
function pickDeclaration(entry, text, random) {
  const candidates = entry.module.locals.filter(
    (def) =>
      !def.isMember &&
      DECLARATION_KINDS.has(def.kind) &&
      renamableName(def.localName) &&
      text.slice(def.range.start.index, def.range.start.index + def.localName.length) === def.localName,
  );
  if (!candidates.length) return undefined;
  const def = random ? candidates[Math.floor(random() * candidates.length)] : candidates[0];
  return { name: def.localName, start: def.range.start.index };
}

const TEXT_EDITS = new Set([
  "comment",
  "shift",
  "rename-decl",
  "import-change",
  "export-add",
  "export-remove",
  "star-export",
  "base-remove",
]);
const MOVES = new Set(["rename-file", "rename-case", "move-dir"]);

let editCounter = 0;

/**
 * Applies operation `op` to the scratch copy. Returns the paths it changed, or `undefined` when it does not apply (no
 * edit site, a missing file, a taken destination). A text edit keeps the declaration it chose, so a replay repeats it.
 */
function applyOperation(op, tree, project, random) {
  if (TEXT_EDITS.has(op.kind)) {
    const entry = project.files.find((candidate) => candidate.file === op.file);
    if (!entry || !tree.exists(op.file)) return undefined;
    const text = tree.read(op.file);
    const declaration = op.declaration ?? pickDeclaration(entry, text, random);
    editCounter += 1;
    const next = applyTextEdit(op.kind, entry.language, text, { n: editCounter, declaration });
    if (next === undefined || next === text) return undefined;
    if (declaration) op.declaration = declaration;
    tree.write(op.file, next);
    return [op.file];
  }
  if (MOVES.has(op.kind)) {
    if (!tree.exists(op.file) || tree.exists(op.to)) return undefined;
    tree.rename(op.file, op.to);
    return [op.file, op.to];
  }
  switch (op.kind) {
    case "restore":
    case "rename-back":
    case "delete-added":
    case "restore-all": {
      const files = op.files.filter((file) => tree.originals.has(file));
      if (!files.length) return undefined;
      tree.restore(files);
      return files;
    }
    case "delete":
      if (!tree.exists(op.file)) return undefined;
      tree.remove(op.file);
      return [op.file];
    case "add-file":
      if (!tree.exists(op.file) || tree.exists(op.to)) return undefined;
      tree.write(op.to, tree.read(op.file));
      return [op.to];
    case "touch": {
      if (!tree.exists(op.file)) return undefined;
      const later = new Date(Date.now() + 2000);
      fs.utimesSync(tree.absolute(op.file), later, later);
      return [op.file];
    }
    case "gitignore": {
      const text = tree.exists(".gitignore") ? tree.read(".gitignore") : "";
      const separator = !text || text.endsWith("\n") ? "" : "\n";
      tree.write(".gitignore", `${text}${separator}/${op.file}\n`);
      return [".gitignore"];
    }
    case "config":
      if (!tree.exists(op.file)) return undefined;
      tree.write(op.file, `${tree.read(op.file)}\n`);
      return [op.file];
    case "csharp-global-using":
      if (tree.exists(op.file)) return undefined;
      tree.write(op.file, `global using ${op.namespace};\n`);
      return [op.file];
    case "two-file": {
      const changed = op.parts.flatMap((part) => applyOperation(part, tree, project, random) ?? []);
      return changed.length ? changed : undefined;
    }
    default:
      throw new Error(`Unknown operation ${op.kind}.`);
  }
}

/** The undo of an applied operation, or `undefined` for one that needs none (a touch). */
function undoOf(op, changed) {
  if (op.kind === "touch") return undefined;
  if (MOVES.has(op.kind)) return { kind: "rename-back", files: changed };
  if (op.kind === "add-file" || op.kind === "csharp-global-using") return { kind: "delete-added", files: changed };
  return { kind: "restore", files: changed };
}

function siblingPath(file, suffix) {
  const extension = path.posix.extname(file);
  return `${file.slice(0, file.length - extension.length)}${suffix}${extension}`;
}

function caseSwapped(file) {
  const base = path.posix.basename(file);
  const first = base[0];
  const swapped = first === first.toUpperCase() ? first.toLowerCase() : first.toUpperCase();
  if (swapped === first) return undefined;
  return path.posix.join(path.posix.dirname(file), `${swapped}${base.slice(1)}`);
}

/** The most common C# namespace (`namespace X`) and a directory of a file that declares it, inside its project. */
function commonCsharpNamespace(project, tree) {
  const counts = new Map();
  for (const entry of project.files) {
    if (entry.language !== "csharp") continue;
    const match = /^\s*namespace\s+([\w.]+)/m.exec(tree.read(entry.file));
    if (!match) continue;
    const seen = counts.get(match[1]) ?? { count: 0, directory: path.posix.dirname(entry.file) };
    seen.count += 1;
    counts.set(match[1], seen);
  }
  let best;
  for (const [namespace, seen] of counts) if (!best || seen.count > best.count) best = { namespace, ...seen };
  return best;
}

/** The matrix operations; the runner follows each with its undo. */
function matrixPlan(project, tree) {
  const { targets, subclass, barrel } = selectTargets(project, tree);
  const plan = [];
  for (const { entry } of targets) {
    for (const kind of ["comment", "shift", "rename-decl", "import-change", "export-add", "export-remove"]) {
      plan.push({ kind, file: entry.file });
    }
    plan.push({ kind: "delete", file: entry.file });
    plan.push({ kind: "rename-file", file: entry.file, to: siblingPath(entry.file, "_cgmoved") });
  }
  if (barrel) plan.push({ kind: "star-export", file: barrel.file });
  if (subclass) plan.push({ kind: "base-remove", file: subclass.file });
  const roleFile = (role) => targets.find((target) => target.roles.includes(role))?.entry.file;
  const median = roleFile("median") ?? targets[0]?.entry.file;
  const leaf = roleFile("leaf") ?? median;
  const hub = roleFile("hub") ?? median;
  if (median) plan.push({ kind: "add-file", file: median, to: siblingPath(median, "_cgcopy") });
  if (leaf) plan.push({ kind: "touch", file: leaf }, { kind: "gitignore", file: leaf });
  if (hub && leaf && hub !== leaf) {
    plan.push({
      kind: "two-file",
      parts: [
        { kind: "comment", file: hub },
        { kind: "comment", file: leaf },
      ],
    });
  }
  const manifest = project.manifests.find((file) => /(^|\/)tsconfig[^/]*\.json$/.test(file)) ?? project.manifests[0];
  if (manifest) plan.push({ kind: "config", file: manifest });
  const csharp = commonCsharpNamespace(project, tree);
  if (csharp) {
    const file = path.posix.join(csharp.directory === "." ? "" : csharp.directory, "CgShadowGlobalUsings.cs");
    plan.push({ kind: "csharp-global-using", file, namespace: csharp.namespace });
  }
  return {
    plan,
    targets: targets.map((target) => ({ file: target.entry.file, roles: target.roles })),
    extras: { subclass: subclass?.file, barrel: barrel?.file, manifest, globalUsing: csharp?.namespace },
  };
}

const SEED_WEIGHTS = [
  ["comment", 2],
  ["shift", 2],
  ["rename-decl", 2],
  ["import-change", 1.5],
  ["export-add", 1.5],
  ["export-remove", 1.5],
  ["base-remove", 0.5],
  ["star-export", 0.5],
  ["delete", 1],
  ["rename-file", 1],
  ["rename-case", 0.5],
  ["move-dir", 0.5],
  ["add-file", 0.75],
  ["touch", 0.5],
  ["two-file", 1],
];
const SEED_TOTAL_WEIGHT = SEED_WEIGHTS.reduce((sum, [, weight]) => sum + weight, 0);

function drawKind(random, accept = () => true) {
  for (;;) {
    let roll = random() * SEED_TOTAL_WEIGHT;
    let drawn = SEED_WEIGHTS[0][0];
    for (const [kind, weight] of SEED_WEIGHTS) {
      roll -= weight;
      if (roll >= 0) continue;
      drawn = kind;
      break;
    }
    if (accept(drawn)) return drawn;
  }
}

/** A file to edit: half the time a reader or a dependency of the previous target, else any code file. */
function drawFile(project, tree, random, previous) {
  const present = (entry) => entry && tree.exists(entry.file);
  if (previous && random() < 0.5) {
    const related = [...(project.importers.get(previous.key) ?? []), ...(project.importees.get(previous.key) ?? [])]
      .map((key) => project.entries.get(key))
      .filter(present);
    if (related.length) return related[Math.floor(random() * related.length)];
  }
  const files = project.files.filter(present);
  return files.length ? files[Math.floor(random() * files.length)] : undefined;
}

function seedOperation(kind, entry, project, tree, random) {
  switch (kind) {
    case "rename-file":
      return { kind, file: entry.file, to: siblingPath(entry.file, "_cgmoved") };
    case "rename-case": {
      const to = caseSwapped(entry.file);
      return to ? { kind, file: entry.file, to } : undefined;
    }
    case "move-dir":
      return {
        kind,
        file: entry.file,
        to: path.posix.join(path.posix.dirname(entry.file), "cgmoved", path.posix.basename(entry.file)),
      };
    case "add-file":
      return { kind, file: entry.file, to: siblingPath(entry.file, "_cgcopy") };
    case "two-file": {
      const other = drawFile(project, tree, random, entry);
      if (!other || other.file === entry.file) return undefined;
      const textEdit = (candidate) => TEXT_EDITS.has(candidate);
      return {
        kind,
        parts: [
          { kind: drawKind(random, textEdit), file: entry.file },
          { kind: drawKind(random, textEdit), file: other.file },
        ],
      };
    }
    default:
      return { kind, file: entry.file };
  }
}

/**
 * The seeded operation stream for one session: `count` applied operations, each a random edit of a random or related
 * file, or (three times in ten, once something changed) the undo of a random earlier operation that is still pending.
 */
function seededOperations(seed, count) {
  const random = mulberry32(seed);
  const operations = function* (project, tree) {
    const applied = [];
    let previous;
    let attempts = 0;
    while (applied.length < count && attempts < count * 20) {
      attempts += 1;
      const pending = applied.filter((op) => op.changed.some((file) => tree.dirty(file)));
      let op;
      if (pending.length && random() < 0.3) {
        const earlier = pending[Math.floor(random() * pending.length)];
        op = undoOf(earlier, earlier.changed);
      } else {
        const entry = drawFile(project, tree, random, previous);
        if (!entry) return;
        op = seedOperation(drawKind(random), entry, project, tree, random);
        if (op) previous = entry;
      }
      if (!op) continue;
      yield op;
      if (op.changed) applied.push(op);
    }
  };
  return { random, operations };
}

function formatRecord(step) {
  const record = step.record;
  if (!record) return answersMode ? "no reuse record" : "no shadow record";
  const served = `served ${record.served}`;
  let outcome;
  if (answersMode) {
    outcome =
      record.served === "incremental"
        ? `incremental ${record.unitsReused}/${record.filesTotal} reused`
        : `full ${record.fallbackReason}${record.fallbackDetail ? ` (${record.fallbackDetail})` : ""}`;
    const answers = step.answers;
    const differences = answers ? `${answers.mismatches}/${answers.compared} answers differ` : "no answers";
    return `${outcome}, ${differences}, ${stepFailed(step) ? "MISMATCH" : "match"}`;
  }
  outcome =
    record.mode === "incremental"
      ? `incremental ${record.unitsReused}/${record.filesTotal} reused`
      : `fallback ${record.fallbackReason}${record.fallbackDetail ? ` (${record.fallbackDetail})` : ""}`;
  return `${outcome}, ${served}, ${stepFailed(step) ? "MISMATCH" : "match"}`;
}

async function openSession(work) {
  const session = createAgentSession({
    root: work,
    buildOptions: { cache: "memory", threads, nativeThreads, logLevel: "silent" },
    freshness: { policy: "manual" },
  });
  const started = performance.now();
  const snapshot = await session.loadProject();
  takeDetailedGraphDebugRecords();
  return { session, snapshot, coldMs: Math.round(performance.now() - started) };
}

/** A fresh recording index of `work` from the disk cache in `cacheDir` (the cold oracle's two per step). */
async function freshRecordingIndex(work, cacheDir) {
  const index = await buildProjectIndex(work, { cache: "disk", cacheDir, threads, nativeThreads, logLevel: "silent" });
  enableDependencyRecording(index);
  return index;
}

/** Identifier sites per answer file, references per declaration, and the declarations that get rename and calls. */
const ANSWER_READERS_PER_TARGET = 2;
const ANSWER_SITES_PER_FILE = 40;
const ANSWER_DECLARATIONS_PER_FILE = 3;
const ANSWER_RENAMES = 4;
const ANSWER_CALL_TARGETS = 12;

/** The files and declarations the answer differential asks about: the matrix targets and some of their readers. */
function answerPlan(project, tree) {
  const { targets, subclass } = selectTargets(project, tree);
  const files = new Set();
  for (const { entry } of targets) {
    files.add(entry.file);
    const readers = [...(project.importers.get(entry.key) ?? [])]
      .map((key) => project.entries.get(key))
      .filter(Boolean)
      .sort(byFile)
      .slice(0, ANSWER_READERS_PER_TARGET);
    for (const reader of readers) files.add(reader.file);
  }
  if (subclass) files.add(subclass.file);
  const declarations = [];
  for (const file of [...files].sort()) {
    const entry = project.files.find((candidate) => candidate.file === file);
    const picked = entry.module.locals
      .filter((def) => DECLARATION_KINDS.has(def.kind) && renamableName(def.localName))
      .slice(0, ANSWER_DECLARATIONS_PER_FILE);
    for (const def of picked) declarations.push({ file, name: def.localName, kind: def.kind });
  }
  return { files: [...files].sort(), declarations };
}

/** The declaration a planned target names in `index`: the first local of its file with its name and kind. */
function plannedDeclaration(index, work, target) {
  const module = index.byFile.get(fileIdentityKey(path.join(work, target.file)));
  return module?.locals.find((def) => def.localName === target.name && def.kind === target.kind);
}

/** An answer as text: a response without its analysis summary and freshness, or the error a call threw. */
async function answerText(run) {
  try {
    const value = await run();
    if (value && typeof value === "object" && "analysis" in value) {
      const { analysis, freshness, ...answer } = value;
      return JSON.stringify(answer);
    }
    return JSON.stringify(value);
  } catch (error) {
    return `error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Every planned answer of one session's snapshot, by question. */
async function collectAnswers(plan, snapshot, session, work, sites) {
  const answers = new Map();
  const { index } = snapshot;
  for (const file of plan.files) {
    const module = index.byFile.get(fileIdentityKey(path.join(work, file)));
    if (!module) {
      answers.set(`file ${file}`, "absent");
      continue;
    }
    let parsed;
    try {
      parsed = await ensureParsedContextForIndex(index, module.file);
    } catch (error) {
      answers.set(`file ${file}`, `unparsable: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    // Both sessions ask about the sites the served session's tree lists.
    let fileSites = sites.get(file);
    if (!fileSites) {
      fileSites = identifierSites(parsed).slice(0, ANSWER_SITES_PER_FILE);
      sites.set(file, fileSites);
    }
    for (const site of fileSites) {
      const request = { file: module.file, line: site.line, column: site.column };
      answers.set(
        `goto ${file}:${site.line}:${site.column}`,
        await answerText(() => goToDefinition(index, request, parsed)),
      );
    }
  }
  let callTargets = 0;
  for (const [position, target] of plan.declarations.entries()) {
    const key = `${target.file}::${target.name} (${target.kind})`;
    const def = plannedDeclaration(index, work, target);
    if (!def) {
      answers.set(`declaration ${key}`, "absent");
      continue;
    }
    answers.set(`refs ${key}`, await answerText(() => findReferences(index, { def })));
    const handle = `${target.file}::${target.name}`;
    if (position < ANSWER_RENAMES) {
      const request = { root: work, handle, newName: `${target.name}CgRenamed` };
      answers.set(`rename ${key}`, await answerText(() => previewRenameWithSession(session, request)));
    }
    if (target.kind === "function" && callTargets < ANSWER_CALL_TARGETS) {
      callTargets += 1;
      answers.set(`callers ${key}`, await answerText(() => findCallersWithSession(session, { root: work, handle })));
      answers.set(`callees ${key}`, await answerText(() => findCalleesWithSession(session, { root: work, handle })));
    }
  }
  return answers;
}

function graphDigest(graph) {
  return detailedGraphRecords(graph).join("\n");
}

/**
 * How each step rebuilds: the warm session's reload; the cold oracle's incremental build on one fresh index and full
 * build on another; or, for the answer differential, the session's reload followed by a request session that builds
 * the detailed graph in full from its own disk cache, whose answers the served ones must equal. `close` removes the
 * caches.
 */
async function openRebuilder(work, session, project, tree) {
  if (answersMode) {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-answers-cache-"));
    const plan = answerPlan(project, tree);
    return {
      rebuild: async (step) => {
        session.invalidate();
        const served = await session.loadProject();
        const reference = createRequestSession(
          { root: work, buildOptions: { cache: "disk", cacheDir, threads, nativeThreads, logLevel: "silent" } },
          { freshness: { policy: "manual" } },
        );
        try {
          const cold = await reference.loadProject();
          const sites = new Map();
          const servedAnswers = await collectAnswers(plan, served, session, work, sites);
          const coldAnswers = await collectAnswers(plan, cold, reference, work, sites);
          const differing = [...new Set([...servedAnswers.keys(), ...coldAnswers.keys()])].filter(
            (question) => servedAnswers.get(question) !== coldAnswers.get(question),
          );
          step.answers = {
            compared: coldAnswers.size,
            mismatches: differing.length,
            graphMatch: graphDigest(served.symbolGraph) === graphDigest(cold.symbolGraph),
            ...(differing.length
              ? {
                  firstMismatch: {
                    question: differing[0],
                    served: servedAnswers.get(differing[0])?.slice(0, 2000),
                    cold: coldAnswers.get(differing[0])?.slice(0, 2000),
                  },
                }
              : {}),
          };
        } finally {
          reference.invalidate();
        }
      },
      close: () => fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 5 }),
    };
  }
  if (!coldOracle) {
    return {
      rebuild: async () => {
        session.invalidate();
        await session.loadProject();
      },
      close: () => {},
    };
  }
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "cg-shadow-cache-"));
  const first = await freshRecordingIndex(work, cacheDir);
  let { state } = await buildDetailedGraphWithReuse(first, undefined, { logLevel: "silent" });
  return {
    rebuild: async () => {
      const incremental = await freshRecordingIndex(work, cacheDir);
      const full = await freshRecordingIndex(work, cacheDir);
      if (full === incremental || full.byFile === incremental.byFile) throw new Error("the two indexes are one object");
      const options = { logLevel: "silent", shadow: true, fullIndex: full };
      ({ state } = await buildDetailedGraphWithReuse(incremental, state, options));
    },
    close: () => fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 5 }),
  };
}

/** Rebuilds after a change and returns the step with its shadow record (or, for answers, its reuse record). */
async function runStep(rebuilder, step, label) {
  const started = performance.now();
  try {
    await rebuilder.rebuild(step);
  } catch (error) {
    step.error = error instanceof Error ? error.message : String(error);
  }
  step.wallMs = Math.round(performance.now() - started);
  const kind = answersMode ? "incremental-build" : "shadow-compare";
  const records = takeDetailedGraphDebugRecords().filter((record) => record.kind === kind);
  step.record = records.at(-1);
  if (records.length !== 1 && !step.error) step.error = `expected one ${kind} record, got ${records.length}`;
  step.failed = stepFailed(step);
  const outcome = step.error ?? formatRecord(step);
  process.stderr.write(
    `[shadow] ${label} ${step.index} ${step.kind} ${step.files.join(", ")}: ${outcome} (${step.wallMs} ms)\n`,
  );
  return step;
}

/**
 * Runs `operations` (a list, or a generator over the project facts and the scratch copy) in one fresh session, each
 * applied operation one step; `undoAtOnce` follows each with its undo. Whatever is still changed at the end is restored
 * in one last step.
 */
async function runSequence(work, label, operations, options = {}) {
  const tree = new WorkTree(work);
  const { session, snapshot, coldMs } = await openSession(work);
  const project = describeProject(snapshot, work);
  const rebuilder = await openRebuilder(work, session, project, tree);
  const steps = [];
  const applied = [];
  const step = async (op, changed) => {
    const result = await runStep(rebuilder, { index: steps.length + 1, kind: op.kind, files: changed }, label);
    steps.push(result);
    applied.push(op);
    return result;
  };
  try {
    const queue = typeof operations === "function" ? operations(project, tree) : operations;
    for (const op of queue) {
      const changed = applyOperation(op, tree, project, options.random);
      if (!changed) continue;
      op.changed = changed;
      const result = await step(op, changed);
      if (result.failed && options.stopOnFailure) break;
      const undo = options.undoAtOnce ? undoOf(op, changed) : undefined;
      if (!undo || !applyOperation(undo, tree, project, options.random)) continue;
      const undone = await step(undo, undo.files);
      if (undone.failed && options.stopOnFailure) break;
    }
    const remaining = [...tree.originals.keys()].filter((file) => tree.dirty(file));
    if (remaining.length) {
      const restoreAll = { kind: "restore-all", files: remaining };
      tree.restore(remaining);
      await step(restoreAll, remaining);
    }
  } finally {
    tree.restore();
    rebuilder.close();
  }
  return { coldMs, steps, applied, project };
}

/** Drops operations one at a time, last first, while the sequence still fails; returns the shortest failing list. */
async function shrinkFailure(work, label, operations) {
  const plain = (ops) => ops.map(({ changed, ...op }) => structuredClone(op));
  let current = plain(operations);
  let trials = 0;
  for (let position = current.length - 1; position >= 0 && trials < shrinkTrials; position -= 1) {
    const candidate = current.filter((_, index) => index !== position);
    trials += 1;
    const { steps } = await runSequence(work, `${label} shrink ${trials}`, plain(candidate), { stopOnFailure: true });
    if (steps.some((step) => step.failed)) current = candidate;
  }
  return current;
}

function summaryTable(rows) {
  return rows.map((row) => ({
    kind: row.kind,
    steps: row.steps,
    incremental: row.incremental,
    served: row.served,
    reuse: `${(row.reuseRate * 100).toFixed(1)}%`,
    fallbacks: Object.entries(row.fallbacks)
      .map(([reason, count]) => `${reason} ${count}`)
      .join(", "),
    mismatches: row.mismatches,
    unitMismatches: row.unitMismatches,
    keySetMismatches: row.keySetMismatches,
    answerMismatches: row.answerMismatches,
    errors: row.errors,
  }));
}

function plainOperations(ops) {
  return ops.map(({ changed, ...op }) => op);
}

const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  checkout: { root: checkout, commit: isGitRoot(checkout) ? git(checkout, "rev-parse", "HEAD") : undefined },
  options: {
    oracle: answersMode ? "answers" : values.oracle,
    matrix: values.matrix,
    seeds,
    steps: stepsPerSeed,
    threads,
    nativeThreads,
  },
  corpora: [],
};
const outFile = path.resolve(values.out);
fs.mkdirSync(path.dirname(outFile), { recursive: true });
const save = () => fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);

const segmentOf = (name, result, extra = {}) => ({
  name,
  ...extra,
  coldMs: result.coldMs,
  summary: summarizeShadowSteps(result.steps),
  steps: result.steps,
});

let failed = false;
for (const project of selectedProjects()) {
  const copy = createWorkCopy(project.root, project.id);
  const corpus = { id: project.id, root: project.root, commit: copy.commit, segments: [] };
  report.corpora.push(corpus);
  try {
    if (values.replay) {
      const operations = JSON.parse(fs.readFileSync(values.replay, "utf8"));
      const result = await runSequence(copy.work, `${project.id} replay`, operations, { stopOnFailure: true });
      const segment = segmentOf("replay", result, { operations: plainOperations(result.applied) });
      if (values.shrink && result.steps.some((step) => step.failed)) {
        segment.shrunk = await shrinkFailure(copy.work, project.id, result.applied);
      }
      corpus.segments.push(segment);
      save();
    }
    if (values.matrix) {
      let described;
      const plan = (facts, tree) => {
        described = matrixPlan(facts, tree);
        return described.plan;
      };
      const result = await runSequence(copy.work, `${project.id} matrix`, plan, { undoAtOnce: true });
      corpus.files = result.project.files.length;
      corpus.targets = described.targets;
      corpus.extras = described.extras;
      corpus.segments.push(segmentOf("matrix", result));
      save();
    }
    for (const seed of seeds) {
      const { random, operations } = seededOperations(seed, stepsPerSeed);
      const result = await runSequence(copy.work, `${project.id} seed ${seed}`, operations, { random });
      corpus.files ??= result.project.files.length;
      const segment = segmentOf(`seed ${seed}`, result, { seed, operations: plainOperations(result.applied) });
      if (result.steps.some((step) => step.failed)) {
        process.stderr.write(
          `[shadow] ${project.id} seed ${seed} failed; operations:\n${JSON.stringify(segment.operations)}\n`,
        );
        if (values.shrink)
          segment.shrunk = await shrinkFailure(copy.work, `${project.id} seed ${seed}`, result.applied);
      }
      corpus.segments.push(segment);
      save();
    }
  } finally {
    fs.rmSync(copy.work, { recursive: true, force: true, maxRetries: 5 });
  }
  const steps = corpus.segments.flatMap((segment) => segment.steps);
  corpus.summary = summarizeShadowSteps(steps);
  corpus.failures = steps.filter((step) => step.failed).length;
  failed ||= corpus.failures > 0;
  save();
  console.log(`\n${project.id}: ${steps.length} steps, ${corpus.failures} failed`);
  console.table(summaryTable(corpus.summary));
}
process.exitCode = failed ? 1 : 0;
