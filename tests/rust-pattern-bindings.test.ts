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

it.each([{ modifier: "", read: "f", start: 24, body: 35, alternative: 46, coverage: "complete", safe: true }])(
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

it.each([""])("binds an ordinary let shorthand with modifier '%s'", async (modifier) => {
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
