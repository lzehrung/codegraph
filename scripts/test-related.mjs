import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createVitest } from "vitest/node";
import { nativeRequiredEnv, nativeRequiredSuites, requireNativeForTests } from "./run-native-required-tests.mjs";
import { selectAffectedTests } from "./test-related-lib.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
const paths = (output) => output.split("\0").filter(Boolean);

function readFile(file) {
  try {
    return readFileSync(path.join(root, file), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function main(args) {
  const dryRun = args[0] === "--dry-run";
  const skipFull = args[0] === "--skip-full";
  if (args.length > Number(dryRun || skipFull)) {
    throw new Error("Usage: node scripts/test-related.mjs [--dry-run | --skip-full]");
  }

  const base = git("merge-base", "HEAD", "origin/main").trim();
  const tracked = git("diff", "--name-only", "--no-renames", "-z", base, "--");
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z");
  const changedFiles = paths(tracked + untracked);
  if (!changedFiles.length) {
    console.log("[codegraph] No changes since the merge base with origin/main.");
    return;
  }

  const vitest = await createVitest("test", { root, run: true, watch: false, env: nativeRequiredEnv });
  try {
    const specs = await vitest.globTestSpecifications();
    const testFiles = specs.map(({ moduleId }) => path.relative(root, moduleId).replaceAll("\\", "/"));
    const { full, selected } = selectAffectedTests({
      changedFiles,
      files: paths(git("ls-files", "--cached", "-z") + untracked),
      testFiles,
      readFile,
      readBaseManifest(file) {
        if (git("ls-tree", "--name-only", "-z", base, "--", file)) return git("show", `${base}:${file}`);
      },
    });

    console.log(`[codegraph] Selected ${selected.size} Vitest files${full ? " (full run)" : ""}.`);
    for (const file of [...selected.keys()].sort()) console.log(`  ${file} -- ${selected.get(file)}`);
    if (dryRun || (!full && !selected.size)) return;
    if (full && skipFull) {
      console.log("[codegraph] Skipped the full run. CI runs every suite on the pull request.");
      return;
    }
    if (full || nativeRequiredSuites.some((file) => selected.has(file))) await requireNativeForTests();
    if (full) {
      await vitest.start();
    } else {
      await vitest.standalone();
      await vitest.runTestSpecifications(specs.filter((_, index) => selected.has(testFiles[index])));
    }
  } finally {
    await vitest.close();
  }
}

await main(process.argv.slice(2));
