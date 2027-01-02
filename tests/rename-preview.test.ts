import {
  MEMBER_SELECTOR_FIXTURES,
  RUST_QUALIFIED_ITEM_FIXTURE,
  RUST_NAMESPACE_COLLISION_FIXTURE,
  RUST_RETURN_RECORD_FIXTURE,
  expectMemberSelectorRename,
  withMemberSelectorFixture,
} from "./helpers/member-selector-fixture.js";
import fsp from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import {
  previewRenameInSnapshot,
  previewRenameWithSession,
  type RenameEdit,
  type RenamePreviewResponse,
} from "../src/agent/rename-preview.js";
import { createAgentSession, type AgentProjectSnapshot } from "../src/agent/session.js";
import { workspaceSymbolsInSnapshot, workspaceSymbolsWithSession } from "../src/agent/workspace-symbols.js";
import * as navigationModule from "../src/indexer/navigation.js";
import { buildProjectIndexFromFiles } from "../src/indexer/build-index.js";
import { clearMemoryCache } from "../src/indexer/build-cache.js";
import { expectRenameDoubt } from "./helpers/coverage-witness.js";
import { byEngine, byStylesheetEngine, useTypeScriptEngine, isInRust } from "./helpers/engine.js";
import { isSymlinkUnavailable, mkTmpDir } from "./helpers/filesystem.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { setAfterConfinedPathVerifiedForTests } from "../src/util/confined-file.js";
import { jvmIncompleteWildcardSources } from "./helpers/jvm-incomplete-wildcard-fixture.js";
import {
  SWIFT_EXTENSION_OWNER_FILES,
  SWIFT_EXTENSION_OWNER_HANDLE,
  SWIFT_NOMINAL_HANDLE,
} from "./helpers/swift-extension-owner-fixture.js";
import { writeFixtureFiles } from "./languages/callable-consumer-fixtures.js";
import { PHP_TRAIT_COMPOSITION_FILES } from "./helpers/php-trait-composition-fixture.js";
import {
  CSHARP_ATTRIBUTE_PARAMETER_SOURCES,
  CSHARP_DESIGNATOR_SOURCES,
  CSHARP_NAMED_ARGUMENT_SOURCES,
  CSHARP_LABEL_COVERAGE_SOURCES,
  CSHARP_SELECTOR_SCOPE_SOURCES,
  JAVA_PATTERN_AND_ANNOTATION_SOURCES,
  JAVA_ANNOTATION_COVERAGE_SOURCES,
  JAVA_SELECTOR_SCOPE_SOURCES,
} from "./helpers/header-parameter-fixture.js";
import { placeOf, withBatch3Fixture } from "./helpers/csharp-java-batch3-fixture.js";
import {
  coldSnapshot,
  moveFile,
  probeAnswers,
  REOPENED,
  requestAt,
  snapshotOf,
  warmBuildsWith,
  WARM_BUILDS,
} from "./helpers/warm-builds.js";
import { PYTHON_DOTTED_IMPORT_FILES } from "./helpers/python-dotted-import-fixture.js";
import {
  parameterPropertyRedeclarationFixture,
  parameterPropertyReferenceFixture,
} from "./helpers/typescript-parameter-properties-fixture.js";
import { findReferences, goToDefinition, symbolId, type BuildOptions } from "../src/index.js";
import { closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import {
  CSHARP_BATCH5_REVIEW_SOURCES,
  CSHARP_BATCH5_SOURCES,
  JAVA_BATCH5_REVIEW_SOURCES,
  JAVA_BATCH5_SOURCES,
} from "./helpers/csharp-java-batch5-fixture.js";
import { BATCH6_RENAME_ROWS, CSHARP_RENAME_BOUNDARY_SOURCES } from "./helpers/csharp-java-swift-batch6-fixture.js";
import {
  EXTERNAL_SUPERTYPE_FORMS,
  EXTERNAL_SUPERTYPE_RENAME_ROWS,
  RUBY_PROJECT_SUPERTYPE_ROWS,
  UNRESOLVED_PROJECT_SUPERTYPE_ROWS,
} from "./helpers/external-supertype-rename-fixtures.js";
import {
  headerCallableFixture,
  namespaceHeaderCallableSites,
  namespaceHeaderCallableSources,
} from "./helpers/header-callable-fixture.js";

it("renames both Python self-import member uses of a cyclic namespace", async () => {
  const root = await mkTmpDir("cg-python-self-import-rename-");
  await writeFixtureFiles(root, {
    "use_self/__init__.py": "",
    "use_self/selfimp.py": PYTHON_DOTTED_IMPORT_FILES["use_self/selfimp.py"]!,
  });
  const preview = await previewRenameInSnapshot(await coldSnapshot(root), {
    root,
    handle: "use_self/selfimp.py::target",
    newName: "renamed",
  });
  expect(preview.safe).toBe(true);
  expect(preview.edits.map((edit) => [edit.file, edit.range.start.line]).sort()).toEqual([
    ["use_self/selfimp.py", 4],
    ["use_self/selfimp.py", 7],
    ["use_self/selfimp.py", 8],
  ]);
});

async function renameFixture() {
  const root = await mkTmpDir("cg-rename-preview-");
  const serviceFile = path.join(root, "service.ts");
  const consumerFile = path.join(root, "consumer.ts");
  await fsp.writeFile(serviceFile, "export function service(): number { return 1; }\n");
  await fsp.writeFile(
    consumerFile,
    [
      'import { service } from "./service.js";',
      "export function useService(): number { return service(); }",
      "export function shadow(): number {",
      "  const service = 2;",
      "  return service;",
      "}",
      "// service documentation",
      'export const serviceLabel = "service";',
      "export const serviceTemplate = `${service}`;",
    ].join("\n"),
  );
  const session = createAgentSession({ root, freshness: { policy: "check" } });
  const symbols = await workspaceSymbolsWithSession(session, { root, query: "service", exportedOnly: true });
  const target = symbols.symbols.find((symbol) => symbol.name === "service");
  expect(target).toBeDefined();
  return { root, serviceFile, consumerFile, session, target: target! };
}

async function renameSnapshotForFiles(root: string, files: string[]): Promise<AgentProjectSnapshot> {
  const index = await buildProjectIndexFromFiles(root, files, { cache: "off", keepParsed: true });
  return {
    root,
    files,
    index,
    fileGraph: index.graph,
    symbolGraph: { nodes: new Map(), edges: [] },
    analysis: {
      mode: "semantic",
      backend: "unknown",
      parserDegradedFiles: 0,
      nativeFilesUsed: 0,
      nativeFilesFellBack: 0,
      label: "semantic",
    },
  };
}

async function tryCreateFileSymlink(target: string, linkPath: string): Promise<boolean> {
  try {
    await fsp.symlink(target, linkPath);
    return true;
  } catch (error) {
    if (isSymlinkUnavailable(error)) return false;
    throw error;
  }
}

async function renameInFixture(
  sources: Readonly<Record<string, string>>,
  target: { file: string; name: string; line?: number; column?: number },
  newName: string,
) {
  const root = await mkTmpDir("cg-rename-header-parameter-");
  await writeFixtureFiles(root, sources);
  const session = createAgentSession({
    root,
    buildOptions: { cache: "off", threads: 1 },
    freshness: { policy: "check" },
  });
  try {
    const symbols = await workspaceSymbolsWithSession(session, { root, query: target.name });
    const symbol = symbols.symbols.find((item) => {
      if (item.name !== target.name || item.location.file !== target.file) return false;
      if (target.line !== undefined && item.location.range.start.line !== target.line) return false;
      return target.column === undefined || item.location.range.start.column === target.column;
    });
    expect(symbol, `${target.file}::${target.name}`).toBeDefined();
    return await previewRenameWithSession(session, { root, handle: symbol!.handle, newName });
  } finally {
    session.invalidate();
    await fsp.rm(root, { recursive: true, force: true });
  }
}

const editSites = (result: {
  edits: ReadonlyArray<{ file: string; range: { start: { line: number; column: number } } }>;
}) => result.edits.map((edit) => [edit.file, edit.range.start.line, edit.range.start.column]);
/** The source offset of a rename edit boundary; a preview edit without one cannot be applied. */
function editOffset(position: { index?: number }): number {
  if (position.index === undefined) throw new Error("Rename edit without a source index");
  return position.index;
}

/** The keys and types that the Rust engine follows to the property, by the name of the form. */
const KEYS_BY_TYPE = new Set([
  "object key",
  "destructured key",
  "bracket key",
  "indexed access",
  "implementing field",
  "constructor field",
  "generic call result",
  "satisfies",
  "a destructured parameter",
]);

/** How many more errors the compiler reports after the edits, which this makes in the project. */
async function newTypeErrors(root: string, edits: readonly RenameEdit[]): Promise<number> {
  const before = await typeErrorsAfter(root, []);
  return (await typeErrorsAfter(root, edits)).length - before.length;
}

/**
 * Applies rename edits to the fixture files on disk and returns the errors the TypeScript compiler reports for the
 * edited project, so a preview that claims safety is held to producing code that still type-checks.
 */
async function typeErrorsAfter(root: string, edits: readonly RenameEdit[]): Promise<string[]> {
  const byFile = new Map<string, RenameEdit[]>();
  for (const edit of edits) byFile.set(edit.file, [...(byFile.get(edit.file) ?? []), edit]);
  for (const [file, fileEdits] of byFile) {
    const absolute = path.join(root, file);
    let text = await fsp.readFile(absolute, "utf8");
    const lastToFirst = [...fileEdits].sort(
      (left, right) => editOffset(right.range.start) - editOffset(left.range.start),
    );
    for (const edit of lastToFirst) {
      text = text.slice(0, editOffset(edit.range.start)) + edit.newText + text.slice(editOffset(edit.range.end));
    }
    await fsp.writeFile(absolute, text, "utf8");
  }
  const files = (await fsp.readdir(root)).filter((name) => /\.tsx?$/.test(name)).map((name) => path.join(root, name));
  const program = ts.createProgram(files, {
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    jsx: ts.JsxEmit.Preserve,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
  });
  return ts
    .getPreEmitDiagnostics(program)
    .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
}

function expectProvenRename(preview: RenamePreviewResponse): void {
  expect(preview.safe).toBe(true);
  expect(preview.unsafeSites).toEqual([]);
}

async function previewMember(snapshot: AgentProjectSnapshot, file: string, name: string) {
  const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: name });
  // The Rust engine names a member of C++ with its class.
  const isMeant = (spelling: string): boolean => spelling === name || spelling.endsWith(`::${name}`);
  const symbol = symbols.symbols.find(({ location, name: spelling }) => location.file === file && isMeant(spelling));
  if (!symbol) throw new Error(`Missing rename target ${file}::${name}`);
  return previewRenameInSnapshot(snapshot, { root: snapshot.root, handle: symbol.handle, newName: "renamedMember" });
}

const outsideReason = (preview: RenamePreviewResponse) =>
  preview.unsafeSites.find((site) => site.provenance.reason?.includes("the outside supertype"));

/** Python, and C++, Java, Kotlin and Ruby in the Rust engine, say that an outside type can have the member, and not which one. */
const isBaseUnnamed = (extension: string): boolean =>
  extension === "py" ||
  (extension === "cpp" && byEngine("a member of a known C or C++ value", false, true)) ||
  (extension === "rb" && byEngine("an override in Ruby", false, true)) ||
  (extension === "php" && byEngine("an override in PHP", false, true)) ||
  ((extension === "kt" || extension === "java") && byEngine("an override in Java or Kotlin", false, true));

function expectOutsideMember(preview: RenamePreviewResponse, extension: string, external: string) {
  if (isBaseUnnamed(extension)) {
    expect(preview.unsafeSites).toContainEqual(
      expect.objectContaining({
        reason: "ambiguous_target",
        provenance: expect.objectContaining({ reason: expect.stringContaining("outside the project") }),
      }),
    );
    return;
  }
  expect(outsideReason(preview)?.provenance.reason).toContain(external);
}

async function expectWarmSupertypeRenames(
  root: string,
  owner: string,
  member: string,
  edited: string,
  versions: readonly (readonly [source: string, outside?: string | undefined])[],
) {
  try {
    for (const [source, outside] of versions) {
      await fsp.writeFile(path.join(root, edited), source);
      const cold = await previewMember(await coldSnapshot(root), owner, member);
      expect(cold.safe, JSON.stringify(cold.unsafeSites)).toBe(!outside);
      if (outside) expect(outsideReason(cold)?.provenance.reason).toContain(outside);
      for (const warm of WARM_BUILDS) {
        if (warm.name === "disk-cache full build") closeDiskCacheDatabase(root);
        const snapshot = await snapshotOf(root, await warm.build(root, { timings: {} }));
        const preview = await previewMember(snapshot, owner, member);
        expect(preview.safe, warm.name).toBe(cold.safe);
        expect(preview.unsafeSites, warm.name).toEqual(cold.unsafeSites);
        expect(preview.edits, warm.name).toEqual(cold.edits);
      }
    }
  } finally {
    closeDiskCacheDatabase(root);
  }
}

it("renames Python partners together, including after warm rebuilds", async () => {
  const base = "pkg/base.py";
  const partner = "pkg/one.py";
  const moved = "pkg/two.py";
  const sources = {
    [base]: [
      'note = "own"',
      '__all__ = ["own", "Reader"]',
      "def own(): return 1",
      "def entry(): return 2",
      "def plain(): return 3",
      "class Reader:",
      "    def read(self): return 1",
      "    def __init__(self): self.stream = 0",
    ].join("\n"),
    "pkg/__init__.py": "",
    "pkg/mid.py": "from .base import Reader\nclass Middle(Reader): pass\n",
    [partner]: "",
    "unrelated.py": "class Other:\n    def read(self): return 9\n    def __init__(self): self.stream = 1\n",
  };
  // The listed entry belongs to the package, not the original module. The ordinary
  // string with the same spelling must not be reported as its partner.
  const imports = 'from .base import entry\nfrom .mid import Middle as Parent\nnote = "entry"\n__all__ = []\n';
  const added = `${imports}__all__.append("entry")\nclass Child(Parent):\n    def read(self, size=1): return size\n    stream: int\n`;
  await withBatch3Fixture("cg-python-rename-partners-", sources, async ({ root }) => {
    const cases = [
      [base, "own", base, 2, 13],
      [base, "entry", partner, 5, 17],
      [base, "read", partner, 7, 9],
      [base, "stream", partner, 8, 5],
    ] as const;
    const previews = (snapshot: AgentProjectSnapshot) =>
      Promise.all(cases.map(([file, name]) => previewMember(snapshot, file, name)));
    try {
      let previous = partner;
      for (const [present, current] of [
        [false, partner],
        [true, partner],
        [true, moved],
        [false, partner],
        [true, partner],
      ] as const) {
        if (current !== previous) await moveFile(root, previous, current);
        previous = current;
        await fsp.writeFile(path.join(root, current), present ? added : imports);
        const snapshot = await coldSnapshot(root);
        const cold = await previews(snapshot);
        for (const [i, [, , expectedFile, line, column]] of cases.entries()) {
          const file = expectedFile === partner ? current : expectedFile;
          const preview = cold[i]!;
          expect(preview.safe, JSON.stringify(preview.unsafeSites)).toBe(true);
          // The string in `__all__` and the same member of a class below take the new name as well.
          if (i === 0 || present) {
            expect(preview.edits).toContainEqual(
              expect.objectContaining({
                file,
                range: expect.objectContaining({ start: expect.objectContaining({ line, column }) }),
              }),
            );
          }
        }
        expect((await previewMember(snapshot, base, "plain")).safe).toBe(true);
        for (const name of ["read", "stream"])
          expect((await previewMember(snapshot, "unrelated.py", name)).safe).toBe(true);
        for (const warm of warmBuildsWith()) {
          if (warm.name === "disk-cache full build") closeDiskCacheDatabase(root);
          const built = await snapshotOf(root, await warm.build(root, { timings: {} }));
          expect(await previews(built), warm.name).toEqual(cold);
        }
      }
      const derived = await previewMember(await coldSnapshot(root), partner, "read");
      expect(derived.safe, JSON.stringify(derived.unsafeSites)).toBe(true);
      expect(derived.edits).toContainEqual(
        expect.objectContaining({
          file: base,
          range: expect.objectContaining({ start: expect.objectContaining({ line: 7, column: 9 }) }),
        }),
      );
    } finally {
      closeDiskCacheDatabase(root);
    }
  });
});

it("does not confuse mangled class slots, and renames the entry of __all__ from either arm of a module write", async () => {
  const file = "exports.py";
  const sources = {
    [file]: ['__all__ = ["result"]', "try:", "    result = 1", "except LookupError:", "    result = 0"].join("\n"),
    "private.py": "class Base:\n    __limit = 1\n    def __init__(self): self.__x = 1\n",
    "derived.py":
      "from private import Base\nclass Derived(Base):\n    __limit = 2\n    def __init__(self): self.__x = 2\n",
  };
  await withBatch3Fixture("cg-python-rename-binding-partners-", sources, async ({ root }) => {
    const snapshot = await coldSnapshot(root);
    for (const line of [3, 5]) {
      const result = await navigationModule.goToDefinition(snapshot.index, {
        file: path.join(root, file),
        ...placeOf(sources, { file, line, token: "result" }),
      });
      if (result.status !== "ok") throw new Error("Expected a module binding");
      const preview = await previewRenameInSnapshot(snapshot, {
        root,
        handle: symbolId(result.definition),
        newName: "renamedResult",
      });
      expect(preview.safe).toBe(true);
      expect(preview.edits).toContainEqual(
        expect.objectContaining({
          file,
          range: expect.objectContaining({ start: expect.objectContaining({ line: 1, column: 13 }) }),
        }),
      );
    }
    for (const owner of ["private.py", "derived.py"]) {
      for (const name of ["__limit", "__x"]) {
        const preview = await previewMember(snapshot, owner, name);
        expect(preview.safe, JSON.stringify(preview.unsafeSites)).toBe(true);
      }
    }
  });
});

it.each(["def factory():", "class Outer:"])(
  "renames a method with that of the visible base under %s, not with the module's namesake",
  async (outer) => {
    const file = "members.py";
    const sources = {
      [file]: [
        "class Base:",
        "    def run(self): return 1",
        outer,
        "    class Base:",
        "        def run(self): return 2",
        "    class Child(Base):",
        "        def run(self): return 3",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-python-lexical-partners-", sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      for (const [line, partner] of [
        [2, undefined],
        [5, 7],
        [7, 5],
      ] as const) {
        const position = placeOf(sources, { file, line, token: "run" });
        const result = await navigationModule.goToDefinition(snapshot.index, {
          file: path.join(root, file),
          ...position,
        });
        if (result.status !== "ok") throw new Error(`Missing method on line ${line}`);
        const preview = await previewRenameInSnapshot(snapshot, {
          root,
          handle: symbolId(result.definition),
          newName: "execute",
        });
        expect(preview.safe, JSON.stringify(preview.unsafeSites)).toBe(true);
        const lines = [line, ...(partner ? [partner] : [])].sort((left, right) => left - right);
        expect(preview.edits.map((edit) => edit.range.start.line)).toEqual(lines);
      }
    });
  },
);

it.each([
  ["tuple", '__all__ = ("entry",)', 2, 13],
  ["augmented assignment", '__all__ = []\n__all__ += ["entry"]', 3, 14],
  ["extend", '__all__ = []\n__all__.extend(["entry"])', 3, 18],
  ["concatenation", '__all__ = ["x"] + ["entry"]', 2, 21],
  ["annotated assignment", '__all__: list[str] = ["entry"]', 2, 24],
] as const)("renames the __all__ string written using %s", async (_form, all, line, column) => {
  const file = "api.py";
  const sources = { [file]: `def entry(): return 1\n${all}\n` };
  await withBatch3Fixture("cg-python-literal-export-rename-", sources, async ({ root }) => {
    const preview = await previewMember(await coldSnapshot(root), file, "entry");
    expect(preview.safe).toBe(true);
    expect(preview.edits).toContainEqual(
      expect.objectContaining({
        file,
        range: expect.objectContaining({ start: expect.objectContaining({ line, column }) }),
      }),
    );
  });
});

it.each(["entry", "*"])("checks literal __all__ through a conditional import of %s", async (imported) => {
  const api = "pkg/__init__.py";
  const sources = {
    [api]: `try:\n    from .fast import ${imported}\nexcept ImportError:\n    from .slow import ${imported}\n__all__ = ["entry"]\n`,
    "pkg/fast.py": "def entry(): return 1\n",
    "pkg/slow.py": "def entry(): return 2\n",
  };
  await withBatch3Fixture("cg-python-conditional-export-rename-", sources, async ({ root }) => {
    const snapshot = await coldSnapshot(root);
    for (const file of ["pkg/fast.py", "pkg/slow.py"]) {
      const preview = await previewMember(snapshot, file, "entry");
      expect(preview.safe).toBe(false);
      expect(preview.unsafeSites).toContainEqual(
        expect.objectContaining({
          location: {
            file: api,
            range: expect.objectContaining({ start: expect.objectContaining({ line: 5, column: 13 }) }),
          },
        }),
      );
    }
  });
});

it("does not warn on an aliased Python re-export when a different definition owns the listed name", async () => {
  const sources = {
    "pkg/__init__.py": 'from .base import entry as public\nfrom .other import other as entry\n__all__ = ["entry"]\n',
    "pkg/base.py": "def entry(): return 1\n",
    "pkg/other.py": "def other(): return 2\n",
  };
  await withBatch3Fixture("cg-python-export-alias-decoy-", sources, async ({ root }) => {
    const preview = await previewMember(await coldSnapshot(root), "pkg/base.py", "entry");
    expect(preview.safe, JSON.stringify(preview.unsafeSites)).toBe(true);
    expect(preview.edits.map(({ file, range }) => [file, range.start.line])).toEqual([
      ["pkg/__init__.py", 1],
      ["pkg/base.py", 1],
    ]);
  });
});

describe("indexed PHP and Swift method rename safety", () => {
  it.each<{ language: string; files: Record<string, string>; base: string; child: string }>([
    {
      language: "Swift",
      files: {
        "base.swift": "class Base { func zap() {} }\n",
        "child.swift": "class Child: Base { override func zap() { super.zap() } }\n",
      },
      base: "base.swift",
      child: "child.swift",
    },
    {
      language: "PHP classes",
      files: {
        "base.php": "<?php class Base { public function zap() {} }\n",
        "child.php": "<?php class Child extends Base { public function zap($optional = null) {} }\n",
      },
      base: "base.php",
      child: "child.php",
    },
  ])("does not rename either side of a $language override alone", async ({ files, base, child }) => {
    await withBatch3Fixture("cg-rename-override-family-", files, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      for (const [file, reason] of [
        [base, "project overrides"],
        [child, "project base member"],
      ] as const) {
        const preview = await previewMember(snapshot, file, "zap");
        if (file.endsWith(".php") && byEngine("an override in PHP", false, true)) {
          expectProvenRename(preview);
          expect(preview.edits.map((edit) => edit.file).sort()).toEqual([base, child]);
          continue;
        }
        expect(preview.safe).toBe(false);
        expect(preview.unsafeSites.map((site) => site.provenance.reason)).toContainEqual(
          expect.stringContaining(reason),
        );
      }
    });
  });

  it("keeps a same-file Swift fileprivate override linked, including from the base", async () => {
    const source =
      "class Base { fileprivate func zap() {} }\nclass Child: Base { override fileprivate func zap() {} }\n";
    await withBatch3Fixture("cg-rename-swift-fileprivate-override-", { "main.swift": source }, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const members = (await workspaceSymbolsInSnapshot(snapshot, { query: "zap" })).symbols.filter(
        ({ name }) => name === "zap",
      );
      expect(members).toHaveLength(2);
      for (const member of members) {
        const preview = await previewRenameInSnapshot(snapshot, { root, handle: member.handle, newName: "swoop" });
        expect(preview.safe).toBe(false);
        expect(preview.unsafeSites.map((site) => site.provenance.reason)).toContainEqual(
          expect.stringContaining("project"),
        );
      }
    });
  });

  it("preserves a PHP interface rename that already edits the whole family", async () => {
    const files = {
      "contract.php": "<?php interface Contract { public function zap(); }\n",
      "implementation.php": "<?php class Task implements Contract { public function zap() {} }\n",
      "call.php": "<?php function callTask(Contract $task) { $task->zap(); }\n",
    };
    await withBatch3Fixture("cg-rename-php-interface-family-", files, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const contract = await previewMember(snapshot, "contract.php", "zap");
      expectProvenRename(contract);
      expect(contract.edits.map((edit) => edit.file).sort()).toEqual([
        "call.php",
        "contract.php",
        "implementation.php",
      ]);
      const implementation = await previewMember(snapshot, "implementation.php", "zap");
      const isWhole = byEngine("an override in PHP", false, true);
      expect(implementation.safe).toBe(isWhole);
      if (isWhole) expect(implementation.edits).toHaveLength(contract.edits.length);
      else {
        expect(implementation.unsafeSites.map((site) => site.provenance.reason)).toContainEqual(
          expect.stringContaining("project base member"),
        );
      }
    });
  });

  it("refuses to rename a class method away from the trait method it shadows", async () => {
    const files = {
      "trait.php": "<?php trait Defaults { public function zap() {} }\n",
      "class.php": "<?php class Task { use Defaults; public function zap() {} }\n",
    };
    await withBatch3Fixture("cg-rename-php-trait-family-", files, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const preview = await previewMember(snapshot, "class.php", "zap");
      const isWhole = byEngine("an override in PHP", false, true);
      expect(preview.safe).toBe(isWhole);
      if (isWhole) expect(preview.edits.map((edit) => edit.file).sort()).toEqual(["class.php", "trait.php"]);
      else {
        expect(preview.unsafeSites.map((site) => site.provenance.reason)).toContainEqual(
          expect.stringContaining("project base member"),
        );
      }
      const trait = await previewMember(snapshot, "trait.php", "zap");
      expectProvenRename(trait);
      expect(trait.edits.map((edit) => edit.file).sort()).toEqual(["class.php", "trait.php"]);
    });
  });

  it.each<{ label: string; files: Record<string, string>; check: string[] }>([
    {
      label: "PHP private members and siblings",
      files: {
        "base.php": "<?php class Base { private function zap() {} }\n",
        "left.php": "<?php class Left extends Base { public function zap() {} }\n",
        "right.php": "<?php class Right extends Base { public function zap() {} }\n",
      },
      check: ["base.php", "left.php", "right.php"],
    },
    {
      label: "Swift static and instance members",
      files: {
        "base.swift": "class Base { static func zap() {} }\n",
        "child.swift": "class Child: Base { func zap() {} }\n",
      },
      check: ["base.swift", "child.swift"],
    },
  ])("does not link $label", async ({ files, check }) => {
    await withBatch3Fixture("cg-rename-independent-members-", files, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      for (const file of check) {
        const preview = await previewMember(snapshot, file, "zap");
        expectProvenRename(preview);
        expect(preview.edits.map((edit) => edit.file)).toEqual([file]);
      }
    });
  });
});

describe("PHP runtime names in string literals", () => {
  it.each([
    ["function callback", "zap", "function zap($n) { return $n; }", "print_r(array_map('ZAP', [1]));"],
    ["registered hook", "my_init", "function my_init() {}", "add_action('init', 'my_init');"],
    ["global class", "User", "class User {}", "$class = 'User'; new $class();"],
    [
      "static callback",
      "zap",
      "class Callback { public static function zap() {} }",
      'call_user_func("Callback::zap");',
    ],
    [
      "callable array",
      "zap",
      "class Callback { public static function zap() {} }",
      "call_user_func([Callback::class, 'zap']);",
    ],
    [
      "qualified class",
      "Service",
      "namespace App; class Service {}",
      String.raw`$class = 'app\service'; new $class();`,
    ],
    ["rooted function", "zap", "namespace App { function zap() {} }", String.raw`call_user_func('\\APP\\ZAP');`],
    [
      "PHPUnit attribute",
      "provide",
      "class Provider { public static function provide() {} }",
      "class Suite { #[DataProvider('provide')] public function testIt() {} }",
    ],
  ])("does not claim complete references or a safe rename for a %s", async (_label, target, declaration, call) => {
    const files = { "decl.php": `<?php\n${declaration}\n`, "call.php": `<?php\n${call}\n` };
    await withBatch3Fixture("cg-rename-php-literal-", files, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const location = placeOf(files, { file: "decl.php", line: 2, token: target });
      const references = await navigationModule.findReferences(snapshot.index, {
        file: path.join(root, "decl.php"),
        ...location,
      });
      expect(references).toMatchObject({
        status: "ok",
        referenceCoverage: {
          state: "partial",
          reasons: ["unaccounted_occurrence"],
          unaccountedOccurrence: { file: normalizePath(path.join(root, "call.php")), range: { start: { line: 2 } } },
        },
      });
      const preview = await previewMember(snapshot, "decl.php", target);
      expect(preview.safe).toBe(false);
      expect(preview.edits.map((edit) => edit.file)).toEqual(["decl.php"]);
      expect(preview.unsafeSites).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            reason: "unaccounted_occurrence",
            location: { file: "call.php", range: expect.anything() },
          }),
        ]),
      );
    });
  });

  it.each([
    ["global class with different case", "User", "class User {}", "'user'"],
    ["namespaced class with different case", "User", "namespace App; class User {}", "'user'"],
    ["namespaced class with a short name", "User", "namespace App; class User {}", "'User'"],
    ["namespaced class with another namespace", "User", "namespace App; class User {}", String.raw`'Other\User'`],
    ["namespaced function with a short name", "zap", "namespace App { function zap() {} }", "'zap'"],
    ["method with different case", "zap", "class Callback { public function zap() {} }", "'ZAP'"],
  ])("keeps a %s independent of a nonmatching string", async (_label, target, declaration, literal) => {
    const files = { "decl.php": `<?php\n${declaration}\n`, "other.php": `<?php\n$label = ${literal};\n` };
    await withBatch3Fixture("cg-rename-php-literal-decoy-", files, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const location = placeOf(files, { file: "decl.php", line: 2, token: target });
      const references = await navigationModule.findReferences(snapshot.index, {
        file: path.join(root, "decl.php"),
        ...location,
      });
      expect(references).toMatchObject({ status: "ok", referenceCoverage: { state: "complete" } });
      const preview = await previewMember(snapshot, "decl.php", target);
      expectProvenRename(preview);
      expect(preview.edits.map((edit) => edit.file)).toEqual(["decl.php"]);
    });
  });

  it("names the PHPDoc tag line without treating ordinary comment words as uses", async () => {
    const files = {
      "decl.php": "<?php\nclass Provider { public function dateProvider() {} public function testA() {} }\n",
      "call.php": [
        "<?php",
        "/* @dataProvider testA */",
        "/** Prose mentions testA and @see TESTA.",
        " * @dataProvider \\App\\Provider::dateProvider",
        " * @depends testA",
        " */",
        "class Suite { public function testIt() {} }",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-rename-phpdoc-", files, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      for (const [name, line] of [
        ["dateProvider", 4],
        ["testA", 5],
      ] as const) {
        const preview = await previewMember(snapshot, "decl.php", name);
        expect(preview.safe).toBe(false);
        expect(preview.edits.map((edit) => edit.file)).toEqual(["decl.php"]);
        expect(preview.unsafeSites).toMatchObject([
          { reason: "unaccounted_occurrence", location: { file: "call.php", range: { start: { line } } } },
        ]);
      }
    });
  });

  it("ignores prose, comments and interpolation unrelated to a function", async () => {
    const files = { "a.php": '<?php\nfunction zap() {}\n// "zap"\n$zap = "zap the text"; echo "{$zap}";\nzap();\n' };
    await withBatch3Fixture("cg-rename-php-prose-", files, async ({ root }) => {
      const preview = await previewMember(await coldSnapshot(root), "a.php", "zap");
      expectProvenRename(preview);
      expect(preview.edits.map((edit) => edit.range.start.line)).toEqual([2, 5]);
    });
  });
});

describe("outside supertype member rename safety", () => {
  it("does not confuse a nested class member with an override on the indexed base", async () => {
    const source = [
      'import { External } from "outside";',
      "class Base extends External {",
      "  other = class Other { run() {} };",
      "}",
      "class Child extends Base { run() {} }",
    ].join("\n");
    await withBatch3Fixture("cg-nested-external-supertype-", { "derived.ts": source }, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "run" });
      const child = symbols.symbols.find(
        ({ location }) => location.file === "derived.ts" && location.range.start.line === 5,
      );
      if (!child) throw new Error("Missing Child.run");
      const preview = await previewRenameInSnapshot(snapshot, { root, handle: child.handle, newName: "execute" });
      expect(preview.safe).toBe(false);
      expect(outsideReason(preview)).toMatchObject({
        location: child.location,
        provenance: { reason: expect.stringContaining("External") },
      });
      expect(preview.edits).toMatchObject([{ file: "derived.ts", range: { start: { line: 5 } } }]);
    });
  });

  it.each(EXTERNAL_SUPERTYPE_RENAME_ROWS)("$language keeps outside member names intact", async (row) => {
    const owner = `derived.${row.extension}`;
    const bases = row.extension === "cpp" ? "bases.hpp" : `bases.${row.extension}`;
    await withBatch3Fixture(
      "cg-external-supertype-rename-",
      { [owner]: row.sources[0], [bases]: row.sources[1] },
      async ({ root }) => {
        const snapshot = await coldSnapshot(root);
        for (const name of row.affected ?? ["outside", "through"]) {
          const preview = await previewMember(snapshot, owner, name);
          expect(preview.safe).toBe(false);
          expectOutsideMember(preview, row.extension, row.external);
          if (!isBaseUnnamed(row.extension)) {
            expect(outsideReason(preview)).toMatchObject({ location: preview.target.location, text: name });
          }
          const isShared = /^tsx?$/.test(row.extension) && name === "baseSlot";
          const edited = isShared ? [bases, owner] : [owner];
          expect(preview.edits).toMatchObject(
            edited.map((file) => ({ file, oldText: name, newText: "renamedMember" })),
          );
        }
        const indexed = await previewMember(snapshot, owner, "indexed");
        // The member of the project's own base takes the new name as well.
        const linked =
          ((row.extension === "kt" || row.extension === "java") &&
            byEngine("an override in Java or Kotlin", false, true)) ||
          (row.extension === "php" && byEngine("an override in PHP", false, true)) ||
          (row.extension === "cpp" && byEngine("a member of a known C or C++ value", false, true));
        expect(indexed.safe, JSON.stringify(indexed.unsafeSites)).toBe(linked || !!row.indexedSafe);
        if (linked) expect(indexed.edits.map((edit) => edit.file).sort()).toEqual([bases, owner]);
        expect(outsideReason(indexed)).toBeUndefined();
        const privateName = row.extension === "py" ? "__hidden" : "hidden";
        const hidden = await previewMember(snapshot, owner, privateName);
        // A private function of C++ can still override a virtual one of the outside base.
        const canOverride = row.extension === "cpp" && byEngine("a member of a known C or C++ value", false, true);
        expect(hidden.safe, JSON.stringify(hidden.unsafeSites)).toBe(row.extension !== "rb" && !canOverride);
        expect((await previewMember(snapshot, owner, "onlyHere")).safe).toBe(true);
        for (const name of row.unrelated ?? []) {
          const preview = await previewMember(snapshot, owner, name);
          expect(preview.safe, JSON.stringify(preview.unsafeSites)).toBe(true);
        }
      },
    );
  });

  it.each(EXTERNAL_SUPERTYPE_FORMS)("checks $form without blocking a same-named decoy", async (row) => {
    const owner = `derived.${row.extension}`;
    const decoy = `decoy.${row.extension}`;
    const sources = { [owner]: row.owner, [decoy]: row.decoy };
    if (row.barrel) sources["barrel.ts"] = row.barrel;
    await withBatch3Fixture("cg-external-supertype-form-", sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const member = row.member ?? "run";
      const preview = await previewMember(snapshot, owner, member);
      expect(preview.safe).toBe(false);
      expectOutsideMember(preview, row.extension, row.external);
      expect((await previewMember(snapshot, decoy, member)).safe).toBe(true);
    });
  });

  it.each(RUBY_PROJECT_SUPERTYPE_ROWS)("follows the indexed $form base to its outside parent", async (row) => {
    useTypeScriptEngine("an override in Ruby");
    await withBatch3Fixture(
      "cg-ruby-ancestor-",
      { ...row.sources, "decoy.rb": "class Base; end\n" },
      async ({ root }) => {
        const snapshot = await coldSnapshot(root);
        for (const name of ["run", "helper"]) {
          const preview = await previewMember(snapshot, row.owner, name);
          expect(preview.safe).toBe(false);
          expect(outsideReason(preview)?.provenance.reason).toContain("Outside");
        }
      },
    );
  });

  it.each(UNRESOLVED_PROJECT_SUPERTYPE_ROWS)("does not label an indexed $form base as outside", async (row) => {
    await withBatch3Fixture("cg-unproven-project-supertype-", row.sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const preview = await previewMember(snapshot, row.owner, "run");
      expect(preview.safe).toBe(false);
      expect(outsideReason(preview)).toBeUndefined();
      expect(preview.unsafeSites).toContainEqual(
        expect.objectContaining({
          location: preview.target.location,
          provenance: expect.objectContaining({
            reason: expect.stringMatching(/link to the project type Base could not be proven/u),
          }),
        }),
      );
      const helper = await previewMember(snapshot, row.owner, "helper");
      expect(helper.safe).toBe(false);
      expect(outsideReason(helper)).toBeUndefined();
    });
  });

  it("recognizes a reopened C++ project's base without offering an isolated override rename", async () => {
    useTypeScriptEngine("a C or C++ list that needs no doubt");
    const sources = {
      "base.hpp": [
        "namespace app { class Base {",
        "public: virtual void run(); virtual void inlineRun() {}",
        "virtual void implicit(); virtual void inherited(); virtual void deep(); virtual void alone();",
        "void hidden();",
        "private: void privateOnly();",
        "}; }",
      ].join("\n"),
      "decoy.hpp": "namespace decoy { struct Base { virtual void run(); }; }\n",
      "child.hpp": [
        '#include "base.hpp"',
        '#include "decoy.hpp"',
        "namespace app {",
        "struct Middle : Base { void inherited(); };",
        "struct Child : Middle {",
        "void run() override; void inlineRun() override {}",
        "void implicit(); void inherited(); void deep(); void hidden(); void privateOnly();",
        "void helper() {} void missing() override {};",
        "}; }",
      ].join("\n"),
      "child.cpp": '#include "child.hpp"\nnamespace app { void Child::run() {} }\n',
    };
    await withBatch3Fixture("cg-cpp-project-supertype-", sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const position = placeOf(sources, { file: "child.cpp", token: "run" });
      const definition = await navigationModule.goToDefinition(snapshot.index, {
        file: path.join(root, "child.cpp"),
        ...position,
      });
      if (definition.status !== "ok") throw new Error("Expected the out-of-line override definition");
      const outOfLine = await previewRenameInSnapshot(snapshot, {
        root,
        handle: symbolId(definition.definition),
        newName: "renamedMember",
      });
      expect(outOfLine.target.location.file).toBe("child.cpp");
      for (const preview of [outOfLine, await previewMember(snapshot, "child.hpp", "run")]) {
        expect(preview.safe).toBe(false);
        expect(preview.unsafeSites.map((site) => site.provenance.reason)).toEqual([
          "Rename the overriding member and its project base member together.",
        ]);
      }
      const familyReason = "Rename the member and its project overrides together.";
      const overrideReason = "Rename the overriding member and its project base member together.";
      for (const [file, method, reason] of [
        ["base.hpp", "run", familyReason], // The graph does not record overrides for these declarations.
        ["base.hpp", "inlineRun", familyReason],
        ["base.hpp", "implicit", familyReason],
        ["base.hpp", "deep", familyReason],
        // These override a virtual base member without the keyword.
        ["child.hpp", "inherited", overrideReason],
        ["child.hpp", "implicit", overrideReason],
        ["child.hpp", "deep", overrideReason],
      ] as const) {
        const handle = await navigationModule.goToDefinition(snapshot.index, {
          file: path.join(root, file),
          ...placeOf(sources, { file, token: method }),
        });
        if (handle.status !== "ok") throw new Error(`Expected declaration of ${file}::${method}`);
        const preview = await previewRenameInSnapshot(snapshot, {
          root,
          handle: symbolId(handle.definition),
          newName: "renamedMember",
        });
        expect(preview.safe, method).toBe(false);
        expect(
          preview.unsafeSites.map((site) => site.provenance.reason),
          method,
        ).toContain(reason);
      }
      for (const [file, method] of [
        ["base.hpp", "hidden"],
        ["base.hpp", "alone"],
        ["decoy.hpp", "run"],
        ["base.hpp", "privateOnly"],
        ["child.hpp", "helper"],
      ] as const) {
        const preview = await previewMember(snapshot, file, method);
        expect(preview.safe, JSON.stringify(preview.unsafeSites)).toBe(true);
      }
      const unmatched = await previewMember(snapshot, "child.hpp", "missing");
      expect(unmatched.safe).toBe(false);
      expect(unmatched.unsafeSites.map((site) => site.provenance.reason)).toEqual([
        "The override has no matching member in an indexed supertype.",
      ]);
    });
  });

  it("keeps a C++ virtual rename unsafe when indexed descendants exceed the hierarchy bound", async () => {
    useTypeScriptEngine("a C or C++ list that needs no doubt");
    const sources = {
      "deep.cpp": [
        "struct Root { virtual void method(); };",
        ...Array.from({ length: 11 }, (_, i) => `struct Child${i} : ${i ? `Child${i - 1}` : "Root"} {};`),
      ].join("\n"),
    };
    await withBatch3Fixture("cg-cpp-depth-bound-", sources, async ({ root }) => {
      const preview = await previewMember(await coldSnapshot(root), "deep.cpp", "method");
      expect(preview.safe).toBe(false);
      expect(preview.unsafeSites.map((site) => site.provenance.reason)).toContain(
        "Rename the member and its project overrides together.",
      );
    });
  });

  it("does not treat a TypeScript object alias as an outside contract", async () => {
    const sources = {
      "shape.ts": "export type Shape = { draw(): void };\n",
      "derived.ts": 'import type { Shape } from "./shape"; class Derived implements Shape { draw() {} }\n',
    };
    await withBatch3Fixture("cg-typescript-body-alias-rename-", sources, async ({ root }) => {
      const preview = await previewMember(await coldSnapshot(root), "derived.ts", "draw");
      expect(outsideReason(preview)).toBeUndefined();
    });
  });

  it("does not treat a Swift enum raw-value type as a witness contract", async () => {
    const source = "enum Mode: Swift.String { case fast; func helper() {} }\n";
    await withBatch3Fixture("cg-swift-raw-value-rename-", { "Mode.swift": source }, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      expect(outsideReason(await previewMember(snapshot, "Mode.swift", "fast"))).toBeUndefined();
      expect((await previewMember(snapshot, "Mode.swift", "helper")).safe).toBe(true);
    });
  });

  it("distinguishes PHP Countable from a same-named interface in another namespace", async () => {
    const sources = {
      "global.php": "<?php class Rows implements Countable { public function count(): int { return 0; } }\n",
      "alias.php": `<?php namespace App;
use Countable as SizeContract;
class Rows implements SizeContract { public function count(): int { return 0; } }
`,
      "decoy.php": `<?php namespace Decoy;
interface Countable {}
class Rows implements Countable { public function count(): int { return 0; } }
`,
    };
    await withBatch3Fixture("cg-external-countable-rename-", sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      for (const file of ["global.php", "alias.php"]) {
        const preview = await previewMember(snapshot, file, "count");
        expect(preview.safe).toBe(false);
        expectOutsideMember(preview, "php", "Countable");
      }
      expect((await previewMember(snapshot, "decoy.php", "count")).safe).toBe(true);
    });
  });

  it("protects nonprivate PHP members up through external bases and composed traits", async () => {
    const files = {
      "Rows.php": `<?php
trait Bridge { use \\Vendor\\Source; }
class ParentRows extends \\Vendor\\Base {
  protected function setUp(): void {}
}
class Rows extends ParentRows {
  public const LIMIT = 1;
  protected int $size = 0;
  private const HIDDEN = 0;
}
class Builtin implements \\JsonSerializable {
  public function jsonSerialize(): mixed { return null; }
  public function unrelated(): void {}
}
class ViaTrait { use Bridge; public function traitSlot() {} }
`,
    };
    await withBatch3Fixture("cg-rename-php-outside-", files, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      for (const [name, base] of [
        ["setUp", "Vendor\\Base"],
        ["LIMIT", "Vendor\\Base"],
        ["$size", "Vendor\\Base"],
        ["jsonSerialize", "JsonSerializable"],
        ["traitSlot", "Vendor\\Source"],
      ] as const) {
        const preview = await previewMember(snapshot, "Rows.php", name);
        expect(preview.safe).toBe(false);
        expect(preview.edits).toMatchObject([{ file: "Rows.php", oldText: name }]);
        expectOutsideMember(preview, "php", base);
      }
      expectProvenRename(await previewMember(snapshot, "Rows.php", "HIDDEN"));
      expectProvenRename(await previewMember(snapshot, "Rows.php", "unrelated"));
    });
  });

  it.each(["\\PHPUnit\\Framework\\TestCase", "\\Vendor\\WebTestCase"])(
    "keeps PHP tests below %s renamable",
    async (base) => {
      const isKnown = base.includes("PHPUnit");
      const files = {
        "RowTest.php": `<?php
class RowTest extends ${base} {
  protected \$backupGlobals = false;
  protected function setUp(): void {}
  protected function client() {}
  public function testRow(): void {}
}
`,
      };
      await withBatch3Fixture("cg-rename-phpunit-", files, async ({ root }) => {
        const snapshot = await coldSnapshot(root);
        const isSafe = async (name: string, newName: string) => {
          const symbol = snapshot.index.byFile
            .values()
            .next()
            .value!.locals.find(({ localName }) => localName === name)!;
          const { line, column } = symbol.range.start;
          return (await previewRenameInSnapshot(snapshot, { root, handle: `RowTest.php:${line}:${column}`, newName }))
            .safe;
        };
        expect(await isSafe("testRow", "testOther")).toBe(true);
        expect(await isSafe("setUp", "prepare")).toBe(false);
        expect(await isSafe("$backupGlobals", "$other")).toBe(false);
        // Only PHPUnit's own base is known well enough to leave its helpers alone.
        expect(await isSafe("client", "browser")).toBe(isKnown);
      });
    },
  );

  it("recomputes rename safety when heritage changes in warm and reopened indexes", async () => {
    await withBatch3Fixture(
      "cg-external-supertype-warm-",
      { "base.ts": "export class Local {}\n" },
      async ({ root }) => {
        const clauses = [
          ["", undefined],
          [" extends Event", "Event"],
          [" extends Local", undefined],
          [" extends Local", "Local"],
          [" extends HTMLElement", "HTMLElement"],
          ["", undefined],
        ] as const;
        await expectWarmSupertypeRenames(
          root,
          "derived.ts",
          "handle",
          "derived.ts",
          clauses.map(([heritage, outside]) => {
            const module = outside === "Local" ? "./missing" : "./base";
            return [`import { Local } from "${module}";\nclass Derived${heritage} { handle() {} }\n`, outside] as const;
          }),
        );
      },
    );
  });

  it("recomputes a fixed TypeScript owner's rename when only the base file changes", async () => {
    const owner = 'import { Local } from "./base";\nclass Derived extends Local { handle() {} }\n';
    await withBatch3Fixture("cg-external-base-warm-", { "derived.ts": owner }, async ({ root }) => {
      await expectWarmSupertypeRenames(root, "derived.ts", "handle", "base.ts", [
        ["export class Other {}\n", "Local"],
        ["export class Other {}\nexport class Local {}\n"],
        ["export class Other {}\n", "Local"],
        ["export class Local {}\n"],
      ]);
    });
  });

  it("recomputes a fixed Swift owner's rename when only an extension conformance changes", async () => {
    const owner = "struct Direct { var witness: Int { 1 } }\n";
    await withBatch3Fixture("cg-external-extension-warm-", { "Main.swift": owner }, async ({ root }) => {
      await expectWarmSupertypeRenames(root, "Main.swift", "witness", "Extension.swift", [
        ["import Library\nextension Direct {}\n"],
        ["import Library\nextension Direct: Outside {}\n", "Outside"],
        ["import Library\nextension Direct {}\n"],
      ]);
    });
  });
});

describe("rename preview", () => {
  it.each(BATCH6_RENAME_ROWS)(
    "renames batch six $declaration.file:$declaration.line:$declaration.token",
    async ({ sources, declaration, references, renameReferences, coverage, unsafe, doubt }) => {
      useTypeScriptEngine(
        "a label of a Java switch",
        /peerlabels\/Color\.java':1:'RED|peerlabels\/Use\.java':3:'RED|noise\/Caller\.java':2:'RED|noise\/Caller\.java':4:'RED|noise\/Unrelated\.java':3:'RED|noise\/PrivatePeer\.java':3:'RED|labels\/Mode\.java':1:'STARTED|labels\/Cases\.java':3:'STARTED/,
      );
      const result = await renameInFixture(
        sources,
        { file: declaration.file, ...placeOf(sources, declaration), name: declaration.token },
        "renamed",
      );
      if (doubt) {
        const { line, column } = placeOf(sources, doubt);
        expectRenameDoubt(result, `${doubt.file}:${line}:${column}`);
      } else expect(result.safe).toBe(!coverage && !unsafe);
      expect(editSites(result).sort()).toEqual(
        (renameReferences ?? references)
          .map((use) => {
            const position = placeOf(sources, use);
            return [use.file, position.line, position.column];
          })
          .sort(),
      );
    },
  );

  it.each([
    [3, "Helper", true],
    [4, "Secret", true],
    [5, "Hidden", true],
    [6, "S", true],
    [7, "Mid", false],
    [8, "Guard", false],
    [9, "Restricted", false],
    [10, "Plain", false],
    [11, "Fire", true],
    [12, "Dispose", false],
    [13, "Use", false],
    [17, "Get", false],
    [22, "Make", false],
    [23, "Other", true],
    [25, "Name", false],
    [26, "Name", false],
    [27, "Work", false],
    [28, "Work", false],
    [29, "Work", true],
    [30, "Work", true],
    [31, "Run", false],
    [32, "Run", false],
    [46, "ToString", false],
    [47, "Equals", false],
    [48, "GetHashCode", false],
    [49, "Plain", true],
    [51, "ToString", false],
    [52, "ToString", false],
  ] as const)("keeps C# rename boundaries at line %s for %s", async (line, name, safe) => {
    const result = await renameInFixture(
      CSHARP_RENAME_BOUNDARY_SOURCES,
      { file: "Boundaries.cs", line, name },
      "renamed",
    );
    expect(result.safe).toBe(safe);
    if (!safe) expect(result.unsafeSites.length).not.toBe(0);
    if (safe && line <= 6) expect(result.edits.map((edit) => edit.range.start.line).sort()).toEqual([line, 13].sort());
    if (line === 49) expect(result.edits.map((edit) => edit.range.start.line).sort()).toEqual([49, 57]);
  });

  it("keeps an explicit override unsafe and its record constructor edits separate", async () => {
    const source = CSHARP_RENAME_BOUNDARY_SOURCES;
    const property = await renameInFixture(
      source,
      {
        file: "Boundaries.cs",
        ...placeOf(source, { file: "Boundaries.cs", line: 33, token: "Name", nth: 2 }),
        name: "Name",
      },
      "renamed",
    );
    expect(property.safe).toBe(false);
    const parameter = await renameInFixture(
      source,
      { file: "Boundaries.cs", ...placeOf(source, { file: "Boundaries.cs", line: 33, token: "Name" }), name: "Name" },
      "renamed",
    );
    // The constructor parameter already has partial coverage on main; no property token becomes its edit.
    expect(parameter.safe).toBe(false);
    expect(parameter.edits.map((edit) => edit.range.start.line)).toEqual([33, 33]);
  });

  it("renames Rust values without editing same-named module paths", async () => {
    await withMemberSelectorFixture(RUST_NAMESPACE_COLLISION_FIXTURE, async (_index, file, session, root) => {
      await expectMemberSelectorRename(session, RUST_NAMESPACE_COLLISION_FIXTURE, root, file);
    });
  });

  it("renames Rust record types and same-named functions without crossing namespaces", async () => {
    await withMemberSelectorFixture(RUST_RETURN_RECORD_FIXTURE, async (_index, file, session, root) => {
      await expectMemberSelectorRename(session, RUST_RETURN_RECORD_FIXTURE, root, file);
    });
  });

  it("renames every qualified Rust item read but not namespace qualifier decoys", async () => {
    await withMemberSelectorFixture(RUST_QUALIFIED_ITEM_FIXTURE, async (_index, file, session, root) => {
      await expectMemberSelectorRename(session, RUST_QUALIFIED_ITEM_FIXTURE, root, file);
    });
  });

  it.each(MEMBER_SELECTOR_FIXTURES)(
    "leaves $language member selectors unchanged in a lexical rename",
    async (fixture) => {
      await withMemberSelectorFixture(fixture, async (_index, file, session, root) => {
        await expectMemberSelectorRename(session, fixture, root, file);
      });
    },
  );

  describe.each(["ts", "tsx"] as const)("split generic method rename in %s", (extension) => {
    it.each(["m", "m?", "readonly m", "readonly m?"])(
      "lists exact edits for %s and keeps rename unsafe when the base member is unlinked",
      async (name) => {
        const root = await mkTmpDir("cg-rename-split-method-");
        try {
          const types = `types.${extension}`;
          const use = `use.${extension}`;
          const paths = await writeFixtureFiles(root, {
            [types]: [
              "export interface Base { m(value: number): void }",
              "export interface Own extends Base {",
              `  ${name}`,
              "  <T>(): void",
              "}",
            ].join("\n"),
            [use]: [
              'import { Own } from "./types";',
              "export function run(x: Own) {",
              "  x.m<string>();",
              "  x.m();",
              "}",
            ].join("\n"),
            [`decoy.${extension}`]: "export interface Other { m(): void }\n",
          });
          const snapshot = await renameSnapshotForFiles(root, Object.values(paths));
          const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "m" });
          for (const declaration of [3, 1]) {
            const target = symbols.symbols.find(
              (symbol) => symbol.location.file === types && symbol.location.range.start.line === declaration,
            );
            if (!target) throw new Error("Missing split-method rename target");
            const result = await previewRenameInSnapshot(snapshot, { root, handle: target.handle, newName: "renamed" });
            // The split signature redeclares a base method. Whoever edits only one declaration has to say so.
            const isTied = true;
            const doubt = expect.objectContaining({
              reason: "unresolved_reference",
              provenance: expect.objectContaining({ reason: "Reference coverage is partial (strategy_unavailable)." }),
            });
            expect(result.conflicts).toEqual([]);
            expect(result.unsafeSites).toEqual(isTied ? [] : [doubt]);
            expect(result.safe).toBe(isTied);
            const expected = (isTied ? [1, 3] : [declaration]).map((line) => [types, line, "m", "renamed"]);
            if (isTied || declaration === 3) expected.push([use, 3, "m", "renamed"], [use, 4, "m", "renamed"]);
            if (isTied && declaration === 1) expect(await newTypeErrors(root, result.edits)).toBe(0);
            expect(result.edits.map((edit) => [edit.file, edit.range.start.line, edit.oldText, edit.newText])).toEqual(
              expected,
            );
          }
        } finally {
          await fsp.rm(root, { recursive: true, force: true });
        }
      },
    );

    it.each(["m", "@dec m", "static m", "@dec static m"])(
      "lists exact edits for class %s but keeps rename unsafe for partial parse coverage",
      async (name) => {
        const root = await mkTmpDir("cg-rename-split-class-");
        try {
          const types = `types.${extension}`;
          const use = `use.${extension}`;
          const isStatic = name.includes("static");
          const receiver = isStatic ? "Own" : "x";
          const wrongReceiver = isStatic ? "x" : "Own";
          const paths = await writeFixtureFiles(root, {
            [types]: [
              "export class Base { m(value: number): void {} static m(value: number): void {} }",
              "export class Own extends Base {",
              `  ${name}`,
              "  <T>(): void {}",
              "}",
            ].join("\n"),
            [use]: [
              'import { Own } from "./types";',
              "export function run(x: Own) {",
              `  ${receiver}.m<string>();`,
              `  ${receiver}.m();`,
              `  ${wrongReceiver}.m<string>();`,
              "}",
            ].join("\n"),
          });
          const snapshot = await renameSnapshotForFiles(root, Object.values(paths));
          const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "m" });
          const target = symbols.symbols.find(
            (symbol) => symbol.location.file === types && symbol.location.range.start.line === 3,
          );
          if (!target) throw new Error("Missing class split-method rename target");
          const result = await previewRenameInSnapshot(snapshot, { root, handle: target.handle, newName: "renamed" });
          // To the TypeScript engine the split method has a parse error and an unlinked base member. No engine knows
          // whether `this.m()` in a static method means the one of the base.
          const isTied = !isStatic;
          const doubt = { reason: "ambiguous_target" };
          expect(result.safe).toBe(isTied);
          expect(result.conflicts).toEqual([]);
          if (isTied) expect(await newTypeErrors(root, result.edits)).toBe(0);
          else expect(result.unsafeSites).toContainEqual(expect.objectContaining(doubt));
          expect(result.edits.map((edit) => [edit.file, edit.range.start.line, edit.oldText, edit.newText])).toEqual([
            ...(isTied ? [[types, 1, "m", "renamed"]] : []),
            [types, 3, "m", "renamed"],
            [use, 3, "m", "renamed"],
            [use, 4, "m", "renamed"],
          ]);
        } finally {
          await fsp.rm(root, { recursive: true, force: true });
        }
      },
    );
  });

  it.each([
    { extension: "ts", redeclares: false },
    { extension: "ts", redeclares: true },
    { extension: "tsx", redeclares: false },
  ] as const)(
    "renames a $extension parameter property with a redeclaration present: $redeclares",
    async ({ extension, redeclares }) => {
      const { sources, declaration, uses } = parameterPropertyReferenceFixture(extension, redeclares);
      await withBatch3Fixture("cg-ts-parameter-property-rename-", sources, async ({ root }) => {
        const snapshot = await coldSnapshot(root);
        const at = placeOf(sources, declaration);
        const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: declaration.token });
        const target = symbols.symbols.find(
          (symbol) =>
            symbol.location.file === declaration.file &&
            symbol.location.range.start.line === at.line &&
            symbol.location.range.start.column === at.column,
        );
        if (!target) throw new Error("Missing parameter property rename target");
        const result = await previewRenameInSnapshot(snapshot, { root, handle: target.handle, newName: "storage" });
        const redeclared = [4, 5].map((line) => ({ file: `shadow.${extension}`, line, token: "repo" }));
        expect(result.safe, JSON.stringify(result.unsafeSites)).toBe(true);
        const wanted = [declaration, ...uses, ...(redeclares ? redeclared : [])].map((site) => {
          const { line, column } = placeOf(sources, site);
          return `${site.file}:${line}:${column}`;
        });
        expect(
          editSites(result)
            .map((site) => site.join(":"))
            .sort(),
        ).toEqual(wanted.sort());
        expect(await newTypeErrors(root, result.edits)).toBe(0);
      });
    },
  );

  describe.each(["ts", "tsx"] as const)("TypeScript field keys in %s", (extension) => {
    describe.each([
      { form: "ordinary field", declaration: "  readonly repo = 1;" },
      { form: "parameter property", declaration: "  constructor(readonly repo = 1) {}" },
    ])("$form", ({ declaration }) => {
      it.each([
        ["shorthand", "  readKey() { const { repo } = this; return repo; }", ""],
        ["renamed binding", "", "export function key(host: Host) { const { repo: r } = host; return r; }"],
        ["string subscript", '  readKey() { return this["repo"]; }', ""],
        ["template subscript", "  readKey() { return this[`repo`]; }", ""],
        ["indexed access type", "", 'export type Key = Host["repo"];'],
        ["inherited indexed access type", "", 'class Child extends Host {} export type Key = Child["repo"];'],
        [
          "indexed access through an alias",
          "",
          'type Base = Host; interface View extends Base {} export type Key = View["repo"];',
        ],
        ["call result", "", 'declare function make(): Host; export const key = make()["repo"];'],
        [
          "generic receiver",
          "",
          'interface Box<T> { repo: T } export function key(b: Box<number>) { return b["repo"]; }',
        ],
        [
          "shadowed Record",
          "",
          'type Record<K, V> = Host; export function key(b: Record<string, number>) { return b["repo"]; }',
        ],
        ["only decoys", "", ""],
      ])("checks the edits for %s", async (form, ownKey, crossFileKey) => {
        const host = `host.${extension}`;
        const consumer = `consumer.${extension}`;
        const sources = {
          [host]: ["export class Host {", declaration, "  read() { return this.repo; }", ownKey, "}", ""].join("\n"),
          [consumer]: ['import { Host } from "./host";', "export function read(host: Host) { return host.repo; }"].join(
            "\n",
          ),
          [`decoy.${extension}`]: [
            "class OtherBase {}",
            "class Other extends OtherBase { constructor(readonly repo = 2) { super(); } }",
            'export function other(x: Other) { const { repo } = x; return x["repo"] + repo; }',
            'export type OtherKey = Other["repo"];',
            "const plain = { repo: 1 };",
            "export const { repo: direct } = { repo: 5 };",
            'export const subscript = plain["repo"];',
            "interface Opts { repo: number }",
            "type Shape = { repo: number };",
            "export function patterns({ repo }: { repo: number }, o: Opts, a: Shape, r: Record<string, number>) {",
            "  const { repo: fromOptions } = o;",
            '  return repo + fromOptions + o["repo"] + a["repo"] + r["repo"];',
            "}",
            'export const unrelated = "repo";',
          ].join("\n"),
          [`keys.${extension}`]: ['import { Host } from "./host";', crossFileKey].join("\n"),
        };
        const onlyDecoys = form === "only decoys";
        await withBatch3Fixture("cg-ts-field-key-rename-", sources, async ({ files, root }) => {
          const snapshot = await coldSnapshot(root);
          const site = { file: host, line: 2, token: "repo" };
          const at = placeOf(sources, site);
          const refs = await navigationModule.findReferences(snapshot.index, { file: files[host]!, ...at });
          expect(refs.status).toBe("ok");
          if (refs.status !== "ok") return;
          expect(refs.referenceCoverage.state).toBe("complete");
          const places = [site, { file: host, line: 3, token: "repo" }, { file: consumer, line: 2, token: "repo" }];
          if (!onlyDecoys && form !== "generic receiver") {
            places.push(
              ownKey ? { file: host, line: 4, token: "repo" } : { file: `keys.${extension}`, line: 2, token: "repo" },
            );
          }
          const wanted = places
            .map((place) => {
              const { line, column } = placeOf(sources, place);
              return `${place.file}:${line}:${column}`;
            })
            .sort();
          expect(
            refs.references
              .map(({ file, range }) => `${path.basename(file)}:${range.start.line}:${range.start.column}`)
              .sort(),
          ).toEqual(wanted);
          const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "repo" });
          const field = symbols.symbols.find(
            ({ location }) => location.file === host && location.range.start.line === site.line,
          );
          if (!field) throw new Error("Missing field rename target");
          const result = await previewRenameInSnapshot(snapshot, { root, handle: field.handle, newName: "storage" });
          // The decoy files spell the name in strings, which a rename does not edit.
          expect(result.safe, JSON.stringify(result.unsafeSites)).toBe(false);
          if (onlyDecoys)
            expect(new Set(result.unsafeSites.map((site) => site.reason))).toEqual(new Set(["unaccounted_occurrence"]));
          expect(
            editSites(result)
              .map((site) => site.join(":"))
              .sort(),
          ).toEqual(wanted);
          if (onlyDecoys || form === "shorthand") {
            expect(await typeErrorsAfter(root, result.edits)).toEqual([]);
          }
        });
      });
    });
  });

  it.each([
    { form: "without override", baseIndexed: true, override: false },
    { form: "with override", baseIndexed: true, override: true },
    { form: "with an unindexed base", baseIndexed: false, override: true },
  ])("renames a parameter property that redeclares a field with it or not at all $form", async (row) => {
    const { baseIndexed, override } = row;
    const isTied = true;
    const { sources, sites } = parameterPropertyRedeclarationFixture(baseIndexed, override);
    await withBatch3Fixture("cg-ts-parameter-property-override-", sources, async ({ root, files }) => {
      const snapshot = await coldSnapshot(root);
      const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "repo" });
      for (const { declaration, uses } of sites) {
        const at = placeOf(sources, declaration);
        const refs = await navigationModule.findReferences(snapshot.index, { file: files[declaration.file]!, ...at });
        const partial = { state: "partial", reasons: expect.arrayContaining(["strategy_unavailable"]) };
        const referenceCoverage = isTied ? { state: "complete" } : partial;
        expect(refs).toMatchObject({ status: "ok", referenceCoverage });
        const field = symbols.symbols.find(
          ({ location }) => location.file === declaration.file && location.range.start.line === at.line,
        );
        if (!field) throw new Error("Missing redeclared field");
        const result = await previewRenameInSnapshot(snapshot, { root, handle: field.handle, newName: "storage" });
        expect(result.safe).toBe(isTied && baseIndexed);
        const family = isTied ? sites.flatMap((site) => [site.declaration, ...site.uses]) : [declaration, ...uses];
        expect(
          editSites(result)
            .map((entry) => entry.join(":"))
            .sort(),
        ).toEqual(
          family
            .map((site) => {
              const { line, column } = placeOf(sources, site);
              return `${site.file}:${line}:${column}`;
            })
            .sort(),
        );
      }
    });
  });

  it.each([
    ["class field", "class Model implements Init { state = 1; }", "export const result = read(new Model());"],
    [
      "class getter",
      "class Model implements Init { get state() { return 1; } }",
      "export const result = read(new Model());",
    ],
    ["object getter", "const model: Init = { get state() { return 1; } };", "export const result = read(model);"],
  ])("renames a TypeScript implementing %s with its interface or not at all", async (_label, declaration, use) => {
    const sources = {
      "api.ts": "export interface Init { state: number; }\nexport function read(x: Init) { return x.state; }\n",
      "model.ts": `import { type Init, read } from "./api";\n${declaration}\n${use}\n`,
    };
    await withBatch3Fixture("cg-ts-property-implementation-", sources, async ({ root, files }) => {
      const snapshot = await coldSnapshot(root);
      const at = placeOf(sources, { file: "model.ts", line: 2, token: "state" });
      const result = await navigationModule.findReferences(snapshot.index, { file: files["model.ts"]!, ...at });
      const isListed = true;
      expect(result).toMatchObject({
        status: "ok",
        referenceCoverage: isListed ? { state: "complete" } : { state: "partial", affectedFiles: [files["api.ts"]] },
      });
      if (result.status !== "ok") return;
      const preview = await previewRenameInSnapshot(snapshot, {
        root,
        handle: symbolId(result.definition),
        newName: "renamedState",
      });
      expect(await typeErrorsAfter(root, [])).toEqual([]);
      const own = ["model.ts", at.line, at.column];
      if (isListed) {
        expect(preview.safe, JSON.stringify(preview.unsafeSites)).toBe(true);
        expect(editSites(preview)).toEqual([["api.ts", 1, 25], ["api.ts", 2, 42], own]);
        expect(await typeErrorsAfter(root, preview.edits)).toEqual([]);
        return;
      }
      expect(preview.safe).toBe(false);
      expect(editSites(preview)).toEqual([own]);
      expect(await typeErrorsAfter(root, preview.edits)).toContainEqual(
        expect.stringMatching(/'state'|'renamedState'/),
      );
    });
  });

  it.each([
    ["object key", 'export const other: Line = { sku: "part" };'],
    ["destructured key", "export function unpack(line: Line) { const { sku } = line; return sku; }"],
    ["bracket key", 'export function bracket(line: Line) { return line["sku"]; }'],
    ["indexed access", 'export type Sku = Line["sku"];'],
    ["Pick key", 'export type Selection = Pick<Line, "sku">;'],
    ["Omit key", 'export const omit: Omit<Line, "sku"> = {};'],
    ["keyof value", 'export const key: keyof Line = "sku";'],
    [
      "generic key argument",
      'declare function get<T, K extends keyof T>(value: T, key: K): T[K]; export function value(line: Line) { return get(line, "sku"); }',
    ],
    ["implementing field", 'export class Model implements Line { sku = "part"; }'],
    ["constructor field", 'export class Model implements Line { constructor(readonly sku = "part") {} }'],
    [
      "generic call result",
      "export class Loader { get(): Line<string> { throw Error(); } read() { const line = this.get(); return line.sku; } }",
    ],
    ["structural type", "export type Copy = { sku: string }; export const convert = (copy: Copy): Line => copy;"],
  ])("edits a TypeScript property with its %s or calls the rename unsafe", async (label, structuralSite) => {
    const sources = {
      "line.ts": "export interface Line<T = string> { sku: T; }\n",
      "read.ts": 'import type { Line } from "./line";\nexport function read(line: Line) { return line.sku; }\n',
      "structural.ts": `import type { Line } from "./line";\n${structuralSite}\n`,
    };
    await withBatch3Fixture("cg-ts-interface-unproven-site-", sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "sku" });
      const target = symbols.symbols.find((symbol) => symbol.name === "sku" && symbol.location.file === "line.ts");
      if (!target) throw new Error("Missing interface property");
      const result = await previewRenameInSnapshot(snapshot, { root, handle: target.handle, newName: "itemCode" });
      const isFollowed = KEYS_BY_TYPE.has(label);
      expect(result.safe, JSON.stringify(result.unsafeSites)).toBe(isFollowed);
      expect(result.edits.map((edit) => [edit.file, edit.oldText])).toEqual([
        ["line.ts", "sku"],
        ["read.ts", "sku"],
        ...(isFollowed ? [["structural.ts", "sku"]] : []),
      ]);
      if (isFollowed) expect(await newTypeErrors(root, result.edits)).toBe(0);
    });
  });

  it.each([
    ["satisfies", "ts", 'export const item = { sku: "a", other: 1 } satisfies Line;'],
    ["a spread", "ts", 'const base = { sku: "a" };\nexport const item: Line = { ...base, other: 1 };'],
    ["a literal argument to a typed parameter", "ts", 'export const item = read({ sku: "a", other: 1 });'],
    [
      "a JSX attribute",
      "tsx",
      'function Card(props: Line) { return props.other; }\nexport const item = <Card sku="a" other={1} />;',
    ],
    ["a destructured parameter", "ts", "export function unpack({ sku }: Line) { return sku; }"],
    [
      "a class without implements",
      "ts",
      'export class Plain { sku = "a"; other = 1; }\nexport const item: Line = new Plain();',
    ],
  ])("edits a TypeScript interface property with %s or calls the rename unsafe", async (form, extension, site) => {
    const sources = {
      "line.ts": "export interface Line { sku: string; other: number; }\n",
      "read.ts": 'import type { Line } from "./line";\nexport function read(line: Line) { return line.sku; }\n',
      [`structural.${extension}`]: `import type { Line } from "./line";\nimport { read } from "./read";\n${site}\n`,
    };
    await withBatch3Fixture("cg-ts-interface-structural-form-", sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "sku" });
      const target = symbols.symbols.find((symbol) => symbol.name === "sku" && symbol.location.file === "line.ts");
      if (!target) throw new Error("Missing interface property");
      const result = await previewRenameInSnapshot(snapshot, { root, handle: target.handle, newName: "itemCode" });
      const isFollowed = KEYS_BY_TYPE.has(form);
      const edited = ["line.ts", "read.ts", ...(isFollowed ? [`structural.${extension}`] : [])];
      expect(result.safe, JSON.stringify(result.unsafeSites)).toBe(isFollowed);
      expect(result.edits.map((edit) => edit.file)).toEqual(edited);
      // The form is unsafe for a reason: renaming only the proven sites breaks the program.
      const errors = await typeErrorsAfter(root, result.edits);
      expect(errors.length > 0).toBe(!isFollowed);
    });
  });

  it.each(["interface Line", "type Line ="])("type-checks a safe TypeScript property rename on %s", async (owner) => {
    const sources = {
      "line.ts": `export ${owner} { readonly tag?: string; occupied: number; }\n`,
      "read.ts": 'import type { Line } from "./line";\nexport function read(item: Line) { return item.tag; }\n',
      "unrelated.ts": 'export const label = "tag";\n',
      "mapped.ts": [
        'import type { Line } from "./line";',
        "export type Mirror = { [K in keyof Line]: Line[K] };",
        "type Other = { value: number };",
        "type Getters = { [K in keyof Other as `get_${K}`]: Other[K] };",
        "export const getters: Getters = { get_value: 1 };",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-ts-interface-safe-rename-", sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "tag" });
      const target = symbols.symbols.find((symbol) => symbol.name === "tag" && symbol.location.file === "line.ts");
      if (!target) throw new Error("Missing safe property rename target");
      const collision = await previewRenameInSnapshot(snapshot, { root, handle: target.handle, newName: "occupied" });
      expect(collision.safe).toBe(false);
      expect(collision.conflicts).toContainEqual(expect.objectContaining({ reason: "name_collision" }));
      const result = await previewRenameInSnapshot(snapshot, { root, handle: target.handle, newName: "renamed" });
      // `unrelated.ts` holds a string that equals the member's name; the rename does not edit it, and says so.
      expect(result.safe).toBe(false);
      expect(result.unsafeSites.map((site) => [site.location.file, site.reason])).toEqual([
        ["unrelated.ts", "unaccounted_occurrence"],
      ]);
      expect(result.edits.map((edit) => [edit.file, edit.oldText, edit.newText])).toEqual([
        ["line.ts", "tag", "renamed"],
        ["read.ts", "tag", "renamed"],
      ]);
      expect(await typeErrorsAfter(root, result.edits)).toEqual([]);
    });
  });

  it("renames a function exported through an import-and-export barrel at every importer, not a same-named decoy", async () => {
    const root = await mkTmpDir("cg-rename-barrel-");
    try {
      const paths = await writeFixtureFiles(root, {
        "x.ts": "export function X(): number { return 1 }\n",
        "barrel.ts": 'import { X } from "./x";\nexport { X };\n',
        "use.ts": 'import { X } from "./barrel";\nexport const r = X();\n',
        "aliased.ts": 'import { X } from "./x";\nexport { X as Y };\n',
        "consumer.ts": 'import { Y } from "./aliased";\nexport const q = Y();\n',
        "decoy.ts": 'export function X(): string { return ""; }\nexport const d = X();\n',
      });
      const snapshot = await renameSnapshotForFiles(root, Object.values(paths));
      const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "X" });
      const target = symbols.symbols.find((symbol) => symbol.location.file === "x.ts");
      if (!target) throw new Error("Missing barrel rename target");
      expect(await typeErrorsAfter(root, [])).toEqual([]);
      const result = await previewRenameInSnapshot(snapshot, { root, handle: target.handle, newName: "Renamed" });
      expect(result.safe).toBe(true);
      expect(result.conflicts).toEqual([]);
      expect(result.unsafeSites).toEqual([]);
      // The importer through the barrel is edited. The alias `Y` and its consumer keep their names, and the decoy is untouched.
      expect(
        result.edits
          .map((edit) => [edit.file, edit.range.start.line, edit.oldText, edit.newText] as const)
          .sort((left, right) => left[0].localeCompare(right[0]) || left[1] - right[1]),
      ).toEqual([
        ["aliased.ts", 1, "X", "Renamed"],
        ["aliased.ts", 2, "X", "Renamed"],
        ["barrel.ts", 1, "X", "Renamed"],
        ["barrel.ts", 2, "X", "Renamed"],
        ["use.ts", 1, "X", "Renamed"],
        ["use.ts", 2, "X", "Renamed"],
        ["x.ts", 1, "X", "Renamed"],
      ]);
      expect(await typeErrorsAfter(root, result.edits)).toEqual([]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a rename through a default-import barrel unsafe: the downstream names are the importer's own", async () => {
    const root = await mkTmpDir("cg-rename-default-barrel-");
    try {
      const paths = await writeFixtureFiles(root, {
        "x.ts": "export default function D() { return 1 }\n",
        "b3.ts": 'import D from "./x";\nexport { D };\n',
        "c.ts": 'import { D } from "./b3";\nexport const r = D();\n',
        "decoy.ts": 'export function D(): string { return ""; }\nexport const d = D();\n',
      });
      const snapshot = await renameSnapshotForFiles(root, Object.values(paths));
      const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "D" });
      const target = symbols.symbols.find((symbol) => symbol.location.file === "x.ts");
      if (!target) throw new Error("Missing default barrel rename target");
      const result = await previewRenameInSnapshot(snapshot, { root, handle: target.handle, newName: "Renamed" });
      // The barrel's export name and the importers' `{ D }` are names of their own, so only the declaration changes.
      expect(result.safe).toBe(true);
      expect(result.edits.map((edit) => edit.file)).toEqual(["x.ts"]);
      expect(await newTypeErrors(root, result.edits)).toBe(0);
      expect(result.edits.some((edit) => edit.file === "decoy.ts")).toBe(false);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("renames a shorthand property use as `X: Renamed`, keeping the property key and member reads intact", async () => {
    const root = await mkTmpDir("cg-rename-shorthand-");
    try {
      const paths = await writeFixtureFiles(root, {
        "x.ts": "export function X(): number { return 1 }\n",
        "use.ts": [
          'import { X } from "./x";',
          "export const api = { X };",
          "export const viaMember = api.X();",
          "export default { X, other: 1 };",
          "",
        ].join("\n"),
      });
      const snapshot = await renameSnapshotForFiles(root, Object.values(paths));
      const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "X" });
      const target = symbols.symbols.find((symbol) => symbol.location.file === "x.ts");
      if (!target) throw new Error("Missing shorthand rename target");
      const result = await previewRenameInSnapshot(snapshot, { root, handle: target.handle, newName: "Renamed" });
      expectProvenRename(result);
      expect(
        result.edits
          .map((edit) => [edit.file, edit.range.start.line, edit.oldText, edit.newText] as const)
          .sort((left, right) => left[0].localeCompare(right[0]) || left[1] - right[1]),
      ).toEqual([
        ["use.ts", 1, "X", "Renamed"],
        ["use.ts", 2, "X", "X: Renamed"],
        ["use.ts", 4, "X", "X: Renamed"],
        ["x.ts", 1, "X", "Renamed"],
      ]);
      // Applying the previewed edits leaves a project that still type-checks.
      expect(await typeErrorsAfter(root, result.edits)).toEqual([]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("returns exact semantic edits without writing files or touching shadowed locals", async () => {
    const { root, serviceFile, consumerFile, session, target } = await renameFixture();
    const beforeService = await fsp.readFile(serviceFile, "utf8");
    const beforeConsumer = await fsp.readFile(consumerFile, "utf8");
    const result = await previewRenameWithSession(session, {
      root,
      handle: target.handle,
      newName: "renamedService",
    });

    expect(result.safe).toBe(true);
    expect(result.conflicts).toEqual([]);
    expect(result.unsafeSites).toEqual([]);
    // The core-supplied imported-name reference keeps the import edit kind without adding a
    // duplicate legacy text-scan candidate.
    expect(result.edits.map((edit) => [edit.file, edit.oldText, edit.kind])).toEqual([
      ["consumer.ts", "service", "import"],
      ["consumer.ts", "service", "reference"],
      ["consumer.ts", "service", "reference"],
      ["service.ts", "service", "definition"],
    ]);
    expect(result.edits.some((edit) => edit.range.start.line === 4 || edit.range.start.line === 5)).toBe(false);
    expect(await fsp.readFile(serviceFile, "utf8")).toBe(beforeService);
    expect(await fsp.readFile(consumerFile, "utf8")).toBe(beforeConsumer);
  });

  it.each(["ts", "tsx", "js"] as const)("preserves private name syntax in %s rename previews", async (extension) => {
    const root = await mkTmpDir("cg-rename-private-");
    const file = `private.${extension}`;
    const source = [
      "export class Owner {",
      "  #field = 1;",
      "  #taken = 9;",
      "  #method() { return this.#field; }",
      "  has(obj) { return #field in obj; }",
      "  run() { return this.#method(); }",
      "  nested() { return class Inner { #fresh = 0; use(obj) { return obj.#field; } }; }",
      "}",
      "class Decoy { #field = 2; #method() {} #renamed = 3; }",
      "",
    ].join("\n");
    await fsp.writeFile(path.join(root, file), source, "utf8");
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    try {
      const fields = await workspaceSymbolsWithSession(session, { root, query: "#field" });
      const field = fields.symbols.find((symbol) => symbol.location.range.start.line === 2);
      expect(field).toBeDefined();
      if (!field) throw new Error("missing private field");
      const valid = await previewRenameWithSession(session, { root, handle: field.handle, newName: "#renamed" });
      expect(valid.safe).toBe(true);
      expect(valid.conflicts).toEqual([]);
      expect(valid.edits.map((edit) => [edit.range.start.line, edit.oldText, edit.newText])).toEqual([
        [2, "#field", "#renamed"],
        [4, "#field", "#renamed"],
        [5, "#field", "#renamed"],
        [7, "#field", "#renamed"],
      ]);
      for (const newName of ["field", "#", "#9bad", "#constructor"]) {
        const invalid = await previewRenameWithSession(session, { root, handle: field.handle, newName });
        expect(invalid.safe).toBe(false);
        expect(invalid.conflicts).toContainEqual(expect.objectContaining({ reason: "invalid_identifier" }));
      }
      const collision = await previewRenameWithSession(session, { root, handle: field.handle, newName: "#taken" });
      expect(collision.safe).toBe(false);
      expect(collision.conflicts).toContainEqual(expect.objectContaining({ reason: "name_collision" }));
      const shadowed = await previewRenameWithSession(session, { root, handle: field.handle, newName: "#fresh" });
      expect(shadowed.safe).toBe(false);
      expect(shadowed.conflicts).toContainEqual(expect.objectContaining({ reason: "shadowing" }));

      const methods = await workspaceSymbolsWithSession(session, { root, query: "#method" });
      const method = methods.symbols.find((symbol) => symbol.location.range.start.line === 4);
      expect(method).toBeDefined();
      if (!method) throw new Error("missing private method");
      const renamedMethod = await previewRenameWithSession(session, { root, handle: method.handle, newName: "#work" });
      expect(renamedMethod.safe).toBe(true);
      expect(renamedMethod.edits.map((edit) => [edit.range.start.line, edit.oldText, edit.newText])).toEqual([
        [4, "#method", "#work"],
        [6, "#method", "#work"],
      ]);
      const invalidMethod = await previewRenameWithSession(session, { root, handle: method.handle, newName: "method" });
      expect(invalidMethod.safe).toBe(false);
      expect(invalidMethod.conflicts).toContainEqual(expect.objectContaining({ reason: "invalid_identifier" }));
      const publicSymbols = await workspaceSymbolsWithSession(session, { root, query: "run" });
      const publicMethod = publicSymbols.symbols.find((symbol) => symbol.location.range.start.line === 6);
      expect(publicMethod).toBeDefined();
      if (!publicMethod) throw new Error("missing public method");
      const invalidPublic = await previewRenameWithSession(session, {
        root,
        handle: publicMethod.handle,
        newName: "#run",
      });
      expect(invalidPublic.safe).toBe(false);
      expect(invalidPublic.conflicts).toContainEqual(expect.objectContaining({ reason: "invalid_identifier" }));
    } finally {
      session.invalidate();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a private rename that captures an enclosing class name", async () => {
    const root = await mkTmpDir("cg-rename-private-outer-");
    const source = [
      "export class Outer {",
      "  #taken = 1;",
      "  make() {",
      "    return class Inner {",
      "      #old = 0;",
      "      read(inner, outer) { return inner.#old + outer.#taken; }",
      "    };",
      "  }",
      "}",
      "",
    ].join("\n");
    await fsp.writeFile(path.join(root, "outer.ts"), source, "utf8");
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    try {
      const symbols = await workspaceSymbolsWithSession(session, { root, query: "#old" });
      const target = symbols.symbols.find((symbol) => symbol.location.range.start.line === 5);
      expect(target).toBeDefined();
      if (!target) throw new Error("missing nested private field");
      const renamed = await previewRenameWithSession(session, { root, handle: target.handle, newName: "#taken" });
      expect(renamed.safe).toBe(false);
      expect(renamed.conflicts).toContainEqual(expect.objectContaining({ reason: "shadowing" }));
    } finally {
      session.invalidate();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    { alias: "@B", use: "B" },
    { alias: "B", use: "@B" },
    { alias: "@B", use: "@B" },
  ])("preserves C# alias $alias and use $use when renaming their target", async ({ alias, use }) => {
    const root = await mkTmpDir("cg-rename-csharp-verbatim-alias-");
    try {
      const consumer = `using ${alias} = N.Target;\nclass Use { ${use} value; }\n`;
      const paths = await writeFixtureFiles(root, {
        "Target.cs": "namespace N;\npublic class Target {}\n",
        "Decoy.cs": "namespace Other;\npublic class Target {}\n",
        "Use.cs": consumer,
      });
      const snapshot = await renameSnapshotForFiles(root, Object.values(paths));
      const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "Target" });
      const target = symbols.symbols.find((symbol) => symbol.location.file === "Target.cs");
      if (!target) throw new Error("Expected the alias target symbol");
      const result = await previewRenameInSnapshot(snapshot, { root, handle: target.handle, newName: "Renamed" });
      expect(result.safe).toBe(true);
      expect(result.unsafeSites).toEqual([]);
      expect(result.edits.map((edit) => [edit.file, edit.range.start.line, edit.oldText, edit.newText])).toEqual([
        ["Target.cs", 2, "Target", "Renamed"],
        ["Use.cs", 1, "Target", "Renamed"],
      ]);
      expect(await fsp.readFile(paths["Use.cs"]!, "utf8")).toBe(consumer);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("renames a Python property with its setter and its reads", async () => {
    const root = await mkTmpDir("cg-rename-python-property-");
    const file = path.join(root, "models.py");
    await fsp.writeFile(
      file,
      [
        "class Counter:",
        "    @property",
        "    def count(self):",
        "        return self._count",
        "    @count.setter",
        "    def count(self, value):",
        "        self._count = value",
        "    def read(self):",
        "        return self.count",
        "",
      ].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    try {
      const symbols = await workspaceSymbolsWithSession(session, { root, query: "count" });
      const getter = symbols.symbols.find(
        (symbol) => symbol.location.file === "models.py" && symbol.location.range.start.line === 3,
      );
      expect(getter).toBeDefined();
      const result = await previewRenameWithSession(session, {
        root,
        handle: getter!.handle,
        newName: "total",
      });
      expect(result.safe).toBe(true);
      expect(result.edits.map((edit) => edit.range.start.line)).toEqual([3, 5, 6, 9]);
    } finally {
      session.invalidate();
    }
  });
  it("keeps getter-local Python rename references complete", async () => {
    const root = await mkTmpDir("cg-rename-python-getter-local-");
    const file = path.join(root, "models.py");
    await fsp.writeFile(
      file,
      [
        "class Counter:",
        "    @property",
        "    def count(self):",
        "        value = self._count",
        "        return value",
      ].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    try {
      const symbols = await workspaceSymbolsWithSession(session, { root, query: "value" });
      const local = symbols.symbols.find(
        (symbol) => symbol.location.file === "models.py" && symbol.location.range.start.line === 4,
      );
      expect(local).toBeDefined();
      const result = await previewRenameWithSession(session, { root, handle: local!.handle, newName: "current" });
      expect(result.safe).toBe(true);
      expect(result.unsafeSites).toEqual([]);
      expect(result.edits.map((edit) => [edit.range.start.line, edit.oldText])).toEqual([
        [4, "value"],
        [5, "value"],
      ]);
    } finally {
      session.invalidate();
    }
  });
  it("renames a Python property from its deleter", async () => {
    const root = await mkTmpDir("cg-rename-python-property-deleter-");
    const file = path.join(root, "models.py");
    await fsp.writeFile(
      file,
      [
        "class Counter:",
        "    @property",
        "    def count(self):",
        "        return self._count",
        "    @count.deleter",
        "    def count(self):",
        "        del self._count",
      ].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    try {
      const symbols = await workspaceSymbolsWithSession(session, { root, query: "count" });
      const deleter = symbols.symbols.find(
        (symbol) => symbol.location.file === "models.py" && symbol.location.range.start.line === 6,
      );
      expect(deleter).toBeDefined();
      const result = await previewRenameWithSession(session, { root, handle: deleter!.handle, newName: "total" });
      expect(result.safe).toBe(true);
      expect(result.edits.map((edit) => edit.range.start.line)).toEqual([3, 5, 6]);
    } finally {
      session.invalidate();
    }
  });

  it("renames a Python instance attribute with its later writes and its reads", async () => {
    const root = await mkTmpDir("cg-rename-python-later-write-");
    const file = path.join(root, "models.py");
    await fsp.writeFile(
      file,
      [
        "class Counter:",
        "    def __init__(self):",
        "        self.count = 0",
        "    def set_later(self):",
        "        self.count = 1",
        "    def read(self):",
        "        return self.count",
        "",
      ].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    try {
      const symbols = await workspaceSymbolsWithSession(session, { root, query: "count" });
      // The first write stands for the attribute, and the later one is a use of it.
      const attributes = symbols.symbols.filter(
        ({ name, location }) => name === "count" && location.file === "models.py",
      );
      expect(attributes.map(({ location }) => location.range.start.line)).toEqual([3]);
      const result = await previewRenameWithSession(session, { root, handle: attributes[0]!.handle, newName: "total" });
      expect(result.edits.map((edit) => [edit.range.start.line, edit.kind])).toEqual([
        [3, "definition"],
        [5, "reference"],
        [7, "reference"],
      ]);
    } finally {
      session.invalidate();
    }
  });
  it("marks a proven implementation that cannot resolve back to a definition unsafe", async () => {
    useTypeScriptEngine("reference collector");
    const root = await mkTmpDir("cg-rename-missing-implementation-");
    const file = path.join(root, "types.php");
    await fsp.writeFile(
      file,
      ["<?php interface Contract { function run(); }", "class Worker implements Contract { function run() {} }"].join(
        "\n",
      ),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const snapshot = await session.loadProject();
    const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "run" });
    const target = symbols.symbols.find((symbol) => symbol.location.range.start.line === 1);
    expect(target).toBeDefined();
    const moduleIndex = snapshot.index.byFile.get(fileIdentityKey(file.replace(/\\/g, "/")));
    expect(moduleIndex).toBeDefined();
    moduleIndex!.locals = moduleIndex!.locals.filter(
      (definition) => definition.localName !== "run" || definition.range.start.line !== 2,
    );

    const result = await previewRenameInSnapshot(snapshot, {
      root,
      handle: target!.handle,
      newName: "execute",
    });

    expect(result.safe).toBe(false);
    expect(result.unsafeSites).toContainEqual(
      expect.objectContaining({
        location: expect.objectContaining({ file: "types.php" }),
        text: "Worker",
        reason: "unresolved_reference",
      }),
    );
    expect(result.omittedCounts.edits).toBeGreaterThan(0);
  });
  it("reports the exact incompatible implementation site that blocks rename safety", async () => {
    const root = await mkTmpDir("cg-rename-ambiguous-implementation-");
    await fsp.writeFile(
      path.join(root, "types.ts"),
      [
        "export abstract class Contract { abstract run(): void }",
        "export class Worker extends Contract { run(): void {} }",
        "export class Incompatible extends Contract { run(value: string): void {} }",
      ].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const snapshot = await session.loadProject();
    const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "run" });
    const target = symbols.symbols.find((symbol) => symbol.location.range.start.line === 1);
    expect(target).toBeDefined();

    const result = await previewRenameInSnapshot(snapshot, {
      root,
      handle: target!.handle,
      newName: "execute",
    });

    const isTied = true;
    expect(result.safe).toBe(isTied);
    if (isTied) {
      // The compiler reports the parameters of the third one before and after.
      expect(result.edits.map((edit) => edit.range.start.line)).toEqual([1, 2, 3]);
      expect(await newTypeErrors(root, result.edits)).toBe(0);
      return;
    }
    expect(result.unsafeSites).toContainEqual(
      expect.objectContaining({
        location: expect.objectContaining({
          file: "types.ts",
          range: expect.objectContaining({ start: expect.objectContaining({ line: 3 }) }),
        }),
        text: "run",
        reason: "ambiguous_target",
      }),
    );
  });

  it("marks collisions and case-only renames unsafe", async () => {
    const { root, serviceFile, session } = await renameFixture();
    await fsp.appendFile(serviceFile, "export const existing = 2;\n");
    session.invalidate();
    const refreshedSymbols = await workspaceSymbolsWithSession(session, { root, query: "service", exportedOnly: true });
    const refreshedTarget = refreshedSymbols.symbols.find((symbol) => symbol.name === "service")!;

    const collision = await previewRenameWithSession(session, {
      root,
      handle: refreshedTarget.handle,
      newName: "existing",
    });
    expect(collision.safe).toBe(false);
    expect(collision.conflicts.some((conflict) => conflict.reason === "name_collision")).toBe(true);

    const caseOnly = await previewRenameWithSession(session, {
      root,
      handle: refreshedTarget.handle,
      newName: "Service",
    });
    expect(caseOnly.safe).toBe(false);
    expect(caseOnly.conflicts.some((conflict) => conflict.reason === "case_only_filesystem_risk")).toBe(true);
  });

  it("checks the Go member namespace consistently in cold, warm, and reopened rename previews", async () => {
    await withBatch3Fixture(
      "cg-go-embedded-rename-",
      {
        "go.mod": "module example.com/embeds\n\ngo 1.22\n",
        "types.go":
          "package embeds\n\ntype Base struct{}\ntype Box[T any] struct{}\ntype GenericBase struct{}\ntype LocalBase struct{}\ntype Tagged struct{}\ntype Opposed struct{}\n",
        "item.go": [
          "package embeds",
          'import "example.com/embeds/store"',
          "type Item struct { Base; X, Extra int }",
          "type Pointer struct { *Base; Extra int }",
          "type Embedded struct { Base; store.Peer }",
          "type WithMethod struct { Base }",
          "type Alias = Base",
          "type Aliased struct { *Alias }",
          "type Generic struct { *Box[int]; Clash int }",
          "type Qualified struct { store.Repo; Count int }",
          "type QualifiedPointer struct { *store.Repo; Count int }",
          "type QualifiedAlias struct { store.SliceAlias; Clash int }",
          "type QualifiedGeneric struct { *store.Generic[int]; Clash int }",
          "type Decoy struct { Box[Base]; Unused int }",
          "type NamedUse struct { Field Base; Unused int }",
          "type Nested struct { Base; Inner struct { Unused int } }",
          "func build() Item { return Item{Base: Base{}, Extra: 1} }",
          "func (Decoy) Mark() int { return 2 }",
          "type GenOwner[T any] struct { GenericBase }",
          "func (g *GenOwner[T]) Mark2() {}",
          "func local() { type L struct { LocalBase; Local int }; _ = L{} }",
        ].join("\n"),
        "method.go": "package embeds\n\nfunc (*WithMethod) Mark() int { return 1 }\nfunc (Aliased) Taken() {}\n",
        "host_linux.go":
          "//go:build linux\n\npackage embeds\n\ntype TaggedHost struct { Tagged }\ntype LiteralHost struct { Opposed }\n",
        "tagged_linux.go": "//go:build linux\n\npackage embeds\n\nfunc (TaggedHost) SameTag() {}\n",
        "host_windows.go":
          "//go:build windows\n\npackage embeds\n\ntype TaggedHost struct { Other int }\nfunc (TaggedHost) WinOnly() {}\n",
        "host_other.go":
          "//go:build !linux\n\npackage embeds\n\ntype LiteralHost struct { Other int }\nfunc (LiteralHost) NotLinux() {}\n",
        "owner.go": "package embeds\n\ntype Owner struct { F int; FieldTaken int }\nfunc (Owner) SameFile() {}\n",
        "peer.go": "package embeds\n\nfunc (Owner) Mark3() {}\n",
        "other.go":
          "package embeds\n\nfunc (*Owner) TakenMethod() {}\ntype Other struct{}\nfunc (Other) Elsewhere() {}\ntype DecoyInterface interface { Elsewhere() }\n",
        "duplicate.go": "package embeds\n\ntype One struct{}\ntype Two struct { One; Duplicate int }\n",
        "store/store.go": [
          "package store",
          "type Repo struct{}",
          "type Peer struct{}",
          "type SliceAlias = []int",
          "type Generic[T any] struct{}",
        ].join("\n"),
        "decoy/item.go": [
          "package decoy",
          "type Base struct{}",
          "type Item struct { Base; Extra int }",
          "type WithMethod struct { Base }",
          "func (*WithMethod) Mark() int { return 2 }",
          "type Owner struct{}",
          "func (Owner) Elsewhere() {}",
        ].join("\n"),
      },
      async ({ root, sources }) => {
        const disk = { cache: "disk", cacheLocation: "project", threads: 1 } as const;
        const observe = async (buildOptions: BuildOptions, warm = false) => {
          const session = createAgentSession({ root, buildOptions });
          try {
            if (warm) {
              await session.loadProject();
              session.invalidate();
            }
            const snapshot = await session.loadProject();
            const preview = async (file: string, line: number, name: string, newName: string) => {
              const result = await workspaceSymbolsInSnapshot(snapshot, { query: name });
              const target = result.symbols.find(
                (symbol) =>
                  symbol.name === name && symbol.location.file === file && symbol.location.range.start.line === line,
              );
              expect(target).toBeDefined();
              return previewRenameInSnapshot(snapshot, { root, handle: target!.handle, newName });
            };
            const forms = [
              [
                "types.go",
                3,
                "Base",
                "Extra",
                [
                  ["item.go", 3],
                  ["item.go", 4],
                ],
              ],
              ["types.go", 3, "Base", "Peer", [["item.go", 5]]],
              ["types.go", 3, "Base", "Mark", [["method.go", 3]]],
              ["item.go", 7, "Alias", "Taken", [["method.go", 4]]],
              ["types.go", 4, "Box", "Clash", [["item.go", 9]]],
              [
                "store/store.go",
                2,
                "Repo",
                "Count",
                [
                  ["item.go", 10],
                  ["item.go", 11],
                ],
              ],
              ["store/store.go", 4, "SliceAlias", "Clash", [["item.go", 12]]],
              ["store/store.go", 5, "Generic", "Clash", [["item.go", 13]]],
              ["item.go", 3, "Extra", "Base", [["item.go", 3]]],
              ["types.go", 5, "GenericBase", "Mark2", [["item.go", 20]]],
              ["types.go", 6, "LocalBase", "Local", [["item.go", 21]]],
              ["types.go", 7, "Tagged", "SameTag", [["tagged_linux.go", 5]]],
              ["types.go", 7, "Tagged", "WinOnly", []],
              ["types.go", 8, "Opposed", "NotLinux", []],
              ["owner.go", 3, "F", "Mark3", [["peer.go", 3]]],
              ["owner.go", 3, "F", "SameFile", [["owner.go", 4]]],
              ["peer.go", 3, "Mark3", "TakenMethod", [["other.go", 3]]],
              ["peer.go", 3, "Mark3", "FieldTaken", [["owner.go", 3]]],
              ["peer.go", 3, "Mark3", "Elsewhere", []],
              ["owner.go", 3, "F", "Elsewhere", []],
              ["duplicate.go", 3, "One", "Duplicate", [["duplicate.go", 4]]],
            ] as const;
            const answers = [];
            for (const [file, line, name, newName, expected] of forms) {
              const { safe, conflicts, edits, unsafeSites } = await preview(file, line, name, newName);
              const isFree = name !== "Mark3";
              expect(safe, `${file}:${line} ${name} -> ${newName}`).toBe(!expected.length && isFree);
              const collisions = conflicts.filter(({ reason }) => reason === "name_collision");
              expect(collisions.map(({ file, location }) => [file, location?.range.start.line]).sort()).toEqual(
                [...expected].sort(),
              );
              for (const { file, location } of collisions) {
                const range = location!.range;
                expect(sources[file]!.slice(range.start.index, range.end.index)).toBe(newName);
              }
              answers.push({ safe, conflicts, edits, unsafeSites });
            }
            const safe = await preview("types.go", 3, "Base", "Unused");
            expect(safe.safe).toBe(true);
            expect(safe.conflicts).toEqual([]);
            const collides = await preview("types.go", 3, "Base", "Extra");
            expect(safe.edits.map(({ file, range, kind }) => ({ file, range, kind }))).toEqual(
              collides.edits.map(({ file, range, kind }) => ({ file, range, kind })),
            );
            expect(safe.edits.map(({ file, range }) => `${file}:${range.start.line}`)).toEqual([
              "item.go:3",
              "item.go:4",
              "item.go:5",
              "item.go:6",
              "item.go:7",
              "item.go:14",
              "item.go:15",
              "item.go:16",
              "item.go:17",
              "item.go:17",
              "types.go:3",
            ]);
            return [
              ...answers,
              { safe: safe.safe, conflicts: safe.conflicts, edits: safe.edits, unsafeSites: safe.unsafeSites },
            ];
          } finally {
            session.invalidate();
          }
        };
        try {
          const cold = await observe({ cache: "off", threads: 1 });
          expect(await observe({ cache: "memory", threads: 1 }, true)).toEqual(cold);
          expect(await observe(disk, true)).toEqual(cold);
          closeDiskCacheDatabase(root, disk);
          clearMemoryCache();
          expect(await observe(disk)).toEqual(cold);
        } finally {
          closeDiskCacheDatabase(root, disk);
        }
      },
    );
  });

  it("keeps a cross-file Go forwarding alias rename unsafe when its embed is not collected", async () => {
    const result = await renameInFixture(
      {
        "go.mod": "module example.com/forwarding\n\ngo 1.22\n",
        "types.go": "package forwarding\n\ntype Base struct{}\ntype Alias = Base\n",
        "wrapper.go": "package forwarding\n\ntype Wrapper struct { *Alias; Occupied int }\n",
      },
      { file: "types.go", name: "Alias" },
      "Occupied",
    );
    expect(result.safe).toBe(false);
    const reasons = [...result.unsafeSites, ...result.conflicts].map(({ reason }) => reason);
    const files = result.edits.map((edit) => edit.file);
    // Whoever knows the embedded field sees that `Occupied` is taken beside it.
    const expected = { reason: "name_collision", files: ["types.go", "wrapper.go"] };
    expect(reasons).toContain(expected.reason);
    expect(files).toEqual(expected.files);
  });

  it.each(["service.ts", "consumer.ts"])("cannot report safe after live source drift in %s", async (file) => {
    const { root, session, target } = await renameFixture();
    await fsp.writeFile(path.join(root, file), "export function changed(): number { return 1; }\n");
    const result = await previewRenameWithSession(session, {
      root,
      handle: target.handle,
      newName: "renamedService",
    });
    expect(result.safe).toBe(false);
    expect(result.freshness.state).toBe("stale");
    expect(result.unsafeSites.some((site) => site.reason === "unresolved_reference")).toBe(true);
    expect(result.edits.some((edit) => edit.file === file)).toBe(false);
  });

  it("forces unsafe output when the semantic reference set exceeds the edit limit", async () => {
    const { root, session, target } = await renameFixture();
    const result = await previewRenameWithSession(session, {
      root,
      handle: target.handle,
      newName: "renamedService",
      maxEdits: 1,
    });
    expect(result.safe).toBe(false);
    expect(result.omittedCounts.edits).toBeGreaterThan(0);
    expect(result.unsafeSites.some((site) => site.reason === "limit_exceeded")).toBe(true);
  });

  it("marks partial target-reference coverage unsafe", async () => {
    const { root, session, target } = await renameFixture();
    const findRenameReferences = navigationModule.findRenameReferences;
    const referenceSpy = vi.spyOn(navigationModule, "findRenameReferences").mockImplementation(async (...args) => {
      const result = await findRenameReferences(...args);
      return result.status === "ok"
        ? {
            ...result,
            referenceCoverage: {
              scope: "indexed_candidates",
              state: "partial",
              reasons: ["parser_degraded"],
            },
          }
        : result;
    });
    try {
      const result = await previewRenameWithSession(session, {
        root,
        handle: target.handle,
        newName: "renamedService",
      });

      expect(result.safe).toBe(false);
      expect(result.unsafeSites).toContainEqual(
        expect.objectContaining({
          reason: "unresolved_reference",
          provenance: expect.objectContaining({ reason: expect.stringContaining("parser_degraded") }),
        }),
      );
    } finally {
      referenceSpy.mockRestore();
    }
  });

  it("marks partial implementation-member coverage unsafe", async () => {
    useTypeScriptEngine("reference collector");
    const root = await mkTmpDir("cg-rename-partial-implementation-");
    await fsp.writeFile(
      path.join(root, "types.php"),
      ["<?php interface Contract { function run(); }", "class Worker implements Contract { function run() {} }"].join(
        "\n",
      ),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const snapshot = await session.loadProject();
    const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "run" });
    const target = symbols.symbols.find((symbol) => symbol.location.range.start.line === 1);
    expect(target).toBeDefined();
    const findRenameReferences = navigationModule.findRenameReferences;
    const referenceSpy = vi
      .spyOn(navigationModule, "findRenameReferences")
      .mockImplementation(async (index, def, options) => {
        const result = await findRenameReferences(index, def, options);
        if (result.status !== "ok" || def.range.start.line !== 2) return result;
        return {
          ...result,
          referenceCoverage: {
            scope: "indexed_candidates",
            state: "partial",
            reasons: ["unresolved_import"],
          },
        };
      });
    try {
      const result = await previewRenameInSnapshot(snapshot, {
        root,
        handle: target!.handle,
        newName: "execute",
      });

      expect(result.safe).toBe(false);
      expect(result.unsafeSites).toContainEqual(
        expect.objectContaining({
          reason: "unresolved_reference",
          provenance: expect.objectContaining({ reason: expect.stringContaining("unresolved_import") }),
        }),
      );
    } finally {
      referenceSpy.mockRestore();
    }
  });

  it("adds bounded heuristic comment and string candidates only when requested", async () => {
    const { root, session, target } = await renameFixture();
    const defaultResult = await previewRenameWithSession(session, {
      root,
      handle: target.handle,
      newName: "renamedService",
    });
    expect(defaultResult.edits.some((edit) => edit.kind === "comment" || edit.kind === "string")).toBe(false);

    const optInResult = await previewRenameWithSession(session, {
      root,
      handle: target.handle,
      newName: "renamedService",
      includeComments: true,
      includeStrings: true,
    });
    expect(optInResult.safe).toBe(true);
    expect(optInResult.edits.filter((edit) => edit.kind === "comment")).toHaveLength(1);
    expect(optInResult.edits.filter((edit) => edit.kind === "string")).toHaveLength(1);
    expect(
      optInResult.edits.some(
        (edit) => edit.kind === "string" && edit.file === "consumer.ts" && edit.range.start.line === 9,
      ),
    ).toBe(false);
    expect(
      optInResult.edits
        .filter((edit) => edit.kind === "comment" || edit.kind === "string")
        .every((edit) => edit.provenance.capability === "heuristic" && edit.provenance.confidence === "low"),
    ).toBe(true);
  });

  it("renames an imported symbol without changing an explicit local alias", async () => {
    const root = await mkTmpDir("cg-rename-alias-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function service(): number { return 1; }\n");
    await fsp.writeFile(
      path.join(root, "consumer.ts"),
      'import { service as localService } from "./service.js";\nexport const value = localService();\n',
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "service", exportedOnly: true });
    const result = await previewRenameWithSession(session, {
      root,
      handle: symbols.symbols[0]!.handle,
      newName: "renamedService",
    });
    expect(result.safe).toBe(true);
    // The import's source-side token is edited exactly once with the import edit kind; the local
    // alias declaration and its `localService()` use are untouched.
    expect(result.edits.map((edit) => [edit.file, edit.oldText, edit.kind])).toEqual([
      ["consumer.ts", "service", "import"],
      ["service.ts", "service", "definition"],
    ]);
    expect(result.edits.some((edit) => edit.oldText === "localService")).toBe(false);
  });
  it("renames namespace-member uses through named namespace imports", async () => {
    const root = await mkTmpDir("cg-rename-namespace-member-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function value(): number { return 1; }\n");
    await fsp.writeFile(path.join(root, "barrel.ts"), 'export * as group from "./service.js";\n');
    await fsp.writeFile(
      path.join(root, "consumer.ts"),
      [
        'import { group } from "./barrel.js";',
        "group.value();",
        'import { group as value } from "./barrel.js";',
        "value.value();",
        "",
      ].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "value", exportedOnly: true });
    const target = symbols.symbols.find((symbol) => symbol.name === "value");
    expect(target).toBeDefined();
    const result = await previewRenameWithSession(session, {
      root,
      handle: target!.handle,
      newName: "renamedValue",
    });

    expectProvenRename(result);
    expect(
      result.edits
        .filter((edit) => edit.file === "consumer.ts" && edit.kind === "reference")
        .map((edit) => [edit.range.start.line, edit.oldText, edit.newText]),
    ).toEqual([
      [2, "value", "renamedValue"],
      [4, "value", "renamedValue"],
    ]);
    expect(result.edits.some((edit) => edit.file === "consumer.ts" && edit.kind === "import")).toBe(false);
    expect(await typeErrorsAfter(root, [])).toEqual([]);
    expect(await typeErrorsAfter(root, result.edits)).toEqual([]);
  });
  it("marks namespace-member rename unsafe when a sibling export path preserves an alias", async () => {
    const root = await mkTmpDir("cg-rename-explicit-export-alias-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function value(): number { return 1; }\n");
    await fsp.writeFile(path.join(root, "alias.ts"), 'export { value as value } from "./service.js";\n');
    await fsp.writeFile(path.join(root, "barrel.ts"), 'export * as group from "./alias.js";\n');
    await fsp.writeFile(path.join(root, "plain.ts"), 'export * as plain from "./service.js";\n');
    await fsp.writeFile(
      path.join(root, "consumer.ts"),
      [
        'import { group } from "./barrel.js";',
        "group.value();",
        'import { plain } from "./plain.js";',
        "plain.value();",
      ].join("\n") + "\n",
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "value", exportedOnly: true });
    const target = symbols.symbols.find(
      (symbol) => symbol.name === "value" && symbol.location.file.endsWith("service.ts"),
    );
    expect(target).toBeDefined();
    const result = await previewRenameWithSession(session, { root, handle: target!.handle, newName: "renamedValue" });

    // `group.value()` goes through the alias, which keeps the public name.
    expect(result.safe).toBe(true);
    expect(result.unsafeSites).toEqual([]);
    expect(result.edits.map(({ file, range, oldText, newText }) => [file, range.start.line, oldText, newText])).toEqual(
      [
        ["alias.ts", 1, "value", "renamedValue"],
        ["consumer.ts", 4, "value", "renamedValue"],
        ["service.ts", 1, "value", "renamedValue"],
      ],
    );
    expect(await typeErrorsAfter(root, [])).toEqual([]);
    expect(await typeErrorsAfter(root, result.edits)).toEqual([]);
  });
  it("preserves a differently spelled export alias behind export-star", async () => {
    const root = await mkTmpDir("cg-rename-star-export-alias-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function value(): number { return 1; }\n");
    await fsp.writeFile(path.join(root, "forward.ts"), 'export * from "./service.js";\n');
    await fsp.writeFile(path.join(root, "alias.ts"), 'export { value as publicValue } from "./forward.js";\n');
    await fsp.writeFile(path.join(root, "barrel.ts"), 'export * as group from "./alias.js";\n');
    await fsp.writeFile(
      path.join(root, "consumer.ts"),
      ['import { group } from "./barrel.js";', "group.publicValue();", ""].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "value", exportedOnly: true });
    const target = symbols.symbols.find(
      (symbol) => symbol.name === "value" && symbol.location.file.endsWith("service.ts"),
    );
    expect(target).toBeDefined();
    const result = await previewRenameWithSession(session, { root, handle: target!.handle, newName: "renamedValue" });

    expect(result.safe).toBe(true);
    expect(result.unsafeSites).toEqual([]);
    expect(result.edits.map(({ file, oldText, newText }) => [file, oldText, newText])).toEqual([
      ["alias.ts", "value", "renamedValue"],
      ["service.ts", "value", "renamedValue"],
    ]);
    expect(await typeErrorsAfter(root, [])).toEqual([]);
    expect(await typeErrorsAfter(root, result.edits)).toEqual([]);
  });
  it.each([
    {
      name: "a Vue script block",
      usesComponent: true,
      files: {
        "panel.vue": '<script lang="ts">\nexport { value as value } from "./service.js";\n</script>\n',
        "barrel.ts": 'export * as group from "./panel.vue";\n',
      },
    },
    {
      name: "a Svelte module script",
      usesComponent: true,
      files: {
        "panel.svelte": '<script context="module">\nexport { value as value } from "./service.js";\n</script>\n',
        "barrel.ts": 'export * as group from "./panel.svelte";\n',
      },
    },
    {
      name: "export-star forwarding",
      files: {
        "forward.ts": 'export * from "./alias.js";\n',
        "barrel.ts": 'export * as group from "./forward.js";\n',
      },
    },
    {
      name: "named namespace forwarding",
      files: {
        "base.ts": 'export * as group from "./alias.js";\n',
        "barrel.ts": 'export { group } from "./base.js";\n',
      },
    },
    {
      name: "named namespace forwarding of an export-star",
      files: {
        "forward.ts": 'export * from "./alias.js";\n',
        "base.ts": 'export * as group from "./forward.js";\n',
        "barrel.ts": 'export { group } from "./base.js";\n',
      },
    },
    {
      name: "a namespace import of a forwarding barrel",
      files: {
        "forward.ts": 'export * from "./alias.js";\n',
        "barrel.ts": 'export * as group from "./forward.js";\n',
        "consumer.ts": 'import * as everything from "./barrel.js";\neverything.group.value();\n',
      },
    },
  ])(
    "marks namespace-member rename unsafe when an explicit alias is behind $name",
    async ({ files, usesComponent }) => {
      const root = await mkTmpDir("cg-rename-forwarded-export-alias-");
      await fsp.writeFile(path.join(root, "service.ts"), "export function value(): number { return 1; }\n");
      await fsp.writeFile(path.join(root, "alias.ts"), 'export { value as value } from "./service.js";\n');
      const consumer = ['import { group } from "./barrel.js";', "group.value();", ""].join("\n");
      for (const [name, source] of Object.entries({ "consumer.ts": consumer, ...files })) {
        await fsp.writeFile(path.join(root, name), source);
      }
      const session = createAgentSession({ root, freshness: { policy: "check" } });
      const symbols = await workspaceSymbolsWithSession(session, { root, query: "value", exportedOnly: true });
      const target = symbols.symbols.find(
        (symbol) => symbol.name === "value" && symbol.location.file.endsWith("service.ts"),
      );
      expect(target).toBeDefined();
      const result = await previewRenameWithSession(session, { root, handle: target!.handle, newName: "renamedValue" });

      // The public export stays `value`, so `group.value()` must not become `group.renamedValue()`.
      expect(result.safe).toBe(true);
      expect(result.edits.some((edit) => edit.file === "consumer.ts" && edit.newText === "renamedValue")).toBe(false);
      if (!usesComponent) {
        expect(await typeErrorsAfter(root, [])).toEqual([]);
        expect(await typeErrorsAfter(root, result.edits)).toEqual([]);
      }
    },
  );
  it("renames namespace-member uses through export-star forwarding when no export path is aliased", async () => {
    const root = await mkTmpDir("cg-rename-forwarded-plain-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function value(): number { return 1; }\n");
    await fsp.writeFile(path.join(root, "forward.ts"), 'export * from "./service.js";\n');
    await fsp.writeFile(path.join(root, "barrel.ts"), 'export * as group from "./forward.js";\n');
    await fsp.writeFile(
      path.join(root, "consumer.ts"),
      ['import { group } from "./barrel.js";', "group.value();", ""].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "value", exportedOnly: true });
    const target = symbols.symbols.find(
      (symbol) => symbol.name === "value" && symbol.location.file.endsWith("service.ts"),
    );
    expect(target).toBeDefined();
    const result = await previewRenameWithSession(session, { root, handle: target!.handle, newName: "renamedValue" });

    expect(result.safe).toBe(true);
    expect(result.edits).toContainEqual(
      expect.objectContaining({ file: "consumer.ts", oldText: "value", newText: "renamedValue", kind: "reference" }),
    );
  });
  it("renames namespace-member uses when every export path is unaliased", async () => {
    const root = await mkTmpDir("cg-rename-plain-namespace-member-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function value(): number { return 1; }\n");
    await fsp.writeFile(path.join(root, "barrel.ts"), 'export * as group from "./service.js";\n');
    await fsp.writeFile(
      path.join(root, "consumer.ts"),
      ['import { group } from "./barrel.js";', "group.value();", ""].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "value", exportedOnly: true });
    const target = symbols.symbols.find(
      (symbol) => symbol.name === "value" && symbol.location.file.endsWith("service.ts"),
    );
    expect(target).toBeDefined();
    const result = await previewRenameWithSession(session, { root, handle: target!.handle, newName: "renamedValue" });

    expect(result.safe).toBe(true);
    expect(result.edits).toContainEqual(
      expect.objectContaining({ file: "consumer.ts", oldText: "value", newText: "renamedValue", kind: "reference" }),
    );
  });
  it("does not edit namespace imports whose exported name matches the renamed member", async () => {
    const root = await mkTmpDir("cg-rename-namespace-name-match-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function value(): number { return 1; }\n");
    await fsp.writeFile(path.join(root, "barrel.ts"), 'export * as value from "./service.js";\n');
    await fsp.writeFile(
      path.join(root, "consumer.ts"),
      [
        'import { value as ns } from "./barrel.js";',
        "ns.value();",
        'import { value } from "./barrel.js";',
        "value.value();",
        "",
      ].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "value", exportedOnly: true });
    const target = symbols.symbols.find(
      (symbol) => symbol.name === "value" && symbol.location.file.endsWith("service.ts"),
    );
    expect(target).toBeDefined();
    const result = await previewRenameWithSession(session, { root, handle: target!.handle, newName: "renamedValue" });

    expectProvenRename(result);
    expect(
      result.edits
        .filter((edit) => edit.file === "consumer.ts" && edit.kind === "reference")
        .map((edit) => [edit.range.start.line, edit.oldText, edit.newText]),
    ).toEqual([
      [2, "value", "renamedValue"],
      [4, "value", "renamedValue"],
    ]);
    expect(result.edits.some((edit) => edit.file === "consumer.ts" && edit.kind === "import")).toBe(false);
    expect(await typeErrorsAfter(root, [])).toEqual([]);
    expect(await typeErrorsAfter(root, result.edits)).toEqual([]);
  });
  it("does not report namespace-member bindings as renamed import collisions", async () => {
    const root = await mkTmpDir("cg-rename-namespace-import-conflict-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function value(): number { return 1; }\n");
    await fsp.writeFile(path.join(root, "barrel.ts"), 'export * as group from "./service.js";\n');
    await fsp.writeFile(
      path.join(root, "consumer.ts"),
      ['import { group as value } from "./barrel.js";', "const renamedValue = 0;", "value.value();", ""].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "value", exportedOnly: true });
    const target = symbols.symbols.find(
      (symbol) => symbol.name === "value" && symbol.location.file.endsWith("service.ts"),
    );
    expect(target).toBeDefined();
    const result = await previewRenameWithSession(session, { root, handle: target!.handle, newName: "renamedValue" });

    expectProvenRename(result);
    expect(result.conflicts).toEqual([]);
    expect(
      result.edits
        .filter((edit) => edit.file === "consumer.ts")
        .map((edit) => [edit.file, edit.oldText, edit.newText, edit.kind]),
    ).toEqual([["consumer.ts", "value", "renamedValue", "reference"]]);
    expect(await typeErrorsAfter(root, [])).toEqual([]);
    expect(await typeErrorsAfter(root, result.edits)).toEqual([]);
  });

  it("does not charge preserved alias sites against the edit limit", async () => {
    const root = await mkTmpDir("cg-rename-alias-bound-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function service(): number { return 1; }\n");
    await fsp.writeFile(
      path.join(root, "consumer.ts"),
      'import { service as localService } from "./service.js";\nexport const value = localService();\n',
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "service", exportedOnly: true });

    const result = await previewRenameWithSession(session, {
      root,
      handle: symbols.symbols[0]!.handle,
      newName: "renamedService",
      maxEdits: 2,
    });

    expect(result.safe).toBe(true);
    expect(result.omittedCounts.edits).toBe(0);
    expect(result.unsafeSites.some((site) => site.reason === "limit_exceeded")).toBe(false);
    expect(result.edits.map((edit) => [edit.file, edit.oldText, edit.kind])).toEqual([
      ["consumer.ts", "service", "import"],
      ["service.ts", "service", "definition"],
    ]);
  });

  it("preserves an explicit local alias that spells the same as its imported symbol", async () => {
    const root = await mkTmpDir("cg-rename-same-alias-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function service(): number { return 1; }\n");
    await fsp.writeFile(
      path.join(root, "consumer.ts"),
      'import { service as service } from "./service.js";\nexport const value = service();\n',
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "service", exportedOnly: true });
    const result = await previewRenameWithSession(session, {
      root,
      handle: symbols.symbols[0]!.handle,
      newName: "renamedService",
    });
    expect(result.safe).toBe(true);
    expect(result.edits.map((edit) => [edit.file, edit.range.start.line, edit.range.start.column, edit.kind])).toEqual([
      ["consumer.ts", 1, 10, "import"],
      ["service.ts", 1, 17, "definition"],
    ]);
  });

  it("renames an unused aliased import's source token without touching the unused local alias", async () => {
    const root = await mkTmpDir("cg-rename-unused-alias-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function service(): number { return 1; }\n");
    await fsp.writeFile(
      path.join(root, "consumer.ts"),
      'import { service as localService } from "./service.js";\nexport const unrelated = 1;\n',
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "service", exportedOnly: true });
    const result = await previewRenameWithSession(session, {
      root,
      handle: symbols.symbols[0]!.handle,
      newName: "renamedService",
    });
    expect(result.safe).toBe(true);
    const consumerEdits = result.edits.filter((edit) => edit.file === "consumer.ts");
    expect(consumerEdits).toHaveLength(1);
    expect(consumerEdits[0]).toMatchObject({ oldText: "service", newText: "renamedService" });
    expect(result.edits.some((edit) => edit.oldText === "localService")).toBe(false);
  });

  it("dedupes an unaliased named import to a single rename edit", async () => {
    const root = await mkTmpDir("cg-rename-unaliased-dedup-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function service(): number { return 1; }\n");
    await fsp.writeFile(
      path.join(root, "consumer.ts"),
      'import { service } from "./service.js";\nexport const value = service();\n',
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "service", exportedOnly: true });
    const result = await previewRenameWithSession(session, {
      root,
      handle: symbols.symbols[0]!.handle,
      newName: "renamedService",
    });
    expect(result.safe).toBe(true);
    // The import declaration's source token and the `service()` use resolve to the same
    // unaliased binding; each site is edited exactly once, with no duplicate candidate from
    // both the reference list and the legacy text-scan fallback.
    const consumerImportEdits = result.edits.filter(
      (edit) => edit.file === "consumer.ts" && edit.range.start.line === 1,
    );
    expect(consumerImportEdits).toHaveLength(1);
  });

  it("includes proven interface member implementations but excludes unrelated same-named methods", async () => {
    const root = await mkTmpDir("cg-rename-interface-");
    await fsp.writeFile(
      path.join(root, "service.ts"),
      [
        "export interface Service { run(): void }",
        "export class Worker implements Service { run(): void {} }",
        "export class Unrelated { run(): void {} }",
      ].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "run" });
    const interfaceMethod = symbols.symbols.find((symbol) => symbol.location.range.start.line === 1);
    expect(interfaceMethod).toBeDefined();
    const result = await previewRenameWithSession(session, {
      root,
      handle: interfaceMethod!.handle,
      newName: "execute",
    });
    expect(result.safe).toBe(false);
    expect(result.edits.filter((edit) => edit.kind === "definition").map((edit) => edit.range.start.line)).toEqual([
      1, 2,
    ]);
    expect(result.edits.some((edit) => edit.range.start.line === 3)).toBe(false);
    expect(await typeErrorsAfter(root, result.edits)).toEqual([]);
  });

  it("gives the key of a pattern on a whole module the new name, and never the variable", async () => {
    const result = await renameInFixture(
      {
        "a.js": "export const fire = () => 2;\n",
        "b.js": 'import * as lib from "./a.js";\nconst { fire } = lib;\nfire();\n',
      },
      { file: "a.js", name: "fire" },
      "shoot",
    );
    // The TypeScript engine does not see what the pattern takes.
    const pattern = ["b.js:2 shoot: fire"];
    expect(result.edits.map((edit) => `${edit.file}:${edit.range.start.line} ${edit.newText}`)).toEqual([
      "a.js:1 shoot",
      ...pattern,
    ]);
  });

  it("keeps a rename unsafe when a proven implementation does not cover an anonymous implementation", async () => {
    const result = await renameInFixture(
      {
        "service.ts": [
          "export interface Service { run(): void }",
          "export class Worker implements Service { run(): void {} }",
          "export const another: Service = { run() {} };",
        ].join("\n"),
      },
      { file: "service.ts", line: 1, name: "run" },
      "execute",
    );
    const isFollowed = true;
    expect(result.safe).toBe(isFollowed);
    if (!isFollowed) {
      expect(result.unsafeSites).toContainEqual(
        expect.objectContaining({
          reason: "unresolved_reference",
          provenance: expect.objectContaining({ reason: expect.stringContaining("strategy_unavailable") }),
        }),
      );
    }
    expect(result.edits.map(({ kind, range }) => [kind, range.start.line])).toEqual([
      ["definition", 1],
      ["definition", 2],
      ...(isFollowed ? [["reference", 3]] : []),
    ]);
  });

  it("rejects an interface member rename that collides in an implementation", async () => {
    const root = await mkTmpDir("cg-rename-interface-collision-");
    await fsp.writeFile(
      path.join(root, "service.ts"),
      [
        "export interface Service { run(): void }",
        "export class Worker implements Service { run(): void {}; execute(): void {} }",
      ].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "run" });
    const interfaceMethod = symbols.symbols.find((symbol) => symbol.location.range.start.line === 1);
    expect(interfaceMethod).toBeDefined();

    const result = await previewRenameWithSession(session, {
      root,
      handle: interfaceMethod!.handle,
      newName: "execute",
    });

    expect(result.safe).toBe(false);
    expect(result.conflicts).toContainEqual(expect.objectContaining({ reason: "name_collision" }));
  });

  it("rejects a barrel re-export rename that duplicates another exported name", async () => {
    const root = await mkTmpDir("cg-rename-barrel-collision-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function service(): void {}\n");
    await fsp.writeFile(path.join(root, "other.ts"), "export function other(): void {}\n");
    await fsp.writeFile(
      path.join(root, "index.ts"),
      ['export { service } from "./service.js";', 'export { other as execute } from "./other.js";', ""].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "service" });
    const target = symbols.symbols.find((symbol) => symbol.name === "service");
    expect(target).toBeDefined();

    const result = await previewRenameWithSession(session, {
      root,
      handle: target!.handle,
      newName: "execute",
    });

    expect(result.safe).toBe(false);
    expect(result.conflicts).toContainEqual(expect.objectContaining({ file: "index.ts", reason: "duplicate_export" }));
  });

  it("rejects invalid identifiers before claiming safety", async () => {
    const { root, session, target } = await renameFixture();
    const result = await previewRenameWithSession(session, {
      root,
      handle: target.handle,
      newName: "not/a/name",
    });
    expect(result.safe).toBe(false);
    expect(result.conflicts).toContainEqual(expect.objectContaining({ reason: "invalid_identifier" }));
  });

  it("accepts a valid non-ASCII identifier without weakening exact edit checks", async () => {
    const { root, session, target } = await renameFixture();
    const result = await previewRenameWithSession(session, {
      root,
      handle: target.handle,
      newName: "servicio\u00c9",
    });

    expect(result.safe).toBe(true);
    expect(result.conflicts).toEqual([]);
    expect(result.edits.every((edit) => edit.newText === "servicio\u00c9")).toBe(true);
  });

  it("renames proven re-export sites and downstream imports", async () => {
    const root = await mkTmpDir("cg-rename-reexport-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function service(): number { return 1; }\n");
    await fsp.writeFile(path.join(root, "index.ts"), 'export { service } from "./service.js";\n');
    await fsp.writeFile(
      path.join(root, "consumer.ts"),
      'import { service } from "./index.js";\nexport const value = service();\n',
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "service" });
    const target = symbols.symbols.find((symbol) => symbol.name === "service" && symbol.location.file === "service.ts");
    expect(target).toBeDefined();

    const result = await previewRenameWithSession(session, {
      root,
      handle: target!.handle,
      newName: "renamedService",
    });

    expect(result.safe).toBe(true);
    // The barrel-resolved imported-name reference keeps the import edit kind alongside the
    // actual `service()` use.
    expect(result.edits.map((edit) => [edit.file, edit.oldText, edit.kind])).toEqual([
      ["consumer.ts", "service", "import"],
      ["consumer.ts", "service", "reference"],
      ["index.ts", "service", "export"],
      ["service.ts", "service", "definition"],
    ]);
  });
  it("reports a duplicate export when the requested name is already re-exported", async () => {
    const root = await mkTmpDir("cg-rename-duplicate-reexport-");
    await fsp.writeFile(path.join(root, "other.ts"), "export function other(): number { return 2; }\n");
    await fsp.writeFile(
      path.join(root, "service.ts"),
      ["export function service(): number { return 1; }", 'export { other as renamedService } from "./other.js";'].join(
        "\n",
      ),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "service" });
    const target = symbols.symbols.find((symbol) => symbol.location.file === "service.ts");
    expect(target).toBeDefined();

    const result = await previewRenameWithSession(session, {
      root,
      handle: target!.handle,
      newName: "renamedService",
    });

    expect(result.safe).toBe(false);
    expect(result.conflicts).toContainEqual(
      expect.objectContaining({ file: "service.ts", reason: "duplicate_export" }),
    );
  });

  it("preserves explicit re-export aliases while renaming the proven source name", async () => {
    const root = await mkTmpDir("cg-rename-reexport-alias-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function service(): number { return 1; }\n");
    await fsp.writeFile(path.join(root, "other.ts"), "export function other(): number { return 2; }\n");
    await fsp.writeFile(
      path.join(root, "index.ts"),
      [
        'export { service as publicService } from "./service.js";',
        'export { other as renamedService } from "./other.js";',
        "",
      ].join("\n"),
    );
    await fsp.writeFile(
      path.join(root, "consumer.ts"),
      'import { publicService } from "./index.js";\nexport const value = publicService();\n',
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "service" });
    const target = symbols.symbols.find((symbol) => symbol.location.file === "service.ts");
    expect(target).toBeDefined();

    const result = await previewRenameWithSession(session, {
      root,
      handle: target!.handle,
      newName: "renamedService",
    });

    expect(result.safe).toBe(true);
    expect(result.edits.map((edit) => [edit.file, edit.oldText, edit.kind])).toEqual([
      ["index.ts", "service", "export"],
      ["service.ts", "service", "definition"],
    ]);
  });

  it("classifies local export-list edits as exports", async () => {
    const root = await mkTmpDir("cg-rename-local-export-");
    await fsp.writeFile(
      path.join(root, "service.ts"),
      "function service(): number { return 1; }\nexport { service };\n",
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "service" });
    const target = symbols.symbols.find((symbol) => symbol.name === "service");
    expect(target).toBeDefined();

    const result = await previewRenameWithSession(session, {
      root,
      handle: target!.handle,
      newName: "renamedService",
    });

    expect(result.safe).toBe(true);
    expect(result.edits.map((edit) => [edit.range.start.line, edit.kind])).toEqual([
      [1, "definition"],
      [2, "export"],
    ]);
  });

  it("reports a consumer binding collision for an implicit import rename", async () => {
    const { root, consumerFile, session } = await renameFixture();
    await fsp.appendFile(consumerFile, "\nexport const renamedService = 2;\n");
    session.invalidate();
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "service", exportedOnly: true });
    const refreshedTarget = symbols.symbols.find((symbol) => symbol.name === "service");
    expect(refreshedTarget).toBeDefined();

    const result = await previewRenameWithSession(session, {
      root,
      handle: refreshedTarget!.handle,
      newName: "renamedService",
    });

    expect(result.safe).toBe(false);
    expect(result.conflicts).toContainEqual(expect.objectContaining({ file: "consumer.ts", reason: "shadowing" }));
  });

  it("suppresses filename suggestions that collide with an existing destination", async () => {
    const root = await mkTmpDir("cg-rename-filename-");
    await fsp.writeFile(path.join(root, "Service.ts"), "export class Service {}\n");
    await fsp.writeFile(path.join(root, "helper.ts"), "export function helper(): void {}\n");
    await fsp.writeFile(path.join(root, "worker.ts"), "export class ExistingWorker {}\n");
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const typeSymbols = await workspaceSymbolsWithSession(session, { root, query: "Service" });
    const functionSymbols = await workspaceSymbolsWithSession(session, { root, query: "helper" });

    const typeResult = await previewRenameWithSession(session, {
      root,
      handle: typeSymbols.symbols[0]!.handle,
      newName: "Worker",
      includeFilenames: true,
    });
    const functionResult = await previewRenameWithSession(session, {
      root,
      handle: functionSymbols.symbols[0]!.handle,
      newName: "renamedHelper",
      includeFilenames: true,
    });

    expect(typeResult.filenameSuggestions).toEqual([]);
    expect(functionResult.filenameSuggestions).toEqual([]);
  });

  it("blocks generated files and handles deleted indexed files without crashing", async () => {
    const root = await mkTmpDir("cg-rename-boundaries-");
    const generatedFile = path.join(root, "api.generated.ts");
    const consumerFile = path.join(root, "consumer.ts");
    await fsp.writeFile(generatedFile, "export function service(): number { return 1; }\n");
    await fsp.writeFile(
      consumerFile,
      'import { service } from "./api.generated.js";\nexport const value = service();\n',
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "service" });
    const target = symbols.symbols.find((symbol) => symbol.location.file === "api.generated.ts");
    expect(target).toBeDefined();

    const generated = await previewRenameWithSession(session, {
      root,
      handle: target!.handle,
      newName: "renamedService",
    });
    expect(generated.safe).toBe(false);
    expect(generated.unsafeSites).toContainEqual(expect.objectContaining({ reason: "generated_file" }));

    await fsp.rm(consumerFile);
    const deleted = await previewRenameWithSession(session, {
      root,
      handle: target!.handle,
      newName: "renamedService",
    });
    expect(deleted.safe).toBe(false);
    expect(deleted.unsafeSites.some((site) => site.reason === "unresolved_reference")).toBe(true);
  });

  it("reports a verified file replacement as an unresolved reference", async () => {
    const { root, serviceFile, session, target } = await renameFixture();
    const replacement = path.join(root, "replacement.ts");
    await fsp.writeFile(replacement, "export function service(): number { return 2; }\n");
    let swapped = false;
    setAfterConfinedPathVerifiedForTests(async (realPath) => {
      if (swapped || path.resolve(realPath) !== path.resolve(serviceFile)) return;
      swapped = true;
      await fsp.rename(replacement, serviceFile);
    });

    try {
      const result = await previewRenameWithSession(session, {
        root,
        handle: target.handle,
        newName: "renamedService",
      });

      expect(result.safe).toBe(false);
      expect(result.unsafeSites).toContainEqual(
        expect.objectContaining({
          reason: "unresolved_reference",
          provenance: expect.objectContaining({
            reason: expect.stringMatching(/changed between verification and open/i),
          }),
        }),
      );
      expect(result.unsafeSites).not.toContainEqual(expect.objectContaining({ reason: "outside_root" }));
    } finally {
      setAfterConfinedPathVerifiedForTests(undefined);
    }
  });

  it("rejects source symlinks that resolve outside the project root during indexing", async (context) => {
    const root = await mkTmpDir("cg-rename-root-");
    const outsideRoot = await mkTmpDir("cg-rename-outside-");
    const outsideFile = path.join(outsideRoot, "service.ts");
    await fsp.writeFile(outsideFile, "export function service(): number { return 1; }\n");
    const aliasFile = path.join(root, "service.ts");
    if (!(await tryCreateFileSymlink(outsideFile, aliasFile))) {
      context.skip();
      return;
    }

    await expect(renameSnapshotForFiles(root, [aliasFile])).rejects.toThrow("Index file is outside project root");
  });

  it("does not propose renaming unread wildcard calls or callable-reference inputs", async () => {
    useTypeScriptEngine("a JVM package with a file that nobody could read");
    const root = await mkTmpDir("cg-rename-unread-wildcards-");
    const sources = jvmIncompleteWildcardSources();
    await writeFixtureFiles(root, sources);
    const session = createAgentSession({
      root,
      buildOptions: { cache: "off", threads: 1 },
      freshness: { policy: "check" },
    });
    try {
      for (const [file, name, consumer] of [
        ["big/Small.kt", "select", "app/BigUse.kt"],
        ["gap/Small.kt", "select", "app/GapUse.kt"],
        ["big/Small.kt", "Service", "app/BigUse.kt"],
        ["gap/Small.kt", "Service", "app/GapUse.kt"],
      ] as const) {
        const symbols = await workspaceSymbolsWithSession(session, { root, query: name });
        const target = symbols.symbols.find((symbol) => symbol.name === name && symbol.location.file === file);
        expect(target, file).toBeDefined();
        const result = await previewRenameWithSession(session, {
          root,
          handle: target!.handle,
          newName: `renamed${name}`,
        });
        expect(result.safe, `${file}::${name}`).toBe(false);
        const sites = result.edits
          .filter((edit) => edit.file === consumer)
          .map((edit) => [edit.range.start.line, edit.range.start.column]);
        const expectedSites: number[][] = [];
        if (name === "Service") {
          for (const line of [4, 7, 8]) {
            expectedSites.push([line, sources[consumer]!.split("\n")[line - 1]!.indexOf(name) + 1]);
          }
        }
        expect(sites, `${file}::${name}`).toEqual(expectedSites);
      }
    } finally {
      session.invalidate();
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("is not safe when the native parser skipped a file, but is safe on the same complete snapshot", async () => {
    const root = await mkTmpDir("cg-rename-skipped-");
    const serviceFile = path.join(root, "service.ts");
    const consumerFile = path.join(root, "consumer.ts");
    await fsp.writeFile(serviceFile, "export function service(): number { return 1; }\n");
    await fsp.writeFile(consumerFile, 'import { service } from "./service.js";\nexport const value = service();\n');
    const snapshot = await renameSnapshotForFiles(root, [serviceFile, consumerFile]);
    const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "service" });
    const handle = symbols.symbols.find((symbol) => symbol.name === "service")!.handle;

    const complete = await previewRenameInSnapshot(snapshot, { root, handle, newName: "renamedService" });
    expect(complete.safe).toBe(true);
    expect(complete.unsafeSites.some((site) => site.reason === "parse_degraded")).toBe(false);

    // A sourceTooLarge or queryFailure skip leaves references unverified in that file.
    const skipped = await previewRenameInSnapshot(
      {
        ...snapshot,
        analysis: { ...snapshot.analysis, nativeFilesFellBack: 1, label: "semantic (1 file(s) skipped)" },
      },
      { root, handle, newName: "renamedService" },
    );
    expect(skipped.safe).toBe(false);
    expect(skipped.unsafeSites).toContainEqual(expect.objectContaining({ reason: "parse_degraded" }));
  });

  it("refuses source aliases whose real path is sensitive key material", async (context) => {
    const root = await mkTmpDir("cg-rename-sensitive-");
    const sensitiveFile = path.join(root, "service.pem");
    await fsp.writeFile(sensitiveFile, "export function service(): number { return 1; }\n");
    const aliasFile = path.join(root, "service.ts");
    if (!(await tryCreateFileSymlink(sensitiveFile, aliasFile))) {
      context.skip();
      return;
    }
    const snapshot = await renameSnapshotForFiles(root, [aliasFile]);
    const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "service" });
    expect(symbols.symbols[0]).toBeDefined();

    const result = await previewRenameInSnapshot(snapshot, {
      root,
      handle: symbols.symbols[0]!.handle,
      newName: "renamedService",
    });

    expect(result.safe).toBe(false);
    expect(result.edits).toEqual([]);
    expect(result.unsafeSites).toContainEqual(expect.objectContaining({ reason: "sensitive_file" }));
  });

  it("refuses source aliases whose real path is generated output", async (context) => {
    const root = await mkTmpDir("cg-rename-generated-alias-");
    const generatedDirectory = path.join(root, "generated");
    const generatedFile = path.join(generatedDirectory, "service.ts");
    await fsp.mkdir(generatedDirectory);
    await fsp.writeFile(generatedFile, "export function service(): number { return 1; }\n");
    const aliasFile = path.join(root, "service.ts");
    if (!(await tryCreateFileSymlink(generatedFile, aliasFile))) {
      context.skip();
      return;
    }
    const snapshot = await renameSnapshotForFiles(root, [aliasFile]);
    const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "service" });
    expect(symbols.symbols[0]).toBeDefined();

    const result = await previewRenameInSnapshot(snapshot, {
      root,
      handle: symbols.symbols[0]!.handle,
      newName: "renamedService",
    });

    expect(result.safe).toBe(false);
    expect(result.edits).toEqual([]);
    expect(result.unsafeSites).toContainEqual(expect.objectContaining({ reason: "generated_file" }));
  });

  it("handles malformed UTF-8 source without throwing or escaping project-relative output", async () => {
    const root = await mkTmpDir("cg-rename-utf8-");
    const file = path.join(root, "service.ts");
    await fsp.writeFile(
      file,
      Buffer.concat([Buffer.from("export function service(): number { return 1; }\n"), Buffer.from([0xc3, 0x28])]),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "service" });
    expect(symbols.symbols[0]).toBeDefined();

    const result = await previewRenameWithSession(session, {
      root,
      handle: symbols.symbols[0]!.handle,
      newName: "renamedService",
    });

    expect(result.target.location.file).toBe("service.ts");
    expect(result.edits.every((edit) => !path.isAbsolute(edit.file))).toBe(true);
    expect(result.safe).toBe(false);
    expect(result.edits).toEqual([]);
    expect(result.unsafeSites).toContainEqual(expect.objectContaining({ reason: "unsupported_syntax" }));
  });

  it("treats NUL-containing source as binary and never returns editable ranges", async () => {
    const root = await mkTmpDir("cg-rename-binary-");
    const file = path.join(root, "service.ts");
    await fsp.writeFile(
      file,
      Buffer.concat([Buffer.from("export function service(): number { return 1; }\n"), Buffer.from([0])]),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "service" });
    expect(symbols.symbols[0]).toBeDefined();

    const result = await previewRenameWithSession(session, {
      root,
      handle: symbols.symbols[0]!.handle,
      newName: "renamedService",
    });

    expect(result.safe).toBe(false);
    expect(result.edits).toEqual([]);
    expect(result.unsafeSites).toContainEqual(expect.objectContaining({ reason: "unsupported_syntax" }));
  });

  it("marks candidate-test truncation unsafe and reports the omission", async () => {
    const root = await mkTmpDir("cg-rename-test-limit-");
    await fsp.writeFile(path.join(root, "service.ts"), "export function service(): number { return 1; }\n");
    await Promise.all(
      Array.from({ length: 105 }, async (_, index) => {
        const suffix = String(index).padStart(3, "0");
        await fsp.writeFile(
          path.join(root, `candidate-${suffix}.test.ts`),
          'import { service } from "./service.js";\nservice();\n',
        );
      }),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    const symbols = await workspaceSymbolsWithSession(session, { root, query: "service", exportedOnly: true });
    expect(symbols.symbols[0]).toBeDefined();

    const result = await previewRenameWithSession(session, {
      root,
      handle: symbols.symbols[0]!.handle,
      newName: "renamedService",
    });

    expect(result.safe).toBe(false);
    expect(result.candidateTests).toHaveLength(100);
    expect(result.omittedCounts.candidateTests).toBeGreaterThan(0);
    expect(result.unsafeSites).toContainEqual(expect.objectContaining({ reason: "limit_exceeded" }));
  });
  it("reports shadowing for a same-file mixin renamed to a nested mixin", async () => {
    const root = await mkTmpDir("cg-rename-scss-nested-mixin-");
    await fsp.writeFile(
      path.join(root, "main.scss"),
      [
        "@mixin pad { color: red; }",
        ".a {",
        "  @mixin inset { color: blue; }",
        "  @include pad;",
        "}",
        ".b { @include pad; }",
        "",
      ].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    try {
      const symbols = await workspaceSymbolsWithSession(session, { root, query: "pad" });
      const target = symbols.symbols.find((symbol) => symbol.location.file === "main.scss" && symbol.name === "pad");
      expect(target).toBeDefined();
      const renamed = await previewRenameWithSession(session, { root, handle: target!.handle, newName: "inset" });
      expect(renamed.safe).toBe(false);
      expect(renamed.conflicts.map(({ file, reason, location }) => [file, reason, location?.range.start.line])).toEqual(
        [["main.scss", "shadowing", 4]],
      );
      expect(renamed.edits.map((edit) => edit.range.start.line)).toEqual([1, 4, 6]);
    } finally {
      session.invalidate();
    }
  });

  it("reports only same-kind scoped callable captures after a Sass rename, including forward prefixes", async () => {
    for (const kind of ["mixin", "function"] as const) {
      for (const prefix of ["", "ui-"]) {
        const root = await mkTmpDir("cg-rename-scss-callable-");
        const opposite = kind === "mixin" ? "function" : "mixin";
        const declaration = kind === "mixin" ? "@mixin pad { color: red; }" : "@function pad() { @return 1px; }";
        const nested = kind === "mixin" ? "@mixin " : "@function ";
        const body = kind === "mixin" ? " { color: blue; }" : "() { @return 2px; }";
        const oppositeBody = kind === "mixin" ? "() { @return 2px; }" : " { color: blue; }";
        const call = (name: string): string => (kind === "mixin" ? `@include ${name};` : `width: ${name}();`);
        const main = [
          `@use "${prefix ? "forward" : "lib"}" as *;`,
          '@use "lib" as lib;',
          ".a {",
          `  ${nested}${prefix}in_set${body}`,
          `  ${call(prefix + "pad")}`,
          `  ${call("lib.pad")}`,
          "}",
          `.b { ${call(prefix + "pad")} }`,
          `.c { @${opposite} ${prefix}in_set${oppositeBody} ${call(prefix + "pad")} }`,
          "",
        ].join("\n");
        await fsp.writeFile(path.join(root, "_lib.scss"), declaration + "\n");
        await fsp.writeFile(path.join(root, "_forward.scss"), '@forward "lib" as ui-*;\n');
        await fsp.writeFile(path.join(root, "main.scss"), main);
        const session = createAgentSession({ root, freshness: { policy: "check" } });
        try {
          const symbols = await workspaceSymbolsWithSession(session, { root, query: "pad" });
          const target = symbols.symbols.find(
            (symbol) => symbol.location.file === "_lib.scss" && symbol.name === "pad",
          );
          expect(target, `${kind} ${prefix}`).toBeDefined();
          const renamed = await previewRenameWithSession(session, { root, handle: target!.handle, newName: "in-set" });
          expect(renamed.safe, `${kind} ${prefix}`).toBe(false);
          // A prefixed capture is reported at the use; an ordinary one at the nearer declaration.
          const captureLine = prefix
            ? 5
            : byStylesheetEngine("a Sass callable rename blocked by a nearer binding", 5, 4);
          expect(
            renamed.conflicts.map(({ file, reason, location }) => [file, reason, location?.range.start.line]),
          ).toEqual([["main.scss", "shadowing", captureLine]]);
          expect(
            renamed.edits.filter((edit) => edit.file === "main.scss").map((edit) => edit.range.start.line),
          ).toEqual([5, 6, 8, 9]);
        } finally {
          session.invalidate();
        }
      }
    }
  });
  it("renames a scoped function together with the local calls it owns", async () => {
    const root = await mkTmpDir("cg-rename-scss-local-function-");
    await fsp.writeFile(path.join(root, "_lib.scss"), "@function inset() { @return 9px; }\n");
    await fsp.writeFile(
      path.join(root, "main.scss"),
      [
        '@use "lib" as lib;',
        ".a {",
        "  @function inset() { @return 2px; }",
        "  width: inset();",
        "  width: lib.inset();",
        "}",
        ".b { width: lib.inset(); }",
        "",
      ].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    try {
      const symbols = await workspaceSymbolsWithSession(session, { root, query: "inset" });
      const local = symbols.symbols.find((symbol) => symbol.location.file === "main.scss" && symbol.name === "inset");
      expect(local).toBeDefined();
      const renamed = await previewRenameWithSession(session, { root, handle: local!.handle, newName: "shift" });
      expect(renamed.safe).toBe(true);
      expect(renamed.conflicts).toEqual([]);
      expect(renamed.unsafeSites).toEqual([]);
      expect(renamed.edits.map((edit) => [edit.kind, edit.range.start.line, edit.oldText, edit.newText])).toEqual([
        ["definition", 3, "inset", "shift"],
        ["reference", 4, "inset", "shift"],
      ]);
    } finally {
      session.invalidate();
    }
  });

  it("renames a scoped meta name and a user mixin that owns the bare include", async () => {
    const root = await mkTmpDir("cg-rename-scss-meta-owner-");
    await fsp.writeFile(
      path.join(root, "main.scss"),
      [
        '@use "sass:meta" as *;',
        ".a {",
        "  @function get-function($name) { @return 1; }",
        '  w: get-function("x");',
        "  @mixin load-css($url) { color: red; }",
        '  @include load-css("x");',
        "}",
        "",
      ].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    try {
      const symbols = await workspaceSymbolsWithSession(session, { root, query: "get-function" });
      const fn = symbols.symbols.find(
        (symbol) => symbol.location.file === "main.scss" && symbol.name === "get-function",
      );
      expect(fn).toBeDefined();
      const renamedFn = await previewRenameWithSession(session, { root, handle: fn!.handle, newName: "pick" });
      expect(renamedFn.safe).toBe(true);
      expect(renamedFn.unsafeSites).toEqual([]);
      expect(renamedFn.edits.map((edit) => [edit.kind, edit.range.start.line, edit.oldText, edit.newText])).toEqual([
        ["definition", 3, "get-function", "pick"],
        ["reference", 4, "get-function", "pick"],
      ]);
      const mixins = await workspaceSymbolsWithSession(session, { root, query: "load-css" });
      const mixin = mixins.symbols.find((symbol) => symbol.location.file === "main.scss" && symbol.name === "load-css");
      expect(mixin).toBeDefined();
      const renamedMixin = await previewRenameWithSession(session, {
        root,
        handle: mixin!.handle,
        newName: "paint",
      });
      expect(renamedMixin.safe).toBe(true);
      expect(renamedMixin.unsafeSites).toEqual([]);
      expect(renamedMixin.edits.map((edit) => [edit.kind, edit.range.start.line, edit.oldText, edit.newText])).toEqual([
        ["definition", 5, "load-css", "paint"],
        ["reference", 6, "load-css", "paint"],
      ]);
    } finally {
      session.invalidate();
    }
  });
  it("renames a scoped mixin's underscore include and leaves an include outside the block", async () => {
    const root = await mkTmpDir("cg-rename-scss-local-mixin-spell-");
    await fsp.writeFile(
      path.join(root, "main.scss"),
      [".a {", "  @mixin in-set { color: blue; }", "  @include in_set;", "}", ".b { @include in-set; }", ""].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    try {
      const symbols = await workspaceSymbolsWithSession(session, { root, query: "in-set" });
      const local = symbols.symbols.find((symbol) => symbol.location.file === "main.scss" && symbol.name === "in-set");
      expect(local).toBeDefined();
      const renamed = await previewRenameWithSession(session, { root, handle: local!.handle, newName: "shift" });
      expect(renamed.safe).toBe(true);
      expect(renamed.unsafeSites).toEqual([]);
      expect(renamed.edits.map((edit) => [edit.kind, edit.range.start.line, edit.oldText, edit.newText])).toEqual([
        ["definition", 2, "in-set", "shift"],
        ["reference", 3, "in_set", "shift"],
      ]);
    } finally {
      session.invalidate();
    }
  });

  it("keeps a scoped mixin rename safe when its local include is already proven", async () => {
    const root = await mkTmpDir("cg-rename-scss-proven-mixin-");
    await fsp.writeFile(path.join(root, "main.scss"), ".a {\n  @mixin inset { color: blue; }\n  @include inset;\n}\n");
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    try {
      const symbols = await workspaceSymbolsWithSession(session, { root, query: "inset" });
      const local = symbols.symbols.find((symbol) => symbol.location.file === "main.scss" && symbol.name === "inset");
      expect(local).toBeDefined();
      const renamed = await previewRenameWithSession(session, { root, handle: local!.handle, newName: "shift" });
      expect(renamed.safe).toBe(true);
      expect(renamed.edits.map((edit) => [edit.kind, edit.range.start.line])).toEqual([
        ["definition", 2],
        ["reference", 3],
      ]);
      expect(renamed.unsafeSites).toEqual([]);
    } finally {
      session.invalidate();
    }
  });

  it("rejects an inverse scoped callable rename that captures an existing module call", async () => {
    for (const kind of ["mixin", "function"] as const) {
      const root = await mkTmpDir("cg-rename-scss-inverse-callable-");
      const declaration = kind === "mixin" ? "@mixin pad { color: red; }" : "@function pad() { @return 1px; }";
      const localBody = kind === "mixin" ? " { color: blue; }" : "() { @return 2px; }";
      const call = (name: string): string => (kind === "mixin" ? `@include ${name};` : `width: ${name}();`);
      await fsp.writeFile(path.join(root, "_lib.scss"), declaration + "\n");
      await fsp.writeFile(
        path.join(root, "main.scss"),
        [
          '@use "lib" as *;',
          '@use "lib" as lib;',
          ".a {",
          `  ${call("pad")}`,
          `  @${kind} inset${localBody}`,
          `  ${call("inset")}`,
          `  ${call("pad")}`,
          `  ${call("lib.pad")}`,
          "}",
          `.b { ${call("pad")} }`,
          "",
        ].join("\n"),
      );
      const session = createAgentSession({ root, freshness: { policy: "check" } });
      try {
        const symbols = await workspaceSymbolsWithSession(session, { root, query: "inset" });
        const target = symbols.symbols.find(
          (symbol) => symbol.location.file === "main.scss" && symbol.name === "inset",
        );
        expect(target, kind).toBeDefined();
        const renamed = await previewRenameWithSession(session, { root, handle: target!.handle, newName: "pad" });
        expect(renamed.safe, kind).toBe(false);
        expect(
          renamed.conflicts.map(({ file, reason, location }) => [file, reason, location?.range.start.line]),
        ).toEqual([["main.scss", "shadowing", 7]]);
        expect(renamed.edits.map((edit) => edit.range.start.line)).not.toContain(7);
      } finally {
        session.invalidate();
      }
    }
  });

  async function previewScssScopedRename(files: Record<string, string>, name: string, newName: string, label: string) {
    const root = await mkTmpDir("cg-rename-scss-scoped-shadow-");
    for (const [file, source] of Object.entries(files)) {
      await fsp.writeFile(path.join(root, file), source);
    }
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    try {
      const symbols = await workspaceSymbolsWithSession(session, { root, query: name });
      const target = symbols.symbols.find((symbol) => symbol.location.file === "main.scss" && symbol.name === name);
      expect(target, label).toBeDefined();
      return await previewRenameWithSession(session, { root, handle: target!.handle, newName });
    } finally {
      session.invalidate();
    }
  }

  it("reports shadowing when an edited scoped reference would be owned by a nearer callable", async () => {
    for (const kind of ["mixin", "function"] as const) {
      const declaration = (name: string): string =>
        kind === "mixin" ? `@mixin ${name} { color: red; }` : `@function ${name}() { @return 1px; }`;
      const call = (name: string): string => (kind === "mixin" ? `@include ${name};` : `width: ${name}();`);
      const source = [
        '@use "lib" as lib;',
        ".a {",
        `  ${declaration("pad")}`,
        `  ${call("pad")}`,
        `  ${call("inset")}`,
        `  ${call("lib.pad")}`,
        "  .b {",
        `    ${declaration("inset")}`,
        `    ${call("pad")}`,
        "  }",
        "}",
        ".c {",
        `  ${declaration("inset")}`,
        "}",
        "",
      ].join("\n");
      const renamed = await previewScssScopedRename(
        { "main.scss": source, "_lib.scss": "@mixin pad { color: red; }\n@function pad() { @return 1px; }\n" },
        "pad",
        "inset",
        kind,
      );
      expect(renamed.safe, kind).toBe(false);
      expect(renamed.unsafeSites, kind).toEqual([]);
      expect(
        renamed.conflicts
          .map(({ file, reason, message, location }) => [file, reason, location?.range.start.line, message])
          .sort((left, right) => Number(left[2]) - Number(right[2])),
        kind,
      ).toEqual([
        ["main.scss", "shadowing", 5, 'A scoped callable renamed to "inset" would capture this unqualified call.'],
        [
          "main.scss",
          "shadowing",
          9,
          'A different scoped callable named "inset" would capture this reference after the rename.',
        ],
      ]);
      expect(
        renamed.edits.map((edit) => [edit.kind, edit.range.start.line, edit.oldText, edit.newText]),
        kind,
      ).toEqual([
        ["definition", 3, "pad", "inset"],
        ["reference", 4, "pad", "inset"],
        ["reference", 9, "pad", "inset"],
      ]);
    }
  });

  it("reports shadowing when the nearer scoped callable spells the new name with a hyphen or underscore", async () => {
    for (const kind of ["mixin", "function"] as const) {
      const declaration = (name: string): string =>
        kind === "mixin" ? `@mixin ${name} { color: red; }` : `@function ${name}() { @return 1px; }`;
      const call = (name: string): string => (kind === "mixin" ? `@include ${name};` : `width: ${name}();`);
      for (const spelling of [
        { inner: "in_set", next: "in-set", unrelated: "in-set" },
        { inner: "in-set", next: "in_set", unrelated: "in_set" },
      ]) {
        const label = `${kind} ${spelling.inner} -> ${spelling.next}`;
        const source = [
          ".a {",
          `  ${declaration("foo-bar")}`,
          `  ${call("foo_bar")}`,
          "  .b {",
          `    ${declaration(spelling.inner)}`,
          `    ${call("foo-bar")}`,
          "  }",
          "}",
          ".c {",
          `  ${declaration(spelling.unrelated)}`,
          "}",
          "",
        ].join("\n");
        const renamed = await previewScssScopedRename({ "main.scss": source }, "foo-bar", spelling.next, label);
        expect(renamed.safe, label).toBe(false);
        expect(renamed.unsafeSites, label).toEqual([]);
        expect(
          renamed.conflicts.map(({ file, reason, location }) => [file, reason, location?.range.start.line]),
          label,
        ).toEqual([["main.scss", "shadowing", 6]]);
        expect(
          renamed.edits.map((edit) => [edit.kind, edit.range.start.line, edit.oldText, edit.newText]),
          label,
        ).toEqual([
          ["definition", 2, "foo-bar", spelling.next],
          ["reference", 3, "foo_bar", spelling.next],
          ["reference", 6, "foo-bar", spelling.next],
        ]);
      }
    }
  });

  it("does not report shadowing when another scoped callable cannot own the edited reference", async () => {
    for (const kind of ["mixin", "function"] as const) {
      const declaration = (name: string): string =>
        kind === "mixin" ? `@mixin ${name} { color: red; }` : `@function ${name}() { @return 1px; }`;
      const call = (name: string): string => (kind === "mixin" ? `@include ${name};` : `width: ${name}();`);
      const opposite = kind === "mixin" ? "function" : "mixin";
      const oppositeDecl = (name: string): string =>
        opposite === "mixin" ? `@mixin ${name} { color: blue; }` : `@function ${name}() { @return 2px; }`;
      const unrelated = [
        ".a {",
        `  ${declaration("pad")}`,
        `  ${call("pad")}`,
        "}",
        ".c {",
        `  ${declaration("inset")}`,
        "}",
        "",
      ].join("\n");
      const outside = [
        ".a {",
        `  ${declaration("pad")}`,
        "}",
        ".b {",
        `  ${declaration("inset")}`,
        `  ${call("pad")}`,
        "}",
        "",
      ].join("\n");
      const nearer = [
        ".a {",
        `  ${declaration("inset")}`,
        "  .b {",
        `    ${declaration("pad")}`,
        `    ${call("pad")}`,
        "  }",
        "}",
        "",
      ].join("\n");
      const otherKind = [
        ".a {",
        `  ${declaration("pad")}`,
        `  ${call("pad")}`,
        "  .b {",
        `    ${oppositeDecl("inset")}`,
        `    ${call("pad")}`,
        "  }",
        "}",
        "",
      ].join("\n");
      const free = await previewScssScopedRename({ "main.scss": unrelated }, "pad", "inset", `${kind} unrelated`);
      expect(free.safe, `${kind} unrelated`).toBe(true);
      expect(free.conflicts, `${kind} unrelated`).toEqual([]);
      expect(free.unsafeSites, `${kind} unrelated`).toEqual([]);
      expect(
        free.edits.map((edit) => [edit.kind, edit.range.start.line, edit.oldText, edit.newText]),
        `${kind} unrelated`,
      ).toEqual([
        ["definition", 2, "pad", "inset"],
        ["reference", 3, "pad", "inset"],
      ]);
      const leftBehind = await previewScssScopedRename({ "main.scss": outside }, "pad", "inset", `${kind} outside`);
      expect(leftBehind.safe, `${kind} outside`).toBe(true);
      expect(leftBehind.conflicts, `${kind} outside`).toEqual([]);
      expect(
        leftBehind.edits.map((edit) => [edit.range.start.line, edit.oldText]),
        `${kind} outside`,
      ).toEqual([[2, "pad"]]);
      const innerWins = await previewScssScopedRename({ "main.scss": nearer }, "pad", "inset", `${kind} nearer`);
      expect(innerWins.safe, `${kind} nearer`).toBe(true);
      expect(innerWins.conflicts, `${kind} nearer`).toEqual([]);
      expect(
        innerWins.edits.map((edit) => [edit.kind, edit.range.start.line]),
        `${kind} nearer`,
      ).toEqual([
        ["definition", 4],
        ["reference", 5],
      ]);
      const other = await previewScssScopedRename({ "main.scss": otherKind }, "pad", "inset", `${kind} other kind`);
      expect(other.safe, `${kind} other kind`).toBe(true);
      expect(other.conflicts, `${kind} other kind`).toEqual([]);
      expect(
        other.edits.map((edit) => edit.range.start.line),
        `${kind} other kind`,
      ).toEqual([2, 3, 6]);
    }
  });

  it("marks a scoped function rename unsafe when a lookup in its block is left unchanged", async () => {
    const cases = [
      [
        ".a {",
        "  @function inset() { @return 1px; }",
        "  width: inset();",
        '  exists: function-exists("inset");',
        "}",
        "",
      ],
      [".a {", "  @function inset() { @return 1px; }", "  width: inset();", '  f: call("inset");', "}", ""],
      [
        '@use "sass:meta";',
        ".a {",
        "  @function inset() { @return 1px; }",
        "  width: inset();",
        '  f: meta.get-function("inset");',
        "}",
        "",
      ],
      [".a {", "  @mixin inset { color: blue; }", "  @include inset;", '  exists: mixin-exists("inset");', "}", ""],
    ];
    for (const lines of cases) {
      const root = await mkTmpDir("cg-rename-scss-scoped-lookup-");
      const source = lines.join("\n");
      await fsp.writeFile(path.join(root, "main.scss"), source);
      const defLine = lines.findIndex((line) => line.includes("@function inset") || line.includes("@mixin inset")) + 1;
      const callLine = lines.findIndex((line) => line.includes("width:") || line.includes("@include")) + 1;
      const session = createAgentSession({ root, freshness: { policy: "check" } });
      try {
        const symbols = await workspaceSymbolsWithSession(session, { root, query: "inset" });
        const target = symbols.symbols.find(
          (symbol) => symbol.location.file.endsWith("main.scss") && symbol.name === "inset",
        );
        expect(target, source).toBeDefined();
        const renamed = await previewRenameWithSession(session, { root, handle: target!.handle, newName: "shift" });
        expect(renamed.safe, source).toBe(false);
        expect(
          renamed.unsafeSites.some((site) => site.reason === "unresolved_reference"),
          source,
        ).toBe(true);
        expect(
          renamed.edits.map((edit) => [edit.kind, edit.range.start.line, edit.oldText, edit.newText]),
          source,
        ).toEqual([
          ["definition", defLine, "inset", "shift"],
          ["reference", callLine, "inset", "shift"],
        ]);
      } finally {
        session.invalidate();
      }
    }
  });

  it("keeps a scoped callable rename safe when the lookup is outside its block", async () => {
    const root = await mkTmpDir("cg-rename-scss-scoped-lookup-out-");
    await fsp.writeFile(
      path.join(root, "main.scss"),
      [
        '@use "sass:meta";',
        ".a {",
        "  @function inset() { @return 1px; }",
        "  width: inset();",
        "}",
        ".b {",
        '  exists: function-exists("inset");',
        '  f: call("inset");',
        '  g: meta.get-function("inset");',
        "}",
        "",
      ].join("\n"),
    );
    const session = createAgentSession({ root, freshness: { policy: "check" } });
    try {
      const symbols = await workspaceSymbolsWithSession(session, { root, query: "inset" });
      const target = symbols.symbols.find(
        (symbol) => symbol.location.file.endsWith("main.scss") && symbol.name === "inset",
      );
      expect(target).toBeDefined();
      const renamed = await previewRenameWithSession(session, { root, handle: target!.handle, newName: "shift" });
      expect(renamed.safe).toBe(true);
      expect(renamed.unsafeSites).toEqual([]);
      expect(renamed.edits.map((edit) => [edit.kind, edit.range.start.line, edit.oldText, edit.newText])).toEqual([
        ["definition", 3, "inset", "shift"],
        ["reference", 4, "inset", "shift"],
      ]);
    } finally {
      session.invalidate();
    }
  });

  it("O6: correctly handles 100 and 101 candidate test boundaries in rename preview", async () => {
    const root100 = await mkTmpDir("cg-rename-test-100-");
    await fsp.writeFile(path.join(root100, "service.ts"), "export function service(): number { return 1; }\n");
    await Promise.all(
      Array.from({ length: 100 }, async (_, index) => {
        const suffix = String(index).padStart(3, "0");
        await fsp.writeFile(
          path.join(root100, `candidate-${suffix}.test.ts`),
          'import { service } from "./service.js";\nservice();\n',
        );
      }),
    );
    const session100 = createAgentSession({ root: root100, freshness: { policy: "check" } });
    const symbols100 = await workspaceSymbolsWithSession(session100, {
      root: root100,
      query: "service",
      exportedOnly: true,
    });
    expect(symbols100.symbols[0]).toBeDefined();

    const result100 = await previewRenameWithSession(session100, {
      root: root100,
      handle: symbols100.symbols[0]!.handle,
      newName: "renamedService",
    });

    expect(result100.candidateTests).toHaveLength(100);
    expect(result100.omittedCounts.candidateTests).toBe(0);

    const root101 = await mkTmpDir("cg-rename-test-101-");
    await fsp.writeFile(path.join(root101, "service.ts"), "export function service(): number { return 1; }\n");
    await Promise.all(
      Array.from({ length: 101 }, async (_, index) => {
        const suffix = String(index).padStart(3, "0");
        await fsp.writeFile(
          path.join(root101, `candidate-${suffix}.test.ts`),
          'import { service } from "./service.js";\nservice();\n',
        );
      }),
    );
    const session101 = createAgentSession({ root: root101, freshness: { policy: "check" } });
    const symbols101 = await workspaceSymbolsWithSession(session101, {
      root: root101,
      query: "service",
      exportedOnly: true,
    });
    expect(symbols101.symbols[0]).toBeDefined();

    const result101 = await previewRenameWithSession(session101, {
      root: root101,
      handle: symbols101.symbols[0]!.handle,
      newName: "renamedService",
    });

    expect(result101.candidateTests).toHaveLength(100);
    expect(result101.omittedCounts.candidateTests).toBe(1);
    expect(result101.unsafeSites).toContainEqual(expect.objectContaining({ reason: "limit_exceeded" }));
  });

  it("includes the consumer edit reached around a star-export cycle in any module order", async () => {
    const root = await mkTmpDir("cg-rename-export-cycle-");
    const aFile = path.join(root, "a.ts");
    const bFile = path.join(root, "b.ts");
    const defFile = path.join(root, "def.ts");
    const consumerFile = path.join(root, "consumer.ts");
    try {
      await fsp.writeFile(aFile, "export * from './b';\n");
      await fsp.writeFile(bFile, "export * from './a';\nexport * from './def';\n");
      await fsp.writeFile(defFile, "export function target(): number { return 1; }\n");
      await fsp.writeFile(
        consumerFile,
        "import { target } from './a';\nexport function use() { return target(); }\nexport function shadow(target: () => number) { return target(); }\n",
      );

      // Both module orders must preserve the consumer edits and exclude the shadowed parameter.
      for (const order of [
        [aFile, bFile, consumerFile, defFile],
        [consumerFile, defFile, bFile, aFile],
      ]) {
        const snapshot = await renameSnapshotForFiles(root, order);
        const symbols = await workspaceSymbolsInSnapshot(snapshot, { query: "target" });
        const target = symbols.symbols.find((symbol) => symbol.name === "target");
        expect(target).toBeDefined();
        const result = await previewRenameInSnapshot(snapshot, {
          root,
          handle: target!.handle,
          newName: "renamedTarget",
        });

        expect(result.safe).toBe(true);
        expect(result.unsafeSites).toEqual([]);
        expect(result.edits.map((edit) => [edit.file, edit.oldText, edit.kind])).toEqual([
          ["consumer.ts", "target", "import"],
          ["consumer.ts", "target", "reference"],
          ["def.ts", "target", "definition"],
        ]);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["@resultBuilder struct T {\n static func buildBlock() -> Int { 0 }\n}", "buildBlock", "resultBuilder"],
    [
      "@resultBuilder struct T {\n static func buildPartialBlock(first: Int) -> Int { first }\n" +
        " static func buildPartialBlock(accumulated: Int, next: Int) -> Int { accumulated + next }\n}",
      "buildPartialBlock",
      "resultBuilder",
    ],
    ["@propertyWrapper struct T {\n var wrappedValue: Int\n}", "wrappedValue", "propertyWrapper"],
    [
      "@propertyWrapper struct T {\n var wrappedValue = 0\n var projectedValue: Int { 1 }\n}",
      "projectedValue",
      "propertyWrapper",
    ],
    ["struct T {\n func callAsFunction() -> Int { 1 }\n}", "callAsFunction", "without writing"],
    [
      "@dynamicCallable struct T {\n func dynamicallyCall(withArguments args: [Int]) {}\n}",
      "dynamicallyCall",
      "without writing",
    ],
    ['enum T: Swift.String {\n case fixed /* value */ = "x", implicit\n}', "implicit", "derives this case"],
    ["enum T: CodingKey {\n case hidden\n}", "hidden", "derives this case"],
    ["enum T: Int, CodingKey {\n case hidden = 42\n}", "hidden", "derives this case"],
    ["enum T {\n case hidden\n}\nextension T: CodingKey {}", "hidden", "derives this case"],
  ])("refuses an implicit Swift rename of %s", async (source, name, reason) => {
    const root = await mkTmpDir("cg-rename-swift-implicit-");
    try {
      await writeFixtureFiles(root, { "main.swift": source });
      const preview = await previewMember(await coldSnapshot(root), "main.swift", name);
      expect(preview.safe).toBe(false);
      expect(preview.unsafeSites.some((site) => site.provenance.reason?.includes(reason))).toBe(true);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps ordinary Swift names and explicit enum strings renameable", async () => {
    const root = await mkTmpDir("cg-rename-swift-explicit-");
    try {
      await writeFixtureFiles(root, {
        "main.swift": [
          "struct T {",
          " static func buildBlock() -> Int { 0 }",
          " var wrappedValue = 1",
          "}",
          'enum Raw: String, CodingKey { case fixed /* value */ = "x" }',
          "enum Plain { case ordinary }",
          "print(T.buildBlock(), T().wrappedValue, Raw.fixed.rawValue, Plain.ordinary)",
        ].join("\n"),
      });
      const snapshot = await coldSnapshot(root);
      for (const name of ["buildBlock", "wrappedValue", "fixed", "ordinary"]) {
        const preview = await previewMember(snapshot, "main.swift", name);
        expect(preview, name).toMatchObject({
          safe: true,
          edits: [
            { oldText: name, kind: "definition" },
            { oldText: name, kind: "reference" },
          ],
        });
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses Swift result-builder hooks in another file after their owner changes", async () => {
    const root = await mkTmpDir("cg-rename-swift-builder-owner-");
    try {
      await writeFixtureFiles(root, {
        "model.swift": "struct Builder {}\n",
        "use.swift": "extension Builder { static func buildBlock() -> Int { 1 } }\n",
      });
      await REOPENED.build(root, { timings: {} });
      const before = await snapshotOf(root, await REOPENED.build(root, { timings: {} }));
      expectProvenRename(await previewMember(before, "use.swift", "buildBlock"));
      await fsp.writeFile(path.join(root, "model.swift"), "@resultBuilder struct Builder {}\n");
      const after = await snapshotOf(root, await REOPENED.build(root, { timings: {} }));
      const preview = await previewMember(after, "use.swift", "buildBlock");
      expect(preview.safe).toBe(false);
      expect(preview.unsafeSites.some((site) => site.provenance.reason?.includes("@resultBuilder"))).toBe(true);
    } finally {
      closeDiskCacheDatabase(root);
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["member", "struct Items { int data[2]; int* begin() { return data; } int* end() { return data + 2; } };"],
    [
      "free",
      "struct Items { int data[2]; }; int* begin(Items& x) { return x.data; } int* end(Items& x) { return x.data + 2; }",
    ],
  ])("refuses the C++ %s begin/end that range-for calls by name", async (_kind, source) => {
    const root = await mkTmpDir("cg-rename-cpp-range-for-");
    try {
      await writeFixtureFiles(root, {
        "main.cpp":
          `${source}\nint first(Items x) { for (int v : x) return v; return 0; }\n` +
          "int run() { return first(Items{}); }\n",
        "control.c": "int begin(void) { return 1; }\nint first(void) { return begin(); }\n",
      });
      const snapshot = await coldSnapshot(root);
      for (const name of ["begin", "end"]) {
        const preview = await previewMember(snapshot, "main.cpp", name);
        expect(preview.safe, name).toBe(false);
        const reason = byEngine("the place of a doubt", "range-based for", "may look up this name");
        expect(preview.unsafeSites.some((site) => site.provenance.reason?.includes(reason))).toBe(true);
      }
      expectProvenRename(await previewMember(snapshot, "main.cpp", "first"));
      expectProvenRename(await previewMember(snapshot, "control.c", "begin"));
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps Swift declaration labels out of navigation, references, renames, and uses edges", async () => {
    const root = await mkTmpDir("cg-swift-declaration-labels-");
    const at = (line: number, occurrence = 1, file = "main.swift") => ({ file, line, token: "size", occurrence });
    try {
      await writeFixtureFiles(root, {
        "main.swift": [
          "public let size = 3",
          "func area(size s: Int = size) -> Int { s }",
          "struct Item { init(size s: Int) {} }",
          "struct Map { subscript(size s: Int) -> Int { s } }",
          "enum Motion { case move(size: Int) }",
          "protocol P { func place(size s: Int) }",
          "typealias Action = (_ size: Int) -> Void",
          "func alone(size: Int) -> Int { size }",
          "print(area(size: size))",
        ].join("\n"),
        "peer.swift":
          "import let main.size\nfunc labelOnly(size s: Int) -> Int { s }\nfunc useValue() -> Int { size }\n",
      });
      const labels = [at(2), at(3), at(4), at(5), at(6), at(7), at(9), at(2, 1, "peer.swift")];
      const uses = [at(2, 2), at(9, 2), at(3, 1, "peer.swift")];
      const real = [at(1), ...uses, at(1, 1, "peer.swift")];
      const location = async (site: ReturnType<typeof at>) =>
        `${site.file}:${site.line}:${(await requestAt(root, site)).column}`;
      const referenceSites = (await Promise.all(real.map(location))).sort();
      await REOPENED.build(root, { timings: {} });
      for (const snapshot of [
        await coldSnapshot(root),
        await snapshotOf(root, await REOPENED.build(root, { timings: {} })),
      ]) {
        const result = await probeAnswers(root, snapshot, {
          uses: [...labels, ...uses, at(8, 2)],
          declarations: [at(1)],
          rename: true,
          detail: true,
        });
        const definition = await location(at(1));
        expect(result.gotos).toEqual([
          ...labels.map(() => "not_found"),
          ...uses.map(() => definition),
          await location(at(8)),
        ]);
        expect(result.references).toEqual([{ sites: referenceSites, coverage: "complete" }]);
        expect(result.renames).toEqual([{ sites: referenceSites, safe: true, warnings: [] }]);
        expect(result.uses?.filter((edge) => edge.includes(" -> main.swift:size"))).toEqual([
          "peer.swift:useValue -> main.swift:size @",
        ]);
      }
    } finally {
      closeDiskCacheDatabase(root);
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a Swift enum selector separate from a same-named type during rename", async () => {
    const root = await mkTmpDir("cg-swift-enum-type-decoy-");
    const at = (line: number, occurrence = 1, token = "Node") => ({ file: "main.swift", line, token, occurrence });
    try {
      await writeFixtureFiles(root, {
        "main.swift": [
          "struct Node {}",
          "enum Kind { case Node, leaf }",
          "func make(_ kind: Kind) -> Node? { if kind == Kind.Node { return Node() }; return nil }",
          "print(make(Kind.Node) != nil)",
          "func empty() {}",
          "func check() { _ = Kind.empty }",
        ].join("\n"),
      });
      await REOPENED.build(root, { timings: {} });
      for (const snapshot of [
        await coldSnapshot(root),
        await snapshotOf(root, await REOPENED.build(root, { timings: {} })),
      ]) {
        const result = await probeAnswers(root, snapshot, {
          uses: [at(3), at(3, 2), at(3, 3), at(4), at(6, 1, "empty")],
          declarations: [at(1), at(2)],
          newName: "TreeNode",
          rename: true,
        });
        expect(result.gotos).toEqual([
          "main.swift:1:8",
          "main.swift:2:18",
          "main.swift:1:8",
          "main.swift:2:18",
          "not_found",
        ]);
        const typeSites = ["main.swift:1:8", "main.swift:3:28", "main.swift:3:66"];
        const caseSites = ["main.swift:2:18", "main.swift:3:52", "main.swift:4:17"];
        expect(result.references).toEqual([
          { sites: typeSites, coverage: "complete" },
          { sites: caseSites, coverage: "complete" },
        ]);
        expect(result.renames).toEqual([
          { sites: typeSites, safe: true },
          { sites: caseSites, safe: true },
        ]);
      }
    } finally {
      closeDiskCacheDatabase(root);
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("renames a Swift type with its extension headers and never previews the header alone", async () => {
    const root = await mkTmpDir("cg-rename-swift-extension-");
    await writeFixtureFiles(root, SWIFT_EXTENSION_OWNER_FILES);
    await writeFixtureFiles(root, {
      "More.swift": [
        "class Service {}",
        "enum State { case ready }",
        "protocol Handler {}",
        "struct Box { struct Item {} }",
        "extension Service { func added() {} }",
        "extension State { func added() {} }",
        "extension Handler { func added() {} }",
        "extension Box.Item { func added() {} }",
        "extension String { func added() {} }",
      ].join("\n"),
    });
    const session = createAgentSession({ root, buildOptions: { cache: "off" } });
    try {
      // The name resolves to the declared type, whose rename edits the declaration and every extension header.
      const symbols = await workspaceSymbolsWithSession(session, { root, query: "Widget" });
      expect(symbols.symbols.map((symbol) => symbol.handle)).toEqual([SWIFT_NOMINAL_HANDLE]);
      const preview = await previewRenameWithSession(session, {
        root,
        handle: SWIFT_NOMINAL_HANDLE,
        newName: "Gadget",
      });
      expect(preview.safe).toBe(true);
      expect(preview.unsafeSites).toEqual([]);
      expect(preview.edits.map((edit) => [edit.file, edit.oldText, edit.kind])).toEqual([
        ["Extensions.swift", "Widget", "reference"],
        ["Models.swift", "Widget", "definition"],
      ]);

      // The header declares nothing, so no handle or path to it may start a rename that would edit it alone.
      await expect(
        previewRenameWithSession(session, { root, handle: SWIFT_EXTENSION_OWNER_HANDLE, newName: "Gadget" }),
      ).rejects.toThrow("Symbol handle is stale or missing");
      for (const target of [
        "Extensions.swift::Widget",
        "Extensions.swift:1:11",
        "More.swift:5:11",
        "More.swift:6:11",
        "More.swift:7:11",
        "More.swift:8:15",
        "More.swift:9:11",
      ]) {
        await expect(
          previewRenameWithSession(session, { root, handle: target, newName: "Gadget" }),
          target,
        ).rejects.toThrow("was not found");
      }
    } finally {
      session.invalidate();
    }
  });

  it("keeps Swift protocol witness renames unsafe without merging same-named decoys", async () => {
    const root = await mkTmpDir("cg-rename-swift-witness-");
    const lines = [
      "protocol Relay { func send(to value: Int) }",
      'extension Relay { func send(to value: Int) { print("default") }; func announce() { print("default announce") } }',
      'struct OwnRelay: Relay { func send(to value: Int) { print("own") }; func announce() { print("own announce") } }',
      'struct Decoy { func send(to value: Int) { print("decoy") } }',
      'class Base { func send(to value: Int) { print("base") } }',
      "class Child: Base, Relay {}",
      "func viaProtocol(_ x: Relay) { x.send(to: 1) }",
      "func viaOwn(_ x: OwnRelay) { x.send(to: 1) }",
      "viaProtocol(OwnRelay())",
      "viaOwn(OwnRelay())",
      "viaProtocol(Child())",
      "OwnRelay().announce()",
      "func viaAnnounce(_ x: Relay) { x.announce() }",
      "viaAnnounce(OwnRelay())",
    ];
    try {
      await writeFixtureFiles(root, { "main.swift": `${lines.join("\n")}\n` });
      for (let pass = 0; pass < 2; pass += 1) {
        clearMemoryCache();
        const session = createAgentSession({ root, buildOptions: { cache: "disk", threads: 1 } });
        try {
          for (const module of (await session.loadProject()).index.byFile.values())
            expect(module.nativeOutcome).toBe("used");
          for (const [name, line] of [
            ["send", 1],
            ["send", 2],
            ["send", 3],
            ["send", 5],
            ["announce", 2],
            ["announce", 3],
          ] as const) {
            const symbols = await workspaceSymbolsWithSession(session, { root, query: name });
            const target = symbols.symbols.find((symbol) => symbol.location.range.start.line === line);
            expect(target, `${name}:${line}`).toBeDefined();
            if (!target) throw new Error(`Missing ${name} at ${line}`);
            const preview = await previewRenameWithSession(session, {
              root,
              handle: target.handle,
              newName: "renamed",
            });
            expect(preview.safe, `${name}:${line}`).toBe(false);
            expect(preview.unsafeSites).toContainEqual(
              expect.objectContaining({
                reason: "ambiguous_target",
                provenance: expect.objectContaining({ reason: expect.stringContaining("protocol") }),
              }),
            );
            expect(
              preview.edits.filter((edit) => edit.kind === "definition").map((edit) => edit.range.start.line),
            ).toEqual([line]);
          }
          const decoys = await workspaceSymbolsWithSession(session, { root, query: "send" });
          const decoy = decoys.symbols.find((symbol) => symbol.location.range.start.line === 4);
          if (!decoy) throw new Error("Missing nonconforming decoy");
          const preview = await previewRenameWithSession(session, { root, handle: decoy.handle, newName: "renamed" });
          expect(preview.safe).toBe(true);
          expect(preview.edits.map((edit) => edit.range.start.line)).toEqual([4]);
        } finally {
          session.invalidate();
        }
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a Java rename safe beside an unrelated rejected Swift call", async () => {
    const root = await mkTmpDir("cg-rename-java-swift-");
    try {
      await writeFixtureFiles(root, {
        "Box.java": "class Box { int target(int x) { return x; } int use() { return target(1); } }\n",
        "Other.swift": "class Other { func target(_ x: Int) -> Int { x }; func use() -> Int { self.target(1, 2) } }\n",
      });
      for (let pass = 0; pass < 2; pass += 1) {
        clearMemoryCache();
        const session = createAgentSession({ root, buildOptions: { cache: "disk", threads: 1 } });
        try {
          for (const module of (await session.loadProject()).index.byFile.values())
            expect(module.nativeOutcome).toBe("used");
          const symbols = await workspaceSymbolsWithSession(session, { root, query: "target" });
          const target = symbols.symbols.find((symbol) => symbol.location.file === "Box.java");
          if (!target) throw new Error("Missing Java target");
          const preview = await previewRenameWithSession(session, { root, handle: target.handle, newName: "renamed" });
          expect(preview.safe).toBe(true);
          expect(preview.unsafeSites).toEqual([]);
          expect(preview.edits.map((edit) => [edit.file, edit.range.start.column])).toEqual([
            ["Box.java", 17],
            ["Box.java", 64],
          ]);
        } finally {
          session.invalidate();
        }
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps cross-file Swift extension witnesses unsafe without touching a nonconformer", async () => {
    const root = await mkTmpDir("cg-rename-swift-extension-witness-");
    try {
      await writeFixtureFiles(root, {
        "Protocol.swift": [
          "protocol Relay { func send() -> String }",
          'extension Relay { func send() -> String { "default" } }',
        ].join("\n"),
        "Models.swift": [
          "struct User {}",
          'extension User: Relay { func send() -> String { "own" } }',
          'struct Decoy { func send() -> String { "decoy" } }',
          "func viaProtocol(_ value: Relay) -> String { value.send() }",
          "func viaUser(_ value: User) -> String { value.send() }",
        ].join("\n"),
      });
      for (let pass = 0; pass < 2; pass += 1) {
        clearMemoryCache();
        const session = createAgentSession({ root, buildOptions: { cache: "disk", threads: 1 } });
        try {
          for (const module of (await session.loadProject()).index.byFile.values())
            expect(module.nativeOutcome).toBe("used");
          const symbols = await workspaceSymbolsWithSession(session, { root, query: "send" });
          const witness = symbols.symbols.find(
            (symbol) => symbol.location.file === "Models.swift" && symbol.location.range.start.line === 2,
          );
          const decoy = symbols.symbols.find(
            (symbol) => symbol.location.file === "Models.swift" && symbol.location.range.start.line === 3,
          );
          if (!witness || !decoy) throw new Error("Missing extension witness or decoy");
          const preview = await previewRenameWithSession(session, { root, handle: witness.handle, newName: "renamed" });
          expect(preview.safe).toBe(false);
          expect(preview.unsafeSites).toContainEqual(
            expect.objectContaining({
              reason: "ambiguous_target",
              provenance: expect.objectContaining({ reason: expect.stringContaining("protocol") }),
            }),
          );
          expect(
            preview.edits.filter((edit) => edit.kind === "definition").map((edit) => edit.range.start.line),
          ).toEqual([2]);
          const decoyPreview = await previewRenameWithSession(session, {
            root,
            handle: decoy.handle,
            newName: "renamed",
          });
          expect(decoyPreview.safe).toBe(true);
          expect(decoyPreview.edits.map((edit) => edit.range.start.line)).toEqual([3]);
        } finally {
          session.invalidate();
        }
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  /** Runs `run` on a session over a cold build, a first disk build, and a reopened disk build of PHP files. */
  async function withPhpRenameSessions(
    files: Readonly<Record<string, string>>,
    run: (session: ReturnType<typeof createAgentSession>, root: string) => Promise<void>,
    policy: "check" | "auto" = "check",
  ): Promise<void> {
    const temporary = await mkTmpDir("cg-rename-php-");
    const root = path.join(temporary, "project");
    const diskOptions = { cache: "disk", cacheDir: path.join(temporary, "cache") } as const;
    try {
      await writeFixtureFiles(root, files);
      for (const cache of ["off", "disk", "disk"] as const) {
        if (cache === "disk") closeDiskCacheDatabase(root, diskOptions);
        const session = createAgentSession({
          root,
          freshness: { policy },
          buildOptions: { ...diskOptions, cache, threads: 1 },
        });
        try {
          await run(session, root);
        } finally {
          session.invalidate();
        }
      }
    } finally {
      closeDiskCacheDatabase(root, diskOptions);
      await fsp.rm(temporary, { recursive: true, force: true });
    }
  }

  async function phpRename(
    session: ReturnType<typeof createAgentSession>,
    root: string,
    query: string,
    declaration: { file: string; line: number },
    newName: string,
  ) {
    const symbols = await workspaceSymbolsWithSession(session, { root, query });
    const target = symbols.symbols.find(
      (symbol) => symbol.location.file === declaration.file && symbol.location.range.start.line === declaration.line,
    );
    expect(target).toBeDefined();
    const preview = await previewRenameWithSession(session, { root, handle: target!.handle, newName });
    return {
      safe: preview.safe,
      edits: preview.edits.map((edit) => `${edit.file}:${edit.range.start.line}`).sort(),
      unsafe: preview.unsafeSites.map(
        (site) => `${site.location.file}:${site.location.range.start.line}:${site.reason}`,
      ),
      reasons: preview.unsafeSites.map((site) => site.provenance.reason ?? ""),
    };
  }

  it("requires a PHP autoload file rename without losing edits or reference coverage", async () => {
    const file = "src/Row.php";
    const files = {
      [file]: "<?php\nnamespace App;\nclass Row {}\nclass Companion {}\n",
      "main.php": "<?php\nuse App\\Row;\nnew Row();\n",
      "composer.json": JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }),
    };
    await withPhpRenameSessions(
      files,
      async (session, root) => {
        const manifest = path.join(root, "composer.json");
        const at = await requestAt(root, { file, line: 3, token: "Row" });
        const preview = () => previewRenameWithSession(session, { root, handle: `${file}:3:7`, newName: "Fresh" });
        try {
          const covered = await preview();
          expect(covered.safe).toBe(false);
          expect(covered.unsafeSites).toMatchObject([
            {
              location: { file, range: { start: { line: 3, column: 7 } } },
              reason: "unsupported_syntax",
              provenance: { reason: expect.stringContaining('Rename the file to "src/Fresh.php" too.') },
            },
          ]);
          expect(covered.edits.map(({ file, range }) => `${file}:${range.start.line}`)).toEqual([
            "main.php:2",
            "main.php:3",
            "src/Row.php:3",
          ]);
          const { index } = await session.loadProject();
          const refs = await findReferences(index, at);
          expect(refs).toMatchObject({ status: "ok", referenceCoverage: { state: "complete" } });
          expect(refs.status === "ok" && refs.references.map(({ range }) => range.start.line).sort()).toEqual([
            2, 3, 3,
          ]);
          const companion = await phpRename(session, root, "Companion", { file, line: 4 }, "Neighbor");
          expect(companion).toMatchObject({ safe: true, edits: ["src/Row.php:4"], unsafe: [] });

          await fsp.writeFile(manifest, JSON.stringify({ autoload: { classmap: ["src/"] } }));
          session.markChanged?.();
          const classmapped = await preview();
          expect(classmapped).toMatchObject({ safe: true, freshness: { state: "refreshed" }, unsafeSites: [] });
          expect(classmapped.edits).toEqual(covered.edits);
          await fsp.rm(manifest);
          session.markChanged?.();
          expectProvenRename(await preview());
        } finally {
          await fsp.writeFile(manifest, files["composer.json"]);
        }
      },
      "auto",
    );
  });

  it("requires matching PHP autoload paths for interfaces, traits, and enums", async () => {
    const files = {
      "composer.json": JSON.stringify({
        autoload: { files: ["src/Eager.php"], "psr-4": { "App\\": "src/" } },
        "autoload-dev": { "psr-0": { "Trial\\": "legacy/" }, "psr-4": { "Trial\\": ["unused/", "dev/"] } },
      }),
      "legacy/Trial/Contract.php": "<?php namespace Trial; interface Contract {}\n",
      "dev/Actions.php": "<?php namespace Trial; trait Actions {}\n",
      "src/Status.php": "<?php namespace App; enum Status { case Ready; }\n",
      "src/Eager.php": "<?php namespace Other; class Eager {}\n",
      "src/other/Unmapped.php": "<?php namespace App; class Unmapped {}\n",
      "src/casefold.php": "<?php namespace App; class CaseFold {}\n",
      "src/Unrelated.php": "<?php namespace App; class OtherName {}\n",
    };
    await withPhpRenameSessions(files, async (session, root) => {
      for (const [file, name, destination] of [
        ["legacy/Trial/Contract.php", "Contract", "legacy/Trial/Fresh.php"],
        ["dev/Actions.php", "Actions", "dev/Fresh.php"],
        ["src/Status.php", "Status", "src/Fresh.php"],
        ["src/Eager.php", "Eager", undefined],
        ["src/other/Unmapped.php", "Unmapped", undefined],
        ["src/casefold.php", "CaseFold", undefined],
        ["src/Unrelated.php", "OtherName", undefined],
      ] as const) {
        const preview = await phpRename(session, root, name, { file, line: 1 }, "Fresh");
        expect(preview).toMatchObject({ safe: !destination, edits: [`${file}:1`] });
        expect(preview.unsafe).toEqual(destination ? [`${file}:1:unsupported_syntax`] : []);
        if (destination) expect(preview.reasons).toEqual([expect.stringContaining(`"${destination}"`)]);
      }
    });
  });

  it("keeps a PHP property rename unsafe, writing `$` only where the old token has it", async () => {
    const files = {
      "Counter.php": [
        "<?php",
        "class Counter {",
        "  private $count = 0;",
        "  public function read() { return $this->count; }",
        "}",
      ].join("\n"),
    };
    await withPhpRenameSessions(files, async (session, root) => {
      for (const newName of ["total", "$total"]) {
        const symbols = await workspaceSymbolsWithSession(session, { root, query: "count" });
        const target = symbols.symbols.find((symbol) => symbol.location.range.start.line === 3);
        const preview = await previewRenameWithSession(session, { root, handle: target!.handle, newName });
        expect(preview).toMatchObject({ safe: false, conflicts: [] });
        expect(preview.unsafeSites.map((site) => site.provenance.reason)).toEqual([
          ...byEngine("the reason of an open PHP list", [], ["A framework or serializer may look up this name."]),
          'Uses of the property "$count" cannot all be proven.',
        ]);
        expect(preview.edits.map((edit) => [edit.range.start.line, edit.oldText, edit.newText])).toEqual([
          [3, "$count", "$total"],
          [4, "count", "total"],
        ]);
      }
    });
  });

  it("renames a PHP method composed through nested traits apart from the inherited method it shadows", async () => {
    const files = {
      "t.php": [
        "<?php",
        "trait Inner { public function foo() { return 'inner'; } }",
        "trait Outer { use Inner; }",
        "class Base { public function foo() { return 'base'; } }",
        "class C extends Base { use Outer; public function run() { return $this->foo(); } }",
        "class E extends Base { public function run() { return $this->foo(); } }",
      ].join("\n"),
    };
    await withPhpRenameSessions(files, async (session, root) => {
      // Line 5 calls `Inner::foo`, which PHP runs, so the older rules leave it alone. An object of `C` can stand for one of
      // `Base`, and then has to keep a method of the same name.
      const all = ["t.php:2", "t.php:4", "t.php:5", "t.php:6"];
      const base = await phpRename(session, root, "foo", { file: "t.php", line: 4 }, "renamed");
      const ofBase = byEngine("an override in PHP", ["t.php:4", "t.php:6"], all);
      expect(base).toMatchObject({ safe: true, edits: ofBase, unsafe: [] });
      const inner = await phpRename(session, root, "foo", { file: "t.php", line: 2 }, "renamed");
      const ofInner = byEngine("an override in PHP", ["t.php:2", "t.php:5"], all);
      expect(inner).toMatchObject({ safe: true, edits: ofInner, unsafe: [] });
    });
  });

  it("keeps a PHP method rename unsafe where a composed trait is not indexed", async () => {
    const files = {
      "t.php": [
        "<?php",
        "class Base { public function foo() { return 'base'; } }",
        "class Ext extends Base { use \\Vendor\\Missing; public function run() { return $this->foo(); } }",
      ].join("\n"),
    };
    await withPhpRenameSessions(files, async (session, root) => {
      const base = await phpRename(session, root, "foo", { file: "t.php", line: 2 }, "renamed");
      expect(base.safe).toBe(false);
      if (byEngine("the reason of an open PHP list", false, true)) {
        // The clause of the trait, which can have the method as well, and the call that can mean it.
        expect(base.unsafe).toEqual(["t.php:3:ambiguous_target", "t.php:3:unaccounted_occurrence"]);
        return;
      }
      expect(base.unsafe).toEqual(["t.php:2:unresolved_reference"]);
      // The specific cause, not the generic `strategy_unavailable`.
      expect(base.reasons).toEqual(["Reference coverage is partial (unindexed_trait)."]);
    });
  });

  it("previews a PHP constant rename by namespace order, unsafe only where a qualified read cannot be edited", async () => {
    const files = {
      "consts.php": ["<?php", "namespace Other;", "const LIMIT = 1;", "const PLAIN = 2;"].join("\n"),
      "reader.php": ["<?php", "namespace Other;", "function g() { return LIMIT + PLAIN; }"].join("\n"),
      "imported.php": [
        "<?php",
        "namespace Imported;",
        "use const Other\\LIMIT as L;",
        "use const Other\\PLAIN;",
        "function f() { return L + PLAIN + \\Other\\LIMIT; }",
      ].join("\n"),
      "decoy.php": ["<?php", "namespace Third;", "const LIMIT = 9;", "function h() { return LIMIT; }"].join("\n"),
    };
    await withPhpRenameSessions(files, async (session, root) => {
      // Only same-namespace and imported reads: every edit is proven, and the same-named constant of `Third` is not.
      const plain = await phpRename(session, root, "PLAIN", { file: "consts.php", line: 4 }, "RENAMED");
      expect(plain).toMatchObject({
        safe: true,
        edits: ["consts.php:4", "imported.php:4", "imported.php:5", "reader.php:3"],
        unsafe: [],
      });
      // The rooted `\Other\LIMIT` read names the constant through a qualified path, of which the older engine has no last part.
      const limit = await phpRename(session, root, "LIMIT", { file: "consts.php", line: 3 }, "RENAMED");
      const isEdited = byEngine("the place of a PHP name behind its namespace", false, true);
      expect(limit.safe).toBe(isEdited);
      const rooted = isEdited ? ["imported.php:5"] : [];
      expect(limit.edits).toEqual(["consts.php:3", "imported.php:3", ...rooted, "reader.php:3"]);
      expect(limit.unsafe).toEqual(isEdited ? [] : ["imported.php:5:unresolved_reference"]);
      expect(limit.edits.some((edit) => edit.startsWith("decoy.php"))).toBe(false);
    });
  });
  it("renames C# and Java parameters without editing same-spelled member selectors", async () => {
    for (const [sources, file, name] of [
      [CSHARP_SELECTOR_SCOPE_SOURCES, "Selectors.cs", "Value"],
      [JAVA_SELECTOR_SCOPE_SOURCES, "Selectors.java", "value"],
    ] as const) {
      const result = await renameInFixture(sources, { file, name, line: 4 }, "renamed");
      const uses = file.endsWith(".cs") ? [1, 2, 5] : [1, 2];
      const wanted = uses.map((nth) => {
        const place = placeOf(sources, { file, line: 4, token: name, nth });
        return [file, place.line, place.column];
      });
      expect(editSites(result)).toEqual(wanted);
    }
  });
  it("keeps tuple and anonymous-property labels out of a C# parameter rename without losing its reads", async () => {
    const result = await renameInFixture(
      CSHARP_LABEL_COVERAGE_SOURCES,
      { file: "Labels.cs", name: "value", line: 3 },
      "renamed",
    );
    expect(result.safe).toBe(true);
    expect(result.unsafeSites).toEqual([]);
    expect(editSites(result)).toEqual(
      [
        [3, 1],
        [4, 2],
        [5, 2],
        [6, 1],
        [7, 1],
      ].map(([line, nth]) => {
        const at = placeOf(CSHARP_LABEL_COVERAGE_SOURCES, { file: "Labels.cs", token: "value", line, nth });
        return ["Labels.cs", at.line, at.column];
      }),
    );
  });
  it("keeps unresolved Java annotation keys out of field renames and their coverage", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const result = await renameInFixture(
      JAVA_ANNOTATION_COVERAGE_SOURCES,
      { file: "AnnotationCoverage.java", name: "name", line: 5 },
      "renamed",
    );
    expect(result.safe).toBe(true);
    expect(result.unsafeSites).toEqual([]);
    expect(editSites(result)).toEqual(
      [
        [5, 1],
        [6, 1],
        [7, 2],
      ].map(([line, nth]) => {
        const at = placeOf(JAVA_ANNOTATION_COVERAGE_SOURCES, {
          file: "AnnotationCoverage.java",
          token: "name",
          line,
          nth,
        });
        return ["AnnotationCoverage.java", at.line, at.column];
      }),
    );
  });
  it("includes equivalent Java formatting-character spellings in a rename", async () => {
    const sources = {
      "Names.java": "class Names { int value; int read() { return va\u200clue; } }\n",
    };
    const result = await renameInFixture(sources, { file: "Names.java", name: "value" }, "renamed");
    expect(result.safe).toBe(true);
    expect(result.edits.map((edit) => edit.oldText)).toEqual(["value", "va\u200clue"]);
  });
  it("renames C# parameters in return and parameter attributes without editing fields", async () => {
    for (const [name, line, places] of [
      [
        "word",
        6,
        [
          { line: 5, nth: 1 },
          { line: 6, nth: 1 },
          { line: 6, nth: 2 },
        ],
      ],
      [
        "input",
        7,
        [
          { line: 7, nth: 1 },
          { line: 7, nth: 2 },
          { line: 7, nth: 3 },
        ],
      ],
      [
        "first",
        9,
        [
          { line: 9, nth: 1 },
          { line: 9, nth: 2 },
        ],
      ],
      [
        "second",
        9,
        [
          { line: 9, nth: 1 },
          { line: 9, nth: 2 },
        ],
      ],
      [
        "local",
        10,
        [
          { line: 10, nth: 1 },
          { line: 10, nth: 2 },
          { line: 10, nth: 3 },
        ],
      ],
    ] as const) {
      const file = "Attributes.cs";
      const result = await renameInFixture(CSHARP_ATTRIBUTE_PARAMETER_SOURCES, { file, name, line }, "renamed");
      expect(result.safe).toBe(true);
      expect(result.unsafeSites).toEqual([]);
      expect(editSites(result)).toEqual(
        places.map(({ line: useLine, nth }) => {
          const position = placeOf(CSHARP_ATTRIBUTE_PARAMETER_SOURCES, { file, line: useLine, token: name, nth });
          return [file, position.line, position.column];
        }),
      );
    }
  });

  it("renames C# named arguments and initializer locals without editing field decoys", async () => {
    const method = await renameInFixture(CSHARP_NAMED_ARGUMENT_SOURCES, { file: "Api.cs", name: "item" }, "entry");
    expect(method.safe).toBe(true);
    expect(method.unsafeSites).toEqual([]);
    expect(method.edits.map((edit) => [edit.oldText, edit.newText])).toEqual([
      ["item", "entry"],
      ["item", "entry"],
      ["@item", "entry"],
      ["item", "entry"],
      ["it\u200cem", "entry"],
      ["item", "entry"],
    ]);
    const methodPlaces = [
      { file: "Api.cs", line: 3, token: "item", nth: 1 },
      { file: "Api.cs", line: 3, token: "item", nth: 2 },
      { file: "Comments.cs", line: 3, token: "item", nth: 1 },
      { file: "Comments.cs", line: 4, token: "item", nth: 1 },
      { file: "Unicode.cs", line: 3, token: "it\u200cem", nth: 1 },
      { file: "Use.cs", line: 5, token: "item", nth: 1 },
    ];
    expect(editSites(method)).toEqual(
      methodPlaces.map((place) => {
        const position = placeOf(CSHARP_NAMED_ARGUMENT_SOURCES, place);
        return [place.file, position.line, position.column];
      }),
    );
    const constant = await renameInFixture(CSHARP_NAMED_ARGUMENT_SOURCES, { file: "Api.cs", name: "Unit" }, "Scale");
    expect(editSites(constant)).toEqual(
      [
        { file: "Api.cs", line: 5, token: "Unit" },
        { file: "Use.cs", line: 7, token: "Unit" },
      ].map((place) => {
        const position = placeOf(CSHARP_NAMED_ARGUMENT_SOURCES, place);
        return [place.file, position.line, position.column];
      }),
    );
    const decoy = await renameInFixture(
      CSHARP_NAMED_ARGUMENT_SOURCES,
      { file: "Extension.cs", name: "amount", line: 5 },
      "count",
    );
    expect(decoy.safe).toBe(false);
    expect(editSites(decoy)).toEqual(
      [1, 2].map((nth) => {
        const position = placeOf(CSHARP_NAMED_ARGUMENT_SOURCES, {
          file: "Extension.cs",
          line: 5,
          token: "amount",
          nth,
        });
        return ["Extension.cs", position.line, position.column];
      }),
    );
    const property = await renameInFixture(
      CSHARP_DESIGNATOR_SOURCES,
      { file: "Desig.cs", name: "X", line: 12 },
      "Size",
    );
    expect(editSites(property)).toEqual(
      [10, 12].map((line) => {
        const position = placeOf(CSHARP_DESIGNATOR_SOURCES, { file: "Desig.cs", line, token: "X" });
        return ["Desig.cs", position.line, position.column];
      }),
    );
    const local = await renameInFixture(
      CSHARP_SELECTOR_SCOPE_SOURCES,
      { file: "Selectors.cs", name: "x", line: 8 },
      "parsed",
    );
    expect(editSites(local)).toEqual(
      [1, 2].map((nth) => {
        const position = placeOf(CSHARP_SELECTOR_SCOPE_SOURCES, { file: "Selectors.cs", line: 8, token: "x", nth });
        return ["Selectors.cs", position.line, position.column];
      }),
    );
  });

  it("renames C# query variables and multiplication operands without editing decoys or selectors", async () => {
    for (const [file, name, line, places] of [
      [
        "Fixture.cs",
        "b",
        4,
        [
          [4, 1],
          [9, 1],
          [9, 2],
          [9, 3],
        ],
      ],
      [
        "Fixture.cs",
        "item",
        13,
        [
          [13, 1],
          [13, 2],
          [13, 3],
          [13, 4],
        ],
      ],
      [
        "Fixture.cs",
        "x",
        13,
        [
          [13, 1],
          [13, 3],
        ],
      ],
      [
        "Fixture.cs",
        "grouped",
        13,
        [
          [13, 1],
          [13, 2],
        ],
      ],
      [
        "Selectors.cs",
        "value",
        2,
        [
          [2, 1],
          [2, 2],
        ],
      ],
    ] as const) {
      const result = await renameInFixture(CSHARP_BATCH5_SOURCES, { file, name, line }, "renamed");
      expect(result.safe, `${file}:${line}:${name}`).toBe(true);
      const expected = places.map(([useLine, nth]) => {
        const position = placeOf(CSHARP_BATCH5_SOURCES, { file, line: useLine, token: name, nth });
        return [file, position.line, position.column];
      });
      expect(editSites(result).sort()).toEqual(expected.sort());
    }
  });

  it("keeps C# initializer, query-source, and record renames separate", async () => {
    for (const [file, name, line, places] of [
      [
        "Initializers.cs",
        "item",
        4,
        [
          [4, 1],
          [8, 1],
          [8, 2],
        ],
      ],
      [
        "Initializers.cs",
        "i",
        5,
        [
          [5, 1],
          [8, 1],
          [8, 2],
        ],
      ],
      [
        "Initializers.cs",
        "item",
        6,
        [
          [6, 1],
          [6, 2],
        ],
      ],
      [
        "Queries.cs",
        "n",
        6,
        [
          [6, 1],
          [6, 2],
          [6, 3],
        ],
      ],
      [
        "Queries.cs",
        "j",
        7,
        [
          [7, 1],
          [7, 2],
          [7, 3],
        ],
      ],
      [
        "Queries.cs",
        "m",
        4,
        [
          [4, 1],
          [8, 2],
          [8, 3],
        ],
      ],
      [
        "Queries.cs",
        "zz",
        4,
        [
          [4, 1],
          [13, 3],
          [13, 4],
        ],
      ],
      [
        "Queries.cs",
        "zz",
        13,
        [
          [13, 1],
          [13, 2],
        ],
      ],
      [
        "Patterns.cs",
        "p",
        4,
        [
          [4, 1],
          [4, 2],
          [4, 3],
          [4, 4],
        ],
      ],
    ] as const) {
      const result = await renameInFixture(CSHARP_BATCH5_REVIEW_SOURCES, { file, name, line }, "renamed");
      expect(result.safe, `${file}:${line}:${name}`).toBe(true);
      const expected = places.map(([useLine, nth]) => {
        const position = placeOf(CSHARP_BATCH5_REVIEW_SOURCES, { file, line: useLine, token: name, nth });
        return [file, position.line, position.column];
      });
      expect(editSites(result).sort()).toEqual(expected.sort());
    }
    for (const [line, name] of [
      [1, "Name"],
      [2, "Label"],
      [3, "Tag"],
      [4, "Title"],
    ] as const) {
      const result = await renameInFixture(CSHARP_BATCH5_REVIEW_SOURCES, { file: "Records.cs", name, line }, "renamed");
      expect(result.safe, name).toBe(false);
    }
  });

  it("keeps Java initializer lambdas and varargs renames separate from fields", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const file = "ji/Cache.java";
    for (const [name, line, places] of [
      [
        "value",
        4,
        [
          [4, 1],
          [6, 1],
          [6, 2],
          [6, 3],
        ],
      ],
      [
        "value",
        5,
        [
          [5, 1],
          [5, 2],
        ],
      ],
      ["a", 13, [[13, 1]]],
      [
        "a",
        14,
        [
          [14, 1],
          [14, 2],
        ],
      ],
    ] as const) {
      const result = await renameInFixture(JAVA_BATCH5_REVIEW_SOURCES, { file, name, line }, "renamed");
      expect(result.safe, `${line}:${name}`).toBe(true);
      const expected = places.map(([useLine, nth]) => {
        const position = placeOf(JAVA_BATCH5_REVIEW_SOURCES, { file, line: useLine, token: name, nth });
        return [file, position.line, position.column];
      });
      if (line === 4) {
        const position = placeOf(JAVA_BATCH5_REVIEW_SOURCES, { file: "ji/User.java", line: 2, token: "value" });
        expected.push(["ji/User.java", position.line, position.column]);
      }
      expect(editSites(result).sort()).toEqual(expected.sort());
    }
  });

  it("renames Java enum labels and lambda parameters without editing same-named fields", async () => {
    useTypeScriptEngine("a label of a Java switch");
    for (const [name, line, places, safe] of [
      [
        "SMALL",
        2,
        [
          [2, 1],
          [9, 2],
          [29, 2],
        ],
        false,
      ],
      [
        "BIG",
        2,
        [
          [2, 1],
          [9, 1],
        ],
        true,
      ],
      [
        "SMALL",
        9,
        [
          [9, 1],
          [9, 3],
        ],
        true,
      ],
      [
        "x",
        10,
        [
          [10, 1],
          [10, 2],
        ],
        true,
      ],
      [
        "a",
        10,
        [
          [10, 1],
          [10, 2],
        ],
        true,
      ],
      [
        "b",
        10,
        [
          [10, 1],
          [10, 2],
        ],
        true,
      ],
    ] as const) {
      const file = "Fixture.java";
      const result = await renameInFixture(JAVA_BATCH5_SOURCES, { file, name, line }, "renamed");
      expect(result.safe, `${line}:${name}`).toBe(safe);
      const expected = places.map(([useLine, nth]) => {
        const position = placeOf(JAVA_BATCH5_SOURCES, { file, line: useLine, token: name, nth });
        return [file, position.line, position.column];
      });
      expect(editSites(result).sort()).toEqual(expected.sort());
    }
    const field = await renameInFixture(JAVA_BATCH5_SOURCES, { file: "Fixture.java", name: "s", line: 8 }, "text");
    expect(field.safe).toBe(false);
    const consequence = placeOf(JAVA_BATCH5_SOURCES, { file: "Fixture.java", line: 11, token: "s", nth: 2 });
    expect(editSites(field)).toContainEqual(["Fixture.java", consequence.line, consequence.column]);
  });

  it("renames Java pattern variables and annotation elements without touching same-named fields", async () => {
    const pattern = await renameInFixture(
      JAVA_PATTERN_AND_ANNOTATION_SOURCES,
      { file: "Patterns.java", name: "value", line: 8 },
      "text",
    );
    expect(editSites(pattern)).toEqual(
      [1, 2, 3].map((nth) => {
        const position = placeOf(JAVA_PATTERN_AND_ANNOTATION_SOURCES, {
          file: "Patterns.java",
          line: 8,
          token: "value",
          nth,
        });
        return ["Patterns.java", position.line, position.column];
      }),
    );
    const annotation = await renameInFixture(
      JAVA_PATTERN_AND_ANNOTATION_SOURCES,
      { file: "Patterns.java", name: "name", line: 1 },
      "label",
    );
    expect(editSites(annotation)).toEqual(
      [1, 6].map((line) => {
        const position = placeOf(JAVA_PATTERN_AND_ANNOTATION_SOURCES, { file: "Patterns.java", line, token: "name" });
        return ["Patterns.java", position.line, position.column];
      }),
    );
  });

  it("renames the qualified C++ call that comes through an include, without touching unqualified overloads", async () => {
    const { sources, otherCallables } = headerCallableFixture("cpp", "hpp");
    const qualified = otherCallables[1]!;
    const result = await renameInFixture(
      sources,
      { file: qualified.definition.file, name: "geom::area", ...placeOf(sources, qualified.definition) },
      "renamedArea",
    );
    expect(editSites(result)).toEqual(
      [qualified.call, qualified.definition, qualified.prototype].map((site) => {
        const at = placeOf(sources, site);
        return [site.file, at.line, at.column];
      }),
    );
  });

  it.each([
    { declaration: "Widget() {}", definition: "" },
    { declaration: "~Widget() {}", definition: "" },
    { declaration: "Widget();", definition: "inline toolkit::Widget::Widget() {}\n" },
  ])("keeps C++ class rename unsafe with $declaration", async ({ declaration, definition }) => {
    useTypeScriptEngine("a C or C++ list that needs no doubt");
    const sources = {
      "types.hpp": [
        `namespace toolkit { struct Widget { ${declaration} }; }`,
        "namespace decoy { struct Widget {}; }",
        "",
      ].join("\n"),
      "use.cpp": `#include "types.hpp"\n${definition}toolkit::Widget target;\ndecoy::Widget control;\n`,
    };
    await withBatch3Fixture("cg-cpp-special-member-rename-", sources, async (fixture) => {
      const snapshot = await coldSnapshot(fixture.root);
      const rename = async (line: number, newName: string) => {
        const at = placeOf(sources, { file: "types.hpp", line, token: "Widget" });
        const hit = await navigationModule.goToDefinition(snapshot.index, { file: fixture.files["types.hpp"]!, ...at });
        if (hit.status !== "ok") throw new Error("Missing C++ class");
        return previewRenameInSnapshot(snapshot, { root: fixture.root, handle: symbolId(hit.definition), newName });
      };
      const target = await rename(1, "RenamedWidget");
      expect(target.safe).toBe(false);
      expect(target.unsafeSites.map(({ reason }) => reason)).toContain("unresolved_reference");
      expect(editSites(target)).toContainEqual(["types.hpp", 1, 28]);
      const member = placeOf(sources, { file: "types.hpp", line: 1, token: "Widget", nth: 2 });
      expect(editSites(target)).not.toContainEqual(["types.hpp", member.line, member.column]);
      const control = await rename(2, "RenamedDecoy");
      expect(control.safe).toBe(true);
      expect(editSites(control)).toEqual([
        ["types.hpp", 2, 26],
        ["use.cpp", definition ? 4 : 3, 8],
      ]);
    });
  });

  it.each([
    {
      form: "a nested type that a qualified path names between two qualifiers",
      sources: {
        "types.hpp": [
          "namespace toolkit { struct Widget { struct Inner { static int make(); }; Inner pick(); }; }",
          "namespace decoy { struct Widget { struct Inner { static int make(); }; Inner pick(); }; }",
          "",
        ].join("\n"),
        "use.cpp": '#include "types.hpp"\nint target = toolkit::Widget::Inner::make();\n',
      },
      target: { file: "types.hpp", line: 1, token: "Inner" },
      safe: false,
      // The lexical use inside the class body is proven; the qualifier in `use.cpp` is not, and the decoy stays out.
      proven: [{ file: "types.hpp", line: 1, token: "Inner", nth: 2 }],
    },
    {
      form: "a namespace type beside a function-local type of the same name",
      sources: {
        "types.hpp": [
          "namespace toolkit { struct Widget { static int weight(); }; }",
          "namespace decoy { struct Widget { static int weight(); }; }",
          "",
        ].join("\n"),
        "use.cpp": [
          '#include "types.hpp"',
          "using namespace toolkit;",
          "int f() { struct Widget { static int weight() { return 0; } }; return Widget::weight(); }",
          "int g() { return Widget::weight(); }",
          "int h() { Widget w; return sizeof(w); }",
          "int k() { decoy::Widget d; return sizeof(d); }",
          "",
        ].join("\n"),
      },
      target: { file: "types.hpp", line: 1, token: "Widget" },
      safe: true,
      // `g` and `h` name the namespace type; `f` sees the local type; `k` sees the decoy.
      proven: [
        { file: "use.cpp", line: 4, token: "Widget" },
        { file: "use.cpp", line: 5, token: "Widget" },
      ],
    },
  ])("edits only the proven C++ rename sites for $form", async ({ sources, target, proven, safe }) => {
    useTypeScriptEngine("a C or C++ list that needs no doubt", /a nested type/);
    await withBatch3Fixture("cg-cpp-qualifier-gap-rename-", sources, async (fixture) => {
      const snapshot = await coldSnapshot(fixture.root);
      const hit = await navigationModule.goToDefinition(snapshot.index, {
        file: fixture.files[target.file]!,
        ...placeOf(sources, target),
      });
      if (hit.status !== "ok") throw new Error(`Missing declaration of ${target.token}`);
      const rename = await previewRenameInSnapshot(snapshot, {
        root: fixture.root,
        handle: symbolId(hit.definition),
        newName: `Renamed${target.token}`,
      });
      expect(rename.safe).toBe(safe);
      if (!safe) expect(rename.unsafeSites.map(({ reason }) => reason)).toContain("unresolved_reference");
      const sites = [target, ...proven].map((site) => {
        const { line, column } = placeOf(sources, site);
        return [site.file, line, column];
      });
      expect(editSites(rename).sort()).toEqual(sites.sort());
    });
  });

  it("renames a namespaced free function's inline and using sites in its header", async () => {
    const sites = namespaceHeaderCallableSites;
    const sources = namespaceHeaderCallableSources;
    for (const [target, name] of [
      [sites.definition, "impl::make"],
      [sites.prototype, byEngine("the name of a C or C++ declaration", "api::make", "impl::make")],
    ] as const) {
      const result = await renameInFixture(
        sources,
        { file: target.file, name, ...placeOf(sources, target) },
        "renamedMake",
      );
      expect(result.safe).toBe(true);
      expect(editSites(result)).toEqual(
        Object.values(sites).map((site) => {
          const at = placeOf(sources, site);
          return [site.file, at.line, at.column];
        }),
      );
    }
  });

  it("keeps rename unsafe across a C-parsed header included by C++", async () => {
    useTypeScriptEngine("a C or C++ function that several files declare");
    const { sources, prototype, definition } = headerCallableFixture("cpp", "h");
    for (const [target, expectedReason] of [
      [definition, "unresolved_reference"],
      [prototype, "unsupported_syntax"],
    ] as const) {
      const result = await renameInFixture(
        sources,
        { file: target.file, line: target.line, name: "area" },
        "renamedArea",
      );
      expect(result.safe).toBe(false);
      expect(result.unsafeSites.map(({ reason }) => reason)).toContain(expectedReason);
      expect(result.edits.some((edit) => edit.file === "local.cpp")).toBe(false);
    }
  });
});

it.each([
  { scenario: "no override", member: "", anonymous: false },
  { scenario: "a named override", member: "@Override public void shared() {}", anonymous: false },
  { scenario: "an anonymous override", member: "", anonymous: true },
])("distinguishes alternatives to one Java base slot with $scenario", async ({ member, anonymous }) => {
  useTypeScriptEngine("an override in Java or Kotlin", /a named|an anonymous/);
  const sources = {
    "a/Base.java": "package a;\npublic class Base { public void shared() {} }\n",
    "b/Base.java": "package b;\npublic class Base { public void shared() {} }\n",
    "app/Child.java": `package app;\nimport a.*;\npublic class Child extends Base { ${member} }\n`,
    ...(anonymous
      ? {
          "app/Use.java":
            "package app;\nclass Use { Child value = new Child() { @Override public void shared() {} }; }\n",
        }
      : {}),
  };
  const targets = ["a/Base.java", "b/Base.java"];
  if (member) targets.push("app/Child.java");
  if (anonymous) targets.push("app/Use.java");
  for (const file of targets) {
    const result = await renameInFixture(sources, { file, name: "shared" }, "renamedShared");
    expect(result.safe, file).toBe(!member && !anonymous);
    if (member || anonymous) {
      expect(result.unsafeSites, file).toContainEqual(
        expect.objectContaining({
          provenance: expect.objectContaining({ reason: expect.stringContaining("strategy_unavailable") }),
        }),
      );
    } else {
      expect(
        result.edits.map(({ file: edited, kind }) => [edited, kind]),
        file,
      ).toEqual([[file, "definition"]]);
    }
  }
});

it("keeps inherited decoy rename unsafe through an ancestor's adapted PHP trait use after cache reload", async () => {
  const temporary = await mkTmpDir("cg-rename-php-adapted-");
  const root = path.join(temporary, "project");
  const diskOptions = { cache: "disk", cacheDir: path.join(temporary, "cache") } as const;
  try {
    await writeFixtureFiles(root, PHP_TRAIT_COMPOSITION_FILES);
    for (const cache of ["off", "disk", "disk"] as const) {
      if (cache === "disk") closeDiskCacheDatabase(root, diskOptions);
      const session = createAgentSession({
        root,
        freshness: { policy: "check" },
        buildOptions: { ...diskOptions, cache, threads: 1 },
      });
      try {
        const symbols = await workspaceSymbolsWithSession(session, { root, query: "shared" });
        const decoy = symbols.symbols.find((symbol) => symbol.location.file === "base.php");
        expect(decoy).toBeDefined();
        const result = await previewRenameWithSession(session, {
          root,
          handle: decoy!.handle,
          newName: "renamedShared",
        });
        expect(result.safe).toBe(false);
        const reason = byEngine("the reason of an open PHP list", "unresolved_reference", "unaccounted_occurrence");
        expect(result.unsafeSites).toContainEqual(expect.objectContaining({ reason }));
        const edits = result.edits.map((edit) => `${edit.file}:${edit.range.start.line}`);
        // The traits of the classes below give methods that stand in for the one of the base.
        if (byEngine("an override in PHP", true, false)) expect(edits).toEqual(["base.php:3"]);
        else
          expect(edits).toEqual(expect.arrayContaining(["a.php:3", "base.php:3", "conflict.php:2", "records.php:33"]));
      } finally {
        session.invalidate();
      }
    }
  } finally {
    closeDiskCacheDatabase(root, diskOptions);
    await fsp.rm(temporary, { recursive: true, force: true });
  }
});

it("renames a C# record parameter and its uses, but not a same-named member of another type", async () => {
  const point = "public record Point(int X, int Y) { public int Sum() => X + Y; }";
  const result = await renameInFixture(
    {
      "Point.cs": `namespace Geo;\n${point}\n`,
      "Other.cs": "namespace Geo;\npublic class Other { public int Y; public int Read() => Y; }\n",
    },
    { file: "Point.cs", name: "Y" },
    "Height",
  );
  expect(result.safe).toBe(true);
  expect(editSites(result)).toEqual([
    ["Point.cs", 2, point.indexOf("Y") + 1],
    ["Point.cs", 2, point.lastIndexOf("Y") + 1],
  ]);
});

it("renames a C# record property designator but not a same-named member of another initialized type", async () => {
  const result = await renameInFixture(
    {
      "Point.cs": [
        "namespace Geo;",
        "public class Dto { public int X; }",
        "public record Point(int X, int Y) { public int Sum() => X + Y; public Point Move() => this with { X = X + 1 }; public Dto ToDto() => new Dto { X = X }; }",
        "",
      ].join("\n"),
    },
    { file: "Point.cs", name: "X", line: 3 },
    "Horizontal",
  );
  expect(result.safe).toBe(true);
  const recordDesignator =
    "public record Point(int X, int Y) { public int Sum() => X + Y; public Point Move() => this with { ".length + 1;
  const dtoDesignator =
    "public record Point(int X, int Y) { public int Sum() => X + Y; public Point Move() => this with { X = X + 1 }; public Dto ToDto() => new Dto { "
      .length + 1;
  expect(editSites(result)).toContainEqual(["Point.cs", 3, recordDesignator]);
  expect(editSites(result)).not.toContainEqual(["Point.cs", 3, dtoDesignator]);
});

it("marks the suffix-less attribute spelling unsafe when renaming an Attribute-suffixed class", async () => {
  const result = await renameInFixture(
    {
      "Lib.cs": "namespace Lib;\npublic class MarkerAttribute : System.Attribute { }\n",
      "Use.cs": "using Lib;\n[Marker] public class A { }\n[MarkerAttribute] public class B { }\n",
    },
    { file: "Lib.cs", name: "MarkerAttribute" },
    "TagAttribute",
  );
  expect(result.safe).toBe(false);
  expect(result.unsafeSites).toContainEqual(
    expect.objectContaining({
      reason: "unresolved_reference",
      text: "Marker",
      location: expect.objectContaining({ file: "Use.cs" }),
    }),
  );
  // The declaration and the exact spelling are edited; the suffix-less spelling is left for the author.
  expect(editSites(result)).toEqual([
    ["Lib.cs", 2, 14],
    ["Use.cs", 3, 2],
  ]);
});

it("does not edit a Java lambda parameter or loop variable when renaming a record component", async () => {
  const result = await renameInFixture(
    {
      "Rec.java": [
        "record Rec(int value) {",
        "  int f(java.util.List<Integer> xs) {",
        "    xs.forEach(value -> value.hashCode());",
        "    for (Integer value : xs) { value.hashCode(); }",
        "    return value;",
        "  }",
        "}",
        "",
      ].join("\n"),
    },
    { file: "Rec.java", name: "value" },
    "amount",
  );
  // Both binders are modeled, so the component's own uses are the whole rename.
  expect(result.safe).toBe(true);
  expect(editSites(result)).toEqual([
    ["Rec.java", 1, 16],
    ["Rec.java", 5, 12],
  ]);
});

describe("names that are not plain identifiers", () => {
  /** Selects the declaration by written name and line: a symbol search does not match operator spellings. */
  async function renameDefinition(
    sources: Readonly<Record<string, string>>,
    target: { file: string; name: string; line?: number },
    newName: string,
  ) {
    const root = await mkTmpDir("cg-rename-name-");
    try {
      await writeFixtureFiles(root, sources);
      const snapshot = await coldSnapshot(root);
      const definition = [...snapshot.index.byFile.values()]
        .flatMap((module) => module.locals)
        .find((local) => local.localName === target.name && (!target.line || local.range.start.line === target.line));
      expect(definition, `${target.file}::${target.name}`).toBeDefined();
      return await previewRenameInSnapshot(snapshot, { root, handle: symbolId(definition!), newName });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  }

  const preview = async (
    sources: Readonly<Record<string, string>>,
    target: { file: string; name: string; line?: number },
    newName: string,
  ) => {
    const result = await renameDefinition(sources, target, newName);
    return {
      safe: result.safe,
      edits: result.edits.map((edit) => `${edit.file}:${edit.range.start.line} ${edit.oldText}->${edit.newText}`),
      unsafe: result.unsafeSites.map((site) => `${site.location.range.start.line}:${site.reason}:${site.text}`),
      conflicts: result.conflicts.map((conflict) => conflict.reason),
    };
  };

  // Each fixture uses its target in a form the edits do not reach, beside a same-looking declaration.
  it.each([
    {
      form: "C++ operator",
      file: "v.cpp",
      name: "operator+",
      line: 1,
      lines: [
        "struct V { int x; V operator+(const V& o) const { return V{x + o.x}; } };",
        "struct W { int x; W operator+(const W& o) const { return W{x}; } };",
        "int use() { V a{1}, b{2}; return (a + b).x; }",
      ],
    },
    {
      form: "C++ compound operator",
      file: "v.cpp",
      name: "operator+=",
      line: 1,
      lines: [
        "struct B { int v; B& operator+=(int n) { v += n; return *this; } };",
        "void f() { B b; b += 1; int n = 0; n += 1; }",
      ],
    },
    {
      form: "C++ destructor",
      file: "v.cpp",
      name: "~V",
      line: 1,
      lines: ["struct V { ~V() {} };", "struct W { ~W() {} };", "void f() { V v; W w; }"],
    },
    {
      form: "TypeScript quoted member",
      file: "a.ts",
      name: "my-key",
      uses: [4],
      line: 2,
      lines: [
        "export class T {",
        '  "my-key" = 1;',
        "  myKey = 2;",
        '  read() { return this["my-key"] + this.myKey; }',
        "}",
      ],
    },
    {
      form: "JavaScript numeric member",
      file: "a.js",
      name: "42",
      line: 2,
      lines: ["export class T {", "  42() { return 1; }", "  read() { return this[42](); }", "}"],
    },
    {
      form: "TypeScript computed member",
      file: "a.ts",
      name: "[key]",
      line: 2,
      lines: ['const key = "m";', "export class A { [key]() {} }", "new A()[key]();"],
    },
    {
      form: "TypeScript quoted module",
      file: "a.d.ts",
      name: '"plug-in"',
      line: 1,
      lines: ['declare module "plug-in" { export function go(): void; }', "declare namespace plugIn {}"],
    },
    {
      form: "Swift operator",
      file: "a.swift",
      name: "**",
      line: 1,
      lines: [
        "infix operator **",
        "func ** (a: Int, b: Int) -> Int { return a }",
        "func power(a: Int, b: Int) -> Int { return 1 ** 2 }",
      ],
    },
  ])("keeps a $form rename unsafe at its declaration", async ({ form, file, name, uses = [], line, lines }) => {
    useTypeScriptEngine("the place of a doubt", /'C\+\+/);
    const answer = preview({ [file]: lines.join("\n") }, { file, name, line }, "other");
    if (form === "TypeScript quoted module") {
      // The address of a module is no name, so there is no declaration to rename.
      await expect(answer).rejects.toThrow(`${file}::${name}`);
      return;
    }
    const result = await answer;
    expect(result).toMatchObject({ safe: false, conflicts: [] });
    expect(result.edits).toEqual([line, ...uses].map((each) => `${file}:${each} ${name}->other`));
    expect(result.unsafe).toEqual([`${line}:unsupported_syntax:${name}`]);
  });

  it("names the place and why in the unsafe site", async () => {
    useTypeScriptEngine("the place of a doubt");
    const result = await renameDefinition(
      { "v.cpp": "struct V { ~V() {} };\n" },
      { file: "v.cpp", name: "~V" },
      "other",
    );
    expect(result.unsafeSites).toEqual([
      expect.objectContaining({
        location: expect.objectContaining({ file: "v.cpp" }),
        provenance: expect.objectContaining({
          reason: '"~V" is not a plain name; its uses may be written in another form.',
        }),
      }),
    ]);
  });

  it.each([
    {
      form: "Kotlin backticked",
      file: "a.kt",
      name: "`a b`",
      newName: "other",
      lines: ["package p", "fun `a b`() {}", "fun ab() {}", "fun g() { `a b`(); ab() }"],
    },
    {
      form: "Swift backticked",
      file: "a.swift",
      name: "`default`",
      newName: "other",
      lines: [
        "// keywords",
        "func `default`(a: Int) -> Int { return a }",
        "func defaults() {}",
        "let x = `default`(a: 1)",
      ],
    },
    {
      form: "C# verbatim",
      file: "a.cs",
      name: "@class",
      newName: "other",
      lines: [
        "class A {",
        "  static void @class() {}",
        "  static void Class() {}",
        "  static void F() { @class(); }",
        "}",
      ],
    },
    {
      form: "Rust raw",
      file: "a.rs",
      name: "r#type",
      newName: "other",
      lines: ["// raw", "pub fn r#type() {}", "pub fn types() {}", "pub fn g() { r#type(); types(); }"],
    },
    {
      form: "Zig quoted",
      file: "a.zig",
      name: '@"a b"',
      handle: isInRust("zig") ? "a b" : undefined,
      newName: "other",
      lines: ["// quoted", 'const @"a b" = 1;', "const ab = 2;", 'pub fn f() u8 { return @"a b" + ab; }'],
    },
    {
      form: "Java dollar",
      file: "A.java",
      name: "$f",
      newName: "other",
      lines: ["class A {", "  static void $f() {}", "  static void f() {}", "  static void g() { $f(); f(); }", "}"],
    },
    {
      form: "Ruby predicate",
      file: "a.rb",
      name: "empty?",
      newName: "blank?",
      lines: [
        "class W",
        "  def empty?",
        "    true",
        "  end",
        "  def empty; end",
        "  def go",
        "    empty?",
        "  end",
        "end",
      ],
    },
    {
      form: "Ruby bang",
      file: "a.rb",
      name: "save!",
      newName: "store!",
      lines: [
        "class W",
        "  def save!",
        "    true",
        "  end",
        "  def save; end",
        "  def go",
        "    save!",
        "  end",
        "end",
      ],
    },
  ])("keeps a $form name safe", async ({ file, name, newName, lines, handle }) => {
    useTypeScriptEngine("the package of a Java or Kotlin file", /\bKotlin\b/);
    const result = await preview({ [file]: lines.join("\n") }, { file, name: handle ?? name, line: 2 }, newName);
    expect(result).toMatchObject({ safe: true, unsafe: [], conflicts: [] });
    expect(result.edits).toHaveLength(2);
    for (const edit of result.edits) expect(edit.endsWith(` ${name}->${newName}`)).toBe(true);
  });

  it("keeps a Sass custom-property style variable safe", async () => {
    const result = await preview(
      { "a.scss": "$--color: red;\n$color: blue;\n.a { color: $--color; background: $color; }\n" },
      { file: "a.scss", name: "$--color" },
      "other",
    );
    expect(result).toMatchObject({
      safe: true,
      edits: ["a.scss:1 $--color->$other", "a.scss:3 $--color->$other"],
    });
  });

  it.each([
    { file: "a.vue", open: '<script setup lang="ts">', close: "</script>" },
    { file: "a.svelte", open: '<script lang="ts">', close: "</script>" },
    { file: "a.js", open: "", close: "" },
    { file: "a.jsx", open: "", close: "" },
    { file: "a.ts", open: "", close: "" },
    { file: "a.tsx", open: "", close: "" },
  ])("keeps a script name with `$` safe in $file", async ({ file, open, close }) => {
    const sources = { [file]: `${open}\nconst $el = 1;\nexport const el = $el;\n${close}\n` };
    const result = await preview(sources, { file, name: "$el" }, "other");
    expect(result).toMatchObject({ safe: true, unsafe: [], edits: [`${file}:2 $el->other`, `${file}:3 $el->other`] });
  });

  it.each([
    ["override", "class Base; def work; end; end", "class Item < Base; def work; end; end"],
    ["include", "module Base; def work; end; end", "class Item; include Base; def work; end; end"],
    ["prepend", "module Base; def work; end; end", "class Item; prepend Base; def work; end; end"],
    ["extend", "module Base; def work; end; end", "class Item; extend Base; def self.work; end; end"],
    ["template", "class Base; def render; self.work; end; end", "class Item < Base; def work; end; end"],
    ["unread mixin", "", "class Item; include Outside; def work; end; end"],
  ])("refuses a Ruby %s method rename without blocking another class", async (form, base, item) => {
    const sources = { "base.rb": base, "item.rb": item, "decoy.rb": "class Standalone; def alone; end; end\n" };
    await withBatch3Fixture("cg-ruby-family-", sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const request = { file: path.join(root, "item.rb"), line: 1, column: item.indexOf("work") + 1 };
      expect(await findReferences(snapshot.index, request)).toMatchObject({
        status: "ok",
        referenceCoverage: { state: form === "template" ? "partial" : "complete" },
      });
      expect((await previewMember(snapshot, "item.rb", "work")).safe).toBe(false);
      expectProvenRename(await previewMember(snapshot, "decoy.rb", "alone"));
    });
  });

  it.each(["title", "self.title"])("renames a Ruby inherited %s call but not a sibling's own method", async (call) => {
    const sources = {
      "report.rb": `class Report\n  def title; end\nend\nclass Weekly < Report\n  def show; ${call}; end\nend\n`,
      "shape.rb": "class Shape; end\n",
      "circle.rb": "class Circle < Shape\n  def radius; end\n  def show; radius; end\nend\n",
      "disk.rb": "class Disk < Shape\n  def radius; end\n  def show; radius; end\nend\n",
    };
    await withBatch3Fixture("cg-ruby-inherited-call-", sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const inherited = await previewMember(snapshot, "report.rb", "title");
      expectProvenRename(inherited);
      expect(inherited.edits.map(({ range }) => range.start.line)).toEqual([2, 5]);
      const sibling = await previewMember(snapshot, "circle.rb", "radius");
      expectProvenRename(sibling);
      expect(sibling.edits.map(({ file }) => file)).toEqual(["circle.rb", "circle.rb"]);
    });
  });

  it.each(["attr_reader :title", "attr_accessor :title"])(
    "refuses to split a Ruby method from a descendant's %s",
    async (declaration) => {
      const sources = {
        "base.rb": "class Base\n  def title; end\nend\n",
        "child.rb": `class Child < Base\n  ${declaration}\n  def show; self.title; end\nend\n`,
      };
      await withBatch3Fixture("cg-ruby-generated-override-", sources, async ({ root }) => {
        const snapshot = await coldSnapshot(root);
        const refs = await findReferences(snapshot.index, { file: path.join(root, "base.rb"), line: 2, column: 7 });
        expect(refs).toMatchObject({ status: "ok", referenceCoverage: { state: "complete" } });
        if (refs.status !== "ok") throw new Error("Expected references to the base method");
        expect(refs.references.map(({ file }) => path.basename(file))).toEqual(["base.rb"]);
        expect((await previewMember(snapshot, "base.rb", "title")).safe).toBe(false);
      });
    },
  );

  it("keeps Ruby class and instance methods separate across ancestors and nested extensions", async () => {
    const sources = {
      "base.rb": "class Base\n  def build; end\nend\n",
      "child.rb":
        "class Child < Base\n  module ClassMethods\n    def label; end\n  end\n" +
        "  extend ClassMethods\n  extend Outside\n  def build_local; end\n  class << self\n    def build; end\n  end\nend\n",
      "nested.rb":
        "class Nested\n  module ClassMethods\n    def label; end\n  end\n" +
        "  extend ClassMethods\n  def self.label; super; end\n  def self.other; end\nend\n",
    };
    await withBatch3Fixture("cg-ruby-related-levels-", sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      expectProvenRename(await previewMember(snapshot, "base.rb", "build"));
      expectProvenRename(await previewMember(snapshot, "child.rb", "build_local"));
      expect((await previewMember(snapshot, "child.rb", "build")).safe).toBe(false);
      const override = await previewRenameInSnapshot(snapshot, {
        root,
        handle: "nested.rb:6:12",
        newName: "title",
      });
      expect(override.safe).toBe(false);
      expectProvenRename(await previewMember(snapshot, "nested.rb", "other"));
    });
  });

  it("refuses a Ruby rename when a listed template call also dispatches to a sibling", async () => {
    useTypeScriptEngine("a Ruby method above or below");
    const sources = {
      "shared.rb":
        "class Shared\n  def show; render; end\nend\n" +
        "class Left < Shared\n  def render; end\nend\nclass Right < Shared\n  def render; end\nend\n",
      "siblings.rb":
        "class Parent; end\nclass One < Parent\n  def render; end\nend\n" +
        "class Two < Parent\n  def render; end\nend\n",
      "owned.rb": "class Owned\n  def render; end\n  def show; render; end\nend\nclass Kid < Owned; end\n",
      "single.rb": "class Template\n  def show; pretty; end\nend\nclass Only < Template\n  def pretty; end\nend\n",
    };
    await withBatch3Fixture("cg-ruby-shared-template-", sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const preview = (handle: string) => previewRenameInSnapshot(snapshot, { root, handle, newName: "display" });
      const shared = await preview("shared.rb:8:7");
      expect(shared.edits.map(({ range }) => range.start.line)).toEqual([2, 8]);
      expect(shared.safe).toBe(false);
      expectProvenRename(await preview("siblings.rb:3:7"));
      expectProvenRename(await preview("owned.rb:2:7"));
      expectProvenRename(await preview("single.rb:5:7"));
    });
  });

  it("refreshes Ruby extension rename doubt after changing the related file", async () => {
    const base = "module Base\n  def work; end\nend\n";
    const item = "class Item\n  extend Base\n  def self.work; end\nend\n";
    await withBatch3Fixture("cg-ruby-extend-edits-", { "base.rb": base, "item.rb": item }, async ({ root }) => {
      const file = path.join(root, "base.rb");
      const moved = path.join(root, "moved.rb");
      for (const [edit, safe] of [
        [async () => {}, false],
        [() => fsp.writeFile(file, "module Base; def unrelated; end; end\n"), true],
        [() => fsp.rm(file), false],
        [() => fsp.writeFile(file, base), false],
        [() => fsp.rename(file, moved), false],
        [() => fsp.rename(moved, file), false],
      ] as const) {
        await edit();
        expect((await previewMember(await coldSnapshot(root), "item.rb", "work")).safe).toBe(safe);
        for (const mode of [...WARM_BUILDS, REOPENED]) {
          const snapshot = await snapshotOf(root, await mode.build(root, { timings: {} }));
          expect((await previewMember(snapshot, "item.rb", "work")).safe, mode.name).toBe(safe);
        }
      }
    });
  });

  it.each([
    ["Gemfile", 'gem "zeitwerk"\n', false],
    ["app.gemspec", 'Gem::Specification.new { |spec| spec.add_dependency "railties" }\n', false],
    ["boot.rb", 'autoload :Something, "elsewhere"\n', false],
    ["Gemfile", 'gem "rack"\n', true],
  ])("checks Ruby file-name renames with %s evidence (%s)", async (file, source, safe) => {
    useTypeScriptEngine("a Ruby class that several files open");
    const sources = {
      [file]: source,
      "http_invoice.rb": "class HTTPInvoice; end\nmodule Decoy; end\n",
    };
    await withBatch3Fixture("cg-ruby-autoload-rename-", sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const invoice = { file: path.join(root, "http_invoice.rb"), line: 1, column: 7 };
      expect(await findReferences(snapshot.index, invoice)).toMatchObject({
        status: "ok",
        referenceCoverage: { state: "complete" },
      });
      const preview = await previewRenameInSnapshot(snapshot, {
        root,
        handle: "http_invoice.rb:1:7",
        newName: "Bill",
      });
      expect(preview.safe).toBe(safe);
      expectProvenRename(
        await previewRenameInSnapshot(snapshot, { root, handle: "http_invoice.rb:2:8", newName: "Different" }),
      );
    });
  });

  it("does not inherit rename doubt from an unread mixin of a Ruby subclass", async () => {
    useTypeScriptEngine("an override in Ruby");
    const sources = { "types.rb": "class Base; def alone; end; end\nclass Child < Base; include Outside; end\n" };
    await withBatch3Fixture("cg-ruby-unread-child-", sources, async ({ root }) => {
      expectProvenRename(await previewMember(await coldSnapshot(root), "types.rb", "alone"));
    });
  });

  it("keeps Ruby constant visibility symbols unedited and unsafe", async () => {
    useTypeScriptEngine("a Ruby name that a word makes");
    const sources = {
      "a.rb": "class Box\n  Limit = 1\n  Spare = 2\n  private_constant :Spare, :Limit\n  Public = 3\nend\n",
      "decoy.rb": "class Other\n  Limit = 2\n  def display; Limit; end\nend\n",
    };
    await withBatch3Fixture("cg-ruby-constant-visibility-", sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const preview = async (line: number, newName: string) => {
        const def = await goToDefinition(snapshot.index, { file: path.join(root, "a.rb"), line, column: 3 });
        if (def.status !== "ok" || !def.definition) throw new Error("Expected a Ruby constant definition");
        return previewRenameInSnapshot(snapshot, { root, handle: symbolId(def.definition), newName });
      };
      const limit = await preview(2, "NewLimit");
      const refs = await findReferences(snapshot.index, { file: path.join(root, "a.rb"), line: 2, column: 3 });
      expect(refs).toMatchObject({ status: "ok", referenceCoverage: { state: "partial" } });
      expect(limit.safe).toBe(false);
      expect(limit.edits.map(({ range }) => range.start.line)).not.toContain(4);
      expectProvenRename(await preview(5, "NewPublic"));
      const other = await findReferences(snapshot.index, { file: path.join(root, "decoy.rb"), line: 2, column: 3 });
      expect(other).toMatchObject({ status: "ok", referenceCoverage: { state: "complete" } });
      const renamed = await previewRenameInSnapshot(snapshot, {
        root,
        handle: "decoy.rb:2:3",
        newName: "Maximum",
      });
      expectProvenRename(renamed);
      expect(renamed.edits.map(({ file }) => file)).toEqual(["decoy.rb", "decoy.rb"]);
    });
  });

  it.each(["{ x: }", "publish(x:)"])("refuses to rename a Ruby local used in %s shorthand", async (use) => {
    const sources = { "a.rb": `def go\n  x = 1\n  y = 2\n  ${use}\n  { y: 3 }\n  y\nend\n` };
    expect((await renameInFixture(sources, { file: "a.rb", name: "x" }, "nextX")).safe).toBe(false);
    expectProvenRename(await renameInFixture(sources, { file: "a.rb", name: "y" }, "nextY"));
  });

  it("keeps Ruby callbacks fixed without reserving the same local name", async () => {
    const file = "item.rb";
    const sources = {
      [file]:
        "class Item\n  def self.inherited(child); end\n  def inspect; 'Item'; end\n  def render\n    inspect = 1\n    inspect\n  end\nend\n",
    };
    for (const [line, name] of [
      [2, "inherited"],
      [3, "inspect"],
    ] as const) {
      const method = await renameInFixture(sources, { file, name, line }, "new_name");
      expect(method).toMatchObject({ safe: false, conflicts: [{ reason: "invalid_identifier" }] });
    }
    expectProvenRename(await renameInFixture(sources, { file, name: "inspect", line: 5 }, "label"));
  });

  it.each([
    ["  x, y = y, x if flip", [2, 4, 4, 5]],
    ["  begin; run; rescue StandardError => x; end", [2, 4, 5]],
    ["  for x in values; end", [2, 4, 5]],
  ])("keeps a listed Ruby local rebinding complete in `%s`", async (update, lines) => {
    const sources = { "a.rb": `def render\n  x = nil\n  y = nil\n${update}\n  [x, y]\nend\n` };
    await withBatch3Fixture("cg-ruby-listed-rebind-", sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const refs = await findReferences(snapshot.index, { file: path.join(root, "a.rb"), line: 2, column: 3 });
      expect(refs).toMatchObject({ status: "ok", referenceCoverage: { state: "complete" } });
      const preview = await previewRenameInSnapshot(snapshot, { root, handle: "a.rb:2:3", newName: "result" });
      expectProvenRename(preview);
      expect(preview.edits.map(({ range }) => range.start.line).sort()).toEqual(lines);
    });
  });

  it("refuses to rename a Ruby local apart from an unlisted destructuring binding", async () => {
    useTypeScriptEngine("a Ruby variable");
    const file = "item.rb";
    const sources = { [file]: "def render\n  x, z = [3, 4]\n  y = 2\n  x = x + 1\n  x + y + z\nend\n" };
    await withBatch3Fixture("cg-ruby-destructured-local-", sources, async ({ root }) => {
      const snapshot = await coldSnapshot(root);
      const request = { file: path.join(root, file), line: 4, column: 3 };
      expect(await findReferences(snapshot.index, request)).toMatchObject({
        status: "ok",
        referenceCoverage: { state: "partial" },
      });
      const rebound = await previewRenameInSnapshot(snapshot, { root, handle: `${file}:4:3`, newName: "value" });
      expect(rebound.safe).toBe(false);
      expectProvenRename(await previewRenameInSnapshot(snapshot, { root, handle: `${file}:3:3`, newName: "other" }));
    });
  });

  it("keeps a Ruby writer rename unsafe", async () => {
    useTypeScriptEngine("a Ruby name that a word makes");
    const sources = { "a.rb": "class W\n  def label=(v)\n    @label = v\n  end\n  def label; end\nend\n" };
    const target = { file: "a.rb", name: "label=" };
    expect(await preview(sources, target, "other")).toMatchObject({
      safe: false,
      unsafe: ["2:unsupported_syntax:label="],
      conflicts: [],
    });
    expect(await preview(sources, target, "other=")).toMatchObject({ safe: false, conflicts: ["invalid_identifier"] });
  });

  it("does not give a Ruby local a method's suffix", async () => {
    const result = await preview({ "a.rb": "def go\n  x = 1\n  x\nend\n" }, { file: "a.rb", name: "x" }, "y?");
    expect(result.conflicts).toEqual(["invalid_identifier"]);
  });

  it.each(["other", "$other"])("keeps the `$` of a PHP variable renamed to %s", async (newName) => {
    const result = await preview(
      { "a.php": "<?php\n$tool = 1;\n$tool += 2;\necho $tool;\n", "b.php": "<?php\nfunction tool() {}\ntool();\n" },
      { file: "a.php", name: "$tool" },
      newName,
    );
    expect(result).toMatchObject({
      safe: true,
      edits: ["a.php:2 $tool->$other", "a.php:3 $tool->$other", "a.php:4 $tool->$other"],
    });
  });

  it.each(["other", "$other"])("finds the PHP variable already written `$other` for %s", async (newName) => {
    const sources = { "a.php": "<?php\n$tool = 1;\n$other = 2;\necho $tool . $other;\n" };
    const result = await preview(sources, { file: "a.php", name: "$tool" }, newName);
    expect(result).toMatchObject({ safe: false, conflicts: ["name_collision"] });
  });

  it.each([
    { form: "declared-only", line: 3, member: "public $size;", use: "$size = 1; return $size;" },
    { form: "static", line: 3, member: "public static $size;", use: "return self::$size;" },
    { form: "promoted", line: 3, member: "function __construct(public int $size = 0) {}", use: "return 1;" },
  ])("keeps a $form PHP property rename unsafe", async ({ line, member, use }) => {
    const source = `<?php\nclass A {\n  ${member}\n  function g() { ${use} }\n}\nclass B { private $width; }\n`;
    const result = await preview({ "a.php": source }, { file: "a.php", name: "$size", line }, "width");
    const unsafe = [
      ...byEngine("the reason of an open PHP list", [], [`${line}:dynamic_access:$size`]),
      `${line}:unsupported_syntax:$size`,
    ];
    expect(result).toMatchObject({ safe: false, conflicts: [], unsafe });
    expect(result.edits[0]).toBe(`a.php:${line} $size->$width`);
    for (const edit of result.edits) expect(edit).toMatch(/^a\.php:[34] \$?size->\$?width$/u);
  });

  it.each([
    ["a.ts", "export function run() { const size = 1;\n  return size; }\n"],
    ["a.cs", "class Box { int size;\n  int Run() => size; }\n"],
    ["a.py", "size = 1\nprint(size)\n"],
  ])("renames in %s behind a byte order mark", async (file, source) => {
    const place = (text: string) => `${file}:${text}`;
    for (const mark of ["", "\uFEFF"]) {
      const result = await preview({ [file]: mark + source }, { file, name: "size" }, "width");
      expect(result).toMatchObject({ safe: true, unsafe: [], conflicts: [] });
      expect(result.edits).toEqual([place("1 size->width"), place("2 size->width")]);
    }
  });

  it("does not widen the new names a Java, Sass, Vue or Svelte rename accepts", async () => {
    const java = await preview(
      { "A.java": "class A {\n  static void f() {}\n}\n" },
      { file: "A.java", name: "f" },
      "$g",
    );
    expect(java.conflicts).toEqual(["invalid_identifier"]);
    const sass = await preview({ "a.scss": "$color: red;\n" }, { file: "a.scss", name: "$color" }, "$--x");
    expect(sass.conflicts).toEqual(["invalid_identifier"]);
    for (const file of ["a.vue", "a.svelte"]) {
      const sources = { [file]: "<script>\nconst el = 1;\nexport const twice = el + el;\n</script>\n" };
      const script = await preview(sources, { file, name: "el" }, "$other");
      expect(script.conflicts, file).toEqual(["invalid_identifier"]);
    }
  });
});
