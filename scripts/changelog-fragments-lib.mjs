import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const CHANGELOG_SECTIONS = Object.freeze([
  "Breaking",
  "Added",
  "Changed",
  "Deprecated",
  "Removed",
  "Fixed",
  "Security",
  "Documentation",
  "Internal",
]);
export const CHANGELOG_FRAGMENT_DIRECTORY = "changes/unreleased";

const BASE_BRANCH = "main";
// The subjects of the release workflow's version commit and of the local `release:*` commands.
const RELEASE_COMMIT_SUBJECT = /^release: @lzehrung\/codegraph(?:-core|-native)?@\d+\.\d+\.\d+(?:, |$)/;
const FRAGMENT_PATH = new RegExp(`^${CHANGELOG_FRAGMENT_DIRECTORY}/[^/]+\\.md$`);
const CONTENT_CHANGE_STATUSES = "AMTRC";

export function unreleasedSection(changelog) {
  const heading = "## [Unreleased]\n";
  const start = changelog.indexOf(heading);
  if (start < 0 || changelog.indexOf(heading, start + heading.length) >= 0) {
    throw new Error("CHANGELOG.md must have exactly one Unreleased section.");
  }
  const contentStart = start + heading.length;
  const end = changelog.indexOf("\n## [", contentStart);
  if (end < 0) throw new Error("CHANGELOG.md is missing a released version section.");
  if (changelog.slice(contentStart, end).trim()) {
    throw new Error("Do not edit the Unreleased section; add a changes/unreleased/<slug>.md fragment instead.");
  }
  return { start, end };
}

export function parseChangelogFragment(name, source) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\.md$/.test(name)) {
    throw new Error(`Invalid changelog fragment name: ${name}; expected <slug>.md using [a-z0-9]+(-[a-z0-9]+)*.`);
  }
  const match = /^---\nsection: ([A-Za-z]+)\n---\n\n([\s\S]+?)\n?$/.exec(source.replaceAll("\r\n", "\n"));
  if (!match || !CHANGELOG_SECTIONS.includes(match[1])) {
    throw new Error(`${name}: expected front matter with section: ${CHANGELOG_SECTIONS.join("|")}.`);
  }
  const text = match[2].trim();
  const containsMarkdownStructure = /^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|---\s*$|\[[^\]]+\]:)/m.test(text);
  if (!text || containsMarkdownStructure || /\n\s*\n/.test(text)) {
    throw new Error(`${name}: expected one nonempty entry paragraph, without a heading or list marker.`);
  }
  return { name, section: match[1], text: text.replace(/\s*\n\s*/g, " ") };
}

export function readChangelogFragments(rootDir) {
  const directory = path.join(rootDir, CHANGELOG_FRAGMENT_DIRECTORY);
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => {
      const ignoredDotfile = entry.name.startsWith(".") && !/\.(?:md|txt)$/i.test(entry.name);
      return !ignoredDotfile;
    })
    .sort((left, right) => (left.name < right.name ? -1 : Number(left.name > right.name)))
    .map((entry) => {
      if (!entry.isFile()) throw new Error(`Changelog fragment must be a regular file: ${entry.name}`);
      return parseChangelogFragment(entry.name, fs.readFileSync(path.join(directory, entry.name), "utf8"));
    });
}

export function renderChangelogFragments(fragments) {
  const ordered = [...fragments].sort((left, right) => (left.name < right.name ? -1 : Number(left.name > right.name)));
  const sections = [];
  for (const section of CHANGELOG_SECTIONS) {
    const entries = ordered.filter((fragment) => fragment.section === section);
    if (entries.length) sections.push(`### ${section}\n\n${entries.map((entry) => `- ${entry.text}`).join("\n")}`);
  }
  return sections.join("\n\n");
}

export function isReleaseCommitSubject(subject) {
  return RELEASE_COMMIT_SUBJECT.test(subject);
}

/**
 * Lists the fragments that a `git diff --name-status -z` listing adds or edits. A deleted fragment is
 * not a change record, and a renamed or copied one counts under its new path.
 */
export function changedFragments(nameStatusOutput) {
  const tokens = nameStatusOutput.split("\0").filter(Boolean);
  const changed = [];
  let index = 0;
  while (index < tokens.length) {
    const status = tokens[index];
    const pathCount = /^[RC]/.test(status) ? 2 : 1;
    const filePath = tokens[index + pathCount] ?? "";
    index += pathCount + 1;
    const addsOrEdits = CONTENT_CHANGE_STATUSES.includes(status[0]);
    if (addsOrEdits && FRAGMENT_PATH.test(filePath)) changed.push({ path: filePath, added: status === "A" });
  }
  return changed;
}

function git(rootDir, args) {
  const result = spawnSync("git", args, { cwd: rootDir, encoding: "utf8", windowsHide: true, shell: false });
  return { ok: !result.error && result.status === 0, status: result.status, stdout: result.stdout ?? "" };
}

function skipped(reason) {
  const message = `Notice: skipped the changelog fragment requirement for this branch: ${reason}`;
  return { outcome: "skipped", message };
}

// A comparison that cannot run skips with a notice on a local run. When GITHUB_BASE_REF is set, as in
// pull request CI, it fails instead, so that CI never skips the requirement unseen.
function incomparable(env, reason) {
  if (!env.GITHUB_BASE_REF) return skipped(reason);
  return { outcome: "failed", message: `Cannot check the changelog fragment requirement for this branch: ${reason}` };
}

function missingBaseReason(env, base) {
  if (env.GITHUB_BASE_REF) {
    return `the base branch ${base} (GITHUB_BASE_REF) does not exist here; fetch it (in CI, check out with fetch-depth: 0).`;
  }
  return `GITHUB_BASE_REF is not set and ${base} does not exist; fetch ${base} or set GITHUB_BASE_REF.`;
}

function findMergeBase(rootDir, env) {
  const base = `origin/${env.GITHUB_BASE_REF || BASE_BRANCH}`;
  if (!git(rootDir, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]).ok) {
    return { base, problem: missingBaseReason(env, base) };
  }
  const mergeBase = git(rootDir, ["merge-base", base, "HEAD"]);
  if (!mergeBase.ok) return { base, problem: `${base} and HEAD share no merge base; fetch the full history.` };
  return { base, mergeBase: mergeBase.stdout.trim() };
}

// The fragments that the branch added or edited since the merge base, in commits, in the index, in
// the working tree, and as untracked files. Returns null when git cannot answer.
function fragmentsChangedSince(rootDir, mergeBase) {
  const tracked = git(rootDir, [
    "diff",
    "--name-status",
    "--find-renames",
    "--relative",
    "-z",
    mergeBase,
    "--",
    CHANGELOG_FRAGMENT_DIRECTORY,
  ]);
  const untracked = git(rootDir, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    CHANGELOG_FRAGMENT_DIRECTORY,
  ]);
  if (!tracked.ok || !untracked.ok) return null;
  const untrackedFragments = untracked.stdout
    .split("\0")
    .filter((filePath) => FRAGMENT_PATH.test(filePath))
    .map((filePath) => ({ path: filePath, added: true }));
  return [...changedFragments(tracked.stdout), ...untrackedFragments];
}

function missingFragmentMessage(base, mergeBase) {
  return [
    `This branch changes files since its merge base with ${base} (${mergeBase.slice(0, 7)}) but adds no changelog fragment.`,
    `Add ${CHANGELOG_FRAGMENT_DIRECTORY}/<slug>.md with front matter "section: <name>" and one entry paragraph.`,
    `Sections: ${CHANGELOG_SECTIONS.join(", ")}.`,
    "Use Internal for refactors, tests, CI, tooling, and internal performance work, and Documentation for docs.",
  ].join("\n");
}

// The subject of HEAD when it is a release commit with no edits on top of it, and null otherwise.
function cleanReleaseCommitSubject(rootDir) {
  const subject = git(rootDir, ["log", "-1", "--format=%s", "HEAD"]).stdout.trim();
  if (!isReleaseCommitSubject(subject)) return null;
  const hasEdits = git(rootDir, ["diff", "--quiet", "HEAD"]).status !== 0;
  return hasEdits ? null : subject;
}

/**
 * Decides whether a branch carries a changelog fragment. The base is `origin/$GITHUB_BASE_REF` (set in
 * pull request CI) or else `origin/main`. The branch's changes are everything since the merge base of
 * the base and HEAD, including staged, unstaged, and untracked work. A fragment that the branch edits
 * counts as well as one it adds, and a fragment that it deletes does not count.
 *
 * Returns `{ outcome: "passed" | "skipped" | "failed", message }`. The check is skipped on a push to
 * main, on a release commit with no edits on top of it, and when the branch has no changes. When the
 * comparison cannot run (no base, no merge base, or a git failure), a local run skips with a notice,
 * but a run with GITHUB_BASE_REF set fails, so that pull request CI never skips the requirement unseen.
 */
export function checkBranchFragment(rootDir, env = process.env) {
  const pushedToBase = env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF_NAME === BASE_BRANCH;
  if (pushedToBase) return skipped(`this is a push to ${BASE_BRANCH}; its pull request was checked.`);
  const releaseSubject = cleanReleaseCommitSubject(rootDir);
  if (releaseSubject) return skipped(`HEAD is a release commit (${releaseSubject}).`);

  const { base, mergeBase, problem } = findMergeBase(rootDir, env);
  if (problem) return incomparable(env, problem);
  const changed = fragmentsChangedSince(rootDir, mergeBase);
  if (!changed) return incomparable(env, `git could not compare the branch with ${base}.`);
  if (changed.length) {
    const names = changed.map((fragment) => `${fragment.path} (${fragment.added ? "added" : "edited"})`);
    return { outcome: "passed", message: `Branch change record: ${names.join(", ")}; compared with ${base}.` };
  }

  // `git diff --quiet` exits 0 when no tracked file differs from the merge base, and 1 when one does.
  const anyChange = git(rootDir, ["diff", "--quiet", mergeBase]);
  if (anyChange.status === 0) {
    return skipped(`HEAD and the working tree match the merge base with ${base}; there is nothing to record.`);
  }
  if (anyChange.status !== 1) return incomparable(env, `git could not compare the branch with ${base}.`);
  return { outcome: "failed", message: missingFragmentMessage(base, mergeBase) };
}
