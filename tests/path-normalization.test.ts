import fsp from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  resolveFilePathFromRoot,
  assertFilePathWithinRoot,
  isAbsoluteFilePath,
  isFilePathWithinRoot,
  normalizePath,
  normalizeResolutionHints,
  toProjectDisplayPath,
  toProjectRelativePath,
} from "../src/util.js";
import {
  createPathContext,
  createRootPathMapper,
  createRootPathRebaser,
  directoryListingPath,
  fileIdentityKey,
  initializeFileIdentityCaseSensitivity,
  isCanonicalRelativePath,
  isFileIdentityCaseInsensitive,
  resetFileIdentityCaseSensitivityForTests,
  resolvedPath,
  setFileIdentityCaseInsensitive,
} from "../src/util/paths.js";
import { createAgentFileLookup, resolveAgentSnapshotFile } from "../src/agent/normalize.js";
import { cacheRelativePath } from "../src/indexer/build-cache/module-cache.js";
import { getDependencies, getShortestPath } from "../src/graphs/traversal.js";
import { createGraphFileResolver, createImpactIncludeMatcher, normalizeImpactFilePath } from "../src/impact/path.js";
import type { Graph } from "../src/types.js";
import { createRootAliasRegistry } from "./helpers/aliased-roots.js";
import { mkTmpDir } from "./helpers/filesystem.js";

describe("directory listing paths", () => {
  it.each(["X:\\", "X:/", "x:/", "X://", "X:\\\\"])("handles a bare drive root %s only on Windows", (root) => {
    expect(directoryListingPath(root)).toBe(process.platform === "win32" ? `${root[0]}:\\.` : root);
  });

  // "X:" names the current directory of drive X, not its root.
  it.each(["X:", "X:\\dir", "X:dir", "\\\\?\\X:\\", "\\\\.\\X:\\", "X:\\.", "\\\\server\\share\\", "/", "/home/user"])(
    "leaves %s unchanged",
    (directory) => {
      expect(directoryListingPath(directory)).toBe(directory);
    },
  );
});

describe("cross-platform path normalization", () => {
  it("treats Windows-style paths as absolute regardless of host OS", () => {
    const windowsDrivePath = "C:/repo/src/main.ts";
    const windowsBackslashPath = String.raw`C:\repo\src\main.ts`;

    expect(isAbsoluteFilePath(windowsDrivePath)).toBe(true);
    expect(isAbsoluteFilePath(windowsBackslashPath)).toBe(true);
    expect(resolveFilePathFromRoot("/workspace/codegraph", windowsDrivePath)).toBe(windowsDrivePath);
    expect(resolveFilePathFromRoot("/workspace/codegraph", windowsBackslashPath)).toBe(windowsBackslashPath);
  });

  it("resolves relative paths against POSIX absolute roots on any host OS", () => {
    const root = "/mnt/e/git repos/codegraph";

    expect(resolveFilePathFromRoot(root, ".")).toBe(root);
    expect(resolveFilePathFromRoot(root, "./src")).toBe("/mnt/e/git repos/codegraph/src");
  });

  it("normalizes impact paths without re-rooting Windows-style absolute inputs", () => {
    expect(normalizeImpactFilePath("/workspace/codegraph", "C:/repo/src/main.ts")).toBe("C:/repo/src/main.ts");
    expect(normalizeImpactFilePath("/workspace/codegraph", String.raw`C:\repo\src\main.ts`)).toBe(
      "C:/repo/src/main.ts",
    );
  });

  it("matches impact include globs against absolute and relative project paths", () => {
    const matcher = createImpactIncludeMatcher("/workspace/codegraph", ["src/**/*.ts"]);

    expect(matcher("/workspace/codegraph/src/main.ts")).toBe(true);
    expect(matcher("src/main.ts")).toBe(true);
    expect(matcher("/workspace/codegraph/tests/main.test.ts")).toBe(false);
  });

  it("does not treat Windows-style absolute paths as inside a POSIX project root", () => {
    expect(isFilePathWithinRoot("/workspace/codegraph", "src/main.ts")).toBe(true);
    expect(toProjectRelativePath("/workspace/codegraph", "src/main.ts")).toBe("src/main.ts");
    expect(isFilePathWithinRoot("/workspace/codegraph", "C:/repo/src/main.ts")).toBe(false);
    expect(toProjectRelativePath("/workspace/codegraph", "C:/repo/src/main.ts")).toBeNull();
  });

  it.each(["C:/workspace/project", "/workspace/project"])(
    "distinguishes dot-prefixed children from parent traversal under %s",
    (root) => {
      expect(isFilePathWithinRoot(root, "..cache")).toBe(true);
      expect(isFilePathWithinRoot(root, "..cache/index-v1")).toBe(true);
      expect(toProjectRelativePath(root, resolveFilePathFromRoot(root, "..cache"))).toBe("..cache");
      expect(isFilePathWithinRoot(root, "../x")).toBe(false);
      expect(isFilePathWithinRoot(root, "..")).toBe(false);
      expect(toProjectRelativePath(root, resolveFilePathFromRoot(root, "../x"))).toBeNull();
      expect(toProjectRelativePath(root, resolveFilePathFromRoot(root, ".."))).toBeNull();
    },
  );

  it("accepts Windows drive-letter case differences within the same root", () => {
    const root = "C:/Repo";
    const file = "c:/Repo/src/main.ts";

    expect(isFilePathWithinRoot(root, file)).toBe(true);
    expect(toProjectRelativePath(root, file)).toBe("src/main.ts");
  });

  it("resolves relative paths against Windows-style roots on any host OS", () => {
    const root = "C:/Repo";
    const file = "src/main.ts";

    expect(resolveFilePathFromRoot(root, file)).toBe("C:\\Repo\\src\\main.ts");
    expect(isFilePathWithinRoot(root, file)).toBe(true);
    expect(toProjectRelativePath(root, file)).toBe("src/main.ts");
  });

  it("normalizes backslashes without changing already-normalized paths", () => {
    expect(normalizePath(String.raw`src\feature\main.ts`)).toBe("src/feature/main.ts");
    expect(normalizePath("src/feature/main.ts")).toBe("src/feature/main.ts");
  });

  it("formats project display paths as relative slash-normalized paths when possible", () => {
    expect(toProjectDisplayPath("/workspace/codegraph", "/workspace/codegraph/src/main.ts")).toBe("src/main.ts");
    expect(toProjectDisplayPath("/workspace/codegraph", "C:/repo/src/main.ts")).toBe("C:/repo/src/main.ts");
    expect(toProjectDisplayPath(undefined, String.raw`src\main.ts`)).toBe("src/main.ts");
  });

  it("relativizes POSIX absolute paths with POSIX semantics on any host OS", () => {
    const root = "/mnt/e/git repos/codegraph";

    expect(isFilePathWithinRoot(root, "/mnt/e/git repos/codegraph/src/main.ts")).toBe(true);
    expect(toProjectRelativePath(root, "/mnt/e/git repos/codegraph/src/main.ts")).toBe("src/main.ts");
    expect(isFilePathWithinRoot(root, "/mnt/e/git repos/codegraph-tools/src/main.ts")).toBe(false);
    expect(toProjectRelativePath(root, "/mnt/e/git repos/codegraph-tools/src/main.ts")).toBeNull();
  });

  it("asserts project-root containment with label-specific errors", () => {
    const root = "C:/workspace/codegraph";

    expect(assertFilePathWithinRoot(root, "src/main.ts", "Input")).toBe("C:/workspace/codegraph/src/main.ts");
    expect(() => assertFilePathWithinRoot(root, "../outside.ts", "Input")).toThrow("Input is outside project root");
  });

  it("normalizes resolution hints by trimming, slash-normalizing, and deduping", () => {
    const hints = normalizeResolutionHints([
      "  src\\index.ts  ",
      "",
      "src/index.ts",
      "packages\\core",
      "packages/core",
      "  tests/main.test.ts",
    ]);

    expect(hints).toEqual(["src/index.ts", "packages/core", "tests/main.test.ts"]);
    expect(normalizeResolutionHints()).toEqual([]);
  });
  it("uses filesystem case sensitivity for path identity while normalizing drive letters", () => {
    const originalCaseSensitivity = isFileIdentityCaseInsensitive();
    try {
      resetFileIdentityCaseSensitivityForTests();
      setFileIdentityCaseInsensitive(true);
      expect(fileIdentityKey("E:/x")).toBe(fileIdentityKey("e:/X"));
      expect(fileIdentityKey("E:/repo/Util.ts")).toBe(fileIdentityKey("e:/REPO/util.ts"));
      expect(fileIdentityKey("E:\\repo\\Util.ts")).toBe("e:/repo/util.ts");

      resetFileIdentityCaseSensitivityForTests();
      setFileIdentityCaseInsensitive(false);
      expect(fileIdentityKey("E:/x")).toBe(fileIdentityKey("e:/x"));
      expect(fileIdentityKey("E:/repo/Util.ts")).not.toBe(fileIdentityKey("E:/repo/util.ts"));
      expect(fileIdentityKey("E:\\repo\\Util.ts")).toBe("E:/repo/Util.ts");
    } finally {
      resetFileIdentityCaseSensitivityForTests(originalCaseSensitivity);
    }
  });
  it("freezes identity case mode after the first key", () => {
    const originalCaseSensitivity = isFileIdentityCaseInsensitive();
    try {
      resetFileIdentityCaseSensitivityForTests(true);
      const firstKey = fileIdentityKey("E:/Repo/Util.ts");

      setFileIdentityCaseInsensitive(false);

      expect(isFileIdentityCaseInsensitive()).toBe(true);
      expect(fileIdentityKey("e:/repo/util.ts")).toBe(firstKey);
    } finally {
      resetFileIdentityCaseSensitivityForTests(originalCaseSensitivity);
    }
  });
  it("resolves case-variant graph files to their preserved graph paths", () => {
    const originalCaseSensitivity = isFileIdentityCaseInsensitive();
    try {
      resetFileIdentityCaseSensitivityForTests(true);
      setFileIdentityCaseInsensitive(true);
      const resolveGraphFile = createGraphFileResolver(["C:/Repo/Src/Feature.ts"]);

      expect(resolveGraphFile("c:/repo/src/FEATURE.ts")).toBe("C:/Repo/Src/Feature.ts");
    } finally {
      resetFileIdentityCaseSensitivityForTests(originalCaseSensitivity);
    }
  });

  it("does not revisit a case-variant dependency traversal start", () => {
    const originalCaseSensitivity = isFileIdentityCaseInsensitive();
    try {
      resetFileIdentityCaseSensitivityForTests(true);
      setFileIdentityCaseInsensitive(true);
      const start = "C:/Repo/Src/Main.ts";
      const dependency = "C:/Repo/Src/Dependency.ts";
      const graph: Graph = {
        nodes: new Set([start, dependency]),
        edges: [
          { from: start, to: { type: "file", path: dependency }, raw: "./Dependency" },
          { from: dependency, to: { type: "file", path: start }, raw: "./Main" },
        ],
      };

      expect(getDependencies(graph, "c:/repo/src/MAIN.ts")).toEqual([{ file: dependency, depth: 1 }]);
    } finally {
      resetFileIdentityCaseSensitivityForTests(originalCaseSensitivity);
    }
  });

  it("finds case-variant shortest-path targets with normalized graph paths", () => {
    const originalCaseSensitivity = isFileIdentityCaseInsensitive();
    try {
      resetFileIdentityCaseSensitivityForTests(true);
      setFileIdentityCaseInsensitive(true);
      const start = "C:/Repo/Src/Main.ts";
      const dependency = "C:/Repo/Src/Dependency.ts";
      const graph: Graph = {
        nodes: new Set([start, dependency]),
        edges: [{ from: start, to: { type: "file", path: dependency }, raw: "./Dependency" }],
      };

      expect(getShortestPath(graph, start, "c:/repo/src/DEPENDENCY.ts")).toEqual([start, dependency]);
    } finally {
      resetFileIdentityCaseSensitivityForTests(originalCaseSensitivity);
    }
  });

  it("resolves agent snapshot files through case-variant requests", () => {
    const originalCaseSensitivity = isFileIdentityCaseInsensitive();
    try {
      resetFileIdentityCaseSensitivityForTests(true);
      setFileIdentityCaseInsensitive(true);
      const root = "C:/Repo";
      const file = "C:/Repo/Src/Feature.ts";
      const snapshot = { root, files: [file], fileLookup: createAgentFileLookup([file]) };

      expect(resolveAgentSnapshotFile(snapshot, "src/FEATURE.ts")).toBe(file);
    } finally {
      resetFileIdentityCaseSensitivityForTests(originalCaseSensitivity);
    }
  });

  it("warns when probes observe conflicting filesystem case modes", async () => {
    const originalCaseSensitivity = isFileIdentityCaseInsensitive();
    const statSpy = vi.spyOn(fsp, "stat");
    const warningSpy = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    let statCallCount = 0;
    statSpy.mockImplementation(async (): Promise<Stats> => {
      statCallCount += 1;
      if (statCallCount !== 4) return { dev: 1, ino: 1 } as Stats;
      const error = new Error("missing path") as Error & { code: string };
      error.code = "ENOENT";
      throw error;
    });
    try {
      resetFileIdentityCaseSensitivityForTests();
      await initializeFileIdentityCaseSensitivity("C:/InsensitiveRoot");
      await initializeFileIdentityCaseSensitivity("C:/SensitiveRoot");

      expect(warningSpy).toHaveBeenCalledWith(
        expect.stringContaining("InsensitiveRoot"),
        expect.objectContaining({ code: "CODEGRAPH_FILE_IDENTITY_CASE_MODE_CONFLICT" }),
      );
      expect(warningSpy).toHaveBeenCalledWith(
        expect.stringContaining("SensitiveRoot"),
        expect.objectContaining({ code: "CODEGRAPH_FILE_IDENTITY_CASE_MODE_CONFLICT" }),
      );
    } finally {
      statSpy.mockRestore();
      warningSpy.mockRestore();
      resetFileIdentityCaseSensitivityForTests(originalCaseSensitivity);
    }
  });
});

describe("operation path context", () => {
  it("distinguishes the root sentinel, a scoped member, and paths outside the scope", () => {
    const paths = createPathContext("/workspace/Project");
    expect(paths.relative(paths.logical("."))).toBe("");
    expect(paths.relative(paths.logical("src/Feature.ts"), paths.logical("src"))).toBe("Feature.ts");
    expect(paths.relative(paths.logical("..helpers/Feature.ts"))).toBe("..helpers/Feature.ts");

    const sibling = paths.logical("/workspace/Project-sibling/Feature.ts");
    const outside = paths.logical("../elsewhere/Feature.ts");
    for (const file of [sibling, outside]) {
      expect(paths.relative(file)).toBeNull();
      expect(paths.display(file)).toBe(file);
    }
  });

  it.each([true, false])("preserves spelling and legacy keys with case-insensitive mode %s", (caseInsensitive) => {
    const originalCaseSensitivity = isFileIdentityCaseInsensitive();
    try {
      resetFileIdentityCaseSensitivityForTests(caseInsensitive);
      const paths = createPathContext("C:/Repo");
      const listed = paths.logical("Src/Feature.ts");
      const variant = paths.logical("c:/repo/src/feature.ts");
      expect(paths.display(listed)).toBe("Src/Feature.ts");
      expect(paths.display(variant)).toBe("src/feature.ts");

      expect(paths.fileKey(listed)).toBe(fileIdentityKey(listed));
      expect(paths.fileKey(variant)).toBe(fileIdentityKey(variant));
      expect(paths.fileKey(listed) === paths.fileKey(variant)).toBe(caseInsensitive);
      expect(paths.fileKey(listed)).not.toBe(paths.fileKey(paths.logical("Src/Other.ts")));

      const relative = paths.relative(listed)!;
      expect(paths.memberKey(relative)).toBe(caseInsensitive ? "src/feature.ts" : "Src/Feature.ts");
      expect(paths.caseInsensitive).toBe(caseInsensitive);
    } finally {
      resetFileIdentityCaseSensitivityForTests(originalCaseSensitivity);
    }
  });

  it("keeps alias spelling separate from a verified physical path", async (test) => {
    const root = await mkTmpDir("cg-path-context-");
    const aliases = createRootAliasRegistry();
    try {
      const alias = await aliases.create("junction", root, test);
      const file = path.join(root, "Feature.ts");
      await fsp.writeFile(file, "export const feature = 1;\n", "utf8");
      const paths = createPathContext(alias);
      const logical = paths.logical("Feature.ts");
      const physical = await paths.physical(logical);

      expect(paths.logicalRoot).toBe(normalizePath(alias));
      expect(logical).toBe(normalizePath(path.join(alias, "Feature.ts")));
      expect(paths.relative(logical)).toBe("Feature.ts");
      expect(physical).toBe(await fsp.realpath(file));
      expect(paths.relative(physical)).toBe(toProjectRelativePath(alias, physical));
      expect(paths.fileKey(logical)).not.toBe(fileIdentityKey(physical));
      await expect(paths.physical(paths.logical("missing.ts"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await aliases.release();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("files spelled below their root", () => {
  const ROOTS = [
    ...["/repo", "/repo/with space", "/r", "C:/repo", "c:/repo", "C:/r", "/repo/../other", "C:/repo/../other"],
    ...["/", "C:/", "/repo/", "C:/repo/", "C:\\repo", "C:\\repo/sub", "//server/share", "//server/share/repo"],
    ...["C:", "repo", ".", "..", ""],
  ];
  const BELOW = [
    ...["a.ts", "src/a.ts", "a b/c.ts", "..helpers/a.ts", "a..b/c.ts", "...", ".hidden", "repo/a.ts", "\u0130/a.ts"],
    ...["..", "../a.ts", "a/../b.ts", "a/../../b.ts", "./a.ts", "a/.", "a//b.ts", "/a.ts", "a/", ""],
    ...["a\\b.ts", "..\\a.ts", "C:/a.ts", "D:/a.ts", "D:", "a:b", "c:a.ts"],
  ];

  it.each(ROOTS)("get the answers of the full comparison below the root '%s'", (root) => {
    for (const below of BELOW) {
      const file = `${root}/${below}`;
      expect(resolvedPath(file), file).toBe(normalizePath(path.resolve(file)));
      // The same path, in a spelling that only the full comparison places.
      const roundabout = `${root}/./${below}`;
      const relativePath = toProjectRelativePath(root, roundabout);

      expect(toProjectRelativePath(root, file), file).toBe(relativePath);
      expect(isFilePathWithinRoot(root, file), file).toBe(isFilePathWithinRoot(root, roundabout));
      // A cache only has roots of its own host.
      const stored = path.relative(root, file).replace(/\\/g, "/") || ".";
      if (path.isAbsolute(root)) expect(cacheRelativePath(root, file), file).toBe(stored);
      if (relativePath === null) {
        expect(() => assertFilePathWithinRoot(root, file), file).toThrow(/outside/);
        continue;
      }
      const resolved = isAbsoluteFilePath(file) ? file : path.resolve(root, normalizePath(file));
      expect(assertFilePathWithinRoot(root, file), file).toBe(normalizePath(resolved));
    }
  });

  it.each([
    ["/repo", "/repository/a.ts"],
    ["/repo", "/repo2"],
    ["C:/repo", "C:/repo-old/a.ts"],
    ["C:/repo", "C:/repo.ts"],
  ])("are not those of a sibling whose name starts like the root's: %s, %s", (root, file) => {
    expect(isFilePathWithinRoot(root, file)).toBe(false);
    expect(toProjectRelativePath(root, file)).toBe(null);
    if (path.isAbsolute(root)) expect(cacheRelativePath(root, file)).toBe(`..${file.slice(file.indexOf("/repo"))}`);
  });
});

describe("bulk conversion of paths under one root", () => {
  const ROOT = path.resolve(process.cwd(), "tests", "samples");
  const INPUTS = [
    "a.ts",
    "src/a/b.ts",
    "src/dir with spaces/c.ts",
    ".hidden/x.ts",
    "a..b/c.ts",
    "dotted.name.ts",
    "..",
    "../outside.ts",
    "a/../b.ts",
    "./a.ts",
    "a/./b.ts",
    "a//b.ts",
    "a/",
    ".",
    "",
    "a\\b.ts",
    "/rooted.ts",
    "C:/drive.ts",
    "C:relative.ts",
    path.join(ROOT, "src", "absolute.ts"),
  ];

  it("maps each path to what path.resolve gives, whether it joins the root or takes the full resolution", () => {
    for (const root of [ROOT, `${ROOT}${path.sep}`, path.join(ROOT, "src", "..")]) {
      const mapper = createRootPathMapper(root);
      for (const input of INPUTS) {
        const expected = normalizePath(path.isAbsolute(input) ? input : path.resolve(root, input));
        expect(mapper.toAbsolute(input), `${root} + ${input}`).toBe(expected);
      }
    }
  });

  it("tells canonical relative paths from every form that path.resolve would change", () => {
    const canonical = ["a.ts", "src/a/b.ts", "src/dir with spaces/c.ts", ".hidden/x.ts", "a..b/c.ts", "dotted.name.ts"];
    for (const input of canonical) expect(isCanonicalRelativePath(input), input).toBe(true);
    const other = ["..", "../outside.ts", "a/../b.ts", "./a.ts", "a/./b.ts", "a//b.ts", "a/", ".", "", "a\\b.ts"];
    for (const input of [...other, "/rooted.ts", "C:/drive.ts", "C:relative.ts", "a/..", "a\0b"]) {
      expect(isCanonicalRelativePath(input), input).toBe(false);
    }
  });

  it("maps an absolute path back to its root-relative form, and a path outside the root to a .. path", () => {
    const mapper = createRootPathMapper(ROOT);
    const inside = normalizePath(path.join(ROOT, "src", "a", "b.ts"));
    expect(mapper.toRelative(inside)).toBe("src/a/b.ts");
    expect(mapper.toAbsolute(mapper.toRelative(inside))).toBe(inside);
    expect(mapper.toRelative(normalizePath(ROOT))).toBe(".");
    expect(mapper.toRelative(normalizePath(path.resolve(ROOT, "..", "elsewhere.ts")))).toBe("../elsewhere.ts");
  });

  it("keeps the root's own spelling, so an alias root stays an alias", () => {
    const alias = path.resolve(process.cwd(), "alias-of-the-repository");
    const mapper = createRootPathMapper(alias);
    expect(mapper.toAbsolute("src/a.ts")).toBe(`${normalizePath(alias)}/src/a.ts`);
    expect(mapper.toRelative(`${normalizePath(alias)}/src/a.ts`)).toBe("src/a.ts");
  });

  it("handles a filesystem root, whose prefix already ends with a separator", () => {
    const filesystemRoot = path.parse(process.cwd()).root;
    const mapper = createRootPathMapper(filesystemRoot);
    const expected = normalizePath(path.resolve(filesystemRoot, "a", "b.ts"));
    expect(mapper.toAbsolute("a/b.ts")).toBe(expected);
    expect(mapper.toRelative(expected)).toBe("a/b.ts");
  });
});

describe("rebasing paths from one spelling of a scope to another", () => {
  const ALIAS = path.resolve(process.cwd(), "alias-of-the-scope");
  const REAL = path.resolve(process.cwd(), "real-scope");
  const at = (root: string, relative: string): string => `${normalizePath(root)}/${relative}`;

  it("moves a path below the scope to the other spelling, and keeps the case of the file's own name", () => {
    const rebase = createRootPathRebaser(ALIAS, REAL);
    expect(rebase(at(ALIAS, "src/Foo.ts"))).toBe(at(REAL, "src/Foo.ts"));
    expect(rebase(at(ALIAS, "src/FOO.ts"))).toBe(at(REAL, "src/FOO.ts"));
    expect(rebase(normalizePath(ALIAS))).toBe(normalizePath(REAL));
    expect(createRootPathRebaser(REAL, ALIAS)(at(REAL, "src/Foo.ts"))).toBe(at(ALIAS, "src/Foo.ts"));
  });

  it("returns a path outside the scope as it is, however close to the scope it names", () => {
    const rebase = createRootPathRebaser(ALIAS, REAL);
    const outside = [
      at(path.dirname(ALIAS), "elsewhere/secret.ts"),
      // The scope's name is a prefix of the sibling's.
      `${normalizePath(ALIAS)}-sibling/secret.ts`,
      at(ALIAS, "../secret.ts"),
      normalizePath(path.dirname(ALIAS)),
    ];
    for (const file of outside) expect(rebase(file), file).toBe(file);
  });

  it("moves the files below a filesystem root, where the root's own prefix already ends with a separator", () => {
    const filesystemRoot = path.parse(process.cwd()).root;
    const file = normalizePath(path.resolve(filesystemRoot, "src", "a.ts"));
    expect(createRootPathRebaser(filesystemRoot, REAL)(file)).toBe(at(REAL, "src/a.ts"));
    expect(createRootPathRebaser(REAL, filesystemRoot)(at(REAL, "src/a.ts"))).toBe(file);
  });
});
