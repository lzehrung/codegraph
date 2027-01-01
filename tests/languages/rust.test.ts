import {
  RUST_SELECTOR_NAMESPACE_SOURCES,
  RUST_QUALIFIED_ITEM_FIXTURE,
  RUST_RETURN_RECORD_FIXTURE,
  selectorSite,
  expectMemberSelectorGoto,
  expectRustSelectorNamespace,
  expectRustQualifiedItemGoto,
  expectMemberSelectorReferences,
  withMemberSelectorFixture,
} from "../helpers/member-selector-fixture.js";
import {
  expectRustBlockParentGlobTransitions,
  expectRustQualifiedTypeEdges,
} from "../helpers/rust-inline-module-fixture.js";
import { isInRust } from "../helpers/engine.js";
import {
  RUST_PARENT_PATHS,
  RUST_SUPER_IMPORTER,
  rustSuperAnswers,
  rustSuperSources,
} from "../helpers/rust-super-import-fixture.js";
import {
  eachIndexMode,
  expectGoto,
  expectReferences,
  placeOf,
  withBatch3Fixture,
} from "../helpers/csharp-java-batch3-fixture.js";
import { expectReferenceDoubt, expectRenameDoubt } from "../helpers/coverage-witness.js";
import { execFileSync } from "node:child_process";
import fsp, { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { describeTypeParameterReceiverRows } from "../helpers/type-parameter-receiver-fixture.js";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { collectImportsForFile } from "../../src/indexer.js";
import { parseRustImportStatements } from "../../src/languages/import-statement-parsers.js";
import {
  extractRustModPathAttribute,
  resolveRustImportPath,
  takeTrailingRustAttributes,
} from "../../src/util/resolution/rust.js";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { isSymlinkUnavailable } from "../helpers/filesystem.js";
import { LANG_CONFIGS } from "../../src/bootstrap/tree-sitter-languages.js";
import { chunkFile } from "../../src/chunking/chunk-file.js";
import { buildSymbolGraphDetailed } from "../../src/graphs/symbol-graph-detailed.js";
import { createAgentSession, type AgentSession } from "../../src/agent/session.js";
import { previewRenameWithSession } from "../../src/agent/rename-preview.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../../src/indexer/build-cache.js";
import {
  buildProjectIndex,
  collectGraph,
  findReferences,
  goToDefinition,
  resolveExport,
  type ProjectIndex,
} from "../../src/index.js";
import { collectLocalsAndExportsFromSource, parseFile } from "../../src/indexer.js";
import { fileIdentityKey, normalizePath } from "../../src/util/paths.js";
import { exportedNameOf } from "../helpers/narrow.js";
import { runLanguageTests } from "./runner.js";
import type { DependencyGraphExpectation, LanguageTestDefinition } from "./types.js";
import { WARM_BUILDS, probeAnswers, snapshotOf, warmMatchingCold, writeFiles } from "../helpers/warm-builds.js";
import { expectUnicodeSymbolRangeIdentity } from "./unicode-symbol-range.js";

const RUST_ENGINE = isInRust("rust");

function canCreateRustFileSymlink(): boolean {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cg-rust-path-symlink-probe-"));
  try {
    const target = path.join(dir, "target.rs");
    writeFileSync(target, "\n");
    symlinkSync(target, path.join(dir, "link.rs"), "file");
    return true;
  } catch (error) {
    if (isSymlinkUnavailable(error)) return false;
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function pathCaseFoldsOnFilesystem(filePath: string): Promise<boolean> {
  const base = path.basename(filePath);
  const flipped = [...base]
    .map((character) => (character === character.toLowerCase() ? character.toUpperCase() : character.toLowerCase()))
    .join("");
  if (flipped === base) return false;
  try {
    const original = await fsp.stat(filePath);
    const other = await fsp.stat(path.join(path.dirname(filePath), flipped));
    return original.dev === other.dev && original.ino === other.ino;
  } catch {
    return false;
  }
}

const SCOPED = [
  ["grouped-use-scoped.rs", "grouped_bar"],
  ["grouped-use-scoped.rs", "grouped_baz"],
  ["scoped-path-use.rs", "grouped_bar"],
] as const;
const OUTSIDE_SELF = SCOPED.map(([from, name]): DependencyGraphExpectation => {
  return { from, to: { type: "external", name: `self::grouped_targets::${name}` } };
});
const SELF_AS_NEIGHBOR = [...new Set(SCOPED.map(([from]) => from))].map((from): DependencyGraphExpectation => {
  return { from, to: { type: "file", path: "grouped_targets.rs" } };
});

const definition: LanguageTestDefinition = {
  id: "rust",
  samples: [
    {
      name: "chunks Rust structures",
      sourceFile: "rust.sample.rs",
      exactChunks: [
        { type: "misc", kind: "code", startLine: 1, endLine: 2 },
        { type: "struct", kind: "struct", name: "MyStruct", startLine: 3, endLine: 6 },
        { type: "impl", kind: "impl", name: "MyStruct", startLine: 7, endLine: 16 },
        // Functions in an impl are methods; one at file level or in a module stays a function.
        { type: "function", kind: "method", name: "new", startLine: 8, endLine: 11 },
        { type: "function", kind: "method", name: "method", startLine: 12, endLine: 16 },
        { type: "function", kind: "function", name: "function", startLine: 17, endLine: 20 },
        { type: "module", kind: "module", name: "my_mod", startLine: 21, endLine: 24 },
        { type: "function", kind: "function", name: "mod_function", startLine: 22, endLine: 24 },
      ],
    },
  ],
  parity: {
    sampleDir: "rust",
    exact: {
      dependencyGraph: [
        {
          from: "main.rs",
          to: { type: "file", path: "utils.rs" },
        },
        {
          from: "main.rs",
          to: { type: "file", path: "helpers.rs" },
        },
        {
          from: "grouped-use.rs",
          to: { type: "file", path: "grouped_targets.rs" },
        },
        // `self::` starts in the file itself, which declares no such module.
        ...(RUST_ENGINE ? OUTSIDE_SELF : SELF_AS_NEIGHBOR),
        {
          from: "aliased-use.rs",
          to: { type: "file", path: "utils.rs" },
        },
        {
          from: "aliased-use.rs",
          to: { type: "file", path: "helpers.rs" },
        },
        {
          from: "reexports.rs",
          to: { type: "file", path: "utils.rs" },
        },
        {
          from: "reexports.rs",
          to: { type: "file", path: "helpers.rs" },
        },
        {
          from: "nested.rs",
          to: { type: "file", path: "nested_service.rs" },
        },
        {
          from: "extern-crate.rs",
          to: { type: "file", path: "utils.rs" },
        },
        {
          from: "extern-crate.rs",
          to: { type: "external", name: "serde" },
        },
        {
          from: ".regressions/unicode_consumer.rs",
          to: { type: "file", path: ".regressions/unicode_def.rs" },
        },
      ],
      symbols: [
        {
          file: "models.rs",
          symbols: [
            { name: "Runner", kind: "class" },
            { name: "Mode", kind: "type" },
            { name: "Fast", kind: "variable" },
            { name: "Slow", kind: "variable" },
            { name: "Engine", kind: "class" },
            { name: "run", kind: "function" },
            { name: "run", kind: "function" },
          ],
        },
        {
          file: "reexports.rs",
          symbols: [
            { name: "build_engine", kind: "function" },
            ...(RUST_ENGINE
              ? [
                  { name: "helpers", kind: "type" as const },
                  { name: "utils", kind: "type" as const },
                ]
              : []),
          ],
        },
        {
          file: "nested_service.rs",
          symbols: [
            { name: "NestedRunner", kind: "class" },
            { name: "run", kind: "function" },
          ],
        },
        {
          file: ".regressions/macros.rs",
          symbols: [
            { name: "make_answer", kind: "function" },
            { name: "invoke", kind: "function" },
          ],
        },
      ],
      references: [
        {
          name: "tracks aliased Rust import references",
          file: "utils.rs",
          line: 1,
          column: 8,
          references: [
            { file: "utils.rs", line: 1 },
            { file: "main.rs", line: 4 },
            { file: "main.rs", line: 8 },
            { file: "aliased-use.rs", line: 5 },
            { file: "aliased-use.rs", line: 9 },
            { file: "extern-crate.rs", line: 4 },
            { file: "extern-crate.rs", line: 7 },
          ],
        },
        {
          name: "finds Rust macro definition and invocation references",
          file: ".regressions/macros.rs",
          line: 1,
          column: 14,
          references: [
            { file: ".regressions/macros.rs", line: 1 },
            { file: ".regressions/macros.rs", line: 6 },
          ],
        },
      ],
    },
    goToDefinition: [
      {
        name: "resolves grouped Rust use imports",
        file: "grouped-use.rs",
        line: 6,
        column: 5,
        expectedDefinition: {
          file: "grouped_targets.rs",
          line: 1,
        },
      },
      {
        name: "resolves the second member of a grouped Rust use import",
        file: "grouped-use.rs",
        line: 6,
        column: 21,
        expectedDefinition: {
          file: "grouped_targets.rs",
          line: 5,
        },
      },
      // rustc refuses these two samples (E0432): they import from a module that they do not declare.
      ...(RUST_ENGINE
        ? []
        : [
            {
              name: "resolves a grouped Rust use import with a scoped (self::) path",
              file: "grouped-use-scoped.rs",
              line: 4,
              column: 5,
              expectedDefinition: {
                file: "grouped_targets.rs",
                line: 1,
              },
            },
            {
              name: "resolves a non-grouped Rust use import with a multi-segment scoped path",
              file: "scoped-path-use.rs",
              line: 4,
              column: 5,
              expectedDefinition: {
                file: "grouped_targets.rs",
                line: 1,
              },
            },
            {
              name: "resolves an aliased member inside a grouped Rust use import",
              file: "grouped-use-scoped.rs",
              line: 4,
              column: 21,
              expectedDefinition: {
                file: "grouped_targets.rs",
                line: 5,
              },
            },
          ]),
      {
        name: "resolves aliased Rust imports",
        file: "aliased-use.rs",
        line: 9,
        column: 5,
        expectedDefinition: {
          file: "utils.rs",
          line: 1,
        },
      },
      {
        name: "resolves a Rust macro invocation",
        file: ".regressions/macros.rs",
        line: 6,
        column: 5,
        expectedDefinition: {
          file: ".regressions/macros.rs",
          line: 1,
        },
      },
    ],
  },
};

runLanguageTests(definition);

describe("Rust type aliases, associated types, and trait signatures", () => {
  it("indexes pub type aliases, associated types, and declaration-only trait methods", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-missing-decls-"));
    const file = path.join(root, "example.rs");
    const source = `pub type Alias = Vec<u8>;
pub trait Runner {
    type Assoc;
    fn required(&self) -> u32;
    fn defaulted(&self) -> u32 { 1 }
}
`;
    try {
      await writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const mod = [...index.byFile.values()][0]!;
      const locals = mod.locals.map((local) => `${local.kind}:${local.localName}`);
      const exports = mod.exports.flatMap((entry) =>
        entry.type === "local" ? [`${entry.target.kind}:${entry.exportedAs}`] : [],
      );
      expect(locals).toEqual(
        expect.arrayContaining(["type:Alias", "class:Runner", "type:Assoc", "function:required", "function:defaulted"]),
      );
      expect(exports).toEqual(
        expect.arrayContaining(["type:Alias", "class:Runner", "type:Assoc", "function:required", "function:defaulted"]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Rust macro_rules! structure", () => {
  it("chunks macro definitions from the dedicated fixture", async () => {
    const source = await readFile("tests/samples/rust/.regressions/macros.rs", "utf8");
    const chunks = chunkFile({
      language: LANG_CONFIGS.rust!,
      source,
      filePath: "macros.rs",
      minTokens: 1,
      maxTokens: 1_000,
      tokenizer: (text) => text.trim().split(/\s+/).filter(Boolean).length,
    });

    expect(chunks).toContainEqual(expect.objectContaining({ type: "macro", name: "make_answer" }));
  });

  it("resolves a macro invocation to its macro_rules! declaration without a graph call edge", async () => {
    const source =
      "macro_rules! make_answer {\n    () => { 42 };\n}\n\npub fn invoke() -> i32 {\n    make_answer!()\n}\n";
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-macro-invoke-"));
    try {
      await writeFile(path.join(root, "lib.rs"), source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      // A macro invocation names the macro, not a function call: goto answers with the
      // macro_rules! declaration, and the detailed graph records no calls edge for it.
      const goto = await goToDefinition(index, {
        file: path.join(root, "lib.rs"),
        line: 6,
        column: source.split("\n")[5]!.indexOf("make_answer") + 1,
      });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") {
        expect(goto.definition.localName).toBe("make_answer");
        expect(goto.definition.range.start.line).toBe(1);
      }

      const references = await findReferences(index, {
        file: path.join(root, "lib.rs"),
        line: 1,
        column: source.split("\n")[0]!.indexOf("make_answer") + 1,
      });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        expect(
          references.references.some(
            (reference) =>
              fileIdentityKey(reference.file) === fileIdentityKey(path.join(root, "lib.rs")) &&
              reference.range.start.line === 6,
          ),
        ).toBe(true);
      }

      const graph = await buildSymbolGraphDetailed(index);
      const invoke = [...graph.nodes.values()].find((node) => node.name === "invoke");
      expect(invoke).toBeDefined();
      expect(graph.edges.filter((edge) => edge.label === "calls" && edge.from === invoke?.id)).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Rust explicit method receivers", () => {
  it("resolves trait default methods after inherent implementations, not decoy methods", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-trait-default-"));
    const file = path.join(root, "main.rs");
    const source = [
      "trait Greet { fn run(&self) -> i32 { 1 } }",
      "struct Decoy; impl Decoy { fn run(&self) -> i32 { -1 } }",
      "struct Derived; impl Greet for Derived {}",
      "fn call_derived() -> i32 { let d = Derived; d.run() }",
      "fn main() {}",
    ].join("\n");
    try {
      await writeFile(file, source);
      const index = await buildProjectIndex(root, { cache: "off" });
      const result = await goToDefinition(index, { file, line: 4, column: source.split("\n")[3]!.indexOf("run") + 1 });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(file));
        expect(result.definition.range.start.line).toBe(1);
        expect(result.definition.range.start.line).not.toBe(2);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a qualified call through an imported module without selecting another module", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-module-call-"));
    const src = path.join(root, "src");
    const use = path.join(src, "consumer.rs");
    const calc = path.join(src, "calc.rs");
    const decoy = path.join(src, "decoy.rs");
    try {
      await mkdir(src, { recursive: true });
      await Promise.all([
        writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "module-call"\nversion = "0.1.0"\n'),
        writeFile(path.join(src, "main.rs"), "fn main() {}\n"),
        writeFile(path.join(src, "lib.rs"), "pub mod calc; pub mod decoy; pub mod consumer;\n"),
        writeFile(calc, "pub fn add(a: i32, b: i32) -> i32 { a + b }\n"),
        writeFile(decoy, "pub fn add(a: i32, b: i32) -> i32 { -1 }\n"),
        writeFile(use, "use crate::calc;\npub fn sum_pair() -> i32 { calc::add(1, 2) }\n"),
      ]);
      const index = await buildProjectIndex(root, { cache: "off" });
      const result = await goToDefinition(index, { file: use, line: 2, column: 35 });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(calc));
        expect(fileIdentityKey(result.definition.file)).not.toBe(fileIdentityKey(decoy));
      }
      const graph = await buildSymbolGraphDetailed(index);
      const caller = [...graph.nodes.values()].find(
        (node) => node.name === "sum_pair" && fileIdentityKey(node.file) === fileIdentityKey(use),
      );
      const targets = graph.edges
        .filter((edge) => edge.from === caller?.id && edge.label === "calls")
        .map((edge) => graph.nodes.get(edge.to));
      expect(
        targets.some((target) => target?.name === "add" && fileIdentityKey(target.file) === fileIdentityKey(calc)),
      ).toBe(true);
      expect(targets.some((target) => target && fileIdentityKey(target.file) === fileIdentityKey(decoy))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves self and Self calls without lexically resolving a bare impl method", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-member-navigation-"));
    const file = path.join(root, "example.rs");
    const source = `struct Example;
impl Example {
    fn helper(&self) {}
    fn run(&self) {
        self.helper();
        Self::helper(self);
        helper();
    }
}
`;

    try {
      await writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });

      for (const [line, column] of [
        [5, 14],
        [6, 15],
      ]) {
        const result = await goToDefinition(index, { file, line, column });
        expect(result.status).toBe("ok");
        if (result.status === "ok") expect(result.definition.range.start.line).toBe(3);
      }

      const bareCall = await goToDefinition(index, { file, line: 7, column: 9 });
      expect(bareCall.status).toBe("not_found");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Rust method reference boundaries", () => {
  const manifest = '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n';
  const file = "src/main.rs";
  const repoFile = "src/repo.rs";
  const def = { file: repoFile, line: 3, token: "save" };
  const trait = { file: repoFile, line: 5, token: "read" };
  const repo = [
    "pub struct Repo;",
    "impl Repo {",
    "    pub fn save(&self) -> i32 { 1 }",
    "}",
    "pub trait Read { fn read(&self) -> i32; }",
    "impl Read for Repo { fn read(&self) -> i32 { 2 } }",
    "",
  ].join("\n");
  const direct = "mod repo;\nuse repo::{Read, Repo};\nfn direct(r: &Repo) -> i32 { r.save() }\n";
  const deref = [
    "struct Wrap(Repo);",
    "impl std::ops::Deref for Wrap { type Target = Repo; fn deref(&self) -> &Repo { &self.0 } }",
    "fn wrapped(w: &Wrap) -> i32 { w.save() + w.read() }",
    "",
  ].join("\n");

  it("resolves field reads separately from calls to the same-named method", async () => {
    const sources = {
      "Cargo.toml": manifest,
      [file]: [
        "struct Main { repo: fn() -> i32 }",
        "impl Main {",
        "    fn repo(&self) -> i32 { 2 }",
        "    fn run(&self) -> i32 { (self.repo)() + self.repo() }",
        "    fn get(&self) -> fn() -> i32 { self.repo }",
        "}",
        "fn main() {}",
        "",
      ].join("\n"),
    };
    const method = { file, line: 3, token: "repo" };
    const fieldDeclaration = { file, line: 1, token: "repo" };
    const field = { file, line: 4, token: "repo" };
    const call = { ...field, nth: 2 };
    await withBatch3Fixture("cg-rust-field-vs-method-", sources, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        await expectGoto(fixture, index, field, fieldDeclaration);
        await expectGoto(fixture, index, { ...field, line: 5 }, fieldDeclaration);
        await expectGoto(fixture, index, call, method);
        await expectReferences(fixture, index, method, [method, call], "complete");
        await expectReferences(
          fixture,
          index,
          fieldDeclaration,
          [fieldDeclaration, field, { ...field, line: 5 }],
          "complete",
        );
        const answer = await probeAnswers(fixture.root, await snapshotOf(fixture.root, index), {
          uses: [],
          declarations: [method],
          rename: true,
        });
        const column = placeOf(sources, call).column;
        const declarationColumn = placeOf(sources, method).column;
        expect(answer.calls).toEqual([`${file}:run -> ${file}:repo @${file}:4:${column}`]);
        expect(answer.renames).toEqual([
          { safe: true, sites: [`${file}:3:${declarationColumn}`, `${file}:4:${column}`] },
        ]);
      }),
    );
  });

  it("checks a field printed by assert_eq and an associated call in its argument", async () => {
    const sources = {
      "Cargo.toml": manifest,
      [file]: [
        "#[derive(Debug, PartialEq)] struct State { count: i32 }",
        "impl State { fn new() -> Self { State { count: 1 } } }",
        "fn main() { assert_eq!(State::new(), State { count: 1 }); }",
      ].join("\n"),
    };
    const field = { file, line: 1, token: "count" };
    const method = { file, line: 2, token: "new" };
    await withBatch3Fixture("cg-rust-macro-members-", sources, async (fixture) => {
      const index = await buildProjectIndex(fixture.root, { cache: "off" });
      const fieldSites = [field, { ...field, line: 2 }];
      const methodSites = [method];
      if (RUST_ENGINE) {
        fieldSites.push({ ...field, line: 3 });
        methodSites.push({ ...method, line: 3 });
      }
      const coverage = RUST_ENGINE ? "complete" : "partial";
      await expectReferences(fixture, index, field, fieldSites, coverage);
      await expectReferences(fixture, index, method, methodSites, coverage);
      const result = await probeAnswers(fixture.root, await snapshotOf(fixture.root, index), {
        uses: [],
        declarations: [field, method],
        rename: true,
      });
      expect(result.renames).toEqual([
        expect.objectContaining({ safe: RUST_ENGINE }),
        expect.objectContaining({ safe: RUST_ENGINE }),
      ]);
      if (RUST_ENGINE) {
        expect(result.renames[0]).toMatchObject({ sites: [`${file}:1:44`, `${file}:2:41`, `${file}:3:46`] });
      }
    });
  });

  it("tracks Debug variant edits through readable assertion and matches arguments", async () => {
    const sources = {
      "Cargo.toml": manifest,
      [file]: [
        "#[derive(Debug, PartialEq)] enum Mode { Files, Types }",
        "#[derive(Debug, PartialEq)] enum Kind { Solo }",
        "fn pick() -> Mode { Mode::Files }",
        "fn main() { assert_eq!(pick(), Mode::Files); assert!(matches!(pick(), Mode::Types)); let _ = Kind::Solo; }",
      ].join("\n"),
    };
    const files = { file, line: 1, token: "Files" };
    const types = { file, line: 1, token: "Types" };
    const solo = { file, line: 2, token: "Solo" };
    await withBatch3Fixture("cg-rust-macro-variants-", sources, async (fixture) => {
      const index = await buildProjectIndex(fixture.root, { cache: "off" });
      const fileSites = [files, { ...files, line: 3 }];
      if (RUST_ENGINE) fileSites.push({ ...files, line: 4 });
      await expectReferences(fixture, index, files, fileSites, RUST_ENGINE ? "complete" : "partial");
      const typeSites = RUST_ENGINE ? [types, { ...types, line: 4 }] : [types];
      await expectReferences(fixture, index, types, typeSites, RUST_ENGINE ? "complete" : "partial");
      await expectReferences(fixture, index, solo, [solo, { file, line: 4, token: "Solo" }], "complete");
      const result = await probeAnswers(fixture.root, await snapshotOf(fixture.root, index), {
        uses: [],
        declarations: [files, types, solo],
        rename: true,
      });
      expect(result.renames).toEqual([
        expect.objectContaining({ safe: RUST_ENGINE }),
        expect.objectContaining({ safe: RUST_ENGINE }),
        expect.objectContaining({ safe: true }),
      ]);
      if (RUST_ENGINE) {
        expect(result.renames[0]).toMatchObject({ sites: [`${file}:1:41`, `${file}:3:27`, `${file}:4:38`] });
        expect(result.renames[1]).toMatchObject({ sites: [`${file}:1:48`, `${file}:4:77`] });
      }
    });
  });

  it("keeps a method name passed through raw macro tokens unsafe to rename", async () => {
    const sources = {
      "Cargo.toml": manifest,
      [file]: [
        "struct Glob;",
        "impl Glob { fn prefix(&self) -> i32 { 1 } fn suffix(&self) -> i32 { 2 } fn infix(&self) -> i32 { 3 } }",
        "macro_rules! extract { ($which:ident) => { Glob.$which() }; }",
        "macro_rules! suffix { () => { extract!(suffix) }; }",
        "macro_rules! middle { () => { extract!(infix) }; }",
        "fn run(g: &Glob) -> i32 { g.prefix() + suffix!() + middle!() }",
      ].join("\n"),
    };
    const prefix = { file, line: 2, token: "prefix" };
    const suffix = { file, line: 2, token: "suffix" };
    const infix = { file, line: 2, token: "infix" };
    await withBatch3Fixture("cg-rust-macro-method-names-", sources, async (fixture) => {
      const index = await buildProjectIndex(fixture.root, { cache: "off" });
      await expectReferences(fixture, index, prefix, [prefix, { file, line: 6, token: "prefix" }], "complete");
      // A macro of the same name resolves the token elsewhere, and still cannot prove it is not the method.
      await expectReferences(fixture, index, suffix, [suffix], "partial");
      await expectReferences(fixture, index, infix, [infix], "partial");
      const result = await probeAnswers(fixture.root, await snapshotOf(fixture.root, index), {
        uses: [],
        declarations: [prefix, suffix, infix],
        rename: true,
      });
      expect(result.renames).toEqual([
        expect.objectContaining({ safe: true }),
        expect.objectContaining({ safe: false }),
        expect.objectContaining({ safe: false }),
      ]);
    });
  });

  it("keeps an unplaced module path partial without counting a same-named field", async () => {
    const sources = {
      "Cargo.toml": manifest,
      [file]: "mod metrics;\nmod consumer;\nmod idle;\nuse metrics::Stats;\nfn main() {}\n",
      "src/metrics.rs": "pub struct Stats;\n",
      "src/consumer.rs": [
        "use crate::metrics::Stats;",
        "struct Holder { idle: usize }",
        "fn read(h: &Holder) -> usize { h.idle }",
        "",
      ].join("\n"),
      "src/idle.rs": "",
    };
    const metrics = { file, line: 1, token: "metrics" };
    const idle = { file, line: 3, token: "idle" };
    await withBatch3Fixture("cg-rust-module-reference-", sources, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const paths = [metrics, { ...metrics, line: 4 }];
        if (RUST_ENGINE) paths.push({ ...metrics, file: "src/consumer.rs" });
        await expectReferences(fixture, index, metrics, paths, "partial");
        await expectReferences(fixture, index, idle, [idle], RUST_ENGINE ? "partial" : "complete");
      }),
    );
  });
});

describe("Rust Unicode symbol ranges (C11)", () => {
  it("publishes a UTF-16 string index for a function name preceded by multibyte text", async () => {
    await expectUnicodeSymbolRangeIdentity({
      fileName: "widget.rs",
      source: "// café ☕ prüfung\n/* über */ fn créer() -> i32 {\n\t1\n}\n",
      symbolName: "créer",
    });
  });
});

describe("Rust nested grouped use and path attributes", () => {

  it("keeps distinct conditional path modules and ignores module tokens inside attributes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-conditional-paths-"));
    const src = path.join(root, "src");
    const lib = path.join(src, "lib.rs");
    const unix = path.join(src, "unix.rs");
    const windows = path.join(src, "windows.rs");
    try {
      await mkdir(src, { recursive: true });
      await writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "conditional-paths"\nversion = "0.1.0"\n');
      await writeFile(
        lib,
        ['#[cfg(unix)] #[path = "unix.rs"] mod platform;', '#[cfg(windows)] #[path = "windows.rs"] mod platform;'].join(
          "\n",
        ),
      );
      await writeFile(unix, "pub const UNIX: bool = true;\n");
      await writeFile(windows, "pub const WINDOWS: bool = true;\n");

      const bindings = await collectImportsForFile(lib, root);
      expect(bindings.map((entry) => entry.resolved).sort()).toEqual(
        [unix, windows].map((file) => file.replace(/\\/g, "/")).sort(),
      );

      const graph = await collectGraph(root, [lib, unix, windows]);
      const targets = graph.edges
        .filter((edge) => edge.from === lib.replace(/\\/g, "/") && edge.to.type === "file")
        .map((edge) => path.basename(edge.to.type === "file" ? edge.to.path : ""))
        .sort();
      expect(targets).toEqual(["unix.rs", "windows.rs"]);

      await writeFile(lib, "#[my_attr(mod hidden;)] fn f() {}\n");
      expect(await collectImportsForFile(lib, root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves #[path] modules to the attributed file instead of the conventional name", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-path-attr-"));
    const src = path.join(root, "src");
    await mkdir(src, { recursive: true });
    await writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "path-attr"\nversion = "0.1.0"\n');
    await writeFile(
      path.join(src, "lib.rs"),
      '#[path = "custom.rs"]\nmod external;\n\npub fn consume() {\n    external::from_custom();\n}\n',
    );
    await writeFile(path.join(src, "custom.rs"), "pub fn from_custom() {}\n");
    await writeFile(path.join(src, "external.rs"), "pub fn from_external() {}\n");
    try {
      const imports = await collectImportsForFile(path.join(src, "lib.rs"), root);
      const external = imports.find((entry) => entry.kind === "namespace" && entry.localNS === "external");
      expect(external).toBeDefined();
      expect(typeof external?.resolved).toBe("string");
      if (typeof external?.resolved === "string") {
        expect(path.basename(external.resolved)).toBe("custom.rs");
        expect(path.basename(external.resolved)).not.toBe("external.rs");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a parent-declared #[path] module from a sibling consumer", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-path-parent-"));
    const src = path.join(root, "src");
    await mkdir(src, { recursive: true });
    await writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "path-parent"\nversion = "0.1.0"\n');
    await writeFile(path.join(src, "lib.rs"), '#[path = "custom.rs"]\nmod external;\npub mod consumer;\n');
    await writeFile(path.join(src, "custom.rs"), "pub struct Thing;\n");
    await writeFile(path.join(src, "external.rs"), "pub struct Decoy;\n");
    await writeFile(path.join(src, "consumer.rs"), "use crate::external::Thing;\n");
    try {
      const imports = await collectImportsForFile(path.join(src, "consumer.rs"), root);
      const thing = imports.find((entry) => entry.kind === "named" && entry.imported === "Thing");
      expect(thing).toBeDefined();
      expect(thing?.from).toBe("crate::external");
      expect(typeof thing?.resolved).toBe("string");
      if (typeof thing?.resolved === "string") {
        expect(path.basename(thing.resolved)).toBe("custom.rs");
        expect(path.basename(thing.resolved)).not.toBe("external.rs");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a nested parent-declared #[path] module through crate prefixes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-path-nested-"));
    const src = path.join(root, "src");
    await mkdir(path.join(src, "a"), { recursive: true });
    await writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "path-nested"\nversion = "0.1.0"\n');
    await writeFile(path.join(src, "lib.rs"), "mod a;\n");
    await writeFile(path.join(src, "a.rs"), '#[path = "custom.rs"]\nmod external;\n');
    await writeFile(path.join(src, "custom.rs"), "pub struct Thing;\n");
    await writeFile(path.join(src, "a", "external.rs"), "pub struct Decoy;\n");
    await writeFile(path.join(src, "consumer.rs"), "use crate::a::external::Thing;\n");
    try {
      const imports = await collectImportsForFile(path.join(src, "consumer.rs"), root);
      const thing = imports.find((entry) => entry.kind === "named" && entry.imported === "Thing");
      expect(thing).toBeDefined();
      expect(thing?.from).toBe("crate::a::external");
      expect(typeof thing?.resolved).toBe("string");
      if (typeof thing?.resolved === "string") {
        expect(path.basename(thing.resolved)).toBe("custom.rs");
        expect(path.basename(thing.resolved)).not.toBe("external.rs");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not let an importer #[path] override a crate or nested conventional module", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-path-importer-"));
    const src = path.join(root, "src");
    await mkdir(path.join(src, "a"), { recursive: true });
    await writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "path-importer"\nversion = "0.1.0"\n');
    await writeFile(path.join(src, "lib.rs"), "mod a;\npub mod consumer;\n");
    await writeFile(path.join(src, "a.rs"), "pub mod child;\n");
    await writeFile(path.join(src, "a", "child.rs"), "pub struct ChildThing;\n");
    await writeFile(path.join(src, "custom.rs"), "pub struct Thing;\n");
    await writeFile(path.join(src, "external.rs"), "pub struct Decoy;\n");
    await writeFile(
      path.join(src, "consumer.rs"),
      [
        "use crate::a::child::ChildThing;",
        '#[path = "custom.rs"]',
        "mod child;",
        '#[path = "custom.rs"]',
        "mod external;",
        "pub fn consume() {",
        "    let _c = ChildThing;",
        "}",
        "",
      ].join("\n"),
    );
    try {
      const consumer = path.join(src, "consumer.rs");
      const imports = await collectImportsForFile(consumer, root);
      const child = imports.find((entry) => entry.kind === "named" && entry.imported === "ChildThing");
      expect(child?.from).toBe("crate::a::child");
      expect(typeof child?.resolved).toBe("string");
      if (typeof child?.resolved === "string") {
        expect(path.basename(child.resolved)).toBe("child.rs");
        expect(path.basename(child.resolved)).not.toBe("custom.rs");
      }
      const index = await buildProjectIndex(root, { cache: "off" });
      const usage = "    let _c = ChildThing;";
      const gone = await goToDefinition(index, {
        file: consumer,
        line: 7,
        column: usage.indexOf("ChildThing") + 1,
      });
      expect(gone.status).toBe("ok");
      if (gone.status === "ok") {
        expect(path.basename(gone.definition.file)).toBe("child.rs");
        expect(path.basename(gone.definition.file)).not.toBe("custom.rs");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a parent-declared #[path] module through goto and references", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-path-nav-"));
    const src = path.join(root, "src");
    await mkdir(src, { recursive: true });
    await writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "path-nav"\nversion = "0.1.0"\n');
    await writeFile(path.join(src, "lib.rs"), '#[path = "custom.rs"]\nmod external;\npub mod consumer;\n');
    await writeFile(path.join(src, "custom.rs"), "pub struct Thing;\n");
    await writeFile(path.join(src, "external.rs"), "pub struct Decoy;\n");
    await writeFile(
      path.join(src, "consumer.rs"),
      ["use crate::external::Thing;", "pub fn consume() {", "    let _t = Thing;", "}", ""].join("\n"),
    );
    try {
      const custom = path.join(src, "custom.rs");
      const consumer = path.join(src, "consumer.rs");
      const index = await buildProjectIndex(root, { cache: "off" });
      const usage = "    let _t = Thing;";
      const gone = await goToDefinition(index, {
        file: consumer,
        line: 3,
        column: usage.indexOf("Thing") + 1,
      });
      expect(gone.status).toBe("ok");
      if (gone.status === "ok") {
        expect(path.basename(gone.definition.file)).toBe("custom.rs");
        expect(path.basename(gone.definition.file)).not.toBe("external.rs");
        expect(gone.definition.localName).toBe("Thing");
      }
      const refs = await findReferences(index, { file: custom, line: 1, column: 12 });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(refs.references.some((reference) => path.basename(reference.file) === "consumer.rs")).toBe(true);
        expect(refs.references.some((reference) => path.basename(reference.file) === "external.rs")).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not bind use statements inside macro_rules or macro invocation bodies", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-macro-import-"));
    const lib = path.join(root, "lib.rs");
    await writeFile(
      lib,
      [
        "macro_rules! shim {",
        "    () => {",
        "        use fake::Thing;",
        "        mod hidden;",
        "    };",
        "}",
        "shim! {",
        "    use also_fake::Other;",
        "}",
        "use live::Visible;",
        "",
      ].join("\n"),
    );
    try {
      const imports = await collectImportsForFile(lib, root);
      expect(imports.map((entry) => entry.from)).toEqual(["live"]);
      expect(
        imports.some((entry) => entry.from === "fake" || entry.from === "also_fake" || entry.from === "hidden"),
      ).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not take a #[path] attribute from a commented or string mod declaration", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-comment-mod-"));
    const src = path.join(root, "src");
    await mkdir(src, { recursive: true });
    await writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "comment-mod"\nversion = "0.1.0"\n');
    await writeFile(
      path.join(src, "lib.rs"),
      [
        "/*",
        '#[path = "commented.rs"]',
        "mod external;",
        "*/",
        'const TEXT: &str = r#"',
        '#[path = "commented.rs"]',
        "mod external;",
        '"#;',
        "mod external;",
        "",
      ].join("\n"),
    );
    await writeFile(path.join(src, "commented.rs"), "pub fn from_commented() {}\n");
    await writeFile(path.join(src, "external.rs"), "pub fn from_external() {}\n");
    try {
      const imports = await collectImportsForFile(path.join(src, "lib.rs"), root);
      const external = imports.find((entry) => entry.kind === "namespace" && entry.localNS === "external");
      expect(external).toBeDefined();
      expect(typeof external?.resolved).toBe("string");
      if (typeof external?.resolved === "string") {
        expect(path.basename(external.resolved)).toBe("external.rs");
        expect(path.basename(external.resolved)).not.toBe("commented.rs");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("binds grouped use members after interior comments", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-group-comments-"));
    const src = path.join(root, "src");
    await mkdir(src, { recursive: true });
    await writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "group-comments"\nversion = "0.1.0"\n');
    const lib = path.join(src, "lib.rs");
    await writeFile(
      lib,
      [
        "mod a;",
        "mod b;",
        "use crate::{",
        "    a::Thing, // keep",
        "    b::Other, /* outer /* inner */ still */",
        "};",
        "",
      ].join("\n"),
    );
    await writeFile(path.join(src, "a.rs"), "pub struct Thing;\n");
    await writeFile(path.join(src, "b.rs"), "pub struct Other;\n");
    try {
      const imports = await collectImportsForFile(lib, root);
      expect(imports).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "named", local: "Thing", imported: "Thing", from: "crate::a" }),
          expect.objectContaining({ kind: "named", local: "Other", imported: "Other", from: "crate::b" }),
        ]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("records nested grouped-use module edges without a sibling self or star use", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-nested-graph-"));
    const src = path.join(root, "src");
    await mkdir(path.join(src, "a"), { recursive: true });
    await writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "nested-graph"\nversion = "0.1.0"\n');
    const lib = path.join(src, "lib.rs");
    const aFile = path.join(src, "a.rs");
    const bFile = path.join(src, "a", "b.rs");
    await writeFile(lib, "mod a;\n\nuse crate::a::{b::{Thing\tas\nRenamed}, A};\n");
    await writeFile(aFile, "pub struct A;\n\npub mod b;\n");
    await writeFile(bFile, "pub struct Thing;\n");
    try {
      const files = [lib, aFile, bFile];
      const graph = await collectGraph(root, files);
      const fromLib = graph.edges.filter((edge) => path.basename(edge.from) === "lib.rs");
      const basenames = fromLib.flatMap((edge) => (edge.to.type === "file" ? [path.basename(edge.to.path)] : []));
      expect(basenames).toEqual(expect.arrayContaining(["a.rs", "b.rs"]));

      const imports = await collectImportsForFile(lib, root);
      expect(imports).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "named", local: "Renamed", imported: "Thing", from: "crate::a::b" }),
          expect.objectContaining({ kind: "named", local: "A", imported: "A", from: "crate::a" }),
        ]),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ignores fallback import text inside block comments and raw strings", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-import-trivia-"));
    const lib = path.join(root, "lib.rs");
    await writeFile(
      lib,
      [
        "/* outer",
        "use fake::Comment;",
        "/* nested */",
        "mod hidden;",
        "*/",
        'const TEXT: &str = r##"',
        "use fake::Literal;",
        '"##;',
        "use live::Visible;",
      ].join("\n"),
    );
    try {
      const imports = await collectImportsForFile(lib, root);
      expect(imports.map((entry) => entry.from)).toEqual(["live"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves #[path] modules when comments separate the attribute from the item", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-path-attr-comment-"));
    const src = path.join(root, "src");
    await mkdir(src, { recursive: true });
    await writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "path-attr-comment"\nversion = "0.1.0"\n');
    await writeFile(
      path.join(src, "lib.rs"),
      [
        '#[path = "custom.rs"] // pick custom',
        "mod same_line;",
        "",
        '#[path = "custom.rs"]',
        "// pick custom",
        "mod own_line;",
        "",
        '#[path = "custom.rs"] /* outer /* inner */ still */',
        "mod nested;",
        "",
      ].join("\n"),
    );
    await writeFile(path.join(src, "custom.rs"), "pub fn from_custom() {}\n");
    await writeFile(path.join(src, "same_line.rs"), "pub fn from_same_line() {}\n");
    await writeFile(path.join(src, "own_line.rs"), "pub fn from_own_line() {}\n");
    await writeFile(path.join(src, "nested.rs"), "pub fn from_nested() {}\n");
    try {
      const imports = await collectImportsForFile(path.join(src, "lib.rs"), root);
      for (const localNS of ["same_line", "own_line", "nested"]) {
        const binding = imports.find((entry) => entry.kind === "namespace" && entry.localNS === localNS);
        expect(binding).toBeDefined();
        expect(typeof binding?.resolved).toBe("string");
        if (typeof binding?.resolved === "string") {
          expect(path.basename(binding.resolved)).toBe("custom.rs");
          expect(path.basename(binding.resolved)).not.toBe(`${localNS}.rs`);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });nt += 1) offset = text.indexOf(token, offset + 1);
  if (offset < 0) throw new Error(`missing ${token} #${occurrence} on line ${line}`);
  return { file, line, column: offset + 1 };
}

function rustNamespacePositions(file: string, tokens: readonly RustToken[]) {
  return tokens
    .map((token) => {
      const site = rustNamespaceSite(file, token);
      return [site.line, site.column] as const;
    })
    .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
}

async function expectRustNamespaceGoto(index: ProjectIndex, file: string, token: RustToken, declaration: RustToken) {
  const answer = await goToDefinition(index, rustNamespaceSite(file, token));
  const label = `${token[0]}:${token[1]}#${token[2] ?? 0}`;
  expect(answer.status, label).toBe("ok");
  if (answer.status !== "ok") return;
  const target = rustNamespaceSite(file, declaration);
  expect([answer.definition.range.start.line, answer.definition.range.start.column], label).toEqual([
    target.line,
    target.column,
  ]);
}

async function expectRustNamespaceReferences(
  index: ProjectIndex,
  file: string,
  declaration: RustToken,
  reads: readonly RustToken[],
) {
  const refs = await findReferences(index, rustNamespaceSite(file, declaration));
  expect(refs.status, `${declaration[0]}:${declaration[1]}`).toBe("ok");
  if (refs.status !== "ok") return;
  expect(refs.referenceCoverage.state).toBe("complete");
  expect(
    refs.references
      .map((ref) => [ref.range.start.line, ref.range.start.column] as const)
      .sort((left, right) => left[0] - right[0] || left[1] - right[1]),
  ).toEqual(rustNamespacePositions(file, [declaration, ...reads]));
}

async function expectRustNamespaceRename(
  session: AgentSession,
  root: string,
  file: string,
  declaration: RustToken,
  reads: readonly RustToken[],
) {
  const origin = rustNamespaceSite(file, declaration);
  const preview = await previewRenameWithSession(session, {
    root,
    handle: `lib.rs:${origin.line}:${origin.column}`,
    newName: "renamed",
  });
  expect(preview.safe, `${declaration[0]}:${declaration[1]}`).toBe(true);
  expect(preview.unsafeSites).toEqual([]);
  expect(
    preview.edits
      .map((edit) => [edit.range.start.line, edit.range.start.column] as const)
      .sort((left, right) => left[0] - right[0] || left[1] - right[1]),
  ).toEqual(rustNamespacePositions(file, [declaration, ...reads]));
}

it.runIf(RUST_ENGINE)("finds nothing behind a module that a file does not declare", async () => {
  const root = path.resolve("tests/samples/rust");
  const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
  for (const [name, column] of [
    ["scoped-path-use.rs", 5],
    ["grouped-use-scoped.rs", 5],
    ["grouped-use-scoped.rs", 21],
  ] as const) {
    const answer = await goToDefinition(index, { file: path.join(root, name), line: 4, column });
    expect(answer.status, `${name}:4:${column}`).toBe("not_found");
  }
});

async function withRustReviewFixture(
  lines: readonly string[],
  run: (args: {
    root: string;
    file: string;
    index: ProjectIndex;
    session: AgentSession;
    site: (token: RustToken) => { file: string; line: number; column: number };
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-review-"));
  const file = path.join(root, "lib.rs");
  const source = `${lines.join("\n")}\n`;
  const site = ([line, token, occurrence = 0]: RustToken) => {
    const text = lines[line - 1] ?? "";
    let offset = -1;
    for (let count = 0; count <= occurrence; count += 1) offset = text.indexOf(token, offset + 1);
    if (offset < 0) throw new Error(`missing ${token} #${occurrence} on line ${line}`);
    return { file, line, column: offset + 1 };
  };
  try {
    await writeFile(file, source);
    const session = createAgentSession({ root, buildOptions: { cache: "off", threads: 1 } });
    try {
      const { index } = await session.loadProject();
      expect(index.byFile.get(fileIdentityKey(file))?.nativeOutcome).toBe("used");
      await run({ root, file, index, session, site });
    } finally {
      session.invalidate();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function expectRustReviewRenameCompiles(args: {
  root: string;
  file: string;
  session: AgentSession;
  declaration: { line: number; column: number };
  expected: readonly { line: number; column: number }[];
  doubt?: string;
}): Promise<void> {
  const { root, file, session, declaration, expected, doubt } = args;
  const preview = await previewRenameWithSession(session, {
    root,
    handle: `lib.rs:${declaration.line}:${declaration.column}`,
    newName: "Renamed",
  });
  if (doubt) expectRenameDoubt(preview, doubt);
  else {
    expect(preview.safe).toBe(true);
    expect(preview.unsafeSites).toEqual([]);
  }
  const positions = preview.edits
    .map((edit) => [edit.range.start.line, edit.range.start.column] as const)
    .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  expect(positions).toEqual(
    expected
      .map((position) => [position.line, position.column] as const)
      .sort((left, right) => left[0] - right[0] || left[1] - right[1]),
  );
  let renamed = await readFile(file, "utf8");
  for (const edit of [...preview.edits].sort((left, right) => right.range.start.index! - left.range.start.index!)) {
    expect(fileIdentityKey(path.resolve(root, edit.file))).toBe(fileIdentityKey(file));
    renamed = renamed.slice(0, edit.range.start.index) + edit.newText + renamed.slice(edit.range.end.index);
  }
  const oracle = await mkdtemp(path.join(os.tmpdir(), "cg-rust-rename-oracle-"));
  try {
    const sourceFile = path.join(oracle, "lib.rs");
    await writeFile(sourceFile, renamed);
    execFileSync(
      "rustc",
      [
        "--edition=2021",
        "--crate-type=lib",
        "--emit=metadata",
        "-A",
        "warnings",
        "-o",
        path.join(oracle, "renamed.rmeta"),
        sourceFile,
      ],
      { windowsHide: true },
    );
  } finally {
    await rm(oracle, { recursive: true, force: true });
  }
}

describe("Rust function-local items and re-export aliases", () => {

  it("does not add generic return types to same-named outer type references", async () => {
    const fixture = {
      language: "rust",
      file: "lib.rs",
      lines: [
        "#![allow(dead_code)]",
        "struct T;",
        "fn generic<T>(value: T) -> T { value }",
        "fn concrete() -> T { T }",
        "struct Wrap<T>(T);",
        "impl<T> Wrap<T> { fn get(&self) -> T { panic!() } }",
        "trait Factory<T> { fn get(&self) -> T { panic!() } }",
        "struct Caf\u00e9;",
        "fn unicode<Cafe\u0301>() -> Caf\u00e9 { panic!() }",
        "fn concrete_unicode() -> Caf\u00e9 { Caf\u00e9 }",
        "struct Widget;",
        "fn other<U>(_: U) -> Widget { Widget }",
      ],
      targets: [],
      members: [],
    } as const;
    await withMemberSelectorFixture(fixture, async (index, file, session, root) => {
      const site = (token: RustToken) => selectorSite(fixture, file, token);
      for (const token of [
        [3, "T", 2],
        [6, "T", 2],
        [7, "T", 1],
        [9, "Caf\u00e9"],
      ] as const) {
        const answer = await goToDefinition(index, site(token));
        if (RUST_ENGINE) {
          // Rust compares identifiers after NFC normalization. The decomposed
          // type parameter shadows the precomposed record in the return type.
          const parameter = site([token[0], token[0] === 9 ? "Cafe\u0301" : "T"]);
          expect(answer.status).toBe("ok");
          if (answer.status === "ok") {
            expect(answer.definition.range.start).toMatchObject({ line: parameter.line, column: parameter.column });
          }
        } else {
          expect(answer.status, `${token[0]}:${token[1]}`).toBe("not_found");
        }
      }
      for (const [declaration, excluded, included] of [
        [
          [2, "T"],
          [
            [3, "T", 2],
            [6, "T", 2],
            [7, "T", 1],
          ],
          [4, "T"],
        ],
        [[8, "Caf\u00e9"], [[9, "Caf\u00e9"]], [10, "Caf\u00e9"]],
      ] as const) {
        const refs = await findReferences(index, site(declaration));
        expect(refs.status).toBe("ok");
        if (refs.status !== "ok") continue;
        const positions = refs.references.map((ref) => [ref.range.start.line, ref.range.start.column]);
        for (const token of excluded) {
          const at = site(token);
          expect(positions).not.toContainEqual([at.line, at.column]);
        }
        const at = site(included);
        expect(positions).toContainEqual([at.line, at.column]);
      }
      const declaration = site([11, "Widget"]);
      const reads = [site([12, "Widget"]), site([12, "Widget", 1])];
      await expectRustReviewRenameCompiles({ root, file, session, declaration, expected: [declaration, ...reads] });
    });
  });

  it("keeps qualified types, associated types, and type parameters out of alias renames", async () => {
    const lines = [
      "#![allow(dead_code, unused_variables, non_camel_case_types)]",
      "use std::{fmt, io};",
      "type Result<T, E = io::Error> = std::result::Result<T, E>;",
      "fn std_result() -> std::result::Result<(), io::Error> { Ok(()) }",
      "fn io_result() -> io::Result<()> { Ok(()) }",
      "fn fmt_result() -> fmt::Result { Ok(()) }",
      "type Output = u8;",
      "trait Shape { type Output; fn get(&self) -> Self::Output; }",
      "struct Object;",
      "impl Shape for Object { type Output = u16; fn get(&self) -> <Self as Shape>::Output { 1 } }",
      "fn output<T: Shape>(value: T) -> T::Output { value.get() }",
      "fn qualified<T: Shape>(value: T) -> <T as Shape>::Output { value.get() }",
      "type T = u8;",
      "fn generic<T>(value: T) -> T { value }",
    ];
    await withRustReviewFixture(lines, async ({ root, file, index, session, site }) => {
      for (const [declaration, witness, uses] of [
        [
          [3, "Result"],
          "lib.rs:3:46",
          [
            [3, "Result", 1],
            [4, "Result"],
            [5, "Result"],
            [6, "Result"],
          ],
        ],
        [
          [7, "Output"],
          "lib.rs:10:78",
          [
            [8, "Output"],
            [8, "Output", 1],
            [10, "Output"],
            [10, "Output", 1],
            [11, "Output"],
            [12, "Output"],
          ],
        ],
        [
          [13, "T"],
          "lib.rs:3:13",
          [
            [14, "T"],
            [14, "T", 1],
            [14, "T", 2],
          ],
        ],
      ] as const) {
        const origin = site(declaration);
        for (const token of uses) {
          const answer = await goToDefinition(index, site(token));
          if (answer.status === "ok") {
            expect([answer.definition.range.start.line, answer.definition.range.start.column]).not.toEqual([
              origin.line,
              origin.column,
            ]);
          }
        }
        const refs = await findReferences(index, origin);
        expect(refs.status).toBe("ok");
        if (refs.status !== "ok") continue;
        // Only the TypeScript engine doubts an alias that shares its name with an associated type or a type parameter.
        if (RUST_ENGINE) expect(refs.referenceCoverage.state).toBe("complete");
        else expectReferenceDoubt(refs.referenceCoverage, root, witness);
        expect(refs.references.map((ref) => ref.range.start.line)).toEqual([origin.line]);
        await expectRustReviewRenameCompiles({
          root,
          file,
          session,
          declaration: origin,
          expected: [origin],
          ...(!RUST_ENGINE && { doubt: witness }),
        });
      }
    });
  });

  it("keeps imported record return types and literals on their declaration across caches", async () => {
    const sources = {
      "Cargo.toml": '[package]\nname = "rust_return_witness"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": "#![allow(dead_code, non_snake_case)]\nmod api;\nmod caller;\nmod decoy;\n",
      "src/api.rs": "pub struct Widget { pub value: u8 }\n",
      "src/caller.rs": "use crate::api::Widget;\npub fn build() -> Widget { Widget { value: 1 } }\n",
      "src/decoy.rs": "pub fn Widget() -> u8 { 2 }\n",
    };
    await withBatch3Fixture("cg-rust-return-import-", sources, async (fixture) => {
      const declaration = { file: "src/api.rs", token: "Widget", line: 1 };
      const uses = [
        { file: "src/caller.rs", token: "Widget", line: 1 },
        { file: "src/caller.rs", token: "Widget", line: 2, nth: 1 },
        { file: "src/caller.rs", token: "Widget", line: 2, nth: 2 },
      ];
      try {
        for (const cache of ["off", "disk", "disk"] as const) {
          clearMemoryCache();
          closeDiskCacheDatabase(fixture.root);
          const session = createAgentSession({ root: fixture.root, buildOptions: { cache, threads: 1 } });
          try {
            const { index } = await session.loadProject();
            expect(index.byFile.get(fileIdentityKey(fixture.files["src/caller.rs"]!))?.nativeOutcome).toBe("used");
            for (const use of uses) await expectGoto(fixture, index, use, declaration);
            await expectReferences(fixture, index, declaration, [declaration, ...uses], "complete");
            const graph = await buildSymbolGraphDetailed(index);
            const literal = placeOf(sources, uses[2]!);
            const edge = graph.edges.find(
              (item) =>
                item.label === "instantiates" &&
                item.site?.range.start.line === literal.line &&
                item.site.range.start.column === literal.column,
            );
            expect(edge).toBeDefined();
            expect(fileIdentityKey(graph.nodes.get(edge!.to)!.file)).toBe(
              fileIdentityKey(fixture.files["src/api.rs"]!),
            );
            const preview = await previewRenameWithSession(session, {
              root: fixture.root,
              handle: "src/api.rs:1:12",
              newName: "Renamed",
            });
            expect(preview.safe).toBe(true);
            expect(preview.edits.map((edit) => [edit.file, edit.range.start.line, edit.range.start.column])).toEqual([
              ["src/api.rs", 1, 12],
              ["src/caller.rs", 1, 17],
              ["src/caller.rs", 2, 19],
              ["src/caller.rs", 2, 28],
            ]);
          } finally {
            session.invalidate();
          }
        }
      } finally {
        closeDiskCacheDatabase(fixture.root);
      }
    });
  });

  it("keeps a forward module qualifier in a type path", async () => {
    const lines = [
      "mod options { pub struct Options { pub subcommand: super::subcommands::SubCommand } }",
      "mod subcommands { pub struct SubCommand; }",
    ];
    await withRustReviewFixture(lines, async ({ index, site }) => {
      const answer = await goToDefinition(index, site([1, "subcommands"]));
      expect(answer).toMatchObject({ status: "ok", definition: { range: { start: { line: 2 } } } });
    });
  });

  it("keeps enum path qualifiers and tuple variants out of same-named references", async () => {
    const sources = {
      "Cargo.toml": '[package]\nname = "rust_witness"\nversion = "0.1.0"\nedition = "2021"\n[lib]\npath = "lib.rs"\n',
      "lib.rs": "#![allow(dead_code, unused_variables)]\nmod hir;\nmod print;\n",
      "hir.rs": [
        "pub enum HirKind {",
        "    Look(Look),",
        "    Other,",
        "}",
        "pub enum Look { Start }",
        "pub struct Numeric { pub value: u8 }",
        "pub enum ParsedOffsetKind { Numeric(Numeric) }",
        "pub fn numeric_pattern(kind: ParsedOffsetKind) -> u8 {",
        "    let ParsedOffsetKind::Numeric(numeric) = &kind;",
        "    numeric.value",
        "}",
      ].join("\n"),
      "print.rs": [
        "use crate::hir::{self, HirKind, Look};",
        "pub fn show(hir: &Look, kind: &HirKind) -> u8 {",
        "    let _ = hir::Look::Start;",
        "    let _ = Look::Start;",
        "    match kind { HirKind::Look(_) => 1, HirKind::Other => 2 }",
        "}",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-rust-qualified-enum-", sources, async (fixture) => {
      try {
        for (const cache of ["off", "disk", "disk"] as const) {
          clearMemoryCache();
          closeDiskCacheDatabase(fixture.root);
          const index = await buildProjectIndex(fixture.root, { cache, threads: 1 });
          expect(index.byFile.get(fileIdentityKey(fixture.files["hir.rs"]!))?.nativeOutcome).toBe("used");
          const lookVariant = { file: "hir.rs", token: "Look", line: 2 };
          const variantUse = { file: "print.rs", token: "Look", line: 5 };
          const numericType = { file: "hir.rs", token: "Numeric", line: 6 };
          const numericVariant = { file: "hir.rs", token: "Numeric", line: 7 };
          const numericPattern = { file: "hir.rs", token: "Numeric", line: 9 };
          await expectGoto(fixture, index, variantUse, lookVariant);
          const lookType = { file: "hir.rs", token: "Look", line: 5 };
          await expectGoto(fixture, index, { file: "print.rs", token: "Look", line: 3 }, lookType);
          await expectGoto(fixture, index, { file: "print.rs", token: "Look", line: 4 }, lookType);
          await expectReferences(
            fixture,
            index,
            lookVariant,
            [lookVariant, variantUse],
            RUST_ENGINE ? "complete" : "partial",
          );
          await expectGoto(fixture, index, numericPattern, numericVariant);
          await expectReferences(
            fixture,
            index,
            numericType,
            [numericType, { file: "hir.rs", token: "Numeric", line: 7, nth: 2 }],
            "complete",
          );
          await expectReferences(fixture, index, numericVariant, [numericVariant, numericPattern], "complete");
        }
      } finally {
        closeDiskCacheDatabase(fixture.root);
      }
    });
  });

  it("keeps qualified struct-variant patterns apart from same-named variants", async () => {
    const sources = {
      "Cargo.toml": '[package]\nname = "pattern_witness"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [
        "#![allow(dead_code)]",
        "pub mod flags;",
        "pub mod usage;",
        "pub enum Mangling { Coff { tag: u8 }, Other }",
      ].join("\n"),
      "src/flags.rs": "pub enum SectionFlags { Coff { characteristics: u8 }, Other }\n",
      "src/usage.rs": [
        "use crate::flags::SectionFlags;",
        "use crate::Mangling;",
        "pub fn via_let(value: SectionFlags) -> u8 {",
        "    let SectionFlags::Coff { characteristics } = value else { return 0; };",
        "    characteristics",
        "}",
        "pub fn via_match(value: SectionFlags) -> u8 {",
        "    match value { SectionFlags::Coff { characteristics } => characteristics, _ => 0 }",
        "}",
        "pub fn expression() -> Mangling { Mangling::Coff { tag: 1 } }",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-rust-struct-variant-", sources, async (fixture) => {
      try {
        for (const cache of ["off", "disk", "disk"] as const) {
          clearMemoryCache();
          closeDiskCacheDatabase(fixture.root);
          const index = await buildProjectIndex(fixture.root, { cache, threads: 1 });
          expect(index.byFile.get(fileIdentityKey(fixture.files["src/usage.rs"]!))?.nativeOutcome).toBe("used");
          const letPattern = { file: "src/usage.rs", token: "Coff", line: 4 };
          const matchPattern = { file: "src/usage.rs", token: "Coff", line: 8 };
          const expression = { file: "src/usage.rs", token: "Coff", line: 10 };
          const sectionVariant = { file: "src/flags.rs", token: "Coff", line: 1 };
          const manglingVariant = { file: "src/lib.rs", token: "Coff", line: 4 };
          await expectGoto(fixture, index, letPattern, sectionVariant);
          await expectGoto(fixture, index, matchPattern, sectionVariant);
          await expectGoto(fixture, index, expression, manglingVariant);
          await expectReferences(
            fixture,
            index,
            sectionVariant,
            [sectionVariant, letPattern, matchPattern],
            "complete",
          );
          await expectReferences(fixture, index, manglingVariant, [manglingVariant, expression], "complete");
        }
      } finally {
        closeDiskCacheDatabase(fixture.root);
      }
    });
  });

  it("does not resolve primitive type qualifiers to same-named functions", async () => {
    const lines = [
      "#![allow(dead_code)]",
      "fn usize(_: u8) -> u8 { 0 }",
      "fn u64(_: u8) -> u8 { 0 }",
      "fn f32(_: u8) -> u8 { 0 }",
      "fn run() {",
      "    let _ = usize::MAX;",
      "    let _ = u64::MAX;",
      "    let _ = f32::from_bits(0);",
      "}",
    ];
    await withRustReviewFixture(lines, async ({ index, site }) => {
      for (const [name, declarationLine, useLine] of [
        ["usize", 2, 6],
        ["u64", 3, 7],
        ["f32", 4, 8],
      ] as const) {
        const answer = await goToDefinition(index, site([useLine, name]));
        expect(answer.status, name).toBe("not_found");
        const refs = await findReferences(index, site([declarationLine, name]));
        expect(refs.status, name).toBe("ok");
        if (refs.status !== "ok") continue;
        expect(refs.referenceCoverage.state, name).toBe("complete");
        expect(
          refs.references.map((ref) => ref.range.start.line),
          name,
        ).toEqual([declarationLine]);
      }
    });
  });

  it("keeps an associated call out of a same-named free function's references", async () => {
    const lines = [
      "mod gitignore {}",
      "struct Receiver;",
      "impl Receiver { fn gitignore() -> u8 { 0 } }",
      "fn run() -> u8 { Receiver::gitignore() }",
      "fn gitignore() -> u8 { 1 }",
    ];
    await withRustReviewFixture(lines, async ({ root, file, index, session, site }) => {
      const associated = await goToDefinition(index, site([4, "gitignore"]));
      expect(associated).toMatchObject({ status: "ok", definition: { range: { start: { line: 3 } } } });
      const declaration = site([5, "gitignore"]);
      const refs = await findReferences(index, declaration);
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") return;
      expect(refs.referenceCoverage.state).toBe("complete");
      expect(refs.references.map((ref) => ref.range.start.line)).toEqual([5]);
      await expectRustReviewRenameCompiles({ root, file, session, declaration, expected: [declaration] });
    });
  });

  it("keeps const references inside generic argument lists", async () => {
    const lines = [
      "#![allow(dead_code)]",
      "const N: usize = 4;",
      "struct Buf<const M: usize>([u8; M]);",
      "fn make<const K: usize>() -> Buf<K> { Buf([0; K]) }",
      "struct Wrap<T, const L: usize>(T);",
      "fn first(_: Buf<N>) { let _ = make::<N>(); }",
      "fn second(_: Wrap<u8, N>) {}",
    ];
    await withRustReviewFixture(lines, async ({ root, file, index, session, site }) => {
      const declaration = site([2, "N"]);
      const uses = [site([6, "N"]), site([6, "N", 1]), site([7, "N"])];
      for (const use of uses) {
        const result = await goToDefinition(index, use);
        expect(result).toMatchObject({ status: "ok", definition: { range: { start: { line: 2 } } } });
      }
      const refs = await findReferences(index, declaration);
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") return;
      expect(refs.referenceCoverage.state).toBe("complete");
      expect(refs.references.map((ref) => ref.range.start.line)).toEqual([2, 6, 6, 7]);
      await expectRustReviewRenameCompiles({ root, file, session, declaration, expected: [declaration, ...uses] });
    });
  });

  it("preserves function, const, and static items throughout qualified value paths", async () => {
    await withMemberSelectorFixture(RUST_QUALIFIED_ITEM_FIXTURE, async (index, file) => {
      await expectRustQualifiedItemGoto(index, file);
      await expectMemberSelectorReferences(index, RUST_QUALIFIED_ITEM_FIXTURE, file);
    });
  });

  it("keeps a Rust parent glob in its block across goto, references, rename, and calls", async () => {
    await expectRustBlockParentGlobTransitions("off");
  });

  it("records Rust qualified type uses through the module at each site", async () => {
    await expectRustQualifiedTypeEdges("off");
  });

  it.each(RUST_PARENT_PATHS)("expands a Rust super glob against %s, not its decoys", async (parent) => {
    await withBatch3Fixture("cg-rust-super-language-", rustSuperSources("glob", parent), async ({ root }) => {
      const index = await buildProjectIndex(root, { threads: 1, logLevel: "silent" });
      await rustSuperAnswers(root, index, "glob", [parent]);
    });
  });

  it("does not export block-local types while keeping nested module items", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-local-type-"));
    const file = path.join(root, "example.rs");
    await writeFile(
      file,
      [
        "fn outer() {",
        "    type Hidden = u8;",
        "    struct LocalStruct;",
        "}",
        "pub fn kept_fn() {}",
        "pub type Kept = u16;",
        "pub mod nested {",
        "    pub struct Deep;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    try {
      const parsed = await parseFile(file);
      const mod = collectLocalsAndExportsFromSource(file, parsed.source, parsed.sup, [], {
        ...(parsed.nativeQueries === undefined ? {} : { nativeQueries: parsed.nativeQueries }),
      });
      const exportedNames = mod.exports.map(exportedNameOf);

      expect(mod.locals.map((entry) => entry.localName)).toEqual(
        expect.arrayContaining(["outer", "Hidden", "LocalStruct", "kept_fn", "Kept", "Deep"]),
      );
      // Unmarked Rust items stay file-local. The non-pub fn outer is not a module export
      // (another module cannot use it), while the pub fn sibling and the pub mod nested
      // item remain exported.
      expect(exportedNames).toEqual(expect.arrayContaining(["kept_fn", "Kept", "Deep"]));
      expect(exportedNames).not.toContain("outer");
      expect(exportedNames).not.toContain("Hidden");
      expect(exportedNames).not.toContain("LocalStruct");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves public nested group members and their module alias without publishing private uses", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-reexport-alias-"));
    const src = path.join(root, "src");
    await mkdir(src, { recursive: true });
    const apiFile = path.join(src, "api.rs");
    const barrelFile = path.join(src, "barrel.rs");
    const consumerFile = path.join(src, "consumer.rs");
    await writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "reexport-alias"\nversion = "0.1.0"\n', "utf8");
    await writeFile(path.join(src, "lib.rs"), "pub mod api;\npub mod barrel;\npub mod consumer;\n", "utf8");
    await writeFile(apiFile, "pub struct Bar;\npub struct Qux;\npub struct Direct;\npub fn ping() {}\n", "utf8");
    await writeFile(
      barrelFile,
      [
        "pub use crate::{api::{self as exported_api, Bar as Baz, Qux}};",
        "pub use crate::api::Direct as Renamed;",
        "use crate::{api::{Bar as Private}};",
      ].join("\n"),
    );
    await writeFile(
      consumerFile,
      "use crate::{barrel::{Baz, exported_api}};\nfn read(_: Baz) { exported_api::ping(); }\nenum Decoy { Baz(i32) }\n",
      "utf8",
    );
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      const reexports = (index.byFile.get(fileIdentityKey(barrelFile))?.exports ?? []).filter(
        (entry) => entry.type === "reexport",
      );
      expect(reexports).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ exportedAs: "Baz", sourceSpecifier: "Bar" }),
          expect.objectContaining({ exportedAs: "Qux", sourceSpecifier: "Qux" }),
          expect.objectContaining({ exportedAs: "Renamed", sourceSpecifier: "Direct" }),
        ]),
      );
      expect(resolveExport(index, barrelFile, "exported_api", { allowLocalFallback: false })).toEqual({
        kind: "namespace",
        file: normalizePath(apiFile),
      });
      expect(resolveExport(index, barrelFile, "Private", { allowLocalFallback: false })).toBeNull();
      const answers = await probeAnswers(root, await snapshotOf(root, index), {
        uses: [
          { file: "src/consumer.rs", line: 2, token: "Baz" },
          { file: "src/consumer.rs", line: 2, token: "ping" },
          { file: "src/consumer.rs", line: 3, token: "Baz" },
        ],
        declarations: [
          { file: "src/api.rs", line: 1, token: "Bar" },
          { file: "src/api.rs", line: 4, token: "ping" },
          { file: "src/consumer.rs", line: 3, token: "Baz" },
        ],
        rename: true,
      });
      expect(answers.gotos).toEqual(["src/api.rs:1:12", "src/api.rs:4:8", "src/consumer.rs:3:14"]);
      expect(answers.references[0]).toMatchObject({
        coverage: "complete",
        sites: expect.arrayContaining(["src/consumer.rs:2:12"]),
      });
      expect(answers.renames[0]).toMatchObject({
        safe: true,
        sites: ["src/api.rs:1:12", "src/barrel.rs:1:45", "src/barrel.rs:3:19"],
      });
      expect(answers.references[1]).toEqual({
        coverage: "complete",
        sites: ["src/api.rs:4:8", "src/consumer.rs:2:33"],
      });
      expect(answers.renames[1]).toMatchObject({ safe: true, sites: ["src/api.rs:4:8", "src/consumer.rs:2:33"] });
      expect(answers.references[2]).toEqual({ coverage: "complete", sites: ["src/consumer.rs:3:14"] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Rust restricted visibility forms", () => {
  it("lets an importer bind pub(in crate) while pub(self) stays unresolved", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-rust-vis-restricted-"));
    const src = path.join(root, "src");
    await mkdir(src, { recursive: true });
    const visFile = path.join(src, "vis.rs").replace(/\\/g, "/");
    const consumerFile = path.join(src, "consumer.rs").replace(/\\/g, "/");
    const visInPathDef = "pub(in crate) fn in_path_vis() {}";
    const visSelfDef = "pub(self) fn self_vis() {}";
    const visSpacedSelfDef = "pub ( self ) fn spaced_self() {}";
    const consumerInPath = "    in_path_vis();";
    const consumerSelf = "    self_vis();";
    await writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "rust-vis-restricted"\nversion = "0.1.0"\n');
    await writeFile(path.join(src, "lib.rs"), "mod vis;\npub mod consumer;\n");
    await writeFile(visFile, [visInPathDef, visSelfDef, visSpacedSelfDef, ""].join("\n"));
    await writeFile(
      consumerFile,
      [
        "use crate::vis::in_path_vis;",
        "use crate::vis::self_vis;",
        "use crate::vis::spaced_self;",
        "",
        "fn run() {",
        consumerInPath,
        consumerSelf,
        "}",
        "",
      ].join("\n"),
    );
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      const visMod = index.byFile.get(fileIdentityKey(visFile));
      const exported = (visMod?.exports ?? []).flatMap((entry) => (entry.type === "local" ? [entry.exportedAs] : []));
      expect(exported).toContain("in_path_vis");
      expect(exported).not.toContain("self_vis");
      expect(exported).not.toContain("spaced_self");
      expect(resolveExport(index, visFile, "in_path_vis", { allowLocalFallback: false })?.kind).toBe("resolved");
      expect(resolveExport(index, visFile, "self_vis")).toBeNull();
      expect(resolveExport(index, visFile, "spaced_self")).toBeNull();

      const inPath = await goToDefinition(index, {
        file: consumerFile,
        line: 6,
        column: consumerInPath.indexOf("in_path_vis") + 1,
      });
      expect(inPath.status).toBe("ok");
      if (inPath.status === "ok") {
        expect(fileIdentityKey(inPath.definition.file)).toBe(fileIdentityKey(visFile));
        expect(inPath.definition.range.start.line).toBe(1);
      }

      const hidden = await goToDefinition(index, {
        file: consumerFile,
        line: 7,
        column: consumerSelf.indexOf("self_vis") + 1,
      });
      expect(hidden.status).toBe("not_found");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describeTypeParameterReceiverRows("rust", "Rust type parameter beside a same-named struct");
