import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { expectWrittenCalls } from "../helpers/written-receiver.js";
import { getUnresolvedImports } from "../../src/graphs/unresolved.js";
import { type SymbolGraph } from "../../src/graphs/symbol-graph.js";
import { buildProjectIndex, findReferences, goToDefinition } from "../../src/index.js";
import { buildSymbolGraphDetailed } from "../../src/graphs/symbol-graph-detailed.js";
import { findImplementations } from "../../src/indexer/type-hierarchy.js";
import type { ImportBinding, ProjectIndex } from "../../src/indexer/types.js";
import { collectImportsForFile, collectLocalsAndExportsFromSource, parseFile } from "../../src/indexer.js";
import { fileIdentityKey, normalizePath } from "../../src/util/paths.js";
import { columnOf as columnInLines, writeFixtureFiles } from "./callable-consumer-fixtures.js";
import { exportedNameOf } from "../helpers/narrow.js";
import { KOTLIN_UNICODE_NAMES } from "../helpers/kotlin-unicode-fixture.js";
import {
  expectKotlinSecondaryConstructorSuperCalls,
  expectKotlinSecondaryConstructorSuperReferences,
} from "../helpers/kotlin-secondary-constructor-fixture.js";
import { KOTLIN_QUOTED_SCOPE_SOURCES } from "../helpers/kotlin-quoted-fixture.js";
import { runLanguageTests } from "./runner.js";
import type { DependencyGraphExpectation, LanguageTestDefinition } from "./types.js";
import { expectUnicodeSymbolRangeIdentity } from "./unicode-symbol-range.js";
import { JVM_PACKAGE_IMPORT_CASES, JVM_PACKAGE_IMPORT_SOURCES } from "../helpers/jvm-package-import-fixture.js";
import { KOTLIN_EXTENSION_RECEIVER_SOURCES } from "../helpers/kotlin-extension-receiver-fixture.js";
import { describeTypeParameterReceiverRows } from "../helpers/type-parameter-receiver-fixture.js";
import {
  expectKeywordArgumentConsumers,
  KEYWORD_ARGUMENT_FIXTURES,
  withKeywordArgumentProject,
} from "../helpers/keyword-argument-fixture.js";
import {
  JVM_QUALIFIED_REVIEW_CASES,
  JVM_VALUE_SHADOW_CASES,
  KOTLIN_QUALIFIED_TYPE_SOURCES,
} from "../helpers/qualified-type-import-fixture.js";
import {
  KOTLIN_TYPE_VALUE_FILES,
  KOTLIN_TYPE_VALUE_LINES,
  KOTLIN_TYPE_PARAMETER_FILES,
  KOTLIN_TYPE_VALUE_TYPE_LINES,
  kotlinTypeParameterSites,
} from "../helpers/scope-binding-read-fixtures.js";
import {
  RESTORED_DECLARATION_FIXTURES,
  declarationImportTargets,
  withRestoredDeclarationImport,
} from "../helpers/restored-declaration-import-fixture.js";
import {
  DUPLICATE_DECLARATION_CASES,
  expectDuplicateRemovalMatchesColdBuilds,
  withDuplicateDeclarations,
} from "../helpers/duplicate-declaration-import-fixture.js";

type TokenRange = {
  start: { line: number; column: number; index: number };
  end: { line: number; column: number; index: number };
};

function positionForIndex(source: string, index: number): TokenRange["start"] {
  const prefix = source.slice(0, index);
  const lineStart = prefix.lastIndexOf("\n") + 1;
  return { line: prefix.split("\n").length, column: index - lineStart + 1, index };
}

function rangeForToken(source: string, token: string): TokenRange {
  const index = source.indexOf(token);
  if (index < 0) throw new Error(`token not found: ${token}`);
  return { start: positionForIndex(source, index), end: positionForIndex(source, index + token.length) };
}

const file = (from: string, target: string): DependencyGraphExpectation => ({
  from,
  to: { type: "file", path: target },
});
const EXTRA_PACKAGE_EDGES: DependencyGraphExpectation[] = [
  file(".regressions/unicode_consumer.kt", ".regressions/unicode_def.kt"),
  file("main.kt", "utils/helperFunction.kt"),
  file("Objects.kt", "Models.kt"),
  file("utils/MoreTypes.kt", "utils/helperFunction.kt"),
  { from: "Models.kt", to: { type: "external", name: "String" } },
];

const definition: LanguageTestDefinition = {
  id: "kotlin",
  samples: [
    {
      name: "chunks Kotlin structures",
      sourceFile: "kotlin.sample.kt",
      exactChunks: [
        { type: "misc", kind: "code", startLine: 1, endLine: 5 },
        { type: "class", kind: "class", name: "MyClass", startLine: 6, endLine: 11 },
        // Functions in a class, an object or an interface are methods; top-level declarations keep their kind.
        { type: "function", kind: "method", name: "method", startLine: 7, endLine: 11 },
        { type: "object", kind: "class", name: "MyObject", startLine: 12, endLine: 15 },
        { type: "function", kind: "method", name: "run", startLine: 13, endLine: 15 },
        { type: "class", kind: "class", name: "MyInterface", startLine: 16, endLine: 19 },
        { type: "function", kind: "method", name: "act", startLine: 17, endLine: 19 },
        { type: "function", kind: "function", name: "topLevel", startLine: 20, endLine: 21 },
        { type: "property", kind: "variable", name: "topValue", startLine: 22, endLine: 23 },
        { type: "type", kind: "type", name: "Alias", startLine: 24, endLine: 24 },
      ],
    },
  ],
  parity: {
    sampleDir: "kotlin",
    exact: {
      dependencyGraph: [
        { from: "main.kt", to: { type: "file", path: "utils/helperFunction.kt" } },
        {
          from: "main.kt",
          to: { type: "file", path: "helpers/helperFromHelpers.kt" },
        },
        {
          from: "Aliases.kt",
          to: { type: "file", path: "utils/helperFunction.kt" },
        },
        {
          from: "TypeConsumers.kt",
          to: { type: "file", path: "utils/helperFunction.kt" },
        },
        {
          from: "TypeConsumers.kt",
          to: { type: "file", path: "utils/MoreTypes.kt" },
        },
        ...EXTRA_PACKAGE_EDGES,
      ],
      symbols: [
        {
          file: "Models.kt",
          symbols: [
            { name: "Mode", kind: "type" },
            { name: "Fast", kind: "variable" },
            { name: "Slow", kind: "variable" },
            { name: "UserId", kind: "type" },
            { name: "topLevelValue", kind: "variable" },
            { name: "Service", kind: "class" },
            ...[],
            { name: "value", kind: "variable" },
          ],
        },
        {
          file: "utils/MoreTypes.kt",
          symbols: [
            { name: "UtilityAlias", kind: "type" },
            { name: "UtilityFactory", kind: "class" },
            { name: "create", kind: "function" },
            { name: "value", kind: "variable" },
            { name: "CompanionCarrier", kind: "class" },
            { name: "build", kind: "function" },
            { name: "value", kind: "variable" },
          ],
        },
        {
          file: "Objects.kt",
          symbols: [
            { name: "AppConfig", kind: "class" },
            { name: "name", kind: "variable" },
            { name: "Builder", kind: "class" },
            { name: "create", kind: "function" },
          ],
        },
      ],
      references: [
        {
          name: "find references for wildcard-imported type alias",
          file: "utils/MoreTypes.kt",
          line: 3,
          column: 11,
          references: [
            { file: "utils/MoreTypes.kt", line: 3 },
            { file: "TypeConsumers.kt", line: 3 },
          ],
        },
        {
          name: "find references for wildcard-imported helper functions",
          file: "utils/helperFunction.kt",
          line: 3,
          column: 5,
          references: [
            { file: "utils/helperFunction.kt", line: 3 },
            { file: "main.kt", line: 1 },
            { file: "main.kt", line: 6 },
            { file: "TypeConsumers.kt", line: 12 },
          ],
        },
      ],
    },
    goToDefinition: [
      {
        name: "go to definition resolves aliased UtilityClass import",
        file: "Aliases.kt",
        line: 3,
        column: 24,
        expectedDefinition: { file: "utils/helperFunction.kt", line: 7 },
      },
      {
        name: "go to definition resolves wildcard-imported type alias",
        file: "TypeConsumers.kt",
        line: 3,
        column: 21,
        expectedDefinition: { file: "utils/MoreTypes.kt", line: 3 },
      },
      {
        name: "go to definition resolves wildcard-imported helper functions",
        file: "TypeConsumers.kt",
        line: 12,
        column: 10,
        expectedDefinition: { file: "utils/helperFunction.kt", line: 3 },
      },
    ],
  },
};

runLanguageTests(definition);

it("distinguishes Kotlin argument labels from the values being renamed even before comments", async () => {
  // Both engines keep the label when renaming a local; only Rust also links it to the parameter.
  const fixture = KEYWORD_ARGUMENT_FIXTURES.kotlin;
  await withKeywordArgumentProject(fixture, async (root) => {
    await expectKeywordArgumentConsumers(root, await buildProjectIndex(root, { cache: "off" }), fixture);
  });
});

it("types a Kotlin inherited property at the base but prefers a lambda receiver's own property", async () => {
  await expectWrittenCalls(
    {
      "a/Repo.kt": "package a\nclass Repo { fun save() = 1 }\n",
      "b/Repo.kt": "package b\nclass Repo { fun save() = 2 }\n",
      "Base.kt": "package app\nimport a.Repo\nopen class Base { val repo: Repo = Repo() }\n",
      "Main.kt": `package app
import b.Repo
class Scope(val repo: a.Repo)
fun scoped(block: Scope.() -> Unit) {}
class Child(repo: Repo) : Base() {
  fun inherited() = repo.save()
  fun explicit() = this.repo.save()
}
class Other(val repo: Repo) {
  fun lambda() { scoped { repo.save() } }
}
`,
    },
    "Main.kt",
    { file: "a/Repo.kt", line: 2, token: "save" },
    { file: "b/Repo.kt", line: 2, token: "save" },
    { 6: "inherited", 7: "explicit", 10: "lambda" },
  );
});

describe("Kotlin primary-constructor parameters", () => {
  const mainLines = [
    "package app",
    "open class Base(x: Int)",
    "class Main(repo: Repo, val kept: Repo) : Base(repo.n()) {",
    "  val a = repo.n()",
    "  val b by lazy { repo.n() }",
    "  val c: Int get() = repo.n()",
    "  init { repo.n() }",
    "  fun f() = repo.n()",
    "  fun g() = kept.n()",
    "  class Inner { val d = repo.n() }",
    "}",
    "class Repo { fun n(): Int = 1 }",
  ];

  it("reads a parameter without val or var only in the class header, initializers, and init blocks", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-ctor-param-"));
    try {
      const files = await writeFixtureFiles(root, { "Main.kt": `${mainLines.join("\n")}\n` });
      const index = await buildProjectIndex(root, { cache: "off" });
      const file = files["Main.kt"]!;
      const target = async (line: number, token: string, spelling = `${token}.n`) => {
        const column = mainLines[line - 1]!.indexOf(spelling) + 1;
        const result = await goToDefinition(index, { file, line, column });
        return result.status === "ok"
          ? `${result.definition.range.start.line}:${result.definition.range.start.column}`
          : null;
      };
      const parameter = `3:${mainLines[2]!.indexOf("repo") + 1}`;
      // Construction reads the parameter: the base-class arguments, property initializers and delegates, `init`.
      for (const line of [3, 4, 5, 7]) expect(await target(line, "repo"), `Main.kt:${line}`).toBe(parameter);
      // A getter, a member function, and a nested class run after construction, where no property `repo` exists.
      for (const line of [6, 8, 10]) expect(await target(line, "repo"), `Main.kt:${line}`).toBeNull();
      // A `val` parameter is a property every member reads.
      expect(await target(9, "kept")).toBe(`3:${mainLines[2]!.indexOf("kept") + 1}`);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Kotlin Unicode symbol ranges (C11)", () => {
  it("publishes a UTF-16 string index for a function name preceded by multibyte text", async () => {
    await expectUnicodeSymbolRangeIdentity({
      fileName: "widget.kt",
      source: "// café ☕ prüfung\n/* über */ fun créer(): Int {\n\treturn 1\n}\n",
      symbolName: "créer",
    });
  });
});

describe("Kotlin Unicode import alias", () => {
  // In the sample directory the alias fixture's package `unicode_fixture` also holds unicode_nfd_consumer.kt, whose
  // combining mark is a syntax error at the top of its tree, so that package is incomplete and the alias import is
  // unproven (tests/goto.test.ts and tests/references.test.ts pin the answers). The two alias files alone are complete.
  it("resolves the alias across files when every file of its package is read", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-unicode-alias-"));
    try {
      const regressions = path.join(process.cwd(), "tests", "samples", "kotlin", ".regressions");
      for (const name of ["unicode_consumer.kt", "unicode_def.kt"]) {
        await fsp.copyFile(path.join(regressions, name), path.join(root, name));
      }
      const consumer = normalizePath(path.join(root, "unicode_consumer.kt"));
      const definition = normalizePath(path.join(root, "unicode_def.kt"));

      const index = await buildProjectIndex(root, { cache: "off" });

      expect(index.graph.edges.filter((edge) => normalizePath(edge.from) === consumer).map((edge) => edge.to)).toEqual([
        { type: "file", path: definition },
      ]);
      const target = await goToDefinition(index, { file: consumer, line: 6, column: 10 });
      expect(target.status).toBe("ok");
      if (target.status === "ok") {
        expect(normalizePath(target.definition.file)).toBe(definition);
        expect(target.definition.range.start.line).toBe(3);
      }
      const references = await findReferences(index, { file: definition, line: 3, column: 5 });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        // The import statement (line 3) and the alias use (line 6) in the consumer, and the declaration in the definition.
        const sites = references.references.map((entry) => `${path.basename(entry.file)}:${entry.range.start.line}`);
        expect([...new Set(sites)].sort()).toEqual([
          "unicode_consumer.kt:3",
          "unicode_consumer.kt:6",
          "unicode_def.kt:3",
        ]);
        expect(references.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Kotlin native identifier declarations", () => {
  it("resolves top-level identifier reads without exporting function locals", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-identifiers-"));
    const file = path.join(root, "Scope.kt");
    await fsp.writeFile(
      file,
      [
        "fun outer() {",
        "  val innerVar = 1",
        "  fun nested() = innerVar",
        "}",
        'val topName = "module"',
        "fun use() = topName",
        "",
      ].join("\n"),
      "utf8",
    );
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      const module = index.byFile.get(fileIdentityKey(file));
      const references = await findReferences(index, { file, line: 5, column: 5 });

      expect(module?.exports.map(exportedNameOf)).not.toContain("innerVar");
      expect(module?.exports.map(exportedNameOf)).not.toContain("nested");
      expect(references.status).toBe("ok");
      if (references.status === "ok") expect(references.references).toHaveLength(2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not export members of a function-local class", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-local-class-"));
    const file = path.join(root, "Scope.kt");
    await fsp.writeFile(
      file,
      ["fun outer() {", "    class Local {", "        fun hidden() {}", "    }", "}", "fun keep() {}", ""].join("\n"),
      "utf8",
    );
    try {
      const parsed = await parseFile(file);
      const mod = collectLocalsAndExportsFromSource(file, parsed.source, parsed.sup, [], {
        ...(parsed.nativeQueries === undefined ? {} : { nativeQueries: parsed.nativeQueries }),
      });
      const localNames = mod.locals.map((entry) => entry.localName);
      const exportedNames = mod.exports.map(exportedNameOf);
      expect(localNames).toEqual(expect.arrayContaining(["outer", "Local", "hidden", "keep"]));
      expect(exportedNames).toEqual(expect.arrayContaining(["outer", "keep"]));
      expect(exportedNames).not.toContain("hidden");
      expect(exportedNames).not.toContain("Local");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not export members of a lambda-local class", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-lambda-class-"));
    const file = path.join(root, "Scope.kt");
    await fsp.writeFile(
      file,
      [
        "class Outer {",
        "    class Inner {",
        "        fun deep() {}",
        "    }",
        "}",
        "val handler = {",
        "    class Local {",
        "        fun hidden() {}",
        "    }",
        "}",
        "fun keep() {}",
        "",
      ].join("\n"),
      "utf8",
    );
    try {
      const parsed = await parseFile(file);
      const mod = collectLocalsAndExportsFromSource(file, parsed.source, parsed.sup, [], {
        ...(parsed.nativeQueries === undefined ? {} : { nativeQueries: parsed.nativeQueries }),
      });
      const localNames = mod.locals.map((entry) => entry.localName);
      const exportedNames = mod.exports.map(exportedNameOf);
      expect(localNames).toEqual(expect.arrayContaining(["handler", "Local", "hidden", "keep", "deep"]));
      expect(exportedNames).toEqual(expect.arrayContaining(["handler", "keep", "Outer", "Inner", "deep"]));
      expect(exportedNames).not.toContain("hidden");
      expect(exportedNames).not.toContain("Local");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Kotlin multi-dollar strings", () => {
  type Position = { line: number; column: number };
  const keyOf = (position: Position): string => `${position.line}:${position.column}`;
  // The position of a name in a line: `needle` is the first (or last) text on the line that holds it, and the name
  // starts `offset` characters into it, after the dollars.
  const nameIn = (lines: string[], line: number, needle: string, offset: number, last = false): Position => {
    const text = lines[line - 1];
    if (text === undefined) throw new Error(`missing line ${line}`);
    const index = last ? text.lastIndexOf(needle) : text.indexOf(needle);
    if (index < 0) throw new Error(`text not found on line ${line}: ${needle}`);
    return { line, column: index + offset + 1 };
  };
  // The references of the name declared at `declaration` are the declaration and every template, and the coverage is
  // complete. Go-to-definition resolves each template to the declaration and finds nothing at a literal.
  const expectTemplates = async (
    index: ProjectIndex,
    file: string,
    declaration: Position,
    templates: Position[],
    literals: Position[],
  ): Promise<void> => {
    const references = await findReferences(index, { file, ...declaration });
    expect(references.status).toBe("ok");
    if (references.status !== "ok") return;
    expect(references.referenceCoverage?.state).toBe("complete");
    const found = references.references.map((reference) => keyOf(reference.range.start));
    expect(found.sort()).toEqual([declaration, ...templates].map(keyOf).sort());
    for (const template of templates) {
      const definition = await goToDefinition(index, { file, ...template });
      expect(definition.status).toBe("ok");
      if (definition.status === "ok") expect(definition.definition.range.start.line).toBe(declaration.line);
    }
    for (const literal of literals) {
      const definition = await goToDefinition(index, { file, ...literal });
      expect(definition.status).toBe("not_found");
    }
  };

  it("reads a template as a reference and a run of fewer dollars as text", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-multi-dollar-"));
    const file = path.join(root, "Schema.kt").replace(/\\/g, "/");
    const run = "$".repeat(40);
    const lines = [
      'val target = "x"',
      'val brace = $$"id: $${target} text: $target"',
      'val name = $$"id: $$target"',
      'val extra = $$"cost: $$$target"',
      'val triple = $$$"text: $$target template: $$$target"',
      'val raw = $$"""',
      '  {"id": "$${target}", "text": "$target"}',
      '  """',
      `val long = $$"cost: ${run}target"`,
      "",
    ];
    await fsp.writeFile(file, lines.join("\n"), "utf8");
    // With a prefix of two dollars `$${target}` and `$$target` are templates, and so is `$$target` after the dollar
    // of `$$$target`. With a prefix of three, only `$$$target` is. Of a run of forty dollars only the last two start a
    // template.
    const templates = [
      nameIn(lines, 2, "$${target}", 3),
      nameIn(lines, 3, "$$target", 2),
      nameIn(lines, 4, "$$$target", 3),
      nameIn(lines, 5, "$$$target", 3, true),
      nameIn(lines, 7, "$${target}", 3),
      nameIn(lines, 9, "$$target", 2),
    ];
    // Fewer dollars than the prefix are text.
    const literals = [
      nameIn(lines, 2, '$target"', 1),
      nameIn(lines, 5, "$$target ", 2),
      nameIn(lines, 7, '$target"', 1),
    ];
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      await expectTemplates(index, file, { line: 1, column: 5 }, templates, literals);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("starts a template at a letter above ASCII, an underscore or a closed backtick name", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-multi-dollar-names-"));
    const file = path.join(root, "Names.kt").replace(/\\/g, "/");
    // \u00f1 is a letter with a tilde. The scanner decides from the first character of the name, so a letter above
    // ASCII has to start a template on every platform, as `_` and a backtick name do.
    const lines = [
      'val \u00f1ame = "n"',
      "val _under = 1",
      'val `my name` = "q"',
      'val short = $$"a $$\u00f1ame b $$_under c $$`my name` d"',
      'val raw = $$"""a $$\u00f1ame b $$_under c $$`my name` d"""',
      'val text = $$"a $\u00f1ame b $_under c $`my name` d"',
      'val open = $$"a $$`my name b"',
      'val single = """a $\u00f1ame b $_under c $`my name` d"""',
      "",
    ];
    await fsp.writeFile(file, lines.join("\n"), "utf8");
    // Templates: two dollars in the multi-dollar strings, one dollar in the raw string with one. Literals: one dollar
    // in a string with two, and a backtick name that does not close on its line.
    const names = [
      {
        declaration: { line: 1, column: 5 },
        templates: [
          nameIn(lines, 4, "$$\u00f1ame", 2),
          nameIn(lines, 5, "$$\u00f1ame", 2),
          nameIn(lines, 8, "$\u00f1ame", 1),
        ],
        literals: [nameIn(lines, 6, "$\u00f1ame", 1)],
      },
      {
        declaration: { line: 2, column: 5 },
        templates: [nameIn(lines, 4, "$$_under", 2), nameIn(lines, 5, "$$_under", 2), nameIn(lines, 8, "$_under", 1)],
        literals: [nameIn(lines, 6, "$_under", 1)],
      },
      {
        declaration: { line: 3, column: 5 },
        templates: [
          nameIn(lines, 4, "$$`my name`", 2),
          nameIn(lines, 5, "$$`my name`", 2),
          nameIn(lines, 8, "$`my name`", 1),
        ],
        literals: [nameIn(lines, 6, "$`my name`", 1), nameIn(lines, 7, "$$`my name", 2)],
      },
    ];
    try {
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const name of names) {
        await expectTemplates(index, file, name.declaration, name.templates, name.literals);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

async function kotlinImports(source: string): Promise<ImportBinding[]> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-imports-"));
  try {
    return await collectImportsForFile(path.join(root, "Consumer.kt"), root, { source });
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

describe("Kotlin names written with CJK, Hangul, and supplementary-plane letters", () => {
  // The names of the shared fixture (tests/helpers/kotlin-unicode-fixture.ts): two CJK ideographs, two Hangul
  // syllables, and a name that starts with U+20BB7, a CJK ideograph above the basic plane that takes two UTF-16 code
  // units. The grammar generated by an older tree-sitter-cli read none of them as a name, so the file ended in an
  // ERROR and its references stayed partial.
  const { cls, fn, astral: rare } = KOTLIN_UNICODE_NAMES;

  it("resolves a class, a function, and a property across files and keeps a same-named decoy out", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-unicode-names-"));
    try {
      const defLines = [
        "package app",
        "",
        `class ${cls}(val x: Int)`,
        "",
        `fun ${fn}(v: Int): Int = v + 1`,
        "",
        `val ${rare} = ${fn}(1)`,
        `val again = ${rare}`,
        // A raw string with one dollar: `$` and the name start a template.
        'val raw = """x $' + rare + ' y"""',
        "",
      ];
      const useLines = [
        "package client",
        "",
        `import app.${cls}`,
        `import app.${fn}`,
        "",
        "fun use(): Int {",
        `    val made = ${cls}(1)`,
        `    return ${fn}(made.x)`,
        "}",
        "",
      ];
      const decoyLines = ["package other", "", `class ${cls}(val y: Int)`, "", `fun ${fn}(v: Int): Int = v`, ""];
      const paths = await writeFixtureFiles(root, {
        "app/Defs.kt": defLines.join("\n"),
        "client/Use.kt": useLines.join("\n"),
        "other/Decoy.kt": decoyLines.join("\n"),
      });
      const defs = paths["app/Defs.kt"]!;
      const use = paths["client/Use.kt"]!;
      const decoy = paths["other/Decoy.kt"]!;
      const index = await buildProjectIndex(root, { cache: "off" });
      const sitesOf = async (file: string, line: number, column: number): Promise<string[]> => {
        const references = await findReferences(index, { file, line, column });
        if (references.status !== "ok") throw new Error(`Expected references at ${line}:${column}`);
        expect(references.referenceCoverage?.state).toBe("complete");
        return references.references
          .map((reference) => `${path.basename(reference.file)}:${reference.range.start.line}`)
          .sort();
      };

      // Every site that names the class and the function in both files, and none of the decoy's. The property is
      // used in its own file, in an expression and in a raw string template. Columns are 1-based UTF-16 code units,
      // which is what `columnInLines` returns and what the index publishes for the supplementary-plane name.
      expect(await sitesOf(defs, 3, columnInLines(defLines, 3, cls))).toEqual(["Defs.kt:3", "Use.kt:3", "Use.kt:7"]);
      expect(await sitesOf(defs, 5, columnInLines(defLines, 5, fn))).toEqual([
        "Defs.kt:5",
        "Defs.kt:7",
        "Use.kt:4",
        "Use.kt:8",
      ]);
      expect(await sitesOf(defs, 7, columnInLines(defLines, 7, rare))).toEqual(["Defs.kt:7", "Defs.kt:8", "Defs.kt:9"]);

      const targets: Array<[string, number, number, string, number]> = [
        [use, 7, columnInLines(useLines, 7, cls), defs, 3],
        [use, 8, columnInLines(useLines, 8, fn), defs, 5],
        [defs, 8, columnInLines(defLines, 8, rare), defs, 7],
        [defs, 9, columnInLines(defLines, 9, rare), defs, 7],
      ];
      for (const [file, line, column, expectedFile, expectedLine] of targets) {
        const definition = await goToDefinition(index, { file, line, column });
        expect(definition.status).toBe("ok");
        if (definition.status !== "ok") continue;
        expect(normalizePath(definition.definition.file)).toBe(normalizePath(expectedFile));
        expect(definition.definition.range.start.line).toBe(expectedLine);
      }
      // The decoy is a different symbol: its own references are its declaration only.
      expect(await sitesOf(decoy, 3, columnInLines(decoyLines, 3, cls))).toEqual(["Decoy.kt:3"]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Kotlin import bindings from syntax nodes", () => {
  it("binds semicolon-terminated imports and aliases with node ranges", async () => {
    const source = "import a.b.C;\nimport a.b.D as Alias;\n";
    const bindings = await kotlinImports(source);

    const importedC = rangeForToken(source, "C");
    const importedD = rangeForToken(source, "D");
    const localAlias = rangeForToken(source, "Alias");
    expect(bindings).toEqual([
      {
        kind: "named",
        local: "C",
        imported: "C",
        from: "a.b.C",
        importedRange: importedC,
        localRange: importedC,
        resolved: { external: "a.b.C" },
        typeOnly: false,
      },
      {
        kind: "named",
        local: "Alias",
        imported: "D",
        from: "a.b.D",
        explicitAlias: true,
        importedRange: importedD,
        localRange: localAlias,
        resolved: { external: "a.b.D" },
        typeOnly: false,
      },
    ]);
    expect(source.slice(importedC.start.index, importedC.end.index)).toBe("C");
    expect(source.slice(importedD.start.index, importedD.end.index)).toBe("D");
    expect(source.slice(localAlias.start.index, localAlias.end.index)).toBe("Alias");
    expect(localAlias.start.column).not.toBe(importedD.start.column);
  });

  it("binds imports with nested comments around qualified-name separators", async () => {
    const source = "import pkg./* outer /* inner */ comment */Target as LocalTarget;\n";
    expect(await kotlinImports(source)).toEqual([
      expect.objectContaining({
        kind: "named",
        imported: "Target",
        local: "LocalTarget",
        from: "pkg.Target",
        importedRange: rangeForToken(source, "Target"),
        localRange: rangeForToken(source, "LocalTarget"),
        resolved: { external: "pkg.Target" },
      }),
    ]);
  });

  it("ignores import text in raw multiline strings before real imports", async () => {
    const source = [
      '@file:Suppress("""',
      '"',
      "import fake.Decoy",
      '""")',
      "import real.Target as RealTarget",
      "",
    ].join("\n");
    expect(await kotlinImports(source)).toEqual([
      expect.objectContaining({
        kind: "named",
        imported: "Target",
        local: "RealTarget",
        from: "real.Target",
        importedRange: rangeForToken(source, "Target"),
        localRange: rangeForToken(source, "RealTarget"),
        resolved: { external: "real.Target" },
      }),
    ]);
  });
});

describe("Kotlin .ktm script files", () => {
  it("classifies a kotlin.* import as resolved stdlib, not unresolved", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-ktm-stdlib-"));
    const file = path.join(root, "script.ktm");
    try {
      await fsp.writeFile(file, "import kotlin.io.*\nfun main() {}\n", "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const unresolved = getUnresolvedImports(index.graph, { projectRoot: root });
      expect(unresolved.map((entry) => entry.name)).not.toContain("kotlin.io");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("still reports a genuinely unknown package import in a .ktm file as unresolved", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-ktm-unresolved-"));
    const file = path.join(root, "script.ktm");
    try {
      await fsp.writeFile(file, "import com.example.unknown.Widget\nfun main() {}\n", "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const unresolved = getUnresolvedImports(index.graph, { projectRoot: root });
      expect(unresolved.map((entry) => entry.name)).toContain("com.example.unknown.Widget");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves an import of a package declared in a .ktm file", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-ktm-package-"));
    const declaring = path.join(root, "models.ktm");
    const importing = path.join(root, "main.kt");
    try {
      await fsp.writeFile(declaring, "package app.models\nclass Widget\n", "utf8");
      await fsp.writeFile(importing, "import app.models.Widget\nfun use(): Widget = Widget()\n", "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const fromMain = index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(importing));
      expect(fromMain.map((edge) => edge.to)).toEqual([{ type: "file", path: declaring.replace(/\\/g, "/") }]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Kotlin backtick-quoted top-level names", () => {
  it("uses quoted/plain value bindings instead of a same-named companion receiver", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-quoted-receiver-"));
    try {
      await writeFixtureFiles(root, KOTLIN_QUOTED_SCOPE_SOURCES);
      const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
      const graph = await buildSymbolGraphDetailed(index);
      const callsToWork = graph.edges.flatMap((edge) => {
        if (edge.label !== "calls") return [];
        const target = graph.nodes.get(edge.to);
        if (target?.name !== "work") return [];
        return [`${graph.nodes.get(edge.from)?.name}->${path.basename(target.file)}`];
      });
      expect(callsToWork.sort()).toEqual([
        "companionControl->Gadget.kt",
        "plainControl->Value.kt",
        "plainLocal->Value.kt",
        "plainParameter->Value.kt",
        "quotedControl->Value.kt",
        "quotedLocal->Value.kt",
        "quotedParameter->Value.kt",
      ]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves imported user types independently of same-named values", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-type-namespace-"));
    try {
      const files = await writeFixtureFiles(root, KOTLIN_TYPE_VALUE_FILES);
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const line of KOTLIN_TYPE_VALUE_TYPE_LINES) {
        const result = await goToDefinition(index, {
          file: files["Use.kt"]!,
          line,
          column: KOTLIN_TYPE_VALUE_LINES[line - 1]!.lastIndexOf("Widget") + 1,
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") expect(result.definition.file).toBe(files["Api.kt"]);
      }
      for (const [line, declaration] of [
        [6, 3],
        [11, 9],
        [16, 15],
      ] as const) {
        const result = await goToDefinition(index, {
          file: files["Use.kt"]!,
          line,
          column: columnInLines(KOTLIN_TYPE_VALUE_LINES, line, "Widget"),
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.definition.file).toBe(files["Use.kt"]);
          expect(result.definition.range.start.line).toBe(declaration);
        }
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves class and function type parameters to their declaration, with and without a same-named import alias", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-type-parameters-"));
    try {
      const files = await writeFixtureFiles(root, KOTLIN_TYPE_PARAMETER_FILES);
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const site of kotlinTypeParameterSites()) {
        const result = await goToDefinition(index, { file: files[site.file]!, line: site.line, column: site.column });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.definition.file).toBe(files[site.file]);
          expect(result.definition.range.start.line).toBe(site.declaration.line);
          expect(result.definition.range.start.column).toBe(site.declaration.column);
        }
      }
      for (const column of [14, 18]) {
        const alias = await goToDefinition(index, { file: files["Alias.kt"]!, line: 3, column });
        expect(alias.status).toBe("ok");
        if (alias.status === "ok") expect(alias.definition.file).toBe(files["Api.kt"]);
      }
      const references = await findReferences(index, { file: files["Api.kt"]!, line: 2, column: 7 });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        expect(references.referenceCoverage.state).toBe("complete");
        const linesIn = (file: string): number[] =>
          references.references.filter((site) => site.file === files[file]).map((site) => site.range.start.line);
        // The import line holds the `Widget` name and the `T` alias name.
        expect(linesIn("Alias.kt")).toEqual([2, 2, 3, 3]);
        expect(linesIn("Use.kt")).toEqual([2, 2]);
        expect(linesIn("Plain.kt")).toEqual([]);
        expect(linesIn("Decoy.kt")).toEqual([]);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("scopes class type parameters to their own declaration so same-named types elsewhere in the file keep resolving", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-type-parameter-leak-"));
    try {
      const lines = [
        "package app",
        "import lib.Widget as W",
        "class A { fun hello() = 1 }",
        "class Box<A>(val a: A)",
        "class Other { fun take(a: A): Int = a.hello() }",
        "class Widgets<W>(val w: W)",
        "fun use(x: W): W = x",
        "class Outer {",
        "    class Inner<A>(val a: A)",
        "    fun inside(a: A): Int = a.hello()",
        "}",
        "typealias Pair2<A> = Pair<A, A>",
        "fun after(a: A): Int = a.hello()",
        "",
      ];
      const files = await writeFixtureFiles(root, {
        "Main.kt": lines.join("\n"),
        "Lib.kt": "package lib\nclass Widget\n",
      });
      const main = files["Main.kt"]!;
      const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
      const gotoLine = async (line: number, token: string, occurrence = 0): Promise<[string, number] | null> => {
        let column = columnInLines(lines, line, token);
        for (let skipped = 0; skipped < occurrence; skipped += 1) {
          column = lines[line - 1]!.indexOf(token, column) + 1;
        }
        const result = await goToDefinition(index, { file: main, line, column });
        if (result.status !== "ok") return null;
        return [path.basename(result.definition.file), result.definition.range.start.line];
      };

      // Type uses outside a class's own declaration reach the peer class and the imported alias.
      expect(await gotoLine(5, "A")).toEqual(["Main.kt", 3]);
      expect(await gotoLine(5, "hello")).toEqual(["Main.kt", 3]);
      expect(await gotoLine(7, "W")).toEqual(["Lib.kt", 2]);
      expect(await gotoLine(7, "W", 1)).toEqual(["Lib.kt", 2]);
      expect(await gotoLine(10, "A")).toEqual(["Main.kt", 3]);
      expect(await gotoLine(10, "hello")).toEqual(["Main.kt", 3]);
      expect(await gotoLine(13, "A")).toEqual(["Main.kt", 3]);
      // Inside the declaring class the type parameter still wins.
      expect(await gotoLine(4, "A", 1)).toEqual(["Main.kt", 4]);
      expect(await gotoLine(6, "W", 2)).toEqual(["Main.kt", 6]);
      expect(await gotoLine(9, "A", 1)).toEqual(["Main.kt", 9]);
      expect(await gotoLine(12, "A", 1)).toEqual(["Main.kt", 12]);

      const classA = await findReferences(index, { file: main, line: 3, column: columnInLines(lines, 3, "A") });
      expect(classA.status).toBe("ok");
      if (classA.status === "ok") {
        const refLines = classA.references.map((site) => site.range.start.line);
        expect(refLines).toEqual([3, 5, 10, 13]);
      }
      const hello = await findReferences(index, { file: main, line: 3, column: columnInLines(lines, 3, "hello") });
      expect(hello.status).toBe("ok");
      if (hello.status === "ok") {
        expect(hello.references.map((site) => site.range.start.line)).toEqual([3, 5, 10, 13]);
      }

      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges.flatMap((edge) => {
        if (edge.label !== "calls") return [];
        return [`${graph.nodes.get(edge.from)?.name}->${graph.nodes.get(edge.to)?.name}`];
      });
      expect(calls.sort()).toEqual(["after->hello", "inside->hello", "take->hello"]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Kotlin extension and generic top-level functions", () => {
  // The package index names a function by its own name: an extension function is never declared under its receiver
  // type, and a generic function is declared like any other.
  it("resolves an import of each function and leaves a receiver type's name unresolved", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-function-imports-"));
    try {
      const consumer = [
        "package com.acme.app",
        "",
        "import com.acme.lib.shout",
        "import com.acme.lib.gen",
        "import com.acme.lib.ext",
        "import com.acme.lib.firstName",
        "import com.acme.lib.plain",
        "import com.acme.lib.String",
        "import com.acme.lib.List",
        "import com.acme.other.String as OtherString",
        "",
      ];
      const paths = await writeFixtureFiles(root, {
        "lib/Funs.kt": [
          "package com.acme.lib",
          "",
          "fun String.shout() {}",
          "fun <T> gen(x: T) {}",
          "fun <T> List<T>.ext() {}",
          "fun List<String>.firstName() = firstOrNull()",
          "fun plain() {}",
          "class Real",
          "",
        ].join("\n"),
        // A real declaration of a receiver's name in another package stays reachable.
        "other/Decoy.kt": ["package com.acme.other", "", "class String", ""].join("\n"),
        "app/Consumer.kt": consumer.join("\n"),
        // Java cannot import a Kotlin top-level function, but it can import a class.
        "app/UseFromJava.java": [
          "package com.acme.app;",
          "",
          "import com.acme.lib.shout;",
          "import com.acme.lib.Real;",
          "",
          "class UseFromJava {}",
          "",
        ].join("\n"),
      });

      const index = await buildProjectIndex(root, { cache: "off" });

      const resolvedImports = (relative: string): Record<string, string> =>
        Object.fromEntries(
          (index.byFile.get(fileIdentityKey(paths[relative]!))?.imports ?? []).map((binding) => [
            binding.from,
            typeof binding.resolved === "string" ? normalizePath(binding.resolved) : "external",
          ]),
        );
      const functions = paths["lib/Funs.kt"];
      expect(resolvedImports("app/Consumer.kt")).toEqual({
        "com.acme.lib.shout": functions,
        "com.acme.lib.gen": functions,
        "com.acme.lib.ext": functions,
        "com.acme.lib.firstName": functions,
        "com.acme.lib.plain": functions,
        "com.acme.lib.String": "external",
        "com.acme.lib.List": "external",
        "com.acme.other.String": paths["other/Decoy.kt"],
      });
      expect(resolvedImports("app/UseFromJava.java")).toEqual({
        "com.acme.lib.shout": "external",
        "com.acme.lib.Real": functions,
      });

      // Navigation agrees: the imported function opens its declaration, and the receiver type opens nothing.
      const consumerFile = paths["app/Consumer.kt"]!;
      const shout = await goToDefinition(index, {
        file: consumerFile,
        line: 3,
        column: columnInLines(consumer, 3, "shout"),
      });
      expect(shout.status).toBe("ok");
      if (shout.status === "ok") expect(shout.definition.localName).toBe("shout");
      const receiver = await goToDefinition(index, {
        file: consumerFile,
        line: 8,
        column: columnInLines(consumer, 8, "String"),
      });
      expect(receiver.status).toBe("not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Kotlin authoritative package imports", () => {
  it("keeps undeclared package names external while importing declared functions and types", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-authoritative-package-"));
    try {
      const paths = await writeFixtureFiles(root, JVM_PACKAGE_IMPORT_SOURCES);
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const row of JVM_PACKAGE_IMPORT_CASES.filter((entry) => entry.file.endsWith(".kt"))) {
        const file = paths[row.file]!;
        const module = index.byFile.get(fileIdentityKey(file));
        expect(module?.imports, row.file).toHaveLength(1);
        const resolved = module?.imports[0]?.resolved;
        if (row.target) {
          expect(resolved, row.file).toBe(paths[row.target.file]);
        } else {
          expect(resolved, row.file).toEqual({ external: row.specifier });
        }
        expect(module?.parserDegraded, row.file).toBeUndefined();
        expect(module?.importLookupIncomplete, row.file).toBeUndefined();
        const fileEdges = index.graph.edges
          .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(file))
          .flatMap((edge) => (edge.to.type === "file" ? [normalizePath(edge.to.path)] : []));
        expect(fileEdges, row.file).toEqual(row.target ? [paths[row.target.file]] : []);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Kotlin files that error recovery used to stall on", () => {
  // A stray `$` between two statements of a lambda, followed by names that start with a keyword and end in a decimal
  // digit above ASCII (U+0663, U+0967, U+1D7CE, U+FF11 and U+0661). With every symbol valid, the scanner read the rest of
  // the 225 bytes as one `_semi`, and recovery inserted one missing name after another: the parse took 15 to 100
  // seconds, and the projection of the tree then failed on its node limit, so the file was not indexed at all.
  const STRAY_DOLLAR_SOURCE =
    "{x\na\n$ s\u0663(a)\n  by\u0967(a)\n(a)\n  where\u{1d7ce}(a)\n  constructor\u0967(a)\n  instanceof\u{ff11}(a)\n  g(a)\n}\n\n" +
    "class C {\n  val p = a val\u0661 b\n}\n\nfun g(x: Int) = when (x) {\n  in\u0661 -> 1\n  else -> 2\n}\n\n" +
    "fun h() = when {\n  !is\u0967 -> 1\n  else -> 2\n}\n";

  it("indexes the file beside a normal file, with the error and the declarations around it", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-stray-dollar-"));
    try {
      expect(Buffer.byteLength(STRAY_DOLLAR_SOURCE)).toBe(225);
      const paths = await writeFixtureFiles(root, {
        "stray/Stray.kt": STRAY_DOLLAR_SOURCE,
        "ok/Normal.kt": "package ok\n\nclass Normal {\n  fun greet(): Int = 1\n}\n\nfun helper(): Int = 2\n",
        "app/Use.kt": "package app\n\nimport ok.helper\n\nfun use() = helper()\n",
      });

      const started = Date.now();
      const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
      // The bound is far from the milliseconds the build takes and from the tens of seconds it took.
      expect(Date.now() - started).toBeLessThan(15_000);

      const moduleOf = (relative: string) => index.byFile.get(fileIdentityKey(paths[relative]!));
      // The `$` is the one error. The class and both functions after it are read, and the file is not degraded.
      const stray = moduleOf("stray/Stray.kt");
      expect(stray?.nativeOutcome).toBe("used");
      expect(stray?.parserDegraded).toBeUndefined();
      expect(stray?.parseErrorRanges).toHaveLength(1);
      expect(stray?.locals.map((local) => local.localName)).toEqual(expect.arrayContaining(["C", "g", "h"]));
      // The file beside it is read in full, and its import resolves.
      const normal = moduleOf("ok/Normal.kt");
      expect(normal?.parseErrorRanges).toEqual([]);
      expect(normal?.locals.map((local) => local.localName)).toEqual(["Normal", "greet", "helper"]);
      expect(normalizePath(String(moduleOf("app/Use.kt")?.imports[0]?.resolved))).toBe(paths["ok/Normal.kt"]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Kotlin receiver member navigation", () => {
  it("resolves property and method navigation to the proven receiver, not a local or decoy member", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-receiver-nav-"));
    const file = path.join(root, "box.kt").replace(/\\/g, "/");
    const source = [
      "class Box {",
      "  val payload = 1",
      "  fun ping(): Int = payload",
      "}",
      "class Decoy {",
      "  val payload = 2",
      "  fun ping(): Int = payload",
      "}",
      "fun use(box: Box) {",
      "  val payload = 99",
      "  val ping = 99",
      "  val x = box.payload",
      "  box.ping()",
      "}",
      "fun other(decoy: Decoy) {",
      "  decoy.payload",
      "  decoy.ping()",
      "}",
      "",
    ].join("\n");
    await fsp.writeFile(file, source, "utf8");
    const columnOf = (line: number, token: string): number => {
      const text = source.split("\n")[line - 1];
      if (!text) throw new Error(`missing line ${line}`);
      const index = text.indexOf(token);
      if (index < 0) throw new Error(`token not found on line ${line}: ${token}`);
      return index + 1;
    };
    try {
      const index = await buildProjectIndex(root, { cache: "off" });

      const boxPayload = await goToDefinition(index, { file, line: 12, column: columnOf(12, "payload") });
      expect(boxPayload.status).toBe("ok");
      if (boxPayload.status === "ok") expect(boxPayload.definition.range.start.line).toBe(2);

      const boxPing = await goToDefinition(index, { file, line: 13, column: columnOf(13, "ping") });
      expect(boxPing.status).toBe("ok");
      if (boxPing.status === "ok") expect(boxPing.definition.range.start.line).toBe(3);

      const decoyPayload = await goToDefinition(index, { file, line: 16, column: columnOf(16, "payload") });
      expect(decoyPayload.status).toBe("ok");
      if (decoyPayload.status === "ok") expect(decoyPayload.definition.range.start.line).toBe(6);

      const localPayload = await goToDefinition(index, { file, line: 10, column: columnOf(10, "payload") });
      expect(localPayload.status).toBe("ok");
      if (localPayload.status === "ok") expect(localPayload.definition.range.start.line).toBe(10);

      const payloadRefs = await findReferences(index, { file, line: 2, column: columnOf(2, "payload") });
      expect(payloadRefs.status).toBe("ok");
      if (payloadRefs.status === "ok") {
        const payloadLines = payloadRefs.references.map((reference) => reference.range.start.line);
        expect(payloadLines).toEqual(expect.arrayContaining([2, 3, 12]));
        expect(payloadLines).not.toContain(6);
        expect(payloadLines).not.toContain(10);
        expect(payloadLines).not.toContain(16);
      }

      const pingRefs = await findReferences(index, { file, line: 3, column: columnOf(3, "ping") });
      expect(pingRefs.status).toBe("ok");
      if (pingRefs.status === "ok") {
        const pingLines = pingRefs.references.map((reference) => reference.range.start.line);
        expect(pingLines).toEqual(expect.arrayContaining([3, 13]));
        expect(pingLines).not.toContain(7);
        expect(pingLines).not.toContain(11);
        expect(pingLines).not.toContain(17);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Kotlin same-package sibling classes", () => {
  // #378: same-package Kotlin classes have implicit visibility, so a sibling class used as a
  // return type and constructed with a capitalized call must resolve and be referenced without
  // any import, while a same-named class in another package must stay out of both results.
  const targetLines = ["package p", "", "class Target"];
  const useLines = ["/*", "package q", "*/", "package p", "", "class Use {", "  fun make(): Target = Target()", "}"];
  const decoyTargetLines = ["package q", "", "class Target"];
  const decoyUseLines = ["package q", "", "class UseDecoy {", "  fun make(): Target = Target()", "}"];

  it("resolves sibling return types and constructor calls and excludes the other package", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-package-peer-"));
    try {
      const paths = await writeFixtureFiles(root, {
        "p/Target.kt": `${targetLines.join("\n")}\n`,
        "p/Use.kt": `${useLines.join("\n")}\n`,
        "q/Target.kt": `${decoyTargetLines.join("\n")}\n`,
        "q/UseDecoy.kt": `${decoyUseLines.join("\n")}\n`,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const targetPath = paths["p/Target.kt"]!;
      const usePath = paths["p/Use.kt"]!;
      const decoyPath = paths["q/Target.kt"]!;

      for (const [line, token] of [
        [7, "Target"],
        [7, "Target()"],
      ] as const) {
        const goto = await goToDefinition(index, {
          file: usePath,
          line,
          column: columnInLines(useLines, line, token),
        });
        expect(goto.status, `Use.kt:${line} must resolve`).toBe("ok");
        if (goto.status !== "ok") throw new Error("Expected the same-package class declaration");
        expect(normalizePath(goto.definition.file)).toBe(targetPath);
        expect(goto.definition.range.start.line).toBe(3);
      }

      const references = await findReferences(index, {
        file: targetPath,
        line: 3,
        column: columnInLines(targetLines, 3, "Target"),
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected same-package class references");
      const sites = references.references.map(
        (reference) => `${normalizePath(reference.file)}:${reference.range.start.line}`,
      );
      expect(sites).toContain(`${usePath}:7`);
      expect(references.references.some((reference) => normalizePath(reference.file) === decoyPath)).toBe(false);

      const decoyReferences = await findReferences(index, {
        file: decoyPath,
        line: 3,
        column: columnInLines(decoyTargetLines, 3, "Target"),
      });
      expect(decoyReferences.status).toBe("ok");
      if (decoyReferences.status !== "ok") throw new Error("Expected decoy package references");
      expect(decoyReferences.references.some((reference) => normalizePath(reference.file) === usePath)).toBe(false);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Kotlin implicit-receiver precedence", () => {
  it("attributes extension-body calls to receiver members and in-scope peer extensions", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-extension-body-"));
    try {
      const files = await writeFixtureFiles(root, KOTLIN_EXTENSION_RECEIVER_SOURCES);
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const mod of index.byFile.values()) expect(mod.parseErrorRanges).toEqual([]);
      const graph = await buildSymbolGraphDetailed(index);
      for (const [caller, target] of [
        ["render", "model/Box.kt"],
        ["display", "model/Box.kt"],
        ["crossFile", "app/Extensions.kt"],
        ["explicit", "app/Extensions.kt"],
      ] as const) {
        const calls = graph.edges.filter(
          (edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === caller,
        );
        expect(calls.map((edge) => graph.nodes.get(edge.to)?.file)).toEqual([files[target]]);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("lets inherited, non-private members beat same-package and wildcard-imported functions", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-inherited-member-"));
    try {
      await fsp.mkdir(path.join(root, "p"), { recursive: true });
      await fsp.mkdir(path.join(root, "q"), { recursive: true });
      const peer = normalizePath(path.join(root, "p", "Peer.kt"));
      await fsp.writeFile(peer, "package p\n\nfun hit(): Int = 1\n\nfun hidden(): Int = 3\n");
      await fsp.writeFile(path.join(root, "q", "Other.kt"), "package q\n\nfun hit(): Int = 2\n");
      await fsp.writeFile(
        path.join(root, "p", "Base.kt"),
        "package p\n\nopen class Base {\n    fun hit(): Int = 4\n    private fun hidden(): Int = 5\n}\n",
      );
      const lines = [
        "package p",
        "",
        "import q.*",
        "",
        "class Derived : Base() {",
        "    fun viaBase(): Int = hit()",
        "    fun privateBase(): Int = hidden()",
        "}",
        "",
        "fun run(): Int = hit()",
        "",
      ];
      const use = normalizePath(path.join(root, "p", "Use.kt"));
      await fsp.writeFile(use, lines.join("\n"));
      const index = await buildProjectIndex(root, { cache: "off" });
      const gotoLine = async (line: number, name: string) => {
        const result = await goToDefinition(index, { file: use, line, column: lines[line - 1]!.lastIndexOf(name) + 1 });
        return result.status === "ok"
          ? `${path.basename(result.definition.file)}:${result.definition.range.start.line}`
          : null;
      };
      // Inside Derived the inherited member wins; a private base member is not inherited; at top
      // level the package function beats `q.*`.
      expect(await gotoLine(6, "hit")).toBe("Base.kt:4");
      expect(await gotoLine(7, "hidden")).toBe("Peer.kt:5");
      expect(await gotoLine(10, "hit")).toBe("Peer.kt:3");
      const peerRefs = await findReferences(index, { file: peer, line: 3, column: 5 });
      if (peerRefs.status !== "ok") throw new Error("Expected package-function references");
      expect(
        peerRefs.references
          .filter((reference) => normalizePath(reference.file) === use)
          .map((reference) => reference.range.start.line),
      ).toEqual([10]);
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .map((edge) => `${graph.nodes.get(edge.from)?.name}->${path.basename(graph.nodes.get(edge.to)?.file ?? "")}`)
        .sort();
      expect(calls).toEqual(["privateBase->Peer.kt", "run->Peer.kt", "viaBase->Base.kt"]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("prefers an inherited member over a same-file top-level function, but not over a method-local one", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-same-file-top-level-"));
    try {
      const lines = [
        "package k",
        "",
        "open class Base {",
        "    fun hit(): Int = 4",
        "}",
        "",
        "fun hit(): Int = 1",
        "",
        "class Derived : Base() {",
        "    fun use(): Int = hit()",
        "    fun local(): Int {",
        "        fun hit(): Int = 9",
        "        return hit()",
        "    }",
        "}",
        "",
      ];
      const file = normalizePath(path.join(root, "Use.kt"));
      await fsp.writeFile(file, lines.join("\n"));
      const index = await buildProjectIndex(root, { cache: "off" });
      const gotoLine = async (line: number) => {
        const result = await goToDefinition(index, { file, line, column: lines[line - 1]!.lastIndexOf("hit") + 1 });
        return result.status === "ok" ? result.definition.range.start.line : null;
      };
      expect(await gotoLine(10)).toBe(4);
      expect(await gotoLine(13)).toBe(12);
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .map(
          (edge) =>
            `${graph.nodes.get(edge.from)?.name}->${graph.nodes.get(edge.to)?.name}@${edge.to.slice(edge.to.lastIndexOf("::") + 2)}`,
        )
        .sort();
      const baseHit = lines.slice(0, 3).join("\n").length + 1 + lines[3]!.indexOf("hit");
      const localHit = lines.slice(0, 11).join("\n").length + 1 + lines[11]!.indexOf("hit");
      expect(calls).toEqual([`local->hit@${localHit}`, `use->hit@${baseHit}`]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Kotlin package-qualified top-level calls", () => {
  it("follows a package path without an import while excluding another package", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-qualified-call-"));
    try {
      const useLines = ["package client", "fun call(): Int = org.math.sum(1, 2)"];
      const paths = await writeFixtureFiles(root, {
        "org/math/Calc.kt": "package org.math\nfun sum(a: Int, b: Int): Int = a + b",
        "org/other/Calc.kt": "package org.other\nfun sum(a: Int, b: Int): Int = -1",
        "client/Use.kt": useLines.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const result = await goToDefinition(index, {
        file: paths["client/Use.kt"]!,
        line: 2,
        column: columnInLines(useLines, 2, "sum"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected package-qualified function");
      expect(normalizePath(result.definition.file)).toBe(paths["org/math/Calc.kt"]);
      const references = await findReferences(index, {
        file: result.definition.file,
        line: result.definition.range.start.line,
        column: result.definition.range.start.column,
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected function references");
      expect(new Set(references.references.map((ref) => normalizePath(ref.file)))).toEqual(
        new Set([paths["org/math/Calc.kt"], paths["client/Use.kt"]]),
      );
      const graph = await buildSymbolGraphDetailed(index);
      const targets = graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "call")
        .map((edge) => normalizePath(graph.nodes.get(edge.to)!.file));
      expect(targets).toEqual([paths["org/math/Calc.kt"]]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Kotlin inherited member lookup", () => {
  it("reaches a grandparent through empty classes but not an unrelated owner", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-grandparent-"));
    try {
      const lines = ["package p", "fun call(): Int = Derived().run()"];
      const paths = await writeFixtureFiles(root, {
        "Grand.kt": "package p\nopen class Grand { fun run(): Int = 1 }",
        "Base.kt": "package p\nopen class Base : Grand()",
        "Derived.kt": "package p\nclass Derived : Base()",
        "Decoy.kt": "package p\nclass Decoy { fun run(): Int = -1 }",
        "Use.kt": lines.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const result = await goToDefinition(index, {
        file: paths["Use.kt"]!,
        line: 2,
        column: columnInLines(lines, 2, "run"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected inherited Kotlin function");
      expect(normalizePath(result.definition.file)).toBe(paths["Grand.kt"]);
      const graph = await buildSymbolGraphDetailed(index);
      const targets = graph.edges
        .filter(
          (edge) =>
            edge.label === "calls" &&
            graph.nodes.get(edge.from)?.name === "call" &&
            graph.nodes.get(edge.to)?.name === "run",
        )
        .map((edge) => normalizePath(graph.nodes.get(edge.to)!.file));
      expect(targets).toEqual([paths["Grand.kt"]]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Kotlin removed duplicate declarations", () => {
  it.each(DUPLICATE_DECLARATION_CASES.filter((candidate) => candidate.languageId === "kotlin"))(
    "binds the survivor after the $declarer duplicate is removed by $mutation, then returns to ambiguous",
    async ({ fixture, mutation, declarer }) => {
      await withDuplicateDeclarations(fixture, { cache: "disk", mutation, declarer }, async (project) => {
        expectDuplicateRemovalMatchesColdBuilds(fixture, project);
      });
    },
  );
});

describe("Kotlin restored declaration imports", () => {
  it.each(RESTORED_DECLARATION_FIXTURES.filter((fixture) => fixture.languageId === "kotlin"))(
    "restores an import when a differently named file declares its type again",
    async (fixture) => {
      await withRestoredDeclarationImport(fixture, "disk", async ({ restored, cold, owner, consumer, decoy }) => {
        expect(declarationImportTargets(restored, consumer)).toEqual(declarationImportTargets(cold, consumer));
        expect(declarationImportTargets(restored, consumer)).toEqual([`file:${fileIdentityKey(owner)}`]);
        expect(declarationImportTargets(restored, consumer)).not.toContain(`file:${fileIdentityKey(decoy)}`);
      });
    },
  );
});

describe("Kotlin qualified type imports", () => {
  it("does not attribute a qualified parameter type to a same-named import", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-qualified-type-"));
    try {
      const files = await writeFixtureFiles(root, KOTLIN_QUALIFIED_TYPE_SOURCES);
      const index = await buildProjectIndex(root, { cache: "off" });
      const graph = await buildSymbolGraphDetailed(index);
      const targets = (caller: string) =>
        graph.edges
          .filter((edge) => graph.nodes.get(edge.from)?.name === caller)
          .map((edge) => `${edge.label}:${graph.nodes.get(edge.to)?.file}:${graph.nodes.get(edge.to)?.name}`);
      expect(targets("qualified")).toContain(`uses:${files["other/Widget.kt"]}:Widget`);
      expect(targets("qualified")).toContain(`calls:${files["other/Widget.kt"]}:act`);
      expect(targets("qualified")).not.toContain(`uses:${files["lib/Widget.kt"]}:Widget`);
      expect(targets("qualified")).not.toContain(`calls:${files["lib/Widget.kt"]}:act`);
      expect(targets("bare")).toContain(`uses:${files["lib/Widget.kt"]}:Widget`);
      expect(targets("bare")).toContain(`calls:${files["lib/Widget.kt"]}:act`);
      expect(targets("generic")).toContain(`uses:${files["lib/Widget.kt"]}:Widget`);
      expect(targets("qualifiedGeneric")).not.toContain(`uses:${files["lib/Widget.kt"]}:Widget`);
      expect(targets("qualifiedGeneric")).toContain(`uses:${files["other/Widget.kt"]}:Widget`);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Kotlin qualified package and nested type identities", () => {
  it("keeps same-named imports, package types, nested types, and constructed receivers separate", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-qualified-review-"));
    try {
      const row = JVM_QUALIFIED_REVIEW_CASES[0];
      const files = await writeFixtureFiles(root, row.sources);
      const graph = await buildSymbolGraphDetailed(await buildProjectIndex(root, { cache: "off" }));
      const targets = (caller: string, label: string) =>
        graph.edges
          .filter((edge) => edge.label === label && graph.nodes.get(edge.from)?.name === caller)
          .map((edge) => `${graph.nodes.get(edge.to)?.file}::${graph.nodes.get(edge.to)?.name}`);
      for (const [caller, target, name] of [
        ["a", row.other, "Widget"],
        ["b", row.imported, "Widget"],
        ["c", row.nested, "Inner"],
        ["d", row.nested, "Inner"],
        ["e", row.other, "Widget"],
        ["bare", row.imported, "Widget"],
      ] as const)
        expect(targets(caller, "uses")).toContain(`${files[target]}::${name}`);
      expect(targets("a", "uses")).not.toContain(`${files[row.imported]}::Widget`);
      expect(targets("e", "uses")).not.toContain(`${files[row.imported]}::Widget`);
      for (const caller of ["c", "d"]) {
        expect(targets(caller, "uses")).not.toContain(`${files[row.otherNested]}::Inner`);
        expect(targets(caller, "calls")).toContain(`${files[row.nested]}::go`);
        expect(targets(caller, "calls")).not.toContain(`${files[row.otherNested]}::go`);
      }
      expect(targets("e", "calls")).toContain(`${files[row.other]}::act`);
      expect(targets("e", "calls")).not.toContain(`${files[row.imported]}::act`);
      expect(targets("shadow", "calls")).toContain(`${files[row.consumer]}::Widget`);
      expect(targets("shadow", "uses")).not.toContain(`${files[row.imported]}::Widget`);
      expect(targets("shadow", "calls")).not.toContain(`${files[row.other]}::Widget`);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

it("resolves a package-qualified Kotlin type despite a value parameter", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-value-shadow-type-"));
  try {
    const row = JVM_VALUE_SHADOW_CASES[1];
    const files = await writeFixtureFiles(root, row.sources);
    const graph = await buildSymbolGraphDetailed(await buildProjectIndex(root, { cache: "off" }));
    const targets = graph.edges
      .filter((edge) => edge.label === "uses" && graph.nodes.get(edge.from)?.name === "shadow")
      .map((edge) => `${graph.nodes.get(edge.to)?.file}::${graph.nodes.get(edge.to)?.name}`);
    expect(targets).toContain(`${files[row.target]}::Widget`);
    expect(targets).not.toContain(`${files[row.decoy]}::Widget`);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

describe("Kotlin interface inheritance", () => {
  const relationsOf = (graph: SymbolGraph): string[] =>
    graph.edges
      .filter((edge) => edge.label === "extends" || edge.label === "implements")
      .map((edge) => `${graph.nodes.get(edge.from)?.name}:${edge.label}:${graph.nodes.get(edge.to)?.name}`)
      .sort();
  const nodeNamed = (graph: SymbolGraph, name: string) => {
    const node = [...graph.nodes.values()].find((candidate) => candidate.name === name);
    if (!node) throw new Error(`Expected the ${name} node`);
    return node;
  };
  const implementationsOf = (index: ProjectIndex, graph: SymbolGraph, name: string): string[] => {
    const result = findImplementations(index, graph, nodeNamed(graph, name).id);
    if (result.status !== "ok") throw new Error(`Expected implementations of ${name}, got ${result.status}`);
    return result.implementations.map((match) => graph.nodes.get(match.symbolId)?.name ?? "").sort();
  };

  it("records sealed and fun interfaces as extends, and every interface as an interface symbol", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-interface-inheritance-"));
    try {
      await writeFixtureFiles(root, {
        "Forms.kt": [
          "interface P {",
          "    fun run()",
          "}",
          "",
          "sealed interface S : P",
          "",
          "fun interface F : P",
          "",
          "class W : S {",
          "    override fun run() {}",
          "}",
          "",
          "interface Lonely : P",
          "",
          "class K : Lonely {",
          "    override fun run() {}",
          "}",
          "",
        ].join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const graph = await buildSymbolGraphDetailed(index);
      expect(relationsOf(graph)).toEqual([
        "F:extends:P",
        "K:implements:Lonely",
        "Lonely:extends:P",
        "S:extends:P",
        "W:implements:S",
      ]);
      // The Kotlin grammar shares class_declaration between classes and interfaces; the interface keyword decides.
      expect(["P", "S", "F", "Lonely"].map((name) => nodeNamed(graph, name).kind)).toEqual([
        "interface",
        "interface",
        "interface",
        "interface",
      ]);
      expect(["W", "K"].map((name) => nodeNamed(graph, name).kind)).toEqual(["class", "class"]);
      // Implementers found through each child interface, and a valid empty answer for an interface nobody implements.
      expect(implementationsOf(index, graph, "P")).toEqual(["K", "W"]);
      expect(implementationsOf(index, graph, "S")).toEqual(["W"]);
      expect(implementationsOf(index, graph, "Lonely")).toEqual(["K"]);
      expect(implementationsOf(index, graph, "F")).toEqual([]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Kotlin base classes named without a constructor call", () => {
  const relationsOf = (graph: SymbolGraph): string[] =>
    graph.edges
      .filter((edge) => edge.label === "extends" || edge.label === "implements")
      .map((edge) => `${graph.nodes.get(edge.from)?.name}:${edge.label}:${graph.nodes.get(edge.to)?.name}`)
      .sort();
  const callsAt = (graph: SymbolGraph, file: string, line: number): string[] =>
    graph.edges
      .filter((edge) => edge.label === "calls" && edge.site?.file === file && edge.site.range.start.line === line)
      .map((edge) => `${graph.nodes.get(edge.to)?.name}@${graph.nodes.get(edge.to)?.file}`);

  it("resolves super.run() in such a class through go-to-definition and the graph, beside a same-named decoy", async () => {
    await expectKotlinSecondaryConstructorSuperCalls();
  });

  it("includes those super calls in references to the base member and excludes a same-named decoy base", async () => {
    await expectKotlinSecondaryConstructorSuperReferences();
  });

  it("reads a project Java class and interface named bare in a Kotlin base list", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-java-bare-base-"));
    try {
      const lines = [
        "package javamix",
        "",
        "class FromJava : Legacy {",
        "    constructor() : super()",
        "",
        "    fun go(): Int {",
        "        return super.run()",
        "    }",
        "}",
        "",
        "class FaceImpl : JavaFace {",
        "    override fun face(): Int = 2",
        "}",
        "",
        "class Both : Legacy, JavaFace {",
        "    constructor() : super()",
        "",
        "    override fun face(): Int = 3",
        "}",
        "",
      ];
      const files = await writeFixtureFiles(root, {
        "javamix/Legacy.java": [
          "package javamix;",
          "",
          "public class Legacy {",
          "    public Legacy() {}",
          "",
          "    public int run() {",
          "        return 1;",
          "    }",
          "}",
          "",
        ].join("\n"),
        "javamix/JavaFace.java": [
          "package javamix;",
          "",
          "public interface JavaFace {",
          "    int face();",
          "}",
          "",
        ].join("\n"),
        "javamix/Mixed.kt": lines.join("\n"),
        "decoy/Legacy.java": [
          "package decoy;",
          "",
          "public class Legacy {",
          "    public int run() {",
          "        return -1;",
          "    }",
          "}",
          "",
        ].join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const graph = await buildSymbolGraphDetailed(index);
      // A Java class is a class symbol and a Java interface an interface symbol, so both read their kind from the index.
      expect(relationsOf(graph)).toEqual([
        "Both:extends:Legacy",
        "Both:implements:JavaFace",
        "FaceImpl:implements:JavaFace",
        "FromJava:extends:Legacy",
      ]);
      for (const edge of graph.edges.filter((candidate) => candidate.label === "extends")) {
        expect(graph.nodes.get(edge.to)?.file).toBe(files["javamix/Legacy.java"]);
      }
      const call = await goToDefinition(index, {
        file: files["javamix/Mixed.kt"]!,
        line: 7,
        column: columnInLines(lines, 7, "run"),
      });
      expect(call.status).toBe("ok");
      if (call.status !== "ok") return;
      expect(call.definition.file).toBe(files["javamix/Legacy.java"]);
      expect(call.definition.range.start.line).toBe(6);
      expect(callsAt(graph, files["javamix/Mixed.kt"]!, 7)).toEqual([`run@${files["javamix/Legacy.java"]}`]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not read the delegate expression of an explicit delegation as a base", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-delegation-base-"));
    try {
      const lines = [
        "package deleg",
        "",
        "interface Face {",
        "    fun hello(): Int = 1",
        "}",
        "",
        "object DefaultFace : Face {",
        "    override fun hello(): Int = 2",
        "}",
        "",
        "class Delegating : Face by DefaultFace {",
        "    fun go(): Int {",
        "        return super.hello()",
        "    }",
        "}",
        "",
      ];
      const files = await writeFixtureFiles(root, { "Deleg.kt": lines.join("\n") });
      const index = await buildProjectIndex(root, { cache: "off" });
      const graph = await buildSymbolGraphDetailed(index);
      // The delegate object is a value, so it is neither a supertype nor the class `super` addresses.
      expect(relationsOf(graph)).toEqual(["DefaultFace:implements:Face", "Delegating:implements:Face"]);
      const call = await goToDefinition(index, {
        file: files["Deleg.kt"]!,
        line: 13,
        column: columnInLines(lines, 13, "hello"),
      });
      expect(call.status).toBe("not_found");
      expect(callsAt(graph, files["Deleg.kt"]!, 13)).toEqual([]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("proves a qualified base that the project declares and leaves one it does not declare open", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-qualified-omission-"));
    try {
      const lines = [
        "class Declared {",
        "    open class Inner",
        "}",
        "",
        "class Resolvable {",
        "    fun alpha(): Int = 1",
        "}",
        "",
        "class Unresolvable {",
        "    fun beta(): Int = 2",
        "}",
        "",
        "class FromDeclared : Declared.Inner() {",
        "    fun call(): Int = super.alpha()",
        "}",
        "",
        "class FromMissing : Missing.Base() {",
        "    fun call(): Int = super.beta()",
        "}",
        "",
      ];
      const files = await writeFixtureFiles(root, { "Main.kt": lines.join("\n") });
      const file = files["Main.kt"]!;
      const index = await buildProjectIndex(root, { cache: "off" });
      const referencesOf = async (line: number, token: string) => {
        const refs = await findReferences(index, { file, line, column: columnInLines(lines, line, token) });
        if (refs.status !== "ok") throw new Error(`Expected references at line ${line}`);
        return refs;
      };
      // The qualified base declares no `alpha`, but the open super call still leaves a same-name doubt.
      const alpha = await referencesOf(6, "alpha");
      expect(alpha.references.map((reference) => reference.range.start.line)).toEqual([6]);
      expect(alpha.referenceCoverage).toMatchObject({
        state: "partial",
        reasons: ["unaccounted_occurrence"],
        unaccountedOccurrence: { file, range: { start: { line: 14, column: columnInLines(lines, 14, "alpha") } } },
      });
      // `Missing.Base` names no declaration, so `FromMissing` may inherit a `beta` that the project declares: the open
      // `super.beta()` stays a candidate and the references to `Unresolvable.beta` are partial.
      const beta = await referencesOf(10, "beta");
      expect(beta.references.map((reference) => reference.range.start.line)).toEqual([10]);
      expect(beta.referenceCoverage?.state).toBe("partial");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
describeTypeParameterReceiverRows("kotlin", "Kotlin type parameter beside a same-named class");
