#!/usr/bin/env node
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn as nodeSpawn } from "node:child_process";
import { pathToFileURL } from "node:url";

// Compiles a third-party corpus tree inside a sealed container. The host never builds, checks or runs the
// project. Exit codes: 0 compiled, 1 compile failed, 2 bad usage, 3 environment failure.

export const USAGE = "Usage: npm run corpus:compile -- <go|rust> <tree>";
export const EXIT = { compiled: 0, failed: 1, usage: 2, environment: 3 };

// Pinned by digest so a moved tag never changes the toolchain that checks a corpus.
export const IMAGES = {
  go: "golang@sha256:d545147393d9f53226bb60624f0f53a6173493c9d3eb456ec800e15b9152036e",
  rust: "rust@sha256:0b0ea86881537b3f645aace7e8e39556289f8787db057317c8d4978548213b9e",
};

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
// Top-level entries that never go into the sandbox. Naming the kept entries avoids tar exclude patterns, which
// bsdtar and GNU tar match differently at depth.
const SKIPPED = new Set([".git", "target", ".codegraph"]);
const COMPILE_TIMEOUT_MS = 30 * 60 * 1000;
const OUTPUT_LIMIT = 256 * 1024;
// docker itself uses this status when it cannot start a container.
const DOCKER_ERROR_STATUS = 125;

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
  "--memory",
  "8g",
  "--memory-swap",
  "8g",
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
  return KINDS[kind].env.flatMap((entry) => ["-e", entry]);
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
  const entries = fs.readdirSync(tree).filter((name) => !SKIPPED.has(name));
  return ["-C", tree, "-cf", "-", ...entries.map((name) => `./${name}`)];
}

// Runs one child to its end. Never rejects: a missing executable is reported as `error`.
function execute(spawn, command, args, { input, signal } = {}) {
  return new Promise((resolve) => {
    let output = "";
    let truncated = false;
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
      resolve({ ...result, output: truncated ? `${output}\n[output truncated]` : output });
    };
    const abort = () => child.kill();
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.setEncoding("utf8").on("data", collect);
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
async function runWithTree(spawn, tree, command, args, options) {
  const archive = spawn("tar", archiveArgs(tree), { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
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
  const { tree, image, kind, mount, network, script, signal, timeoutMs, docker } = request;
  const name = `codegraph-corpus-${randomBytes(6).toString("hex")}`;
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(new Error("timed out")), timeoutMs);
  const interrupt = () => limit.abort(new Error("interrupted"));
  signal?.addEventListener("abort", interrupt, { once: true });
  limit.signal.addEventListener("abort", () => docker(["kill", name]), { once: true });
  const args = ["run", "--name", name, ...SEALED, ...network, "-v", mount, ...envArgs(kind), image, "sh", "-c", script];
  try {
    const result = await runWithTree(spawn, tree, "docker", args, { signal: limit.signal });
    return { ...result, stopped: limit.signal.aborted ? limit.signal.reason.message : "" };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", interrupt);
  }
}

export async function compileCorpus(argv, deps = {}) {
  const {
    spawn = nodeSpawn,
    out = (text) => process.stdout.write(text),
    err = (text) => process.stderr.write(text),
    signal,
    now = Date.now,
    timeoutMs = COMPILE_TIMEOUT_MS,
  } = deps;
  const environmentFailure = (message) => {
    err(`${message}\n`);
    return EXIT.environment;
  };
  const [kind, treeArg, ...extra] = argv;
  if (!Object.hasOwn(KINDS, kind ?? "") || !treeArg || extra.length) {
    err(`${USAGE}\n`);
    return EXIT.usage;
  }
  const tree = path.resolve(treeArg);
  if (!fs.existsSync(tree) || !fs.statSync(tree).isDirectory()) {
    err(`${USAGE}\nNot a directory: ${tree}\n`);
    return EXIT.usage;
  }
  const started = now();
  const image = IMAGES[kind];
  const spec = KINDS[kind];
  const docker = (args, options) => execute(spawn, "docker", args, options);
  const sealed = (mount, network, script) =>
    runSealed(spawn, { tree, image, kind, mount, network, script, signal, timeoutMs, docker });

  const daemon = await docker(["version", "--format", "{{.Server.Version}}"]);
  if (daemon.error?.code === "ENOENT")
    return environmentFailure("Docker is not installed or not on PATH. Nothing was built; there is no local fallback.");
  if (daemon.error || daemon.status)
    return environmentFailure(
      `Docker is not running or not reachable. Nothing was built; there is no local fallback.\n${daemon.output.trim()}`,
    );

  if ((await docker(["image", "inspect", "--format", "{{.Id}}", image])).status) {
    out(`Pulling ${image}\n`);
    const pulled = await docker(["pull", "--quiet", image]);
    if (pulled.status) return environmentFailure(`Could not pull ${image}:\n${pulled.output.trim()}`);
  }

  const volume = volumeName(kind, tree);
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
    out(`Dependencies: downloading into ${volume}\n`);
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
    const fetched = await sealed(`${volume}:/deps`, [], `${UNPACK} && ${spec.fetch} && touch ${MARKER}`);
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
  } else out(`Dependencies: reusing ${volume}\n`);

  // No network and no mount except the dependency volume, which the project cannot change.
  const built = await sealed(`${volume}:/deps:ro`, ["--network", "none"], `${UNPACK} && ${spec.build}`);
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
