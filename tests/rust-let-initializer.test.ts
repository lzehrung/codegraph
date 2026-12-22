import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { defNodeId } from "../src/graphs/symbol-graph.js";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  findReferences,
  goToDefinition,
  type ProjectIndex,
} from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { probeAnswers, requestAt, snapshotOf } from "./helpers/warm-builds.js";

const file = "lib.rs";
const original = ["fn run(f: fn() -> i32, other: fn() -> i32) -> i32 {", "    let f = || f();", "    f()", "}", ""];
const coldOptions = { cache: "off", threads: 1, useNativeWorkers: false, logLevel: "silent" } as const;

it.each(["memory", "disk"] as const)("uses the earlier Rust binding during %s builds", async (cache) => {
  const root = await mkTmpDir("cg-rust-let-init-");
  const cacheDir = await mkTmpDir("cg-rust-let-init-cache-");
  const options = { ...coldOptions, cache, cacheDir };
  const sourceFile = path.join(root, file);
  const parameter = { file, line: 1, token: "f:" };
  const other = { file, line: 1, token: "other" };
  const local = { file, line: 2, token: "f" };
  const post = { file, line: 3, token: "f" };
  const initializer = { file, line: 2, token: "f()" };
  const initSite = `${file}:2:16`;
  const postSite = `${file}:3:5`;
  const paramSite = `${file}:1:8`;
  const otherSite = `${file}:1:24`;
  const localSite = `${file}:2:9`;
  const answers = async (index: ProjectIndex, retargeted: boolean) => {
    const snapshot = await snapshotOf(root, index);
    const uses = [retargeted ? { ...initializer, token: "other()" } : initializer, post];
    const result = await probeAnswers(root, snapshot, { uses, declarations: [parameter, other, local], rename: true });
    const destinations = await Promise.all(
      [retargeted ? other : parameter, local].map(async (declaration) => {
        const target = await goToDefinition(index, await requestAt(root, declaration));
        if (target.status !== "ok") throw new Error(`Missing declaration: ${declaration.token}`);
        return defNodeId(target.definition);
      }),
    );
    const calls = snapshot.symbolGraph.edges.filter((edge) => edge.label === "calls");
    expect(
      calls.map((edge) => [snapshot.symbolGraph.nodes.get(edge.from)?.name, edge.to, edge.site?.range.start.line]),
    ).toEqual([
      ["run", destinations[0], 2],
      ["run", destinations[1], 3],
    ]);
    return result;
  };
  try {
    for (const [phase, retargeted] of [
      ["initial", false],
      ["edit", true],
      ["restore", false],
    ] as const) {
      const lines = retargeted ? original.map((line) => line.replace("|| f()", "|| other()")) : original;
      await fs.writeFile(sourceFile, lines.join("\n"));
      const cold = await answers(await buildProjectIndex(root, coldOptions), retargeted);
      const sites = [
        retargeted ? [paramSite] : [paramSite, initSite],
        retargeted ? [otherSite, initSite] : [otherSite],
        [localSite, postSite],
      ];
      expect(cold, phase).toEqual({
        gotos: [retargeted ? otherSite : paramSite, localSite],
        references: sites.map((sites) => ({ sites, coverage: "complete" })),
        renames: sites.map((sites) => ({ sites, safe: true })),
        calls: [
          `${file}:run -> ${file}:${retargeted ? "other" : "f"} @${initSite}`,
          `${file}:run -> ${file}:f @${postSite}`,
        ].sort(),
      });
      expect(await answers(await buildProjectIndexIncremental(root, options), retargeted), phase).toEqual(cold);
      if (cache === "disk") {
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
        expect(await answers(await buildProjectIndex(root, options), retargeted), `reopened ${phase}`).toEqual(cold);
      }
    }
  } finally {
    if (cache === "disk") closeDiskCacheDatabase(root, options);
    clearMemoryCache();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

it("uses a Rust match-arm binding inside a let initializer", async () => {
  const root = await mkTmpDir("cg-rust-let-pattern-");
  try {
    const source = [
      "fn args() -> i32 { 100 }",
      "fn run(args: i32, parsed: Result<(i32, i32), ()>) -> i32 {",
      "    let args = match parsed {",
      "        Ok((args, errs)) => (args, errs),",
      "        Err(()) => (args, 0),",
      "    };",
      "    args.0",
      "}",
      "fn separate() -> i32 { args() }",
      "",
    ].join("\n");
    await fs.writeFile(path.join(root, file), source);
    const index = await buildProjectIndex(root, coldOptions);
    const result = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [
        { file, line: 4, token: "args", occurrence: 2 },
        { file, line: 5, token: "args" },
        { file, line: 7, token: "args" },
        { file, line: 9, token: "args" },
      ],
      declarations: [1, 2, 3, 4].map((line) => ({ file, line, token: "args" })),
      rename: true,
    });
    const sites = [
      [`${file}:1:4`, `${file}:9:24`],
      [`${file}:2:8`, `${file}:5:21`],
      [`${file}:3:9`, `${file}:7:5`],
      [`${file}:4:13`, `${file}:4:30`],
    ];
    expect(result.gotos).toEqual([`${file}:4:13`, `${file}:2:8`, `${file}:3:9`, `${file}:1:4`]);
    expect(result.references).toEqual(sites.map((sites) => ({ sites, coverage: "complete" })));
    expect(result.renames).toEqual(sites.map((sites) => ({ sites, safe: true })));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("uses a Rust match-arm binding inside a let-else block", async () => {
  const root = await mkTmpDir("cg-rust-let-else-pattern-");
  try {
    const source = [
      "fn run(x: Option<i32>, input: Option<i32>) -> i32 {",
      "    let Some(x) = x else {",
      "        return match input {",
      "            Some(x) => x,",
      "            None => x.unwrap_or(0),",
      "        };",
      "    };",
      "    x",
      "}",
      "",
    ].join("\n");
    await fs.writeFile(path.join(root, file), source);
    const index = await buildProjectIndex(root, coldOptions);
    const result = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [
        { file, line: 2, token: "x else" },
        { file, line: 4, token: "x", occurrence: 2 },
        { file, line: 5, token: "x" },
        { file, line: 8, token: "x" },
      ],
      declarations: [
        { file, line: 1, token: "x" },
        { file, line: 4, token: "x" },
      ],
      rename: true,
    });
    const sites = [
      [`${file}:1:8`, `${file}:2:19`, `${file}:5:21`],
      [`${file}:4:18`, `${file}:4:24`],
    ];
    expect(result.gotos).toEqual([`${file}:1:8`, `${file}:4:18`, `${file}:1:8`, `${file}:2:14`]);
    expect(result.references).toEqual(sites.map((sites) => ({ sites, coverage: "complete" })));
    expect(result.renames).toEqual(sites.map((sites) => ({ sites, safe: true })));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("uses a match-arm binding rather than a same-named Rust macro in a let initializer", async () => {
  const root = await mkTmpDir("cg-rust-enclosing-pattern-");
  try {
    const source = [
      "macro_rules! ext { () => { 0usize }; }",
      "fn run(input: Option<String>) -> usize {",
      "    match input {",
      "        Some(ref ext) => {",
      "            let ext = ext.len();",
      "            ext",
      "        }",
      "        None => ext!(),",
      "    }",
      "}",
      "",
    ].join("\n");
    await fs.writeFile(path.join(root, file), source);
    const index = await buildProjectIndex(root, coldOptions);
    const result = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [
        { file, line: 5, token: "ext.len" },
        { file, line: 6, token: "ext" },
        { file, line: 8, token: "ext" },
      ],
      declarations: [1, 5, 4].map((line) => ({ file, line, token: "ext" })),
      rename: true,
    });
    const sites = [
      [`${file}:1:14`, `${file}:8:17`],
      [`${file}:5:17`, `${file}:6:13`],
      [`${file}:4:18`, `${file}:5:23`],
    ];
    expect(result.gotos).toEqual([`${file}:4:18`, `${file}:5:17`, `${file}:1:14`]);
    expect(result.references).toEqual(sites.map((sites) => ({ sites, coverage: "complete" })));
    expect(result.renames).toEqual(sites.map((sites) => ({ sites, safe: true })));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each([
  { clause: "for x in x.iter()", input: "x.iter()", binding: null },
  { clause: "for (_index, x) in x.iter().enumerate()", input: "x.iter().enumerate()", binding: null },
  { clause: "if let Some(x) = x.iter().next()", input: "x.iter().next()", binding: 17 },
  { clause: "while let Some(x) = x.iter().next()", input: "x.iter().next()", binding: 20 },
])("uses only a proven Rust binding for the pattern in $clause", async ({ clause, input, binding }) => {
  const bodyStart = `    ${clause} {`;
  const root = await mkTmpDir("cg-rust-enclosing-pattern-");
  try {
    const source = [
      "fn run(x: &[String]) -> usize {",
      bodyStart,
      "        let x = x.len();",
      "        return x;",
      "    }",
      "    x.len()",
      "}",
      "",
    ].join("\n");
    await fs.writeFile(path.join(root, file), source);
    const index = await buildProjectIndex(root, coldOptions);
    const result = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [
        { file, line: 2, token: input },
        { file, line: 3, token: "x.len" },
        { file, line: 4, token: "x" },
        { file, line: 6, token: "x" },
      ],
      declarations: [1, 3, ...(binding === null ? [] : [2])].map((line) => ({ file, line, token: "x" })),
      rename: true,
    });
    const parameter = `${file}:1:8`;
    const local = `${file}:3:13`;
    const visible = [parameter, `${file}:2:${bodyStart.indexOf(input) + 1}`, `${file}:6:5`];
    if (binding !== null) {
      const pattern = `${file}:2:${binding}`;
      const sites = [visible, [local, `${file}:4:16`], [pattern, `${file}:3:17`]];
      expect(result.gotos).toEqual([parameter, pattern, local, parameter]);
      expect(result.references).toEqual(sites.map((sites) => ({ sites, coverage: "complete" })));
      expect(result.renames).toEqual(sites.map((sites) => ({ sites, safe: true })));
      return;
    }
    const excluded = [`${file}:3:17`];
    expect(result.gotos).toEqual([parameter, "not_found", local, parameter]);
    expect(result.references[0]).toMatchObject({ sites: expect.arrayContaining(visible), coverage: "partial" });
    expect(result.references[0]).not.toMatchObject({ sites: expect.arrayContaining(excluded) });
    expect(result.renames[0]).toMatchObject({ sites: expect.arrayContaining(visible), safe: false });
    expect(result.renames[0]).not.toMatchObject({ sites: expect.arrayContaining(excluded) });
    expect(result.references[1]).toEqual({ sites: [local, `${file}:4:16`], coverage: "partial" });
    expect(result.renames[1]).toEqual({ sites: [local, `${file}:4:16`], safe: false });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each(["memory", "disk"] as const)("limits a Rust for pattern to its body (%s)", async (cache) => {
  const root = await mkTmpDir("cg-rust-for-in-initializer-");
  const cacheDir = await mkTmpDir("cg-rust-for-in-initializer-cache-");
  const options = { ...coldOptions, cache, cacheDir };
  const sourceFile = path.join(root, file);
  const answers = async (index: ProjectIndex) =>
    await probeAnswers(root, await snapshotOf(root, index), {
      uses: [
        { file, line: 4, token: "x.iter" },
        { file, line: 5, token: "x.len" },
        { file, line: 7, token: "x.len" },
        { file, line: 9, token: "x" },
      ],
      declarations: [1, 2].map((line) => ({ file, line, token: "x" })),
      rename: true,
    });
  try {
    const parameter = `${file}:1:8`;
    const local = `${file}:2:9`;
    const shadowed = `${file}:5:20`;
    for (const pattern of ["x", "item", "x"]) {
      await fs.writeFile(
        sourceFile,
        [
          "fn run(x: &[String]) -> usize {",
          "    let x = {",
          "        let mut sum = 0;",
          `        for ${pattern} in x.iter() {`,
          "            sum += x.len();",
          "        }",
          "        sum + x.len()",
          "    };",
          "    x",
          "}",
          "",
        ].join("\n"),
      );
      const result = await answers(await buildProjectIndex(root, coldOptions));
      const shadows = pattern === "x";
      expect(result.gotos, pattern).toEqual([parameter, shadows ? "not_found" : parameter, parameter, local]);
      const sites = shadows ? expect.not.arrayContaining([shadowed]) : expect.arrayContaining([shadowed]);
      expect(result.references[0], pattern).toMatchObject({ sites, coverage: shadows ? "partial" : "complete" });
      expect(result.renames[0], pattern).toMatchObject({ sites, safe: !shadows });
      if (shadows) {
        const patternDeclaration = expect.arrayContaining([`${file}:4:13`]);
        expect(result.references[0], pattern).not.toMatchObject({ sites: patternDeclaration });
        expect(result.renames[0], pattern).not.toMatchObject({ sites: patternDeclaration });
      }
      expect(await answers(await buildProjectIndexIncremental(root, options)), pattern).toEqual(result);
      if (cache === "disk") {
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
        expect(await answers(await buildProjectIndex(root, options)), `reopened ${pattern}`).toEqual(result);
      }
    }
  } finally {
    if (cache === "disk") closeDiskCacheDatabase(root, options);
    clearMemoryCache();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

it("omits the shadowed Rust receiver call but keeps the call after the pattern body", async () => {
  const root = await mkTmpDir("cg-rust-let-pattern-call-");
  try {
    const source = [
      "struct Input;",
      "impl Input { fn step(self) -> Output { Output } }",
      "struct Output;",
      "impl Output { fn step(self) -> Input { Input } }",
      "fn run(slot: Input, output: Option<Output>) -> Output {",
      "    if let Some(slot) = output {",
      "        let slot: Input = slot.step();",
      "        return Output;",
      "    }",
      "    slot.step()",
      "}",
      "",
    ].join("\n");
    await fs.writeFile(path.join(root, file), source);
    const index = await buildProjectIndex(root, coldOptions);
    const { symbolGraph } = await snapshotOf(root, index);
    const caller = await goToDefinition(index, await requestAt(root, { file, line: 5, token: "run" }));
    const callee = await goToDefinition(index, await requestAt(root, { file, line: 2, token: "step" }));
    if (caller.status !== "ok" || callee.status !== "ok") throw new Error("Missing graph fixture declarations");
    const calls = symbolGraph.edges.filter((edge) => edge.label === "calls");
    expect(calls.map((edge) => [edge.from, edge.to, edge.site?.range.start.line])).toEqual([
      [defNodeId(caller.definition), defNodeId(callee.definition), 10],
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("keeps a Rust closure parameter visible inside a shadowing let initializer", async () => {
  const root = await mkTmpDir("cg-rust-let-closure-param-");
  try {
    const source = ["fn run(x: Option<i32>) -> Option<i32> {", "    let x = x.map(|x| x + 1);", "    x", "}", ""];
    await fs.writeFile(path.join(root, file), source.join("\n"));
    const index = await buildProjectIndex(root, coldOptions);
    const result = await probeAnswers(root, await snapshotOf(root, index), {
      uses: [
        { file, line: 2, token: "x.map" },
        { file, line: 2, token: "x + 1" },
        { file, line: 3, token: "x" },
      ],
      declarations: [
        { file, line: 1, token: "x" },
        { file, line: 2, token: "x" },
        { file, line: 2, token: "x|" },
      ],
      rename: true,
    });
    const [parameter, local, closure] = [`${file}:1:8`, `${file}:2:9`, `${file}:2:20`];
    const sites = [
      [parameter, `${file}:2:13`],
      [local, `${file}:3:5`],
      [closure, `${file}:2:23`],
    ];
    expect(result.gotos).toEqual([parameter, closure, local]);
    expect(result.references).toEqual(sites.map((sites) => ({ sites, coverage: "complete" })));
    expect(result.renames).toEqual(sites.map((sites) => ({ sites, safe: true })));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it("keeps exact references before and after Rust patterns take effect", async () => {
  const root = await mkTmpDir("cg-rust-let-references-");
  try {
    const witness = new URL("./edge-corpus/rust/let-initializer/reads.rs", import.meta.url);
    const source = await fs.readFile(witness, "utf8");
    const sourceFile = path.join(root, file);
    await fs.writeFile(sourceFile, source);
    const index = await buildProjectIndex(root, coldOptions);
    const lines = source.split("\n");
    const cases = [
      ["x", 1, 3],
      ["x", 2, 4],
      ["s", 7, 9],
      ["s", 8, 10],
      ["x", 13, 15, 16],
      ["x", 14, 18],
      ["x", 21, 24],
      ["x", 22, 27],
      ["x", 23, 25],
      ["value", 30, 32],
      ["value", 31, 33],
      ["x", 40, 42],
      ["x", 41, 43],
    ] as const;
    for (const [name, declaration, ...reads] of cases) {
      const positions = [declaration, ...reads].map((line) => ({ line, column: lines[line - 1]!.indexOf(name) + 1 }));
      const result = await findReferences(index, { file: sourceFile, ...positions[0]! });
      if (result.status !== "ok") throw new Error(`Missing references at line ${declaration}`);
      expect(result.referenceCoverage.state, `line ${declaration}`).toBe("complete");
      expect(
        result.references.map(({ range }) => [range.start.line, range.start.column]),
        `line ${declaration}`,
      ).toEqual(positions.map(({ line, column }) => [line, column]));
    }
    const shorthandPost = await goToDefinition(index, { file: sourceFile, line: 43, column: 5 });
    expect(shorthandPost).toMatchObject({ status: "ok", definition: { range: { start: { line: 41, column: 9 } } } });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
