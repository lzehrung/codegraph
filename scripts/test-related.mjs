import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
const base = git("merge-base", "HEAD", "origin/main").trim();
const tracked = git("diff", "--name-only", "--no-renames", "-z", base, "--");
const untracked = git("ls-files", "--others", "--exclude-standard", "-z");
const files = (tracked + untracked)
  .split("\0")
  .filter(Boolean)
  .map((file) => path.resolve(root, file));

if (files.length) {
  const vitest = path.join(root, "node_modules", "vitest", "vitest.mjs");
  const result = spawnSync(process.execPath, [vitest, "related", "--run", ...files], {
    cwd: root,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
