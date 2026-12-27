import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addedResolutionStems,
  collectDeletedTrackedFileDependents,
  deletedImportTargetKeys,
  pythonImportersOfPackages,
  collectTrackedFileDependents,
  externalSpecifierMatchesAddedStem,
  tsconfigAliasMappedTails,
  listUntrackedProjectFiles,
  provenMembership,
  resolveIncrementalFilePlan,
} from "../src/indexer/incremental-plan.js";
import type { ManifestFileEntry } from "../src/indexer/build-cache.js";
import {
  buildDiscoveredProjectIndex,
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildGraphDelta,
} from "../src/indexer/build-index.js";
import type { BuildOptions, BuildReport } from "../src/indexer/types.js";
import type { Edge } from "../src/types.js";
import { resolveSpecifierTargets } from "../src/util/resolution/specifier-targets.js";
import { listResolutionCandidates } from "../src/util/resolution-candidates.js";
import * as projectFilesModule from "../src/util/project-files.js";
import { cacheFolder } from "./helpers/engine.js";
import { isSymlinkUnavailable, mkTmpDir } from "./helpers/filesystem.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";

import { runGit as git } from "./helpers/git.js";

/** The file list of the incremental plan, or null when the fast path cannot be trusted. */
async function resolveIncrementalFileList(root: string, options: BuildOptions | undefined): Promise<string[] | null> {
  return (await resolveIncrementalFilePlan(root, options))?.files ?? null;
}

function fileEdge(from: string, to: string): Edge {
  return { from, to: { type: "file", path: to }, raw: `./${to}` };
}

function entry(edges: Edge[]): ManifestFileEntry {
  return { sig: "sig", edges };
}

function manifestPathFor(root: string): string {
  return path.join(cacheFolder(root), "manifest.json");
}

describe("incremental-plan dependents", () => {
  it("collects transitive dependents of changed files", () => {
    const trackedEntries: Record<string, ManifestFileEntry> = {
      "/proj/a.ts": entry([fileEdge("/proj/a.ts", "/proj/b.ts")]),
      "/proj/b.ts": entry([fileEdge("/proj/b.ts", "/proj/c.ts")]),
      "/proj/c.ts": entry([]),
    };

    const changed = new Set(["/proj/c.ts"]);
    expect(collectTrackedFileDependents(trackedEntries, changed)).toEqual(new Set(["/proj/b.ts", "/proj/a.ts"]));
  });

  it("still collects dependents of deleted tracked files", () => {
    const trackedEntries: Record<string, ManifestFileEntry> = {
      "/proj/a.ts": entry([fileEdge("/proj/a.ts", "/proj/b.ts")]),
      "/proj/b.ts": entry([]),
    };
    const deleted = new Set(["/proj/b.ts"]);
    expect(collectDeletedTrackedFileDependents(trackedEntries, deleted)).toEqual(new Set(["/proj/a.ts"]));
  });

  it("lists the directories above a deleted Python file, and no directory for another language", () => {
    const keys = deletedImportTargetKeys(["/proj/pkg/ns/mod.py", "/proj/web/app.ts"]);
    for (const target of ["/proj/pkg/ns/mod.py", "/proj/pkg/ns", "/proj/pkg", "/proj", "/proj/web/app.ts"]) {
      expect(keys.has(fileIdentityKey(target))).toBe(true);
    }
    expect(keys.has(fileIdentityKey("/proj/web"))).toBe(false);
    expect(keys.has(fileIdentityKey("/proj/pkg/__init__.py"))).toBe(false);
  });

  it("finds the Python importers of a namespace package directory and of an initializer above an added module", () => {
    const importers = pythonImportersOfPackages(
      [
        ["/proj/ns_user.py", ["/proj/ns"]],
        ["/proj/pkg_user.py", ["/proj/ns/pkg/__init__.py"]],
        ["/proj/sibling_user.py", ["/proj/ns/a.py"]],
        ["/proj/web/app.ts", ["/proj/ns"]],
      ],
      ["/proj/ns/pkg/b.py"],
    );
    expect(importers).toEqual(new Set(["/proj/ns_user.py", "/proj/pkg_user.py"]));
  });
});

describe("listUntrackedProjectFiles", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("finds new files matching project discovery patterns and excludes tracked or non-project files", async () => {
    const root = await mkTmpDir("codegraph-untracked-project-files-");
    try {
      git(root, ["init"]);
      git(root, ["config", "user.email", "tests@example.com"]);
      git(root, ["config", "user.name", "Tests"]);
      await fs.writeFile(path.join(root, "tracked.ts"), "export const tracked = 1;\n", "utf8");
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);

      await fs.writeFile(path.join(root, "fresh.ts"), "export const fresh = 1;\n", "utf8");
      await fs.writeFile(path.join(root, "notes.txt"), "not a project file pattern\n", "utf8");

      const { files } = await listUntrackedProjectFiles(root, undefined, true);
      const normalized = files.map((file) => file.replace(/\\/g, "/"));
      expect(normalized).toContain(`${root.replace(/\\/g, "/")}/fresh.ts`);
      expect(normalized.some((file) => file.endsWith("/notes.txt"))).toBe(false);
      expect(normalized.some((file) => file.endsWith("/tracked.ts"))).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("finds a new file whose extension the configuration maps to a language, and only when it is mapped", async () => {
    const root = await mkTmpDir("codegraph-untracked-project-files-mapped-");
    try {
      git(root, ["init"]);
      git(root, ["config", "user.email", "tests@example.com"]);
      git(root, ["config", "user.name", "Tests"]);
      await fs.writeFile(path.join(root, "tracked.ts"), "export const tracked = 1;\n", "utf8");
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);

      await fs.writeFile(path.join(root, "fresh.custom"), "export const fresh = 1;\n", "utf8");
      const listed = async (languageExtensions?: Record<string, string>): Promise<string[]> => {
        const { files } = await listUntrackedProjectFiles(root, undefined, true, undefined, languageExtensions);
        return files.map((file) => normalizePath(path.relative(root, file)));
      };

      expect(await listed()).toEqual([]);
      expect(await listed({ ".other": "ts" })).toEqual([]);
      expect(await listed({ ".custom": "ts" })).toEqual(["fresh.custom"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("lists a mapped file that the manifest proves a member of without screening it, and screens every other file", async () => {
    const root = await mkTmpDir("codegraph-untracked-project-files-proven-");
    try {
      git(root, ["init"]);
      git(root, ["config", "user.email", "tests@example.com"]);
      git(root, ["config", "user.name", "Tests"]);
      await fs.writeFile(path.join(root, "tracked.ts"), "export const tracked = 1;\n", "utf8");
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);

      const names = ["known.custom", "transient.custom", "fresh.custom", "known.ts"];
      for (const name of names) await fs.writeFile(path.join(root, name), "export const value = 1;\n", "utf8");
      const indexed = (name: string): string => normalizePath(path.resolve(root, name));
      const proven = provenMembership(
        {
          [indexed("known.custom")]: entry([]),
          [indexed("transient.custom")]: entry([]),
          [indexed("known.ts")]: entry([]),
        },
        new Set([indexed("transient.custom")]),
      );
      const screen = vi.spyOn(projectFilesModule, "filterDiscoveredProjectFileCandidates");
      const relative = (files: readonly string[]): string[] =>
        files.map((file) => normalizePath(path.relative(root, file))).sort();

      const { files } = await listUntrackedProjectFiles(root, undefined, true, undefined, { ".custom": "ts" }, proven);

      // A transient entry proves nothing: discovery did not list the file when it was indexed. A file with a built-in
      // extension was screened before, and stays screened. A proven file stays in the list without a screening: an update
      // compares its stat with the manifest's, the only way to find that an untracked file changed.
      expect(relative(screen.mock.calls[0]![1])).toEqual(["fresh.custom", "known.ts", "transient.custom"]);
      expect(relative(files)).toEqual(["fresh.custom", "known.custom", "known.ts", "transient.custom"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("returns an empty list when Git is unavailable", async () => {
    const root = await mkTmpDir("codegraph-untracked-project-files-disabled-");
    try {
      const { files } = await listUntrackedProjectFiles(root, undefined, false);
      expect(files).toEqual([]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("includes gitignored untracked files when useGitignore is false, instead of giving up", async () => {
    const root = await mkTmpDir("codegraph-untracked-project-files-no-gitignore-");
    try {
      git(root, ["init"]);
      git(root, ["config", "user.email", "tests@example.com"]);
      git(root, ["config", "user.name", "Tests"]);
      await fs.writeFile(path.join(root, ".gitignore"), "ignored.ts\n", "utf8");
      await fs.writeFile(path.join(root, "tracked.ts"), "export const tracked = 1;\n", "utf8");
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);

      await fs.writeFile(path.join(root, "ignored.ts"), "export const ignored = 1;\n", "utf8");

      const { files: respectingGitignore } = await listUntrackedProjectFiles(root, undefined, true);
      expect(respectingGitignore.some((file) => file.endsWith("/ignored.ts"))).toBe(false);

      const { files: includingGitignored } = await listUntrackedProjectFiles(root, { useGitignore: false }, true);
      const normalized = includingGitignored.map((file) => file.replace(/\\/g, "/"));
      expect(normalized.some((file) => file.endsWith("/ignored.ts"))).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("excludes untracked symlinks whose realpath escapes the project root", async () => {
    const root = await mkTmpDir("codegraph-untracked-project-files-symlink-root-");
    const outside = await mkTmpDir("codegraph-untracked-project-files-symlink-outside-");
    try {
      git(root, ["init"]);
      git(root, ["config", "user.email", "tests@example.com"]);
      git(root, ["config", "user.name", "Tests"]);
      await fs.writeFile(path.join(root, "tracked.ts"), "export const tracked = 1;\n", "utf8");
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);

      const outsideFile = path.join(outside, "secret.ts");
      const linkedFile = path.join(root, "linked-secret.ts");
      await fs.writeFile(outsideFile, "export const secret = 1;\n", "utf8");
      try {
        await fs.symlink(outsideFile, linkedFile, "file");
      } catch (error) {
        if (isSymlinkUnavailable(error)) return;
        throw error;
      }

      const { files } = await listUntrackedProjectFiles(root, undefined, true);
      const normalized = files.map((file) => file.replace(/\\/g, "/"));
      expect(normalized.some((file) => file.endsWith("/linked-secret.ts"))).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});

describe("resolveIncrementalFileList", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns null when no manifest exists yet", async () => {
    const root = await mkTmpDir("codegraph-resolve-incremental-no-manifest-");
    try {
      await fs.writeFile(path.join(root, "a.ts"), "export const a = 1;\n", "utf8");
      expect(await resolveIncrementalFileList(root, { cache: "disk" })).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("returns null for older manifests that do not record build options", async () => {
    const root = await mkTmpDir("codegraph-resolve-incremental-missing-build-options-");
    try {
      git(root, ["init"]);
      git(root, ["config", "user.email", "tests@example.com"]);
      git(root, ["config", "user.name", "Tests"]);
      await fs.writeFile(path.join(root, "a.ts"), "export const a = 1;\n", "utf8");
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);
      await buildProjectIndex(root, { cache: "disk" });

      const manifestPath = manifestPathFor(root);
      const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as { buildOptions?: unknown };
      delete manifest.buildOptions;
      await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

      expect(await resolveIncrementalFileList(root, { cache: "disk" })).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("returns null for non-Git projects even with a manifest present", async () => {
    const root = await mkTmpDir("codegraph-resolve-incremental-non-git-");
    try {
      await fs.writeFile(path.join(root, "a.ts"), "export const a = 1;\n", "utf8");
      await buildProjectIndex(root, { cache: "disk" });
      expect(await resolveIncrementalFileList(root, { cache: "disk" })).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("returns null when --cache-strict is requested", async () => {
    const root = await mkTmpDir("codegraph-resolve-cache-strict-");
    try {
      git(root, ["init"]);
      git(root, ["config", "user.email", "tests@example.com"]);
      git(root, ["config", "user.name", "Tests"]);
      await fs.writeFile(path.join(root, "a.ts"), "export const a = 1;\n", "utf8");
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);
      await buildProjectIndex(root, { cache: "disk" });

      expect(await resolveIncrementalFileList(root, { cache: "disk", cacheStrict: true })).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("returns null when discovery options changed since the manifest was written", async () => {
    const root = await mkTmpDir("codegraph-resolve-incremental-discovery-change-");
    try {
      git(root, ["init"]);
      git(root, ["config", "user.email", "tests@example.com"]);
      git(root, ["config", "user.name", "Tests"]);
      await fs.writeFile(path.join(root, "a.ts"), "export const a = 1;\n", "utf8");
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);
      await buildProjectIndex(root, { cache: "disk" });

      const changedDiscovery = { cache: "disk" as const, discovery: { ignoreGlobs: ["**/*.spec.ts"] } };
      expect(await resolveIncrementalFileList(root, changedDiscovery)).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves tracked and newly created untracked files without a full recursive scan", async () => {
    const root = await mkTmpDir("codegraph-resolve-incremental-fast-path-");
    try {
      git(root, ["init"]);
      git(root, ["config", "user.email", "tests@example.com"]);
      git(root, ["config", "user.name", "Tests"]);
      await fs.writeFile(path.join(root, "tracked.ts"), "export const tracked = 1;\n", "utf8");
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);
      await buildProjectIndex(root, { cache: "disk" });

      await fs.writeFile(path.join(root, "fresh.ts"), "export const fresh = 1;\n", "utf8");
      const scanSpy = vi.spyOn(projectFilesModule, "listProjectFiles");

      const files = await resolveIncrementalFileList(root, { cache: "disk" });

      expect(files).not.toBeNull();
      const normalized = (files ?? []).map((file) => file.replace(/\\/g, "/"));
      expect(normalized.some((file) => file.endsWith("/tracked.ts"))).toBe(true);
      expect(normalized.some((file) => file.endsWith("/fresh.ts"))).toBe(true);
      expect(scanSpy).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves modified and deleted tracked files after a new commit without a full recursive scan", async () => {
    const root = await mkTmpDir("codegraph-resolve-incremental-commit-diff-");
    try {
      git(root, ["init"]);
      git(root, ["config", "user.email", "tests@example.com"]);
      git(root, ["config", "user.name", "Tests"]);
      await fs.writeFile(path.join(root, "kept.ts"), "export const kept = 1;\n", "utf8");
      await fs.writeFile(path.join(root, "removed.ts"), "export const removed = 1;\n", "utf8");
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);
      await buildProjectIndex(root, { cache: "disk" });

      await fs.writeFile(path.join(root, "kept.ts"), "export const kept = 2;\n", "utf8");
      await fs.rm(path.join(root, "removed.ts"));
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "head"]);

      const scanSpy = vi.spyOn(projectFilesModule, "listProjectFiles");
      const files = await resolveIncrementalFileList(root, { cache: "disk" });

      expect(files).not.toBeNull();
      const normalized = (files ?? []).map((file) => file.replace(/\\/g, "/"));
      expect(normalized.some((file) => file.endsWith("/kept.ts"))).toBe(true);
      expect(normalized.some((file) => file.endsWith("/removed.ts"))).toBe(false);
      expect(scanSpy).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a newly staged (git add, not committed) file without a full recursive scan", async () => {
    const root = await mkTmpDir("codegraph-resolve-incremental-staged-");
    try {
      git(root, ["init"]);
      git(root, ["config", "user.email", "tests@example.com"]);
      git(root, ["config", "user.name", "Tests"]);
      await fs.writeFile(path.join(root, "tracked.ts"), "export const tracked = 1;\n", "utf8");
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);
      await buildProjectIndex(root, { cache: "disk" });

      // A staged-but-uncommitted file is neither a tracked manifest entry nor reported by
      // `git ls-files --others` (staging removes it from "untracked"), so only a diff
      // against the working tree (not just the commit) can find it while HEAD is unmoved.
      const stagedPath = path.join(root, "staged.ts");
      await fs.writeFile(stagedPath, "export const staged = 1;\n", "utf8");
      git(root, ["add", "staged.ts"]);

      const scanSpy = vi.spyOn(projectFilesModule, "listProjectFiles");
      const files = await resolveIncrementalFileList(root, { cache: "disk" });

      expect(files).not.toBeNull();
      const normalized = (files ?? []).map((file) => file.replace(/\\/g, "/"));
      expect(normalized.some((file) => file.endsWith("/tracked.ts"))).toBe(true);
      expect(normalized.some((file) => file.endsWith("/staged.ts"))).toBe(true);
      expect(scanSpy).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
  it.each([
    { unborn: true, explicitRange: false },
    { unborn: false, explicitRange: true },
  ])(
    "keeps reconciled restoration candidates (unborn=$unborn, explicitRange=$explicitRange)",
    async ({ unborn, explicitRange }) => {
      const root = await mkTmpDir("cg-reconciled-restoration-");
      const options = {
        cache: "disk" as const,
        threads: 1,
        logLevel: "silent" as const,
        ...(explicitRange ? { gitBase: "HEAD", gitHead: "WORKTREE" } : {}),
      };
      const target = path.join(root, "target.ts");
      const main = path.join(root, "main.ts");
      const update = async () => {
        const context = projectFilesModule.createProjectDiscoveryContext(root);
        const plan = await resolveIncrementalFilePlan(root, options, context);
        if (!plan) throw new Error("expected a reusable file plan");
        return buildDiscoveredProjectIndex(root, { ...options, discoveryContext: context }, { incrementalPlan: plan });
      };
      try {
        git(root, ["init", "-q"]);
        git(root, ["config", "user.email", "tests@example.com"]);
        git(root, ["config", "user.name", "Tests"]);
        await fs.writeFile(target, "export function value() { return 1; }\n");
        await fs.writeFile(main, 'import { value } from "./target";\nexport const run = value();\n');
        await fs.mkdir(path.join(root, "other"));
        await fs.writeFile(path.join(root, "other", "target.ts"), "export function value() { return 99; }\n");
        git(root, ["add", "."]);
        if (!unborn) git(root, ["commit", "-qm", "base"]);
        await buildProjectIndex(root, options);
        await fs.unlink(target);
        expect((await update()).byFile.has(fileIdentityKey(target))).toBe(false);
        git(root, ["checkout", "--", "target.ts"]);
        const restored = await update();
        const cold = await buildProjectIndex(root, { ...options, cache: "off" });
        expect(restored.byFile.has(fileIdentityKey(target))).toBe(true);
        expect(restored.byFile.get(fileIdentityKey(main))?.imports[0]?.resolved).toBe(normalizePath(target));
        expect([...restored.byFile.keys()].sort()).toEqual([...cold.byFile.keys()].sort());
        expect(new Set(restored.graph.edges)).toEqual(new Set(cold.graph.edges));
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["missing", "invalid", "older epoch"] as const)(
    "restores tracked files from a manifest with %s dirty-path metadata",
    async (metadata) => {
      const root = await mkTmpDir("cg-incremental-restored-migration-");
      const options: BuildOptions = { cache: "disk", threads: 1, logLevel: "silent" };
      try {
        git(root, ["init", "-q"]);
        git(root, ["config", "user.email", "tests@example.com"]);
        git(root, ["config", "user.name", "Tests"]);
        const target = path.join(root, "restored.ts");
        await fs.writeFile(target, "export const restored = 1;\n");
        await fs.writeFile(path.join(root, "main.ts"), 'import { restored } from "./restored";\n');
        git(root, ["add", "."]);
        git(root, ["commit", "-qm", "base"]);
        await buildProjectIndex(root, options);
        await fs.unlink(target);
        await buildProjectIndexIncremental(root, options);
        git(root, ["checkout", "--", "restored.ts"]);
        const manifestPath = manifestPathFor(root);
        const stored = JSON.parse(await fs.readFile(manifestPath, "utf8")) as {
          gitDirtyFiles?: unknown;
          buildOptions: { coreAlgorithmEpoch: number };
        };
        if (metadata === "invalid") stored.gitDirtyFiles = ["../outside.ts"];
        else delete stored.gitDirtyFiles;
        if (metadata === "older epoch") stored.buildOptions.coreAlgorithmEpoch = 0;
        await fs.writeFile(manifestPath, JSON.stringify(stored));
        const plan = await resolveIncrementalFilePlan(root, options);
        if (metadata === "older epoch") {
          expect(plan).toBeNull();
        } else {
          expect(plan?.files.some((file) => file.endsWith("/restored.ts"))).toBe(true);
        }
        const incremental = await buildProjectIndexIncremental(root, options);
        const cold = await buildProjectIndex(root, { ...options, cache: "off" });
        expect([...incremental.byFile.keys()].sort()).toEqual([...cold.byFile.keys()].sort());
        expect(new Set(incremental.graph.edges)).toEqual(new Set(cold.graph.edges));
        expect(incremental.byFile.size).toBe(2);
        const upgraded = JSON.parse(await fs.readFile(manifestPath, "utf8")) as { gitDirtyFiles?: string[] };
        expect(upgraded.gitDirtyFiles).toEqual([]);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { subdirectory: false, alias: false },
    { subdirectory: true, alias: false },
    { subdirectory: false, alias: true },
    { subdirectory: true, alias: true },
  ])(
    "rediscovers restored tracked files (subdirectory=$subdirectory, alias=$alias)",
    async ({ subdirectory, alias }) => {
      const root = await mkTmpDir("cg-incremental-restored-plan-");
      const aliasParent = await mkTmpDir("cg-incremental-restored-plan-alias-");
      const project = subdirectory ? path.join(root, "project") : root;
      let scanRoot = project;
      try {
        git(root, ["init", "-q"]);
        git(root, ["config", "user.email", "tests@example.com"]);
        git(root, ["config", "user.name", "Tests"]);
        await fs.mkdir(path.join(project, "src", "nested"), { recursive: true });
        await fs.mkdir(path.join(project, "src", "excluded"), { recursive: true });
        await fs.writeFile(path.join(project, "src", "nested", "restored.ts"), "export const restored = 1;\n");
        await fs.writeFile(path.join(project, "src", "main.ts"), 'import { restored } from "./nested/restored";\n');
        await fs.writeFile(path.join(project, "src", "excluded", "decoy.ts"), "export const restored = 99;\n");
        await fs.writeFile(path.join(root, "outside.ts"), "export const restored = 100;\n");
        git(root, ["add", "."]);
        git(root, ["commit", "-qm", "base"]);
        if (alias) {
          scanRoot = path.join(aliasParent, "project");
          try {
            await fs.symlink(project, scanRoot, "dir");
          } catch (error) {
            if (isSymlinkUnavailable(error)) return;
            throw error;
          }
        }
        const options: BuildOptions = {
          cache: "disk",
          threads: 1,
          logLevel: "silent",
          discovery: { includeGlobs: ["src/**/*.ts"], ignoreGlobs: ["src/excluded/**"] },
        };
        await buildProjectIndex(scanRoot, options);
        await fs.unlink(path.join(project, "src", "nested", "restored.ts"));
        const deleted = await buildProjectIndexIncremental(scanRoot, options);
        expect([...deleted.byFile.keys()].some((file) => file.endsWith("/restored.ts"))).toBe(false);
        git(project, ["checkout", "--", "src/nested/restored.ts"]);
        const context = projectFilesModule.createProjectDiscoveryContext(scanRoot);
        const scanSpy = vi.spyOn(projectFilesModule, "listProjectFiles");
        const plan = await resolveIncrementalFilePlan(scanRoot, options, context);
        expect(plan).not.toBeNull();
        if (!plan) throw new Error("expected a Git-backed file plan");
        const relative = (files: Iterable<string>): string[] =>
          Array.from(files, (file) => path.relative(scanRoot, file).replace(/\\/g, "/")).sort();
        expect(relative(plan.files)).toEqual(["src/main.ts", "src/nested/restored.ts"]);
        expect(relative(plan.workingTreeDiffFiles)).toEqual(["src/nested/restored.ts"]);
        expect(scanSpy).not.toHaveBeenCalled();
        const incremental = await buildDiscoveredProjectIndex(
          scanRoot,
          { ...options, discoveryContext: context },
          { incrementalPlan: plan },
        );
        const cold = await buildProjectIndex(scanRoot, { ...options, cache: "off" });
        expect(relative(incremental.byFile.keys())).toEqual(relative(cold.byFile.keys()));
        expect(new Set(incremental.graph.edges)).toEqual(new Set(cold.graph.edges));
      } finally {
        vi.restoreAllMocks();
        if (scanRoot !== project) await fs.unlink(scanRoot).catch(() => {});
        await fs.rm(aliasParent, { recursive: true, force: true });
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("added-file specifier stems", () => {
  it("matches a python module, a C include, an alias tail, and an entry-file directory", () => {
    const stems = addedResolutionStems([
      "/proj/app/util.py",
      "/proj/lib.h",
      "/proj/lib/target.ts",
      "/proj/pkg/__init__.py",
      "/proj/widget/index.ts",
    ]);
    expect(stems).toContain("util");
    expect(stems).toContain("lib");
    expect(stems).toContain("target");
    expect(stems).toContain("pkg");
    expect(stems).toContain("index");
    expect(stems).toContain("__init__");
    expect(stems).toContain("widget");
    expect(externalSpecifierMatchesAddedStem("app.util", "python", stems)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("lib.h", "c", stems)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("@alias/target", "ts", stems)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("pkg", "python", stems)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("./widget", "ts", stems)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("./other", "ts", stems)).toBe(false);
    const mapped = tsconfigAliasMappedTails("@exact", { "@exact": ["./lib/target.ts"] });
    expect(mapped).toEqual(["./lib/target.ts"]);
    expect(externalSpecifierMatchesAddedStem("@exact", "ts", stems, mapped)).toBe(true);
    // A fallback target counts: only the second target matches the added file.
    const fallback = tsconfigAliasMappedTails("@lib/target", { "@lib/*": ["missing/miss-*", "lib/*"] });
    expect(fallback).toEqual(["missing/miss-target", "lib/target"]);
    expect(externalSpecifierMatchesAddedStem("@lib/target", "ts", stems, fallback)).toBe(true);
    expect(
      externalSpecifierMatchesAddedStem(
        "@lib/other",
        "ts",
        stems,
        tsconfigAliasMappedTails("@lib/other", { "@lib/*": ["missing/miss-*", "lib/*"] }),
      ),
    ).toBe(false);
  });

  it("matches a declaration file by its source stem and an index declaration by its directory", () => {
    const stems = addedResolutionStems(["/proj/types/foo.d.ts", "/proj/api/index.d.mts"]);
    expect(externalSpecifierMatchesAddedStem("./types/foo", "ts", stems)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("./api", "ts", stems)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("./types/bar", "ts", stems)).toBe(false);
  });

  it("uses language-specific import segments, directory imports, and C# namespace imports", () => {
    const javaStems = addedResolutionStems(["/proj/p/Item.java"], "java");
    const kotlinStems = addedResolutionStems(["/proj/p/Item.kt"], "kotlin");
    const rustStems = addedResolutionStems(["/proj/foo.rs"], "rust");
    const goStems = addedResolutionStems(["/proj/thing/widget.go"], "go");
    const csharpFiles = ["/proj/p/Thing.cs"];
    const csharpStems = addedResolutionStems(csharpFiles, "csharp");

    expect(externalSpecifierMatchesAddedStem("p.Item", "java", javaStems)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("p.Item", "kotlin", kotlinStems)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("crate::foo", "rust", rustStems)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("crate::foo::Thing", "rust", rustStems)).toBe(true);
    expect(goStems).toContain("thing");
    expect(externalSpecifierMatchesAddedStem("example.com/probe/thing", "go", goStems)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("example.com/probe/other", "go", goStems)).toBe(false);
    expect(externalSpecifierMatchesAddedStem("P", "csharp", csharpStems, [], csharpFiles)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("P", "csharp", csharpStems, [], ["/proj/p/Thing.ts"])).toBe(false);
  });

  it("leaves unrelated Rust and non-Rust specifiers to the ordinary stem rules", () => {
    const files = ["/proj/package/src/lib.rs"];
    const rustStems = addedResolutionStems(files, "rust");
    expect(externalSpecifierMatchesAddedStem("crate::lib::Item", "rust", rustStems)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("other_crate::Item", "rust", rustStems)).toBe(false);
    const tsStems = addedResolutionStems(files, "ts");
    expect(externalSpecifierMatchesAddedStem("./lib.rs", "ts", tsStems)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("other_crate", "ts", tsStems)).toBe(false);
  });

  it("re-resolves declaration imports for added files under a configured language extension", () => {
    // `Helpers.jvm` is mapped to Kotlin, so the stem `Helpers` never matches `p.Widget`.
    // Only the file's language triggers re-resolution.
    const files = ["/proj/p/Helpers.jvm"];
    const stems = addedResolutionStems(files, "kotlin");
    const kotlin = (file: string): string | undefined => (file.endsWith(".jvm") ? "kotlin" : undefined);
    expect(externalSpecifierMatchesAddedStem("p.Widget", "kotlin", stems, [], files, kotlin)).toBe(true);
    // Another language's importer is unaffected by the Kotlin file.
    expect(externalSpecifierMatchesAddedStem("p.Widget", "java", stems, [], files, kotlin)).toBe(false);
    // Without the language mapping the unknown suffix matches nothing.
    expect(externalSpecifierMatchesAddedStem("p.Widget", "kotlin", stems, [], files)).toBe(false);
    expect(externalSpecifierMatchesAddedStem("p.Widget", "kotlin", stems, [], files, () => undefined)).toBe(false);
  });

  it("treats an SCSS directory index partial as the directory it loads", () => {
    const partial = addedResolutionStems(["/proj/lib/_index.scss"], "scss");
    expect(partial).toContain("_index");
    expect(partial).toContain("lib");
    expect(externalSpecifierMatchesAddedStem("lib", "scss", partial)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("./lib", "scss", partial)).toBe(true);
    const index = addedResolutionStems(["/proj/lib/index.scss"], "scss");
    expect(externalSpecifierMatchesAddedStem("lib", "scss", index)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("./lib", "scss", index)).toBe(true);
    // A non-SCSS importer does not treat `_index.scss` as that directory's entry file.
    const typescript = addedResolutionStems(["/proj/lib/_index.scss"], "ts");
    expect(externalSpecifierMatchesAddedStem("lib", "ts", typescript)).toBe(false);
    expect(externalSpecifierMatchesAddedStem("_index", "ts", typescript)).toBe(true);
  });

  it("treats an SCSS partial as the stem its URL names, and only for SCSS importers", () => {
    const files = ["/proj/styles/_c.scss", "/proj/lib/_index.scss", "/proj/styles/__w.scss", "/proj/styles/plain.scss"];
    const stems = addedResolutionStems(files, "scss");
    // `@use "c"` and its spellings reach `_c.scss`; `lib` and `lib/index` reach `lib/_index.scss`.
    for (const specifier of [
      "c",
      "./c",
      "../styles/c",
      "c.scss",
      "_c",
      "_c.scss",
      "lib",
      "./lib",
      "lib/index",
      "index",
    ]) {
      expect(externalSpecifierMatchesAddedStem(specifier, "scss", stems), specifier).toBe(true);
    }
    expect(externalSpecifierMatchesAddedStem("plain", "scss", stems)).toBe(true);
    // A second underscore makes no partial of `_w`, and a URL no added file names matches nothing.
    for (const specifier of ["w", "_w", "other", "./other", "styles"]) {
      expect(externalSpecifierMatchesAddedStem(specifier, "scss", stems), specifier).toBe(false);
    }
    // Another importer language never reaches a partial by the bare name: only SCSS importers resolve partials.
    for (const languageId of ["ts", "css", "less", "default"]) {
      const other = addedResolutionStems(files, languageId);
      expect(externalSpecifierMatchesAddedStem("c", languageId, other), languageId).toBe(false);
      expect(externalSpecifierMatchesAddedStem("lib", languageId, other), languageId).toBe(false);
      expect(externalSpecifierMatchesAddedStem("_c", languageId, other), languageId).toBe(true);
    }
  });

  it("flags every URL the resolver sends to a Sass partial, and a partial only for those URLs", async () => {
    const root = await mkTmpDir("cg-scss-partial-stems-");
    try {
      const write = async (relative: string): Promise<string> => {
        const file = normalizePath(path.join(root, relative));
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, "$a: 1;\n", "utf8");
        return file;
      };
      const main = await write("styles/main.scss");
      const nested = await write("styles/sub/nested.scss");
      const partials = {
        c: await write("styles/_c.scss"),
        d: await write("styles/sub/_d.scss"),
        lib: await write("styles/lib/_index.scss"),
        plain: await write("styles/plain/index.scss"),
      };
      const cases: Array<{ from: string; url: string; target: string }> = [
        { from: main, url: "c", target: partials.c },
        { from: main, url: "./c", target: partials.c },
        { from: main, url: "c.scss", target: partials.c },
        { from: main, url: "_c", target: partials.c },
        { from: main, url: "sub/d", target: partials.d },
        { from: nested, url: "../c", target: partials.c },
        { from: nested, url: "d", target: partials.d },
        { from: main, url: "lib", target: partials.lib },
        { from: main, url: "lib/index", target: partials.lib },
        { from: main, url: "plain", target: partials.plain },
      ];
      for (const { from, url, target } of cases) {
        const resolved = await resolveSpecifierTargets(from, url, "scss", {
          projectRoot: root,
          resolutionKind: "stylesheet",
        });
        expect(resolved.files.map(normalizePath), url).toEqual([target]);
        const stems = addedResolutionStems([target], "scss");
        expect(externalSpecifierMatchesAddedStem(url, "scss", stems), url).toBe(true);
      }
      // A URL the resolver leaves external matches no partial of another name.
      for (const url of ["e", "./e", "lib2", "plains"]) {
        const resolved = await resolveSpecifierTargets(main, url, "scss", {
          projectRoot: root,
          resolutionKind: "stylesheet",
        });
        expect(resolved.files, url).toEqual([]);
        const stems = addedResolutionStems(Object.values(partials), "scss");
        expect(externalSpecifierMatchesAddedStem(url, "scss", stems), url).toBe(false);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("matches a specifier of only dots against the directory it names from the importer", () => {
    const stems = addedResolutionStems(["/proj/src/helper/index.ts"]);
    const matches = (specifier: string, importer?: string): boolean =>
      externalSpecifierMatchesAddedStem(specifier, "ts", stems, [], [], undefined, importer);
    // `.` and `./` from a file in the directory, `..`, `../`, and `../..` from below it.
    expect(matches(".", "/proj/src/helper/index.test.ts")).toBe(true);
    expect(matches("./", "/proj/src/helper/stream.ts")).toBe(true);
    expect(matches("..", "/proj/src/helper/sub/leaf.ts")).toBe(true);
    expect(matches("../", "/proj/src/helper/sub/leaf.ts")).toBe(true);
    expect(matches("../..", "/proj/src/helper/sub/deeper/leaf.ts")).toBe(true);
    // The dots name another directory, or no importer says which one.
    expect(matches(".", "/proj/src/other/index.test.ts")).toBe(false);
    expect(matches("..", "/proj/src/helper/stream.ts")).toBe(false);
    expect(matches(".")).toBe(false);
    // A file named like the directory, beside it, ranks before the directory's index and satisfies the dots too.
    const sibling = addedResolutionStems(["/proj/src/helper.ts"]);
    const importer = "/proj/src/helper/index.test.ts";
    expect(externalSpecifierMatchesAddedStem(".", "ts", sibling, [], [], undefined, importer)).toBe(true);
    // A Python relative import is rebound by its own rule, and dots there are no directory path.
    const python = addedResolutionStems(["/proj/pkg/__init__.py"], "python");
    expect(externalSpecifierMatchesAddedStem(".", "python", python, [], [], undefined, "/proj/pkg/mod.py")).toBe(false);
  });

  it("reads a directory through the index files the resolver probes there, and no other file", () => {
    const directory = path.join("/proj", "src", "helper");
    const importer = path.join(directory, "index.test.ts");
    const dots = (file: string): boolean =>
      externalSpecifierMatchesAddedStem(".", "ts", addedResolutionStems([file]), [], [], undefined, importer);
    // Every `index` file the resolver probes for the directory satisfies the dots, whatever its extension.
    const entries = listResolutionCandidates(directory).filter((candidate) => path.dirname(candidate) === directory);
    expect(entries.length).toBeGreaterThan(1);
    for (const entry of entries) expect(dots(entry), entry).toBe(true);
    // A package manifest, a Python initializer, and a Rust module file are no entry of a directory import by dots.
    // A memory cache never holds the JSON manifest, so every build counts it as added and would extract each importer.
    for (const name of ["package.json", "__init__.py", "mod.rs", "index.test.ts"]) {
      expect(dots(path.join(directory, name)), name).toBe(false);
    }
  });

  it("matches a file name that holds a # or a ?, and the name before them", () => {
    const hash = addedResolutionStems(["/proj/q#1.ts"]);
    expect(externalSpecifierMatchesAddedStem("./q#1", "ts", hash)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("./q#2", "ts", hash)).toBe(false);
    const query = addedResolutionStems(["/proj/z?raw.ts"]);
    expect(externalSpecifierMatchesAddedStem("./z?raw", "ts", query)).toBe(true);
    // A document link or a bundler query names the file before the fragment or the query.
    const guide = addedResolutionStems(["/proj/docs/guide.md"]);
    expect(externalSpecifierMatchesAddedStem("./docs/guide.md#install", "markdown", guide)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("./docs/guide.md?plain=1", "markdown", guide)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("./docs/other.md#install", "markdown", guide)).toBe(false);
  });

  it("matches a specifier of only dots that carries a fragment or a query", () => {
    const stems = addedResolutionStems(["/proj/docs/index.md"]);
    const matches = (specifier: string, importer: string): boolean =>
      externalSpecifierMatchesAddedStem(specifier, "markdown", stems, [], [], undefined, importer);
    expect(matches("./#top", "/proj/docs/guide.md")).toBe(true);
    expect(matches("./?raw", "/proj/docs/guide.md")).toBe(true);
    expect(matches("../#top", "/proj/docs/sub/page.md")).toBe(true);
    expect(matches("..?x=1", "/proj/docs/sub/page.md")).toBe(true);
    // The dots of another directory match nothing.
    expect(matches("./#top", "/proj/other/guide.md")).toBe(false);
    expect(matches("../#top", "/proj/docs/guide.md")).toBe(false);
  });

  it("matches a specifier that spells the whole file name, and no other name", () => {
    const stems = addedResolutionStems(["/proj/docs/guide.md", "/proj/foo.zig", "/proj/src/Layout.astro"]);
    expect(externalSpecifierMatchesAddedStem("./docs/guide.md", "markdown", stems)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("foo.zig", "zig", stems)).toBe(true);
    expect(externalSpecifierMatchesAddedStem("../src/Layout.astro", "astro", stems)).toBe(true);
    // The stem alone still matches, as for any language.
    expect(externalSpecifierMatchesAddedStem("./docs/guide", "markdown", stems)).toBe(true);
    // Another file, and the same stem with another extension, are not named by a whole file name.
    expect(externalSpecifierMatchesAddedStem("./docs/other.md", "markdown", stems)).toBe(false);
    expect(externalSpecifierMatchesAddedStem("./docs/guide.rst", "markdown", stems)).toBe(false);
    expect(externalSpecifierMatchesAddedStem("bar.zig", "zig", stems)).toBe(false);
  });
});

describe("incremental discovery parity", () => {
  it.each([
    {
      name: "configured ignore",
      file: "samples/changed.ts",
      discovery: { ignoreGlobs: ["samples/**"] },
      included: false,
    },
    { name: "default ignore", file: "dist/changed.ts", discovery: undefined, included: false },
    {
      name: "explicit include of output",
      file: "dist/changed.ts",
      discovery: { includeGlobs: ["**/*.ts"] },
      included: true,
    },
    { name: "custom extension", file: "src/changed.custom", discovery: undefined, included: true },
  ])("keeps $name consistent across Git reconciliation, delta, and rebuild", async ({ file, discovery, included }) => {
    const root = await mkTmpDir("cg-incremental-discovery-");
    try {
      git(root, ["init"]);
      git(root, ["config", "user.email", "tests@example.com"]);
      git(root, ["config", "user.name", "Tests"]);
      const dependency = path.join(root, "src", "dependency.ts");
      const changed = path.join(root, file);
      await fs.mkdir(path.dirname(dependency), { recursive: true });
      await fs.mkdir(path.dirname(changed), { recursive: true });
      await fs.writeFile(dependency, "export const dependency = 1;\n");
      await fs.writeFile(changed, "export const value = 1;\n");
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);
      const options: BuildOptions = {
        cache: "disk",
        threads: 1,
        logLevel: "silent",
        ...(discovery ? { discovery } : {}),
        languageExtensions: { ".custom": "ts" },
      };
      await buildProjectIndex(root, options);
      await fs.writeFile(changed, 'import "../src/dependency";\nexport const value = 2;\n');
      const staged = path.join(root, "src", "staged.ts");
      await fs.writeFile(staged, "export const staged = 1;\n");
      git(root, ["add", "src/staged.ts"]);
      const expected = ["src/dependency.ts", "src/staged.ts", ...(included ? [file] : [])].sort();
      const relativeFiles = (files: Iterable<string>): string[] =>
        Array.from(files, (entry) => path.relative(root, entry).replace(/\\/g, "/")).sort();
      expect(relativeFiles((await resolveIncrementalFileList(root, options)) ?? [])).toEqual(expected);

      const delta = await buildGraphDelta(root, { ...options, gitBase: "HEAD", gitHead: "WORKTREE" });
      expect(delta.changedFiles).toEqual(["src/staged.ts", ...(included ? [file] : [])].sort());
      expect(delta.added).toEqual(
        included ? [{ from: file, to: { type: "file", path: "src/dependency.ts" }, raw: "../src/dependency" }] : [],
      );
      const report: BuildReport = { timings: {} };
      const incremental = await buildProjectIndexIncremental(root, { ...options, report });
      const cold = await buildProjectIndex(root, { ...options, cache: "off" });
      expect(relativeFiles(incremental.byFile.keys())).toEqual(expected);
      expect(relativeFiles(incremental.graph.nodes)).toEqual(relativeFiles(cold.graph.nodes));
      expect(incremental.graph.edges).toEqual(cold.graph.edges);
      expect(report.files?.total).toBe(expected.length);
      const manifest = JSON.parse(await fs.readFile(manifestPathFor(root), "utf8")) as {
        files: Record<string, ManifestFileEntry>;
      };
      expect(Object.keys(manifest.files).sort()).toEqual(expected);
      const repeated = await buildProjectIndexIncremental(root, options);
      expect(relativeFiles(repeated.byFile.keys())).toEqual(expected);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([".gitignore", ".git/info/exclude", "core.excludesFile"])(
    "keeps tracked files excluded by %s out of every discovery consumer",
    async (ignoreSource) => {
      const root = await mkTmpDir("cg-incremental-git-ignore-");
      try {
        git(root, ["init"]);
        git(root, ["config", "user.email", "tests@example.com"]);
        git(root, ["config", "user.name", "Tests"]);
        const dependency = path.join(root, "src", "dependency.ts");
        const ignored = path.join(root, "samples", "drop.ts");
        const kept = path.join(root, "samples", "keep.ts");
        await fs.mkdir(path.dirname(dependency), { recursive: true });
        await fs.mkdir(path.dirname(ignored), { recursive: true });
        const ignoreFile = path.join(root, ignoreSource === "core.excludesFile" ? "global-excludes.txt" : ignoreSource);
        await fs.writeFile(ignoreFile, "samples/*.ts\nsamples/.gitignore\n");
        if (ignoreSource === "core.excludesFile") git(root, ["config", "core.excludesFile", ignoreFile]);
        await fs.writeFile(path.join(root, "samples", ".gitignore"), "!keep.ts\n");
        await fs.writeFile(dependency, "export const dependency = 1;\n");
        await fs.writeFile(ignored, "export const dropped = 1;\n");
        await fs.writeFile(kept, "export const kept = 1;\n");
        git(root, ["add", "-f", "."]);
        git(root, ["commit", "-m", "base"]);
        const options: BuildOptions = {
          cache: "disk",
          threads: 1,
          logLevel: "silent",
          discovery: { includeGlobs: ["**/*.ts"] },
        };
        const relativeFiles = (files: Iterable<string>): string[] =>
          Array.from(files, (file) => path.relative(root, file).replace(/\\/g, "/")).sort();
        const expected = ["samples/keep.ts", "src/dependency.ts"];
        expect(relativeFiles((await buildProjectIndex(root, options)).byFile.keys())).toEqual(expected);
        await fs.writeFile(ignored, 'import "../src/dependency";\nexport const dropped = 2;\n');
        await fs.writeFile(kept, 'import "../src/dependency";\nexport const kept = 2;\n');
        expect(relativeFiles((await resolveIncrementalFileList(root, options)) ?? [])).toEqual(expected);
        const delta = await buildGraphDelta(root, { ...options, gitBase: "HEAD", gitHead: "WORKTREE" });
        expect(delta.changedFiles).toEqual(["samples/keep.ts"]);
        expect(delta.added).toEqual([
          { from: "samples/keep.ts", to: { type: "file", path: "src/dependency.ts" }, raw: "../src/dependency" },
        ]);
        expect(delta.removed).toEqual([]);
        const incremental = await buildProjectIndexIncremental(root, options);
        const cold = await buildProjectIndex(root, { ...options, cache: "off" });
        expect(relativeFiles(incremental.byFile.keys())).toEqual(expected);
        expect(incremental.graph.edges).toEqual(cold.graph.edges);
        const manifest = JSON.parse(await fs.readFile(manifestPathFor(root), "utf8")) as {
          files: Record<string, ManifestFileEntry>;
        };
        expect(Object.keys(manifest.files).sort()).toEqual(expected);
        const explicitDelta = await buildGraphDelta(root, { ...options, files: [ignored] });
        expect(explicitDelta.changedFiles).toEqual(["samples/drop.ts"]);
        expect(explicitDelta.added).toEqual([
          { from: "samples/drop.ts", to: { type: "file", path: "src/dependency.ts" }, raw: "../src/dependency" },
        ]);
        const explicit = await buildProjectIndexIncremental(root, { ...options, files: [ignored] });
        expect(relativeFiles(explicit.byFile.keys())).toEqual(["samples/drop.ts", ...expected]);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { useGitignore: true, ignoredTarget: true, origin: "default" },
    { useGitignore: true, ignoredTarget: false, origin: "default" },
    { useGitignore: false, ignoredTarget: true, origin: "default" },
    { useGitignore: false, ignoredTarget: false, origin: "default" },
    { useGitignore: true, ignoredTarget: true, origin: "override" },
    { useGitignore: true, ignoredTarget: true, origin: "alias" },
    { useGitignore: true, ignoredTarget: false, origin: "alias" },
  ])(
    "keeps symlink discovery consistent with useGitignore=$useGitignore, ignoredTarget=$ignoredTarget, origin=$origin",
    async ({ useGitignore, ignoredTarget, origin }) => {
      const root = await mkTmpDir("cg-incremental-physical-ignore-");
      let scanRoot = root;
      let aliasParent: string | undefined;
      try {
        git(root, ["init"]);
        git(root, ["config", "user.email", "tests@example.com"]);
        git(root, ["config", "user.name", "Tests"]);
        const target = path.join(root, "physical", "drop.ts");
        const linked = path.join(root, "linked.ts");
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(path.join(root, ".gitignore"), ignoredTarget ? "physical/\n" : "# no ignores\n");
        await fs.writeFile(path.join(root, "keep.ts"), "export const kept = 1;\n");
        await fs.writeFile(target, 'import "external-package";\n');
        let gitignoreRoot: string | undefined;
        if (origin === "override") {
          gitignoreRoot = path.join(root, "rules");
          await fs.mkdir(gitignoreRoot);
          await fs.writeFile(path.join(gitignoreRoot, ".gitignore"), "# override\n");
        }
        git(root, ["add", "-f", "."]);
        git(root, ["commit", "-m", "base"]);
        if (origin === "alias") {
          aliasParent = await mkTmpDir("cg-incremental-ignore-alias-");
          const alias = path.join(aliasParent, "project");
          try {
            await fs.symlink(root, alias, "dir");
          } catch (error) {
            if (isSymlinkUnavailable(error)) return;
            throw error;
          }
          scanRoot = alias;
        }
        const options: BuildOptions = {
          cache: "disk",
          threads: 1,
          logLevel: "silent",
          discovery: {
            includeGlobs: ["**/*.ts"],
            useGitignore,
            ...(gitignoreRoot ? { gitignoreRoot } : {}),
          },
        };
        await buildProjectIndex(scanRoot, options);
        try {
          await fs.symlink(target, linked, "file");
        } catch (error) {
          if (isSymlinkUnavailable(error)) return;
          throw error;
        }
        const includesTarget = !useGitignore || !ignoredTarget || origin === "override";
        const includesLink = useGitignore && !ignoredTarget && origin !== "override";
        const expected = [
          "keep.ts",
          ...(includesLink ? ["linked.ts"] : []),
          ...(includesTarget ? ["physical/drop.ts"] : []),
        ];
        const relativeFiles = (files: Iterable<string>): string[] =>
          Array.from(files, (file) => path.relative(scanRoot, file).replace(/\\/g, "/")).sort();
        const { files: untracked } = await listUntrackedProjectFiles(scanRoot, options.discovery, true);
        expect(relativeFiles(untracked)).toEqual(includesLink ? ["linked.ts"] : []);
        const checkPlan = async (): Promise<void> => {
          const plan = await resolveIncrementalFileList(scanRoot, options);
          if (origin === "override") expect(plan).toBeNull();
          else expect(relativeFiles(plan ?? [])).toEqual(expected);
        };
        await checkPlan();
        git(root, ["add", "linked.ts"]);
        await checkPlan();
        const delta = await buildGraphDelta(scanRoot, { ...options, gitBase: "HEAD", gitHead: "WORKTREE" });
        expect(delta.changedFiles).toEqual(includesLink ? ["linked.ts"] : []);
        const incremental = await buildProjectIndexIncremental(scanRoot, options);
        const cold = await buildProjectIndex(scanRoot, { ...options, cache: "off" });
        expect(relativeFiles(incremental.byFile.keys())).toEqual(expected);
        expect(relativeFiles(cold.byFile.keys())).toEqual(expected);
        expect(new Set(incremental.graph.edges)).toEqual(new Set(cold.graph.edges));
      } finally {
        if (scanRoot !== root) await fs.unlink(scanRoot);
        if (aliasParent) await fs.rm(aliasParent, { recursive: true, force: true });
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("keeps explicit files but rebuilds an older contaminated discovery manifest", async () => {
    const root = await mkTmpDir("cg-incremental-discovery-upgrade-");
    try {
      git(root, ["init"]);
      git(root, ["config", "user.email", "tests@example.com"]);
      git(root, ["config", "user.name", "Tests"]);
      const source = path.join(root, "source.ts");
      const ignored = path.join(root, "ignored.ts");
      await fs.writeFile(source, "export const source = 1;\n");
      await fs.writeFile(ignored, "export const ignored = 1;\n");
      git(root, ["add", "."]);
      git(root, ["commit", "-m", "base"]);
      const options: BuildOptions = {
        cache: "disk",
        threads: 1,
        logLevel: "silent",
        discovery: { ignoreGlobs: ["ignored.ts"] },
      };
      await buildProjectIndex(root, options);
      const explicit = await buildProjectIndexIncremental(root, { ...options, files: [ignored] });
      expect(explicit.byFile.size).toBe(2);
      const manifestPath = manifestPathFor(root);
      const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as {
        buildOptions: { coreAlgorithmEpoch: number };
        transientFiles?: string[];
      };
      await fs.writeFile(ignored, "export const ignored = 2;\n");
      const updated = await buildProjectIndexIncremental(root, options);
      expect(Array.from(updated.byFile.keys(), (file) => path.basename(file))).toEqual(["source.ts"]);
      manifest.buildOptions.coreAlgorithmEpoch = 0;
      delete manifest.transientFiles;
      await fs.writeFile(manifestPath, JSON.stringify(manifest));
      expect(await resolveIncrementalFileList(root, options)).toBeNull();
      const repaired = await buildProjectIndexIncremental(root, options);
      expect(Array.from(repaired.byFile.keys(), (file) => path.basename(file))).toEqual(["source.ts"]);
      const repairedManifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as {
        files: Record<string, ManifestFileEntry>;
      };
      expect(Object.keys(repairedManifest.files)).toEqual(["source.ts"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
