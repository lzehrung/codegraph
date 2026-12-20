import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeImpactFromDiff, analyzeImpactStreaming, type ImpactStreamChunk } from "../src/impact/index.js";
import { getDiff } from "../src/impact/providers/base.js";
import { buildProjectIndex } from "../src/index.js";
import { runGit as git } from "./helpers/git.js";

const gitRepoRoots: string[] = [];

afterEach(() => {
  for (const root of gitRepoRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function writeFile(root: string, relativePath: string, text: string): void {
  const filePath = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, "utf8");
}

function createGitRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-git-provider-"));
  gitRepoRoots.push(root);
  git(root, ["init"]);
  git(root, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(root, ["config", "core.autocrlf", "false"]);
  return root;
}

function commitAll(root: string, message: string): string {
  git(root, ["add", "."]);
  git(root, ["commit", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

describe("Impact: git provider", () => {
  it("compares arbitrary commit ranges with normal git revisions", async () => {
    const root = createGitRepo();
    writeFile(
      root,
      "src/main.ts",
      `export function main() {
  return 1;
}
`,
    );
    writeFile(root, "src/config.ts", "export const config = { enabled: true };\n");
    const base = commitAll(root, "initial");

    writeFile(
      root,
      "src/main.ts",
      `export function main() {
  return 2;
}

export function extra() {
  return main();
}
`,
    );
    writeFile(root, "src/config.ts", "export const config = { enabled: false, retries: 3 };\n");
    writeFile(root, "src/feature.ts", "export const feature = true;\n");
    const head = commitAll(root, "meaty change");

    const diff = await getDiff({ provider: "git", cwd: root, base, head });

    expect(diff.files.map((file) => file.path).sort()).toEqual(["src/config.ts", "src/feature.ts", "src/main.ts"]);
    expect(diff.files.find((file) => file.path === "src/feature.ts")?.kind).toBe("added");
    expect(diff.files.find((file) => file.path === "src/main.ts")?.hunks.length).toBeGreaterThan(0);
  });

  it("supports WORKTREE as the git provider head sentinel for staged and unstaged changes", async () => {
    const root = createGitRepo();
    writeFile(root, "src/main.ts", "export const value = 1;\n");
    const base = commitAll(root, "initial");

    writeFile(root, "src/main.ts", "export const value = 2;\n");
    writeFile(root, "src/added.ts", "export const added = true;\n");
    git(root, ["add", "src/added.ts"]);

    const diff = await getDiff({ provider: "git", cwd: root, base, head: "WORKTREE" });

    expect(diff.files.map((file) => file.path).sort()).toEqual(["src/added.ts", "src/main.ts"]);
    expect(diff.files.find((file) => file.path === "src/added.ts")?.kind).toBe("added");
    expect(diff.files.find((file) => file.path === "src/main.ts")?.kind).toBe("modified");
  });

  it("supports STAGED and INDEX as staged-only git provider head sentinels against HEAD", async () => {
    const root = createGitRepo();
    writeFile(root, "src/main.ts", "export const value = 1;\n");
    const base = commitAll(root, "initial");

    writeFile(root, "src/main.ts", "export const value = 2;\n");
    writeFile(root, "src/staged.ts", "export const staged = true;\n");
    git(root, ["add", "src/staged.ts"]);

    const stagedDiff = await getDiff({ provider: "git", cwd: root, base, head: "STAGED" });
    const indexDiff = await getDiff({ provider: "git", cwd: root, base, head: "INDEX" });

    expect(stagedDiff.files.map((file) => file.path)).toEqual(["src/staged.ts"]);
    expect(indexDiff.files.map((file) => file.path)).toEqual(["src/staged.ts"]);
  });

  it("compares an arbitrary base to the current index for STAGED and INDEX sentinels", async () => {
    const root = createGitRepo();
    writeFile(root, "src/base.ts", "export const base = 1;\n");
    const base = commitAll(root, "base");

    writeFile(root, "src/base.ts", "export const base = 2;\n");
    writeFile(root, "src/committed.ts", "export const committed = true;\n");
    commitAll(root, "committed change");

    writeFile(root, "src/staged.ts", "export const staged = true;\n");
    writeFile(root, "src/unstaged.ts", "export const unstaged = true;\n");
    git(root, ["add", "src/staged.ts"]);

    const stagedDiff = await getDiff({ provider: "git", cwd: root, base, head: "STAGED" });
    const indexDiff = await getDiff({ provider: "git", cwd: root, base, head: "INDEX" });
    const expectedFiles = ["src/base.ts", "src/committed.ts", "src/staged.ts"];

    expect(stagedDiff.files.map((file) => file.path).sort()).toEqual(expectedFiles);
    expect(indexDiff.files.map((file) => file.path).sort()).toEqual(expectedFiles);
  });

  it("resolves non-ASCII filenames and a non-ASCII rename through the review/impact diff path (C12)", async () => {
    const root = createGitRepo();
    writeFile(root, "café.ts", "export const a = 1;\n");
    writeFile(root, "plain.ts", "export function run() {\n  return 1;\n}\n");
    const base = commitAll(root, "initial");

    writeFile(root, "café.ts", "export const a = 2;\n");
    git(root, ["mv", "plain.ts", "日本-renamed.ts"]);
    const head = commitAll(root, "unicode changes");

    const diff = await getDiff({ provider: "git", cwd: root, base, head });

    expect(diff.files.map((file) => file.path).sort()).toEqual(["café.ts", "日本-renamed.ts"]);
    const renamed = diff.files.find((file) => file.path === "日本-renamed.ts");
    expect(renamed?.kind).toBe("renamed");
    expect(renamed?.oldPath).toBe("plain.ts");
  });
  it("rejects when the Git process cannot be spawned", async () => {
    const root = createGitRepo();
    const missingCwd = path.join(root, "missing");

    await expect(getDiff({ provider: "git", cwd: missingCwd, base: "HEAD", head: "WORKTREE" })).rejects.toThrow(
      /Git diff failed:.*ENOENT/,
    );
  });
});

describe("Impact: git provider working directory", () => {
  const rangeOptions = { provider: "git" as const, base: "HEAD~1", head: "HEAD" };

  function createProjectAndSiblingRepos(): { project: string; sibling: string } {
    const project = createGitRepo();
    writeFile(project, "src/lib.ts", "export function changedFn(value: number): number {\n  return value + 1;\n}\n");
    commitAll(project, "initial");
    writeFile(project, "src/lib.ts", "export function changedFn(value: number): number {\n  return value + 2;\n}\n");
    commitAll(project, "change the function body");

    // A second repository in which `HEAD~1..HEAD` also resolves, like the checkout a tool is started from.
    const sibling = createGitRepo();
    writeFile(sibling, "docs/unrelated.md", "# one\n");
    commitAll(sibling, "initial");
    writeFile(sibling, "docs/unrelated.md", "# two\n");
    commitAll(sibling, "change the document");
    return { project, sibling };
  }

  async function inDirectory<T>(directory: string, run: () => Promise<T>): Promise<T> {
    const previous = process.cwd();
    process.chdir(directory);
    try {
      return await run();
    } finally {
      process.chdir(previous);
    }
  }

  async function collectStream(stream: AsyncGenerator<ImpactStreamChunk>): Promise<ImpactStreamChunk[]> {
    const chunks: ImpactStreamChunk[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    return chunks;
  }

  it("diffs the project root in batch analysis when cwd is omitted and the process runs in another repository", async () => {
    const { project, sibling } = createProjectAndSiblingRepos();
    const index = await buildProjectIndex(project, { cache: "off" });

    const report = await inDirectory(sibling, () => analyzeImpactFromDiff(project, index, rangeOptions));

    expect(report.changedFiles.map((file) => file.file)).toEqual(["src/lib.ts"]);
    expect(report.changedSymbols.map((symbol) => symbol.name)).toContain("changedFn");
  });

  it("diffs the project root in streaming analysis when cwd is omitted and the process runs in another repository", async () => {
    const { project, sibling } = createProjectAndSiblingRepos();
    const index = await buildProjectIndex(project, { cache: "off" });

    const chunks = await inDirectory(sibling, () =>
      collectStream(analyzeImpactStreaming(project, index, { ...rangeOptions, streamSummary: "light" })),
    );

    expect(chunks.filter((chunk) => chunk.type === "error")).toEqual([]);
    const changedNames = chunks.flatMap((chunk) => (chunk.type === "changedSymbol" ? [chunk.symbol.name] : []));
    expect(changedNames).toContain("changedFn");
    const complete = chunks.find((chunk) => chunk.type === "complete");
    expect(complete?.type === "complete" ? complete.report.changedFiles.map((file) => file.file) : []).toEqual([
      "src/lib.ts",
    ]);
  });

  it("still diffs the directory named by an explicit cwd", async () => {
    const { project, sibling } = createProjectAndSiblingRepos();
    const index = await buildProjectIndex(project, { cache: "off" });

    const report = await analyzeImpactFromDiff(project, index, { ...rangeOptions, cwd: sibling });

    expect(report.changedFiles.map((file) => file.file)).toEqual(["docs/unrelated.md"]);
    expect(report.changedSymbols.map((symbol) => symbol.name)).not.toContain("changedFn");
  });
});
