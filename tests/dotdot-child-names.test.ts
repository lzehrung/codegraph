import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { previewRename, workspaceSymbols } from "../src/agent.js";
import { computeApiSurface } from "../src/indexer/public-surface.js";
import { buildDeletedFileSnapshots } from "../src/review/deleted.js";
import {
  buildProjectIndex,
  buildSymbolGraphDetailed,
  findReferences,
  getUnresolvedImports,
  goToDefinition,
} from "../src/index.js";
import { createCodegraphMcpHandlers } from "../src/mcp/handlers.js";
import { createCodeReviewSession } from "../src/session.js";
import type { ModuleIndex } from "../src/indexer/types.js";
import { getGitBlobHashes } from "../src/util/git.js";
import { isOutsideRelativePath, normalizePath } from "../src/util/paths.js";
import { resolveRustImportPath } from "../src/util/resolution/rust.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { runGit } from "./helpers/git.js";

const roots = createTempRootRegistry();

afterEach(async () => {
  vi.useRealTimers();
  await roots.cleanup();
});

async function writeProject(root: string, files: Record<string, string>): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    const full = path.join(root, name);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, text, "utf8");
  }
}

async function surfaceAt(root: string, file: string): Promise<string> {
  const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
  const mod = [...index.byFile.values()].find((candidate) => normalizePath(candidate.file).endsWith(`/${file}`));
  if (!mod) throw new Error(`missing module ${file}`);
  return computeApiSurface(mod, root);
}

function starExport(fromModule: string): ModuleIndex {
  return {
    file: "r.ts",
    exports: [{ type: "exportStar", fromModule, sourceSpecifier: "./dep" }],
    imports: [],
    locals: [],
  };
}

describe("a child directory whose name starts with two dots", () => {
  const files = (specifier: string): Record<string, string> => ({
    "..helpers/dep.ts": "export const dep = 1;\n",
    "r.ts": `export * from "${specifier}";\n`,
  });

  it("gives the same public surface at every checkout location", async () => {
    const first = await roots.create("dg-dotdot-surface-one-");
    const second = await roots.create("dg-dotdot-surface-two-");
    await writeProject(first, files("./..helpers/dep"));
    await writeProject(second, files("./..helpers/dep"));

    const surface = await surfaceAt(first, "r.ts");

    expect(await surfaceAt(second, "r.ts")).toBe(surface);
  });

  it("still treats a file outside the project as external", () => {
    const parent = path.join(os.tmpdir(), "dg-dotdot-parent");
    const outside = normalizePath(path.join(parent, "outside", "dep.ts"));
    const one = computeApiSurface(starExport(outside), path.join(parent, "one"));
    const two = computeApiSurface(starExport(outside), path.join(parent, "two"));
    const insideParent = computeApiSurface(starExport(outside), parent);

    // An external file keeps its absolute spelling, so it is the same from any project that excludes it.
    expect(two).toBe(one);
    // The same file is a child of the parent directory, where it takes its relative spelling.
    expect(insideParent).not.toBe(one);
  });
});

describe("isOutsideRelativePath", () => {
  it("is true only for a first segment of exactly two dots or an absolute path", () => {
    expect(isOutsideRelativePath("..")).toBe(true);
    expect(isOutsideRelativePath("../a")).toBe(true);
    expect(isOutsideRelativePath(path.join("..", "a", "b"))).toBe(true);
    expect(isOutsideRelativePath(path.resolve("a"))).toBe(true);

    expect(isOutsideRelativePath("")).toBe(false);
    expect(isOutsideRelativePath("a/..b")).toBe(false);
    expect(isOutsideRelativePath("..a")).toBe(false);
    expect(isOutsideRelativePath("..helpers/dep.ts")).toBe(false);
    expect(isOutsideRelativePath("...")).toBe(false);
    expect(isOutsideRelativePath(`..helpers${path.sep}dep.ts`)).toBe(false);
  });
});

describe("a Git-tracked file under a child directory whose name starts with two dots", () => {
  it("receives a blob hash", async () => {
    const root = await roots.create("dg-dotdot-blob-");
    runGit(root, ["init", "-q"]);
    runGit(root, ["config", "user.email", "dotdot@test.local"]);
    runGit(root, ["config", "user.name", "Dotdot Test"]);
    await writeProject(root, {
      "..helpers/dep.ts": "export const dep = 1;\n",
      "plain.ts": "export const plain = 1;\n",
    });
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-q", "-m", "init"]);
    const file = path.join(root, "..helpers", "dep.ts");

    const hashes = await getGitBlobHashes(root, [file, path.join(root, "plain.ts")]);

    expect(hashes.get(normalizePath(file))).toBe(runGit(root, ["hash-object", "--", file]));
    expect(hashes.size).toBe(2);
  });
});

describe("a Cargo crate inside a child directory whose name starts with two dots", () => {
  it.each(["..crate", "crate"])("resolves `crate::` paths of a crate in %s", async (directory) => {
    const root = await roots.create("dg-dotdot-cargo-");
    await writeProject(root, {
      [`${directory}/Cargo.toml`]: '[package]\nname = "demo"\nversion = "0.1.0"\n',
      [`${directory}/src/lib.rs`]: "pub mod util;\n",
      [`${directory}/src/util.rs`]: "pub fn helper() {}\n",
    });

    const resolved = await resolveRustImportPath(root, path.join(root, directory, "src", "lib.rs"), "crate::util");

    expect(resolved && normalizePath(resolved)).toBe(normalizePath(path.join(root, directory, "src", "util.rs")));
  });

  it.each(["..crate", "crate"])(
    "answers navigation, references, graph and rename for a crate in %s",
    async (directory) => {
      const root = await roots.create("dg-dotdot-cargo-consumers-");
      await writeProject(root, {
        [`${directory}/Cargo.toml`]: '[package]\nname = "demo"\nversion = "0.1.0"\n',
        [`${directory}/src/lib.rs`]:
          "pub mod util;\npub mod other;\npub mod user;\nuse crate::util::helper;\npub fn run() { helper(); }\n",
        [`${directory}/src/util.rs`]: "pub fn helper() {}\n",
        [`${directory}/src/other.rs`]: "pub fn helper() {}\n",
        [`${directory}/src/user.rs`]: "use crate::other::helper;\npub fn go() { helper(); }\n",
      });
      const src = (name: string): string => path.join(root, directory, "src", name);
      const where = (file: string, line: number, column?: number): string =>
        [normalizePath(path.relative(root, file)), line, column].filter((part) => part !== undefined).join(":");
      const buildOptions = { cache: "off", threads: 1 } as const;
      const index = await buildProjectIndex(root, buildOptions);

      const used = await goToDefinition(index, { file: src("lib.rs"), line: 5, column: 16 });
      const decoyUsed = await goToDefinition(index, { file: src("user.rs"), line: 2, column: 15 });
      if (used.status !== "ok" || decoyUsed.status !== "ok") throw new Error("expected both calls to resolve");
      expect(where(used.definition.file, used.definition.range.start.line)).toBe(`${directory}/src/util.rs:1`);
      expect(where(decoyUsed.definition.file, decoyUsed.definition.range.start.line)).toBe(
        `${directory}/src/other.rs:1`,
      );

      const references = await findReferences(index, { file: src("util.rs"), line: 1, column: 8 });
      if (references.status !== "ok") throw new Error("expected references to resolve");
      expect(
        references.references.map((site) => where(site.file, site.range.start.line, site.range.start.column)).sort(),
      ).toEqual([`${directory}/src/lib.rs:4:18`, `${directory}/src/lib.rs:5:16`, `${directory}/src/util.rs:1:8`]);
      expect(references.referenceCoverage.state).toBe("complete");

      const detailed = await buildSymbolGraphDetailed(index);
      const callTargets = (file: string): string[] =>
        detailed.edges
          .filter(
            (edge) => edge.label === "calls" && edge.site && normalizePath(edge.site.file) === normalizePath(file),
          )
          .map((edge) => detailed.nodes.get(edge.to))
          .map((node) => (node ? `${normalizePath(path.relative(root, node.file))}::${node.name}` : "missing"));
      expect(callTargets(src("lib.rs"))).toEqual([`${directory}/src/util.rs::helper`]);
      expect(callTargets(src("user.rs"))).toEqual([`${directory}/src/other.rs::helper`]);

      const symbols = await workspaceSymbols({ root, query: "helper", buildOptions });
      const target = symbols.symbols.find((symbol) => symbol.location.file === `${directory}/src/util.rs`);
      if (!target) throw new Error("expected the util helper handle");
      const preview = await previewRename({ root, handle: target.handle, newName: "assist", buildOptions });
      expect(preview.safe).toBe(true);
      expect(preview.edits.map((edit) => `${edit.file}:${edit.range.start.line}:${edit.kind}`).sort()).toEqual([
        `${directory}/src/lib.rs:4:import`,
        `${directory}/src/lib.rs:5:reference`,
        `${directory}/src/util.rs:1:definition`,
      ]);
    },
  );
});

describe("a session over a project directory whose name starts with two dots", () => {
  it("notices a file added to that directory", async () => {
    const root = await roots.create("dg-dotdot-session-");
    await writeProject(root, { "main.ts": "export const main = 1;\n", "..helpers/a.ts": "export const a = 1;\n" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const session = await createCodeReviewSession({ root, buildOptions: { cache: "memory" } });
    try {
      await writeProject(root, { "..helpers/b.ts": "export const b = 2;\n" });
      // Directory timestamps can be coarse; make the change visible regardless.
      const later = new Date(Date.now() + 60_000);
      await fsp.utimes(path.join(root, "..helpers"), later, later);
      vi.setSystemTime(Date.now() + 5_001);

      const result = await session.goToDefinition({ file: path.join(root, "main.ts"), line: 1, column: 14 });

      expect(result.status).toBe("ok");
      expect(session.getStats().lastRefreshReason).toBe("stale_check");
    } finally {
      session.dispose();
    }
  });
});

describe("a nested package manifest inside a child directory whose name starts with two dots", () => {
  it.each(["..pkg", "pkg"])("classifies the packages declared in %s", async (directory) => {
    const root = await roots.create("dg-dotdot-external-");
    await writeProject(root, {
      ".git/HEAD": "ref: refs/heads/main\n",
      "package.json": JSON.stringify({ name: "root", dependencies: { lodash: "1" } }),
      [`${directory}/package.json`]: JSON.stringify({ name: "inner", dependencies: { "left-pad": "1" } }),
      [`${directory}/src/x.ts`]:
        'import pad from "left-pad";\nimport _ from "lodash";\nimport z from "zzz-undeclared";\nexport const x = [pad, _, z];\n',
    });
    const index = await buildProjectIndex(root, { cache: "off", threads: 1 });

    const unresolved = getUnresolvedImports(index.graph, { projectRoot: root }).map((entry) => entry.name);

    // The declared packages are external dependencies; only the undeclared one is reported.
    expect(unresolved).toEqual(["zzz-undeclared"]);
  });
});

describe("a deleted file under a child directory whose name starts with two dots", () => {
  it("is read from the Git revision like any other deleted file", async () => {
    const root = await roots.create("dg-dotdot-deleted-");
    runGit(root, ["init", "-q"]);
    runGit(root, ["config", "user.email", "dotdot@test.local"]);
    runGit(root, ["config", "user.name", "Dotdot Test"]);
    const sources = {
      "..helpers/gone.ts": "export function goneDot() { return 1; }\n",
      "helpers/gone.ts": "export function goneControl() { return 1; }\n",
    };
    await writeProject(root, { ...sources, "keep.ts": "export const keep = 1;\n" });
    runGit(root, ["add", "-A"]);
    runGit(root, ["commit", "-q", "-m", "init"]);
    const deleted = Object.keys(sources).map((name) => path.join(root, name));
    await Promise.all(deleted.map((file) => fsp.rm(file)));

    const snapshots = await buildDeletedFileSnapshots(root, deleted, { revision: "HEAD" });

    expect(
      Object.fromEntries([...snapshots].map(([file, snapshot]) => [path.relative(root, file), snapshot.source])),
    ).toEqual(Object.fromEntries(Object.entries(sources).map(([name, text]) => [path.normalize(name), text])));
  });
});

describe("an MCP SQLite artifact freshness check with a child of the output directory whose name starts with two dots", () => {
  it.each(["..x", "x"])("treats a file under out/%s as part of the output directory", async (directory) => {
    const root = await roots.create("dg-dotdot-mcp-");
    await writeProject(root, { "one.ts": "export const one = 1;\n" });
    const handlers = createCodegraphMcpHandlers({ root, readOnly: false });
    await handlers.artifact_build({ outDir: path.join(root, "out"), sqlite: true });

    await writeProject(root, { [`out/${directory}/y.ts`]: "export const y = 1;\n" });
    const result = await handlers.query_sqlite({ query: "SELECT path FROM files ORDER BY path;" });

    // Files under the output directory are artifacts, not sources, so they never make the artifact stale.
    expect(result.freshness).toEqual({ state: "fresh" });
    expect(result.rows.map((row) => path.posix.basename(normalizePath(String(row[0]))))).toEqual(["one.ts"]);
  });
});
