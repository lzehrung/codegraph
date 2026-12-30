import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import { createAgentSession } from "../src/agent/session.js";
import { buildProjectIndex, findReferences, goToDefinition, symbolId, type ProjectIndex } from "../src/index.js";
import type { FindReferencesResult } from "../src/indexer/types.js";
import * as referenceCollector from "../src/indexer/navigation-references.js";
import * as parsedCache from "../src/indexer/parsed-cache.js";
import * as scss from "../src/languages/scss/navigation.js";
import * as sql from "../src/languages/sql/navigation.js";
import * as terraform from "../src/languages/terraform/navigation.js";
import { createCodegraphMcpHandlers } from "../src/mcp/handlers.js";
import { captureCli } from "./helpers/cli.js";
import { byEngine, useTypeScriptEngine } from "./helpers/engine.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";
import { requestAt, snapshotOf, warmBuildsWith, writeFiles, type Site } from "./helpers/warm-builds.js";

const roots = createTempRootRegistry();
const options = { cache: "off", threads: 1, useNativeWorkers: false, logLevel: "silent" } as const;
afterEach(async () => {
  vi.restoreAllMocks();
  await roots.cleanup();
});

type Fixture = {
  name: string;
  files: Record<string, string>;
  target: Site;
  omitted: Site;
  omitWithCollector?: true | "scss" | "sql" | "terraform";
  /** The engine finds the use that the other one cannot place. */
  isListed?: boolean;
  alreadyUnsafeRename?: true;
  decoy: Site;
};
const kotlin: Fixture = {
  name: "Kotlin external overload",
  files: {
    "Money.kt":
      "package app\nclass Money(val cents: Int)\nfun max(a: Money, b: Money): Money = if (a.cents > b.cents) a else b\n",
    "Decoy.kt": "package other\nfun max(a: String, b: String): String = if (a.length > b.length) a else b\n",
    "Use.kt": "package app\nimport kotlin.math.`max`\nfun greatest(a: Money, b: Money): Money = max(a, b)\n",
  },
  target: { file: "Money.kt", line: 3, token: "max" },
  decoy: { file: "Decoy.kt", line: 2, token: "max" },
  omitted: { file: "Use.kt", line: 2, token: "`max`" },
};
const fixtures: readonly Fixture[] = [
  kotlin,
  {
    name: "ECMAScript globals across TypeScript and JavaScript",
    files: {
      "Definition.ts": "function entryPoint() { return 1; }\n",
      "Decoy.js": "export function entryPoint() { return 2; }\nentryPoint();\n",
      "Use.js": "// entryPoint is a name, not a use.\nconst description = 'entryPoint';\nentryPoint();\n",
    },
    target: { file: "Definition.ts", line: 1, token: "entryPoint" },
    decoy: { file: "Decoy.js", line: 2, token: "entryPoint" },
    omitted: { file: "Use.js", line: 3, token: "entryPoint" },
    isListed: byEngine("a script beside a script", false, true),
  },
  {
    name: "Python member call",
    files: {
      "Target.py": "class Target:\n    def calculate(self):\n        return 1\n",
      "Decoy.py":
        "class Decoy:\n    def calculate(self):\n        return 2\n\ndef run(receiver: Decoy):\n    return receiver.calculate()\n",
      "Use.py": "from Target import Target\ndef run(receiver: Target):\n    return receiver.calculate()\n",
    },
    target: { file: "Target.py", line: 2, token: "calculate" },
    decoy: { file: "Decoy.py", line: 6, token: "calculate" },
    omitted: { file: "Use.py", line: 3, token: "calculate" },
    omitWithCollector: true,
  },
  {
    name: "Java member call",
    files: {
      "a/Target.java": "package a;\npublic class Target { public int calculate() { return 1; } }\n",
      "b/Decoy.java":
        "package b;\npublic class Decoy { int calculate() { return 2; } int run() { return calculate(); } }\n",
      "app/Use.java":
        "package app;\nimport a.Target;\nclass Use { int run(Target receiver) { return receiver.calculate(); } }\n",
    },
    target: { file: "a/Target.java", line: 2, token: "calculate" },
    decoy: { file: "b/Decoy.java", line: 2, token: "calculate", occurrence: 2 },
    omitted: { file: "app/Use.java", line: 3, token: "calculate" },
    omitWithCollector: true,
  },
  {
    name: "C# member call",
    files: {
      "Target.cs": "class Target { public int Calculate() => 1; }\n",
      "Decoy.cs": "class Decoy { public int Calculate() => 2; int Run() => this.Calculate(); }\n",
      "Use.cs": "class Use { int Run(Target receiver) => receiver.Calculate(); }\n",
    },
    target: { file: "Target.cs", line: 1, token: "Calculate" },
    decoy: { file: "Decoy.cs", line: 1, token: "Calculate", occurrence: 2 },
    omitted: { file: "Use.cs", line: 1, token: "Calculate" },
    omitWithCollector: true,
  },
  {
    name: "Swift member call",
    files: {
      "Target.swift": "struct Target { func calculate() -> Int { 1 } }\n",
      "Decoy.swift":
        "struct Decoy { func calculate() -> Int { 2 } }\nfunc decoy(_ receiver: Decoy) -> Int { receiver.calculate() }\n",
      "Use.swift": "func run(_ receiver: Target) -> Int { receiver.calculate() }\n",
    },
    target: { file: "Target.swift", line: 1, token: "calculate" },
    decoy: { file: "Decoy.swift", line: 2, token: "calculate" },
    omitted: { file: "Use.swift", line: 1, token: "calculate" },
    omitWithCollector: true,
  },
  {
    name: "Go member call",
    files: {
      "target.go": "package proof\ntype Target struct{}\nfunc (Target) Calculate() int { return 1 }\n",
      "decoy.go":
        "package proof\ntype Decoy struct{}\nfunc (Decoy) Calculate() int { return 2 }\nfunc decoy(receiver Decoy) int { return receiver.Calculate() }\n",
      "use.go": "package proof\nfunc run(receiver Target) int { return receiver.Calculate() }\n",
    },
    target: { file: "target.go", line: 3, token: "Calculate" },
    decoy: { file: "decoy.go", line: 4, token: "Calculate" },
    omitted: { file: "use.go", line: 2, token: "Calculate" },
    omitWithCollector: true,
  },
  {
    name: "C included function",
    files: {
      "target.h": "int calculate(int n);\n",
      "decoy.c": "static int calculate(int n) { return n; }\nint another(void) { return calculate(1); }\n",
      "use.c": '#include "target.h"\nint use(void) { return calculate(2); }\n',
    },
    target: { file: "target.h", line: 1, token: "calculate" },
    decoy: { file: "decoy.c", line: 2, token: "calculate" },
    omitted: { file: "use.c", line: 2, token: "calculate" },
    omitWithCollector: true,
  },
  {
    name: "Ruby member call",
    files: {
      "target.rb": "class Target\n  def calculate\n    1\n  end\nend\n",
      "decoy.rb": "class Decoy\n  def calculate\n    2\n  end\n  def another\n    calculate\n  end\nend\n",
      "use.rb": "require_relative 'target'\nreceiver = Target.new\nreceiver.calculate\n",
    },
    target: { file: "target.rb", line: 2, token: "calculate" },
    decoy: { file: "decoy.rb", line: 6, token: "calculate" },
    omitted: { file: "use.rb", line: 3, token: "calculate" },
    omitWithCollector: true,
  },
  {
    name: "PHP member call",
    files: {
      "Target.php": "<?php\nclass Target { public static function calculate(): int { return 1; } }\n",
      "Decoy.php":
        "<?php\nclass Decoy { public static function calculate(): int { return 2; } }\nDecoy::calculate();\n",
      "Use.php": "<?php\nTarget::calculate();\n",
    },
    target: { file: "Target.php", line: 2, token: "calculate" },
    decoy: { file: "Decoy.php", line: 3, token: "calculate" },
    omitted: { file: "Use.php", line: 2, token: "calculate" },
    omitWithCollector: true,
  },
  {
    name: "Rust crate-qualified function",
    files: {
      "src/lib.rs": "pub mod target;\nmod decoy;\nmod use_site;\n",
      "src/target.rs": "pub fn calculate() -> u32 { 1 }\n",
      "src/decoy.rs": "fn calculate() -> u32 { 2 }\nfn local() -> u32 { calculate() }\n",
      "src/use_site.rs": "pub fn invoke() -> u32 { crate::target::calculate() }\n",
    },
    target: { file: "src/target.rs", line: 1, token: "calculate" },
    decoy: { file: "src/decoy.rs", line: 2, token: "calculate" },
    omitted: { file: "src/use_site.rs", line: 1, token: "calculate" },
  },
  {
    name: "Zig struct method",
    files: {
      "target.zig": "pub const Target = struct { pub fn calculate(self: Target) u32 { _ = self; return 1; } };\n",
      "decoy.zig": "fn calculate() u32 { return 2; }\npub fn decoy() u32 { return calculate(); }\n",
      "use.zig":
        'const Target = @import("target.zig").Target;\npub fn use(receiver: Target) u32 { return receiver.calculate(); }\n',
    },
    target: { file: "target.zig", line: 1, token: "calculate" },
    decoy: { file: "decoy.zig", line: 2, token: "calculate" },
    omitted: { file: "use.zig", line: 2, token: "calculate" },
    omitWithCollector: true,
  },
  {
    name: "SCSS imported mixin",
    files: {
      "_target.scss": "@mixin calculate { color: red; }\n",
      "_decoy.scss": "@mixin calculate { color: blue; }\n.decoy { @include calculate; }\n",
      "use.scss": "@use 'target' as *;\n.use { @include calculate; }\n",
    },
    target: { file: "_target.scss", line: 1, token: "calculate" },
    decoy: { file: "_decoy.scss", line: 2, token: "calculate" },
    omitted: { file: "use.scss", line: 2, token: "calculate" },
    omitWithCollector: "scss",
  },
  {
    name: "SQL routine call",
    files: {
      "Target.sql": "CREATE FUNCTION calculate() RETURNS integer AS $$ SELECT 1 $$ LANGUAGE sql;\n",
      "Decoy.sql":
        "CREATE FUNCTION extra.calculate() RETURNS integer AS $$ SELECT 2 $$ LANGUAGE sql;\nSELECT extra.calculate();\n",
      "Use.sql": "SELECT calculate();\n",
    },
    target: { file: "Target.sql", line: 1, token: "calculate" },
    decoy: { file: "Decoy.sql", line: 2, token: "calculate" },
    omitted: { file: "Use.sql", line: 1, token: "calculate" },
    omitWithCollector: "sql",
    alreadyUnsafeRename: true,
  },
  {
    name: "Terraform module input",
    files: {
      "variable.tf": 'variable "calculate" { default = 1 }\n',
      "decoy.tf": 'locals { calculate = 2 }\noutput "decoy" { value = local.calculate }\n',
      "use.tf": 'output "answer" { value = var.calculate }\n',
    },
    target: { file: "variable.tf", line: 1, token: "calculate" },
    decoy: { file: "decoy.tf", line: 2, token: "calculate" },
    omitted: { file: "use.tf", line: 1, token: "calculate" },
    omitWithCollector: "terraform",
  },
];

async function query(index: ProjectIndex, root: string, fixture: Fixture) {
  const request = await requestAt(root, fixture.target);
  const result = await findReferences(index, request);
  if (result.status !== "ok") throw new Error(result.reason);
  const snapshot = await snapshotOf(root, index);
  const preview = await previewRenameInSnapshot(snapshot, {
    root,
    handle: symbolId(result.definition),
    newName: "Replacement",
  });
  return { result, preview };
}

function omitVerifiedReferenceAt(
  mode: NonNullable<Fixture["omitWithCollector"]>,
  file: string,
  line: number,
  column: number,
): void {
  const keep = (reference: { file: string; range: { start: { line: number; column: number } } }) =>
    path.resolve(reference.file) !== path.resolve(file) ||
    reference.range.start.line !== line ||
    reference.range.start.column !== column;
  const filterSpecialized = async (answer: Promise<FindReferencesResult | null>) => {
    const result = await answer;
    return result?.status === "ok" ? { ...result, references: result.references.filter(keep) } : result;
  };
  if (mode === "scss") {
    const collect = scss.findScssReferences;
    vi.spyOn(scss, "findScssReferences").mockImplementation((...args) => filterSpecialized(collect(...args)));
    return;
  }
  if (mode === "sql") {
    const collect = sql.findSqlReferences;
    vi.spyOn(sql, "findSqlReferences").mockImplementation((...args) => filterSpecialized(collect(...args)));
    return;
  }
  if (mode === "terraform") {
    const collect = terraform.findTerraformReferences;
    vi.spyOn(terraform, "findTerraformReferences").mockImplementation((...args) => filterSpecialized(collect(...args)));
    return;
  }
  const collect = referenceCollector.collectVerifiedNamedNodeReferences;
  vi.spyOn(referenceCollector, "collectVerifiedNamedNodeReferences").mockImplementation(async (...args) => {
    const references = await collect(...args);
    if (path.resolve(args[1]) !== path.resolve(file)) return references;
    return references.filter(({ range: { start } }) => start.line !== line || start.column !== column);
  });
}

describe("reference coverage accounts for same-name tokens", () => {
  it.each(fixtures)("preserves listed sites and reports the appropriate coverage for $name", async (fixture) => {
    useTypeScriptEngine("a Python member of a known value", /\bPython\b/);
    if (fixture.omitWithCollector) useTypeScriptEngine("reference collector", /\b(?:Go|Java)\b/);
    const root = await roots.create("cg-proof-");
    const { [fixture.omitted.file]: use, ...available } = fixture.files;
    await writeFiles(root, available);
    const baseline = await query(await buildProjectIndex(root, options), root, fixture);
    expect(baseline.result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
    expect(baseline.preview.safe).toBe(!fixture.alreadyUnsafeRename);

    await writeFiles(root, { [fixture.omitted.file]: use! });
    const site =
      fixture === kotlin
        ? byEngine("the place of a doubt", fixture.omitted, { file: "Use.kt", line: 3, token: "max" })
        : fixture.omitted;
    const at = await requestAt(root, site);
    const index = await buildProjectIndex(root, options);
    if (fixture.omitWithCollector) {
      const actual = await findReferences(index, await requestAt(root, fixture.target));
      expect(actual).toMatchObject({
        status: "ok",
        references: expect.arrayContaining([
          expect.objectContaining({
            file: expect.stringContaining(path.basename(fixture.omitted.file)),
            range: expect.objectContaining({ start: expect.objectContaining({ line: at.line, column: at.column }) }),
          }),
        ]),
      });
      expect(await goToDefinition(index, at)).toMatchObject({ status: "ok", definition: baseline.result.definition });
      omitVerifiedReferenceAt(fixture.omitWithCollector, at.file, at.line, at.column);
    }
    const decoy = await goToDefinition(index, await requestAt(root, fixture.decoy));
    expect(decoy.status).toBe("ok");
    if (decoy.status !== "ok") throw new Error(decoy.reason);
    expect(path.relative(root, decoy.definition.file)).toBe(path.normalize(fixture.decoy.file));
    const { result, preview } = await query(index, root, fixture);
    if (fixture.isListed) {
      const own = { file: fixture.omitted.file, line: at.line, column: at.column, newText: "Replacement" };
      const edits = preview.edits.map(({ file, range: { start }, newText }) => ({ file, ...start, newText }));
      expect(edits).toEqual([expect.objectContaining({ file: fixture.target.file }), expect.objectContaining(own)]);
      expect(result.references).toHaveLength(baseline.result.references.length + 1);
      expect(result.referenceCoverage).toEqual(baseline.result.referenceCoverage);
      expect(preview.safe).toBe(true);
      return;
    }
    expect(result.references).toEqual(baseline.result.references);
    if (typeof fixture.omitWithCollector === "string") {
      expect(result.referenceCoverage).toEqual(baseline.result.referenceCoverage);
      expect(preview.safe).toBe(baseline.preview.safe);
      expect(preview.unsafeSites).toEqual(baseline.preview.unsafeSites);
      expect(preview.edits).toEqual(baseline.preview.edits);
      return;
    }
    expect(result.referenceCoverage).toMatchObject({
      state: "partial",
      reasons: ["unaccounted_occurrence"],
      unaccountedOccurrence: {
        file: expect.stringContaining(path.basename(fixture.omitted.file)),
        range: { start: { line: at.line, column: at.column } },
      },
    });
    const affected =
      fixture === kotlin ? byEngine("the place of a doubt", undefined, [at.file.split(path.sep).join("/")]) : undefined;
    expect(result.referenceCoverage.affectedFiles).toEqual(affected);
    expect(preview.safe).toBe(false);
    expect(preview.edits).toEqual(baseline.preview.edits);
    expect(preview.unsafeSites).toEqual([
      expect.objectContaining({
        location: { file: fixture.omitted.file, range: result.referenceCoverage.unaccountedOccurrence?.range },
        reason: "unaccounted_occurrence",
      }),
    ]);
    expect(preview.unsafeSites[0]?.uncheckedFiles).toBeUndefined();
  });

  it("prints the token in CLI refs text and JSON and sends its project-relative range through MCP", async () => {
    useTypeScriptEngine("module rows");
    const root = await roots.create("cg-proof-presentation-");
    await writeFiles(root, kotlin.files);
    const at = await requestAt(root, kotlin.omitted);
    const target = `${kotlin.target.file}::${kotlin.target.token}`;
    const text = await captureCli(["refs", target], { cwd: root });
    expect(text.exitCode).toBeUndefined();
    expect(text.stdout).toContain(
      `note: reference coverage partial (unaccounted_occurrence); unaccounted at Use.kt:${at.line}:${at.column}`,
    );
    expect(text.stdout).not.toContain("skipped");
    const json = await captureCli(["refs", target, "--json"], { cwd: root });
    const result: unknown = JSON.parse(json.stdout);
    expect(result).toMatchObject({
      referenceCoverage: {
        reasons: ["unaccounted_occurrence"],
        unaccountedOccurrence: {
          file: expect.stringContaining("Use.kt"),
          range: { start: { line: at.line, column: at.column } },
        },
      },
    });
    const mcp = createCodegraphMcpHandlers({ root });
    try {
      const refs = await mcp.refs({ handle: target });
      expect(refs.referenceCoverage).toMatchObject({
        reasons: ["unaccounted_occurrence"],
        unaccountedOccurrence: {
          file: "Use.kt",
          range: { start: { line: at.line, column: at.column } },
        },
      });
      expect(refs.referenceCoverage?.affectedFiles).toBeUndefined();
    } finally {
      mcp.dispose();
    }
  });

  it("does not let a shorthand value binding account for a simultaneous property use", async () => {
    const root = await roots.create("cg-proof-shorthand-");
    const files = {
      "Target.ts": "export class Target { value = 1; }\n",
      "Use.ts":
        "import { Target } from './Target';\nexport function make(value: number): Target { return { value }; }\n",
    };
    await writeFiles(root, files);
    const index = await buildProjectIndex(root, options);
    const target = await requestAt(root, { file: "Target.ts", line: 1, token: "value" });
    const at = await requestAt(root, { file: "Use.ts", line: 2, token: "value", occurrence: 2 });
    const binding = await goToDefinition(index, at);
    expect(binding).toMatchObject({
      status: "ok",
      definition: { file: expect.stringContaining("Use.ts"), range: { start: { column: 22 } } },
    });
    const refs = await findReferences(index, target);
    expect(refs).toMatchObject({
      status: "ok",
      referenceCoverage: {
        state: "partial",
        reasons: ["unaccounted_occurrence"],
        unaccountedOccurrence: {
          file: expect.stringContaining("Use.ts"),
          range: { start: { line: at.line, column: at.column } },
        },
      },
    });
  });

  it("does not replace a truncation with an unaccounted site", async () => {
    const root = await roots.create("cg-proof-truncated-");
    await writeFiles(root, {
      "Definition.ts": "function entryPoint() { return 1; }\nentryPoint();\n",
      "Use.js": "entryPoint();\n",
    });
    const index = await buildProjectIndex(root, options);
    const target = await requestAt(root, { file: "Definition.ts", line: 1, token: "entryPoint" });
    expect(await findReferences(index, target, { maxReferences: 1 })).toMatchObject({
      status: "ok",
      referenceCoverage: { state: "partial", reasons: ["truncated"] },
    });
  });

  it("reuses the positioned answer at a site omitted after collection lookup", async () => {
    useTypeScriptEngine("query syntax cache");
    const root = await roots.create("cg-proof-memo-");
    await writeFiles(root, {
      "Target.ts": "export class Target { calculate() { return 1; } }\n",
      "Use.ts":
        "import { Target } from './Target';\nexport function run(value: Target) { return value.calculate(); }\n",
    });
    const index = await buildProjectIndex(root, options);
    const target = await requestAt(root, { file: "Target.ts", line: 1, token: "calculate" });
    const at = await requestAt(root, { file: "Use.ts", line: 2, token: "calculate" });
    const parsed = await parsedCache.ensureParsedContextForIndex(index, at.file);
    const positioned = vi.spyOn(parsed.tree.rootNode, "descendantForPosition");
    const lookups = () =>
      positioned.mock.calls.filter(([start]) => start.row === at.line - 1 && start.column === at.column - 1).length;
    expect(await findReferences(index, target)).toMatchObject({
      status: "ok",
      references: expect.arrayContaining([expect.objectContaining({ file: expect.stringContaining("Use.ts") })]),
    });
    expect(lookups()).toBe(1);
    positioned.mockClear();
    omitVerifiedReferenceAt(true, at.file, at.line, at.column);
    expect(await findReferences(index, target)).toMatchObject({
      status: "ok",
      referenceCoverage: {
        state: "partial",
        reasons: ["unaccounted_occurrence"],
        unaccountedOccurrence: {
          file: expect.stringContaining("Use.ts"),
          range: { start: { line: at.line, column: at.column } },
        },
      },
    });
    expect(lookups()).toBe(1);
  });

  it("reads only Bloom-positive files in the language family and does not reread them on repeat", async () => {
    const root = await roots.create("cg-proof-bloom-");
    await writeFiles(root, {
      "Target.ts": "function searchableEntry() { return 1; }\n",
      "Comment.js": "// searchableEntry is not a use.\n",
      "Foreign.py": "def searchableEntry(): return 0\n",
      "Unrelated.ts": "function noise() { return 0; }\n",
    });
    const index = await buildProjectIndex(root, options);
    const target = await requestAt(root, { file: "Target.ts", line: 1, token: "searchableEntry" });
    const read = vi.spyOn(fs, "readFile");
    const cold = await findReferences(index, target);
    expect(cold).toMatchObject({ status: "ok", referenceCoverage: { state: "complete" } });
    const sourceReads = () =>
      read.mock.calls.flatMap(([file]) => (typeof file === "string" ? [path.basename(file)] : []));
    expect(sourceReads().sort()).toEqual(byEngine("the text of the build", ["Comment.js", "Target.ts"], []));
    read.mockClear();
    expect(await findReferences(index, target)).toEqual(cold);
    expect(sourceReads()).toEqual([]);
  });

  it.each([
    [
      "a function local",
      "function outer() {\n  function searchableEntry() { return 1; }\n  return searchableEntry();\n}\n",
    ],
    ["a module-private function", "export {};\nfunction searchableEntry() { return 1; }\n"],
  ])("does not probe another file for %s", async (_label, definition) => {
    const root = await roots.create("cg-proof-private-");
    await writeFiles(root, {
      "Target.ts": definition,
      "Other.ts": "searchableEntry();\n",
    });
    const index = await buildProjectIndex(root, options);
    const target = await requestAt(root, { file: "Target.ts", line: 2, token: "searchableEntry" });
    expect(await findReferences(index, target)).toMatchObject({
      status: "ok",
      referenceCoverage: { state: "complete" },
    });
  });

  it.each([
    ["deleted", (file: string) => fs.rm(file)],
    [
      "changed after a query dropped it",
      (file: string) => {
        const read = parsedCache.ensureParsedContextForIndex;
        vi.spyOn(parsedCache, "ensureParsedContextForIndex").mockImplementation((index, requested) => {
          if (path.resolve(requested) === path.resolve(file)) {
            return Promise.reject(new parsedCache.StaleQuerySourceError(requested));
          }
          return read(index, requested);
        });
        return Promise.resolve();
      },
    ],
  ])("names an unrelated file that was %s", async (label, edit) => {
    if (label !== "deleted") useTypeScriptEngine("query syntax cache");
    const root = await roots.create("cg-proof-unavailable-");
    await writeFiles(root, {
      "Definition.ts": "export function entryPoint() { return 1; }\n",
      "Use.ts": "import { entryPoint } from './Definition';\nentryPoint();\n",
      "Other.ts": "export {};\nfunction entryPoint() { return 2; }\nentryPoint();\n",
    });
    const index = await buildProjectIndex(root, options);
    const target = await requestAt(root, { file: "Definition.ts", line: 1, token: "entryPoint" });
    const before = await findReferences(index, target);
    if (before.status !== "ok") throw new Error(before.reason);
    expect(before.referenceCoverage.state).toBe("complete");
    const other = path.join(root, "Other.ts");
    const edited = await buildProjectIndex(root, options);
    await edit(other);
    const after = await findReferences(edited, target);
    if (after.status !== "ok") throw new Error(after.reason);
    expect(after.references).toEqual(before.references);
    const unread = {
      scope: "indexed_candidates",
      state: "partial",
      reasons: ["parser_degraded"],
      affectedFiles: [expect.stringMatching(/Other\.ts$/)],
    };
    const isAnswered = label === "deleted" && byEngine("the text of the build", false, true);
    expect(after.referenceCoverage).toEqual(isAnswered ? before.referenceCoverage : unread);
    const preview = await previewRenameInSnapshot(await snapshotOf(root, edited), {
      root,
      handle: symbolId(after.definition),
      newName: "Replacement",
    });
    expect(preview.safe).toBe(isAnswered);
    const sites = isAnswered ? [] : [{ reason: "unresolved_reference", uncheckedFiles: ["Other.ts"] }];
    expect(preview.unsafeSites).toMatchObject(sites);
  });

  // A rename edits the callers of `exports.helper` but not that key, so it must not be called safe. The name of a function
  // that such a key holds is its own.
  it.each([
    ["exports.helper = function helper() { return 1; };", 2, "partial"],
    [
      "function helper() { return 1; }\nexports.helper = helper;",
      1,
      byEngine("a CommonJS export", "partial", "complete"),
    ],
    ["module.exports.helper = function helper() { return 1; };", 2, "partial"],
    ["function helper() { return 1; }\nmodule.exports = { helper };", 1, "complete"],
    ["export function helper() { return 1; }", 1, "complete"],
  ] as const)("accounts for the CommonJS export key in %j", async (definition, occurrence, state) => {
    const root = await roots.create("cg-proof-commonjs-");
    await writeFiles(root, {
      "util.js": definition + "\n",
      "use.js": 'const { helper } = require("./util");\nhelper();\n',
      "other.js": "exports.helper = () => 2;\n",
    });
    const index = await buildProjectIndex(root, options);
    const target = await requestAt(root, { file: "util.js", line: 1, token: "helper", occurrence });
    const refs = await findReferences(index, target);
    if (refs.status !== "ok") throw new Error(refs.reason);
    expect(refs.referenceCoverage.state).toBe(state);
    const handle = symbolId(refs.definition);
    const preview = await previewRenameInSnapshot(await snapshotOf(root, index), { root, handle, newName: "renamed" });
    expect(preview.safe).toBe(state === "complete");
    if (state !== "complete") {
      expect(preview.unsafeSites.map((site) => site.location.file)).toEqual(["util.js"]);
    }
  });

  const phpOther =
    "<?php\nfunction other($conf, $rows) {\n  foreach ($conf as $key => $total) { echo $total; }\n  foreach ($rows as $build) { echo $build; }\n}\n";
  it.each([
    ["a PHP function local", { line: 3, token: "$total" }, "complete"],
    ["a PHP parameter", { line: 2, token: "$rows" }, "complete"],
    ["a PHP function beside a variable", { line: 2, token: "build" }, "complete"],
    ["a PHP file-level variable", { line: 7, token: "$conf" }, "partial"],
  ] as const)("gives %s the right scope", async (_label, at, state) => {
    const root = await roots.create("cg-proof-php-");
    await writeFiles(root, {
      "a.php":
        "<?php\nfunction build($rows) {\n  $total = 0;\n  return $total + count($rows);\n}\nfunction again($list) { foreach ($list as $total) { echo $total; } }\n$conf = [];\nbuild($conf);\n",
      "b.php": phpOther,
      "c.php": "<?php\necho $conf;\n",
    });
    const index = await buildProjectIndex(root, options);
    const result = await findReferences(index, await requestAt(root, { file: "a.php", ...at }));
    expect(result).toMatchObject({ status: "ok", referenceCoverage: { state } });
  });

  it.each([
    ["{ name: }", "partial"],
    ["{ name: 1 }", "complete"],
  ])("reads the Ruby hash form %s for a method target as %s", async (hash, state) => {
    const root = await roots.create("cg-proof-ruby-");
    await writeFiles(root, { "a.rb": "def name\n  1\nend\n", "b.rb": `value = ${hash}\n` });
    const index = await buildProjectIndex(root, options);
    const result = await findReferences(index, await requestAt(root, { file: "a.rb", line: 1, token: "name" }));
    expect(result).toMatchObject({ status: "ok", referenceCoverage: { state } });
  });

  it.each(warmBuildsWith(options))("matches cold after adding, removing, and restoring a use: $name", async (warm) => {
    const root = await roots.create("cg-proof-warm-");
    const { "Use.kt": use, ...available } = kotlin.files;
    await writeFiles(root, available);
    await warm.build(root, { timings: {} });
    for (const present of [true, false, true]) {
      if (present) await writeFiles(root, { "Use.kt": use! });
      else await fs.unlink(path.join(root, "Use.kt"));
      const cold = await query(await buildProjectIndex(root, options), root, kotlin);
      expect(cold.result.referenceCoverage.state).toBe(present ? "partial" : "complete");
      const cached = await query(await warm.build(root, { timings: {} }), root, kotlin);
      expect(cached.result).toEqual(cold.result);
      expect(cached.preview).toEqual(cold.preview);
    }
  });

  describe("script that no parser reads", () => {
    const api = [
      "export function send() { return 1; }",
      "function hidden() { return send(); }",
      "export class Repo { save() { return hidden(); } }",
      "export const repo = new Repo();",
      "",
    ].join("\n");
    const base = { "api.ts": api, "other.ts": "export const other = 1;\n" };
    const named = 'import { send, repo } from "./api";';
    const doubtsOf = async (root: string, index: ProjectIndex) => {
      const snapshot = await snapshotOf(root, index);
      const states: Record<string, string> = {};
      for (const [line, token] of [
        [1, "send"],
        [2, "hidden"],
        [3, "save"],
      ] as const) {
        const target = await requestAt(root, { file: "api.ts", line, token });
        const refs = await findReferences(index, target);
        if (refs.status !== "ok") throw new Error(refs.reason);
        const { state, reasons, affectedFiles } = refs.referenceCoverage;
        const preview = await previewRenameInSnapshot(snapshot, {
          root,
          handle: symbolId(refs.definition),
          newName: "renamed",
        });
        expect(preview.safe, token).toBe(state === "complete");
        states[token] =
          state === "complete"
            ? state
            : `${reasons?.join()} ${affectedFiles?.map((file) => path.basename(file)).join()}`;
      }
      return states;
    };

    it.each([
      ["Astro front matter", "a.astro", `---\n${named}\nsend();\n---\n<p>{repo.save()}</p>\n`],
      ["an Astro script", "a.astro", `<p/>\n<script>\n${named}\nsend(); repo.save();\n</script>\n`],
      ["MDX", "a.mdx", `${named}\n\n{send()} {repo.save()}\n`],
      ["an HTML module script", "a.html", `<script type="module">\n${named}\nsend(); repo.save();\n</script>\n`],
      ["an HTML handler", "a.html", '<script src="./api.ts"></script>\n<b onclick="send(); repo.save()">b</b>\n'],
      ["Handlebars", "a.hbs", `<script type="module">\n${named}\nsend(); repo.save();\n</script>\n`],
    ])("doubts a list whose name %s spells", async (_label, file, source) => {
      const root = await roots.create("cg-proof-script-");
      await writeFiles(root, { ...base, [file]: source });
      const doubt = `strategy_unavailable ${file}`;
      expect(await doubtsOf(root, await buildProjectIndex(root, options))).toEqual({
        send: doubt,
        hidden: "complete",
        save: doubt,
      });
    });

    it("follows a re-export, and a member through another module", async () => {
      const root = await roots.create("cg-proof-script-");
      await writeFiles(root, {
        ...base,
        "index.ts": 'export * from "./api";\n',
        "made.ts": 'import { Repo } from "./api";\nexport const made = new Repo();\n',
        "a.astro": '---\nimport { send as go } from "./index";\ngo();\n---\n',
        "b.mdx": 'import { made } from "./made";\n\n{made.save()}\n',
      });
      expect(await doubtsOf(root, await buildProjectIndex(root, options))).toEqual({
        send: "strategy_unavailable a.astro",
        hidden: "complete",
        save: "strategy_unavailable b.mdx",
      });
    });

    it.each([
      [
        "a.vue",
        '<script setup lang="ts">\nfunction save() {}\nconst label = 1;\nconst plain = 2;\n</script>\n<template>\n<b @click="save">plain {{ label }}</b>\n</template>\n',
        { save: "a.vue:7:12", label: "a.vue:7:27" },
      ],
      [
        "a.svelte",
        "<script>\nfunction save() {}\nconst label = 1;\nconst plain = 2;\n</script>\n<!-- {plain} -->\n<b on:click={save}>plain {label}</b>\n",
        { save: "a.svelte:7:14", label: "a.svelte:7:27" },
      ],
    ])("finds what the markup of %s uses, in a session and in a bare index", async (file, source, uses) => {
      const root = await roots.create("cg-proof-markup-");
      await writeFiles(root, { [file]: source });
      const session = createAgentSession({ root, buildOptions: options });
      const snapshots = [await session.loadProject(), await snapshotOf(root, await buildProjectIndex(root, options))];
      for (const snapshot of snapshots) {
        const found: Record<string, string> = {};
        for (const [line, token] of ["save", "label", "plain"].entries()) {
          const site = await requestAt(root, { file, line: line + 2, token });
          const target = await goToDefinition(snapshot.index, site);
          if (target.status !== "ok") throw new Error(target.reason);
          const request = { root, handle: symbolId(target.definition), newName: "fresh" };
          const { safe, unsafeSites } = await previewRenameInSnapshot(snapshot, request, { state: "fresh" });
          expect(safe, token).toBe(!unsafeSites.length);
          for (const { location } of unsafeSites) {
            found[token] = `${location.file}:${location.range.start.line}:${location.range.start.column}`;
          }
        }
        expect(found).toEqual(uses);
      }
    });

    it("keeps a list complete where the file cannot reach the declaration", async () => {
      const root = await roots.create("cg-proof-script-");
      await writeFiles(root, {
        ...base,
        "prose.mdx": "Please send and save hidden mail.\n",
        "other.mdx": 'import { other } from "./other";\n\nPlease send and save {other}\n',
        "use.astro": '---\nimport { send } from "./decoy";\nsend();\n---\n',
        "decoy.ts": "export function send() { return 2; }\n",
        "Use.vue": '<script>\nimport { send } from "./api";\nsend();\n</script>\n',
        "use.py": "send = save = 1\n",
        "page.html": '<p>send, save, hidden</p><a href="other.html">next</a>\n',
        "notes.md": "See [the module](./api.ts) to send and save.\n",
      });
      expect(await doubtsOf(root, await buildProjectIndex(root, options))).toEqual({
        send: "complete",
        hidden: "complete",
        save: "complete",
      });
    });

    it.each(warmBuildsWith(options))("matches cold after a script use comes and goes: $name", async (warm) => {
      const root = await roots.create("cg-proof-script-");
      const use = { "a.astro": `---\n${named}\nsend();\nrepo.save();\n---\n` };
      await writeFiles(root, { ...base, "a.astro": "<p/>\n" });
      await warm.build(root, { timings: {} });
      for (const files of [use, { "a.astro": "<p/>\n" }, use]) {
        await writeFiles(root, files);
        const cold = await doubtsOf(root, await buildProjectIndex(root, options));
        expect(cold.send).toBe(files === use ? "strategy_unavailable a.astro" : "complete");
        expect(await doubtsOf(root, await warm.build(root, { timings: {} }))).toEqual(cold);
      }
    });
  });
});
