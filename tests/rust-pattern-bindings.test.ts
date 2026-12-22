import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import { defNodeId } from "../src/graphs/symbol-graph.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  goToDefinition,
  symbolId,
  type ProjectIndex,
} from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { buildTrackedSymbolPositions, findTrackedDeclarationNameInAncestors } from "../src/indexer/declarations.js";
import { ensureParsedContextForIndex } from "../src/indexer/parsed-cache.js";
import { RUST_SUPPORT } from "../src/languages.js";
import { parseSyntaxTree } from "../src/util/syntax-tree.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { probeAnswers, requestAt, snapshotOf, type Site } from "./helpers/warm-builds.js";

const file = "lib.rs";
const coldOptions = { cache: "off", threads: 1, useNativeWorkers: false, logLevel: "silent" } as const;
const at = (line: number, token: string, occurrence?: number): Site => ({
  file,
  line,
  token,
  ...(occurrence === undefined ? {} : { occurrence }),
});

it("identifies a Rust pattern binder and a constant use on a fresh tree", () => {
  const source =
    "const MAX: u32 = 3;\nfn run(input: Option<u32>) { if let Some(x) = input {} if let Some(MAX) = input {} }";
  const { tree } = parseSyntaxTree(source, RUST_SUPPORT);
  if (!tree) throw new Error("Missing Rust syntax tree");
  const bindingStart = source.indexOf("x)");
  const constantStart = source.indexOf("MAX)");
  const binding = tree.rootNode.descendantForIndex(bindingStart, bindingStart + 1);
  const constant = tree.rootNode.descendantForIndex(constantStart, constantStart + 3);
  expect(RUST_SUPPORT.isDeclarationName(binding)).toBe(true);
  expect(RUST_SUPPORT.isDeclarationName(constant)).toBe(false);
});

it.each(["memory", "disk"] as const)(
  "keeps unwalked Rust declaration and pattern answers stable in %s",
  async (cache) => {
    const root = await mkTmpDir("cg-rust-unwalked-patterns-");
    const cacheDir = await mkTmpDir("cg-rust-unwalked-cache-");
    const options = { ...coldOptions, cache, cacheDir };
    const sourceFile = path.join(root, file);
    const source = [
      "mod names { pub const DECOY: u32 = 0; }",
      "fn outer(value: u32, input: Option<u32>) -> u32 {",
      "    if let Some(bind) = input { let _ = bind; }",
      "    let result = {",
      "        use crate::names::*;",
      "        match input { Some(value) => value, None => value }",
      "    };",
      "    value + result",
      "}",
      "",
    ].join("\n");
    const probe = async (index: ProjectIndex) => {
      const module = index.byFile.values().next().value;
      if (!module) throw new Error("Missing indexed Rust fixture file");
      const parsed = await ensureParsedContextForIndex(index, sourceFile);
      const { tree } = parsed;
      const start = source.indexOf("bind)");
      const token = tree.rootNode.descendantForIndex(start, start + 4);
      const declaration = findTrackedDeclarationNameInAncestors(
        token,
        RUST_SUPPORT,
        buildTrackedSymbolPositions(module.locals),
      );
      expect(declaration?.startIndex).toBe(start);
      const ambiguousRead = await requestAt(root, at(6, "value", 2));
      expect(await goToDefinition(index, ambiguousRead)).toMatchObject({ status: "not_found" });
      const fresh = parseSyntaxTree(source, RUST_SUPPORT).tree;
      if (!fresh) throw new Error("Missing separately projected Rust tree");
      expect(await goToDefinition(index, ambiguousRead, { ...parsed, tree: fresh })).toMatchObject({
        status: "not_found",
      });
      return await probeAnswers(root, await snapshotOf(root, index), {
        uses: [at(3, "bind", 2), at(6, "value", 2), at(6, "value", 3), at(8, "value")],
        declarations: [at(3, "bind"), at(2, "value")],
        rename: true,
      });
    };
    try {
      await fs.writeFile(sourceFile, source);
      const cold = await probe(await buildProjectIndex(root, coldOptions));
      expect(cold.gotos).toEqual(["lib.rs:3:17", "not_found", "lib.rs:2:10", "lib.rs:2:10"]);
      const proven = ["lib.rs:3:17", "lib.rs:3:41"];
      const uncertain = ["lib.rs:2:10", "lib.rs:6:53", "lib.rs:8:5"];
      expect(cold.references).toEqual([
        { coverage: "complete", sites: proven },
        { coverage: "partial", sites: uncertain },
      ]);
      expect(cold.renames).toEqual([
        { safe: true, sites: proven },
        { safe: false, sites: uncertain },
      ]);
      await buildProjectIndex(root, options);
      expect(await probe(await buildProjectIndexIncremental(root, options))).toEqual(cold);
      if (cache === "disk") {
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
        expect(await probe(await buildProjectIndex(root, options))).toEqual(cold);
      }
    } finally {
      if (cache === "disk") closeDiskCacheDatabase(root, options);
      clearMemoryCache();
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  },
);

it.each(["memory", "disk"] as const)(
  "keeps Rust pattern bindings and their call edges distinct in %s",
  async (cache) => {
    const root = await mkTmpDir("cg-rust-pattern-bindings-");
    const cacheDir = await mkTmpDir("cg-rust-pattern-cache-");
    const options = { ...coldOptions, cache, cacheDir };
    const sourceFile = path.join(root, file);
    const outer = at(2, "f:");
    const then = at(3, "f)");
    const repeat = at(8, "f)");
    const closure = at(12, "f }");
    const arm = at(14, "f)");
    const alternate = at(14, "f)", 2);
    const after = at(17, "f }");
    const declarations = [outer, then, repeat, closure, arm, after];
    const reads = [
      at(4, "f()"),
      at(6, "f()"),
      at(9, "f()"),
      at(12, "f()"),
      at(14, "f()"),
      at(14, "f()", 2),
      at(15, "f()"),
      at(18, "f()"),
      at(21, "f()"),
    ];

    const location = async (site: Site) => {
      const { line, column } = await requestAt(root, site);
      return `${file}:${line}:${column}`;
    };
    const answers = async (index: ProjectIndex, retargeted: boolean) => {
      const snapshot = await snapshotOf(root, index);
      const result = await probeAnswers(root, snapshot, { uses: reads, declarations, rename: true });
      const expected = [retargeted ? outer : then, outer, repeat, closure, arm, arm, outer, outer, after];
      expect(result.gotos).toEqual(await Promise.all(expected.map(location)));

      const groups = declarations.map((site) => [site]);
      for (const [i, site] of expected.entries()) groups[declarations.indexOf(site)]!.push(reads[i]!);
      groups[declarations.indexOf(arm)]!.push(alternate);
      const sites = await Promise.all(groups.map(async (group) => (await Promise.all(group.map(location))).sort()));
      expect(result.references).toEqual(sites.map((sites) => ({ sites, coverage: "complete" })));
      expect(result.renames).toEqual(sites.map((sites) => ({ sites, safe: true })));

      const caller = await goToDefinition(index, await requestAt(root, at(2, "run")));
      if (caller.status !== "ok") throw new Error("Missing Rust caller");
      const edges = snapshot.symbolGraph.edges.filter((edge) => edge.label === "calls");
      const expectedEdges = await Promise.all(
        expected.map(async (site, i) => {
          const target = await goToDefinition(index, await requestAt(root, site));
          if (target.status !== "ok") throw new Error("Missing Rust pattern declaration");
          const { line, column } = await requestAt(root, reads[i]!);
          return [line, column, defNodeId(caller.definition), defNodeId(target.definition)];
        }),
      );
      expect(
        edges.map((edge) => [edge.site?.range.start.line, edge.site?.range.start.column, edge.from, edge.to]),
      ).toEqual(expectedEdges);

      const target = await goToDefinition(index, await requestAt(root, closure));
      if (target.status !== "ok") throw new Error("Missing shorthand pattern declaration");
      const rename = await previewRenameInSnapshot(snapshot, {
        root,
        handle: symbolId(target.definition),
        newName: "renamed",
      });
      expect(rename.edits.map(({ oldText, newText }) => [oldText, newText])).toEqual([
        ["f", "f: renamed"],
        ["f", "renamed"],
      ]);
      return result;
    };

    try {
      for (const retargeted of [false, true, "delete", false] as const) {
        if (retargeted === "delete") {
          await fs.unlink(sourceFile);
          const cold = await snapshotOf(root, await buildProjectIndex(root, coldOptions));
          const warm = await snapshotOf(root, await buildProjectIndexIncremental(root, options));
          expect(warm.symbolGraph.nodes.size).toBe(cold.symbolGraph.nodes.size);
          expect(warm.files).toEqual([]);
          if (cache === "disk") {
            closeDiskCacheDatabase(root, options);
            clearMemoryCache();
            const reopened = await snapshotOf(root, await buildProjectIndex(root, options));
            expect(reopened.symbolGraph.nodes.size).toBe(cold.symbolGraph.nodes.size);
            expect(reopened.files).toEqual([]);
          }
          continue;
        }
        const pattern = retargeted ? "g" : "f";
        then.token = `${pattern})`;
        await fs.writeFile(
          sourceFile,
          [
            "struct Wrap { f: fn() }",
            "fn run(f: fn(), input: Option<fn()>, data: Result<fn(), fn()>, wrapped: Option<Wrap>) {",
            `    if let Some(${pattern}) = input {`,
            "        f();",
            "    } else {",
            "        f();",
            "    }",
            "    while let Some(f) = input {",
            "        f();",
            "        break;",
            "    }",
            "    let _ = |Wrap { f }: Wrap| f();",
            "    match data {",
            "        Ok(f) | Err(f) if { f(); true } => f(),",
            "        _ => f(),",
            "    }",
            "    let Some(Wrap { f }) = wrapped else {",
            "        f();",
            "        return;",
            "    };",
            "    f();",
            "}",
            "",
          ].join("\n"),
        );
        const cold = await answers(await buildProjectIndex(root, coldOptions), retargeted);
        expect(await answers(await buildProjectIndexIncremental(root, options), retargeted)).toEqual(cold);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, options);
          clearMemoryCache();
          expect(await answers(await buildProjectIndex(root, options), retargeted)).toEqual(cold);
        }
      }
    } finally {
      if (cache === "disk") closeDiskCacheDatabase(root, options);
      clearMemoryCache();
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(cacheDir, { recursive: true, force: true });
    }
  },
);

it("does not register Rust constants, unit structs, or the prelude None as pattern bindings", async () => {
  const root = await mkTmpDir("cg-rust-constant-patterns-");
  try {
    await fs.writeFile(
      path.join(root, file),
      [
        "struct Unit;",
        "fn select(n: usize, value: Option<usize>, unit: Unit) -> usize {",
        "    let _ = match unit { Unit => Unit };",
        "    match value {",
        "        None => match n { MAX => MAX, Upper => Upper },",
        "        Some(constructor) => constructor,",
        "    }",
        "}",
        "const MAX: usize = 42;",
        "fn units(items: Vec<Unit>) { for Unit in items {} }",
        "",
      ].join("\n"),
    );
    const index = await buildProjectIndex(root, coldOptions);
    const result = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [
        at(3, "Unit"),
        at(3, "Unit", 2),
        at(5, "None"),
        at(5, "MAX"),
        at(5, "MAX", 2),
        at(5, "Upper", 2),
        at(6, "constructor", 2),
        at(10, "Unit", 2),
      ],
      declarations: [at(1, "Unit"), at(9, "MAX"), at(5, "Upper"), at(6, "constructor")],
      rename: true,
    });
    expect(result.gotos).toEqual([
      `${file}:1:8`,
      `${file}:1:8`,
      "not_found",
      `${file}:9:7`,
      `${file}:9:7`,
      `${file}:5:39`,
      `${file}:6:14`,
      `${file}:1:8`,
    ]);
    const sites = [
      [`${file}:10:21`, `${file}:10:34`, `${file}:1:8`, `${file}:2:49`, `${file}:3:26`, `${file}:3:34`],
      [`${file}:5:27`, `${file}:5:34`, `${file}:9:7`],
      [`${file}:5:39`, `${file}:5:48`],
      [`${file}:6:14`, `${file}:6:30`],
    ];
    expect(result.references).toEqual(sites.map((sites) => ({ sites, coverage: "complete" })));
    expect(result.renames).toEqual(sites.map((sites) => ({ sites, safe: true })));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each(["memory", "disk"] as const)("withholds possible imported Rust loop items across %s builds", async (cache) => {
  const root = await mkTmpDir("cg-rust-for-import-");
  const cacheDir = await mkTmpDir("cg-rust-for-import-cache-");
  const options = { ...coldOptions, cache, cacheDir };
  const sourceFile = path.join(root, file);
  const unit = at(1, "Unit");
  const pattern = at(4, "Unit");
  const body = at(4, "Unit", 2);
  const outside = at(5, "Unit");
  const local = at(11, "item in");
  const localRead = at(11, "item()", 2);
  const outer = at(9, "item");
  const iterable = at(11, "item()");
  const after = at(12, "item()");
  const hir = at(18, "hir in");
  const hirRead = at(18, "hir;");
  async function answers(index: ProjectIndex, importLine: string) {
    const result = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [pattern, body, outside, iterable, localRead, after, hirRead],
      declarations: [unit, pattern, local, outer, hir],
      rename: true,
    });
    const location = async (site: Site) => {
      const { line, column } = await requestAt(root, site);
      return `${file}:${line}:${column}`;
    };
    const sites = async (...sites: Site[]) => (await Promise.all(sites.map(location))).sort();
    const proven = !importLine;
    const unitSites = await sites(
      unit,
      at(3, "Unit"),
      outside,
      ...(importLine === "use t::Unit;" ? [at(2, "Unit")] : []),
    );
    const loopSites = await sites(pattern, body);
    const localSites = await sites(local, localRead);
    const outerSites = await sites(outer, iterable, after);
    const hirSites = await sites(hir, hirRead);
    const loopTarget = proven ? await location(pattern) : "not_found";
    expect(result.gotos).toEqual([
      loopTarget,
      loopTarget,
      await location(unit),
      await location(outer),
      await location(local),
      await location(outer),
      await location(hir),
    ]);
    expect(result.references).toEqual([
      { sites: unitSites, coverage: proven ? "complete" : "partial" },
      proven ? { sites: loopSites, coverage: "complete" } : "not_found",
      { sites: localSites, coverage: "complete" },
      { sites: outerSites, coverage: "complete" },
      { sites: hirSites, coverage: "complete" },
    ]);
    expect(result.renames).toEqual([
      { sites: unitSites, safe: proven },
      proven ? { sites: loopSites, safe: true } : "not_found",
      { sites: localSites, safe: true },
      { sites: outerSites, safe: true },
      { sites: hirSites, safe: true },
    ]);
    return result;
  }
  try {
    for (const importLine of ["use t::Unit;", "use t::*;", "", "use t::Unit;"]) {
      await fs.writeFile(
        sourceFile,
        [
          "mod t { pub struct Unit; }",
          importLine,
          "fn units(xs: Vec<t::Unit>) {",
          "    for Unit in xs { let _u = Unit; }",
          "    let _outside = t::Unit;",
          "}",
          "mod neighbor {",
          "    use super::*;",
          "    fn item() {}",
          "    fn run(items: Vec<fn()>) {",
          "        for item in { item(); items } { item(); }",
          "        item();",
          "    }",
          "}",
          "mod regex_syntax { pub mod hir { pub struct Hir; } }",
          "use regex_syntax::hir::{self, Hir};",
          "fn regex(hirs: Vec<Hir>) {",
          "    for hir in hirs { let _ = hir; }",
          "}",
          "",
        ].join("\n"),
      );
      const cold = await answers(await buildProjectIndex(root, coldOptions), importLine);
      expect(await answers(await buildProjectIndexIncremental(root, options), importLine)).toEqual(cold);
      if (cache === "disk") {
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
        expect(await answers(await buildProjectIndex(root, options), importLine)).toEqual(cold);
      }
    }
  } finally {
    if (cache === "disk") closeDiskCacheDatabase(root, options);
    clearMemoryCache();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

it("does not register a same-file static as a Rust pattern binding", async () => {
  const root = await mkTmpDir("cg-rust-static-pattern-");
  try {
    await fs.writeFile(
      path.join(root, file),
      [
        "static LIMIT: usize = 42;",
        "struct LIMIT { value: usize }",
        "fn select(n: usize) -> usize {",
        "    match n { LIMIT => LIMIT, other => other }",
        "}",
        "",
      ].join("\n"),
    );
    const index = await buildProjectIndex(root, coldOptions);
    const result = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [at(4, "LIMIT"), at(4, "LIMIT", 2), at(4, "other", 2)],
      declarations: [at(1, "LIMIT")],
      rename: true,
    });
    expect(result.gotos).toEqual(["lib.rs:1:8", "lib.rs:1:8", "lib.rs:4:31"]);
    const sites = ["lib.rs:1:8", "lib.rs:4:15", "lib.rs:4:24"];
    expect(result.references).toEqual([{ sites, coverage: "complete" }]);
    expect(result.renames).toEqual([{ sites, safe: true }]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("withholds possible imported pattern items without hiding names outside their glob scope", async () => {
  const root = await mkTmpDir("cg-rust-imported-patterns-");
  try {
    await fs.writeFile(
      path.join(root, "Cargo.toml"),
      '[package]\nname = "patterns"\nversion = "0.1.0"\nedition = "2021"\n[lib]\npath = "lib.rs"\n',
    );
    await fs.writeFile(path.join(root, "values.rs"), "pub const LIMIT: usize = 42;\n");
    await fs.writeFile(
      path.join(root, file),
      [
        "mod values;",
        "use crate::values::LIMIT as CAP;",
        "fn select(n: usize) -> usize {",
        "    match n { CAP => CAP, other => other }",
        "}",
        "fn glob(n: usize) -> usize {",
        "    use crate::values::*;",
        "    match n { LIMIT => LIMIT, ref leaf @ _ => *leaf }",
        "}",
        "fn outside(n: usize) -> usize {",
        "    match n { leaf => leaf }",
        "}",
        "",
      ].join("\n"),
    );
    const index = await buildProjectIndex(root, coldOptions);
    const result = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [
        at(4, "CAP"),
        at(4, "CAP", 2),
        at(4, "other", 2),
        at(8, "LIMIT"),
        at(8, "LIMIT", 2),
        at(8, "leaf", 2),
        at(11, "leaf", 2),
      ],
      declarations: [{ file: "values.rs", line: 1, token: "LIMIT" }],
      rename: true,
    });
    expect(result.gotos).toEqual([
      "not_found",
      "not_found",
      `${file}:4:27`,
      "not_found",
      "not_found",
      `${file}:8:35`,
      `${file}:11:15`,
    ]);
    expect(result.references).toEqual([
      { sites: ["lib.rs:2:20", "lib.rs:2:29", "values.rs:1:11"], coverage: "partial" },
    ]);
    expect(result.renames[0]).toMatchObject({ safe: false });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("withholds a Rust constant in a bare pattern reached through a glob import", async () => {
  const root = await mkTmpDir("cg-rust-glob-const-pattern-");
  try {
    await fs.writeFile(
      path.join(root, "Cargo.toml"),
      '[package]\nname = "patterns"\nversion = "0.1.0"\nedition = "2021"\n[lib]\npath = "lib.rs"\n',
    );
    await fs.writeFile(path.join(root, "kinds.rs"), "pub const ZERO: u32 = 0;\n");
    await fs.writeFile(
      path.join(root, file),
      [
        "mod kinds;",
        "fn read(n: u32) -> u32 {",
        "    use crate::kinds::*;",
        "    match n { ZERO => 1, _ => ZERO }",
        "}",
        "",
      ].join("\n"),
    );
    const index = await buildProjectIndex(root, coldOptions);
    const result = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [at(4, "ZERO"), at(4, "ZERO", 2)],
      declarations: [{ file: "kinds.rs", line: 1, token: "ZERO" }],
      rename: true,
    });
    expect(result.gotos).toEqual(["not_found", "kinds.rs:1:11"]);
    const sites = ["kinds.rs:1:11", "lib.rs:4:31"];
    expect(result.references).toEqual([{ sites, coverage: "partial" }]);
    expect(result.renames).toEqual([{ sites, safe: false }]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("keeps a Rust mut pattern binding under a glob import distinct from a same-named parameter", async () => {
  const root = await mkTmpDir("cg-rust-mut-pattern-");
  try {
    await fs.writeFile(
      path.join(root, file),
      [
        "mod names { pub const DECOY: u32 = 0; }",
        "fn make(item: u32, input: Option<u32>) -> u32 {",
        "    use names::*;",
        "    if let Some(mut item) = input {",
        "        item += 1;",
        "        item",
        "    } else {",
        "        item",
        "    }",
        "}",
        "",
      ].join("\n"),
    );
    const index = await buildProjectIndex(root, coldOptions);
    const result = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [at(5, "item"), at(6, "item"), at(8, "item")],
      declarations: [at(4, "item"), at(2, "item")],
      rename: true,
    });
    expect(result.gotos).toEqual(["lib.rs:4:21", "lib.rs:4:21", "lib.rs:2:9"]);
    const sites = [
      ["lib.rs:4:21", "lib.rs:5:9", "lib.rs:6:9"],
      ["lib.rs:2:9", "lib.rs:8:9"],
    ];
    expect(result.references).toEqual(sites.map((sites) => ({ sites, coverage: "complete" })));
    expect(result.renames).toEqual(sites.map((sites) => ({ sites, safe: true })));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("withholds a doubtful Rust let-else name only where it can shadow an earlier binding", async () => {
  const root = await mkTmpDir("cg-rust-doubtful-let-else-");
  try {
    await fs.writeFile(
      path.join(root, file),
      [
        "mod names { pub const DECOY: u32 = 0; }",
        "fn select(item: u32, input: Option<u32>) -> u32 {",
        "    use names::*;",
        "    let _ = item;",
        "    {",
        "        let Some(item) = input else {",
        "            return item;",
        "        };",
        "        let _ = item;",
        "        fn nested(item: u32) -> u32 { item }",
        "        let item = nested(5);",
        "        let _ = item;",
        "    }",
        "    item",
        "}",
        "",
      ].join("\n"),
    );
    const index = await buildProjectIndex(root, coldOptions);
    const result = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [at(4, "item"), at(7, "item"), at(9, "item"), at(10, "item", 2), at(12, "item"), at(14, "item")],
      declarations: [at(2, "item"), at(10, "item"), at(11, "item")],
      rename: true,
    });
    expect(result.gotos).toEqual([
      "lib.rs:2:11",
      "lib.rs:2:11",
      "not_found",
      "lib.rs:10:19",
      "lib.rs:11:13",
      "lib.rs:2:11",
    ]);
    const outer = ["lib.rs:14:5", "lib.rs:2:11", "lib.rs:4:13", "lib.rs:7:20"];
    const nested = ["lib.rs:10:19", "lib.rs:10:39"];
    const later = ["lib.rs:11:13", "lib.rs:12:17"];
    expect(result.references).toEqual([
      { sites: outer, coverage: "partial" },
      { sites: nested, coverage: "complete" },
      { sites: later, coverage: "complete" },
    ]);
    expect(result.renames).toEqual([
      { sites: outer, safe: false },
      { sites: nested, safe: true },
      { sites: later, safe: true },
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each([
  { modifier: "", read: "f", start: 24, body: 35, alternative: 46, coverage: "complete", safe: true },
  { modifier: "ref ", read: "*f", start: 28, body: 40, alternative: 51, coverage: "partial", safe: false },
  { modifier: "mut ", read: "f", start: 28, body: 39, alternative: 50, coverage: "partial", safe: false },
  { modifier: "ref mut ", read: "*f", start: 32, body: 44, alternative: 55, coverage: "partial", safe: false },
])(
  "scopes a Rust '$modifier' shorthand pattern under a glob (rename safe: $safe)",
  async ({ modifier, read, start, body, alternative, coverage, safe }) => {
    const root = await mkTmpDir("cg-rust-glob-pattern-shorthand-");
    try {
      await fs.writeFile(
        path.join(root, file),
        [
          "mod names { pub const DECOY: u32 = 0; }",
          "struct Wrap { f: u32 }",
          "fn make(mut w: Option<Wrap>, f: u32) -> u32 {",
          "    use names::*;",
          `    if let Some(Wrap { ${modifier}f }) = w { ${read} } else { f }`,
          "}",
          "",
        ].join("\n"),
      );
      const index = await buildProjectIndex(root, coldOptions);
      const snapshot = await snapshotOf(root, index);
      const binding = at(5, "f }");
      const result = await probeAnswers(root, snapshot, {
        uses: [at(5, "f }", 2), at(5, "f }", 3)],
        declarations: [binding, at(3, "f:")],
        rename: false,
      });
      expect(result.gotos).toEqual([`lib.rs:5:${start}`, "lib.rs:3:30"]);
      expect(result.references).toEqual([
        { sites: [`lib.rs:5:${start}`, `lib.rs:5:${body}`], coverage },
        { sites: ["lib.rs:3:30", `lib.rs:5:${alternative}`], coverage: "complete" },
      ]);
      const target = await goToDefinition(index, await requestAt(root, binding));
      if (target.status !== "ok") throw new Error("Missing Rust shorthand binding");
      const rename = await previewRenameInSnapshot(snapshot, {
        root,
        handle: symbolId(target.definition),
        newName: "renamed",
      });
      expect(rename.safe).toBe(safe);
      expect(rename.edits.map(({ range }) => range.start.column)).toEqual([start, body]);
      if (safe) expect(rename.edits.map(({ newText }) => newText)).toEqual(["f: renamed", "renamed"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

it("keeps the closure shorthand bound to its parameter under a glob", async () => {
  const root = await mkTmpDir("cg-rust-closure-shorthand-");
  try {
    await fs.writeFile(
      path.join(root, file),
      [
        "#![allow(dead_code, unused_variables, unused_imports)]",
        "mod names { pub const DECOY: u32 = 0; }",
        "struct Record { item: u32 }",
        "fn make(item: u32) -> u32 {",
        "    use names::*;",
        "    let build = |item| Record { item };",
        "    build(9).item",
        "}",
        "",
      ].join("\n"),
    );
    const index = await buildProjectIndex(root, coldOptions);
    const use = await requestAt(root, at(6, "item", 2));
    const result = await goToDefinition(index, use);
    expect(result).toMatchObject({ status: "ok", definition: { range: { start: { line: 6, column: 18 } } } });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("withholds both shorthand tokens of an unproven refutable pattern", async () => {
  const root = await mkTmpDir("cg-rust-refutable-shorthand-");
  try {
    await fs.writeFile(
      path.join(root, file),
      [
        "mod names { pub const DECOY: u32 = 0; }",
        "struct Record { item: u32 }",
        "fn make(item: u32, input: Option<u32>) -> Record {",
        "    use names::*;",
        "    if let Some(item) = input {",
        "        Record { item }",
        "    } else {",
        "        Record { item }",
        "    }",
        "}",
        "",
      ].join("\n"),
    );
    const index = await buildProjectIndex(root, coldOptions);
    const result = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [at(6, "item"), at(8, "item")],
      declarations: [at(3, "item")],
      rename: true,
    });
    expect(result.gotos).toEqual(["not_found", "lib.rs:3:9"]);
    const sites = ["lib.rs:3:9", "lib.rs:8:18"];
    expect(result.references).toEqual([{ coverage: "partial", sites }]);
    expect(result.renames).toEqual([{ safe: false, sites }]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each(["", "ref ", "mut ", "ref mut "])("binds an ordinary let shorthand with modifier '%s'", async (modifier) => {
  const root = await mkTmpDir("cg-rust-ordinary-shorthand-");
  try {
    await fs.writeFile(
      path.join(root, file),
      [
        "struct Wrap { hit: fn() }",
        "fn inspect(hit: fn(), value: Wrap) {",
        `    let Wrap { ${modifier}hit, .. } = { hit(); value };`,
        "    hit();",
        "}",
        "",
      ].join("\n"),
    );
    const index = await buildProjectIndex(root, coldOptions);
    const snapshot = await snapshotOf(root, index);
    const shorthand = at(3, "hit,");
    const input = at(2, "hit:");
    const result = await probeAnswers(root, snapshot, {
      uses: [shorthand, at(3, "hit()"), at(4, "hit")],
      declarations: [shorthand, input],
      rename: true,
    });
    const start = 16 + modifier.length;
    const inputRead = 30 + modifier.length;
    const safe = !modifier;
    const sites = [
      [`lib.rs:3:${start}`, "lib.rs:4:5"],
      ["lib.rs:2:12", `lib.rs:3:${inputRead}`],
    ];
    expect(result.gotos).toEqual([sites[0]![0], "lib.rs:2:12", sites[0]![0]]);
    expect(result.references).toEqual([
      { coverage: safe ? "complete" : "partial", sites: sites[0] },
      { coverage: "complete", sites: sites[1] },
    ]);
    expect(result.renames).toEqual([
      { safe, sites: sites[0] },
      { safe: true, sites: sites[1] },
    ]);
    const target = await goToDefinition(index, await requestAt(root, shorthand));
    if (target.status !== "ok") throw new Error("Missing shorthand binding");
    const rename = await previewRenameInSnapshot(snapshot, {
      root,
      handle: symbolId(target.definition),
      newName: "renamed",
    });
    if (safe) {
      expect(rename.edits.map(({ oldText, newText }) => [oldText, newText])).toEqual([
        ["hit", "hit: renamed"],
        ["hit", "renamed"],
      ]);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each(["ref", "mut", "ref mut"])("keeps %s shorthand in parameters and loops rename-unsafe", async (modifier) => {
  const root = await mkTmpDir("cg-rust-modified-shorthand-");
  try {
    await fs.writeFile(
      path.join(root, file),
      [
        "struct Wrap { hit: fn() }",
        "fn hit() {}",
        `fn parameter(Wrap { ${modifier} hit }: Wrap) {`,
        "    hit();",
        "}",
        "fn looped(items: [Wrap; 1]) {",
        `    for Wrap { ${modifier} hit } in { hit(); items } {`,
        "        hit();",
        "    }",
        "    hit();",
        "}",
        "",
      ].join("\n"),
    );
    const snapshot = await snapshotOf(root, await buildProjectIndex(root, coldOptions));
    const result = await probeAnswers(root, snapshot, {
      uses: [at(4, "hit"), at(7, "hit()"), at(8, "hit"), at(10, "hit")],
      declarations: [at(3, "hit }"), at(7, "hit }"), at(2, "hit")],
      rename: true,
    });
    const width = modifier.length + 1;
    const parameter = `lib.rs:3:${21 + width}`;
    const iteration = `lib.rs:7:${16 + width}`;
    const iterable = `lib.rs:7:${27 + width}`;
    const sites = [
      [parameter, "lib.rs:4:5"],
      [iteration, "lib.rs:8:9"],
      ["lib.rs:10:5", "lib.rs:2:4", iterable],
    ];
    expect(result.gotos).toEqual([parameter, "lib.rs:2:4", iteration, "lib.rs:2:4"]);
    expect(result.references).toEqual([
      { sites: sites[0], coverage: "partial" },
      { sites: sites[1], coverage: "partial" },
      { sites: sites[2], coverage: "complete" },
    ]);
    expect(result.renames).toEqual([
      { sites: sites[0], safe: false },
      { sites: sites[1], safe: false },
      { sites: sites[2], safe: true },
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("keeps a name from a doubtful chain partial without hiding the first input or else", async () => {
  const root = await mkTmpDir("cg-rust-doubtful-let-chain-");
  try {
    await fs.writeFile(
      path.join(root, file),
      [
        "mod names { pub const ITEM: usize = 0; }",
        "fn run(hit: fn(), opt: Option<fn()>) {",
        "    use names::*;",
        "    if let Some(hit) = { hit(); opt }",
        "        && let Some(hit) = { hit(); opt }",
        "    { hit(); } else { hit(); }",
        "}",
        "",
      ].join("\n"),
    );
    const snapshot = await snapshotOf(root, await buildProjectIndex(root, coldOptions));
    const result = await probeAnswers(root, snapshot, {
      uses: [at(4, "hit()"), at(5, "hit()"), at(6, "hit()", 1), at(6, "hit()", 2)],
      declarations: [at(2, "hit:")],
      rename: true,
    });
    expect(result.gotos).toEqual(["lib.rs:2:8", "not_found", "not_found", "lib.rs:2:8"]);
    const sites = ["lib.rs:2:8", "lib.rs:4:26", "lib.rs:6:23"];
    expect(result.references).toEqual([{ coverage: "partial", sites }]);
    expect(result.renames).toEqual([{ safe: false, sites }]);
    expect(result.calls).toEqual(["lib.rs:run -> lib.rs:hit @lib.rs:4:26", "lib.rs:run -> lib.rs:hit @lib.rs:6:23"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each(["memory", "disk"] as const)("scopes Rust pattern bindings across %s edits", async (cache) => {
  const root = await mkTmpDir("cg-rust-pattern-leftovers-");
  const cacheDir = await mkTmpDir("cg-rust-pattern-cache-");
  const sourceFile = path.join(root, file);
  const options = { ...coldOptions, cache, cacheDir };

  async function answers(index: ProjectIndex, changed: boolean) {
    const snapshot = await snapshotOf(root, index);
    const free = at(2, "hit");
    const parameter = at(3, "hit }");
    const input = at(6, "hit:");
    const first = at(7, "hit) =");
    const second = at(9, "hit) =");
    const repeat = at(13, "hit) =");
    const repeatBody = at(13, "hit) =", 2);
    const local = at(17, "hit =");
    const iteration = at(18, "hit }");
    const shorthand = at(22, "hit }");
    const bindings = [
      free,
      input,
      repeat,
      repeatBody,
      local,
      ...(!changed ? [parameter, first, second, iteration, shorthand] : []),
    ];
    const run = at(6, "run");
    const reads = [
      [at(4, "hit"), changed ? free : parameter, at(3, "parameter")],
      [at(7, "hit()"), input, run],
      [at(8, "hit"), changed ? input : first, run],
      [at(9, "hit()"), changed ? input : first, run],
      [at(11, "hit"), changed ? input : second, run],
      [at(12, "hit"), input, run],
      [at(13, "hit()"), repeat, run],
      [at(14, "hit"), repeatBody, run],
      [at(17, "hit;"), input],
      [at(18, "hit()"), local, run],
      [at(19, "hit"), changed ? local : iteration, run],
      [at(21, "hit"), local, run],
      [at(22, "hit()"), local, run],
      [at(23, "hit"), changed ? local : shorthand, run],
      [at(25, "hit"), free, at(25, "outside")],
    ] as const;
    const calls = snapshot.symbolGraph.edges.filter((edge) => edge.label === "calls");
    const result = await probeAnswers(root, snapshot, {
      uses: reads.map(([site]) => site),
      declarations: bindings,
      rename: true,
    });
    const location = async (site: Site) => {
      const { line, column } = await requestAt(root, site);
      return `${file}:${line}:${column}`;
    };
    const definition = async (site: Site) => {
      const target = await goToDefinition(index, await requestAt(root, site));
      if (target.status !== "ok") throw new Error(`Missing Rust pattern target: ${await location(site)}`);
      return target.definition;
    };
    const expectedGotos = await Promise.all(reads.map(([, target]) => location(target)));
    const expectedSites = await Promise.all(
      bindings.map(async (binding) => {
        const sites = [binding, ...reads.filter(([, target]) => target === binding).map(([site]) => site)];
        return (await Promise.all(sites.map(location))).sort();
      }),
    );
    const expectedEdges = [];
    for (const [site, target, caller] of reads) {
      if (!caller) continue;
      expectedEdges.push([
        await location(site),
        defNodeId(await definition(caller)),
        defNodeId(await definition(target)),
      ]);
    }
    for (const site of changed ? [] : [parameter, iteration, shorthand]) {
      const rename = await previewRenameInSnapshot(snapshot, {
        root,
        handle: symbolId(await definition(site)),
        newName: "renamed",
      });
      expect(rename.edits.map(({ oldText, newText }) => [oldText, newText])).toEqual([
        ["hit", "hit: renamed"],
        ["hit", "renamed"],
      ]);
    }
    expect(result.gotos).toEqual(expectedGotos);
    expect(result.references).toEqual(expectedSites.map((sites) => ({ coverage: "complete", sites })));
    expect(result.renames).toEqual(expectedSites.map((sites) => ({ safe: true, sites })));
    expect(
      calls
        .map(({ site, from, to }) => [`${file}:${site?.range.start.line}:${site?.range.start.column}`, from, to])
        .sort(),
    ).toEqual(expectedEdges.sort());
    return { result, calls };
  }

  try {
    for (const changed of [false, true, "delete", false] as const) {
      if (changed === "delete") {
        await fs.unlink(sourceFile);
        const warm = await snapshotOf(root, await buildProjectIndexIncremental(root, options));
        expect(warm.files).toEqual([]);
        expect(warm.symbolGraph.edges).toEqual([]);
        continue;
      }
      const binding = changed ? "_" : "hit";
      const shorthand = changed ? ".." : "hit";
      await fs.writeFile(
        sourceFile,
        [
          "struct Wrap { hit: fn() } struct Outer { inner: Wrap }",
          "fn hit() {}",
          `fn parameter((Wrap { ${shorthand} }, _): (Wrap, u8)) {`,
          "    hit();",
          "}",
          "fn run(hit: fn(), opt: Option<fn()>, wrapped: Outer, xs: [Wrap; 1]) {",
          `    if let Some(${binding}) = { hit(); opt }`,
          "        && { hit(); true }",
          `        && let Some(${binding}) = { hit(); opt }`,
          "    {",
          "        hit();",
          "    } else { hit(); }",
          "    while let Some(hit) = opt && let Some(hit) = { hit(); opt } {",
          "        hit();",
          "        break;",
          "    }",
          "    let hit = hit;",
          `    for Wrap { ${shorthand} } in { hit(); xs } {`,
          "        hit();",
          "    }",
          "    hit();",
          `    let Outer { inner: Wrap { ${shorthand} } } = { hit(); wrapped };`,
          "    hit();",
          "}",
          "fn outside() { hit(); }",
          "",
        ].join("\n"),
      );
      const cold = await answers(await buildProjectIndex(root, coldOptions), changed);
      expect(await answers(await buildProjectIndexIncremental(root, options), changed)).toEqual(cold);
      if (cache === "disk") {
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
        expect(await answers(await buildProjectIndex(root, options), changed)).toEqual(cold);
      }
    }
  } finally {
    if (cache === "disk") closeDiskCacheDatabase(root, options);
    clearMemoryCache();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

it("keeps an attributed Rust struct shorthand in complete references and rename", async () => {
  const root = await mkTmpDir("cg-rust-attributed-shorthand-");
  try {
    const source = [
      "struct Record { #[cfg(not(unix))] path: u32 }",
      "fn make(path: u32) -> Record {",
      "    Record { #[cfg(not(unix))] path }",
      "}",
      "",
    ].join("\n");
    await fs.writeFile(path.join(root, file), source);
    const index = await buildProjectIndex(root, coldOptions);
    const snapshot = await snapshotOf(root, index);
    const result = await probeAnswers(root, snapshot, {
      uses: [at(3, "path")],
      declarations: [at(2, "path")],
      rename: false,
    });
    expect(result.gotos).toEqual(["lib.rs:2:9"]);
    const sites = ["lib.rs:2:9", "lib.rs:3:32"];
    expect(result.references).toEqual([{ coverage: "complete", sites }]);
    const target = await goToDefinition(index, await requestAt(root, at(2, "path")));
    if (target.status !== "ok") throw new Error("Missing Rust parameter");
    const rename = await previewRenameInSnapshot(snapshot, {
      root,
      handle: symbolId(target.definition),
      newName: "renamed",
    });
    expect(rename.safe).toBe(true);
    expect(rename.edits.map(({ range }) => `${file}:${range.start.line}:${range.start.column}`)).toEqual(sites);
    const [declarationEdit, shorthandEdit] = rename.edits;
    expect(declarationEdit).toMatchObject({ oldText: "path", newText: "renamed" });
    expect(shorthandEdit).toMatchObject({ oldText: "path", newText: "path: renamed" });
    const start = shorthandEdit!.range.start.index!;
    const end = shorthandEdit!.range.end.index!;
    const changed = source.slice(0, start) + shorthandEdit!.newText + source.slice(end);
    expect(changed.split("\n")[2]).toBe("    Record { #[cfg(not(unix))] path: renamed }");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("scopes Rust slice, ref and @ bindings to their match guard and arm", async () => {
  const root = await mkTmpDir("cg-rust-slice-pattern-");
  try {
    await fs.writeFile(
      path.join(root, file),
      [
        "struct Record { values: [i32; 2] }",
        "enum Choice { Data(Record), Empty }",
        "fn inspect(value: i32, choice: Choice) -> i32 {",
        "    match choice {",
        "        Choice::Data(Record { values: [value @ 1..=5, ref tail] })",
        "            if value < *tail => value,",
        "        Choice::Empty => value,",
        "        _ => value,",
        "    }",
        "}",
        "",
      ].join("\n"),
    );
    const index = await buildProjectIndex(root, coldOptions);
    const result = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [at(6, "value"), at(6, "tail"), at(6, "value", 2), at(7, "value"), at(8, "value")],
      declarations: [at(3, "value"), at(5, "value @"), at(5, "tail")],
      rename: true,
    });
    expect(result.gotos).toEqual(["lib.rs:5:40", "lib.rs:5:59", "lib.rs:5:40", "lib.rs:3:12", "lib.rs:3:12"]);
    const sites = [
      ["lib.rs:3:12", "lib.rs:7:26", "lib.rs:8:14"],
      ["lib.rs:5:40", "lib.rs:6:16", "lib.rs:6:33"],
      ["lib.rs:5:59", "lib.rs:6:25"],
    ];
    expect(result.references).toEqual(sites.map((sites) => ({ coverage: "complete", sites })));
    expect(result.renames).toEqual(sites.map((sites) => ({ safe: true, sites })));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each([false, true])("keeps Rust field and method selectors out of local bindings (outer let: %s)", async (outer) => {
  const root = await mkTmpDir("cg-rust-pattern-selectors-");
  try {
    await fs.writeFile(
      path.join(root, file),
      [
        "struct Args { mode: u32 }",
        "impl Args { fn mode(&self) -> u32 { self.mode } }",
        "fn run(input: Option<u32>, fallback: Args) -> u32 {",
        outer ? "    let mode = 42;" : "",
        "    let args = match input {",
        "        Some(mode) => {",
        "            let _ = mode;",
        "            fallback",
        "        }",
        "        None => fallback,",
        "    };",
        outer ? "    let _ = mode;" : "",
        "    match input {",
        "        Some(mode) => {",
        "            let _ = mode;",
        "            args.mode() + args.mode",
        "        }",
        "        None => 0,",
        "    }",
        "}",
        "",
      ].join("\n"),
    );
    const index = await buildProjectIndex(root, coldOptions);
    const result = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [at(7, "mode"), at(15, "mode"), at(16, "mode"), at(16, "mode", 2), ...(outer ? [at(12, "mode")] : [])],
      declarations: [at(6, "mode"), at(14, "mode"), ...(outer ? [at(4, "mode")] : [])],
      rename: true,
    });
    expect(result.gotos).toEqual([
      "lib.rs:6:14",
      "lib.rs:14:14",
      "not_found",
      "not_found",
      ...(outer ? ["lib.rs:4:9"] : []),
    ]);
    const sites = [
      ["lib.rs:6:14", "lib.rs:7:21"],
      ["lib.rs:14:14", "lib.rs:15:21"],
      ...(outer ? [["lib.rs:12:13", "lib.rs:4:9"]] : []),
    ];
    expect(result.references).toEqual(sites.map((sites) => ({ coverage: "complete", sites })));
    expect(result.renames).toEqual(sites.map((sites) => ({ safe: true, sites })));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
