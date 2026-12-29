import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { git, REPO } from "../shared/projects.mjs";
import { sample } from "../shared/breaks.mjs";
import { positionKey } from "../shared/scorer.mjs";

export const ANSWERS = path.join(REPO, "tests/accuracy/python/answers");
const EDGE = "tests/edge-corpus/python";
const SAMPLES = "tests/samples";
const CASES = "tests/accuracy/python/cases";
const SOURCE_FILE = /\.pyi?$/;
// Directories whose children are separate scenarios.
const GROUPS = [CASES, EDGE, `${EDGE}/receiver-guards`, `${SAMPLES}/graph-navigation-parity`];
const SCENARIOS = [
  "language-regressions/python",
  "monorepo/packages/py-app",
  "python",
  "python/.regressions",
  "python_ns",
];
const PINNED = [
  { id: "flask", roots: ["src"] },
  // Typed application code: most attributes get their class from a parameter or a call.
  { id: "httpx", roots: [""] },
  // mypy needs its own stubs of these modules: the stubs of others build on them.
  { id: "cpython", roots: ["Lib"], aside: ["codecs", "os", "typing"] },
];

function trackedSources(root, directory) {
  const files = git(root, "ls-files", "-z", "--", directory).split("\0");
  return files.filter((file) => SOURCE_FILE.test(file));
}

function fixture(dir, nested) {
  const inner = nested.filter((other) => other.startsWith(`${dir}/`));
  const files = trackedSources(REPO, dir)
    .filter((file) => !inner.some((other) => file.startsWith(`${other}/`)))
    .map((file) => file.slice(dir.length + 1));
  return {
    id: dir.slice("tests/".length).replaceAll("/", "-"),
    dir,
    root: path.join(REPO, dir),
    files,
    roots: [""],
    // A scenario whose root is a package needs a name, or its relative imports have no parent.
    package: files.includes("__init__.py") ? "sample" : undefined,
    program: dir.startsWith(CASES) && files.includes("main.py") ? "main.py" : undefined,
  };
}

function fixtures() {
  const groups = new Set(GROUPS);
  const children = GROUPS.flatMap((group) => {
    const names = trackedSources(REPO, group).map((file) => file.slice(group.length + 1).split("/"));
    return [...new Set(names.filter((parts) => parts.length > 1).map(([name]) => `${group}/${name}`))];
  });
  const dirs = [...children.filter((dir) => !groups.has(dir)), ...SCENARIOS.map((name) => `${SAMPLES}/${name}`)];
  return dirs.map((dir) => fixture(dir, dirs));
}

function pinnedProject(pinnedDir, spec) {
  const pins = JSON.parse(fs.readFileSync(path.join(REPO, "scripts/benchmarks/corpus.json"), "utf8"));
  const { commit, include } = pins.find(({ id }) => id === spec.id);
  const root = path.resolve(pinnedDir, spec.id);
  if (git(root, "rev-parse", "HEAD") !== commit || git(root, "status", "--porcelain", "--untracked-files=all")) {
    throw new Error(`${spec.id} must be a clean checkout of the commit in scripts/benchmarks/corpus.json.`);
  }
  const files = trackedSources(root, ".").filter((file) => include.some((glob) => path.posix.matchesGlob(file, glob)));
  return { ...spec, root, commit, files };
}

/** Python scenarios of this repository, plus the pinned projects when given. */
export function projects(pinnedDir) {
  const pinned = pinnedDir ? PINNED.map((spec) => pinnedProject(pinnedDir, spec)) : [];
  return [...pinned, ...fixtures()].sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)));
}

function request(project) {
  const texts = project.files.map((file) => [file, fs.readFileSync(path.join(project.root, file), "utf8")]);
  const files = Object.fromEntries(
    texts.map(([file, text]) => [file, text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n")]),
  );
  return { files, roots: project.roots, package: project.package, aside: project.aside, program: project.program };
}

// The interpreter that judges ignores the variables and packages of this user.
const command = (script) => ["-E", "-s", "-B", fileURLToPath(new URL(script, import.meta.url))];
const MOST_CHECKS = 4;
const FILES_PER_CHECK = 6;
const OUTPUT_LIMIT = 1024 * 1024 * 1024;

/** The answers of the judge for one project. */
export function collect(project) {
  const run = spawnSync("python3", command("collect.py"), {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: OUTPUT_LIMIT,
    input: JSON.stringify(request(project)),
  });
  if (run.error) throw run.error;
  if (run.status) throw new Error(`The Python judge failed for ${project.id}:\n${run.stderr}`);
  return JSON.parse(run.stdout);
}

/** Starts one process that applies renames to a copy of a project, one at a time, and says what breaks. */
function startCheck(project) {
  const child = spawn("python3", command("rename_check.py"), { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  let waiting;
  let rest = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    for (const line of lines) waiting.resolve(JSON.parse(line));
  });
  const closed = new Promise((resolve) => child.on("close", resolve));
  void closed.then(() => waiting?.reject(new Error(`The rename check of ${project.id} stopped.`)));
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  send(request(project));
  return {
    check(rename) {
      return new Promise((resolve, reject) => {
        waiting = { resolve, reject };
        send(rename);
      });
    },
    end() {
      child.stdin.end();
      return closed;
    },
  };
}

/** Checks renames of a project, in several processes if it is large, because each check takes up to seconds. */
export function createRenameCheck(project) {
  const count = project.commit ? Math.min(MOST_CHECKS, Math.ceil(project.files.length / FILES_PER_CHECK)) : 1;
  const idle = Array.from({ length: count }, () => ({ process: undefined }));
  const queue = [];
  async function work(place) {
    while (queue.length) {
      const { rename, resolve, reject } = queue.shift();
      place.process ??= startCheck(project);
      try {
        const { last, ...answer } = await place.process.check(rename);
        resolve(answer);
        if (!last) continue;
        await place.process.end();
      } catch (error) {
        reject(error);
      }
      place.process = undefined;
    }
    idle.push(place);
  }
  function submit(rename) {
    return new Promise((resolve, reject) => {
      queue.push({ rename, resolve, reject });
      if (idle.length) void work(idle.pop());
    });
  }
  return {
    async choices(data) {
      let declarations = data.declarations;
      if (project.commit) {
        const sites = new Map(data.sites.map((site) => [positionKey(site.at), site]));
        declarations = [
          ...sample(
            declarations.map(({ at }) => sites.get(positionKey(at))),
            data.files,
          ),
        ];
      }
      const { candidates } = await submit({ candidates: declarations.map(({ at }) => at) });
      return (_decl, key) => candidates[key] ?? {};
    },
    check: (at, name, next, edits) => submit({ at, name, next, edits }),
    checkGroup: (group) => submit({ group }),
    dispose: () => Promise.all(idle.map(({ process }) => process?.end())),
  };
}

/** A new name that stays private, mangled or public like the old one. */
export function renamed(name, pick) {
  // A test keeps the prefix by which pytest and unittest find it.
  const [, before, bare, after] = /^(_*(?:test_(?!_)|Test(?=\p{Lu}))?)(.*?)(_*)$/u.exec(name);
  return before + pick(bare) + after;
}
