/**
 * Where a local name starts, across go-to-definition, references, rename preview, and the detailed graph.
 *
 * Go `value, err := read()` declares only the names that are new in its block and assigns the others; parameters and
 * named results belong to the function body's block. A Go or Kotlin local starts after its declaration, so its
 * initializer reads the outer name. A Go import path names a package directory, never a file.
 */
import path from "node:path";
import { describe, expect, it } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import {
  buildProjectIndex,
  findReferences,
  goToDefinition,
  symbolId,
  type BuildReport,
  type ProjectIndex,
  type SymbolDef,
} from "../src/index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { workspaceSymbols } from "../src/indexer/workspace-symbols.js";
import { resolveImportSpecifier } from "../src/util.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import {
  assertConsumerAgreementSites,
  buildConsumerAgreementFixture,
  type ConsumerAgreementFixture,
} from "./helpers/consumer-agreement.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { byEngine } from "./helpers/engine.js";
import {
  coldSnapshot,
  probeAnswers,
  snapshotOf,
  warmBuildsWith,
  writeFiles,
  type ProbeSites,
} from "./helpers/warm-builds.js";

const SHORT = [
  "package short",
  "",
  "func read() (int, error) { return 1, nil }",
  "",
  "func load() (total int, err error) {",
  "\tvalue, err := read()",
  "\ttotal += value",
  "\treturn total, err",
  "}",
  "",
  "func twice() error {",
  "\ta, err := read()",
  "\tb, err := read()",
  "\t_ = a + b",
  "\treturn err",
  "}",
  "",
  "func compute(x int) int { return x }",
  "",
  "func apply(f func(int) int) int { return f(1) }",
  "",
  "func selfCall(x int) int {",
  "\tcompute := apply(compute) + compute(x)",
  "\treturn compute",
  "}",
  "",
  "type server struct{}",
  "",
  "func (s *server) clone() *server { return s }",
  "",
  "func (s *server) run() {}",
  "",
  "func reuse(s *server) {",
  "\ts, ok := s.clone(), true",
  "\t_ = ok",
  "\ts.run()",
  "}",
  "",
  "func peerCall(x int) int {",
  "\thelper := helper(x)",
  "\treturn helper",
  "}",
  "",
  "func afterNested() error {",
  "\ta, err := read()",
  "\tif a > 0 {",
  "\t\tb, err := read()",
  "\t\t_, _ = b, err",
  "\t}",
  "\tc, err := read()",
  "\t_ = c",
  "\treturn err",
  "}",
  "",
  "func closureResult() {",
  "\tn, err := read()",
  "\t_ = func() (n int, err error) {",
  "\t\tn, err := read()",
  "\t\treturn n, err",
  "\t}",
  "\t_, _ = n, err",
  "}",
  "",
  "func labeled() error {",
  "\t_, err := read()",
  "outer:",
  "\tfor {",
  "\t\ta, err := read()",
  "\t\tb, err := read()",
  "\t\t_, _ = a, b",
  "\t\tif err != nil {",
  "\t\t\tbreak outer",
  "\t\t}",
  "\t}",
  "\treturn err",
  "}",
  "",
  "func conv(x int) (int, int) { return x, x }",
  "",
  "func received(ch chan int, jobs chan func()) int {",
  "\tv := 0",
  "\tselect {",
  "\tcase v, ok := <-ch:",
  "\t\tn, v := conv(v)",
  "\t\t_, _ = n, ok",
  "\t\t_ = v",
  "\tcase run, _ := <-jobs:",
  "\t\trun()",
  "\tcase v = <-ch:",
  "\t}",
  "\treturn v",
  "}",
  "",
].join("\n");

const FILES = {
  "go.mod": "module example.com/short\n\ngo 1.22\n",
  "short.go": SHORT,
  "peer.go": "package short\n\nfunc helper(x int) int { return x }\n",
  "path.go": 'package short\n\nconst separator = "/"\n',
  "fs.go": "package short\n\nfunc Dir(name string) string { return name }\n",
  "use.go":
    'package short\n\nimport "path/filepath"\n\nfunc parent(name string) string {\n\treturn filepath.Dir(name)\n}\n',
  "A.kt":
    "fun compute(x: Int): Int = x\n\nfun selfCall(x: Int): Int {\n    val compute = compute(x)\n    return compute\n}\n",
  // Each property's initializer lambda reads the property itself; `Other` declares the same names.
  "Props.kt": [
    "package props",
    "",
    'class Other { val title = "other"; val render = "other"; val next = 0 }',
    "",
    "class Holder {",
    "    val title: String by lazy { title.trim() }",
    "}",
    "",
    "val render: () -> String = { render() }",
    "",
    "fun make(): Any = object {",
    "    val next: () -> Int = { next() + 1 }",
    "}",
    "",
  ].join("\n"),
};

/** Fixture root relative `file:line:column` of each edit a rename of the symbol plans, or null when it is unsafe. */
async function safeRenameSites(fixture: ConsumerAgreementFixture, definition: SymbolDef): Promise<string[] | null> {
  const preview = await previewRenameInSnapshot(await snapshotOf(fixture.root, fixture.index), {
    root: fixture.root,
    handle: symbolId(definition),
    newName: "renamed",
  });
  if (!preview.safe) return null;
  return preview.edits.map((edit) => `${edit.file}:${edit.range.start.line}:${edit.range.start.column}`).sort();
}

async function definitionAt(index: ProjectIndex, file: string, line: number, column: number): Promise<SymbolDef> {
  const result = await goToDefinition(index, { file, line, column });
  if (result.status !== "ok") throw new Error(`${file}:${line}:${column}: ${result.reason}`);
  return result.definition;
}

describe("local declaration scope", () => {
  it("assigns reused variables and starts locals after their declaration in every consumer", async () => {
    const fixture = await buildConsumerAgreementFixture("cg-local-scope-", FILES);
    const selfCall = { file: "short.go", name: "selfCall" };
    await assertConsumerAgreementSites(fixture, [
      {
        file: "short.go",
        line: 6,
        token: "err",
        expected: { file: "short.go", line: 5 },
        requireCompleteCoverage: true,
      },
      { file: "short.go", line: 8, token: "err", expected: { file: "short.go", line: 5 } },
      {
        file: "short.go",
        line: 13,
        token: "err",
        expected: { file: "short.go", line: 12 },
        requireCompleteCoverage: true,
      },
      { file: "short.go", line: 15, token: "err", expected: { file: "short.go", line: 12 } },
      {
        file: "short.go",
        line: 23,
        token: "compute",
        occurrence: 2,
        expected: { file: "short.go", line: 18 },
      },
      {
        file: "short.go",
        line: 23,
        token: "compute",
        occurrence: 3,
        expected: { file: "short.go", line: 18 },
        requireCompleteCoverage: true,
        edges: [
          { label: "calls", from: selfCall },
          { label: "calls", from: selfCall, to: { file: "short.go", name: "compute", kind: "variable" }, absent: true },
        ],
      },
      { file: "short.go", line: 24, token: "compute", expected: { file: "short.go", line: 23 } },
      {
        file: "short.go",
        line: 36,
        token: "run",
        expected: { file: "short.go", line: 31 },
        edges: [{ label: "calls", from: { file: "short.go", name: "reuse" } }],
      },
      {
        file: "short.go",
        line: 40,
        token: "helper",
        occurrence: 2,
        expected: { file: "peer.go", line: 3 },
        edges: [{ label: "calls", from: { file: "short.go", name: "peerCall" } }],
      },
      {
        file: "use.go",
        line: 6,
        token: "Dir",
        expected: "not_found",
        sameNameDeclaration: { file: "fs.go", line: 3, token: "Dir" },
        provablyNotAReference: byEngine("a Go selector through an external package", false, true),
        edges: [{ label: "calls", from: { file: "use.go", name: "parent" }, absent: true }],
      },
      {
        file: "A.kt",
        line: 4,
        token: "compute",
        occurrence: 2,
        expected: { file: "A.kt", line: 1 },
        edges: [{ label: "calls", from: { file: "A.kt", name: "selfCall" } }],
      },
      // A property's initializer lambda reads the property: only a local starts after its declaration.
      {
        file: "Props.kt",
        line: 6,
        token: "title",
        occurrence: 2,
        expected: { file: "Props.kt", line: 6 },
        requireCompleteCoverage: true,
      },
      {
        file: "Props.kt",
        line: 9,
        token: "render",
        occurrence: 2,
        expected: { file: "Props.kt", line: 9 },
        requireCompleteCoverage: true,
      },
      {
        file: "Props.kt",
        line: 12,
        token: "next",
        occurrence: 2,
        expected: { file: "Props.kt", line: 12 },
        requireCompleteCoverage: true,
      },
      // A nested block's own `err` does not change which `err` a later `:=` in the outer block assigns.
      { file: "short.go", line: 48, token: "err", expected: { file: "short.go", line: 47 } },
      {
        file: "short.go",
        line: 52,
        token: "err",
        expected: { file: "short.go", line: 45 },
        requireCompleteCoverage: true,
      },
      // A closure's named results belong to its own body; the enclosing function's `err` is another variable.
      { file: "short.go", line: 58, token: "err", expected: { file: "short.go", line: 57 } },
      { file: "short.go", line: 59, token: "err", expected: { file: "short.go", line: 57 } },
      {
        file: "short.go",
        line: 61,
        token: "err",
        expected: { file: "short.go", line: 56 },
        requireCompleteCoverage: true,
      },
      // A labeled loop body is its own block.
      { file: "short.go", line: 71, token: "err", expected: { file: "short.go", line: 68 } },
      {
        file: "short.go",
        line: 75,
        token: "err",
        expected: { file: "short.go", line: 65 },
        requireCompleteCoverage: true,
      },
      // A name received by a `select` clause is that clause's local; `=` there assigns the function's `v`.
      { file: "short.go", line: 84, token: "v", expected: { file: "short.go", line: 83 } },
      { file: "short.go", line: 84, token: "v", occurrence: 3, expected: { file: "short.go", line: 83 } },
      {
        file: "short.go",
        line: 89,
        token: "v",
        expected: { file: "short.go", line: 81 },
        requireCompleteCoverage: true,
      },
      {
        file: "short.go",
        line: 88,
        token: "run",
        expected: { file: "short.go", line: 87 },
        edges: [{ label: "calls", from: { file: "short.go", name: "received" } }],
      },
    ]);

    // The reassigned `err` of `value, err := read()` is the named result, whichever of its sites is asked about.
    const short = fixture.paths["short.go"]!;
    const reassigned = await findReferences(fixture.index, { file: short, line: 6, column: 9 });
    expect(reassigned).toMatchObject({ status: "ok", definition: { range: { start: { line: 5, column: 25 } } } });
    if (reassigned.status !== "ok") throw new Error(reassigned.reason);
    const resultSites = ["short.go:5:25", "short.go:6:9", "short.go:8:16"];
    expect(await safeRenameSites(fixture, reassigned.definition)).toEqual(resultSites);
    expect(await safeRenameSites(fixture, await definitionAt(fixture.index, short, 8, 16))).toEqual(resultSites);
    expect(await safeRenameSites(fixture, await definitionAt(fixture.index, short, 13, 5))).toEqual([
      "short.go:12:5",
      "short.go:13:5",
      "short.go:15:9",
    ]);
    expect(await safeRenameSites(fixture, await definitionAt(fixture.index, short, 18, 6))).toEqual([
      "short.go:18:6",
      "short.go:23:19",
      "short.go:23:30",
    ]);
    const renameAt = async (line: number, column: number): Promise<string[] | null> =>
      await safeRenameSites(fixture, await definitionAt(fixture.index, short, line, column));
    expect(await renameAt(52, 9)).toEqual(["short.go:45:5", "short.go:50:5", "short.go:52:9"]);
    expect(await renameAt(58, 6)).toEqual(["short.go:57:21", "short.go:58:6", "short.go:59:13"]);
    expect(await renameAt(56, 5)).toEqual(["short.go:56:5", "short.go:61:12"]);
    expect(await renameAt(71, 6)).toEqual(["short.go:68:6", "short.go:69:6", "short.go:71:6"]);
    // Asked from the reuse, the clause's `v` is renamed with every use.
    expect(await renameAt(84, 6)).toEqual(["short.go:83:7", "short.go:84:16", "short.go:84:6", "short.go:86:7"]);

    const symbols = await workspaceSymbols(fixture.index, { query: "v", fileGlob: "short.go" });
    expect(symbols.symbols.filter((found) => found.localName === "v").map((found) => found.range.start.line)).toContain(
      83,
    );
  });

  it("answers warm builds as a cold build as `:=` statements change", async () => {
    const source = (body: string): string =>
      `package short\n\nfunc read() (int, error) { return 1, nil }\n\nfunc twice() error {\n\ta, err := read()\n${body}\treturn err\n}\n`;
    const probeFor = (lines: readonly number[]): ProbeSites => ({
      uses: lines.map((line) => ({ file: "short.go", line, token: "err" })),
      declarations: [{ file: "short.go", line: 6, token: "err" }],
      rename: true,
      detail: true,
    });
    const one = source("\t_ = a\n");
    const added = {
      text: source("\tb, err := read()\n\t_, _ = a, b\n"),
      probe: probeFor([7, 9]),
      gotos: ["short.go:6:5", "short.go:6:5"],
      sites: ["short.go:6:5", "short.go:7:5", "short.go:9:9"],
    };
    const removed = {
      text: one,
      probe: probeFor([8]),
      gotos: ["short.go:6:5"],
      sites: ["short.go:6:5", "short.go:8:9"],
    };
    // Moved into a nested block, the second `:=` declares a new `err` there.
    const nested = {
      text: source("\tif a > 0 {\n\t\tb, err := read()\n\t\t_, _ = b, err\n\t}\n"),
      probe: probeFor([9, 11]),
      gotos: ["short.go:8:6", "short.go:6:5"],
      sites: ["short.go:11:9", "short.go:6:5"],
    };
    const options = { threads: 1, logLevel: "silent" } as const;
    for (const warm of warmBuildsWith()) {
      const root = await mkTmpDir("cg-local-scope-warm-");
      await writeFiles(root, { "go.mod": "module example.com/short\n\ngo 1.22\n", "short.go": one });
      const check = async (state: typeof added, phase: string): Promise<void> => {
        await writeFiles(root, { "short.go": state.text });
        const rebuilt = await snapshotOf(root, await warm.build(root, { timings: {} } satisfies BuildReport));
        const answers = await probeAnswers(root, rebuilt, state.probe);
        const cold = await probeAnswers(root, await coldSnapshot(root, options), state.probe);
        expect(answers, `${warm.name}: ${phase}`).toEqual(cold);
        expect(answers.gotos, `${warm.name}: ${phase}`).toEqual(state.gotos);
        expect(answers.references, `${warm.name}: ${phase}`).toEqual([{ coverage: "complete", sites: state.sites }]);
        expect(answers.renames, `${warm.name}: ${phase}`).toEqual([{ safe: true, sites: state.sites, warnings: [] }]);
      };
      try {
        await warm.build(root, { timings: {} });
        await check(added, "added");
        await check(removed, "removed");
        await check(nested, "moved into a block");
        await check(added, "added again");
        clearMemoryCache();
        closeDiskCacheDatabase(root);
        await check(added, "reopened");
        await check(removed, "removed after reopening");
      } finally {
        clearMemoryCache();
        closeDiskCacheDatabase(root);
      }
    }
  });

  it("resolves a Go import path to a package directory, never to a file", async () => {
    const root = await mkTmpDir("cg-go-import-path-");
    const main = 'package main\n\nimport (\n\t"helpers"\n\t"path/filepath"\n\t"utils"\n)\n';
    await writeFiles(root, {
      // Without a go.mod (GOPATH layout) a path names a directory below the root.
      "gopath/main.go": main,
      "gopath/utils/strings.go": "package utils\n",
      "gopath/helpers.go": "package main\n",
      "gopath/path.go": "package main\n",
      // With one, only module, replace, and vendor paths are first-party.
      "module/go.mod": "module example.com/app\n\ngo 1.22\n",
      "module/main.go": 'package main\n\nimport "errors"\n',
      "module/errors/errors.go": "package errors\n",
    });
    const resolve = async (project: string, spec: string): Promise<string> => {
      const projectRoot = path.join(root, project);
      const target = await resolveImportSpecifier(projectRoot, path.join(projectRoot, "main.go"), spec, "go");
      return typeof target === "string" ? normalizePath(path.relative(projectRoot, target)) : "external";
    };
    expect(await resolve("gopath", "utils")).toBe("utils/strings.go");
    expect(await resolve("gopath", "helpers")).toBe("external");
    expect(await resolve("gopath", "path/filepath")).toBe("external");
    expect(await resolve("module", "errors")).toBe("external");
    expect(await resolve("module", "example.com/app/errors")).toBe("errors/errors.go");

    const index = await buildProjectIndex(path.join(root, "gopath"), { cache: "off" });
    const gopathMain = index.byFile.get(fileIdentityKey(path.join(root, "gopath", "main.go")))!;
    expect(
      gopathMain.imports.map((binding) => (typeof binding.resolved === "string" ? "file" : binding.resolved?.external)),
    ).toEqual(["helpers", "path/filepath", "file"]);
  });

  it("resolves vendor, replace, workspace, and relative Go imports to the directory, never to a same-named file", async () => {
    const caller = (spec: string): string => `package main\n\nimport "${spec}"\n\nfunc run() { pkg.F() }\n`;
    const directory = "package pkg\n\nfunc F() {}\n";
    const decoy = "package lib\n\nfunc F() {}\n";
    const appModule = "module example.com/app\n\ngo 1.22\n";
    const fixture = await buildConsumerAgreementFixture("cg-go-import-layout-", {
      "vendored/go.mod": appModule,
      "vendored/main.go": caller("example.com/lib/pkg"),
      "vendored/vendor/example.com/lib/pkg/p.go": directory,
      "vendored/vendor/example.com/lib/pkg.go": decoy,
      "replaced/go.mod": `${appModule}\nreplace example.com/lib => ./lib\n`,
      "replaced/main.go": caller("example.com/lib/pkg"),
      "replaced/lib/pkg/p.go": directory,
      "replaced/lib/pkg.go": decoy,
      "workspace/go.work": "go 1.22\n\nuse (\n\t./app\n\t./lib\n)\n",
      "workspace/app/go.mod": appModule,
      "workspace/app/main.go": caller("example.com/lib/pkg"),
      "workspace/lib/go.mod": "module example.com/lib\n\ngo 1.22\n",
      "workspace/lib/pkg/p.go": directory,
      "workspace/lib/pkg.go": decoy,
      "relative/main.go": caller("./pkg"),
      "relative/pkg/p.go": directory,
      "relative/pkg.go": decoy,
      // A relative import never reaches the module's vendor tree.
      "trap/go.mod": appModule,
      "trap/main.go": caller("./pkg"),
      "trap/vendor/pkg/p.go": directory,
    });
    const layouts = [
      { main: "vendored/main.go", target: "vendored/vendor/example.com/lib/pkg/p.go" },
      { main: "replaced/main.go", target: "replaced/lib/pkg/p.go" },
      { main: "workspace/app/main.go", target: "workspace/lib/pkg/p.go" },
      { main: "relative/main.go", target: "relative/pkg/p.go" },
    ];
    await assertConsumerAgreementSites(fixture, [
      ...layouts.map(({ main, target }) => ({
        file: main,
        line: 5,
        token: "F",
        expected: { file: target, line: 3 },
        edges: [{ label: "calls", from: { file: main, name: "run" } }],
      })),
      {
        file: "trap/main.go",
        line: 5,
        token: "F",
        expected: "not_found" as const,
        sameNameDeclaration: { file: "trap/vendor/pkg/p.go", line: 3, token: "F" },
        edges: [{ label: "calls", from: { file: "trap/main.go", name: "run" }, absent: true }],
      },
    ]);
  });
});
