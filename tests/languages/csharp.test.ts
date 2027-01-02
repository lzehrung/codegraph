import { BATCH3_CASES } from "../helpers/header-parameter-fixture.js";
import { withBatch3Fixture } from "../helpers/csharp-java-batch3-fixture.js";
import { expectWrittenCalls } from "../helpers/written-receiver.js";
import { DESIGNATOR_USES_FIXTURES, expectDesignatorUses } from "../helpers/designator-uses-fixture.js";
import * as localsAndExports from "../../src/indexer/locals-and-exports.js";
import { getCachedReferenceCandidateFiles } from "../../src/indexer/navigation-references.js";
import type { BuildReport } from "../../src/indexer/types.js";
import fsp, { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fileIdentityKey, normalizePath } from "../../src/util/paths.js";
import {
  clearMemoryCache,
  tryLoadDetailedSymbolGraphSnapshot,
  writeDetailedSymbolGraphSnapshot,
} from "../../src/indexer/build-cache.js";
import { createTestIndexFromFiles } from "../test-utils.js";
import { findImplementations, findTypeHierarchy } from "../../src/indexer/type-hierarchy.js";
import { getUnresolvedImports } from "../../src/graphs/unresolved.js";
import {
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  listSymbols,
  type ProjectIndex,
  type SymbolGraph,
} from "../../src/index.js";
import { columnOf, writeFixtureFiles } from "./callable-consumer-fixtures.js";
import { runLanguageTests } from "./runner.js";
import type { LanguageTestDefinition } from "./types.js";
import {
  CSHARP_ALIAS_BOUNDARIES,
  csharpAliasBoundaryFixture,
  CSHARP_ALIAS_SHADOW_FILES,
  CSHARP_ALIAS_SHADOW_LINES,
  CSHARP_ALIAS_SHADOW_SITES,
} from "../helpers/csharp-alias-shadow-fixture.js";
import {
  CSHARP_INHERITED_ALIAS_CASES,
  CSHARP_INHERITED_ALIAS_CALL_CASES,
  CSHARP_INHERITED_TYPE_CASES,
} from "../helpers/csharp-inherited-alias-fixture.js";
import {
  expectInheritedAliasConsumers,
  expectInheritedAliasCallConsumers,
  expectInheritedTypeConsumers,
} from "../helpers/csharp-inherited-alias-assertions.js";
import {
  CSHARP_DOTTED_USING_CASES,
  csharpPartialGenericRootFixture,
  expectDottedUsingConsumers,
} from "../helpers/csharp-dotted-using-fixture.js";
import { expectUnicodeSymbolRangeIdentity } from "./unicode-symbol-range.js";
import {
  CSHARP_NEARER_RECEIVER_CASES,
  csharpNearerReceiverFixture,
  CSHARP_QUALIFIED_RECEIVER_TYPES,
  csharpQualifiedReceiverFixture,
} from "../helpers/csharp-qualified-receiver-fixture.js";
import { CSHARP_ALIAS_CALL_SPELLINGS, csharpAliasCallFixture } from "../helpers/csharp-alias-call-fixture.js";
import {
  RESTORED_DECLARATION_FIXTURES,
  declarationImportTargets,
  withRestoredDeclarationImport,
} from "../helpers/restored-declaration-import-fixture.js";
import { CSHARP_QUALIFIED_TYPE_SOURCES } from "../helpers/qualified-type-import-fixture.js";
import { CSHARP_SCOPE_READ_FILES, CSHARP_SCOPE_READ_LINES } from "../helpers/scope-binding-read-fixtures.js";
import { describeTypeParameterReceiverRows } from "../helpers/type-parameter-receiver-fixture.js";

const definition: LanguageTestDefinition = {
  id: "csharp",
  samples: [
    {
      name: "chunks C# structures",
      sourceFile: "csharp.sample.cs",
      exactChunks: [
        { type: "misc", kind: "code", startLine: 1, endLine: 3 },
        { type: "namespace", kind: "module", name: "MyNamespace", startLine: 4, endLine: 20 },
        { type: "class", kind: "class", name: "MyClass", startLine: 5, endLine: 10 },
        { type: "method", kind: "method", name: "MyMethod", startLine: 6, endLine: 10 },
        { type: "interface", kind: "interface", name: "IMyInterface", startLine: 11, endLine: 14 },
        { type: "method", kind: "method", name: "InterfaceMethod", startLine: 12, endLine: 14 },
        { type: "enum", kind: "enum", name: "MyEnum", startLine: 15, endLine: 20 },
      ],
    },
  ],
  parity: {
    sampleDir: "csharp",
    exact: {
      dependencyGraph: [
        {
          from: "Main.cs",
          to: { type: "file", path: "Utils.cs" },
        },
        {
          from: "Main.cs",
          to: { type: "file", path: "Helpers.cs" },
        },
        {
          from: "AliasOnly.cs",
          to: { type: "file", path: "Utils.cs" },
        },
        {
          from: "NamespaceAlias.cs",
          to: { type: "external", name: "System.Collections.Generic" },
        },
        {
          from: "GlobalUsings.cs",
          to: { type: "external", name: "System.Text" },
        },
        {
          from: "GlobalUsings.cs",
          to: { type: "file", path: "Shared.cs" },
        },
      ],
      symbols: [
        {
          file: "AdvancedTypes.cs",
          symbols: [
            { name: "IRunnable", kind: "interface" },
            { name: "Run", kind: "function" },
            { name: "Toolbox", kind: "class" },
            { name: "NestedTool", kind: "class" },
            { name: "Execute", kind: "function" },
            { name: "Mode", kind: "type" },
            { name: "Fast", kind: "variable" },
            { name: "Slow", kind: "variable" },
          ],
        },
        {
          file: "RecordTypes.cs",
          symbols: [
            { name: "ISized", kind: "interface" },
            { name: "Size", kind: "variable" },
            { name: "Point", kind: "class" },
            { name: "X", kind: "variable" },
            { name: "Y", kind: "variable" },
            { name: "NamedShape", kind: "class" },
            { name: "Size", kind: "variable" },
          ],
        },
      ],
      references: [
        {
          name: "find references for an is-pattern bound variable includes its usage site",
          file: "PatternMatching.cs",
          line: 7,
          column: 29,
          references: [
            { file: "PatternMatching.cs", line: 7 },
            { file: "PatternMatching.cs", line: 9 },
          ],
        },
      ],
    },
    goToDefinition: [
      {
        name: "go to definition resolves an is-pattern bound variable from its usage site",
        file: "PatternMatching.cs",
        line: 9,
        column: 42,
        expectedDefinition: { file: "PatternMatching.cs", line: 7 },
      },
      {
        name: "go to definition resolves a type through a global using namespace",
        file: "GlobalUsings.cs",
        line: 10,
        column: 9,
        expectedDefinition: { file: "Shared.cs", line: 3 },
      },
    ],
  },
};

runLanguageTests(definition);

it("uses the C# declaring part's imports for a partial member and an inherited field", async () => {
  await expectWrittenCalls(
    {
      "A/Repo.cs": "namespace A;\npublic class Repo { public void Save() {} }\n",
      "B/Repo.cs": "namespace B;\npublic class Repo { public void Save() {} }\n",
      "Fields.cs": `using A;
namespace App;
class Base { protected Repo inherited; }
partial class Main { Repo repo; }
`,
      "Methods.cs": `using B;
namespace App;
partial class Main : Base {
  void Part() => this.repo.Save();
  void Inherited() => inherited.Save();
  void Conditional() => repo?.Save();
}
class Derived(Repo inherited) : Base {
  void Explicit() => this.inherited.Save();
}
class Hiding : Base {
  public new Repo inherited;
  void Hidden() => base.inherited.Save();
}
`,
    },
    "Methods.cs",
    { file: "A/Repo.cs", line: 2, token: "Save" },
    { file: "B/Repo.cs", line: 2, token: "Save" },
    { 4: "Part", 5: "Inherited", 6: "Conditional", 9: "Explicit", 13: "Hidden" },
  );
});

it("does not use a same-named C# alias at named arguments or initializer designators", async () => {
  const fixture = DESIGNATOR_USES_FIXTURES.csharp;
  await withBatch3Fixture("cg-csharp-designator-uses-", fixture.sources, async (project) => {
    await expectDesignatorUses(project, await buildProjectIndex(project.root, { cache: "off" }), fixture);
  });
});

describe("C# Unicode symbol ranges (C11)", () => {
  it("publishes a UTF-16 string index for a method name preceded by multibyte text", async () => {
    await expectUnicodeSymbolRangeIdentity({
      fileName: "Widget.cs",
      source: "// café ☕ prüfung\n/* über */ public class Widget {\n\tpublic int Créer() {\n\t\treturn 1;\n\t}\n}\n",
      symbolName: "Créer",
    });
  });
});

describe("C# module declarations", () => {
  it("keeps local functions local and classifies delegates as declared types", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-module-declarations-"));
    const file = path.join(root, "Declarations.cs");
    const source = "delegate void Notify(); class Holder { void M() { void Local() {} } }";
    try {
      await writeFile(file, source, "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const module = index.byFile.get(fileIdentityKey(file));
      const notify = module?.locals.find((symbol) => symbol.localName === "Notify");

      expect(module?.exports).toContainEqual(expect.objectContaining({ type: "local", exportedAs: "Notify" }));
      expect(module?.exports).not.toContainEqual(expect.objectContaining({ type: "local", exportedAs: "Local" }));
      expect(module?.locals).toContainEqual(expect.objectContaining({ localName: "Local" }));
      expect(notify?.kind).toBe("type");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C# .csx script files", () => {
  it("classifies a System.* import as resolved stdlib, not unresolved", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-csx-stdlib-"));
    const file = path.join(root, "script.csx");
    try {
      await writeFile(file, 'using System;\nConsole.WriteLine("hi");\n', "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const unresolved = getUnresolvedImports(index.graph, { projectRoot: root });
      expect(unresolved.map((entry) => entry.name)).not.toContain("System");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("still reports a genuinely unknown package import in a .csx file as unresolved", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-csx-unresolved-"));
    const file = path.join(root, "script.csx");
    try {
      await writeFile(file, "using Some.Unknown.Package;\n", "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const unresolved = getUnresolvedImports(index.graph, { projectRoot: root });
      expect(unresolved.map((entry) => entry.name)).toContain("Some.Unknown.Package");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function edgesFrom(index: ProjectIndex, file: string): ProjectIndex["graph"]["edges"] {
  return index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(file));
}

describe("C# namespace aliases", () => {
  it("finds member references through a split namespace alias across directories", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-namespace-split-alias-refs-"));
    const widgetFile = path.join(root, "Types", "Widget.cs");
    const helperFile = path.join(root, "Helpers", "Helper.cs");
    const useFile = path.join(root, "Consumer", "Use.cs");
    const targetLines = ["namespace Shared;", "public class Widget {", "  public static void Build() {}", "}"];
    const useLines = ["using S = Shared;", "class Use {", "  void M() { S::Widget.Build(); }", "}"];
    try {
      await mkdir(path.dirname(widgetFile), { recursive: true });
      await mkdir(path.dirname(helperFile), { recursive: true });
      await mkdir(path.dirname(useFile), { recursive: true });
      await writeFile(widgetFile, targetLines.join("\n") + "\n", "utf8");
      await writeFile(helperFile, "namespace Shared; public class Helper {}\n", "utf8");
      await writeFile(useFile, useLines.join("\n") + "\n", "utf8");

      const index = await createTestIndexFromFiles(root, [widgetFile, helperFile, useFile]);
      const alias = index.byFile
        .get(fileIdentityKey(useFile))
        ?.imports.find((binding) => binding.kind === "namespace" && binding.localNS === "S");
      expect(alias?.resolved).toBeUndefined();

      const goto = await goToDefinition(index, {
        file: useFile,
        line: 3,
        column: columnOf(useLines, 3, "Widget"),
      });
      expect(goto.status).toBe("ok");
      if (goto.status !== "ok") throw new Error("Expected namespace-alias member navigation");
      expect(fileIdentityKey(goto.definition.file)).toBe(fileIdentityKey(widgetFile));
      expect(goto.definition.localName).toBe("Widget");
      const { getCachedReferenceCandidateFiles } = await import("../../src/indexer/navigation-references.js");
      const candidates = getCachedReferenceCandidateFiles(index, goto.definition, ["Widget"], false, "csharp");
      expect(candidates.map(fileIdentityKey)).toContain(fileIdentityKey(useFile));

      const references = await findReferences(index, {
        file: widgetFile,
        line: 2,
        column: columnOf(targetLines, 2, "Widget"),
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected namespace-alias references");
      expect(
        references.references.some((reference) => fileIdentityKey(reference.file) === fileIdentityKey(useFile)),
      ).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("follows the new namespace mapping when the same root is rebuilt after the declaring file moves", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-namespace-rebuild-"));
    const first = path.join(root, "First.cs");
    const second = path.join(root, "Second.cs");
    const main = path.join(root, "Main.cs");
    try {
      await writeFile(first, "namespace Project.Model;\npublic class Widget {}\n", "utf8");
      await writeFile(main, "using A = Project.Model;\nclass Program { void M() { A.Widget.Do(); } }\n", "utf8");
      const initial = await buildProjectIndexFromFiles(root, [first, main]);
      expect(edgesFrom(initial, main).map((edge) => edge.to)).toEqual([
        { type: "file", path: first.replace(/\\/g, "/") },
      ]);

      // Rebuilding the same root must not reuse the cached namespace-to-file mapping.
      await rm(first);
      await writeFile(second, "namespace Project.Model;\npublic class Widget { public static void Do() {} }\n", "utf8");
      const rebuilt = await buildProjectIndexFromFiles(root, [second, main]);
      expect(edgesFrom(rebuilt, main).map((edge) => edge.to)).toEqual([
        { type: "file", path: second.replace(/\\/g, "/") },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  describe("C# type alias across a split namespace", () => {
    it("equates @-escaped namespace segments when the alias names the type", async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-verbatim-ns-"));
      try {
        const useLines = ["using PT = N.Point;", "class Use {", "  int M() { return PT.Sum(); }", "}"];
        const paths = await writeFixtureFiles(root, {
          "Point.cs": "namespace @N;\npublic class Point {\n  public int Sum() => 1;\n}\n",
          "Other.cs": "namespace @N;\npublic class Other {}\n",
          "Use.cs": `${useLines.join("\n")}\n`,
        });
        const index = await buildProjectIndex(root, { cache: "off" });
        const member = await goToDefinition(index, {
          file: paths["Use.cs"]!,
          line: 3,
          column: columnOf(useLines, 3, "Sum"),
        });
        expect(member.status === "ok" && fileIdentityKey(member.definition.file)).toBe(
          fileIdentityKey(paths["Point.cs"]!),
        );
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it("resolves a nested namespace type and ignores Point in the outer namespace", async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-nested-"));
      try {
        const useLines = ["using PT = N.Inner.Point;", "class Use {", "  int M() { return PT.Sum(); }", "}"];
        const paths = await writeFixtureFiles(root, {
          "Inner.cs":
            "namespace N {\n  namespace Inner {\n    public class Point {\n      public int Sum() => 1;\n    }\n  }\n}\n",
          "Other.cs": "namespace N.Inner {\n  public class Other {}\n}\n",
          "Decoy.cs": "namespace N {\n  public class Point {\n    public int Sum() => 9;\n  }\n}\n",
          "Use.cs": `${useLines.join("\n")}\n`,
        });
        const index = await buildProjectIndex(root, { cache: "off" });
        const member = await goToDefinition(index, {
          file: paths["Use.cs"]!,
          line: 3,
          column: columnOf(useLines, 3, "Sum"),
        });
        expect(member.status === "ok" && fileIdentityKey(member.definition.file)).toBe(
          fileIdentityKey(paths["Inner.cs"]!),
        );
        if (member.status === "ok") expect(member.definition.range.start.line).toBe(4);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});

describe("C# record components", () => {
  describe.each(BATCH3_CASES.filter((batch3Case) => batch3Case.language === "csharp"))(
    "C# record and primary-constructor parameters, attribute names, and static receivers: $name",
    ({ sources, check }) => {
      it("resolves through goto, references, and the detailed graph", async () => {
        await withBatch3Fixture("cg-csharp-batch3-", sources, async (fixture) => {
          await check(fixture, await buildProjectIndex(fixture.root, { cache: "off" }));
        });
      });
    },
  );
});

describe("C# method parameters as locals", () => {
  it("lists a method parameter as a local and resolves it through goto", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-method-params-"));
    const file = path.join(root, "Params.cs");
    const lines = [
      "public class Greeter {",
      "  public void Greet(string name, int times) {",
      "    System.Console.WriteLine(name);",
      "  }",
      "  void Method(ref readonly int value) {}",
      "  int Read() { return this.value; }",
      "}",
      "",
    ];
    const source = lines.join("\n");
    try {
      await writeFile(file, source, "utf8");
      const index = await createTestIndexFromFiles(root, [file]);

      const symbols = listSymbols(index, { file });
      const nameParam = symbols.filter((symbol) => symbol.name === "name");
      expect(nameParam.length).toBeGreaterThan(0);

      // `name` is used inside the method body; goto resolves it to the parameter declaration.
      const goto = await goToDefinition(index, { file, line: 3, column: columnOf(lines, 3, "name") });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") {
        expect(goto.definition.localName).toBe("name");
        expect(goto.definition.range.start.line).toBe(2);
      }
      expect(await goToDefinition(index, { file, line: 6, column: columnOf(lines, 6, "value") })).toMatchObject({
        status: "not_found",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C# same-namespace sibling visibility", () => {
  // #378: a type declared in the same namespace is visible without a using directive, so the
  // sibling type must resolve and be referenced, while a same-named type in another namespace
  // must stay out of both results.
  const targetLines = ["namespace P;", "public class Target {}"];
  const useLines = ["namespace P;", "public class Use {", "  Target Make() => new Target();", "}"];
  const decoyTargetLines = ["namespace Q;", "public class Target {}"];
  const decoyUseLines = ["namespace Q;", "public class UseDecoy {", "  Target Make() => new Target();", "}"];

  it("resolves sibling return types and constructors and excludes the other namespace", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-namespace-peer-"));
    try {
      const paths = await writeFixtureFiles(root, {
        "Target.cs": `${targetLines.join("\n")}\n`,
        "Use.cs": `${useLines.join("\n")}\n`,
        "Q/DecoyTarget.cs": `${decoyTargetLines.join("\n")}\n`,
        "Q/DecoyUse.cs": `${decoyUseLines.join("\n")}\n`,
      });
      const index = await buildProjectIndexFromFiles(root, [
        paths["Target.cs"]!,
        paths["Use.cs"]!,
        paths["Q/DecoyTarget.cs"]!,
        paths["Q/DecoyUse.cs"]!,
      ]);
      const targetPath = paths["Target.cs"]!;
      const usePath = paths["Use.cs"]!;

      for (const token of ["Target", "Target()"]) {
        const goto = await goToDefinition(index, {
          file: usePath,
          line: 3,
          column: columnOf(useLines, 3, token),
        });
        expect(goto.status, `Use.cs:3 ${token} must resolve`).toBe("ok");
        if (goto.status !== "ok") throw new Error("Expected the same-namespace class declaration");
        expect(normalizePath(goto.definition.file)).toBe(targetPath);
        expect(goto.definition.range.start.line).toBe(2);
      }

      const references = await findReferences(index, {
        file: targetPath,
        line: 2,
        column: columnOf(targetLines, 2, "Target"),
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected same-namespace class references");
      expect(
        references.references.map((reference) => `${normalizePath(reference.file)}:${reference.range.start.line}`),
      ).toContain(`${usePath}:3`);
      expect(references.references.some((reference) => normalizePath(reference.file) === paths["Q/DecoyUse.cs"])).toBe(
        false,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the other namespace out of a sibling reference scan", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-namespace-decoy-"));
    try {
      const paths = await writeFixtureFiles(root, {
        "Target.cs": `${targetLines.join("\n")}\n`,
        "Use.cs": `${useLines.join("\n")}\n`,
        "Q/DecoyTarget.cs": `${decoyTargetLines.join("\n")}\n`,
        "Q/DecoyUse.cs": `${decoyUseLines.join("\n")}\n`,
      });
      const index = await buildProjectIndexFromFiles(root, [
        paths["Target.cs"]!,
        paths["Use.cs"]!,
        paths["Q/DecoyTarget.cs"]!,
        paths["Q/DecoyUse.cs"]!,
      ]);
      const references = await findReferences(index, {
        file: paths["Target.cs"]!,
        line: 2,
        column: columnOf(targetLines, 2, "Target"),
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected same-namespace class references");
      expect(references.references.some((reference) => normalizePath(reference.file) === paths["Q/DecoyUse.cs"])).toBe(
        false,
      );
      const decoyReferences = await findReferences(index, {
        file: paths["Q/DecoyTarget.cs"]!,
        line: 2,
        column: columnOf(decoyTargetLines, 2, "Target"),
      });
      expect(decoyReferences.status).toBe("ok");
      if (decoyReferences.status !== "ok") throw new Error("Expected decoy namespace references");
      expect(decoyReferences.references.some((reference) => normalizePath(reference.file) === paths["Use.cs"])).toBe(
        false,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C# same-file namespace boundaries", () => {
  const lines = [
    "namespace Q { public class Target {} class Direct { Target DirectMake() => new Target(); } }",
    "namespace P { class Rejected { Target RejectedMake() => new Target(); } }",
    "namespace Q { class Allowed { Target AllowedMake() => new Target(); } }",
    "class GlobalRejected { Target GlobalMake() => new Target(); }",
    "namespace Q.Child { class Nested { Target NestedMake() => new Target(); } }",
    "namespace P { class Shadow { int Local() { int Target = 1; return Target; } } }",
    "namespace Q { internal class Hidden {} }",
    "namespace Q { class HiddenUse { Hidden InternalMake() => new Hidden(); } }",
    "namespace P { class Qualified { Q.Target QualifiedMake() => new Q.Target(); } }",
    "namespace P { class RootQualified { global::Q.Target RootMake() => new global::Q.Target(); } }",
    "namespace Q { class Unknown { Missing.Target UnknownMake() => new Missing.Target(); } }",
  ];

  it("resolves only visible declarations and finds uses in reopened namespaces", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-local-namespace-"));
    try {
      const paths = await writeFixtureFiles(root, { "Use.cs": lines.join("\n") });
      const file = paths["Use.cs"]!;
      const index = await buildProjectIndexFromFiles(root, [file]);
      for (const line of [1, 2, 3, 4, 5]) {
        const result = await goToDefinition(index, {
          file,
          line,
          column: columnOf(lines, line, "new Target") + 4,
        });
        const visible = line === 1 || line === 3 || line === 5;
        expect(result.status, `constructor on line ${line}`).toBe(visible ? "ok" : "not_found");
        if (result.status === "ok") {
          expect(result.definition.range.start).toMatchObject({ line: 1, column: columnOf(lines, 1, "Target") });
        }
      }
      for (const [line, token, visible] of [
        [9, "new Q.", true],
        [10, "new global::Q.", true],
        [11, "new Missing.", false],
      ] as const) {
        const qualified = await goToDefinition(index, {
          file,
          line,
          column: columnOf(lines, line, token) + token.length,
        });
        expect(qualified.status, `qualified constructor on line ${line}`).toBe(visible ? "ok" : "not_found");
        if (qualified.status === "ok") expect(qualified.definition.range.start.line).toBe(1);
      }
      const shadow = await goToDefinition(index, {
        file,
        line: 6,
        column: columnOf(lines, 6, "return Target") + 7,
      });
      expect(shadow.status).toBe("ok");
      if (shadow.status !== "ok") throw new Error("Expected the local variable");
      expect(shadow.definition.range.start).toMatchObject({ line: 6, column: columnOf(lines, 6, "Target") });

      const hidden = await goToDefinition(index, {
        file,
        line: 8,
        column: columnOf(lines, 8, "new Hidden") + 4,
      });
      expect(hidden.status).toBe("ok");
      if (hidden.status !== "ok") throw new Error("Expected the same-file internal class");
      expect(hidden.definition.range.start.line).toBe(7);
      const hiddenReferences = await findReferences(index, { file, line: 7, column: columnOf(lines, 7, "Hidden") });
      expect(hiddenReferences.status).toBe("ok");
      if (hiddenReferences.status !== "ok") throw new Error("Expected same-file internal class references");
      expect(hiddenReferences.references.map((reference) => reference.range.start.line).sort()).toEqual([7, 8, 8]);
      const references = await findReferences(index, { file, line: 1, column: columnOf(lines, 1, "Target") });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected namespace type references");
      expect(references.references.map((reference) => reference.range.start.line).sort((a, b) => a - b)).toEqual([
        1, 1, 1, 3, 3, 5, 5, 9, 9, 10, 10,
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not create constructor edges across unrelated namespace regions", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-local-namespace-graph-"));
    try {
      const paths = await writeFixtureFiles(root, { "Use.cs": lines.join("\n") });
      const index = await buildProjectIndexFromFiles(root, [paths["Use.cs"]!]);
      const graph = await buildSymbolGraphDetailed(index);
      const constructors = graph.edges
        .filter((edge) => edge.label === "instantiates" && graph.nodes.get(edge.to)?.name === "Target")
        .map((edge) => graph.nodes.get(edge.from)?.name)
        .sort();
      expect(constructors).toEqual(["AllowedMake", "DirectMake", "NestedMake", "QualifiedMake", "RootMake"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C# partial class members across files", () => {
  // #378: members declared in one part file are the same owner as the call site in the other part
  // file, so navigation, references, and the detailed graph must all connect them. A third
  // same-namespace file must resolve the shared partial type without treating the parts as
  // competing exports.
  const partALines = [
    "namespace P;",
    "public partial class Box {",
    "  public void Helper() {}",
    "  public static void Left() {}",
    "}",
  ];
  const partBLines = [
    "namespace P;",
    "public partial class Box {",
    "  void Use() {",
    "    this.Helper();",
    "  }",
    "  public void Other() {}",
    "  public static void Right() {}",
    "}",
  ];
  const callerLines = [
    "namespace P;",
    "class Caller {",
    "  Box Make() => new Box();",
    "  void Run() {",
    "    var box = new Box();",
    "    box.Helper();",
    "    box.Other();",
    "    Box.Left();",
    "    Box.Right();",
    "  }",
    "}",
  ];
  const decoyLines = [
    "namespace Q;",
    "public partial class Box {",
    "  public void Helper() {}",
    "  void DecoyUse() {",
    "    this.Helper();",
    "  }",
    "}",
  ];
  const namespaceDecoyLines = ["namespace Q;", "public partial class Box {", "  public void Helper() {}", "}"];
  const nestedDecoyLines = [
    "namespace P;",
    "public partial class Outer {",
    "  public partial class Box {",
    "    public void Helper() {}",
    "  }",
    "}",
  ];
  const nonPartialDecoyLines = ["namespace R;", "public class Box {", "  public void Helper() {}", "}"];

  function expectedBoxRepresentative(partAPath: string, partBPath: string): string {
    return fileIdentityKey(partAPath) < fileIdentityKey(partBPath) ? partAPath : partBPath;
  }

  function happyPathFiles(): Record<string, string> {
    return {
      "Box.A.cs": `${partALines.join("\n")}\n`,
      "Box.B.cs": `${partBLines.join("\n")}\n`,
      "Caller.cs": `${callerLines.join("\n")}\n`,
      "Q/Box.Decoy.cs": `${decoyLines.join("\n")}\n`,
      "Decoy.Namespace.cs": `${namespaceDecoyLines.join("\n")}\n`,
      "Decoy.Nested.cs": `${nestedDecoyLines.join("\n")}\n`,
      "Decoy.NonPartial.cs": `${nonPartialDecoyLines.join("\n")}\n`,
    };
  }

  async function assertSharedPartialConsumers(index: ProjectIndex, paths: Record<string, string>): Promise<string> {
    const partAPath = paths["Box.A.cs"]!;
    const partBPath = paths["Box.B.cs"]!;
    const callerPath = paths["Caller.cs"]!;
    const decoyPath = paths["Q/Box.Decoy.cs"]!;
    const namespaceDecoyPath = paths["Decoy.Namespace.cs"]!;
    const nestedPath = paths["Decoy.Nested.cs"]!;
    const nonPartialPath = paths["Decoy.NonPartial.cs"]!;
    const representative = expectedBoxRepresentative(partAPath, partBPath);
    const decoyFiles = new Set([decoyPath, namespaceDecoyPath, nestedPath, nonPartialPath]);

    const goto = await goToDefinition(index, {
      file: partBPath,
      line: 4,
      column: columnOf(partBLines, 4, "Helper"),
    });
    expect(goto.status).toBe("ok");
    if (goto.status !== "ok") throw new Error("Expected the partial-class member declaration");
    expect(normalizePath(goto.definition.file)).toBe(partAPath);
    expect(goto.definition.range.start.line).toBe(3);

    const gotoBox = await goToDefinition(index, {
      file: callerPath,
      line: 3,
      column: columnOf(callerLines, 3, "Box Make"),
    });
    expect(gotoBox.status).toBe("ok");
    if (gotoBox.status !== "ok") throw new Error("Expected the shared partial type");
    expect(normalizePath(gotoBox.definition.file)).toBe(representative);

    const gotoNewBox = await goToDefinition(index, {
      file: callerPath,
      line: 5,
      column: columnOf(callerLines, 5, "new Box") + 4,
    });
    expect(gotoNewBox.status).toBe("ok");
    if (gotoNewBox.status !== "ok") throw new Error("Expected the constructed partial type");
    expect(normalizePath(gotoNewBox.definition.file)).toBe(representative);

    const gotoHelper = await goToDefinition(index, {
      file: callerPath,
      line: 6,
      column: columnOf(callerLines, 6, "Helper"),
    });
    expect(gotoHelper.status).toBe("ok");
    if (gotoHelper.status !== "ok") throw new Error("Expected Helper through the resolved Box");
    expect(normalizePath(gotoHelper.definition.file)).toBe(partAPath);
    expect(gotoHelper.definition.range.start.line).toBe(3);

    const gotoOther = await goToDefinition(index, {
      file: callerPath,
      line: 7,
      column: columnOf(callerLines, 7, "Other"),
    });
    expect(gotoOther.status).toBe("ok");
    if (gotoOther.status !== "ok") throw new Error("Expected Other through the resolved Box");
    expect(normalizePath(gotoOther.definition.file)).toBe(partBPath);
    expect(gotoOther.definition.range.start.line).toBe(6);

    const gotoLeft = await goToDefinition(index, {
      file: callerPath,
      line: 8,
      column: columnOf(callerLines, 8, "Left"),
    });
    expect(gotoLeft.status).toBe("ok");
    if (gotoLeft.status !== "ok") throw new Error("Expected Left through the resolved Box");
    expect(normalizePath(gotoLeft.definition.file)).toBe(partAPath);
    expect(gotoLeft.definition.range.start.line).toBe(4);

    const gotoRight = await goToDefinition(index, {
      file: callerPath,
      line: 9,
      column: columnOf(callerLines, 9, "Right"),
    });
    expect(gotoRight.status).toBe("ok");
    if (gotoRight.status !== "ok") throw new Error("Expected Right through the resolved Box");
    expect(normalizePath(gotoRight.definition.file)).toBe(partBPath);
    expect(gotoRight.definition.range.start.line).toBe(7);

    const helperReferences = await findReferences(index, {
      file: partAPath,
      line: 3,
      column: columnOf(partALines, 3, "Helper"),
    });
    expect(helperReferences.status).toBe("ok");
    if (helperReferences.status !== "ok") throw new Error("Expected partial-class member references");
    const helperSites = helperReferences.references.map(
      (reference) => `${normalizePath(reference.file)}:${reference.range.start.line}`,
    );
    expect(helperSites).toContain(`${partBPath}:4`);
    expect(helperSites).toContain(`${callerPath}:6`);
    expect(helperReferences.references.some((reference) => decoyFiles.has(normalizePath(reference.file)))).toBe(false);

    const leftReferences = await findReferences(index, {
      file: partAPath,
      line: 4,
      column: columnOf(partALines, 4, "Left"),
    });
    expect(leftReferences.status).toBe("ok");
    if (leftReferences.status !== "ok") throw new Error("Expected static Left references");
    const leftSites = leftReferences.references.map(
      (reference) => `${normalizePath(reference.file)}:${reference.range.start.line}`,
    );
    expect(leftSites).toContain(`${callerPath}:8`);
    expect(leftReferences.references.some((reference) => decoyFiles.has(normalizePath(reference.file)))).toBe(false);

    const rightReferences = await findReferences(index, {
      file: partBPath,
      line: 7,
      column: columnOf(partBLines, 7, "Right"),
    });
    expect(rightReferences.status).toBe("ok");
    if (rightReferences.status !== "ok") throw new Error("Expected static Right references");
    const rightSites = rightReferences.references.map(
      (reference) => `${normalizePath(reference.file)}:${reference.range.start.line}`,
    );
    expect(rightSites).toContain(`${callerPath}:9`);
    expect(rightReferences.references.some((reference) => decoyFiles.has(normalizePath(reference.file)))).toBe(false);

    const otherPart = representative === partAPath ? partBPath : partAPath;
    const otherPartLines = representative === partAPath ? partBLines : partALines;
    for (const [file, lines] of [
      [representative, representative === partAPath ? partALines : partBLines],
      [otherPart, otherPartLines],
    ] as const) {
      const boxReferences = await findReferences(index, {
        file,
        line: 2,
        column: columnOf(lines, 2, "Box"),
      });
      expect(boxReferences.status).toBe("ok");
      if (boxReferences.status !== "ok") throw new Error("Expected shared partial type references");
      const boxSites = boxReferences.references.map(
        (reference) => `${normalizePath(reference.file)}:${reference.range.start.line}`,
      );
      expect(boxSites).toContain(`${partAPath}:2`);
      expect(boxSites).toContain(`${partBPath}:2`);
      expect(boxSites).toContain(`${callerPath}:3`);
      expect(boxSites).toContain(`${callerPath}:5`);
      expect(boxSites).toContain(`${callerPath}:8`);
      expect(boxSites).toContain(`${callerPath}:9`);
      expect(
        boxReferences.references.some(
          (reference) =>
            normalizePath(reference.file) === decoyPath || normalizePath(reference.file) === namespaceDecoyPath,
        ),
      ).toBe(false);
    }

    const graph = await buildSymbolGraphDetailed(index);
    const useNode = [...graph.nodes.values()].find(
      (node) => node.name === "Use" && normalizePath(node.file) === partBPath,
    );
    expect(useNode).toBeDefined();
    const runNode = [...graph.nodes.values()].find(
      (node) => node.name === "Run" && normalizePath(node.file) === callerPath,
    );
    expect(runNode).toBeDefined();

    const callTargetsFrom = (fromId: string): string[] => {
      const callTargets: string[] = [];
      for (const edge of graph.edges) {
        if (edge.label !== "calls" || edge.from !== fromId) continue;
        const node = graph.nodes.get(edge.to);
        if (node) callTargets.push(`${normalizePath(node.file)}::${node.name}`);
      }
      return callTargets;
    };
    const useTargets = callTargetsFrom(useNode!.id);
    expect(useTargets).toContain(`${partAPath}::Helper`);
    expect(useTargets.some((target) => [...decoyFiles].some((file) => target.startsWith(`${file}::`)))).toBe(false);

    const runTargets = callTargetsFrom(runNode!.id);
    expect(runTargets).toContain(`${partAPath}::Helper`);
    expect(runTargets).toContain(`${partBPath}::Other`);
    expect(runTargets).toContain(`${partAPath}::Left`);
    expect(runTargets).toContain(`${partBPath}::Right`);
    expect(runTargets.some((target) => [...decoyFiles].some((file) => target.startsWith(`${file}::`)))).toBe(false);

    const instantiated = graph.edges
      .filter((edge) => edge.label === "instantiates" && edge.from === runNode!.id)
      .map((edge) => graph.nodes.get(edge.to))
      .filter((node): node is NonNullable<typeof node> => !!node);
    expect(instantiated.some((node) => node.name === "Box" && normalizePath(node.file) === representative)).toBe(true);
    expect(instantiated.some((node) => decoyFiles.has(normalizePath(node.file)))).toBe(false);

    return representative;
  }

  it("connects navigation, references, and calls to the declaring part", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-partial-owner-"));
    try {
      const paths = await writeFixtureFiles(root, happyPathFiles());
      const index = await buildProjectIndexFromFiles(root, [
        paths["Box.A.cs"]!,
        paths["Box.B.cs"]!,
        paths["Caller.cs"]!,
        paths["Q/Box.Decoy.cs"]!,
        paths["Decoy.Namespace.cs"]!,
        paths["Decoy.Nested.cs"]!,
        paths["Decoy.NonPartial.cs"]!,
      ]);
      await assertSharedPartialConsumers(index, paths);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("picks the same partial representative across candidate order and disk reload", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-partial-reload-"));
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-partial-cache-"));
    try {
      const paths = await writeFixtureFiles(root, happyPathFiles());
      const listed = [
        paths["Caller.cs"]!,
        paths["Decoy.NonPartial.cs"]!,
        paths["Box.B.cs"]!,
        paths["Decoy.Namespace.cs"]!,
        paths["Q/Box.Decoy.cs"]!,
        paths["Decoy.Nested.cs"]!,
        paths["Box.A.cs"]!,
      ];
      const off = await buildProjectIndexFromFiles(root, listed);
      const offTarget = await assertSharedPartialConsumers(off, paths);

      const buildOptions = { cache: "disk" as const, cacheDir, threads: 1 };
      const cold = await buildProjectIndex(root, buildOptions);
      const coldTarget = await assertSharedPartialConsumers(cold, paths);
      expect(coldTarget).toBe(offTarget);

      const warm = await buildProjectIndexIncremental(root, buildOptions);
      const warmTarget = await assertSharedPartialConsumers(warm, paths);
      expect(warmTarget).toBe(offTarget);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(cacheDir, { recursive: true, force: true });
    }
  });

  it("does not coalesce ordinary same-name classes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-nonpartial-duplicate-"));
    try {
      const first = ["namespace P;", "public class Box {}"];
      const second = ["namespace P;", "public class Box {}"];
      const caller = ["namespace P;", "class Caller {", "  Box Make() => new Box();", "}"];
      const paths = await writeFixtureFiles(root, {
        "Box.A.cs": `${first.join("\n")}\n`,
        "Box.B.cs": `${second.join("\n")}\n`,
        "Caller.cs": `${caller.join("\n")}\n`,
      });
      const index = await buildProjectIndexFromFiles(root, [
        paths["Box.A.cs"]!,
        paths["Box.B.cs"]!,
        paths["Caller.cs"]!,
      ]);
      const result = await goToDefinition(index, {
        file: paths["Caller.cs"]!,
        line: 3,
        column: columnOf(caller, 3, "new Box") + 4,
      });
      expect(result.status).toBe("not_found");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves partial types by arity without combining their members", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-partial-arity-"));
    try {
      const plain = ["namespace P;", "public partial class Box {", "  public void Helper() {}", "}"];
      const generic = ["namespace P;", "public partial class Box<T> {", "  public void Helper() {}", "}"];
      const caller = [
        "namespace P;",
        "class Caller {",
        "  Box Make() => new Box();",
        "  Box<int> MakeGeneric() => new Box<int>();",
        "  void Plain(Box obj) { obj.Helper(); }",
        "  void Generic(Box<int> obj) { obj.Helper(); }",
        "}",
      ];
      const paths = await writeFixtureFiles(root, {
        "Box.A.cs": `${plain.join("\n")}\n`,
        "Box.Generic.cs": `${generic.join("\n")}\n`,
        "Caller.cs": `${caller.join("\n")}\n`,
      });
      const index = await buildProjectIndexFromFiles(root, [
        paths["Box.A.cs"]!,
        paths["Box.Generic.cs"]!,
        paths["Caller.cs"]!,
      ]);
      for (const [line, target] of [
        [3, "Box.A.cs"],
        [4, "Box.Generic.cs"],
      ] as const) {
        const result = await goToDefinition(index, {
          file: paths["Caller.cs"]!,
          line,
          column: columnOf(caller, line, "new Box") + 4,
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") expect(result.definition.file).toBe(paths[target]);
      }
      for (const [line, target] of [
        [5, "Box.A.cs"],
        [6, "Box.Generic.cs"],
      ] as const) {
        const result = await goToDefinition(index, {
          file: paths["Caller.cs"]!,
          line,
          column: columnOf(caller, line, "Helper"),
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") expect(result.definition.file).toBe(paths[target]);
        const refs = await findReferences(index, {
          file: paths[target]!,
          line: 3,
          column: columnOf(plain, 3, "Helper"),
        });
        expect(refs.status).toBe("ok");
        if (refs.status === "ok") {
          expect(
            refs.references.filter((ref) => ref.file === paths["Caller.cs"]).map((ref) => ref.range.start.line),
          ).toEqual([line]);
          expect(refs.referenceCoverage.state).toBe("complete");
        }
      }
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges.flatMap((edge) => {
        const from = graph.nodes.get(edge.from);
        const to = graph.nodes.get(edge.to);
        if (edge.label !== "calls" || from?.file !== paths["Caller.cs"] || to?.name !== "Helper") return [];
        return [`${from.name}:${path.basename(to.file)}`];
      });
      expect(calls.sort()).toEqual(["Generic:Box.Generic.cs", "Plain:Box.A.cs"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("treats a type beside a block namespace as a global-namespace peer", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-global-beside-block-"));
    try {
      const declaring = ["class Global {}", "namespace P { class Inner {} }"];
      const consumer = [
        "namespace Q;",
        "class Use { Global MakeGlobal() => new Global(); Inner MakeInner() => new Inner(); }",
      ];
      const paths = await writeFixtureFiles(root, {
        "A.cs": `${declaring.join("\n")}\n`,
        "B.cs": `${consumer.join("\n")}\n`,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const global = await goToDefinition(index, {
        file: paths["B.cs"]!,
        line: 2,
        column: consumer[1]!.lastIndexOf("Global") + 1,
      });
      expect(global.status === "ok" && normalizePath(global.definition.file)).toBe(paths["A.cs"]);
      // The namespace-scoped type in the same file stays invisible to an unrelated namespace.
      const inner = await goToDefinition(index, {
        file: paths["B.cs"]!,
        line: 2,
        column: consumer[1]!.lastIndexOf("Inner") + 1,
      });
      expect(inner.status).toBe("not_found");

      const references = await findReferences(index, { file: paths["A.cs"]!, line: 1, column: 7 });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected global type references");
      expect(references.references.some((ref) => normalizePath(ref.file) === paths["B.cs"])).toBe(true);

      const graph = await buildSymbolGraphDetailed(index);
      const edgeTargets = graph.edges
        .filter(
          (edge) =>
            edge.label === "instantiates" && normalizePath(graph.nodes.get(edge.from)?.file ?? "") === paths["B.cs"],
        )
        .map((edge) => graph.nodes.get(edge.to)?.name);
      expect(edgeTargets).toContain("Global");
      expect(edgeTargets).not.toContain("Inner");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps identical namespace aliases declared in separate namespace blocks", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-scoped-duplicate-alias-"));
    try {
      const useLines = [
        "namespace A {",
        "  using X = P;",
        "  class First { X::Target Make() => new X::Target(); }",
        "}",
        "namespace B {",
        "  using X = P;",
        "  class Second { X::Target Make() => new X::Target(); }",
        "}",
        "namespace C {",
        "  class Third { X::Target Make() => new X::Target(); }",
        "}",
      ];
      const paths = await writeFixtureFiles(root, {
        "Target.cs": "namespace P;\npublic class Target {}\n",
        "Use.cs": `${useLines.join("\n")}\n`,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const gotoLine = (line: number) =>
        goToDefinition(index, { file: paths["Use.cs"]!, line, column: useLines[line - 1]!.lastIndexOf("Target") + 1 });
      for (const line of [3, 7]) {
        const result = await gotoLine(line);
        expect(result.status === "ok" && normalizePath(result.definition.file), `line ${line}`).toBe(
          paths["Target.cs"],
        );
      }
      // Namespace C declares no alias, so the scoped aliases in A and B do not reach it.
      expect((await gotoLine(10)).status).toBe("not_found");

      const references = await findReferences(index, { file: paths["Target.cs"]!, line: 2, column: 14 });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected scoped alias references");
      const lines = new Set(
        references.references
          .filter((ref) => normalizePath(ref.file) === paths["Use.cs"])
          .map((ref) => ref.range.start.line),
      );
      expect([...lines].sort((left, right) => left - right)).toEqual([3, 7]);

      const graph = await buildSymbolGraphDetailed(index);
      const callers = new Set(
        graph.edges
          .filter(
            (edge) =>
              edge.label === "instantiates" &&
              graph.nodes.get(edge.to)?.name === "Target" &&
              normalizePath(graph.nodes.get(edge.from)?.file ?? "") === paths["Use.cs"],
          )
          .map((edge) => edge.from),
      );
      // One `Make` in First and one in Second; Third has no alias in scope.
      expect(callers.size).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  type AliasOutcome = { goto: Record<number, string[]>; references: Record<string, number[]>; edges: string[] };

  /**
   * What each consumer of `index` reports for the `Target` and `Run` tokens on `probeLines` of
   * Use.cs: goto results, the Use.cs lines that reference each declared `Target`, and the
   * detailed-graph edges from Use.cs members (not the import nodes, which follow the directive's own text) into the
   * fixture's other files.
   */
  async function aliasOutcomeFor(
    index: ProjectIndex,
    paths: Record<string, string>,
    files: Record<string, string>,
    useLines: string[],
    probeLines: number[],
  ): Promise<AliasOutcome> {
    const useFile = paths["Use.cs"]!;
    const goto: Record<number, string[]> = {};
    for (const line of probeLines) {
      goto[line] = [];
      for (const match of useLines[line - 1]!.matchAll(/Target|Run/gu)) {
        const result = await goToDefinition(index, { file: useFile, line, column: match.index + 1 });
        goto[line].push(result.status === "ok" ? path.basename(result.definition.file) : result.status);
      }
    }
    const references: Record<string, number[]> = {};
    for (const [name, source] of Object.entries(files)) {
      if (!source.includes("class Target")) continue;
      const result = await findReferences(index, {
        file: paths[name]!,
        line: 1,
        column: source.indexOf("Target") + 1,
      });
      if (result.status !== "ok") throw new Error(`Expected references for ${name}`);
      references[name] = result.references
        .filter((reference) => normalizePath(reference.file) === useFile)
        .map((reference) => reference.range.start.line);
    }
    const graph = await buildSymbolGraphDetailed(index);
    const edges = graph.edges
      .flatMap((edge) => {
        const from = graph.nodes.get(edge.from);
        const to = graph.nodes.get(edge.to);
        const leavesUse = from && to && normalizePath(from.file) === useFile && normalizePath(to.file) !== useFile;
        return leavesUse && from.kind !== "namespaceImport" && from.kind !== "import"
          ? [`${from.name} ${edge.label} ${path.basename(to.file)}`]
          : [];
      })
      .sort();
    return { goto, references, edges };
  }

  async function aliasUseOutcome(
    root: string,
    files: Record<string, string>,
    useLines: string[],
    probeLines: number[],
  ): Promise<AliasOutcome> {
    const paths = await writeFixtureFiles(root, { ...files, "Use.cs": useLines.join("\n") + "\n" });
    const index = await buildProjectIndex(root, { cache: "off" });
    return await aliasOutcomeFor(index, paths, files, useLines, probeLines);
  }

  it("does not retry outer namespaces when an enclosing namespace shadows a dotted alias", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-outer-alias-decoy-"));
    try {
      const useLines = [
        "using X = Real;",
        "namespace A.B {",
        "  class Use { X.Target value; void Make() { var made = new X.Target(); X.Target.Run(); } }",
        "}",
      ];
      const target = (namespace: string): string =>
        `namespace ${namespace}; public class Target { public static void Run() {} }\n`;
      const outcome = await aliasUseOutcome(
        root,
        {
          "Real.cs": target("Real"),
          // `A.B.X` exists without a `Target`; the outer `A.X.Target` must not stand in for it.
          "OuterTarget.cs": target("A.X"),
          "InnerOther.cs": "namespace A.B.X; public class Other {}\n",
        },
        useLines,
        [3],
      );

      expect(outcome).toEqual({
        goto: { 3: ["not_found", "not_found", "not_found", "not_found"] },
        references: { "Real.cs": [], "OuterTarget.cs": [] },
        edges: [],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([{ name: "an alias target no file declares", alias: "using B = Missing.Box;" }])(
    "keeps $name bound ahead of a type that using Other; imports",
    async ({ alias }) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-before-star-"));
      try {
        const nested = "public class Nested { public static void Run() {} }";
        const files = {
          "Box.cs": `namespace N; public class Box<T> { ${nested} }\n`,
          "Other.cs": `namespace Other; public class B { ${nested} }\n`,
        };
        const useLines = [alias, "using Other;", "class Use { void M() { B.Nested.Run(); } }"];
        const paths = await writeFixtureFiles(root, { ...files, "Use.cs": useLines.join("\n") + "\n" });
        const index = await buildProjectIndex(root, { cache: "off" });

        // The alias is not the type `using Other;` provides, so `B` names nothing the index can find.
        const run = await goToDefinition(index, {
          file: paths["Use.cs"]!,
          line: 3,
          column: columnOf(useLines, 3, "Run"),
        });
        expect(run.status).toBe("not_found");
        const references = await findReferences(index, {
          file: paths["Other.cs"]!,
          line: 1,
          column: files["Other.cs"].indexOf("Run") + 1,
        });
        if (references.status !== "ok") throw new Error("Expected references for Other.B.Nested.Run");
        expect(references.references.some((reference) => normalizePath(reference.file) === paths["Use.cs"])).toBe(
          false,
        );
        const graph = await buildSymbolGraphDetailed(index);
        const callsOther = graph.edges.some(
          (edge) =>
            edge.label === "calls" &&
            graph.nodes.get(edge.from)?.name === "M" &&
            normalizePath(graph.nodes.get(edge.to)?.file ?? "") === paths["Other.cs"],
        );
        expect(callsOther).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { name: "no alias", lines: ["using Other;"], expected: "Other.cs" },
    {
      name: "an alias that names an indexed type",
      lines: ["using B = N.Plain;", "using Other;"],
      expected: "Plain.cs",
    },
  ])("resolves B.Nested.Run from $name", async ({ lines, expected }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-before-star-control-"));
    try {
      const nested = "public class Nested { public static void Run() {} }";
      const useLines = [...lines, "class Use { void M() { B.Nested.Run(); } }"];
      const paths = await writeFixtureFiles(root, {
        "Plain.cs": `namespace N; public class Plain { ${nested} }\n`,
        "Other.cs": `namespace Other; public class B { ${nested} }\n`,
        "Use.cs": useLines.join("\n") + "\n",
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const line = useLines.length;
      const run = await goToDefinition(index, {
        file: paths["Use.cs"]!,
        line,
        column: columnOf(useLines, line, "Run"),
      });
      expect(run.status === "ok" && path.basename(run.definition.file)).toBe(expected);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  /**
   * Where `Run` goes in `lines` of Use.cs, whose files declare `N.Plain`, `N.Second`, `Other.B`, and the namespace `RealNs`,
   * each with a `Nested.Run`, besides `extraFiles`.
   */
  async function receiverRunTarget(lines: string[], extraFiles: Record<string, string> = {}): Promise<string> {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-scope-"));
    try {
      const nested = "public class Nested { public static void Run() {} }";
      const paths = await writeFixtureFiles(root, {
        "Plain.cs": `namespace N; public class Plain { ${nested} }\n`,
        "Second.cs": `namespace N; public class Second { ${nested} }\n`,
        "Other.cs": `namespace Other; public class B { ${nested} }\n`,
        "RealNs.cs": `namespace RealNs; ${nested}\n`,
        ...extraFiles,
        "Use.cs": lines.join("\n") + "\n",
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const line = lines.findIndex((text) => text.includes("Run()")) + 1;
      const run = await goToDefinition(index, {
        file: paths["Use.cs"]!,
        line,
        column: columnOf(lines, line, "Run"),
      });
      return run.status === "ok" ? path.basename(run.definition.file) : run.status;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it.each([
    {
      name: "a sibling namespace block",
      lines: [
        "namespace A { using B = Missing.Box; }",
        "namespace C {",
        "  using Other;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ],
      expected: "Other.cs",
    },
    {
      name: "a reopened block of the same namespace",
      lines: [
        "namespace A { using B = Missing.Box; }",
        "namespace A {",
        "  using Other;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ],
      expected: "Other.cs",
    },
    {
      name: "a generic alias in a sibling namespace block",
      lines: [
        "namespace A { using B = N.Box<int>; }",
        "namespace C {",
        "  using Other;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ],
      expected: "Other.cs",
    },
    {
      name: "the block that declares it",
      lines: [
        "namespace A {",
        "  using B = Missing.Box;",
        "  using Other;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ],
      expected: "not_found",
    },
    {
      name: "a namespace nested in the block that declares it",
      lines: [
        "namespace A {",
        "  using B = Missing.Box;",
        "  using Other;",
        "  namespace C { class Use { void M() { B.Nested.Run(); } } }",
        "}",
      ],
      expected: "not_found",
    },
    {
      name: "a namespace after an alias before every namespace",
      lines: ["using B = Missing.Box;", "using Other;", "namespace C { class Use { void M() { B.Nested.Run(); } } }"],
      expected: "not_found",
    },
    {
      name: "a file-scoped namespace after its own alias",
      lines: ["namespace C;", "using B = Missing.Box;", "using Other;", "class Use { void M() { B.Nested.Run(); } }"],
      expected: "not_found",
    },
  ])(
    "keeps an unresolved alias ahead of using Other; only where it is in scope: $name",
    async ({ lines, expected }) => {
      expect(await receiverRunTarget(lines)).toBe(expected);
    },
  );

  it.each([
    {
      name: "sibling namespace blocks",
      lines: [
        "namespace A { using B = N.Plain; }",
        "namespace C {",
        "  using B = N.Second;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ],
      expected: "Second.cs",
    },
    {
      name: "an unresolved alias in a sibling block and a resolved one in scope",
      lines: [
        "namespace A { using B = Missing.Box; }",
        "namespace C {",
        "  using B = N.Second;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ],
      expected: "Second.cs",
    },
  ])("binds the alias that is in scope when $name each declare one", async ({ lines, expected }) => {
    expect(await receiverRunTarget(lines)).toBe(expected);
  });

  it.each([
    {
      name: "a resolved alias in a sibling namespace block",
      lines: [
        "namespace A { using B = N.Plain; }",
        "namespace C {",
        "  using Other;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ],
      expected: "Other.cs",
    },
    {
      name: "a resolved alias in a reopened block of the same namespace",
      lines: [
        "namespace A { using B = N.Plain; }",
        "namespace A {",
        "  using Other;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ],
      expected: "Other.cs",
    },
    {
      name: "a resolved alias in the namespace block that declares it",
      lines: [
        "namespace A {",
        "  using B = N.Plain;",
        "  using Other;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ],
      expected: "Plain.cs",
    },
  ])("binds an alias only where it is in scope: $name", async ({ lines, expected }) => {
    expect(await receiverRunTarget(lines)).toBe(expected);
  });

  it.each([
    {
      name: "a block beside an alias before every namespace",
      lines: [
        "using B = N.Plain;",
        "namespace C {",
        "  using B = N.Second;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ],
      expected: "Second.cs",
    },
    {
      name: "a block inside a block",
      lines: [
        "namespace A {",
        "  using B = N.Plain;",
        "  namespace C {",
        "    using B = N.Second;",
        "    class Use { void M() { B.Nested.Run(); } }",
        "  }",
        "}",
      ],
      expected: "Second.cs",
    },
    {
      name: "a file-scoped namespace after an alias before it",
      lines: [
        "using B = N.Plain;",
        "namespace C;",
        "using B = N.Second;",
        "class Use { void M() { B.Nested.Run(); } }",
      ],
      expected: "Second.cs",
    },
    {
      name: "an unresolved alias in the nearer block",
      lines: [
        "using B = N.Plain;",
        "namespace C {",
        "  using B = Missing.Box;",
        "  using Other;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ],
      expected: "not_found",
    },
    {
      name: "an unresolved alias in the outer block",
      lines: [
        "using B = Missing.Box;",
        "using Other;",
        "namespace C {",
        "  using B = N.Second;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ],
      expected: "Second.cs",
    },
    {
      name: "a namespace alias outside and a type alias inside",
      lines: [
        "using B = RealNs;",
        "namespace C {",
        "  using B = N.Second;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ],
      expected: "Second.cs",
    },
    {
      name: "a type alias outside and a namespace alias inside",
      lines: [
        "using B = N.Plain;",
        "namespace C {",
        "  using B = RealNs;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ],
      expected: "RealNs.cs",
    },
    {
      name: "a use in the outer block, which the nested alias does not reach",
      lines: [
        "namespace A {",
        "  using B = N.Plain;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "  namespace C {",
        "    using B = N.Second;",
        "  }",
        "}",
      ],
      expected: "Plain.cs",
    },
  ])("binds the alias of the nearest namespace block: $name", async ({ lines, expected }) => {
    expect(await receiverRunTarget(lines)).toBe(expected);
  });

  /** Whether a graph edge leads from a member of the file `from`, not one of its import nodes, to a node of `to`. */
  function graphReaches(graph: SymbolGraph, from: string, to: string): boolean {
    return graph.edges.some((edge) => {
      const source = graph.nodes.get(edge.from);
      const target = graph.nodes.get(edge.to);
      return (
        !!source &&
        !!target &&
        source.kind !== "namespaceImport" &&
        source.kind !== "import" &&
        normalizePath(source.file) === from &&
        normalizePath(target.file) === to
      );
    });
  }

  describe("an unresolved alias and a namespace of its name", () => {
    const nested = "public class Nested { public static void Run() {} }";
    const boxFiles = {
      "Box.cs": `namespace N; public class Box<T> { ${nested} }\n`,
      "GlobalB.cs": `namespace B; ${nested}\n`,
    };

    it.each([
      {
        name: "an alias target no file declares",
        lines: ["namespace C {", "  using B = Missing.Box;", "  class Use { void M() { B.Nested.Run(); } }", "}"],
        expected: "not_found",
      },
      {
        name: "a generic alias in another namespace block",
        lines: [
          "namespace A { using B = N.Box<int>; }",
          "namespace C {",
          "  class Use { void M() { B.Nested.Run(); } }",
          "}",
        ],
        expected: "GlobalB.cs",
      },
      {
        name: "no alias",
        lines: ["namespace C {", "  class Use { void M() { B.Nested.Run(); } }", "}"],
        expected: "GlobalB.cs",
      },
    ])("resolves B.Nested.Run beside a namespace B only where no alias binds B: $name", async ({ lines, expected }) => {
      // `B` is the alias wherever the alias is in scope, so the namespace `B` that the project declares is not reached.
      expect(await receiverRunTarget(lines, boxFiles)).toBe(expected);
    });

    it("keeps references and graph edges off the namespace B as well", async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-namespace-decoy-"));
      try {
        const useLines = [
          "namespace C {",
          "  using B = N.Box<int>;",
          "  class Use { void M() { B.Nested.Run(); } }",
          "}",
        ];
        const paths = await writeFixtureFiles(root, { ...boxFiles, "Use.cs": useLines.join("\n") + "\n" });
        const index = await buildProjectIndex(root, { cache: "off" });
        const found = await findReferences(index, {
          file: paths["GlobalB.cs"]!,
          line: 1,
          column: boxFiles["GlobalB.cs"].indexOf("Run") + 1,
        });
        if (found.status !== "ok") throw new Error("Expected references for B.Nested.Run");
        const graph = await buildSymbolGraphDetailed(index);
        const reachesNamespaceB = graphReaches(graph, paths["Use.cs"]!, paths["GlobalB.cs"]!);

        expect({
          useLines: found.references
            .filter((reference) => normalizePath(reference.file) === paths["Use.cs"])
            .map((reference) => reference.range.start.line),
          reachesNamespaceB,
        }).toEqual({ useLines: [], reachesNamespaceB: false });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  /** The files that the graph edges of each Use.cs member reach, by member name. */
  function filesByCaller(edges: string[]): Record<string, string[]> {
    const byCaller: Record<string, string[]> = {};
    for (const edge of edges) {
      const [caller, , file] = edge.split(" ");
      byCaller[caller!] = [...new Set([...(byCaller[caller!] ?? []), file!])];
    }
    return byCaller;
  }

  it("reaches the alias of the nearest namespace block in navigation, references, and graph edges", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-nearest-alias-consumers-"));
    try {
      const nested = "public class Nested { public static void Run() {} }";
      const files: Record<"Plain.cs" | "Second.cs", string> = {
        "Plain.cs": `namespace N; public class Plain { ${nested} }\n`,
        "Second.cs": `namespace N; public class Second { ${nested} }\n`,
      };
      const useLines = [
        "using B = N.Plain;",
        "class Outer { void Q() { B.Nested.Run(); } }",
        "namespace C {",
        "  using B = N.Second;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ];
      const paths = await writeFixtureFiles(root, { ...files, "Use.cs": useLines.join("\n") + "\n" });
      const index = await buildProjectIndex(root, { cache: "off" });
      const useFile = paths["Use.cs"]!;

      const outcome = await aliasOutcomeFor(index, paths, files, useLines, [2, 5]);
      const useLinesReferencing = async (name: keyof typeof files): Promise<number[]> => {
        const found = await findReferences(index, {
          file: paths[name]!,
          line: 1,
          column: files[name].indexOf("Run") + 1,
        });
        if (found.status !== "ok") throw new Error(`Expected references for ${name}`);
        return found.references
          .filter((reference) => normalizePath(reference.file) === useFile)
          .map((reference) => reference.range.start.line);
      };

      // The alias of namespace `C` is found before the one outside it, which the code outside `C` still reaches.
      expect({
        goto: outcome.goto,
        plain: await useLinesReferencing("Plain.cs"),
        second: await useLinesReferencing("Second.cs"),
        edgeFiles: filesByCaller(outcome.edges),
      }).toEqual({
        goto: { 2: ["Plain.cs"], 5: ["Second.cs"] },
        plain: [2],
        second: [5],
        edgeFiles: { Q: ["Plain.cs"], M: ["Second.cs"] },
      });
      expect(outcome.edges).toEqual(expect.arrayContaining(["Q calls Plain.cs", "M calls Second.cs"]));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps namespace aliases visible outside parameter and local scopes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-local-alias-shadow-"));
    try {
      const paths = await writeFixtureFiles(root, CSHARP_ALIAS_SHADOW_FILES);
      const index = await buildProjectIndex(root, { cache: "off" });
      const useFile = paths["Use.cs"]!;
      const secondFile = paths["Second.cs"]!;
      const plainFile = paths["Plain.cs"]!;
      for (const [line, targetFile] of [
        [CSHARP_ALIAS_SHADOW_SITES.visible, secondFile],
        [CSHARP_ALIAS_SHADOW_SITES.restored, secondFile],
        [CSHARP_ALIAS_SHADOW_SITES.outer, plainFile],
        [CSHARP_ALIAS_SHADOW_SITES.outside, plainFile],
      ] as const) {
        const result = await goToDefinition(index, {
          file: useFile,
          line,
          column: columnOf(CSHARP_ALIAS_SHADOW_LINES, line, "Run"),
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(normalizePath(result.definition.file)).toBe(targetFile);
          expect(result.definition.localName).toBe("Run");
        }
      }
      for (const line of [CSHARP_ALIAS_SHADOW_SITES.parameter, CSHARP_ALIAS_SHADOW_SITES.local]) {
        const result = await goToDefinition(index, {
          file: useFile,
          line,
          column: columnOf(CSHARP_ALIAS_SHADOW_LINES, line, "Run"),
        });
        expect(result.status).toBe("not_found");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps catch, for, and deconstructed foreach declarations in their own scopes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-header-scopes-"));
    try {
      const files = await writeFixtureFiles(root, CSHARP_SCOPE_READ_FILES);
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const [line, token, target, declaration] of [
        [8, "Ping", "Second.cs", 1],
        [12, "Ping", "Second.cs", 1],
        [14, "K", "Use.cs", 3],
        [15, "Match", "Use.cs", 4],
        [18, "Run", "Second.cs", 1],
        [21, "Rows", "Second.cs", 1],
        [28, "B item", "Second.cs", 1],
      ] as const) {
        const result = await goToDefinition(index, {
          file: files["Use.cs"]!,
          line,
          column: columnOf(CSHARP_SCOPE_READ_LINES, line, token),
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.definition.file).toBe(files[target]);
          expect(result.definition.range.start.line).toBe(declaration);
        }
      }
      for (const line of [17, 21, 25]) {
        const result = await goToDefinition(index, {
          file: files["Use.cs"]!,
          line,
          column: columnOf(CSHARP_SCOPE_READ_LINES, line, "Run"),
        });
        expect(result.status).toBe("not_found");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(CSHARP_DOTTED_USING_CASES)("keeps C# dotted roots on $name", async (testCase) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-dotted-using-language-"));
    try {
      const files = await writeFixtureFiles(root, testCase.files);
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const module of index.byFile.values()) {
        expect(module.nativeOutcome).toBe("used");
        expect(module.parseErrorRanges).toEqual([]);
      }
      await expectDottedUsingConsumers(index, files, testCase);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a generic dotted root before a nested type in another partial owner part", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-partial-generic-root-"));
    try {
      const fixture = csharpPartialGenericRootFixture();
      const files = await writeFixtureFiles(root, fixture.files);
      const index = await buildProjectIndex(root, { cache: "off" });
      const { lines, genericLine, ordinaryLine } = fixture;
      const generic = await goToDefinition(index, {
        file: files["Use.cs"]!,
        line: genericLine,
        column: columnOf(lines, genericLine, "Run"),
      });
      expect(generic.status).toBe("not_found");
      const ordinary = await goToDefinition(index, {
        file: files["Use.cs"]!,
        line: ordinaryLine,
        column: columnOf(lines, ordinaryLine, "Run"),
      });
      expect(ordinary.status).toBe("ok");
      if (ordinary.status === "ok") expect(ordinary.definition.file).toBe(files["Part.cs"]);
      const refs = await findReferences(index, {
        file: files["Part.cs"]!,
        line: 1,
        column: fixture.files["Part.cs"]!.indexOf("Run") + 1,
      });
      expect(refs.status).toBe("ok");
      if (refs.status === "ok") {
        expect(
          refs.references.filter((site) => site.file === files["Use.cs"]).map((site) => site.range.start.line),
        ).toEqual([ordinaryLine]);
      }
      const graph = await buildSymbolGraphDetailed(index);
      const callers = graph.edges.flatMap((edge) => {
        const from = graph.nodes.get(edge.from);
        const to = graph.nodes.get(edge.to);
        if (edge.label !== "calls" || from?.file !== files["Use.cs"] || to?.file !== files["Part.cs"]) return [];
        return [from.name];
      });
      expect(callers).toEqual(["M"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  const receiverUse = (...rows: string[]): string => [...rows, ""].join("\n");
  it.each([
    {
      name: "a using static method named like a namespace does not block that namespace",
      source: {
        "NB.cs": "namespace N; public class Outer { public static void B() {} }\n",
        "Decoy.cs": "namespace B; public class Nested { public void Run() {} }\n",
        "Use.cs": receiverUse(
          "namespace A {",
          "  using static N.Outer;",
          "  class Use {",
          "    void M(B.Nested x) { x.Run(); }",
          "  }",
          "}",
        ),
      },
      target: "Decoy.cs",
    },
    {
      name: "a value member of another partial part hides a namespace root",
      source: {
        "Part.cs": "namespace A; partial class Use { public int B; }\n",
        "Decoy.cs": "namespace B; public class Nested { public static void Run() {} }\n",
        "Use.cs": receiverUse("namespace A {", "  partial class Use {", "    void M() { B.Nested.Run(); }", "  }", "}"),
      },
      target: undefined,
    },
    {
      name: "a property typed by its own name still lets the type answer",
      source: {
        "Color.cs": "namespace A; public class Color { public static void Red() {} }\n",
        "Part.cs": "namespace A; partial class Use { public Color Color { get; } }\n",
        "Use.cs": receiverUse("namespace A {", "  partial class Use {", "    void M() { Color.Red(); }", "  }", "}"),
      },
      target: "Color.cs",
    },
  ])("keeps C# receiver roots when $name", async ({ source, target }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-receiver-roots-"));
    try {
      const files = await writeFixtureFiles(root, source);
      const index = await buildProjectIndex(root, { cache: "off" });
      const lines = source["Use.cs"].split("\n");
      const line = lines.findIndex((text) => text.includes("void M")) + 1;
      const token = /Run|Red/u.exec(lines[line - 1]!)![0];
      const result = await goToDefinition(index, {
        file: files["Use.cs"]!,
        line,
        column: columnOf(lines, line, token),
      });
      expect(result.status).toBe(target ? "ok" : "not_found");
      if (result.status === "ok") expect(result.definition.file).toBe(files[target!]);
      const graph = await buildSymbolGraphDetailed(index);
      const callees = graph.edges.flatMap((edge) => {
        const to = graph.nodes.get(edge.to);
        if (edge.label !== "calls" || graph.nodes.get(edge.from)?.name !== "M" || !to) return [];
        return [path.basename(to.file)];
      });
      expect(callees).toEqual(target ? [target] : []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(CSHARP_INHERITED_ALIAS_CASES)("binds C# $name before a using alias ($outcome)", async (testCase) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-inherited-alias-language-"));
    try {
      const files = await writeFixtureFiles(root, testCase.files);
      const index = await buildProjectIndex(root, { cache: "off" });
      await expectInheritedAliasConsumers(index, files, testCase);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(CSHARP_INHERITED_TYPE_CASES)("keeps inherited $name in the C# type namespace", async (testCase) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-inherited-types-"));
    try {
      const files = await writeFixtureFiles(root, testCase.files);
      const index = await buildProjectIndex(root, { cache: "off" });
      await expectInheritedTypeConsumers(index, files, testCase);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(CSHARP_INHERITED_ALIAS_CALL_CASES)("selects C# $name before an alias", async (testCase) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-inherited-overload-alias-"));
    try {
      const files = await writeFixtureFiles(root, testCase.files);
      const index = await buildProjectIndex(root, { cache: "off" });
      await expectInheritedAliasCallConsumers(index, files, testCase);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(CSHARP_ALIAS_BOUNDARIES)("keeps a $name from falling back to a using alias", async (boundary) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-boundary-language-"));
    try {
      const fixture = csharpAliasBoundaryFixture(boundary);
      const files = await writeFixtureFiles(root, fixture.files);
      const index = await buildProjectIndex(root, { cache: "off" });
      const result = await goToDefinition(index, {
        file: files["Use.cs"]!,
        line: fixture.shadowed,
        column: columnOf(fixture.lines, fixture.shadowed, "Run"),
      });
      if (boundary.name === "nested type") {
        expect(result.status).toBe("ok");
        if (result.status === "ok") expect(result.definition.file).toBe(files["Use.cs"]);
      } else {
        expect(result.status).toBe("not_found");
      }
      const visible = await goToDefinition(index, {
        file: files["Use.cs"]!,
        line: fixture.visible,
        column: columnOf(fixture.lines, fixture.visible, "Run"),
      });
      expect(visible.status).toBe("ok");
      if (visible.status === "ok") expect(visible.definition.file).toBe(files["Second.cs"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: "an alias in one namespace block and using Other; in another",
      lines: [
        "namespace A {",
        "  using B = N.Plain;",
        "  class Left { void Q() { B.Nested.Run(); } }",
        "}",
        "namespace C {",
        "  using Other;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ],
      expected: { Q: "Plain.cs", M: "Other.cs" },
    },
    {
      name: "an alias in each of two sibling namespace blocks",
      lines: [
        "namespace A {",
        "  using B = N.Plain;",
        "  class Left { void Q() { B.Nested.Run(); } }",
        "}",
        "namespace C {",
        "  using B = N.Second;",
        "  class Use { void M() { B.Nested.Run(); } }",
        "}",
      ],
      expected: { Q: "Plain.cs", M: "Second.cs" },
    },
    {
      name: "an alias in the one namespace block that uses it",
      lines: ["namespace A {", "  using B = N.Plain;", "  class Left { void Q() { B.Nested.Run(); } }", "}"],
      expected: { Q: "Plain.cs" },
    },
  ])("gives the graph the alias that goto binds: $name", async ({ lines, expected }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-graph-scope-"));
    try {
      const nested = "public class Nested { public static void Run() {} }";
      const files = {
        "Plain.cs": `namespace N; public class Plain { ${nested} }\n`,
        "Second.cs": `namespace N; public class Second { ${nested} }\n`,
        "Other.cs": `namespace Other; public class B { ${nested} }\n`,
      };
      const paths = await writeFixtureFiles(root, { ...files, "Use.cs": lines.join("\n") + "\n" });
      const index = await buildProjectIndex(root, { cache: "off" });
      const probeLines = lines.flatMap((text, position) => (text.includes("Run()") ? [position + 1] : []));
      const outcome = await aliasOutcomeFor(index, paths, files, lines, probeLines);

      expect(filesByCaller(outcome.edges)).toEqual(
        Object.fromEntries(Object.entries(expected).map(([caller, file]) => [caller, [file]])),
      );
      expect(outcome.edges).toEqual(
        expect.arrayContaining(Object.entries(expected).map(([caller, file]) => `${caller} calls ${file}`)),
      );
      expect(Object.values(outcome.goto).flat()).toEqual(Object.values(expected));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: "an implicit namespace ancestor",
      source: "namespace A.B.X.Deep; public class Marker {}\n",
      shadows: true,
      declaresTarget: false,
    },
    {
      name: "only a generic type",
      source: "namespace A.B; public class X<T> {}\n",
      shadows: false,
      declaresTarget: false,
    },
    {
      name: "a namespace under another root",
      source: "namespace C.B.X; public class Target {}\n",
      shadows: false,
      declaresTarget: true,
    },
  ])("lets $name named like a namespace-scoped alias shadow it only from a deeper namespace", async (nested) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-scoped-alias-shadow-"));
    try {
      const useLines = [
        "namespace A {",
        "  using X = Real;",
        "  class Outer { X.Target direct; }",
        "  namespace B {",
        "    class Use { X.Target value; void Make() { var made = new X.Target(); } }",
        "  }",
        "}",
      ];
      const outcome = await aliasUseOutcome(
        root,
        { "Real.cs": "namespace Real; public class Target {}\n", "Nested.cs": nested.source },
        useLines,
        [3, 5],
      );

      // Line 3 sits in the alias's own namespace, which C# reaches after the alias; line 5 sits in `A.B`, a nearer one.
      expect(outcome).toEqual({
        goto: { 3: ["Real.cs"], 5: nested.shadows ? ["not_found", "not_found"] : ["Real.cs", "Real.cs"] },
        references: {
          "Real.cs": nested.shadows ? [3] : [3, 5, 5],
          ...(nested.declaresTarget ? { "Nested.cs": [] } : {}),
        },
        edges: nested.shadows ? [] : ["Make instantiates Real.cs", "Make uses Real.cs"],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: "a nearer namespace that declares the type",
      nearer: "namespace A.N;\npublic class Thing {}\n",
      expected: { targets: ["not_found", "not_found"], references: [], reachesOther: false },
    },
    {
      name: "a nearer namespace that declares another type",
      nearer: "namespace A.N;\npublic class Different {}\n",
      expected: { targets: ["Other.cs", "Other.cs"], references: [4, 4], reachesOther: true },
    },
    {
      name: "no nearer namespace, so the using names the global one",
      nearer: null,
      expected: { targets: ["not_found", "not_found"], references: [], reachesOther: false },
    },
  ])("decides a name that using Other; and a shadowed using N; may both supply: $name", async (shadow) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-shadowed-star-"));
    try {
      const useLines = [
        "namespace A {",
        "  using N;",
        "  using Other;",
        "  class Use { Thing value; void Make() { Thing.Run(); } }",
        "}",
      ];
      const thing = "public class Thing { public static void Run() {} }";
      const otherLines = ["namespace Other;", thing];
      const paths = await writeFixtureFiles(root, {
        "Global.cs": `namespace N;\n${thing}\n`,
        "Other.cs": otherLines.join("\n") + "\n",
        "Use.cs": useLines.join("\n") + "\n",
        ...(shadow.nearer ? { "Nearer.cs": shadow.nearer } : {}),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const targets: string[] = [];
      for (const token of ["Thing value", "Thing.Run"]) {
        const result = await goToDefinition(index, {
          file: paths["Use.cs"]!,
          line: 4,
          column: columnOf(useLines, 4, token),
        });
        targets.push(result.status === "ok" ? path.basename(result.definition.file) : result.status);
      }
      const found = await findReferences(index, {
        file: paths["Other.cs"]!,
        line: 2,
        column: columnOf(otherLines, 2, "Thing"),
      });
      if (found.status !== "ok") throw new Error("Expected references for Other.Thing");
      const graph = await buildSymbolGraphDetailed(index);
      const reachesOther = graphReaches(graph, paths["Use.cs"]!, paths["Other.cs"]!);

      // `using N;` names `A.N` when it exists, so `Thing` may be `A.N.Thing` as well as `Other.Thing`, and is not proven.
      expect({
        targets,
        references: found.references
          .filter((reference) => normalizePath(reference.file) === paths["Use.cs"])
          .map((reference) => reference.range.start.line),
        reachesOther,
      }).toEqual(shadow.expected);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a using directive outside every namespace on the global declaration", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-directive-global-"));
    try {
      const useLines = ["using N;", "using T = N.Thing;", "namespace A {", "  class Use { Thing star; T alias; }", "}"];
      const paths = await writeFixtureFiles(root, {
        "Global.cs": "namespace N;\npublic class Thing {}\n",
        "Scoped.cs": "namespace A.N;\npublic class Thing {}\n",
        "Use.cs": useLines.join("\n") + "\n",
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const targets: string[] = [];
      for (const token of ["Thing star", "T alias"]) {
        const result = await goToDefinition(index, {
          file: paths["Use.cs"]!,
          line: 4,
          column: columnOf(useLines, 4, token),
        });
        targets.push(result.status === "ok" ? path.basename(result.definition.file) : result.status);
      }
      // Compilation-unit directives resolve their target from the global namespace, whatever `A` declares.
      expect(targets).toEqual(["Global.cs", "Global.cs"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a parameter or local named like a namespace alias ahead of an enclosing namespace of that name", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-lexical-receiver-"));
    try {
      const useLines = [
        "using X = Real;",
        "namespace Local {",
        "  class Holder { public int Target; }",
        "  class Use {",
        "    int Param(Holder X) => X.Target;",
        "    int Local() { Holder X = new Holder(); return X.Target; }",
        "  }",
        "}",
      ];
      const localLines = ["namespace Local.X; public class Target {}"];
      const paths = await writeFixtureFiles(root, {
        "Real.cs": "namespace Real; public class Target {}\n",
        "LocalTarget.cs": localLines.join("\n") + "\n",
        "Use.cs": useLines.join("\n") + "\n",
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const gotoMember = async (line: number): Promise<{ file: string; line: number } | null> => {
        const result = await goToDefinition(index, {
          file: paths["Use.cs"]!,
          line,
          column: useLines[line - 1]!.lastIndexOf("Target") + 1,
        });
        if (result.status !== "ok") return null;
        return { file: normalizePath(result.definition.file), line: result.definition.range.start.line };
      };
      const useLinesReferencing = async (file: string, line: number, column: number): Promise<number[]> => {
        const result = await findReferences(index, { file, line, column });
        if (result.status !== "ok") throw new Error("Expected C# member references");
        return result.references
          .filter((reference) => normalizePath(reference.file) === paths["Use.cs"])
          .map((reference) => reference.range.start.line)
          .sort((left, right) => left - right);
      };

      expect({
        parameterUse: await gotoMember(5),
        localUse: await gotoMember(6),
        fieldReferences: await useLinesReferencing(paths["Use.cs"]!, 3, useLines[2]!.indexOf("Target") + 1),
        namespaceTypeReferences: await useLinesReferencing(
          paths["LocalTarget.cs"]!,
          1,
          localLines[0]!.lastIndexOf("Target") + 1,
        ),
      }).toEqual({
        parameterUse: { file: paths["Use.cs"], line: 3 },
        localUse: { file: paths["Use.cs"], line: 3 },
        fieldReferences: [3, 5, 6],
        namespaceTypeReferences: [],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([{ name: "an implicit namespace ancestor", source: "namespace Local.X.Deep; public class Marker {}\n" }])(
    "treats $name named like the alias in an enclosing namespace as shadowing it",
    async (shadow) => {
      const { source } = shadow;
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-shadow-kinds-"));
      try {
        const useLines = [
          "using X = Real;",
          "namespace Local {",
          "  class Use { X.Target value; void Make() { var made = new X.Target(); } }",
          "}",
        ];
        const outcome = await aliasUseOutcome(
          root,
          { "Real.cs": "namespace Real; public class Target {}\n", "LocalShadow.cs": source },
          useLines,
          [3],
        );

        expect(outcome).toEqual({
          goto: { 3: ["not_found", "not_found"] },
          references: { "Real.cs": [] },
          edges: [],
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("keeps a compilation-unit alias in force when an enclosing namespace declares only generic types of its name", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-generic-name-"));
    try {
      const useLines = [
        "using X = Real;",
        "namespace Local {",
        "  class Use { X.Target value; void Make() { var made = new X.Target(); } }",
        "}",
      ];
      // `X` has no type arguments, so it never binds `X<T>`; one declaration kind per arity.
      const generics = [
        "namespace Local;",
        "public class X<T> {}",
        "public struct X<A, B> {}",
        "public interface X<A, B, C> {}",
        "public record X<A, B, C, D>(A Value);",
        "public delegate void X<A, B, C, D, E>();",
      ];
      const outcome = await aliasUseOutcome(
        root,
        { "Real.cs": "namespace Real; public class Target {}\n", "LocalGeneric.cs": generics.join("\n") + "\n" },
        useLines,
        [3],
      );

      expect(outcome).toEqual({
        goto: { 3: ["Real.cs", "Real.cs"] },
        references: { "Real.cs": [3, 3] },
        edges: ["Make instantiates Real.cs", "Make uses Real.cs"],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  const cacheModes = ["memory", "disk", "incremental"] as const;

  /**
   * Builds `root` with a `mode` cache that earlier builds of `root` warmed, and with the cache off,
   * and returns what each build's consumers report for `files` and Use.cs. A warm build must agree
   * with the cold one. The caller writes only the files that changed, so every other file keeps the
   * signature its cached module was built from.
   */
  async function warmAndColdAliasOutcomes(
    mode: (typeof cacheModes)[number],
    root: string,
    cacheDir: string,
    files: Record<string, string>,
    useLines: string[],
    probeLines: number[],
  ): Promise<{ warm: AliasOutcome; cold: AliasOutcome }> {
    const paths = Object.fromEntries(
      [...Object.keys(files), "Use.cs"].map((name) => [name, normalizePath(path.join(root, name))]),
    );
    const options = { cache: mode === "memory" ? ("memory" as const) : ("disk" as const), cacheDir, threads: 1 };
    const warmIndex = await (mode === "incremental" ? buildProjectIndexIncremental : buildProjectIndex)(root, options);
    const coldIndex = await buildProjectIndex(root, { cache: "off" });
    return {
      warm: await aliasOutcomeFor(warmIndex, paths, files, useLines, probeLines),
      cold: await aliasOutcomeFor(coldIndex, paths, files, useLines, probeLines),
    };
  }

  describe("C# namespace directives across cached builds", () => {
    const target = (namespace: string): string => `namespace ${namespace}; public class Target {}\n`;

    /** Runs `scenario` once per cache mode, each in a fresh project root and cache directory. */
    async function acrossCacheModes(
      scenario: (mode: (typeof cacheModes)[number], root: string, cacheDir: string) => Promise<void>,
    ): Promise<void> {
      for (const mode of cacheModes) {
        const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-cache-"));
        const cacheDir = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-cache-dir-"));
        try {
          await scenario(mode, root, cacheDir);
        } finally {
          clearMemoryCache();
          await rm(root, { recursive: true, force: true });
          await rm(cacheDir, { recursive: true, force: true });
        }
      }
    }

    it("re-decides a using directive inside a namespace when another file changes what the enclosing namespace declares", async () => {
      const directiveLines = [
        "namespace Local {",
        "  using N;",
        "  class Use { Target value; void Make() { var made = new Target(); } }",
        "}",
      ];
      const bound: AliasOutcome = {
        goto: { 3: ["Target.cs", "Target.cs"] },
        references: { "Target.cs": [3, 3] },
        edges: ["Make instantiates Target.cs", "Make uses Target.cs"],
      };
      const unbound: AliasOutcome = {
        goto: { 3: ["not_found", "not_found"] },
        references: { "Target.cs": [] },
        edges: [],
      };
      await acrossCacheModes(async (mode, root, cacheDir) => {
        const before = { "Target.cs": target("N"), "LocalOther.cs": "namespace Local.Other; public class Marker {}\n" };
        await writeFixtureFiles(root, { ...before, "Use.cs": directiveLines.join("\n") + "\n" });
        const first = await warmAndColdAliasOutcomes(mode, root, cacheDir, before, directiveLines, [3]);
        expect(first.cold, `${mode} before the change`).toEqual(bound);
        expect(first.warm, `${mode} before the change`).toEqual(first.cold);

        // `Local.N` now comes before the global `N` for the directive, which leaves it unresolved.
        const after = { ...before, "LocalOther.cs": "namespace Local.N; public class Marker {}\n" };
        await writeFixtureFiles(root, { "LocalOther.cs": after["LocalOther.cs"] });
        const second = await warmAndColdAliasOutcomes(mode, root, cacheDir, after, directiveLines, [3]);
        expect(second.cold, `${mode} after the change`).toEqual(unbound);
        expect(second.warm, `${mode} after the change`).toEqual(second.cold);

        await rm(path.join(root, "LocalOther.cs"));
        const third = await warmAndColdAliasOutcomes(
          mode,
          root,
          cacheDir,
          { "Target.cs": before["Target.cs"] },
          directiveLines,
          [3],
        );
        expect(third.cold, `${mode} after the declaration is deleted`).toEqual(bound);
        expect(third.warm, `${mode} after the declaration is deleted`).toEqual(third.cold);
      });
    });
  });
  it("matches verbatim namespace-alias spellings in navigation, references, and graph edges", async () => {
    const cases = [
      { name: "verbatim declaration", declaration: "using @X = P;", use: "X" },
      { name: "verbatim use", declaration: "using X = P;", use: "@X" },
    ];
    for (const testCase of cases) {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-verbatim-alias-"));
      try {
        const useLines = [
          testCase.declaration,
          `class Use { ${testCase.use}::Target Make() => new ${testCase.use}::Target(); }`,
        ];
        const decoyLines = ["using Y = P;", "class Decoy { X::Target Make() => new X::Target(); }"];
        const paths = await writeFixtureFiles(root, {
          "Target.cs": "namespace P;\npublic class Target {}\n",
          "Use.cs": `${useLines.join("\n")}\n`,
          "Decoy.cs": `${decoyLines.join("\n")}\n`,
        });
        const index = await buildProjectIndex(root, { cache: "off" });
        const useColumn = useLines[1]!.lastIndexOf("Target") + 1;
        const goto = await goToDefinition(index, { file: paths["Use.cs"]!, line: 2, column: useColumn });
        expect(goto.status === "ok" && normalizePath(goto.definition.file), testCase.name).toBe(paths["Target.cs"]);
        const decoy = await goToDefinition(index, {
          file: paths["Decoy.cs"]!,
          line: 2,
          column: decoyLines[1]!.lastIndexOf("Target") + 1,
        });
        expect(decoy.status, testCase.name).toBe("not_found");

        const references = await findReferences(index, { file: paths["Target.cs"]!, line: 2, column: 14 });
        expect(references.status).toBe("ok");
        if (references.status !== "ok") throw new Error("Expected alias-qualified references");
        const sites = references.references.map((ref) => `${path.basename(ref.file)}:${ref.range.start.column}`);
        expect(sites, testCase.name).toContain(`Use.cs:${useColumn}`);
        expect(
          sites.some((site) => site.startsWith("Decoy.cs:")),
          testCase.name,
        ).toBe(false);

        const graph = await buildSymbolGraphDetailed(index);
        const instantiates = graph.edges.some(
          (edge) =>
            edge.label === "instantiates" &&
            normalizePath(graph.nodes.get(edge.from)?.file ?? "") === paths["Use.cs"] &&
            normalizePath(graph.nodes.get(edge.to)?.file ?? "") === paths["Target.cs"],
        );
        expect(instantiates, testCase.name).toBe(true);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });

  it("treats verbatim namespace identifiers as the same namespace", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-verbatim-namespace-"));
    try {
      const useLines = [
        "namespace P;",
        "public partial class Box {",
        "  void Use() { this.Helper(); }",
        "  Target Make() => new Target();",
        "}",
      ];
      const decoy = ["namespace Q;", "public class Target {}"];
      const paths = await writeFixtureFiles(root, {
        "Target.cs": "namespace @P;\npublic class Target {}\n",
        "Box.A.cs": "namespace @P;\npublic partial class @Box {\n  public void Helper() {}\n}\n",
        "Box.B.cs": `${useLines.join("\n")}\n`,
        "Decoy.cs": `${decoy.join("\n")}\n`,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const type = await goToDefinition(index, {
        file: paths["Box.B.cs"]!,
        line: 4,
        column: columnOf(useLines, 4, "Target"),
      });
      expect(type.status === "ok" && normalizePath(type.definition.file)).toBe(paths["Target.cs"]);
      const member = await goToDefinition(index, {
        file: paths["Box.B.cs"]!,
        line: 3,
        column: columnOf(useLines, 3, "Helper"),
      });
      expect(member.status === "ok" && normalizePath(member.definition.file)).toBe(paths["Box.A.cs"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  /**
   * What every consumer of a type alias reports for the `Run` call in Use.cs: navigation on `Run`,
   * the Use.cs lines that reference each file's declared `Run`, the detailed-graph call edges out
   * of `M`, and the source text each alias binding range covers. Fixture files declare
   * `N.Second.Nested.Run`, the `Other.B.Nested.Run` decoy, and one Use.cs built from `useLines`.
   */
  type VerbatimAliasOutcome = {
    goto: string;
    secondReferences: number[];
    otherReferences: number[];
    calls: string[];
    aliasText: string;
    importedText: string;
  };

  it("keeps C# file-local types inside their declaring file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-file-local-"));
    try {
      const declaring = [
        "namespace P;",
        "file class Target { public static void Run() {} }",
        "class Local { Target Make() => new Target(); }",
      ];
      const outside = ["namespace P;", "class Use { Target Make() => new Target(); void Go() { Target.Run(); } }"];
      const paths = await writeFixtureFiles(root, {
        "A.cs": `${declaring.join("\n")}\n`,
        "B.cs": `${outside.join("\n")}\n`,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const sameFile = await goToDefinition(index, {
        file: paths["A.cs"]!,
        line: 3,
        column: columnOf(declaring, 3, "Target"),
      });
      expect(sameFile.status === "ok" && normalizePath(sameFile.definition.file)).toBe(paths["A.cs"]);
      const crossFile = await goToDefinition(index, {
        file: paths["B.cs"]!,
        line: 2,
        column: columnOf(outside, 2, "Target"),
      });
      expect(crossFile.status).toBe("not_found");

      const references = await findReferences(index, {
        file: paths["A.cs"]!,
        line: 2,
        column: columnOf(declaring, 2, "Target"),
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected file-local type references");
      const files = new Set(references.references.map((ref) => normalizePath(ref.file)));
      expect(files.has(paths["A.cs"]!)).toBe(true);
      expect(files.has(paths["B.cs"]!)).toBe(false);

      const graph = await buildSymbolGraphDetailed(index);
      const edgesFromOutside = graph.edges.filter((edge) => {
        const from = graph.nodes.get(edge.from);
        const to = graph.nodes.get(edge.to);
        return from && to && normalizePath(from.file) === paths["B.cs"] && normalizePath(to.file) === paths["A.cs"];
      });
      expect(edgesFromOutside).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lets a C# file type shadow a namespace alias only inside its own file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-file-local-"));
    try {
      const files = { "Real.cs": "namespace Real; public class Target {}\n" };
      const useLines = [
        "using X = Real;",
        "namespace Local {",
        "  class Use { X.Target value; void Make() { var made = new X.Target(); } }",
        "}",
      ];

      // `Local.X` is invisible outside Hidden.cs, so Use.cs still reads `X` as its alias.
      const hidden = { ...files, "Hidden.cs": "namespace Local; file class X {}\n" };
      expect(await aliasUseOutcome(root, hidden, useLines, [3])).toEqual({
        goto: { 3: ["Real.cs", "Real.cs"] },
        references: { "Real.cs": [3, 3] },
        edges: ["Make instantiates Real.cs", "Make uses Real.cs"],
      });

      // The same declaration in Use.cs is in scope there, so it hides the alias.
      await rm(path.join(root, "Hidden.cs"));
      const ownLines = [...useLines.slice(0, 2), "  file class X {}", ...useLines.slice(2)];
      expect(await aliasUseOutcome(root, files, ownLines, [4])).toEqual({
        goto: { 4: ["not_found", "not_found"] },
        references: { "Real.cs": [] },
        edges: [],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // r4100398996: each enclosing type's generic arity belongs to the shared owner
  // identity, so `Outer.Inner` and `Outer<T>.Inner` never share partial members
  // while matching nested partials across files still connect.
  it("does not share nested partial members across distinct generic enclosing owners", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-partial-nested-arity-"));
    try {
      const plainPart = [
        "namespace P;",
        "public partial class Outer {",
        "  public partial class Inner {",
        "    public void PlainOnly() {}",
        "  }",
        "}",
      ];
      const genericPart = [
        "namespace P;",
        "public partial class Outer<T> {",
        "  public partial class Inner {",
        "    public void GenericOnly() {}",
        "  }",
        "}",
      ];
      const plainUse = [
        "namespace P;",
        "public partial class Outer {",
        "  public partial class Inner {",
        "    void UsePlain() {",
        "      this.PlainOnly();",
        "      this.GenericOnly();",
        "    }",
        "  }",
        "}",
      ];
      const genericUse = [
        "namespace P;",
        "public partial class Outer<T> {",
        "  public partial class Inner {",
        "    void UseGeneric() {",
        "      this.GenericOnly();",
        "      this.PlainOnly();",
        "    }",
        "  }",
        "}",
      ];
      const paths = await writeFixtureFiles(root, {
        "Nested.A.cs": `${plainPart.join("\n")}\n`,
        "Nested.B.cs": `${genericPart.join("\n")}\n`,
        "Nested.Use.cs": `${plainUse.join("\n")}\n`,
        "Nested.GenericUse.cs": `${genericUse.join("\n")}\n`,
      });
      const index = await buildProjectIndexFromFiles(root, [
        paths["Nested.A.cs"]!,
        paths["Nested.B.cs"]!,
        paths["Nested.Use.cs"]!,
        paths["Nested.GenericUse.cs"]!,
      ]);

      // Matching nested partials under the same enclosing owner still cross files.
      const plain = await goToDefinition(index, {
        file: paths["Nested.Use.cs"]!,
        line: 5,
        column: columnOf(plainUse, 5, "PlainOnly"),
      });
      expect(plain.status).toBe("ok");
      if (plain.status !== "ok") throw new Error("Expected PlainOnly through the plain enclosing owner");
      expect(normalizePath(plain.definition.file)).toBe(paths["Nested.A.cs"]!);
      expect(plain.definition.range.start.line).toBe(4);

      const generic = await goToDefinition(index, {
        file: paths["Nested.GenericUse.cs"]!,
        line: 5,
        column: columnOf(genericUse, 5, "GenericOnly"),
      });
      expect(generic.status).toBe("ok");
      if (generic.status !== "ok") throw new Error("Expected GenericOnly through the generic enclosing owner");
      expect(normalizePath(generic.definition.file)).toBe(paths["Nested.B.cs"]!);
      expect(generic.definition.range.start.line).toBe(4);

      // Outer.Inner and Outer<T>.Inner do not share members in either direction.
      const leaked = await goToDefinition(index, {
        file: paths["Nested.Use.cs"]!,
        line: 6,
        column: columnOf(plainUse, 6, "GenericOnly"),
      });
      expect(leaked.status).toBe("not_found");

      const reverseLeak = await goToDefinition(index, {
        file: paths["Nested.GenericUse.cs"]!,
        line: 6,
        column: columnOf(genericUse, 6, "PlainOnly"),
      });
      expect(reverseLeak.status).toBe("not_found");

      const genericRefs = await findReferences(index, {
        file: paths["Nested.B.cs"]!,
        line: 4,
        column: columnOf(genericPart, 4, "GenericOnly"),
      });
      expect(genericRefs.status).toBe("ok");
      if (genericRefs.status !== "ok") throw new Error("Expected GenericOnly references");
      const genericSites = genericRefs.references.map(
        (reference) => `${normalizePath(reference.file)}:${reference.range.start.line}`,
      );
      expect(genericSites).toContain(`${paths["Nested.GenericUse.cs"]}:5`);
      expect(genericSites).not.toContain(`${paths["Nested.Use.cs"]}:6`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C# bare member calls", () => {
  it("records no call edge for a bare member call its only candidate cannot accept", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-bare-member-arity-"));
    try {
      const lines = [
        "class C {",
        "  int Pick(int x) => x;",
        "  int Use() => Pick();",
        "  int Ok() => Pick(1);",
        "}",
        "",
      ];
      const file = normalizePath(path.join(root, "C.cs"));
      await writeFile(file, lines.join("\n"));
      const index = await buildProjectIndex(root, { cache: "off" });
      // Navigation keeps the only candidate so callers of a changed signature stay visible.
      const goto = await goToDefinition(index, { file, line: 3, column: lines[2]!.indexOf("Pick") + 1 });
      expect(goto.status).toBe("ok");
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .map((edge) => `${graph.nodes.get(edge.from)?.name}->${graph.nodes.get(edge.to)?.name}`);
      expect(calls).toEqual(["Ok->Pick"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("CSharp bare member overloads", () => {
  it("chooses the overload a receiverless call's argument count accepts in goto and the graph", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-bare-overload-"));
    try {
      const lines = [
        "class C {",
        "  int Pick(int x) => x;",
        "  int Pick(int x, int y) => x + y;",
        "  int Use() => Pick(1);",
        "}",
        "",
      ];
      const file = normalizePath(path.join(root, "a.cs"));
      await writeFile(file, lines.join("\n"));
      const index = await buildProjectIndex(root, { cache: "off" });
      const callLine = lines.findIndex((line) => line.includes("(1)")) + 1;
      const goto = await goToDefinition(index, {
        file,
        line: callLine,
        column: lines[callLine - 1]!.lastIndexOf("(1)") - 3,
      });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(goto.definition.range.start.line).toBe(2);
      const graph = await buildSymbolGraphDetailed(index);
      const targets = graph.edges
        .filter((edge) => edge.label === "calls")
        .map((edge) => edge.to.slice(edge.to.lastIndexOf("::") + 2));
      const expectedStart = lines.slice(0, 2 - 1).join("\n").length + 1 + lines[2 - 1]!.search(/(pick|Pick)\(/);
      expect(targets).toEqual([String(expectedStart)]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C# inherited overloads", () => {
  it("binds to an applicable base overload when the derived type's same-named method does not apply", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-base-overload-"));
    try {
      const lines = [
        "public class Derived : Base {",
        "  public int Hit(string s) => 0;",
        "  public int Use() => Hit(1, 2);",
        "  public int One() => Hit(1);",
        "}",
        "",
      ];
      await writeFile(path.join(root, "Base.cs"), "public class Base {\n  public int Hit(int a, int b) => a + b;\n}\n");
      const file = normalizePath(path.join(root, "Derived.cs"));
      await writeFile(file, lines.join("\n"));
      const index = await buildProjectIndex(root, { cache: "off" });
      // C# candidates are the applicable methods first (spec, method invocations); only then are
      // base methods of an applicable derived method removed. Hit(string) cannot take two
      // arguments, so Hit(1, 2) binds to Base.Hit(int, int).
      const goto = await goToDefinition(index, { file, line: 3, column: lines[2]!.indexOf("Hit") + 1 });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(path.basename(goto.definition.file)).toBe("Base.cs");
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .map((edge) => `${graph.nodes.get(edge.from)?.name}->${path.basename(graph.nodes.get(edge.to)?.file ?? "")}`)
        .sort();
      expect(calls).toEqual(["One->Derived.cs", "Use->Base.cs"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves an explicit this call to a grandparent overload instead of a nearer wrong-arity method", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-this-grand-overload-"));
    try {
      const lines = ["namespace P;", "public class Derived : Base {", "  public int Call() => this.Hit(1);", "}"];
      const paths = await writeFixtureFiles(root, {
        "GrandBase.cs": "namespace P;\npublic class GrandBase { public int Hit(int value) => value; }\n",
        "Base.cs": "namespace P;\npublic class Base : GrandBase { public int Hit() => 0; }\n",
        "Derived.cs": lines.join("\n") + "\n",
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const goto = await goToDefinition(index, {
        file: paths["Derived.cs"]!,
        line: 3,
        column: columnOf(lines, 3, "Hit"),
      });
      expect(goto.status).toBe("ok");
      if (goto.status !== "ok") throw new Error("Expected GrandBase.Hit(int)");
      expect(normalizePath(goto.definition.file)).toBe(paths["GrandBase.cs"]);
      expect(normalizePath(goto.definition.file)).not.toBe(paths["Base.cs"]);
      const graph = await buildSymbolGraphDetailed(index);
      const targets = graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "Call")
        .map((edge) => normalizePath(graph.nodes.get(edge.to)?.file ?? ""));
      expect(targets).toEqual([paths["GrandBase.cs"]]);
      expect(targets).not.toContain(paths["Base.cs"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C# inherited member accessibility", () => {
  it("skips private base methods, including ones without an access modifier, but keeps private protected", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-private-base-"));
    try {
      const lines = [
        "namespace P;",
        "public class GrandBase {",
        "  public int Hit() => 3;",
        "  public int Go() => 4;",
        "}",
        "public class Base : GrandBase {",
        "  private int Hit() => 1;",
        "  int Go() => 2;",
        "  private protected int Pp() => 5;",
        "}",
        "public class Derived : Base {",
        "  public int A() => Hit();",
        "  public int B() => Go();",
        "  public int C() => Pp();",
        "}",
        "",
      ];
      const file = normalizePath(path.join(root, "a.cs"));
      await writeFile(file, lines.join("\n"));
      const index = await buildProjectIndex(root, { cache: "off" });
      const gotoLine = async (line: number, name: string) => {
        const result = await goToDefinition(index, { file, line, column: lines[line - 1]!.lastIndexOf(name) + 1 });
        return result.status === "ok" ? result.definition.range.start.line : null;
      };
      // Base.Hit and Base.Go are private (Go by default), so the walk continues to GrandBase.
      expect(await gotoLine(12, "Hit")).toBe(3);
      expect(await gotoLine(13, "Go")).toBe(4);
      expect(await gotoLine(14, "Pp")).toBe(9);
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .map(
          (edge) =>
            `${graph.nodes.get(edge.from)?.name}->${
              lines
                .slice(0, 20)
                .join("\n")
                .slice(0, Number(edge.to.slice(edge.to.lastIndexOf("::") + 2)))
                .split("\n").length
            }`,
        )
        .sort();
      expect(calls).toEqual(["A->3", "B->4", "C->9"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C# using static", () => {
  it("resolves bare names to the imported type's static members in goto, references, and the graph", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-using-static-"));
    try {
      const utilLines = [
        "namespace P {",
        "  public static class Util {",
        "    public static int Go() => 5;",
        "    public static int Pick(int a) => a;",
        "    private static int Hidden() => 0;",
        "    public const int K = 3;",
        "    public class Nested { }",
        "    public static int Same() => 1;",
        "  }",
        "  public static class Util2 {",
        "    public static int Pick(int a, int b) => a;",
        "    public static int Same() => 2;",
        "  }",
        "  public class Plain {",
        "    public int Inst() => 1;",
        "    public static int PlainStatic() => 1;",
        "    protected static int Prot() => 1;",
        "    private protected static int PrivProt() => 1;",
        "    internal static int Inter() => 1;",
        "    protected internal static int ProtInter() => 1;",
        "  }",
        "  public static class Ext {",
        "    public static int Extend(this string s) => 1;",
        "  }",
        "}",
        "namespace R {",
        "  public static class Util {",
        "    public static int Other() => 1;",
        "  }",
        "}",
        "",
      ];
      const useLines = [
        "using static P.Util;",
        "using static P.Util2;",
        "using static P.Plain;",
        "using static P.Ext;",
        "namespace Q;",
        "public class Use {",
        "  public int Local() => 0;",
        "  public int A() => Go();",
        "  public int B() => Pick(1);",
        "  public int C() => Pick(1, 2);",
        "  public int D() => K;",
        "  public object E() => new Nested();",
        "  public int F() => PlainStatic();",
        "  public int G() => Inst();",
        "  public int H() => Hidden();",
        '  public int I() => Extend("x");',
        "  public int J() => Other();",
        "  public int L() => Same();",
        "  public int M() => Local();",
        "  public int N() => Prot();",
        "  public int O() => PrivProt();",
        "  public int P() => Inter();",
        "  public int R() => ProtInter();",
        "}",
        "",
      ];
      // The global directive also joins the ordinary static directives in Use.cs.
      const globalLines = [
        "global using static P.Util;",
        "namespace Q;",
        "public class UseGlobal {",
        "  public int A() => Go();",
        "}",
        "",
      ];
      const util = normalizePath(path.join(root, "Util.cs"));
      const use = normalizePath(path.join(root, "Use.cs"));
      const useGlobal = normalizePath(path.join(root, "UseGlobal.cs"));
      await writeFile(util, utilLines.join("\n"));
      await writeFile(use, useLines.join("\n"));
      await writeFile(useGlobal, globalLines.join("\n"));
      const index = await buildProjectIndex(root, { cache: "off" });
      const lineOf = (lines: readonly string[], text: string) => lines.findIndex((line) => line.includes(text)) + 1;
      const gotoTarget = async (file: string, lines: readonly string[], text: string, name: string) => {
        const line = lineOf(lines, text);
        const column = lines[line - 1]!.lastIndexOf(name) + 1;
        const result = await goToDefinition(index, { file, line, column });
        if (result.status !== "ok") return null;
        return `${path.basename(result.definition.file)}:${result.definition.range.start.line}`;
      };
      const at = (file: string, lines: readonly string[], text: string) =>
        `${path.basename(file)}:${lineOf(lines, text)}`;
      expect(await gotoTarget(use, useLines, "A() =>", "Go")).toBe(at(util, utilLines, "int Go()"));
      expect(await gotoTarget(use, useLines, "B() =>", "Pick")).toBe(at(util, utilLines, "Pick(int a)"));
      expect(await gotoTarget(use, useLines, "C() =>", "Pick")).toBe(at(util, utilLines, "Pick(int a, int b)"));
      expect(await gotoTarget(use, useLines, "D() =>", "K")).toBe(at(util, utilLines, "const int K"));
      expect(await gotoTarget(use, useLines, "E() =>", "Nested")).toBe(at(util, utilLines, "class Nested"));
      expect(await gotoTarget(use, useLines, "F() =>", "PlainStatic")).toBe(at(util, utilLines, "int PlainStatic"));
      // Instance, private, and extension members are not imported; a same-named type in another
      // namespace of the same file is not the imported type; two directives that both import
      // Same() are ambiguous; the enclosing type's own members win.
      expect(await gotoTarget(use, useLines, "G() =>", "Inst")).toBeNull();
      expect(await gotoTarget(use, useLines, "H() =>", "Hidden")).toBeNull();
      expect(await gotoTarget(use, useLines, "I() =>", "Extend")).toBeNull();
      expect(await gotoTarget(use, useLines, "J() =>", "Other")).toBeNull();
      expect(await gotoTarget(use, useLines, "L() =>", "Same")).toBeNull();
      expect(await gotoTarget(use, useLines, "M() =>", "Local")).toBe(at(use, useLines, "int Local()"));
      // Protected members are not accessible from an unrelated type; internal ones are.
      expect(await gotoTarget(use, useLines, "N() =>", "Prot")).toBeNull();
      expect(await gotoTarget(use, useLines, "O() =>", "PrivProt")).toBeNull();
      expect(await gotoTarget(use, useLines, "P() =>", "Inter")).toBe(at(util, utilLines, "int Inter()"));
      expect(await gotoTarget(use, useLines, "R() =>", "ProtInter")).toBe(at(util, utilLines, "int ProtInter()"));
      expect(await gotoTarget(useGlobal, globalLines, "A() =>", "Go")).toBe(at(util, utilLines, "int Go()"));

      const pickLine = lineOf(utilLines, "Pick(int a)");
      const references = await findReferences(index, {
        file: util,
        line: pickLine,
        column: utilLines[pickLine - 1]!.indexOf("Pick") + 1,
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected references");
      expect(
        references.references
          .filter((reference) => reference.file === use)
          .map((reference) => reference.range.start.line),
      ).toEqual([lineOf(useLines, "B() =>")]);

      const graph = await buildSymbolGraphDetailed(index);
      const targets = graph.edges
        .filter((edge) => (edge.label === "calls" || edge.label === "instantiates") && edge.from.startsWith(use))
        .map((edge) => `${graph.nodes.get(edge.from)?.name}->${graph.nodes.get(edge.to)?.name}`)
        .sort();
      expect(targets).toEqual([
        "A->Go",
        "B->Pick",
        "C->Pick",
        "E->Nested",
        "F->PlainStatic",
        "M->Local",
        "P->Inter",
        "R->ProtInter",
      ]);
      // Each call reaches the overload its argument count accepts, across both directives.
      const utilSource = utilLines.join("\n");
      const pickTargets = graph.edges
        .filter((edge) => edge.label === "calls" && edge.from.startsWith(use))
        .filter((edge) => graph.nodes.get(edge.to)?.name === "Pick")
        .map((edge) => Number(edge.to.slice(edge.to.lastIndexOf("::") + 2)))
        .sort((left, right) => left - right);
      expect(pickTargets).toEqual([utilSource.indexOf("Pick(int a)"), utilSource.indexOf("Pick(int a, int b)")]);
      const globalCalls = graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.file === useGlobal)
        .map((edge) => `${graph.nodes.get(edge.to)?.name}@${path.basename(graph.nodes.get(edge.to)!.file)}`);
      expect(globalCalls).toEqual(["Go@Util.cs"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C# type-qualified overloads", () => {
  it("resolves Type.Method(args) and each overload's own declaration to that overload", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-qualified-overload-"));
    try {
      const utilLines = [
        "namespace P;",
        "public static class Util {",
        "  public static int Two(int a) => a;",
        "  public static int Two(int a, int b) => a + b;",
        "}",
        "",
      ];
      const useLines = [
        "using P;",
        "using System;",
        "namespace Q;",
        "public class Use {",
        "  public int B() => Util.Two(1);",
        "  public int C() => Util.Two(1, 2);",
        "  public Func<int, int> G() => Util.Two;",
        "}",
        "",
      ];
      const util = normalizePath(path.join(root, "Util.cs"));
      const use = normalizePath(path.join(root, "Use.cs"));
      await writeFile(util, utilLines.join("\n"));
      await writeFile(use, useLines.join("\n"));
      const index = await buildProjectIndex(root, { cache: "off" });
      const gotoLine = async (file: string, lines: string[], line: number) => {
        const column = lines[line - 1]!.indexOf("Two") + 1;
        const result = await goToDefinition(index, { file, line, column });
        return result.status === "ok" ? result.definition.range.start.line : null;
      };
      expect(await gotoLine(use, useLines, 5)).toBe(3);
      expect(await gotoLine(use, useLines, 6)).toBe(4);
      // A method group names no argument count, so the overload is ambiguous.
      expect(await gotoLine(use, useLines, 7)).toBe(3);
      expect(await gotoLine(util, utilLines, 3)).toBe(3);
      expect(await gotoLine(util, utilLines, 4)).toBe(4);

      const referenceLines = async (line: number) => {
        const result = await findReferences(index, {
          file: util,
          line,
          column: utilLines[line - 1]!.indexOf("Two") + 1,
        });
        if (result.status !== "ok") throw new Error("Expected references");
        return result.references.map((reference) => `${path.basename(reference.file)}:${reference.range.start.line}`);
      };
      expect((await referenceLines(3)).sort()).toEqual(["Use.cs:5", "Util.cs:3"]);
      expect((await referenceLines(4)).sort()).toEqual(["Use.cs:6", "Util.cs:4"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C# using namespace across files", () => {
  it("binds a namespace declared in several files and never binds a same-named non-C# file", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-using-namespace-"));
    try {
      const files: Record<string, string[]> = {
        "cs/Mix.cs": ["namespace P;", "public class Mix {", "  public static int M(int a) => a;", "}"],
        // Another directory: `using P;` must reach every directory that declares P.
        "cs/more/Other.cs": ["namespace P;", "public class Other { }"],
        "cs/Multi.cs": [
          "namespace P.Inner { public class Deep { } }",
          "namespace R {",
          "  public class Mix { public static int M(int a) => 2; }",
          "  public class Only { }",
          "}",
        ],
        "cs/Use.cs": [
          "using P;",
          "using System;",
          "namespace Q;",
          "public class Use {",
          "  public int A() => Mix.M(1);",
          "  public object B() => new Other();",
          "  public object C() => new Deep();",
          "  public object D() => new Only();",
          "  public int E() => P.Mix.M(1);",
          "  public int F() => R.Mix.M(1);",
          "  public object G() => new P.Other();",
          "}",
        ],
        // Path-like decoys: `using P;` and `using System;` name namespaces, not these files.
        "p.ts": ["export const x = 1;"],
        "system.ts": ["export const y = 1;"],
      };
      for (const [name, lines] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, name)), { recursive: true });
        await writeFile(path.join(root, name), `${lines.join("\n")}\n`);
      }
      const index = await buildProjectIndex(root, { cache: "off" });
      const use = normalizePath(path.join(root, "cs", "Use.cs"));
      const useLines = files["cs/Use.cs"]!;
      const gotoTarget = async (line: number, token: string) => {
        const column = useLines[line - 1]!.lastIndexOf(token) + 1;
        const result = await goToDefinition(index, { file: use, line, column });
        if (result.status !== "ok") return null;
        return `${path.basename(result.definition.file)}:${result.definition.range.start.line}`;
      };
      expect(await gotoTarget(5, "Mix")).toBe("Mix.cs:2");
      expect(await gotoTarget(5, "M(")).toBe("Mix.cs:3");
      expect(await gotoTarget(6, "Other")).toBe("Other.cs:2");
      // `using P;` imports the types of P only: not P.Inner, and not R in the same file.
      expect(await gotoTarget(7, "Deep")).toBeNull();
      expect(await gotoTarget(8, "Only")).toBeNull();
      expect(await gotoTarget(9, "Mix")).toBe("Mix.cs:2");
      expect(await gotoTarget(9, "M(")).toBe("Mix.cs:3");
      expect(await gotoTarget(10, "M(")).toBe("Multi.cs:3");
      expect(await gotoTarget(11, "Other")).toBe("Other.cs:2");

      const useModule = index.byFile.get(fileIdentityKey(use));
      const importTargets = (useModule?.imports ?? []).map((binding) =>
        typeof binding.resolved === "string" ? path.basename(binding.resolved) : null,
      );
      expect(importTargets.some((target) => target?.toLowerCase().endsWith(".ts"))).toBe(false);
      const fileEdgeTargets = index.graph.edges
        .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(use) && edge.to.type === "file")
        .map((edge) => (edge.to.type === "file" ? path.basename(edge.to.path).toLowerCase() : ""));
      expect(fileEdgeTargets.some((target) => target.endsWith(".ts"))).toBe(false);

      const mixFile = normalizePath(path.join(root, "cs", "Mix.cs"));
      const references = await findReferences(index, { file: mixFile, line: 2, column: 14 });
      if (references.status !== "ok") throw new Error("Expected references");
      expect(
        references.references
          .filter((reference) => reference.file === use)
          .map((reference) => reference.range.start.line)
          .sort((left, right) => left - right),
      ).toEqual([5, 9]);

      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges
        .filter((edge) => (edge.label === "calls" || edge.label === "instantiates") && edge.from.startsWith(use))
        .map((edge) => `${graph.nodes.get(edge.from)?.name}->${path.basename(graph.nodes.get(edge.to)?.file ?? "")}`)
        .sort();
      expect(calls).toEqual(["A->Mix.cs", "B->Other.cs", "E->Mix.cs", "F->Multi.cs", "G->Other.cs"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("classifies path-like targets by the active extension mapping and keeps an alias root's binding", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-using-mapping-"));
    try {
      // `.cs` is remapped to TypeScript, so p.cs is not a C# file even though its suffix is.
      // It even declares a TypeScript `namespace P`, which the C# namespace scanner must not count.
      await writeFile(path.join(root, "p.cs"), "export namespace P { export const x = 1; }\n");
      await writeFile(path.join(root, "Use.csx"), "using P;\nnamespace Q;\npublic class Use { }\n");
      const mapped = await buildProjectIndex(root, { cache: "off", languageExtensions: { ".cs": "ts" } });
      const useFile = normalizePath(path.join(root, "Use.csx"));
      const targets = mapped.graph.edges
        .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(useFile))
        .map((edge) => edge.to.type);
      expect(targets).toEqual(["external"]);
      const binding = mapped.byFile.get(fileIdentityKey(useFile))?.imports[0];
      expect(typeof binding?.resolved).not.toBe("string");
    } finally {
      await rm(root, { recursive: true, force: true });
    }

    const aliasRoot = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-using-alias-root-"));
    try {
      const useLines = [
        "using P = Other;",
        "namespace Q;",
        "public class Use {",
        "  public int A() => P.Mix.M(1);",
        "}",
      ];
      await writeFile(
        path.join(aliasRoot, "P.cs"),
        "namespace P;\npublic class Mix { public static int M(int a) => 1; }\n",
      );
      await writeFile(
        path.join(aliasRoot, "Other.cs"),
        "namespace Other;\npublic class Mix { public static int M(int a) => 2; }\n",
      );
      const use = normalizePath(path.join(aliasRoot, "Use.cs"));
      await writeFile(use, `${useLines.join("\n")}\n`);
      const index = await buildProjectIndex(aliasRoot, { cache: "off" });
      // `P` is the alias for `Other`, not namespace P.
      const result = await goToDefinition(index, { file: use, line: 4, column: useLines[3]!.lastIndexOf("M(") + 1 });
      expect(result.status === "ok" ? path.basename(result.definition.file) : null).toBe("Other.cs");
      const graph = await buildSymbolGraphDetailed(index);
      const targets = graph.edges
        .filter((edge) => edge.label === "calls" && edge.from.startsWith(use))
        .map((edge) => path.basename(graph.nodes.get(edge.to)?.file ?? ""));
      expect(targets).toEqual(["Other.cs"]);
    } finally {
      await rm(aliasRoot, { recursive: true, force: true });
    }
  });

  it("never links a using directive to a workspace package in another language", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-using-workspace-"));
    try {
      await writeFile(path.join(root, "package.json"), '{"name":"root","private":true,"workspaces":["pkgs/*"]}\n');
      await mkdir(path.join(root, "pkgs", "lib"), { recursive: true });
      await writeFile(path.join(root, "pkgs", "lib", "package.json"), '{"name":"Lib","main":"index.ts"}\n');
      await writeFile(path.join(root, "pkgs", "lib", "index.ts"), "export const x = 1;\n");
      await writeFile(path.join(root, "Use.cs"), "using Lib;\nnamespace Q;\npublic class Use { }\n");
      const index = await buildProjectIndex(root, { cache: "off" });
      const use = normalizePath(path.join(root, "Use.cs"));
      const targets = index.graph.edges
        .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(use))
        .map((edge) => edge.to.type);
      expect(targets).toEqual(["external"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    { placement: "compilation unit", headers: ["using Imported;", "namespace Q;"], target: "Decoy.cs" },
    { placement: "namespace", headers: ["namespace Q;", "using Imported;"], target: "PType.cs" },
  ])("keeps a dotted root's $placement using precedence", async ({ headers, target }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-using-type-root-"));
    try {
      // The using's namespace placement decides whether Imported.P or the global namespace P binds the root.
      await writeFile(path.join(root, "Aaa.cs"), "namespace Imported;\npublic class Aaa { }\n");
      await writeFile(
        path.join(root, "PType.cs"),
        "namespace Imported;\npublic class P {\n  public class Nested { public static int M() => 1; }\n}\n",
      );
      await writeFile(
        path.join(root, "Decoy.cs"),
        "namespace P;\npublic class Nested { public static int M() => 2; }\n",
      );
      const useLines = [...headers, "public class Use {", "  public int A() => P.Nested.M();", "}"];
      const use = normalizePath(path.join(root, "Use.cs"));
      await writeFile(use, `${useLines.join("\n")}\n`);
      const index = await buildProjectIndex(root, { cache: "off" });
      const result = await goToDefinition(index, { file: use, line: 4, column: useLines[3]!.lastIndexOf("M(") + 1 });
      expect(result.status === "ok" ? path.basename(result.definition.file) : null).toBe(target);
      const graph = await buildSymbolGraphDetailed(index);
      const targets = graph.edges
        .filter((edge) => edge.label === "calls" && edge.from.startsWith(use))
        .map((edge) => path.basename(graph.nodes.get(edge.to)?.file ?? ""));
      expect(targets).toEqual([target]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C# inherited member lookup", () => {
  it("reaches a grandparent method through two empty derived classes but not an unrelated owner", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-grandparent-"));
    try {
      const lines = ["namespace P;", "public class Use {", "  public int Call() { return new Derived().Run(); }", "}"];
      const paths = await writeFixtureFiles(root, {
        "Grand.cs": "namespace P; public class Grand { public int Run() => 1; }",
        "Base.cs": "namespace P; public class Base : Grand {}",
        "Derived.cs": "namespace P; public class Derived : Base {}",
        "Decoy.cs": "namespace P; public class Decoy { public int Run() => -1; }",
        "Use.cs": lines.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const result = await goToDefinition(index, {
        file: paths["Use.cs"]!,
        line: 3,
        column: columnOf(lines, 3, "Run"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected inherited C# method");
      expect(normalizePath(result.definition.file)).toBe(paths["Grand.cs"]);
      const graph = await buildSymbolGraphDetailed(index);
      const targets = graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "Call")
        .map((edge) => normalizePath(graph.nodes.get(edge.to)!.file));
      expect(targets).toEqual([paths["Grand.cs"]]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C# verbatim alias review boundaries", () => {
  it.each([
    { alias: "B", use: "B" },
    { alias: "@B", use: "B" },
    { alias: "B", use: "@B" },
    { alias: "@B", use: "@B" },
  ])(
    "keeps $alias/$use targets and decoys identical across namespace scopes and disk snapshots",
    async ({ alias, use }) => {
      for (const scope of ["compilation-unit", "block", "file-scoped"] as const) {
        const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-verbatim-cache-"));
        try {
          const directive = `using ${alias} = global::N.Target;`;
          const body = `class Use { void M() { ${use}.Run(); } }`;
          let useLines = [directive, "using Other;", body];
          if (scope === "block") useLines = ["namespace App {", ...useLines, "}"];
          if (scope === "file-scoped") useLines = ["namespace App;", ...useLines];
          const callLine = useLines.indexOf(body) + 1;
          const declarations = {
            "Target.cs": "public class Target { public static void Run() {} }",
            "Decoy.cs": "public class B { public static void Run() {} }",
          };
          const paths = await writeFixtureFiles(root, {
            "Target.cs": `namespace N;\n${declarations["Target.cs"]}\n`,
            "Decoy.cs": `namespace Other;\n${declarations["Decoy.cs"]}\n`,
            "Use.cs": useLines.join("\n"),
          });
          const assertTargets = async (index: ProjectIndex): Promise<void> => {
            for (const token of [use, "Run"]) {
              const result = await goToDefinition(index, {
                file: paths["Use.cs"]!,
                line: callLine,
                column: columnOf(useLines, callLine, token),
              });
              expect(result.status, `${scope}: ${token}`).toBe("ok");
              if (result.status !== "ok") throw new Error("Expected the verbatim alias target");
              expect(normalizePath(result.definition.file), scope).toBe(paths["Target.cs"]);
            }
            for (const file of ["Target.cs", "Decoy.cs"] as const) {
              const references = await findReferences(index, {
                file: paths[file]!,
                line: 2,
                column: declarations[file].indexOf("Run") + 1,
              });
              expect(references.status, `${scope}: ${file}`).toBe("ok");
              if (references.status !== "ok") throw new Error("Expected method references");
              expect(
                references.references
                  .filter((reference) => normalizePath(reference.file) === paths["Use.cs"])
                  .map((reference) => reference.range.start.line),
                `${scope}: ${file}`,
              ).toEqual(file === "Target.cs" ? [callLine] : []);
              expect(references.referenceCoverage.state, `${scope}: ${file}`).toBe("complete");
            }
            const graph = await buildSymbolGraphDetailed(index);
            const edges = graph.edges.flatMap((edge) => {
              const from = graph.nodes.get(edge.from);
              const to = graph.nodes.get(edge.to);
              if (!from || !to || from.file !== paths["Use.cs"] || from.name !== "M") return [];
              if (edge.label !== "calls" && edge.label !== "uses") return [];
              return [`${edge.label} ${to.name}@${path.basename(to.file)}`];
            });
            expect(edges.sort(), scope).toEqual(["calls Run@Target.cs", "uses Target@Target.cs"]);
          };
          await assertTargets(await buildProjectIndex(root, { cache: "off" }));
          const options = { cache: "disk" as const, cacheDir: path.join(root, ".cache"), threads: 1 };
          await assertTargets(await buildProjectIndex(root, options));
          clearMemoryCache();
          await assertTargets(await buildProjectIndex(root, options));
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }
    },
  );

  it.each([
    { alias: "@B", binding: "B", use: "@B" },
    { alias: "B", binding: "@B", use: "B" },
    { alias: "@b", binding: "b", use: "@b" },
    { alias: "@class", binding: "@class", use: "@class" },
    { alias: "@this", binding: "@this", use: "@this" },
  ])("keeps parameter $binding used as $use on its declared instance type", async ({ alias, binding, use }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-verbatim-parameter-"));
    try {
      const lines = [
        `using ${alias} = N.Target;`,
        "using Values;",
        `class Use { void M(Value ${binding}) { ${use}.Run(); } }`,
      ];
      const paths = await writeFixtureFiles(root, {
        "Target.cs": "namespace N;\npublic class Target { public static void Run() {} }\n",
        "Value.cs": "namespace Values;\npublic class Value { public void Run() {} }\n",
        "Use.cs": lines.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const result = await goToDefinition(index, {
        file: paths["Use.cs"]!,
        line: 3,
        column: columnOf(lines, 3, "Run"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected the parameter's instance member");
      expect(normalizePath(result.definition.file)).toBe(paths["Value.cs"]);
      for (const [file, declaration] of [
        ["Value.cs", "public class Value { public void Run() {} }"],
        ["Target.cs", "public class Target { public static void Run() {} }"],
      ] as const) {
        const references = await findReferences(index, {
          file: paths[file]!,
          line: 2,
          column: declaration.indexOf("Run") + 1,
        });
        expect(references.status).toBe("ok");
        if (references.status !== "ok") throw new Error("Expected receiver method references");
        expect(
          references.references
            .filter((reference) => normalizePath(reference.file) === paths["Use.cs"])
            .map((reference) => reference.range.start.line),
        ).toEqual(file === "Value.cs" ? [3] : []);
        expect(references.referenceCoverage.state).toBe("complete");
      }
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.file === paths["Use.cs"])
        .map((edge) => path.basename(graph.nodes.get(edge.to)!.file));
      expect(calls).toEqual(["Value.cs"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["@class", "@this", "@b"])("keeps lowercase or keyword alias %s distinct from decoys", async (alias) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-keyword-alias-"));
    try {
      const plain = alias.slice(1);
      const lines = [`using ${alias} = N.Target;`, "using Other;", `class Use { void M() { ${alias}.Run(); } }`];
      const paths = await writeFixtureFiles(root, {
        "Target.cs": "namespace N;\npublic class Target { public static void Run() {} }\n",
        "Decoy.cs": `namespace Other;\npublic class @${plain} { public static void Run() {} }\n`,
        "Use.cs": lines.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const result = await goToDefinition(index, {
        file: paths["Use.cs"]!,
        line: 3,
        column: columnOf(lines, 3, "Run"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected the keyword alias target");
      expect(normalizePath(result.definition.file)).toBe(paths["Target.cs"]);
      const references = await findReferences(index, {
        file: paths["Target.cs"]!,
        line: 2,
        column: "public class Target { public static void ".length + 1,
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected keyword alias references");
      expect(references.referenceCoverage.state).toBe("complete");
      expect(references.references.some((reference) => reference.file === paths["Use.cs"])).toBe(true);
      const graph = await buildSymbolGraphDetailed(index);
      const edges = graph.edges.filter(
        (edge) =>
          graph.nodes.get(edge.from)?.file === paths["Use.cs"] &&
          graph.nodes.get(edge.to)?.file === paths["Decoy.cs"] &&
          (edge.label === "calls" || edge.label === "uses"),
      );
      expect(edges).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C# restored declaration imports", () => {
  it.each(RESTORED_DECLARATION_FIXTURES.filter((fixture) => fixture.languageId === "csharp"))(
    "restores an alias when its type returns in an existing declaration file",
    async (fixture) => {
      await withRestoredDeclarationImport(fixture, "disk", async ({ restored, cold, owner, consumer, decoy }) => {
        expect(declarationImportTargets(restored, consumer)).toEqual(declarationImportTargets(cold, consumer));
        expect(declarationImportTargets(restored, consumer)).toEqual([`file:${fileIdentityKey(owner)}`]);
        expect(declarationImportTargets(restored, consumer)).not.toContain(`file:${fileIdentityKey(decoy)}`);
      });
    },
  );
});
describe("C# qualified type imports", () => {
  it("does not attribute a qualified parameter type to a same-named import", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-qualified-type-"));
    try {
      const files = await writeFixtureFiles(root, CSHARP_QUALIFIED_TYPE_SOURCES);
      const index = await buildProjectIndex(root, { cache: "off" });
      const graph = await buildSymbolGraphDetailed(index);
      const targets = (caller: string) =>
        graph.edges
          .filter((edge) => graph.nodes.get(edge.from)?.name === caller)
          .map((edge) => `${edge.label}:${graph.nodes.get(edge.to)?.file}:${graph.nodes.get(edge.to)?.name}`);
      expect(targets("qualified")).not.toContain(`uses:${files["Lib/Widget.cs"]}:Widget`);
      expect(targets("bare")).toContain(`uses:${files["Lib/Widget.cs"]}:Widget`);
      expect(targets("bare")).toContain(`calls:${files["Lib/Widget.cs"]}:act`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("retains proven qualified type uses when both namespaces share a directory", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-qualified-type-proven-"));
    try {
      const files = await writeFixtureFiles(root, {
        "Lib.cs": CSHARP_QUALIFIED_TYPE_SOURCES["Lib/Widget.cs"],
        "Other.cs": CSHARP_QUALIFIED_TYPE_SOURCES["Other/Widget.cs"],
        "Use.cs": CSHARP_QUALIFIED_TYPE_SOURCES["app/U.cs"],
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const lines = CSHARP_QUALIFIED_TYPE_SOURCES["app/U.cs"].split("\n");
      for (const [line, name, target] of [
        [3, "Widget", "Other.cs"],
        [4, "Widget", "Lib.cs"],
        [4, "act", "Lib.cs"],
      ] as const) {
        const result = await goToDefinition(index, {
          file: files["Use.cs"]!,
          line,
          column: columnOf(lines, line, name),
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected proven qualified type");
        expect(result.definition.file).toBe(files[target]);
      }
      const graph = await buildSymbolGraphDetailed(index);
      const qualifiedUses = graph.edges
        .filter((edge) => edge.label === "uses" && graph.nodes.get(edge.from)?.name === "qualified")
        .map((edge) => graph.nodes.get(edge.to)?.file);
      expect(qualifiedUses).toContain(files["Other.cs"]);
      expect(qualifiedUses).not.toContain(files["Lib.cs"]);
      const bothUses = graph.edges
        .filter((edge) => edge.label === "uses" && graph.nodes.get(edge.from)?.name === "both")
        .map((edge) => graph.nodes.get(edge.to)?.file);
      expect(new Set(bothUses)).toEqual(new Set([files["Other.cs"], files["Lib.cs"]]));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
describe("C# qualified declared and constructed receivers", () => {
  it.each(CSHARP_QUALIFIED_RECEIVER_TYPES)("resolves %s receivers without namespace decoys", async (type) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-qualified-receiver-"));
    try {
      const fixture = csharpQualifiedReceiverFixture(type);
      const files = await writeFixtureFiles(root, fixture.files);
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const module of index.byFile.values()) expect(module.nativeOutcome).toBe("used");
      for (const line of [...fixture.calls, fixture.decoyCall]) {
        const result = await goToDefinition(index, {
          file: files["Use.cs"]!,
          line,
          column: columnOf(fixture.lines, line, "Run"),
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error(`Unresolved qualified receiver at ${line}`);
        expect(result.definition.file).toBe(files[line === fixture.decoyCall ? "Other.cs" : "Value.cs"]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(CSHARP_NEARER_RECEIVER_CASES)(
    "binds $root to its $scope root before a global namesake",
    async ({ root, scope }) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-nearer-receiver-"));
      try {
        const fixture = csharpNearerReceiverFixture(root, scope);
        const files = await writeFixtureFiles(dir, fixture.files);
        const index = await buildProjectIndex(dir, { cache: "off" });
        for (const module of index.byFile.values()) expect(module.nativeOutcome).toBe("used");
        const line = fixture.calls[0]!;
        const result = await goToDefinition(index, {
          file: files["Use.cs"]!,
          line,
          column: columnOf(fixture.lines, line, "Run"),
        });
        expect(result.status).toBe(fixture.target ? "ok" : "not_found");
        if (fixture.target && result.status === "ok") expect(result.definition.file).toBe(files[fixture.target]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
describe("C# lowercase and keyword-verbatim type alias calls", () => {
  it.each(CSHARP_ALIAS_CALL_SPELLINGS)("proves %s static calls without stealing value receivers", async (alias) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-calls-"));
    try {
      const fixture = csharpAliasCallFixture(alias);
      const files = await writeFixtureFiles(root, fixture.files);
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const module of index.byFile.values()) expect(module.nativeOutcome).toBe("used");
      const graph = await buildSymbolGraphDetailed(index);
      for (const site of fixture.sites) {
        const result = await goToDefinition(index, {
          file: files["Use.cs"]!,
          line: site.line,
          column: columnOf(fixture.lines, site.line, "Run"),
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") expect(result.definition.file).toBe(files[site.target]);
        const edges = graph.edges.filter(
          (edge) =>
            edge.label === "calls" &&
            edge.site?.file === files["Use.cs"] &&
            edge.site.range.start.line === site.line &&
            graph.nodes.get(edge.to)?.name === "Run",
        );
        expect(edges.map((edge) => graph.nodes.get(edge.to)?.file)).toEqual([files[site.target]]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("C# interface inheritance", () => {
  async function withGraph<T>(
    files: Readonly<Record<string, string>>,
    run: (graph: SymbolGraph, index: ProjectIndex) => T | Promise<T>,
  ): Promise<T> {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-interface-inheritance-"));
    try {
      await writeFixtureFiles(root, files);
      const index = await buildProjectIndex(root, { cache: "off" });
      return await run(await buildSymbolGraphDetailed(index), index);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  const relations = (graph: SymbolGraph): string[] =>
    graph.edges
      .filter((edge) => edge.label === "extends" || edge.label === "implements")
      .map((edge) => `${graph.nodes.get(edge.from)?.name}:${edge.label}:${graph.nodes.get(edge.to)?.name}`)
      .sort();

  const implementationsOf = (index: ProjectIndex, graph: SymbolGraph, name: string): string[] => {
    const target = [...graph.nodes.values()].find((node) => node.name === name && node.kind === "interface");
    if (!target) throw new Error(`Expected the ${name} interface`);
    const result = findImplementations(index, graph, target.id);
    if (result.status !== "ok") throw new Error(`Expected implementations of ${name}`);
    return result.implementations.map((match) => graph.nodes.get(match.symbolId)?.name ?? "").sort();
  };

  const hierarchyOf = (graph: SymbolGraph, name: string, direction: "super" | "sub", depth: number): string[] => {
    const target = [...graph.nodes.values()].find((node) => node.name === name && node.kind === "interface");
    if (!target) throw new Error(`Expected the ${name} interface`);
    const result = findTypeHierarchy(graph, target.id, direction, { depth });
    if (result.status !== "ok") throw new Error(`Expected ${direction}types of ${name}`);
    return result.relations.map((entry) => `${graph.nodes.get(entry.targetId)?.name}:${entry.relation}@${entry.depth}`);
  };

  it("records IChild : IParent as extends and returns only Widget for IParent, in separate files and in one file", async () => {
    const separateFiles = {
      "Parent.cs": "public interface IParent { }\n",
      "Child.cs": "public interface IChild : IParent { }\n",
      "Widget.cs": "public class Widget : IChild { }\n",
    };
    const oneFile = {
      "All.cs": [
        "public interface IParent { }",
        "public interface IChild : IParent { }",
        "public class Widget : IChild { }",
        "public struct Gadget : IChild { }",
        "",
      ].join("\n"),
    };
    await withGraph(separateFiles, (graph, index) => {
      expect(relations(graph)).toEqual(["IChild:extends:IParent", "Widget:implements:IChild"]);
      expect(implementationsOf(index, graph, "IParent")).toEqual(["Widget"]);
      expect(implementationsOf(index, graph, "IChild")).toEqual(["Widget"]);
      expect(hierarchyOf(graph, "IChild", "super", 3)).toEqual(["IParent:extends@1"]);
      expect(hierarchyOf(graph, "IParent", "sub", 3)).toEqual(["IChild:extends@1", "Widget:implements@2"]);
    });
    await withGraph(oneFile, (graph, index) => {
      expect(relations(graph)).toEqual([
        "Gadget:implements:IChild",
        "IChild:extends:IParent",
        "Widget:implements:IChild",
      ]);
      expect(implementationsOf(index, graph, "IParent")).toEqual(["Gadget", "Widget"]);
      expect(implementationsOf(index, graph, "IChild")).toEqual(["Gadget", "Widget"]);
    });
  });

  it("records every interface of a list as extends and keeps each implementer behind its own interface", async () => {
    await withGraph(
      {
        "All.cs": [
          "public interface IA { }",
          "public interface IB { }",
          "public interface IC : IA, IB { }",
          "public class W : IC { }",
          "public class X : IA, IB { }",
          "",
        ].join("\n"),
      },
      (graph, index) => {
        expect(relations(graph)).toEqual([
          "IC:extends:IA",
          "IC:extends:IB",
          "W:implements:IC",
          "X:implements:IA",
          "X:implements:IB",
        ]);
        expect(implementationsOf(index, graph, "IA")).toEqual(["W", "X"]);
        expect(implementationsOf(index, graph, "IB")).toEqual(["W", "X"]);
        expect(implementationsOf(index, graph, "IC")).toEqual(["W"]);
      },
    );
  });

  it("follows a partial interface and a generic parent to the types that implement the child", async () => {
    await withGraph(
      {
        "P.cs": "namespace N { public interface IParent<T> { T Run(); } }\n",
        "C1.cs": "using N;\nnamespace M { public partial interface IChild : IParent<int> { } }\n",
        "C2.cs": "namespace M { public partial interface IChild { int Extra(); } }\n",
        "W.cs": [
          "using N;",
          "using M;",
          "namespace K { public class Widget : IChild { public int Run() { return 1; } public int Extra() { return 2; } } }",
          "",
        ].join("\n"),
      },
      (graph, index) => {
        expect(relations(graph)).toEqual(["IChild:extends:IParent", "Widget:implements:IChild"]);
        expect(implementationsOf(index, graph, "IParent")).toEqual(["Widget"]);
      },
    );
  });

  it("reads the first base-list entry as the class only when it resolves to one, wherever it is declared", async () => {
    await withGraph(
      {
        "IFoo.cs": "public interface IFoo { }\n",
        "Base.cs": "public class Base { }\n",
        "D1.cs": "public class D1 : IFoo { }\n",
        "D2.cs": "public class D2 : Base, IFoo { }\n",
        "D3.cs": "public struct D3 : IFoo { }\n",
        "D4.cs": "public class D4 : Base { }\n",
      },
      (graph, index) => {
        // An interface listed first implements; a class listed first extends, in other files as in the same one.
        expect(relations(graph)).toEqual([
          "D1:implements:IFoo",
          "D2:extends:Base",
          "D2:implements:IFoo",
          "D3:implements:IFoo",
          "D4:extends:Base",
        ]);
        expect(implementationsOf(index, graph, "IFoo")).toEqual(["D1", "D2", "D3"]);
      },
    );
  });

  it("resolves a member a child interface inherits for navigation, references, and call edges alike", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-interface-members-"));
    try {
      const parent = [
        "namespace A",
        "{",
        "    public interface IParent",
        "    {",
        "        int Run();",
        "    }",
        "}",
        "",
      ];
      const child = [
        "using A;",
        "",
        "namespace B",
        "{",
        "    public interface IChild : IParent",
        "    {",
        "        int Own() { return this.Run(); }",
        "    }",
        "}",
        "",
      ];
      const use = [
        "using B;",
        "",
        "namespace C",
        "{",
        "    public class Use",
        "    {",
        "        public int F(IChild c)",
        "        {",
        "            return c.Run();",
        "        }",
        "    }",
        "}",
        "",
      ];
      const decoy = [
        "namespace Z",
        "{",
        "    public class Decoy",
        "    {",
        "        public int Run() { return 0; }",
        "    }",
        "}",
        "",
      ];
      const files = await writeFixtureFiles(root, {
        "A/IParent.cs": parent.join("\n"),
        "B/IChild.cs": child.join("\n"),
        "C/Use.cs": use.join("\n"),
        "Z/Decoy.cs": decoy.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const graph = await buildSymbolGraphDetailed(index);
      // The receiver typed as the child interface, and `this` inside its default method, reach the parent's member and
      // not the same-named decoy; a class would expose only its base class chain.
      for (const [file, lines, line] of [
        ["C/Use.cs", use, 9],
        ["B/IChild.cs", child, 7],
      ] as const) {
        const result = await goToDefinition(index, { file: files[file]!, line, column: columnOf(lines, line, "Run") });
        expect(result.status, file).toBe("ok");
        if (result.status !== "ok") continue;
        expect(result.definition.file, file).toBe(files["A/IParent.cs"]);
        expect(result.definition.range.start.line, file).toBe(5);
      }
      const refs = await findReferences(index, {
        file: files["A/IParent.cs"]!,
        line: 5,
        column: columnOf(parent, 5, "Run"),
      });
      if (refs.status !== "ok") throw new Error("Expected references to IParent.Run");
      expect(refs.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      expect(
        refs.references
          .map(
            (reference) => `${path.relative(root, reference.file).replace(/\\/g, "/")}:${reference.range.start.line}`,
          )
          .sort(),
      ).toEqual(["A/IParent.cs:5", "B/IChild.cs:7", "C/Use.cs:9"]);
      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .map((edge) => {
          const from = graph.nodes.get(edge.from);
          const to = graph.nodes.get(edge.to);
          return `${from?.name}@${path.basename(from?.file ?? "")}->${to?.name}@${path.basename(to?.file ?? "")}`;
        })
        .sort();
      expect(calls).toEqual(["F@Use.cs->Run@IParent.cs", "Own@IChild.cs->Run@IParent.cs"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a member a class and both of its interfaces declare to each receiver's own type", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-interface-class-members-"));
    try {
      const lines = [
        "public interface IA { int Run(); }",
        "public interface IB { int Run(); }",
        "public class Widget : IA, IB { public int Run() { return 1; } }",
        "public class Use",
        "{",
        "    public int F(Widget w, IA a, IB b) { return w.Run() + a.Run() + b.Run(); }",
        "}",
        "",
      ];
      const files = await writeFixtureFiles(root, { "All.cs": lines.join("\n") });
      const index = await buildProjectIndex(root, { cache: "off" });
      // The class receiver stops at the class's own member; each interface receiver reaches its own interface only.
      for (const [token, declarationLine] of [
        ["w.Run", 3],
        ["a.Run", 1],
        ["b.Run", 2],
      ] as const) {
        const result = await goToDefinition(index, {
          file: files["All.cs"]!,
          line: 6,
          column: columnOf(lines, 6, token) + 2,
        });
        expect(result.status, token).toBe("ok");
        if (result.status !== "ok") continue;
        expect(result.definition.range.start.line, token).toBe(declarationLine);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
describeTypeParameterReceiverRows("csharp", "C# type parameter beside a same-named class");

describe("C# project-wide global usings", () => {
  it("avoids duplicate metadata reads on unchanged disk rebuilds and detects restored-mtime Using edits", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-global-warm-metadata-"));
    const readFile = vi.spyOn(fsp, "readFile");
    try {
      const props = (namespace: string) => `<Project><ItemGroup><Using Include="${namespace}" /></ItemGroup></Project>`;
      const files = await writeFixtureFiles(root, {
        "App.csproj": "<Project />",
        "Directory.Build.props": props("One"),
        "One.cs": "namespace One; public class Target {}",
        "Two.cs": "namespace Two; public class Target {}",
        "Use.cs": "public class Use { public Target field; }",
      });
      const timestamp = Date.UTC(2020, 0, 1) / 1000;
      await fsp.utimes(files["Directory.Build.props"]!, timestamp, timestamp);
      const options = { cache: "disk" as const, cacheDir: path.join(root, ".cache"), threads: 1 };
      await buildProjectIndexIncremental(root, options);
      for (let at = 0; at < 2; at += 1) {
        readFile.mockClear();
        const warm = await buildProjectIndexIncremental(root, options);
        const propsReads = readFile.mock.calls.filter(([target, encoding]) => {
          if (typeof target !== "string" || encoding !== "utf8") return false;
          return fileIdentityKey(target) === fileIdentityKey(files["Directory.Build.props"]!);
        });
        // Configuration hashing reads UTF8 once; byte hashing is separate from metadata parsing.
        expect(propsReads).toHaveLength(1);
        const target = await goToDefinition(warm, { file: files["Use.cs"]!, line: 1, column: 27 });
        expect(target.status).toBe("ok");
        if (target.status !== "ok") throw new Error("Expected unchanged global Using target");
        expect(normalizePath(target.definition.file)).toBe(files["One.cs"]);
      }
      const before = await fsp.stat(files["Directory.Build.props"]!);
      await writeFile(files["Directory.Build.props"]!, props("Two"));
      await fsp.utimes(files["Directory.Build.props"]!, timestamp, timestamp);
      const after = await fsp.stat(files["Directory.Build.props"]!);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
      const changed = await buildProjectIndexIncremental(root, options);
      const target = await goToDefinition(changed, { file: files["Use.cs"]!, line: 1, column: 27 });
      expect(target.status).toBe("ok");
      if (target.status !== "ok") throw new Error("Expected refreshed global Using target");
      expect(normalizePath(target.definition.file)).toBe(files["Two.cs"]);
      const refs = await findReferences(changed, { file: files["One.cs"]!, line: 1, column: 29 });
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") throw new Error("Expected excluded previous global target");
      expect(refs.references.some((ref) => normalizePath(ref.file) === files["Use.cs"])).toBe(false);
    } finally {
      readFile.mockRestore();
      clearMemoryCache();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["namespace", "static"])(
    "keeps ambiguous global %s imports unresolved with partial coverage",
    async (form) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-global-ambiguous-"));
      try {
        const name = form === "static" ? "Run" : "Target";
        const use =
          form === "static"
            ? "public class Use { public int Call() => Run(); }"
            : "public class Use { public Target field = null; }";
        const declaration = "public class Target { public static int Run() => 1; }";
        const usings =
          form === "static"
            ? "global using static Left.Target;\nglobal using static Right.Target;\n"
            : "global using Left;\nglobal using Right;\n";
        const files = await writeFixtureFiles(root, {
          "Usings.cs": usings,
          "Left.cs": `namespace Left;\n${declaration}\n`,
          "Right.cs": `namespace Right;\n${declaration}\n`,
          "Use.cs": `namespace App;\n${use}\n`,
        });
        const index = await buildProjectIndex(root, { cache: "off" });
        const result = await goToDefinition(index, { file: files["Use.cs"]!, line: 2, column: use.indexOf(name) + 1 });
        expect(result.status).toBe("not_found");
        for (const file of ["Left.cs", "Right.cs"]) {
          const refs = await findReferences(index, {
            file: files[file]!,
            line: 2,
            column: declaration.indexOf(name) + 1,
          });
          expect(refs.status).toBe("ok");
          if (refs.status !== "ok") throw new Error("Expected ambiguous target references");
          expect(refs.references.some((ref) => normalizePath(ref.file) === files["Use.cs"])).toBe(false);
          expect(refs.referenceCoverage.state).toBe("partial");
        }
        const graph = await buildSymbolGraphDetailed(index);
        expect(
          graph.edges.some((edge) => {
            const from = graph.nodes.get(edge.from);
            const to = graph.nodes.get(edge.to);
            return from?.file === files["Use.cs"] && to?.name === name;
          }),
        ).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("gives nearer and enclosing namespace declarations precedence over global aliases", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-global-alias-shadow-"));
    try {
      const use = "public class Use { public A field; }";
      const files = await writeFixtureFiles(root, {
        "Usings.cs": "global using A = N.Imported;\n",
        "Imported.cs": "namespace N;\npublic class Imported {}\n",
        "Near.cs": "namespace App;\npublic class A {}\n",
        "Use.cs": `namespace App.Child;\n${use}\n`,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const result = await goToDefinition(index, {
        file: files["Use.cs"]!,
        line: 2,
        column: use.indexOf("A field") + 1,
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected enclosing namespace type before global alias");
      expect(normalizePath(result.definition.file)).toBe(files["Near.cs"]);
      expect(normalizePath(result.definition.file)).not.toBe(files["Imported.cs"]);
      const refs = await findReferences(index, { file: files["Imported.cs"]!, line: 2, column: 14 });
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") throw new Error("Expected global alias references");
      expect(refs.references.some((ref) => normalizePath(ref.file) === files["Use.cs"])).toBe(false);
      const graph = await buildSymbolGraphDetailed(index);
      expect(
        graph.edges.some(
          (edge) =>
            graph.nodes.get(edge.from)?.file === files["Use.cs"] &&
            graph.nodes.get(edge.to)?.file === files["Imported.cs"],
        ),
      ).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(
    (
      [
        ["memory", "App.csproj", "incremental"],
        ["disk", "App.csproj", "incremental"],
        ["memory", "Directory.Build.props", "incremental"],
        ["disk", "Directory.Build.props", "incremental"],
        ["disk", "App.csproj", "full"],
        ["disk", "Directory.Build.props", "full"],
      ] as const
    ).flatMap((row) => ([false, true] as const).map((xml) => [...row, xml] as const)),
  )(
    "refreshes %s snapshots after changing %s Using items through %s builds without extracting consumers (XML: %s)",
    async (cache, manifestName, build, xml) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-project-using-change-"));
      const extract = vi.spyOn(localsAndExports, "collectLocalsAndExportsFromSource");
      try {
        const files = await writeFixtureFiles(root, {
          "App.csproj": "<Project />",
          "One.cs": "namespace One;\npublic class Target { public static int Run() => 1; }\n",
          "Two.cs": "namespace Two;\npublic class Target { public static int Run() => 2; }\n",
          "Use.cs": "namespace App;\npublic class Use { public Target field; public int Call() => Run(); }\n",
        });
        const manifest = path.join(root, manifestName);
        const options = { cache, cacheDir: path.join(root, ".cache"), threads: 1 };
        let previous = await buildProjectIndexIncremental(root, options);
        if (cache === "disk")
          await writeDetailedSymbolGraphSnapshot(root, options, previous, await buildSymbolGraphDetailed(previous));
        for (const target of ["One", "Two", null]) {
          const item = target ? `<Using Include="${target}" /><Using Include="${target}.Target" Static="true" />` : "";
          const preamble = xml ? '\uFEFF<?xml version="1.0" encoding="utf-8"?>' : "";
          await writeFile(manifest, `${preamble}<Project><ItemGroup>${item}</ItemGroup></Project>`);
          extract.mockClear();
          const report: BuildReport = { timings: {} };
          const warm =
            build === "full"
              ? await buildProjectIndex(root, { ...options, report })
              : await buildProjectIndexIncremental(root, { ...options, files: [manifest], report });
          expect(extract.mock.calls.filter(([file]) => file.endsWith(".cs"))).toEqual([]);
          expect(report.files?.cached).toBeGreaterThanOrEqual(3);
          if (cache === "disk") {
            expect(warm.projectSnapshotIdentity).not.toBe(previous.projectSnapshotIdentity);
            expect(await tryLoadDetailedSymbolGraphSnapshot(root, options, warm)).toBeNull();
          }
          const graph = await buildSymbolGraphDetailed(warm);
          const calls = graph.edges
            .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.file === files["Use.cs"])
            .map((edge) => path.basename(graph.nodes.get(edge.to)!.file));
          expect(calls).toEqual(target ? [`${target}.cs`] : []);
          if (cache === "disk") await writeDetailedSymbolGraphSnapshot(root, options, warm, graph);
          const request = { file: files["Use.cs"]!, line: 2, column: 27 };
          const expected = target ? `${target}.cs` : "not_found";
          for (const index of [warm, await buildProjectIndex(root, { cache: "off" })]) {
            const result = await goToDefinition(index, request);
            expect(result.status === "ok" ? path.basename(result.definition.file) : result.status).toBe(expected);
          }
          if (cache === "disk") clearMemoryCache();
          const loadedIndex = await buildProjectIndexIncremental(root, options);
          const loaded = await goToDefinition(loadedIndex, request);
          expect(loaded.status === "ok" ? path.basename(loaded.definition.file) : loaded.status).toBe(expected);
          if (cache === "disk") {
            expect(loadedIndex.projectSnapshotIdentity).toBe(warm.projectSnapshotIdentity);
            expect(await tryLoadDetailedSymbolGraphSnapshot(root, options, loadedIndex)).not.toBeNull();
          }
          previous = warm;
        }
      } finally {
        extract.mockRestore();
        clearMemoryCache();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("C# global using review regressions", () => {
  it("retains nested-project namespace declarations for shared source outside every project", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-shared-source-"));
    try {
      const lines = [
        "using Lib.Types;",
        "namespace Tests.Helpers {",
        "public static class Helper {",
        "  public static int F(Frame frame) {",
        "    var k = Kind.A;",
        "    var n = frame.Length;",
        "    return Util.Twice(n) + (int)frame.K;",
        "  }",
        "}",
        "}",
      ];
      const declarations = [
        "namespace Lib.Types {",
        "public enum Kind { A, B }",
        "public class Frame { public Kind K; public int Length; }",
        "public static class Util { public static int Twice(int x) => x * 2; }",
        "}",
      ];
      const files = await writeFixtureFiles(root, {
        "src/Lib/Lib.csproj": "<Project />",
        "src/Lib/Types.cs": declarations.join("\n"),
        "test/Tests/Tests.csproj": "<Project />",
        "test/shared/Helper.cs": lines.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const [line, token, targetLine] of [
        [5, "A", 2],
        [6, "Length", 3],
        [7, "Twice", 4],
        [7, "K", 3],
      ] as const) {
        const result = await goToDefinition(index, {
          file: files["test/shared/Helper.cs"]!,
          line,
          column: lines[line - 1]!.lastIndexOf(token) + 1,
        });
        expect(result.status, token).toBe("ok");
        if (result.status !== "ok") throw new Error(`Expected shared-source member ${token}`);
        expect(normalizePath(result.definition.file)).toBe(files["src/Lib/Types.cs"]);
        expect(result.definition.range.start.line).toBe(targetLine);
      }
      const refs = await findReferences(index, {
        file: files["src/Lib/Types.cs"]!,
        line: 3,
        column: declarations[2]!.indexOf("Length") + 1,
      });
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") throw new Error("Expected shared-source references");
      expect(
        refs.references
          .filter((ref) => normalizePath(ref.file) === files["test/shared/Helper.cs"])
          .map((ref) => ref.range.start.line),
      ).toEqual([6]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("makes positioned global aliases and their complete references match local-using controls", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-global-alias-positions-"));
    try {
      const aliases = [
        "using Alias = NsA.T;",
        "using NsAlias = NsA;",
        "using IFooA = NsA.IFoo;",
        "using EnA = NsA.En;",
      ];
      const use = [
        "class U : IFooA {",
        "  public void Run() {}",
        "  Alias a;",
        "  NsAlias.T b;",
        "  NsAlias::T c;",
        "  void F(object x) {",
        "    var d = new Alias();",
        "    Alias.SM();",
        "    var k = Alias.Const;",
        "    Alias e = Alias.Create();",
        "    var t = typeof(Alias);",
        "    var n = nameof(Alias);",
        "    if (x is Alias) {}",
        "    var y = x as Alias;",
        "    var z = (Alias)x;",
        "    NsAlias.T.SM();",
        "    NsAlias::T.SM();",
        "    var i = NsAlias.T.Const;",
        "    Alias.Inner.ISM();",
        "    var en = EnA.X;",
        "  }",
        "}",
      ];
      const target = [
        "namespace NsA {",
        "public class T { public static void SM() {} public const int Const = 1; public static T Create() => new T(); public class Inner { public static void ISM() {} } }",
        "public interface IFoo { void Run(); }",
        "public enum En { X, Y }",
        "}",
      ];
      const answers = [];
      const references = [];
      for (const global of [false, true]) {
        const directory = path.join(root, global ? "global" : "local");
        const files = await writeFixtureFiles(directory, {
          "App.csproj": "<Project />",
          "G.cs": global ? aliases.map((line) => `global ${line}`).join("\n") : "",
          "Target.cs": target.join("\n"),
          "Use.cs": (global ? aliases.map(() => "") : aliases).concat(use).join("\n"),
        });
        const index = await buildProjectIndex(directory, { cache: "off" });
        const sites = [
          [1, "IFooA"],
          [4, "T b"],
          [5, "T c"],
          [8, "Alias"],
          [8, "SM"],
          [9, "Alias"],
          [9, "Const"],
          [10, "Create"],
          [12, "Alias"],
          [16, "SM"],
          [17, "SM"],
          [18, "Const"],
          [19, "ISM"],
          [20, "X"],
        ] as const;
        const actual = [];
        for (const [line, token] of sites) {
          const result = await goToDefinition(index, {
            file: files["Use.cs"]!,
            line: line + aliases.length,
            column: use[line - 1]!.indexOf(token) + 1,
          });
          expect(result.status, `${global}:${line}:${token}`).toBe("ok");
          if (result.status !== "ok") throw new Error(`Expected positioned alias ${line}:${token}`);
          actual.push(
            `${path.basename(result.definition.file)}:${result.definition.range.start.line}:${result.definition.range.start.column}`,
          );
        }
        answers.push(actual);
        const refs = await findReferences(index, {
          file: files["Target.cs"]!,
          line: 2,
          column: target[1]!.indexOf("T {") + 1,
        });
        expect(refs.status).toBe("ok");
        if (refs.status !== "ok") throw new Error("Expected complete alias references");
        expect(refs.referenceCoverage.state).toBe("complete");
        references.push(
          refs.references
            .filter((ref) => normalizePath(ref.file) === files["Use.cs"] && ref.range.start.line > aliases.length)
            .map((ref) => `${ref.range.start.line}:${ref.range.start.column}`)
            .sort(),
        );
        for (const [name, line, expectedLines] of [
          ["IFoo", 3, [5]],
          ["SM", 2, [12, 20, 21]],
        ] as const) {
          const memberRefs = await findReferences(index, {
            file: files["Target.cs"]!,
            line,
            column: target[line - 1]!.indexOf(name) + 1,
          });
          expect(memberRefs.status, name).toBe("ok");
          if (memberRefs.status !== "ok") throw new Error(`Expected positioned alias references for ${name}`);
          expect(
            memberRefs.references
              .filter((ref) => normalizePath(ref.file) === files["Use.cs"] && ref.range.start.line > aliases.length)
              .map((ref) => ref.range.start.line)
              .sort((left, right) => left - right),
            name,
          ).toEqual(expectedLines);
        }
      }
      expect(answers[1]).toEqual(answers[0]);
      expect(references[1]).toEqual(references[0]);
      expect(references[1]?.length).toBeGreaterThan(10);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not apply parent global usings inside a nested project", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-global-reverse-boundary-"));
    try {
      const files = await writeFixtureFiles(root, {
        "Parent.csproj": "<Project />",
        "Usings.cs": "global using N;\n",
        "N.cs": "namespace N; public class Target {}",
        "Use.cs": "public class Use { public Target field; }",
        "Nested/Nested.csproj": "<Project />",
        "Nested/Use.cs": "public class NestedUse { public Target field; }",
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const parent = await goToDefinition(index, { file: files["Use.cs"]!, line: 1, column: 27 });
      const nested = await goToDefinition(index, { file: files["Nested/Use.cs"]!, line: 1, column: 33 });
      expect(parent.status).toBe("ok");
      expect(nested.status).toBe("not_found");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps file-level and global namespace imports ambiguous instead of preferring either", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-local-global-ambiguous-"));
    try {
      const files = await writeFixtureFiles(root, {
        "Global.cs": "global using Left;\n",
        "Left.cs": "namespace Left; public class Target {}",
        "Right.cs": "namespace Right; public class Target {}",
        "Use.cs": "using Right;\npublic class Use { public Target field; }",
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      expect((await goToDefinition(index, { file: files["Use.cs"]!, line: 2, column: 27 })).status).toBe("not_found");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not widen ordinary reference candidates for global System imports or polyfills", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-global-reference-scope-"));
    try {
      const sources: Record<string, string> = {
        "App.csproj": "<Project />",
        "G.cs": "global using System;\n",
        "poly/Any.cs": "namespace System; public class Any {}",
        "lib/Target.cs": "namespace Lib; public class Target {}",
        "use/Use.cs": "using Lib; public class Use { public Target field; }",
      };
      for (let at = 0; at < 20; at += 1) sources[`other${at}/Other.cs`] = `namespace Other${at}; public class Other {}`;
      const files = await writeFixtureFiles(root, sources);
      const index = await buildProjectIndex(root, { cache: "off" });
      const definition = index.byFile
        .get(fileIdentityKey(files["lib/Target.cs"]!))!
        .locals.find((def) => def.localName === "Target")!;
      const candidates = getCachedReferenceCandidateFiles(index, definition, ["Target"], false, "csharp");
      expect(candidates.map(normalizePath)).toEqual([files["use/Use.cs"]]);
      const refs = await findReferences(index, {
        file: definition.file,
        line: definition.range.start.line,
        column: definition.range.start.column,
      });
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") throw new Error("Expected ordinary import references");
      expect(
        refs.references
          .filter((ref) => fileIdentityKey(ref.file) !== fileIdentityKey(definition.file))
          .map((ref) => normalizePath(ref.file)),
      ).toEqual([files["use/Use.cs"]]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ignores unrelated nested csproj edits but invalidates Using fact changes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-csharp-using-fingerprint-"));
    try {
      const project = (version: string, namespace: string) =>
        `<Project><ItemGroup><PackageReference Include="Package" Version="${version}"/><Using Include="${namespace}"/></ItemGroup></Project>`;
      const files = await writeFixtureFiles(root, {
        "App/App.csproj": project("1.0.0", "One"),
        "App/One.cs": "namespace One; public class Target {}",
        "App/Two.cs": "namespace Two; public class Target {}",
        "App/Use.cs": "public class Use { public Target field; }",
        "Other.ts": "export const untouched = 1;",
      });
      const options = { cache: "disk" as const, cacheDir: path.join(root, ".cache"), threads: 1 };
      await buildProjectIndexIncremental(root, options);
      await writeFile(files["App/App.csproj"]!, project("2.0.0", "One"));
      const unchanged: BuildReport = { timings: {} };
      const same = await buildProjectIndexIncremental(root, {
        ...options,
        report: unchanged,
        files: [files["App/App.csproj"]!],
      });
      // Only the edited manifest is re-read; the C# sources and unrelated TypeScript stay cached.
      expect(unchanged.files?.parsed).toBe(1);
      expect(unchanged.files?.cached).toBe(4);
      expect((await goToDefinition(same, { file: files["App/Use.cs"]!, line: 1, column: 27 })).status).toBe("ok");
      await writeFile(files["App/App.csproj"]!, project("2.0.0", "Two"));
      const changed: BuildReport = { timings: {} };
      const updated = await buildProjectIndexIncremental(root, {
        ...options,
        report: changed,
        files: [files["App/App.csproj"]!],
      });
      const target = await goToDefinition(updated, { file: files["App/Use.cs"]!, line: 1, column: 27 });
      expect(target.status).toBe("ok");
      if (target.status !== "ok") throw new Error("Expected updated Using target");
      expect(normalizePath(target.definition.file)).toBe(files["App/Two.cs"]);
      expect(changed.files?.parsed).toBe(1);
      expect(changed.files?.cached).toBe(4);
    } finally {
      clearMemoryCache();
      await rm(root, { recursive: true, force: true });
    }
  });
});
