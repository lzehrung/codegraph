import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  CHANGELOG_SECTIONS,
  changedFragments,
  isReleaseCommitSubject,
  parseChangelogFragment,
  readChangelogFragments,
  renderChangelogFragments,
  unreleasedSection,
} from "../scripts/changelog-fragments-lib.mjs";
import {
  CACHE_EPOCH_BASES,
  CACHE_EPOCH_DIRECTORY,
  GENERATED_CACHE_EPOCH_MODULE,
  deriveCacheEpoch,
  generateCacheEpochs,
  readCacheEpochs,
} from "../scripts/cache-epochs-lib.mjs";
import { finalizeChangelogForRelease, stagePreparedReleaseChangelog } from "../scripts/release-lib.mjs";
import { runGit } from "./helpers/git.js";

const roots: string[] = [];
const sourceChangelog = [
  "# Changelog",
  "",
  "## [Unreleased]",
  "",
  "## [3.2.1] - 2026-11-11",
  "",
  "### Fixed",
  "",
  "- Previous release.",
  "",
  "[Unreleased]: https://github.com/lzehrung/codegraph/compare/v3.2.1...HEAD",
  "[3.2.1]: https://github.com/lzehrung/codegraph/releases/tag/v3.2.1",
  "",
].join("\n");

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-change-records-"));
  roots.push(root);
  return root;
}

function writeFile(root: string, relative: string, contents: string): void {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
}

function fragment(section: string, text: string): string {
  return `---\nsection: ${section}\n---\n\n${text}\n`;
}

function seedEpochs(root: string): void {
  for (const kind of ["core", "language"])
    writeFile(root, `${CACHE_EPOCH_DIRECTORY}/${kind}/baseline.txt`, "Baseline.\n");
}

const checkScript = path.resolve("scripts/check-changes.mjs");

/** The variables that the branch check reads, cleared so that a CI run of this suite cannot change an answer. */
function checkEnvironment(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, GITHUB_BASE_REF: "", GITHUB_EVENT_NAME: "", GITHUB_REF_NAME: "", ...overrides };
}

function runCheck(cwd: string, overrides: Record<string, string> = {}) {
  return spawnSync(process.execPath, [checkScript], {
    cwd,
    env: checkEnvironment(overrides),
    encoding: "utf8",
    windowsHide: true,
  });
}

function commitAll(root: string, subject: string): void {
  runGit(root, ["add", "-A"]);
  runGit(root, ["commit", "-q", "-m", subject]);
}

function changeCode(root: string, value: number, subject: string): void {
  writeFile(root, "src/code.ts", `export const value = ${value};\n`);
  commitAll(root, subject);
}

/** A repository on `main` with valid change records and `origin/main` at its only commit. */
function branchRepository(existingFragment = false): string {
  const root = tempRoot();
  runGit(root, ["init", "-q"]);
  runGit(root, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  runGit(root, ["config", "core.autocrlf", "false"]);
  runGit(root, ["config", "commit.gpgsign", "false"]);
  writeFile(root, "CHANGELOG.md", sourceChangelog);
  seedEpochs(root);
  writeFile(root, "src/code.ts", "export const value = 1;\n");
  if (existingFragment) writeFile(root, "changes/unreleased/existing.md", fragment("Fixed", "Existing."));
  commitAll(root, "feat: first commit");
  runGit(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("changelog fragments", () => {
  it("merges all sections in canonical order and entries in code-unit filename order", () => {
    const root = tempRoot();
    for (const section of [...CHANGELOG_SECTIONS].reverse()) {
      writeFile(root, `changes/unreleased/z-${section.toLowerCase()}.md`, fragment(section, `Last ${section}.`));
      writeFile(root, `changes/unreleased/a-${section.toLowerCase()}.md`, fragment(section, `First ${section}.`));
    }
    const fragments = readChangelogFragments(root);
    const expected = CHANGELOG_SECTIONS.map(
      (section) => `### ${section}\n\n- First ${section}.\n- Last ${section}.`,
    ).join("\n\n");
    expect(renderChangelogFragments([...fragments].reverse())).toBe(expected);
    const released = finalizeChangelogForRelease(sourceChangelog, "3.2.2", "2026-11-21", fragments);
    expect(released).toContain(`## [Unreleased]\n\n## [3.2.2] - 2026-11-21\n\n${expected}\n\n## [3.2.1]`);
    expect(released).toContain("[Unreleased]: https://github.com/lzehrung/codegraph/compare/v3.2.2...HEAD");
  });

  it("accepts CRLF and wrapped entry paragraphs", () => {
    expect(
      parseChangelogFragment("wrapped.md", fragment("Fixed", "First line\n  continues.").replaceAll("\n", "\r\n")),
    ).toEqual({
      name: "wrapped.md",
      section: "Fixed",
      text: "First line continues.",
    });
  });

  it("renders Documentation and Internal after Security and accepts only those exact names", () => {
    expect(CHANGELOG_SECTIONS).toEqual([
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
    for (const section of ["Documentation", "Internal"]) {
      expect(parseChangelogFragment("entry.md", fragment(section, "Entry."))).toEqual({
        name: "entry.md",
        section,
        text: "Entry.",
      });
    }
    expect(
      renderChangelogFragments([
        { name: "a.md", section: "Internal", text: "Refactor." },
        { name: "b.md", section: "Documentation", text: "Docs." },
        { name: "c.md", section: "Security", text: "Patch." },
        { name: "d.md", section: "Fixed", text: "Fix." },
      ]),
    ).toBe(
      "### Fixed\n\n- Fix.\n\n### Security\n\n- Patch.\n\n### Documentation\n\n- Docs.\n\n### Internal\n\n- Refactor.",
    );
  });

  it.each([
    ["bad name.md", fragment("Fixed", "Entry.")],
    ["../escape.md", fragment("Fixed", "Entry.")],
    ["entry.md", fragment("Other", "Entry.")],
    ["entry.md", fragment("Fixed", "")],
    ["entry.md", "section: Fixed\nEntry.\n"],
    ["entry.md", fragment("Fixed", "### Heading")],
    ["entry.md", fragment("Fixed", "- A bullet")],
    ["entry.md", fragment("Fixed", "One.\n\nTwo.")],
    ["entry.md", fragment("Docs", "Entry.")],
    ["entry.md", fragment("internal", "Entry.")],
    ["entry.md", "---\nsection: Fixed\nextra: ignored\n---\n\nEntry.\n"],
  ])("rejects malformed fragment %s (%s)", (name, contents) => {
    expect(() => parseChangelogFragment(name, contents)).toThrow();
  });

  it("accepts an empty directory and preserves an already prepared release", () => {
    const root = tempRoot();
    expect(readChangelogFragments(root)).toEqual([]);
    fs.mkdirSync(path.join(root, "changes/unreleased"), { recursive: true });
    expect(readChangelogFragments(root)).toEqual([]);
    expect(renderChangelogFragments([])).toBe("");
    expect(() => finalizeChangelogForRelease(sourceChangelog, "3.2.2", "2026-11-21", [])).toThrow();
    const prepared = finalizeChangelogForRelease(sourceChangelog, "3.2.2", "2026-11-21", [
      parseChangelogFragment("repair.md", fragment("Fixed", "Repair.")),
    ]);
    expect(finalizeChangelogForRelease(prepared, "3.2.2", "2026-11-22", [])).toBe(prepared);
    expect(
      finalizeChangelogForRelease(prepared, "3.2.2", "2026-11-22", [
        parseChangelogFragment("repair.md", fragment("Fixed", "Repair.")),
      ]),
    ).toBe(prepared);
  });

  it.each(["- Direct note.", "Arbitrary prose.", "### Fixed"])("rejects direct Unreleased edits: %s", (entry) => {
    expect(() =>
      unreleasedSection(sourceChangelog.replace("## [Unreleased]\n", `## [Unreleased]\n\n${entry}\n`)),
    ).toThrow("add a changes/unreleased/<slug>.md fragment");
  });

  it("rejects fragments that are directories and refuses to consume changed source notes", () => {
    const root = tempRoot();
    writeFile(root, "CHANGELOG.md", sourceChangelog);
    writeFile(root, "changes/unreleased/repair.md", fragment("Fixed", "Repair."));
    const prepared = finalizeChangelogForRelease(sourceChangelog, "3.2.2", "2026-11-21", readChangelogFragments(root));
    writeFile(root, "changes/unreleased/extra.md", fragment("Added", "A later note."));
    expect(() => stagePreparedReleaseChangelog(root, prepared, "3.2.2")).toThrow(
      "Restore the consumed fragments from the release source revision (see PUBLISHING.md).",
    );
    expect(fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8")).toBe(sourceChangelog);
    expect(readChangelogFragments(root)).toHaveLength(2);
    fs.mkdirSync(path.join(root, "changes/unreleased/nested"));
    expect(() => readChangelogFragments(root)).toThrow("regular file");
  });

  it("ignores dotfiles and rejects other stray fragment names clearly", () => {
    const root = tempRoot();
    writeFile(root, "changes/unreleased/repair.md", fragment("Fixed", "Repair."));
    const expected = readChangelogFragments(root);
    for (const name of [".DS_Store", ".gitkeep"]) writeFile(root, `changes/unreleased/${name}`, "ignored\n");
    expect(readChangelogFragments(root)).toEqual(expected);
    for (const name of [".slug.md", ".slug.txt"]) {
      writeFile(root, `changes/unreleased/${name}`, fragment("Fixed", "Must not be silently ignored."));
      expect(() => readChangelogFragments(root)).toThrow("expected <slug>.md");
      fs.unlinkSync(path.join(root, "changes/unreleased", name));
    }
    writeFile(root, "changes/unreleased/README.md", "Not a fragment.\n");
    expect(() => readChangelogFragments(root)).toThrow("expected <slug>.md");
  });

  it("consumes an already prepared matching fragment set and rejects a partially consumed set", () => {
    const root = tempRoot();
    const first = "changes/unreleased/first.md";
    const second = "changes/unreleased/second.md";
    writeFile(root, first, fragment("Fixed", "First."));
    writeFile(root, second, fragment("Breaking", "Second."));
    const fragments = readChangelogFragments(root);
    const prepared = finalizeChangelogForRelease(sourceChangelog, "3.2.2", "2026-11-21", fragments);
    writeFile(root, "CHANGELOG.md", prepared);
    fs.unlinkSync(path.join(root, first));
    expect(() => stagePreparedReleaseChangelog(root, prepared, "3.2.2")).toThrow(
      "Restore the consumed fragments from the release source revision (see PUBLISHING.md).",
    );
    expect(fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8")).toBe(prepared);
    expect(readChangelogFragments(root)).toHaveLength(1);
    writeFile(root, first, fragment("Fixed", "First."));
    stagePreparedReleaseChangelog(root, prepared, "3.2.2");
    expect(readChangelogFragments(root)).toEqual([]);
    expect(fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8")).toBe(prepared);
  });

  it("validates the repository's actual change records", () => {
    // A push to main skips the branch comparison, so the answer does not depend on the branch under test.
    const result = runCheck(process.cwd(), { GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "main" });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain("Change records valid:");
  });

  it("checks fragments, empty Unreleased content, and epoch reasons through the check command", () => {
    const root = tempRoot();
    writeFile(root, "CHANGELOG.md", sourceChangelog);
    seedEpochs(root);
    const run = () => runCheck(root, { GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "main" });
    expect(run().status).toBe(0);
    writeFile(root, "changes/unreleased/repair.md", fragment("Fixed", "Repair."));
    expect(run().status).toBe(0);
    writeFile(root, "CHANGELOG.md", sourceChangelog.replace("## [Unreleased]\n", "## [Unreleased]\n- Forbidden.\n"));
    expect(run().stderr).toContain("Do not edit the Unreleased section");
    writeFile(root, "CHANGELOG.md", sourceChangelog);
    writeFile(root, "changes/unreleased/repair.md", fragment("Invalid", "Repair."));
    expect(run().status).not.toBe(0);
    writeFile(root, "changes/unreleased/repair.md", fragment("Fixed", "Repair."));
    writeFile(root, `${CACHE_EPOCH_DIRECTORY}/core/bad.txt`, "Two\nlines\n");
    expect(run().stderr).toContain("one nonempty line");
  });
});

describe("release commit subjects and fragment listings", () => {
  it.each([
    "release: @lzehrung/codegraph@3.4.0, @lzehrung/codegraph-core@3.4.0, @lzehrung/codegraph-native@2.4.0",
    "release: @lzehrung/codegraph@3.4.1",
    "release: @lzehrung/codegraph-core@3.4.1",
    "release: @lzehrung/codegraph-native@2.4.1",
  ])("recognizes the release commit subject %s", (subject) => {
    expect(isReleaseCommitSubject(subject)).toBe(true);
  });

  it.each([
    "",
    "release: add notes",
    "release:@lzehrung/codegraph@3.4.0",
    "release: @other/codegraph@3.4.0",
    "release: @lzehrung/codegraph@3.4",
    "release: @lzehrung/codegraph-viewer@3.4.0",
    "chore: release @lzehrung/codegraph@3.4.0",
    'Revert "release: @lzehrung/codegraph@3.4.0"',
  ])("does not treat %j as a release commit subject", (subject) => {
    expect(isReleaseCommitSubject(subject)).toBe(false);
  });

  it("lists added, edited, and renamed fragments and ignores deletions and other files", () => {
    const listing = [
      ...["A", "changes/unreleased/added.md"],
      ...["M", "changes/unreleased/edited.md"],
      ...["D", "changes/unreleased/deleted.md"],
      ...["R100", "changes/unreleased/old-name.md", "changes/unreleased/new-name.md"],
      ...["A", "changes/unreleased/.gitkeep"],
      ...["A", "changes/unreleased/nested/deep.md"],
      ...["M", "docs/guide.md"],
      "",
    ].join("\0");
    expect(changedFragments(listing)).toEqual([
      { path: "changes/unreleased/added.md", added: true },
      { path: "changes/unreleased/edited.md", added: false },
      { path: "changes/unreleased/new-name.md", added: false },
    ]);
    expect(changedFragments("")).toEqual([]);
  });
});

describe("branch change record requirement", () => {
  it("fails a branch that changes files without adding a fragment", () => {
    const root = branchRepository();
    runGit(root, ["checkout", "-q", "-b", "feature"]);
    changeCode(root, 2, "fix: change the value");
    const result = runCheck(root);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stderr).toContain("adds no changelog fragment");
    expect(result.stderr).toContain("origin/main");
    expect(result.stderr).toContain(CHANGELOG_SECTIONS.join(", "));
    // A dotfile in the fragment directory is not a fragment.
    writeFile(root, "changes/unreleased/.gitkeep", "");
    commitAll(root, "chore: keep the fragment directory");
    expect(runCheck(root).status).toBe(1);
  });

  it("accepts a fragment that the branch added, committed or not, and later edits to it", () => {
    const root = branchRepository();
    runGit(root, ["checkout", "-q", "-b", "feature"]);
    changeCode(root, 2, "fix: change the value");
    expect(runCheck(root).status).toBe(1);

    writeFile(root, "changes/unreleased/change-value.md", fragment("Internal", "Changes the value."));
    const untracked = runCheck(root);
    expect(untracked.status, `${untracked.stdout}\n${untracked.stderr}`).toBe(0);
    expect(untracked.stdout).toContain("changes/unreleased/change-value.md (added)");
    runGit(root, ["add", "changes/unreleased/change-value.md"]);
    expect(runCheck(root).status).toBe(0);
    commitAll(root, "docs: add the fragment");
    const committed = runCheck(root);
    expect(committed.status, `${committed.stdout}\n${committed.stderr}`).toBe(0);
    expect(committed.stdout).toContain("changes/unreleased/change-value.md (added)");
    expect(committed.stdout).toContain("compared with origin/main");

    // A fix round updates the fragment that the branch added; the branch still adds it overall.
    writeFile(root, "changes/unreleased/change-value.md", fragment("Internal", "Changes the value again."));
    commitAll(root, "fix: update the fragment");
    expect(runCheck(root).status).toBe(0);
  });

  it("accepts a branch that only edits an existing fragment and rejects one that only deletes it", () => {
    const root = branchRepository(true);
    runGit(root, ["checkout", "-q", "-b", "editing"]);
    writeFile(root, "changes/unreleased/existing.md", fragment("Fixed", "Existing, reworded."));
    commitAll(root, "docs: reword the fragment");
    const edited = runCheck(root);
    expect(edited.status, `${edited.stdout}\n${edited.stderr}`).toBe(0);
    expect(edited.stdout).toContain("changes/unreleased/existing.md (edited)");

    runGit(root, ["checkout", "-q", "-b", "deleting", "main"]);
    fs.unlinkSync(path.join(root, "changes/unreleased/existing.md"));
    commitAll(root, "fix: drop the fragment");
    changeCode(root, 3, "fix: change the value");
    const deleted = runCheck(root);
    expect(deleted.status, `${deleted.stdout}\n${deleted.stderr}`).toBe(1);
    expect(deleted.stderr).toContain("adds no changelog fragment");
  });

  it("ignores fragments that changed only on the base after the branch point", () => {
    const root = branchRepository(true);
    runGit(root, ["checkout", "-q", "-b", "feature"]);
    changeCode(root, 2, "fix: change the value");
    runGit(root, ["checkout", "-q", "main"]);
    writeFile(root, "changes/unreleased/existing.md", fragment("Fixed", "Reworded on main."));
    writeFile(root, "changes/unreleased/later.md", fragment("Added", "Added on main."));
    commitAll(root, "feat: later change");
    runGit(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    runGit(root, ["checkout", "-q", "feature"]);
    const without = runCheck(root);
    expect(without.status, `${without.stdout}\n${without.stderr}`).toBe(1);

    writeFile(root, "changes/unreleased/own.md", fragment("Internal", "Own change."));
    commitAll(root, "docs: add the fragment");
    const own = runCheck(root);
    expect(own.status, `${own.stdout}\n${own.stderr}`).toBe(0);
    expect(own.stdout).toContain("changes/unreleased/own.md (added)");
    expect(own.stdout).not.toContain("later.md");
    expect(own.stdout).not.toContain("existing.md");
  });

  it("checks the merge commit that pull request CI checks out, once the base has moved on", () => {
    const root = branchRepository(true);
    runGit(root, ["checkout", "-q", "-b", "feature"]);
    changeCode(root, 2, "fix: change the value");
    runGit(root, ["checkout", "-q", "-b", "feature-with-fragment"]);
    writeFile(root, "changes/unreleased/own.md", fragment("Internal", "Own change."));
    commitAll(root, "docs: add the fragment");
    runGit(root, ["checkout", "-q", "main"]);
    writeFile(root, "changes/unreleased/later.md", fragment("Added", "Added on main."));
    commitAll(root, "feat: later change");
    runGit(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    const pullRequest = { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" };

    // GitHub checks out a merge of the pull request head into the base tip, on a detached HEAD.
    runGit(root, ["checkout", "-q", "--detach", "main"]);
    runGit(root, ["merge", "-q", "--no-ff", "-m", "Merge the pull request head into the base", "feature"]);
    const without = runCheck(root, pullRequest);
    expect(without.status, `${without.stdout}\n${without.stderr}`).toBe(1);
    expect(without.stderr).toContain("adds no changelog fragment");

    runGit(root, ["checkout", "-q", "--detach", "main"]);
    runGit(root, [
      "merge",
      "-q",
      "--no-ff",
      "-m",
      "Merge the pull request head into the base",
      "feature-with-fragment",
    ]);
    const withFragment = runCheck(root, pullRequest);
    expect(withFragment.status, `${withFragment.stdout}\n${withFragment.stderr}`).toBe(0);
    expect(withFragment.stdout).toContain("changes/unreleased/own.md (added)");
    expect(withFragment.stdout).not.toContain("later.md");
    expect(withFragment.stdout).not.toContain("existing.md");
  });

  it("skips a release commit with nothing on top of it and checks everything else", () => {
    const root = branchRepository(true);
    const releaseSubject =
      "release: @lzehrung/codegraph@3.2.2, @lzehrung/codegraph-core@3.2.2, @lzehrung/codegraph-native@2.2.2";
    // The release commit deletes the consumed fragments and adds none.
    fs.unlinkSync(path.join(root, "changes/unreleased/existing.md"));
    writeFile(root, "package.json", '{"version":"3.2.2"}\n');
    commitAll(root, releaseSubject);
    const skipped = runCheck(root);
    expect(skipped.status, `${skipped.stdout}\n${skipped.stderr}`).toBe(0);
    expect(skipped.stdout).toContain("HEAD is a release commit");

    writeFile(root, "src/code.ts", "export const value = 5;\n");
    expect(runCheck(root).status).toBe(1);
    writeFile(root, "src/code.ts", "export const value = 1;\n");
    expect(runCheck(root).status).toBe(0);

    runGit(root, ["commit", "--amend", "-q", "-m", "chore: bump versions"]);
    const ordinary = runCheck(root);
    expect(ordinary.status, `${ordinary.stdout}\n${ordinary.stderr}`).toBe(1);
    expect(ordinary.stderr).toContain("adds no changelog fragment");
  });

  it("skips on main itself and on a push to main, but not on a push to another branch", () => {
    const root = branchRepository();
    const onMain = runCheck(root);
    expect(onMain.status, `${onMain.stdout}\n${onMain.stderr}`).toBe(0);
    expect(onMain.stdout).toContain("Notice: skipped the changelog fragment requirement for this branch");
    expect(onMain.stdout).toContain("there is nothing to record");

    runGit(root, ["checkout", "-q", "-b", "feature"]);
    changeCode(root, 2, "fix: change the value");
    expect(runCheck(root).status).toBe(1);
    const pushed = runCheck(root, { GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "main" });
    expect(pushed.status, `${pushed.stdout}\n${pushed.stderr}`).toBe(0);
    expect(pushed.stdout).toContain("this is a push to main");
    expect(runCheck(root, { GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "feature" }).status).toBe(1);
  });

  it("compares with the pull request base named by GITHUB_BASE_REF", () => {
    const root = branchRepository();
    runGit(root, ["checkout", "-q", "-b", "develop"]);
    writeFile(root, "changes/unreleased/develop-note.md", fragment("Added", "Added on develop."));
    commitAll(root, "feat: develop work");
    runGit(root, ["update-ref", "refs/remotes/origin/develop", "HEAD"]);
    runGit(root, ["checkout", "-q", "-b", "feature"]);
    changeCode(root, 2, "fix: change the value");

    const againstDevelop = runCheck(root, { GITHUB_BASE_REF: "develop" });
    expect(againstDevelop.status, `${againstDevelop.stdout}\n${againstDevelop.stderr}`).toBe(1);
    expect(againstDevelop.stderr).toContain("merge base with origin/develop");
    // Against main, the branch also holds develop's commit, so develop's fragment is one it adds.
    const againstMain = runCheck(root);
    expect(againstMain.status, `${againstMain.stdout}\n${againstMain.stderr}`).toBe(0);
    expect(againstMain.stdout).toContain("changes/unreleased/develop-note.md (added)");
  });

  /** Repositories in which a base cannot be compared, named by the reason that it cannot. */
  function incomparableRepositories() {
    const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
    const onFeature = (prepare?: (root: string) => void): string => {
      const root = branchRepository();
      prepare?.(root);
      runGit(root, ["checkout", "-q", "-b", "feature"]);
      changeCode(root, 2, "fix: change the value");
      return root;
    };
    const noBase = onFeature((root) => runGit(root, ["update-ref", "-d", "refs/remotes/origin/main"]));
    const noMergeBase = onFeature((root) => {
      const unrelatedRoot = runGit(root, ["commit-tree", emptyTree, "-m", "unrelated root"]);
      runGit(root, ["update-ref", "refs/remotes/origin/main", unrelatedRoot]);
    });
    // Git cannot diff without a readable index.
    const brokenIndex = onFeature();
    fs.writeFileSync(path.join(brokenIndex, ".git", "index"), "not an index");
    const notARepository = tempRoot();
    writeFile(notARepository, "CHANGELOG.md", sourceChangelog);
    seedEpochs(notARepository);
    return { noBase, noMergeBase, brokenIndex, notARepository };
  }

  it("skips with a notice when a local run finds no base, no merge base, or cannot compare", () => {
    const roots = incomparableRepositories();
    const cases: [string, string][] = [
      [roots.noBase, "GITHUB_BASE_REF is not set and origin/main does not exist"],
      [roots.notARepository, "GITHUB_BASE_REF is not set and origin/main does not exist"],
      [roots.noMergeBase, "origin/main and HEAD share no merge base"],
      [roots.brokenIndex, "git could not compare the branch with origin/main"],
    ];
    for (const [root, reason] of cases) {
      const result = runCheck(root);
      expect(result.status, `${reason}\n${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain("Change records valid:");
      expect(result.stdout).toContain("Notice: skipped the changelog fragment requirement for this branch");
      expect(result.stdout).toContain(reason);
    }
  });

  it("fails instead of skipping when GITHUB_BASE_REF is set and the base cannot be compared", () => {
    const roots = incomparableRepositories();
    const pullRequest = { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" };
    const cases: [string, string][] = [
      [roots.noBase, "origin/main (GITHUB_BASE_REF) does not exist here; fetch it"],
      [roots.notARepository, "origin/main (GITHUB_BASE_REF) does not exist here; fetch it"],
      [roots.noMergeBase, "origin/main and HEAD share no merge base; fetch the full history"],
      [roots.brokenIndex, "git could not compare the branch with origin/main"],
    ];
    for (const [root, reason] of cases) {
      const result = runCheck(root, pullRequest);
      expect(result.status, `${reason}\n${result.stdout}\n${result.stderr}`).toBe(1);
      expect(result.stderr).toContain("Cannot check the changelog fragment requirement for this branch");
      expect(result.stderr).toContain(reason);
      expect(result.stdout).not.toContain("Notice: skipped");
    }
    // A base that GITHUB_BASE_REF names but that does not exist fails the same way.
    const named = runCheck(roots.noBase, { ...pullRequest, GITHUB_BASE_REF: "develop" });
    expect(named.status, `${named.stdout}\n${named.stderr}`).toBe(1);
    expect(named.stderr).toContain("origin/develop (GITHUB_BASE_REF) does not exist here; fetch it");
  });
});

describe("additive cache epochs", () => {
  it.each(["core", "language"])("derives a stable safe-integer %s token from the sorted filename set", (kind) => {
    const names = ["zeta.txt", "alpha.txt"];
    const epoch = deriveCacheEpoch(kind, names);
    expect(deriveCacheEpoch(kind, [...names].reverse())).toBe(epoch);
    expect(names).toEqual(["zeta.txt", "alpha.txt"]);
    expect(Number.isSafeInteger(epoch)).toBe(true);
    expect(epoch).not.toBe(CACHE_EPOCH_BASES.core);
    expect(epoch).not.toBe(CACHE_EPOCH_BASES.language);
    expect(epoch).not.toBe(deriveCacheEpoch(kind, ["alpha.txt"]));
    expect(epoch).not.toBe(deriveCacheEpoch(kind, ["zeta.txt"]));
    expect(deriveCacheEpoch(kind, ["alpha.txt"])).not.toBe(deriveCacheEpoch(kind, ["zeta.txt"]));
    expect(epoch).not.toBe(deriveCacheEpoch(kind, []));
    expect(() => deriveCacheEpoch(kind, ["alpha.txt", "alpha.txt"])).toThrow("duplicate");
    expect(() => deriveCacheEpoch(kind, ["../escape.txt"])).toThrow("Invalid");
  });

  it("generates a self-contained module without rewriting it for unchanged inputs", () => {
    const root = tempRoot();
    seedEpochs(root);
    const epochs = generateCacheEpochs(root);
    const target = path.join(root, GENERATED_CACHE_EPOCH_MODULE);
    const source = fs.readFileSync(target, "utf8");
    expect(source).toContain(`CORE_ALGORITHM_EPOCH: number = ${epochs.core}`);
    expect(source).toContain(`LANGUAGE_BEHAVIOR_EPOCH: number = ${epochs.language}`);
    expect(source).not.toMatch(/readFile|readdir|node:fs|epochs\/core/);
    const previousTime = new Date("2026-01-01T00:00:00Z");
    fs.utimesSync(target, previousTime, previousTime);
    expect(generateCacheEpochs(root)).toEqual(epochs);
    expect(fs.statSync(target).mtimeMs).toBe(previousTime.getTime());
    writeFile(root, `${CACHE_EPOCH_DIRECTORY}/core/new-facts.txt`, "Changed facts.\n");
    const changed = generateCacheEpochs(root);
    expect(changed.core).not.toBe(epochs.core);
    expect(changed.language).toBe(epochs.language);
    expect(readCacheEpochs(root)).toEqual(changed);
    const changedSource = fs.readFileSync(target, "utf8");
    expect(changedSource).toContain(`CORE_ALGORITHM_EPOCH: number = ${changed.core}`);
    expect(changedSource).toContain(`LANGUAGE_BEHAVIOR_EPOCH: number = ${changed.language}`);
    writeFile(root, `${CACHE_EPOCH_DIRECTORY}/language/new-hook.txt`, "Changed hook.\n");
    const changedLanguage = generateCacheEpochs(root);
    expect(changedLanguage.core).toBe(changed.core);
    expect(changedLanguage.language).not.toBe(changed.language);
    const changedLanguageSource = fs.readFileSync(target, "utf8");
    expect(changedLanguageSource).toContain(`CORE_ALGORITHM_EPOCH: number = ${changedLanguage.core}`);
    expect(changedLanguageSource).toContain(`LANGUAGE_BEHAVIOR_EPOCH: number = ${changedLanguage.language}`);
  });

  it.each(["core", "language"])("ignores dotfiles and rejects stray %s entry names clearly", (kind) => {
    const root = tempRoot();
    seedEpochs(root);
    const expected = readCacheEpochs(root);
    for (const name of [".DS_Store", ".gitkeep"])
      writeFile(root, `${CACHE_EPOCH_DIRECTORY}/${kind}/${name}`, "ignored\n");
    expect(readCacheEpochs(root)).toEqual(expected);
    for (const name of [".slug.txt", ".slug.md"]) {
      writeFile(root, `${CACHE_EPOCH_DIRECTORY}/${kind}/${name}`, "Must not be silently ignored.\n");
      expect(() => readCacheEpochs(root)).toThrow("expected <slug>.txt");
      fs.unlinkSync(path.join(root, CACHE_EPOCH_DIRECTORY, kind, name));
    }
    writeFile(root, `${CACHE_EPOCH_DIRECTORY}/${kind}/README.md`, "Not an epoch.\n");
    expect(() => readCacheEpochs(root)).toThrow("expected <slug>.txt");
  });

  it.for(["core", "language"])("merges two branches' fragments and %s epochs", (kind, context) => {
    const versionResult = spawnSync("git", ["--version"], { encoding: "utf8", windowsHide: true });
    expect(versionResult.status, versionResult.stderr).toBe(0);
    const version = /git version (\d+)\.(\d+)/.exec(versionResult.stdout);
    if (!version) throw new Error(`Unrecognized Git version: ${versionResult.stdout}`);
    const major = Number(version[1]);
    const minor = Number(version[2]);
    const supportsTreeMerge = major > 2 || (major === 2 && minor >= 38);
    if (!supportsTreeMerge) context.skip("Requires Git 2.38 or newer for merge-tree --write-tree.");
    const root = tempRoot();
    const environment = {
      ...process.env,
      GIT_AUTHOR_NAME: "Tests",
      GIT_AUTHOR_EMAIL: "tests@example.com",
      GIT_COMMITTER_NAME: "Tests",
      GIT_COMMITTER_EMAIL: "tests@example.com",
    };
    const git = (args: string[], input?: string, index?: string): string => {
      const env = { ...environment };
      if (index) Object.assign(env, { GIT_INDEX_FILE: path.join(root, index) });
      const result = spawnSync("git", args, { cwd: root, env, input, encoding: "utf8", windowsHide: true });
      expect(result.status, `${args.join(" ")}\n${result.stdout}\n${result.stderr}`).toBe(0);
      return result.stdout.trim();
    };
    git(["init", "--bare", "--quiet"]);
    const emptyTree = git(["hash-object", "-w", "-t", "tree", "--stdin"], "");
    const base = git(["commit-tree", emptyTree, "-m", "base"]);
    const makeBranch = (name: string, section: string): string => {
      const index = `index-${name}`;
      git(["read-tree", base], undefined, index);
      const files = {
        [`changes/unreleased/${name}.md`]: fragment(section, `${name} note.`),
        [`${CACHE_EPOCH_DIRECTORY}/${kind}/${name}.txt`]: `${name} cache change.\n`,
      };
      for (const [file, contents] of Object.entries(files)) {
        const blob = git(["hash-object", "-w", "--stdin"], contents);
        git(["update-index", "--add", "--cacheinfo", `100644,${blob},${file}`], undefined, index);
      }
      const tree = git(["write-tree"], undefined, index);
      const commit = git(["commit-tree", tree, "-p", base, "-m", name]);
      git(["update-ref", `refs/heads/${name}`, commit]);
      return commit;
    };
    makeBranch("alpha", "Fixed");
    makeBranch("zeta", "Added");
    const mergedTree = git(["merge-tree", "--write-tree", "alpha", "zeta"]);
    const files = git(["ls-tree", "-r", "--name-only", mergedTree]).split("\n");
    expect(files).toHaveLength(4);
    const names = files.filter((file) => file.endsWith(".txt")).map((file) => path.basename(file));
    const alpha = deriveCacheEpoch(kind, ["alpha.txt"]);
    const zeta = deriveCacheEpoch(kind, ["zeta.txt"]);
    const merged = deriveCacheEpoch(kind, names);
    expect(merged).not.toBe(alpha);
    expect(merged).not.toBe(zeta);
    const fragments = files
      .filter((file) => file.endsWith(".md"))
      .map((file) => parseChangelogFragment(path.basename(file), git(["show", `${mergedTree}:${file}`])));
    expect(renderChangelogFragments(fragments)).toBe("### Added\n\n- zeta note.\n\n### Fixed\n\n- alpha note.");
    console.log(
      JSON.stringify({ demonstration: "conflict-free-merge", kind, files: files.length, alpha, zeta, merged }),
    );
  });
});
