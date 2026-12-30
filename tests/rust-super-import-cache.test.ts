import { mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildProjectIndex, buildProjectIndexIncremental, type BuildReport, type ProjectIndex } from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { placeOf, withBatch3Fixture, type Sources } from "./helpers/csharp-java-batch3-fixture.js";
import { RUST_SOURCE_ENGINE } from "./helpers/engine.js";
import { runGit } from "./helpers/git.js";
import {
  RUST_PARENT_PATHS,
  RUST_PARENT_SOURCE,
  rustSuperAnswers,
  rustSuperSources,
} from "./helpers/rust-super-import-fixture.js";
import { bindings, coldSnapshot, edges, probeAnswers, snapshotOf } from "./helpers/warm-builds.js";

const [legacy, modern] = RUST_PARENT_PATHS;
const moved = "src/archived.rs";
const modes = ["memory", "disk", "reopened disk"] as const;
const moveCases = [
  { planner: "file-list", build: buildProjectIndex },
  { planner: "incremental", build: buildProjectIndexIncremental },
].flatMap((planner) => modes.map((mode) => ({ ...planner, mode })));

async function withWarmPair(
  mode: (typeof modes)[number],
  sources: Sources,
  check: (root: string, pair: (label: string) => Promise<readonly [ProjectIndex, ProjectIndex]>) => Promise<void>,
  build = buildProjectIndexIncremental,
): Promise<void> {
  await withBatch3Fixture("cg-rust-super-change-", sources, async ({ root }) => {
    if (mode === "reopened disk") {
      runGit(root, ["init", "-q"]);
      runGit(root, ["config", "core.autocrlf", "false"]);
      runGit(root, ["add", "-A"]);
      runGit(root, ["commit", "-qm", "base"]);
    }
    const coldOptions = { threads: 1, logLevel: "silent", cache: "off" } as const;
    const options = { ...coldOptions, cache: mode === "memory" ? "memory" : "disk" } as const;
    try {
      await check(root, async (label) => {
        if (mode === "reopened disk") {
          closeDiskCacheDatabase(root, options);
          clearMemoryCache();
        }
        const report: BuildReport = { timings: {} };
        const warm = await build(root, { ...options, report });
        const cold = await buildProjectIndex(root, coldOptions);
        expect(bindings(warm, root), label).toEqual(bindings(cold, root));
        expect(edges(warm, root), label).toEqual(edges(cold, root));
        return [warm, cold];
      });
    } finally {
      closeDiskCacheDatabase(root, options);
    }
  });
}

describe.each(["named", "glob"] as const)("Rust %s super imports", (form) => {
  it.each(modes)("matches cold answers on a %s cache through parent path changes", async (mode) => {
    await withWarmPair(mode, rustSuperSources(form), async (root, pair) => {
      const check = async (label: string, parents: readonly string[]) => {
        const [warm, cold] = await pair(label);
        const expected = await rustSuperAnswers(root, cold, form, parents);
        expect(await rustSuperAnswers(root, warm, form, parents), label).toEqual(expected);
      };
      const file = (name: string) => path.join(root, name);
      await check("missing parent", []);
      await writeFile(file(legacy), RUST_PARENT_SOURCE);
      await check("legacy parent added", [legacy]);
      await rm(file(legacy));
      await check("parent deleted", []);
      await writeFile(file(legacy), RUST_PARENT_SOURCE);
      await check("legacy parent restored", [legacy]);
      await rename(file(legacy), file(moved));
      await check("parent renamed away", []);
      await rename(file(moved), file(legacy));
      await check("parent renamed back", [legacy]);
      await rename(file(legacy), file(modern));
      await check("parent moved to the modern layout", [modern]);
      await writeFile(file(legacy), RUST_PARENT_SOURCE);
      await check("both conventional parent files exist", [legacy, modern]);
      await rm(file(modern));
      await check("the conflicting file was deleted", [legacy]);
      await rm(file(legacy));
      await check("both conventional paths absent again", []);
      await writeFile(file(modern), RUST_PARENT_SOURCE);
      await check("modern parent added from a cache miss", [modern]);
    });
  });

  it.each(moveCases)("matches cold on $mode through a $planner mod declaration move", async ({ mode, build }) => {
    const spare = "src/spare.rs";
    const spareSource = "mod nested;\n";
    const sources: Sources = {
      ...rustSuperSources(form, modern),
      [spare]: spareSource,
      "src/spare/nested.rs": "pub fn idle() {}\n",
    };
    const rootFile = "src/lib.rs";
    const child = "src/model/checks.rs";
    const [parent, crate, sibling] = [
      { file: modern, line: 2, token: "ping" },
      { file: rootFile, line: 3, token: "ping" },
      { file: "src/sibling.rs", line: 1, token: "ping" },
    ];
    await withWarmPair(
      mode,
      sources,
      async (root, pair) => {
        const check = async (
          label: string,
          movedToRoot: boolean,
          { cached, syntaxError }: { cached?: number; syntaxError?: boolean } = {},
        ) => {
          const [warm, cold] = await pair(label);
          if (cached !== undefined) expect(warm.buildReport?.files?.cached, label).toBe(cached);
          const probe = {
            uses: [{ file: child, line: 2, token: "ping" }],
            declarations: [parent, crate, sibling],
            rename: true,
          };
          const read = async (index: ProjectIndex) => probeAnswers(root, await snapshotOf(root, index), probe);
          const answers = await read(cold);
          expect(await read(warm), label).toEqual(answers);
          const target = movedToRoot ? crate : parent;
          const call = `${child}:2:23`;
          const own = (file: string, line: number) => `${file}:${line}:8`;
          expect(answers.gotos, label).toEqual([own(target.file, target.line)]);
          expect(answers.calls, label).toEqual([`${child}:run -> ${target.file}:ping @${call}`]);
          if (syntaxError) return; // The syntax error can conservatively limit coverage; compare that with cold above.
          for (const [i, { file, line }] of probe.declarations.entries()) {
            const sites = [own(file, line)];
            if (file === target.file) {
              sites.push(call);
              if (form === "named") sites.push(`${child}:1:12`);
            }
            expect(answers.references[i], label).toEqual({ coverage: "complete", sites: sites.sort() });
            const safe = RUST_SOURCE_ENGINE || file !== target.file || form === "named";
            expect(answers.renames[i], label).toMatchObject({ safe, sites });
          }
        };
        await check("declaration in model", false);
        const [unchanged] = await pair("unchanged warm build");
        // A no-change disk build can also retain Cargo.toml. After an edit,
        // count the unchanged Rust sources alone: the manifest is refreshed.
        const unchangedCached = RUST_SOURCE_ENGINE
          ? Object.keys(sources).filter((file) => file.endsWith(".rs")).length
          : (unchanged.buildReport?.files?.cached ?? 0);
        await writeFile(path.join(root, spare), `${spareSource}// unrelated edit\n`);
        await check("unchanged mod declarations", false, { cached: unchangedCached - 1 });
        await writeFile(path.join(root, modern), RUST_PARENT_SOURCE.replace("pub mod checks;", ""));
        const movedRoot = `${sources[rootFile]}#[path = "model/checks.rs"]\npub mod checks;\n`;
        await writeFile(path.join(root, rootFile), `${movedRoot}fn broken( {\n`);
        await check("declaration moved into crate root with a syntax error", true, { syntaxError: true });
        await writeFile(path.join(root, rootFile), movedRoot);
        await check("crate root syntax error fixed", true);
        await writeFile(path.join(root, rootFile), sources[rootFile]!);
        await writeFile(path.join(root, modern), RUST_PARENT_SOURCE);
        await check("declaration moved back to model", false);
      },
      build,
    );
  });
});

it.each(modes)("matches %s and cold answers for inline and repeated super paths", async (mode) => {
  const middle = "src/model/branch/mod.rs";
  const child = "src/model/branch/checks.rs";
  const rootFile = "src/lib.rs";
  const sibling = "src/sibling.rs";
  const repo = "pub struct Repo;\nimpl Repo { pub fn save(&self) -> i32 { 1 } }\n";
  const parentSource = `pub mod branch;\npub fn ping() -> i32 { 1 }\n${repo}`;
  const sources = {
    "Cargo.toml": '[package]\nname = "rust_super_probe"\nversion = "0.1.0"\nedition = "2021"\n',
    [rootFile]: `pub mod model;\npub mod sibling;\npub fn ping() -> i32 { 2 }\n${repo}`,
    [sibling]: `pub fn ping() -> i32 { 3 }\n${repo}`,
    [middle]: `pub mod checks;\npub fn ping() -> i32 { 4 }\n${repo}`,
    [child]: [
      "use super::super::ping as outer;",
      "pub fn run() -> i32 { outer() }",
      "pub fn load() -> i32 { 5 }",
      "pub mod inner {",
      "    use super::load as local;",
      "    pub fn read() -> i32 { local() }",
      "    use super::super::Repo as InlineRepo;",
      "    pub fn inline_import(r: &InlineRepo) -> i32 { r.save() }",
      "    pub fn inline_written(r: &super::super::Repo) -> i32 { r.save() }",
      "}",
      "use super::super::Repo as ImportedRepo;",
      "pub fn outside_import(r: &ImportedRepo) -> i32 { r.save() }",
      "pub fn outside_written(r: &super::super::Repo) -> i32 { r.save() }",
      "",
    ].join("\n"),
  };
  const receiverCases = [
    { caller: "inline_import", line: 8 },
    { caller: "inline_written", line: 9 },
    { caller: "outside_import", line: 12 },
    { caller: "outside_written", line: 13 },
  ];
  const receiverUses = receiverCases.map(({ line }) => ({ file: child, line, token: "save" }));
  const receiverSites = receiverUses.map((site) => `${child}:${site.line}:${placeOf(sources, site).column}`);
  await withWarmPair(mode, sources, async (root, pair) => {
    const check = async (label: string, parent?: string) => {
      const [warm, cold] = await pair(label);
      const probe = {
        uses: [{ file: child, line: 2, token: "outer" }, { file: child, line: 6, token: "local" }, ...receiverUses],
        declarations: [
          { file: child, line: 3, token: "load" },
          { file: rootFile, line: 3, token: "ping" },
          { file: sibling, line: 1, token: "ping" },
          { file: middle, line: 2, token: "ping" },
          ...(parent ? [{ file: parent, line: 2, token: "ping" }] : []),
        ],
        rename: true,
        detail: true,
      };
      const read = async (index: ProjectIndex) => probeAnswers(root, await snapshotOf(root, index), probe);
      const expected = await read(cold);
      expect(await read(warm), label).toEqual(expected);
      const saveTarget = (file: string): string =>
        `${file}:4:${placeOf({ [file]: parentSource }, { file, line: 4, token: "save" }).column}`;
      expect(expected.gotos, label).toEqual([
        parent ? `${parent}:2:8` : "not_found",
        `${child}:3:8`,
        saveTarget(middle),
        saveTarget(middle),
        parent ? saveTarget(parent) : "not_found",
        parent ? saveTarget(parent) : "not_found",
      ]);
      const calls = [`${child}:read -> ${child}:load @${child}:6:28`];
      if (parent) calls.push(`${child}:run -> ${parent}:ping @${child}:2:23`);
      for (const [position, { caller }] of receiverCases.entries()) {
        const target = position < 2 ? middle : parent;
        if (target) calls.push(`${child}:${caller} -> ${target}:save @${receiverSites[position]}`);
      }
      expect(expected.calls, label).toEqual(calls.sort());
      expect(expected.references[0], label).toEqual({
        coverage: "complete",
        sites: [`${child}:3:8`, `${child}:5:16`, `${child}:5:24`, `${child}:6:28`],
      });
      expect(expected.renames[0], label).toMatchObject({
        safe: true,
        sites: [`${child}:3:8`, `${child}:5:16`],
      });
      for (const [position, own] of [`${rootFile}:3:8`, `${sibling}:1:8`, `${middle}:2:8`].entries()) {
        expect(expected.references[position + 1], label).toEqual({
          coverage: parent ? "complete" : "partial",
          sites: [own],
          ...(!parent && RUST_SOURCE_ENGINE && { unaccountedOccurrence: `${child}:1:19` }),
        });
        expect(expected.renames[position + 1], label).toMatchObject({ safe: !!parent, sites: [own] });
      }
      if (parent) {
        expect(expected.references[4], label).toEqual({
          coverage: "complete",
          sites: [`${parent}:2:8`, `${child}:1:19`, `${child}:1:27`, `${child}:2:23`].sort(),
        });
        expect(expected.renames[4], label).toMatchObject({
          safe: true,
          sites: [`${parent}:2:8`, `${child}:1:19`].sort(),
        });
      }
    };
    await check("missing grandparent");
    await writeFile(path.join(root, legacy), parentSource);
    await check("legacy grandparent added", legacy);
    await rename(path.join(root, legacy), path.join(root, modern));
    await check("grandparent moved to flat layout", modern);
    await writeFile(path.join(root, legacy), parentSource);
    await check("conflicting grandparent layouts");
    await rm(path.join(root, legacy));
    await check("flat grandparent restored", modern);
    await rm(path.join(root, modern));
    await check("grandparent removed");
  });
});

it.each(modes)("checks a variant glob in another file on %s", async (mode) => {
  const model = "src/model.rs";
  const consumer = "src/consumer.rs";
  const glob = "use crate::model::Step::*;";
  const body = (variant: string) =>
    [
      "use crate::model::Step;",
      "pub fn next(s: Step) -> bool { matches_continue(s) }",
      `fn matches_continue(s: Step) -> bool { if let ${variant} = s { true } else { false } }`,
      "",
    ].join("\n");
  const sources = {
    "Cargo.toml": '[package]\nname = "variant_probe"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs": "pub mod model;\npub mod consumer;\n",
    [model]: "pub enum Step { Continue, Stop }\n",
    [consumer]: `\n${body("Step::Continue")}`,
  };
  await withWarmPair(mode, sources, async (root, pair) => {
    const check = async (label: string, hasGlob: boolean) => {
      const [warm, cold] = await pair(label);
      const probe = {
        uses: [{ file: consumer, line: 4, token: "Continue" }],
        declarations: [
          { file: model, line: 1, token: "Continue" },
          { file: model, line: 1, token: "Stop" },
        ],
        rename: true,
        newName: "Proceed",
      };
      const read = async (index: ProjectIndex) => probeAnswers(root, await snapshotOf(root, index), probe);
      const answers = await read(cold);
      expect(await read(warm), label).toEqual(answers);
      const resolved = !hasGlob || RUST_SOURCE_ENGINE;
      expect(answers.gotos, label).toEqual([resolved ? `${model}:1:17` : "not_found"]);
      const sites = [`${model}:1:17`];
      if (resolved) {
        const text = hasGlob ? body("Continue") : body("Step::Continue");
        sites.unshift(`${consumer}:4:${text.split("\n")[2]!.indexOf("Continue") + 1}`);
      }
      expect(answers.references[0], label).toEqual({ coverage: resolved ? "complete" : "partial", sites });
      expect(answers.references[1], label).toMatchObject({ sites: [`${model}:1:27`] });
      expect(answers.renames[0], label).toMatchObject({ safe: resolved, sites });
      expect(answers.calls, label).toEqual([`${consumer}:next -> ${consumer}:matches_continue @${consumer}:3:32`]);
    };
    await check("explicit import", false);
    await writeFile(path.join(root, consumer), `${glob}\n${body("Continue")}`);
    await check("unplaced glob", true);
    await writeFile(path.join(root, consumer), sources[consumer]);
    await check("explicit import restored", false);
  });
});

it.each(modes)("matches %s and cold answers through a nested Rust re-export", async (mode) => {
  const facade = "src/facade.rs";
  const consumer = "src/consumer.rs";
  const rootFile = "src/lib.rs";
  const saved = "src/saved.rs";
  const publicUse = "pub use crate::{model::{ping}};\n";
  const sources = {
    "Cargo.toml": '[package]\nname = "rust_nested_reexport"\nversion = "0.1.0"\nedition = "2021"\n',
    [rootFile]: "pub mod model;\npub mod facade;\npub mod consumer;\npub fn ping() -> i32 { 0 }\n",
    [modern]: "pub fn ping() -> i32 { 1 }\n",
    [facade]: publicUse,
    [consumer]: "use crate::{facade::{ping}};\npub fn run() -> i32 { ping() }\n",
  };
  await withWarmPair(mode, sources, async (root, pair) => {
    const file = (name: string) => path.join(root, name);
    const check = async (label: string, supplierExists: boolean, publicExport: boolean) => {
      const [warm, cold] = await pair(label);
      const probe = {
        uses: [{ file: consumer, line: 2, token: "ping" }],
        declarations: [
          { file: rootFile, line: 4, token: "ping" },
          ...(supplierExists ? [{ file: modern, line: 1, token: "ping" }] : []),
        ],
        rename: true,
      };
      const read = async (index: ProjectIndex) => probeAnswers(root, await snapshotOf(root, index), probe);
      const expected = await read(cold);
      expect(await read(warm), label).toEqual(expected);
      const reached = supplierExists && publicExport;
      expect(expected.gotos, label).toEqual([reached ? `${modern}:1:8` : "not_found"]);
      expect(expected.references[0], label).toMatchObject({ sites: [`${rootFile}:4:8`] });
      if (reached) {
        const sites = [`${consumer}:1:22`, `${consumer}:2:23`, `${facade}:1:25`, `${modern}:1:8`].sort();
        expect(expected.references[1], label).toEqual({ coverage: "complete", sites });
        expect(expected.renames[1], label).toMatchObject({ safe: true, sites });
        expect(expected.calls, label).toEqual([`${consumer}:run -> ${modern}:ping @${consumer}:2:23`]);
      } else {
        expect(expected.calls, label).toEqual([]);
      }
    };
    await check("public export", true, true);
    await writeFile(file(facade), "use crate::{model::{ping}};\n");
    await check("private use", true, false);
    await writeFile(file(facade), publicUse);
    await check("public export restored", true, true);
    await rename(file(modern), file(saved));
    await check("provider moved away", false, true);
    await rename(file(saved), file(modern));
    await check("provider moved back", true, true);
    await rm(file(modern));
    await check("provider deleted", false, true);
    await writeFile(file(modern), sources[modern]);
    await check("provider restored", true, true);
  });
});

it.each(modes)("matches %s and cold through conventional module directory changes", async (mode) => {
  const rootFile = "src/main.rs";
  const lib = "src/lib.rs";
  const child = "src/orphan.rs";
  const consumer = "src/consumer.rs";
  const supplier = "pub fn ping() -> i32 { 1 }\n";
  const sources = {
    "Cargo.toml": '[package]\nname = "layout_probe"\nversion = "0.1.0"\nedition = "2021"\n',
    [rootFile]:
      "pub mod model;\npub mod consumer;\npub fn ping() -> i32 { 0 }\npub struct Repo;\nimpl Repo { pub fn depth(&self) -> i32 { 1 } }\nfn main() {}\n",
    [lib]: "pub struct Repo;\nimpl Repo { pub fn depth(&self) -> i32 { 2 } }\n",
    [child]: "pub fn linked(r: &crate::Repo) -> i32 { r.depth() }\n",
    [consumer]: "use crate::model::ping;\npub fn run() -> i32 { ping() }\n",
    [modern]: supplier + '#[path = "orphan.rs"]\nmod linked;\n',
  };
  const depth = { file: child, line: 1, token: "depth" };
  await withWarmPair(mode, sources, async (root, pair) => {
    const at = (file: string) => path.join(root, file);
    const directory = at("src/model");
    const check = async (label: string, providers: readonly string[], target?: string) => {
      const [warm, cold] = await pair(label);
      const probe = {
        uses: [{ file: consumer, line: 2, token: "ping" }, depth],
        declarations: [
          { file: rootFile, line: 3, token: "ping" },
          ...providers.map((file) => ({ file, line: 1, token: "ping" })),
        ],
        rename: true,
      };
      const read = async (index: ProjectIndex) => probeAnswers(root, await snapshotOf(root, index), probe);
      const answers = await read(cold);
      expect(await read(warm), label).toEqual(answers);
      // Only the flat module declares the path to orphan.rs. If it is absent
      // the Rust reader does not attach the orphan to either crate.
      let owner: string | undefined = target && target !== legacy ? rootFile : lib;
      if (RUST_SOURCE_ENGINE) owner = providers.includes(modern) ? rootFile : undefined;
      const ownerLine = owner === rootFile ? 5 : 2;
      expect(answers.gotos, label).toEqual([
        target ? `${target}:1:8` : "not_found",
        owner ? `${owner}:${ownerLine}:20` : "not_found",
      ]);
      const calls: string[] = [];
      if (owner) calls.push(`${child}:linked -> ${owner}:depth @${child}:1:${placeOf(sources, depth).column}`);
      if (target) calls.push(`${consumer}:run -> ${target}:ping @${consumer}:2:23`);
      expect(answers.calls, label).toEqual(calls.sort());
      expect(answers.references[0], label).toMatchObject({ sites: [`${rootFile}:3:8`] });
      for (const [i, provider] of providers.entries()) {
        const sites = [`${provider}:1:8`];
        if (provider === target) sites.push(`${consumer}:1:19`, `${consumer}:2:23`);
        expect(answers.references[i + 1], label).toMatchObject({ sites: sites.sort() });
        expect(answers.renames[i + 1], label).toMatchObject({
          safe: provider === target,
          sites,
        });
      }
    };
    await check("no module directory", [modern], modern);
    await mkdir(directory);
    await writeFile(at(legacy), supplier);
    await check("module directory created with mod.rs", [modern, legacy]);
    await rm(at(legacy));
    await check("mod.rs removed from existing directory", [modern], modern);
    await writeFile(at(legacy), supplier);
    await check("mod.rs added to existing directory", [modern, legacy]);
    await rm(at(modern));
    await check("flat file removed", [legacy], legacy);
    await writeFile(at(modern), sources[modern]);
    await check("flat file restored", [modern, legacy]);
    await rm(directory, { recursive: true });
    await writeFile(directory, "not a directory\n");
    await check("module path is a file", [modern], modern);
    await rm(directory);
    const linked = at("linked");
    await mkdir(linked);
    await symlink(linked, directory, process.platform === "win32" ? "junction" : "dir");
    await check("module path is a link to an empty directory", [modern], modern);
    await writeFile(path.join(linked, "mod.rs"), supplier);
    await check("mod.rs added behind a directory link", [modern]);
    await rm(path.join(linked, "mod.rs"));
    await check("mod.rs removed behind a directory link", [modern], modern);
    if (process.platform === "win32") {
      const recased = "src/Model.rs";
      await rename(at(modern), at(moved));
      await rename(at(moved), at(recased));
      const spelling = mode === "reopened disk" ? modern : recased;
      // The indexed path, unlike a filesystem lookup on Windows, is case sensitive.
      const exact = !RUST_SOURCE_ENGINE || spelling === modern;
      await check("case-only flat rename", [spelling], exact ? spelling : undefined);
      await rename(at(recased), at(moved));
      await rename(at(moved), at(modern));
      await check("case-only flat rename restored", [modern], modern);
    }
  });
});

it("keeps the rename of a module that names a file unsafe", async () => {
  const sources = {
    "Cargo.toml": '[package]\nname = "module_file"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs": "mod model;\npub use model::ping;\n",
    "src/model.rs": "pub fn ping() {}\n",
  };
  await withBatch3Fixture("cg-rust-module-file-", sources, async ({ root }) => {
    const declarations = [{ file: "src/lib.rs", line: 1, token: "model" }];
    const answers = await probeAnswers(root, await coldSnapshot(root), { uses: [], declarations, rename: true });
    expect(answers.references[0]).toMatchObject({
      coverage: RUST_SOURCE_ENGINE ? "partial" : "complete",
      sites: ["src/lib.rs:1:5", "src/lib.rs:2:9"],
    });
    expect(answers.renames[0]).toMatchObject({ safe: false });
  });
});

it.each(modes)("offers a rename through an inline forward only where it is proven in %s", async (mode) => {
  const model = "src/model.rs";
  const consumer = "src/consumer.rs";
  const sources = {
    "Cargo.toml": '[package]\nname = "inline_export"\nversion = "0.1.0"\nedition = "2021"\n',
    "src/lib.rs": "pub mod model;\npub mod consumer;\n",
    [model]: "pub fn ping() {}\npub mod inline { pub use super::ping; }\n",
    [consumer]: "pub fn run() { crate::model::inline::ping(); }\n",
  };
  await withWarmPair(mode, sources, async (root, pair) => {
    const check = async (label: string, publicForward: boolean) => {
      const [warm, cold] = await pair(label);
      const probe = {
        uses: [{ file: consumer, line: 1, token: "ping" }],
        declarations: [{ file: model, line: 1, token: "ping" }],
        rename: true,
        detail: true,
      };
      const read = async (index: ProjectIndex) => probeAnswers(root, await snapshotOf(root, index), probe);
      const expected = await read(cold);
      expect(await read(warm), label).toEqual(expected);
      const reaches = publicForward || !RUST_SOURCE_ENGINE;
      expect(expected.gotos, label).toEqual([reaches ? `${model}:1:8` : "not_found"]);
      const importColumn = publicForward ? 33 : 29;
      const sites = [`${model}:1:8`, `${model}:2:${importColumn}`];
      if (publicForward) {
        if (RUST_SOURCE_ENGINE) sites.unshift(`${consumer}:1:38`);
        // The program compiles with a new name in all three places. The TypeScript engine does not find the call.
        const coverage = RUST_SOURCE_ENGINE ? "complete" : "partial";
        expect(expected.references, label).toEqual([{ coverage, sites }]);
        expect(expected.renames[0], label).toMatchObject({ safe: RUST_SOURCE_ENGINE, sites });
      } else {
        // The qualified call cannot reach the private import, but its unresolved occurrence blocks safety.
        const doubt = `${consumer}:1:38`;
        expect(expected.references, label).toEqual([{ coverage: "partial", sites, unaccountedOccurrence: doubt }]);
        expect(expected.renames[0], label).toEqual({
          safe: false,
          sites,
          warnings: [`unaccounted_occurrence:${doubt}`],
        });
      }
    };
    await check("public inline forward", true);
    await writeFile(path.join(root, model), sources[model].replace("pub use", "use"));
    await check("private inline use", false);
    await writeFile(path.join(root, model), sources[model]);
    await check("public inline forward restored", true);
  });
});

it.each(modes)("matches %s and cold for a workspace binary's nested and inline super imports", async (mode) => {
  const prefix = "member/src";
  const main = `${prefix}/main.rs`;
  const lib = `${prefix}/lib.rs`;
  const child = `${prefix}/branch/checks.rs`;
  const mainSource = "pub fn ping() -> i32 { 1 }\nfn main() {}\n";
  const libSource = "pub fn ping() -> i32 { 2 }\n";
  const declaration = "pub mod branch;\n";
  const sources = {
    "Cargo.toml": '[workspace]\nmembers = ["member"]\nresolver = "2"\n',
    "member/Cargo.toml": '[package]\nname = "workspace_binary"\nversion = "0.1.0"\nedition = "2021"\n',
    [main]: mainSource + declaration,
    [lib]: libSource,
    [`${prefix}/branch.rs`]: "pub mod checks;\n",
    [child]: [
      "use super::super::ping;",
      "pub fn run() -> i32 { ping() }",
      "pub fn local_ping() -> i32 { 3 }",
      "mod tests {",
      "    use super::*;",
      "    fn test() -> i32 { local_ping() }",
      "}",
      "",
    ].join("\n"),
  };
  const uses = [
    { file: child, line: 2, token: "ping" },
    { file: child, line: 6, token: "local_ping" },
  ];
  const declarations = [
    { file: main, line: 1, token: "ping" },
    { file: lib, line: 1, token: "ping" },
    { file: child, line: 3, token: "local_ping" },
  ];
  const places = uses.map((site) => `${child}:${site.line}:${placeOf(sources, site).column}`);
  await withWarmPair(mode, sources, async (root, pair) => {
    const check = async (label: string, target: string | undefined) => {
      const [warm, cold] = await pair(label);
      const read = async (index: ProjectIndex) =>
        probeAnswers(root, await snapshotOf(root, index), { uses, declarations, rename: true });
      const answers = await read(cold);
      expect(await read(warm), label).toEqual(answers);
      expect(answers.gotos, label).toEqual([target ? `${target}:1:8` : "not_found", `${child}:3:8`]);
      expect(answers.calls, label).toEqual([
        ...(target ? [`${child}:run -> ${target}:ping @${places[0]}`] : []),
        `${child}:test -> ${child}:local_ping @${places[1]}`,
      ]);
      for (const [i, { file, line }] of declarations.entries()) {
        const sites = [`${file}:${line}:8`];
        if (file === target) sites.push(`${child}:1:19`, places[0]!);
        if (file === child) sites.push(places[1]!);
        expect(answers.references[i], label).toMatchObject({ sites: sites.sort() });
        expect(answers.renames[i], label).toMatchObject({ safe: !!target || file === child });
      }
    };
    await check("nested module under binary", main);
    await writeFile(path.join(root, main), mainSource);
    await writeFile(path.join(root, lib), libSource + declaration);
    await check("nested module moved to library", lib);
    await writeFile(path.join(root, lib), libSource);
    await writeFile(path.join(root, main), sources[main]!);
    await check("nested module moved back to binary", main);
    await writeFile(path.join(root, main), mainSource);
    await check("ordinary mod removed above existing source", RUST_SOURCE_ENGINE ? undefined : lib);
    await writeFile(path.join(root, main), sources[main]!);
    await check("ordinary mod restored above existing source", main);
  });
});

it.each(modes)("matches %s and cold when a cfg test module is moved, retargeted and removed", async (mode) => {
  const rootFile = "src/lib.rs";
  const children = ["src/hidden/checks_a.rs", "src/hidden/checks_b.rs"] as const;
  const body = "use super::ping;\npub fn run() -> i32 { ping() }\n";
  const attribute = (name: string) => `#[path = "hidden/checks_${name}.rs"]\nmod tests;\n`;
  const cfgTest = "#[cfg(test)]\n";
  const model = "pub fn ping() -> i32 { 1 }\n";
  const crate = "pub mod model;\npub fn ping() -> i32 { 0 }\n";
  const sources = {
    "Cargo.toml": '[package]\nname = "test_mod_probe"\nversion = "0.1.0"\nedition = "2021"\n',
    [rootFile]: crate + attribute("a"),
    [modern]: model,
    [children[0]]: body,
    [children[1]]: body,
  };
  await withWarmPair(mode, sources, async (root, pair) => {
    const check = async (label: string, owner: string | undefined, child: string) => {
      const [warm, cold] = await pair(label);
      const declarations = [
        { file: rootFile, line: 2, token: "ping" },
        { file: modern, line: 1, token: "ping" },
      ];
      const probe = { uses: children.map((file) => ({ file, line: 2, token: "ping" })), declarations, rename: true };
      const read = async (index: ProjectIndex) => probeAnswers(root, await snapshotOf(root, index), probe);
      const answers = await read(cold);
      expect(await read(warm), label).toEqual(answers);
      const line = owner === rootFile ? 2 : 1;
      expect(answers.gotos, label).toEqual(
        children.map((file) => (owner && file === child ? `${owner}:${line}:8` : "not_found")),
      );
      expect(answers.calls, label).toEqual(owner ? [`${child}:run -> ${owner}:ping @${child}:2:23`] : []);
      for (const [i, declaration] of declarations.entries()) {
        const sites = [`${declaration.file}:${declaration.line}:8`];
        if (declaration.file === owner) sites.push(`${child}:1:12`, `${child}:2:23`);
        expect(answers.references[i], label).toMatchObject({ sites: sites.sort() });
        expect(answers.renames[i], label).toMatchObject({ safe: false, sites });
      }
    };
    await check("cfg declaration at crate root", rootFile, children[0]);
    await writeFile(path.join(root, rootFile), crate);
    await writeFile(path.join(root, modern), model + attribute("a"));
    await check("cfg declaration moved to model", modern, children[0]);
    await writeFile(path.join(root, modern), model + attribute("b"));
    await check("cfg path retargeted", modern, children[1]);
    await writeFile(path.join(root, modern), model);
    await check("cfg declaration removed", undefined, children[1]);
    await writeFile(path.join(root, modern), model + attribute("b"));
    await check("cfg declaration restored", modern, children[1]);
    await writeFile(path.join(root, modern), model + cfgTest + attribute("b"));
    // The Rust reader includes test modules, as rust-analyzer does for this target.
    await check("cfg test path under model", RUST_SOURCE_ENGINE ? modern : undefined, children[1]);
    await writeFile(path.join(root, modern), model);
    await writeFile(path.join(root, rootFile), crate + cfgTest + attribute("b"));
    await check("cfg test path under crate root", RUST_SOURCE_ENGINE ? rootFile : undefined, children[1]);
    await writeFile(path.join(root, rootFile), crate + attribute("b"));
    await check("cfg removed at the same path", rootFile, children[1]);
  });
});
