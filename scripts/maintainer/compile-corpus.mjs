#!/usr/bin/env node
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn as nodeSpawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { ANSWER_LIMIT, ORACLE_FILE, SKIPPED_ROOT, parseAnswer, sourceFiles } from "../accuracy/go/schema.mjs";

// Compiles a third-party corpus tree inside a sealed container. The host never builds, checks or runs the
// project. `go-run` also runs one, and is only for programs that scripts/accuracy/combos generates.
// Exit codes: 0 compiled, 1 compile failed, 2 bad usage, 3 environment failure.

export const USAGE =
  "Usage: npm run corpus:compile -- <go|rust|go-answers|go-run> <tree> [comma-separated tags for go-answers]";
export const EXIT = { compiled: 0, failed: 1, usage: 2, environment: 3 };

// Pinned by digest so a moved tag never changes the toolchain that checks a corpus.
export const IMAGES = {
  go: "golang@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e",
  rust: "rust@sha256:0b0ea86881537b3f645aace7e8e39556289f8787db057317c8d4978548213b9e",
};

// The offline Roslyn judge ships with the SDK. It needs neither a dependency
// volume nor MSBuild evaluation of the corpus.
export const CSHARP_IMAGE =
  "mcr.microsoft.com/dotnet/sdk@sha256:20ea3ff66cb468380b277c332b64cf816a385e44179a11f43fbd9385de4b0f60";

// Official rustc, rust-src and rust-analyzer 1.100.0 on Linux/amd64.
export const RUST_JUDGE_IMAGE = "sha256:cb274662351f45d3a8c5de1072191cbc854c09e0faa57e30123900423e1dc41b";
export const JVM_IMAGE = "eclipse-temurin@sha256:db5cc6341a1d7bc40cdb51e1f0d9824f3bb2cc8107d29da421dc4df7d11f05f1";

const KINDS = {
  go: {
    lockFiles: ["go.mod", "go.sum", "go.work", "go.work.sum"],
    env: [
      "GOMODCACHE=/deps/mod",
      "GOCACHE=/work/cache",
      "GOTOOLCHAIN=local",
      "GOTELEMETRY=off",
      "CGO_ENABLED=0",
      "GOFLAGS=-mod=readonly",
    ],
    // go mod download checks every module against go.sum and runs no project code.
    fetch: "go mod download",
    build: "go build ./... && go vet ./...",
  },
  rust: {
    lockFiles: ["Cargo.lock"],
    env: ["CARGO_HOME=/deps/cargo", "CARGO_TARGET_DIR=/work/target"],
    // cargo fetch --locked refuses a lock file that needs changes and runs no build script.
    fetch: "cargo fetch --locked --quiet",
    build: "cargo check --locked --offline --workspace --lib --bins --tests --examples --quiet",
  },
};

const MARKER = "/deps/.complete";
const UNPACK = "mkdir /work/src && tar -x -C /work/src && cd /work/src";
const COMPILE_TIMEOUT_MS = 30 * 60 * 1000;
const OUTPUT_LIMIT = 256 * 1024;
// docker itself uses this status when it cannot start a container.
const DOCKER_ERROR_STATUS = 125;

const ORACLE_DIR = fileURLToPath(new URL("../accuracy/go/", import.meta.url));
const ANSWER_ENV = ["GOWORK=off", "GOPATH=/work/gopath", "GOPROXY=https://proxy.golang.org", "GOSUMDB=sum.golang.org"];
// Archive only go.sum for a networked answer fetch. An empty module and explicitly
// locked versions avoid loading any of the project's manifests or source.
const FETCH_ANSWERS = `${UNPACK} && printf 'module example.invalid/locked-fetch\\n\\ngo 1.27.0\\n' > go.mod &&
  awk '{sub(/\\/go\\.mod$/, "", $2); print $1 "@" $2}' go.sum | sort -u | xargs -r go mod download`;

function answerArchive(tree) {
  const files = sourceFiles(tree);
  const sum = path.join(tree, "go.sum");
  const locks = fs.existsSync(sum) ? fs.readFileSync(sum, "utf8").trim() : "";
  const locked = /^[A-Za-z0-9][A-Za-z0-9./_~+-]* v[0-9][A-Za-z0-9.+-]*(?:\/go\.mod)? h1:[A-Za-z0-9+/]{43}=$/;
  if (locks && !locks.split(/\r?\n/).every((line) => locked.test(line))) throw new Error("Malformed go.sum.");
  return {
    files,
    archive: [...archiveArgs(tree), "-C", ORACLE_DIR, `./${ORACLE_FILE}`],
    fetch: locks ? ["-C", tree, "-cf", "-", "./go.sum"] : null,
  };
}

// The container is the only boundary: every run drops capabilities, runs as a non-root user on a read-only root
// and keeps its scratch in memory, with bounded memory, processes and CPUs.
const SEALED = [
  "--rm",
  "-i",
  "--user",
  "1000:1000",
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
  "--pids-limit",
  "1024",
  "--cpus",
  "6",
  "--read-only",
  "--tmpfs",
  "/tmp:exec,mode=1777,size=2g",
  "--tmpfs",
  "/work:exec,mode=1777,size=6g",
  "-e",
  "HOME=/tmp",
];

function envArgs(kind) {
  return (KINDS[kind]?.env ?? []).flatMap((entry) => ["-e", entry]);
}

// Volume names carry the image digest and a hash of the lock files, so changed dependencies never reuse a volume.
export function volumeName(kind, tree) {
  const hash = createHash("sha256");
  for (const name of KINDS[kind].lockFiles) {
    const file = path.join(tree, name);
    if (!fs.existsSync(file)) continue;
    const content = fs.readFileSync(file);
    hash.update(`${name}\0${content.length}\0`).update(content);
  }
  const image = IMAGES[kind].split("sha256:")[1].slice(0, 12);
  return `codegraph-corpus-${kind}-${image}-${hash.digest("hex").slice(0, 16)}`;
}

function archiveArgs(tree) {
  // Naming the kept entries avoids tar exclude patterns, which differ between bsdtar and GNU tar.
  const entries = fs.readdirSync(tree).filter((name) => !SKIPPED_ROOT.has(name));
  return ["-C", tree, "-cf", "-", ...entries.map((name) => `./${name}`)];
}

// Runs one child to its end. Never rejects: a missing executable is reported as `error`.
function execute(spawn, command, args, { input, signal, answerLimit } = {}) {
  return new Promise((resolve) => {
    let output = "";
    let truncated = false;
    let answer = "";
    let answerBytes = 0;
    let overflow = false;
    let settled = false;
    const collect = (chunk) => {
      if (output.length >= OUTPUT_LIMIT) {
        truncated = true;
        return;
      }
      output += chunk;
    };
    const child = spawn(command, args, { windowsHide: true, stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
    const settle = (result) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      resolve({ ...result, answer, overflow, output: truncated ? `${output}\n[output truncated]` : output });
    };
    const abort = () => child.kill();
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      if (!answerLimit) {
        collect(chunk);
      } else if (!overflow) {
        answerBytes += Buffer.byteLength(chunk);
        overflow = answerBytes > answerLimit;
        if (!overflow) answer += chunk;
      }
    });
    child.stderr.setEncoding("utf8").on("data", collect);
    child.once("error", (error) => settle({ status: undefined, error }));
    child.once("close", (status) => settle({ status }));
    if (input) {
      child.stdin.on("error", () => {});
      input.stdout.pipe(child.stdin);
    }
  });
}

// Streams the tree as a tar archive into one docker command's stdin.
async function runWithTree(spawn, archiveArgs, command, args, options) {
  const archive = spawn("tar", archiveArgs, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let archiveError = "";
  archive.stderr.setEncoding("utf8").on("data", (chunk) => (archiveError += chunk));
  const archived = new Promise((resolve) => {
    archive.once("error", (error) => resolve(`tar could not start: ${error.message}`));
    archive.once("close", (status) => resolve(status ? `tar failed (exit ${status}): ${archiveError.trim()}` : ""));
  });
  const result = await execute(spawn, command, args, { ...options, input: archive });
  const archiveFailure = await archived;
  return { ...result, archiveFailure };
}

function dockerFailure(result) {
  if (result.error) return `docker could not start: ${result.error.message}`;
  if (result.status === DOCKER_ERROR_STATUS) return `docker could not start the container: ${result.output.trim()}`;
  return "";
}

// One sealed container run, bounded in time. Stopping it kills the container, not only the docker client.
async function runSealed(spawn, request) {
  const { archive, image, kind, mount, network, script, signal, timeoutMs, docker, answerLimit, extraEnv } = request;
  const memory = request.memory ?? "8g";
  const name = `codegraph-corpus-${randomBytes(6).toString("hex")}`;
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(new Error("timed out")), timeoutMs);
  const interrupt = () => limit.abort(new Error("interrupted"));
  signal?.addEventListener("abort", interrupt, { once: true });
  limit.signal.addEventListener("abort", () => docker(["kill", name]), { once: true });
  const args = [
    "run",
    "--name",
    name,
    ...SEALED,
    "--memory",
    memory,
    "--memory-swap",
    memory,
    ...network,
    ...(mount ? ["-v", mount] : []),
    ...envArgs(kind),
    ...extraEnv.flatMap((entry) => ["-e", entry]),
    image,
    "sh",
    "-c",
    script,
  ];
  try {
    const options = { signal: limit.signal, answerLimit };
    const result = archive
      ? await runWithTree(spawn, archive, "docker", args, options)
      : await execute(spawn, "docker", args, options);
    return { ...result, stopped: limit.signal.aborted ? limit.signal.reason.message : "" };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", interrupt);
  }
}

export async function compileCsharp(input, judge, { signal } = {}) {
  input = path.resolve(input);
  judge = path.resolve(judge);
  const name = "request.json";
  const project = "Judge.csproj";
  const sources = fs.readdirSync(judge).filter((file) => file.endsWith(".cs"));
  for (const [dir, files] of [
    [input, [name]],
    [judge, [project, ...sources]],
  ]) {
    for (const file of files) {
      if (!/^[\w.]+$/.test(file)) throw new Error(`Invalid C# judge input filename: ${file}`);
      const stat = fs.lstatSync(path.join(dir, file));
      if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Not a regular C# judge input: ${file}`);
    }
  }
  const docker = (args) => execute(nodeSpawn, "docker", args);
  const result = await runSealed(nodeSpawn, {
    archive: ["-cf", "-", "-C", input, `./${name}`, "-C", judge, ...[project, ...sources].map((file) => `./${file}`)],
    image: CSHARP_IMAGE,
    kind: "csharp",
    memory: "3g",
    network: ["--network", "none", "--platform", "linux/amd64", "--pull", "never"],
    script: `${UNPACK} && dotnet build Judge.csproj --nologo -v quiet --disable-build-servers -o /work/judge >&2 &&
      dotnet /work/judge/Judge.dll request.json`,
    extraEnv: ["DOTNET_CLI_TELEMETRY_OPTOUT=1", "DOTNET_NOLOGO=1", "DOTNET_PROCESSOR_COUNT=4"],
    signal,
    timeoutMs: COMPILE_TIMEOUT_MS,
    docker,
    answerLimit: 64 * 1024 * 1024,
  });
  const failure = result.archiveFailure || dockerFailure(result) || result.stopped;
  if (failure) throw new Error(`C# sandbox: ${failure}\n${result.output}`);
  if (result.status !== 0) throw new Error(`C# judge failed (exit ${result.status}):\n${result.output}`);
  if (result.overflow) throw new Error("C# answer data exceeded its size limit.");
  return JSON.parse(result.answer);
}

export const CPP_JUDGE_IMAGE = "codegraph-cpp-judge:19.1.7";
const CPP_JUDGE_BUILD = `clang++ -std=c++17 -isystem /opt/clang-dev/usr/lib/llvm-19/include
  -isystem /usr/lib/llvm-19/include judge.cpp -L /usr/lib/llvm-19/lib -l:libclang-cpp.so.19.1 -lLLVM-19
  -o /work/judge`.replaceAll(/\s+/g, " ");
const SCORE_SOURCES = [
  "accuracy/cpp/score-container.mjs",
  "accuracy/cpp/views.mjs",
  "accuracy/csharp/packages.mjs",
  ...["answers", "breaks", "engine", "projects", "scorer", "view-scorer"].map((name) => `accuracy/shared/${name}.mjs`),
  "conform/engine-evidence.mjs",
].map((file) => `scripts/${file}`);
// Judges that also score a release in their container. `prepare` runs before renames are judged.
const JUDGES = {
  cpp: {
    title: "C/C++",
    image: CPP_JUDGE_IMAGE,
    release: "codegraph-cpp-release:3.17.0",
    sources: ["judge.cpp", "judge.py"],
    prepare: `${CPP_JUDGE_BUILD} && `,
    command: ["python3", "-B", "judge.py"],
  },
  ruby: {
    title: "Ruby",
    image: "codegraph-ruby-judge:3.4.13",
    release: "codegraph-ruby-release:3.18.0",
    sources: [
      ...["judge", "load", "census", "world", "blocks", "verdicts", "renames"].map((name) => `${name}.rb`),
      ...["bcrypt.rb", "bootsnap/setup.rb", "bundler/setup.rb"].map((file) => `stand-ins/${file}`),
    ],
    prepare: "",
    command: ["ruby", "judge.rb"],
  },
  php: {
    title: "PHP",
    image: "codegraph-php-judge:8.3.38",
    release: "codegraph-php-release:3.19.1",
    sources: ["judge", "census", "model", "runner", "loader", "observe", "stan", "renames"].map(
      (name) => `${name}.php`,
    ),
    prepare: "",
    command: ["php", "-d", "memory_limit=1024M", "-d", "display_errors=stderr", "judge.php"],
  },
  sql: {
    title: "SQL",
    image: "codegraph-sql-judge:17.12",
    release: "codegraph-sql-release:3.18.0",
    sources: ["judge", "world", "postgres", "ddl", "body", "reader", "trees", "sqlite"].map((name) => `${name}.py`),
    prepare: "",
    command: ["python3", "-B", "judge.py"],
  },
  scss: {
    title: "Dart Sass",
    image: "codegraph-scss-judge:2.3.0",
    release: "codegraph-scss-release:3.19.0",
    sources: ["judge.mjs", "modules.mjs", "renames.mjs", "hook.dart", "instrument.mjs", "census.dart"],
    prepare: `sed -i 's/\\r$//' hook.dart instrument.mjs census.dart && sha256sum -c --status /opt/scss-sources && `,
    command: ["node", "judge.mjs"],
  },
  zig: {
    title: "Zig",
    image: "codegraph-zig-judge:0.17.1-r2",
    release: "codegraph-zig-release:3.19.0-r2",
    sources: ["census.zig", "judge.mjs", "lsp.mjs", "rename.mjs"],
    prepare: `test "$(sed 's/\\r$//' census.zig | sha256sum | cut -d' ' -f1)" = "$(cat /opt/census.digest)" && `,
    command: ["node", "judge.mjs"],
  },
  swift: {
    title: "Swift",
    image: "codegraph-swift-judge:6.4.4",
    release: "codegraph-swift-release:3.19.0",
    sources: ["index.cpp", "census.swift", "compile.mjs", "model.mjs", "renames.mjs", "judge.mjs"],
    prepare: `sed -i 's/\\r$//' census.swift index.cpp && sha256sum -c --status /opt/swift-sources && `,
    command: ["node", "judge.mjs"],
  },
  terraform: {
    title: "Terraform",
    image: "codegraph-terraform-judge:1.17.3",
    release: "codegraph-terraform-release:3.18.1",
    // The image holds the built judge, which names the text that it was built from.
    sources: ["judge", "names", "check", "renames"].map((name) => `${name}.go`),
    prepare: "",
    command: ["terraform-judge", "judge.go"],
  },
};

/** The files that decide what a judge answers. */
export const judgeSources = (language) => JUDGES[language].sources;

async function runJudged(language, input, judge, { signal, score = false, renames = true } = {}) {
  const { title, image, release, sources, prepare, command } = JUDGES[language];
  const repo = fileURLToPath(new URL("../..", import.meta.url));
  const scripts = score ? SCORE_SOURCES : [];
  for (const [dir, files] of [
    [input, ["request.json"]],
    [judge, sources],
    [repo, scripts],
  ]) {
    for (const file of files) {
      const stat = fs.lstatSync(path.join(dir, file));
      if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Not a regular ${title} judge input: ${file}`);
    }
  }
  const result = await runSealed(nodeSpawn, {
    archive: [
      ...["-cf", "-", "-C", input, "./request.json", "-C", judge, ...sources],
      // A folder without files after it is an error for tar.
      ...(score ? ["-C", repo, ...scripts] : []),
    ],
    image: score ? release : image,
    kind: `${language}-judge`,
    memory: "6g",
    network: ["--network", "none", "--platform", "linux/amd64", "--pull", "never"],
    script: `${UNPACK} && ${renames ? prepare : ""}${
      score ? `node scripts/accuracy/cpp/score-container.mjs ${command.join(" ")}` : command.join(" ")
    }`,
    extraEnv: [],
    signal,
    timeoutMs: COMPILE_TIMEOUT_MS,
    docker: (args) => execute(nodeSpawn, "docker", args),
    answerLimit: 64 * 1024 * 1024,
  });
  const failure = result.archiveFailure || dockerFailure(result) || result.stopped;
  if (failure) throw new Error(`${title} sandbox: ${failure}\n${result.output}`);
  if (result.status !== 0) throw new Error(`${title} judge failed (exit ${result.status}):\n${result.output}`);
  if (result.overflow) throw new Error(`${title} answer data exceeded its size limit.`);
  if (process.env.JUDGE_LOG) fs.appendFileSync(process.env.JUDGE_LOG, result.output);
  return JSON.parse(result.answer);
}

export const compileCppJudge = (input, judge, options) => runJudged("cpp", input, judge, options);
export const scoreCppRelease = (input, judge, options) => runJudged("cpp", input, judge, { ...options, score: true });
export const runRubyJudge = (input, judge, options) => runJudged("ruby", input, judge, options);
export const scoreRubyRelease = (input, judge, options) => runJudged("ruby", input, judge, { ...options, score: true });
export const runPhpJudge = (input, judge, options) => runJudged("php", input, judge, options);
export const scorePhpRelease = (input, judge, options) => runJudged("php", input, judge, { ...options, score: true });
export const runSqlJudge = (input, judge, options) => runJudged("sql", input, judge, options);
export const scoreSqlRelease = (input, judge, options) => runJudged("sql", input, judge, { ...options, score: true });
export const runScssJudge = (input, judge, options) => runJudged("scss", input, judge, options);
export const scoreScssRelease = (input, judge, options) => runJudged("scss", input, judge, { ...options, score: true });
export const runZigJudge = (input, judge, options) => runJudged("zig", input, judge, options);
export const scoreZigRelease = (input, judge, options) => runJudged("zig", input, judge, { ...options, score: true });
export const runSwiftJudge = (input, judge, options) => runJudged("swift", input, judge, options);
export const scoreSwiftRelease = (input, judge, options) =>
  runJudged("swift", input, judge, { ...options, score: true });
export const runTerraformJudge = (input, judge, options) => runJudged("terraform", input, judge, options);
export const scoreTerraformRelease = (input, judge, options) =>
  runJudged("terraform", input, judge, { ...options, score: true });

export async function compileRustJudge(input, judge, { signal } = {}) {
  const sources = ["model.py", "bindings.py", "renames.py", "judge.py"];
  for (const [dir, files] of [
    [input, ["request.json"]],
    [judge, sources],
  ]) {
    for (const file of files) {
      const stat = fs.lstatSync(path.join(dir, file));
      if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Not a regular Rust judge input: ${file}`);
    }
  }
  const result = await runSealed(nodeSpawn, {
    archive: ["-cf", "-", "-C", input, "./request.json", "-C", judge, ...sources.map((file) => `./${file}`)],
    image: RUST_JUDGE_IMAGE,
    kind: "rust-judge",
    memory: "3g",
    network: ["--network", "none", "--platform", "linux/amd64", "--pull", "never"],
    script: `${UNPACK} && python3 -B judge.py`,
    extraEnv: ["CARGO_HOME=/work/cargo", "CARGO_NET_OFFLINE=true", "RUSTUP_TOOLCHAIN=1.100.0"],
    signal,
    timeoutMs: COMPILE_TIMEOUT_MS,
    docker: (args) => execute(nodeSpawn, "docker", args),
    answerLimit: 64 * 1024 * 1024,
  });
  const failure = result.archiveFailure || dockerFailure(result) || result.stopped;
  if (failure) throw new Error(`Rust sandbox: ${failure}\n${result.output}`);
  if (result.status !== 0) throw new Error(`Rust judge failed (exit ${result.status}):\n${result.output}`);
  if (result.overflow) throw new Error("Rust answer data exceeded its size limit.");
  return JSON.parse(result.answer);
}

/** Run the independent JVM judge, with verified compiler jars and source as data. */
export async function compileJvm(input, judge, libraries, { signal } = {}) {
  const archive = ["-cf", "-"];
  function verifyFiles(root, directory, names) {
    for (const name of names) {
      if (!name || name === "." || name === ".." || /[\\/:\r\n\0]/.test(name)) {
        throw new Error("Invalid JVM judge input filename.");
      }
      const relative = `${directory}/${name}`;
      const stat = fs.lstatSync(path.join(root, relative));
      if (stat.isDirectory()) verifyFiles(root, relative, fs.readdirSync(path.join(root, relative)));
      else if (!stat.isFile() || stat.nlink !== 1) throw new Error("The JVM judge only accepts regular input files.");
    }
  }
  // Validated directories avoid exceeding Windows' argv limit on large batches.
  for (const directory of [input, libraries]) {
    const parent = path.dirname(directory);
    const base = path.basename(directory);
    verifyFiles(parent, ".", [base]);
    archive.push("-C", parent, `./${base}`);
  }
  const sources = ["JavaBindings.java", "KotlinBindings.kt", "judge.sh"];
  verifyFiles(judge, ".", sources);
  archive.push("-C", judge, ...sources);
  const result = await runSealed(nodeSpawn, {
    archive,
    image: JVM_IMAGE,
    kind: "jvm",
    memory: "4g",
    network: ["--network", "none", "--platform", "linux/amd64", "--pull", "never"],
    script: `${UNPACK} && sh judge.sh > /work/jvm-answers && gzip -1c /work/jvm-answers | base64 -w0`,
    extraEnv: [],
    signal,
    timeoutMs: 18 * 60 * 1000,
    docker: (args) => execute(nodeSpawn, "docker", args),
    answerLimit: 64 * 1024 * 1024,
  });
  const failure = result.archiveFailure || dockerFailure(result) || result.stopped;
  if (failure) throw new Error(`JVM sandbox: ${failure}\n${result.output}`);
  if (result.status !== 0) throw new Error(`JVM judge failed (exit ${result.status}):\n${result.output}`);
  if (result.overflow) throw new Error("JVM answer data exceeded its size limit.");
  return gunzipSync(Buffer.from(result.answer, "base64"), { maxOutputLength: 256 * 1024 * 1024 }).toString("utf8");
}

export async function compileCorpus(argv, deps = {}) {
  const {
    spawn = nodeSpawn,
    out = (text) => process.stdout.write(text),
    err = (text) => process.stderr.write(text),
    signal,
    now = Date.now,
    timeoutMs = COMPILE_TIMEOUT_MS,
    answerLimit = ANSWER_LIMIT,
  } = deps;
  const environmentFailure = (message) => {
    err(`${message}\n`);
    return EXIT.environment;
  };
  const [mode, treeArg, tagsArg = "", ...extra] = argv;
  const answers = mode === "go-answers";
  const runs = mode === "go-run";
  const kind = answers || runs ? "go" : mode;
  const tags = tagsArg ? tagsArg.split(",") : [];
  const validArgs = answers ? tags.every((tag) => /^[a-zA-Z0-9_.]+$/.test(tag)) : argv.length === 2;
  if (!Object.hasOwn(KINDS, kind ?? "") || !treeArg || extra.length || !validArgs) {
    err(`${USAGE}\n`);
    return EXIT.usage;
  }
  const tree = path.resolve(treeArg);
  if (!fs.existsSync(tree) || !fs.statSync(tree).isDirectory()) {
    err(`${USAGE}\nNot a directory: ${tree}\n`);
    return EXIT.usage;
  }
  const started = now();
  let answerInput;
  if (answers) {
    try {
      if (!fs.lstatSync(tree).isDirectory()) throw new Error("The answer tree must not be a link.");
      answerInput = answerArchive(tree);
    } catch (error) {
      err(`${error.message}\n`);
      return EXIT.usage;
    }
  }
  const status = answers || runs ? err : out;
  const image = IMAGES[kind];
  const spec = KINDS[kind];
  const docker = (args, options) => execute(spawn, "docker", args, options);
  const sealed = (mount, network, script, archive, limit) =>
    runSealed(spawn, {
      archive,
      image,
      kind,
      mount,
      network,
      script,
      signal,
      timeoutMs,
      docker,
      answerLimit: limit,
      extraEnv: answers ? ANSWER_ENV : [],
    });
  const daemon = await docker(["version", "--format", "{{.Server.Version}}"]);
  if (daemon.error?.code === "ENOENT")
    return environmentFailure("Docker is not installed or not on PATH. Nothing was built; there is no local fallback.");
  if (daemon.error || daemon.status)
    return environmentFailure(
      `Docker is not running or not reachable. Nothing was built; there is no local fallback.\n${daemon.output.trim()}`,
    );

  if ((await docker(["image", "inspect", "--format", "{{.Id}}", image])).status) {
    status(`Pulling ${image}\n`);
    const pulled = await docker(["pull", "--quiet", image]);
    if (pulled.status) return environmentFailure(`Could not pull ${image}:\n${pulled.output.trim()}`);
  }

  const volume = `${volumeName(kind, tree)}${answers ? "-answers-v1" : ""}`;
  // A run that never reached its completion marker (interrupted or failed) leaves a partial volume; start it over.
  const reusable = async () => {
    if ((await docker(["volume", "inspect", volume])).status) return false;
    const marked = await docker([
      "run",
      "--rm",
      "--network",
      "none",
      "--user",
      "1000:1000",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--read-only",
      "-v",
      `${volume}:/deps:ro`,
      image,
      "test",
      "-f",
      MARKER,
    ]);
    if (marked.status === 0) return true;
    await docker(["volume", "rm", volume]);
    return false;
  };
  const download = async () => {
    status(`Dependencies: downloading into ${volume}\n`);
    const discard = () => docker(["volume", "rm", volume]);
    const created = await docker(["volume", "create", volume]);
    if (created.status || created.error)
      return environmentFailure(`Could not create volume ${volume}: ${created.output.trim()}`);
    // A new volume is root-owned and the downloader is not, so open it once before the download.
    const opened = await docker([
      "run",
      "--rm",
      "--user",
      "0",
      "--network",
      "none",
      "--cap-drop",
      "ALL",
      "--read-only",
      "-v",
      `${volume}:/deps`,
      image,
      "chmod",
      "1777",
      "/deps",
    ]);
    if (opened.status || opened.error) {
      await discard();
      return environmentFailure(`Could not prepare volume ${volume}: ${opened.output.trim()}`);
    }
    // The only container with network access runs the fetch command and writes the marker: no project code.
    let fetched;
    if (answers) {
      const network = answerInput.fetch ? [] : ["--network", "none"];
      const prepare = answerInput.fetch ? `${FETCH_ANSWERS} && touch ${MARKER}` : `touch ${MARKER}`;
      fetched = await sealed(`${volume}:/deps`, network, prepare, answerInput.fetch);
    } else {
      fetched = await sealed(`${volume}:/deps`, [], `${UNPACK} && ${spec.fetch} && touch ${MARKER}`, archiveArgs(tree));
    }
    const failure = fetched.archiveFailure || dockerFailure(fetched);
    if (failure || fetched.status || fetched.stopped) {
      await discard();
      const reason = failure || fetched.stopped || fetched.output.trim();
      return environmentFailure(
        `Dependency download failed (lock file mismatch, no network, or an unreachable registry).\n${reason}`,
      );
    }
    return EXIT.compiled;
  };

  if (!(await reusable())) {
    const downloaded = await download();
    if (downloaded !== EXIT.compiled) return downloaded;
  } else status(`Dependencies: reusing ${volume}\n`);

  // No network and no mount except the dependency volume, which the project cannot change.
  let command = `${UNPACK} && ${runs ? "go run ./driver" : spec.build}`;
  if (answers) {
    command = `${UNPACK} && mv ${ORACLE_FILE} /work/oracle.go &&
       GO111MODULE=off go build -o /work/go-truth /work/oracle.go &&
       GOPROXY=off /work/go-truth '${tags.join(",")}'`;
  }
  const archive = answers ? answerInput.archive : archiveArgs(tree);
  const built = await sealed(
    `${volume}:/deps:ro`,
    ["--network", "none"],
    command,
    archive,
    answers || runs ? answerLimit : undefined,
  );
  const failure = built.archiveFailure || dockerFailure(built);
  if (failure) return environmentFailure(failure);
  const seconds = ((now() - started) / 1000).toFixed(1);
  if (built.stopped) {
    err(`${built.output}\nCompile stopped (${built.stopped}) after ${seconds}s.\n`);
    return EXIT.failed;
  }
  if (built.status) {
    err(`${built.output}\nCompile failed (exit ${built.status}) after ${seconds}s.\n`);
    return EXIT.failed;
  }
  if (built.overflow) {
    err("Go answer data exceeded its size limit.\n");
    return EXIT.failed;
  }
  if (runs) {
    out(built.answer);
    return EXIT.compiled;
  }
  if (answers) {
    try {
      parseAnswer(built.answer, answerInput.files, tags);
    } catch (error) {
      err(`${error instanceof SyntaxError ? "Invalid Go answer JSON." : error.message}\n`);
      return EXIT.failed;
    }
    if (built.output) err(built.output);
    out(built.answer);
    return EXIT.compiled;
  }
  out(`${built.output}Compiled ${kind} tree in ${seconds}s.\n`);
  return EXIT.compiled;
}

async function main() {
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    process.exitCode = await compileCorpus(process.argv.slice(2), { signal: interrupt.signal });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = EXIT.environment;
  });
}
