import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { discoverPinnedAnswerRoots, pinnedAnswerManifest } from "../answer-snapshot-lib.mjs";

const usage = "Usage: node scripts/benchmarks/create-pinned-corpora.mjs <dir>";

function git(args) {
  execFileSync("git", args, { stdio: "inherit", windowsHide: true });
}

function createPinnedCorpora(corpusDir) {
  const present = [];
  const missing = [];
  for (const corpus of pinnedAnswerManifest()) {
    const directory = path.join(corpusDir, corpus.directory ?? corpus.id);
    const checkout = fs.lstatSync(directory, { throwIfNoEntry: false });
    (checkout ? present : missing).push(corpus);
  }
  // Check all existing paths before fetching or writing anything.
  discoverPinnedAnswerRoots(corpusDir, "", present);
  if (missing.length) {
    const repos = path.join(corpusDir, ".repos");
    fs.mkdirSync(repos, { recursive: true });
    for (const corpus of missing) {
      const bare = path.join(repos, `${corpus.id}.git`);
      const directory = path.join(corpusDir, corpus.directory ?? corpus.id);
      if (!fs.lstatSync(bare, { throwIfNoEntry: false })) git(["init", "--bare", bare]);
      git(["--git-dir", bare, "fetch", "--depth=1", "--no-tags", corpus.url, corpus.commit]);
      git(["--git-dir", bare, "worktree", "add", "--detach", directory, corpus.commit]);
    }
    discoverPinnedAnswerRoots(corpusDir, "", missing);
  }
  console.log(
    `Pinned corpora: ${present.length + missing.length} present (${present.length} kept, ${missing.length} created).`,
  );
}

const [directory, ...extra] = process.argv.slice(2);
if (directory === "--help" || directory === "-h") {
  console.log(usage);
} else {
  try {
    if (!directory || directory.startsWith("-") || extra.length) throw new Error(usage);
    createPinnedCorpora(path.resolve(directory));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
