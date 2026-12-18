import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildProjectIndex, buildSymbolGraphDetailed, findReferences, goToDefinition } from "../../src/index.js";
import { normalizePath } from "../../src/util/paths.js";
import { columnOf, writeFixtureFiles } from "./callable-consumer-fixtures.js";
import { runLanguageTests } from "./runner.js";
import type { LanguageTestDefinition } from "./types.js";
import { describeTypeParameterReceiverRows } from "../helpers/type-parameter-receiver-fixture.js";
import { coldSnapshot, probeAnswers, requestAt } from "../helpers/warm-builds.js";
import { RECEIVER_CYCLE_REASON } from "../../src/indexer/ambiguous-resolution.js";
import { expectUnicodeSymbolRangeIdentity } from "./unicode-symbol-range.js";
import { eachIndexMode, withBatch3Fixture } from "../helpers/csharp-java-batch3-fixture.js";
import {
  GO_PACKAGE_QUALIFIER_SOURCES,
  expectGoPackageQualifierRenameAndGraph,
} from "../helpers/go-package-qualifier-fixture.js";
import { GO_TYPE_REFERENCE_SOURCES, expectGoResultTypeRenameAndGraph } from "../helpers/go-type-reference-fixture.js";

const definition: LanguageTestDefinition = {
  id: "go",
  samples: [
    {
      name: "chunks Go structures",
      sourceFile: "go.sample.go",
      exactChunks: [
        { type: "misc", kind: "code", startLine: 1, endLine: 7 },
        { type: "type", kind: "type", name: "MyStruct", startLine: 8, endLine: 11 },
        { type: "method", kind: "method", name: "Method", startLine: 12, endLine: 15 },
        { type: "function", kind: "function", name: "Function", startLine: 16, endLine: 19 },
      ],
    },
  ],
  parity: {
    sampleDir: "go",
    exact: {
      dependencyGraph: [
        {
          from: "aliased-imports.go",
          to: { type: "file", path: "helpers.go" },
        },
        {
          from: "aliased-imports.go",
          to: { type: "file", path: "utils.go" },
        },
        {
          from: "aliased-types.go",
          to: { type: "file", path: "helpers.go" },
        },
        {
          from: "aliased-types.go",
          to: { type: "file", path: "utils.go" },
        },
        {
          from: "dot-imports.go",
          to: { type: "file", path: "helpers.go" },
        },
        {
          from: "dot-imports.go",
          to: { type: "file", path: "utils.go" },
        },
        {
          from: "interfaces.go",
          to: { type: "file", path: "utils.go" },
        },
        {
          from: "main.go",
          to: { type: "file", path: "helpers.go" },
        },
        {
          from: "main.go",
          to: { type: "file", path: "utils.go" },
        },
        {
          from: "utils.go",
          to: { type: "file", path: "helpers.go" },
        },
        {
          from: ".regressions/unicode_consumer.go",
          to: { type: "file", path: ".regressions/unicodepkg.go" },
        },
      ],
      symbols: [
        {
          file: "contracts.go",
          symbols: [
            { name: "Runner", kind: "type" },
            { name: "Service", kind: "type" },
            { name: "T", kind: "type" },
            { name: "Value", kind: "variable" },
            { name: "BuildService", kind: "function" },
            { name: "T", kind: "type" },
            { name: "value", kind: "variable" },
          ],
        },
        {
          file: "utils.go",
          symbols: [
            { name: "HelperFunction", kind: "function" },
            { name: "UtilityClass", kind: "type" },
            { name: "value", kind: "variable" },
            { name: "NewUtilityClass", kind: "function" },
            { name: "value", kind: "variable" },
            { name: "u", kind: "variable" },
            { name: "GetValue", kind: "function" },
            { name: "u", kind: "variable" },
            { name: "SetValue", kind: "function" },
            { name: "value", kind: "variable" },
            { name: "ConstantValue", kind: "variable" },
            { name: "ReExportedHelper", kind: "function" },
          ],
        },
        {
          file: "interfaces.go",
          symbols: [
            { name: "ValueReader", kind: "type" },
            { name: "useValueReader", kind: "function" },
            { name: "input", kind: "variable" },
          ],
        },
        {
          file: "embedding.go",
          symbols: [
            { name: "EmbeddedInner", kind: "type" },
            { name: "Name", kind: "variable" },
            { name: "i", kind: "variable" },
            { name: "GetName", kind: "function" },
            { name: "EmbeddingOuter", kind: "type" },
            { name: "Extra", kind: "variable" },
            { name: "o", kind: "variable" },
            { name: "ValueReceiverMethod", kind: "function" },
            { name: "useEmbedding", kind: "function" },
            { name: "o", kind: "variable" },
          ],
        },
        {
          file: "aliased-types.go",
          symbols: [
            { name: "aliasTypeExample", kind: "function" },
            { name: "direct", kind: "variable" },
          ],
        },
        {
          file: "dot-imports.go",
          symbols: [
            { name: "dotImportExample", kind: "function" },
            { name: "instance", kind: "variable" },
          ],
        },
        {
          file: "helpers.go",
          symbols: [
            { name: "HelperFromHelpers", kind: "function" },
            { name: "AnotherHelper", kind: "function" },
          ],
        },
        {
          file: "main.go",
          symbols: [
            { name: "main", kind: "function" },
            { name: "u", kind: "variable" },
            { name: "direct", kind: "variable" },
            { name: "another", kind: "variable" },
          ],
        },
        {
          file: "aliased-imports.go",
          symbols: [{ name: "aliasExample", kind: "function" }],
        },
        {
          file: "range-variables.go",
          symbols: [
            { name: "rangeValues", kind: "function" },
            { name: "xs", kind: "variable" },
            { name: "total", kind: "variable" },
            { name: "i", kind: "variable" },
            { name: "v", kind: "variable" },
            { name: "v", kind: "variable" },
          ],
        },
      ],
      references: [
        {
          name: "find references for an embedded struct field includes promoted use",
          file: "embedding.go",
          line: 4,
          column: 2,
          references: [
            { file: "embedding.go", line: 4 },
            { file: "embedding.go", line: 8 },
            { file: "embedding.go", line: 21 },
            { file: "embedding.go", line: 22 },
          ],
        },
        {
          name: "find references for UtilityClass includes aliased type use",
          file: "utils.go",
          line: 9,
          column: 6,
          references: [
            { file: "utils.go", line: 9 },
            { file: "utils.go", line: 13 },
            { file: "utils.go", line: 14 },
            { file: "utils.go", line: 17 },
            { file: "utils.go", line: 21 },
            { file: "main.go", line: 12 },
            { file: "aliased-types.go", line: 9 },
            { file: "interfaces.go", line: 9 },
          ],
        },
        {
          name: "find references for Go range index variable",
          file: "range-variables.go",
          line: 5,
          column: 6,
          references: [
            { file: "range-variables.go", line: 5 },
            { file: "range-variables.go", line: 6 },
          ],
        },
      ],
    },
    goToDefinition: [
      {
        name: "go to definition resolves aliased UtilityClass type",
        file: "aliased-types.go",
        line: 9,
        column: 24,
        expectedDefinition: { file: "utils.go", line: 9 },
      },
      {
        name: "go to definition resolves dot-imported constructor",
        file: "dot-imports.go",
        line: 9,
        column: 15,
        expectedDefinition: { file: "utils.go", line: 13 },
      },
      {
        name: "go to definition resolves a promoted method through struct embedding",
        file: "embedding.go",
        line: 23,
        column: 8,
        expectedDefinition: { file: "embedding.go", line: 7 },
      },
      {
        name: "go to definition resolves a value-receiver method",
        file: "embedding.go",
        line: 24,
        column: 11,
        expectedDefinition: { file: "embedding.go", line: 16 },
      },
      {
        name: "go to definition resolves a promoted struct field through embedding",
        file: "embedding.go",
        line: 22,
        column: 8,
        expectedDefinition: { file: "embedding.go", line: 4 },
      },
      {
        name: "go to definition resolves range index variables",
        file: "range-variables.go",
        line: 6,
        column: 12,
        expectedDefinition: { file: "range-variables.go", line: 5 },
      },
    ],
  },
};

runLanguageTests(definition);

describe("Go type parameters and multi-name const specs", () => {
  it("captures generic type parameters and every const/var name", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-go-tparams-const-"));
    const file = path.join(root, "example.go");
    const source = `package main

type Box[T comparable] struct {
	Value T
}

const (
	B, C = iota, iota
)

func Work() {
  const Hidden = 1
  var Local = Hidden
  type Private struct{}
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
      expect(locals).toEqual(expect.arrayContaining(["type:Box", "type:T", "variable:B", "variable:C"]));
      expect(exports).toEqual(expect.arrayContaining(["type:Box", "variable:B", "variable:C"]));
      expect(exports).not.toContain("type:T");
      expect(locals).toEqual(expect.arrayContaining(["variable:Hidden", "variable:Local", "type:Private"]));
      expect(mod.exports.map((entry) => (entry.type === "local" ? entry.exportedAs : entry.type)).sort()).toEqual([
        "B",
        "Box",
        "C",
        "Work",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Go Unicode symbol ranges (C11)", () => {
  it("publishes a UTF-16 string index for a function name preceded by multibyte text", async () => {
    await expectUnicodeSymbolRangeIdentity({
      fileName: "widget.go",
      source: "package widget\n\n// café ☕ prüfung\n/* über */ func créer() int {\n\treturn 1\n}\n",
      symbolName: "créer",
    });
  });
});

describe("Go import qualifiers", () => {
  it("keeps Go import qualifier misses out of rename edits and detailed edges", async () => {
    await withBatch3Fixture("cg-go-qualifier-", GO_PACKAGE_QUALIFIER_SOURCES, (fixture) =>
      eachIndexMode(fixture, (index) => expectGoPackageQualifierRenameAndGraph(fixture, index)),
    );
  });
});

describe("Go result types", () => {
  it("renames Go result types and keeps their detailed edges on the right declarations", async () => {
    await withBatch3Fixture("cg-go-results-", GO_TYPE_REFERENCE_SOURCES, (fixture) =>
      eachIndexMode(fixture, (index) => expectGoResultTypeRenameAndGraph(fixture, index)),
    );
  });
});

describe("Go same-package peer visibility", () => {
  it("resolves cross-file methods and promoted embedded methods only within the Go package", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-go-embedded-peers-"));
    const shapesLines = [
      "package p",
      "type Base struct{}",
      "func (Base) Run() int { return 1 }",
      "type Derived struct { Base }",
      "func (d Derived) CallBase() int { return d.Base.Run() }",
    ];
    const useLines = [
      "package p",
      "func CallLocal() int { b := Base{}; return b.Run() }",
      "func CallDerived() int { d := Derived{}; return d.Run() }",
    ];
    const decoyLines = ["package q", "type Base struct{}", "func (Base) Run() int { return -1 }"];
    try {
      const paths = await writeFixtureFiles(root, {
        "shapes.go": shapesLines.join("\n") + "\n",
        "use.go": useLines.join("\n") + "\n",
        "decoy/decoy.go": decoyLines.join("\n") + "\n",
      });
      const shapes = paths["shapes.go"]!;
      const use = paths["use.go"]!;
      const decoy = paths["decoy/decoy.go"]!;
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const [file, line, column] of [
        [use, 2, columnOf(useLines, 2, "Run")],
        [use, 3, columnOf(useLines, 3, "Run")],
        [shapes, 5, columnOf(shapesLines, 5, "Run")],
      ] as const) {
        const resolved = await goToDefinition(index, { file, line, column });
        expect(resolved.status, file + ":" + line).toBe("ok");
        if (resolved.status === "ok") {
          expect(normalizePath(resolved.definition.file)).toBe(shapes);
          expect(resolved.definition.range.start.line).toBe(3);
          expect(normalizePath(resolved.definition.file)).not.toBe(decoy);
        }
      }
      const graph = await buildSymbolGraphDetailed(index);
      const owner = [...graph.nodes.values()].find(
        (node) => node.name === "CallBase" && normalizePath(node.file) === shapes,
      );
      const targets = graph.edges
        .filter((edge) => edge.from === owner?.id && edge.label === "calls")
        .map((edge) => graph.nodes.get(edge.to));
      expect(targets.some((node) => node?.name === "Run" && normalizePath(node.file) === shapes)).toBe(true);
      expect(targets.some((node) => node && normalizePath(node.file) === decoy)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // #378: a call to a sibling declared in the same Go package, with no import at all, must be
  // found through the package compilation unit and must not leak into a same-named declaration
  // in another package.
  const sharedLines = ["package p", "", "func Shared() int { return 1 }"];
  const useLines = ["/*", "package q", "*/", "package p", "", "func Use() int { return Shared() }"];
  const decoyLines = ["package q", "", "func Shared() int { return 2 }", "", "func UseDecoy() int { return Shared() }"];
  const subLines = ["package sub", "", "func Helper() int { return 3 }"];
  const aliasedLines = [
    "package p",
    "",
    'import subpkg "example.test/peers/sub"',
    "",
    "func AliasUse() int { return subpkg.Helper() }",
  ];

  it("resolves and references a sibling call without an import and excludes the other package", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-go-package-peer-"));
    try {
      const paths = await writeFixtureFiles(root, {
        "a.go": `${sharedLines.join("\n")}\n`,
        "b.go": `${useLines.join("\n")}\n`,
        "decoy/decoy.go": `${decoyLines.join("\n")}\n`,
        "sub/sub.go": `${subLines.join("\n")}\n`,
        "aliased.go": `${aliasedLines.join("\n")}\n`,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const sharedPath = paths["a.go"]!;
      const usePath = paths["b.go"]!;
      const decoyPath = paths["decoy/decoy.go"]!;

      const goto = await goToDefinition(index, {
        file: usePath,
        line: 6,
        column: columnOf(useLines, 6, "Shared"),
      });
      expect(goto.status).toBe("ok");
      if (goto.status !== "ok") throw new Error("Expected the same-package sibling declaration");
      expect(normalizePath(goto.definition.file)).toBe(sharedPath);
      expect(goto.definition.range.start.line).toBe(3);

      const references = await findReferences(index, {
        file: sharedPath,
        line: 3,
        column: columnOf(sharedLines, 3, "Shared"),
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected same-package sibling references");
      const sites = references.references.map(
        (reference) => `${normalizePath(reference.file)}:${reference.range.start.line}`,
      );
      expect(sites).toContain(`${sharedPath}:3`);
      expect(sites).toContain(`${usePath}:6`);
      expect(references.references.some((reference) => normalizePath(reference.file) === decoyPath)).toBe(false);

      const decoyReferences = await findReferences(index, {
        file: decoyPath,
        line: 3,
        column: columnOf(decoyLines, 3, "Shared"),
      });
      expect(decoyReferences.status).toBe("ok");
      if (decoyReferences.status !== "ok") throw new Error("Expected decoy package references");
      expect(
        decoyReferences.references.some(
          (reference) => normalizePath(reference.file) === usePath || normalizePath(reference.file) === sharedPath,
        ),
      ).toBe(false);

      const graph = await buildSymbolGraphDetailed(index);
      const useNode = [...graph.nodes.values()].find(
        (node) => node.name === "Use" && normalizePath(node.file) === usePath,
      );
      expect(useNode).toBeDefined();
      const callTargets: string[] = [];
      for (const edge of graph.edges) {
        if (edge.label !== "calls" || edge.from !== useNode!.id) continue;
        const node = graph.nodes.get(edge.to);
        if (node) {
          callTargets.push(`${normalizePath(node.file)}::${node.name}`);
        }
      }
      expect(callTargets).toContain(`${sharedPath}::Shared`);
      expect(callTargets.some((target) => target.startsWith(`${decoyPath}::`))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves an aliased sibling package import through its alias", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-go-package-alias-"));
    try {
      const paths = await writeFixtureFiles(root, {
        "go.mod": "module example.test/peers\n\ngo 1.22\n",
        "a.go": `${sharedLines.join("\n")}\n`,
        "sub/sub.go": `${subLines.join("\n")}\n`,
        "aliased.go": `${aliasedLines.join("\n")}\n`,
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const subPath = paths["sub/sub.go"]!;
      const aliasedPath = paths["aliased.go"]!;

      const goto = await goToDefinition(index, {
        file: aliasedPath,
        line: 5,
        column: columnOf(aliasedLines, 5, "Helper"),
      });
      expect(goto.status).toBe("ok");
      if (goto.status !== "ok") throw new Error("Expected the aliased package declaration");
      expect(normalizePath(goto.definition.file)).toBe(subPath);
      expect(goto.definition.range.start.line).toBe(3);

      const references = await findReferences(index, {
        file: subPath,
        line: 3,
        column: columnOf(subLines, 3, "Helper"),
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected aliased package references");
      expect(
        references.references.map((reference) => `${normalizePath(reference.file)}:${reference.range.start.line}`),
      ).toContain(`${aliasedPath}:5`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Go receiver chains through a declaration's own type", () => {
  // The legacy variable lookup can lead back to its own declaration, but a parameter's type still sees the import.
  it("cuts recursive Go receiver chains without hiding an import in a parameter type", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-go-receiver-cycle-"));
    const shadow = [
      "package sample",
      "",
      "import (",
      '\t"bytes"',
      "",
      '\t"example.test/sample/bug"',
      ")",
      "",
      "type Bug struct{}",
      "",
      "func (Bug) Report() {}",
      "",
      "func local() string {",
      "\tvar bytes bytes.Buffer",
      "\treturn bytes.String()",
      "}",
      "",
      "func callback() {",
      "\tbug.Handle(func(bug bug.Bug) {",
      "\t\tbug.Report()",
      "\t})",
      "}",
      "",
    ];
    const imported = [
      "package bug",
      "",
      "type Bug struct{}",
      "",
      "func (Bug) Report() {}",
      "",
      "func Handle(f func(Bug)) { f(Bug{}) }",
      "",
    ];
    // A package-level variable typed through its own name does not compile; it must still end.
    const packageLevel = [
      "package pkg",
      "",
      'import "bytes"',
      "",
      "var bytes bytes.Buffer",
      "",
      "func read() string { return bytes.String() }",
      "",
    ];
    try {
      await writeFixtureFiles(root, {
        "go.mod": "module example.test/sample\n\ngo 1.22\n",
        "shadow.go": shadow.join("\n"),
        "bug/bug.go": imported.join("\n"),
        "pkg/pkg.go": packageLevel.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const site = (file: string, line: number, token: string, occurrence = 1) => ({ file, line, token, occurrence });
      const answerAt = async (file: string, line: number, token: string, occurrence = 1) => {
        const answer = await goToDefinition(index, await requestAt(root, site(file, line, token, occurrence)));
        if (answer.status !== "ok") return answer.reason;
        const { file: target, range } = answer.definition;
        return `${normalizePath(path.relative(root, target))}:${range.start.line}:${range.start.column}`;
      };
      const cut = [
        site("shadow.go", 14, "bytes", 2),
        site("shadow.go", 14, "Buffer"),
        site("shadow.go", 15, "bytes"),
        site("shadow.go", 15, "String"),
        site("pkg/pkg.go", 5, "bytes", 2),
        site("pkg/pkg.go", 5, "Buffer"),
        site("pkg/pkg.go", 7, "bytes"),
        site("pkg/pkg.go", 7, "String"),
      ];
      for (const use of cut) {
        const label = `${use.file}:${use.line} ${use.token}`;
        expect(await answerAt(use.file, use.line, use.token, use.occurrence), label).toBe(RECEIVER_CYCLE_REASON);
      }
      expect(await answerAt("shadow.go", 14, "bytes")).toBe("shadow.go:14:6");
      expect(await answerAt("shadow.go", 19, "bug", 2)).toBe("shadow.go:19:18");
      expect(await answerAt("shadow.go", 19, "Handle")).toBe("bug/bug.go:7:6");
      expect(await answerAt("shadow.go", 19, "bug")).toBe("No matching local or imported definition");
      expect(await answerAt("shadow.go", 19, "Bug")).toBe("bug/bug.go:3:6");
      expect(await answerAt("shadow.go", 20, "bug")).toBe("shadow.go:19:18");
      expect(await answerAt("shadow.go", 20, "Report")).toBe("bug/bug.go:5:12");

      // The parameter now proves which Report the call names, including for rename.
      const answers = await probeAnswers(root, await coldSnapshot(root), {
        uses: [],
        declarations: [site("bug/bug.go", 5, "Report")],
        rename: true,
      });
      const coverage = answers.references.map((answer) => (typeof answer === "string" ? answer : answer.coverage));
      expect(coverage).toEqual(["complete"]);
      expect(answers.renames.map((answer) => (typeof answer === "string" ? answer : answer.safe))).toEqual([true]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});

describeTypeParameterReceiverRows("go", "Go type parameter beside a same-named type");
