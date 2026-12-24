import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

export const CACHE_FORMAT = 2;
export const LEDGER_FILES = ["ledger.json", "summary.md"];
const ANSWER_HELPERS = [
  "scripts/answer-snapshot-lib.mjs",
  "scripts/benchmarks/paired-benchmark-lib.mjs",
  "scripts/snapshot-paths-lib.mjs",
];
export const SNAPSHOTS = [
  { kind: "fixture-answers", records: "answers", script: "scripts/answer-snapshot.mjs", helpers: ANSWER_HELPERS },
  {
    kind: "pinned-answers",
    records: "answers",
    script: "scripts/answer-snapshot-corpora.mjs",
    helpers: ANSWER_HELPERS,
  },
  {
    kind: "graph-edges",
    records: "edges",
    script: "scripts/graph-edge-snapshot.mjs",
    helpers: ["scripts/snapshot-paths-lib.mjs"],
  },
];
const SCRIPT_GROUPS = {
  ...Object.fromEntries(SNAPSHOTS.map(({ kind, script, helpers }) => [kind, [script, ...helpers]])),
  ledger: [
    "scripts/answer-ledger.mjs",
    "scripts/answer-ledger-lib.mjs",
    "scripts/answer-ledger-worker.mjs",
    "scripts/answer-ledger-classify.mjs",
    "scripts/answer-ledger-report.mjs",
    "scripts/answer-ledger-python.py",
    ...ANSWER_HELPERS,
  ],
};

export function digestText(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function containsUnknown(value) {
  if (value === null) return true;
  if (typeof value !== "object") return false;
  return Object.values(value).some(containsUnknown);
}

export function identityKey(value) {
  return containsUnknown(value) ? null : digestText(JSON.stringify(value));
}

async function optionalFileDigest(file) {
  try {
    return digestText(await fs.promises.readFile(file));
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return "absent";
    return null;
  }
}

function compare(left, right) {
  return left < right ? -1 : Number(left > right);
}

// Keep the build fingerprint used by the review before standalone producers could publish.
async function treeDigest(root, recursive = true) {
  if (!fs.existsSync(root)) return "absent";
  const hash = createHash("sha256");
  async function visit(directory, prefix) {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => compare(left.name, right.name));
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const name = `${prefix}${entry.name}`;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!recursive) continue;
        hash.update(`dir\0${name}\0`);
        if (!(await visit(file, `${name}/`))) return false;
      } else if (entry.isFile()) {
        const bytes = await fs.promises.readFile(file);
        hash.update(`file\0${name}\0${bytes.length}\0`);
        hash.update(createHash("sha256").update(bytes).digest());
      } else return false;
    }
    return true;
  }
  try {
    return (await visit(root, "")) ? hash.digest("hex") : null;
  } catch {
    return null;
  }
}

function nativePackageNames() {
  const suffixes =
    {
      win32: { x64: ["win32-x64-msvc"], arm64: ["win32-arm64-msvc"] },
      darwin: { x64: ["darwin-x64"], arm64: ["darwin-arm64"] },
      linux: { x64: ["linux-x64-gnu", "linux-x64-musl"], arm64: ["linux-arm64-gnu", "linux-arm64-musl"] },
    }[process.platform]?.[process.arch] ?? [];
  return ["@lzehrung/codegraph-native", ...suffixes.map((suffix) => `@lzehrung/codegraph-native-${suffix}`)];
}

export async function buildIdentity(root, dist = path.join(root, "dist")) {
  const resolveFromDist = createRequire(path.join(dist, "index.js"));
  const nativePackages = {};
  for (const name of nativePackageNames()) {
    let directory;
    try {
      directory = fs.realpathSync(path.dirname(resolveFromDist.resolve(name)));
    } catch (error) {
      nativePackages[name] = error.code === "MODULE_NOT_FOUND" ? "unresolved" : null;
      continue;
    }
    nativePackages[name] = await treeDigest(directory, false);
  }
  return {
    dist: fs.existsSync(path.join(dist, "index.js")) ? await treeDigest(dist) : null,
    workspaceNative: await treeDigest(path.join(root, "packages", "codegraph-native"), false),
    nativePackages,
    dependencies: await optionalFileDigest(path.join(root, "node_modules", ".package-lock.json")),
    manifest: await optionalFileDigest(path.join(root, "package.json")),
  };
}

const execute = promisify(execFile);

async function runLocal(command, args, options = {}) {
  try {
    return { ...(await execute(command, args, { ...options, encoding: "utf8", windowsHide: true })), code: 0 };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

export function reviewInputs(source, pinnedRoots = [], run = runLocal, env = process.env) {
  function git(directory, args) {
    return run("git", ["-C", directory, ...args], { env: { ...env, GIT_OPTIONAL_LOCKS: "0" } });
  }

  async function checkoutTree(directory) {
    const revision = await git(directory, ["rev-parse", "--show-prefix", "HEAD^{tree}"]);
    if (revision.code !== 0) return null;
    const [prefix, tree] = revision.stdout.trimEnd().split(/\r?\n/u);
    if (prefix || !tree) return null;
    const status = await git(directory, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ]);
    return status.code === 0 && !status.stdout ? tree : null;
  }

  async function ignoreIdentity(directory, ignoreFiles) {
    const config = await git(directory, ["config", "--get-regexp", "^core\\."]);
    // Exit status 1 means no core setting matched.
    if (config.code !== 0 && config.code !== 1) return null;
    const commonDirectory = await git(directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (commonDirectory.code !== 0) return null;
    const core = config.stdout.split(/\r?\n/u).filter(Boolean).sort();
    const excludes = await git(directory, ["config", "--path", "--get", "core.excludesFile"]);
    if (excludes.code !== 0 && excludes.code !== 1) return null;
    const configured = excludes.stdout.trim();
    const configHome = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
    const globalExcludes = configured ? path.resolve(directory, configured) : path.join(configHome, "git", "ignore");
    const files = {};
    for (const name of ignoreFiles) files[name] = await optionalFileDigest(path.join(directory, name));
    return {
      core,
      files,
      infoExclude: await optionalFileDigest(path.join(commonDirectory.stdout.trim(), "info", "exclude")),
      globalExcludes: await optionalFileDigest(globalExcludes),
    };
  }

  async function readCorpora() {
    const records = [];
    for (const {
      projects: [project],
    } of pinnedRoots) {
      records.push({
        label: project.label,
        buildOptions: project.buildOptions,
        content: await treeDigest(project.directory),
        ignores: await ignoreIdentity(project.directory, []),
      });
    }
    return records.sort((left, right) => compare(left.label, right.label));
  }

  const environment = Object.entries(env)
    .filter(([name]) => /^(?:CODEGRAPH_|NODE_OPTIONS$|NODE_PATH$)/i.test(name))
    .sort(([left], [right]) => compare(left, right));
  const scriptDigests = new Map();
  let fixtures;
  let corpora;
  let python;
  return {
    checkoutTree,
    fixtures: () =>
      (fixtures ??= (async () => ({
        samples: await treeDigest(path.join(source, "tests", "samples")),
        edgeCorpus: await treeDigest(path.join(source, "tests", "edge-corpus")),
        ignores: await ignoreIdentity(source, [".gitignore", "tests/.gitignore"]),
      }))()),
    corpora: () => (corpora ??= readCorpora()),
    scripts: (kind) =>
      Promise.all(
        SCRIPT_GROUPS[kind].map(async (relative) => {
          if (!scriptDigests.has(relative))
            scriptDigests.set(relative, optionalFileDigest(path.join(source, relative)));
          return [relative, await scriptDigests.get(relative)];
        }),
      ),
    async runtime(node = { versions: process.versions, platform: process.platform, arch: process.arch }) {
      const version = await git(source, ["--version"]);
      return { ...node, git: version.code === 0 ? version.stdout.trim() : null };
    },
    environment,
    python: () =>
      (python ??= run("python3", ["--version"], { env })
        .then((result) => {
          if (result.code === 0) return (result.stdout || result.stderr).trim();
          return result.code === "ENOENT" ? "unavailable" : null;
        })
        .catch((error) => {
          if (error.code === "ENOENT") return "unavailable";
          throw error;
        })),
  };
}

export function snapshotKeyInputs(kind, tree, build, inputs, scripts, runtime, environment) {
  return { format: CACHE_FORMAT, kind, tree, build, inputs, scripts, runtime, environment };
}

export function ledgerKeyInputs(kind, snapshots, scripts, python) {
  return { format: CACHE_FORMAT, kind: `${kind}-ledger`, snapshots, scripts, python };
}

// Standalone producers use the same identities as Prepare, but only read the inputs for their own output.
export function workerEvidence(source, pinnedRoots) {
  const inputs = reviewInputs(source, pinnedRoots);
  const trees = new Map();
  const builds = new Map();
  let runtime;
  function checkoutTree(root) {
    if (!trees.has(root)) trees.set(root, inputs.checkoutTree(root));
    return trees.get(root);
  }
  return {
    async snapshot(kind, dist) {
      const root = path.dirname(dist);
      const [sourceTree, tree] = await Promise.all([checkoutTree(source), checkoutTree(root)]);
      if (!sourceTree || !tree) return null;
      if (!builds.has(dist)) builds.set(dist, buildIdentity(root, dist));
      const [build, content, scripts, node] = await Promise.all([
        builds.get(dist),
        kind === "pinned-answers" ? inputs.corpora() : inputs.fixtures(),
        inputs.scripts(kind),
        (runtime ??= inputs.runtime()),
      ]);
      return snapshotKeyInputs(kind, tree, build, content, scripts, node, inputs.environment);
    },
    async ledger(kind, snapshots) {
      return ledgerKeyInputs(kind, snapshots, await inputs.scripts("ledger"), await inputs.python());
    },
  };
}

// Do not publish if inputs changed while the standalone process was recording evidence.
export async function evidencePublication(cacheDir, capture) {
  const inputs = await capture();
  const key = identityKey(inputs);
  if (!key) return undefined;
  const cache = evidenceCache(cacheDir);
  return async (directory, expected) => {
    if (identityKey(await capture()) === key) await cache.publish(inputs, directory, expected);
  };
}

async function fileRecord(directory, name) {
  const file = path.join(directory, name);
  if (!(await fs.promises.lstat(file)).isFile()) throw new Error(`${file} is not a regular file`);
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of fs.createReadStream(file)) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  return { name, bytes, sha256: hash.digest("hex") };
}

function same(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export async function matchesFiles(directory, files, names = files.map(({ name }) => name)) {
  if (!same((await fs.promises.readdir(directory)).sort(), names)) return false;
  for (const file of files) {
    const record = await fileRecord(directory, file.name);
    if (!record.bytes || record.bytes !== file.bytes || record.sha256 !== file.sha256) return false;
  }
  return true;
}

export function evidenceCache(cacheDir) {
  const root = path.join(cacheDir, `v${CACHE_FORMAT}`);
  const entries = path.join(root, "entries");
  const tmp = path.join(root, "tmp");
  const entryDirectory = (kind, key) => path.join(entries, `${kind}-${key}`);
  const touchEntry = (directory) => fs.writeFileSync(path.join(directory, "last-used"), "");
  function initialize() {
    fs.mkdirSync(entries, { recursive: true });
    fs.mkdirSync(tmp, { recursive: true });
  }

  // Mark entries used before validating them, so another review's eviction keeps a live reader's data.
  async function readEntry(kind, key, expected) {
    const directory = entryDirectory(kind, key);
    const output = path.join(directory, "out");
    try {
      const entry = JSON.parse(await fs.promises.readFile(path.join(directory, "entry.json"), "utf8"));
      touchEntry(directory);
      if (
        entry.format !== CACHE_FORMAT ||
        entry.kind !== kind ||
        entry.key !== key ||
        identityKey(entry.inputs) !== key
      )
        throw new Error("entry.json names another key");
      const names = entry.files.map(({ name }) => name);
      if (expected && !same(expected, names)) throw new Error("the output file set is incomplete");
      if (!(await matchesFiles(output, entry.files, names))) throw new Error("output files differ from entry.json");
      return { status: "hit", directory, output, entry };
    } catch (error) {
      if (error.code === "ENOENT" && !fs.existsSync(directory)) return { status: "miss" };
      return { status: "invalid", directory, reason: error.message };
    }
  }

  function discardEntry(directory) {
    const trash = fs.mkdtempSync(path.join(tmp, "discard-"));
    try {
      fs.renameSync(directory, path.join(trash, "entry"));
    } catch (error) {
      if (error.code === "ENOENT") return true;
      // Windows readers can hold a file open. A later run can discard it.
      if (["EPERM", "EACCES", "EBUSY", "ENOTEMPTY", "EEXIST"].includes(error.code)) return false;
      throw error;
    } finally {
      fs.rmSync(trash, { recursive: true, force: true, maxRetries: 3 });
    }
    return true;
  }

  // Publish a complete temporary directory with one rename. A competing complete writer is equivalent.
  async function storeEntry(kind, key, inputs, temporary, expected) {
    const output = path.join(temporary, "out");
    const files = [];
    for (const name of (await fs.promises.readdir(output)).sort()) files.push(await fileRecord(output, name));
    const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
    fs.writeFileSync(
      path.join(temporary, "entry.json"),
      `${JSON.stringify({ format: CACHE_FORMAT, kind, key, inputs, files, bytes })}\n`,
    );
    const directory = entryDirectory(kind, key);
    let failure;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.renameSync(temporary, directory);
        touchEntry(directory);
        return { status: "stored", output: path.join(directory, "out"), log: path.join(directory, "run.log") };
      } catch (error) {
        failure = error.message;
      }
      const existing = await readEntry(kind, key, expected);
      if (existing.status === "hit") {
        fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
        return { status: "stored", output: existing.output, log: path.join(existing.directory, "run.log") };
      }
      if (existing.status === "invalid" && !discardEntry(existing.directory)) break;
    }
    return { status: "uncached", output, log: path.join(temporary, "run.log"), reason: failure };
  }

  async function publish(inputs, directory, expected) {
    const key = identityKey(inputs);
    if (!key) return;
    initialize();
    const { kind } = inputs;
    if ((await readEntry(kind, key, expected)).status === "hit") return;
    const temporary = fs.mkdtempSync(path.join(tmp, `${kind}-worker-`));
    try {
      const output = path.join(temporary, "out");
      fs.mkdirSync(output);
      fs.writeFileSync(path.join(temporary, "run.log"), `Published by the standalone ${kind} producer.\n`);
      for (const name of expected) await fs.promises.copyFile(path.join(directory, name), path.join(output, name));
      const result = await storeEntry(kind, key, inputs, temporary, expected);
      if (result.status === "stored") console.log(`Review cache stored ${kind} ${key}`);
      else console.error(`Review cache could not store ${kind}: ${result.reason}`);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  return { root, initialize, readEntry, discardEntry, storeEntry, publish };
}

export function ledgerCacheProblem({ summary, targets }) {
  const failedStatuses = ["error", "unavailable", "timeout"];
  for (const side of ["base", "head"]) {
    const { batch, secondBatch, solo } = summary.timeouts[side];
    if (batch || secondBatch || solo || Object.keys(summary.failures[side]).length)
      return "the ledger contains query failures or timeouts";
    // A final answer can recover from a failed batch or declaration probe.
    for (const row of targets) {
      for (const pair of [
        row.batch,
        row.secondBatch,
        row.exactDeclaration,
        row.positional?.batch,
        row.positional?.secondBatch,
      ]) {
        if (pair && Object.values(pair[side]).some(({ status }) => failedStatuses.includes(status)))
          return "the ledger contains query failures or timeouts";
      }
    }
  }
  return "";
}
