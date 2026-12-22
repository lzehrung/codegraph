import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function exampleEnvironment(scratch) {
  const env = {
    CODEGRAPH_NO_UPDATE_CHECK: "1",
    DO_NOT_TRACK: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(scratch, "gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
    GIT_CEILING_DIRECTORIES: scratch,
  };
  // PATH locates Git and Python; SystemRoot is required by Windows executables.
  for (const key of ["PATH", "SystemRoot"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  for (const key of [
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_DIRS",
    "XDG_CONFIG_HOME",
    "XDG_DATA_DIRS",
    "XDG_DATA_HOME",
    "XDG_RUNTIME_DIR",
    "XDG_STATE_HOME",
    "TEMP",
    "TMP",
    "TMPDIR",
  ]) {
    env[key] = scratch;
  }
  return env;
}

export function runExampleNode(args, scratch, variables = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd: scratch,
    env: Object.assign(exampleEnvironment(scratch), variables),
    encoding: "utf8",
    windowsHide: true,
  });
  // Child diagnostics can contain private paths or values; never echo them.
  if (result.error || result.status !== 0) throw new Error("Example Node process failed.", { cause: result.error });
  return result.stdout;
}

/**
 * Starts a Node child with the example environment and resolves with its exit status and stdout. Stderr is discarded
 * unread because it can contain private paths or values. The caller decides which statuses are acceptable.
 */
export function spawnExampleNode(args, scratch, { cwd = scratch, variables = {}, timeoutMs = 120_000 } = {}) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const child = spawn(process.execPath, args, {
    cwd,
    env: Object.assign(exampleEnvironment(scratch), variables),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const chunks = [];
  const timer = setTimeout(() => child.kill(), timeoutMs);
  child.stdout.on("data", (chunk) => chunks.push(chunk));
  child.stderr.resume();
  child.on("error", (error) => {
    clearTimeout(timer);
    reject(new Error("Example Node process failed.", { cause: error }));
  });
  child.on("close", (status) => {
    clearTimeout(timer);
    resolve({ status, stdout: Buffer.concat(chunks).toString("utf8") });
  });
  return promise;
}

/** Runs Git in a scratch repository with the example environment plus `variables` (for example a commit identity). */
export function runExampleGit(args, cwd, scratch, variables = {}) {
  return execFileSync("git", args, {
    cwd,
    env: Object.assign(exampleEnvironment(scratch), variables),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function assertFixtureName(name) {
  if (!name.startsWith("tests/") || name.includes("\\") || path.posix.normalize(name) !== name) {
    throw new Error("Expected a repository-relative fixture path under tests/.");
  }
}

function readCommittedBlob(root, scratch, object) {
  return execFileSync("git", ["--no-replace-objects", "-C", root, "cat-file", "blob", object], {
    cwd: scratch,
    env: exampleEnvironment(scratch),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function writeFileUnder(directory, file, content) {
  const relative = path.relative(directory, file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Fixture copy left its destination.");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

export function copyCommittedFixture(root, scratch, name) {
  assertFixtureName(name);
  // Read the blob, not the working tree or index: modified, staged and untracked bytes are not inputs.
  const content = readCommittedBlob(root, scratch, `HEAD:${name}`);
  const file = path.join(scratch, name);
  writeFileUnder(scratch, file, content);
  return file;
}

/**
 * Copies every committed file under a fixture directory into `destination` (inside `scratch`), keeping paths relative
 * to that directory. Only regular files are copied; a link or submodule entry fails the copy.
 */
export function copyCommittedTree(root, scratch, name, destination) {
  assertFixtureName(name);
  const listing = execFileSync(
    "git",
    ["--no-replace-objects", "-C", root, "ls-tree", "-r", "-z", "--full-tree", "HEAD", "--", name],
    {
      cwd: scratch,
      env: exampleEnvironment(scratch),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const prefix = `${name}/`;
  const files = [];
  for (const record of listing.split("\0").filter(Boolean)) {
    const match = /^(100644|100755) blob ([0-9a-f]{40,64})\t(.+)$/u.exec(record);
    if (!match || !match[3].startsWith(prefix))
      throw new Error("Expected only regular committed files in the fixture.");
    files.push({ object: match[2], relative: match[3].slice(prefix.length) });
  }
  if (!files.length) throw new Error("The committed fixture directory has no files.");
  const base = path.resolve(destination);
  for (const { object, relative } of files) {
    writeFileUnder(base, path.join(base, ...relative.split("/")), readCommittedBlob(root, scratch, object));
  }
  return base;
}
