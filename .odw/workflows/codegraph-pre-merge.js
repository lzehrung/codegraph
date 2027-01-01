export const meta = {
  name: "codegraph-pre-merge",
  description: "Read-only differential review of Codegraph answers, coverage, cache behavior, and performance.",
  whenToUse:
    "Run in a prepared worktree with built head and base checkouts. Pass base and an absolute baseline path; use mode refactor to require identical answers, and mode fixes with priorResult and priorHead for a fix round.",
  phases: [
    {
      title: "Prepare",
      detail: "Validate built checkouts and external scratch paths before running or reusing deterministic evidence.",
    },
    { title: "Review", detail: "Compare regression, test-gap, and cache evidence in parallel." },
    { title: "Performance", detail: "Measure applicable performance paths after the other lanes finish." },
    {
      title: "Verify",
      detail: "Merge duplicate findings and independently rerun distinct P0/P1 candidates and every matrix candidate.",
    },
  ],
};

// args: { base, head?, baseline, pinnedCorpusDir, goals?, corpora?, mode?, priorResult?, priorHead?, scratch?,
//         snapshotJobs?, cacheDir?, cacheMaxBytes?, heavyLock?, priorSnapshots?: [{ dir, key }], snapshotKeysOnly?,
//         acceptedCosts?: [{ fingerprint (or id), reason }],
//         extraCorpusSampleSize?, extraCorpusSeed?, laneBudgetSeconds?, performance?: "force" | "skip", cache?: "force",
//         models?: { review }, adapters?: { review } }
const { spawn } = process.getBuiltinModule("node:child_process");
const fs = process.getBuiltinModule("node:fs");
const { createRequire } = process.getBuiltinModule("node:module");
const os = process.getBuiltinModule("node:os");
const nodePath = process.getBuiltinModule("node:path");
const { pathToFileURL } = process.getBuiltinModule("node:url");
// Load the cache beside this workflow, not from the source being reviewed, which can be an older checkout.
const workflowSource = arguments.callee.toString();
const workflowFile =
  /\n\/\/# sourceURL=([^\r\n]+)/u.exec(workflowSource)?.[1] ??
  nodePath.join(process.cwd(), ".odw", "workflows", "codegraph-pre-merge.js");
const evidenceModule = nodePath.resolve(nodePath.dirname(workflowFile), "../../scripts/review-evidence-cache.mjs");
const requireFromWorkflow = createRequire(evidenceModule);
const {
  isWarmParityGoal,
  reviewCacheScope,
  reviewLanguageScope,
  reviewMatrixScope,
  reviewPinnedScope,
  reviewTimingCorpora,
} = requireFromWorkflow("./review-scope.mjs");
const {
  CACHE_FORMAT,
  LEDGER_FILES,
  SNAPSHOTS,
  buildIdentity,
  containsUnknown,
  digestText,
  evidenceCache,
  identityKey,
  ledgerCacheProblem,
  ledgerKeyInputs,
  reviewInputs,
  snapshotKeyInputs,
} = requireFromWorkflow(evidenceModule);
const TEXT = { type: "string" };
const COUNT = { type: "integer" };
const TEXTS = { type: "array", items: TEXT };
const LANES = ["regression", "test-gaps", "cache", "performance"];
const LANE_BUDGET_SECONDS = { regression: 1800, "test-gaps": 900, cache: 1800, performance: 1800 };
const PERFORMANCE_INPUT = /^(?:src|packages|scripts\/benchmarks)\//;
const HOT_PATH = /^src\/(?:(?:indexer|graphs|util\/resolution|native)\/|util\/(?:project-files|paths)\.ts$)/;
const TIMING_ROUNDS = 5;
const TIMING_OPERATIONS = {
  "cold-build": "cold",
  "no-change-update": "nochange",
  "one-file-update": "nochange",
  "graph-build": "graph",
  "find-references": "refs",
};
const CLASSES = ["fix", "regression", "conservative-loss", "unclear"];
const SIDES = ["base", "head"];
// The deterministic work-count matrix. Each step changes a copy of every work corpus, then a fresh process per build
// updates the disk-cached index while every file-system call is counted. Steps run in order on the same copy. To add
// one, add a row here and, for a new change kind, a case in workMatrixRunner's changes table. ordinary marks the
// updates that ADDED_WORK_RULE covers.
const WORK_SCENARIOS = [
  { id: "cold", change: "none", ordinary: false },
  { id: "no-change", change: "none", ordinary: true },
  { id: "edit-file", change: "edit-source", ordinary: true },
  { id: "add-file", change: "add-source", ordinary: true },
  { id: "add-config-dir", change: "add-config-directory", ordinary: true },
  { id: "delete-file", change: "delete-source", ordinary: true },
  { id: "edit-config", change: "edit-config", ordinary: true },
];
// Pinned corpora the matrix copies. edit-file, add-file, and delete-file change files of the extension in
// sourceDirectory; add-config-dir adds a directory under configParent whose tsconfig.json extends extendsConfig, and
// edit-config edits extendsConfig.
const WORK_CORPORA = [
  {
    id: "hono",
    extension: ".ts",
    comment: "//",
    sourceDirectory: "src/utils",
    configParent: "src",
    extendsConfig: "tsconfig.base.json",
  },
  {
    id: "humanizer",
    extension: ".cs",
    comment: "//",
    sourceDirectory: "src/Humanizer",
    configParent: "website/src",
    extendsConfig: "website/tsconfig.json",
  },
];
// Persisted-data cases: a Python package whose imported module is ignored, plain and with a legacy project snapshot.
// Each mutation of that module runs as a separate case.
const PERSISTED_VARIANTS = ["unlisted", "legacy-unlisted"];
const PERSISTED_MUTATIONS = ["delete", "rename", "edit", "restore"];
// Cache entries the matrix keeps per build. The persisted cases come first, because the cache lane waits for them.
const WORK_KINDS = [
  { kind: "persisted-python", mode: "persisted", owner: "cache" },
  ...WORK_CORPORA.map((corpus) => ({ kind: `work-${corpus.id}`, mode: "unit", owner: "performance", corpus })),
];
// Matrix processes running at once, across both builds.
const WORK_JOBS = 2;
// Sequences per corpus and build. A count grows only when every head run counts more than every base run, so a count
// that varies between runs of one build, as a few concurrent probes do, is reported as unstable instead.
const WORK_REPEATS = 3;
const WORK_OPERATIONS = ["read", "stat", "readdir", "realpath", "open", "access", "write", "sql"];
const WORK_CATEGORIES = [
  "config",
  "manifest",
  "source",
  "directory",
  "ignore",
  "other",
  "cache",
  "sqlite",
  "outside",
  "unknown",
];
const WORK_BUILD_COUNTERS = ["total", "parsed", "cached", "changed", "failed", "hits", "misses"];
// Build counters where head above base is added work; the others are reported only.
const WORK_GROWTH_BUILD_COUNTERS = ["parsed", "changed", "failed", "misses"];
// Bump when saved Prepare or lane results change shape; older saved results then stop matching.
const RESUME_FORMAT = 4;
const DEFAULT_CACHE_MAX_BYTES = 15 * 1024 ** 3;
// Entries used this recently may belong to a review still running elsewhere, so eviction keeps them.
const RECENT_USE_MS = 6 * 60 * 60 * 1000;
// Temporary directories older than this belong to a writer that stopped.
const STALE_TEMPORARY_MS = 24 * 60 * 60 * 1000;
// Shared by the lanes that measure and by Verify, so the rules cannot drift between them.
const ADDED_WORK_RULE =
  "Extra work that base does not do on an ordinary update (a no-change or one-file update, or a quiet watched session), such as added file reads, stats, parses, or passes, is a P0 regression even when timing stays within noise: incremental work must grow with the changed files, not with project size. A work-count candidate is confirmed when its base and head counts reproduce on identical inputs; timing can never refute added work on an ordinary update.";
const WORK_COUNT_RULE =
  "Every work measurement records file-system calls by category and call site: reads of config files, package manifests, and source files, and stat, readdir, and realpath calls, with per-path counts for the files whose counts differ. Report each differing category as its own finding with base and head counts, so a project-wide reread shows up even when another effect is more visible.";
const PERSISTED_MUTATION_RULE =
  "Probe persisted data (project snapshots, disk caches, legacy formats) with each mutation as a separate case: delete, rename, edit, and restore every file that the persisted data references, and report the outcome of each mutation on base and head, because one mutation can be preexisting while another is head-only.";
const FINDING = {
  type: "object",
  additionalProperties: false,
  properties: {
    lane: { type: "string", enum: LANES },
    severity: { type: "string", enum: ["P0", "P1", "P2"] },
    title: TEXT,
    location: TEXT,
    evidence: TEXT,
    suggestedFix: TEXT,
  },
};
const GAP_SEVERITY = {
  "observed-regression": "P0",
  "missing-consumer": "P1",
  "missing-parity": "P1",
  "additional-coverage": "P2",
};
const CLASSIFIED_CHANGES = {
  type: "object",
  additionalProperties: false,
  properties: {
    added: COUNT,
    removed: COUNT,
    byClass: {
      type: "object",
      additionalProperties: false,
      properties: { fix: COUNT, regression: COUNT, "conservative-loss": COUNT, unclear: COUNT },
      required: CLASSES,
    },
  },
  required: ["added", "removed", "byClass"],
};
const TIMING = {
  type: "object",
  additionalProperties: false,
  properties: {
    operation: { type: "string", enum: Object.keys(TIMING_OPERATIONS) },
    corpus: TEXT,
    corpusId: TEXT,
    corpusFiles: COUNT,
    baseMs: { type: "number" },
    headMs: { type: "number" },
    slowerPercent: { type: "number" },
    baseRoundsMs: { type: "array", items: { type: "number" }, minItems: TIMING_ROUNDS },
    headRoundsMs: { type: "array", items: { type: "number" }, minItems: TIMING_ROUNDS },
    evidence: TEXT,
  },
  required: [
    "operation",
    "corpus",
    "corpusId",
    "corpusFiles",
    "baseMs",
    "headMs",
    "slowerPercent",
    "baseRoundsMs",
    "headRoundsMs",
    "evidence",
  ],
};
const PREPARE = {
  type: "object",
  additionalProperties: false,
  properties: { scratch: TEXT },
  required: ["scratch"],
};
const VERDICTS = {
  type: "object",
  additionalProperties: false,
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: TEXT,
          confirmed: { type: "boolean" },
          preexisting: { type: "boolean" },
          evidence: TEXT,
        },
        required: ["id", "confirmed", "preexisting", "evidence"],
      },
    },
  },
  required: ["verdicts"],
};

function requiredText(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be a nonempty string`);
  return value;
}
function absolutePath(value, name) {
  const path = requiredText(value, name);
  if (!/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(path)) throw new Error(`${name} must be an absolute path`);
  return path;
}
function containedPath(parent, child) {
  const relative = nodePath.relative(parent, child);
  return (
    !relative || (relative !== ".." && !relative.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(relative))
  );
}
// Resolves the nearest existing ancestor too, so a path through a directory alias cannot enter an indexed root.
function physicalPath(directory) {
  const suffix = [];
  let ancestor = nodePath.resolve(directory);
  while (!fs.existsSync(ancestor)) {
    suffix.unshift(nodePath.basename(ancestor));
    ancestor = nodePath.dirname(ancestor);
  }
  return nodePath.join(fs.realpathSync(ancestor), ...suffix);
}
function laneBudgets(overrides = {}) {
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides))
    throw new Error("laneBudgetSeconds must be an object keyed by lane");
  for (const [lane, seconds] of Object.entries(overrides)) {
    if (!LANES.includes(lane)) throw new Error(`Unknown laneBudgetSeconds lane: ${lane}`);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 2_147_483)
      throw new Error(`laneBudgetSeconds.${lane} must be an integer from 1 to 2147483`);
  }
  return { ...LANE_BUDGET_SECONDS, ...overrides };
}
function performanceSkipReason(timingInputsChanged, override) {
  if (override === "skip") return 'Disabled by performance: "skip".';
  if (override === "force" || timingInputsChanged) return "";
  return "The base-to-head diff changes nothing under src/, packages/, or scripts/benchmarks/.";
}
function timingSkipReason(work) {
  if (input.performance === "force" || timingFiles.some((file) => HOT_PATH.test(file))) return "";
  // Without comparable counts, a timing-eligible edit must still be measured.
  if (!work || work.unavailable.length) return "";
  const buildCounters = ["parsed"];
  const calls = ["read", "stat", "sql"];
  for (const row of work.rows) {
    const operations = row.category === "build" ? buildCounters : calls;
    for (const op of operations) {
      const base = row.base[op];
      const head = row.head[op];
      if (base && head && (base[1] < head[0] || head[1] < base[0])) return "";
    }
  }
  return "No core hot path changed, and deterministic parsed, read, stat, and SQL counts did not differ.";
}
function comparisonNotExecuted(name, reason, log) {
  return `${name} comparison not executed: ${reason}${log ? ` (log: ${log})` : ""}`;
}
function formatCacheEntry([kind, sides]) {
  return `${kind} ${SIDES.map((side) => `${side} ${sides[side].status}${sides[side].reason ? ` (${sides[side].reason})` : ""}`).join(", ")}`;
}
// The adapter lists positions from an index, without asking either build for answers. Hashing the project-relative
// position makes the sample independent of input order.
function selectExtraTargets({ changed, candidates }, size, seed) {
  const { createHash } = process.getBuiltinModule("node:crypto");
  const position = ({ file, line, column }) => ({ file, line, column });
  const key = ({ file, line, column }) => JSON.stringify([file, line, column]);
  const compare = (a, b) => (a < b ? -1 : Number(a > b));
  const required = new Map(changed.map((target) => [key(target), position(target)]));
  const ranked = new Map();
  if (size) {
    for (const candidate of candidates) {
      const id = key(candidate);
      if (required.has(id) || ranked.has(id)) continue;
      const rank = createHash("sha256")
        .update(JSON.stringify([seed, id]))
        .digest("hex");
      ranked.set(id, { position: position(candidate), rank, id });
    }
  }
  const sample = [...ranked.values()]
    .sort((a, b) => compare(a.rank, b.rank) || compare(a.id, b.id))
    .slice(0, size)
    .map((entry) => entry.position);
  return [...[...required.keys()].sort(compare).map((id) => required.get(id)), ...sample];
}
function extraCorpusFocus(directory) {
  if (!corpora.length) return "";
  const pinned = new Set(pinnedCorpusRoots.map((root) => fs.realpathSync(root)));
  const extra = corpora.filter((corpus) => !pinned.has(fs.realpathSync(corpus)));
  if (!extra.length) return "";
  const selector = nodePath.join(directory, "select-extra-targets.cjs");
  fs.writeFileSync(
    selector,
    `const fs = require("node:fs");
const input = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (!Array.isArray(input.changed) || !Array.isArray(input.candidates))
  throw new Error("Expected changed and candidates position arrays.");
const targets = (${selectExtraTargets.toString()})(input, ${extraCorpusSampleSize}, ${JSON.stringify(extraCorpusSeed)});
fs.writeFileSync(process.argv[3], JSON.stringify(targets) + "\\n");
`,
  );
  return `Extra corpora, excluding pinned checkouts: ${JSON.stringify(extra)}. For each, compare affected targets plus a fixed sample of up to ${extraCorpusSampleSize} other declaration positions (seed ${JSON.stringify(extraCorpusSeed)}). Never sweep the entire project's references.
Use a single head index to list declaration positions, without querying their answers. In a JSON file put "changed" positions identified from the diff and concrete affected forms, and "candidates" positions from the index. Use project-relative {file, line, column} positions (1-based). Run ${JSON.stringify(nodeExecutable)} ${JSON.stringify(selector)} <positions.json> <targets.json> to keep every changed position and select the seeded sample without duplicates. Compare only targets.json on both builds: use npm run answers:ledger with --root <corpus> --targets <targets.json>, both built dist paths and --out under this lane's scratch, or use the equivalent exact API queries on an already-loaded index. Record the selected targets, counts, and any work not completed. For graph behavior, check affected forms, not a whole-project edge census. This bound also applies to extra-corpus goals.`;
}
function agentOptions(schema, label) {
  const options = { schema, label, phase: label };
  if (input.models?.review !== undefined) options.model = requiredText(input.models.review, "models.review");
  if (input.adapters?.review !== undefined) options.adapter = requiredText(input.adapters.review, "adapters.review");
  return options;
}
// Mode fixes adds introducedByFix: whether a confirmed finding's cause lies in what priorHead..HEAD changed. Matrix
// candidates add explanation: Verify may explain a reproduced candidate, but only the caller can accept it.
function verdictSchema(matrix) {
  const item = VERDICTS.properties.verdicts.items;
  const properties = { ...item.properties };
  if (fixes) properties.introducedByFix = { type: "boolean" };
  if (matrix) properties.explanation = TEXT;
  const verdict = { ...item, properties, required: Object.keys(properties) };
  return { ...VERDICTS, properties: { verdicts: { ...VERDICTS.properties.verdicts, items: verdict } } };
}
// A matrix candidate's identity across reviews: what it measures and every count, so changed counts never match an
// earlier acceptance.
function matrixFingerprint(kind, label, value) {
  return `${kind}:${label}:${digestText(JSON.stringify(value)).slice(0, 16)}`;
}
function reviewCostRecorder() {
  const { join } = process.getBuiltinModule("node:path");
  const { readFileSync, statSync } = process.getBuiltinModule("node:fs");
  const [, worker, runDir] = process.argv;
  // agent() returns only the reply. In the ODW worker, schema retries are recorded in agent_finished.
  const isWorker = worker === "__worker" || /[\\/]runtime[\\/]worker\.[jt]s$/.test(worker ?? "");
  const eventsPath = isWorker && runDir ? join(runDir, "events.jsonl") : null;
  // Exclude events from earlier review rounds when codegraph-fix runs this workflow inline.
  const offset = eventsPath ? statSync(eventsPath, { throwIfNoEntry: false })?.size : undefined;
  const phaseCosts = [];
  let active;

  function endPhase(now) {
    if (active) active.wallMs = Math.round(now - active.start);
  }
  function beginPhase(title) {
    const now = performance.now();
    endPhase(now);
    active = { title, start: now, wallMs: 0, calls: [] };
    phaseCosts.push(active);
    phase(title);
  }
  async function measureAgent(prompt, options) {
    const call = { label: options.label, wallMs: 0 };
    active.calls.push(call);
    const start = performance.now();
    try {
      return await agent(prompt, options);
    } finally {
      call.wallMs = Math.round(performance.now() - start);
    }
  }
  function finish() {
    endPhase(performance.now());
    const attemptsByLabel = new Map();
    if (offset !== undefined) {
      const events = readFileSync(eventsPath).subarray(offset).toString("utf8");
      for (const line of events.trimEnd().split("\n")) {
        if (!line) continue;
        const event = JSON.parse(line);
        if (event.type === "agent_finished" && Number.isInteger(event.attempts))
          attemptsByLabel.set(event.label, event.attempts);
      }
    }
    const lanes = [];
    const phases = phaseCosts.map(({ title, wallMs, calls }) => {
      let agentAttempts = 0;
      for (const call of calls) {
        const attempts = attemptsByLabel.get(call.label) ?? null;
        if (attempts === null) agentAttempts = null;
        else if (agentAttempts !== null) agentAttempts += attempts;
        // A lane's correction call is listed under its own label.
        if (LANES.includes(call.label.replace(/ correction$/, "")))
          lanes.push({ lane: call.label, wallMs: call.wallMs, agentAttempts: attempts });
      }
      return { phase: title, wallMs, agentAttempts };
    });
    return { phases, lanes };
  }
  return { beginPhase, measureAgent, finish };
}
// Runs one child process to completion without blocking the worker's event loop. Output goes to logFile when one is
// given and is captured otherwise.
function runChild(command, commandArgs, options = {}) {
  return new Promise((resolveChild, rejectChild) => {
    const logFd = options.logFile ? fs.openSync(options.logFile, "w") : null;
    const output = logFd ?? "pipe";
    let child;
    try {
      child = spawn(command, commandArgs, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ["ignore", output, output],
        windowsHide: true,
      });
    } catch (error) {
      if (logFd !== null) fs.closeSync(logFd);
      rejectChild(error);
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    let settled = false;
    function settle(finish) {
      if (settled) return;
      settled = true;
      if (logFd !== null) fs.closeSync(logFd);
      finish();
    }
    child.once("error", (error) => settle(() => rejectChild(error)));
    child.once("close", (code, signal) => settle(() => resolveChild({ code, signal, stdout, stderr })));
  });
}
// Only a quiet Node command goes through the lock runner, never an agent or the workflow itself.
function runQuiet(argv, logFile, ...lockFlags) {
  const args = heavyLock ? [heavyLockScript, "--lock", heavyLock, ...lockFlags, "--", "node", ...argv] : argv;
  return runChild(nodeExecutable, args, { cwd: source, env: snapshotEnv, logFile });
}
async function git(directory, gitArgs, { raw = false } = {}) {
  const run = await runChild("git", ["-C", directory, ...gitArgs], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  if (run.code !== 0) throw new Error(`git ${gitArgs.join(" ")} failed in ${directory}: ${run.stderr.trim()}`);
  return raw ? run.stdout : run.stdout.trim();
}

async function gitFileChanges(range) {
  const output = await git(source, ["diff", "--name-status", "--no-renames", "-z", range], { raw: true });
  const fields = output.split("\0");
  const files = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) files.set(fields[i + 1], fields[i]);
  return files;
}

function gitFilePatch(range, file) {
  return git(
    source,
    [
      "diff",
      "--unified=0",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-renames",
      range,
      "--",
      `:(literal)${file}`,
    ],
    { raw: true },
  );
}

async function checkNativeBuild(side) {
  const entry = nodePath.join(distOf[side], "index.js");
  const code = `
    const api = await import(process.argv[1]);
    if (!api.isNativeTreeSitterAvailable())
      throw new Error("Native Tree-sitter is unavailable: " + String(api.getNativeTreeSitterLoadError?.() ?? ""));
  `;
  const run = await runChild(nodeExecutable, ["--input-type=module", "-e", code, pathToFileURL(entry).href], {
    cwd: side === "base" ? baseline : source,
    env: snapshotEnv,
  }).catch((error) => ({ code: null, stderr: error.message }));
  if (run.code !== 0)
    throw new Error(`Review preparation stopped: ${side} ${entry} failed to load\n${run.stderr.trim()}`);
}

function logTail(file) {
  return fs.readFileSync(file, "utf8").trimEnd().split("\n").slice(-12).join("\n");
}
// The work-count runner. The workflow writes this function's source beside each run's output and starts it with one
// build, so base and head always use the same runner, for any source commit. Mode unit copies one corpus and runs the
// scenario steps on the copy. Mode measure performs one update in a fresh process and counts its file-system calls,
// by category, operation, path, and call site, until the process goes idle. Mode persisted runs the persisted-data
// mutation cases and records where reopened answers differ from a cold index.
async function workMatrixRunner() {
  const fs = process.getBuiltinModule("node:fs");
  const nodePath = process.getBuiltinModule("node:path");
  const os = process.getBuiltinModule("node:os");
  const zlib = process.getBuiltinModule("node:zlib");
  const { spawnSync } = process.getBuiltinModule("node:child_process");
  const { syncBuiltinESMExports } = process.getBuiltinModule("node:module");
  const { fileURLToPath, pathToFileURL } = process.getBuiltinModule("node:url");
  const options = JSON.parse(process.argv[2]);
  const runnerFile = process.argv[1];
  const posix = (file) => file.split(nodePath.sep).join("/");
  // ODW refuses the import keyword anywhere in workflow code, so the dynamic import is compiled from text.
  const importModule = new Function("specifier", "return import(specifier);");
  const loadDist = (name) => importModule(pathToFileURL(nodePath.join(options.dist, name)).href);
  const buildOptions = (cacheDir, cache = "disk") => ({
    cache,
    cacheDir,
    threads: 1,
    useNativeWorkers: false,
    logLevel: "silent",
  });
  function inside(parent, file) {
    const relative = nodePath.relative(parent, file);
    if (relative === ".." || relative.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(relative)) return null;
    return posix(relative);
  }
  function requireNative(api, language) {
    if (!api.isNativeTreeSitterAvailable())
      throw new Error(`Native Tree-sitter is unavailable: ${String(api.getNativeTreeSitterLoadError?.() ?? "")}`);
    if (language && !api.getNativeTreeSitterSupportedLanguageIds().includes(language))
      throw new Error(`Native ${language} support is unavailable.`);
  }
  function count(table, keys) {
    let level = table;
    for (const key of keys.slice(0, -1)) level = level[key] ??= {};
    const last = keys.at(-1);
    level[last] = (level[last] ?? 0) + 1;
  }

  // Wraps the fs, fs/promises, and FileHandle methods before the build loads, so named ESM imports see the wrappers.
  async function installCounter(root, cacheDir, checkoutRoot) {
    const areas = [
      [fs.realpathSync.native(root), "project"],
      [nodePath.resolve(root), "project"],
      [fs.realpathSync.native(cacheDir), "cache"],
      [nodePath.resolve(cacheDir), "cache"],
    ];
    const named = [
      [nodePath.resolve(checkoutRoot), "<build>"],
      [os.tmpdir(), "<tmp>"],
      [os.homedir(), "<home>"],
    ];
    const configPattern =
      /(?:^|\/)(?:tsconfig|jsconfig)(?:[.-][^/]*)?\.json$|\.(?:csproj|fsproj|vbproj|props|targets|sln|slnx)$/i;
    const manifests = new Set([
      "package.json",
      "deno.json",
      "deno.jsonc",
      "jsr.json",
      "pnpm-workspace.yaml",
      "cargo.toml",
      "go.mod",
      "go.work",
      "pyproject.toml",
      "setup.cfg",
      "setup.py",
      "composer.json",
      "gemfile",
      "pom.xml",
      "build.gradle",
      "build.gradle.kts",
      "settings.gradle",
      "settings.gradle.kts",
      "package.swift",
      "pubspec.yaml",
      "global.json",
      "nuget.config",
    ]);
    const ignores = new Set([".gitignore", ".ignore", ".codegraphignore", ".npmignore", ".prettierignore"]);
    const sources = new Set(
      ".ts .tsx .mts .cts .js .jsx .mjs .cjs .cs .py .pyi .go .rs .java .kt .kts .scala .rb .php .swift .c .h .cc .cpp .cxx .hpp .hh .m .mm .dart .lua .zig .sql .vue .svelte .astro .css .scss .less .html".split(
        " ",
      ),
    );
    const totals = {};
    const paths = {};
    const sites = {};
    const failures = [];
    const descriptors = new Map();
    const handles = new WeakMap();
    let active = false;
    const volatile = (name) => name.replace(/[0-9a-f]{8,}/gi, "#").replace(/\d{4,}/g, "#");
    function toPath(file) {
      if (typeof file === "number") return descriptors.get(file);
      if (typeof file === "string") return file;
      if (file instanceof URL) return fileURLToPath(file);
      if (Buffer.isBuffer(file)) return file.toString();
      return undefined;
    }
    function projectCategory(relative, op) {
      if (op === "readdir") return "directory";
      const name = relative.slice(relative.lastIndexOf("/") + 1).toLowerCase();
      if (configPattern.test(relative)) return "config";
      if (manifests.has(name)) return "manifest";
      if (ignores.has(name)) return "ignore";
      const dot = name.lastIndexOf(".");
      if (dot > 0 && sources.has(name.slice(dot))) return "source";
      return "other";
    }
    function classify(file, op) {
      const target = toPath(file);
      if (target === undefined) return ["unknown", "<unknown>"];
      const absolute = nodePath.resolve(target);
      for (const [parent, area] of areas) {
        const relative = inside(parent, absolute);
        if (relative === null) continue;
        if (area === "cache") return ["cache", volatile(relative || ".")];
        return [projectCategory(relative, op), relative || "."];
      }
      for (const [parent, label] of named) {
        const relative = inside(parent, absolute);
        if (relative !== null) return ["outside", volatile(`${label}/${relative}`)];
      }
      return ["outside", volatile(posix(absolute))];
    }
    // The first three stack frames inside the build's checkout (its dist or node_modules), innermost first and without
    // line numbers, so shared helpers still show their caller and base and head call sites compare by function and file.
    const framePattern = /^\s*at (?:async )?(?:(.+?) \()?(.+?):\d+:\d+\)?$/;
    function callSite() {
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 40;
      const holder = {};
      Error.captureStackTrace(holder, callSite);
      Error.stackTraceLimit = limit;
      const frames = [];
      for (const line of holder.stack.split("\n").slice(1)) {
        const match = framePattern.exec(line);
        if (!match) continue;
        const file = match[2].startsWith("file:") ? fileURLToPath(match[2]) : match[2];
        if (file === runnerFile || !nodePath.isAbsolute(file)) continue;
        const relative = inside(checkoutRoot, file);
        if (relative !== null) frames.push(`${match[1] ?? "<anonymous>"} (${relative})`);
        if (frames.length === 3) break;
      }
      return frames.join(" < ") || "<outside the build>";
    }
    function record(op, file) {
      if (!active) return;
      // A counting error must not change the measured call; it fails the measurement instead.
      try {
        const [category, name] = classify(file, op);
        count(totals, [category, op]);
        count(paths, [category, op, name]);
        count(sites, [category, op, callSite()]);
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    function remember(fd, file) {
      const target = toPath(file);
      if (Number.isInteger(fd) && target !== undefined) descriptors.set(fd, nodePath.resolve(target));
    }
    function replace(target, name, make) {
      const original = target?.[name];
      if (typeof original !== "function") return;
      const wrapper = make(original);
      Object.defineProperties(wrapper, Object.getOwnPropertyDescriptors(original));
      target[name] = wrapper;
    }
    // Node's own fs functions call other exported ones (readFileSync calls openSync and readSync); only the outermost
    // call counts, so one library call counts once.
    let depth = 0;
    function measured(op, file, run) {
      if (depth) return run();
      record(op, file);
      depth++;
      try {
        return run();
      } finally {
        depth--;
      }
    }
    const counted = (op) => (original) =>
      function (...args) {
        return measured(op, args[0], () => original.apply(this, args));
      };
    const probe = await fs.promises.open(runnerFile, "r");
    const handlePrototype = Object.getPrototypeOf(probe);
    await probe.close();
    const operations = {
      read: ["readFile"],
      stat: ["stat", "lstat"],
      readdir: ["readdir", "opendir"],
      realpath: ["realpath"],
      access: ["access"],
      write: ["writeFile", "appendFile", "mkdir", "rename", "rm", "rmdir", "unlink", "copyFile", "utimes"],
    };
    for (const [op, names] of Object.entries(operations))
      for (const name of names) {
        replace(fs, name, counted(op));
        replace(fs, `${name}Sync`, counted(op));
        replace(fs.promises, name, counted(op));
      }
    const byDescriptor = [
      ["exists", "access"],
      ["existsSync", "access"],
      ["fstat", "stat"],
      ["fstatSync", "stat"],
      ["read", "read"],
      ["readSync", "read"],
      ["write", "write"],
      ["writeSync", "write"],
    ];
    for (const [name, op] of byDescriptor) replace(fs, name, counted(op));
    replace(fs.realpath, "native", counted("realpath"));
    replace(fs.realpathSync, "native", counted("realpath"));
    replace(
      fs,
      "openSync",
      (original) =>
        function (file, ...rest) {
          const fd = measured("open", file, () => original.call(this, file, ...rest));
          remember(fd, file);
          return fd;
        },
    );
    replace(
      fs,
      "open",
      (original) =>
        function (file, ...rest) {
          const last = rest.length - 1;
          if (typeof rest[last] === "function") {
            const callback = rest[last];
            rest[last] = (error, fd) => {
              if (!error) remember(fd, file);
              callback(error, fd);
            };
          }
          return measured("open", file, () => original.call(this, file, ...rest));
        },
    );
    replace(
      fs.promises,
      "open",
      (original) =>
        async function (file, ...rest) {
          const handle = await measured("open", file, () => original.call(this, file, ...rest));
          const target = toPath(file);
          if (target !== undefined) handles.set(handle, nodePath.resolve(target));
          return handle;
        },
    );
    for (const name of ["close", "closeSync"])
      replace(
        fs,
        name,
        (original) =>
          function (fd, ...rest) {
            descriptors.delete(fd);
            return original.call(this, fd, ...rest);
          },
      );
    const handleOperations = [
      ["stat", "stat"],
      ["readFile", "read"],
      ["read", "read"],
      ["write", "write"],
      ["writeFile", "write"],
      ["truncate", "write"],
    ];
    for (const [name, op] of handleOperations)
      replace(
        handlePrototype,
        name,
        (original) =>
          function (...args) {
            return measured(op, handles.get(this), () => original.apply(this, args));
          },
      );
    // Count SQL calls through Node's SQLite driver, including preparation and execution of reused statements.
    // Count exec calls, not semicolons in their SQL; a batched exec is one call into the driver.
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const database = new DatabaseSync(":memory:");
    const statementPrototype = Object.getPrototypeOf(database.prepare("SELECT 1"));
    database.close();
    const sql = (original) =>
      function (...args) {
        if (active) {
          count(totals, ["sqlite", "sql"]);
          count(sites, ["sqlite", "sql", callSite()]);
        }
        return original.apply(this, args);
      };
    for (const method of ["exec", "prepare"]) replace(DatabaseSync.prototype, method, sql);
    for (const method of ["all", "get", "iterate", "run"]) replace(statementPrototype, method, sql);
    syncBuiltinESMExports();
    return {
      start: () => {
        active = true;
      },
      stop: () => {
        active = false;
      },
      failures,
      result: () => ({ totals, paths, sites }),
    };
  }

  async function measure() {
    const counter = await installCounter(options.root, options.cacheDir, nodePath.dirname(options.dist));
    const api = await loadDist("index.js");
    requireNative(api);
    const report = { timings: {} };
    counter.start();
    await api.buildProjectIndexIncremental(options.root, { ...buildOptions(options.cacheDir), report });
    // Work that the update started in the background still counts; the totals are written once the loop is empty.
    setTimeout(() => {
      console.error("The update did not go idle within 120 seconds.");
      process.exit(1);
    }, 120_000).unref();
    process.once("beforeExit", () => {
      counter.stop();
      if (counter.failures.length) {
        console.error(`File-system counting failed: ${counter.failures.join("; ")}`);
        process.exitCode = 1;
        return;
      }
      const files = report.files ?? {};
      const build = {
        total: files.total ?? 0,
        parsed: files.parsed ?? 0,
        cached: files.cached ?? 0,
        changed: files.changed ?? 0,
        failed: files.failed ?? 0,
        hits: report.cache?.hits ?? 0,
        misses: report.cache?.misses ?? 0,
      };
      const manifest = { reused: report.manifest?.reused ?? false, reason: report.manifest?.reason ?? "" };
      fs.writeFileSync(options.output, JSON.stringify({ ...counter.result(), build, manifest }));
    });
  }

  // Runs the scenario steps on a fresh copy and cache. Each step's counts come from a separate measuring process.
  function sequence(corpus, work) {
    const project = nodePath.join(work, "project");
    const cacheDir = nodePath.join(work, "cache");
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
    fs.mkdirSync(cacheDir, { recursive: true });
    // Without Git metadata, discovery walks the copy and applies its ignore files.
    fs.cpSync(corpus.directory, project, { recursive: true, filter: (file) => nodePath.basename(file) !== ".git" });
    const git = spawnSync("git", ["-C", project, "rev-parse", "--is-inside-work-tree"], { windowsHide: true });
    if (git.status === 0) throw new Error(`The copy ${project} is inside a Git work tree.`);
    const at = (relative) => nodePath.join(project, relative);
    const names = fs
      .readdirSync(at(corpus.sourceDirectory), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(corpus.extension))
      .map((entry) => entry.name)
      .sort();
    if (names.length < 2)
      throw new Error(`${corpus.id}: ${corpus.sourceDirectory} needs two ${corpus.extension} files.`);
    if (!fs.existsSync(at(corpus.extendsConfig))) throw new Error(`${corpus.id}: ${corpus.extendsConfig} is missing.`);
    const files = {
      edited: `${corpus.sourceDirectory}/${names[0]}`,
      deleted: `${corpus.sourceDirectory}/${names.at(-1)}`,
      added: `${corpus.sourceDirectory}/codegraph-work-added${corpus.extension}`,
      configDirectory: `${corpus.configParent}/codegraph-work-config`,
    };
    const changes = {
      none: () => [],
      "edit-source": () => {
        fs.appendFileSync(at(files.edited), `\n${corpus.comment} codegraph work matrix edit\n`);
        return [files.edited];
      },
      "add-source": () => {
        fs.writeFileSync(at(files.added), `${corpus.comment} codegraph work matrix added file\n`);
        return [files.added];
      },
      "add-config-directory": () => {
        const directory = files.configDirectory;
        fs.mkdirSync(at(directory), { recursive: true });
        const extendsPath = posix(nodePath.relative(at(directory), at(corpus.extendsConfig)));
        const config = { extends: extendsPath, include: ["*.ts"] };
        fs.writeFileSync(at(`${directory}/tsconfig.json`), `${JSON.stringify(config, null, 2)}\n`);
        fs.writeFileSync(at(`${directory}/index.ts`), "export const codegraphWorkConfig = 1;\n");
        return [`${directory}/tsconfig.json`, `${directory}/index.ts`];
      },
      "delete-source": () => {
        fs.rmSync(at(files.deleted));
        return [files.deleted];
      },
      "edit-config": () => {
        fs.appendFileSync(at(corpus.extendsConfig), "\n");
        return [corpus.extendsConfig];
      },
    };
    const steps = [];
    for (const scenario of options.scenarios) {
      const change = changes[scenario.change];
      if (!change) throw new Error(`Unknown work change ${scenario.change}.`);
      const changed = change();
      const output = nodePath.join(work, `${scenario.id}.json`);
      const measured = { mode: "measure", dist: options.dist, root: project, cacheDir, output };
      const run = spawnSync(process.execPath, [runnerFile, JSON.stringify(measured)], {
        stdio: ["ignore", "inherit", "inherit"],
        windowsHide: true,
        timeout: 30 * 60 * 1000,
      });
      if (run.status !== 0)
        throw new Error(`${corpus.id} ${scenario.id}: the measuring process ended with ${run.status ?? run.signal}.`);
      steps.push({ id: scenario.id, changed, counts: JSON.parse(fs.readFileSync(output, "utf8")) });
    }
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
    return { files, steps };
  }
  // Some counts vary between runs of the same build, for example where concurrent probes share a cache; repeated
  // sequences show which counts are stable.
  async function unit() {
    const runs = [];
    for (let repeat = 1; repeat <= options.repeats; repeat++)
      runs.push(sequence(options.corpus, nodePath.join(options.work, `run-${repeat}`)));
    const steps = options.scenarios.map((scenario, index) => ({
      id: scenario.id,
      changed: runs[0].steps[index].changed,
      runs: runs.map((run) => run.steps[index].counts),
    }));
    const result = { corpus: options.corpus.id, ...runs[0].files, repeats: options.repeats, steps };
    fs.writeFileSync(nodePath.join(options.out, `${options.corpus.id}.json`), `${JSON.stringify(result)}\n`);
  }

  // Canonical project-relative records of one loaded project: import bindings, graph nodes, and graph edges.
  function answerRecords(root, snapshot) {
    const relative = (file) => (typeof file === "string" ? posix(nodePath.relative(root, file)) : JSON.stringify(file));
    const nodes = snapshot.symbolGraph?.nodes ?? new Map();
    const nodeName = (id) => {
      const node = nodes.get(id);
      return node ? `${relative(node.file)}#${node.name}:${node.kind}` : String(id);
    };
    const records = [];
    for (const entry of snapshot.index.byFile.values())
      for (const binding of entry.imports ?? [])
        records.push(`import ${relative(entry.file)} ${binding.kind} ${binding.from} -> ${relative(binding.resolved)}`);
    for (const id of nodes.keys()) records.push(`node ${nodeName(id)}`);
    for (const edge of snapshot.symbolGraph?.edges ?? []) {
      const start = edge.site?.range?.start;
      const site = start ? ` @${relative(edge.site.file)}:${start.line}:${start.column}` : "";
      records.push(`edge ${nodeName(edge.from)} -> ${nodeName(edge.to)} ${edge.label}${site}`);
    }
    return records.sort();
  }
  // Records only one side has, with repeats counted: "+" when actual has more, "-" when it has fewer.
  function recordDifference(label, actual, expected) {
    const balance = new Map();
    for (const entry of actual) balance.set(entry, (balance.get(entry) ?? 0) + 1);
    for (const entry of expected) balance.set(entry, (balance.get(entry) ?? 0) - 1);
    const lines = [];
    for (const [entry, difference] of [...balance].sort(([left], [right]) =>
      left < right ? -1 : Number(left > right),
    ))
      for (let index = 0; index < Math.abs(difference); index++)
        lines.push(`${label} ${difference > 0 ? "+" : "-"} ${entry}`);
    return lines;
  }

  async function persisted() {
    const api = await loadDist("index.js");
    requireNative(api, "python");
    const { createAgentSession } = await loadDist("agent.js");
    let legacy = null;
    async function persistedCase(variant, mutation) {
      const directory = nodePath.join(options.work, `${variant}-${mutation}`);
      const root = nodePath.join(directory, "project");
      const cacheDir = nodePath.join(directory, "cache");
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
      const write = (relative, text) => {
        fs.mkdirSync(nodePath.dirname(nodePath.join(root, relative)), { recursive: true });
        fs.writeFileSync(nodePath.join(root, relative), text);
      };
      // pkg/hidden.py is ignored, so the project lists it only through user.py's import.
      write(".gitignore", "pkg/hidden.py\n");
      write("pkg/__init__.py", "");
      write("decoy.py", "def run():\n    return 2\n");
      write(
        "user.py",
        "from pkg import hidden\nimport decoy\n\n\ndef dispatch():\n    return hidden.run() + decoy.run()\n",
      );
      const hidden = "def run():\n    return 1\n";
      async function open(cache) {
        const session = createAgentSession({
          root,
          buildOptions: buildOptions(cacheDir, cache),
          freshness: { policy: "manual" },
        });
        try {
          return await session.loadProject();
        } finally {
          session.invalidate();
        }
      }
      if (variant === "unlisted") {
        write("pkg/hidden.py", hidden);
        await open("disk");
      } else {
        // A project snapshot written before unlisted Python bindings were signed, beside a detailed graph from before
        // the module existed.
        const initial = await open("disk");
        const cacheRoot = initial.index.cacheRootDir;
        for (const name of fs.readdirSync(cacheRoot))
          if (name !== legacy.graph.DETAILED_SYMBOL_GRAPH_SNAPSHOT_FILENAME)
            fs.rmSync(nodePath.join(cacheRoot, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        write("pkg/hidden.py", hidden);
        await api.buildProjectIndexIncremental(root, buildOptions(cacheDir));
        const snapshotFile = nodePath.join(cacheRoot, "project-index-snapshot.json");
        const payload = JSON.parse(zlib.brotliDecompressSync(fs.readFileSync(snapshotFile)).toString("utf8"));
        const manifest = await legacy.manifest.loadManifest(root, buildOptions(cacheDir));
        payload.filesSignature = legacy.snapshot.projectSnapshotFilesSignature(
          new Map(Object.entries(manifest.files)),
          root,
        );
        delete payload.unlistedPythonBindings;
        fs.writeFileSync(snapshotFile, zlib.brotliCompressSync(JSON.stringify(payload)));
        const past = new Date("2000-01-01T00:00:00Z");
        fs.utimesSync(snapshotFile, past, past);
      }
      const target = nodePath.join(root, "pkg", "hidden.py");
      const mutations = {
        delete: () => fs.rmSync(target),
        rename: () => fs.renameSync(target, nodePath.join(root, "pkg", "hidden_moved.py")),
        edit: () => fs.writeFileSync(target, "def run():\n    return 3\n\n\ndef extra():\n    return 4\n"),
        restore: () => {
          fs.writeFileSync(target, "def run():\n    return 5\n");
          fs.writeFileSync(target, hidden);
        },
      };
      if (!mutations[mutation]) throw new Error(`Unknown persisted mutation ${mutation}.`);
      mutations[mutation]();
      const warm = answerRecords(root, await open("disk"));
      const cold = answerRecords(root, await open("off"));
      const next = answerRecords(root, await open("disk"));
      const mismatches = [...recordDifference("warm", warm, cold), ...recordDifference("next", next, cold)];
      return { variant, mutation, records: cold.length, mismatches };
    }
    const cases = [];
    for (const variant of options.variants) {
      if (variant === "legacy-unlisted" && !legacy)
        legacy = {
          manifest: await loadDist("indexer/build-cache/manifest.js"),
          snapshot: await loadDist("indexer/build-cache/project-snapshot.js"),
          graph: await loadDist("indexer/build-cache/detailed-graph-snapshot.js"),
        };
      for (const mutation of options.mutations) cases.push(await persistedCase(variant, mutation));
    }
    fs.writeFileSync(nodePath.join(options.out, "persisted.json"), `${JSON.stringify({ cases })}\n`);
  }

  const modes = { measure, unit, persisted };
  if (!modes[options.mode]) throw new Error(`Unknown runner mode ${options.mode}.`);
  await modes[options.mode]();
}
const WORK_RUNNER_SOURCE = `(${workMatrixRunner.toString()})().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
`;
function snapshotCommand(snapshot, dist, directory) {
  const command = [nodePath.join(source, snapshot.script)];
  if (snapshot.kind === "pinned-answers") {
    command.push("--corpus-dir", pinnedCorpusDir);
    if (pinnedAnswers.families.length) command.push("--families", pinnedAnswers.families.join(","));
  }
  command.push("--dist", dist, "--dir", directory);
  return command;
}
// Everything that can change one snapshot's records. Keys follow the build, not its role, so one entry serves a
// build as base, head, or prior head. Paths are left out: records hold only project-relative paths.
function reviewSnapshotInputs(kind, side) {
  return snapshotKeyInputs(
    kind,
    trees.head && trees[side],
    builds[side],
    kind === "pinned-answers" ? inputIdentity.pinned : inputIdentity.fixtures,
    inputIdentity.scripts[kind],
    runtime,
    environment,
  );
}
async function cachedOutput(kind, key, expected) {
  if (!key) return null;
  const entry = await readEntry(kind, key, expected);
  return entry.status === "hit" ? entry.output : null;
}
// Serves an entry from the cache, or runs start(temporary, output, log) and stores what it wrote to output.
// Failed runs keep their log so the caller can report which evidence is unavailable.
async function prepareEntry(kind, side, keyInputs, expected) {
  const key = identityKey(keyInputs);
  const result = { key, status: "", output: "", log: "", reason: "" };
  if (key) {
    const priorDirectory = expected && priorSnapshots.get(key);
    if (priorDirectory) matchedPriorSnapshots.add(key);
    const found = await readEntry(kind, key, expected);
    if (found.status === "hit")
      return {
        result: { ...result, status: "hit", output: found.output, log: nodePath.join(found.directory, "run.log") },
      };
    if (found.status === "invalid") {
      result.reason = found.reason;
      discardEntry(found.directory);
    }
    if (priorDirectory) {
      const ledger = kind.endsWith("-ledger");
      let problem = await priorOutputProblem(priorDirectory, expected, ledger).catch((error) => error.message);
      if (!problem) {
        const temporary = fs.mkdtempSync(nodePath.join(cacheRoot, "tmp", `${kind}-prior-`));
        const output = nodePath.join(temporary, "out");
        try {
          fs.mkdirSync(output);
          for (const name of expected)
            await fs.promises.copyFile(nodePath.join(priorDirectory, name), nodePath.join(output, name));
          problem = await priorOutputProblem(output, expected, ledger);
          if (!problem && ledger)
            problem = ledgerCacheProblem(JSON.parse(fs.readFileSync(nodePath.join(output, "ledger.json"), "utf8")));
        } catch (error) {
          problem = error.message;
        }
        if (!problem) {
          const stored = await storeEntry(kind, key, keyInputs, temporary, expected);
          return { result: { ...result, ...stored, status: "prior", log: "" } };
        }
        fs.rmSync(temporary, { recursive: true, force: true });
      }
      log(`Prior snapshot rejected (${kind} ${side}, ${key}): ${problem}; recomputing.`);
    }
  }
  const temporary = fs.mkdtempSync(nodePath.join(cacheRoot, "tmp", `${kind}-${side}-`));
  return {
    result,
    kind,
    keyInputs,
    temporary,
    expected,
    output: nodePath.join(temporary, "out"),
    log: nodePath.join(temporary, "run.log"),
  };
}
async function finishEntry(entry, run) {
  const { kind, result, keyInputs, temporary, output, log, expected } = entry;
  if (run.code !== 0 || run.problem)
    return {
      ...result,
      status: "failed",
      log,
      reason: run.problem ?? `exit ${run.code ?? run.signal}: ${logTail(log)}`,
    };
  if (!result.key || run.uncacheable)
    return {
      ...result,
      status: "uncached",
      output,
      log,
      reason: run.uncacheable ?? "an input has no content identity",
    };
  return { ...result, ...(await storeEntry(kind, result.key, keyInputs, temporary, expected)) };
}
async function produceEntry(kind, side, keyInputs, start, expected) {
  const entry = await prepareEntry(kind, side, keyInputs, expected);
  if (!entry.temporary) return entry.result;
  return finishEntry(entry, await start(entry.temporary, entry.output, entry.log));
}
async function priorOutputProblem(directory, expected, ledger) {
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  // The standalone ledger puts its own query cache beside the two reports unless told otherwise.
  const files = ledger ? entries.filter((file) => expected.includes(file.name)) : entries;
  if (files.length !== expected.length || files.some((file) => !file.isFile() || !expected.includes(file.name)))
    return "the output file set does not match";
  for (const file of files) {
    if (!(await fs.promises.stat(nodePath.join(directory, file.name))).size)
      return `${file.name}: the snapshot file is empty.`;
  }
  return "";
}
// A work corpus's checkout and content identity, from the validated pinned corpora.
function workCorpus(id) {
  const project = pinnedRoots.find((root) => root.name === id)?.projects[0];
  const identity = project && inputIdentity.corpora.find((entry) => entry.label === project.label);
  if (!identity)
    throw new Error(
      `Review preparation stopped: work corpus ${id} is not among the pinned corpora in ${pinnedCorpusDir}`,
    );
  return { directory: project.directory, identity };
}
// Everything that can change one build's matrix counts. Counts never include timing, so the entry is reusable.
function workKeyInputs(workKind, side) {
  const inputs = {
    format: CACHE_FORMAT,
    kind: workKind.kind,
    build: builds[side],
    runner: digestText(WORK_RUNNER_SOURCE),
    runtime,
    environment,
  };
  if (workKind.mode === "persisted") return { ...inputs, variants: PERSISTED_VARIANTS, mutations: PERSISTED_MUTATIONS };
  return {
    ...inputs,
    corpus: workKind.corpus,
    content: workCorpus(workKind.corpus.id).identity,
    scenarios: WORK_SCENARIOS,
    repeats: WORK_REPEATS,
  };
}
async function produceWork(workKind, side) {
  return produceEntry(workKind.kind, side, workKeyInputs(workKind, side), async (temporary, output, log) => {
    const runner = nodePath.join(temporary, "work-runner.mjs");
    const work = nodePath.join(temporary, "work");
    fs.writeFileSync(runner, WORK_RUNNER_SOURCE);
    fs.mkdirSync(output, { recursive: true });
    const runOptions = { mode: workKind.mode, dist: distOf[side], out: output, work };
    if (workKind.mode === "persisted")
      Object.assign(runOptions, { variants: PERSISTED_VARIANTS, mutations: PERSISTED_MUTATIONS });
    else
      Object.assign(runOptions, {
        corpus: { ...workKind.corpus, directory: workCorpus(workKind.corpus.id).directory },
        scenarios: WORK_SCENARIOS,
        repeats: WORK_REPEATS,
      });
    try {
      return await runChild(nodeExecutable, [runner, JSON.stringify(runOptions)], {
        cwd: source,
        env: snapshotEnv,
        logFile: log,
      });
    } finally {
      // Corpus copies and their disk caches are scratch, not part of the entry.
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}
// Starts at most `slots` tasks at once, in submission order.
function createLimiter(slots) {
  const queue = [];
  let running = 0;
  function next() {
    if (running >= slots || !queue.length) return;
    running++;
    const { task, resolveTask, rejectTask } = queue.shift();
    task()
      .then(resolveTask, rejectTask)
      .finally(() => {
        running--;
        next();
      });
  }
  return (task) =>
    new Promise((resolveTask, rejectTask) => {
      queue.push({ task, resolveTask, rejectTask });
      next();
    });
}
// Runs every matrix kind of one mode for both builds through the shared limiter; equal builds share one run.
async function produceWorkKinds(mode) {
  const started = performance.now();
  const outputs = {};
  const runs = new Map();
  await Promise.all(
    WORK_KINDS.filter((workKind) => workKind.mode === mode).flatMap((workKind) =>
      SIDES.map(async (side) => {
        const shared = `${workKind.kind}:${workKeys[workKind.kind][side] ?? side}`;
        if (!runs.has(shared))
          runs.set(
            shared,
            workLimit(() => produceWork(workKind, side)),
          );
        outputs[workKind.kind] ??= {};
        outputs[workKind.kind][side] = await runs.get(shared);
      }),
    ),
  );
  return { outputs, wallMs: Math.round(performance.now() - started) };
}
async function executeSnapshotJob({ args, entry, names }, node, environment, queued = false) {
  const { key } = entry.result;
  // A review that started while this one waited for the lock may have published this key.
  if (queued && key) {
    const found = await readEntry(entry.kind, key, names);
    if (found.status === "hit") {
      fs.rmSync(entry.temporary, { recursive: true, force: true });
      return { ...entry.result, status: "hit", output: found.output, log: nodePath.join(found.directory, "run.log") };
    }
    if (found.status === "invalid") discardEntry(found.directory);
  }
  const run = await runChild(node, args, { env: environment, logFile: entry.log }).catch((error) => ({
    problem: error.message,
  }));
  if (run.code === 0)
    run.problem = await priorOutputProblem(entry.output, names, false).catch((error) => error.message);
  return finishEntry(entry, run);
}

// Only misses enter the locked batch. Publish them before release so queued reviews can reuse them.
async function snapshotBatchRunner() {
  const [plan, result] = process.argv.slice(2);
  const jobs = JSON.parse(fs.readFileSync(plan, "utf8"));
  const started = performance.now();
  const entries = await Promise.all(jobs.map((job) => executeSnapshotJob(job, process.execPath, process.env, true)));
  fs.writeFileSync(result, JSON.stringify({ entries, lockedMs: Math.round(performance.now() - started) }));
}
function writeRunner(file, runner) {
  fs.writeFileSync(file, `await (${runner.toString()})();\n`);
}
async function runSnapshotBatch(jobs) {
  if (!heavyLock)
    return { entries: await Promise.all(jobs.map((job) => executeSnapshotJob(job, nodeExecutable, snapshotEnv))) };
  const directory = fs.mkdtempSync(nodePath.join(cacheRoot, "tmp", "snapshot-batch-"));
  try {
    const runner = nodePath.join(directory, "snapshot-batch.mjs");
    const plan = nodePath.join(directory, "plan.json");
    const result = nodePath.join(directory, "result.json");
    const helpers = [runChild, logTail, priorOutputProblem, finishEntry, executeSnapshotJob];
    fs.writeFileSync(
      runner,
      [
        'const fs = process.getBuiltinModule("node:fs");',
        'const nodePath = process.getBuiltinModule("node:path");',
        'const { spawn } = process.getBuiltinModule("node:child_process");',
        `import { evidenceCache } from ${JSON.stringify(pathToFileURL(evidenceModule).href)};`,
        `const { readEntry, discardEntry, storeEntry } = evidenceCache(${JSON.stringify(cacheDir)});`,
        ...helpers.map(String),
        `await (${snapshotBatchRunner.toString()})();\n`,
      ].join("\n"),
    );
    fs.writeFileSync(plan, JSON.stringify(jobs));
    const run = await runQuiet([runner, plan, result]);
    if (run.code !== 0) throw new Error(`Snapshot batch exit ${run.code ?? run.signal}: ${run.stderr.trim()}`);
    return JSON.parse(fs.readFileSync(result, "utf8"));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
async function produceSnapshots() {
  const started = performance.now();
  const distinct = new Map();
  const inputs = SNAPSHOTS.flatMap((snapshot) =>
    SIDES.map((side) => {
      const { kind } = snapshot;
      const id = `${kind}:${snapshotKeys[kind][side] ?? side}`;
      if (!distinct.has(id)) {
        const names = snapshotFileSets[kind];
        const entry = prepareEntry(kind, side, reviewSnapshotInputs(kind, side), names);
        distinct.set(id, { snapshot, side, names, entry });
      }
      return { id, kind, side };
    }),
  );
  const results = new Map();
  const misses = [];
  await Promise.all(
    [...distinct].map(async ([id, { snapshot, side, names, entry }]) => {
      const prepared = await entry;
      if (prepared.temporary)
        misses.push({ id, names, entry: prepared, args: snapshotCommand(snapshot, distOf[side], prepared.output) });
      else results.set(id, prepared.result);
    }),
  );
  // Keep the default total at four corpus processes. If one side hits, the other can use all four.
  const pinnedMisses = misses.filter(({ entry }) => entry.kind === "pinned-answers");
  const defaultPinnedJobs = pinnedMisses.length > 1 ? 2 : 4;
  const pinnedJobs = supportsPinnedJobs ? (snapshotJobs ?? defaultPinnedJobs) : 0;
  if (pinnedJobs) for (const { args } of pinnedMisses) args.push("--jobs", String(pinnedJobs));
  let lockedMs = heavyLock ? 0 : null;
  if (misses.length) {
    const batch = await runSnapshotBatch(misses);
    lockedMs = batch.lockedMs ?? null;
    for (const [index, { id }] of misses.entries()) results.set(id, batch.entries[index]);
  }
  const outputs = {};
  for (const { id, kind, side } of inputs) {
    outputs[kind] ??= {};
    outputs[kind][side] = results.get(id);
  }
  return { outputs, pinnedJobs, lockedMs, wallMs: Math.round(performance.now() - started) };
}
// Run a full timing session as one child, so no other heavy job can enter between the paired rounds.
async function timingRunner() {
  const fs = process.getBuiltinModule("node:fs");
  const path = process.getBuiltinModule("node:path");
  const os = process.getBuiltinModule("node:os");
  const { execFileSync } = process.getBuiltinModule("node:child_process");
  const { pathToFileURL } = process.getBuiltinModule("node:url");
  const [planFile, evidence] = process.argv.slice(2);
  const { corpora, checkouts, rounds, operations, measure } = JSON.parse(fs.readFileSync(planFile, "utf8"));
  const load = new Function("specifier", "return import(specifier);");
  const { listProjectFiles } = await load(
    pathToFileURL(path.join(checkouts.base, "dist", "util", "project-files.js")).href,
  );
  const timings = [];
  for (const { id, directory: corpus, buildOptions, touchExtension } of corpora) {
    const directory = path.join(path.dirname(planFile), id);
    fs.mkdirSync(directory);
    timings.push(...(await timeProject(id, corpus, buildOptions, touchExtension, directory)));
  }
  fs.writeFileSync(evidence, JSON.stringify({ timings }));

  function measureResult(argv, cwd, operation) {
    const lastResult = (text) => JSON.parse(text.trimEnd().split("\n").at(-1));
    let text;
    try {
      text = execFileSync(process.execPath, argv, { cwd, encoding: "utf8", windowsHide: true, stdio: "pipe" });
    } catch (error) {
      // Node on Windows can abort in libuv teardown after printing the complete result.
      const teardown =
        /^Assertion failed: !\(handle->flags & UV_HANDLE_CLOSING\), file src\\win\\async\.c(?:, line \d+)?$/;
      if (!error.status || error.signal || !teardown.test(error.stderr?.trim())) throw error;
      let result;
      try {
        result = lastResult(error.stdout);
      } catch {
        throw error;
      }
      if (result?.op !== operation) throw error;
      if (operation === "prepare") {
        const { sites, touch } = result;
        if (Array.isArray(sites) && sites.length && typeof touch?.file === "string" && typeof touch.append === "string")
          return result;
      } else {
        const counters = {
          cold: ["files"],
          nochange: ["files"],
          graph: ["nodes", "edges"],
          refs: ["sites", "found", "references"],
        };
        const complete = counters[operation]?.every((key) => Number.isInteger(result[key]) && result[key] >= 0);
        if (complete && Number.isFinite(result.ms) && result.ms > 0) return result;
      }
      throw error;
    }
    return lastResult(text);
  }

  async function timeProject(corpusId, corpus, buildOptions, touchExtension, directory) {
    const project = path.join(directory, "project");
    const caches = path.join(directory, "cache");
    const evidenceFile = path.join(directory, "timings.json");
    const commands = [];
    const sides = ["base", "head"];
    try {
      const excluded = new Set([".git", ".codegraph", "node_modules"]);
      fs.cpSync(corpus, project, {
        recursive: true,
        filter: (file) =>
          file === corpus || (!excluded.has(path.basename(file)) && !fs.lstatSync(file).isSymbolicLink()),
      });
      const files = await listProjectFiles(project, undefined, buildOptions.discovery);
      const corpusFiles = files.length;
      const workload = path.join(directory, "workload.json");
      fs.writeFileSync(workload, JSON.stringify({ buildOptions, touchExtension }));
      // The base build picks the edited file and the reference positions once, and both builds use them.
      const prepare = [measure, checkouts.base, project, "prepare", path.join(caches, "prepare"), workload];
      const { sites, touch } = measureResult(prepare, project, "prepare");
      fs.writeFileSync(workload, JSON.stringify({ buildOptions, sites, touch }));
      const edited = path.resolve(project, touch.file);
      const relative = path.relative(project, edited);
      if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`))
        throw new Error("The timing edit must be inside the project copy.");
      const bytes = fs.statSync(edited).size;
      function sample(side, operation, name, warmup = false) {
        const cache = path.join(caches, name, side);
        const argv = ["--expose-gc", measure, checkouts[side], project, operation, cache, workload];
        const result = measureResult(argv, project, operation);
        if (!Number.isFinite(result.ms) || result.ms <= 0) throw new Error(`${side} ${name}: invalid elapsed time.`);
        commands.push({ operation: name, side, warmup, argv: [process.execPath, ...argv], result });
        return result.ms;
      }
      const timings = [];
      const median = (samples) => [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)];
      for (const [operation, command] of Object.entries(operations)) {
        const edit = operation === "one-file-update";
        if (command === "nochange") for (const side of sides) sample(side, command, operation, true);
        const times = { base: [], head: [] };
        for (let round = 0; round < rounds; round++) {
          if (edit) {
            // Toggle the same declaration in both builds' view of the project before each timed incremental update.
            if (round % 2) fs.truncateSync(edited, bytes);
            else fs.appendFileSync(edited, touch.append);
          }
          const order = round % 2 ? ["head", "base"] : sides;
          for (const side of order) times[side].push(sample(side, command, operation));
        }
        if (edit) fs.truncateSync(edited, bytes);
        const baseMs = median(times.base);
        const headMs = median(times.head);
        timings.push({
          operation,
          corpus,
          corpusId,
          corpusFiles,
          baseMs,
          headMs,
          slowerPercent: (headMs / baseMs - 1) * 100,
          baseRoundsMs: times.base,
          headRoundsMs: times.head,
          evidence: evidenceFile,
        });
      }
      const environment = {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpu: os.cpus()[0]?.model,
      };
      fs.writeFileSync(
        evidenceFile,
        JSON.stringify(
          { corpusId, corpus, corpusFiles, environment, project, edited: relative, timings, commands },
          null,
          2,
        ),
      );
      return timings;
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
      fs.rmSync(caches, { recursive: true, force: true });
    }
  }
}
function timingProblem(timings) {
  const operations = Object.keys(TIMING_OPERATIONS);
  const expected = new Map(timingCorpora.map(({ id, directory }) => [id, directory]));
  const seen = new Set();
  if (timings.length !== operations.length * expected.size)
    return "Expected every operation's timing for each selected corpus.";
  for (const timing of timings) {
    const key = `${timing.corpusId}:${timing.operation}`;
    if (seen.has(key) || expected.get(timing.corpusId) !== timing.corpus || timing.corpusFiles <= 0)
      return "Each timing must use a selected corpus with eligible files and measure a distinct operation.";
    seen.add(key);
    if (
      timing.baseMs <= 0 ||
      timing.headMs <= 0 ||
      timing.baseRoundsMs.length !== TIMING_ROUNDS ||
      timing.headRoundsMs.length !== TIMING_ROUNDS ||
      [...timing.baseRoundsMs, ...timing.headRoundsMs].some((ms) => ms <= 0)
    )
      return `Each operation needs ${TIMING_ROUNDS} positive paired rounds and positive medians.`;
    if (!fs.existsSync(timing.evidence)) return "The timing evidence file is missing.";
  }
  return "";
}
async function measureTimings() {
  const schema = { type: "array", items: TIMING };
  const saved = loadSaved("timings", schema);
  if (saved && !timingProblem(saved)) {
    reused.push("timings");
    return saved;
  }
  const directory = fs.mkdtempSync(nodePath.join(context.scratch, "timing-"));
  const runner = nodePath.join(directory, "timing-runner.mjs");
  const plan = nodePath.join(directory, "plan.json");
  const evidence = nodePath.join(directory, "timings.json");
  const output = nodePath.join(directory, "timings.log");
  writeRunner(runner, timingRunner);
  fs.writeFileSync(
    plan,
    JSON.stringify({
      corpora: timingCorpora,
      checkouts: { base: baseline, head: source },
      rounds: TIMING_ROUNDS,
      operations: TIMING_OPERATIONS,
      measure: nodePath.join(source, "scripts", "benchmarks", "measure-operation.mjs"),
    }),
  );
  const run = await runQuiet([runner, plan, evidence], output, "--exclusive");
  if (run.code !== 0)
    throw new Error(
      comparisonNotExecuted("performance timing", `exit ${run.code ?? run.signal}: ${logTail(output)}`, output),
    );
  const { timings } = JSON.parse(fs.readFileSync(evidence, "utf8"));
  const problem = schemaProblem(timings, schema) || timingProblem(timings);
  if (problem) throw new Error(comparisonNotExecuted("performance timing", problem, output));
  saveResult("timings", timings);
  return timings;
}
async function evictCache(keep) {
  const clock = nodePath.join(cacheRoot, "clock");
  fs.writeFileSync(clock, "");
  const now = fs.statSync(clock).mtimeMs;
  const temporaryRoot = nodePath.join(cacheRoot, "tmp");
  for (const name of fs.readdirSync(temporaryRoot)) {
    const directory = nodePath.join(temporaryRoot, name);
    const modifiedAt = fs.statSync(directory, { throwIfNoEntry: false })?.mtimeMs ?? now;
    if (now - modifiedAt > STALE_TEMPORARY_MS) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
  const entries = [];
  for (const name of fs.readdirSync(nodePath.join(cacheRoot, "entries"))) {
    const directory = nodePath.join(cacheRoot, "entries", name);
    const record = nodePath.join(directory, "entry.json");
    let bytes;
    try {
      bytes = Number(JSON.parse(fs.readFileSync(record, "utf8")).bytes) || 0;
    } catch {
      // Without a readable entry.json the directory is never served; remove it when it is not in use.
      if (!keep.has(name)) discardEntry(directory);
      continue;
    }
    const lastUsed = nodePath.join(directory, "last-used");
    const usedAt = fs.statSync(fs.existsSync(lastUsed) ? lastUsed : record, { throwIfNoEntry: false })?.mtimeMs ?? now;
    entries.push({ name, directory, bytes, usedAt });
  }
  let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  let evicted = 0;
  entries.sort((left, right) => left.usedAt - right.usedAt);
  for (const entry of entries) {
    if (total <= cacheMaxBytes) break;
    if (keep.has(entry.name) || now - entry.usedAt < RECENT_USE_MS) continue;
    if (!discardEntry(entry.directory)) continue;
    total -= entry.bytes;
    evicted++;
  }
  return { bytes: total, entries: entries.length - evicted, evicted };
}
function snapshotLines(file) {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, "utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.sort();
}
function snapshotNames(directory) {
  return fs.readdirSync(directory).filter((name) => name.endsWith(".txt"));
}
// Every record that only one build produced, per snapshot file, with repeats counted. Lines starting with # are file
// headers: the diff shows them, but they are not counted as records.
async function diffSnapshots(baseDirectory, headDirectory, diffFile, { sameProjects = false } = {}) {
  const baseNames = snapshotNames(baseDirectory);
  const headNames = snapshotNames(headDirectory);
  const names = [...new Set([...baseNames, ...headNames])].sort();
  if (sameProjects && (!names.length || baseNames.length !== names.length || headNames.length !== names.length))
    throw new Error("Base and head did not produce the same nonempty set of .txt snapshot files.");
  const changedFiles = [];
  const totals = { added: 0, removed: 0, headerLines: 0 };
  const fd = fs.openSync(diffFile, "w");
  try {
    for (const name of names) {
      const before = snapshotLines(nodePath.join(baseDirectory, name));
      const after = snapshotLines(nodePath.join(headDirectory, name));
      if (sameProjects && (!before.length || !after.length))
        throw new Error(`${name}: the ${!before.length ? "base" : "head"} snapshot file is empty.`);
      const lines = [];
      const counts = { added: 0, removed: 0 };
      let left = 0;
      let right = 0;
      while (left < before.length || right < after.length) {
        let sign = "";
        let line = "";
        if (right === after.length || (left < before.length && before[left] < after[right])) {
          sign = "-";
          line = before[left++];
        } else if (left === before.length || after[right] < before[left]) {
          sign = "+";
          line = after[right++];
        } else {
          left++;
          right++;
          continue;
        }
        lines.push(`${sign} ${line}`);
        if (line.startsWith("#")) totals.headerLines++;
        else if (sign === "+") counts.added++;
        else counts.removed++;
      }
      if (!lines.length) continue;
      const file = { name, added: counts.added, removed: counts.removed };
      if (!before.length) file.onlyIn = "head";
      if (!after.length) file.onlyIn = "base";
      changedFiles.push(file);
      totals.added += counts.added;
      totals.removed += counts.removed;
      fs.writeSync(fd, `### ${name}: +${counts.added} -${counts.removed}\n${lines.join("\n")}\n`);
      await new Promise((resolveTurn) => setImmediate(resolveTurn));
    }
  } finally {
    fs.closeSync(fd);
  }
  return { ...totals, changedFiles };
}
// Runs after Prepare has chosen the scratch directory: diffs both builds' snapshots and records what the cache served.
// In mode fixes it also diffs the prior head's cached snapshots against head, to show what the fix commits changed.
async function compareSnapshots(produced, outputRoot, priorEntries) {
  const started = performance.now();
  fs.mkdirSync(outputRoot, { recursive: true });
  const comparisons = [];
  const unavailable = [];
  const entries = {};
  for (const snapshot of SNAPSHOTS) {
    const sides = produced.outputs[snapshot.kind];
    entries[snapshot.kind] = {};
    for (const side of SIDES) {
      const { status, key, reason } = sides[side];
      entries[snapshot.kind][side] = { status, key, reason };
    }
    const failed = SIDES.filter((side) => sides[side].status === "failed");
    for (const side of failed)
      unavailable.push({ kind: snapshot.kind, side, reason: sides[side].reason, log: sides[side].log });
    if (failed.length) continue;
    const diff = nodePath.join(outputRoot, `${snapshot.kind}.diff`);
    let counts;
    try {
      counts = await diffSnapshots(sides.base.output, sides.head.output, diff, { sameProjects: true });
    } catch (error) {
      unavailable.push({ kind: snapshot.kind, reason: error.message });
      continue;
    }
    comparisons.push({
      kind: snapshot.kind,
      records: snapshot.records,
      base: sides.base.output,
      head: sides.head.output,
      diff,
      added: counts.added,
      removed: counts.removed,
      headerLines: counts.headerLines,
      changedFiles: counts.changedFiles.length,
    });
    fs.writeFileSync(
      nodePath.join(outputRoot, `${snapshot.kind}.files.json`),
      `${JSON.stringify(counts.changedFiles, null, 2)}\n`,
    );
  }
  let priorHead = null;
  if (fixes) {
    priorHead = { commit: prior.head, comparisons: [], unavailable: [] };
    fs.mkdirSync(nodePath.join(outputRoot, "prior-head"), { recursive: true });
    for (const snapshot of SNAPSHOTS) {
      const entry = priorEntries[snapshot.kind];
      const headOutput = produced.outputs[snapshot.kind].head;
      if (entry?.status !== "hit" || headOutput.status === "failed") {
        const reason = entry
          ? `prior-head entry ${entry.status} ${entry.reason ?? ""}`.trim()
          : "prior result records no entry";
        priorHead.unavailable.push({
          kind: snapshot.kind,
          reason: headOutput.status === "failed" ? "head failed" : reason,
        });
        continue;
      }
      if (
        snapshot.kind === "pinned-answers" &&
        JSON.stringify(snapshotNames(entry.output).sort()) !== JSON.stringify(pinnedFiles)
      ) {
        priorHead.unavailable.push({
          kind: snapshot.kind,
          reason: "prior head used a different pinned corpus selection",
        });
        continue;
      }
      const diff = nodePath.join(outputRoot, "prior-head", `${snapshot.kind}.diff`);
      const counts = await diffSnapshots(entry.output, headOutput.output, diff);
      const current = reviewSnapshotInputs(snapshot.kind, "head");
      priorHead.comparisons.push({
        kind: snapshot.kind,
        records: snapshot.records,
        priorHead: entry.output,
        head: headOutput.output,
        diff,
        added: counts.added,
        removed: counts.removed,
        changedFiles: counts.changedFiles.length,
        // False when fixtures, corpora, or scripts changed since the prior head, so input changes mix into the diff.
        sameInputs:
          JSON.stringify([entry.entry.inputs.inputs, entry.entry.inputs.scripts]) ===
          JSON.stringify([current.inputs, current.scripts]),
      });
    }
  }
  const result = {
    commits,
    builds: { base: digestText(JSON.stringify(builds.base)), head: digestText(JSON.stringify(builds.head)) },
    fixtureRevision: "head",
    pinned: pinnedAnswers,
    pinnedJobs: produced.pinnedJobs,
    wallMs: {
      snapshots: produced.wallMs,
      snapshotLock: produced.lockedMs,
      diffs: Math.round(performance.now() - started),
    },
    cache: { directory: cacheDir, maxBytes: cacheMaxBytes, entries },
    comparisons,
    unavailable,
    priorHead,
    summary: nodePath.join(outputRoot, "summary.json"),
  };
  return result;
}
async function reviewLedgerInputs(kind) {
  return ledgerKeyInputs(kind, snapshotKeys[kind], inputIdentity.scripts.ledger, await evidenceInputs.python());
}
let ledgerHelp;
function ledgerSupportsLockTurns() {
  return (ledgerHelp ??= runChild(nodeExecutable, [ledgerScript, "--help"], { cwd: source, env: snapshotEnv }).then(
    ({ code, stdout }) => code === 0 && /^\s*--heavy-lock\s/m.test(stdout),
  ));
}
// The ledger reads the exact pair of snapshots. Cache the reports as well as the CLI's individual queries.
async function replayAnswerDiffs(comparisons) {
  const ledgers = [];
  for (const comparison of comparisons) {
    const { kind, records, base, head, added, removed } = comparison;
    if (records !== "answers") continue;
    if (!added && !removed) {
      ledgers.push({ kind, status: "unchanged" });
      continue;
    }
    const keyInputs = await reviewLedgerInputs(kind);
    // One ledger runs at a time and each query process holds one small index.
    const ledgerJobs = snapshotJobs ?? 6;
    log(`Answer ledger key (${kind}): ${identityKey(keyInputs) ?? "unavailable"}`);
    let replayCoverage;
    const entry = await produceEntry(
      keyInputs.kind,
      "pair",
      keyInputs,
      async (_temporary, out, log) => {
        const command = [
          ledgerScript,
          "--base-dist",
          distOf.base,
          "--head-dist",
          distOf.head,
          "--base-answers",
          base,
          "--head-answers",
          head,
          "--out",
          out,
          "--cache-dir",
          nodePath.join(cacheDir, "answer-ledger"),
          "--jobs",
          String(ledgerJobs),
        ];
        if (kind === "pinned-answers") command.push("--corpus-dir", pinnedCorpusDir);
        try {
          // An older source checkout may not yet support taking its own lock turns.
          const turnFlag = heavyLock && (await ledgerSupportsLockTurns());
          if (turnFlag) command.push("--heavy-lock", heavyLock);
          const run = turnFlag
            ? await runChild(nodeExecutable, command, { cwd: source, env: snapshotEnv, logFile: log })
            : await runQuiet(command, log);
          if (run.code !== 0) return run;
          if (LEDGER_FILES.some((name) => !fs.existsSync(nodePath.join(out, name))))
            return { ...run, problem: "The answer ledger did not write both reports." };
          const ledger = JSON.parse(fs.readFileSync(nodePath.join(out, "ledger.json"), "utf8"));
          replayCoverage = ledger.summary.replayCoverage ?? [];
          return { ...run, uncacheable: ledgerCacheProblem(ledger) || undefined };
        } catch (error) {
          return { problem: error.message };
        }
      },
      LEDGER_FILES,
    );
    if (entry.status === "failed") {
      ledgers.push({ kind, status: "failed", log: entry.log, reason: entry.reason });
      break;
    }
    const ledger = nodePath.join(entry.output, LEDGER_FILES[0]);
    replayCoverage ??= JSON.parse(fs.readFileSync(ledger, "utf8")).summary.replayCoverage ?? [];
    ledgers.push({
      kind,
      status: "complete",
      cache: entry.status,
      key: entry.key,
      ledger,
      summary: nodePath.join(entry.output, LEDGER_FILES[1]),
      log: entry.log,
      ...(replayCoverage.length ? { replayCoverage } : {}),
    });
  }
  return ledgers;
}
function entryStatuses(sides) {
  return Object.fromEntries(
    SIDES.map((side) => [side, { status: sides[side].status, key: sides[side].key, reason: sides[side].reason }]),
  );
}
// Records in left beyond their count in right.
function recordsMinus(left, right) {
  const remaining = new Map();
  for (const entry of right) remaining.set(entry, (remaining.get(entry) ?? 0) + 1);
  const extra = [];
  for (const entry of left) {
    const available = remaining.get(entry) ?? 0;
    if (available) remaining.set(entry, available - 1);
    else extra.push(entry);
  }
  return extra;
}
// The lowest and highest count over one side's repeated runs.
function countRange(runs, read) {
  const counts = runs.map((run) => read(run) ?? 0);
  return [Math.min(...counts), Math.max(...counts)];
}
function formatRange([low, high]) {
  return low === high ? String(low) : `${low}-${high}`;
}
// Paths or call sites that every head run counts more often than every base run, largest growth first.
function grownKeys(steps, table, category, op) {
  const counts = (run) => run[table]?.[category]?.[op] ?? {};
  const keys = new Set(steps.flatMap((step) => step.runs.flatMap((run) => Object.keys(counts(run)))));
  return [...keys]
    .map((key) => {
      const [base, head] = steps.map((step) => countRange(step.runs, (run) => counts(run)[key]));
      return { key, base, head };
    })
    .filter((entry) => entry.head[0] > entry.base[1])
    .sort(
      (left, right) =>
        right.head[0] - right.base[1] - (left.head[0] - left.base[1]) ||
        (left.key < right.key ? -1 : Number(left.key > right.key)),
    )
    .slice(0, 12);
}
function workDetail(group) {
  const describe = (entries) =>
    entries.map((entry) => `${entry.key} ${formatRange(entry.base)}->${formatRange(entry.head)}`).join(", ");
  const lines = [
    `Deterministic work counts on identical inputs over ${WORK_REPEATS} runs per build, base->head, ${group.category} ${group.op}:`,
  ];
  for (const change of group.changes) {
    const paths = describe(change.paths);
    const sites = describe(change.sites);
    lines.push(
      `- ${change.corpus} ${change.scenario}: ${formatRange(change.base)}->${formatRange(change.head)}${paths ? `; paths: ${paths}` : ""}${sites ? `; call sites: ${sites}` : ""}`,
    );
  }
  return lines.join("\n");
}
// One table cell, base/head: a stable change shows its size, and a count that varies between runs shows its range.
function workCell(row, op) {
  const base = row.base[op] ?? [0, 0];
  const head = row.head[op] ?? [0, 0];
  if (!base[1] && !head[1]) return "";
  const cell = `${formatRange(base)}/${formatRange(head)}`;
  if (head[0] > base[1]) return `${cell} (+${head[0] - base[1]})`;
  if (head[1] < base[0]) return `${cell} (-${base[0] - head[1]})`;
  const unstable = base[0] !== base[1] || head[0] !== head[1];
  return unstable ? `${cell} (unstable)` : cell;
}
function workTableLines(work) {
  const fileRows = work.rows.filter((row) => row.category !== "build");
  const buildRows = work.rows.filter((row) => row.category === "build");
  const divider = (count) => `| ${Array.from({ length: count }, () => "---").join(" | ")} |`;
  return [
    "",
    `## Work counts per scenario and category, base/head over ${WORK_REPEATS} runs per build`,
    `| corpus | scenario | category | ${WORK_OPERATIONS.join(" | ")} |`,
    divider(3 + WORK_OPERATIONS.length),
    ...fileRows.map(
      (row) =>
        `| ${row.corpus} | ${row.scenario} | ${row.category} | ${WORK_OPERATIONS.map((op) => workCell(row, op)).join(" | ")} |`,
    ),
    "",
    `| corpus | scenario | ${WORK_BUILD_COUNTERS.join(" | ")} |`,
    divider(2 + WORK_BUILD_COUNTERS.length),
    ...buildRows.map(
      (row) =>
        `| ${row.corpus} | ${row.scenario} | ${WORK_BUILD_COUNTERS.map((op) => workCell(row, op)).join(" | ")} |`,
    ),
    "",
  ];
}
// Base and head count ranges per corpus, scenario, category, and operation. Each category and operation where every
// head run counts more than every base run, in any scenario, becomes one work candidate with per-path and call-site
// detail. Head below base is reported; so is a count that varies between runs of one build.
function compareWork(produced, outputRoot) {
  const directory = nodePath.join(outputRoot, "work");
  fs.mkdirSync(directory, { recursive: true });
  const rows = [];
  const lower = [];
  const unstable = [];
  const unavailable = [];
  const entries = {};
  const outputs = {};
  const groups = new Map();
  for (const workKind of WORK_KINDS.filter((entry) => entry.mode === "unit")) {
    const sides = produced.outputs[workKind.kind];
    entries[workKind.kind] = entryStatuses(sides);
    const failed = SIDES.filter((side) => sides[side].status === "failed");
    for (const side of failed)
      unavailable.push({ kind: workKind.kind, side, reason: sides[side].reason, log: sides[side].log });
    if (failed.length) continue;
    outputs[workKind.kind] = Object.fromEntries(SIDES.map((side) => [side, sides[side].output]));
    const results = SIDES.map((side) =>
      JSON.parse(fs.readFileSync(nodePath.join(sides[side].output, `${workKind.corpus.id}.json`), "utf8")),
    );
    for (const scenario of WORK_SCENARIOS) {
      const steps = results.map((result) => result.steps.find((step) => step.id === scenario.id));
      const allRuns = steps.flatMap((step) => step.runs);
      const categories = [...new Set(allRuns.flatMap((run) => Object.keys(run.totals)))].sort(
        (left, right) => WORK_CATEGORIES.indexOf(left) - WORK_CATEGORIES.indexOf(right),
      );
      for (const category of [...categories, "build"]) {
        const countsOf = (run) => (category === "build" ? run.build : (run.totals[category] ?? {}));
        const row = { corpus: workKind.corpus.id, scenario: scenario.id, category, base: {}, head: {} };
        for (const op of new Set(allRuns.flatMap((run) => Object.keys(countsOf(run))))) {
          const [baseRuns, headRuns] = steps.map((step) =>
            step.runs.map((run) => countsOf(run)[op] ?? 0).sort((left, right) => left - right),
          );
          const base = [baseRuns[0], baseRuns.at(-1)];
          const head = [headRuns[0], headRuns.at(-1)];
          row.base[op] = base;
          row.head[op] = head;
          const change = { corpus: row.corpus, scenario: scenario.id, category, op, base, head };
          if (head[1] < base[0]) lower.push(change);
          if (base[0] !== base[1] || head[0] !== head[1]) {
            const median = (runs) => runs[Math.floor(runs.length / 2)];
            unstable.push({ ...change, baseRuns, headRuns, higherOnHead: median(headRuns) > median(baseRuns) });
          }
          const isGrowth = head[0] > base[1] && (category !== "build" || WORK_GROWTH_BUILD_COUNTERS.includes(op));
          if (!isGrowth) continue;
          const name = `${category} ${op}`;
          if (!groups.has(name)) groups.set(name, { category, op, ordinary: false, changes: [] });
          const group = groups.get(name);
          group.ordinary ||= scenario.ordinary;
          group.changes.push({
            ...change,
            paths: grownKeys(steps, "paths", category, op),
            sites: grownKeys(steps, "sites", category, op),
          });
        }
        rows.push(row);
      }
    }
  }
  const categoryOrder = [...WORK_CATEGORIES, "build"];
  const operationOrder = [...WORK_OPERATIONS, ...WORK_BUILD_COUNTERS];
  const candidates = [...groups.values()]
    .sort(
      (left, right) =>
        categoryOrder.indexOf(left.category) - categoryOrder.indexOf(right.category) ||
        operationOrder.indexOf(left.op) - operationOrder.indexOf(right.op),
    )
    .map((group, index) => {
      const listed = group.changes
        .slice(0, 3)
        .map(
          (change) => `${change.corpus} ${change.scenario} ${formatRange(change.base)}->${formatRange(change.head)}`,
        );
      const more = group.changes.length > 3 ? ` and ${group.changes.length - 3} more` : "";
      return {
        id: `work-${index + 1}`,
        // Corpus, scenario, category and operation, counts, and call sites with their counts.
        fingerprint: matrixFingerprint(
          "work",
          `${group.category}-${group.op}`,
          group.changes.map(({ corpus, scenario, base, head, sites }) => ({ corpus, scenario, base, head, sites })),
        ),
        owner: "performance",
        severity: group.ordinary ? "P0" : "P1",
        title: `Head adds ${group.op} work on ${group.category} paths (${listed.join(", ")}${more})`,
        detail: workDetail(group),
        category: group.category,
        op: group.op,
        changes: group.changes,
      };
    });
  const result = {
    repeats: WORK_REPEATS,
    rows,
    candidates,
    lower,
    unstable,
    // Varying counts whose head median is above base's without every head run being above every base run.
    unstableHigher: unstable.filter((change) => change.higherOnHead && change.head[0] <= change.base[1]),
    unavailable,
    entries,
    outputs,
    table: nodePath.join(directory, "table.md"),
    summary: nodePath.join(directory, "summary.json"),
  };
  fs.writeFileSync(result.table, `${workTableLines(result).join("\n")}\n`);
  fs.writeFileSync(result.summary, `${JSON.stringify(result, null, 2)}\n`);
  return result;
}
// Per persisted-data case, the differences from a cold index that only head's reopened answers have. Each such case
// is a correctness candidate; differences both builds share are preexisting and only reported.
function comparePersisted(produced, outputRoot) {
  const workKind = WORK_KINDS.find((entry) => entry.mode === "persisted");
  const sides = produced.outputs[workKind.kind];
  const directory = nodePath.join(outputRoot, "work");
  fs.mkdirSync(directory, { recursive: true });
  const result = {
    cases: [],
    candidates: [],
    unavailable: [],
    entries: { [workKind.kind]: entryStatuses(sides) },
    outputs: {},
    file: nodePath.join(directory, "persisted.json"),
  };
  for (const side of SIDES)
    if (sides[side].status === "failed")
      result.unavailable.push({ kind: workKind.kind, side, reason: sides[side].reason, log: sides[side].log });
  if (!result.unavailable.length) {
    result.outputs = Object.fromEntries(SIDES.map((side) => [side, sides[side].output]));
    const [base, head] = SIDES.map(
      (side) => JSON.parse(fs.readFileSync(nodePath.join(sides[side].output, "persisted.json"), "utf8")).cases,
    );
    result.cases = head.map((headCase) => {
      const baseCase = base.find((entry) => entry.variant === headCase.variant && entry.mutation === headCase.mutation);
      const headOnly = recordsMinus(headCase.mismatches, baseCase.mismatches);
      return {
        variant: headCase.variant,
        mutation: headCase.mutation,
        records: headCase.records,
        headOnly,
        baseOnly: recordsMinus(baseCase.mismatches, headCase.mismatches),
        shared: headCase.mismatches.length - headOnly.length,
      };
    });
    result.candidates = result.cases
      .filter((entry) => entry.headOnly.length)
      .map((entry, index) => ({
        id: `persisted-${index + 1}`,
        fingerprint: matrixFingerprint("persisted", `${entry.variant}-${entry.mutation}`, entry.headOnly),
        owner: "cache",
        severity: "P0",
        title: `Reopened answers differ from a cold index on head after ${entry.mutation} (${entry.variant} Python fixture)`,
        detail: `Deterministic persisted-data case ${entry.variant}/${entry.mutation}. Differences from a cold index that only head has; warm is the first reopen, next the second, + only reopened, - only cold:\n${entry.headOnly.slice(0, 20).join("\n")}`,
        variant: entry.variant,
        mutation: entry.mutation,
      }));
  }
  fs.writeFileSync(result.file, `${JSON.stringify(result, null, 2)}\n`);
  return result;
}
function recordFloor(records) {
  const floor = { added: 0, removed: 0 };
  for (const comparison of deterministic.comparisons) {
    if (comparison.records !== records) continue;
    floor.added += comparison.added;
    floor.removed += comparison.removed;
  }
  return floor;
}
function classifiedChangesProblem(changes, floor, name) {
  const total = changes.added + changes.removed;
  if (changes.added < 0 || changes.removed < 0) return `Negative ${name} change count`;
  if (Object.values(changes.byClass).some((count) => count < 0)) return `Negative ${name} classification count`;
  if (Object.values(changes.byClass).reduce((sum, count) => sum + count, 0) !== total)
    return `Not every ${name} change was classified`;
  if (changes.added < floor.added || changes.removed < floor.removed)
    return `The regression lane classified fewer ${name} changes (+${changes.added}/-${changes.removed}) than the deterministic diffs record (+${floor.added}/-${floor.removed})`;
  return "";
}
// The ODW schema subset, for results read back from disk instead of returned by an agent.
function schemaProblem(value, schema, at = "result") {
  if (schema.enum && !schema.enum.some((option) => JSON.stringify(option) === JSON.stringify(value)))
    return `${at} is not one of ${JSON.stringify(schema.enum)}`;
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return `${at} is not an object`;
    const missing = (schema.required ?? []).find((name) => !Object.hasOwn(value, name));
    if (missing) return `${at}.${missing} is missing`;
    for (const [name, item] of Object.entries(value)) {
      const property = schema.properties?.[name];
      if (property) {
        const problem = schemaProblem(item, property, `${at}.${name}`);
        if (problem) return problem;
      } else if (schema.additionalProperties === false) return `${at}.${name} is not allowed`;
    }
    return "";
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) return `${at} is not an array`;
    if (value.length < (schema.minItems ?? 0)) return `${at} has fewer than ${schema.minItems} items`;
    for (const [index, item] of value.entries()) {
      const problem = schemaProblem(item, schema.items, `${at}[${index}]`);
      if (problem) return problem;
    }
    return "";
  }
  const matches = {
    string: typeof value === "string",
    integer: Number.isInteger(value),
    number: Number.isFinite(value),
    boolean: typeof value === "boolean",
  }[schema.type];
  return matches === false ? `${at} is not a ${schema.type}` : "";
}
function laneSchema(lane) {
  const findingProperties = { ...FINDING.properties, lane: { type: "string", enum: [lane] } };
  if (lane === "test-gaps") {
    delete findingProperties.severity;
    findingProperties.gapKind = { type: "string", enum: Object.keys(GAP_SEVERITY) };
  }
  const properties = {
    lane: { type: "string", enum: [lane] },
    status: { type: "string", enum: ["complete", "skipped", "incomplete"] },
    reason: TEXT,
    // A finding that names another lane fails schema validation, so the agent is asked to correct it instead of the
    // run failing after every lane has finished.
    findings: {
      type: "array",
      items: { ...FINDING, properties: findingProperties, required: Object.keys(findingProperties) },
    },
    evidence: TEXT,
    artifacts: TEXTS,
    // Every goal item, as probed by this lane or as another lane's, so the workflow can prove each one has a probe.
    goals: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", enum: goalList.map((item) => item.id) },
          probed: { type: "boolean" },
          owner: { type: "string", enum: LANES },
          evidence: TEXT,
          artifacts: TEXTS,
        },
        required: ["id", "probed", "owner", "evidence", "artifacts"],
      },
    },
  };
  if (lane === "regression") {
    properties.edgeChanges = CLASSIFIED_CHANGES;
    properties.answerChanges = CLASSIFIED_CHANGES;
  }
  if (fixes) {
    properties.priorBlockers = {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", enum: ownedPriorBlockers(lane) },
          fixed: { type: "boolean" },
          evidence: TEXT,
        },
        required: ["id", "fixed", "evidence"],
      },
    };
  }
  // The matrix candidates this lane owns; every one needs a ruling, so none can be ignored. A lane may explain a
  // candidate but cannot accept it: only the caller accepts a reproduced candidate.
  const owned = ownedCandidates(lane);
  if (owned.length) {
    properties.deterministicCandidates = {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", enum: owned.map((candidate) => candidate.id) },
          verdict: { type: "string", enum: ["regression", "explained"] },
          explanation: TEXT,
          location: TEXT,
          evidence: TEXT,
          suggestedFix: TEXT,
        },
        required: ["id", "verdict", "explanation", "location", "evidence", "suggestedFix"],
      },
    };
  }
  return {
    type: "object",
    additionalProperties: false,
    required: Object.keys(properties),
    properties: {
      ...properties,
      budgetExhausted: { type: "boolean", enum: [true] },
      progress: {
        type: "object",
        additionalProperties: false,
        properties: { covered: TEXTS, skipped: TEXTS },
        required: ["covered", "skipped"],
      },
    },
  };
}
// Each prior blocker is rerun by one lane: the first reporting lane in lane order.
function priorBlockerOwner(blocker) {
  const reported = Array.isArray(blocker.lanes) ? blocker.lanes : [blocker.lane];
  return LANES.find((lane) => reported.includes(lane)) ?? LANES[0];
}
// Matrix candidates by owner: persisted-data differences belong to the cache lane, added work to the performance lane.
function ownedCandidates(lane) {
  if (lane === "cache") return persistedComparison?.candidates ?? [];
  if (lane === "performance" && (!skipPerformance || workGoal)) return deterministic?.work?.candidates ?? [];
  return [];
}
function ownedPriorBlockers(lane) {
  return prior.blockers.filter((blocker) => blocker.owner === lane).map((blocker) => blocker.id);
}
function findingLocation(location) {
  const normalized = location.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  const match = /^(.+?):([1-9]\d*)(?::\d+)?(?:-([1-9]\d*)(?::\d+)?)?$/.exec(normalized);
  if (!match) return { file: normalized, start: null, end: null };
  const start = Number(match[2]);
  return { file: match[1], start, end: Number(match[3] ?? match[2]) };
}
function sameFindingEvidence(left, right) {
  const text = left.trim();
  if (text && text === right.trim()) return true;
  const marker = /^(repro|root cause):[ \t]*(\S[^\r\n]*)/gim;
  const keys = (evidence) =>
    [...evidence.matchAll(marker)].map((match) => `${match[1].toLowerCase()}:${match[2].trimEnd()}`);
  const leftKeys = keys(left);
  return leftKeys.length && keys(right).some((key) => leftKeys.includes(key));
}
function sameDefect(left, right) {
  if (left.finding.lane === right.finding.lane) return false;
  const a = left.location;
  const b = right.location;
  if (!a.file || a.file !== b.file) return false;
  if (a.start !== null && b.start !== null) return a.start <= b.end && b.start <= a.end;
  return sameFindingEvidence(left.finding.evidence, right.finding.evidence);
}
function mergeFindings(findings) {
  const groups = [];
  for (const finding of findings) {
    const entry = { finding, location: findingLocation(finding.location) };
    // Require agreement with every member so a wide or file-only report cannot bridge disjoint sites.
    const group = groups.find((members) => members.every((member) => sameDefect(member, entry)));
    if (group) group.push(entry);
    else groups.push([entry]);
  }
  return groups.map((group) => {
    const strongest = group.reduce((best, entry) => (entry.finding.severity < best.finding.severity ? entry : best));
    const { priorBlocker, ...detail } = strongest.finding;
    // A merged candidate stays tied to every prior blocker that one of its reports reran.
    const priorBlockers = [
      ...new Set(group.flatMap(({ finding }) => (finding.priorBlocker ? [finding.priorBlocker] : []))),
    ];
    if (group.length === 1) return { ...detail, lanes: [detail.lane], priorBlockers };
    const located =
      strongest.location.start === null ? group.find((entry) => entry.location.start !== null) : strongest;
    return {
      ...detail,
      location: located?.finding.location ?? detail.location,
      lanes: group.map(({ finding }) => finding.lane),
      evidence: group.map(({ finding }) => `[${finding.lane}] ${finding.evidence}`).join("\n"),
      priorBlockers,
    };
  });
}
function safety() {
  return `Read AGENTS.md first and review against it, particularly Semantic Accuracy Bar and Path, Cache, and Review Safety.
Work in place, read-only: no source edits, builds, dependency installs, git writes, or remote actions. Never change the baseline or extra projects.
Third-party project code (corpus trees, pinned checkouts and their dependencies) is never built, checked, tested or run on the host or in WSL: no cargo, go, dotnet, npm install, make, cmake, corpus scripts or built binaries. Index, read and parse only. A compile check runs only through npm run corpus:compile -- <go|rust> <tree> on a tree from a pinned commit.
Links: create a symlink or junction only when a goal needs a link fixture, only inside your lane's scratch directory, and only to a target inside that same lane directory. Never link to a checkout, node_modules, the baseline, a corpus, or any path outside your lane directory. Remove each link itself (unlink, or rmdir for a junction) before you delete its directory; never delete recursively through a link.
Use absolute paths in commands and probes. All scripts, logs, copies, generated indexes, disk caches, and temporary files go ONLY below the supplied scratch directory, in your own lane subdirectory. Never put scratch inside an indexed root. Mutable cache/performance experiments index a separate scratch project copy, with scripts and caches outside that copy. Set cache paths explicitly; do not populate checkout-local caches.
Read actual compiled API signatures and existing consumer tests before constructing probes. Load the source checkout's dist for head and baseline/dist for base. Native is required. No mocked results, guessed APIs, builds, or source-loader substitutes. The workflow supplies deterministic snapshot, answer ledger, and matrix evidence. Never write into these outputs.
Language reference-implementation cross-checks are supplemental here, not prerequisites: use a compiler/interpreter only if already available, never install one. If unavailable, record that limitation and use repository evidence and authoritative language documentation to assess semantics; retain uncertain material changes as unclear candidates. Its absence alone does not make a lane incomplete. The mandatory executable comparisons are the built Codegraph dist APIs with the native runtime.
Scope findings to git diff ${JSON.stringify(`${base}...${head}`)} and its affected consumers. Inspect the complete diff and relevant unchanged shared consumers. Do not fix anything. Existing wrong answers and rare conservative limits are follow-up material, not new mechanisms for this change.
Severity: P0 = wrong answer, regression, or data loss; P1 = material risk or missing coverage; P2 = minor. Every finding needs your lane, severity, a short title, a real repository-relative file:line or file:startLine-endLine location, concrete probe output in evidence, and a bounded suggestedFix. Use only the file if there is no precise source line, and put the exact shared command or failing operation on its own Repro: or Root cause: line in evidence. Verify your own candidates against counterexamples before returning them. Missing required Codegraph prerequisites or unexecuted required comparisons are not a valid empty result; report incomplete rather than a clean review.`;
}
function reviewPrompt(lane, focus) {
  const assignedGoals = goalList.map((item) => (parityTestGoals.has(item.id) ? { ...item, owner: "test-gaps" } : item));
  return `${safety()}
Lane: ${lane}. Use scratch/${lane}/ for your own artifacts.
Prepared context: ${JSON.stringify(context)}
Mode: ${mode}. Goals: ${JSON.stringify(goals)}
Lane ownership: each lane runs only its own probes and never repeats another lane's.
- regression: reads the workflow's deterministic diffs and answer ledgers, investigates regression and unclear rows, and probes affected forms the recorded evidence does not cover.
- cache: every correctness scenario for sessions, MCP serving, watchers, warm memory and reopened disk caches, incremental updates, and cache epochs.
- test-gaps: which affected guarantees no real consumer test pins.
- performance: every timing and work-count measurement, including added work on ordinary updates.
Goals is one text for all lanes: do only the parts this lane owns.
Goal items: ${JSON.stringify(assignedGoals)}. Report every item exactly once in goals: probed true, owner this lane, with evidence and artifact paths, when this lane exercised it; otherwise probed false with owner set to the lane that owns it, never this lane. Respect any owner assigned in a goal item. A skipped lane probes no item. An instruction or constraint item counts as probed when your evidence shows that you followed it. A goal item that no lane probes leaves the review not clean.
${focus}${fixesFocus(lane)}
Return only the requested schema. status skipped needs a specific applicability reason; status complete needs observed evidence and artifact paths. Put every full comparison and command output in scratch artifacts, not committed files. Include concise evidence in the result.`;
}
// What a lane needs from the deterministic step; cache keys and statuses stay in the summary file.
function snapshotContext() {
  const { fixtureRevision, comparisons, ledgers, summary, priorHead } = deterministic;
  return { fixtureRevision, comparisons, ledgers, summary, priorHead };
}
function workMatrixFocus() {
  const work = deterministic.work;
  if (!work) return `Work matrix was not run: ${skipWork}`;
  const lines = [
    `The workflow measured deterministic work counts for base and head on copies of ${WORK_CORPORA.map((corpus) => corpus.id).join(" and ")}, scenarios ${WORK_SCENARIOS.map((scenario) => scenario.id).join(", ")}: file-system calls by category, operation, path, and call site, plus parsed and cached counts. Table: ${work.table}; per-path and call-site records (read-only): ${JSON.stringify(work.outputs)}.`,
  ];
  if (work.candidates.length)
    lines.push(
      `Every category and operation where every head run counts more than every base run is a work candidate this lane owns: ${JSON.stringify(work.candidates.map(({ id, severity, title, detail }) => ({ id, severity, title, detail })))}. Return one deterministicCandidates entry for each. Set verdict regression, or explained when you can show why the change needs the added work: put that reason in explanation (empty for regression). An explanation does not accept the cost; every candidate that Verify reproduces needs the caller's acceptance or a fix. Evidence names the src/ call site, the base and head counts, and your repro; location is the repository-relative src file:line that adds the work; suggestedFix is the change that removes the added work. Timing never explains away added work. Do not repeat a candidate as a finding.`,
    );
  const unstableHigher = work.unstableHigher;
  if (unstableHigher.length)
    lines.push(
      `These counts vary between runs of one build, and head's median run is above base's: ${JSON.stringify(unstableHigher)}. They are not candidates; check each one whose calls come from code that the diff touches.`,
    );
  if (work.unavailable.length)
    lines.push(
      `These work-count runs failed: ${JSON.stringify(work.unavailable)}. Reproduce each failure on both builds; a head-only failure is a P0 candidate. Then complete those counts with your own probes, or report the lane incomplete.`,
    );
  return lines.join("\n");
}
function persistedFocus() {
  const persisted = persistedComparison;
  if (!persisted) return `Persisted-data matrix was not run: ${skipPersisted}`;
  const lines = [
    `The workflow ran deterministic persisted-data cases for base and head: a Python package whose imported module pkg/hidden.py is ignored, plain (unlisted) and with a legacy project snapshot of the review-1 shape (legacy-unlisted). Each of ${PERSISTED_MUTATIONS.join(", ")} of that module ran as a separate case, comparing the first and second reopen of the disk cache with a cold index. Results (read-only): ${persisted.file}.`,
  ];
  if (persisted.candidates.length)
    lines.push(
      `Every case where reopened answers differ from cold on head but not on base is a candidate this lane owns: ${JSON.stringify(persisted.candidates.map(({ id, severity, title, detail }) => ({ id, severity, title, detail })))}. Return one deterministicCandidates entry for each, after rerunning it: verdict regression, or explained when you can show why head should answer this way, with that reason in explanation (empty for regression). An explanation does not accept the difference; every candidate that Verify reproduces needs the caller's acceptance or a fix. Location is the repository-relative src file:line responsible. Do not repeat a candidate as a finding.`,
    );
  if (persisted.unavailable.length)
    lines.push(
      `The persisted-data cases failed: ${JSON.stringify(persisted.unavailable)}. Reproduce each failure on both builds; a head-only failure is a P0 candidate. Then complete the cases with your own probes, or report the lane incomplete.`,
    );
  return lines.join("\n");
}
const FIXES_GUIDANCE = {
  regression:
    "Report the full base-to-head record counts from the snapshot diffs and ledgers. Use the prior-head diffs to isolate what the fixes changed. Probe shared-module consumers only for affected forms that priorHead..HEAD touches and the recorded evidence does not cover.",
  "test-gaps":
    "Check the tests for behavior that priorHead..HEAD changes, including a regression test for each prior blocker's fix: a fix that no real consumer test pins is a missing guarantee.",
  cache:
    "Run the scenarios that priorHead..HEAD touches and the prior blockers this lane owns; status skipped is valid only when neither applies.",
  performance:
    "Use the supplied paired base/head measurements and work counts to recheck the prior blockers this lane owns. Do not run another timing session.",
};
// Fix-round instructions: rerun the owned prior blockers, and look for new regressions only in what the fix changed.
function fixesFocus(lane) {
  if (!fixes) return "";
  const owned = prior.blockers.filter((blocker) => blocker.owner === lane);
  const others = prior.blockers
    .filter((blocker) => blocker.owner !== lane)
    .map(({ id, owner, title, location }) => ({ id, owner, title, location }));
  const scope = prior.pending.has(lane)
    ? "The earlier review did not complete this lane. Review its full base-to-head scope, not just the fix commits."
    : `Look for new regressions only in the fix delta: ${JSON.stringify(prior.changedFiles)}.\n${FIXES_GUIDANCE[lane]}`;
  return `
Mode fixes. Prior reviewed head: ${prior.head}. Earlier result: ${prior.path ?? "unavailable"}. This lane owns these prior blockers: ${JSON.stringify(owned)}. Rerun each one's Repro or Root cause on head, and on base for reference, and report it in priorBlockers: fixed is true only when current head output shows the defect gone; give the exact commands and outputs. An unfixed prior blocker blocks the change again. Other lanes own: ${JSON.stringify(others)}.
${scope}
The deterministic base-to-head comparison keeps every fixture project and the applicable pinned corpora. Still report any material base-to-head regression you find, including one introduced before the fix.`;
}
function regressionFocus(directory) {
  return `Always run this lane, including when the diff is empty. Read the deterministic answer and graph-edge diffs and the npm run answers:ledger results: ${JSON.stringify(snapshotContext())}
The snapshots compare both builds on identical input bytes: fixture-answers covers tests/samples and tests/edge-corpus at the head fixture revision, pinned-answers covers ${pinnedAnswers.corpora.join(", ")} (${pinnedAnswers.reason}), and graph-edges covers file and detailed-symbol edges in the fixture projects. The .diff files contain added and removed records; the .files.json files give counts. The answer ledgers (ledger.json and summary.md) reran selected changed targets on both builds, including goto, reference sites and coverage, and rename previews. If replayCoverage is present, its message and counts describe the cap: omitted changes were counted from the snapshots, not replayed or checked for rename safety. Do not treat those counts as proof about individual answers. Read the solo/batch evidence and the Python AST oracle where present. An unchanged comparison has no targets to replay.
Investigate and classify every ledger row marked regression or unclear. Reuse the ledger's other classifications and equivalence evidence; do not rerun the ledger, snapshot jobs, or API enumeration for recorded answers. For unasked targets, use the stored change kinds to investigate groups; say where a group remains unverified rather than claiming that the sample proved every answer. Classify graph-edge changes directly from the graph diffs. Record your rulings and any new probe evidence in scratch, without copying the supplied ledger.
For affected behavior the snapshots cannot record, add only targeted probes, such as a base-only fixture form, a needed graph edge outside the fixture projects, or a shared resolution consumer with an unrecorded call form and same-named decoy. Compare both builds on identical bytes and state the input revision. Keep unsupported, unavailable, or failed API outcomes distinct from an empty answer; matching unsupported outcomes are baseline limits. Supplemental interpreters are optional. A required comparison without evidence makes the lane incomplete.
${extraCorpusFocus(directory)}
Report edgeChanges and answerChanges as added/removed snapshot records (not ledger target totals), plus added/removed changes from supplemental probes. Use the diff counts and ledger evidence to classify the records as fix | regression | conservative-loss | unclear; separate equivalent metadata changes from semantic regressions in your evidence. In each summary byClass must sum to added + removed. Every material regression or remaining unclear difference is a candidate. In refactor mode ANY output difference is a finding. Report the projects and forms actually checked and what was not covered.
Do not run session, MCP, watcher, warm/cold, or reopened-cache scenarios, or look for missing tests; those belong to other lanes.`;
}
// The checks a lane result must pass, except its goal accounting. A result that fails one of these cannot be used; a
// result that fails only its goal accounting is normalized after the correction round (normalizeGoalAccounting).
function laneResultProblem(lane, result) {
  if (!result) return `Review incomplete: ${lane}: agent failed`;
  if (result.lane !== lane) return "Review returned a mismatched lane";
  const incomplete = result.status === "incomplete";
  if (!incomplete && result.budgetExhausted) return "An exhausted budget requires an incomplete lane";
  const skipped = result.status === "skipped";
  if (skipped && !result.reason.trim()) return "Skipped lane needs a reason";
  if (skipped && result.findings.length) return "Skipped lane cannot contain findings";
  if (result.findings.some((finding) => finding.lane !== result.lane)) return "Finding returned by the wrong lane";
  if (lane === "regression") {
    if (skipped) return "Regression comparisons cannot be skipped";
    const empty = { added: 0, removed: 0 };
    const problem =
      classifiedChangesProblem(result.edgeChanges, incomplete ? empty : recordFloor("edges"), "edge") ||
      classifiedChangesProblem(result.answerChanges, incomplete ? empty : recordFloor("answers"), "answer");
    if (problem) return problem;
    if (!incomplete) {
      const outputsDiffer = deterministic.comparisons.some((comparison) => comparison.added + comparison.removed);
      if (mode === "refactor" && outputsDiffer && !result.findings.length)
        return "Refactor review: the deterministic outputs differ, but the regression lane reported no finding";
    }
  }
  if (lane === "performance" && skipped) {
    if (!skipPerformance || workGoal) return "Applicable performance comparisons cannot be skipped";
    if (result.reason !== skipPerformance) return "Performance skip reason does not match the work and diff";
  }
  if (lane === "cache" && skipped && !skipCache) return "Applicable cache comparisons cannot be skipped";
  if (fixes) {
    const owned = ownedPriorBlockers(lane);
    const reported = result.priorBlockers.map((entry) => entry.id);
    const skippedPerformance = skipped && lane === "performance";
    if (skipped && owned.length && !skippedPerformance)
      return `Lane ${lane} owns prior blockers ${owned.join(", ")} and cannot be skipped`;
    if (
      new Set(reported).size !== reported.length ||
      (!incomplete && !skippedPerformance && reported.length !== owned.length)
    )
      return `Lane ${lane} must report each prior blocker it owns exactly once: ${owned.join(", ")}`;
    if (result.priorBlockers.some((entry) => !entry.evidence.trim()))
      return `Lane ${lane} reran a prior blocker without evidence`;
  }
  const ownedIds = ownedCandidates(lane).map((candidate) => candidate.id);
  if (ownedIds.length) {
    if (skipped) return `Lane ${lane} owns deterministic candidates ${ownedIds.join(", ")} and cannot be skipped`;
    const ruled = result.deterministicCandidates.map((entry) => entry.id);
    if (new Set(ruled).size !== ruled.length || (!incomplete && ruled.length !== ownedIds.length))
      return `Lane ${lane} must rule on each deterministic candidate it owns exactly once: ${ownedIds.join(", ")}`;
    if (result.deterministicCandidates.some((entry) => !entry.evidence.trim() || !entry.location.trim()))
      return `Lane ${lane} ruled on a deterministic candidate without evidence or location`;
    if (result.deterministicCandidates.some((entry) => entry.verdict === "explained" && !entry.explanation.trim()))
      return `Lane ${lane} marked a deterministic candidate explained without an explanation`;
  }
  return "";
}
// What is wrong with one goal entry of a lane result, if anything.
function goalEntryProblem(lane, result, entry) {
  if (parityTestGoals.has(entry.id) && (entry.owner !== "test-gaps" || (entry.probed && lane !== "test-gaps")))
    return `${entry.id} is assigned to test-gaps to check and run the warm/cold test`;
  if (entry.probed && (entry.owner !== lane || !entry.evidence.trim() || !entry.artifacts.length))
    return `Lane ${lane} marked ${entry.id} probed without its own evidence and artifacts`;
  if (!entry.probed && entry.owner === lane && result.status !== "incomplete")
    return `Lane ${lane} owns ${entry.id} but did not probe it`;
  if (entry.probed && result.status === "skipped") return `Skipped lane ${lane} cannot probe ${entry.id}`;
  return "";
}
// Every goal item exactly once: probed with the lane's own evidence and artifacts, or left to another lane.
function goalAccountingProblem(lane, result) {
  if ((lane === "performance" || lane === "cache") && result.status === "skipped")
    return result.goals.length ? `Skipped ${lane} lane must not claim any goals` : "";
  const reportedGoals = result.goals.map((entry) => entry.id);
  if (
    new Set(reportedGoals).size !== reportedGoals.length ||
    (result.status !== "incomplete" && reportedGoals.length !== goalList.length)
  )
    return `Lane ${lane} must account for each goal item exactly once`;
  for (const entry of result.goals) {
    const problem = goalEntryProblem(lane, result, entry);
    if (problem) return problem;
  }
  return "";
}

function skippedLane(lane, reason) {
  return {
    lane,
    status: "skipped",
    reason,
    findings: [],
    evidence: "",
    artifacts: [],
    goals: [],
    ...(fixes ? { priorBlockers: [] } : {}),
  };
}
// Every check a lane result must pass before it is used or saved for a later run. Goal accounting comes last, so
// runLane can tell a result whose only problem is its goal accounting from one that has any other problem.
function laneProblem(lane, result) {
  return laneResultProblem(lane, result) || goalAccountingProblem(lane, result);
}
// A lane took long to produce its findings, measurements, and classified counts, and a goal accounting mistake that the
// correction round did not fix must not discard them. Normalizing keeps the result and counts each goal item that the
// lane did not account for correctly as not probed by this lane: a claim without the lane's own evidence and artifacts,
// a claim from a skipped lane, an item that the lane owns but did not probe, and an item reported zero or several
// times. The review then lists an item that no lane probed as unprobed, and it is not clean. normalizedGoals notes each
// normalized item for the report. A normalized result is never saved, so a resume reruns the lane.
function normalizeGoalAccounting(lane, result) {
  const normalizedGoals = [];
  const goals = goalList.flatMap((item) => {
    const entries = result.goals.filter((entry) => entry.id === item.id);
    // An incomplete lane may leave items out.
    if (!entries.length && result.status === "incomplete") return [];
    if (entries.length !== 1) {
      const reason = `Lane ${lane} must account for each goal item exactly once, but reported ${item.id} ${entries.length} times`;
      normalizedGoals.push({ id: item.id, reason, claim: "" });
      return { id: item.id, probed: false, owner: lane, evidence: "", artifacts: [] };
    }
    const [entry] = entries;
    const reason = goalEntryProblem(lane, result, entry);
    if (!reason) return entry;
    normalizedGoals.push({ id: item.id, reason, claim: entry.probed ? entry.evidence : "" });
    return { ...entry, probed: false, owner: lane };
  });
  return { ...result, goals, normalizedGoals };
}
// Normalizes only a goal accounting mistake. A result with another problem stays as it is, and the caller fails the
// review with it.
function normalizeAccountingOnly(lane, result) {
  if (laneResultProblem(lane, result) || !goalAccountingProblem(lane, result)) return result;
  return normalizeGoalAccounting(lane, result);
}
// The check after runLane: a normalized lane passed every check but its goal accounting, which normalizing replaced.
function finishedLaneProblem(lane, result) {
  return result?.normalizedGoals ? laneResultProblem(lane, result) : laneProblem(lane, result);
}
function excerpt(text, limit = 200) {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 3)}...` : flat;
}
// Goal items are the lines of goals and, inside a line, its numbered clauses: "(1)", "1.", or "1)" at the start of the
// line or after a colon, semicolon, or sentence end. Other sentences and clauses stay with their item, so a paragraph
// of checks gives one item for each number, not one for each sentence. Ids follow the order of the items.
function goalItems(text) {
  // A number counts after the start of the line or after punctuation that ends a clause. The punctuation is part of the
  // match, so the item starts at the number itself.
  const numbered = /(^|[.;:!?]\s+)(?:\(\d+\)|\d+[.)])(?=\s)/g;
  const items = [];
  for (const line of text.split("\n")) {
    let start = 0;
    for (const match of line.matchAll(numbered)) {
      const index = match.index + match[1].length;
      if (!line.slice(start, index).trim()) continue;
      items.push(line.slice(start, index));
      start = index;
    }
    items.push(line.slice(start));
  }
  return items
    .map((item) => item.trim())
    .filter((item) => /[A-Za-z0-9]/.test(item))
    .map((item, index) => ({ id: `goal-${index + 1}`, text: item }));
}
function savedResultFile(name) {
  return nodePath.join(input.scratch, name, "result.json");
}
// A saved result is reused only when its key equals this run's key and it still passes the current checks.
function loadSaved(name, schema) {
  if (!resumable) return null;
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(savedResultFile(name), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") resumeNotes.push(`${name}: unreadable saved result (${error.message})`);
    return null;
  }
  if (JSON.stringify(saved.key) !== JSON.stringify(resumeKey)) {
    resumeNotes.push(`${name}: saved result belongs to another key`);
    return null;
  }
  const problem = schemaProblem(saved.result, schema);
  if (problem) {
    resumeNotes.push(`${name}: saved result is invalid (${problem})`);
    return null;
  }
  return saved.result;
}
function saveResult(name, result) {
  if (!resumable) return;
  const file = savedResultFile(name);
  fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ key: resumeKey, result }, null, 2)}\n`);
  fs.renameSync(temporary, file);
}
function timedOutLane(lane, schema, checkpoint, reason) {
  let result;
  let problem;
  try {
    result = JSON.parse(fs.readFileSync(checkpoint, "utf8"));
    problem = schemaProblem(result, schema);
    if (!problem && (result.status !== "incomplete" || !result.budgetExhausted))
      problem = "checkpoint is not a partial lane result";
    if (!problem) problem = laneProblem(lane, result);
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    problem = error.code === "ENOENT" ? "no checkpoint was written" : "checkpoint is not valid JSON";
  }
  if (!problem)
    return { ...result, reason: `${reason} ${result.reason}`, artifacts: [...result.artifacts, checkpoint] };
  const emptyChanges = () => ({ added: 0, removed: 0, byClass: Object.fromEntries(CLASSES.map((name) => [name, 0])) });
  return {
    lane,
    status: "incomplete",
    reason: `${reason} No usable checkpoint: ${problem}.`,
    budgetExhausted: true,
    progress: { covered: [], skipped: ["Lane scope without checkpoint evidence"] },
    evidence: "",
    artifacts: [],
    findings: [],
    goals: [],
    ...(lane === "regression" ? { answerChanges: emptyChanges(), edgeChanges: emptyChanges() } : {}),
    ...(fixes ? { priorBlockers: [] } : {}),
    ...(ownedCandidates(lane).length ? { deterministicCandidates: [] } : {}),
  };
}
async function runLane(lane, focus) {
  const schema = laneSchema(lane);
  const saved = loadSaved(lane, schema);
  if (saved && !laneProblem(lane, saved)) {
    reused.push(lane);
    return saved;
  }
  const directory = nodePath.join(context.scratch, lane);
  fs.mkdirSync(directory, { recursive: true });
  const checkpoint = nodePath.join(fs.mkdtempSync(nodePath.join(directory, "budget-")), "checkpoint.json");
  const seconds = laneBudget[lane];
  const deadline = Date.now() + seconds * 1000;
  const prompt = `${reviewPrompt(lane, lane === "regression" ? regressionFocus(directory) : focus)}
Lane budget: ${seconds} seconds total, including any correction; stop before ${new Date(deadline).toISOString()} UTC. Check the clock between probes. Do not start a probe you cannot finish in time.
After each completed group of checks, atomically replace ${JSON.stringify(checkpoint)} (write a temp file next to it, then rename it). Use the lane result schema, status incomplete, budgetExhausted true, and progress: { covered: [...], skipped: [...] } with the concrete checks completed and those still pending. Keep the findings, measurements, evidence, artifacts, and any valid goal, blocker, or candidate entries you have; omit entries you did not check. At the deadline, save this checkpoint and return status incomplete, budgetExhausted true. For other incomplete outcomes do not set budgetExhausted.`;
  const budgetReason = `Lane budget exhausted (${seconds} seconds).`;
  async function attempt(text, label) {
    let result;
    try {
      result = await cost.measureAgent(text, agentOptions(schema, label));
    } catch (error) {
      // ODW applies its adapter deadline to the child. Other adapter/schema failures stay failures.
      if (error.name !== "AdapterExecutionError" || !/^adapter '[^']+' timed out(?::|$)/.test(error.message))
        throw error;
      return timedOutLane(lane, schema, checkpoint, `Adapter timed out (lane budget ${seconds} seconds).`);
    }
    // Do not race agent() with a timer: a running adapter could otherwise overlap the exclusive timing lane.
    const endedBudget = result?.status === "incomplete" && result.budgetExhausted;
    if (endedBudget || Date.now() >= deadline) return timedOutLane(lane, schema, checkpoint, budgetReason);
    return result;
  }
  let result = await attempt(prompt, lane);
  // An incomplete lane is an outcome, not a mistake to correct, and a lane without a result fails the review.
  if (!result || result.status === "incomplete") return normalizeAccountingOnly(lane, result);
  const problem = laneProblem(lane, result);
  // A broken workflow check gets one correction round, as a schema error does, before it fails the review. The
  // correction has its own label, so its cost and agent attempts are reported apart from the first answer.
  if (problem) {
    if (Date.now() >= deadline) return timedOutLane(lane, schema, checkpoint, budgetReason);
    result = await attempt(
      `${prompt}
Your previous result broke a workflow check: ${problem}
Previous result: ${JSON.stringify(result)}
Return the complete corrected result. Reuse the previous result's evidence and artifacts, and rerun only what the broken check needs. For a goal item, either probe it and give your own evidence and artifact paths, or set probed false with the lane that owns it as owner, never this lane. A skipped lane probes no goal item: set probed false for each such item. Report each prior blocker you own exactly once, with evidence. Rule on each deterministic candidate you own exactly once, with evidence, a location, and an explanation when the verdict is explained. Keep every finding and measurement that was correct.`,
      `${lane} correction`,
    );
  }
  // Only a complete result that passes every check is saved, so resume never reuses another one.
  if (result?.status !== "incomplete" && !laneProblem(lane, result)) {
    saveResult(lane, result);
    return result;
  }
  // A goal accounting mistake alone that survives the correction round does not fail the review.
  return normalizeAccountingOnly(lane, result);
}
async function corpusState(directory) {
  const head = await runChild("git", ["-C", directory, "rev-parse", "HEAD"]);
  if (head.code !== 0) return { directory, git: "none" };
  const status = await git(directory, ["status", "--porcelain=v1", "--untracked-files=all"]);
  return { directory, head: head.stdout.trim(), status: digestText(status) };
}
// The review a fixes round builds on: its confirmed blockers, the commit it reviewed, and the files changed since.
async function loadPriorReview() {
  const text = input.priorResult === undefined ? "" : fs.readFileSync(input.priorResult, "utf8").trim();
  const parsed = text ? JSON.parse(text) : null;
  const result = parsed?.result && typeof parsed.result === "object" ? parsed.result : parsed;
  if (text && !Array.isArray(result?.blockers))
    throw new Error(`priorResult ${input.priorResult} holds no review result with a blockers array`);
  const priorHead = await git(source, ["rev-parse", "--verify", "--end-of-options", `${input.priorHead}^{commit}`]);
  const recorded = result?.snapshots?.commits;
  if (recorded?.head && recorded.head !== priorHead)
    throw new Error(`priorResult reviewed ${recorded.head}, not priorHead ${priorHead}`);
  const sameBase = recorded?.base === commits.base;
  const pending = new Set(
    Array.isArray(result?.incompleteLanes) ? result.incompleteLanes.map(({ lane }) => lane) : LANES,
  );
  const pendingGoals = result?.unprobedGoals ?? [];
  const pendingMatrices = new Set((result?.needsAcceptance ?? []).map(({ lane }) => lane));
  for (const { owners } of pendingGoals) for (const owner of owners?.length ? owners : LANES) pending.add(owner);
  for (const { owner, fixed } of result?.priorBlockers ?? []) if (fixed === null) pending.add(owner);
  const blockers = (result?.blockers ?? []).map((blocker, index) => {
    for (const name of ["severity", "title", "location", "evidence", "suggestedFix"])
      if (typeof blocker?.[name] !== "string") throw new Error(`priorResult blocker ${index + 1} has no ${name}`);
    const { severity, title, location, evidence, suggestedFix } = blocker;
    return {
      id: `prior-${index + 1}`,
      owner: priorBlockerOwner(blocker),
      severity,
      title,
      location,
      evidence,
      suggestedFix,
    };
  });
  const entries = await gitFileChanges(`${priorHead}..${commits.head}`);
  // Upstream-only files in a rebase are not fix commits, but the full base-to-head comparison still runs.
  if (recorded?.base && !sameBase)
    for (const file of entries.keys()) if (!changedEntries.has(file)) entries.delete(file);
  return {
    path: text ? input.priorResult : null,
    digest: text ? digestText(text) : "",
    head: priorHead,
    blockers,
    sameBase,
    pending,
    pendingGoals,
    pendingMatrices,
    entries,
    changedFiles: [...entries.keys()],
    snapshots: result?.snapshots,
  };
}
// Prior-head snapshot entries recorded by the prior review, when the cache still holds them.
async function priorHeadEntries() {
  const entries = {};
  for (const snapshot of SNAPSHOTS) {
    const key = prior?.snapshots?.cache?.entries?.[snapshot.kind]?.head?.key;
    if (key) entries[snapshot.kind] = { key, ...(await readEntry(snapshot.kind, key)) };
  }
  return entries;
}

const input = typeof args === "string" ? JSON.parse(args) : args;
if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected an args object");
const base = requiredText(input.base, "base");
const head = requiredText(input.head ?? "HEAD", "head");
const baseline = nodePath.resolve(absolutePath(input.baseline, "baseline"));
const mode = input.mode ?? "change";
if (!["change", "refactor", "fixes"].includes(mode)) throw new Error("mode must be change, refactor, or fixes");
const fixes = mode === "fixes";
if (!fixes && (input.priorResult !== undefined || input.priorHead !== undefined))
  throw new Error("Only mode fixes accepts priorResult and priorHead");
if (fixes) {
  if (input.priorResult !== undefined) absolutePath(input.priorResult, "priorResult");
  requiredText(input.priorHead, "priorHead");
}
let goals = input.goals ?? "";
if (typeof goals !== "string") throw new Error("goals must be text");
const suppliedCorpora = input.corpora ?? [];
if (!Array.isArray(suppliedCorpora)) throw new Error("corpora must be an array");
const corpora = suppliedCorpora.map((path) => nodePath.resolve(absolutePath(path, "corpora entry")));
const scratchParent =
  input.scratch === undefined
    ? nodePath.join(os.tmpdir(), "codegraph-odw")
    : nodePath.resolve(absolutePath(input.scratch, "scratch"));
const extraCorpusSampleSize = input.extraCorpusSampleSize ?? 2000;
if (!Number.isSafeInteger(extraCorpusSampleSize) || extraCorpusSampleSize < 0)
  throw new Error("extraCorpusSampleSize must be a nonnegative integer");
const extraCorpusSeed = requiredText(input.extraCorpusSeed ?? "codegraph-pre-merge-v1", "extraCorpusSeed");
const laneBudget = laneBudgets(input.laneBudgetSeconds);
if (input.performance !== undefined && !["force", "skip"].includes(input.performance))
  throw new Error('performance must be "force" or "skip"');
if (input.cache !== undefined && input.cache !== "force") throw new Error('cache must be "force"');
const snapshotJobs = input.snapshotJobs ?? undefined;
if (snapshotJobs !== undefined && (!Number.isInteger(snapshotJobs) || snapshotJobs < 1))
  throw new Error("snapshotJobs must be a positive integer");
if (input.snapshotKeysOnly !== undefined && typeof input.snapshotKeysOnly !== "boolean")
  throw new Error("snapshotKeysOnly must be a boolean");
const cacheDir =
  input.cacheDir === undefined
    ? nodePath.join(os.tmpdir(), "codegraph-odw-cache")
    : absolutePath(input.cacheDir, "cacheDir");
const cacheMaxBytes = input.cacheMaxBytes ?? DEFAULT_CACHE_MAX_BYTES;
if (!Number.isSafeInteger(cacheMaxBytes) || cacheMaxBytes < 0)
  throw new Error("cacheMaxBytes must be a nonnegative integer");
const heavyLock = input.heavyLock === undefined ? "" : absolutePath(input.heavyLock, "heavyLock");
if (input.priorSnapshots !== undefined && !Array.isArray(input.priorSnapshots))
  throw new Error("priorSnapshots must be an array of { dir, key } entries");
const priorSnapshots = new Map(
  (input.priorSnapshots ?? []).map((entry) => [
    requiredText(entry?.key, "priorSnapshots key"),
    absolutePath(entry?.dir, "priorSnapshots dir"),
  ]),
);
const matchedPriorSnapshots = new Set();
// Matrix costs the caller accepted, by fingerprint; the key may also be spelled id. Reviewers never see them, and they
// are not resume-key inputs, so a rerun with the same scratch reuses the lanes and applies new acceptances.
if (input.acceptedCosts !== undefined && !Array.isArray(input.acceptedCosts))
  throw new Error("acceptedCosts must be an array");
const acceptedCosts = (input.acceptedCosts ?? []).map((entry, index) => ({
  fingerprint: requiredText(entry?.fingerprint ?? entry?.id, `acceptedCosts entry ${index + 1} fingerprint`).trim(),
  reason: requiredText(entry?.reason, `acceptedCosts entry ${index + 1} reason`).trim(),
}));
// The loader runs this file as the body of one sloppy-mode async function, so that function's source text is the code
// that runs, wherever the file lives. The sourceURL comment the loader appends names the path and is left out.
const workflowHash = digestText(workflowSource.replace(/\n\/\/# sourceURL=[^\n]*/, ""));

const cost = reviewCostRecorder();
cost.beginPhase("Prepare");
const provisionCorpora = "node scripts/benchmarks/create-pinned-corpora.mjs";
if (input.pinnedCorpusDir === undefined)
  throw new Error(`Prepare requires pinnedCorpusDir. Create the checkouts with ${provisionCorpora} <dir>.`);
const pinnedCorpusDir = absolutePath(input.pinnedCorpusDir, "pinnedCorpusDir");
// ODW runs the worker with --source as its cwd, including for inline child workflows.
const source = process.cwd();
// The ODW worker may be a single-file build whose execPath is not Node; snapshot scripts need Node itself.
const nodeExecutable = /^node(?:\.exe)?$/i.test(nodePath.basename(process.execPath)) ? process.execPath : "node";
// A NODE_OPTIONS preload, such as a tool hook, must not run inside snapshot processes; every other variable stays.
const snapshotEnv = { ...process.env };
delete snapshotEnv.NODE_OPTIONS;
const ledgerScript = nodePath.join(source, "scripts", "answer-ledger.mjs");
const heavyLockScript = nodePath.join(source, "scripts", "maintainer", "heavy-lock.mjs");
const { scripts } = JSON.parse(fs.readFileSync(nodePath.join(source, "package.json"), "utf8"));
const ledgerCommand = scripts?.["answers:ledger"];
if (typeof ledgerCommand !== "string" || !ledgerCommand.trim() || !fs.existsSync(ledgerScript))
  throw new Error(
    `Review incomplete: ${comparisonNotExecuted("answer ledger", "the source checkout needs npm run answers:ledger and scripts/answer-ledger.mjs.")}`,
  );
const graphHelp = await runChild(nodeExecutable, [nodePath.join(source, SNAPSHOTS[2].script), "--help"], {
  cwd: source,
  env: snapshotEnv,
}).catch((error) => ({ code: null, stderr: error.message }));
if (graphHelp.code !== 0 || !/^\s*--dist\s/m.test(graphHelp.stdout)) {
  const reason = "the source checkout needs graph-edge-snapshot.mjs --dist.";
  const detail = graphHelp.stderr.trim();
  throw new Error(
    `Review incomplete: ${comparisonNotExecuted("graph-edges", detail ? `${reason} ${detail}` : reason)}`,
  );
}
const requireFromSource = createRequire(`${source}/package.json`);
const { discoverAnswerRoots, discoverPinnedAnswerRoots, pinnedAnswerManifest } = requireFromSource(
  "./scripts/answer-snapshot-lib.mjs",
);
const pins = pinnedAnswerManifest();
let pinnedRoots;
try {
  pinnedRoots = discoverPinnedAnswerRoots(pinnedCorpusDir, "", pins);
} catch (error) {
  const command = `${provisionCorpora} ${JSON.stringify(pinnedCorpusDir.replaceAll("\\", "/"))}`;
  throw new Error(
    `Review preparation stopped: ${error.message}\nRun ${command} to fill missing checkouts. Move any dirty or wrong-commit checkout aside first, using git worktree move for linked checkouts.`,
  );
}
const pinnedCorpusRoots = pinnedRoots.flatMap((root) => root.projects.map((project) => project.directory));
const distOf = { base: nodePath.join(baseline, "dist"), head: nodePath.join(source, "dist") };
const commits = {
  base: await git(source, ["rev-parse", "--verify", `${base}^{commit}`]),
  head: await git(source, ["rev-parse", "--verify", `${head}^{commit}`]),
};
const checkoutHeads = {
  base: await git(baseline, ["rev-parse", "HEAD"]),
  head: await git(source, ["rev-parse", "HEAD"]),
};
for (const side of SIDES) {
  if (checkoutHeads[side] !== commits[side])
    throw new Error(
      `Review preparation stopped: the ${side} checkout is at ${checkoutHeads[side]}, not ${commits[side]}`,
    );
  if (!fs.existsSync(nodePath.join(distOf[side], "index.js")))
    throw new Error(`Review preparation stopped: ${distOf[side]} has no built index.js`);
  const checkout = side === "base" ? baseline : source;
  const modified = await git(checkout, [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--",
    "src",
    "packages",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
  ]);
  if (modified)
    throw new Error(`Review preparation stopped: the ${side} checkout has runtime-source edits:\n${modified}`);
}
const reviewRange = `${commits.base}...${commits.head}`;
const changedEntries = await gitFileChanges(reviewRange);
const changedFiles = [...changedEntries.keys()];
const prior = fixes ? await loadPriorReview() : null;
if (prior?.pendingGoals.length) {
  const additional = new Set(prior.pendingGoals.map(({ text }) => text));
  for (const item of goalItems(goals)) additional.delete(item.text);
  if (additional.size) goals = [goals, ...additional].filter(Boolean).join("\n");
}
const goalList = goalItems(goals);
function priorChecked(lane) {
  return (
    prior?.sameBase &&
    !prior.pending.has(lane) &&
    !prior.pendingMatrices.has(lane) &&
    !prior.blockers.some(({ owner }) => owner === lane)
  );
}
const narrowCache = priorChecked("cache") && priorChecked("performance");
const cacheChanges = narrowCache ? prior.entries : changedEntries;
const cacheRange = narrowCache ? `${prior.head}..${commits.head}` : reviewRange;
const cacheScope = await reviewCacheScope(
  cacheChanges,
  (file) => gitFilePatch(cacheRange, file),
  (file) => git(source, ["show", `${commits.head}:${file}`], { raw: true }),
);
let cacheReason = cacheScope.path ?? cacheScope.uncertainty ?? cacheScope.change;
if (input.cache === "force") cacheReason = 'Enabled by cache: "force"';
else if (prior?.blockers.some(({ owner }) => owner === "cache")) cacheReason = "the prior review has a cache blocker";
else if (prior?.pending.has("cache")) cacheReason = "the prior review did not complete the cache lane";
let skipCache = cacheReason
  ? ""
  : "No cache/discovery edit, persisted type file edit, or cache-related diff line applies.";
const parityTestGoals = new Set(
  skipCache ? goalList.filter(({ text }) => isWarmParityGoal(text)).map(({ id }) => id) : [],
);
const matrices = reviewMatrixScope(cacheScope, goals, input.performance);
const { workGoal, persistedGoal } = matrices;
const skipWork = prior?.pendingMatrices.has("performance") ? "" : matrices.skipWork;
const skipPersisted = prior?.pendingMatrices.has("cache") ? "" : matrices.skipPersisted;
const narrowedTiming = priorChecked("performance");
const timingFiles = narrowedTiming ? prior.changedFiles : changedFiles;
const timingInputsChanged =
  !skipWork ||
  timingFiles.some((file) => PERFORMANCE_INPUT.test(file)) ||
  prior?.blockers.some(({ owner }) => owner === "performance");
let skipPerformance = performanceSkipReason(timingInputsChanged, input.performance);
if (!timingInputsChanged && narrowedTiming && input.performance === undefined)
  skipPerformance = "The prior review covered performance and the fix changes no timing input.";
const languageScope = reviewLanguageScope(changedFiles);
const timingScope = narrowedTiming ? reviewLanguageScope(timingFiles) : languageScope;
const timingCorpora = skipPerformance ? [] : reviewTimingCorpora(timingScope, pins, pinnedRoots);
const indexedRoots = [source, baseline, ...pinnedCorpusRoots, ...corpora].map((root) => ({
  root,
  physical: fs.realpathSync(root),
}));
function checkReviewDirectory(path, name) {
  const physical = physicalPath(path);
  for (const entry of indexedRoots) {
    if (containedPath(entry.physical, physical) || containedPath(physical, entry.physical))
      throw new Error(`${name} ${path} must be outside ${entry.root} and must not contain it`);
  }
}
checkReviewDirectory(cacheDir, "cacheDir");
checkReviewDirectory(scratchParent, "scratch");
if (heavyLock) checkReviewDirectory(heavyLock, "heavyLock");
for (const directory of priorSnapshots.values()) checkReviewDirectory(directory, "priorSnapshots dir");
await Promise.all(SIDES.map(checkNativeBuild));
log(
  `Validated builds at ${commits.base} and ${commits.head}, both native runtimes, and ${pinnedRoots.length} clean pinned corpora.`,
);
const { root: cacheRoot, initialize, readEntry, discardEntry, storeEntry } = evidenceCache(cacheDir);
// Older source scripts have no --jobs; they run one corpus at a time, as before.
const pinnedHelp = await runChild(nodeExecutable, [nodePath.join(source, SNAPSHOTS[1].script), "--help"], {
  cwd: source,
  env: snapshotEnv,
});
const supportsPinnedJobs = pinnedHelp.code === 0 && pinnedHelp.stdout.includes("--jobs");
const pinnedAnswers = reviewPinnedScope(
  languageScope,
  pins,
  pinnedHelp.code === 0 && pinnedHelp.stdout.includes("--families"),
);
const selectedPins = new Set(pinnedAnswers.corpora);
const evidencePins = new Set(selectedPins);
for (const { id } of timingCorpora) evidencePins.add(id);
if (!skipWork) for (const { id } of WORK_CORPORA) evidencePins.add(id);
const pinnedLabels = new Set(
  pinnedRoots.filter(({ name }) => selectedPins.has(name)).map(({ projects: [project] }) => project.label),
);
const runtimeProbe = await runChild(
  nodeExecutable,
  ["-p", "JSON.stringify({ versions: process.versions, platform: process.platform, arch: process.arch })"],
  { env: snapshotEnv },
);
if (runtimeProbe.code !== 0) throw new Error(`${nodeExecutable} cannot run snapshots: ${runtimeProbe.stderr.trim()}`);
const evidenceInputs = reviewInputs(
  source,
  pinnedRoots.filter(({ name }) => evidencePins.has(name)),
  runChild,
  snapshotEnv,
);
const [runtime, baseBuild, headBuild, baseTree, headTree, fixtures, corpusInputs, scriptsByKind] = await Promise.all([
  evidenceInputs.runtime(JSON.parse(runtimeProbe.stdout)),
  buildIdentity(baseline),
  buildIdentity(source),
  evidenceInputs.checkoutTree(baseline),
  evidenceInputs.checkoutTree(source),
  evidenceInputs.fixtures(),
  evidenceInputs.corpora(),
  Promise.all(
    [...SNAPSHOTS.map(({ kind }) => kind), "ledger"].map(async (kind) => [kind, await evidenceInputs.scripts(kind)]),
  ),
]);
const { environment } = evidenceInputs;
const trees = { base: baseTree, head: headTree };
const inputIdentity = {
  fixtures,
  corpora: corpusInputs,
  pinned: corpusInputs.filter(({ label }) => pinnedLabels.has(label)),
  scripts: Object.fromEntries(scriptsByKind),
};
const builds = { base: baseBuild, head: headBuild };
const fixtureFiles = discoverAnswerRoots()
  .map(({ name }) => `${name}.txt`)
  .sort();
const pinnedFiles = pinnedAnswers.corpora.map((id) => `${id}.txt`).sort();
const snapshotFileSets = {
  "fixture-answers": fixtureFiles,
  "graph-edges": fixtureFiles,
  "pinned-answers": pinnedFiles,
};
const snapshotKeys = {};
for (const snapshot of SNAPSHOTS) {
  snapshotKeys[snapshot.kind] = {};
  for (const side of SIDES) snapshotKeys[snapshot.kind][side] = identityKey(reviewSnapshotInputs(snapshot.kind, side));
}
if (input.snapshotKeysOnly) {
  const ledgers = {};
  const cached = { snapshots: {}, ledgers: {} };
  for (const { kind, records } of SNAPSHOTS) {
    const keys = snapshotKeys[kind];
    const files = snapshotFileSets[kind];
    const baseOutput = await cachedOutput(kind, keys.base, files);
    const headOutput = keys.base === keys.head ? baseOutput : await cachedOutput(kind, keys.head, files);
    cached.snapshots[kind] = { base: baseOutput, head: headOutput };
    if (records === "answers") {
      const inputs = await reviewLedgerInputs(kind);
      ledgers[kind] = identityKey(inputs);
      cached.ledgers[kind] = await cachedOutput(inputs.kind, ledgers[kind], LEDGER_FILES);
    }
  }
  return { snapshots: snapshotKeys, ledgers, cached, pinned: pinnedAnswers };
}
initialize();
const workKeys = {};
for (const workKind of WORK_KINDS) {
  if (workKind.mode === "unit" ? skipWork : skipPersisted) continue;
  workKeys[workKind.kind] = {};
  for (const side of SIDES) workKeys[workKind.kind][side] = identityKey(workKeyInputs(workKind, side));
}
// Saved Prepare and lane results are reused only for the same commits, builds, snapshot inputs, review arguments, and
// workflow code. Models and adapters are not key inputs, so a run that failed on one provider can resume on another.
const resumeKey = {
  format: RESUME_FORMAT,
  workflow: workflowHash,
  commits,
  builds: { base: identityKey(builds.base), head: identityKey(builds.head) },
  snapshots: snapshotKeys,
  ledgerScripts: inputIdentity.scripts.ledger,
  ledgerPython: await evidenceInputs.python(),
  work: workKeys,
  review: digestText(
    JSON.stringify({
      mode,
      goals,
      corpora,
      pinnedCorpusDir,
      extraCorpusSampleSize,
      extraCorpusSeed,
      laneBudget,
      performance: input.performance,
      cacheReason,
      timingCorpora,
      corpusStates: await Promise.all(corpora.map(corpusState)),
      prior: prior && { head: prior.head, result: prior.digest },
    }),
  ),
};
const resumable = input.scratch !== undefined && !containsUnknown(resumeKey);
const resumeNotes = [];
const reused = [];
const prepared = loadSaved("prepare", PREPARE);
let scratch = prepared?.scratch;
if (scratch && fs.existsSync(scratch)) {
  checkReviewDirectory(absolutePath(scratch, "prepared scratch"), "prepared scratch");
  reused.push("prepare");
} else {
  fs.mkdirSync(scratchParent, { recursive: true });
  scratch = fs.mkdtempSync(nodePath.join(scratchParent, "run-"));
  saveResult("prepare", { scratch });
}
const context = {
  source,
  baseline,
  scratch,
  corpora,
  baseCommit: commits.base,
  headCommit: commits.head,
  changedFiles,
};

log(`Snapshot keys (capture with prebuilt outputs): ${JSON.stringify(snapshotKeys)}`);
// Start evidence builds only after Prepare validates both runtimes. No lock holder needs to be killed on preflight failure.
const snapshotRun = produceSnapshots();
const workLimit = skipWork && skipPersisted ? null : createLimiter(WORK_JOBS);
const persistedRun = skipPersisted ? null : produceWorkKinds("persisted");
const workRun = skipWork ? null : produceWorkKinds("unit");
let deterministic;
let persistedComparison = null;
const deterministicRoot = nodePath.join(context.scratch, "deterministic");
const persistedReady = persistedRun
  ?.then((produced) => {
    persistedComparison = { ...comparePersisted(produced, deterministicRoot), wallMs: produced.wallMs };
    return "";
  })
  .catch((error) => `Persisted-data cases failed: ${error instanceof Error ? error.message : String(error)}`);
const deterministicReady = snapshotRun
  .then(async (produced) => {
    const priorEntries = await priorHeadEntries();
    deterministic = await compareSnapshots(produced, deterministicRoot, priorEntries);
    const missing = deterministic.unavailable.map(({ kind, side, reason, log }) =>
      comparisonNotExecuted(side ? `${kind} (${side})` : kind, reason, log),
    );
    deterministic.ledgers = missing.length ? [] : await replayAnswerDiffs(deterministic.comparisons);
    for (const { kind, status, log, reason } of deterministic.ledgers)
      if (status === "failed") missing.push(comparisonNotExecuted(`${kind} ledger`, reason, log));
    for (const [key, dir] of priorSnapshots)
      if (!matchedPriorSnapshots.has(key)) log(`Prior snapshot key mismatch for ${dir}: ${key}; ignoring it.`);
    fs.writeFileSync(deterministic.summary, `${JSON.stringify(deterministic, null, 2)}\n`);
    log(
      `Prepare snapshots (${deterministic.wallMs.snapshots} ms): ${Object.entries(deterministic.cache.entries).map(formatCacheEntry).join("; ")}; ledgers: ${deterministic.ledgers.map(({ kind, status, cache }) => `${kind} ${cache ?? status}`).join("; ")}.`,
    );
    if (missing.length) return `Review incomplete:\n${missing.join("\n")}`;
    return "";
  })
  .catch((error) => `Deterministic comparisons failed: ${error instanceof Error ? error.message : String(error)}`);
const gapFocus = `From goals AND the diff, identify affected behavior not pinned by real consumer tests: inclusion AND exclusion, goto, findReferences sites and referenceCoverage.state, buildSymbolGraphDetailed, and rename-preview where relevant. Check same-named decoys, cold versus reopened disk cache, and the relevant tests/call-form-matrix cell and generated report.
Read the existing tests and demonstrate each material missing guarantee with source and probe evidence; do not claim missing coverage merely from test names. Classify each finding by gapKind, not by severity:
- observed-regression: show a concrete defect introduced by head, not just a missing assertion.
- missing-consumer: a specific changed guarantee has NO real consumer test at all. Cite the tests that exist and explain why none exercises the guarantee.
- missing-parity: a cache change or delegated parity goal has NO warm-versus-cold consumer test. Cite the inspected tests.
- additional-coverage: a tested guarantee lacks a permutation, another call-form cell, or an extra assertion. Rare conservative limits are also minor.
The first kind is P0; the next two are P1; additional coverage is P2. Skip ONLY when goals and the diff provide no behavior to check.
Use the other lanes' scope only to find behavior that needs a pin: do not rerun answer comparisons (regression lane) or session, MCP, watcher, and cache scenario sweeps (cache lane). A probe here demonstrates one specific missing guarantee.`;
const parityTestFocus = parityTestGoals.size
  ? `\nYou own ${[...parityTestGoals].join(", ")}: for each, find and run the existing consumer test that compares warm memory, disk, and reopened-disk results with cold after the change. Record the exact test command and output. If no such test exists for the changed behavior, report a P1 missing warm-versus-cold test and record which tests you inspected. In either case report your coverage check as the goal's probe with evidence and artifacts. Do not run an independent cache sweep.`
  : "";
const cacheFocus = `Cache scenarios are applicable to this review. Do not skip them.
This lane owns those scenarios, including the ones the goals ask for. Compare base and head through every consumer the diff touches (library sessions, MCP tools over stdio and HTTP, watcher-driven refreshes), not only buildProjectIndex. Apply the edit, delete, rename, and restore sequence to every goal item this lane owns. ${PERSISTED_MUTATION_RULE}
On separate real scratch project copies, for each compiled version, compare warm memory and reopened disk-cache answers with a fresh cold index after an edit, delete, rename-back sequence, and restoration of affected files. Include both the intermediate rename and the rename back. Check goto, references with referenceCoverage.state, and detailed-graph edges after EACH operation; compare canonical answers, not just file counts. Never mutate source, baseline, or supplied corpora, and keep scripts/caches outside the indexed copies. Record the operations and observed equalities.
Inspect the additive records under src/indexer/build-cache/epochs/core/ and epochs/language/ in base and head. Require an appropriate new entry when persisted facts or language hooks changed, following AGENTS.md, and explain when no entry is needed. Verify the generated build's equality tokens differ when needed; never require numeric ordering or edit existing records. Report stale persisted-data or incremental discrepancies with exact outputs.`;
const workReady = workRun?.then((produced) => ({
  ...compareWork(produced, deterministicRoot),
  wallMs: produced.wallMs,
}));
// Wait for every background command even when a lane rejects; the lock runner releases after its command exits.
workReady?.catch(() => {});

cost.beginPhase("Review");
let deterministicFailure = "";
let persistedFailure = "";
// Timing runs alone after the other lanes so their CPU and disk load cannot skew it. Each lane saves its checked
// result as soon as it finishes, so a failure elsewhere does not lose it.
let correctnessLanes;
try {
  correctnessLanes = await parallel([
    async () => {
      deterministicFailure = await deterministicReady;
      if (deterministicFailure) return null;
      return runLane(LANES[0]);
    },
    () => runLane(LANES[1], `${gapFocus}${parityTestFocus}`),
    async () => {
      persistedFailure = await persistedReady;
      if (persistedFailure) return null;
      if (!skipCache) return runLane(LANES[2], `${cacheFocus}\n${persistedFocus()}`);
      const matrixNeedsReview =
        persistedGoal || persistedComparison?.candidates.length || persistedComparison?.unavailable.length;
      if (!matrixNeedsReview) return skippedLane(LANES[2], skipCache);
      cacheReason = "the persisted-data matrix needs review";
      skipCache = "";
      return runLane(LANES[2], `Review only the applicable persisted-data matrix evidence.\n${persistedFocus()}`);
    },
  ]);
} finally {
  await Promise.allSettled([deterministicReady, persistedReady, workReady]);
}
if (deterministicFailure) throw new Error(deterministicFailure);
if (persistedFailure) throw new Error(persistedFailure);
// A failed correctness lane fails the review before timing starts; the finished lanes are already saved.
for (let index = 0; index < correctnessLanes.length; index++) {
  const problem = finishedLaneProblem(LANES[index], correctnessLanes[index]);
  if (problem) throw new Error(problem);
}
deterministic.work = await workReady;
const usedEntries = new Set();
for (const entries of [deterministic.cache.entries, deterministic.work?.entries, persistedComparison?.entries])
  for (const [kind, sides] of Object.entries(entries ?? {}))
    for (const { key } of Object.values(sides)) if (key) usedEntries.add(`${kind}-${key}`);
for (const { kind, key } of deterministic.ledgers) if (key) usedEntries.add(`${kind}-ledger-${key}`);
const { bytes: cacheBytes, evicted } = await evictCache(usedEntries);
Object.assign(deterministic.cache, { bytes: cacheBytes, evicted });

cost.beginPhase("Performance");
skipPerformance ||= timingSkipReason(deterministic.work);
const timings = skipPerformance ? [] : await measureTimings();
const performanceFocus = skipPerformance
  ? `Timing was not run: ${skipPerformance} Review the requested work matrix without running timing commands.`
  : `Review the supplied ${TIMING_ROUNDS} interleaved pairs per operation and selected corpus; do not run timing commands again. Use the raw times, medians, options, and commands in the timing artifacts: ${JSON.stringify(timings)}.
A head median slower than base by more than the larger of 2% and the base rounds' relative spread ((max-min)/median), with head slower in most paired rounds, is a P0 performance regression: performance must not regress. Report a smaller but consistent slowdown as P1. ${ADDED_WORK_RULE} ${WORK_COUNT_RULE} This lane owns timing and work counts.`;
const performanceLane =
  skipPerformance && !workGoal
    ? skippedLane(LANES[3], skipPerformance)
    : await runLane(LANES[3], `${performanceFocus}\n${workMatrixFocus()}`);
const performanceProblem = finishedLaneProblem(LANES[3], performanceLane);
if (performanceProblem) throw new Error(performanceProblem);
const lanes = [...correctnessLanes, performanceLane];
// Every goal item needs a probe from one lane. An item that no lane probed leaves the review not clean, without failing
// it: the report lists the item, and the lanes named as its owners lose their saved results so that a rerun with the
// same scratch dispatches only them again.
const unprobedGoals = goalList
  .filter((item) => !lanes.some((lane) => lane.goals.some((entry) => entry.id === item.id && entry.probed)))
  .map((item) => ({
    ...item,
    owners: parityTestGoals.has(item.id)
      ? ["test-gaps"]
      : [
          ...new Set(
            lanes.flatMap((lane) => lane.goals.filter((entry) => entry.id === item.id).map((entry) => entry.owner)),
          ),
        ],
  }));
if (resumable)
  for (const owner of new Set(unprobedGoals.flatMap((goal) => goal.owners)))
    fs.rmSync(savedResultFile(owner), { force: true });
// The goal items that normalizing counted as not probed by the lane that broke their accounting.
const goalAccounting = lanes.flatMap((lane) =>
  (lane.normalizedGoals ?? []).map((note) => ({ lane: lane.lane, ...note })),
);
const { edgeChanges, answerChanges } = lanes[0];

cost.beginPhase("Verify");
const findings = lanes.flatMap(({ lane, findings }) => {
  if (lane !== "test-gaps") return findings;
  const needsParity = cacheScope.path || cacheScope.change || cacheScope.uncertainty || parityTestGoals.size;
  return findings.map((finding) => ({
    ...finding,
    severity: finding.gapKind === "missing-parity" && !needsParity ? "P2" : GAP_SEVERITY[finding.gapKind],
  }));
});
const priorBlockerStatus = [];
// An unfixed prior blocker becomes a candidate again, so Verify confirms it on the current head.
for (const blocker of fixes ? prior.blockers : []) {
  const lane = lanes.find((entry) => entry.lane === blocker.owner);
  const result = lane.priorBlockers.find((entry) => entry.id === blocker.id);
  priorBlockerStatus.push({ ...blocker, fixed: result?.fixed ?? null, rerun: result?.evidence ?? lane.reason });
  if (!result || result.fixed) continue;
  findings.push({
    lane: lane.lane,
    severity: blocker.severity,
    title: `Prior blocker not fixed: ${blocker.title}`,
    location: blocker.location,
    evidence: `Rerun on head: ${result.evidence}\nPrior evidence: ${blocker.evidence}`,
    suggestedFix: blocker.suggestedFix,
    priorBlocker: blocker.id,
  });
}
const candidates = mergeFindings(findings);
const mergedDuplicates = findings.length - candidates.length;
const important = candidates
  .filter((finding) => finding.severity !== "P2")
  .map((finding, index) => ({ id: `candidate-${index + 1}`, ...finding }));
// Every matrix candidate goes to Verify with its owner's ruling, whatever the owner ruled. Verify decides only whether it
// reproduces; no reviewer can accept one.
const matrixCandidates = [...(persistedComparison?.candidates ?? []), ...(deterministic.work?.candidates ?? [])];
for (const candidate of matrixCandidates) {
  const owner = lanes.find((lane) => lane.lane === candidate.owner);
  const ruling = owner.deterministicCandidates?.find((entry) => entry.id === candidate.id);
  const ownerVerdict = ruling?.verdict ?? "unreviewed";
  const ownerEvidence = ruling
    ? `Owner ruling (${ruling.verdict}): ${ruling.evidence}`
    : `Owner ${owner.status}: ${owner.reason}`;
  const explanation = ruling?.verdict === "explained" ? ` Explanation: ${ruling.explanation}` : "";
  important.push({
    id: candidate.id,
    fingerprint: candidate.fingerprint,
    lane: candidate.owner,
    severity: candidate.severity,
    title: candidate.title,
    location: ruling?.location ?? "",
    evidence: `${candidate.detail}\n${ownerEvidence}${explanation}`,
    suggestedFix: ruling?.suggestedFix ?? "",
    lanes: [candidate.owner],
    priorBlockers: [],
    matrix: true,
    detail: candidate.detail,
    ownerVerdict,
    ownerExplanation: ruling?.explanation ?? "",
  });
}
let verified = [];
let dropped = 0;
// Reproduced matrix candidates: accepted when the caller's acceptedCosts has an entry with the same fingerprint,
// otherwise waiting for the caller's acceptance or a fix.
const needsAcceptance = [];
const accepted = [];
if (important.length) {
  const fixesVerification = fixes
    ? `\nMode fixes, prior head ${prior.head}. For a candidate whose priorBlockers list is empty, set introducedByFix true only when its cause lies in what priorHead..HEAD changed (${JSON.stringify(prior.changedFiles)}): code the fix commits changed, or an answer that differs between the prior-head and head snapshots. Otherwise set it false: the finding still blocks, and the report lists it as introduced before priorHead and missed by the prior review. For a candidate with priorBlockers, confirm that the prior defect still reproduces on head; its introducedByFix value is not used.`
    : "";
  const result = await cost.measureAgent(
    `${safety()}
You are the independent verification agent, not a finder or fixer. Context: ${JSON.stringify(context)}. Mode: ${mode}. Goals: ${JSON.stringify(goals)}.
Lane artifacts: ${JSON.stringify(Object.fromEntries(lanes.map((lane) => [lane.lane, lane.artifacts])))}
Deterministic snapshot outputs and diffs (read-only): ${JSON.stringify(snapshotContext())}
For a P1 coverage-only candidate, confirm only if no consumer test covers the changed guarantee at all, or the changed cache behavior or delegated parity goal lacks a warm-versus-cold test. A missing permutation, call-form cell, or extra assertion for a covered guarantee does not confirm a P1.
Verify EVERY supplied P0/P1 candidate. If the answer ledger already replayed the exact probe, independently inspect its base/head evidence and oracle instead of repeating the replay. Otherwise rerun the probe on both builds with identical input bytes under scratch/verify/. A candidate can include evidence from several lanes; check the shared defect once and read the corroborating artifacts. For test gaps, verify the missing assertion in both revisions and rerun the underlying consumer probe; for epochs, inspect both constants and persisted facts. For timings, independently check the original paired samples and commands instead of running new timings: ${JSON.stringify(timings)}. Judge work counts by the lanes' rule: ${ADDED_WORK_RULE} ${WORK_COUNT_RULE} Rerun a persisted-format candidate per mutation: ${PERSISTED_MUTATION_RULE} Include exact base/head outputs and commands in each verdict's evidence.
Candidates with ids work-N and persisted-N come from the workflow's deterministic matrix, measured on identical inputs, with the owner lane's ruling attached; their detail names the scenario, counts, paths, and call sites. For each, set confirmed when your rerun reproduces its counts or reopen differences on identical inputs; timing never refutes added work. You cannot accept a matrix candidate: put any reason the change needs it in explanation (empty when there is none), and the caller decides. Leave preexisting false for matrix candidates.
Set confirmed only when current evidence establishes the stated problem. Set preexisting when baseline demonstrates the SAME defect/answer or missing guarantee; an intended head improvement is not a preexisting refactor violation. A baseline intended to reproduce the original task defect does not make a newly introduced regression preexisting. In refactor mode any confirmed base/head output difference is an introduced preservation failure. Missing prerequisites are incomplete verification, not evidence of absence: stop with an error if a required check cannot run.${fixesVerification}
Return exactly one verdict for every candidate id, no omissions or extra ids. Unconfirmed candidates, including matrix candidates that do not reproduce, will be dropped and counted only. Candidates: ${JSON.stringify(important)}`,
    agentOptions(verdictSchema(matrixCandidates.length), "Verify"),
  );
  const verdicts = new Map();
  const ids = new Set(important.map((finding) => finding.id));
  for (const verdict of result.verdicts) {
    if (!ids.has(verdict.id) || verdicts.has(verdict.id) || !verdict.evidence.trim())
      throw new Error("Invalid or duplicate verification verdict");
    verdicts.set(verdict.id, verdict);
  }
  if (verdicts.size !== important.length) throw new Error("Review incomplete: missing verification verdicts");
  for (const finding of important) {
    const verdict = verdicts.get(finding.id);
    if (!verdict.confirmed) {
      dropped++;
      continue;
    }
    const { id, ...detail } = finding;
    if (finding.matrix) {
      const reproduced = { ...finding, repro: verdict.evidence, verifyExplanation: verdict.explanation };
      const acceptance = acceptedCosts.find((entry) => entry.fingerprint === finding.fingerprint);
      if (acceptance) accepted.push({ ...reproduced, acceptedReason: acceptance.reason });
      else needsAcceptance.push(reproduced);
      continue;
    }
    verified.push({
      ...detail,
      confirmed: verdict.confirmed,
      preexisting: verdict.preexisting,
      ...(fixes ? { introducedByFix: verdict.introducedByFix } : {}),
      evidence: `${detail.evidence}\nVerification: ${verdict.evidence}`,
    });
  }
}
// Every confirmed regression against base blocks, whichever commit introduced it. In mode fixes, introducedByFix only
// separates the regressions introduced before priorHead, which the prior review missed.
function missedByPriorReview(finding) {
  if (!fixes || finding.introducedByFix) return false;
  return !finding.priorBlockers.length;
}
const blockers = verified.filter((finding) => !finding.preexisting);
const missedByPrior = blockers.filter(missedByPriorReview);
const preexisting = verified.filter((finding) => finding.preexisting);
const minor = candidates.filter((finding) => finding.severity === "P2");
const skippedLanes = lanes
  .filter((lane) => lane.status === "skipped")
  .map((lane) => ({ lane: lane.lane, reason: lane.reason }));
const incompleteLanes = lanes.filter((lane) => lane.status === "incomplete");
const laneCost = cost.finish();
const formatCost = ({ wallMs, agentAttempts }) => `${wallMs} ms; agent attempts: ${agentAttempts ?? "unavailable"}.`;
const formatComparison = (comparison) =>
  `${comparison.kind} +${comparison.added} / -${comparison.removed} records in ${comparison.changedFiles} files`;
const fixesLines = [];
if (fixes) {
  const fixedCount = priorBlockerStatus.filter((entry) => entry.fixed).length;
  const priorComparisons = deterministic.priorHead.comparisons.map(formatComparison).join("; ") || "none";
  fixesLines.push(
    `- Fixes round against prior head ${prior.head}: ${prior.changedFiles.length} files changed since; prior blockers fixed ${fixedCount}/${prior.blockers.length}; blockers introduced before priorHead and missed by the prior review: ${missedByPrior.length}.`,
    ...(prior.pending.size
      ? [`- Full scope required for prior incomplete lanes: ${[...prior.pending].join(", ")}.`]
      : []),
    ...(!prior.sameBase
      ? ["- Cache and performance gates use the full range because the prior base is different or unknown."]
      : []),
    `- Prior-head snapshots: ${priorComparisons}${deterministic.priorHead.unavailable.length ? `; unavailable: ${deterministic.priorHead.unavailable.map((entry) => `${entry.kind} (${entry.reason})`).join(", ")}` : ""}.`,
    ...priorBlockerStatus.map((entry) => {
      const pending = entry.fixed === null ? "NOT RECHECKED" : "NOT FIXED";
      return `- PRIOR ${entry.id} ${entry.fixed ? "fixed" : pending} (${entry.owner}): ${entry.title}. ${entry.rerun}`;
    }),
  );
}
// An incomplete lane or an unchecked prior blocker never passes as a clean review.
const incomplete = incompleteLanes.length || priorBlockerStatus.some((entry) => entry.fixed === null);
const clean = !incomplete && !blockers.length && !needsAcceptance.length && !unprobedGoals.length;
const notClean = incomplete ? "incomplete" : "not clean";
const outcome = clean ? "clean" : notClean;
const work = deterministic.work;
const unusedAcceptances = acceptedCosts.filter(
  (entry) => !accepted.some((finding) => finding.fingerprint === entry.fingerprint),
);
const lockTime = deterministic.wallMs.snapshotLock;
const snapshotTime = `${deterministic.wallMs.snapshots} ms${lockTime === null ? "" : `, ${lockTime} ms under lock`}`;
const report = [
  "# Codegraph pre-merge review",
  `- Range: ${base}...${head}; mode: ${mode}.`,
  `- Outcome: ${outcome}; confirmed blockers: ${blockers.length}; needs acceptance: ${needsAcceptance.length}; unprobed goals: ${unprobedGoals.length}; accepted costs: ${accepted.length}; preexisting follow-ups: ${preexisting.length}; minor: ${minor.length}; unconfirmed dropped: ${dropped}; duplicates merged: ${mergedDuplicates}.`,
  ...fixesLines,
  `- Edges: +${edgeChanges.added} / -${edgeChanges.removed}; classes: ${JSON.stringify(edgeChanges.byClass)}.`,
  `- Answers: +${answerChanges.added} / -${answerChanges.removed}; classes: ${JSON.stringify(answerChanges.byClass)}.`,
  `- Pinned answers: ${pinnedAnswers.corpora.join(", ")} (${pinnedAnswers.reason}).`,
  `- Deterministic snapshots (${snapshotTime}; pinned --jobs ${deterministic.pinnedJobs || "unsupported"}): ${deterministic.comparisons.map(formatComparison).join("; ") || "none"}.`,
  `- Snapshot cache ${deterministic.cache.directory}: ${Object.entries(deterministic.cache.entries).map(formatCacheEntry).join("; ")}; ${deterministic.cache.bytes} bytes kept, ${deterministic.cache.evicted} entries evicted, cap ${deterministic.cache.maxBytes} bytes.`,
  ...deterministic.ledgers.map(
    (entry) =>
      `- Answer ledger (${entry.kind}): ${entry.status}${entry.cache ? ` (${entry.cache})` : ""}. ${entry.summary ?? "No changed records."}${(entry.replayCoverage ?? []).map(({ message }) => ` ${message}.`).join("")}`,
  ),
  work
    ? `- Work matrix (${work.wallMs} ms, at most ${WORK_JOBS} processes at once, ${WORK_REPEATS} runs per corpus and build): ${work.candidates.length} work candidates, ${work.lower.length} counts lower on head, ${work.unstable.length} counts that vary between runs. Cache: ${Object.entries(work.entries).map(formatCacheEntry).join("; ")}. Table: ${work.table}.`
    : `- Work matrix skipped: ${skipWork}`,
  persistedComparison
    ? `- Persisted-data matrix (${persistedComparison.wallMs} ms): ${persistedComparison.candidates.length} of ${persistedComparison.cases.length} cases differ from cold on head only. Cache: ${Object.entries(persistedComparison.entries).map(formatCacheEntry).join("; ")}.`
    : `- Persisted-data matrix skipped: ${skipPersisted}`,
  ...(work?.unstableHigher ?? []).map(
    (change) =>
      `- Unstable count, higher on head by median (not a candidate): ${change.corpus} ${change.scenario} ${change.category} ${change.op}, base runs ${change.baseRuns.join(", ")}, head runs ${change.headRuns.join(", ")}.`,
  ),
  ...[...(persistedComparison?.unavailable ?? []), ...(work?.unavailable ?? [])].map(
    (entry) => `- Matrix run unavailable (${entry.kind}, ${entry.side}): ${entry.reason}`,
  ),
  ...(persistedComparison?.cases ?? []).map(
    (entry) =>
      `- Persisted ${entry.variant}/${entry.mutation}: ${entry.headOnly.length} head-only, ${entry.baseOnly.length} base-only, and ${entry.shared} shared differences from a cold index (${entry.records} cold records).`,
  ),
  `- Resume (${resumable ? input.scratch : "off: needs scratch and fully identified builds"}): ${reused.length ? `reused saved ${reused.join(", ")}` : "nothing reused"}.${resumeNotes.length ? ` ${resumeNotes.join("; ")}.` : ""}`,
  `- Goal items probed: ${
    goalList
      .map(
        (item) =>
          `${item.id} by ${
            lanes
              .filter((lane) => lane.goals.some((entry) => entry.id === item.id && entry.probed))
              .map((lane) => lane.lane)
              .join(", ") || "no lane"
          }`,
      )
      .join("; ") || "no goals"
  }.`,
  ...goalAccounting.map(
    (note) =>
      `- Goal accounting (${note.lane}): ${note.reason}; ${note.id} counts as not probed by ${note.lane}.${note.claim.trim() ? ` The lane claimed: ${excerpt(note.claim)}` : ""}`,
  ),
  ...(cacheReason ? [`- Cache gate: ${cacheReason}.`] : []),
  ...(parityTestGoals.size
    ? [
        `- Warm/cold goals ${[...parityTestGoals].join(", ")} assigned to test-gaps: run the existing parity test or report its absence as P1.`,
      ]
    : []),
  ...lanes.map(
    (lane) =>
      `- ${lane.lane}: ${lane.status}${reused.includes(lane.lane) ? " (reused)" : ""}. ${lane.reason} ${lane.evidence}`,
  ),
  ...incompleteLanes
    .filter(({ progress }) => progress)
    .map(
      ({ lane, progress }) =>
        `- ${lane} covered: ${progress.covered.join("; ") || "none"}; skipped: ${progress.skipped.join("; ") || "none"}.`,
    ),
  ...laneCost.phases.map((entry) => `- Phase cost (${entry.phase}): ${formatCost(entry)}`),
  ...laneCost.lanes.map((entry) => `- Lane cost (${entry.lane}): ${formatCost(entry)}`),
  ...(skipPerformance ? [] : timingCorpora.map(({ id, reason }) => `- Timing corpus ${id}: ${reason}.`)),
  ...timings.map(
    (timing) =>
      `- ${timing.corpusId} ${timing.operation}: base ${timing.baseMs} ms, head ${timing.headMs} ms (${timing.slowerPercent.toFixed(1)}% slower); ${timing.corpusFiles} files.`,
  ),
  ...blockers
    .filter((finding) => !missedByPrior.includes(finding))
    .map(
      (finding) =>
        `- BLOCKER ${finding.severity} ${finding.location} (${finding.lanes.join(", ")}): ${finding.title}. ${finding.evidence} Fix: ${finding.suggestedFix}`,
    ),
  ...missedByPrior.map(
    (finding) =>
      `- BLOCKER (introduced before priorHead, missed by the prior review) ${finding.severity} ${finding.location} (${finding.lanes.join(", ")}): ${finding.title}. ${finding.evidence} Fix: ${finding.suggestedFix}`,
  ),
  ...preexisting.map(
    (finding) =>
      `- FOLLOW-UP ${finding.severity} ${finding.location} (${finding.lanes.join(", ")}): ${finding.title}. ${finding.evidence}`,
  ),
  ...minor.map(
    (finding) => `- MINOR ${finding.location} (${finding.lanes.join(", ")}): ${finding.title}. ${finding.evidence}`,
  ),
  ...unprobedGoals.map(
    (goal) =>
      `- UNPROBED GOAL ${goal.id} (${excerpt(goal.text)}): no lane probed it; owners named: ${goal.owners.join(", ")}.${resumable ? " Rerun with the same scratch to dispatch only those lanes." : ""}`,
  ),
  ...needsAcceptance.map(
    (finding) =>
      `- NEEDS ACCEPTANCE ${finding.fingerprint} ${finding.severity} ${finding.location} (${finding.lane}): ${finding.title}.\n  Counts and call sites: ${finding.detail}\n  Reviewer ruling: ${finding.ownerVerdict}${finding.ownerExplanation.trim() ? `: ${finding.ownerExplanation}` : ""}${finding.verifyExplanation.trim() ? `; Verify explanation: ${finding.verifyExplanation}` : ""}\n  Repro: ${finding.repro}\n  Fix: ${finding.suggestedFix}`,
  ),
  ...accepted.map(
    (finding) =>
      `- ACCEPTED ${finding.fingerprint} (${finding.lane}): ${finding.title}. accepted: ${finding.acceptedReason}`,
  ),
  ...(unusedAcceptances.length
    ? [
        `- acceptedCosts entries that matched no reproduced candidate: ${unusedAcceptances.map((entry) => entry.fingerprint).join(", ")}.`,
      ]
    : []),
  `- Evidence artifacts: ${lanes.flatMap((lane) => lane.artifacts).join(", ")}`,
  ...(work ? workTableLines(work) : []),
].join("\n");
log(
  `Review complete (${outcome}): ${blockers.length} blockers, ${needsAcceptance.length} need acceptance, ${unprobedGoals.length} unprobed goals, ${accepted.length} accepted, ${preexisting.length} preexisting, ${minor.length} minor; ${dropped} dropped; ${mergedDuplicates} duplicates merged`,
);
return {
  clean,
  blockers,
  needsAcceptance,
  accepted,
  unusedAcceptances,
  unprobedGoals,
  goalAccounting,
  preexisting,
  minor,
  missedByPrior,
  priorBlockers: priorBlockerStatus,
  edgeChanges,
  answerChanges,
  timings,
  skippedLanes,
  incompleteLanes,
  mergedDuplicates,
  laneCost,
  snapshots: deterministic,
  persisted: persistedComparison,
  reused,
  report,
};
