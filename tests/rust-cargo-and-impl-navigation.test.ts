import { mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildDetailedGraphWithReuse, type DetailedGraphState } from "../src/graphs/detailed-graph-reuse.js";
import { detailedGraphRecords } from "../src/graphs/detailed-graph-shadow.js";
import { enableDependencyRecording } from "../src/indexer/dependency-recorder.js";
import { collectImportsForFile } from "../src/indexer/imports.js";
import {
  buildGraphDelta,
  buildProjectIndex,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  type BuildReport,
} from "../src/index.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { RUST_SOURCE_ENGINE } from "./helpers/engine.js";
import { isSymlinkUnavailable } from "./helpers/filesystem.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { runGit } from "./helpers/git.js";
import {
  bindings,
  coldSnapshot,
  detailedEdges,
  edges,
  probeAnswers,
  requestAt,
  snapshotOf,
  type ProbedAnswers,
  type ProbeSites,
} from "./helpers/warm-builds.js";

/** File identity of an import target, or the external specifier when it did not resolve to a file. */
function resolvedFileKey(resolved: string | { external: string } | undefined): string | undefined {
  if (resolved === undefined) return undefined;
  return typeof resolved === "string" ? fileIdentityKey(resolved) : resolved.external;
}

async function writeFixture(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    const target = path.join(root, rel);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text);
  }
}

function columnOf(line: string, token: string, last = false): number {
  return (last ? line.lastIndexOf(token) : line.indexOf(token)) + 1;
}

/** Where each use of `greet` in `b/src/main.rs` sits: its `use` and its call. */
const GREET_USES = ["b/src/main.rs:1:14", "b/src/main.rs:2:13"];

/** The call of `greet` in `b/src/main.rs`, and each declaration of `greet` among `declarations`, with a rename preview. */
function greetProbe(declarations: readonly string[]): ProbeSites {
  return {
    uses: [{ file: "b/src/main.rs", line: 2, token: "greet" }],
    declarations: declarations.map((file) => ({ file, line: 1, token: "greet" })),
    rename: true,
    newName: "salute",
    detail: true,
  };
}

/**
 * What consumers answer about `greetProbe(declarations)` once the use binds `bound`, one of the `declarations`, or
 * nothing: its use and call are references of `bound` alone, its call is the one `calls` edge, and renaming `bound`
 * edits them with its declaration. Every other declaration, the decoys among them, keeps only its own site.
 * If the caller is left unbound, its import token makes all remaining same-spelled declarations doubtful.
 */
function greetAnswers(declarations: readonly string[], bound: string | null): ProbedAnswers {
  const sitesOf = (file: string): string[] => (file === bound ? [`${file}:1:8`, ...GREET_USES] : [`${file}:1:8`]);
  const doubt = bound === null ? GREET_USES[0] : undefined;
  return {
    gotos: [bound === null ? "not_found" : `${bound}:1:8`],
    references: declarations.map((file) => ({
      coverage: doubt ? "partial" : "complete",
      ...(doubt && { unaccountedOccurrence: doubt }),
      sites: sitesOf(file),
    })),
    calls: bound === null ? [] : [`b/src/main.rs:main -> ${bound}:greet @b/src/main.rs:2:13`],
    renames: declarations.map((file) => ({
      safe: !doubt,
      sites: sitesOf(file),
      warnings: doubt ? [`unaccounted_occurrence:${doubt}`] : [],
    })),
    uses: bound === null ? [] : [`b/src/main.rs:main -> ${bound}:greet @`],
  };
}

/** Symbol node id the detailed graph derives from a declaration name token. */
function defNodeIdAt(file: string, source: string, name: string, occurrence: number): string {
  let index = -1;
  for (let seen = 0; seen <= occurrence; seen += 1) {
    index = source.indexOf(name, index + 1);
    if (index < 0) throw new Error(`missing occurrence ${occurrence} of ${name}`);
  }
  return `${file.replace(/\\/g, "/")}::${name}::${index}`;
}

describe("Rust Cargo manifests are resolution inputs for the warm cache", () => {
  it("drops a path dependency's resolution on a warm build after Cargo.toml removes it", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-cargo-warm-"));
    try {
      const use = 'use crate_a::greet;\nfn main() { println!("{}", greet()); }\n';
      await writeFixture(root, {
        "a/Cargo.toml": '[package]\nname = "crate_a"\nversion = "0.1.0"\n',
        "a/src/lib.rs": 'pub fn greet() -> &\'static str { "hi" }\n',
        "b/Cargo.toml": '[package]\nname = "crate_b"\nversion = "0.1.0"\n[dependencies]\ncrate_a = { path = "../a" }\n',
        "b/src/main.rs": use,
      });
      const main = path.join(root, "b/src/main.rs");
      const request = { file: main, line: 2, column: columnOf(use.split("\n")[1]!, "greet") };
      const disk = { cache: "disk" as const };

      const first = await buildProjectIndexIncremental(root, disk);
      expect((await goToDefinition(first, request)).status).toBe("ok");

      await writeFile(path.join(root, "b/Cargo.toml"), '[package]\nname = "crate_b"\nversion = "0.1.0"\n');
      const warm = await buildProjectIndexIncremental(root, disk);
      const cold = await buildProjectIndex(root, { cache: "off" });
      expect((await goToDefinition(cold, request)).status).toBe("not_found");
      expect((await goToDefinition(warm, request)).status).toBe("not_found");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it.each(["memory", "disk"] as const)(
    "drops, restores, and loses a path dependency's declaration with exact consumer answers like a cold build (%s)",
    async (cache) => {
      const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cg-cargo-mapping-")));
      try {
        const dependent = (dependency: boolean): string =>
          '[package]\nname = "crate_b"\nversion = "0.1.0"\n[dependencies]\n' +
          (dependency ? 'crate_a = { path = "../a" }\n' : "");
        const greeter = "pub fn greet() {}\n";
        await writeFixture(root, {
          "a/Cargo.toml": '[package]\nname = "crate_a"\nversion = "0.1.0"\n',
          "a/src/lib.rs": greeter,
          // A same-named declaration of a crate that nothing depends on.
          "c/Cargo.toml": '[package]\nname = "crate_c"\nversion = "0.1.0"\n',
          "c/src/lib.rs": greeter,
          "b/Cargo.toml": dependent(true),
          "b/src/main.rs": "use crate_a::greet;\nfn main() { greet(); }\n",
        });
        const both = ["a/src/lib.rs", "c/src/lib.rs"];
        const steps = [
          { name: "seed", change: async () => {}, declarations: both, bound: "a/src/lib.rs" },
          {
            name: "remove the dependency",
            change: () => writeFile(path.join(root, "b/Cargo.toml"), dependent(false)),
            declarations: both,
            bound: null,
          },
          {
            name: "restore the dependency",
            change: () => writeFile(path.join(root, "b/Cargo.toml"), dependent(true)),
            declarations: both,
            bound: "a/src/lib.rs",
          },
          {
            name: "remove the dependency again",
            change: () => writeFile(path.join(root, "b/Cargo.toml"), dependent(false)),
            declarations: both,
            bound: null,
          },
          {
            name: "delete the declaration while the dependency is removed",
            change: () => writeFile(path.join(root, "a/src/lib.rs"), "pub fn other() {}\n"),
            declarations: ["c/src/lib.rs"],
            bound: null,
          },
          {
            name: "restore the dependency while the declaration is gone",
            change: () => writeFile(path.join(root, "b/Cargo.toml"), dependent(true)),
            declarations: ["c/src/lib.rs"],
            bound: null,
          },
          {
            name: "restore the declaration",
            change: () => writeFile(path.join(root, "a/src/lib.rs"), greeter),
            declarations: both,
            bound: "a/src/lib.rs",
          },
        ] as const;
        for (const step of steps) {
          await step.change();
          const probe = greetProbe(step.declarations);
          const expected = greetAnswers(step.declarations, step.bound);
          const warm = await buildProjectIndexIncremental(root, { cache, threads: 1 });
          const answers = await probeAnswers(root, await snapshotOf(root, warm), probe);
          expect(answers, step.name).toEqual(await probeAnswers(root, await coldSnapshot(root), probe));
          expect(answers, step.name).toEqual(expected);
          if (cache === "disk") {
            // A later process reads the disk cache alone.
            clearMemoryCache();
            const reopened = await buildProjectIndexIncremental(root, { cache, threads: 1 });
            expect(await probeAnswers(root, await snapshotOf(root, reopened), probe), `${step.name}, reopened`).toEqual(
              expected,
            );
          }
        }
      } finally {
        clearMemoryCache();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
  it("revalidates [lib].path on a warm build without falling back to src/lib.rs", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-cargo-libpath-warm-"));
    try {
      const use = "use crate_a::greet;\nfn main() { greet(); }\n";
      const manifest = (target: string): string =>
        '[package]\nname = "crate_a"\nversion = "0.1.0"\n[lib]\npath = "src/' + target + '.rs"\n';
      await writeFixture(root, {
        "a/Cargo.toml": manifest("core"),
        "a/src/core.rs": "pub fn greet() {}\n",
        "a/src/other.rs": "pub fn greet() {}\n",
        "a/src/lib.rs": "pub fn greet() {}\n",
        "b/Cargo.toml": '[package]\nname = "crate_b"\nversion = "0.1.0"\n[dependencies]\ncrate_a = { path = "../a" }\n',
        "b/src/main.rs": use,
      });
      const main = path.join(root, "b/src/main.rs");
      const request = { file: main, line: 2, column: columnOf(use.split("\n")[1]!, "greet") };
      const first = await buildProjectIndexIncremental(root, { cache: "disk" });
      const before = await goToDefinition(first, request);
      expect(before.status).toBe("ok");
      if (before.status === "ok") {
        expect(fileIdentityKey(before.definition.file)).toBe(fileIdentityKey(path.join(root, "a/src/core.rs")));
      }
      const real = await realpath(root);
      const declarations = ["a/src/core.rs", "a/src/other.rs", "a/src/lib.rs"];
      const probe = greetProbe(declarations);
      expect(await probeAnswers(real, await snapshotOf(real, first), probe)).toEqual(
        greetAnswers(declarations, "a/src/core.rs"),
      );

      await writeFile(path.join(root, "a/Cargo.toml"), manifest("other"));
      const warm = await buildProjectIndexIncremental(root, { cache: "disk" });
      const cold = await buildProjectIndex(root, { cache: "off" });
      for (const index of [warm, cold]) {
        const goto = await goToDefinition(index, request);
        expect(goto.status).toBe("ok");
        if (goto.status === "ok") {
          expect(fileIdentityKey(goto.definition.file)).toBe(fileIdentityKey(path.join(root, "a/src/other.rs")));
        }
        const old = await findReferences(index, { file: path.join(root, "a/src/core.rs"), line: 1, column: 8 });
        expect(old.status).toBe("ok");
        if (old.status === "ok") {
          expect(old.references.map((ref) => fileIdentityKey(ref.file))).toEqual([
            fileIdentityKey(path.join(root, "a/src/core.rs")),
          ]);
        }
      }
      // What consumers of the new target see, in the warm build and in one that reads the disk cache alone: the old
      // target and the `src/lib.rs` decoy keep only their own declarations.
      const answers = greetAnswers(declarations, "a/src/other.rs");
      expect(await probeAnswers(real, await snapshotOf(real, warm), probe)).toEqual(answers);
      expect(await probeAnswers(real, await coldSnapshot(real), probe)).toEqual(answers);
      clearMemoryCache();
      const reopened = await buildProjectIndexIncremental(root, { cache: "disk" });
      expect(await probeAnswers(real, await snapshotOf(real, reopened), probe)).toEqual(answers);
      await writeFile(path.join(root, "a/Cargo.toml"), manifest("missing"));
      const missing = await buildProjectIndexIncremental(root, { cache: "disk" });
      expect((await goToDefinition(missing, request)).status).toBe("not_found");
      const unbound = greetAnswers(declarations, null);
      expect(await probeAnswers(real, await snapshotOf(real, missing), probe)).toEqual(unbound);
      expect(await probeAnswers(real, await coldSnapshot(real), probe)).toEqual(unbound);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  const restoreCases = [false, true].flatMap((full) =>
    (["memory", "disk"] as const).flatMap((cache) => [false, true].map((repository) => ({ cache, repository, full }))),
  );

  it.each(restoreCases)(
    "restores Cargo crate root imports after deletion and rename ($cache, Git=$repository, full build=$full)",
    async ({ cache, repository, full }) => {
      const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cg-cargo-root-restore-")));
      const options = { cache, logLevel: "silent", threads: 1 } as const;
      const build = full ? buildProjectIndex : buildProjectIndexIncremental;
      const lib = "a/src/lib.rs";
      const file = path.join(root, lib);
      const decoy = "b/src/decoy.rs";
      const declarations = [lib, decoy];
      const greeter = "pub fn greet() {}\n";
      const reopen = (): void => {
        if (cache !== "disk") return;
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
      };
      const check = async (step: string, present: boolean): Promise<void> => {
        reopen();
        const index = await build(root, options);
        const cold = await coldSnapshot(root);
        const probe = greetProbe(present ? declarations : [decoy]);
        const answers = await probeAnswers(root, await snapshotOf(root, index), probe);
        expect(answers, step).toEqual(await probeAnswers(root, cold, probe));
        expect(answers, step).toEqual(greetAnswers(present ? declarations : [decoy], present ? lib : null));
        expect(bindings(index, root), step).toEqual(bindings(cold.index, root));
        expect(edges(index, root), step).toEqual(edges(cold.index, root));
      };
      try {
        await writeFixture(root, {
          "Cargo.toml": '[workspace]\nmembers = ["a", "b"]\nresolver = "2"\n',
          "a/Cargo.toml": '[package]\nname = "greeter-library"\nversion = "0.1.0"\n',
          [lib]: greeter,
          "b/Cargo.toml":
            '[package]\nname = "caller"\nversion = "0.1.0"\n[dependencies]\n' +
            'crate_a = { package = "greeter-library", path = "../a" }\n',
          [decoy]: greeter,
          "b/src/main.rs": "use crate_a::greet;\nfn main() { greet(); }\nmod decoy;\n",
        });
        if (repository) {
          runGit(root, ["init", "-q"]);
          runGit(root, ["add", "Cargo.toml", "a", "b"]);
          runGit(root, ["commit", "-qm", "base"]);
        }
        await check("seed", true);
        await writeFile(file, `${greeter}// edited\n`);
        await check("edited", true);
        await unlink(file);
        await check("deleted", false);
        await writeFile(file, greeter);
        await check("restored", true);
        await check("restored and reopened", true);

        const moved = path.join(root, "a", "src", "moved.rs");
        await rename(file, moved);
        await check("renamed away", false);
        await rename(moved, file);
        if (cache === "disk" && !full) {
          reopen();
          const delta = await buildGraphDelta(root, options);
          // The Rust reader retains the imported leaf on both sides of a delta.
          const raw = RUST_SOURCE_ENGINE ? "crate_a::greet" : "crate_a";
          expect(delta.added).toContainEqual({
            from: "b/src/main.rs",
            to: { type: "file", path: lib },
            raw,
          });
          expect(delta.removed).toContainEqual({
            from: "b/src/main.rs",
            to: { type: "external", name: raw },
            raw,
          });
        }
        await check("renamed back", true);
      } finally {
        reopen();
        clearMemoryCache();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { target: "src/lib.rs", entryPoint: "", restoresCrate: true, standalone: false },
    { target: "src/lib.rs", entryPoint: "", restoresCrate: true, standalone: true },
    { target: "src/main.rs", entryPoint: "fn main() {}\n", restoresCrate: false, standalone: false },
  ])("checks in-crate imports after restoring $target (standalone=$standalone)", async (fixture) => {
    const { target, entryPoint, restoresCrate, standalone } = fixture;
    // A relative root must stay on the same volume as the working directory on Windows.
    const parent = standalone ? path.resolve(".vitest") : os.tmpdir();
    if (standalone) await mkdir(parent, { recursive: true });
    const root = await realpath(await mkdtemp(path.join(parent, "cg-cargo-in-crate-")));
    const buildRoot = standalone ? path.relative(process.cwd(), root) : root;
    const options = { cache: "memory", logLevel: "silent", threads: 1 } as const;
    const source = `pub fn greet() {}\nmod child;\nmod peer;\n${entryPoint}`;
    const decoy = "src/decoy.rs";
    const probe: ProbeSites = {
      uses: [
        { file: "src/child.rs", line: 2, token: "greet" },
        { file: "src/peer.rs", line: 2, token: "greet" },
      ],
      declarations: [target, decoy].map((file) => ({ file, line: 1, token: "greet" })),
      rename: true,
      newName: "salute",
      detail: true,
    };
    const declaration = `${target}:1:8`;
    const gotos = [declaration, declaration];
    try {
      const files: Record<string, string> = {
        [target]: source,
        "src/child.rs": "use super::greet;\npub fn run() { greet(); }\n",
        "src/peer.rs": "use crate::greet;\npub fn run() { greet(); }\n",
        [decoy]: "pub fn greet() {}\n",
      };
      if (!standalone) files["Cargo.toml"] = '[package]\nname = "app"\nversion = "0.1.0"\n';
      await writeFixture(root, files);
      const file = path.join(root, target);
      const seed = await buildProjectIndexIncremental(buildRoot, options);
      expect((await probeAnswers(root, await snapshotOf(root, seed), probe)).gotos).toEqual(gotos);
      await unlink(file);
      const deleted = await buildProjectIndexIncremental(buildRoot, options);
      expect((await probeAnswers(root, await snapshotOf(root, deleted), { ...probe, declarations: [] })).gotos).toEqual(
        ["not_found", "not_found"],
      );

      await writeFile(file, source);
      const warm = await buildProjectIndexIncremental(buildRoot, options);
      const cold = await coldSnapshot(root);
      const expected = await probeAnswers(root, cold, probe);
      expect(expected.gotos).toEqual(gotos);
      expect(expected.references).toEqual([
        {
          coverage: "complete",
          sites: [declaration, "src/child.rs:1:12", "src/child.rs:2:16", "src/peer.rs:1:12", "src/peer.rs:2:16"].sort(),
        },
        { coverage: "complete", sites: [`${decoy}:1:8`] },
      ]);
      if (restoresCrate || RUST_SOURCE_ENGINE) {
        expect(await probeAnswers(root, await snapshotOf(root, warm), probe)).toEqual(expected);
        expect(bindings(warm, root)).toEqual(bindings(cold.index, root));
        expect(edges(warm, root)).toEqual(edges(cold.index, root));
      } else {
        // Restoring a binary root refreshes its children's `super` imports but not their `crate` imports.
        expect((await probeAnswers(root, await snapshotOf(root, warm), probe)).gotos).toEqual([
          declaration,
          "not_found",
        ]);
        expect(bindings(warm, root)).toMatchObject({
          "src/child.rs": ["named greet <- super -> src/main.rs"],
          "src/peer.rs": ["named greet <- crate -> external:crate"],
        });
      }
    } finally {
      clearMemoryCache();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rechecks importers after restoring a library at a custom [lib].path", async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cg-cargo-custom-root-")));
    const options = { cache: "disk", logLevel: "silent", threads: 1 } as const;
    const target = "a/src/core.rs";
    const file = path.join(root, target);
    const decoy = "b/src/decoy.rs";
    const source = "pub fn greet() {}\n";
    const probe = greetProbe([target, decoy]);
    const reopen = (): void => {
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
    };
    try {
      await writeFixture(root, {
        "a/Cargo.toml": '[package]\nname = "crate_a"\nversion = "0.1.0"\n[lib]\npath = "src/core.rs"\n',
        [target]: source,
        "b/Cargo.toml": '[package]\nname = "caller"\nversion = "0.1.0"\n[dependencies]\ncrate_a = { path = "../a" }\n',
        "b/src/main.rs": "use crate_a::greet;\nfn main() { greet(); }\nmod decoy;\n",
        [decoy]: source,
      });
      const seed = await buildProjectIndexIncremental(root, options);
      expect(await probeAnswers(root, await snapshotOf(root, seed), probe)).toEqual(
        greetAnswers([target, decoy], target),
      );
      await unlink(file);
      reopen();
      const deleted = await buildProjectIndexIncremental(root, options);
      expect(await probeAnswers(root, await snapshotOf(root, deleted), greetProbe([decoy]))).toEqual(
        greetAnswers([decoy], null),
      );
      await writeFile(file, source);
      reopen();
      const warm = await buildProjectIndexIncremental(root, options);
      const cold = await coldSnapshot(root);
      const expected = await probeAnswers(root, cold, probe);
      expect(expected).toEqual(greetAnswers([target, decoy], target));
      const actual = await probeAnswers(root, await snapshotOf(root, warm), probe);
      if (RUST_SOURCE_ENGINE) {
        expect(actual).toEqual(expected);
        expect(bindings(warm, root)).toEqual(bindings(cold.index, root));
        expect(edges(warm, root)).toEqual(edges(cold.index, root));
      } else {
        expect(actual.gotos).toEqual(["not_found"]);
        expect(bindings(warm, root)["b/src/main.rs"]).toContain("named greet <- crate_a -> external:crate_a");
      }
    } finally {
      reopen();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])("extracts only the added files for an unreferenced src/lib.rs (Cargo=%s)", async (cargo) => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "cg-cargo-new-root-")));
    const options = { cache: "disk", logLevel: "silent", threads: 1 } as const;
    try {
      await writeFixture(root, {
        "app/Cargo.toml": '[package]\nname = "app"\nversion = "0.1.0"\n',
        "app/src/lib.rs": "pub fn greet() {}\nmod child;\n",
        "app/src/child.rs": "use crate::greet;\nuse std::collections::HashMap;\npub fn run() { greet(); }\n",
      });
      await buildProjectIndexIncremental(root, options);
      await writeFixture(root, { "unreferenced/src/lib.rs": "pub fn greet() {}\n" });
      if (cargo) {
        await writeFixture(root, {
          "unreferenced/Cargo.toml": '[package]\nname = "unreferenced"\nversion = "0.1.0"\n',
        });
      }
      const report: BuildReport = { timings: {} };
      const warm = await buildProjectIndexIncremental(root, { ...options, report });
      const cold = await coldSnapshot(root);
      expect(bindings(warm, root)["app/src/child.rs"]).toContain("named greet <- crate -> app/src/lib.rs");
      expect(bindings(warm, root)).toEqual(bindings(cold.index, root));
      expect(edges(warm, root)).toEqual(edges(cold.index, root));
      // Source facts are reused independently of the manifests refreshed by the planner.
      const added = cargo ? 2 : 1;
      expect(report.files?.parsed).toBe(RUST_SOURCE_ENGINE ? added + 1 : added);
      if (RUST_SOURCE_ENGINE) expect(report.files?.cached).toBe(2);
    } finally {
      closeDiskCacheDatabase(root, options);
      clearMemoryCache();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Rust path dependencies use the library target declared by Cargo", () => {
  it("resolves an explicit [lib].path instead of a same-named src/lib.rs decoy", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-cargo-libpath-"));
    try {
      const core = 'pub fn greet() -> &\'static str { "real" }\n';
      const decoy = 'pub fn greet() -> &\'static str { "decoy" }\n';
      const use = "use crate_a::greet;\nfn main() { greet(); }\n";
      await writeFixture(root, {
        "a/Cargo.toml": '[package]\nname = "crate_a"\nversion = "0.1.0"\n[lib]\npath = "src/core.rs"\n',
        "a/src/core.rs": core,
        "a/src/lib.rs": decoy,
        "b/Cargo.toml": '[package]\nname = "crate_b"\nversion = "0.1.0"\n[dependencies]\ncrate_a = { path = "../a" }\n',
        "b/src/main.rs": use,
      });
      const coreFile = path.join(root, "a/src/core.rs");
      const decoyFile = path.join(root, "a/src/lib.rs");
      const mainFile = path.join(root, "b/src/main.rs");
      const imports = await collectImportsForFile(mainFile, root);
      const namedImport = imports.find((entry) => entry.kind === "named" && entry.imported === "greet");
      expect(resolvedFileKey(namedImport?.resolved)).toBe(fileIdentityKey(coreFile));
      expect(resolvedFileKey(namedImport?.resolved)).not.toBe(fileIdentityKey(decoyFile));

      const index = await buildProjectIndex(root, { cache: "off" });
      const goto = await goToDefinition(index, {
        file: mainFile,
        line: 2,
        column: columnOf(use.split("\n")[1]!, "greet"),
      });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(fileIdentityKey(goto.definition.file)).toBe(fileIdentityKey(coreFile));

      const refs = await findReferences(index, { file: coreFile, line: 1, column: columnOf(core, "greet") });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        const targets = refs.references.map((reference) => [
          fileIdentityKey(reference.file),
          reference.range.start.line,
        ]);
        expect(targets).toEqual([
          [fileIdentityKey(coreFile), 1],
          [fileIdentityKey(mainFile), 1],
          [fileIdentityKey(mainFile), 2],
        ]);
      }
      const decoyRefs = await findReferences(index, { file: decoyFile, line: 1, column: columnOf(decoy, "greet") });
      expect(decoyRefs.status).toBe("ok");
      if (decoyRefs.status === "ok") {
        expect(decoyRefs.references.map((reference) => fileIdentityKey(reference.file))).toEqual([
          fileIdentityKey(decoyFile),
        ]);
      }
      const graph = await buildSymbolGraphDetailed(index);
      const mainId = defNodeIdAt(mainFile, use, "main", 0);
      const coreId = defNodeIdAt(coreFile, core, "greet", 0);
      const calls = graph.edges.filter((edge) => edge.label === "calls" && edge.from === mainId);
      expect(calls.map((edge) => edge.to)).toEqual([coreId]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("walks #[path] modules from a custom library root for crate:: and path dependencies", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-cargo-path-tree-"));
    try {
      const worker = "pub fn greet() {}\n";
      const consumer = "use crate::worker::greet;\npub fn run() { greet(); }\n";
      const main = "use crate_a::worker::greet;\nfn main() { greet(); }\n";
      await writeFixture(root, {
        "a/Cargo.toml": '[package]\nname = "crate_a"\nversion = "0.1.0"\n[lib]\npath = "src/core.rs"\n',
        "a/src/core.rs": '#[path = "modules/worker.rs"]\npub mod worker;\npub mod consumer;\n',
        "a/src/modules/worker.rs": worker,
        "a/src/consumer.rs": consumer,
        "a/src/lib.rs": "pub mod worker;\n",
        "a/src/worker.rs": worker,
        "b/Cargo.toml": '[package]\nname = "crate_b"\nversion = "0.1.0"\n[dependencies]\ncrate_a = { path = "../a" }\n',
        "b/src/main.rs": main,
      });
      const workerFile = path.join(root, "a/src/modules/worker.rs");
      const decoyFile = path.join(root, "a/src/worker.rs");
      const consumerFile = path.join(root, "a/src/consumer.rs");
      const mainFile = path.join(root, "b/src/main.rs");
      for (const file of [consumerFile, mainFile]) {
        const imports = await collectImportsForFile(file, root);
        const named = imports.find((entry) => entry.kind === "named" && entry.imported === "greet");
        expect(resolvedFileKey(named?.resolved)).toBe(fileIdentityKey(workerFile));
      }
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const [file, text] of [
        [consumerFile, consumer],
        [mainFile, main],
      ] as const) {
        const goto = await goToDefinition(index, {
          file,
          line: 2,
          column: columnOf(text.split("\n")[1]!, "greet"),
        });
        expect(goto.status).toBe("ok");
        if (goto.status === "ok") expect(fileIdentityKey(goto.definition.file)).toBe(fileIdentityKey(workerFile));
      }
      const refs = await findReferences(index, { file: workerFile, line: 1, column: columnOf(worker, "greet") });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(refs.references.map((ref) => fileIdentityKey(ref.file)).sort()).toEqual(
          [
            fileIdentityKey(workerFile),
            fileIdentityKey(consumerFile),
            fileIdentityKey(consumerFile),
            fileIdentityKey(mainFile),
            fileIdentityKey(mainFile),
          ].sort(),
        );
        expect(refs.references.map((ref) => fileIdentityKey(ref.file))).not.toContain(fileIdentityKey(decoyFile));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps crate:: inside the binary module tree when a custom library coexists", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-cargo-binary-root-"));
    try {
      const callLine = "pub fn run() { greet(); from_super(); }";
      const runner = ["use crate::only_bin::greet;", "use super::only_bin::greet as from_super;", callLine, ""].join(
        "\n",
      );
      await writeFixture(root, {
        "Cargo.toml": '[package]\nname = "pkg"\nversion = "0.1.0"\n[lib]\npath = "src/core.rs"\n',
        "src/core.rs": '#[path = "modules/only_bin.rs"]\npub mod only_bin;\n',
        "src/lib.rs": '#[path = "modules/only_bin.rs"]\npub mod only_bin;\n',
        "src/modules/only_bin.rs": "pub fn greet() {}\n",
        "src/main.rs": "mod runner;\nmod only_bin;\nfn main() { runner::run(); }\n",
        "src/runner.rs": runner,
        "src/only_bin.rs": "pub fn greet() {}\n",
      });
      const runnerFile = path.join(root, "src/runner.rs");
      const binaryFile = path.join(root, "src/only_bin.rs");
      const imports = await collectImportsForFile(runnerFile, root);
      const named = imports.find((entry) => entry.kind === "named" && entry.imported === "greet");
      expect(resolvedFileKey(named?.resolved)).toBe(fileIdentityKey(binaryFile));
      const superImport = imports.find((entry) => entry.kind === "named" && entry.local === "from_super");
      expect(resolvedFileKey(superImport?.resolved)).toBe(fileIdentityKey(binaryFile));
      const index = await buildProjectIndex(root, { cache: "off" });
      const goto = await goToDefinition(index, {
        file: runnerFile,
        line: 3,
        column: columnOf(callLine, "greet"),
      });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(fileIdentityKey(goto.definition.file)).toBe(fileIdentityKey(binaryFile));
      const superGoto = await goToDefinition(index, {
        file: runnerFile,
        line: 3,
        column: columnOf(callLine, "from_super"),
      });
      expect(superGoto.status).toBe("ok");
      if (superGoto.status === "ok") {
        expect(fileIdentityKey(superGoto.definition.file)).toBe(fileIdentityKey(binaryFile));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Rust Cargo manifests are read only inside the project root", () => {
  it("ignores a symlinked Cargo.toml whose target lies outside the project", async (context) => {
    const outside = await mkdtemp(path.join(os.tmpdir(), "cg-cargo-outside-"));
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-cargo-symlink-"));
    try {
      const use = 'use crate_a::greet;\nfn main() { println!("{}", greet()); }\n';
      await writeFixture(root, {
        "a/Cargo.toml": '[package]\nname = "crate_a"\nversion = "0.1.0"\n',
        "a/src/lib.rs": 'pub fn greet() -> &\'static str { "hi" }\n',
        "b/src/main.rs": use,
      });
      // The only manifest declaring the dependency lives outside the root.
      const external = path.join(outside, "Cargo.toml");
      await writeFile(
        external,
        '[package]\nname = "crate_b"\nversion = "0.1.0"\n[dependencies]\ncrate_a = { path = "../a" }\n',
      );
      try {
        await symlink(external, path.join(root, "b", "Cargo.toml"), "file");
      } catch (error) {
        if (isSymlinkUnavailable(error)) context.skip();
        throw error;
      }
      const index = await buildProjectIndex(root, { cache: "off" });
      const goto = await goToDefinition(index, {
        file: path.join(root, "b/src/main.rs"),
        line: 2,
        column: columnOf(use.split("\n")[1]!, "greet"),
      });
      expect(goto.status).toBe("not_found");
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe("Rust binaries name their own library by [lib].name", () => {
  it("resolves `use custom::greet` and not the package name when [lib] renames the crate", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-cargo-libname-"));
    try {
      const main = "use custom::greet;\nuse pkg::greet as wrong;\nfn main() { greet(); wrong(); }\n";
      await writeFixture(root, {
        "Cargo.toml": '[package]\nname = "pkg"\nversion = "0.1.0"\n\n[lib]\nname = "custom"\n',
        "src/lib.rs": "pub fn greet() {}\n",
        "src/main.rs": main,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const file = path.join(root, "src/main.rs");
      const lines = main.split("\n");
      const call = lines[2]!;
      const custom = await goToDefinition(index, { file, line: 3, column: columnOf(call, "greet") });
      expect(custom.status).toBe("ok");
      if (custom.status === "ok") {
        expect(fileIdentityKey(custom.definition.file)).toBe(fileIdentityKey(path.join(root, "src/lib.rs")));
      }
      // Cargo does not expose the library under the package name once [lib] renames it.
      expect((await goToDefinition(index, { file, line: 3, column: columnOf(call, "wrong") })).status).toBe(
        "not_found",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Rust own-library import target boundaries", () => {
  it("does not treat a different binary as the library when the package has no library target", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-cargo-no-lib-"));
    try {
      const bin = "use pkg::greet;\nfn main() { greet(); }\n";
      await writeFixture(root, {
        "Cargo.toml": '[package]\nname = "pkg"\nversion = "0.1.0"\n',
        "src/main.rs": "pub fn greet() {}\nfn main() {}\n",
        "src/bin/cli.rs": bin,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const result = await goToDefinition(index, {
        file: path.join(root, "src/bin/cli.rs"),
        line: 2,
        column: columnOf(bin.split("\n")[1]!, "greet"),
      });
      expect(result.status).toBe("not_found");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not expose a library to its own source under its package name", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-cargo-lib-self-"));
    try {
      const lib = "pub fn greet() {}\nuse pkg::greet as called;\npub fn run() { called(); }\n";
      await writeFixture(root, {
        "Cargo.toml": '[package]\nname = "pkg"\nversion = "0.1.0"\n',
        "src/lib.rs": lib,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const result = await goToDefinition(index, {
        file: path.join(root, "src/lib.rs"),
        line: 3,
        column: columnOf(lib.split("\n")[2]!, "called"),
      });
      expect(result.status).toBe("not_found");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves only binary targets into an explicit library root and its declared module tree", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-cargo-core-lib-"));
    try {
      const use = "use pkg::worker::greet;\nfn main() { greet(); }\n";
      await writeFixture(root, {
        "Cargo.toml":
          '[package]\nname = "pkg"\nversion = "0.1.0"\n[lib]\npath = "src/core.rs"\n[[bin]]\nname = "custom"\npath = "tools/custom.rs"\n',
        "src/core.rs": '#[path = "modules/worker.rs"]\npub mod worker;\n',
        "src/modules/worker.rs": "pub fn greet() {}\n",
        "src/main.rs": use,
        "src/bin/extra.rs": use,
        "tools/custom.rs": use,
        "src/unrelated.rs": use,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const relative of ["src/main.rs", "src/bin/extra.rs", "tools/custom.rs"]) {
        const result = await goToDefinition(index, {
          file: path.join(root, relative),
          line: 2,
          column: columnOf(use.split("\n")[1]!, "greet"),
        });
        expect(result.status, relative).toBe("ok");
        if (result.status === "ok") {
          expect(fileIdentityKey(result.definition.file)).toBe(
            fileIdentityKey(path.join(root, "src/modules/worker.rs")),
          );
        }
      }
      const unrelated = await goToDefinition(index, {
        file: path.join(root, "src/unrelated.rs"),
        line: 2,
        column: columnOf(use.split("\n")[1]!, "greet"),
      });
      expect(unrelated.status).toBe("not_found");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Rust impl methods own member_of edges and calls edges", () => {
  it("emits one calls edge per receiver call to Circle::area, member_of edges for impl methods, and never targets the same-named Square::area", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-"));
    try {
      const lib = [
        "pub struct Circle { pub radius: f64 }",
        "pub struct Square { pub side: f64 }",
        "",
        "impl Circle {",
        "    pub fn area(&self) -> f64 { self.radius * self.radius }",
        "}",
        "",
        "impl Square {",
        "    pub fn area(&self) -> f64 { self.side * self.side }",
        "}",
        "",
        "pub fn total(c: &Circle) -> f64 { c.area() }",
        "pub fn unit() -> f64 { Circle { radius: 1.0 }.area() }",
        "",
      ].join("\n");
      await writeFixture(root, {
        "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
        "src/lib.rs": lib,
      });
      const libFile = path.join(root, "src/lib.rs");
      const index = await buildProjectIndex(root, { cache: "off" });
      const lines = lib.split("\n");

      const paramGoto = await goToDefinition(index, {
        file: libFile,
        line: 12,
        column: columnOf(lines[11]!, "area"),
      });
      expect(paramGoto.status).toBe("ok");
      if (paramGoto.status === "ok") {
        expect(paramGoto.definition.range.start.line).toBe(5);
        expect(paramGoto.definition.range.start.line).not.toBe(9);
      }

      const literalGoto = await goToDefinition(index, {
        file: libFile,
        line: 13,
        column: columnOf(lines[12]!, "area"),
      });
      expect(literalGoto.status).toBe("ok");
      if (literalGoto.status === "ok") {
        expect(literalGoto.definition.range.start.line).toBe(5);
        expect(literalGoto.definition.range.start.line).not.toBe(9);
      }

      const refs = await findReferences(index, { file: libFile, line: 5, column: columnOf(lines[4]!, "area") });
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") return;
      expect(refs.references.map((reference) => reference.range.start.line).sort((a, b) => a - b)).toEqual([5, 12, 13]);
      expect(refs.referenceCoverage?.state).toBe("complete");

      const decoyRefs = await findReferences(index, { file: libFile, line: 9, column: columnOf(lines[8]!, "area") });
      expect(decoyRefs.status).toBe("ok");
      if (decoyRefs.status !== "ok") return;
      expect(decoyRefs.references.map((reference) => reference.range.start.line)).toEqual([9]);
      expect(decoyRefs.referenceCoverage?.state).toBe("complete");

      const graph = await buildSymbolGraphDetailed(index);
      const circleId = defNodeIdAt(libFile, lib, "Circle", 0);
      const squareId = defNodeIdAt(libFile, lib, "Square", 0);
      const circleAreaId = defNodeIdAt(libFile, lib, "area", 0);
      const squareAreaId = defNodeIdAt(libFile, lib, "area", 1);
      const totalId = defNodeIdAt(libFile, lib, "total", 0);
      const unitId = defNodeIdAt(libFile, lib, "unit", 0);

      expect(graph.nodes.has(circleAreaId)).toBe(true);
      expect(graph.nodes.has(squareAreaId)).toBe(true);
      expect(
        graph.edges.some((edge) => edge.label === "member_of" && edge.from === circleAreaId && edge.to === circleId),
      ).toBe(true);
      expect(
        graph.edges.some((edge) => edge.label === "member_of" && edge.from === squareAreaId && edge.to === squareId),
      ).toBe(true);

      const totalCalls = graph.edges.filter((edge) => edge.label === "calls" && edge.from === totalId);
      expect(totalCalls.map((edge) => edge.to)).toEqual([circleAreaId]);
      const unitCalls = graph.edges.filter((edge) => edge.label === "calls" && edge.from === unitId);
      expect(unitCalls.map((edge) => edge.to)).toEqual([circleAreaId]);
      expect(graph.edges.some((edge) => edge.label === "calls" && edge.to === squareAreaId)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("attributes trait-impl and generic impl methods to their self type and trait default methods to the trait", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-forms-"));
    try {
      const lib = [
        "pub trait Shape {",
        "    fn describe(&self) -> f64 { 1.0 }",
        "}",
        "",
        "pub struct Circle { pub radius: f64 }",
        "",
        "impl Shape for Circle {",
        "    pub fn area(&self) -> f64 { self.radius * self.radius }",
        "}",
        "",
        "pub struct Wrapper<T> { pub value: T }",
        "",
        "impl<T> Wrapper<T> {",
        "    pub fn get(&self) -> &T { &self.value }",
        "}",
        "",
        "pub trait Decoy {",
        "    fn describe(&self) -> f64 { 2.0 }",
        "}",
        "",
        "pub struct Square;",
        "",
        "impl Decoy for Square {",
        "    pub fn area(&self) -> f64 { 3.0 }",
        "}",
        "",
        "pub fn total(c: &Circle) -> f64 { c.describe() + c.area() }",
        "",
      ].join("\n");
      await writeFixture(root, {
        "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
        "src/lib.rs": lib,
      });
      const libFile = path.join(root, "src/lib.rs");
      const index = await buildProjectIndex(root, { cache: "off" });
      const lines = lib.split("\n");

      const paramGoto = await goToDefinition(index, {
        file: libFile,
        line: 27,
        column: columnOf(lines[26]!, "area"),
      });
      expect(paramGoto.status).toBe("ok");
      if (paramGoto.status === "ok") {
        expect(paramGoto.definition.range.start.line).toBe(8);
        expect(paramGoto.definition.range.start.line).not.toBe(24);
      }

      const refs = await findReferences(index, { file: libFile, line: 8, column: columnOf(lines[7]!, "area") });
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") return;
      expect(refs.references.map((reference) => reference.range.start.line).sort((a, b) => a - b)).toEqual([8, 27]);
      expect(refs.referenceCoverage?.state).toBe("complete");

      const decoyRefs = await findReferences(index, { file: libFile, line: 24, column: columnOf(lines[23]!, "area") });
      expect(decoyRefs.status).toBe("ok");
      if (decoyRefs.status !== "ok") return;
      expect(decoyRefs.references.map((reference) => reference.range.start.line)).toEqual([24]);
      expect(decoyRefs.referenceCoverage?.state).toBe("complete");

      const graph = await buildSymbolGraphDetailed(index);
      const shapeId = defNodeIdAt(libFile, lib, "Shape", 0);
      const decoyTraitId = defNodeIdAt(libFile, lib, "Decoy", 0);
      const circleId = defNodeIdAt(libFile, lib, "Circle", 0);
      const wrapperId = defNodeIdAt(libFile, lib, "Wrapper", 0);
      const squareId = defNodeIdAt(libFile, lib, "Square", 0);
      const describeId = defNodeIdAt(libFile, lib, "describe", 0);
      const decoyDescribeId = defNodeIdAt(libFile, lib, "describe", 1);
      const circleAreaId = defNodeIdAt(libFile, lib, "area", 0);
      const squareAreaId = defNodeIdAt(libFile, lib, "area", 1);
      const getId = defNodeIdAt(libFile, lib, "get", 0);
      const totalId = defNodeIdAt(libFile, lib, "total", 0);

      expect(
        graph.edges.some((edge) => edge.label === "member_of" && edge.from === describeId && edge.to === shapeId),
      ).toBe(true);
      expect(
        graph.edges.some(
          (edge) => edge.label === "member_of" && edge.from === decoyDescribeId && edge.to === decoyTraitId,
        ),
      ).toBe(true);
      expect(
        graph.edges.some((edge) => edge.label === "member_of" && edge.from === circleAreaId && edge.to === circleId),
      ).toBe(true);
      expect(
        graph.edges.some((edge) => edge.label === "member_of" && edge.from === squareAreaId && edge.to === squareId),
      ).toBe(true);
      expect(
        graph.edges.some((edge) => edge.label === "member_of" && edge.from === getId && edge.to === wrapperId),
      ).toBe(true);

      const totalCalls = graph.edges.filter((edge) => edge.label === "calls" && edge.from === totalId);
      expect(totalCalls.map((edge) => edge.to).sort()).toEqual([circleAreaId, describeId].sort());
      expect(graph.edges.some((edge) => edge.label === "calls" && edge.to === squareAreaId)).toBe(false);
      expect(graph.edges.some((edge) => edge.label === "calls" && edge.to === decoyDescribeId)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Rust written receiver review cases", () => {
  it("does not select a method from an impl inside a function body", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-nested-impl-"));
    try {
      await writeFixture(root, {
        "src/lib.rs": [
          "struct Repo;",
          "fn make() { impl Repo { fn save(&self) -> i32 { 1 } } }",
          "fn run(r: &Repo) -> i32 { r.save() }",
          "",
        ].join("\n"),
      });
      const answers = await probeAnswers(root, await coldSnapshot(root), {
        uses: [{ file: "src/lib.rs", line: 3, token: "save" }],
        declarations: [{ file: "src/lib.rs", line: 2, token: "save" }],
        rename: true,
      });
      expect(answers).toEqual({
        gotos: ["not_found"],
        references: [{ coverage: "partial", sites: ["src/lib.rs:2:28"] }],
        renames: [{ safe: false, sites: ["src/lib.rs:2:28"] }],
        calls: [],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves calls through both two-hop field chains, excluding the namesake", async () => {
    const root = path.resolve("tests/edge-corpus/rust/two-hop-fields");
    const uses = ["src/lib.rs:6:45", "src/lib.rs:8:45"];
    const target = "src/repo.rs:2:20";
    const decoy = "src/decoy.rs:2:20";
    const sites = [...uses, target];
    expect(
      await probeAnswers(root, await coldSnapshot(root), {
        uses: [6, 8].map((line) => ({ file: "src/lib.rs", line, token: "save" })),
        declarations: ["src/repo.rs", "src/decoy.rs"].map((file) => ({ file, line: 2, token: "save" })),
        rename: true,
      }),
    ).toEqual({
      gotos: [target, target],
      references: [
        { coverage: "complete", sites },
        { coverage: "complete", sites: [decoy] },
      ],
      renames: [
        { safe: true, sites },
        { safe: true, sites: [decoy] },
      ],
      calls: [`src/lib.rs:other -> src/repo.rs:save @${uses[1]}`, `src/lib.rs:own -> src/repo.rs:save @${uses[0]}`],
    });
  });

  it("renames an explicitly spelled struct field at every label and access", async () => {
    const root = path.resolve("tests/edge-corpus/rust/explicit-field-labels");
    const target = "src/repo.rs:2:9";
    const sites = ["src/lib.rs:4:20", "src/lib.rs:5:16", "src/lib.rs:6:7", target];
    expect(
      await probeAnswers(root, await coldSnapshot(root), {
        uses: [4, 5, 6].map((line) => ({ file: "src/lib.rs", line, token: "count" })),
        declarations: [{ file: "src/repo.rs", line: 2, token: "count" }],
        rename: true,
      }),
    ).toEqual({
      gotos: [target, target, target],
      references: [{ coverage: "complete", sites }],
      renames: [{ safe: true, sites }],
      calls: [],
    });
  });

  it("keeps the outer and inner import aliases bound to distinct receiver methods", async () => {
    const root = path.resolve("tests/edge-corpus/rust/nested-import-alias");
    const a = "src/a.rs:2:20";
    const b = "src/b.rs:2:20";
    const outer = "src/lib.rs:4:32";
    const inner = "src/lib.rs:8:11";
    const snapshot = await coldSnapshot(root);
    expect(
      await probeAnswers(root, snapshot, {
        uses: [4, 8].map((line) => ({ file: "src/lib.rs", line, token: "save" })),
        declarations: ["src/a.rs", "src/b.rs"].map((file) => ({ file, line: 2, token: "save" })),
        rename: true,
      }),
    ).toEqual({
      gotos: [a, b],
      references: [
        { coverage: "complete", sites: [a, outer] },
        { coverage: "complete", sites: [b, inner] },
      ],
      renames: [
        { safe: true, sites: [a, outer] },
        { safe: true, sites: [b, inner] },
      ],
      calls: [`src/lib.rs:inner -> src/b.rs:save @${inner}`, `src/lib.rs:outer -> src/a.rs:save @${outer}`],
    });
    expect(detailedEdges(root, snapshot.symbolGraph, "uses")).toEqual([
      "src/lib.rs:inner -> src/b.rs:Repo @",
      "src/lib.rs:outer -> src/a.rs:Repo @",
    ]);
  });

  it("keeps qualified external names out of same-named graph uses", async () => {
    const root = path.resolve("tests/edge-corpus/rust/super-import-layouts");
    const snapshot = await coldSnapshot(root);
    const uses = detailedEdges(root, snapshot.symbolGraph, "uses").filter((edge) => edge.includes("src/sibling.rs:"));
    expect(uses).toEqual(["src/sibling.rs:make -> src/lib.rs:Error @"]);
  });

  it("distinguishes a variant glob from an unindexed trait implementation on rename", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-unplaced-rename-"));
    try {
      const file = "src/lib.rs";
      await writeFixture(root, {
        "Cargo.toml": '[package]\nname = "rename_proof"\nversion = "0.1.0"\nedition = "2021"\n',
        [file]: [
          "pub enum Step { Continue, Stop }",
          "pub fn next() -> Step { use Step::*; Continue }",
          "pub struct Bag;",
          "impl FromIterator<i32> for Bag {",
          "  fn from_iter<T: IntoIterator<Item = i32>>(_: T) -> Self { Bag }",
          "}",
        ].join("\n"),
      });
      const snapshot = await coldSnapshot(root);
      const answers = await probeAnswers(root, snapshot, {
        uses: [{ file, line: 2, token: "Continue" }],
        declarations: [
          { file, line: 1, token: "Continue" },
          { file, line: 5, token: "from_iter" },
        ],
        rename: true,
      });
      if (RUST_SOURCE_ENGINE) {
        const sites = ["src/lib.rs:1:17", "src/lib.rs:2:38"];
        expect(answers.gotos).toEqual([sites[0]]);
        expect(answers.references[0]).toEqual({ coverage: "complete", sites });
        expect(answers.renames[0]).toEqual({ safe: true, sites });
      } else {
        expect(answers.references[0]).toMatchObject({ coverage: "partial" });
        expect(answers.renames[0]).toMatchObject({ safe: false });
      }
      expect(answers.renames[1]).toMatchObject({ safe: false });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Rust module bases follow the index generation", () => {
  it.each([
    { planner: "file-list", build: buildProjectIndex, bodyOnly: 4, oneImporter: 5, twoImporters: 6 },
    { planner: "incremental", build: buildProjectIndexIncremental, bodyOnly: 1, oneImporter: 2, twoImporters: 3 },
  ])(
    "rechecks only relative importers of the edited crate in the $planner planner",
    async ({ build, bodyOnly, oneImporter, twoImporters }) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-recheck-crate-"));
      const options = { cache: "disk", threads: 1, logLevel: "silent" } as const;
      const p = "p/src/model.rs";
      const q = "q/src/model.rs";
      const body = "mod nested;\nfn sample() -> i32 { 1 }\n";
      // A cfg(test) module is not a file edge. The edited files must not have importers of their own.
      const testModule = "#[cfg(test)]\nmod model;\n";
      try {
        await writeFixture(root, {
          "Cargo.toml": '[workspace]\nmembers = ["p", "q"]\nresolver = "2"\n',
          "p/Cargo.toml": '[package]\nname = "p"\nversion = "0.1.0"\nedition = "2021"\n',
          "q/Cargo.toml": '[package]\nname = "q"\nversion = "0.1.0"\nedition = "2021"\n',
          "p/src/lib.rs": `${testModule}mod a;\nmod c;\npub fn ping() -> i32 { 1 }\n`,
          [p]: body.replace("{ 1 }", "{ 0 }"),
          "p/src/a.rs": "use super::ping;\npub fn run() -> i32 { ping() }\n",
          "p/src/c.rs": "use crate::ping;\npub fn go() -> i32 { ping() }\n",
          "p/src/model/nested.rs": "fn idle() {}\n",
          "p/src/model/f.rs": "fn spare() {}\n",
          "q/src/lib.rs": `${testModule}mod d;\npub fn ping() -> i32 { 2 }\n`,
          [q]: body,
          "q/src/d.rs": "use crate::ping;\npub fn run() -> i32 { ping() }\n",
          "q/src/model/nested.rs": "fn idle() {}\n",
          "q/src/model/e.rs": "fn spare() {}\n",
        });
        await build(root, options);
        const check = async (label: string, file: string, source: string, parsed: number) => {
          await writeFile(path.join(root, file), source);
          const report: BuildReport = { timings: {} };
          const warm = await build(root, { ...options, report });
          const cold = await buildProjectIndex(root, { ...options, cache: "off" });
          expect(bindings(warm, root), label).toEqual(bindings(cold, root));
          expect(edges(warm, root), label).toEqual(edges(cold, root));
          // The Rust engine rereads the edit and three manifests, not the importers.
          expect(report.files?.parsed, label).toBe(RUST_SOURCE_ENGINE ? 4 : parsed);
          if (RUST_SOURCE_ENGINE) expect(report.files?.cached, label).toBe(10);
        };
        await check("body only", p, body, bodyOnly);
        await check("q: one relative importer", q, `${body}mod e;\n`, oneImporter);
        await check("p: two relative importers", p, `${body}mod f;\n`, twoImporters);
      } finally {
        closeDiskCacheDatabase(root, options);
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["memory", "disk", "reopened disk"] as const)(
    "invalidates an absent or removed crate root in a %s index and its reused detailed graph",
    async (mode) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-module-base-"));
      const cacheDir = path.join(root, "cache");
      const cache = mode === "memory" ? "memory" : "disk";
      try {
        const files = {
          "src/lib.rs": "pub struct Repo;\nimpl Repo { pub fn save(&self) -> i32 { 1 } }\n",
          "src/first.rs": "fn first(r: &crate::Repo) -> i32 { r.save() }\n",
          "src/second.rs": "fn second(r: &crate::Repo) -> i32 { r.save() }\n",
        };
        await writeFixture(root, {
          ...files,
          "Cargo.toml": '[package]\nname = "root_swap"\nversion = "0.1.0"\n[lib]\npath = "src/alternate.rs"\n',
        });
        const settings = {
          discovery: { ignoreGlobs: ["src/alternate.rs"] },
          threads: 1,
          logLevel: "silent" as const,
          cacheDir,
        };
        // The alternate root is outside the indexed file list. Its presence changes ownership without changing
        // the caller modules, the indexed Rust family, or any manifest content.
        const alternate = path.join(root, "src/alternate.rs");
        const calls = await Promise.all(
          ["src/first.rs", "src/second.rs"].map((file) => requestAt(root, { file, line: 1, token: "save" })),
        );
        let previous: DetailedGraphState | undefined;
        for (const phase of ["missing", "added", "removed", "restored"] as const) {
          if (phase === "added" || phase === "restored") await writeFile(alternate, "mod first;\nmod second;\n");
          if (phase === "removed") await unlink(alternate);
          const report: BuildReport = { timings: {} };
          if (mode === "reopened disk") {
            closeDiskCacheDatabase(root, { cacheDir });
            clearMemoryCache();
          }
          const build = mode === "disk" ? buildProjectIndexIncremental : buildProjectIndex;
          const warm = await build(root, { ...settings, cache, report });
          const cold = await buildProjectIndex(root, { ...settings, cache: "off" });
          if (previous) expect(report.files?.cached, phase).toBeGreaterThanOrEqual(Object.keys(files).length);
          enableDependencyRecording(warm);
          enableDependencyRecording(cold);
          const result = await buildDetailedGraphWithReuse(warm, previous, {
            fullIndex: cold,
            shadow: true,
            logLevel: "silent",
          });
          if (previous) expect(result.shadow, phase).toMatchObject({ mode: "incremental", match: true });
          previous = result.state;
          expect(detailedGraphRecords(result.graph), phase).toEqual(
            detailedGraphRecords(await buildSymbolGraphDetailed(cold)),
          );
          // A configured root outside the index never licenses a fallback to the decoy lib.rs.
          const useFallback = !RUST_SOURCE_ENGINE && (phase === "missing" || phase === "removed");
          const status = useFallback ? "ok" : "not_found";
          for (const call of calls) {
            const expected = await goToDefinition(cold, call);
            expect(expected.status, phase).toBe(status);
            expect(await goToDefinition(warm, call), phase).toEqual(expected);
          }
          const edges = result.graph.edges.filter((edge) => edge.label === "calls");
          expect(
            edges.map((edge) => result.graph.nodes.get(edge.to)?.name),
            phase,
          ).toEqual(status === "ok" ? ["save", "save"] : []);
        }
      } finally {
        closeDiskCacheDatabase(root, { cacheDir });
        clearMemoryCache();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["memory", "disk", "reopened disk"] as const)(
    "follows moved, ambiguous, and retargeted module declarations in %s",
    async (mode) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-module-owner-"));
      const cacheDir = path.join(root, "cache");
      const settings = { cacheDir, threads: 1, logLevel: "silent" as const };
      const cache = mode === "memory" ? "memory" : "disk";
      const library = "src/lib.rs";
      const binary = "src/main.rs";
      const callers = ["src/x.rs", "src/other.rs"];
      const repo = "pub struct Repo;\nimpl Repo { pub fn save(&self) {} }\n";
      const caller = "pub fn run(r: &crate::Repo) { r.save(); }\n";
      const phases = [
        { label: "original", lib: "mod x;", main: "mod other;", targets: [library, binary] },
        { label: "moved", lib: "mod other;", main: "mod x;", targets: [binary, library] },
        { label: "ambiguous", lib: "mod other; mod x;", main: "mod x;", targets: [null, library] },
        { label: "restored", lib: "mod x;", main: "mod other;", targets: [library, binary] },
        {
          label: "explicit paths",
          lib: '#[path = "x.rs"] mod x;',
          main: '#[path = "other.rs"] mod other;',
          targets: [library, binary],
        },
        {
          label: "retargeted paths",
          lib: '#[path = "other.rs"] mod x;',
          main: '#[path = "x.rs"] mod other;',
          targets: [binary, library],
        },
        { label: "paths removed", lib: "mod x;", main: "mod other;", targets: [library, binary] },
      ];
      try {
        await writeFixture(root, {
          "Cargo.toml": '[package]\nname = "owner_swap"\nversion = "0.1.0"\nedition = "2021"\n',
          ...Object.fromEntries(callers.map((file) => [file, caller])),
        });
        const calls = await Promise.all(callers.map((file) => requestAt(root, { file, line: 1, token: "save" })));
        let previous: DetailedGraphState | undefined;
        for (const { label, lib, main, targets } of phases) {
          await writeFixture(root, {
            [library]: `${repo}${lib}\n`,
            [binary]: `${repo}${main}\nfn main() {}\n`,
          });
          if (mode === "reopened disk") {
            closeDiskCacheDatabase(root, { cacheDir });
            clearMemoryCache();
          }
          const build = mode === "disk" ? buildProjectIndexIncremental : buildProjectIndex;
          const warm = await build(root, { ...settings, cache });
          const cold = await buildProjectIndex(root, { ...settings, cache: "off" });
          enableDependencyRecording(warm);
          enableDependencyRecording(cold);
          const result = await buildDetailedGraphWithReuse(warm, previous, {
            fullIndex: cold,
            shadow: true,
            logLevel: "silent",
          });
          if (previous) expect(result.shadow, label).toMatchObject({ mode: "incremental", match: true });
          previous = result.state;
          expect(detailedGraphRecords(result.graph), label).toEqual(
            detailedGraphRecords(await buildSymbolGraphDetailed(cold)),
          );
          const expectedCalls = calls.flatMap((call, position) => {
            const target = targets[position];
            const file = callers[position];
            return target ? [`${file}:run -> ${target}:save @${file}:1:${call.column}`] : [];
          });
          expect(detailedEdges(root, result.graph, "calls"), label).toEqual(expectedCalls.sort());
          for (const [position, call] of calls.entries()) {
            const expected = await goToDefinition(cold, call);
            const target = targets[position];
            const destination =
              expected.status === "ok"
                ? [fileIdentityKey(expected.definition.file), expected.definition.localName]
                : expected.status;
            expect(destination, label).toEqual(
              target ? [fileIdentityKey(path.join(root, target)), "save"] : "not_found",
            );
            expect(await goToDefinition(warm, call), label).toEqual(expected);
          }
        }
      } finally {
        closeDiskCacheDatabase(root, { cacheDir });
        clearMemoryCache();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("Rust workspace-inherited dependency", () => {
  it("resolves workspace = true into the dependency [lib].path, excluding same-named decoys", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-"));
    try {
      const a = 'pub fn greet() -> &\'static str { "hi" }\n';
      const c = 'pub fn greet() -> &\'static str { "decoy" }\n'; // decoy: same name, not a dependency of crate_b
      const b = 'use crate_a::greet;\nfn main() { println!("{}", greet()); }\n';
      await writeFixture(root, {
        "Cargo.toml":
          '[workspace]\nmembers = ["crate_a", "crate_b", "crate_c"]\n\n[workspace.dependencies]\ncrate_a = { path = "crate_a" }\n',
        "crate_a/Cargo.toml": '[package]\nname = "crate_a"\nversion = "0.1.0"\n[lib]\npath = "src/core.rs"\n',
        "crate_a/src/core.rs": a,
        "crate_a/src/lib.rs": c,
        "crate_b/Cargo.toml":
          '[package]\nname = "crate_b"\nversion = "0.1.0"\n[dependencies]\ncrate_a = { workspace = true }\n',
        "crate_b/src/main.rs": b,
        "crate_c/Cargo.toml": '[package]\nname = "crate_c"\nversion = "0.1.0"\n',
        "crate_c/src/lib.rs": c,
      });
      const aFile = path.join(root, "crate_a/src/core.rs");
      const bFile = path.join(root, "crate_b/src/main.rs");
      const index = await buildProjectIndex(root, { cache: "off" });

      const goto = await goToDefinition(index, { file: bFile, line: 2, column: columnOf(b.split("\n")[1]!, "greet") });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") {
        expect(fileIdentityKey(goto.definition.file)).toBe(fileIdentityKey(aFile));
        expect(goto.definition.range.start.line).toBe(1);
      }

      const refs = await findReferences(index, { file: aFile, line: 1, column: columnOf(a, "greet") });
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") return;
      const refFiles = refs.references.map((reference) => fileIdentityKey(reference.file)).sort();
      expect(refFiles).toEqual([fileIdentityKey(aFile), fileIdentityKey(bFile), fileIdentityKey(bFile)].sort());
      expect(refFiles).not.toContain(fileIdentityKey(path.join(root, "crate_c/src/lib.rs")));
      expect(refFiles).not.toContain(fileIdentityKey(path.join(root, "crate_a/src/lib.rs")));
      expect(refs.referenceCoverage?.state).toBe("complete");

      const graph = await buildSymbolGraphDetailed(index);
      const mainId = [...graph.nodes.entries()].find(([, node]) => node.name === "main")?.[0];
      const greetId = [...graph.nodes.entries()].find(
        ([, node]) => node.name === "greet" && fileIdentityKey(node.file ?? "") === fileIdentityKey(aFile),
      )?.[0];
      expect(mainId).toBeDefined();
      expect(greetId).toBeDefined();
      expect(graph.edges.some((edge) => edge.from === mainId && edge.to === greetId)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never reads a workspace manifest outside the project root, keeping an outside-workspace decoy unresolved", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-confine-"));
    try {
      const project = path.join(root, "project");
      const decoyGreet = 'pub fn greet() -> &\'static str { "decoy" }\n';
      const b = 'use crate_a::greet;\nfn main() { println!("{}", greet()); }\n';
      await writeFixture(root, {
        // Outside the indexed project root: must never be consulted for `workspace = true`.
        // Its `path` points back inside the project so a leaked manifest read would wrongly
        // resolve the decoy crate rather than fall to null.
        "Cargo.toml": '[workspace]\n[workspace.dependencies]\ncrate_a = { path = "project/crate_a" }\n',
        "project/crate_a/Cargo.toml": '[package]\nname = "crate_a"\nversion = "0.1.0"\n',
        "project/crate_a/src/lib.rs": decoyGreet,
        "project/crate_b/Cargo.toml":
          '[package]\nname = "crate_b"\nversion = "0.1.0"\n[dependencies]\ncrate_a = { workspace = true }\n',
        "project/crate_b/src/main.rs": b,
      });
      const bFile = path.join(project, "crate_b/src/main.rs");
      const index = await buildProjectIndex(project, { cache: "off" });

      const goto = await goToDefinition(index, { file: bFile, line: 2, column: columnOf(b.split("\n")[1]!, "greet") });
      expect(goto.status).toBe("not_found");

      // The imported name resolves to nothing inside the project root, so there is no
      // definition whose references could include the decoy crate.
      const refs = await findReferences(index, {
        file: bFile,
        line: 1,
        column: columnOf(b.split("\n")[0]!, "greet"),
      });
      expect(refs.status).toBe("not_found");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a path dependency only into a directory whose Cargo.toml names that package", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-manifest-"));
    try {
      const greet = 'pub fn greet() -> &\'static str { "hi" }\n';
      const use = (crate: string): string => `use ${crate}::greet;\nfn main() { println!("{}", greet()); }\n`;
      await writeFixture(root, {
        // No Cargo.toml: Cargo rejects this dependency, so it must stay unresolved.
        "loose/src/lib.rs": greet,
        "no_manifest/Cargo.toml":
          '[package]\nname = "no_manifest"\nversion = "0.1.0"\n[dependencies]\nloose = { path = "../loose" }\n',
        "no_manifest/src/main.rs": use("loose"),
        // A manifest for a different package: also rejected by Cargo.
        "other_pkg/Cargo.toml": '[package]\nname = "something_else"\nversion = "0.1.0"\n',
        "other_pkg/src/lib.rs": greet,
        "wrong_name/Cargo.toml":
          '[package]\nname = "wrong_name"\nversion = "0.1.0"\n[dependencies]\nother_pkg = { path = "../other_pkg" }\n',
        "wrong_name/src/main.rs": use("other_pkg"),
        // A `package = "..."` rename binds the local key to the real package name.
        "renamed/Cargo.toml":
          '[package]\nname = "renamed"\nversion = "0.1.0"\n[dependencies]\nalias = { path = "../other_pkg", package = "something_else" }\n',
        "renamed/src/main.rs": use("alias"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const gotoIn = async (crate: string, dir: string) =>
        await goToDefinition(index, {
          file: path.join(root, dir, "src/main.rs"),
          line: 2,
          column: columnOf(use(crate).split("\n")[1]!, "greet"),
        });

      expect((await gotoIn("loose", "no_manifest")).status).toBe("not_found");
      expect((await gotoIn("other_pkg", "wrong_name")).status).toBe("not_found");
      const renamed = await gotoIn("alias", "renamed");
      expect(renamed.status).toBe("ok");
      if (renamed.status === "ok") {
        expect(fileIdentityKey(renamed.definition.file)).toBe(fileIdentityKey(path.join(root, "other_pkg/src/lib.rs")));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
