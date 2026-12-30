import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildProjectIndex, buildSymbolGraphDetailed, findReferences, goToDefinition } from "../../src/index.js";
import { closeDiskCacheDatabase } from "../../src/indexer/build-cache.js";
import { fileIdentityKey, normalizePath } from "../../src/util/paths.js";
import { byEngine } from "../helpers/engine.js";
import { mkTmpDir } from "../helpers/filesystem.js";
import { columnOf, writeFixtureFiles } from "./callable-consumer-fixtures.js";
import { runLanguageTests } from "./runner.js";
import type { LanguageTestDefinition } from "./types.js";
import { describeTypeParameterReceiverRows } from "../helpers/type-parameter-receiver-fixture.js";
import {
  WARM_BUILDS,
  coldSnapshot,
  detailedEdges,
  probeAnswers,
  requestAt,
  snapshotOf,
  warmMatchingCold,
  writeFiles,
} from "../helpers/warm-builds.js";
import { expectUnicodeSymbolRangeIdentity } from "./unicode-symbol-range.js";
import { eachIndexMode, expectGoto, placeOf, withBatch3Fixture } from "../helpers/csharp-java-batch3-fixture.js";
import {
  GO_PACKAGE_QUALIFIER_SOURCES,
  expectGoPackageQualifierRenameAndGraph,
} from "../helpers/go-package-qualifier-fixture.js";
import { GO_TYPE_REFERENCE_SOURCES, expectGoResultTypeRenameAndGraph } from "../helpers/go-type-reference-fixture.js";
import { GO_LITERAL_KEY_SOURCES, expectGoLiteralKeyRename } from "../helpers/go-literal-key-fixture.js";
import {
  GO_BUILD_TAG_CALLABLE_SOURCES,
  expectGoBuildTagCallableRenameAndCallers,
} from "../helpers/go-build-tag-callable-fixture.js";
import {
  GO_CROSS_PACKAGE_PROMOTION_SOURCES,
  expectGoCrossPackagePromotionBoundaries,
  expectGoCrossPackagePromotionRename,
} from "../helpers/go-cross-package-promotion-fixture.js";
import {
  GO_INTERFACE_METHOD_SOURCES,
  expectGoInterfaceMethodRenameAndGraph,
} from "../helpers/go-interface-method-fixture.js";
import { GO_RECEIVER_OWNER_SOURCES, expectGoReceiverOwnerGraph } from "../helpers/go-receiver-owner-fixture.js";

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
            { name: "Run", kind: "function" },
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
            { name: "GetValue", kind: "function" },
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

describe("Go fields exposed by another package", () => {
  it.each(WARM_BUILDS)("distinguishes indirect field selectors from decoys ($name)", async (warm) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-go-indirect-field-"));
    const app = "app/main.go";
    const cmd = "cmd/main.go";
    const field = { file: "store/repo.go", line: 2, token: "Count" };
    const directUse = { file: "holder/holder.go", line: 4, token: "Count" };
    const directSource =
      'package app\nimport "example.com/indirect/holder"\nfunc Get() holder.Holder { return holder.Make() }\n';
    const indirectSource = `${directSource}func read(h *holder.Holder) int { return h.Repo.Count }\n`;
    const command = 'package main\nimport "example.com/indirect/app"\n';
    const decoy = `${command}type Other struct { Count int }\nfunc main() { _ = app.Get(); println(Other{Count: 2}.Count) }\n`;
    const transitive = `${command}func main() { println(app.Get().Repo.Count) }\n`;
    const holder = (pointer: boolean) =>
      [
        "package holder",
        'import "example.com/indirect/store"',
        `type Holder struct { Repo ${pointer ? "*" : ""}store.Repo }`,
        `func Make() Holder { return Holder{Repo: ${pointer ? "&" : ""}store.Repo{Count: 1}} }`,
        "",
      ].join("\n");
    try {
      await writeFiles(root, {
        "go.mod": "module example.com/indirect\n\ngo 1.22\n",
        [field.file]: "package store\ntype Repo struct { Count int }\n",
        [directUse.file]: holder(true),
        [app]: directSource,
        [cmd]: decoy,
      });
      const query = { uses: [directUse], declarations: [field], rename: true, newName: "Total" };
      const check = async (source: string, commandSource = decoy, pointer = true, indirectSite?: string) => {
        const holderSource = holder(pointer);
        await writeFiles(root, { [app]: source, [cmd]: commandSource, [directUse.file]: holderSource });
        const { index, cold } = await warmMatchingCold(warm, root);
        const result = await probeAnswers(root, await snapshotOf(root, index), query);
        expect(result).toEqual(await probeAnswers(root, await snapshotOf(root, cold), query));
        expect(result.gotos).toEqual(["store/repo.go:2:20"]);
        const column = placeOf({ [directUse.file]: holderSource }, directUse).column;
        const sites = [`holder/holder.go:4:${column}`, "store/repo.go:2:20"];
        // Applying the Rust previews compiles, including when the command reaches the field through app.Get().
        const expected = byEngine(
          "a field reached through another package",
          { coverage: indirectSite ? "partial" : "complete", safe: !indirectSite, sites },
          { coverage: "complete", safe: true, sites: indirectSite ? [indirectSite, ...sites] : sites },
        );
        expect(result.references).toEqual([{ coverage: expected.coverage, sites: expected.sites }]);
        expect(result.renames).toEqual([{ safe: expected.safe, sites: expected.sites }]);
      };
      await check(directSource);
      await check(indirectSource, decoy, true, "app/main.go:4:49");
      await check(directSource, transitive, true, "cmd/main.go:3:38");
      await check(directSource, transitive, false, "cmd/main.go:3:38");
      closeDiskCacheDatabase(root);
      await check(directSource, transitive, false, "cmd/main.go:3:38");
      await check(directSource, decoy, false);
    } finally {
      closeDiskCacheDatabase(root);
      await rm(root, { recursive: true, force: true });
    }
  });
});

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

describe("Go interface method declarations", () => {
  it("keeps call edges on declared owners and does not rename implicit implementations", async () => {
    await withBatch3Fixture("cg-go-interface-graph-", GO_INTERFACE_METHOD_SOURCES, (fixture) =>
      eachIndexMode(fixture, (index) => expectGoInterfaceMethodRenameAndGraph(fixture, index)),
    );
  });

  it("leaves a method rename unsafe only when a standard-library or predeclared interface has its name", async () => {
    const sources = {
      "go.mod": "module example.test/closer\n\ngo 1.22\n",
      "owner/resource.go": "package owner\ntype Resource struct{}\nfunc (*Resource) Close() error { return nil }\n",
      "alias/resource.go": 'package alias\nimport "example.test/closer/owner"\ntype Resource = owner.Resource\n',
      "use/use.go":
        'package use\nimport ("io"; "example.test/closer/alias")\nvar _ io.Closer = (*alias.Resource)(nil)\n',
      "decoy/resource.go": [
        "package decoy",
        'import "net/http"',
        "type Resource struct{ request *http.Request }",
        "func (*Resource) Abort() error { return nil }",
        "func (*Resource) ServeHTTP(http.ResponseWriter, *http.Request) {}",
        "func (*Resource) Unwrap() error { return nil }",
        "",
      ].join("\n"),
      "builtin/error.go": [
        "package builtin",
        "type Error struct{}",
        'func (Error) Error() string { return "problem" }',
        "var _ error = Error{}",
        "type Other struct{}",
        'func (Other) Error(n int) string { return "not an error implementation" }',
        "",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-go-external-interface-", sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const answers = await probeAnswers(root, snapshot, {
        uses: [],
        declarations: [
          { file: "owner/resource.go", line: 3, token: "Close" },
          { file: "decoy/resource.go", line: 4, token: "Abort" },
          { file: "decoy/resource.go", line: 5, token: "ServeHTTP" },
          { file: "decoy/resource.go", line: 6, token: "Unwrap" },
          { file: "builtin/error.go", line: 3, token: "Error", occurrence: 2 },
          { file: "builtin/error.go", line: 6, token: "Error" },
        ],
        rename: true,
        newName: "Dispose",
      });
      expect(answers.renames).toEqual([
        { safe: false, sites: ["owner/resource.go:3:18"] },
        { safe: byEngine("an exported Go method", true, false), sites: ["decoy/resource.go:4:18"] },
        { safe: false, sites: ["decoy/resource.go:5:18"] },
        { safe: false, sites: ["decoy/resource.go:6:18"] },
        { safe: false, sites: ["builtin/error.go:3:14"] },
        { safe: byEngine("an exported Go method", true, false), sites: ["builtin/error.go:6:14"] },
      ]);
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

describe("Go build-tagged callables", () => {
  it("renames both declarations and reports their callers without decoy edges", async () => {
    await withBatch3Fixture("cg-go-callable-consumers-", GO_BUILD_TAG_CALLABLE_SOURCES, (fixture) =>
      eachIndexMode(fixture, (index) => expectGoBuildTagCallableRenameAndCallers(fixture, index)),
    );
  });
});

describe("Go receiver owners", () => {
  it("records calls to proven method owners, not types spelled like an unproven local", async () => {
    await withBatch3Fixture("cg-go-receiver-graph-", GO_RECEIVER_OWNER_SOURCES, (fixture) =>
      eachIndexMode(fixture, (index) => expectGoReceiverOwnerGraph(fixture, index)),
    );
  });

  it("keeps a Go field selector separate from the local it initializes", async () => {
    const sources = {
      "types.go": [
        "package p",
        'import "sync"',
        "type application struct{}",
        "type cli struct{}",
        "type cmdFile struct {",
        "    diagnosticsMu sync.Mutex",
        "    diagnostics []int",
        "}",
        "func (*application) connect() (*cli, int, error) { return &cli{}, 0, nil }",
        "func (*cli) openFile() (*cmdFile, error) { return &cmdFile{}, nil }",
        "",
      ].join("\n"),
      "use.go": [
        "package p",
        'import "slices"',
        "type codeaction struct{ app *application }",
        "",
        "func (c *codeaction) run() []int {",
        "    cli, _, err := c.app.connect()",
        "    if err != nil { return nil }",
        "    file, err := cli.openFile()",
        "    if err != nil { return nil }",
        "    file.diagnosticsMu.Lock()",
        "    diagnostics := slices.Clone(file.diagnostics)",
        "    file.diagnosticsMu.Unlock()",
        "    return diagnostics",
        "}",
        "func proven(file *cmdFile) []int {",
        "    file.diagnosticsMu.Lock()",
        "    diagnostics := file.diagnostics",
        "    file.diagnosticsMu.Unlock()",
        "    return diagnostics",
        "}",
        "",
      ].join("\n"),
    };
    const indirect = [
      { file: "use.go", line: 10, token: "diagnosticsMu" },
      { file: "use.go", line: 11, token: "diagnostics", occurrence: 2 },
      { file: "use.go", line: 12, token: "diagnosticsMu" },
    ];
    await withBatch3Fixture("cg-go-field-selectors-", sources, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const { root } = fixture;
        const { gotos, references, renames } = await probeAnswers(root, await snapshotOf(root, index), {
          uses: [
            ...indirect,
            { file: "use.go", line: 13, token: "diagnostics" },
            { file: "use.go", line: 16, token: "diagnosticsMu" },
            { file: "use.go", line: 17, token: "diagnostics", occurrence: 2 },
          ],
          declarations: [
            { file: "types.go", line: 6, token: "diagnosticsMu" },
            { file: "types.go", line: 7, token: "diagnostics" },
            { file: "use.go", line: 11, token: "diagnostics" },
          ],
          rename: true,
        });
        const fieldTypes = byEngine("a Go method or field reached through a known value", false, true);
        expect(gotos).toEqual([
          ...(fieldTypes ? ["types.go:6:5", "types.go:7:5", "types.go:6:5"] : ["not_found", "not_found", "not_found"]),
          "use.go:11:5",
          "types.go:6:5",
          "types.go:7:5",
        ]);
        for (const use of indirect) {
          const request = await requestAt(root, use);
          expect(await findReferences(index, request)).toMatchObject({ status: fieldTypes ? "ok" : "not_found" });
        }
        const lockSites = [
          "types.go:6:5",
          ...(fieldTypes ? ["use.go:10:10", "use.go:12:10"] : []),
          "use.go:16:10",
          "use.go:18:10",
        ];
        const diagnosticSites = ["types.go:7:5", ...(fieldTypes ? ["use.go:11:38"] : []), "use.go:17:25"];
        const localSites = ["use.go:11:5", "use.go:13:12"];
        expect(references).toEqual([
          { coverage: fieldTypes ? "complete" : "partial", sites: lockSites },
          { coverage: fieldTypes ? "complete" : "partial", sites: diagnosticSites },
          { coverage: "complete", sites: localSites },
        ]);
        expect(renames).toEqual([
          { safe: fieldTypes, sites: lockSites },
          { safe: fieldTypes, sites: diagnosticSites },
          { safe: true, sites: localSites },
        ]);
      }),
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
  it("keeps receiver and package bindings separate without recurring through an annotation", async () => {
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
        if (answer.status !== "ok") return answer.status;
        const { file: target, range } = answer.definition;
        return `${normalizePath(path.relative(root, target))}:${range.start.line}:${range.start.column}`;
      };
      const cut = [
        site("shadow.go", 14, "Buffer"),
        site("shadow.go", 15, "String"),
        site("pkg/pkg.go", 5, "Buffer"),
        site("pkg/pkg.go", 7, "String"),
      ];
      for (const use of cut) {
        const label = `${use.file}:${use.line} ${use.token}`;
        expect(await answerAt(use.file, use.line, use.token, use.occurrence), label).toBe("not_found");
      }
      const bytesImport = byEngine("a Go package name", "not_found", "shadow.go:4:2");
      expect(await answerAt("shadow.go", 14, "bytes", 2)).toBe(bytesImport);
      expect(await answerAt("shadow.go", 14, "bytes")).toBe("shadow.go:14:6");
      expect(await answerAt("shadow.go", 15, "bytes")).toBe("shadow.go:14:6");
      // The block of the file lies inside the one of the package.
      const ownImport = byEngine("a Go package name", "not_found", "pkg/pkg.go:3:8");
      expect(await answerAt("pkg/pkg.go", 5, "bytes", 2)).toBe(ownImport);
      expect(await answerAt("pkg/pkg.go", 7, "bytes")).toBe("pkg/pkg.go:5:5");
      expect(await answerAt("shadow.go", 19, "bug", 2)).toBe("shadow.go:19:18");
      expect(await answerAt("shadow.go", 19, "Handle")).toBe("bug/bug.go:7:6");
      const bugImport = byEngine("a Go package name", "not_found", "shadow.go:6:2");
      expect(await answerAt("shadow.go", 19, "bug")).toBe(bugImport);
      expect(await answerAt("shadow.go", 19, "Bug")).toBe("bug/bug.go:3:6");
      expect(await answerAt("shadow.go", 20, "bug")).toBe("shadow.go:19:18");
      expect(await answerAt("shadow.go", 20, "Report")).toBe("bug/bug.go:5:12");

      // The parameter now proves which Report the call names, including for rename.
      const answers = await probeAnswers(root, await coldSnapshot(root), {
        uses: [],
        declarations: [site("bug/bug.go", 5, "Report")],
        rename: true,
        newName: "SurfaceArea",
      });
      const coverage = answers.references.map((answer) => (typeof answer === "string" ? answer : answer.coverage));
      expect(coverage).toEqual(["complete"]);
      const safe = answers.renames.map((answer) => (typeof answer === "string" ? answer : answer.safe));
      expect(safe).toEqual([byEngine("an exported Go method", true, false)]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});

describeTypeParameterReceiverRows("go", "Go type parameter beside a same-named type");

describe("Go package with a file over the syntax projection limit", () => {
  // A generated file deeper than the projection depth limit has no syntax tree; the node limit raises the same error.
  const nested = `${"(".repeat(700)}1${")".repeat(700)}`;
  const sources = {
    "go.mod": "module example.com/unreadable\n\ngo 1.22\n",
    "p/a.go": [
      "package p",
      "",
      "type Base struct{ Count int }",
      "",
      "func (b *Base) Inherited() int { return b.Count }",
      "",
      "type Widget struct {",
      "\tBase",
      "\tName string",
      "}",
      "",
      "func (w *Widget) Run() int { return w.Count + 1 }",
      "",
      "func Helper() int { return 1 }",
      "",
    ].join("\n"),
    "p/b.go": [
      "package p",
      "",
      "func Use(w *Widget) int {",
      "\treturn w.Run() + w.Inherited() + Generated + Helper()",
      "}",
      "",
      "func UseBase(b *Base) int { return b.Inherited() }",
      "",
    ].join("\n"),
    "p/big.go": `package p\n\nvar Generated = ${nested}\nfunc (w *Widget) Inherited() int { return 0 }\n`,
    "q/c.go": [
      "package q",
      "",
      'import "example.com/unreadable/p"',
      "",
      "func Other(w *p.Widget) int { return w.Run() + w.Inherited() + p.Helper() }",
      "",
    ].join("\n"),
    "r/d.go": [
      "package r",
      "",
      "type Other struct{}",
      "",
      "func (o *Other) Run() int { return 2 }",
      "",
      "func UseOther(o *Other) int { return o.Run() }",
      "",
    ].join("\n"),
  };
  const place = (file: string, token: string, line: number, nth?: number) => ({
    file,
    token,
    line,
    ...(nth ? { nth } : {}),
  });
  const run = place("p/a.go", "Run", 12);
  const inherited = place("p/a.go", "Inherited", 5);

  it("answers every site of the readable files, skips the unreadable file and reports it", async () => {
    await withBatch3Fixture("cg-go-unreadable-peer-", sources, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const big = fileIdentityKey(fixture.files["p/big.go"]!);
        // The receiver members come from the readable files of the package; a package qualifier reads the same package.
        await expectGoto(fixture, index, place("p/b.go", "Run", 4), run);
        // A promoted method is not proven while the unreadable file may hide it with a method of Widget.
        await expectGoto(
          fixture,
          index,
          place("p/b.go", "Inherited", 4),
          byEngine("a likely definition", "not_found", inherited),
        );
        await expectGoto(fixture, index, place("p/b.go", "Helper", 4), place("p/a.go", "Helper", 14));
        await expectGoto(fixture, index, place("q/c.go", "Helper", 5), place("p/a.go", "Helper", 14));
        await expectGoto(fixture, index, place("q/c.go", "Run", 5), run);
        await expectGoto(
          fixture,
          index,
          place("q/c.go", "Inherited", 5),
          byEngine("a likely definition", "not_found", inherited),
        );
        await expectGoto(fixture, index, place("r/d.go", "Run", 7), place("r/d.go", "Run", 5));
        // A name that only the unreadable file declares stays unresolved instead of failing the lookup.
        await expectGoto(fixture, index, place("p/b.go", "Generated", 4), "not_found");

        const at = placeOf(fixture.sources, run);
        const result = await findReferences(index, { file: fixture.files["p/a.go"]!, ...at });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.referenceCoverage.state).toBe("partial");
        expect(result.referenceCoverage.reasons).toContain("parser_degraded");
        expect((result.referenceCoverage.affectedFiles ?? []).map(fileIdentityKey)).toContain(big);
        expect(result.references.map((reference) => fileIdentityKey(reference.file))).not.toContain(big);
        const sites = result.references.map(
          (reference) => `${path.basename(reference.file)}:${reference.range.start.line}`,
        );
        expect(sites).toEqual(expect.arrayContaining(["a.go:12", "b.go:4"]));
        expect(sites).not.toContain("d.go:5");
        expect(sites).not.toContain("d.go:7");

        const snapshot = await snapshotOf(fixture.root, index);
        const { renames } = await probeAnswers(fixture.root, snapshot, {
          uses: [],
          declarations: [run, inherited],
          rename: true,
          newName: "Renamed",
        });
        // Both stay unsafe. The edits keep the proven direct uses and leave out the promoted `w.Inherited()` (4:21).
        expect(renames).toEqual([
          { safe: false, sites: ["p/a.go:12:18", "p/b.go:4:11", "q/c.go:5:40"] },
          { safe: false, sites: ["p/a.go:5:16", "p/b.go:7:38"] },
        ]);
      }),
    );
  });
});

it("renames proven Go field uses and keeps promoted fields separate from decoys", async () => {
  await withBatch3Fixture("cg-go-key-rename-", GO_LITERAL_KEY_SOURCES, (fixture) =>
    eachIndexMode(fixture, (index) => expectGoLiteralKeyRename(fixture, index)),
  );
  await withBatch3Fixture("cg-go-qualified-promotion-rename-", GO_CROSS_PACKAGE_PROMOTION_SOURCES, (fixture) =>
    eachIndexMode(fixture, (index) => expectGoCrossPackagePromotionRename(fixture, index)),
  );
  await expectGoCrossPackagePromotionBoundaries();
});

describe("Go package whose large file changes", () => {
  const nested = `${"(".repeat(700)}1${")".repeat(700)}`;
  const files = {
    "go.mod": "module example.com/lifecycle\n\ngo 1.22\n",
    "p/a.go": [
      "package p",
      "",
      "type Widget struct{}",
      "",
      "func (w *Widget) Run() int { return 1 }",
      "",
      "func Helper() int { return 1 }",
      "",
    ].join("\n"),
    "p/b.go": "package p\n\nfunc Use(w *Widget) int { return w.Run() + w.Hidden() + Helper() }\n",
  };
  const large = `package p\n\nvar Generated = ${nested}\n`;
  const small = "package p\n\nfunc (w *Widget) Hidden() int { return 2 }\n";
  const sites = {
    uses: [
      { file: "p/b.go", line: 3, token: "Run" },
      { file: "p/b.go", line: 3, token: "Hidden" },
    ],
    declarations: [
      { file: "p/a.go", line: 7, token: "Helper" },
      { file: "p/a.go", line: 5, token: "Run" },
    ],
    rename: true,
    newName: "Renamed",
    detail: true,
  };
  const steps = [
    { name: "large", change: (root: string) => writeFiles(root, { "p/big.go": large }), readable: false },
    { name: "small", change: (root: string) => writeFiles(root, { "p/big.go": small }), readable: true },
    { name: "large again", change: (root: string) => writeFiles(root, { "p/big.go": large }), readable: false },
    { name: "deleted", change: (root: string) => rm(path.join(root, "p/big.go")), readable: true },
    { name: "restored", change: (root: string) => writeFiles(root, { "p/big.go": large }), readable: false },
  ];

  it.each(WARM_BUILDS)("answers like a cold build as the large file changes ($name)", async (warm) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-go-large-lifecycle-"));
    try {
      await writeFiles(root, files);
      for (const step of steps) {
        await step.change(root);
        const { index } = await warmMatchingCold(warm, root);
        const answers = await probeAnswers(root, await snapshotOf(root, index), sites);
        expect(answers, step.name).toEqual(await probeAnswers(root, await coldSnapshot(root), sites));
        const helper = await findReferences(index, await requestAt(root, sites.declarations[0]!));
        expect(helper.status, step.name).toBe("ok");
        if (helper.status !== "ok") continue;
        const reasons = helper.referenceCoverage.reasons ?? [];
        expect(reasons.includes("parser_degraded"), step.name).toBe(!step.readable);
        expect(answers.gotos[0], step.name).toBe("p/a.go:5:18");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Go promoted method beside a file over the syntax projection limit", () => {
  const nested = `${"(".repeat(700)}1${")".repeat(700)}`;
  const common = {
    "go.mod": "module example.com/promoted\n\ngo 1.22\n",
    "p/a.go": [
      "package p",
      "",
      "type Base struct{}",
      "",
      "func (b *Base) Run() int { return 1 }",
      "",
      "type W struct{ Base }",
      "",
      "func (w *W) Direct() int { return 2 }",
      "",
    ].join("\n"),
    "p/b.go": "package p\n\nfunc Use(w *W) int { return w.Run() + w.Direct() }\n",
  };
  // The unreadable file may declare W.Run, which hides the Base.Run that W promotes.
  const hiding = { ...common, "p/big.go": `package p\n\nfunc (w *W) Run() int { return ${nested} }\n` };
  const baseRun = { file: "p/a.go", token: "Run", line: 5 };
  const direct = { file: "p/a.go", token: "Direct", line: 9 };

  it("does not return the promoted method while an unreadable file may hide it", async () => {
    await withBatch3Fixture("cg-go-promoted-unreadable-", hiding, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        await expectGoto(
          fixture,
          index,
          { file: "p/b.go", token: "Run", line: 3 },
          byEngine("a likely definition", "not_found", baseRun),
        );
        // A method declared on the type itself in a readable file has no same-named rival.
        await expectGoto(fixture, index, { file: "p/b.go", token: "Direct", line: 3 }, direct);
        const at = placeOf(fixture.sources, baseRun);
        const result = await findReferences(index, { file: fixture.files["p/a.go"]!, ...at });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.referenceCoverage.state).toBe("partial");
        expect(result.referenceCoverage.reasons).toContain("parser_degraded");
        expect(
          result.references.map((reference) => `${path.basename(reference.file)}:${reference.range.start.line}`),
        ).not.toContain("b.go:3");
        const graph = await buildSymbolGraphDetailed(index);
        expect(detailedEdges(fixture.root, graph, "calls")).toEqual(["p/b.go:Use -> p/a.go:Direct @p/b.go:3:41"]);
      }),
    );
  });

  it("returns the promoted method when every file of the package is readable", async () => {
    await withBatch3Fixture("cg-go-promoted-readable-", common, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        await expectGoto(fixture, index, { file: "p/b.go", token: "Run", line: 3 }, baseRun);
        await expectGoto(fixture, index, { file: "p/b.go", token: "Direct", line: 3 }, direct);
        const graph = await buildSymbolGraphDetailed(index);
        expect(detailedEdges(fixture.root, graph, "calls")).toEqual([
          "p/b.go:Use -> p/a.go:Direct @p/b.go:3:41",
          "p/b.go:Use -> p/a.go:Run @p/b.go:3:31",
        ]);
      }),
    );
  });
});

it.each(WARM_BUILDS)("answers like a cold build as a name enters and leaves a var block ($name)", async (warm) => {
  const block = 'package m\n\nvar (\n\tmode = "a"\n)\n';
  const single = 'package m\n\nvar mode = "a"\n';
  const root = await mkTmpDir("cg-go-var-block-");
  await writeFiles(root, {
    "go.mod": "module m\n\ngo 1.22\n",
    "use.go": "package m\n\nfunc Use() string { return mode }\n",
  });
  const use = { file: "use.go", line: 3, token: "mode" };
  for (const [source, line, column] of [
    [block, 4, 2],
    [single, 3, 5],
    [block, 4, 2],
  ] as const) {
    await writeFiles(root, { "state.go": source });
    const { index } = await warmMatchingCold(warm, root);
    const sites = {
      uses: [use],
      declarations: [{ file: "state.go", line, token: "mode" }],
      rename: true,
      newName: "renamed",
      detail: true,
    };
    const answers = await probeAnswers(root, await snapshotOf(root, index), sites);
    expect(answers).toEqual(await probeAnswers(root, await coldSnapshot(root), sites));
    expect(answers.gotos[0]).toBe(`state.go:${line}:${column}`);
  }
});
