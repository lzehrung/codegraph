import { execFileSync, spawnSync } from "node:child_process";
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

export function copyCommittedFixture(root, scratch, name) {
  if (!name.startsWith("tests/") || name.includes("\\") || path.posix.normalize(name) !== name) {
    throw new Error("Expected a repository-relative fixture path under tests/.");
  }
  // Read the blob, not the working tree or index: modified, staged and untracked bytes are not inputs.
  const content = execFileSync("git", ["--no-replace-objects", "-C", root, "cat-file", "blob", `HEAD:${name}`], {
    cwd: scratch,
    env: exampleEnvironment(scratch),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const file = path.join(scratch, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}
