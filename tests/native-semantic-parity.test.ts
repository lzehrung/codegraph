import { TERRAFORM_DEPENDENCY } from "./helpers/terraform-dependency-fixture.js";
import { byEngine, useTypeScriptEngine } from "./helpers/engine.js";
import { findRenameReferences } from "../src/indexer/navigation.js";
import type { SymbolDef } from "../src/indexer/types.js";
import {
  MEMBER_SELECTOR_FIXTURES,
  RUST_QUALIFIED_ITEM_FIXTURE,
  RUST_NAMESPACE_COLLISION_FIXTURE,
  RUST_RETURN_RECORD_FIXTURE,
  expectRustQualifiedItemGoto,
  expectMemberSelectorRename,
  expectMemberSelectorGoto,
  expectMemberSelectorReferences,
  expectMemberSelectorGraph,
  expectMemberSelectorCacheTransitions,
  RUST_SELECTOR_NAMESPACE_SOURCES,
  expectRustSelectorNamespace,
  withMemberSelectorFixture,
} from "./helpers/member-selector-fixture.js";
import { RUST_PARENT_PATHS, rustSuperAnswers, rustSuperSources } from "./helpers/rust-super-import-fixture.js";
import { BATCH3_CASES } from "./helpers/header-parameter-fixture.js";
import {
  eachIndexMode,
  expectGoto,
  expectReferences,
  placeOf,
  withBatch3Fixture,
  type Place,
  type Sources,
} from "./helpers/csharp-java-batch3-fixture.js";
import { headerCallableFixture, uncertainHeaderCallables } from "./helpers/header-callable-fixture.js";
import {
  GO_PACKAGE_QUALIFIER_SOURCES,
  expectGoPackageQualifierGoto,
  expectGoPackageQualifierReferences,
  expectGoPackageQualifierRenameAndGraph,
} from "./helpers/go-package-qualifier-fixture.js";
import {
  GO_TYPE_REFERENCE_SOURCES,
  expectGoResultTypeGoto,
  expectGoResultTypeReferences,
  expectGoResultTypeRenameAndGraph,
} from "./helpers/go-type-reference-fixture.js";
import {
  expectGoBuildTagCacheTransitions,
  expectGoLiteralKeyCacheTransitions,
} from "./helpers/go-literal-key-fixture.js";
import { expectGoBuildTagCallableCacheTransitions } from "./helpers/go-build-tag-callable-fixture.js";
import { expectGoCrossPackagePromotionCacheTransitions } from "./helpers/go-cross-package-promotion-fixture.js";
import {
  GO_INTERFACE_METHOD_SOURCES,
  expectGoInterfaceMethodCacheTransitions,
  expectGoInterfaceMethodGoto,
  expectGoInterfaceMethodReferences,
  expectGoInterfaceMethodRenameAndGraph,
} from "./helpers/go-interface-method-fixture.js";
import { expectGoReceiverOwnerCacheTransitions } from "./helpers/go-receiver-owner-fixture.js";
import { expectGoWrittenReceiverTransitions } from "./helpers/go-written-receiver-fixture.js";
import { expectGoPromotionReadabilityTransitions } from "./helpers/go-promotion-readability-fixture.js";
import { cFamilyHeaders, elaboratedTagFixture } from "./helpers/c-family-elaborated-tags.js";
import {
  CSHARP_BATCH5_SOURCES,
  JAVA_BATCH5_SOURCES,
  expectBatch5CacheTransitions,
} from "./helpers/csharp-java-batch5-fixture.js";
import {
  expectTypeScriptSplitMethods,
  typescriptSplitMethodSources,
} from "./helpers/typescript-split-method-fixture.js";
import {
  TYPESCRIPT_MEMBER_CALL_CASES,
  TYPESCRIPT_MEMBER_CALL_SOURCES,
} from "./helpers/typescript-member-calls-fixture.js";
import {
  expectCsharpGlobalUsingGraph,
  expectCsharpGlobalUsingNavigation,
  expectCsharpGlobalUsingReferences,
  withCsharpGlobalUsingFixture,
} from "./helpers/csharp-global-using-fixture.js";
import {
  PYTHON_DECORATED_CASES,
  PYTHON_DECORATED_EXPORT_SOURCES,
  PYTHON_DECORATED_LOCAL_READS,
  PYTHON_DECORATED_SOURCES,
} from "./helpers/python-decorated-definition-fixture.js";
import {
  expectPythonModuleExports,
  PYTHON_MODULE_EXPORT_CASES,
  PYTHON_MODULE_EXPORT_SOURCES,
  PYTHON_MODULE_REBIND,
  PYTHON_MODULE_REBIND_SOURCES,
  pythonModuleRebindSites,
} from "./helpers/python-module-export-fixture.js";
import {
  expectPythonPlainConsumers,
  expectPythonPlainDeclaration,
  PYTHON_PLAIN_DECLARATION_CASES,
  PYTHON_PLAIN_DECLARATION_SOURCES,
} from "./helpers/python-plain-declaration-fixture.js";
import { PYTHON_SIGNATURE_SOURCES, pythonSignatureAnswers } from "./helpers/python-signature-fixture.js";
import { PYTHON_ATTRIBUTE_SOURCES, pythonAttributeAnswers } from "./helpers/python-attribute-fixture.js";
import {
  coldSnapshot,
  detailedEdges,
  probeAnswers,
  snapshotOf,
  type ProbeSites,
  type Site,
} from "./helpers/warm-builds.js";
import {
  PARAMETER_PROPERTY,
  PARAMETER_PROPERTY_SOURCES,
  REPO_SAVE,
} from "./helpers/typescript-parameter-properties-fixture.js";
import {
  EARLY_CALLS,
  expectPythonForwardClosure,
  PYTHON_FORWARD_PROBE,
  PYTHON_FORWARD_SOURCES,
} from "./helpers/python-forward-closure-fixture.js";
import {
  expectPythonConditionalClosure,
  pythonConditionalClosure,
  PYTHON_CONDITIONAL_CLOSURES,
} from "./helpers/python-conditional-closure-fixture.js";
import {
  expectPythonReboundClosure,
  pythonReboundClosure,
  type ReboundClosureFixture,
} from "./helpers/python-rebound-closure-fixture.js";
import {
  expectKeywordArgumentCacheTransitions,
  KEYWORD_ARGUMENT_FIXTURES,
} from "./helpers/keyword-argument-fixture.js";
import { DESIGNATOR_USES_FIXTURES, expectDesignatorUses } from "./helpers/designator-uses-fixture.js";
import { expectRustWrittenReceiverTransitions } from "./helpers/rust-written-receiver-fixture.js";
import { expectRustGlobImportTransitions } from "./helpers/rust-glob-import-fixture.js";
import {
  expectRustBlockParentGlobTransitions,
  expectRustInlineImportTransitions,
  expectRustInlineSelfTransitions,
  expectRustQualifiedTypeEdges,
} from "./helpers/rust-inline-module-fixture.js";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import type { BuildReport } from "../src/indexer/types.js";
import { formatAgentSymbolHandle } from "../src/agent/handles.js";
import { createAgentSession, type AgentProjectSnapshot } from "../src/agent/session.js";
import { workspaceSymbolsInSnapshot } from "../src/agent/workspace-symbols.js";
import {
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildProjectIndexIncremental,
  buildSymbolGraph,
  buildSymbolGraphDetailed,
  extractSqlFactsFromSource,
  findReferences,
  goToDefinition,
  listSymbols,
  SymbolKind,
  symbolId,
  type ProjectIndex,
  type SqlFactKind,
} from "../src/index.js";
import { resolveExport } from "../src/indexer/navigation-resolve.js";
import { defNodeId } from "../src/graphs/symbol-graph.js";
import * as nativeRuntime from "../src/native/tree-sitter-native.js";
import { findImplementations } from "../src/indexer/type-hierarchy.js";
import { KOTLIN_UNICODE_FILES, KOTLIN_UNICODE_LINES, KOTLIN_UNICODE_NAMES } from "./helpers/kotlin-unicode-fixture.js";
import { INTERFACE_INHERITANCE_FIXTURES, expectInterfaceInheritance } from "./helpers/interface-inheritance-fixture.js";
import {
  expectInheritedMethodSafety,
  INHERITED_METHOD_LANGUAGES,
  INHERITED_METHOD_SOURCES,
} from "./helpers/inherited-method-rename-fixture.js";
import { QUALIFIED_BASE_FIXTURES, expectQualifiedBases } from "./helpers/qualified-base-fixture.js";
import { PYTHON_DOTTED_IMPORT_FILES, expectPythonDottedImports } from "./helpers/python-dotted-import-fixture.js";
import {
  PYTHON_SRC_CHILD_BOUNDARY,
  PYTHON_SRC_CHILD_FILES,
  PYTHON_SRC_INSIDE_FILES,
  PYTHON_SRC_LAYOUT_FILES,
} from "./helpers/python-src-layout-fixture.js";
import {
  KOTLIN_SECONDARY_CONSTRUCTOR_FILES,
  expectKotlinSecondaryConstructorHierarchy,
} from "./helpers/kotlin-secondary-constructor-fixture.js";
import {
  KOTLIN_QUOTED_BOUNDARY_FILES,
  KOTLIN_QUOTED_BOUNDARY_LINES,
  KOTLIN_QUOTED_FILES,
  KOTLIN_QUOTED_LINES,
  KOTLIN_QUOTED_SCOPE_FILES,
  KOTLIN_QUOTED_SCOPE_LINES,
} from "./helpers/kotlin-quoted-fixture.js";
import { fileIdentityKey, normalizePath } from "../src/util/paths.js";
import { columnOf, writeFixtureFiles } from "./languages/callable-consumer-fixtures.js";
import {
  expectSwiftAccuracyGoto,
  expectSwiftAccuracyGraph,
  expectSwiftAccuracyReferences,
  SWIFT_ACCURACY_SOURCES,
  expectSwiftRequirementGoto,
  expectSwiftRequirementReferences,
  SWIFT_REQUIREMENT_SOURCES,
} from "./helpers/swift-accuracy-fixture.js";
import { JVM_PACKAGE_IMPORT_CASES, JVM_PACKAGE_IMPORT_SOURCES } from "./helpers/jvm-package-import-fixture.js";
import { expectReferenceDoubt } from "./helpers/coverage-witness.js";
import { KOTLIN_DEFAULT_PACKAGE_SOURCES } from "./helpers/kotlin-default-package-fixture.js";
import { KOTLIN_UNREAD_TAIL_LINE } from "./helpers/kotlin-unread-tail-fixture.js";
import {
  KOTLIN_EXTENSION_RECEIVER_LINES,
  KOTLIN_EXTENSION_RECEIVER_SOURCES,
} from "./helpers/kotlin-extension-receiver-fixture.js";
import {
  expectKotlinReceiverReview,
  KOTLIN_RECEIVER_REVIEW_SOURCES,
} from "./helpers/kotlin-receiver-review-fixture.js";
import {
  JVM_QUALIFIED_REVIEW_CASES,
  JVM_VALUE_SHADOW_CASES,
  QUALIFIED_TYPE_CASES,
} from "./helpers/qualified-type-import-fixture.js";
import {
  jvmIncompleteWildcardSources,
  JVM_INCOMPLETE_WILDCARD_CALLS,
  JVM_INCOMPLETE_WILDCARD_CALLABLE_REFERENCES,
  JVM_INCOMPLETE_WILDCARD_REFERENCES,
} from "./helpers/jvm-incomplete-wildcard-fixture.js";
import {
  expectTypeParameterReceiverRow,
  TYPE_PARAMETER_RECEIVER_ROWS,
} from "./helpers/type-parameter-receiver-fixture.js";
import {
  CSHARP_ALIAS_SHADOW_FILES,
  CSHARP_ALIAS_BOUNDARIES,
  csharpAliasBoundaryFixture,
} from "./helpers/csharp-alias-shadow-fixture.js";
import {
  CSHARP_INHERITED_ALIAS_CASES,
  CSHARP_INHERITED_ALIAS_CALL_CASES,
  CSHARP_INHERITED_TYPE_CASES,
} from "./helpers/csharp-inherited-alias-fixture.js";
import {
  expectInheritedAliasConsumers,
  expectInheritedAliasCallConsumers,
  expectInheritedTypeConsumers,
} from "./helpers/csharp-inherited-alias-assertions.js";
import { CSHARP_DOTTED_USING_CASES, expectDottedUsingConsumers } from "./helpers/csharp-dotted-using-fixture.js";
import {
  CSHARP_INSTANTIATED_RECEIVER_SCOPES,
  csharpInstantiatedReceiverFixture,
  expectInstantiatedReceiverConsumers,
} from "./helpers/csharp-instantiated-receiver-fixture.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import {
  CSHARP_NEARER_RECEIVER_CASES,
  csharpNearerReceiverFixture,
  CSHARP_QUALIFIED_RECEIVER_TYPES,
  csharpQualifiedReceiverFixture,
} from "./helpers/csharp-qualified-receiver-fixture.js";
import {
  CSHARP_ALIAS_CALL_SPELLINGS,
  CSHARP_GENERIC_ALIAS_CASES,
  csharpAliasCallFixture,
  csharpGenericAliasReceiverFixture,
} from "./helpers/csharp-alias-call-fixture.js";
import {
  RESTORED_DECLARATION_FIXTURES,
  withRestoredDeclarationImport,
} from "./helpers/restored-declaration-import-fixture.js";
import {
  DUPLICATE_DECLARATION_CASES,
  withDuplicateDeclarations,
} from "./helpers/duplicate-declaration-import-fixture.js";
import { SWIFT_QUOTED_SOURCES, swiftQuotedSite } from "./helpers/swift-quoted-fixture.js";
import {
  RUBY_MEMBER_SOURCES,
  RUBY_SUFFIX_SOURCES,
  expectRubyMemberCalls,
  expectRubyMemberGoto,
  expectRubyMemberReferences,
  expectRubySuffixCoverage,
} from "./helpers/ruby-member-names-fixture.js";
import {
  RUBY_SCOPE_SOURCES,
  expectRubyScopeCalls,
  expectRubyScopeGoto,
  expectRubyScopeReferences,
} from "./helpers/ruby-generated-scope-fixture.js";
import {
  PHP_PATH_IMPORT_FORMS,
  PHP_PATH_MAPPINGS,
  phpPathFallbackFixture,
} from "./helpers/php-path-fallback-fixture.js";
import { PHP_ACCURACY_LINES, PHP_ACCURACY_SOURCES } from "./helpers/php-accuracy-fixture.js";
import {
  expectPhpQualifiedGraphs,
  expectPhpUnindexedRootedExceptionGraph,
  PHP_QUALIFIED_NAME_FILES,
} from "./helpers/php-qualified-name-fixture.js";
import {
  CSHARP_SCOPE_READ_FILES,
  CSHARP_SCOPE_READ_LINES,
  KOTLIN_TYPE_PARAMETER_FILES,
  KOTLIN_TYPE_VALUE_FILES,
  KOTLIN_TYPE_VALUE_LINES,
  KOTLIN_TYPE_VALUE_TYPE_LINES,
  kotlinTypeParameterSites,
} from "./helpers/scope-binding-read-fixtures.js";

const nativeDescribe = nativeRuntime.isNativeTreeSitterAvailable() ? describe : describe.skip;
const sampleRoot = path.resolve(process.cwd(), "tests", "samples");
const tempDirs: string[] = [];

type SymbolExpectation = {
  file: string;
  names: string[];
};

type SqlFactExpectation = {
  file: string;
  facts: Array<{
    kind: SqlFactKind;
    objectName: string | null;
    relatedObjectName?: string | null;
  }>;
};

type SemanticExpectation = {
  root: string;
  files: string[];
  symbols?: SymbolExpectation[];
  sqlFacts?: SqlFactExpectation[];
  goto: {
    file: string;
    line: number;
    column: number;
    expectedStatus: "ok" | "not_found";
  };
  references: {
    file: string;
    line: number;
    column: number;
    expectedStatus: "ok" | "not_found";
  };
};

afterAll(async () => {
  for (const dir of tempDirs) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

function normalizeFile(file: string): string {
  return path.resolve(file).replace(/\\/g, "/");
}

function normalizeSymbols(
  index: ProjectIndex,
  expectations: SymbolExpectation[] | undefined,
): Record<string, string[]> {
  if (!expectations) {
    return {};
  }
  const normalized: Record<string, string[]> = {};
  for (const expectation of expectations) {
    const file = normalizeFile(expectation.file);
    const actualNames = listSymbols(index, { file })
      .map((symbol) => symbol.name)
      .sort();
    const actualNameSet = new Set(actualNames);
    expect(actualNames.length, `expected indexed symbols in ${file}`).toBeGreaterThan(0);
    const missingNames = expectation.names.filter((name) => !actualNameSet.has(name));
    expect(missingNames, `missing expected symbols in ${file}`).toEqual([]);
    normalized[file] = actualNames;
  }
  return normalized;
}

async function normalizeGoto(
  index: ProjectIndex,
  request: SemanticExpectation["goto"],
): Promise<
  | {
      status: "ok";
      file: string;
      line: number;
      provenance?: { resolution?: string; confidence?: string; backend?: string };
    }
  | { status: "not_found" }
> {
  const result = await goToDefinition(index, {
    file: normalizeFile(request.file),
    line: request.line,
    column: request.column,
  });
  if (result.status !== "ok") {
    return { status: "not_found" };
  }
  return {
    status: "ok",
    file: normalizeFile(result.definition.file),
    line: result.definition.range.start.line,
    ...(result.provenance ? { provenance: result.provenance } : {}),
  };
}

async function normalizeReferences(
  index: ProjectIndex,
  request: SemanticExpectation["references"],
): Promise<
  | {
      status: "ok";
      refs: string[];
      provenance?: { resolution?: string; confidence?: string; backend?: string };
    }
  | { status: "not_found" }
> {
  const result = await findReferences(index, {
    file: normalizeFile(request.file),
    line: request.line,
    column: request.column,
  });
  if (result.status !== "ok") {
    return { status: "not_found" };
  }
  return {
    status: "ok",
    refs: result.references.map((reference) => `${normalizeFile(reference.file)}:${reference.range.start.line}`).sort(),
    ...(result.provenance ? { provenance: result.provenance } : {}),
  };
}
type NormalizedGoto = Awaited<ReturnType<typeof normalizeGoto>>;
type NormalizedReferences = Awaited<ReturnType<typeof normalizeReferences>>;

function relativeFile(root: string, file: string): string {
  return path.relative(root, file).replace(/\\/g, "/");
}

function stableGotoSnapshot(root: string, result: NormalizedGoto): NormalizedGoto {
  if (result.status !== "ok") {
    return result;
  }
  return {
    status: "ok",
    file: relativeFile(root, result.file),
    line: result.line,
  };
}

function stableReferencesSnapshot(
  root: string,
  result: NormalizedReferences,
): { status: "ok"; refs: string[] } | { status: "not_found" } {
  if (result.status !== "ok") {
    return result;
  }
  return {
    status: "ok",
    refs: result.refs
      .map((reference) => {
        const [file, line] = reference.split(/:(?=\d+$)/);
        return `${relativeFile(root, file ?? "")}:${line ?? ""}`;
      })
      .sort(),
  };
}

async function buildSemanticIndex(expectation: SemanticExpectation): Promise<ProjectIndex> {
  return await buildProjectIndexFromFiles(expectation.root, expectation.files.map(normalizeFile));
}

function sampleExpectation(
  rootDir: string,
  files: string[],
  symbols: SymbolExpectation[] | undefined,
  goto: SemanticExpectation["goto"],
  references: SemanticExpectation["references"],
  sqlFacts?: SqlFactExpectation[],
): SemanticExpectation {
  const root = path.join(sampleRoot, rootDir);
  return {
    root,
    files: files.map((file) => path.join(root, file)),
    ...(symbols
      ? {
          symbols: symbols.map((expectation) => ({
            file: path.join(root, expectation.file),
            names: expectation.names,
          })),
        }
      : {}),
    ...(sqlFacts
      ? {
          sqlFacts: sqlFacts.map((expectation) => ({
            file: path.join(root, expectation.file),
            facts: expectation.facts,
          })),
        }
      : {}),
    goto: { ...goto, file: path.join(root, goto.file) },
    references: { ...references, file: path.join(root, references.file) },
  };
}

async function normalizeSqlFacts(
  expectations: SqlFactExpectation[] | undefined,
): Promise<Record<string, Array<{ kind: SqlFactKind; objectName: string | null; relatedObjectName: string | null }>>> {
  if (!expectations?.length) {
    return {};
  }
  const normalized: Record<
    string,
    Array<{ kind: SqlFactKind; objectName: string | null; relatedObjectName: string | null }>
  > = {};
  for (const expectation of expectations) {
    const file = normalizeFile(expectation.file);
    const source = await fsp.readFile(file, "utf8");
    const facts = extractSqlFactsFromSource(file, source);
    normalized[file] = expectation.facts.map((expected) => {
      const match = facts.find(
        (fact) =>
          fact.kind === expected.kind &&
          fact.objectName === expected.objectName &&
          (expected.relatedObjectName === undefined || fact.relatedObjectName === expected.relatedObjectName),
      );
      expect(
        match,
        `missing SQL fact ${expected.kind}:${expected.objectName} in ${relativeFile(path.dirname(file), file)}`,
      ).toBeDefined();
      return {
        kind: match!.kind,
        objectName: match!.objectName,
        relatedObjectName: match!.relatedObjectName,
      };
    });
  }
  return normalized;
}

async function expectNativeSemantics(expectation: SemanticExpectation): Promise<ProjectIndex> {
  const nativeIndex = await buildSemanticIndex(expectation);

  normalizeSymbols(nativeIndex, expectation.symbols);

  if (expectation.sqlFacts?.length) {
    const actualFacts = await normalizeSqlFacts(expectation.sqlFacts);
    expect(actualFacts).toEqual(
      Object.fromEntries(
        expectation.sqlFacts.map((entry) => [
          normalizeFile(entry.file),
          entry.facts.map((fact) => ({
            kind: fact.kind,
            objectName: fact.objectName,
            relatedObjectName: fact.relatedObjectName ?? null,
          })),
        ]),
      ),
    );

    const edgeKinds = new Set(["reads_from", "writes_to", "joins", "alters_table", "references_object"]);
    const definedObjectNames = new Set(
      expectation.sqlFacts.flatMap((entry) =>
        entry.facts
          .filter((fact) => fact.kind.startsWith("defines_") && fact.objectName)
          .map((fact) => fact.objectName as string),
      ),
    );
    const expectedEdgeFacts = expectation.sqlFacts.flatMap((entry) =>
      entry.facts
        .filter(
          (fact) =>
            edgeKinds.has(fact.kind) &&
            fact.objectName != null &&
            (definedObjectNames.has(fact.objectName) ||
              [...definedObjectNames].some(
                (defined) => defined === fact.objectName || defined.endsWith(`.${fact.objectName}`),
              )),
        )
        .map((fact) => ({
          from: normalizeFile(entry.file),
          raw: `sql:${fact.kind}:${fact.objectName}`,
        })),
    );
    for (const expectedEdge of expectedEdgeFacts) {
      expect(
        nativeIndex.graph.edges.some(
          (edge) =>
            normalizeFile(edge.from) === expectedEdge.from && edge.raw === expectedEdge.raw && edge.to.type === "file",
        ),
        `missing native SQL graph edge ${expectedEdge.raw} from ${relativeFile(expectation.root, expectedEdge.from)}`,
      ).toBe(true);
    }
  }

  const nativeGoto = await normalizeGoto(nativeIndex, expectation.goto);
  if (expectation.goto.expectedStatus === "ok") {
    expect(nativeGoto.status).toBe("ok");
    if (nativeGoto.status === "ok") {
      expect(expectation.files.map(normalizeFile)).toContain(nativeGoto.file);
      expect(nativeGoto.line).toBeGreaterThan(0);
    }
  } else {
    expect(nativeGoto).toEqual({ status: "not_found" });
  }

  const nativeReferences = await normalizeReferences(nativeIndex, expectation.references);
  expect({
    goto: stableGotoSnapshot(expectation.root, nativeGoto),
    references: stableReferencesSnapshot(expectation.root, nativeReferences),
  }).toMatchSnapshot();

  if (expectation.references.expectedStatus === "ok") {
    expect(nativeReferences.status).toBe("ok");
    if (nativeReferences.status === "ok") {
      const indexedFiles = new Set(expectation.files.map(normalizeFile));
      expect(nativeReferences.refs.length).toBeGreaterThan(0);
      for (const reference of nativeReferences.refs) {
        const [file] = reference.split(/:(?=\d+$)/);
        expect(indexedFiles.has(file ?? "")).toBeTruthy();
      }
    }
  } else {
    expect(nativeReferences).toEqual({ status: "not_found" });
  }
  return nativeIndex;
}

async function createRustPathAttributeCase(): Promise<SemanticExpectation> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-rust-path-"));
  tempDirs.push(root);
  const src = path.join(root, "src");
  await fsp.mkdir(src, { recursive: true });
  await fsp.writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "native-rust-path"\nversion = "0.1.0"\n');
  const libFile = path.join(src, "lib.rs");
  const customFile = path.join(src, "custom.rs");
  const decoyFile = path.join(src, "external.rs");
  const consumerFile = path.join(src, "consumer.rs");
  const importerDecoy = path.join(src, "decoy.rs");
  await fsp.writeFile(libFile, '#[path = "custom.rs"]\nmod external;\npub mod consumer;\n');
  await fsp.writeFile(customFile, "pub struct Thing;\n");
  await fsp.writeFile(decoyFile, "pub struct Decoy;\n");
  await fsp.writeFile(importerDecoy, "pub struct Thing;\n");
  await fsp.writeFile(
    consumerFile,
    [
      "use crate::external::Thing;",
      '#[path = "decoy.rs"]',
      "mod external;",
      "pub fn consume() {",
      "    let _t = Thing;",
      "}",
      "",
    ].join("\n"),
  );

  return {
    root,
    files: [libFile, customFile, decoyFile, consumerFile, importerDecoy],
    symbols: [
      {
        file: customFile,
        names: ["Thing"],
      },
    ],
    goto: {
      file: consumerFile,
      line: 5,
      column: "    let _t = Thing;".indexOf("Thing") + 1,
      expectedStatus: "ok",
    },
    references: {
      file: customFile,
      line: 1,
      column: 12,
      expectedStatus: "ok",
    },
  };
}

async function createRustPathOwnerCase(): Promise<SemanticExpectation> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-rust-path-owner-"));
  tempDirs.push(root);
  const src = path.join(root, "src");
  await fsp.mkdir(src, { recursive: true });
  await fsp.writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "path-owner"\nversion = "0.1.0"\n');
  const libFile = path.join(src, "lib.rs");
  const realFile = path.join(src, "real.rs");
  const orphanFile = path.join(src, "aaa_orphan.rs");
  const sharedFile = path.join(src, "shared.rs");
  await fsp.writeFile(libFile, "mod real;\npub struct RootThing;\n");
  await fsp.writeFile(realFile, '#[path = "shared.rs"]\nmod shared;\npub struct RealThing;\n');
  await fsp.writeFile(orphanFile, '#[path = "shared.rs"]\nmod shared;\npub struct OrphanThing;\n');
  await fsp.writeFile(
    sharedFile,
    ["use super::RealThing;", "pub fn take() -> RealThing {", "    RealThing", "}", ""].join("\n"),
  );

  return {
    root,
    files: [libFile, realFile, orphanFile, sharedFile],
    symbols: [
      {
        file: realFile,
        names: ["RealThing"],
      },
    ],
    goto: {
      file: sharedFile,
      line: 3,
      column: "    RealThing".indexOf("RealThing") + 1,
      expectedStatus: "ok",
    },
    references: {
      file: realFile,
      line: 3,
      column: "pub struct RealThing;".indexOf("RealThing") + 1,
      expectedStatus: "ok",
    },
  };
}

async function createRustPathOwnerAmbiguousCase(): Promise<SemanticExpectation> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-rust-path-owner-ambiguous-"));
  tempDirs.push(root);
  const src = path.join(root, "src");
  await fsp.mkdir(src, { recursive: true });
  await fsp.writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "path-owner-ambiguous"\nversion = "0.1.0"\n');
  const libFile = path.join(src, "lib.rs");
  const oneFile = path.join(src, "one.rs");
  const twoFile = path.join(src, "two.rs");
  const sharedFile = path.join(src, "shared.rs");
  await fsp.writeFile(libFile, "mod one;\nmod two;\n");
  await fsp.writeFile(oneFile, '#[path = "shared.rs"]\nmod shared;\npub struct OneThing;\n');
  await fsp.writeFile(twoFile, '#[path = "shared.rs"]\nmod shared;\npub struct TwoThing;\n');
  await fsp.writeFile(
    sharedFile,
    ["use super::OneThing;", "pub fn take() -> OneThing {", "    OneThing", "}", ""].join("\n"),
  );
  const usageColumn = "    OneThing".indexOf("OneThing") + 1;

  return {
    root,
    files: [libFile, oneFile, twoFile, sharedFile],
    symbols: [
      {
        file: oneFile,
        names: ["OneThing"],
      },
    ],
    goto: {
      file: sharedFile,
      line: 3,
      column: usageColumn,
      expectedStatus: "not_found",
    },
    references: {
      file: sharedFile,
      line: 3,
      column: usageColumn,
      expectedStatus: "not_found",
    },
  };
}

async function createRustPathOwnerCustomLibCase(): Promise<SemanticExpectation> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-rust-path-owner-custom-lib-"));
  tempDirs.push(root);
  const src = path.join(root, "src");
  const customDir = path.join(root, "custom");
  await fsp.mkdir(src, { recursive: true });
  await fsp.mkdir(customDir, { recursive: true });
  await fsp.writeFile(
    path.join(root, "Cargo.toml"),
    '[package]\nname = "path-owner-custom-lib"\nversion = "0.1.0"\n\n[lib]\npath = "custom/root.rs"\n',
  );
  const customFile = path.join(customDir, "root.rs");
  const strayLib = path.join(src, "lib.rs");
  const sharedFile = path.join(src, "shared.rs");
  await fsp.writeFile(customFile, '#[path = "../src/shared.rs"]\nmod shared;\npub struct CustomThing;\n');
  await fsp.writeFile(strayLib, '#[path = "shared.rs"]\nmod shared;\npub struct StrayThing;\n');
  await fsp.writeFile(
    sharedFile,
    ["use super::CustomThing;", "pub fn take() -> CustomThing {", "    CustomThing", "}", ""].join("\n"),
  );

  return {
    root,
    files: [customFile, strayLib, sharedFile],
    symbols: [
      {
        file: customFile,
        names: ["CustomThing"],
      },
    ],
    goto: {
      file: sharedFile,
      line: 3,
      column: "    CustomThing".indexOf("CustomThing") + 1,
      expectedStatus: "ok",
    },
    references: {
      file: customFile,
      line: 3,
      column: "pub struct CustomThing;".indexOf("CustomThing") + 1,
      expectedStatus: "ok",
    },
  };
}

async function createRustPathOwnerAutobinsCase(): Promise<SemanticExpectation> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-rust-path-owner-autobins-"));
  tempDirs.push(root);
  const src = path.join(root, "src");
  await fsp.mkdir(src, { recursive: true });
  await fsp.writeFile(
    path.join(root, "Cargo.toml"),
    '[package]\nname = "path-owner-autobins"\nversion = "0.1.0"\nautobins = false\n',
  );
  const libFile = path.join(src, "lib.rs");
  const realFile = path.join(src, "real.rs");
  const mainFile = path.join(src, "main.rs");
  const sharedFile = path.join(src, "shared.rs");
  await fsp.writeFile(libFile, "mod real;\n");
  await fsp.writeFile(realFile, '#[path = "shared.rs"]\nmod shared;\npub struct RealThing;\n');
  await fsp.writeFile(mainFile, '#[path = "shared.rs"]\nmod shared;\nfn main() {}\n');
  await fsp.writeFile(
    sharedFile,
    ["use super::RealThing;", "pub fn take() -> RealThing {", "    RealThing", "}", ""].join("\n"),
  );

  return {
    root,
    files: [libFile, realFile, mainFile, sharedFile],
    symbols: [
      {
        file: realFile,
        names: ["RealThing"],
      },
    ],
    goto: {
      file: sharedFile,
      line: 3,
      column: "    RealThing".indexOf("RealThing") + 1,
      expectedStatus: "ok",
    },
    references: {
      file: realFile,
      line: 3,
      column: "pub struct RealThing;".indexOf("RealThing") + 1,
      expectedStatus: "ok",
    },
  };
}

async function createRustPathOwnerNamedBinCase(): Promise<SemanticExpectation> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-rust-path-owner-named-bin-"));
  tempDirs.push(root);
  const src = path.join(root, "src");
  const binDir = path.join(src, "bin");
  await fsp.mkdir(binDir, { recursive: true });
  await fsp.writeFile(
    path.join(root, "Cargo.toml"),
    '[package]\nname = "named-bin"\nversion = "0.1.0"\nautobins = false\nautolib = false\n\n[[bin]]\nname = "tool"\n',
  );
  const ownerFile = path.join(binDir, "tool.rs");
  const decoyFile = path.join(src, "aaa_decoy.rs");
  const sharedFile = path.join(src, "shared.rs");
  await fsp.writeFile(ownerFile, '#[path = "../shared.rs"]\nmod shared;\npub struct NamedThing;\n');
  await fsp.writeFile(decoyFile, '#[path = "shared.rs"]\nmod shared;\npub struct DecoyThing;\n');
  await fsp.writeFile(
    sharedFile,
    ["use super::NamedThing;", "pub fn take() -> NamedThing {", "    NamedThing", "}", ""].join("\n"),
  );

  return {
    root,
    files: [ownerFile, decoyFile, sharedFile],
    symbols: [{ file: ownerFile, names: ["NamedThing"] }],
    goto: {
      file: sharedFile,
      line: 3,
      column: "    NamedThing".indexOf("NamedThing") + 1,
      expectedStatus: "ok",
    },
    references: {
      file: ownerFile,
      line: 3,
      column: "pub struct NamedThing;".indexOf("NamedThing") + 1,
      expectedStatus: "ok",
    },
  };
}

async function createRustPathOwnerExplicitLibCase(): Promise<SemanticExpectation> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-rust-path-owner-explicit-lib-"));
  tempDirs.push(root);
  const src = path.join(root, "src");
  await fsp.mkdir(src, { recursive: true });
  await fsp.writeFile(
    path.join(root, "Cargo.toml"),
    '[package]\nname = "explicit-lib"\nversion = "0.1.0"\nautolib = false\n\n[lib]\n',
  );
  const libFile = path.join(src, "lib.rs");
  const decoyFile = path.join(src, "aaa_decoy.rs");
  const sharedFile = path.join(src, "shared.rs");
  await fsp.writeFile(libFile, '#[path = "shared.rs"]\nmod shared;\npub struct LibThing;\n');
  await fsp.writeFile(decoyFile, '#[path = "shared.rs"]\nmod shared;\npub struct DecoyThing;\n');
  await fsp.writeFile(
    sharedFile,
    ["use super::LibThing;", "pub fn take() -> LibThing {", "    LibThing", "}", ""].join("\n"),
  );

  return {
    root,
    files: [libFile, decoyFile, sharedFile],
    symbols: [{ file: libFile, names: ["LibThing"] }],
    goto: {
      file: sharedFile,
      line: 3,
      column: "    LibThing".indexOf("LibThing") + 1,
      expectedStatus: "ok",
    },
    references: {
      file: libFile,
      line: 3,
      column: "pub struct LibThing;".indexOf("LibThing") + 1,
      expectedStatus: "ok",
    },
  };
}

async function createRustPathOwnerVirtualWorkspaceCase(): Promise<SemanticExpectation> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-rust-path-owner-virtual-ws-"));
  tempDirs.push(root);
  const src = path.join(root, "src");
  const pkgSrc = path.join(root, "pkg", "src");
  await fsp.mkdir(src, { recursive: true });
  await fsp.mkdir(pkgSrc, { recursive: true });
  await fsp.writeFile(path.join(root, "Cargo.toml"), '[workspace]\nmembers = ["pkg"]\n');
  await fsp.writeFile(path.join(root, "pkg", "Cargo.toml"), '[package]\nname = "pkg"\nversion = "0.1.0"\n');
  await fsp.writeFile(path.join(pkgSrc, "lib.rs"), "");
  const strayBuild = path.join(root, "build.rs");
  const ownerFile = path.join(src, "aaa_owner.rs");
  const sharedFile = path.join(src, "shared.rs");
  await fsp.writeFile(strayBuild, '#[path = "src/shared.rs"]\nmod shared;\npub struct WorkspaceThing;\n');
  await fsp.writeFile(ownerFile, '#[path = "shared.rs"]\nmod shared;\npub struct OwnerThing;\n');
  await fsp.writeFile(
    sharedFile,
    ["use super::OwnerThing;", "pub fn take() -> OwnerThing {", "    OwnerThing", "}", ""].join("\n"),
  );

  return {
    root,
    files: [strayBuild, ownerFile, sharedFile],
    symbols: [{ file: ownerFile, names: ["OwnerThing"] }],
    goto: {
      file: sharedFile,
      line: 3,
      column: "    OwnerThing".indexOf("OwnerThing") + 1,
      expectedStatus: "ok",
    },
    references: {
      file: ownerFile,
      line: 3,
      column: "pub struct OwnerThing;".indexOf("OwnerThing") + 1,
      expectedStatus: "ok",
    },
  };
}

async function createRustPathOwnerCustomChildCase(): Promise<SemanticExpectation> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-rust-path-owner-custom-child-"));
  tempDirs.push(root);
  const src = path.join(root, "src");
  const customDir = path.join(root, "custom");
  await fsp.mkdir(src, { recursive: true });
  await fsp.mkdir(path.join(customDir, "root"), { recursive: true });
  await fsp.writeFile(
    path.join(root, "Cargo.toml"),
    '[package]\nname = "custom-child"\nversion = "0.1.0"\n\n[lib]\npath = "custom/root.rs"\n',
  );
  const customRoot = path.join(customDir, "root.rs");
  const ownerFile = path.join(customDir, "owner.rs");
  const nestedDecoy = path.join(customDir, "root", "owner.rs");
  const sharedFile = path.join(src, "shared.rs");
  await fsp.writeFile(customRoot, "mod owner;\n");
  await fsp.writeFile(ownerFile, '#[path = "../src/shared.rs"]\nmod shared;\npub struct OwnerThing;\n');
  await fsp.writeFile(nestedDecoy, '#[path = "../../src/shared.rs"]\nmod shared;\npub struct NestedThing;\n');
  await fsp.writeFile(
    sharedFile,
    ["use super::OwnerThing;", "pub fn take() -> OwnerThing {", "    OwnerThing", "}", ""].join("\n"),
  );

  return {
    root,
    files: [customRoot, ownerFile, nestedDecoy, sharedFile],
    symbols: [{ file: ownerFile, names: ["OwnerThing"] }],
    goto: {
      file: sharedFile,
      line: 3,
      column: "    OwnerThing".indexOf("OwnerThing") + 1,
      expectedStatus: "ok",
    },
    references: {
      file: ownerFile,
      line: 3,
      column: "pub struct OwnerThing;".indexOf("OwnerThing") + 1,
      expectedStatus: "ok",
    },
  };
}

async function createRustPathOwnerRawIdentCase(): Promise<SemanticExpectation> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-rust-path-owner-raw-ident-"));
  tempDirs.push(root);
  const src = path.join(root, "src");
  await fsp.mkdir(src, { recursive: true });
  await fsp.writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "raw-ident"\nversion = "0.1.0"\n');
  const libFile = path.join(src, "lib.rs");
  const typeFile = path.join(src, "type.rs");
  const decoyFile = path.join(src, "aaa_decoy.rs");
  const sharedFile = path.join(src, "shared.rs");
  await fsp.writeFile(libFile, "mod r#type;\n");
  await fsp.writeFile(typeFile, '#[path = "shared.rs"]\nmod shared;\npub struct TypeThing;\n');
  await fsp.writeFile(decoyFile, '#[path = "shared.rs"]\nmod shared;\npub struct DecoyThing;\n');
  await fsp.writeFile(
    sharedFile,
    ["use super::TypeThing;", "pub fn take() -> TypeThing {", "    TypeThing", "}", ""].join("\n"),
  );

  return {
    root,
    files: [libFile, typeFile, decoyFile, sharedFile],
    symbols: [{ file: typeFile, names: ["TypeThing"] }],
    goto: {
      file: sharedFile,
      line: 3,
      column: "    TypeThing".indexOf("TypeThing") + 1,
      expectedStatus: "ok",
    },
    references: {
      file: typeFile,
      line: 3,
      column: "pub struct TypeThing;".indexOf("TypeThing") + 1,
      expectedStatus: "ok",
    },
  };
}

async function createTypeScriptNormalizationCase(): Promise<SemanticExpectation> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-semantic-"));
  tempDirs.push(root);
  const moduleFile = path.join(root, "module.ts");
  const consumerFile = path.join(root, "consumer.ts");

  await fsp.writeFile(
    moduleFile,
    [
      "class InternalClass {}",
      "export class ExportedClass {}",
      "const assigned = InternalClass;",
      "export = assigned;",
    ].join("\n"),
    "utf8",
  );
  await fsp.writeFile(
    consumerFile,
    ["import assigned = require('./module');", "const instance = new assigned();", "console.log(instance);"].join("\n"),
    "utf8",
  );

  return {
    root,
    files: [moduleFile, consumerFile],
    symbols: [
      {
        file: moduleFile,
        names: ["InternalClass", "ExportedClass", "assigned"],
      },
    ],
    goto: {
      file: consumerFile,
      line: 2,
      column: 22,
      expectedStatus: "ok",
    },
    references: {
      file: moduleFile,
      line: 3,
      column: 7,
      expectedStatus: "ok",
    },
  };
}

async function createImportedSuperclassMemberCase(kind: "ts" | "js"): Promise<SemanticExpectation> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-native-${kind}-super-imported-`));
  tempDirs.push(root);
  const baseFile = path.join(root, `base.${kind}`);
  const derivedFile = path.join(root, `derived.${kind}`);
  const typed = kind === "ts";
  const base = [
    "export default class Base {",
    typed ? "  helper(): number { return 1; }" : "  helper() { return 1; }",
    "}",
    "",
  ].join("\n");
  const derived = [
    'import Base from "./base";',
    "class Derived extends Base {",
    typed ? "  helper(): number { return 2; }" : "  helper() { return 2; }",
    typed ? "  run(): number { return super.helper(); }" : "  run() { return super.helper(); }",
    "}",
    "",
  ].join("\n");
  await fsp.writeFile(baseFile, base, "utf8");
  await fsp.writeFile(derivedFile, derived, "utf8");
  const callColumn = derived.split("\n")[3]!.indexOf("helper()") + 1;
  const defColumn = base.split("\n")[1]!.indexOf("helper()") + 1;
  return {
    root,
    files: [baseFile, derivedFile],
    goto: {
      file: derivedFile,
      line: 4,
      column: callColumn,
      expectedStatus: "ok",
    },
    references: {
      file: baseFile,
      line: 2,
      column: defColumn,
      expectedStatus: "ok",
    },
  };
}

async function createCppCallableRedeclarationCase(): Promise<SemanticExpectation> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-cpp-callable-redeclaration-"));
  tempDirs.push(root);
  const headerFile = path.join(root, "api.h");
  const implementationFile = path.join(root, "api.cpp");
  const consumerFile = path.join(root, "consumer.cpp");
  await fsp.writeFile(
    headerFile,
    [
      "namespace left { int run(int values[]);",
      "int pick();",
      "int pick(int);",
      "}",
      "namespace alias { inline namespace v1 { using left::pick; } }",
      "",
    ].join("\n"),
    "utf8",
  );
  await fsp.writeFile(
    implementationFile,
    ['#include "api.h"', "int left::run(int* value) { return *value; }", ""].join("\n"),
    "utf8",
  );
  await fsp.writeFile(
    consumerFile,
    [
      '#include "api.h"',
      "int call() { return left::run(nullptr); }",
      "int invalid() { return run(nullptr); }",
      "int missing() { return left::run(); }",
      "int extra() { return left::run(nullptr, nullptr); }",
      "int zero() { return alias::pick(); }",
      "int one() { return alias::pick(1); }",
      "int two() { return alias::pick(1, 2); }",
      "using left::pick;",
      "int direct_zero() { return pick(); }",
      "int direct_one() { return pick(1); }",
      "int direct_invalid() { return pick(1, 2); }",
      "",
    ].join("\n"),
    "utf8",
  );
  return {
    root,
    files: [headerFile, implementationFile, consumerFile],
    symbols: [{ file: headerFile, names: ["left", "run"] }],
    goto: { file: consumerFile, line: 2, column: 27, expectedStatus: "ok" },
    references: { file: headerFile, line: 1, column: 22, expectedStatus: "ok" },
  };
}

nativeDescribe("native semantic coverage", () => {
  it.each(["disk", "memory"] as const)(
    "updates a Terraform depends_on selector after a change of output (%s)",
    async (cache) => {
      const { sources, use, left, right } = TERRAFORM_DEPENDENCY;
      await withBatch3Fixture("cg-dependency-cache-", sources, async (fixture) => {
        const { root, files } = fixture;
        const main = files["main.tf"]!;
        const options = { cache, threads: 1 };
        await buildProjectIndex(root, options);
        const other = sources["main.tf"].replace("module.left.id, module.right", "module.left, module.right.id");
        const saved = files[right.file]! + ".old";
        for (const step of ["redirect", "remove", "return", "restore"]) {
          if (step === "redirect") await fsp.writeFile(main, other);
          if (step === "remove") await fsp.rename(files[right.file]!, saved);
          if (step === "return") await fsp.rename(saved, files[right.file]!);
          if (step === "restore") await fsp.writeFile(main, sources["main.tf"]);
          const current = step === "restore" ? fixture : { ...fixture, sources: { ...sources, "main.tf": other } };
          const target = step === "restore" ? left : right;
          if (cache === "disk") {
            closeDiskCacheDatabase(root, options);
            clearMemoryCache();
          }
          for (const index of [
            await buildProjectIndexIncremental(root, options),
            await buildProjectIndex(root, { cache: "off" }),
          ]) {
            await expectGoto(current, index, use, step === "remove" ? "not_found" : target);
            if (step !== "remove") await expectReferences(current, index, target, [target, use], "complete");
          }
        }
        closeDiskCacheDatabase(root, options);
      });
    },
  );
  it.each(["memory", "disk"] as const)(
    "requires proven Go method owners across native %s cache edits",
    async (cache) => {
      await expectGoReceiverOwnerCacheTransitions(cache);
    },
  );

  it("keeps native Go interface declarations, calls, references, and rename separate", async () => {
    await withBatch3Fixture("cg-native-go-interface-method-", GO_INTERFACE_METHOD_SOURCES, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        await expectGoInterfaceMethodReferences(fixture, index);
        await expectGoInterfaceMethodGoto(fixture, index);
        await expectGoInterfaceMethodRenameAndGraph(fixture, index);
      }),
    );
  });

  it.each(["memory", "disk"] as const)("retargets native Go interface calls across %s cache edits", async (cache) => {
    await expectGoInterfaceMethodCacheTransitions(cache);
  });

  it("keeps native Go result types in complete references and rename edits", async () => {
    await withBatch3Fixture("cg-native-go-results-", GO_TYPE_REFERENCE_SOURCES, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        await expectGoResultTypeReferences(fixture, index);
        await expectGoResultTypeGoto(fixture, index);
        await expectGoResultTypeRenameAndGraph(fixture, index);
      }),
    );
  });

  it.each(["memory", "disk"] as const)(
    "does not guess native Go promoted calls across %s cache edits",
    async (cache) => {
      await expectGoPromotionReadabilityTransitions(cache);
    },
  );

  it("keeps native Go import qualifier answers independent of local decoys", async () => {
    await withBatch3Fixture("cg-native-go-qualifier-", GO_PACKAGE_QUALIFIER_SOURCES, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        await expectGoPackageQualifierGoto(fixture, index);
        await expectGoPackageQualifierReferences(fixture, index);
        await expectGoPackageQualifierRenameAndGraph(fixture, index);
      }),
    );
  });

  it.each(["memory", "disk"] as const)("retargets native Go literal keys across %s cache edits", async (cache) => {
    await expectGoLiteralKeyCacheTransitions(cache);
  });

  it.each(["memory", "disk"] as const)("retargets native Go written receivers across %s edits", async (cache) => {
    await expectGoWrittenReceiverTransitions(cache);
  });

  it.each(["memory", "disk"] as const)("tracks cross-package Go promotion across %s cache edits", async (cache) => {
    await expectGoCrossPackagePromotionCacheTransitions(cache);
  });

  it.each(["memory", "disk"] as const)("proves Go build-tag counterparts across %s cache edits", async (cache) => {
    await expectGoBuildTagCacheTransitions(cache);
  });

  it.each(["memory", "disk"] as const)("tracks Go callable alternatives across %s cache edits", async (cache) => {
    await expectGoBuildTagCallableCacheTransitions(cache);
  });

  it.each(["memory", "disk"] as const)("matches cold Rust written receivers after %s cache edits", async (cache) => {
    await expectRustWrittenReceiverTransitions(cache);
  });

  it.each(["memory", "disk"] as const)(
    "matches cold Rust glob-imported types after %s cache edits to the supplying module",
    async (cache) => {
      await expectRustGlobImportTransitions(cache);
    },
  );

  it.each(["memory", "disk"] as const)("matches cold Rust inline imports after %s scope edits", async (cache) => {
    await expectRustInlineImportTransitions(cache);
  });

  it.each(["memory", "disk"] as const)("keeps a Rust parent glob in its block across %s scope edits", async (cache) => {
    await expectRustBlockParentGlobTransitions(cache);
  });

  it.each(["memory", "disk"] as const)("retargets Rust qualified type edges after %s import edits", async (cache) => {
    await expectRustQualifiedTypeEdges(cache);
  });

  it.each(["memory", "disk"] as const)("keeps Rust inline self paths local after %s qualifier edits", async (cache) => {
    await expectRustInlineSelfTransitions(cache);
  });

  it.each(RUST_PARENT_PATHS)("keeps native Rust super consumers for %s consistent after reopening", async (parent) => {
    await withBatch3Fixture("cg-rust-super-native-", rustSuperSources("named", parent), async (fixture) => {
      await eachIndexMode(fixture, async (index) => {
        await rustSuperAnswers(fixture.root, index, "named", [parent]);
      });
    });
  });

  it("keeps Rust namespace collisions consistent through native consumers and disk reloads", async () => {
    await withMemberSelectorFixture(RUST_NAMESPACE_COLLISION_FIXTURE, async (index, file, session, root) => {
      await expectMemberSelectorGoto(index, RUST_NAMESPACE_COLLISION_FIXTURE, file);
      await expectMemberSelectorReferences(index, RUST_NAMESPACE_COLLISION_FIXTURE, file);
      await expectMemberSelectorRename(session, RUST_NAMESPACE_COLLISION_FIXTURE, root, file);
      await expectMemberSelectorGraph(index, RUST_NAMESPACE_COLLISION_FIXTURE, file);
    });
    await expectMemberSelectorCacheTransitions(RUST_NAMESPACE_COLLISION_FIXTURE);
  });

  it("keeps Rust return and record bindings through native consumers and disk reloads", async () => {
    await withMemberSelectorFixture(RUST_RETURN_RECORD_FIXTURE, async (index, file, session, root) => {
      await expectMemberSelectorGoto(index, RUST_RETURN_RECORD_FIXTURE, file);
      await expectMemberSelectorReferences(index, RUST_RETURN_RECORD_FIXTURE, file);
      await expectMemberSelectorRename(session, RUST_RETURN_RECORD_FIXTURE, root, file);
      await expectMemberSelectorGraph(index, RUST_RETURN_RECORD_FIXTURE, file);
    });
    await expectMemberSelectorCacheTransitions(RUST_RETURN_RECORD_FIXTURE);
  });

  it.each([
    { language: "csharp" as const, sources: CSHARP_BATCH5_SOURCES },
    { language: "java" as const, sources: JAVA_BATCH5_SOURCES },
  ])("keeps $language bindings stable through incremental and reopened caches", async ({ language, sources }) => {
    await withBatch3Fixture("cg-batch5-cache-", sources, (fixture) => expectBatch5CacheTransitions(fixture, language));
  });

  it("preserves native qualified Rust item goto, references, and rename across cache reloads", async () => {
    await withMemberSelectorFixture(RUST_QUALIFIED_ITEM_FIXTURE, async (index, file, session, root) => {
      await expectRustQualifiedItemGoto(index, file);
      await expectMemberSelectorReferences(index, RUST_QUALIFIED_ITEM_FIXTURE, file);
      await expectMemberSelectorRename(session, RUST_QUALIFIED_ITEM_FIXTURE, root, file);
    });
  });

  it("preserves native Rust namespace roots and aliased import sources beside member selector exclusions", async () => {
    await withBatch3Fixture("cg-rust-selector-namespaces-native-", RUST_SELECTOR_NAMESPACE_SOURCES, async (fixture) => {
      await eachIndexMode(fixture, async (index) => {
        await expectRustSelectorNamespace(index, fixture.files);
      });
    });
  });

  it.each(MEMBER_SELECTOR_FIXTURES)(
    "keeps $language member selector answers cold-equivalent after edits, renames, deletes, and restores",
    async (fixture) => {
      useTypeScriptEngine("a Ruby call on a known value", /'?ruby'?/);
      useTypeScriptEngine("a member of a known C or C++ value", /keeps 'c' member s/u);
      await expectMemberSelectorCacheTransitions(fixture);
    },
  );

  it.each(Object.values(KEYWORD_ARGUMENT_FIXTURES))(
    "keeps $language argument-label answers identical in cold, warm memory, and reopened disk builds",
    async (fixture) => {
      await expectKeywordArgumentCacheTransitions(fixture);
    },
    // About 30 consumer passes per language. A timed-out case keeps running and clears the shared memory cache,
    // which fails the next case's cache assertion, so the limit must cover a loaded machine.
    120_000,
  );

  it.each(Object.values(DESIGNATOR_USES_FIXTURES))(
    "excludes $language designator uses of decoys in cold, memory, and reopened disk builds",
    async (fixture) => {
      useTypeScriptEngine("the package of a Java or Kotlin file", /\bjava\b/);
      await withBatch3Fixture("cg-designator-uses-", fixture.sources, async (project) => {
        const { root } = project;
        const options = { threads: 1, logLevel: "silent" } as const;
        try {
          for (const cache of ["off", "memory", "disk"] as const) {
            await expectDesignatorUses(project, await buildProjectIndex(root, { ...options, cache }), fixture);
          }
          clearMemoryCache();
          closeDiskCacheDatabase(root);
          const report: BuildReport = { timings: {} };
          const reopened = await buildProjectIndex(root, { ...options, cache: "disk", report });
          expect(report.files).toMatchObject({ cached: reopened.byFile.size });
          await expectDesignatorUses(project, reopened, fixture);
        } finally {
          closeDiskCacheDatabase(root);
        }
      });
    },
  );

  it.each(MEMBER_SELECTOR_FIXTURES)(
    "preserves $language member selector native consumers across cache reloads",
    async (fixture) => {
      useTypeScriptEngine("a Ruby call on a known value", /'?ruby'?/);
      useTypeScriptEngine("a member of a known C or C++ value", /preserves 'c' member s/u);
      await withMemberSelectorFixture(fixture, async (index, file) => {
        await expectMemberSelectorGoto(index, fixture, file);
        await expectMemberSelectorReferences(index, fixture, file);
        await expectMemberSelectorGraph(index, fixture, file);
      });
    },
  );

  it.each(BATCH3_CASES)(
    "keeps $language $name identical through the native runtime and a reopened disk cache",
    async ({ sources, check }) => {
      useTypeScriptEngine(
        "a label of a Java switch",
        /java' 'unproven switch subject enum and fiel…|java' 'same-package enum label uncertainty|java' 'unrelated switch label constants|java' 'switch labels, lambda parameters, and…|java' 'pattern variables and annotation elem…|java' 'annotation key coverage/,
      );
      await withBatch3Fixture("cg-batch3-native-", sources, async (fixture) => {
        await eachIndexMode(fixture, async (index) => {
          for (const module of index.byFile.values()) {
            // Project manifests delimit compilation units; they are not C# source for the native parser.
            if (module.file.endsWith(".csproj")) continue;
            expect(module.nativeOutcome, module.file).toBe("used");
          }
          await check(fixture, index);
        });
      });
    },
  );
  it.each(["ts", "tsx"] as const)(
    "retains native %s split methods across cold and reopened caches",
    async (extension) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-split-methods-"));
      tempDirs.push(root);
      await writeFixtureFiles(root, typescriptSplitMethodSources(extension));
      for (const cache of ["off", "disk", "disk"] as const) {
        const index = await buildProjectIndex(root, { cache, threads: 1 });
        for (const module of index.byFile.values()) expect(module.nativeOutcome).toBe("used");
        await expectTypeScriptSplitMethods(index, root, extension);
      }
    },
  );

  it("keeps TypeScript member call targets current in memory, disk, and reopened detailed graphs", async () => {
    await withBatch3Fixture("cg-ts-member-call-cache-", TYPESCRIPT_MEMBER_CALL_SOURCES, async ({ root, files }) => {
      const cacheOptions = { cacheDir: path.join(root, ".codegraph"), threads: 1, logLevel: "silent" } as const;
      const session = (cache: "off" | "memory" | "disk") =>
        createAgentSession({ root, freshness: { policy: "manual" }, buildOptions: { ...cacheOptions, cache } });
      const memory = session("memory");
      const disk = session("disk");
      const child = files["child.ts"]!;
      const router = files["router.ts"]!;
      const handler = files["handler.ts"]!;
      const moved = path.join(root, "moved.ts");
      const childSource = TYPESCRIPT_MEMBER_CALL_SOURCES["child.ts"];
      const routerSource = TYPESCRIPT_MEMBER_CALL_SOURCES["router.ts"];
      const handlerSource = TYPESCRIPT_MEMBER_CALL_SOURCES["handler.ts"];
      const [inherited, decoy, concrete, contract, , inheritedLocal] = TYPESCRIPT_MEMBER_CALL_CASES;
      const site = (use: (typeof TYPESCRIPT_MEMBER_CALL_CASES)[number]["use"]) =>
        `${use.file}:${use.line}:${placeOf(TYPESCRIPT_MEMBER_CALL_SOURCES, use).column}`;
      const check = async (
        baseFile: "base.ts" | "decoy.ts" | undefined,
        field: "callable" | "unproven" | "missing",
      ) => {
        const probe: ProbeSites = {
          uses: TYPESCRIPT_MEMBER_CALL_CASES.map(({ use }) => use),
          declarations: [
            inherited.target,
            decoy.target,
            contract.target,
            ...(field === "missing" ? [] : [concrete.target]),
          ],
          rename: false,
        };
        const cold = await session("off").loadProject();
        const expected = await probeAnswers(root, cold, probe);
        const baseResult = baseFile ?? "not_found";
        expect(expected.gotos[0]?.split(":")[0]).toBe(baseResult);
        expect(expected.gotos[5]?.split(":")[0]).toBe(baseResult);
        expect(expected.gotos[2]?.split(":")[0]).toBe(field === "missing" ? "not_found" : "router.ts");
        expect(expected.calls).toEqual([
          ...(field === "callable" ? [`use.ts:concrete -> router.ts:match @${site(concrete.use)}`] : []),
          `use.ts:decoy -> decoy.ts:mount @${site(decoy.use)}`,
          ...(baseFile
            ? [
                `use.ts:inherited -> ${baseFile}:mount @${site(inherited.use)}`,
                `use.ts:inheritedLocal -> ${baseFile}:mount @${site(inheritedLocal.use)}`,
              ]
            : []),
          `use.ts:throughInterface -> contract.ts:match @${site(contract.use)}`,
        ]);
        memory.invalidate();
        disk.invalidate();
        const reopened = async () => {
          closeDiskCacheDatabase(root, cacheOptions);
          return await session("disk").loadProject();
        };
        for (const snapshot of [await memory.loadProject(), await disk.loadProject(), await reopened()]) {
          for (const module of snapshot.index.byFile.values()) expect(module.nativeOutcome, module.file).toBe("used");
          expect(await probeAnswers(root, snapshot, probe)).toEqual(expected);
          expect(snapshot.symbolGraph.edges).toEqual(cold.symbolGraph.edges);
          expect(snapshot.symbolGraph.callerContextCalls).toEqual(cold.symbolGraph.callerContextCalls);
        }
      };
      try {
        await check("base.ts", "callable");
        await fsp.writeFile(child, childSource.replace("Base<Other>", "Base<Other | string>"));
        await check("base.ts", "callable");
        await fsp.writeFile(child, childSource.replace("extends Base<Other> ", ""));
        await check(undefined, "callable");
        await fsp.writeFile(child, childSource);
        await check("base.ts", "callable");
        await fsp.writeFile(child, childSource.replace("Base<Other>", "Other"));
        await check("decoy.ts", "callable");
        await fsp.writeFile(router, routerSource.replace("typeof route<T> = route", "typeof inactive = inactive"));
        await check("decoy.ts", "unproven");
        await fsp.writeFile(router, routerSource);
        await check("decoy.ts", "callable");
        await fsp.writeFile(handler, handlerSource.replace(/export function route[^\n]*/, "export const route = 0;"));
        await check("decoy.ts", "unproven");
        await fsp.writeFile(handler, handlerSource);
        await check("decoy.ts", "callable");
        await fsp.rename(router, moved);
        await check("decoy.ts", "missing");
        await fsp.rename(moved, router);
        await check("decoy.ts", "callable");
        await fsp.rm(router);
        await check("decoy.ts", "missing");
        await fsp.writeFile(router, routerSource);
        await fsp.writeFile(child, childSource);
        await check("base.ts", "callable");
      } finally {
        closeDiskCacheDatabase(root, cacheOptions);
      }
    });
  });

  it("updates TypeScript parameter-property navigation, references, renames, and graphs across cache reopen", async () => {
    const sources = {
      "repo.ts": PARAMETER_PROPERTY_SOURCES["repo.ts"],
      "host.ts": PARAMETER_PROPERTY_SOURCES["host.ts"].replace("public /* field */ readonly ", ""),
      "child.ts": PARAMETER_PROPERTY_SOURCES["child.ts"],
    };
    await withBatch3Fixture("cg-ts-parameter-property-cache-", sources, async ({ root, files }) => {
      const options = { cacheDir: path.join(root, ".codegraph"), threads: 1, logLevel: "silent" } as const;
      const session = (cache: "off" | "memory" | "disk") =>
        createAgentSession({ root, freshness: { policy: "manual" }, buildOptions: { ...options, cache } });
      const memory = session("memory");
      const disk = session("disk");
      const host = files["host.ts"]!;
      const moved = path.join(root, "moved.ts");
      const added = PARAMETER_PROPERTY_SOURCES["host.ts"];
      const probe: ProbeSites = {
        uses: [
          { file: "child.ts", line: 4, token: "save" },
          { file: "child.ts", line: 7, token: "save" },
        ],
        declarations: [REPO_SAVE],
        rename: true,
      };
      const check = async (target: string, hostPresent = true) => {
        const points = { ...probe, declarations: hostPresent ? [PARAMETER_PROPERTY, REPO_SAVE] : probe.declarations };
        const cold = await session("off").loadProject();
        const expected = await probeAnswers(root, cold, points);
        expect(expected.gotos).toEqual([target, target]);
        memory.invalidate();
        disk.invalidate();
        const warmMemory = await memory.loadProject();
        const warmDisk = await disk.loadProject();
        closeDiskCacheDatabase(root, options);
        for (const current of [warmMemory, warmDisk, await session("disk").loadProject()]) {
          expect(await probeAnswers(root, current, points)).toEqual(expected);
          expect(current.symbolGraph.edges).toEqual(cold.symbolGraph.edges);
          expect(current.symbolGraph.callerContextCalls).toEqual(cold.symbolGraph.callerContextCalls);
        }
        return expected;
      };
      const target = `repo.ts:2:${placeOf(sources, REPO_SAVE).column}`;
      const retargeted = { file: "repo.ts", line: 5, token: "save" };
      try {
        await check("not_found");
        await fsp.writeFile(host, added);
        await check(target);
        await fsp.writeFile(host, added.replace("readonly repo: Repo", "readonly repo: Decoy"));
        await check(`repo.ts:5:${placeOf(sources, retargeted).column}`);
        await fsp.writeFile(host, sources["host.ts"]);
        await check("not_found");
        await fsp.writeFile(host, added);
        await fsp.rename(host, moved);
        await check("not_found", false);
        await fsp.rename(moved, host);
        await check(target);
        await fsp.rm(host);
        await check("not_found", false);
        await fsp.writeFile(host, added);
        expect((await check(target)).references[0]).toMatchObject({ coverage: "complete" });
        const keys = path.join(root, "keys.ts");
        await fsp.writeFile(
          keys,
          'import { Host } from "./host"; export function read(host: Host) { return host["repo"]; }',
        );
        const withKey = await check(target);
        const isRead = true;
        expect(withKey.references[0]).toMatchObject({ coverage: isRead ? "complete" : "partial" });
        expect(withKey.renames[0]).toMatchObject({ safe: isRead });
        await fsp.rm(keys);
        expect((await check(target)).references[0]).toMatchObject({ coverage: "complete" });
      } finally {
        closeDiskCacheDatabase(root, options);
      }
    });
  });

  it("keeps TypeScript property ownership and inherited references current after edits and cache reopen", async () => {
    const initial = "export interface Line { }\nexport interface Child { }\n";
    const sources = {
      "types.ts": initial,
      "other.ts": "interface Line { sku: number }\nexport = Line;\n",
      "read.tsx": 'import type { Child } from "./types";\nexport function read(x: Child) { return x.sku; }\n',
    };
    await withBatch3Fixture("cg-ts-interface-cache-", sources, async ({ root, files }) => {
      const options = { cacheDir: path.join(root, ".codegraph"), threads: 1, logLevel: "silent" } as const;
      const session = (cache: "off" | "memory" | "disk") =>
        createAgentSession({ root, freshness: { policy: "manual" }, buildOptions: { ...options, cache } });
      const memory = session("memory");
      const disk = session("disk");
      const source = files["types.ts"]!;
      const reader = files["read.tsx"]!;
      const moved = path.join(root, "moved.ts");
      const check = async (property: string | undefined, target = "not_found", line = 1, file = "types.ts") => {
        const probe = {
          uses: [{ file: "read.tsx", line: 2, token: "sku" }],
          declarations: property ? [{ file, token: property, line }] : [],
          rename: true,
        };
        const cold = await session("off").loadProject();
        const answers = await probeAnswers(root, cold, probe);
        expect(answers.gotos).toEqual([target]);
        memory.invalidate();
        disk.invalidate();
        const warmMemory = await memory.loadProject();
        const warmDisk = await disk.loadProject();
        closeDiskCacheDatabase(root, options);
        for (const current of [warmMemory, warmDisk, await session("disk").loadProject()]) {
          expect(await probeAnswers(root, current, probe)).toEqual(answers);
          expect(current.symbolGraph.edges).toEqual(cold.symbolGraph.edges);
        }
      };
      const updated = "export interface Line { sku: string }\nexport interface Child extends Line { }\n";
      try {
        await check(undefined);
        await fsp.writeFile(source, updated);
        await check("sku", "types.ts:1:25");
        await fsp.writeFile(source, updated.replace("sku", "code"));
        await check("code");
        await fsp.writeFile(source, updated.replace(" extends Line", ""));
        await check("sku");
        await fsp.writeFile(source, "export interface Line { }\nexport interface Child extends Line { sku: string }\n");
        await check("sku", "types.ts:2:39", 2);
        await fsp.writeFile(source, updated.replace("sku: string", ""));
        await check(undefined);
        await fsp.writeFile(source, updated);
        await check("sku", "types.ts:1:25");
        await fsp.rename(source, moved);
        await check(undefined);
        await fsp.rename(moved, source);
        await check("sku", "types.ts:1:25");
        await fsp.rm(source);
        await check(undefined);
        await fsp.writeFile(source, updated);
        await check("sku", "types.ts:1:25");

        const readLine = 'import type { Line } from "./types";\nexport function read(x: Line) { return x.sku; }\n';
        const withoutProperty = updated.replace("sku: string", "");
        await fsp.writeFile(reader, readLine);
        await fsp.writeFile(source, withoutProperty);
        await check(undefined);
        await fsp.writeFile(source, `${withoutProperty}export interface Line { sku: string }\n`);
        await check("sku", "types.ts:3:25", 3);
        await fsp.writeFile(
          reader,
          readLine.replace('import type { Line } from "./types";', 'import Line = require("./other");'),
        );
        await check("sku", "other.ts:1:18", 1, "other.ts");
        await fsp.writeFile(reader, readLine);
        await check("sku", "types.ts:3:25", 3);
        await fsp.writeFile(source, withoutProperty);
        await check(undefined);
      } finally {
        closeDiskCacheDatabase(root, options);
      }
    });
  });

  it("keeps TypeScript interface property answers current across an implementer, a base move and a rename", async () => {
    const sources = {
      "types.ts": "export interface Line { sku: string; run(): number }\n",
      "read.ts": 'import type { Line } from "./types";\nexport function read(x: Line) { return x.sku + x.run(); }\n',
      "model.ts": 'export class Model { label = "a"; run() { return 1; } }\n',
    };
    await withBatch3Fixture("cg-ts-interface-owner-cache-", sources, async ({ root, files }) => {
      const options = { cacheDir: path.join(root, ".codegraph"), threads: 1, logLevel: "silent" } as const;
      const session = (cache: "off" | "memory" | "disk") =>
        createAgentSession({ root, freshness: { policy: "manual" }, buildOptions: { ...options, cache } });
      const memory = session("memory");
      const disk = session("disk");
      const base = path.join(root, "base.ts");
      const check = async (property: Site, gone?: string) => {
        const probe: ProbeSites = {
          uses: [
            { file: "read.ts", line: 2, token: "sku" },
            { file: "read.ts", line: 2, token: "run" },
          ],
          declarations: [property],
          rename: true,
        };
        const cold = await session("off").loadProject();
        const answers = await probeAnswers(root, cold, probe);
        memory.invalidate();
        disk.invalidate();
        const warmMemory = await memory.loadProject();
        const warmDisk = await disk.loadProject();
        closeDiskCacheDatabase(root, options);
        for (const current of [warmMemory, warmDisk, await session("disk").loadProject()]) {
          expect(await probeAnswers(root, current, probe)).toEqual(answers);
          expect(current.symbolGraph.edges).toEqual(cold.symbolGraph.edges);
          const stale = [...current.symbolGraph.nodes.values()].filter(
            (node) => node.file === gone && node.name === "sku",
          );
          expect(stale).toEqual([]);
        }
        return answers;
      };
      const line = { file: "types.ts", line: 1, token: "sku" };
      const moved = { file: "base.ts", line: 1, token: "sku" };
      const implementer =
        'import type { Line } from "./types";\nexport class Model implements Line { sku = "a"; run() { return 1; } }\n';
      const extended = 'import type { BaseLine } from "./base";\nexport interface Line extends BaseLine { }\n';
      const baseSource = "export interface BaseLine { sku: string; run(): number }\n";
      try {
        const first = await check(line);
        expect(first.gotos).toEqual(["types.ts:1:25", "types.ts:1:38"]);
        expect(first.references[0]).toMatchObject({ coverage: "complete" });
        expect(first.renames[0]).toMatchObject({ safe: true });

        await fsp.writeFile(files["model.ts"]!, implementer);
        const implemented = await check(line);
        expect(implemented.gotos).toEqual(first.gotos);
        const isTied = true;
        expect(implemented.references[0]).toMatchObject({ coverage: isTied ? "complete" : "partial" });
        expect(implemented.renames[0]).toMatchObject({ safe: isTied });
        await fsp.writeFile(files["model.ts"]!, sources["model.ts"]);
        expect(await check(line)).toEqual(first);

        await fsp.writeFile(base, baseSource);
        await fsp.writeFile(files["types.ts"]!, extended);
        const inherited = await check(moved, files["types.ts"]);
        expect(inherited.gotos).toEqual(["base.ts:1:29", "base.ts:1:42"]);
        expect(inherited.references[0]).toMatchObject({ coverage: "complete" });
        expect(inherited.renames[0]).toMatchObject({ safe: true });

        await fsp.writeFile(base, baseSource.replace("sku", "code"));
        const renamed = await check({ ...moved, token: "code" }, files["types.ts"]);
        expect(renamed.gotos).toEqual(["not_found", "base.ts:1:43"]);

        await fsp.rm(base);
        await fsp.writeFile(files["types.ts"]!, sources["types.ts"]);
        expect(await check(line)).toEqual(first);
      } finally {
        closeDiskCacheDatabase(root, options);
      }
    });
  });

  it("keeps a JavaScript callable-field target independent of TypeScript callers", async () => {
    const sources = {
      "api.ts": "export interface Router { match(): number; }",
      "model.ts": [
        'import type { Router } from "./api";',
        "function match() { return 1; }",
        "export class Concrete implements Router { match: typeof match = match; }",
      ].join("\n"),
      "caller.js": [
        'import { Concrete } from "./model";',
        "export function jsCall() { return new Concrete().match(); }",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-js-ts-field-cache-", sources, async ({ root }) => {
      const cacheOptions = { cacheDir: path.join(root, ".codegraph"), threads: 1, logLevel: "silent" } as const;
      const session = (cache: "off" | "memory" | "disk") =>
        createAgentSession({ root, freshness: { policy: "manual" }, buildOptions: { ...cacheOptions, cache } });
      const memory = session("memory");
      const disk = session("disk");
      const added = path.join(root, "unrelated-caller.ts");
      const use = { file: "caller.js", line: 2, token: "match" };
      const field = { file: "model.ts", line: 3, token: "match" };
      const probe: ProbeSites = {
        uses: [use],
        declarations: [field, { file: "api.ts", line: 1, token: "match" }],
        rename: false,
      };
      const check = async () => {
        const cold = await probeAnswers(root, await session("off").loadProject(), probe);
        expect(cold.gotos).toEqual([`${field.file}:${field.line}:${placeOf(sources, field).column}`]);
        const call = `caller.js:jsCall -> model.ts:match @caller.js:2:${placeOf(sources, use).column}`;
        expect(cold.calls.filter((each) => each.startsWith("caller.js:"))).toEqual([call]);
        memory.invalidate();
        disk.invalidate();
        for (const current of [memory, disk]) {
          expect(await probeAnswers(root, await current.loadProject(), probe)).toEqual(cold);
        }
        closeDiskCacheDatabase(root, cacheOptions);
        expect(await probeAnswers(root, await session("disk").loadProject(), probe)).toEqual(cold);
      };
      try {
        await check();
        await fsp.writeFile(
          added,
          'import { Concrete } from "./model";\nexport function tsCall() { return new Concrete().match(); }\n',
        );
        await check();
        await fsp.rm(added);
        await check();
      } finally {
        closeDiskCacheDatabase(root, cacheOptions);
      }
    });
  });

  it("keeps native semantics stable for representative language fixtures", async () => {
    useTypeScriptEngine("a member of a known Java or Kotlin value");
    const cases: SemanticExpectation[] = [
      sampleExpectation(
        "typescript",
        ["main.ts", "utils.ts", "helpers.ts"],
        [{ file: "utils.ts", names: ["helperFunction", "UtilityClass"] }],
        { file: "main.ts", line: 7, column: 27, expectedStatus: "ok" },
        { file: "utils.ts", line: 1, column: 16, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "javascript",
        ["main.js", "utils.js", "helpers.js"],
        [{ file: "utils.js", names: ["helperFunction", "UtilityClass"] }],
        { file: "main.js", line: 7, column: 27, expectedStatus: "ok" },
        { file: "utils.js", line: 1, column: 16, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "tsx",
        ["App.tsx", "components/Button.tsx", "utils.ts"],
        [{ file: "components/Button.tsx", names: ["Button"] }],
        { file: "App.tsx", line: 6, column: 20, expectedStatus: "ok" },
        { file: "utils.ts", line: 3, column: 17, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "tsx",
        ["JsxImportApp.tsx", "components/Button.tsx"],
        [{ file: "components/Button.tsx", names: ["Button"] }],
        { file: "JsxImportApp.tsx", line: 4, column: 11, expectedStatus: "ok" },
        { file: "components/Button.tsx", line: 5, column: 17, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "tsx",
        ["reexport-source.tsx", "reexport-barrel.tsx", "reexport-consumer.tsx"],
        [{ file: "reexport-source.tsx", names: ["aliasedValue", "starValue", "namespacedValue"] }],
        { file: "reexport-consumer.tsx", line: 5, column: 45, expectedStatus: "ok" },
        { file: "reexport-source.tsx", line: 1, column: 14, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "python",
        ["main.py", "utils.py", "helpers.py"],
        [{ file: "utils.py", names: ["helper_function", "UtilityClass"] }],
        { file: "main.py", line: 11, column: 18, expectedStatus: "ok" },
        { file: "utils.py", line: 1, column: 16, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "python",
        ["package_exports/__init__.py", "package_exports/values.py", "package_consumer.py"],
        [{ file: "package_exports/values.py", names: ["source_value"] }],
        { file: "package_consumer.py", line: 3, column: 10, expectedStatus: "ok" },
        { file: "package_exports/values.py", line: 1, column: 5, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "php",
        [
          "main.php",
          "utils.php",
          "helpers.php",
          "dir-include-consumer.php",
          "grouped-consumer.php",
          "composer-consumer.php",
          "composer-qualified-consumer.php",
          "composer-static-qualified-consumer.php",
          "composer-static-constant-consumer.php",
          "composer-static-property-consumer.php",
          "composer-type-qualified-consumer.php",
          "function-import-consumer.php",
          "bracketed-consumer.php",
          "bracketed-qualified-consumer.php",
          "partials/shared.php",
          "multi-namespace/Library.php",
          "src/Collision/Thing.php",
          "src/Collision/ThingFunction.php",
          "src/Domain/Service.php",
          "src/Support/Toolbox.php",
          "src/Support/support_helper.php",
          "src/Support/DEFAULT_NAME.php",
        ],
        [
          { file: "utils.php", names: ["UtilityClass", "helper_function"] },
          { file: "src/Support/Toolbox.php", names: ["Toolbox"] },
          { file: "src/Support/support_helper.php", names: ["support_helper"] },
          { file: "src/Domain/Service.php", names: ["Service"] },
          { file: "multi-namespace/Library.php", names: ["FirstService", "SecondService"] },
        ],
        { file: "grouped-consumer.php", line: 8, column: 10, expectedStatus: "ok" },
        { file: "src/Support/Toolbox.php", line: 5, column: 7, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "php",
        ["bracketed-consumer.php", "bracketed-qualified-consumer.php", "multi-namespace/Library.php"],
        [{ file: "multi-namespace/Library.php", names: ["SecondService"] }],
        { file: "bracketed-consumer.php", line: 5, column: 17, expectedStatus: "ok" },
        { file: "multi-namespace/Library.php", line: 8, column: 11, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "php",
        [
          "composer-qualified-consumer.php",
          "composer-static-qualified-consumer.php",
          "composer-static-constant-consumer.php",
          "composer-static-property-consumer.php",
          "composer-type-qualified-consumer.php",
          "function-import-consumer.php",
          "helpers.php",
          "src/Collision/Thing.php",
          "src/Collision/ThingFunction.php",
          "src/Domain/Service.php",
        ],
        [
          { file: "src/Collision/ThingFunction.php", names: ["Thing"] },
          { file: "src/Domain/Service.php", names: ["Service"] },
        ],
        { file: "composer-type-qualified-consumer.php", line: 3, column: 37, expectedStatus: "ok" },
        { file: "src/Collision/ThingFunction.php", line: 5, column: 10, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "go",
        ["main.go", "utils.go", "helpers.go"],
        [{ file: "utils.go", names: ["HelperFunction", "UtilityClass"] }],
        { file: "main.go", line: 12, column: 20, expectedStatus: "ok" },
        { file: "utils.go", line: 9, column: 6, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "go",
        ["aliased-types.go", "dot-imports.go", "interfaces.go", "utils.go", "helpers.go"],
        [{ file: "utils.go", names: ["UtilityClass", "NewUtilityClass"] }],
        { file: "aliased-types.go", line: 8, column: 22, expectedStatus: "ok" },
        { file: "utils.go", line: 9, column: 6, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "java",
        ["main.java", "utils/Utils.java", "helpers/Helpers.java"],
        [{ file: "utils/Utils.java", names: ["Utils", "helperFunction"] }],
        { file: "main.java", line: 8, column: 11, expectedStatus: "ok" },
        { file: "utils/Utils.java", line: 4, column: 22, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "java",
        ["WildcardImports.java", "pkg/PackageTypes.java", "pkg/PackageService.java", "pkg/ServiceContract.java"],
        [
          { file: "pkg/PackageTypes.java", names: ["PackageTypes", "NestedValue"] },
          { file: "pkg/ServiceContract.java", names: ["ServiceContract"] },
          { file: "pkg/PackageService.java", names: ["PackageService"] },
        ],
        { file: "WildcardImports.java", line: 8, column: 3, expectedStatus: "ok" },
        { file: "pkg/ServiceContract.java", line: 3, column: 18, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "java",
        ["StaticWildcardImports.java", "utils/Utils.java"],
        [{ file: "utils/Utils.java", names: ["Utils", "helperFunction"] }],
        { file: "StaticWildcardImports.java", line: 7, column: 5, expectedStatus: "ok" },
        { file: "utils/Utils.java", line: 4, column: 22, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "java",
        ["ResolutionImports.java", "demo/Point.java", "demo/A.java"],
        [{ file: "demo/Point.java", names: ["Point"] }],
        { file: "ResolutionImports.java", line: 5, column: 3, expectedStatus: "ok" },
        { file: "demo/Point.java", line: 3, column: 15, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "csharp",
        ["Main.cs", "Utils.cs", "Helpers.cs"],
        [{ file: "Utils.cs", names: ["UtilsClass", "HelperFunction"] }],
        { file: "Main.cs", line: 7, column: 16, expectedStatus: "ok" },
        { file: "Utils.cs", line: 3, column: 24, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "csharp",
        ["NamespaceAlias.cs"],
        undefined,
        { file: "NamespaceAlias.cs", line: 3, column: 20, expectedStatus: "ok" },
        { file: "NamespaceAlias.cs", line: 3, column: 20, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "rust",
        ["main.rs", "utils.rs", "helpers.rs"],
        [{ file: "utils.rs", names: ["helper_function", "UtilityStruct"] }],
        { file: "main.rs", line: 8, column: 5, expectedStatus: "ok" },
        { file: "utils.rs", line: 1, column: 8, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "rust",
        ["aliased-use.rs", "utils.rs", "helpers.rs"],
        [{ file: "utils.rs", names: ["helper_function", "UtilityStruct"] }],
        { file: "aliased-use.rs", line: 9, column: 5, expectedStatus: "ok" },
        { file: "utils.rs", line: 1, column: 8, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "rust",
        ["nested.rs", "nested_service.rs", "reexports.rs", "utils.rs", "helpers.rs"],
        [{ file: "nested_service.rs", names: ["NestedRunner"] }],
        { file: "nested.rs", line: 6, column: 18, expectedStatus: "ok" },
        { file: "nested_service.rs", line: 1, column: 12, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "rust",
        ["extern-crate.rs", "utils.rs"],
        [{ file: "utils.rs", names: ["helper_function", "UtilityStruct"] }],
        { file: "extern-crate.rs", line: 6, column: 5, expectedStatus: "ok" },
        { file: "utils.rs", line: 1, column: 8, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "kotlin",
        ["main.kt", "utils/helperFunction.kt", "helpers/helperFromHelpers.kt"],
        [{ file: "utils/helperFunction.kt", names: ["helperFunction", "UtilityClass"] }],
        { file: "main.kt", line: 7, column: 17, expectedStatus: "ok" },
        { file: "utils/helperFunction.kt", line: 7, column: 7, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "kotlin",
        ["Aliases.kt", "TypeConsumers.kt", "utils/MoreTypes.kt", "utils/helperFunction.kt"],
        [{ file: "utils/MoreTypes.kt", names: ["UtilityAlias", "UtilityFactory", "CompanionCarrier"] }],
        { file: "TypeConsumers.kt", line: 3, column: 21, expectedStatus: "ok" },
        { file: "utils/MoreTypes.kt", line: 3, column: 11, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "swift",
        ["main.swift", "Utils.swift", "Helpers.swift"],
        [{ file: "Utils.swift", names: ["helperFunction", "UtilityStruct"] }],
        { file: "main.swift", line: 5, column: 21, expectedStatus: "ok" },
        { file: "Utils.swift", line: 1, column: 13, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "swift",
        ["AdvancedUsage.swift", "StaticMembers.swift", "Utils.swift"],
        [{ file: "StaticMembers.swift", names: ["UtilityFactory", "build"] }],
        { file: "AdvancedUsage.swift", line: 4, column: 10, expectedStatus: "ok" },
        { file: "StaticMembers.swift", line: 6, column: 8, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "zig",
        ["main.zig", "helpers.zig", "math.zig"],
        [
          { file: "helpers.zig", names: ["helper"] },
          { file: "math.zig", names: ["Number"] },
        ],
        { file: "main.zig", line: 5, column: 43, expectedStatus: "ok" },
        { file: "helpers.zig", line: 1, column: 8, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "c",
        ["main.c", "utils.h", "utils.c", "helpers.h", "helpers.c"],
        [{ file: "utils.h", names: ["helper_function", "Utility"] }],
        { file: "main.c", line: 5, column: 15, expectedStatus: "ok" },
        { file: "utils.h", line: 6, column: 3, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "c",
        ["advanced-use.c", "function-pointers.h", "function-pointers.c"],
        [{ file: "function-pointers.h", names: ["Comparator", "AdvancedState", "compare_values"] }],
        { file: "advanced-use.c", line: 4, column: 3, expectedStatus: "ok" },
        { file: "function-pointers.h", line: 3, column: 15, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "cpp",
        ["main.cpp", "utils.hpp", "helpers.hpp"],
        [{ file: "utils.hpp", names: ["helperFunction", "UtilityClass"] }],
        { file: "main.cpp", line: 5, column: 15, expectedStatus: "ok" },
        { file: "utils.hpp", line: 7, column: 5, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "cpp",
        ["namespace-usage.cpp", "namespaces.hpp"],
        [{ file: "namespaces.hpp", names: ["toolkit", "Widget", "buildWidget"] }],
        { file: "namespace-usage.cpp", line: 4, column: 12, expectedStatus: "ok" },
        { file: "namespaces.hpp", line: 4, column: 7, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "ruby",
        ["main.rb", "utils.rb", "helpers.rb"],
        [{ file: "utils.rb", names: ["helper_function", "UtilityClass"] }],
        { file: "main.rb", line: 4, column: 7, expectedStatus: "ok" },
        { file: "utils.rb", line: 2, column: 12, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "ruby",
        ["consumer.rb", "namespaced.rb"],
        [{ file: "namespaced.rb", names: ["Outer", "Inner", "Tool"] }],
        { file: "consumer.rb", line: 3, column: 22, expectedStatus: "ok" },
        { file: "namespaced.rb", line: 5, column: 11, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "html",
        ["index.html", "about.html", "app.js", "inline-helper.js", "styles.css"],
        undefined,
        { file: "index.html", line: 10, column: 14, expectedStatus: "not_found" },
        { file: "index.html", line: 10, column: 14, expectedStatus: "not_found" },
      ),
      sampleExpectation(
        "html",
        ["modules.html", "app.js", "about.html"],
        undefined,
        { file: "modules.html", line: 3, column: 18, expectedStatus: "not_found" },
        { file: "modules.html", line: 3, column: 18, expectedStatus: "not_found" },
      ),
      sampleExpectation(
        "css",
        ["main.css", "base.css", "theme.css"],
        undefined,
        { file: "base.css", line: 1, column: 2, expectedStatus: "not_found" },
        { file: "base.css", line: 1, column: 2, expectedStatus: "not_found" },
      ),
      sampleExpectation(
        "less",
        ["main.less", "variables.less", "theme.less"],
        undefined,
        { file: "variables.less", line: 1, column: 2, expectedStatus: "not_found" },
        { file: "variables.less", line: 1, column: 2, expectedStatus: "not_found" },
      ),
      sampleExpectation(
        "less",
        ["secondary.less", "variables.less"],
        undefined,
        { file: "secondary.less", line: 1, column: 2, expectedStatus: "not_found" },
        { file: "secondary.less", line: 1, column: 2, expectedStatus: "not_found" },
      ),
      sampleExpectation(
        "scss",
        [
          "main.scss",
          "use-partials.scss",
          "extensionless-forward.scss",
          "extensionless-import.scss",
          "_variables.scss",
          "_mixins.scss",
          "_tokens.scss",
          "_tokens.ts",
          "_icons.scss",
        ],
        undefined,
        { file: "_variables.scss", line: 3, column: 2, expectedStatus: "ok" },
        // `.primary` is now a navigable SCSS selector local: the symbol queries used to be
        // blanked wholesale for the native runtime, so nothing in a stylesheet had references.
        { file: "_variables.scss", line: 3, column: 2, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "scss",
        ["forward.scss", "_variables.scss", "_mixins.scss"],
        undefined,
        { file: "_variables.scss", line: 3, column: 2, expectedStatus: "ok" },
        { file: "_variables.scss", line: 3, column: 2, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "vue",
        ["App.vue", "ExternalScripts.vue", "Child.vue", "logic.ts", "extra.ts"],
        undefined,
        { file: "App.vue", line: 2, column: 17, expectedStatus: "not_found" },
        { file: "App.vue", line: 2, column: 17, expectedStatus: "not_found" },
      ),
      sampleExpectation(
        "vue",
        ["TsScript.vue", "Child.vue", "logic.ts"],
        undefined,
        { file: "TsScript.vue", line: 2, column: 17, expectedStatus: "not_found" },
        { file: "TsScript.vue", line: 2, column: 17, expectedStatus: "not_found" },
      ),
      sampleExpectation(
        "svelte",
        ["App.svelte", "ExternalScripts.svelte", "Widget.svelte", "logic.ts", "extra.ts"],
        undefined,
        { file: "App.svelte", line: 2, column: 17, expectedStatus: "not_found" },
        { file: "App.svelte", line: 2, column: 17, expectedStatus: "not_found" },
      ),
      sampleExpectation(
        "svelte",
        ["TypeScriptWidget.svelte", "Widget.svelte", "logic.ts"],
        undefined,
        { file: "TypeScriptWidget.svelte", line: 2, column: 17, expectedStatus: "not_found" },
        { file: "TypeScriptWidget.svelte", line: 2, column: 17, expectedStatus: "not_found" },
      ),
      sampleExpectation(
        "language-regressions/python",
        ["match_bindings.py", "stubs.pyi", "stub_consumer.py"],
        [
          { file: "match_bindings.py", names: ["x", "y", "w"] },
          { file: "stubs.pyi", names: ["StubType", "stub_function"] },
        ],
        { file: "stub_consumer.py", line: 4, column: 10, expectedStatus: "ok" },
        { file: "stubs.pyi", line: 5, column: 5, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "sql/graph",
        ["001_create_users.sql", "002_alter_users.sql", "report.sql"],
        [{ file: "001_create_users.sql", names: ["users"] }],
        { file: "report.sql", line: 1, column: 25, expectedStatus: "ok" },
        { file: "001_create_users.sql", line: 1, column: 16, expectedStatus: "ok" },
        [
          { file: "001_create_users.sql", facts: [{ kind: "defines_table", objectName: "users" }] },
          { file: "002_alter_users.sql", facts: [{ kind: "alters_table", objectName: "users" }] },
          { file: "report.sql", facts: [{ kind: "reads_from", objectName: "users" }] },
        ],
      ),
      sampleExpectation(
        "sql/graph",
        ["qualified_schema.sql", "qualified_report.sql"],
        [{ file: "qualified_schema.sql", names: ["public.users"] }],
        { file: "qualified_report.sql", line: 1, column: 25, expectedStatus: "ok" },
        { file: "qualified_schema.sql", line: 1, column: 22, expectedStatus: "ok" },
        [
          { file: "qualified_schema.sql", facts: [{ kind: "defines_table", objectName: "public.users" }] },
          { file: "qualified_report.sql", facts: [{ kind: "reads_from", objectName: "public.users" }] },
        ],
      ),
      sampleExpectation(
        "sql/facts",
        ["schema.sql", "nested_ctes.sql"],
        [
          {
            file: "schema.sql",
            names: ["users", "active_users", "users_org_idx"],
          },
        ],
        { file: "nested_ctes.sql", line: 7, column: 20, expectedStatus: "ok" },
        { file: "schema.sql", line: 1, column: 14, expectedStatus: "ok" },
        [
          {
            file: "schema.sql",
            facts: [
              { kind: "defines_table", objectName: "users" },
              { kind: "defines_view", objectName: "active_users" },
              { kind: "defines_index", objectName: "users_org_idx", relatedObjectName: "users" },
            ],
          },
          {
            file: "nested_ctes.sql",
            facts: [
              { kind: "reads_from", objectName: "accounts" },
              { kind: "reads_from", objectName: "users" },
            ],
          },
        ],
      ),
      sampleExpectation(
        "sql/graph",
        ["001_create_users.sql", "report.sql"],
        [{ file: "001_create_users.sql", names: ["users"] }],
        { file: "report.sql", line: 1, column: 8, expectedStatus: "not_found" },
        { file: "report.sql", line: 1, column: 8, expectedStatus: "not_found" },
      ),
      sampleExpectation(
        "rust",
        [".regressions/macros.rs"],
        [{ file: ".regressions/macros.rs", names: ["make_answer"] }],
        { file: ".regressions/macros.rs", line: 6, column: 5, expectedStatus: "ok" },
        { file: ".regressions/macros.rs", line: 1, column: 14, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "python",
        [".regressions/unicode_def.py", ".regressions/unicode_consumer.py"],
        [{ file: ".regressions/unicode_def.py", names: ["x", "créer"] }],
        { file: ".regressions/unicode_consumer.py", line: 3, column: 1, expectedStatus: "ok" },
        { file: ".regressions/unicode_def.py", line: 2, column: 5, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "java",
        [".regressions/unicode_def.java", ".regressions/unicode_consumer.java"],
        [{ file: ".regressions/unicode_def.java", names: ["Café"] }],
        { file: ".regressions/unicode_consumer.java", line: 7, column: 12, expectedStatus: "ok" },
        { file: ".regressions/unicode_def.java", line: 3, column: 7, expectedStatus: "ok" },
      ),
      // `unicode_nfd_consumer.kt` is in package `unicode_fixture` too, and its combining mark is a syntax error at the top
      // of its tree, so the package is incomplete: the alias import is unproven, and go-to-definition finds nothing.
      sampleExpectation(
        "kotlin",
        [".regressions/unicode_def.kt", ".regressions/unicode_consumer.kt"],
        [{ file: ".regressions/unicode_def.kt", names: ["créer"] }],
        { file: ".regressions/unicode_consumer.kt", line: 6, column: 10, expectedStatus: "not_found" },
        { file: ".regressions/unicode_def.kt", line: 3, column: 5, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "go",
        [".regressions/unicodepkg.go", ".regressions/unicode_consumer.go"],
        [{ file: ".regressions/unicodepkg.go", names: ["Créer"] }],
        { file: ".regressions/unicode_consumer.go", line: 6, column: 5, expectedStatus: "ok" },
        { file: ".regressions/unicodepkg.go", line: 3, column: 6, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "php",
        ["src/Collision/unicode_def.php", "src/Collision/unicode_consumer.php"],
        [{ file: "src/Collision/unicode_def.php", names: ["Créer"] }],
        { file: "src/Collision/unicode_consumer.php", line: 7, column: 1, expectedStatus: "ok" },
        { file: "src/Collision/unicode_def.php", line: 5, column: 10, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "rust",
        [".regressions/unicode_def.rs", ".regressions/unicode_consumer.rs"],
        [{ file: ".regressions/unicode_def.rs", names: ["créer"] }],
        { file: ".regressions/unicode_consumer.rs", line: 6, column: 5, expectedStatus: "ok" },
        { file: ".regressions/unicode_def.rs", line: 1, column: 8, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "java",
        ["AnnotationConsumer.java", "AnnotationTypes.java"],
        [{ file: "AnnotationTypes.java", names: ["AnnotatedMarker"] }],
        { file: "AnnotationConsumer.java", line: 5, column: 2, expectedStatus: "ok" },
        { file: "AnnotationTypes.java", line: 3, column: 19, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "terraform",
        [
          "main.tf",
          "variables.tf",
          "outputs.tf",
          "modules/network/main.tf",
          "modules/network/variables.tf",
          "modules/network/outputs.tf",
          "modules/storage/main.tf",
        ],
        [
          { file: "main.tf", names: ["web", "logs", "ubuntu", "network", "name_prefix"] },
          { file: "modules/network/outputs.tf", names: ["vpc_id", "subnet_id"] },
        ],
        { file: "outputs.tf", line: 6, column: 26, expectedStatus: "ok" },
        { file: "modules/network/variables.tf", line: 5, column: 11, expectedStatus: "ok" },
      ),
      sampleExpectation(
        "cpp",
        ["namespace-usage.cpp", "namespaces.hpp"],
        [{ file: "namespaces.hpp", names: ["Node", "measure"] }],
        { file: "namespace-usage.cpp", line: 10, column: 15, expectedStatus: "ok" },
        { file: "namespaces.hpp", line: 17, column: 19, expectedStatus: "ok" },
      ),
    ];

    for (const testCase of cases) await expectNativeSemantics(testCase);
    // This serial fixture matrix is CPU-bound. Under parallel native CI on Windows,
    // deterministic assertions can exceed 60 seconds, so retain headroom for host variance.
  }, 120_000);

  it("keeps native C# alias calls off dynamic bindings while retaining visible aliases and typed receivers", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-csharp-alias-shadow-"));
    tempDirs.push(root);
    const files = await writeFixtureFiles(root, CSHARP_ALIAS_SHADOW_FILES);
    const index = await buildProjectIndexFromFiles(root, Object.values(files), { cache: "off" });
    for (const module of index.byFile.values()) expect(module.nativeOutcome).toBe("used");
    const graph = await buildSymbolGraphDetailed(index);
    const edges = graph.edges.flatMap((edge) => {
      const from = graph.nodes.get(edge.from);
      const to = graph.nodes.get(edge.to);
      if (from?.file !== files["Use.cs"] || !to) return [];
      if (to.file !== files["Second.cs"] && to.file !== files["Plain.cs"]) return [];
      if (edge.label !== "calls" && edge.label !== "uses") return [];
      return [`${from.name} ${edge.label} ${path.basename(to.file)}::${to.name}`];
    });
    for (const site of [
      "Visible calls Second.cs::Run",
      "Local calls Second.cs::Run",
      "Outer calls Plain.cs::Run",
      "Outside calls Plain.cs::Run",
      "Typed calls Second.cs::Act",
    ]) {
      expect(edges).toContain(site);
    }
    expect(edges.filter((edge) => edge.startsWith("Parameter ") || edge.startsWith("Unused "))).toEqual([]);
    expect(edges.filter((edge) => edge === "Local calls Second.cs::Run")).toHaveLength(1);
  });

  it.each(CSHARP_INSTANTIATED_RECEIVER_SCOPES)(
    "keeps native C# generic receiver arities on disk reload (%s)",
    async (scope) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-csharp-instantiated-"));
      tempDirs.push(root);
      const fixture = csharpInstantiatedReceiverFixture(scope);
      const files = await writeFixtureFiles(root, fixture.files);
      for (let build = 0; build < 2; build += 1) {
        const index = await buildProjectIndex(root, { cache: "disk" });
        await expectInstantiatedReceiverConsumers(index, files, fixture);
        clearMemoryCache();
      }
    },
  );

  it.each(CSHARP_DOTTED_USING_CASES)("keeps native C# dotted roots on $name after disk reload", async (testCase) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-csharp-dotted-using-"));
    tempDirs.push(root);
    const files = await writeFixtureFiles(root, testCase.files);
    for (let build = 0; build < 2; build += 1) {
      const index = await buildProjectIndex(root, { cache: "disk" });
      for (const module of index.byFile.values()) {
        expect(module.nativeOutcome).toBe("used");
        expect(module.parseErrorRanges).toEqual([]);
      }
      await expectDottedUsingConsumers(index, files, testCase);
      clearMemoryCache();
    }
  });

  it.each(CSHARP_INHERITED_ALIAS_CASES)(
    "keeps native C# $name before a using alias on disk reload ($outcome)",
    async (testCase) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-csharp-inherited-alias-"));
      tempDirs.push(root);
      const files = await writeFixtureFiles(root, testCase.files);
      for (let build = 0; build < 2; build += 1) {
        const index = await buildProjectIndex(root, { cache: "disk" });
        for (const module of index.byFile.values()) expect(module.nativeOutcome).toBe("used");
        await expectInheritedAliasConsumers(index, files, testCase);
      }
    },
  );

  it.each(CSHARP_INHERITED_TYPE_CASES)("keeps native C# type positions beside an inherited $name", async (testCase) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-csharp-inherited-types-"));
    tempDirs.push(root);
    const files = await writeFixtureFiles(root, testCase.files);
    for (let build = 0; build < 2; build += 1) {
      const index = await buildProjectIndex(root, { cache: "disk" });
      for (const module of index.byFile.values()) {
        expect(module.nativeOutcome).toBe("used");
        expect(module.parseErrorRanges).toEqual([]);
      }
      await expectInheritedTypeConsumers(index, files, testCase);
    }
  });

  it.each(CSHARP_INHERITED_ALIAS_CALL_CASES)("keeps native C# $name on disk reload", async (testCase) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-csharp-inherited-overload-"));
    tempDirs.push(root);
    const files = await writeFixtureFiles(root, testCase.files);
    for (let build = 0; build < 2; build += 1) {
      const index = await buildProjectIndex(root, { cache: "disk" });
      for (const module of index.byFile.values()) expect(module.nativeOutcome).toBe("used");
      await expectInheritedAliasCallConsumers(index, files, testCase);
    }
  });

  it("keeps native C# scope-header reads and alias scope exits consistent after cache reload", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-csharp-header-reads-"));
    tempDirs.push(root);
    const files = await writeFixtureFiles(root, CSHARP_SCOPE_READ_FILES);
    for (const cache of ["off", "disk", "disk"] as const) {
      const index = await buildProjectIndex(root, { cache });
      for (const module of index.byFile.values()) {
        expect(module.nativeOutcome).toBe("used");
        expect(module.parseErrorRanges).toEqual([]);
      }
      for (const [line, token, target] of [
        [8, "Ping", "Second.cs"],
        [12, "Ping", "Second.cs"],
        [14, "K", "Use.cs"],
        [15, "Match", "Use.cs"],
      ] as const) {
        const result = await goToDefinition(index, {
          file: files["Use.cs"]!,
          line,
          column: columnOf(CSHARP_SCOPE_READ_LINES, line, token),
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") expect(result.definition.file).toBe(files[target]);
      }
      const references = await findReferences(index, {
        file: files["Second.cs"]!,
        line: 1,
        column: CSHARP_SCOPE_READ_FILES["Second.cs"].indexOf("Run") + 1,
      });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        expect(references.referenceCoverage).toEqual({
          scope: "indexed_candidates",
          state: "partial",
          reasons: ["strategy_unavailable"],
          affectedFiles: [files["Use.cs"]],
        });
        expect(
          references.references.filter((site) => site.file === files["Use.cs"]).map((site) => site.range.start.line),
        ).toEqual([18, 22, 26]);
      }
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges.filter((edge) => edge.label === "calls" && graph.nodes.get(edge.to)?.name === "Run");
      expect(calls.map((edge) => [graph.nodes.get(edge.to)?.file, edge.site?.range.start.line])).toEqual([
        [files["Second.cs"], 18],
        [files["Second.cs"], 22],
        [files["Second.cs"], 26],
      ]);
      expect(
        graph.edges.filter(
          (edge) =>
            graph.nodes.get(edge.from)?.file === files["Use.cs"] &&
            graph.nodes.get(edge.to)?.file === files["Decoy.cs"],
        ),
      ).toEqual([]);
    }
  });

  it("keeps native Kotlin accessor and factory receiver targets stable after cache reload", async () => {
    useTypeScriptEngine("a receiver in Kotlin");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-kotlin-receiver-review-"));
    tempDirs.push(root);
    const files = await writeFixtureFiles(root, KOTLIN_RECEIVER_REVIEW_SOURCES);
    for (const cache of ["off", "disk", "disk"] as const) {
      const index = await buildProjectIndex(root, { cache });
      for (const mod of index.byFile.values()) {
        expect(mod.nativeOutcome).toBe("used");
        expect(mod.parseErrorRanges).toEqual([]);
      }
      await expectKotlinReceiverReview(index, files);
    }
  });

  it("keeps Kotlin extension receivers consistent across native cache reload", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-kotlin-extension-receiver-"));
    tempDirs.push(root);
    const files = await writeFixtureFiles(root, KOTLIN_EXTENSION_RECEIVER_SOURCES);
    for (const cache of ["off", "disk", "disk"] as const) {
      const index = await buildProjectIndex(root, { cache });
      for (const module of index.byFile.values()) {
        expect(module.nativeOutcome).toBe("used");
        expect(module.parseErrorRanges).toEqual([]);
      }
      for (const [line, token, target] of [
        [4, "hit", "model/Box.kt"],
        [8, "hit", "model/Box.kt"],
        [9, "extra", "app/Extensions.kt"],
        [11, "extra", "app/Extensions.kt"],
      ] as const) {
        const result = await goToDefinition(index, {
          file: files["app/Use.kt"]!,
          line,
          column: columnOf(KOTLIN_EXTENSION_RECEIVER_LINES["app/Use.kt"], line, token),
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") expect(result.definition.file).toBe(files[target]);
      }
      const references = await findReferences(index, { file: files["model/Box.kt"]!, line: 3, column: 9 });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        expect(references.referenceCoverage.state).toBe("complete");
        expect(
          references.references
            .filter((site) => site.file === files["app/Use.kt"])
            .map((site) => site.range.start.line),
        ).toEqual([4, 8]);
      }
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
    }
  });

  it("keeps native Kotlin type and value namespaces separate after cache reload", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-kotlin-type-values-"));
    tempDirs.push(root);
    const files = await writeFixtureFiles(root, KOTLIN_TYPE_VALUE_FILES);
    for (const cache of ["off", "disk", "disk"] as const) {
      const index = await buildProjectIndex(root, { cache });
      for (const module of index.byFile.values()) {
        expect(module.nativeOutcome).toBe("used");
        expect(module.parseErrorRanges).toEqual([]);
      }
      for (const line of KOTLIN_TYPE_VALUE_TYPE_LINES) {
        const result = await goToDefinition(index, {
          file: files["Use.kt"]!,
          line,
          column: KOTLIN_TYPE_VALUE_LINES[line - 1]!.lastIndexOf("Widget") + 1,
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") expect(result.definition.file).toBe(files["Api.kt"]);
      }
      const references = await findReferences(index, { file: files["Api.kt"]!, line: 2, column: 7 });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        expect(references.referenceCoverage.state).toBe("complete");
        expect(
          references.references.filter((site) => site.file === files["Use.kt"]).map((site) => site.range.start.line),
        ).toEqual([2, ...KOTLIN_TYPE_VALUE_TYPE_LINES]);
      }
      const graph = await buildSymbolGraphDetailed(index);
      for (const caller of ["use", "local", "later"]) {
        expect(
          graph.edges.some(
            (edge) =>
              edge.label === "uses" &&
              graph.nodes.get(edge.from)?.name === caller &&
              graph.nodes.get(edge.to)?.file === files["Api.kt"],
          ),
        ).toBe(true);
      }
      expect(
        graph.edges.filter(
          (edge) =>
            graph.nodes.get(edge.from)?.file === files["Use.kt"] &&
            graph.nodes.get(edge.to)?.file === files["Decoy.kt"],
        ),
      ).toEqual([]);
    }
  });

  it("keeps native anonymous class and object super, this, and same-name calls after cache reload", async () => {
    const fixtures = {
      java: {
        base: [
          "package app;",
          "",
          "public class Base {",
          '    public String run() { return "Base.run"; }',
          '    public String pick() { return "Base.pick"; }',
          '    public String both() { return "Base.both"; }',
          "}",
        ],
        outer: [
          "package app;",
          "",
          "public class Outer extends Base {",
          '    public String both() { return "Outer.both"; }',
          "",
          "    public Base go() {",
          "        return new Base() {",
          '            private String delegate = "v";',
          "",
          "            public String execute() {",
          "                String zero = super.run();",
          "                return zero + this.pick() + both() + delegate() + delegate;",
          "            }",
          "",
          '            private String delegate() { return "d"; }',
          "        };",
          "    }",
          "}",
        ],
        needles: {
          run: "String run()",
          zero: "zero = super.run(",
          tail: "return zero + this.pick()",
          delegate: "private String delegate()",
        },
      },
      kt: {
        base: [
          "package app",
          "",
          "open class Base {",
          '    open fun run(): String = "Base.run"',
          '    open fun pick(): String = "Base.pick"',
          '    open fun both(): String = "Base.both"',
          "}",
        ],
        outer: [
          "package app",
          "",
          "class Outer : Base() {",
          '    override fun both(): String = "Outer.both"',
          "",
          "    fun go(): Base {",
          "        return object : Base() {",
          '            private val delegate = "v"',
          "",
          "            fun execute(): String {",
          "                val zero = super.run()",
          "                return zero + this.pick() + both() + delegate() + delegate",
          "            }",
          "",
          '            private fun delegate(): String = "d"',
          "        }",
          "    }",
          "}",
        ],
        needles: {
          run: "fun run()",
          zero: "val zero = super.run()",
          tail: "return zero + this.pick()",
          delegate: "private fun delegate()",
        },
      },
    };
    const where = (
      lines: readonly string[],
      needle: string,
      token: string,
      nth = 1,
    ): { line: number; column: number } => {
      const line = lines.findIndex((text) => text.includes(needle)) + 1;
      let column = -1;
      for (let seen = 0; seen < nth; seen += 1) column = lines[line - 1]!.indexOf(token, column + 1);
      return { line, column: column + 1 };
    };
    for (const ext of ["java", "kt"] as const) {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-native-anonymous-owner-${ext}-`));
      tempDirs.push(root);
      const { base, outer, needles } = fixtures[ext];
      const files = await writeFixtureFiles(root, {
        [`app/Base.${ext}`]: `${base.join("\n")}\n`,
        [`app/Outer.${ext}`]: `${outer.join("\n")}\n`,
      });
      const basePath = files[`app/Base.${ext}`]!;
      const outerPath = files[`app/Outer.${ext}`]!;
      const baseRun = where(base, needles.run, "run");
      const sites = [
        { ...where(outer, needles.zero, "run"), expected: `Base.${ext}:${baseRun.line}` },
        { ...where(outer, needles.tail, "pick"), expected: `Base.${ext}:${where(base, "pick()", "pick").line}` },
        // The anonymous body's inherited `both` precedes the enclosing class's override.
        { ...where(outer, needles.tail, "both"), expected: `Base.${ext}:${where(base, "both()", "both").line}` },
        // A call names the method beside the same-named field or property.
        {
          ...where(outer, needles.tail, "delegate"),
          expected: `Outer.${ext}:${where(outer, needles.delegate, "delegate").line}`,
        },
      ];
      for (const cache of ["off", "disk", "disk"] as const) {
        const index = await buildProjectIndex(root, { cache });
        for (const module of index.byFile.values()) {
          expect(module.nativeOutcome).toBe("used");
          expect(module.parseErrorRanges).toEqual([]);
        }
        for (const site of sites) {
          const result = await goToDefinition(index, { file: outerPath, line: site.line, column: site.column });
          expect(result.status).toBe("ok");
          if (result.status === "ok") {
            expect(`${path.basename(result.definition.file)}:${result.definition.range.start.line}`).toBe(
              site.expected,
            );
          }
        }
        const references = await findReferences(index, { file: basePath, line: baseRun.line, column: baseRun.column });
        expect(references.status).toBe("ok");
        if (references.status === "ok") {
          expect(references.referenceCoverage.state).toBe("complete");
          expect(
            references.references.some((site) => site.file === outerPath && site.range.start.line === sites[0]!.line),
          ).toBe(true);
        }
        const graph = await buildSymbolGraphDetailed(index);
        const targets = graph.edges
          .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "execute")
          .map((edge) => `${graph.nodes.get(edge.to)?.name}@${path.basename(graph.nodes.get(edge.to)?.file ?? "")}`)
          .sort();
        expect(targets).toEqual([`both@Base.${ext}`, `delegate@Outer.${ext}`, `pick@Base.${ext}`, `run@Base.${ext}`]);
      }
    }
  });

  it("keeps native Kotlin type parameters ahead of a same-named import alias after cache reload", async () => {
    useTypeScriptEngine("a receiver in Kotlin");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-kotlin-type-parameters-"));
    tempDirs.push(root);
    const files = await writeFixtureFiles(root, KOTLIN_TYPE_PARAMETER_FILES);
    for (const cache of ["off", "disk", "disk"] as const) {
      const index = await buildProjectIndex(root, { cache });
      for (const module of index.byFile.values()) {
        expect(module.nativeOutcome).toBe("used");
        expect(module.parseErrorRanges).toEqual([]);
      }
      for (const site of kotlinTypeParameterSites()) {
        const result = await goToDefinition(index, { file: files[site.file]!, line: site.line, column: site.column });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.definition.file).toBe(files[site.file]);
          expect(result.definition.range.start.line).toBe(site.declaration.line);
          expect(result.definition.range.start.column).toBe(site.declaration.column);
        }
      }
      const references = await findReferences(index, { file: files["Api.kt"]!, line: 2, column: 7 });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        expect(references.referenceCoverage.state).toBe("complete");
        const referencedFiles = new Set(references.references.map((site) => site.file));
        expect(referencedFiles).toEqual(new Set([files["Api.kt"], files["Use.kt"], files["Alias.kt"]]));
        expect(
          references.references.filter((site) => site.file === files["Use.kt"]).map((site) => site.range.start.line),
        ).toEqual([2, 2]);
      }
      const graph = await buildSymbolGraphDetailed(index);
      const usesInto = (file: string) =>
        graph.edges.filter(
          (edge) =>
            edge.label === "uses" &&
            graph.nodes.get(edge.from)?.file === file &&
            graph.nodes.get(edge.to)?.file === files["Api.kt"],
        );
      // The import itself still reaches Widget; only type-parameter uses must not.
      expect(usesInto(files["Use.kt"]!)).toEqual([]);
      expect(usesInto(files["Plain.kt"]!)).toEqual([]);
      expect(usesInto(files["Alias.kt"]!)).toHaveLength(1);
    }
  });

  it.each(CSHARP_ALIAS_BOUNDARIES)("keeps native C# $name shadowing on disk reload", async (boundary) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-csharp-alias-boundary-"));
    tempDirs.push(root);
    const fixture = csharpAliasBoundaryFixture(boundary);
    const files = await writeFixtureFiles(root, fixture.files);
    for (let build = 0; build < 2; build += 1) {
      const index = await buildProjectIndex(root, { cache: "disk" });
      for (const module of index.byFile.values()) expect(module.nativeOutcome).toBe("used");
      const graph = await buildSymbolGraphDetailed(index);
      const aliasCalls = graph.edges.filter(
        (edge) =>
          edge.label === "calls" &&
          graph.nodes.get(edge.from)?.file === files["Use.cs"] &&
          graph.nodes.get(edge.to)?.file === files["Second.cs"],
      );
      expect(aliasCalls.map((edge) => edge.site?.range.start.line)).toEqual([fixture.visible]);
      const visible = await goToDefinition(index, {
        file: files["Use.cs"]!,
        line: fixture.visible,
        column: columnOf(fixture.lines, fixture.visible, "Run"),
      });
      expect(visible.status).toBe("ok");
      if (visible.status === "ok") expect(visible.definition.file).toBe(files["Second.cs"]);
      const references = await findReferences(index, {
        file: files["Second.cs"]!,
        line: 1,
        column: fixture.files["Second.cs"].indexOf("Run") + 1,
      });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        expect(
          references.references.filter((site) => site.file === files["Use.cs"]).map((site) => site.range.start.line),
        ).toEqual([fixture.visible]);
      }
    }
  });

  it.each(["ts", "js", "tsx"])("keeps %s cycle calls separate from a shadowed parameter", async (extension) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-star-cycle-"));
    tempDirs.push(root);
    const files = await writeFixtureFiles(root, {
      [`a.${extension}`]: "export * from './b';\n",
      [`b.${extension}`]: "export * from './a';\nexport * from './def';\n",
      [`def.${extension}`]: "export function target() { return 1; }\n",
      [`consumer.${extension}`]:
        "import { target } from './a';\nexport function accepted() { return target(); }\nexport function rejected(target) { return target(); }\n",
    });
    const index = await buildProjectIndexFromFiles(
      root,
      ["consumer", "def", "b", "a"].map((name) => files[`${name}.${extension}`]!),
      { cache: "off" },
    );
    for (const module of index.byFile.values()) expect(module.nativeOutcome).toBe("used");
    const graph = await buildSymbolGraphDetailed(index);
    const consumer = files[`consumer.${extension}`]!;
    for (const name of ["accepted", "rejected"]) {
      expect([...graph.nodes.values()].some((node) => node.file === consumer && node.name === name)).toBe(true);
    }
    expect(
      graph.edges
        .filter(
          (edge) =>
            edge.label === "calls" &&
            graph.nodes.get(edge.from)?.file === consumer &&
            graph.nodes.get(edge.to)?.file === files[`def.${extension}`],
        )
        .map((edge) => [
          graph.nodes.get(edge.from)?.name,
          graph.nodes.get(edge.to)?.file,
          graph.nodes.get(edge.to)?.name,
        ]),
    ).toEqual([["accepted", files[`def.${extension}`], "target"]]);
  });

  it("keeps native Python re-exports and C includes aligned with navigation and references", async () => {
    const cases: Array<{
      files: Record<string, string>;
      consumer: string;
      target: string;
      decoy: string;
      line: number;
      text: string;
      referenceLines: number[];
    }> = [
      {
        files: {
          "pkg/__init__.py": "# package\n",
          "pkg/left.py": "def target():\n    return 1\n",
          "pkg/right.py": "def target():\n    return 2\n",
          "pkg/inner.py": "from .left import *\nfrom .right import *\n",
          "pkg/outer.py": "from .inner import *\nfrom .right import *\n",
          "pkg/use.py": "from .outer import target\ndef run():\n    return target()\n",
        },
        consumer: "pkg/use.py",
        target: "pkg/right.py",
        decoy: "pkg/left.py",
        line: 3,
        text: "    return target()",
        referenceLines: [1, 3],
      },
      {
        files: {
          "one.h": "int target(void);\n",
          "two.h": "int target(void);\n",
          "mixed.h": '#include "one.h"\n#include "two.h"\n',
          "def.h": "int target(void) { return 1; }\n",
          "outer.h": '#include "mixed.h"\n#include "def.h"\n',
          "decoy.c": "int target(void) { return 2; }\n",
          "main.c": '#include "outer.h"\nint run(void) { return target(); }\n',
        },
        consumer: "main.c",
        target: "def.h",
        decoy: "decoy.c",
        line: 2,
        text: "int run(void) { return target(); }",
        referenceLines: [2],
      },
    ];
    for (const fixture of cases) {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-nested-exports-"));
      tempDirs.push(root);
      const files = await writeFixtureFiles(root, fixture.files);
      const index = await buildProjectIndexFromFiles(root, Object.values(files), { cache: "off" });
      expect(index.byFile.size).toBe(Object.keys(files).length);
      for (const file of Object.values(files)) {
        expect(index.byFile.get(fileIdentityKey(file))?.nativeOutcome, file).toBe("used");
      }
      const goto = await goToDefinition(index, {
        file: files[fixture.consumer]!,
        line: fixture.line,
        column: fixture.text.indexOf("target") + 1,
      });
      expect(goto.status).toBe("ok");
      if (goto.status === "ok") expect(goto.definition.file).toBe(files[fixture.target]);
      for (const [name, expected] of [
        [fixture.target, fixture.referenceLines],
        [fixture.decoy, []],
      ] as const) {
        const references = await findReferences(index, { file: files[name]!, line: 1, column: 5 });
        expect(references.status).toBe("ok");
        if (references.status !== "ok") throw new Error(`Expected references for ${name}`);
        expect(
          references.references
            .filter((reference) => reference.file === files[fixture.consumer])
            .map((reference) => reference.range.start.line)
            .sort(),
        ).toEqual(expected);
      }
    }
  });

  it("keeps qualified C++ ancestry and empty pack expansions in native graphs", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-qualified-base-"));
    tempDirs.push(root);
    const header = normalizeFile(path.join(root, "base.hpp"));
    const consumer = normalizeFile(path.join(root, "main.cpp"));
    await fsp.writeFile(
      header,
      [
        "namespace ns { struct Base { int run() { return 1; } }; }",
        "template<class... Args> int packed(int first, Args... rest) { return first; }",
      ].join("\n"),
    );
    await fsp.writeFile(
      consumer,
      [
        '#include "base.hpp"',
        "struct Derived : public ns::Base { int relay() { return this->run(); } };",
        "struct Missing : public absent::Base { int reject() { return this->run(); } };",
        "int pack_min() { return packed(1); }",
        "int pack_bad() { return packed(); }",
      ].join("\n"),
    );
    await (async () => {
      const index = await buildProjectIndexFromFiles(root, [header, consumer]);
      const graph = await buildSymbolGraphDetailed(index);
      expect(
        graph.edges
          .filter((edge) => edge.label === "extends")
          .map((edge) => [
            graph.nodes.get(edge.from)?.name,
            graph.nodes.get(edge.to)?.name,
            graph.nodes.get(edge.to)?.file,
          ]),
      ).toEqual([["Derived", "Base", header]]);
      expect(
        graph.edges
          .filter((edge) => edge.label === "calls")
          .map((edge) => [
            graph.nodes.get(edge.from)?.name,
            graph.nodes.get(edge.to)?.name,
            graph.nodes.get(edge.to)?.file,
          ])
          .sort(),
      ).toEqual([
        ["pack_min", "packed", header],
        ["relay", "run", header],
      ]);
    })();
  });

  it("keeps C++ callable redeclarations connected across files", async () => {
    useTypeScriptEngine("a C or C++ function that several files declare");
    const fixture = await createCppCallableRedeclarationCase();
    const index = await expectNativeSemantics(fixture);
    const consumerFile = normalizeFile(fixture.files[2]!);
    const consumerLines = (await fsp.readFile(consumerFile, "utf8")).split("\n");
    for (const line of [3, 4, 5, 8, 12]) {
      const text = consumerLines[line - 1]!;
      const token = line >= 8 ? "pick" : "run";
      expect(
        await normalizeGoto(index, {
          file: consumerFile,
          line,
          column: text.indexOf(token) + 1,
          expectedStatus: "not_found",
        }),
      ).toEqual({ status: "not_found" });
    }
    for (const [line, targetLine] of [
      [6, 2],
      [7, 3],
      [10, 2],
      [11, 3],
    ] as const) {
      const result = await goToDefinition(index, {
        file: consumerFile,
        line,
        column: consumerLines[line - 1]!.indexOf("pick") + 1,
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected a unique C++ using overload");
      expect(normalizeFile(result.definition.file)).toBe(normalizeFile(fixture.files[0]!));
      expect(result.definition.range.start.line).toBe(targetLine);
      const references = await findReferences(index, {
        file: fixture.files[0]!,
        line: targetLine,
        column: 5,
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected C++ using overload references");
      expect(
        references.references
          .filter((reference) => normalizeFile(reference.file) === consumerFile)
          .map((reference) => reference.range.start.line),
      ).toEqual(targetLine === 2 ? [6, 10] : [7, 11]);
    }
  });

  async function previewHeaderCallableAt(snapshot: AgentProjectSnapshot, sources: Sources, target: Place) {
    const at = placeOf(sources, target);
    const { symbols } = await workspaceSymbolsInSnapshot(snapshot, { query: target.token });
    const match = symbols.find(
      ({ localName, location }) =>
        localName === target.token &&
        location.file === target.file &&
        location.range.start.line === at.line &&
        location.range.start.column === at.column,
    );
    if (!match) throw new Error(`Missing rename target ${target.file}:${at.line}:${at.column}`);
    return await previewRenameInSnapshot(snapshot, { root: snapshot.root, handle: match.handle, newName: "renamed" });
  }

  const headerCallableCases = [
    { language: "c", header: "h", phase: "cold", cache: "off" },
    { language: "c", header: "h", phase: "warm memory", cache: "memory" },
    { language: "c", header: "h", phase: "reopened disk", cache: "disk" },
    { language: "cpp", header: "hpp", phase: "cold", cache: "off" },
    { language: "cpp", header: "hpp", phase: "warm memory", cache: "memory" },
    { language: "cpp", header: "hpp", phase: "reopened disk", cache: "disk" },
  ] as const;
  it.each(headerCallableCases)(
    "keeps $language header callable references and rename edits together on $phase",
    async ({ language, header, cache }) => {
      useTypeScriptEngine("a C or C++ function that several files declare");
      const { sources, prototype, definition, call, control, controlUse, decoy, decoyUse, otherCallables } =
        headerCallableFixture(language, header);
      await withBatch3Fixture("cg-native-header-callable-", sources, async (fixture) => {
        const { root } = fixture;
        const buildOptions = { cache, threads: 1 } as const;
        if (cache !== "off") {
          await buildProjectIndex(root, buildOptions);
          if (cache === "disk") {
            clearMemoryCache();
            closeDiskCacheDatabase(root, buildOptions);
          }
        }
        const session = createAgentSession({ root, buildOptions });
        try {
          const snapshot = await session.loadProject();
          if (cache === "memory") expect(snapshot.buildReport?.cache?.hits).toBe(Object.keys(sources).length);
          if (cache === "disk") expect(snapshot.buildReport?.manifest?.reused).toBe(true);
          const { index } = snapshot;
          const expectEdits = async (target: Place, sites: readonly Place[]) => {
            const preview = await previewHeaderCallableAt(snapshot, sources, target);
            const expected = sites.map((site) => {
              const at = placeOf(sources, site);
              return `${site.file}:${at.line}:${at.column}`;
            });
            expect(
              preview.edits.map(({ file, range }) => `${file}:${range.start.line}:${range.start.column}`).sort(),
            ).toEqual(expected.sort());
            return preview;
          };
          for (const row of [{ prototype, definition, call, safeRename: false }, ...otherCallables]) {
            const sites = [row.prototype, row.definition, row.call];
            for (const target of [row.definition, row.prototype]) {
              await expectReferences(fixture, index, target, sites, "complete");
              const preview = await expectEdits(target, sites);
              expect(preview.safe).toBe(row.safeRename);
            }
          }
          for (const [target, use] of [
            [control, controlUse],
            [decoy, decoyUse],
          ] as const) {
            await expectReferences(fixture, index, target, [target, use], "complete");
            const preview = await expectEdits(target, [target, use]);
            expect(preview.safe).toBe(true);
          }
        } finally {
          session.invalidate();
          if (cache === "disk") closeDiskCacheDatabase(root, buildOptions);
        }
      });
    },
  );

  it("keeps bare C++ macro uses and constructors after reopening the native index", async () => {
    const sources = {
      "config.hpp": "#pragma once\n#define META_OBJECT\n",
      "widget.hpp": [
        "int META_OBJECT = 0;",
        '#include "config.hpp"',
        "struct Widget {",
        "  META_OBJECT",
        "public:",
        "  Widget(int value) : value_(value) {}",
        "  int area() const { return value_; }",
        "  int value_;",
        "};",
      ].join("\n"),
      "use.cpp": '#include "widget.hpp"\nint read(Widget& w) { return w.area(); }',
    };
    await withBatch3Fixture("cg-native-cpp-macro-statement-", sources, async (fixture) => {
      const declaration = { file: "config.hpp", token: "META_OBJECT" };
      const bare = { file: "widget.hpp", line: 4, token: "META_OBJECT" };
      const constructor = { file: "widget.hpp", line: 6, token: "Widget" };
      await eachIndexMode(fixture, async (index) => {
        await expectGoto(fixture, index, bare, declaration);
        await expectReferences(fixture, index, declaration, [declaration, bare], "complete");
        await expectGoto(fixture, index, constructor, constructor);
        await expectGoto(fixture, index, { file: "use.cpp", token: "area" }, { file: "widget.hpp", token: "area" });
      });
    });
  });

  it("finds only the visible C++ base's members after reopening a namespace", async () => {
    const sources = {
      "base.hpp": [
        "namespace app { struct Base { int run() { return 1; } }; }",
        "namespace noise { struct Base { int run() { return 2; } }; }",
      ].join("\n"),
      "use.cpp": ['#include "base.hpp"', "namespace app { struct Y : Base { int f() { return run(); } }; }"].join("\n"),
    };
    const use = { file: "use.cpp", token: "run" };
    const base = { file: "base.hpp", line: 1, token: "run" };
    const decoy = { ...base, line: 2 };
    await withBatch3Fixture("cg-native-cpp-positioned-base-", sources, async (fixture) => {
      await eachIndexMode(fixture, async (index) => {
        await expectGoto(fixture, index, use, base);
        await expectReferences(fixture, index, base, [base, use], "complete");
        await expectReferences(fixture, index, decoy, [decoy], "complete");
      });
    });
  });

  it.each(cFamilyHeaders)(
    "keeps $language elaborated tags out of value rename edits in both orders",
    async ({ language, extension }) => {
      useTypeScriptEngine("a C or C++ function that several files declare", /keeps 'cpp' elaborat/u);
      const { sources, sites } = elaboratedTagFixture(language, extension);
      await withBatch3Fixture("cg-native-tag-rename-", sources, async ({ root }) => {
        const session = createAgentSession({ root, buildOptions: { cache: "off", threads: 1 } });
        const snapshot = await session.loadProject();
        for (const { value } of sites) {
          const at = placeOf(sources, value);
          const handle = formatAgentSymbolHandle({ ...at, file: value.file, name: value.token });
          const preview = await previewRenameInSnapshot(snapshot, { root, handle, newName: "renamed_value" });
          expect(preview.safe).toBe(true);
          expect(preview.edits.map(({ file, range }) => `${file}:${range.start.line}:${range.start.column}`)).toEqual([
            `${value.file}:${at.line}:${at.column}`,
          ]);
        }
      });
    },
  );

  it.each([
    {
      order: "Windows first",
      condition: ["#ifdef WIN", "#define CJSON_CDECL __cdecl", "#else", "#define CJSON_CDECL", "#endif"],
    },
    {
      order: "Windows second",
      condition: ["#ifndef WIN", "#define CJSON_CDECL", "#else", "#define CJSON_CDECL __cdecl", "#endif"],
    },
  ])("does not pick a conditional CJSON_CDECL macro at a recovered callback ($order)", async ({ condition }) => {
    useTypeScriptEngine("a C or C++ name that each build has for itself");
    const file = "hooks.h";
    const token = "CJSON_CDECL";
    const sources = {
      [file]: [
        ...condition,
        "typedef struct Hooks {",
        "  void *(CJSON_CDECL *malloc_fn)(size_t sz);",
        "  void (CJSON_CDECL *free_fn)(void *ptr);",
        "} Hooks;",
        "",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-native-cjson-cdecl-", sources, async (fixture) => {
      const { root } = fixture;
      const session = createAgentSession({ root, buildOptions: { cache: "off", threads: 1 } });
      const snapshot = await session.loadProject();
      for (const line of [7, 8]) {
        const result = await goToDefinition(snapshot.index, {
          file: fixture.files[file]!,
          ...placeOf(sources, { file, line, token }),
        });
        if (result.status === "ok") expect([2, 4]).not.toContain(result.definition.range.start.line);
      }
      for (const line of [2, 4]) {
        const definition = { file, line, token };
        await expectReferences(fixture, snapshot.index, definition, [definition], "partial");
        const preview = await previewHeaderCallableAt(snapshot, sources, definition);
        expect(preview.safe).toBe(false);
        expect(preview.edits.map(({ file, range }) => [file, range.start.line, range.start.column])).toEqual([
          [file, line, 9],
        ]);
      }
    });
  });

  it.each(["off", "memory", "disk"] as const)("edits C++ type re-exports in rename (%s)", async (cache) => {
    const header = "types.hpp";
    const consumer = "consumer.cpp";
    const sources = {
      [header]: [
        "#define API",
        "namespace toolkit {",
        "class API Widget { public: static int weight(); struct Inner {}; };",
        "struct Plain {};",
        "enum class Mode { Ready };",
        "using Number = int;",
        "}",
        "namespace decoy {",
        "class Widget {};",
        "using Other = toolkit::Widget;",
        "}",
        "namespace aliases {",
        "using toolkit::Widget;",
        "using W = toolkit::Widget;",
        "typedef toolkit::Widget Legacy;",
        "Widget inside;",
        "using toolkit::Mode;",
        "using Amount = toolkit::Number;",
        "typedef toolkit::Number OldAmount;",
        "}",
        "namespace Echo { struct Echo {}; }",
        "",
      ].join("\n"),
      [consumer]: [
        '#include "types.hpp"',
        "toolkit::Widget direct;",
        "aliases::Widget imported;",
        "aliases::W viaAlias;",
        "aliases::Legacy viaTypedef;",
        "decoy::Widget other;",
        "toolkit::Plain plain;",
        "void useLocal() {",
        "  typedef toolkit::Plain Local;",
        "  Local value;",
        "}",
        "aliases::Mode mode;",
        "aliases::Amount amount;",
        "aliases::OldAmount oldAmount;",
        "using namespace toolkit;",
        "int weight = Widget::weight();",
        "Widget::Inner nested;",
        "Mode ready = Mode::Ready;",
        "int local() { using toolkit::Widget; return Widget::weight(); }",
        "namespace aliasUse { using namespace aliases; int weight = W::weight(); }",
        "Echo::Echo echo;",
        "",
      ].join("\n"),
    };
    const at = (file: string, line: number, token: string, nth = 1): Place => ({ file, line, token, nth });

    await withBatch3Fixture("cg-native-cpp-type-reexport-", sources, async (fixture) => {
      const { root } = fixture;
      const buildOptions = { cache, threads: 1 } as const;
      if (cache !== "off") {
        await buildProjectIndex(root, buildOptions);
        if (cache === "disk") {
          clearMemoryCache();
          closeDiskCacheDatabase(root, buildOptions);
        }
      }
      const session = createAgentSession({ root, buildOptions });
      try {
        const snapshot = await session.loadProject();
        if (cache === "memory") expect(snapshot.buildReport?.cache?.hits).toBe(2);
        if (cache === "disk") expect(snapshot.buildReport?.manifest?.reused).toBe(true);
        const { index } = snapshot;
        const verify = async (target: Place, uses: Place[]) => {
          const sites = [target, ...uses];
          await expectReferences(fixture, index, target, sites, "complete");
          for (const use of uses) await expectGoto(fixture, index, use, target);
          const result = await goToDefinition(index, {
            file: fixture.files[target.file]!,
            ...placeOf(sources, target),
          });
          if (result.status !== "ok") throw new Error(`Expected C++ declaration of ${target.token}`);
          const preview = await previewRenameInSnapshot(snapshot, {
            root,
            handle: symbolId(result.definition),
            newName: `Renamed${target.token}`,
          });
          expect(preview.safe, target.token).toBe(true);
          const expectedEdits = sites.map((site) => {
            const { line, column } = placeOf(sources, site);
            return `${site.file}:${line}:${column}`;
          });
          expect(
            preview.edits.map(({ file, range }) => `${file}:${range.start.line}:${range.start.column}`).sort(),
          ).toEqual(expectedEdits.sort());
        };

        await verify(at(header, 3, "Widget"), [
          at(header, 10, "Widget"),
          at(header, 13, "Widget"),
          at(header, 14, "Widget"),
          at(header, 15, "Widget"),
          at(header, 16, "Widget"),
          at(consumer, 2, "Widget"),
          at(consumer, 3, "Widget"),
          at(consumer, 16, "Widget"),
          at(consumer, 17, "Widget"),
          at(consumer, 19, "Widget", 1),
          at(consumer, 19, "Widget", 2),
        ]);
        await verify(at(header, 9, "Widget"), [at(consumer, 6, "Widget")]);
        await verify(at(header, 4, "Plain"), [at(consumer, 7, "Plain"), at(consumer, 9, "Plain")]);
        await verify(at(consumer, 9, "Local"), [at(consumer, 10, "Local")]);
        await verify(at(header, 5, "Mode"), [
          at(header, 17, "Mode"),
          at(consumer, 12, "Mode"),
          at(consumer, 18, "Mode", 1),
          at(consumer, 18, "Mode", 2),
        ]);
        await verify(at(header, 6, "Number"), [at(header, 18, "Number"), at(header, 19, "Number")]);
        await verify(at(header, 14, "W"), [at(consumer, 4, "W"), at(consumer, 20, "W")]);
        await verify(at(header, 21, "Echo", 2), [at(consumer, 21, "Echo", 2)]);
        await expectGoto(fixture, index, at(consumer, 5, "Legacy"), at(header, 15, "Legacy"));
        await expectGoto(fixture, index, at(consumer, 13, "Amount"), at(header, 18, "Amount"));
        await expectGoto(fixture, index, at(consumer, 14, "OldAmount"), at(header, 19, "OldAmount"));
      } finally {
        session.invalidate();
        if (cache === "disk") closeDiskCacheDatabase(root, buildOptions);
      }
    });
  });

  it.each(["off", "memory", "disk"] as const)(
    "keeps C++ nested qualifiers partial and names the namespace type outside a local class's function (%s)",
    async (cache) => {
      useTypeScriptEngine("a C or C++ list that needs no doubt");
      const sources = {
        "types.hpp": [
          "#pragma once",
          "namespace toolkit {",
          "struct Widget { static int weight(); };",
          "struct Gadget { static int make(); };",
          "struct Holder { struct Inner { static int make(); }; Inner pick(); };",
          "}",
          "",
        ].join("\n"),
        "nested.cpp": '#include "types.hpp"\nint a = toolkit::Holder::Inner::make();\n',
        "shadow.cpp": [
          '#include "types.hpp"',
          "using namespace toolkit;",
          "int f() { struct Widget { static int weight() { return 0; } }; return Widget::weight(); }",
          "int g() { return Widget::weight(); }",
          "int h() { Widget w; return sizeof(w); }",
          "int k() { return Gadget::make(); }",
          "",
        ].join("\n"),
      };
      const inner: Place = { file: "types.hpp", line: 5, token: "Inner" };
      // The qualifier in `nested.cpp` is unplaced. The qualifier in `g` names the namespace type, not the local type in `f`.
      const rows = [
        { target: inner, uses: [{ ...inner, nth: 2 }], coverage: "partial", affected: ["nested.cpp"] },
        {
          target: { file: "types.hpp", line: 3, token: "Widget" },
          uses: [
            { file: "shadow.cpp", line: 4, token: "Widget" },
            { file: "shadow.cpp", line: 5, token: "Widget" },
          ],
          coverage: "complete",
          affected: [],
        },
        {
          target: { file: "types.hpp", line: 4, token: "Gadget" },
          uses: [{ file: "shadow.cpp", line: 6, token: "Gadget" }],
          coverage: "complete",
          affected: [],
        },
      ] as const;

      await withBatch3Fixture("cg-native-cpp-qualifier-gaps-", sources, async (fixture) => {
        const { root } = fixture;
        const buildOptions = { cache, threads: 1 } as const;
        if (cache !== "off") {
          await buildProjectIndex(root, buildOptions);
          if (cache === "disk") {
            clearMemoryCache();
            closeDiskCacheDatabase(root, buildOptions);
          }
        }
        const session = createAgentSession({ root, buildOptions });
        try {
          const snapshot = await session.loadProject();
          if (cache === "memory") expect(snapshot.buildReport?.cache?.hits).toBe(3);
          if (cache === "disk") expect(snapshot.buildReport?.manifest?.reused).toBe(true);
          await expectGoto(fixture, snapshot.index, { file: "shadow.cpp", line: 4, token: "Widget" }, rows[1].target);
          for (const { target, uses, coverage, affected } of rows) {
            await expectReferences(fixture, snapshot.index, target, [target, ...uses], coverage);
            const request = { file: fixture.files[target.file]!, ...placeOf(sources, target) };
            const references = await findReferences(snapshot.index, request);
            if (references.status !== "ok") throw new Error(`Expected references to ${target.token}`);
            expect(references.referenceCoverage.affectedFiles?.map((file) => path.basename(file)) ?? []).toEqual(
              affected,
            );
            const preview = await previewRenameInSnapshot(snapshot, {
              root,
              handle: symbolId(references.definition),
              newName: `Renamed${target.token}`,
            });
            expect(preview.safe, target.token).toBe(coverage === "complete");
            const sites = [target, ...uses].map((site) => {
              const { line, column } = placeOf(sources, site);
              return `${site.file}:${line}:${column}`;
            });
            expect(
              preview.edits.map(({ file, range }) => `${file}:${range.start.line}:${range.start.column}`).sort(),
              target.token,
            ).toEqual(sites.sort());
          }
        } finally {
          session.invalidate();
          if (cache === "disk") closeDiskCacheDatabase(root, buildOptions);
        }
      });
    },
  );

  it.each(uncertainHeaderCallables)(
    "reports partial C++ header callable references for $name without merging decoys",
    async ({ sources, definition, affectedHeader }) => {
      useTypeScriptEngine("a C or C++ function that several files declare");
      await withBatch3Fixture("cg-native-uncertain-header-callable-", sources, async (fixture) => {
        const session = createAgentSession({ root: fixture.root, buildOptions: { cache: "off", threads: 1 } });
        try {
          const snapshot = await session.loadProject();
          const at = placeOf(sources, definition);
          const result = await findReferences(snapshot.index, { file: fixture.files[definition.file]!, ...at });
          if (result.status !== "ok") throw new Error("Expected partial references to the source function");
          expect(result.referenceCoverage).toEqual({
            scope: "indexed_candidates",
            state: "partial",
            reasons: ["strategy_unavailable"],
            affectedFiles: [fixture.files[affectedHeader]],
          });
          expect(
            result.references.map((reference) => [path.basename(reference.file), reference.range.start.line]),
          ).toEqual([[definition.file, at.line]]);
          const preview = await previewHeaderCallableAt(snapshot, sources, definition);
          expect(preview.safe).toBe(false);
          expect(preview.unsafeSites.map(({ reason }) => reason)).toContain("unresolved_reference");
          expect(preview.edits.map(({ file, range }) => [file, range.start.line])).toEqual([
            [definition.file, at.line],
          ]);
        } finally {
          session.invalidate();
        }
      });
    },
  );

  it.each(["redecl-nested", "odr-nested"] as const)(
    "keeps C++ header callable rename unsafe from each declaration in %s",
    async (scenario) => {
      useTypeScriptEngine("a C or C++ function that several files declare");
      const redeclaringHeader = scenario === "redecl-nested";
      const header = { file: "api.hpp", line: 1, token: "area" };
      const definition = { file: "api.cpp", line: 2, token: "area" };
      const peer = { file: redeclaringHeader ? "forward.hpp" : "alternative.cpp", line: 2, token: "area" };
      const call = { file: "main.cpp", line: 2, token: "area" };
      const peerDeclaration = redeclaringHeader ? "int area(int width);" : "int area(int width) { return -width; }";
      const sources = {
        [header.file]: "int area(int width);\n",
        [definition.file]: '#include "api.hpp"\nint area(int width) { return width; }\n',
        [peer.file]: `#include "api.hpp"\n${peerDeclaration}\n`,
        "bridge.hpp": `#include "${redeclaringHeader ? peer.file : header.file}"\n`,
        [call.file]: '#include "bridge.hpp"\nint use() { return area(2); }\n',
        "unrelated.hpp": "int area(int width);\n",
      };
      await withBatch3Fixture("cg-native-branching-header-callable-", sources, async (fixture) => {
        const session = createAgentSession({ root: fixture.root, buildOptions: { cache: "off", threads: 1 } });
        try {
          const snapshot = await session.loadProject();
          await expectGoto(fixture, snapshot.index, call, redeclaringHeader ? peer : header);
          for (const { target, affected, sites } of [
            { target: header, affected: [definition, peer], sites: [header, definition, peer, call] },
            {
              target: definition,
              affected: [peer],
              sites: redeclaringHeader ? [header, definition] : [header, definition, call],
            },
            { target: peer, affected: [definition], sites: [header, peer, call] },
          ]) {
            const at = placeOf(sources, target);
            const refs = await findReferences(snapshot.index, { file: fixture.files[target.file]!, ...at });
            if (refs.status !== "ok") throw new Error(`Expected partial references to ${target.file}`);
            expect(refs.referenceCoverage).toEqual({
              scope: "indexed_candidates",
              state: "partial",
              reasons: ["strategy_unavailable"],
              affectedFiles: affected.map((site) => fixture.files[site.file]).sort(),
            });
            const expected = sites
              .map((site) => {
                const { line, column } = placeOf(sources, site);
                return `${site.file}:${line}:${column}`;
              })
              .sort();
            expect(
              refs.references
                .map(({ file, range }) => `${path.basename(file)}:${range.start.line}:${range.start.column}`)
                .sort(),
            ).toEqual(expected);
            const preview = await previewHeaderCallableAt(snapshot, sources, target);
            expect(preview.safe).toBe(false);
            expect(preview.unsafeSites.map(({ reason }) => reason)).toContain("unresolved_reference");
            expect(
              preview.edits.map(({ file, range }) => `${file}:${range.start.line}:${range.start.column}`).sort(),
            ).toEqual(expected);
          }
        } finally {
          session.invalidate();
        }
      });
    },
  );

  it("keeps native C tag and typedef export identities distinct", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-c-tag-typedef-"));
    tempDirs.push(root);
    const header = normalizeFile(path.join(root, "api.h"));
    const consumer = normalizeFile(path.join(root, "main.c"));
    await fsp.writeFile(header, "struct Item { int value; };\ntypedef struct Item *Item;\n", "utf8");
    await fsp.writeFile(consumer, '#include "api.h"\nstruct Item item;\nItem alias;\n', "utf8");
    const index = await (() => buildProjectIndexFromFiles(root, [header, consumer], { cache: "off" }))();
    for (const [kind, line] of [
      [SymbolKind.Class, 1],
      [SymbolKind.TypeAlias, 2],
    ] as const) {
      const resolved = resolveExport(index, header, "Item", { preferredKind: kind, allowLocalFallback: false });
      expect(resolved?.kind).toBe("resolved");
      if (resolved?.kind !== "resolved") throw new Error("Expected a distinct C export");
      expect(resolved.def.kind).toBe(kind);
      expect(resolved.def.range.start.line).toBe(line);
    }
  });

  it("keeps native C tag and typedef navigation in separate namespaces", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-c-tag-namespace-"));
    tempDirs.push(root);
    const header = normalizeFile(path.join(root, "api.h"));
    const consumer = normalizeFile(path.join(root, "main.c"));
    // Same spellings for struct/union/enum tags and ordinary typedefs, each on its own line, plus
    // a local ordinary shadow that must not hide the tag.
    const headerLines = [
      "struct Item { int value; };",
      "typedef struct Item Item;",
      "union Value { int raw; };",
      "typedef union Value Value;",
      "enum Color { COLOR_RED };",
      "typedef enum Color Color;",
      "",
      "struct Item header_item_tag;",
      "Item header_item_alias;",
      "union Value header_value_tag;",
      "Value header_value_alias;",
      "enum Color header_color_tag;",
      "Color header_color_alias;",
      "",
    ];
    const consumerLines = [
      '#include "api.h"',
      "struct Item consumer_item_tag;",
      "Item consumer_item_alias;",
      "union Value consumer_value_tag;",
      "Value consumer_value_alias;",
      "enum Color consumer_color_tag;",
      "Color consumer_color_alias;",
      "int touch(void) {",
      "  int Item = 0;",
      "  struct Item shadow_item_tag;",
      "  return Item;",
      "}",
      "struct Item; union Value; enum Color;",
    ];
    await fsp.writeFile(header, headerLines.join("\n"), "utf8");
    await fsp.writeFile(consumer, consumerLines.join("\n"), "utf8");
    const index = await (() => buildProjectIndexFromFiles(root, [header, consumer], { cache: "off" }))();

    const tokenColumn = (lines: readonly string[], line: number, token: string, occurrence = 0): number => {
      const text = lines[line - 1]!;
      let at = -1;
      for (let seen = 0; seen <= occurrence; seen += 1) {
        at = text.indexOf(token, at + 1);
      }
      return at + 1;
    };
    const names: ReadonlyArray<{
      name: string;
      tagLine: number;
      typedefLine: number;
      headerTagUseLine: number;
      headerAliasUseLine: number;
      consumerTagLine: number;
      consumerAliasLine: number;
      shadowTagLine?: number;
    }> = [
      {
        name: "Item",
        tagLine: 1,
        typedefLine: 2,
        headerTagUseLine: 8,
        headerAliasUseLine: 9,
        consumerTagLine: 2,
        consumerAliasLine: 3,
        shadowTagLine: 10,
      },
      {
        name: "Value",
        tagLine: 3,
        typedefLine: 4,
        headerTagUseLine: 10,
        headerAliasUseLine: 11,
        consumerTagLine: 4,
        consumerAliasLine: 5,
      },
      {
        name: "Color",
        tagLine: 5,
        typedefLine: 6,
        headerTagUseLine: 12,
        headerAliasUseLine: 13,
        consumerTagLine: 6,
        consumerAliasLine: 7,
      },
    ];

    const expectDefinitionAt = async (
      file: string,
      lines: readonly string[],
      line: number,
      token: string,
      occurrence: number,
      expectedFile: string,
      expectedLine: number,
      expectedColumn: number,
    ): Promise<void> => {
      const result = await goToDefinition(index, {
        file,
        line,
        column: tokenColumn(lines, line, token, occurrence),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected a definition");
      expect(normalizeFile(result.definition.file)).toBe(normalizeFile(expectedFile));
      expect(result.definition.range.start.line).toBe(expectedLine);
      expect(result.definition.range.start.column).toBe(expectedColumn);
    };

    // Tag syntax targets the tag declaration and a bare name targets the typedef, in the header
    // itself and through the include alike, including the enum tag/typedef same-kind pair.
    for (const kind of names) {
      const tagColumn = tokenColumn(headerLines, kind.tagLine, kind.name);
      const typedefColumn = tokenColumn(headerLines, kind.typedefLine, kind.name, 1);
      for (const [file, lines, tagUseLine, aliasUseLine] of [
        [header, headerLines, kind.headerTagUseLine, kind.headerAliasUseLine],
        [consumer, consumerLines, kind.consumerTagLine, kind.consumerAliasLine],
      ] as const) {
        await expectDefinitionAt(file, lines, tagUseLine, kind.name, 0, header, kind.tagLine, tagColumn);
        await expectDefinitionAt(file, lines, aliasUseLine, kind.name, 0, header, kind.typedefLine, typedefColumn);
      }
      await expectDefinitionAt(header, headerLines, kind.typedefLine, kind.name, 0, header, kind.tagLine, tagColumn);
    }

    // The local ordinary shadow hides the typedef inside the function but never the tag.
    const item = names[0]!;
    await expectDefinitionAt(
      consumer,
      consumerLines,
      item.shadowTagLine!,
      item.name,
      0,
      header,
      item.tagLine,
      tokenColumn(headerLines, item.tagLine, item.name),
    );
    await expectDefinitionAt(
      consumer,
      consumerLines,
      item.shadowTagLine! + 1,
      item.name,
      0,
      consumer,
      9,
      tokenColumn(consumerLines, 9, item.name),
    );

    const referenceSites = async (file: string, line: number, column: number) => {
      const result = await findReferences(index, { file, line, column });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected references");
      return result.references.map((reference) => ({
        file: normalizeFile(reference.file),
        line: reference.range.start.line,
        column: reference.range.start.column,
      }));
    };
    const consumerKey = normalizeFile(consumer);

    // Exact disjoint consumer sets: tag-form uses (including the shadowed one) belong to the tag,
    // bare uses to the typedef, and the shadowed local occurrences belong to neither.
    for (const kind of names) {
      const tagReferences = await referenceSites(
        header,
        kind.tagLine,
        tokenColumn(headerLines, kind.tagLine, kind.name),
      );
      const aliasReferences = await referenceSites(
        header,
        kind.typedefLine,
        tokenColumn(headerLines, kind.typedefLine, kind.name, 1),
      );
      expect(tagReferences.filter((site) => site.file === consumerKey)).toEqual([
        {
          file: consumerKey,
          line: kind.consumerTagLine,
          column: tokenColumn(consumerLines, kind.consumerTagLine, kind.name),
        },
        ...(kind.shadowTagLine === undefined
          ? []
          : [
              {
                file: consumerKey,
                line: kind.shadowTagLine,
                column: tokenColumn(consumerLines, kind.shadowTagLine, kind.name),
              },
            ]),
        {
          file: consumerKey,
          line: 13,
          column: tokenColumn(consumerLines, 13, kind.name),
        },
      ]);
      expect(aliasReferences.filter((site) => site.file === consumerKey)).toEqual([
        {
          file: consumerKey,
          line: kind.consumerAliasLine,
          column: tokenColumn(consumerLines, kind.consumerAliasLine, kind.name),
        },
      ]);
    }
  });

  it("keeps PHP type operands separate from same-spelled argument aliases", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-php-alias-roles-"));
    tempDirs.push(root);
    const source = normalizeFile(path.join(root, "source.php"));
    const consumer = normalizeFile(path.join(root, "consumer.php"));
    await fsp.writeFile(
      source,
      ["<?php namespace App;", "class Service { public $field; }", "function helper() {}", "const TOKEN = 1;"].join(
        "\n",
      ),
    );
    const lines = [
      "<?php namespace Client;",
      "use App\\Service as Alias;",
      "use function App\\helper as Alias;",
      "use const App\\TOKEN as Alias;",
      "$value = new Alias(Alias);",
      "$is = $value instanceof Alias;",
      "try {} catch (Alias $error) {}",
      "Alias();",
      "$value->field;",
      "$value->FIELD;",
    ];
    await fsp.writeFile(consumer, lines.join("\n"));
    await (async () => {
      const index = await buildProjectIndexFromFiles(root, [source, consumer]);
      const imports = listSymbols(index, { file: consumer, includeImports: true }).filter(
        (symbol) => symbol.kind === "import" && symbol.name === "Alias",
      );
      expect(new Set(imports.map((symbol) => symbol.id)).size).toBe(3);
      for (const buildGraph of [buildSymbolGraph, buildSymbolGraphDetailed]) {
        const graph = await buildGraph(index);
        const aliasEdges = graph.edges.filter((edge) => {
          const from = graph.nodes.get(edge.from);
          return from?.file === consumer && from.kind === "import" && from.name === "Alias";
        });
        expect(aliasEdges.map((edge) => graph.nodes.get(edge.to)?.name).sort()).toEqual(
          ["Service", "helper", "TOKEN"].sort(),
        );
        expect(aliasEdges.map((edge) => edge.from).sort()).toEqual(imports.map((symbol) => symbol.id).sort());
      }
      for (const [line, fromEnd, targetLine] of [
        [5, false, 2],
        [5, true, 4],
        [6, false, 2],
        [7, false, 2],
        [8, false, 3],
      ] as const) {
        const text = lines[line - 1]!;
        const column = (fromEnd ? text.lastIndexOf("Alias") : text.indexOf("Alias")) + 1;
        const result = await goToDefinition(index, { file: consumer, line, column });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected a PHP alias definition");
        expect(normalizeFile(result.definition.file)).toBe(source);
        expect(result.definition.range.start.line).toBe(targetLine);
      }
      const refs = await findReferences(index, { file: source, line: 4, column: 7 });
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") throw new Error("Expected PHP constant references");
      expect(
        refs.references
          .filter((ref) => normalizeFile(ref.file) === consumer)
          .map((ref) => [ref.range.start.line, ref.range.start.column]),
      ).toEqual([
        [4, lines[3]!.indexOf("TOKEN") + 1],
        ...byEngine("another name that a PHP clause gives", [[4, lines[3]!.indexOf("Alias") + 1]], []),
        [5, lines[4]!.lastIndexOf("Alias") + 1],
      ]);
      const propertyRefs = await findReferences(index, {
        file: source,
        line: 2,
        column: "class Service { public $field; }".indexOf("field") + 1,
      });
      expect(propertyRefs.status).toBe("ok");
      if (propertyRefs.status !== "ok") throw new Error("Expected PHP property references");
      expect(
        propertyRefs.references
          .filter((ref) => normalizeFile(ref.file) === consumer)
          .map((ref) => ref.range.start.line),
      ).toEqual(byEngine("a PHP call at the top of a file", [9], []));
    })();
  });

  it("scss go-to-definition resolves indexed declaration locals", async () => {
    await expectNativeSemantics(
      sampleExpectation(
        "scss",
        [
          "main.scss",
          "use-partials.scss",
          "extensionless-forward.scss",
          "extensionless-import.scss",
          "_variables.scss",
          "_mixins.scss",
          "_tokens.scss",
          "_tokens.ts",
          "_icons.scss",
        ],
        undefined,
        { file: "_variables.scss", line: 3, column: 2, expectedStatus: "ok" },
        { file: "_variables.scss", line: 3, column: 2, expectedStatus: "ok" },
      ),
    );
    await expectNativeSemantics(
      sampleExpectation(
        "scss",
        ["forward.scss", "_variables.scss", "_mixins.scss"],
        undefined,
        { file: "_variables.scss", line: 3, column: 2, expectedStatus: "ok" },
        { file: "_variables.scss", line: 3, column: 2, expectedStatus: "ok" },
      ),
    );
  });

  it("keeps native semantics stable for normalization-sensitive TypeScript export assignment", async () => {
    const testCase = await createTypeScriptNormalizationCase();
    await expectNativeSemantics(testCase);
  });

  it("keeps native TypeScript and JavaScript semantics aligned for an imported superclass member", async () => {
    const tsCase = await createImportedSuperclassMemberCase("ts");
    const jsCase = await createImportedSuperclassMemberCase("js");
    const snapshots: Array<{ gotoLine: number | undefined; refLines: string[] }> = [];
    for (const [kind, testCase] of [
      ["ts", tsCase],
      ["js", jsCase],
    ] as const) {
      const nativeIndex = await buildSemanticIndex(testCase);
      const nativeGoto = await normalizeGoto(nativeIndex, testCase.goto);
      const nativeRefs = await normalizeReferences(nativeIndex, testCase.references);
      const gotoSnapshot = stableGotoSnapshot(testCase.root, nativeGoto);
      const refsSnapshot = stableReferencesSnapshot(testCase.root, nativeRefs);
      expect(gotoSnapshot).toEqual({ status: "ok", file: `base.${kind}`, line: 2 });
      expect(refsSnapshot).toEqual({
        status: "ok",
        refs: [`base.${kind}:2`, `derived.${kind}:4`].sort(),
      });
      snapshots.push({
        gotoLine: gotoSnapshot.status === "ok" ? gotoSnapshot.line : undefined,
        refLines: refsSnapshot.status === "ok" ? refsSnapshot.refs.map((ref) => ref.replace(/^[^:]+:/, "")).sort() : [],
      });
    }
    expect(snapshots[0]).toEqual(snapshots[1]);
  });

  it("keeps native semantics stable for Rust path-attribute crate resolution", async () => {
    const testCase = await createRustPathAttributeCase();
    await expectNativeSemantics(testCase);
  });

  it("keeps native semantics stable for Rust #[path] module owner resolution from the crate tree", async () => {
    const testCase = await createRustPathOwnerCase();
    await expectNativeSemantics(testCase);
  });

  it("keeps native semantics stable when a Rust #[path] target has two reachable owners", async () => {
    const testCase = await createRustPathOwnerAmbiguousCase();
    await expectNativeSemantics(testCase);
  });

  it("keeps native semantics stable for a custom Rust library path over a stray src/lib.rs", async () => {
    const testCase = await createRustPathOwnerCustomLibCase();
    await expectNativeSemantics(testCase);
  });

  it("keeps native semantics stable when Rust autobins is false", async () => {
    const testCase = await createRustPathOwnerAutobinsCase();
    await expectNativeSemantics(testCase);
  });

  it("keeps native semantics stable for an explicit named Rust bin without path", async () => {
    const testCase = await createRustPathOwnerNamedBinCase();
    await expectNativeSemantics(testCase);
  });

  it("keeps native semantics stable for an explicit [lib] table when autolib is false", async () => {
    const testCase = await createRustPathOwnerExplicitLibCase();
    await expectNativeSemantics(testCase);
  });

  it("keeps native semantics stable without treating a virtual workspace root as a package", async () => {
    const testCase = await createRustPathOwnerVirtualWorkspaceCase();
    await expectNativeSemantics(testCase);
  });

  it("keeps native semantics stable for a conventional child of a custom crate-root filename", async () => {
    const testCase = await createRustPathOwnerCustomChildCase();
    await expectNativeSemantics(testCase);
  });

  it("keeps native semantics stable for a raw-identifier conventional module", async () => {
    const testCase = await createRustPathOwnerRawIdentCase();
    await expectNativeSemantics(testCase);
  });

  it("resolves a schema-qualified SQL source when another schema shares the basename", async () => {
    useTypeScriptEngine("the text of a SQL dependency");
    useTypeScriptEngine("the text of a SQL dependency");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-sql-qualified-basename-"));
    tempDirs.push(root);
    const schemaFile = path.join(root, "schema.sql");
    const reportFile = path.join(root, "report.sql");
    await fsp.writeFile(
      schemaFile,
      ["CREATE TABLE schema1.users (id integer);", "CREATE TABLE schema2.users (id integer);"].join("\n"),
      "utf8",
    );
    const query = "SELECT users.id FROM schema1.users;";
    await fsp.writeFile(reportFile, query, "utf8");
    const column = query.indexOf("users.id") + 1;

    const index = await expectNativeSemantics({
      root,
      files: [schemaFile, reportFile],
      symbols: [
        {
          file: schemaFile,
          names: ["schema1.users", "schema2.users"],
        },
      ],
      sqlFacts: [
        {
          file: schemaFile,
          facts: [
            { kind: "defines_table", objectName: "schema1.users" },
            { kind: "defines_table", objectName: "schema2.users" },
          ],
        },
        {
          file: reportFile,
          facts: [{ kind: "reads_from", objectName: "schema1.users" }],
        },
      ],
      goto: {
        file: reportFile,
        line: 1,
        column,
        expectedStatus: "ok",
      },
      references: {
        file: reportFile,
        line: 1,
        column,
        expectedStatus: "ok",
      },
    });
    const result = await goToDefinition(index, { file: normalizeFile(reportFile), line: 1, column });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(normalizeFile(result.definition.file)).toBe(normalizeFile(schemaFile));
    expect(result.definition.localName).toBe("schema1.users");
    expect(result.definition.range.start.line).toBe(1);
  });

  it("keeps a genuinely ambiguous SQL basename as an explicit non-result", async () => {
    useTypeScriptEngine("the text of a SQL dependency");
    useTypeScriptEngine("the text of a SQL dependency");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-sql-ambiguous-"));
    tempDirs.push(root);
    const schemaFile = path.join(root, "schema.sql");
    const reportFile = path.join(root, "report.sql");
    await fsp.writeFile(
      schemaFile,
      ["CREATE TABLE schema1.users (id integer);", "CREATE TABLE schema2.users (id integer);"].join("\n"),
      "utf8",
    );
    const queries = ["SELECT users.id FROM schema1.users, schema2.users;", "SELECT users.id FROM schema1.orders;"];
    await fsp.writeFile(reportFile, queries.join("\n"), "utf8");
    const sharedColumn = queries[0]!.indexOf("users.id") + 1;

    const index = await expectNativeSemantics({
      root,
      files: [schemaFile, reportFile],
      symbols: [
        {
          file: schemaFile,
          names: ["schema1.users", "schema2.users"],
        },
      ],
      sqlFacts: [
        {
          file: schemaFile,
          facts: [
            { kind: "defines_table", objectName: "schema1.users" },
            { kind: "defines_table", objectName: "schema2.users" },
          ],
        },
        {
          file: reportFile,
          facts: [
            { kind: "reads_from", objectName: "schema1.users" },
            { kind: "reads_from", objectName: "schema2.users" },
          ],
        },
      ],
      goto: {
        file: reportFile,
        line: 1,
        column: sharedColumn,
        expectedStatus: "not_found",
      },
      references: {
        file: reportFile,
        line: 1,
        column: sharedColumn,
        expectedStatus: "not_found",
      },
    });
    // `users` does not name the FROM source `schema1.orders`, so it is not schema1.users either.
    const unmatched = await goToDefinition(index, {
      file: normalizeFile(reportFile),
      line: 2,
      column: queries[1]!.indexOf("users.id") + 1,
    });
    expect(unmatched.status).toBe("not_found");
  });

  it("keeps authoritative JVM package imports consistent across a disk-cache reload", async () => {
    useTypeScriptEngine("a member of a known Java or Kotlin value");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-authoritative-jvm-package-"));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-authoritative-jvm-cache-"));
    tempDirs.push(root, cacheDir);
    const paths = await writeFixtureFiles(root, JVM_PACKAGE_IMPORT_SOURCES);
    const options = { cache: "disk", cacheDir, threads: 1 } as const;
    const cold = await buildProjectIndex(root, options);
    const warm = await buildProjectIndexIncremental(root, options);
    for (const [phase, index] of [
      ["cold", cold],
      ["warm", warm],
    ] as const) {
      const graph = await buildSymbolGraphDetailed(index);
      const nodes = [...graph.nodes.values()];
      for (const row of JVM_PACKAGE_IMPORT_CASES) {
        const label = `${phase}: ${row.file}`;
        const file = paths[row.file]!;
        const module = index.byFile.get(fileIdentityKey(file));
        expect(module?.imports, label).toHaveLength(1);
        if (row.target) {
          expect(module?.imports[0]?.resolved, label).toBe(paths[row.target.file]);
        } else {
          expect(module?.imports[0]?.resolved, label).toEqual({ external: row.specifier });
        }
        expect(module?.parserDegraded, label).toBeUndefined();
        expect(module?.importLookupIncomplete, label).toBeUndefined();
        const expectedFiles = row.target ? [paths[row.target.file]] : [];
        const fileEdges = index.graph.edges
          .filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(file))
          .flatMap((edge) => (edge.to.type === "file" ? [normalizeFile(edge.to.path)] : []));
        expect(fileEdges, label).toEqual(expectedFiles);
        const result = await goToDefinition(index, {
          file,
          line: 3,
          column: columnOf(JVM_PACKAGE_IMPORT_SOURCES[row.file]!.split("\n"), 3, row.name),
        });
        expect(result.status, label).toBe(row.target ? "ok" : "not_found");
        if (row.target && result.status === "ok") {
          expect(result.definition.file, label).toBe(paths[row.target.file]);
          expect(result.definition.range.start.line, label).toBe(row.target.line);
        }
        const importNode = nodes.find((node) => node.file === file && node.name === row.name && node.kind === "import");
        if (row.target) expect(importNode, label).toBeDefined();
        const bindingTargets = graph.edges
          .filter((edge) => edge.from === importNode?.id)
          .flatMap((edge) => {
            const target = graph.nodes.get(edge.to);
            if (!target || target.file === file || !index.byFile.has(fileIdentityKey(target.file))) return [];
            return [normalizeFile(target.file)];
          });
        expect([...new Set(bindingTargets)], label).toEqual(expectedFiles);
        if (!row.target) continue;
        const targetLines = JVM_PACKAGE_IMPORT_SOURCES[row.target.file]!.split("\n");
        const references = await findReferences(index, {
          file: paths[row.target.file]!,
          line: row.target.line,
          column: columnOf(targetLines, row.target.line, row.name),
        });
        expect(references.status, label).toBe("ok");
        if (references.status !== "ok") continue;
        if (row.name === "Hidden")
          expectReferenceDoubt(references.referenceCoverage, root, "app/JavaEmpty.java:2:20", label);
        else expect(references.referenceCoverage.state, label).toBe("complete");
        expect(
          references.references.some((reference) => reference.file === file && reference.range.start.line === 3),
          label,
        ).toBe(true);
        for (const other of JVM_PACKAGE_IMPORT_CASES) {
          if (other.target?.file === row.target.file) continue;
          expect(
            references.references.some((reference) => reference.file === paths[other.file]),
            `${label}: excludes ${other.file}`,
          ).toBe(false);
        }
      }
    }
  });

  it("keeps cross-unit peers and shared owners consistent across a disk-cache reload", async () => {
    useTypeScriptEngine("module rows");
    // #378: implicit package/module peers (Go, Java-like, C#, Swift, Zig) and shared owners
    // (C# partial classes, Swift extensions) must resolve, be referenced, and produce the same
    // detailed call edges before and after a persisted index reload.
    type PeerCase = {
      name: string;
      files: Record<string, string[]>;
      goto: { file: string; line: number; token: string; expectedFile: string; expectedLine: number };
      references: {
        file: string;
        line: number;
        token: string;
        expectedSites: string[];
        decoyFile?: string;
        decoyDeclaration?: { file: string; line: number; token: string; absentSites: string[] };
      };
      edge: {
        caller: string;
        callerFile: string;
        expectedTarget: string;
        label?: "calls" | "instantiates";
        /** Targets with the same label that the caller must not reach, such as a same-named decoy. */
        absentTargets?: string[];
      };
    };
    const { cls, fn, astral } = KOTLIN_UNICODE_NAMES;
    const { defs, use, decoy } = KOTLIN_UNICODE_FILES;
    const peerCases: PeerCase[] = [
      ...[2, 3].map(
        (line): PeerCase => ({
          name: `Kotlin quoted/plain receiver binding on line ${line}`,
          files: KOTLIN_QUOTED_SCOPE_LINES,
          goto: {
            file: KOTLIN_QUOTED_SCOPE_FILES.receivers,
            line,
            token: "work",
            expectedFile: KOTLIN_QUOTED_SCOPE_FILES.value,
            expectedLine: 2,
          },
          references: {
            file: KOTLIN_QUOTED_SCOPE_FILES.value,
            line: 2,
            token: "work",
            expectedSites: [2, 3, 6, 10, 13, 14].map(
              (siteLine) => `${KOTLIN_QUOTED_SCOPE_FILES.receivers}:${siteLine}`,
            ),
            decoyFile: KOTLIN_QUOTED_SCOPE_FILES.gadget,
            decoyDeclaration: {
              file: KOTLIN_QUOTED_SCOPE_FILES.gadget,
              line: 2,
              token: "work",
              absentSites: [2, 3, 6, 10, 13, 14].map(
                (siteLine) => `${KOTLIN_QUOTED_SCOPE_FILES.receivers}:${siteLine}`,
              ),
            },
          },
          edge: {
            caller: line === 2 ? "quotedParameter" : "plainParameter",
            callerFile: KOTLIN_QUOTED_SCOPE_FILES.receivers,
            expectedTarget: `${KOTLIN_QUOTED_SCOPE_FILES.value}::work`,
            absentTargets: [`${KOTLIN_QUOTED_SCOPE_FILES.gadget}::work`],
          },
        }),
      ),
      {
        name: "Kotlin inherited member before an explicit function alias",
        files: KOTLIN_QUOTED_SCOPE_LINES,
        goto: {
          file: KOTLIN_QUOTED_SCOPE_FILES.aliases,
          line: 5,
          token: "mark()",
          expectedFile: KOTLIN_QUOTED_SCOPE_FILES.aliases,
          expectedLine: 4,
        },
        references: {
          file: KOTLIN_QUOTED_SCOPE_FILES.aliases,
          line: 4,
          token: "mark",
          expectedSites: [`${KOTLIN_QUOTED_SCOPE_FILES.aliases}:5`],
          decoyDeclaration: {
            file: KOTLIN_QUOTED_SCOPE_FILES.api,
            line: 3,
            token: "go",
            absentSites: [`${KOTLIN_QUOTED_SCOPE_FILES.aliases}:5`],
          },
        },
        edge: {
          caller: "inherited",
          callerFile: KOTLIN_QUOTED_SCOPE_FILES.aliases,
          expectedTarget: `${KOTLIN_QUOTED_SCOPE_FILES.aliases}::mark`,
          absentTargets: [`${KOTLIN_QUOTED_SCOPE_FILES.api}::go`],
        },
      },
      {
        name: "Kotlin quoted keyword through a package wildcard",
        files: KOTLIN_QUOTED_BOUNDARY_LINES,
        goto: {
          file: KOTLIN_QUOTED_BOUNDARY_FILES.star,
          line: 3,
          token: "`is`",
          expectedFile: KOTLIN_QUOTED_BOUNDARY_FILES.defs,
          expectedLine: 8,
        },
        references: {
          file: KOTLIN_QUOTED_BOUNDARY_FILES.defs,
          line: 8,
          token: "`is`",
          expectedSites: [
            `${KOTLIN_QUOTED_BOUNDARY_FILES.defs}:8`,
            `${KOTLIN_QUOTED_BOUNDARY_FILES.use}:18`,
            `${KOTLIN_QUOTED_BOUNDARY_FILES.star}:3`,
          ],
          decoyFile: KOTLIN_QUOTED_BOUNDARY_FILES.decoy,
        },
        edge: {
          caller: "star",
          callerFile: KOTLIN_QUOTED_BOUNDARY_FILES.star,
          expectedTarget: `${KOTLIN_QUOTED_BOUNDARY_FILES.defs}::\`is\``,
          absentTargets: [`${KOTLIN_QUOTED_BOUNDARY_FILES.decoy}::\`is\``],
        },
      },
      {
        name: "Kotlin nested class through a quoted type wildcard",
        files: KOTLIN_QUOTED_BOUNDARY_LINES,
        goto: {
          file: KOTLIN_QUOTED_BOUNDARY_FILES.nestedStar,
          line: 4,
          token: "`Inner`",
          expectedFile: KOTLIN_QUOTED_BOUNDARY_FILES.defs,
          expectedLine: 15,
        },
        references: {
          file: KOTLIN_QUOTED_BOUNDARY_FILES.defs,
          line: 15,
          token: "Inner",
          expectedSites: [
            `${KOTLIN_QUOTED_BOUNDARY_FILES.defs}:15`,
            `${KOTLIN_QUOTED_BOUNDARY_FILES.nestedStar}:3`,
            `${KOTLIN_QUOTED_BOUNDARY_FILES.nestedStar}:4`,
          ],
          decoyFile: KOTLIN_QUOTED_BOUNDARY_FILES.decoy,
        },
        edge: {
          caller: "makeNested",
          callerFile: KOTLIN_QUOTED_BOUNDARY_FILES.nestedStar,
          expectedTarget: `${KOTLIN_QUOTED_BOUNDARY_FILES.defs}::Inner`,
          absentTargets: [`${KOTLIN_QUOTED_BOUNDARY_FILES.decoy}::Inner`],
        },
      },
      {
        name: "Kotlin quoted nested declaration through a plain type wildcard",
        files: KOTLIN_QUOTED_BOUNDARY_LINES,
        goto: {
          file: KOTLIN_QUOTED_BOUNDARY_FILES.nestedReverse,
          line: 4,
          token: "QuotedInner",
          expectedFile: KOTLIN_QUOTED_BOUNDARY_FILES.defs,
          expectedLine: 20,
        },
        references: {
          file: KOTLIN_QUOTED_BOUNDARY_FILES.defs,
          line: 20,
          token: "`QuotedInner`",
          expectedSites: [
            `${KOTLIN_QUOTED_BOUNDARY_FILES.defs}:20`,
            `${KOTLIN_QUOTED_BOUNDARY_FILES.nestedReverse}:3`,
            `${KOTLIN_QUOTED_BOUNDARY_FILES.nestedReverse}:4`,
          ],
          decoyFile: KOTLIN_QUOTED_BOUNDARY_FILES.decoy,
        },
        edge: {
          caller: "createReverse",
          callerFile: KOTLIN_QUOTED_BOUNDARY_FILES.nestedReverse,
          expectedTarget: `${KOTLIN_QUOTED_BOUNDARY_FILES.defs}::\`QuotedInner\``,
          absentTargets: [`${KOTLIN_QUOTED_BOUNDARY_FILES.decoy}::\`QuotedInner\``],
        },
      },
      {
        name: "Kotlin backtick-quoted function imported quoted and called quoted",
        files: KOTLIN_QUOTED_LINES,
        goto: {
          file: KOTLIN_QUOTED_FILES.use,
          line: 13,
          token: "`quoted name`",
          expectedFile: KOTLIN_QUOTED_FILES.defs,
          expectedLine: 5,
        },
        references: {
          file: KOTLIN_QUOTED_FILES.defs,
          line: 5,
          token: "`quoted name`",
          expectedSites: [
            `${KOTLIN_QUOTED_FILES.defs}:5`,
            `${KOTLIN_QUOTED_FILES.use}:4`,
            `${KOTLIN_QUOTED_FILES.use}:13`,
          ],
          decoyFile: KOTLIN_QUOTED_FILES.decoy,
        },
        edge: {
          caller: "useNames",
          callerFile: KOTLIN_QUOTED_FILES.use,
          expectedTarget: `${KOTLIN_QUOTED_FILES.defs}::\`quoted name\``,
          absentTargets: [`${KOTLIN_QUOTED_FILES.decoy}::\`quoted name\``],
          label: "calls",
        },
      },
      {
        name: "Kotlin plain function imported with a quoted spelling and called plainly",
        files: KOTLIN_QUOTED_LINES,
        goto: {
          file: KOTLIN_QUOTED_FILES.use,
          line: 13,
          token: "plainName",
          expectedFile: KOTLIN_QUOTED_FILES.defs,
          expectedLine: 7,
        },
        references: {
          file: KOTLIN_QUOTED_FILES.defs,
          line: 7,
          token: "plainName",
          expectedSites: [
            `${KOTLIN_QUOTED_FILES.defs}:7`,
            `${KOTLIN_QUOTED_FILES.use}:5`,
            `${KOTLIN_QUOTED_FILES.use}:13`,
          ],
          decoyFile: KOTLIN_QUOTED_FILES.decoy,
        },
        edge: {
          caller: "useNames",
          callerFile: KOTLIN_QUOTED_FILES.use,
          expectedTarget: `${KOTLIN_QUOTED_FILES.defs}::plainName`,
          absentTargets: [`${KOTLIN_QUOTED_FILES.decoy}::plainName`],
          label: "calls",
        },
      },
      {
        name: "Go same-package sibling function",
        files: {
          "go/a.go": ["package p", "", "func Shared() int { return 1 }"],
          "go/b.go": ["package p", "", "func Use() int { return Shared() }"],
          "go/decoy/decoy.go": [
            "package q",
            "",
            "func Shared() int { return 2 }",
            "",
            "func UseDecoy() int { return Shared() }",
          ],
        },
        goto: { file: "go/b.go", line: 3, token: "Shared", expectedFile: "go/a.go", expectedLine: 3 },
        references: {
          file: "go/a.go",
          line: 3,
          token: "Shared",
          expectedSites: ["go/a.go:3", "go/b.go:3"],
          decoyFile: "go/decoy/decoy.go",
        },
        edge: { caller: "Use", callerFile: "go/b.go", expectedTarget: "go/a.go::Shared" },
      },
      {
        name: "C# partial class members in two files",
        files: {
          "csharp/A.cs": ["namespace P;", "public partial class Box {", "  public void Helper() {}", "}"],
          "csharp/B.cs": [
            "namespace P;",
            "public partial class Box {",
            "  void Use() {",
            "    this.Helper();",
            "  }",
            "}",
          ],
          "csharp/C.cs": [
            "namespace P;",
            "class Consumer {",
            "  void ThirdUse() {",
            "    new Box().Helper();",
            "  }",
            "}",
          ],
          "csharp/decoy/Box.cs": ["namespace Q;", "public partial class Box {", "  public void Helper() {}", "}"],
        },
        goto: { file: "csharp/C.cs", line: 4, token: "Box", expectedFile: "csharp/A.cs", expectedLine: 2 },
        references: {
          file: "csharp/A.cs",
          line: 3,
          token: "Helper",
          expectedSites: ["csharp/A.cs:3", "csharp/B.cs:4", "csharp/C.cs:4"],
          decoyFile: "csharp/decoy/Box.cs",
        },
        edge: { caller: "ThirdUse", callerFile: "csharp/C.cs", expectedTarget: "csharp/A.cs::Helper" },
      },
      {
        name: "C# alias-qualified constructor",
        files: {
          "alias/Api.cs": ["namespace Api;", "public class Target {}"],
          "alias/Use.cs": ["using X = Api;", "class Use {", "  X::Target Make() => new X::Target();", "}"],
          "alias/decoy/Target.cs": ["namespace Other;", "public class Target {}"],
        },
        goto: { file: "alias/Use.cs", line: 3, token: "Target", expectedFile: "alias/Api.cs", expectedLine: 2 },
        references: {
          file: "alias/Api.cs",
          line: 2,
          token: "Target",
          expectedSites: ["alias/Api.cs:2", "alias/Use.cs:3"],
          decoyFile: "alias/decoy/Target.cs",
        },
        edge: {
          caller: "Make",
          callerFile: "alias/Use.cs",
          expectedTarget: "alias/Api.cs::Target",
          label: "instantiates",
        },
      },
      {
        name: "C# verbatim type alias with a plain use",
        files: {
          "verbatim/Api.cs": ["namespace VerbatimApi;", "public class Target { public static void Run() {} }"],
          "verbatim/Use.cs": [
            "using @B = VerbatimApi.Target;",
            "using VerbatimOther;",
            "class UseVerbatim { void M() { B.Run(); } }",
          ],
          "verbatim/decoy/B.cs": ["namespace VerbatimOther;", "public class B { public static void Run() {} }"],
        },
        goto: { file: "verbatim/Use.cs", line: 3, token: "Run", expectedFile: "verbatim/Api.cs", expectedLine: 2 },
        references: {
          file: "verbatim/Api.cs",
          line: 2,
          token: "Run",
          expectedSites: ["verbatim/Api.cs:2", "verbatim/Use.cs:3"],
          decoyFile: "verbatim/decoy/B.cs",
          decoyDeclaration: {
            file: "verbatim/decoy/B.cs",
            line: 2,
            token: "Run",
            absentSites: ["verbatim/Use.cs:3"],
          },
        },
        edge: {
          caller: "M",
          callerFile: "verbatim/Use.cs",
          expectedTarget: "verbatim/Api.cs::Run",
          absentTargets: ["verbatim/decoy/B.cs::Run"],
        },
      },
      {
        name: "C# plain type alias with a verbatim use after a file-scoped namespace",
        files: {
          "reverse/Api.cs": ["namespace ReverseApi;", "public class Target { public static void Run() {} }"],
          "reverse/Use.cs": [
            "namespace ReverseUse;",
            "using B = global::ReverseApi.Target;",
            "using ReverseOther;",
            "class UseReverse { void M() { @B.Run(); } }",
          ],
          "reverse/decoy/B.cs": ["namespace ReverseOther;", "public class B { public static void Run() {} }"],
        },
        goto: { file: "reverse/Use.cs", line: 4, token: "Run", expectedFile: "reverse/Api.cs", expectedLine: 2 },
        references: {
          file: "reverse/Api.cs",
          line: 2,
          token: "Run",
          expectedSites: ["reverse/Api.cs:2", "reverse/Use.cs:4"],
          decoyFile: "reverse/decoy/B.cs",
          decoyDeclaration: {
            file: "reverse/decoy/B.cs",
            line: 2,
            token: "Run",
            absentSites: ["reverse/Use.cs:4"],
          },
        },
        edge: {
          caller: "M",
          callerFile: "reverse/Use.cs",
          expectedTarget: "reverse/Api.cs::Run",
          absentTargets: ["reverse/decoy/B.cs::Run"],
        },
      },
      {
        name: "Swift extension member over a base type in another file",
        files: {
          "swift/A.swift": ["struct Box {", "  func helper() {}", "}"],
          "swift/B.swift": ["extension Box {", "  func use() { self.helper() }", "}"],
          "swift/Decoy.swift": ["struct Other {", "  func helper() {}", "}"],
        },
        goto: { file: "swift/B.swift", line: 2, token: "helper", expectedFile: "swift/A.swift", expectedLine: 2 },
        references: {
          file: "swift/A.swift",
          line: 2,
          token: "helper",
          expectedSites: ["swift/A.swift:2", "swift/B.swift:2"],
          decoyFile: "swift/Decoy.swift",
        },
        edge: { caller: "use", callerFile: "swift/B.swift", expectedTarget: "swift/A.swift::helper" },
      },
      {
        name: "Swift backtick keyword receiver member",
        files: {
          "swiftquoted/Demo.swift": ["struct Demo {", "  func `class`() {}", "  func run() { self.`class`() }", "}"],
          "swiftquoted/Decoy.swift": [
            "struct Other {",
            "  func `class`() {}",
            "  func runOther() { self.`class`() }",
            "}",
          ],
        },
        goto: {
          file: "swiftquoted/Demo.swift",
          line: 3,
          token: "`class`",
          expectedFile: "swiftquoted/Demo.swift",
          expectedLine: 2,
        },
        references: {
          file: "swiftquoted/Demo.swift",
          line: 2,
          token: "`class`",
          expectedSites: ["swiftquoted/Demo.swift:2", "swiftquoted/Demo.swift:3"],
          decoyFile: "swiftquoted/Decoy.swift",
        },
        edge: {
          caller: "run",
          callerFile: "swiftquoted/Demo.swift",
          expectedTarget: "swiftquoted/Demo.swift::`class`",
          absentTargets: ["swiftquoted/Decoy.swift::`class`"],
        },
      },
      {
        name: "Java inherited method over a single static import",
        files: {
          "jinherit/j/Base.java": ["package j;", "", "class Base {", "  int hit() { return 4; }", "}"],
          "jinherit/j/Use.java": [
            "package j;",
            "",
            "import static j.Util.hit;",
            "",
            "class Derived extends Base {",
            "  int viaBase() { return hit(); }",
            "}",
          ],
          "jinherit/j/Util.java": ["package j;", "", "class Util {", "  static int hit() { return 1; }", "}"],
        },
        goto: {
          file: "jinherit/j/Use.java",
          line: 6,
          token: "hit()",
          expectedFile: "jinherit/j/Base.java",
          expectedLine: 4,
        },
        references: {
          file: "jinherit/j/Base.java",
          line: 4,
          token: "hit",
          expectedSites: ["jinherit/j/Base.java:4", "jinherit/j/Use.java:6"],
          decoyFile: "jinherit/j/Util.java",
        },
        edge: { caller: "viaBase", callerFile: "jinherit/j/Use.java", expectedTarget: "jinherit/j/Base.java::hit" },
      },
      {
        name: "Kotlin inherited member over a same-package function",
        files: {
          "kinherit/p/Base.kt": ["package p", "", "open class Base {", "    fun hit(): Int = 4", "}"],
          "kinherit/p/Use.kt": ["package p", "", "class Derived : Base() {", "    fun viaBase(): Int = hit()", "}"],
          "kinherit/p/Peer.kt": ["package p", "", "fun hit(): Int = 1"],
        },
        goto: {
          file: "kinherit/p/Use.kt",
          line: 4,
          token: "hit()",
          expectedFile: "kinherit/p/Base.kt",
          expectedLine: 4,
        },
        references: {
          file: "kinherit/p/Base.kt",
          line: 4,
          token: "hit",
          expectedSites: ["kinherit/p/Base.kt:4", "kinherit/p/Use.kt:4"],
          decoyFile: "kinherit/p/Peer.kt",
        },
        edge: { caller: "viaBase", callerFile: "kinherit/p/Use.kt", expectedTarget: "kinherit/p/Base.kt::hit" },
      },
      // Names written with CJK ideographs, Hangul syllables, and a supplementary-plane ideograph: one fixture, three
      // names, each declared again in a package the client does not import.
      {
        name: "Kotlin CJK class imported from another package",
        files: KOTLIN_UNICODE_LINES,
        goto: { file: use, line: 8, token: cls, expectedFile: defs, expectedLine: 3 },
        references: {
          file: defs,
          line: 3,
          token: cls,
          expectedSites: [`${defs}:3`, `${use}:3`, `${use}:8`],
          decoyFile: decoy,
        },
        edge: {
          caller: "useNames",
          callerFile: use,
          expectedTarget: `${defs}::${cls}`,
          absentTargets: [`${decoy}::${cls}`],
        },
      },
      {
        name: "Kotlin Hangul function imported from another package",
        files: KOTLIN_UNICODE_LINES,
        goto: { file: use, line: 9, token: fn, expectedFile: defs, expectedLine: 5 },
        references: {
          file: defs,
          line: 5,
          token: fn,
          expectedSites: [`${defs}:5`, `${use}:4`, `${use}:9`],
          decoyFile: decoy,
        },
        edge: {
          caller: "useNames",
          callerFile: use,
          expectedTarget: `${defs}::${fn}`,
          absentTargets: [`${decoy}::${fn}`],
        },
      },
      {
        name: "Kotlin supplementary-plane function imported from another package",
        files: KOTLIN_UNICODE_LINES,
        goto: { file: use, line: 9, token: astral, expectedFile: defs, expectedLine: 7 },
        references: {
          file: defs,
          line: 7,
          token: astral,
          expectedSites: [`${defs}:7`, `${use}:5`, `${use}:9`],
          decoyFile: decoy,
        },
        edge: {
          caller: "useNames",
          callerFile: use,
          expectedTarget: `${defs}::${astral}`,
          absentTargets: [`${decoy}::${astral}`],
        },
      },
      {
        name: "C# inherited method over a using static import",
        files: {
          "csinherit/Base.cs": ["namespace P;", "public class Base {", "  public int Hit() { return 4; }", "}"],
          "csinherit/Util.cs": [
            "namespace P;",
            "public static class Util {",
            "  public static int Hit() { return 1; }",
            "}",
          ],
          "csinherit/Use.cs": [
            "using static P.Util;",
            "namespace P;",
            "public class Derived : Base {",
            "  public int ViaBase() { return Hit(); }",
            "}",
          ],
        },
        goto: { file: "csinherit/Use.cs", line: 4, token: "Hit()", expectedFile: "csinherit/Base.cs", expectedLine: 3 },
        references: {
          file: "csinherit/Base.cs",
          line: 3,
          token: "Hit",
          expectedSites: ["csinherit/Base.cs:3", "csinherit/Use.cs:4"],
          decoyFile: "csinherit/Util.cs",
        },
        edge: { caller: "ViaBase", callerFile: "csinherit/Use.cs", expectedTarget: "csinherit/Base.cs::Hit" },
      },
      {
        name: "C# using static member over a same-named type in another namespace",
        files: {
          "csstatic/Util.cs": [
            "namespace StaticTarget;",
            "public static class Util {",
            "  public static int Go() { return 1; }",
            "}",
          ],
          "csstatic/Decoy.cs": [
            "namespace StaticDecoy;",
            "public static class Util {",
            "  public static int Go() { return 2; }",
            "  public static int UseDecoy() { return Go(); }",
            "}",
          ],
          "csstatic/Use.cs": [
            "using static StaticTarget.Util;",
            "namespace StaticUse;",
            "public class Use {",
            "  public int Call() { return Go(); }",
            "}",
          ],
        },
        goto: { file: "csstatic/Use.cs", line: 4, token: "Go()", expectedFile: "csstatic/Util.cs", expectedLine: 3 },
        references: {
          file: "csstatic/Util.cs",
          line: 3,
          token: "Go",
          expectedSites: ["csstatic/Util.cs:3", "csstatic/Use.cs:4"],
          decoyFile: "csstatic/Decoy.cs",
        },
        edge: { caller: "Call", callerFile: "csstatic/Use.cs", expectedTarget: "csstatic/Util.cs::Go" },
      },
      {
        name: "C# using namespace declared in several files",
        files: {
          "csnsfiles/lib/Mix.cs": [
            "namespace SplitNs;",
            "public class Mix {",
            "  public static int M(int a) { return a; }",
            "}",
          ],
          "csnsfiles/Other.cs": ["namespace SplitNs;", "public class Other { }"],
          "csnsfiles/Decoy.cs": [
            "namespace SplitDecoy;",
            "public class Mix {",
            "  public static int M(int a) { return 2; }",
            "  public static int UseDecoy() { return Mix.M(1); }",
            "}",
          ],
          "csnsfiles/Use.cs": [
            "using SplitNs;",
            "namespace SplitUse;",
            "public class Use {",
            "  public int Call() { return Mix.M(1); }",
            "}",
          ],
        },
        goto: { file: "csnsfiles/Use.cs", line: 4, token: "M(", expectedFile: "csnsfiles/lib/Mix.cs", expectedLine: 3 },
        references: {
          file: "csnsfiles/lib/Mix.cs",
          line: 3,
          token: "M",
          expectedSites: ["csnsfiles/lib/Mix.cs:3", "csnsfiles/Use.cs:4"],
          decoyFile: "csnsfiles/Decoy.cs",
        },
        edge: { caller: "Call", callerFile: "csnsfiles/Use.cs", expectedTarget: "csnsfiles/lib/Mix.cs::M" },
      },
      {
        name: "Zig imported function through @import",
        files: {
          "zig/api.zig": ["pub fn target(value: i32) i32 {", "    return value;", "}"],
          "zig/decoy.zig": ["pub fn target(value: i32) i32 {", "    return value;", "}"],
          "zig/use.zig": [
            'const api = @import("api.zig");',
            "",
            "pub fn caller() i32 {",
            "    return api.target(1);",
            "}",
          ],
        },
        goto: { file: "zig/use.zig", line: 4, token: "target", expectedFile: "zig/api.zig", expectedLine: 1 },
        references: {
          file: "zig/api.zig",
          line: 1,
          token: "target",
          expectedSites: ["zig/api.zig:1", "zig/use.zig:4"],
          decoyFile: "zig/decoy.zig",
        },
        edge: { caller: "caller", callerFile: "zig/use.zig", expectedTarget: "zig/api.zig::target" },
      },
      {
        name: "Python function-body call rebound by a later module-level import",
        files: {
          "pyrebind/other.py": ["def helper():", "    return 2"],
          "pyrebind/main.py": [
            "def helper():",
            "    return 1",
            "def run():",
            "    return helper()",
            "from other import helper",
          ],
        },
        goto: {
          file: "pyrebind/main.py",
          line: 4,
          token: "helper",
          expectedFile: "pyrebind/other.py",
          expectedLine: 1,
        },
        references: {
          file: "pyrebind/other.py",
          line: 1,
          token: "helper",
          expectedSites: ["pyrebind/other.py:1", "pyrebind/main.py:4", "pyrebind/main.py:5"],
          decoyDeclaration: {
            file: "pyrebind/main.py",
            line: 1,
            token: "helper",
            absentSites: ["pyrebind/main.py:4", "pyrebind/main.py:5"],
          },
        },
        edge: {
          caller: "run",
          callerFile: "pyrebind/main.py",
          expectedTarget: "pyrebind/other.py::helper",
          absentTargets: ["pyrebind/main.py::helper"],
        },
      },
      {
        name: "Python module-level call before a later star import and local declaration",
        files: {
          "pylater/other.py": ["def helper():", "    return 2"],
          "pylater/decoy.py": ["def helper():", "    return 99"],
          "pylater/main.py": [
            "from other import helper",
            "print(helper())",
            "from decoy import *",
            "def run():",
            "    return helper()",
            "def helper():",
            "    return 3",
          ],
        },
        goto: {
          file: "pylater/main.py",
          line: 2,
          token: "helper",
          expectedFile: "pylater/other.py",
          expectedLine: 1,
        },
        references: {
          file: "pylater/other.py",
          line: 1,
          token: "helper",
          expectedSites: ["pylater/other.py:1", "pylater/main.py:1", "pylater/main.py:2"],
          decoyDeclaration: {
            file: "pylater/main.py",
            line: 6,
            token: "helper",
            absentSites: ["pylater/main.py:1", "pylater/main.py:2"],
          },
        },
        edge: {
          caller: "run",
          callerFile: "pylater/main.py",
          expectedTarget: "pylater/main.py::helper",
          absentTargets: ["pylater/other.py::helper", "pylater/decoy.py::helper"],
        },
      },
    ];

    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-cross-unit-reload-"));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-cross-unit-cache-"));
    tempDirs.push(root, cacheDir);
    for (const peerCase of peerCases) {
      for (const [relative, lines] of Object.entries(peerCase.files)) {
        const absolute = path.join(root, relative);
        await fsp.mkdir(path.dirname(absolute), { recursive: true });
        await fsp.writeFile(absolute, `${lines.join("\n")}\n`, "utf8");
      }
    }
    const buildOptions = { cache: "disk", cacheDir, threads: 1 } as const;
    const cold = await buildProjectIndex(root, buildOptions);
    const warm = await buildProjectIndexIncremental(root, buildOptions);
    for (const index of [cold, warm]) {
      const main = index.byFile.get(fileIdentityKey(path.join(root, "pylater/main.py")));
      const star = main?.imports.find((binding) => binding.kind === "star" && binding.from === "decoy");
      expect(star?.kind).toBe("star");
      if (star?.kind !== "star") throw new Error("Expected the Python star import");
      const graph = await buildSymbolGraphDetailed(index);
      const aliasFile = normalizeFile(path.join(root, KOTLIN_QUOTED_SCOPE_FILES.aliases));
      const aliasUses = graph.edges.flatMap((edge) => {
        if (edge.label !== "uses") return [];
        const caller = graph.nodes.get(edge.from);
        if (caller?.file !== aliasFile) return [];
        const target = graph.nodes.get(edge.to);
        return target ? [`${caller.name}->${relativeFile(root, target.file)}::${target.name}`] : [];
      });
      expect(aliasUses.sort()).toEqual([
        `imported->${KOTLIN_QUOTED_SCOPE_FILES.api}::go`,
        `localType->${KOTLIN_QUOTED_SCOPE_FILES.api}::Widget`,
        `parameterType->${KOTLIN_QUOTED_SCOPE_FILES.api}::Widget`,
      ]);
    }

    const columnAt = (lines: readonly string[], line: number, token: string): number => {
      const text = lines[line - 1] ?? "";
      const at = text.indexOf(token);
      if (at < 0) throw new Error(`token ${token} not found on line ${line}: ${text}`);
      return at + 1;
    };
    const callTargetsOf = async (
      index: ProjectIndex,
      caller: string,
      callerFile: string,
      label = "calls",
    ): Promise<string[]> => {
      const graph = await buildSymbolGraphDetailed(index);
      const callerPath = normalizeFile(path.join(root, callerFile));
      const callerNode = [...graph.nodes.values()].find(
        (node) => node.name === caller && normalizeFile(node.file) === callerPath,
      );
      expect(callerNode, `${caller} must be indexed`).toBeDefined();
      const targets: string[] = [];
      for (const edge of graph.edges) {
        if (edge.label !== label || edge.from !== callerNode!.id) continue;
        const node = graph.nodes.get(edge.to);
        if (node) {
          targets.push(`${relativeFile(root, node.file)}::${node.name}`);
        }
      }
      return targets.sort();
    };

    for (const peerCase of peerCases) {
      const gotoLines = peerCase.files[peerCase.goto.file]!;
      const gotoRequest = {
        file: normalizeFile(path.join(root, peerCase.goto.file)),
        line: peerCase.goto.line,
        column: columnAt(gotoLines, peerCase.goto.line, peerCase.goto.token),
      };
      for (const [phase, index] of [
        ["cold", cold],
        ["warm", warm],
      ] as const) {
        const goto = await goToDefinition(index, gotoRequest);
        expect(goto.status, `${peerCase.name}: ${phase} navigation`).toBe("ok");
        if (goto.status !== "ok") throw new Error(`${peerCase.name}: ${phase} navigation did not resolve`);
        expect(relativeFile(root, goto.definition.file), `${peerCase.name}: ${phase} navigation target file`).toBe(
          peerCase.goto.expectedFile,
        );
        expect(goto.definition.range.start.line, `${peerCase.name}: ${phase} navigation target line`).toBe(
          peerCase.goto.expectedLine,
        );
      }

      const referenceLines = peerCase.files[peerCase.references.file]!;
      const referenceRequest = {
        file: normalizeFile(path.join(root, peerCase.references.file)),
        line: peerCase.references.line,
        column: columnAt(referenceLines, peerCase.references.line, peerCase.references.token),
        expectedStatus: "ok" as const,
      };
      const coldReferences = stableReferencesSnapshot(root, await normalizeReferences(cold, referenceRequest));
      expect(coldReferences.status, `${peerCase.name}: references`).toBe("ok");
      if (coldReferences.status !== "ok") throw new Error(`${peerCase.name}: references did not resolve`);
      for (const site of peerCase.references.expectedSites) {
        expect(coldReferences.refs, `${peerCase.name}: missing reference ${site}`).toContain(site);
      }
      if (peerCase.references.decoyFile) {
        expect(
          coldReferences.refs.some((site) => site.startsWith(`${peerCase.references.decoyFile}:`)),
          `${peerCase.name}: decoy must stay out of the reference set`,
        ).toBe(false);
      }
      if (peerCase.references.decoyDeclaration) {
        const decoyDecl = peerCase.references.decoyDeclaration;
        const decoyLines = peerCase.files[decoyDecl.file]!;
        const decoyRequest = {
          file: normalizeFile(path.join(root, decoyDecl.file)),
          line: decoyDecl.line,
          column: columnAt(decoyLines, decoyDecl.line, decoyDecl.token),
          expectedStatus: "ok" as const,
        };
        const coldDecoyReferences = stableReferencesSnapshot(root, await normalizeReferences(cold, decoyRequest));
        expect(coldDecoyReferences.status, `${peerCase.name}: decoy references`).toBe("ok");
        if (coldDecoyReferences.status !== "ok") throw new Error(`${peerCase.name}: decoy references did not resolve`);
        for (const site of decoyDecl.absentSites) {
          expect(coldDecoyReferences.refs, `${peerCase.name}: decoy must omit ${site}`).not.toContain(site);
        }
        const warmDecoyReferences = stableReferencesSnapshot(root, await normalizeReferences(warm, decoyRequest));
        expect(warmDecoyReferences, `${peerCase.name}: warm reload decoy references`).toEqual(coldDecoyReferences);
      }

      const warmReferences = stableReferencesSnapshot(root, await normalizeReferences(warm, referenceRequest));
      expect(warmReferences, `${peerCase.name}: warm reload references`).toEqual(coldReferences);

      const coldTargets = await callTargetsOf(
        cold,
        peerCase.edge.caller,
        peerCase.edge.callerFile,
        peerCase.edge.label,
      );
      expect(coldTargets, `${peerCase.name}: cold call edge`).toContain(peerCase.edge.expectedTarget);
      for (const absent of peerCase.edge.absentTargets ?? []) {
        expect(coldTargets, `${peerCase.name}: cold call edge to ${absent}`).not.toContain(absent);
      }
      const warmTargets = await callTargetsOf(
        warm,
        peerCase.edge.caller,
        peerCase.edge.callerFile,
        peerCase.edge.label,
      );
      expect(warmTargets, `${peerCase.name}: warm call edge`).toEqual(coldTargets);
    }
  });
  it("reopens Swift extension type uses from disk without reviving extension exports", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-swift-extension-header-"));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-swift-extension-header-cache-"));
    tempDirs.push(root, cacheDir);
    const models = ["protocol Proto {}", "struct Widget {}", "extension Widget { func own() {} }"];
    const extensions = [
      "import Models",
      "extension Widget: Proto { func added() {} }",
      "extension String { func builtIn() {} }",
    ];
    const paths = await writeFixtureFiles(root, {
      "Models.swift": `${models.join("\n")}\n`,
      "Extensions.swift": `${extensions.join("\n")}\n`,
      "Decoy.swift": "private struct Widget {}\n",
    });
    const options = { cache: "disk", cacheDir, threads: 1 } as const;
    const cold = await buildProjectIndex(root, options);
    clearMemoryCache();
    const warm = await buildProjectIndex(root, options);
    const header = { file: paths["Extensions.swift"]!, line: 2, column: columnOf(extensions, 2, "Widget") };
    const declaration = { file: paths["Models.swift"]!, line: 2, column: columnOf(models, 2, "Widget") };
    const expectedReferences = [
      `${paths["Models.swift"]}:2`,
      `${paths["Models.swift"]}:3`,
      `${paths["Extensions.swift"]}:2`,
    ].sort();
    for (const [phase, index] of [
      ["cold", cold],
      ["warm", warm],
    ] as const) {
      for (const module of index.byFile.values()) expect(module.nativeOutcome, phase).toBe("used");
      const extensionModule = index.byFile.get(fileIdentityKey(header.file));
      expect(
        extensionModule?.locals.map((local) => local.localName),
        phase,
      ).toContain("Widget");
      expect(extensionModule?.locals.find((local) => local.localName === "Widget")?.swiftExtensionOwner, phase).toBe(
        true,
      );
      expect(
        index.byFile
          .get(fileIdentityKey(declaration.file))
          ?.locals.filter((local) => local.localName === "Widget")
          .map((local) => local.swiftExtensionOwner ?? false)
          .sort(),
        phase,
      ).toEqual([false, true]);
      expect(
        extensionModule?.exports.some((entry) => entry.type === "local" && entry.exportedAs === "Widget"),
        phase,
      ).toBe(false);
      const target = await goToDefinition(index, header);
      expect(target.status, phase).toBe("ok");
      if (target.status !== "ok") throw new Error("Expected indexed Swift type on an extension header");
      expect(target.definition.file, phase).toBe(declaration.file);
      expect(target.definition.range.start.line, phase).toBe(declaration.line);
      const missing = await goToDefinition(index, {
        file: header.file,
        line: 3,
        column: columnOf(extensions, 3, "String"),
      });
      expect(missing.status, phase).toBe("not_found");
      const refs = await findReferences(index, declaration);
      expect(refs.status, phase).toBe("ok");
      if (refs.status !== "ok") throw new Error("Expected complete Swift extension type references");
      expect(refs.referenceCoverage, phase).toEqual({ scope: "indexed_candidates", state: "complete" });
      expect(
        refs.references.map((reference) => `${reference.file}:${reference.range.start.line}`).sort(),
        phase,
      ).toEqual(expectedReferences);
      expect(
        refs.references.some((reference) => reference.file === paths["Decoy.swift"]),
        phase,
      ).toBe(false);
      const graph = await buildSymbolGraphDetailed(index);
      const owner = [...graph.nodes.values()].find((node) => node.file === header.file && node.name === "Widget");
      expect(owner, phase).toBeDefined();
      const targetEdges = graph.edges
        .filter((edge) => edge.from === owner?.id && edge.label === "uses")
        .map((edge) => graph.nodes.get(edge.to)?.file);
      expect(targetEdges, phase).toEqual([declaration.file]);
      const nominal = [...graph.nodes.values()].find(
        (node) => node.file === declaration.file && node.name === "Widget",
      );
      expect(nominal, phase).toBeDefined();
      const protocolEdges = graph.edges
        .filter((edge) => edge.from === nominal?.id && edge.label === "implements")
        .map((edge) => `${graph.nodes.get(edge.to)?.file}:${graph.nodes.get(edge.to)?.name}`);
      expect(protocolEdges, phase).toEqual([`${declaration.file}:Proto`]);
      expect(
        graph.edges.some((edge) => edge.from === owner?.id && edge.label === "implements"),
        phase,
      ).toBe(false);
    }
  });

  it("keeps Swift protocol refinement and typealias bases identical across a native disk-cache reload", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-swift-bases-"));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-swift-bases-cache-"));
    tempDirs.push(root, cacheDir);
    const models = [
      "struct Widget: Child {}",
      "struct Other {}",
      "class Base { func helper() {} }",
      "class Decoy { func helper() {} }",
      "typealias Alias = Base",
      "typealias ParentAlias = Parent",
      "extension Other: ParentAlias {}",
    ];
    const derived = ["class Derived: Alias {", "  func run() { super.helper() }", "}"];
    const paths = await writeFixtureFiles(root, {
      "Parent.swift": "protocol Parent {}\n",
      "Child.swift": "protocol Child: Parent {}\n",
      "Models.swift": `${models.join("\n")}\n`,
      "Derived.swift": `${derived.join("\n")}\n`,
    });
    const options = { cache: "disk", cacheDir, threads: 1 } as const;
    const cold = await buildProjectIndex(root, options);
    clearMemoryCache();
    const warm = await buildProjectIndex(root, options);
    for (const [phase, index] of [
      ["cold", cold],
      ["warm", warm],
    ] as const) {
      for (const module of index.byFile.values()) expect(module.nativeOutcome, phase).toBe("used");
      const graph = await buildSymbolGraphDetailed(index);
      const hierarchy = graph.edges
        .filter((edge) => edge.label === "extends" || edge.label === "implements")
        .map((edge) => `${graph.nodes.get(edge.from)?.name}-${edge.label}->${graph.nodes.get(edge.to)?.name}`)
        .sort();
      expect(hierarchy, phase).toEqual([
        "Child-extends->Parent",
        "Derived-extends->Base",
        "Other-implements->Parent",
        "Widget-implements->Child",
      ]);
      const parent = [...graph.nodes.values()].find((node) => node.name === "Parent");
      expect(parent, phase).toBeDefined();
      const implementations = findImplementations(index, graph, parent!.id);
      if (implementations.status !== "ok") throw new Error(`Expected Swift implementations in the ${phase} index`);
      expect(
        implementations.implementations.map((match) => graph.nodes.get(match.symbolId)?.name).sort(),
        phase,
      ).toEqual(["Other", "Widget"]);
      const call = await goToDefinition(index, {
        file: paths["Derived.swift"]!,
        line: 2,
        column: columnOf(derived, 2, "helper"),
      });
      if (call.status !== "ok") throw new Error(`Expected super.helper() to resolve in the ${phase} index`);
      expect(call.definition.file, phase).toBe(paths["Models.swift"]);
      expect(call.definition.range.start.line, phase).toBe(3);
    }
  });

  it.each(INHERITED_METHOD_LANGUAGES)(
    "keeps %s inherited method rename safety in cold, warm memory, and reopened disk builds",
    async (language) => {
      useTypeScriptEngine("an override in Java or Kotlin", /java|kt/);
      await withBatch3Fixture("cg-inherited-method-rename-", INHERITED_METHOD_SOURCES[language], async (fixture) => {
        const { root } = fixture;
        const options = { threads: 1, cacheDir: path.join(root, ".codegraph") };
        try {
          for (const cache of ["off", "memory", "memory", "disk", "disk"] as const) {
            if (cache === "disk") {
              clearMemoryCache();
              closeDiskCacheDatabase(root, options);
            }
            const session = createAgentSession({
              root,
              freshness: { policy: "manual" },
              buildOptions: { ...options, cache },
            });
            try {
              const snapshot = await session.loadProject();
              await expectInheritedMethodSafety(fixture, snapshot.index, language, snapshot);
            } finally {
              session.invalidate();
            }
          }
        } finally {
          closeDiskCacheDatabase(root, options);
        }
      });
    },
  );

  it("drops and restores an inherited method link across source edits and reopened caches", async () => {
    const sources = INHERITED_METHOD_SOURCES.ts;
    await withBatch3Fixture("cg-inherited-method-cache-edits-", sources, async ({ root, files }) => {
      const cacheOptions = { cacheDir: path.join(root, ".codegraph"), threads: 1 };
      const file = files["Child.ts"]!;
      const moved = path.join(root, "Moved.ts");
      const base = files["Base.ts"]!;
      const target = placeOf(sources, { file: "Base.ts", token: "inherited" });
      const check = async (linked: boolean) => {
        for (const cache of ["off", "memory", "disk", "disk"] as const) {
          if (cache === "disk") closeDiskCacheDatabase(root, cacheOptions);
          const index = await buildProjectIndex(root, { ...cacheOptions, cache });
          const refs = await findReferences(index, { file: base, ...target });
          expect(refs.status).toBe("ok");
          if (refs.status !== "ok") continue;
          expect(refs.referenceCoverage.state).toBe("complete");
          // A rename edits both ends of the link.
          const edited = new Set<string>([base]);
          const includeCounterpart = (definition: SymbolDef) => void edited.add(definition.file);
          await findRenameReferences(index, refs.definition, { newName: "renamed", includeCounterpart });
          expect([...edited].map((each) => path.basename(each)).sort()).toEqual(
            linked ? ["Base.ts", "Contract.ts"] : ["Base.ts"],
          );
        }
      };
      try {
        await check(true);
        await fsp.writeFile(file, sources["Child.ts"].replace(" implements Inherited", ""));
        await check(false);
        await fsp.writeFile(file, sources["Child.ts"]);
        await check(true);
        await fsp.rename(file, moved);
        await check(true);
        await fsp.rm(moved);
        await check(false);
        await fsp.writeFile(file, sources["Child.ts"]);
        await check(true);
      } finally {
        closeDiskCacheDatabase(root, cacheOptions);
      }
    });
  });

  it("updates a direct default interface link when its export changes", async () => {
    const sources = {
      "Api.ts": "export default interface Service { run(): void }\n",
      "Child.ts": 'import type Api from "./Api";\nexport class Child implements Api { run() {} }\n',
    };
    await withBatch3Fixture("cg-default-interface-cache-", sources, async ({ root, files }) => {
      const options = { cacheDir: path.join(root, ".codegraph"), threads: 1 };
      const apiFile = files["Api.ts"]!;
      const childFile = files["Child.ts"]!;
      const child = placeOf(sources, { file: "Child.ts", token: "run" });
      const withoutDefault = sources["Api.ts"].replace("default ", "");
      try {
        for (const [source, linked] of [
          [sources["Api.ts"], true],
          [withoutDefault, false],
          [sources["Api.ts"], true],
        ] as const) {
          await fsp.writeFile(apiFile, source);
          const api = placeOf({ ...sources, "Api.ts": source }, { file: "Api.ts", token: "run" });
          for (const cache of ["off", "memory", "memory", "disk", "disk"] as const) {
            if (cache === "disk") closeDiskCacheDatabase(root, options);
            const session = createAgentSession({
              root,
              freshness: { policy: "manual" },
              buildOptions: { ...options, cache },
            });
            try {
              const snapshot = await session.loadProject();
              for (const [position, partial] of [
                [{ file: apiFile, ...api }, linked],
                [{ file: childFile, ...child }, true],
              ] as const) {
                const refs = await findReferences(snapshot.index, position);
                expect(refs.status).toBe("ok");
                if (refs.status !== "ok") continue;
                const isTied = true;
                expect(refs.referenceCoverage.state).toBe(partial && !isTied ? "partial" : "complete");
                const rename = await previewRenameInSnapshot(snapshot, {
                  root,
                  handle: defNodeId(refs.definition),
                  newName: "renamedRun",
                });
                // A tie that is known takes both along. An import that leads nowhere can hide one.
                expect(rename.safe).toBe(isTied ? linked : !partial);
                if (isTied && linked) expect(rename.edits.map((edit) => edit.file)).toEqual(["Api.ts", "Child.ts"]);
              }
            } finally {
              session.invalidate();
            }
          }
        }
      } finally {
        closeDiskCacheDatabase(root, options);
      }
    });
  });

  it("updates Java method safety after a cross-file base edit and override or anonymous implementer edits", async () => {
    useTypeScriptEngine("an override in Java or Kotlin");
    const sources = {
      "a/Base.java": "package a;\npublic class Base { public void work() {} }\n",
      "b/Base.java": "package b;\npublic class Base { public void work() {} }\n",
      "app/Child.java": [
        "package app;",
        "import a.Base;",
        "class Child extends Base { @Override public void work() {} }",
      ].join("\n"),
      "app/Api.java": "package app;\ninterface Api { void run(); }\n",
    };
    await withBatch3Fixture("cg-java-inherited-method-edits-", sources, async ({ root, files }) => {
      const options = { cacheDir: path.join(root, ".codegraph"), threads: 1 };
      const baseFile = files["a/Base.java"]!;
      const childFile = files["app/Child.java"]!;
      const anonymous = path.join(root, "app", "Use.java");
      const decoy = placeOf(sources, { file: "b/Base.java", token: "work" });
      const contract = placeOf(sources, { file: "app/Api.java", token: "run" });
      let baseSource = sources["a/Base.java"];
      const check = async (real: boolean, fallback: boolean, hasAnonymous: boolean) => {
        const base = placeOf({ ...sources, "a/Base.java": baseSource }, { file: "a/Base.java", token: "work" });
        for (const [phase, cache] of [
          ["cold", "off"],
          ["memory", "memory"],
          ["warm memory", "memory"],
          ["disk", "disk"],
          ["reopened disk", "disk"],
        ] as const) {
          if (phase === "reopened disk") closeDiskCacheDatabase(root, options);
          const index = await buildProjectIndex(root, { ...options, cache });
          for (const [position, affected] of [
            [{ file: baseFile, ...base }, real ? childFile : undefined],
            [{ file: files["b/Base.java"]!, ...decoy }, fallback ? childFile : undefined],
            [{ file: files["app/Api.java"]!, ...contract }, hasAnonymous ? anonymous : undefined],
          ] as const) {
            const refs = await findReferences(index, position);
            const label = `${position.file} in ${phase}`;
            expect(refs.status, label).toBe("ok");
            if (refs.status !== "ok") continue;
            const expected = affected
              ? { state: "partial", reasons: ["strategy_unavailable"], affectedFiles: [normalizePath(affected)] }
              : { state: "complete" };
            expect(refs.referenceCoverage, label).toEqual({ scope: "indexed_candidates", ...expected });
          }
        }
      };
      try {
        await check(true, false, false);
        await fsp.writeFile(childFile, sources["app/Child.java"].replace(" @Override public void work() {} ", ""));
        await check(false, false, false);
        await fsp.writeFile(childFile, sources["app/Child.java"]);
        await check(true, false, false);
        baseSource = sources["a/Base.java"].replace("public class Base", "class Root");
        await fsp.writeFile(baseFile, baseSource);
        await check(false, true, false);
        baseSource = sources["a/Base.java"];
        await fsp.writeFile(baseFile, baseSource);
        await check(true, false, false);
        await fsp.writeFile(
          anonymous,
          "package app;\nclass Use { Api value = new Api() { @Override public void run() {} }; }\n",
        );
        await check(true, false, true);
        await fsp.rm(anonymous);
        await check(true, false, false);
      } finally {
        closeDiskCacheDatabase(root, options);
      }
    });
  });

  it.each(INTERFACE_INHERITANCE_FIXTURES)(
    "keeps $language interface inheritance identical across a native disk-cache reload",
    async (fixture) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-interface-inheritance-"));
      const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-interface-inheritance-cache-"));
      tempDirs.push(root, cacheDir);
      await writeFixtureFiles(root, fixture.files);
      const options = { cache: "disk", cacheDir, threads: 1 } as const;
      const cold = await buildProjectIndex(root, options);
      clearMemoryCache();
      const warm = await buildProjectIndex(root, options);
      for (const [phase, index] of [
        ["cold", cold],
        ["warm", warm],
      ] as const) {
        for (const module of index.byFile.values()) expect(module.nativeOutcome, phase).toBe("used");
        const graph = await buildSymbolGraphDetailed(index);
        expectInterfaceInheritance(root, index, graph, fixture, phase);
      }
    },
  );

  it("keeps Kotlin secondary-constructor base classes identical across a native disk-cache reload", async () => {
    useTypeScriptEngine("an override in Java or Kotlin");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-kotlin-secondary-constructor-"));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-kotlin-secondary-constructor-cache-"));
    tempDirs.push(root, cacheDir);
    await writeFixtureFiles(root, KOTLIN_SECONDARY_CONSTRUCTOR_FILES);
    const options = { cache: "disk", cacheDir, threads: 1 } as const;
    const cold = await buildProjectIndex(root, options);
    clearMemoryCache();
    const warm = await buildProjectIndex(root, options);
    for (const [phase, index] of [
      ["cold", cold],
      ["warm", warm],
    ] as const) {
      for (const module of index.byFile.values()) expect(module.nativeOutcome, phase).toBe("used");
      expectKotlinSecondaryConstructorHierarchy(root, index, await buildSymbolGraphDetailed(index), phase);
    }
  });

  it.each(QUALIFIED_BASE_FIXTURES)(
    "keeps $language qualified bases identical across a native disk-cache reload",
    async (fixture) => {
      useTypeScriptEngine("a Ruby class that several files open", /Ruby/);
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-qualified-base-"));
      const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-qualified-base-cache-"));
      tempDirs.push(root, cacheDir);
      await writeFixtureFiles(root, fixture.files);
      const options = { cache: "disk", cacheDir, threads: 1 } as const;
      const cold = await buildProjectIndex(root, options);
      clearMemoryCache();
      const warm = await buildProjectIndex(root, options);
      for (const [phase, index] of [
        ["cold", cold],
        ["warm", warm],
      ] as const) {
        // `go.mod` is a manifest, not a parsed source file, so it carries no native outcome.
        for (const module of index.byFile.values()) {
          if (!module.file.endsWith("go.mod")) expect(module.nativeOutcome, phase).toBe("used");
        }
        const graph = await buildSymbolGraphDetailed(index);
        await expectQualifiedBases(root, index, graph, fixture, phase);
      }
    },
  );

  it("keeps decorated Python declaration targets, references, rename edits, and calls after cache reloads", async () => {
    await withBatch3Fixture("cg-native-python-decorated-", PYTHON_DECORATED_SOURCES, async ({ root, sources }) => {
      const options = { cacheDir: path.join(root, ".codegraph"), threads: 1 };
      const toSite = ({ file, line, token, nth }: Place) => ({
        file,
        line: line!,
        token,
        ...(nth ? { occurrence: nth } : {}),
      });
      const toLocation = (site: Place): string => {
        const { line, column } = placeOf(sources, site);
        return `${site.file}:${line}:${column}`;
      };
      const declarations = PYTHON_DECORATED_CASES.map(({ declaration }) => toSite(declaration));
      const locations = PYTHON_DECORATED_CASES.map(({ declaration, uses }) =>
        [declaration, ...uses].map(toLocation).sort(),
      );
      const probe: ProbeSites = {
        declarations,
        uses: [
          ...PYTHON_DECORATED_CASES.flatMap(({ declaration, uses }) => [declaration, ...uses].map(toSite)),
          ...PYTHON_DECORATED_LOCAL_READS.map(({ use }) => toSite(use)),
        ],
        rename: true,
      };
      const expectedGotos = [
        ...PYTHON_DECORATED_CASES.flatMap(({ declaration, uses }) =>
          [declaration, ...uses].map(() => toLocation(declaration)),
        ),
        ...PYTHON_DECORATED_LOCAL_READS.map(({ target }) => toLocation(target)),
      ];
      try {
        const cold = await buildProjectIndex(root, { ...options, cache: "off" });
        const expected = await probeAnswers(root, await snapshotOf(root, cold), probe);
        expect(expected.gotos).toEqual(expectedGotos);
        expect(expected.renames.map((rename) => (typeof rename === "string" ? rename : rename.sites))).toEqual(
          locations,
        );
        await buildProjectIndex(root, { ...options, cache: "memory" });
        await buildProjectIndex(root, { ...options, cache: "disk" });
        for (const [phase, cache] of [
          ["warm memory", "memory"],
          ["warm disk", "disk"],
          ["reopened disk", "disk"],
        ] as const) {
          if (phase === "reopened disk") closeDiskCacheDatabase(root, options);
          const index = await buildProjectIndex(root, { ...options, cache });
          expect(await probeAnswers(root, await snapshotOf(root, index), probe), phase).toEqual(expected);
        }
      } finally {
        closeDiskCacheDatabase(root, options);
      }
    });
  });

  it("keeps Python written attribute answers after reopening the native disk index", async () => {
    await withBatch3Fixture("cg-native-python-attribute-", PYTHON_ATTRIBUTE_SOURCES, async ({ root }) => {
      const options = { cache: "disk", threads: 1, logLevel: "silent" } as const;
      try {
        const cold = await pythonAttributeAnswers(root, await buildProjectIndex(root, { ...options, cache: "off" }));
        expect(cold.gotos).toEqual(["repo.py:3:9", "decoy.py:3:9", "repo.py:3:9", "repo.py:2:5"]);
        await buildProjectIndex(root, options);
        closeDiskCacheDatabase(root, options);
        clearMemoryCache();
        expect(await pythonAttributeAnswers(root, await buildProjectIndexIncremental(root, options))).toEqual(cold);
      } finally {
        closeDiskCacheDatabase(root, options);
      }
    });
  });

  it.each(["memory", "disk"] as const)("keeps Python signature answers correct through %s edits", async (cache) => {
    await withBatch3Fixture(
      "cg-native-python-signature-",
      PYTHON_SIGNATURE_SOURCES,
      async ({ root, files, sources }) => {
        const options = { cache, cacheDir: path.join(root, ".codegraph"), threads: 1, logLevel: "silent" } as const;
        const api = files["repo.py"]!;
        const moved = path.join(root, "moved.py");
        const compare = async (repoLine: number | null) => {
          const coldIndex = await buildProjectIndex(root, { ...options, cache: "off" });
          const cold = await pythonSignatureAnswers(root, coldIndex, repoLine);
          expect(cold.gotos[0]).toBe(repoLine === null ? "not_found" : `repo.py:${repoLine}:7`);
          const warm = await buildProjectIndexIncremental(root, options);
          expect(await pythonSignatureAnswers(root, warm, repoLine)).toEqual(cold);
          if (cache === "disk") {
            closeDiskCacheDatabase(root, options);
            clearMemoryCache();
            const reopened = await buildProjectIndexIncremental(root, options);
            expect(await pythonSignatureAnswers(root, reopened, repoLine)).toEqual(cold);
          }
        };
        try {
          await compare(1);
          await fsp.writeFile(api, "\n" + sources["repo.py"]!);
          await compare(2);
          await fsp.rename(api, moved);
          await compare(null);
          await fsp.rename(moved, api);
          await compare(2);
          await fsp.rm(api);
          await compare(null);
          await fsp.writeFile(api, sources["repo.py"]!);
          await compare(1);
        } finally {
          closeDiskCacheDatabase(root, options);
        }
      },
    );
  });

  it("keeps undecorated Python declarations and body bindings distinct after cache reloads", async () => {
    await withBatch3Fixture("cg-native-python-plain-", PYTHON_PLAIN_DECLARATION_SOURCES, async (fixture) => {
      const { root } = fixture;
      const options = { cacheDir: path.join(root, ".codegraph"), threads: 1 };
      try {
        for (const [phase, cache] of [
          ["cold", "off"],
          ["initial memory", "memory"],
          ["warm memory", "memory"],
          ["initial disk", "disk"],
          ["warm disk", "disk"],
          ["reopened disk", "disk"],
        ] as const) {
          if (phase === "reopened disk") closeDiskCacheDatabase(root, options);
          const index = await buildProjectIndex(root, { ...options, cache });
          for (const scenario of PYTHON_PLAIN_DECLARATION_CASES) {
            await expectPythonPlainDeclaration(fixture, index, scenario);
          }
          await expectPythonPlainConsumers(fixture, index);
        }
      } finally {
        closeDiskCacheDatabase(root, options);
      }
    });
  });

  it.each(["memory", "disk"] as const)("rebuilds decorated Python module exports through %s updates", async (cache) => {
    await withBatch3Fixture("cg-native-python-decorated-exports-", PYTHON_DECORATED_EXPORT_SOURCES, async (fixture) => {
      const { root, files, sources } = fixture;
      const api = files["api.py"]!;
      const moved = path.join(root, "moved.py");
      const options = { cacheDir: path.join(root, ".codegraph"), threads: 1 };
      const original = sources["api.py"]!;
      const edited = original.replace("render = 'local'", "render = 'another local value'");
      const check = async (phase: string, present: boolean, reopen = false) => {
        const probe: ProbeSites = {
          uses: [
            { file: "use.py", line: 5, token: "Card" },
            { file: "use.py", line: 6, token: "render" },
            { file: "use.py", line: 6, token: "endpoint" },
          ],
          declarations: present
            ? PYTHON_DECORATED_CASES.map(({ declaration }) => ({
                file: declaration.file,
                line: declaration.line!,
                token: declaration.token,
              }))
            : [],
          rename: present,
        };
        const cold = await probeAnswers(root, await coldSnapshot(root, options), probe);
        expect(cold.gotos, phase).toEqual(
          present ? ["api.py:26:7", "api.py:21:5", "api.py:30:9"] : ["not_found", "not_found", "not_found"],
        );
        const updated = reopen
          ? await buildProjectIndex(root, { ...options, cache })
          : await buildProjectIndexIncremental(root, { ...options, cache });
        expect(await probeAnswers(root, await snapshotOf(root, updated), probe), phase).toEqual(cold);
      };
      try {
        await check("initial", true);
        await fsp.writeFile(api, edited);
        await check("edited", true);
        await fsp.rename(api, moved);
        await check("moved away", false);
        await fsp.rename(moved, api);
        await check("renamed back", true);
        await fsp.rm(api);
        await check("deleted", false);
        await fsp.writeFile(api, original);
        await check("restored", true);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, options);
          await check("reopened disk", true, true);
        }
      } finally {
        closeDiskCacheDatabase(root, options);
      }
    });
  });

  it.each(["memory", "disk"] as const)("keeps Python module export collisions correct with %s cache", async (cache) => {
    await withBatch3Fixture("cg-native-python-module-exports-", PYTHON_MODULE_EXPORT_SOURCES, async (fixture) => {
      const { root, files, sources } = fixture;
      const options = { cacheDir: path.join(root, ".codegraph"), threads: 1 };
      const api = files["api.py"]!;
      const moved = path.join(root, "moved.py");
      const original = sources["api.py"]!;
      const check = async () => {
        await expectPythonModuleExports(fixture, await buildProjectIndex(root, { ...options, cache: "off" }));
        await expectPythonModuleExports(fixture, await buildProjectIndexIncremental(root, { ...options, cache }));
      };
      const expectMissing = async () => {
        const probe: ProbeSites = {
          uses: PYTHON_MODULE_EXPORT_CASES.map(({ call }) => call),
          declarations: [],
          rename: false,
        };
        const cold = await probeAnswers(root, await coldSnapshot(root, options), probe);
        expect(cold.gotos).toEqual(probe.uses.map(() => "not_found"));
        const updated = await buildProjectIndexIncremental(root, { ...options, cache });
        expect(await probeAnswers(root, await snapshotOf(root, updated), probe)).toEqual(cold);
      };
      try {
        await check();
        await fsp.writeFile(api, original.replace("over = 'local'", "over = 'still local'"));
        await check();
        await fsp.rename(api, moved);
        await expectMissing();
        await fsp.rename(moved, api);
        await check();
        await fsp.rm(api);
        await expectMissing();
        await fsp.writeFile(api, original);
        await check();
        if (cache === "disk") {
          closeDiskCacheDatabase(root, options);
          await expectPythonModuleExports(fixture, await buildProjectIndex(root, { ...options, cache }));
        }
      } finally {
        closeDiskCacheDatabase(root, options);
      }
    });
  });

  it.each(["memory", "disk"] as const)("keeps Python forward closure bindings correct with %s cache", async (cache) => {
    await withBatch3Fixture("cg-native-python-forward-", PYTHON_FORWARD_SOURCES, async ({ root, files }) => {
      const options = { cache, cacheDir: path.join(root, ".codegraph"), threads: 1, logLevel: "silent" } as const;
      const source = files[EARLY_CALLS.name]!;
      const moved = path.join(root, "moved.py");
      const check = async (probe: ProbeSites) => {
        const coldBuild = await coldSnapshot(root, options);
        const cold = await probeAnswers(root, coldBuild, probe);
        const coldEdges = coldBuild.symbolGraph.edges.map((edge) => JSON.stringify(edge)).sort();
        const compare = async (snapshot: AgentProjectSnapshot) => {
          expect(await probeAnswers(root, snapshot, probe)).toEqual(cold);
          expect(snapshot.symbolGraph.edges.map((edge) => JSON.stringify(edge)).sort()).toEqual(coldEdges);
        };
        const warm = await snapshotOf(root, await buildProjectIndexIncremental(root, options));
        await compare(warm);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, options);
          clearMemoryCache();
          await compare(await snapshotOf(root, await buildProjectIndexIncremental(root, options)));
        }
        return { cold, warm };
      };
      try {
        await expectPythonForwardClosure(root, (await check(PYTHON_FORWARD_PROBE)).warm);

        const fallback = PYTHON_FORWARD_PROBE.declarations[1]!;
        const forwardOnly = { ...PYTHON_FORWARD_PROBE, uses: PYTHON_FORWARD_PROBE.uses.slice(0, 3) };
        const later = forwardOnly.declarations[0]!;
        // Add a competing binding without changing the forward call or declaration positions.
        await fsp.writeFile(source, EARLY_CALLS.text.replace("    return later  # factory result", "    later = int"));
        const competingLine = EARLY_CALLS.at("later", "# factory result").line!;
        const competing = await check({ ...forwardOnly, declarations: [later, { ...later, line: competingLine }] });
        expect(competing.cold.references).toMatchObject([{ coverage: "partial" }, { coverage: "complete" }]);
        expect(competing.cold.renames).toMatchObject([{ safe: false }, { safe: false }]);
        expect(competing.cold.gotos).toEqual(["factory.py:35:5", "factory.py:35:5", "factory.py:35:5"]);
        expect(competing.cold.calls.filter((edge) => edge.endsWith("@factory.py:7:16"))).toEqual([
          "factory.py:first -> factory.py:later @factory.py:7:16",
        ]);

        // Remove the later def's binding without removing its callers; the imported binding takes over.
        await fsp.writeFile(
          source,
          EARLY_CALLS.text
            .replace("def later():", "def other():")
            .replace("        nonlocal later", "        global later"),
        );
        const withoutDef = await check({ ...forwardOnly, declarations: [fallback] });
        expect(withoutDef.cold.gotos).toEqual(Array(3).fill("fallback.py:1:5"));
        expect(withoutDef.cold.references).toMatchObject([{ coverage: "complete" }]);
        expect(withoutDef.cold.calls).toContain("factory.py:first -> fallback.py:later @factory.py:7:16");

        // Reintroduce the binding on a new line, so an old range cannot masquerade as the restored declaration.
        const retargeted = EARLY_CALLS.text.replace("    def later():", "\n    def later():");
        await fsp.writeFile(source, retargeted);
        const retargetedProbe = { ...forwardOnly, declarations: [{ ...later, line: later.line + 1 }] };
        const retarget = await check(retargetedProbe);
        expect(retarget.cold.gotos).toEqual(Array(3).fill(`factory.py:${later.line + 1}:9`));
        expect(retarget.cold.calls).toContain("factory.py:first -> factory.py:later @factory.py:7:16");

        await fsp.rename(source, moved);
        const inMovedFile = (site: typeof later) => ({ ...site, file: "moved.py" });
        const movedProbe = {
          ...retargetedProbe,
          uses: retargetedProbe.uses.map(inMovedFile),
          declarations: retargetedProbe.declarations.map(inMovedFile),
        };
        expect((await check(movedProbe)).cold.gotos).toEqual(Array(3).fill(`moved.py:${later.line + 1}:9`));

        await fsp.rename(moved, source);
        await check(retargetedProbe);
        await fsp.rm(source);
        const deleted = await check({ ...forwardOnly, uses: [], declarations: [fallback] });
        expect(deleted.cold.references).toEqual([{ coverage: "complete", sites: ["fallback.py:1:5"] }]);
        expect(deleted.cold.calls).toEqual([]);
        await fsp.writeFile(source, EARLY_CALLS.text);
        await expectPythonForwardClosure(root, (await check(PYTHON_FORWARD_PROBE)).warm);
      } finally {
        closeDiskCacheDatabase(root, options);
      }
    });
  });

  describe.each(["memory", "disk"] as const)("Python conditional closure %s cache", (cache) => {
    it.each(PYTHON_CONDITIONAL_CLOSURES)("agrees after changing the $shape binding", async (example) => {
      const absent = pythonConditionalClosure(example, "absent");
      await withBatch3Fixture("cg-native-python-conditional-", absent.sources, async ({ root }) => {
        const options = { cache, cacheDir: path.join(root, ".codegraph"), threads: 1, logLevel: "silent" } as const;
        const build = async () => snapshotOf(root, await buildProjectIndexIncremental(root, options));
        const compare = async <T>(probe: (snapshot: AgentProjectSnapshot) => Promise<T>) => {
          const cold = await probe(await coldSnapshot(root, options));
          expect(await probe(await build())).toEqual(cold);
          if (cache === "disk") {
            closeDiskCacheDatabase(root, options);
            clearMemoryCache();
            expect(await probe(await build())).toEqual(cold);
          }
          return cold;
        };
        try {
          for (const name of ["absent", "helper", "replacement", "helper", "absent"] as const) {
            const fixture = pythonConditionalClosure(example, name);
            await fsp.writeFile(path.join(root, fixture.use.file), fixture.sources[fixture.use.file]!);
            await compare((snapshot) => expectPythonConditionalClosure(root, snapshot, fixture));
          }
          if (example === PYTHON_CONDITIONAL_CLOSURES[0]) {
            const bound = pythonConditionalClosure(example);
            const moved = pythonConditionalClosure(example, "helper", "moved.py");
            const file = path.join(root, bound.use.file);
            const destination = path.join(root, moved.use.file);
            await fsp.writeFile(file, bound.sources[bound.use.file]!);
            await compare((snapshot) => expectPythonConditionalClosure(root, snapshot, bound));
            await fsp.rename(file, destination);
            await compare((snapshot) => expectPythonConditionalClosure(root, snapshot, moved));
            await fsp.rename(destination, file);
            await compare((snapshot) => expectPythonConditionalClosure(root, snapshot, bound));
            await fsp.rm(file);
            const deleted = await compare((snapshot) =>
              probeAnswers(root, snapshot, { uses: [], declarations: [bound.decoy], rename: true }),
            );
            expect(deleted.references).toEqual([{ coverage: "complete", sites: ["fallback.py:1:5"] }]);
            expect(deleted.renames).toEqual([{ safe: true, sites: ["fallback.py:1:5"] }]);
            expect(deleted.calls).toEqual([]);
            await fsp.writeFile(file, bound.sources[bound.use.file]!);
            await compare((snapshot) => expectPythonConditionalClosure(root, snapshot, bound));
          }
        } finally {
          closeDiskCacheDatabase(root, options);
        }
      });
    });
  });

  it.each(["memory", "disk"] as const)("keeps Python rebound closure answers correct with %s cache", async (cache) => {
    const decorated = pythonReboundClosure("decorated", false);
    await withBatch3Fixture("cg-native-python-rebound-", decorated.sources, async ({ root }) => {
      const options = { cache, cacheDir: path.join(root, ".codegraph"), threads: 1, logLevel: "silent" } as const;
      const build = async () => snapshotOf(root, await buildProjectIndexIncremental(root, options));
      const compare = async <T>(probe: (snapshot: AgentProjectSnapshot) => Promise<T>) => {
        const cold = await probe(await coldSnapshot(root, options));
        expect(await probe(await build())).toEqual(cold);
        if (cache === "disk") {
          closeDiskCacheDatabase(root, options);
          clearMemoryCache();
          expect(await probe(await build())).toEqual(cold);
        }
        return cold;
      };

      const file = path.join(root, decorated.use.file);
      const check = async (fixture: ReboundClosureFixture) =>
        compare((snapshot) => expectPythonReboundClosure(root, snapshot, fixture));

      try {
        await check(decorated);
        const method = pythonReboundClosure("wrapped", true);
        for (const fixture of [
          pythonReboundClosure("wrapped", false),
          pythonReboundClosure("retargeted", false),
          pythonReboundClosure("before", false),
          pythonReboundClosure("wrapped", true, { reader: "eager" }),
          pythonReboundClosure("retargeted", true, { reader: "eager" }),
          method,
        ]) {
          await fsp.writeFile(file, fixture.sources[fixture.use.file]!);
          await check(fixture);
        }

        const moved = pythonReboundClosure("wrapped", true, { file: "moved.py" });
        const destination = path.join(root, moved.use.file);
        await fsp.rename(file, destination);
        await check(moved);
        await fsp.rename(destination, file);
        await check(method);
        await fsp.rm(file);
        const deleted = await compare((snapshot) =>
          probeAnswers(root, snapshot, { uses: [], declarations: [method.decoy], rename: true }),
        );
        expect(deleted.references).toEqual([{ coverage: "complete", sites: ["fallback.py:1:5"] }]);
        expect(deleted.renames).toEqual([{ safe: true, sites: ["fallback.py:1:5"] }]);
        expect(deleted.calls).toEqual([]);
        await fsp.writeFile(file, method.sources[method.use.file]!);
        await check(method);
      } finally {
        closeDiskCacheDatabase(root, options);
      }
    });
  });

  it.each(["memory", "disk"] as const)("keeps Python namespace rebindings correct with %s cache", async (cache) => {
    await withBatch3Fixture("cg-native-python-module-rebind-", PYTHON_MODULE_REBIND_SOURCES, async (fixture) => {
      const { root, files } = fixture;
      const { declaration, loop, globalWrite, importedRead, sites } = pythonModuleRebindSites();
      const module = files[PYTHON_MODULE_REBIND.name]!;
      const moved = path.join(root, "moved.py");
      const original = PYTHON_MODULE_REBIND.text;
      const augmentedLine = PYTHON_MODULE_REBIND.at("c", "# global augmented write").line;
      const editedSites = sites.filter(
        (site) => site.file !== PYTHON_MODULE_REBIND.name || site.line !== augmentedLine,
      );
      const options = { cacheDir: path.join(root, ".codegraph"), threads: 1 };
      const buildWarm = () => buildProjectIndexIncremental(root, { ...options, cache });
      const check = async (index: ProjectIndex, expected = sites) => {
        await expectGoto(fixture, index, importedRead, declaration);
        await expectGoto(fixture, index, globalWrite, declaration);
        await expectReferences(fixture, index, loop, expected, "complete");
      };
      const checkBoth = async (expected = sites) => {
        await check(await buildProjectIndex(root, { ...options, cache: "off" }), expected);
        await check(await buildWarm(), expected);
      };
      const checkMissing = async () => {
        await expectGoto(
          fixture,
          await buildProjectIndex(root, { ...options, cache: "off" }),
          importedRead,
          "not_found",
        );
        await expectGoto(fixture, await buildWarm(), importedRead, "not_found");
      };
      try {
        await checkBoth();
        await fsp.writeFile(module, original.replace("c += 1  # global augmented write", "pass"));
        await checkBoth(editedSites);
        await fsp.rename(module, moved);
        await checkMissing();
        await fsp.rename(moved, module);
        await checkBoth(editedSites);
        await fsp.rm(module);
        await checkMissing();
        await fsp.writeFile(module, original);
        await checkBoth();
        if (cache === "disk") {
          closeDiskCacheDatabase(root, options);
          clearMemoryCache();
          await check(await buildWarm());
        }
      } finally {
        closeDiskCacheDatabase(root, options);
      }
    });
  });

  it("gives only the packaged declaration the native call edges for source-root imports", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-python-src-layout-"));
    tempDirs.push(root);
    await writeFixtureFiles(root, { ...PYTHON_SRC_LAYOUT_FILES, ...PYTHON_SRC_INSIDE_FILES });
    const index = await buildProjectIndex(root, { cache: "off" });
    const graph = await buildSymbolGraphDetailed(index);
    expect(detailedEdges(root, graph, "calls")).toEqual([
      "examples/tutorial/run.py:run -> src/widget/core.py:invoke @examples/tutorial/run.py:3:12",
      "src/widget/inside.py:inside -> src/widget/core.py:invoke @src/widget/inside.py:5:12",
      "src/widget/inside.py:inside -> src/widget/core.py:invoke @src/widget/inside.py:5:30",
      "tests/use.py:exercise -> src/widget/core.py:invoke @tests/use.py:4:12",
      "tests/use.py:exercise -> src/widget/core.py:invoke @tests/use.py:4:30",
    ]);
  });

  it.each([false, true])(
    "uses the regular packaged child for native calls, also if it owns a project (%s)",
    async (nested) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-python-src-child-"));
      tempDirs.push(root);
      await writeFixtureFiles(
        root,
        nested ? { ...PYTHON_SRC_CHILD_FILES, ...PYTHON_SRC_CHILD_BOUNDARY } : PYTHON_SRC_CHILD_FILES,
      );
      const index = await buildProjectIndex(root, { cache: "off" });
      const graph = await buildSymbolGraphDetailed(index);
      const calls = detailedEdges(root, graph, "calls").filter((edge) => edge.startsWith("tests/feature.py:"));
      expect(calls).toEqual([
        "tests/feature.py:direct -> src/widget/feature/__init__.py:invoke @tests/feature.py:4:12",
        "tests/feature.py:through_package -> src/widget/feature/__init__.py:invoke @tests/feature.py:6:12",
      ]);
    },
  );

  it("keeps Python dotted import packages identical across a native disk-cache reload", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-python-dotted-import-"));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-python-dotted-import-cache-"));
    tempDirs.push(root, cacheDir);
    const typedSource = [
      "class LocalBox:",
      "    def target(self):",
      "        return 1",
      "def call(box: LocalBox):",
      "    return box.target()",
      "",
    ].join("\n");
    await writeFixtureFiles(root, { ...PYTHON_DOTTED_IMPORT_FILES, "typed_parameter.py": typedSource });
    const options = { cache: "disk", cacheDir, threads: 1 } as const;
    const cold = await buildProjectIndex(root, options);
    clearMemoryCache();
    const warm = await buildProjectIndex(root, options);
    for (const [phase, index] of [
      ["cold", cold],
      ["warm", warm],
    ] as const) {
      for (const module of index.byFile.values()) expect(module.nativeOutcome, phase).toBe("used");
      const graph = await buildSymbolGraphDetailed(index);
      await expectPythonDottedImports(root, index, graph, phase);
      const typedFile = path.join(root, "typed_parameter.py");
      const target = await goToDefinition(index, { file: typedFile, line: 5, column: 16 });
      expect(target.status, phase).toBe("ok");
      if (target.status !== "ok") continue;
      expect(fileIdentityKey(target.definition.file), phase).toBe(fileIdentityKey(typedFile));
      expect(target.definition.range.start.line, phase).toBe(2);
      const refs = await findReferences(index, { file: typedFile, line: 2, column: 9 });
      expect(refs.status, phase).toBe("ok");
      if (refs.status === "ok") {
        expect(
          refs.references.some(
            (reference) =>
              fileIdentityKey(reference.file) === fileIdentityKey(typedFile) && reference.range.start.line === 5,
          ),
          phase,
        ).toBe(true);
      }
      const caller = [...graph.nodes.values()].find(
        (node) => node.name === "call" && fileIdentityKey(node.file) === fileIdentityKey(typedFile),
      );
      expect(caller, phase).toBeDefined();
      expect(
        graph.edges.some(
          (edge) => edge.label === "calls" && edge.from === caller?.id && edge.to === defNodeId(target.definition),
        ),
        phase,
      ).toBe(true);
    }
  });

  it("keeps quoted Swift names and source ranges stable across a native disk-cache reload", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-swift-quoted-"));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-swift-quoted-cache-"));
    tempDirs.push(root, cacheDir);
    const paths = await writeFixtureFiles(root, SWIFT_QUOTED_SOURCES);
    const options = { cache: "disk", cacheDir, threads: 1 } as const;
    const cold = await buildProjectIndex(root, options);
    const warm = await buildProjectIndexIncremental(root, options);
    const site = (name: string, line: number, token: string, occurrence = 0) =>
      swiftQuotedSite(paths, name, line, token, occurrence);
    for (const [phase, index] of [
      ["cold", cold],
      ["warm", warm],
    ] as const) {
      for (const module of index.byFile.values()) expect(module.nativeOutcome, phase).toBe("used");
      const api = index.byFile.get(fileIdentityKey(paths["Api.swift"]!));
      const names = api?.locals.map((local) => local.localName);
      expect(names, phase).toContain("`helper`");
      expect(names, phase).toContain("helper");
      expect(names, phase).toContain("`Widget`");
      const declaration = site("Api.swift", 4, "`helper`");
      const uses = [
        site("Api.swift", 5, "helper"),
        site("Api.swift", 5, "helper", 1),
        site("Api.swift", 5, "`helper`"),
        site("Use.swift", 11, "helper"),
        site("Use.swift", 12, "`helper`"),
        site("Use.swift", 14, "helper"),
        site("Imports.swift", 3, "helper"),
        site("Extension.swift", 2, "`helper`"),
      ];
      for (const use of uses) {
        const result = await goToDefinition(index, use);
        expect(result.status, `${phase}: ${use.file}:${use.line}`).toBe("ok");
        if (result.status === "ok") {
          expect(result.definition.file, phase).toBe(declaration.file);
          expect(result.definition.range.start.line, phase).toBe(declaration.line);
          expect(result.definition.localName, phase).toBe("`helper`");
          expect(result.definition.range.end.column - result.definition.range.start.column, phase).toBe(
            "`helper`".length,
          );
        }
      }
      const refs = await findReferences(index, declaration);
      expect(refs.status, phase).toBe("ok");
      if (refs.status !== "ok") continue;
      expect(refs.referenceCoverage, phase).toEqual({ scope: "indexed_candidates", state: "complete" });
      expect(
        refs.references
          .map((reference) => `${reference.file}:${reference.range.start.line}:${reference.range.start.column}`)
          .sort(),
        phase,
      ).toEqual(
        [declaration, ...uses].map((location) => `${location.file}:${location.line}:${location.column}`).sort(),
      );
      for (const [use, spelling] of [
        [site("Use.swift", 11, "helper"), "helper"],
        [site("Use.swift", 12, "`helper`"), "`helper`"],
      ] as const) {
        const range = refs.references.find(
          (reference) =>
            reference.file === use.file &&
            reference.range.start.line === use.line &&
            reference.range.start.column === use.column,
        )?.range;
        expect(range, `${phase}: source spelling of ${spelling}`).toBeDefined();
        if (range) expect(range.end.column - range.start.column, phase).toBe(spelling.length);
      }
      const graph = await buildSymbolGraphDetailed(index);
      const extensionCaller = [...graph.nodes.values()].find(
        (node) => node.file === paths["Extension.swift"] && node.name === "extensionUse",
      );
      expect(extensionCaller, phase).toBeDefined();
      const extensionTargets = graph.edges
        .filter((edge) => edge.label === "calls" && edge.from === extensionCaller?.id)
        .map((edge) => graph.nodes.get(edge.to));
      expect(
        extensionTargets.map((node) => `${node?.file}:${node?.name}`),
        phase,
      ).toEqual([`${paths["Api.swift"]}:\`helper\``]);
      const plainUse = site("Extension.swift", 5, "helper");
      const plainGoto = await goToDefinition(index, plainUse);
      expect(plainGoto.status, phase).toBe("ok");
      if (plainGoto.status === "ok") {
        expect(plainGoto.definition.file, phase).toBe(paths["Api.swift"]);
        expect(plainGoto.definition.range.start.line, phase).toBe(8);
      }
      const plainRefs = await findReferences(index, site("Api.swift", 8, "helper"));
      expect(plainRefs.status, phase).toBe("ok");
      if (plainRefs.status === "ok") {
        expect(plainRefs.referenceCoverage, phase).toEqual({ scope: "indexed_candidates", state: "complete" });
        expect(
          plainRefs.references.map((reference) => `${reference.file}:${reference.range.start.line}`).sort(),
          phase,
        ).toEqual(
          [
            `${paths["Api.swift"]}:8`,
            `${paths["Api.swift"]}:9`,
            `${paths["Use.swift"]}:16`,
            `${paths["Extension.swift"]}:5`,
          ].sort(),
        );
      }
      const plainCaller = [...graph.nodes.values()].find(
        (node) => node.file === paths["Extension.swift"] && node.name === "extensionPlain",
      );
      expect(
        graph.edges
          .filter((edge) => edge.from === plainCaller?.id && edge.label === "calls")
          .map((edge) => `${graph.nodes.get(edge.to)?.file}:${graph.nodes.get(edge.to)?.name}`),
        phase,
      ).toEqual([`${paths["Api.swift"]}:helper`]);
      const soloDeclaration = site("Api.swift", 18, "plainOnly");
      const soloUses = [
        site("Api.swift", 19, "`plainOnly`"),
        site("Use.swift", 18, "`plainOnly`"),
        site("Use.swift", 19, "`plainOnly`"),
      ];
      for (const use of soloUses) {
        const target = await goToDefinition(index, use);
        expect(target.status, `${phase}: ${use.file}:${use.line}`).toBe("ok");
        if (target.status === "ok") {
          expect(target.definition.file, phase).toBe(soloDeclaration.file);
          expect(target.definition.range.start.line, phase).toBe(soloDeclaration.line);
          expect(target.definition.localName, phase).toBe("plainOnly");
        }
      }
      const soloRefs = await findReferences(index, soloDeclaration);
      expect(soloRefs.status, phase).toBe("ok");
      if (soloRefs.status === "ok") {
        expect(soloRefs.referenceCoverage, phase).toEqual({ scope: "indexed_candidates", state: "complete" });
        expect(
          soloRefs.references
            .map((reference) => `${reference.file}:${reference.range.start.line}:${reference.range.start.column}`)
            .sort(),
          phase,
        ).toEqual(
          [soloDeclaration, ...soloUses]
            .map((location) => `${location.file}:${location.line}:${location.column}`)
            .sort(),
        );
        for (const use of soloUses) {
          const match = soloRefs.references.find(
            (reference) =>
              reference.file === use.file &&
              reference.range.start.line === use.line &&
              reference.range.start.column === use.column,
          );
          expect(match, phase).toBeDefined();
          if (match) expect(match.range.end.column - match.range.start.column, phase).toBe("`plainOnly`".length);
        }
      }
      for (const [callerName, callerFile] of [
        ["invokeSolo", "Api.swift"],
        ["useSolo", "Use.swift"],
        ["useField", "Use.swift"],
      ] as const) {
        const caller = [...graph.nodes.values()].find(
          (node) => node.file === paths[callerFile] && node.name === callerName,
        );
        expect(caller, phase).toBeDefined();
        expect(
          graph.edges
            .filter((edge) => edge.from === caller?.id && edge.label === "calls")
            .map((edge) => `${graph.nodes.get(edge.to)?.file}:${graph.nodes.get(edge.to)?.name}`),
          phase,
        ).toEqual([`${paths["Api.swift"]}:plainOnly`]);
      }
    }
  });

  it("keeps unread wildcard calls and references conservative on a native disk-cache reload", async () => {
    useTypeScriptEngine("a JVM package with a file that nobody could read");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-unread-wildcards-"));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-unread-wildcards-cache-"));
    tempDirs.push(root, cacheDir);
    const sources = jvmIncompleteWildcardSources();
    const paths = await writeFixtureFiles(root, sources);
    const options = { cache: "disk", cacheDir, threads: 1 } as const;
    const cold = await buildProjectIndex(root, options);
    const warm = await buildProjectIndexIncremental(root, options);
    for (const [phase, index] of [
      ["cold", cold],
      ["warm", warm],
    ] as const) {
      const graph = await buildSymbolGraphDetailed(index);
      for (const row of [...JVM_INCOMPLETE_WILDCARD_CALLS, ...JVM_INCOMPLETE_WILDCARD_CALLABLE_REFERENCES]) {
        const result = await goToDefinition(index, {
          file: paths[row.file]!,
          line: row.line,
          column: sources[row.file]!.split("\n")[row.line - 1]!.lastIndexOf(row.name) + 1,
        });
        expect(result.status, `${phase}: ${row.caller}`).toBe(row.target ? "ok" : "not_found");
        if (row.target && result.status === "ok") expect(result.definition.file).toBe(paths[row.target.file]);
        const caller = [...graph.nodes.values()].find(
          (node) => node.name === row.caller && fileIdentityKey(node.file) === fileIdentityKey(paths[row.file]!),
        );
        expect(caller, `${phase}: ${row.caller}`).toBeDefined();
        const label = "reference" in row ? "uses" : "calls";
        const targets = graph.edges
          .filter((edge) => edge.from === caller!.id && edge.label === label)
          .map((edge) => graph.nodes.get(edge.to)?.file);
        expect(targets, `${phase}: ${row.caller}`).toEqual(row.target ? [paths[row.target.file]] : []);
      }
      for (const row of JVM_INCOMPLETE_WILDCARD_REFERENCES) {
        const result = await findReferences(index, {
          file: paths[row.file]!,
          line: row.line,
          column: columnOf(sources[row.file]!.split("\n"), row.line, row.name),
        });
        expect(result.status, `${phase}: ${row.file}`).toBe("ok");
        if (result.status !== "ok") throw new Error(`missing native reference definition: ${row.file}`);
        expect(
          result.references
            .filter((ref) => fileIdentityKey(ref.file) === fileIdentityKey(paths[row.consumer]!))
            .map((ref) => ref.range.start.line)
            .sort(),
          `${phase}: ${row.file}`,
        ).toEqual([...row.lines]);
      }
    }
  });
  it("keeps Kotlin default-package imports and graph edges across a disk-cache reload", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-kotlin-default-"));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-kotlin-default-cache-"));
    tempDirs.push(root, cacheDir);
    const files = await writeFixtureFiles(root, KOTLIN_DEFAULT_PACKAGE_SOURCES);
    const options = { cache: "disk", cacheDir, threads: 1 } as const;
    const cold = await buildProjectIndex(root, options);
    const warm = await buildProjectIndexIncremental(root, options);
    const lines = KOTLIN_DEFAULT_PACKAGE_SOURCES["app/Use.kt"].split("\n");
    for (const index of [cold, warm]) {
      const result = await goToDefinition(index, {
        file: files["app/Use.kt"]!,
        line: 6,
        column: columnOf(lines, 6, "chosen"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected default-package function");
      expect(result.definition.file).toBe(files["Default.kt"]);
      const refs = await findReferences(index, { file: files["Default.kt"]!, line: 2, column: 5 });
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") throw new Error("Expected default-package function references");
      expect(refs.referenceCoverage.state).toBe("complete");
      expect(refs.references.some((ref) => ref.file === files["app/Use.kt"] && ref.range.start.line === 6)).toBe(true);
      expect(refs.references.some((ref) => ref.file === files["Named.kt"])).toBe(false);
      const graph = await buildSymbolGraphDetailed(index);
      const targets = graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "make")
        .map((edge) => graph.nodes.get(edge.to)?.file);
      expect(targets).toContain(files["Default.kt"]);
      expect(targets).not.toContain(files["Named.kt"]);
    }
  });
  it("keeps unread default-package imports unresolved on a disk-cache reload", async () => {
    useTypeScriptEngine("a JVM package with a file that nobody could read");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-kotlin-default-unread-"));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-kotlin-default-unread-cache-"));
    tempDirs.push(root, cacheDir);
    const files = await writeFixtureFiles(root, {
      ...KOTLIN_DEFAULT_PACKAGE_SOURCES,
      "Unread.kt": `class Before\n${KOTLIN_UNREAD_TAIL_LINE}\nfun defaultFn() = 0\n`,
    });
    const options = { cache: "disk", cacheDir, threads: 1 } as const;
    const cold = await buildProjectIndex(root, options);
    const warm = await buildProjectIndexIncremental(root, options);
    for (const index of [cold, warm]) {
      const module = index.byFile.get(fileIdentityKey(files["app/Use.kt"]!));
      expect(module).toMatchObject({ parserDegraded: true, importLookupIncomplete: true });
      expect(module?.imports.map((entry) => entry.resolved)).toEqual([
        { external: "DefaultThing" },
        { external: "defaultFn" },
      ]);
      const result = await goToDefinition(index, { file: files["app/Use.kt"]!, line: 6, column: 5 });
      expect(result.status).toBe("not_found");
      const graph = await buildSymbolGraphDetailed(index);
      expect(
        graph.edges.some(
          (edge) =>
            graph.nodes.get(edge.from)?.name === "make" && graph.nodes.get(edge.to)?.file === files["Default.kt"],
        ),
      ).toBe(false);
    }
  });
  it.each(QUALIFIED_TYPE_CASES)("keeps $language qualified-type answers across disk reloads", async (row) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-native-${row.language}-qualified-`));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-native-${row.language}-qualified-cache-`));
    tempDirs.push(root, cacheDir);
    const sources: Readonly<Record<string, string>> = row.sources;
    const files = await writeFixtureFiles(root, sources);
    const options = { cache: "disk", cacheDir, threads: 1 } as const;
    const cold = await buildProjectIndex(root, options);
    const warm = await buildProjectIndexIncremental(root, options);
    const lines = sources[row.consumer]!.split("\n");
    for (const index of [cold, warm]) {
      const qualified = await goToDefinition(index, {
        file: files[row.consumer]!,
        line: row.qualifiedLine,
        column: columnOf(lines, row.qualifiedLine, "Widget"),
      });
      expect(qualified.status).toBe(row.qualifiedStatus);
      if (qualified.status === "ok") expect(qualified.definition.file).toBe(files[row.qualified]);
      const bare = await goToDefinition(index, {
        file: files[row.consumer]!,
        line: row.bareLine,
        column: columnOf(lines, row.bareLine, "Widget"),
      });
      expect(bare.status).toBe("ok");
      if (bare.status !== "ok") throw new Error("Expected bare imported type");
      expect(bare.definition.file).toBe(files[row.imported]);
      const declaration = sources[row.imported]!.split("\n");
      const references = await findReferences(index, {
        file: files[row.imported]!,
        line: row.declarationLine,
        column: columnOf(declaration, row.declarationLine, "Widget"),
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected imported-type references");
      expect(references.referenceCoverage.state).toBe(row.coverage);
      const linesUsed = references.references
        .filter((reference) => reference.file === files[row.consumer])
        .map((reference) => reference.range.start.line);
      expect(linesUsed).toContain(row.bareLine);
      expect(linesUsed).not.toContain(row.qualifiedLine);
      const graph = await buildSymbolGraphDetailed(index);
      const targets = (caller: string) =>
        graph.edges
          .filter((edge) => graph.nodes.get(edge.from)?.name === caller && edge.label === "uses")
          .map((edge) => graph.nodes.get(edge.to)?.file);
      expect(targets("qualified")).not.toContain(files[row.imported]);
      if (row.qualifiedStatus === "ok") expect(targets("qualified")).toContain(files[row.qualified]);
      expect(targets("bare")).toContain(files[row.imported]);
    }
  });
  it.each(JVM_VALUE_SHADOW_CASES)("retains $language type lookup past values after disk reload", async (row) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-jvm-value-shadow-"));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-jvm-value-shadow-cache-"));
    tempDirs.push(root, cacheDir);
    const files = await writeFixtureFiles(root, row.sources);
    const options = { cache: "disk", cacheDir, threads: 1 } as const;
    const cold = await buildProjectIndex(root, options);
    const warm = await buildProjectIndexIncremental(root, options);
    const sources: Readonly<Record<string, string>> = row.sources;
    const column = sources[row.consumer]!.split("\n")[1]!.indexOf("Widget") + 1;
    for (const index of [cold, warm]) {
      const result = await goToDefinition(index, { file: files[row.consumer]!, line: 2, column });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected qualified type");
      expect(result.definition.file).toBe(files[row.target]);
      expect(result.definition.file).not.toBe(files[row.decoy]);
    }
  });
  it.each(JVM_QUALIFIED_REVIEW_CASES)("keeps $language qualified package identities on disk reload", async (row) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-native-${row.language}-qualified-review-`));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-native-${row.language}-qualified-review-cache-`));
    tempDirs.push(root, cacheDir);
    const sources: Readonly<Record<string, string>> = row.sources;
    const files = await writeFixtureFiles(root, sources);
    const options = { cache: "disk", cacheDir, threads: 1 } as const;
    const cold = await buildProjectIndex(root, options);
    const warm = await buildProjectIndexIncremental(root, options);
    const lines = sources[row.consumer]!.split("\n");
    for (const index of [cold, warm]) {
      const graph = await buildSymbolGraphDetailed(index);
      for (const [caller, line, name, target] of [
        ["a", 5, "Widget", row.other],
        ["b", 6, "Widget", row.imported],
        ["c", 7, "Inner", row.nested],
        ["d", 8, "Inner", row.nested],
        ["e", 9, "Widget", row.other],
      ] as const) {
        const result = await goToDefinition(index, {
          file: files[row.consumer]!,
          line,
          column: columnOf(lines, line, name),
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected qualified JVM declaration");
        expect(result.definition.file).toBe(files[target]);
        const uses = graph.edges
          .filter((edge) => edge.label === "uses" && graph.nodes.get(edge.from)?.name === caller)
          .map((edge) => `${graph.nodes.get(edge.to)?.file}::${graph.nodes.get(edge.to)?.name}`);
        expect(uses).toContain(`${files[target]}::${name}`);
        if (caller === "a" || caller === "e") expect(uses).not.toContain(`${files[row.imported]}::Widget`);
      }
      const declaration = sources[row.other]!.split("\n");
      const references = await findReferences(index, {
        file: files[row.other]!,
        line: 2,
        column: columnOf(declaration, 2, "Widget"),
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected qualified JVM references");
      expect(references.referenceCoverage.state).toBe("complete");
      const sites = references.references
        .filter((reference) => reference.file === files[row.consumer])
        .map((reference) => reference.range.start.line);
      expect(sites).toContain(5);
      expect(sites).toContain(9);
      expect(sites).not.toContain(6);
    }
  });
  it.each(JVM_QUALIFIED_REVIEW_CASES)(
    "refreshes $language qualified targets after an incremental edit",
    async (row) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-native-${row.language}-qualified-edit-`));
      const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-native-${row.language}-qualified-edit-cache-`));
      tempDirs.push(root, cacheDir);
      const sources: Readonly<Record<string, string>> = row.sources;
      const files = await writeFixtureFiles(root, sources);
      const options = { cache: "disk", cacheDir, threads: 1 } as const;
      const cold = await buildProjectIndex(root, options);
      await buildSymbolGraphDetailed(cold);
      await fsp.writeFile(files[row.other]!, sources[row.other]!.replace("class Widget", "class Removed"));
      const changed = await buildProjectIndexIncremental(root, options);
      const lines = sources[row.consumer]!.split("\n");
      const request = { file: files[row.consumer]!, line: 5, column: columnOf(lines, 5, "Widget") };
      const missing = await goToDefinition(changed, request);
      expect(missing.status).toBe("not_found");
      const changedGraph = await buildSymbolGraphDetailed(changed);
      expect(
        changedGraph.edges.some(
          (edge) =>
            changedGraph.nodes.get(edge.from)?.name === "a" &&
            changedGraph.nodes.get(edge.to)?.file === files[row.imported],
        ),
      ).toBe(false);
      await fsp.writeFile(files[row.other]!, sources[row.other]!);
      const restored = await buildProjectIndexIncremental(root, options);
      const result = await goToDefinition(restored, request);
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected the restored qualified type");
      expect(result.definition.file).toBe(files[row.other]);
      const graph = await buildSymbolGraphDetailed(restored);
      expect(
        graph.edges.some(
          (edge) => graph.nodes.get(edge.from)?.name === "a" && graph.nodes.get(edge.to)?.file === files[row.other],
        ),
      ).toBe(true);
    },
  );
});
nativeDescribe("removed duplicate declarations retain native semantic parity", () => {
  it.each(DUPLICATE_DECLARATION_CASES)(
    "matches cold $languageId graphs after the $declarer duplicate is removed by $mutation and restored",
    async ({ fixture, mutation, declarer }) => {
      await withDuplicateDeclarations(fixture, { cache: "disk", mutation, declarer }, async (project) => {
        const { removed, removedCold, restored, restoredCold, consumer, decoy, survivor, query, declaration } = project;
        const graphEdges = async (index: ProjectIndex): Promise<string[]> =>
          (await buildSymbolGraphDetailed(index)).edges.map((edge) => JSON.stringify(edge)).sort();
        expect(await graphEdges(removed)).toEqual(await graphEdges(removedCold));
        expect(await graphEdges(restored)).toEqual(await graphEdges(restoredCold));
        const graph = await buildSymbolGraphDetailed(removed);
        const target = [...graph.nodes.values()].find(
          (node) => fileIdentityKey(node.file) === fileIdentityKey(survivor) && node.name === "Gadget",
        );
        expect(target).toBeDefined();
        expect(
          graph.edges.some(
            (edge) =>
              edge.to === target!.id && fileIdentityKey(graph.nodes.get(edge.from)!.file) === fileIdentityKey(consumer),
          ),
        ).toBe(true);
        expect(
          graph.edges.some(
            (edge) =>
              fileIdentityKey(graph.nodes.get(edge.from)!.file) === fileIdentityKey(consumer) &&
              fileIdentityKey(graph.nodes.get(edge.to)!.file) === fileIdentityKey(decoy),
          ),
        ).toBe(false);
        for (const [actual, expected] of [
          [removed, removedCold],
          [restored, restoredCold],
        ] as const) {
          expect(await goToDefinition(actual, query)).toEqual(await goToDefinition(expected, query));
          expect(await findReferences(actual, declaration)).toEqual(await findReferences(expected, declaration));
        }
      });
    },
  );
});

nativeDescribe("restored declaration imports retain native semantic parity", () => {
  it.each(RESTORED_DECLARATION_FIXTURES)(
    "restores $languageId symbol edges across incremental and disk snapshot builds",
    async (fixture) => {
      await withRestoredDeclarationImport(fixture, "disk", async (project) => {
        const { root, restored, cold, owner, consumer, decoy, query, declaration } = project;
        const reopened = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1 });
        const coldGraph = await buildSymbolGraphDetailed(cold);
        const expectedEdges = coldGraph.edges.map((edge) => JSON.stringify(edge)).sort();
        for (const index of [restored, reopened]) {
          const graph = await buildSymbolGraphDetailed(index);
          expect(graph.edges.map((edge) => JSON.stringify(edge)).sort()).toEqual(expectedEdges);
          const target = [...graph.nodes.values()].find(
            (node) => fileIdentityKey(node.file) === fileIdentityKey(owner) && node.name === "Gadget",
          );
          expect(target).toBeDefined();
          expect(
            graph.edges.some(
              (edge) =>
                edge.to === target!.id &&
                fileIdentityKey(graph.nodes.get(edge.from)!.file) === fileIdentityKey(consumer),
            ),
          ).toBe(true);
          expect(
            graph.edges.some(
              (edge) =>
                fileIdentityKey(graph.nodes.get(edge.from)!.file) === fileIdentityKey(consumer) &&
                fileIdentityKey(graph.nodes.get(edge.to)!.file) === fileIdentityKey(decoy),
            ),
          ).toBe(false);
          expect(await goToDefinition(index, query)).toEqual(await goToDefinition(cold, query));
          expect(await findReferences(index, declaration)).toEqual(await findReferences(cold, declaration));
        }
      });
    },
  );
});
nativeDescribe("native C# qualified receiver cache parity", () => {
  it.each(CSHARP_QUALIFIED_RECEIVER_TYPES)("retains %s targets and references on disk reload", async (type) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-csharp-qualified-receiver-"));
    tempDirs.push(root);
    const fixture = csharpQualifiedReceiverFixture(type);
    const files = await writeFixtureFiles(root, fixture.files);
    for (let build = 0; build < 2; build += 1) {
      clearMemoryCache();
      const index = await buildProjectIndex(root, { cache: "disk" });
      for (const module of index.byFile.values()) expect(module.nativeOutcome).toBe("used");
      const graph = await buildSymbolGraphDetailed(index);
      for (const file of ["Value.cs", "Other.cs"] as const) {
        const expected = file === "Value.cs" ? fixture.calls : [fixture.decoyCall];
        expect(
          graph.edges
            .filter(
              (edge) =>
                edge.label === "calls" &&
                graph.nodes.get(edge.to)?.file === files[file] &&
                graph.nodes.get(edge.to)?.name === "Run",
            )
            .map((edge) => edge.site?.range.start.line),
        ).toEqual(expected);
        const refs = await findReferences(index, {
          file: files[file]!,
          line: 1,
          column: fixture.files[file].indexOf("Run") + 1,
        });
        expect(refs.status).toBe("ok");
        if (refs.status !== "ok") throw new Error("Expected cached qualified receiver references");
        expect(refs.referenceCoverage.state).toBe("complete");
        expect(
          refs.references.filter((site) => site.file === files["Use.cs"]).map((site) => site.range.start.line),
        ).toEqual(expected);
        for (const line of expected) {
          const result = await goToDefinition(index, {
            file: files["Use.cs"]!,
            line,
            column: columnOf(fixture.lines, line, "Run"),
          });
          expect(result.status).toBe("ok");
          if (result.status === "ok") expect(result.definition.file).toBe(files[file]);
        }
      }
    }
  });

  it.each(CSHARP_NEARER_RECEIVER_CASES)("retains $root $scope-root proofs on disk reload", async ({ root, scope }) => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-csharp-nearer-receiver-"));
    tempDirs.push(dir);
    const fixture = csharpNearerReceiverFixture(root, scope);
    const files = await writeFixtureFiles(dir, fixture.files);
    for (let build = 0; build < 2; build += 1) {
      clearMemoryCache();
      const index = await buildProjectIndex(dir, { cache: "disk" });
      for (const module of index.byFile.values()) expect(module.nativeOutcome).toBe("used");
      const line = fixture.calls[0]!;
      const result = await goToDefinition(index, {
        file: files["Use.cs"]!,
        line,
        column: columnOf(fixture.lines, line, "Run"),
      });
      expect(result.status).toBe(fixture.target ? "ok" : "not_found");
      if (fixture.target && result.status === "ok") expect(result.definition.file).toBe(files[fixture.target]);
      const refs = await findReferences(index, {
        file: files["Global.cs"]!,
        line: 1,
        column: fixture.files["Global.cs"].indexOf("Run") + 1,
      });
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") throw new Error("Expected cached nearer receiver references");
      expect(refs.referenceCoverage.state).toBe(fixture.target ? "complete" : "partial");
      expect(
        refs.references.filter((site) => site.file === files["Use.cs"]).map((site) => site.range.start.line),
      ).toEqual([fixture.globalCall]);
      const graph = await buildSymbolGraphDetailed(index);
      const targets = graph.edges
        .filter((edge) => edge.label === "calls" && edge.site?.range.start.line === line)
        .map((edge) => graph.nodes.get(edge.to)?.file);
      expect(targets).toEqual(fixture.target ? [files[fixture.target]] : []);
    }
  });
});
nativeDescribe("native C# lowercase alias call cache parity", () => {
  it.each(CSHARP_ALIAS_CALL_SPELLINGS)("retains %s static and value targets on disk reload", async (alias) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-csharp-alias-calls-"));
    tempDirs.push(root);
    const fixture = csharpAliasCallFixture(alias);
    const files = await writeFixtureFiles(root, fixture.files);
    for (let build = 0; build < 2; build += 1) {
      clearMemoryCache();
      const index = await buildProjectIndex(root, { cache: "disk" });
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
        const calls = graph.edges.filter((edge) => edge.label === "calls" && edge.site?.range.start.line === site.line);
        expect(calls.map((edge) => graph.nodes.get(edge.to)?.file)).toEqual([files[site.target]]);
      }
      for (const file of ["Target.cs", "Decoy.cs"] as const) {
        const result = await findReferences(index, {
          file: files[file]!,
          line: 1,
          column: fixture.files[file].indexOf("Run") + 1,
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected native alias call references");
        expect(result.referenceCoverage.state).toBe("complete");
        expect(
          result.references.filter((site) => site.file === files["Use.cs"]).map((site) => site.range.start.line),
        ).toEqual(fixture.sites.filter((site) => site.target === file).map((site) => site.line));
      }
    }
  });

  it.each(CSHARP_GENERIC_ALIAS_CASES)(
    "retains $scope parameter $parameter shadowing alias $alias on disk reload",
    async ({ alias, parameter, scope }) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-csharp-generic-alias-"));
      tempDirs.push(root);
      const fixture = csharpGenericAliasReceiverFixture(alias, parameter, scope);
      const files = await writeFixtureFiles(root, fixture.files);
      for (let build = 0; build < 2; build += 1) {
        clearMemoryCache();
        const index = await buildProjectIndex(root, { cache: "disk" });
        for (const module of index.byFile.values()) expect(module.nativeOutcome).toBe("used");
        for (const line of fixture.shadowedCalls) {
          const result = await goToDefinition(index, {
            file: files["Use.cs"]!,
            line,
            column: columnOf(fixture.lines, line, "Run"),
          });
          expect(result.status).toBe("not_found");
        }
        const graph = await buildSymbolGraphDetailed(index);
        const calls = graph.edges.filter((edge) => edge.label === "calls");
        expect(calls.map((edge) => [edge.site?.range.start.line, graph.nodes.get(edge.to)?.file])).toEqual([
          [fixture.restoredCall, files["Target.cs"]],
        ]);
        const refs = await findReferences(index, {
          file: files["Target.cs"]!,
          line: 1,
          column: fixture.files["Target.cs"].indexOf("Run") + 1,
        });
        expect(refs.status).toBe("ok");
        if (refs.status !== "ok") throw new Error("Expected cached generic alias references");
        expect(refs.referenceCoverage.state).toBe("partial");
        expect(
          refs.references.filter((site) => site.file === files["Use.cs"]).map((site) => site.range.start.line),
        ).toEqual([fixture.restoredCall]);
      }
    },
  );
});
nativeDescribe("PHP path-fallback native graph parity", () => {
  for (const mapping of PHP_PATH_MAPPINGS) {
    it.each(PHP_PATH_IMPORT_FORMS.filter((form) => form.name === form.role))(
      `agrees on ${mapping} $name targets after disk reload and rename`,
      async (form) => {
        const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-path-native-"));
        tempDirs.push(root);
        const fixture = phpPathFallbackFixture(mapping, form);
        const files = await writeFixtureFiles(root, fixture.files);
        const owner = files[fixture.owner]!;
        const consumer = files["Use.php"]!;
        const definition = {
          file: owner,
          localName: "Gadget",
          range: { start: { index: fixture.ownerSource.indexOf("Gadget") } },
        };
        for (const [source, present] of [
          [fixture.ownerSource, true],
          [fixture.missingSource, false],
          [fixture.ownerSource, true],
        ] as const) {
          await fsp.writeFile(owner, source, "utf8");
          const cold = await buildProjectIndex(root, { cache: "off", threads: 1 });
          const persisted = await buildProjectIndex(root, { cache: "disk", threads: 1 });
          clearMemoryCache();
          const reopened = await buildProjectIndexIncremental(root, { cache: "disk", threads: 1 });
          const expectedDetailed = await buildSymbolGraphDetailed(cold);
          for (const index of [persisted, reopened]) {
            expect(index.graph.edges).toEqual(cold.graph.edges);
            expect(index.byFile.get(fileIdentityKey(owner))?.nativeOutcome).toBe("used");
            const detailed = await buildSymbolGraphDetailed(index);
            expect(detailed.edges).toEqual(expectedDetailed.edges);
            const importEdges = detailed.edges.filter((edge) => {
              const from = detailed.nodes.get(edge.from);
              return from?.kind === "import" && fileIdentityKey(from.file) === fileIdentityKey(consumer);
            });
            expect(importEdges.map((edge) => edge.to)).toEqual(present ? [defNodeId(definition)] : []);
            for (const graph of [await buildSymbolGraph(index), detailed]) {
              expect(
                graph.edges.some((edge) => {
                  const from = graph.nodes.get(edge.from);
                  const to = graph.nodes.get(edge.to);
                  return from?.file === consumer && to?.file === files["Decoy.php"];
                }),
              ).toBe(false);
            }
          }
        }
      },
    );
  }
});

nativeDescribe("PHP language accuracy native parity", () => {
  it("keeps qualified PHP graph targets across a native disk reload", async () => {
    await withPhpFiles(PHP_QUALIFIED_NAME_FILES, async (index, files) => {
      await expectPhpQualifiedGraphs(index, files);
      await expectPhpUnindexedRootedExceptionGraph(index, files);
    });
  });

  it("keeps graph targets that only a composer.json above the nearest one maps across a native disk reload", async () => {
    await withPhpFiles(PHP_NESTED_MANIFEST_FILES, async (index, _files, root) => {
      await expectPhpNestedManifestGraph(index, root);
    });
  });

  it("retains namespaced, case-folded, parent, and trait targets after reopening disk cache", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-accuracy-native-"));
    tempDirs.push(root);
    const files = await writeFixtureFiles(root, PHP_ACCURACY_SOURCES);
    const cold = await buildProjectIndex(root, { cache: "off", threads: 1 });
    const firstDisk = await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const reopened = await buildProjectIndex(root, { cache: "disk", threads: 1 });
    const snapshots: Array<{ targets: string[]; references: string[]; calls: string[] }> = [];
    for (const index of [cold, firstDisk, reopened]) {
      const targets: string[] = [];
      for (const [file, line, token, expectedLine] of [
        ["client.php", 5, "Target", 7],
        ["client.php", 5, "AliasRENDER", 3],
        ["client.php", 5, "LABEL", 6],
        ["app.php", 10, "FaCtOrY", 4],
        ...byEngine("a PHP trait that uses what its class has", [["app.php", 6, "name", 9]] as const, []),
      ] as const) {
        const target = await goToDefinition(index, {
          file: files[file],
          line,
          column: columnOf(PHP_ACCURACY_LINES[file], line, token),
        });
        expect(target.status, `${file}:${token}`).toBe("ok");
        if (target.status !== "ok") throw new Error("Expected PHP native parity target");
        expect(normalizeFile(target.definition.file)).toBe(normalizeFile(files["app.php"]!));
        expect(target.definition.range.start.line).toBe(expectedLine);
        targets.push(`${file}:${line}:${token}->${target.definition.range.start.line}`);
      }
      const refs = await findReferences(index, {
        file: files["app.php"]!,
        line: 6,
        column: columnOf(PHP_ACCURACY_LINES["app.php"], 6, "label"),
      });
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") throw new Error("Expected PHP native parity references");
      expect(refs.referenceCoverage?.state).toBe("complete");
      const references = refs.references.map((ref) => `${path.basename(ref.file)}:${ref.range.start.line}`).sort();
      expect(references).toEqual(["app.php:10", "app.php:6", "client.php:5"]);
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges
        .filter((edge) => edge.label === "calls")
        .filter((edge) => ["run", "call"].includes(graph.nodes.get(edge.from)?.name ?? ""))
        .map((edge) => `${graph.nodes.get(edge.from)?.name}->${graph.nodes.get(edge.to)?.name}`)
        .sort();
      expect(calls).toEqual(["call->factory", "call->label", "run->Render", "run->call", "run->label"]);
      expect(
        graph.edges.some(
          (edge) =>
            edge.label === "calls" &&
            normalizeFile(graph.nodes.get(edge.to)?.file ?? "") === normalizeFile(files["decoy.php"]!),
        ),
      ).toBe(false);
      snapshots.push({ targets, references, calls });
    }
    expect(snapshots[1]).toEqual(snapshots[0]);
    expect(snapshots[2]).toEqual(snapshots[0]);
  });
});

nativeDescribe("Type-parameter receiver native parity", () => {
  it.each(TYPE_PARAMETER_RECEIVER_ROWS.map((row, position) => ({ row, position })))(
    "keeps goto, references, and graph edges on the class for $row.language row $position",
    async ({ row }) => {
      await expectTypeParameterReceiverRow(row, "off");
    },
  );
});

it("shares native C# global-using answers across navigation, references, and detailed edges", async () => {
  await withCsharpGlobalUsingFixture(async ({ root, files }) => {
    const index = await buildProjectIndex(root, { cache: "off", useNativeWorkers: true, nativeThreads: 1 });
    await expectCsharpGlobalUsingNavigation(index, files);
    await expectCsharpGlobalUsingReferences(index, files);
    await expectCsharpGlobalUsingGraph(index, files);
  });
});

import {
  expectPhpTraitCompositionGoto,
  expectPhpTraitCompositionReferences,
  expectPhpTraitCompositionGraph,
  withPhpTraitComposition,
} from "./helpers/php-trait-composition-fixture.js";
import {
  PHP_NESTED_TRAIT_PROJECT,
  PHP_UNPROVEN_TRAIT_PROJECT,
  expectPhpNestedTraitGoto,
  expectPhpNestedTraitGraph,
  expectPhpNestedTraitReferences,
  withPhpNestedTraitProject,
} from "./helpers/php-nested-trait-fixture.js";
import {
  PHP_COMPETING_CONSTANT_FILES,
  PHP_CONSTANT_FILES,
  expectPhpCompetingConstants,
  expectPhpConstantGoto,
  expectPhpConstantReferences,
} from "./helpers/php-constant-fixture.js";
import { withPhpFiles } from "./helpers/php-project-fixture.js";
import { expectPhpNestedManifestGraph, PHP_NESTED_MANIFEST_FILES } from "./helpers/php-composer-scope-fixture.js";

nativeDescribe("PHP adapted trait and abstract-requirement native parity", () => {
  it("agrees on cold and reopened constant reads and references", async () => {
    await withPhpFiles(PHP_CONSTANT_FILES, async (index, paths) => {
      await expectPhpConstantGoto(index, paths);
      await expectPhpConstantReferences(index, paths);
    });
    await withPhpFiles(PHP_COMPETING_CONSTANT_FILES, async (index, paths) => {
      await expectPhpCompetingConstants(index, paths);
    });
  });

  it("agrees on cold and reopened navigation, references, and call edges for nested and unproven traits", async () => {
    for (const project of [PHP_NESTED_TRAIT_PROJECT, PHP_UNPROVEN_TRAIT_PROJECT]) {
      await withPhpNestedTraitProject(project, async (index, files, root) => {
        await expectPhpNestedTraitGoto(project, index, files);
        await expectPhpNestedTraitReferences(project, index, files, root);
        await expectPhpNestedTraitGraph(project, index, files);
      });
    }
  });

  it("agrees on cold and reopened navigation, references, and every call and trait edge", async () => {
    await withPhpTraitComposition(async (index, files, root) => {
      await expectPhpTraitCompositionGoto(index, files);
      await expectPhpTraitCompositionReferences(index, files, root);
      await expectPhpTraitCompositionGraph(index, files);
    });
  });
});

nativeDescribe("Swift contextual native parity", () => {
  it("preserves goto, references, and call edges after reopening the disk cache", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-swift-accuracy-native-"));
    try {
      const paths = await writeFixtureFiles(root, SWIFT_ACCURACY_SOURCES);
      for (let pass = 0; pass < 2; pass += 1) {
        clearMemoryCache();
        const index = await buildProjectIndex(root, { cache: "disk", threads: 1 });
        for (const module of index.byFile.values()) expect(module.nativeOutcome).toBe("used");
        await expectSwiftAccuracyGoto(index, paths);
        await expectSwiftAccuracyReferences(index, paths);
        await expectSwiftAccuracyGraph(index, paths);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  it("keeps protocol property requirement goto and references identical after reopening the disk cache", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-swift-requirement-native-"));
    try {
      const paths = await writeFixtureFiles(root, SWIFT_REQUIREMENT_SOURCES);
      for (let pass = 0; pass < 2; pass += 1) {
        clearMemoryCache();
        const index = await buildProjectIndex(root, { cache: "disk", threads: 1 });
        for (const module of index.byFile.values()) expect(module.nativeOutcome).toBe("used");
        await expectSwiftRequirementGoto(index, paths);
        await expectSwiftRequirementReferences(index, paths);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Ruby member names, generated accessors, and writer calls", () => {
  it("keeps ? and ! names, attr_* accessors, and writer calls identical across a native disk-cache reload", async () => {
    useTypeScriptEngine("a Ruby name that a word makes");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-ruby-members-"));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-ruby-members-cache-"));
    tempDirs.push(root, cacheDir);
    const paths = await writeFixtureFiles(root, RUBY_MEMBER_SOURCES);
    const options = { cache: "disk", cacheDir, threads: 1 } as const;
    const cold = await buildProjectIndex(root, options);
    const warm = await buildProjectIndexIncremental(root, options);
    const reopened = await buildProjectIndex(root, options);
    for (const [phase, index] of [
      ["cold", cold],
      ["warm", warm],
      ["reopened", reopened],
    ] as const) {
      for (const module of index.byFile.values()) expect(module.nativeOutcome, phase).toBe("used");
      const names = index.byFile.get(fileIdentityKey(paths["gauge.rb"]!))?.locals.map((local) => local.localName);
      expect(names, phase).toEqual(expect.arrayContaining(["level", "unit", "mode", "mode=", "full?", "label="]));
      await expectRubyMemberGoto(index, paths, phase);
      await expectRubyMemberReferences(index, paths, phase);
      await expectRubyMemberCalls(index, paths, phase);
    }
  });
});

describe("Ruby generated methods outside their own class", () => {
  it("keeps owner-only visibility, locals, definition order, and typed calls identical across a native disk-cache reload", async () => {
    useTypeScriptEngine("a Ruby call on a known value");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-ruby-scope-"));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-ruby-scope-cache-"));
    tempDirs.push(root, cacheDir);
    const paths = await writeFixtureFiles(root, RUBY_SCOPE_SOURCES);
    const options = { cache: "disk", cacheDir, threads: 1 } as const;
    const cold = await buildProjectIndex(root, options);
    const warm = await buildProjectIndexIncremental(root, options);
    const reopened = await buildProjectIndex(root, options);
    for (const [phase, index] of [
      ["cold", cold],
      ["warm", warm],
      ["reopened", reopened],
    ] as const) {
      for (const module of index.byFile.values()) expect(module.nativeOutcome, phase).toBe("used");
      await expectRubyScopeGoto(index, paths, phase);
      await expectRubyScopeReferences(index, paths, phase);
      await expectRubyScopeCalls(index, paths, phase);
    }
  });
});

describe("Ruby suffixed names used from a file that does not require the declaring file", () => {
  it("keeps ?, !, and = references and call edges across a native disk-cache reload", async () => {
    useTypeScriptEngine("a Ruby name that a word makes");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-ruby-suffix-"));
    const cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-native-ruby-suffix-cache-"));
    tempDirs.push(root, cacheDir);
    const paths = await writeFixtureFiles(root, RUBY_SUFFIX_SOURCES);
    const options = { cache: "disk", cacheDir, threads: 1 } as const;
    const cold = await buildProjectIndex(root, options);
    const warm = await buildProjectIndexIncremental(root, options);
    const reopened = await buildProjectIndex(root, options);
    for (const [phase, index] of [
      ["cold", cold],
      ["warm", warm],
      ["reopened", reopened],
    ] as const) {
      await expectRubySuffixCoverage(index, paths, phase);
    }
  });
});
