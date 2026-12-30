import {
  MEMBER_SELECTOR_FIXTURES,
  MEMBER_SELECTOR_CONTROLS,
  RUST_QUALIFIED_ITEM_FIXTURE,
  RUST_NAMESPACE_COLLISION_FIXTURE,
  RUST_RETURN_RECORD_FIXTURE,
  expectMemberSelectorReferences,
  withMemberSelectorFixture,
} from "./helpers/member-selector-fixture.js";
import { byEngine, RUST_ENGINE, useTypeScriptEngine } from "./helpers/engine.js";
import { expectRustSuperReferences, RUST_PARENT_PATHS, rustSuperSources } from "./helpers/rust-super-import-fixture.js";
import {
  RUST_BLOCK_PARENT_GLOB_SOURCES,
  RUST_INLINE_IMPORT_SOURCES,
  RUST_SCOPED_TYPE_SOURCES,
} from "./helpers/rust-inline-module-fixture.js";
import { BATCH3_CASES } from "./helpers/header-parameter-fixture.js";
import {
  eachIndexMode,
  expectGoto,
  expectReferences,
  placeOf,
  withBatch3Fixture,
} from "./helpers/csharp-java-batch3-fixture.js";
import { cppCells } from "./call-form-matrix/languages/cpp.js";
import { coldSnapshot, requestAt, siteOf, snapshotOf } from "./helpers/warm-builds.js";
import { expectReferenceDoubt, referenceDoubtSite } from "./helpers/coverage-witness.js";
import { expectPythonSignatureReferences, PYTHON_SIGNATURE_SOURCES } from "./helpers/python-signature-fixture.js";
import { expectPythonAttributeReferences } from "./helpers/python-attribute-fixture.js";
import {
  GO_PACKAGE_QUALIFIER_SOURCES,
  expectGoPackageQualifierReferences,
} from "./helpers/go-package-qualifier-fixture.js";
import { GO_TYPE_REFERENCE_SOURCES, expectGoResultTypeReferences } from "./helpers/go-type-reference-fixture.js";
import {
  GO_LITERAL_KEY_SOURCES,
  expectGoLiteralKeyReferences,
  expectUnprovenGoBuildTagCounterparts,
  expectUnprovenGoLiteralKeys,
} from "./helpers/go-literal-key-fixture.js";
import {
  GO_BUILD_TAG_CALLABLE_SOURCES,
  expectGoBuildTagCallableReferences,
  expectGoPairedMethodWithUnprovenUse,
  expectUnprovenGoCallableCounterparts,
} from "./helpers/go-build-tag-callable-fixture.js";
import {
  GO_CROSS_PACKAGE_PROMOTION_SOURCES,
  expectGoCrossPackagePromotionReferences,
  expectGoFieldSkipsOwnerOnlyImporters,
} from "./helpers/go-cross-package-promotion-fixture.js";
import {
  GO_INTERFACE_METHOD_SOURCES,
  expectGoInterfaceMethodReferences,
} from "./helpers/go-interface-method-fixture.js";
import { GO_RECEIVER_OWNER_SOURCES, expectGoReceiverOwnerReferences } from "./helpers/go-receiver-owner-fixture.js";
import {
  GO_WRITTEN_RECEIVER_SOURCES,
  expectGoWrittenReceiverReferences,
} from "./helpers/go-written-receiver-fixture.js";
import {
  GO_PROMOTED_CALL,
  GO_PROMOTED_IMPORT_CALL,
  GO_PROMOTED_METHOD,
  GO_PROMOTION_UNREADABLE_SOURCES,
} from "./helpers/go-promotion-readability-fixture.js";
import {
  expectRustWrittenReceiverReferences,
  withRustWrittenReceiverFixture,
} from "./helpers/rust-written-receiver-fixture.js";
import {
  expectKeywordArgumentReferences,
  KEYWORD_ARGUMENT_FIXTURES,
  withKeywordArgumentProject,
} from "./helpers/keyword-argument-fixture.js";
import { previewRenameInSnapshot } from "../src/agent/rename-preview.js";
import {
  headerCallableFixture,
  namespaceHeaderCallableSites,
  namespaceHeaderCallableSources,
} from "./helpers/header-callable-fixture.js";
import { cFamilyHeaders, elaboratedTagFixture } from "./helpers/c-family-elaborated-tags.js";
import {
  expectTypeScriptSplitMethods,
  typescriptSplitMethodSources,
} from "./helpers/typescript-split-method-fixture.js";
import {
  TYPESCRIPT_MEMBER_CALL_CASES,
  TYPESCRIPT_MEMBER_CALL_SOURCES,
} from "./helpers/typescript-member-calls-fixture.js";
import {
  parameterPropertyReferenceFixture,
  DECOY_SAVE,
  PARAMETER_PROPERTY,
  PARAMETER_PROPERTY_CALLS,
  PARAMETER_PROPERTY_SOURCES,
  PARAMETER_PROPERTY_USES,
  REPO_SAVE,
} from "./helpers/typescript-parameter-properties-fixture.js";
import {
  exportAssignmentReceiverFixture,
  COUNT,
  COUNT_USE,
  INTERFACE_PROPERTY_SOURCES,
  OTHER_SKU,
  OTHER_SKU_USE,
  SKU,
  SKU_USES,
} from "./helpers/typescript-interface-properties-fixture.js";
import {
  expectCsharpGlobalUsingReferences,
  withCsharpGlobalUsingFixture,
} from "./helpers/csharp-global-using-fixture.js";
import { PYTHON_DECORATED_CASES, PYTHON_DECORATED_SOURCES } from "./helpers/python-decorated-definition-fixture.js";
import {
  PYTHON_MODULE_EXPORT_CASES,
  PYTHON_MODULE_EXPORT_SOURCES,
  PYTHON_MODULE_REBIND_SOURCES,
  pythonModuleRebindSites,
} from "./helpers/python-module-export-fixture.js";
import {
  PYTHON_FORWARD_DECLARATION,
  PYTHON_FORWARD_REFERENCES,
  PYTHON_FORWARD_SOURCES,
} from "./helpers/python-forward-closure-fixture.js";
import { pythonConditionalClosure, PYTHON_CONDITIONAL_CLOSURES } from "./helpers/python-conditional-closure-fixture.js";
import { pythonReboundClosure } from "./helpers/python-rebound-closure-fixture.js";
import { describe, it, expect, vi } from "vitest";
import path from "node:path";
import os from "node:os";
import fsp from "node:fs/promises";
import * as indexer from "../src/indexer.js";
import * as scopeModule from "../src/indexer/scope.js";
import * as navigationReferences from "../src/indexer/navigation-references.js";
import {
  buildIndexedCandidateCoverage,
  describeReferenceStrategies,
  getCachedReferenceCandidateFiles,
  REFERENCE_COVERAGE_REASON_ORDER,
} from "../src/indexer/navigation-references.js";
import { findRenameReferences, findUsageReferences } from "../src/indexer/navigation.js";
import { memberLookupDeps } from "../src/indexer/navigation-goto.js";
import {
  buildProjectIndex,
  findReferences,
  goToDefinition,
  symbolId,
  type FindReferencesResult,
  type ProjectIndex,
} from "../src/index.js";
import { buildProjectIndexFromFiles } from "../src/indexer/build-index.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { isOptionalSyntaxProjectionLimit } from "../src/indexer/build-cache/module-cache.js";
import { resolveExport } from "../src/indexer/navigation-resolve.js";
import { buildSymbolGraphDetailed } from "../src/graphs.js";
import { cachedParsedContextForIndexSync, ensureParsedContextForIndex } from "../src/indexer/parsed-cache.js";
import { createReferenceLookupCache } from "../src/impact/reference-cache.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { UNPROBEABLE_IDENTIFIER_BLOOM_TOKEN } from "../src/util/identifiers.js";
import {
  __resetNativeTreeSitterBindingForTests,
  __setNativeTreeSitterBindingForTests,
} from "../src/native/tree-sitter-native.js";
import { loadBinding } from "../src/native/runtime.js";
import {
  createTestIndex,
  createTestIndexFromFiles,
  testFindReferences,
  createTestIndexFromPath,
  type ReferenceLocation,
} from "./test-utils.js";
import {
  KOTLIN_UNICODE_FILES,
  KOTLIN_UNICODE_LINES,
  KOTLIN_UNICODE_NAMES,
  KOTLIN_UNICODE_SOURCES,
} from "./helpers/kotlin-unicode-fixture.js";
import {
  KOTLIN_QUOTED_BOUNDARY_FILES,
  KOTLIN_QUOTED_BOUNDARY_LINES,
  KOTLIN_QUOTED_BOUNDARY_SOURCES,
  KOTLIN_QUOTED_FILES,
  KOTLIN_QUOTED_LINES,
  KOTLIN_QUOTED_SOURCES,
  KOTLIN_QUOTED_SCOPE_FILES,
  KOTLIN_QUOTED_SCOPE_LINES,
  KOTLIN_QUOTED_SCOPE_SOURCES,
} from "./helpers/kotlin-quoted-fixture.js";
import { columnOf as columnInLines, writeFixtureFiles } from "./languages/callable-consumer-fixtures.js";
import {
  expectSwiftAccuracyReferences,
  expectSwiftRequirementReferences,
  SWIFT_ACCURACY_SOURCES,
  SWIFT_REQUIREMENT_SOURCES,
} from "./helpers/swift-accuracy-fixture.js";
import { JVM_PACKAGE_IMPORT_CASES, JVM_PACKAGE_IMPORT_SOURCES } from "./helpers/jvm-package-import-fixture.js";
import { expectKotlinSecondaryConstructorSuperReferences } from "./helpers/kotlin-secondary-constructor-fixture.js";
import { KOTLIN_DEFAULT_PACKAGE_SOURCES } from "./helpers/kotlin-default-package-fixture.js";
import { KOTLIN_EXTENSION_RECEIVER_SOURCES } from "./helpers/kotlin-extension-receiver-fixture.js";
import {
  JVM_QUALIFIED_REVIEW_CASES,
  JVM_VALUE_SHADOW_CASES,
  QUALIFIED_TYPE_CASES,
} from "./helpers/qualified-type-import-fixture.js";
import {
  jvmIncompleteWildcardSources,
  JVM_INCOMPLETE_WILDCARD_REFERENCES,
} from "./helpers/jvm-incomplete-wildcard-fixture.js";
import {
  CSHARP_ALIAS_SHADOW_FILES,
  CSHARP_ALIAS_SHADOW_SITES,
  CSHARP_ALIAS_TYPE_FORMS,
  csharpAliasTypeFixture,
} from "./helpers/csharp-alias-shadow-fixture.js";
import {
  CSHARP_INHERITED_ALIAS_CASES,
  CSHARP_INHERITED_ALIAS_CALL_CASES,
  CSHARP_INHERITED_TYPE_CASES,
} from "./helpers/csharp-inherited-alias-fixture.js";
import {
  expectInheritedAliasReferences,
  expectInheritedAliasCallConsumers,
  expectInheritedTypeConsumers,
} from "./helpers/csharp-inherited-alias-assertions.js";
import { CSHARP_DOTTED_USING_CASES, expectDottedUsingReferences } from "./helpers/csharp-dotted-using-fixture.js";
import {
  CSHARP_INSTANTIATED_RECEIVER_SCOPES,
  csharpInstantiatedReceiverFixture,
  expectInstantiatedReceiverReferences,
} from "./helpers/csharp-instantiated-receiver-fixture.js";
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
  expectRubyMemberReferences,
  expectRubySuffixCoverage,
} from "./helpers/ruby-member-names-fixture.js";
import { RUBY_SCOPE_SOURCES, expectRubyScopeReferences } from "./helpers/ruby-generated-scope-fixture.js";
import {
  PHP_PATH_IMPORT_FORMS,
  PHP_PATH_MAPPINGS,
  phpPathFallbackFixture,
} from "./helpers/php-path-fallback-fixture.js";
import { PHP_ACCURACY_LINES, PHP_ACCURACY_SOURCES } from "./helpers/php-accuracy-fixture.js";
import {
  PHP_NESTED_TRAIT_PROJECT,
  PHP_UNPROVEN_TRAIT_PROJECT,
  expectPhpNestedTraitReferences,
  withPhpNestedTraitProject,
} from "./helpers/php-nested-trait-fixture.js";
import {
  PHP_COMPETING_CONSTANT_FILES,
  PHP_CONSTANT_FILES,
  expectPhpCompetingConstants,
  expectPhpConstantReferences,
} from "./helpers/php-constant-fixture.js";
import { withPhpFiles } from "./helpers/php-project-fixture.js";
import { expectPhpNestedManifestReferences, PHP_NESTED_MANIFEST_FILES } from "./helpers/php-composer-scope-fixture.js";
import {
  expectPhpInheritedImplementationReferences,
  PHP_INHERITED_IMPLEMENTATION_VARIANTS,
  phpInheritedImplementationSources,
} from "./helpers/php-inherited-implementation-fixture.js";
import {
  expectPhpQualifiedReferences,
  expectPhpUnindexedRootedExceptionReferences,
  PHP_QUALIFIED_NAME_CASES,
  PHP_QUALIFIED_NAME_FILES,
} from "./helpers/php-qualified-name-fixture.js";
import {
  CSHARP_SCOPE_READ_FILES,
  CSHARP_SCOPE_READ_LINES,
  KOTLIN_TYPE_PARAMETER_FILES,
  KOTLIN_TYPE_VALUE_FILES,
  KOTLIN_TYPE_VALUE_TYPE_LINES,
} from "./helpers/scope-binding-read-fixtures.js";
import { PYTHON_DOTTED_IMPORT_FILES } from "./helpers/python-dotted-import-fixture.js";
import {
  PYTHON_SRC_DECLARATION,
  PYTHON_SRC_DIRECT,
  PYTHON_SRC_INSIDE_FILES,
  PYTHON_SRC_INSIDE_USES,
  PYTHON_SRC_LAYOUT_FILES,
  PYTHON_SRC_NESTED,
  PYTHON_SRC_USE,
} from "./helpers/python-src-layout-fixture.js";
import { QUALIFIED_BASE_FIXTURES, positionOf } from "./helpers/qualified-base-fixture.js";
import {
  expectKotlinReceiverReview,
  KOTLIN_RECEIVER_REVIEW_SOURCES,
} from "./helpers/kotlin-receiver-review-fixture.js";
import {
  expectInheritedMethodSafety,
  INHERITED_METHOD_LANGUAGES,
  INHERITED_METHOD_SOURCES,
} from "./helpers/inherited-method-rename-fixture.js";

it.each(INHERITED_METHOD_LANGUAGES)(
  "reports partial %s inherited method references without adding sites",
  async (language) => {
    useTypeScriptEngine("an override in Java or Kotlin", /java|kt/);
    await withBatch3Fixture("cg-inherited-method-refs-", INHERITED_METHOD_SOURCES[language], async (fixture) => {
      const index = await buildProjectIndex(fixture.root, { cache: "off", threads: 1 });
      await expectInheritedMethodSafety(fixture, index, language);
    });
  },
);

describe("declaration header reference namespaces", () => {
  it.each(["ts", "tsx"] as const)(
    "keeps cross-file %s split-method references separate from inherited decoys",
    async (extension) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-split-method-refs-"));
      try {
        const files = await writeFixtureFiles(root, typescriptSplitMethodSources(extension));
        const index = await createTestIndexFromFiles(root, Object.values(files));
        await expectTypeScriptSplitMethods(index, root, extension);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("keeps TypeScript references to generic base methods, class fields, and interface methods separate", async () => {
    await withBatch3Fixture("cg-ts-member-call-refs-", TYPESCRIPT_MEMBER_CALL_SOURCES, async (fixture) => {
      const index = await createTestIndexFromFiles(fixture.root, Object.values(fixture.files));
      const [inherited, decoy, concrete, contract, module, inheritedLocal] = TYPESCRIPT_MEMBER_CALL_CASES;
      await expectReferences(
        fixture,
        index,
        inherited.target,
        [inherited.target, inherited.use, inheritedLocal.use],
        "complete",
      );
      await expectReferences(fixture, index, decoy.target, [decoy.target, decoy.use], "complete");
      await expectReferences(fixture, index, concrete.target, [concrete.target, concrete.use, module.use], "complete");
      await expectReferences(fixture, index, contract.target, [contract.target, contract.use], "complete");
    });
  });

  it("joins TypeScript parameter and property references without joining their same-name decoys", async () => {
    await withBatch3Fixture("cg-ts-parameter-property-refs-", PARAMETER_PROPERTY_SOURCES, async (fixture) => {
      const index = await createTestIndexFromFiles(fixture.root, Object.values(fixture.files));
      await expectReferences(
        fixture,
        index,
        PARAMETER_PROPERTY,
        [PARAMETER_PROPERTY, ...PARAMETER_PROPERTY_USES],
        byEngine("an implemented interface", "partial", "complete"),
      );
      const shadow = { file: "shadow.ts", line: 4, token: "repo" };
      const ofShadow = byEngine("an implemented interface", "partial", "complete");
      await expectReferences(fixture, index, shadow, [shadow, { ...shadow, line: 5 }], ofShadow);
      for (const target of [REPO_SAVE, DECOY_SAVE]) {
        const uses = PARAMETER_PROPERTY_CALLS.filter((call) => call.target === target).map((call) => call.use);
        await expectReferences(fixture, index, target, [target, ...uses], "complete");
      }
    });
  });

  it("includes TSX parameter properties on a receiver with a written type", async () => {
    const { sources, declaration, uses } = parameterPropertyReferenceFixture("tsx", false);
    await withBatch3Fixture("cg-tsx-parameter-property-refs-", sources, async (fixture) => {
      const index = await createTestIndexFromFiles(fixture.root, Object.values(fixture.files));
      await expectReferences(fixture, index, declaration, [declaration, ...uses], "complete");
    });
  });

  it.each([
    ["a global Error base", "", "Error", false, "complete"],
    ["an external package base", 'import { Base } from "external-pkg";', "Base", false, "complete"],
    ["a qualified external base", 'import * as pkg from "external-pkg";', "pkg.Base", false, "complete"],
    ["a missing project import", 'import { Base } from "./missing";', "Base", false, "partial"],
    ["a missing path mapping", 'import { Base } from "@project/missing";', "Base", true, "partial"],
  ] as const)("separates TypeScript field owners with %s", async (_form, importLine, base, mapped, coverage) => {
    const sources = {
      "host.ts": [
        "export class Host {",
        "  constructor(readonly repo = 1) {}",
        "  read() { return this.repo; }",
        "}",
      ].join("\n"),
      "other.ts": [
        importLine,
        `export class Other extends ${base} {`,
        "  repo = 2;",
        "  read() { return this.repo; }",
        "}",
      ].join("\n"),
      ...(mapped ? { "tsconfig.json": '{"compilerOptions":{"paths":{"@project/*":["./src/*"]}}}' } : {}),
    };
    await withBatch3Fixture("cg-ts-field-base-proof-", sources, async (fixture) => {
      const index = await createTestIndexFromFiles(fixture.root, [
        fixture.files["host.ts"]!,
        fixture.files["other.ts"]!,
      ]);
      const host = { file: "host.ts", line: 2, token: "repo" };
      const other = { file: "other.ts", line: 3, token: "repo" };
      const known = byEngine("a base of an outside module", coverage, "complete");
      await expectReferences(fixture, index, host, [host, { ...host, line: 3 }], known);
      await expectReferences(fixture, index, other, [other, { ...other, line: 4 }], known);
    });
  });

  it.each(["class", "interface"] as const)("finds references through an import-equals TypeScript %s", async (owner) => {
    const { sources, property, uses } = exportAssignmentReceiverFixture("ts", owner);
    await withBatch3Fixture("cg-ts-export-assignment-refs-", sources, async (fixture) => {
      const index = await createTestIndexFromFiles(fixture.root, Object.values(fixture.files));
      const isPartial = owner === "interface" && byEngine("an implemented interface", true, false);
      await expectReferences(fixture, index, property, [property, ...uses], isPartial ? "partial" : "complete");
    });
  });

  it("collects proven TypeScript property sites without treating structural candidates as their references", async () => {
    await withBatch3Fixture("cg-ts-interface-refs-", INTERFACE_PROPERTY_SOURCES, async (fixture) => {
      const index = await createTestIndexFromFiles(fixture.root, Object.values(fixture.files));
      const byType = (lines: number[]) => lines.map((line) => ({ file: "uses.tsx", line, token: "sku" }));
      const known = byType(byEngine("a member behind a known type", [], [6, 13, 31, 40]));
      await expectReferences(fixture, index, SKU, [SKU, ...SKU_USES, ...known], "partial");
      const ofOther = byType(byEngine("a member behind a known type", [], [13, 31]));
      await expectReferences(fixture, index, OTHER_SKU, [OTHER_SKU, OTHER_SKU_USE, ...ofOther], "partial");
      const ofCount = byEngine("an implemented interface", "partial", "complete");
      await expectReferences(fixture, index, COUNT, [COUNT, COUNT_USE], ofCount);
      const references = await findReferences(
        index,
        { file: fixture.files[SKU.file]!, ...placeOf(fixture.sources, SKU) },
        { context: "block" },
      );
      expect(references.status).toBe("ok");
      if (references.status !== "ok") return;
      const consumers = references.references.filter((reference) => reference.file === fixture.files["uses.tsx"]);
      expect(consumers.find((reference) => reference.range.start.line === 3)?.context).toContain("function render");
      expect(consumers.find((reference) => reference.range.start.line === 29)?.context).toContain("function crossFile");
    });
  });

  it("does not export an interface property name through export star, unlike a same-named real export", async () => {
    // A module with no exports of its own star-exports its locals, so member names must be filtered there.
    const sources = {
      "shapes.ts":
        "export {};\ninterface Line { sku: string; label: string; }\nfunction read(line: Line) { return line.sku; }\n",
      "real.ts": "export const sku = 1;\n",
      "barrel.ts": 'export * from "./shapes";\nexport * from "./real";\n',
      "use.ts": 'import { sku, label } from "./barrel";\nexport const all = [sku, label];\n',
      "page.html": '<script type="module" src="./shapes.ts"></script>\n',
    };
    await withBatch3Fixture("cg-ts-star-export-member-", sources, async (fixture) => {
      const index = await createTestIndexFromFiles(fixture.root, Object.values(fixture.files));
      const real = { file: "real.ts", line: 1, token: "sku" };
      for (const line of [1, 2]) {
        await expectGoto(fixture, index, { file: "use.ts", line, token: "sku" }, real);
        await expectGoto(fixture, index, { file: "use.ts", line, token: "label" }, "not_found");
      }
      const property = { file: "shapes.ts", line: 2, token: "sku" };
      const read = { file: "shapes.ts", line: 3, token: "sku" };
      await expectReferences(fixture, index, property, [property, read], "complete");
      const use = (line: number) => ({ file: "use.ts", line, token: "sku" });
      await expectReferences(fixture, index, real, [real, use(1), use(2)], "complete");
      // A star binding that reaches the module through its locals expands to the same names.
      const page = index.byFile.get(fileIdentityKey(fixture.files["page.html"]!));
      const expanded = page?.imports.flatMap((binding) => (binding.kind === "named" ? [binding.local] : []));
      expect(expanded).toEqual(expect.arrayContaining(["Line", "read"]));
      expect(expanded).not.toEqual(expect.arrayContaining(["sku"]));
      expect(expanded).not.toEqual(expect.arrayContaining(["label"]));
    });
  });

  it.each(["absent", "stockCode"])("uses the property spelling to bound parse-error coverage (%s)", async (token) => {
    const sources = {
      "line.ts": "export interface Line { stockCode: string; }",
      "read.ts": 'import type { Line } from "./line";\nexport function read(line: Line) { return line.stockCode; }',
      "broken.ts": `export const broken = <${token};`,
    };
    await withBatch3Fixture("cg-ts-interface-parse-coverage-", sources, async (fixture) => {
      const index = await createTestIndexFromFiles(fixture.root, Object.values(fixture.files));
      const target = { file: "line.ts", line: 1, token: "stockCode" };
      const use = { file: "read.ts", line: 2, token: "stockCode" };
      await expectReferences(fixture, index, target, [target, use], token === "stockCode" ? "partial" : "complete");
    });
  });

  it.each([
    ["an imported owner", "export ", 'import type { Line } from "./line";\n', "partial"],
    ["a global owner", "", "", "partial"],
    ["an unrelated module", "export ", "", "complete"],
  ] as const)("checks a string key only within reach of %s", async (_label, exported, keyImport, coverage) => {
    const sources = {
      "line.ts": `${exported}interface Line { sku: string; }\nfunction read(line: Line) { return line.sku; }`,
      "key.ts": `${keyImport}export const key = "sku";`,
    };
    await withBatch3Fixture("cg-ts-interface-string-key-", sources, async (fixture) => {
      const index = await createTestIndexFromFiles(fixture.root, Object.values(fixture.files));
      const target = { file: "line.ts", line: 1, token: "sku" };
      const listed = byEngine("a string with the name", coverage, "complete");
      await expectReferences(fixture, index, target, [target, { ...target, line: 2 }], listed);
    });
  });

  it("keeps TypeScript literal key coverage after class-member lookups on the same index", async () => {
    const sources = {
      "line.ts": "export interface Line { sku: string; }\nexport class Model { code = 1; }",
      "read.ts": [
        'import { Model, type Line } from "./line";',
        "export function read(model: Model) { return model.code; }",
        "export function key(_line: Line) { return 'sku'; }",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-ts-property-literal-after-field-", sources, async (fixture) => {
      const index = await createTestIndexFromFiles(fixture.root, Object.values(fixture.files));
      const code = { file: "line.ts", line: 2, token: "code" };
      const usage = { file: "read.ts", line: 2, token: "code" };
      for (let query = 0; query < 2; query++) {
        await expectReferences(fixture, index, code, [code, usage], "complete");
      }
      const sku = { file: "line.ts", line: 1, token: "sku" };
      await expectReferences(fixture, index, sku, [sku], byEngine("a string with the name", "partial", "complete"));
      await expectReferences(fixture, index, code, [code, usage], "complete");
    });
  });

  it("excludes Kotlin accessor decoys and keeps factory-named receiver references", async () => {
    useTypeScriptEngine("a receiver in Kotlin");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-receiver-review-refs-"));
    try {
      const files = await writeFixtureFiles(root, KOTLIN_RECEIVER_REVIEW_SOURCES);
      await expectKotlinReceiverReview(await indexer.buildProjectIndex(root, { cache: "off" }), files);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("excludes Kotlin extension receiver calls from same-file lexical decoy references", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-extension-refs-"));
    try {
      const files = await writeFixtureFiles(root, KOTLIN_EXTENSION_RECEIVER_SOURCES);
      const index = await indexer.buildProjectIndex(root, { cache: "off" });
      for (const [file, line, column, expected] of [
        ["model/Box.kt", 3, 9, [4, 8]],
        ["app/Use.kt", 3, 5, [3]],
        ["app/Use.kt", 6, 9, [6]],
        ["app/Extensions.kt", 3, 9, [9, 11]],
        ["other/Extensions.kt", 3, 9, []],
      ] as const) {
        const result = await findReferences(index, { file: files[file]!, line, column });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.referenceCoverage.state).toBe("complete");
          expect(
            result.references.filter((site) => site.file === files["app/Use.kt"]).map((site) => site.range.start.line),
          ).toEqual(expected);
        }
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("includes C# default and constant-pattern reads without expired scope or alias matches", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-header-refs-"));
    try {
      const files = await writeFixtureFiles(root, CSHARP_SCOPE_READ_FILES);
      const index = await indexer.buildProjectIndex(root, { cache: "off" });
      for (const [target, declaration, token, expected] of [
        ["Second.cs", 1, "Ping", [8, 12]],
        ["Second.cs", 1, "Run", [18, 22, 26]],
        ["Use.cs", 3, "K", [3, 14, 14]],
        ["Use.cs", 4, "Match", [4, 15]],
      ] as const) {
        const source = CSHARP_SCOPE_READ_FILES[target].split("\n")[declaration - 1]!;
        const result = await indexer.findReferences(index, {
          file: files[target]!,
          line: declaration,
          column: source.indexOf(token) + 1,
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          if (token === "Run") {
            expect(result.referenceCoverage).toEqual({
              scope: "indexed_candidates",
              state: "partial",
              reasons: ["strategy_unavailable"],
              affectedFiles: [files["Use.cs"]],
            });
          } else {
            expect(result.referenceCoverage.state).toBe("complete");
          }
          expect(
            result.references.filter((site) => site.file === files["Use.cs"]).map((site) => site.range.start.line),
          ).toEqual(expected);
          expect(result.references.some((site) => site.file === files["Decoy.cs"])).toBe(false);
        }
      }
      const catchReferences = await indexer.findReferences(index, {
        file: files["Use.cs"]!,
        line: 7,
        column: columnInLines(CSHARP_SCOPE_READ_LINES, 7, "B"),
      });
      expect(catchReferences.status).toBe("ok");
      if (catchReferences.status === "ok") {
        expect(catchReferences.referenceCoverage.state).toBe("complete");
        expect(catchReferences.references.map((site) => site.range.start.line)).toEqual([7, 7, 7]);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("includes Kotlin user types but excludes same-named parameter and local expression uses", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-type-value-refs-"));
    try {
      const files = await writeFixtureFiles(root, KOTLIN_TYPE_VALUE_FILES);
      const index = await indexer.buildProjectIndex(root, { cache: "off" });
      const result = await indexer.findReferences(index, { file: files["Api.kt"]!, line: 2, column: 7 });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.referenceCoverage.state).toBe("complete");
        expect(
          result.references.filter((site) => site.file === files["Use.kt"]).map((site) => site.range.start.line),
        ).toEqual([2, ...KOTLIN_TYPE_VALUE_TYPE_LINES]);
        expect(result.references.some((site) => site.file === files["Decoy.kt"])).toBe(false);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps Kotlin type-parameter uses out of a same-named import alias and attaches them to the parameter", async () => {
    useTypeScriptEngine("a receiver in Kotlin");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-type-parameter-refs-"));
    try {
      const files = await writeFixtureFiles(root, KOTLIN_TYPE_PARAMETER_FILES);
      const index = await indexer.buildProjectIndex(root, { cache: "off" });
      const widget = await indexer.findReferences(index, { file: files["Api.kt"]!, line: 2, column: 7 });
      expect(widget.status).toBe("ok");
      if (widget.status === "ok") {
        expect(widget.referenceCoverage.state).toBe("complete");
        const linesIn = (file: string): number[] =>
          widget.references.filter((site) => site.file === files[file]).map((site) => site.range.start.line);
        expect(linesIn("Use.kt")).toEqual([2, 2]);
        expect(linesIn("Alias.kt")).toEqual([2, 2, 3, 3]);
      }
      for (const [file, line, expectedLines] of [
        ["Use.kt", 3, [3, 3, 3]],
        ["Use.kt", 4, [4, 4, 5]],
        ["Use.kt", 6, [6, 6, 6]],
        ["Plain.kt", 2, [2, 2, 2]],
        ["Plain.kt", 3, [3, 3, 4]],
      ] as const) {
        const source = KOTLIN_TYPE_PARAMETER_FILES[file].split("\n")[line - 1]!;
        const result = await indexer.findReferences(index, {
          file: files[file]!,
          line,
          column: source.search(/\bT\b/) + 1,
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.references.map((site) => site.range.start.line).sort((a, b) => a - b)).toEqual(expectedLines);
          expect(result.references.every((site) => site.file === files[file])).toBe(true);
        }
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

function expectReferenceAt(result: Awaited<ReturnType<typeof testFindReferences>>, file: string, line: number): void {
  if (result.status !== "ok") {
    return;
  }
  expect(result.references.some((reference) => reference.file === file && reference.range.start.line === line)).toBe(
    true,
  );
}

function tokenColumn(line: string, token: string, occurrence = 0): number {
  let fromIndex = 0;
  for (let index = 0; index <= occurrence; index += 1) {
    const found = line.indexOf(token, fromIndex);
    if (found < 0) {
      throw new Error(`Expected token ${token} in ${line}`);
    }
    if (index === occurrence) return found + 1;
    fromIndex = found + token.length;
  }
  throw new Error(`Expected token ${token} in ${line}`);
}

function uniqueReferenceSiteCount(result: Awaited<ReturnType<typeof testFindReferences>>): number {
  if (result.status !== "ok") return 0;
  return new Set(
    result.references.map(
      (reference) =>
        `${reference.file}:${reference.range.start.line}:${reference.range.start.column}:${reference.range.start.index}:${reference.range.end.line}:${reference.range.end.column}:${reference.range.end.index}`,
    ),
  ).size;
}

function findReferenceSite(
  result: Awaited<ReturnType<typeof testFindReferences>>,
  file: string,
  line: number,
  column: number,
) {
  if (result.status !== "ok") return undefined;
  return result.references.find(
    (reference) =>
      reference.file === file && reference.range.start.line === line && reference.range.start.column === column,
  );
}

function markCandidateParserDegraded(index: indexer.ProjectIndex, file: string): void {
  const native = index.buildReport?.backend?.native ?? {
    available: false,
    enabled: false,
    supportedLanguageIds: [],
    filesUsed: 0,
    filesFellBack: 0,
    fallbackReasons: { unavailable: 0, unsupportedLanguage: 0, queryFailure: 0, sourceTooLarge: 0 },
    byLanguage: {},
    errors: [],
  };
  index.buildReport = {
    timings: index.buildReport?.timings ?? {},
    ...index.buildReport,
    backend: {
      native,
      parser: {
        total: 1,
        byLanguage: { typescript: 1 },
        files: [{ file, languageId: "typescript" }],
      },
    },
  };
}

describe("Find References", () => {
  it.each(RUST_PARENT_PATHS)("keeps references to Rust super imports from %s separate from decoys", async (parent) => {
    await withBatch3Fixture("cg-rust-super-refs-", rustSuperSources("named", parent), (fixture) =>
      eachIndexMode(fixture, (index) => expectRustSuperReferences(fixture, index, parent)),
    );
  });

  it("lists a type path through a module that an inline Rust module imports", async () => {
    const sources = {
      "Cargo.toml": '[package]\nname = "paths"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [
        "mod shapes; mod other; mod deep;",
        "mod inner {",
        "    use crate::{deep::colors::{self}, shapes};",
        "    struct Holder { shape: shapes::Shape, color: colors::Color }",
        "}",
        "mod unrelated {",
        "    use crate::other as shapes;",
        "    struct Holder { shape: shapes::Shape }",
        "}",
        "",
      ].join("\n"),
      "src/shapes.rs": "pub struct Shape;\n",
      "src/other.rs": "pub struct Shape;\n",
      "src/deep.rs": "pub mod colors;\n",
      "src/deep/colors.rs": "pub struct Color;\n",
    };
    await withBatch3Fixture("cg-rust-inner-type-path-", sources, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        for (const at of [
          { file: "src/shapes.rs", line: 1, token: "Shape" },
          { file: "src/deep/colors.rs", line: 1, token: "Color" },
        ]) {
          const coverage = at.token === "Shape" ? { ...at, file: "src/lib.rs", line: 8 } : "complete";
          await expectReferences(fixture, index, at, [at, { ...at, file: "src/lib.rs", line: 4 }], coverage);
        }
      }),
    );
  });

  it("keeps Rust inline and outer import reference lists separate", async () => {
    await withBatch3Fixture("cg-rust-inline-import-refs-", RUST_INLINE_IMPORT_SOURCES, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const use = { file: "src/lib.rs", token: "act" };
        const inner = { ...use, file: "src/tools.rs", line: 1 };
        const outer = { ...use, file: "src/decoy.rs", line: 1 };
        const doubt = { ...use, line: 6 };
        await expectReferences(fixture, index, inner, [inner, { ...use, line: 4 }, { ...use, line: 5 }], doubt);
        await expectReferences(
          fixture,
          index,
          outer,
          [outer, ...[1, 2, 11, 13].map((line) => ({ ...use, line }))],
          doubt,
        );
      }),
    );
  });

  it("lists only in-block Rust parent glob uses on the parent declaration", async () => {
    await withBatch3Fixture("cg-rust-block-super-refs-", RUST_BLOCK_PARENT_GLOB_SOURCES, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const parent = { file: "src/lib.rs", line: 1, token: "helper" };
        await expectReferences(fixture, index, parent, [parent, { ...parent, line: 6 }], { ...parent, line: 7 });
      }),
    );
  });

  it("finds the Rust module qualifier after a grouped self import", async () => {
    await withBatch3Fixture("cg-rust-grouped-module-refs-", RUST_SCOPED_TYPE_SOURCES, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const use = { file: "src/lib.rs", line: 5, token: "data", nth: 2 };
        const module = { ...use, line: 1, nth: 1 };
        await expectGoto(fixture, index, use, module);
        const { line, column } = placeOf(fixture.sources, module);
        const answer = await findReferences(index, { file: fixture.files[module.file]!, line, column });
        expect(answer.status).toBe("ok");
        if (answer.status !== "ok") return;
        const positions = answer.references.map(({ file, range }) => ({
          file: fileIdentityKey(file),
          line: range.start.line,
          column: range.start.column,
        }));
        expect(positions).toContainEqual({
          file: fileIdentityKey(fixture.files[use.file]!),
          ...placeOf(fixture.sources, use),
        });
      }),
    );
  });

  it("keeps Rust value and module reference lists complete and separate", async () => {
    await withMemberSelectorFixture(RUST_NAMESPACE_COLLISION_FIXTURE, async (index, file) => {
      await expectMemberSelectorReferences(index, RUST_NAMESPACE_COLLISION_FIXTURE, file);
    });
  });

  it("keeps Rust return and record uses out of same-named function references", async () => {
    await withMemberSelectorFixture(RUST_RETURN_RECORD_FIXTURE, async (index, file) => {
      await expectMemberSelectorReferences(index, RUST_RETURN_RECORD_FIXTURE, file);
    });
  });

  it("accepts only a native projection-limit reason with a content fingerprint", () => {
    const reason = "syntax tree projection exceeded max node limit (250000)";
    const depth = "syntax tree projection exceeded max depth limit (512)";
    const fingerprint = "a".repeat(64);
    expect(isOptionalSyntaxProjectionLimit(undefined, undefined)).toBe(true);
    expect(isOptionalSyntaxProjectionLimit(reason, fingerprint)).toBe(true);
    expect(isOptionalSyntaxProjectionLimit(depth, fingerprint)).toBe(true);
    expect(isOptionalSyntaxProjectionLimit("boom <script>", fingerprint)).toBe(false);
    expect(isOptionalSyntaxProjectionLimit(`other native failure: ${reason}`, fingerprint)).toBe(false);
    expect(isOptionalSyntaxProjectionLimit(`Syntax tree unavailable: ${reason}`, fingerprint)).toBe(false);
    expect(isOptionalSyntaxProjectionLimit(reason, "zz".repeat(32))).toBe(false);
    expect(isOptionalSyntaxProjectionLimit(reason, undefined)).toBe(false);
  });

  it("keeps possible aliased imports partial but rules out a file with no relevant Bloom tokens", async () => {
    useTypeScriptEngine("syntax tree limits");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-family-projection-"));
    // Repeated statements still clear the node limit, and they share one identifier so a Bloom
    // miss on `target` or `unrelated` is definite rather than a rare false positive.
    const filler = Array.from({ length: 80000 }, () => "const pad = 1;").join("\n");
    const lib = "export function target(): number { return 1; }\n";
    const unrelatedSource = "export function unrelated(): number { return 2; }\n";
    try {
      await fsp.writeFile(path.join(root, "lib.ts"), lib);
      await fsp.writeFile(path.join(root, "barrel.ts"), 'export { target as renamed } from "./lib";\n');
      await fsp.writeFile(path.join(root, "unrelated.ts"), unrelatedSource);
      await fsp.writeFile(path.join(root, "loud.tsx"), `import { renamed } from "./barrel";\nrenamed();\n${filler}\n`);
      await fsp.writeFile(path.join(root, "quiet.js"), `const quiet = 1;\n${filler}\n`);
      const index = await buildProjectIndex(root, { cache: "off", threads: 1, useNativeWorkers: false });
      const loud = [...index.byFile.values()].find((mod) => path.basename(mod.file) === "loud.tsx");
      const quiet = [...index.byFile.values()].find((mod) => path.basename(mod.file) === "quiet.js");
      expect(loud?.syntaxTreeUnavailableReason).toContain("syntax tree projection exceeded max");
      expect(quiet?.syntaxTreeUnavailableReason).toContain("syntax tree projection exceeded max");
      const targetRefs = await findReferences(index, {
        file: path.join(root, "lib.ts"),
        line: 1,
        column: lib.indexOf("target") + 1,
      });
      expect(targetRefs.status).toBe("ok");
      if (targetRefs.status !== "ok") throw new Error("Expected references of target");
      expect(targetRefs.referenceCoverage?.state).toBe("partial");
      expect(targetRefs.referenceCoverage?.reasons).toContain("parser_degraded");
      const targetAffected = (targetRefs.referenceCoverage?.affectedFiles ?? []).map((file) => path.basename(file));
      expect(targetAffected).toContain("loud.tsx");
      expect(targetAffected).not.toContain("quiet.js");
      const unrelatedRefs = await findReferences(index, {
        file: path.join(root, "unrelated.ts"),
        line: 1,
        column: unrelatedSource.indexOf("unrelated") + 1,
      });
      expect(unrelatedRefs.status).toBe("ok");
      if (unrelatedRefs.status !== "ok") throw new Error("Expected references of unrelated");
      expect(unrelatedRefs.referenceCoverage?.state).toBe("partial");
      const unrelatedAffected = (unrelatedRefs.referenceCoverage?.affectedFiles ?? []).map((file) =>
        path.basename(file),
      );
      expect(unrelatedAffected).toContain("loud.tsx");
      expect(unrelatedAffected).not.toContain("quiet.js");

      const quietIndex = await createTestIndexFromFiles(root, [
        path.join(root, "unrelated.ts"),
        path.join(root, "quiet.js"),
      ]);
      const quietRefs = await findReferences(quietIndex, {
        file: path.join(root, "unrelated.ts"),
        line: 1,
        column: unrelatedSource.indexOf("unrelated") + 1,
      });
      expect(quietRefs.status).toBe("ok");
      if (quietRefs.status !== "ok") throw new Error("Expected references of unrelated");
      expect(quietRefs.referenceCoverage.state).toBe("complete");
      expect(
        quietIndex.byFile.get(fileIdentityKey(path.join(root, "quiet.js")))?.syntaxTreeUnavailableReason,
      ).toBeDefined();
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("probes degraded Python files for reachable export names, not names of unrelated imports", async () => {
    useTypeScriptEngine("syntax tree limits");
    const nested = `nested = ${"[".repeat(600)}0${"]".repeat(600)}\n`;
    const sources = {
      "library.py": "default_repeat = 5\n\ndef main():\n    repeat = default_repeat\n    return repeat\n",
      "carrier.py": [
        "import library",
        "import helpers",
        "from helpers import item as other",
        "class Example:",
        "    def library(self): pass",
      ].join("\n"),
      "helpers.py": "item = 1\n",
      "quiet.py": `from carrier import helpers, other\n${nested}`,
    };
    await withBatch3Fixture("cg-py-projection-exports-", sources, async (fixture) => {
      const options = { cache: "off", threads: 1, useNativeWorkers: false } as const;
      const index = await buildProjectIndex(fixture.root, options);
      const moduleDefault = { file: "library.py", token: "default_repeat", line: 1 };
      const local = { file: "library.py", token: "repeat", line: 4 };
      expect(index.byFile.get(fileIdentityKey(fixture.files["quiet.py"]!))?.syntaxTreeUnavailableReason).toContain(
        "projection exceeded",
      );
      await expectReferences(fixture, index, moduleDefault, [moduleDefault, { ...moduleDefault, line: 4 }], "complete");
      await expectReferences(fixture, index, local, [local, { ...local, line: 5 }], "complete");

      const added = await writeFixtureFiles(fixture.root, {
        "forward.py": "from library import default_repeat as limit\n",
        "consumer.py": `from forward import limit\nprint(limit)\n${nested}`,
      });
      const withAlias = await buildProjectIndex(fixture.root, options);
      const references = await findReferences(withAlias, { file: fixture.files["library.py"]!, line: 1, column: 1 });
      expect(references).toMatchObject({
        status: "ok",
        referenceCoverage: {
          state: "partial",
          reasons: ["parser_degraded"],
          affectedFiles: [added["consumer.py"]],
        },
      });
    });
  });

  it.each([
    {
      name: "default import",
      extension: "ts",
      definition: "export default function target() { return 1; }\n",
      consumer: 'import alias from "./lib";\nalias();\n',
    },
    {
      name: "TypeScript export assignment",
      extension: "ts",
      definition: "function target() { return 1; }\nexport = target;\n",
      consumer: 'import alias = require("./lib");\nalias();\n',
    },
    {
      name: "CommonJS module value",
      extension: "js",
      definition: "function target() { return 1; }\nmodule.exports = target;\n",
      consumer: 'const alias = require("./lib");\nalias();\n',
    },
    {
      name: "default re-export",
      extension: "ts",
      definition: "export default function target() { return 1; }\n",
      consumer: 'export { default as alias } from "./lib";\n',
    },
    {
      name: "wildcard re-export",
      extension: "ts",
      definition: "export function target() { return 1; }\n",
      consumer: 'export * from "./lib";\n',
    },
  ])("reports partial coverage for an unprojectable $name alias", async ({ name, extension, definition, consumer }) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-projection-alias-"));
    const nested = `const nested = ${"[".repeat(600)}0${"]".repeat(600)};\n`;
    try {
      const lib = path.join(root, `lib.${extension}`);
      const big = path.join(root, `big.${extension}`);
      const quiet = path.join(root, `quiet.${extension}`);
      await fsp.writeFile(lib, definition);
      await fsp.writeFile(big, `${consumer}${nested}`);
      await fsp.writeFile(quiet, nested);
      const index = await buildProjectIndex(root, { cache: "off", threads: 1, useNativeWorkers: false });
      if (!RUST_ENGINE) {
        expect(index.byFile.get(fileIdentityKey(big))?.syntaxTreeUnavailableReason).toContain("projection exceeded");
        expect(index.byFile.get(fileIdentityKey(quiet))?.syntaxTreeUnavailableReason).toContain("projection exceeded");
        const filter = index.bloomFilters?.get(big);
        expect(filter?.mightContain("target")).toBe(false);
      }
      const references = await findReferences(index, { file: lib, line: 1, column: definition.indexOf("target") + 1 });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected references of target");
      if (name === "wildcard re-export" && byEngine("a file with a syntax error", false, true)) {
        // The file spells no name that it takes, and whoever took it from there would.
        expect(references.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
        return;
      }
      expect(references.referenceCoverage.state).toBe("partial");
      expect(references.referenceCoverage.reasons).toContain("parser_degraded");
      const affected = references.referenceCoverage.affectedFiles?.map((file) => path.basename(file)) ?? [];
      expect(affected).toContain(`big.${extension}`);
      expect(affected).not.toContain(`quiet.${extension}`);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps qualified Rust item reads in complete reference lists", async () => {
    await withMemberSelectorFixture(RUST_QUALIFIED_ITEM_FIXTURE, async (index, file) => {
      await expectMemberSelectorReferences(index, RUST_QUALIFIED_ITEM_FIXTURE, file);
    });
  });

  it.each(MEMBER_SELECTOR_CONTROLS)(
    "preserves complete $language member selector reference controls",
    async (fixture) => {
      await withMemberSelectorFixture(fixture, async (index, file) => {
        await expectMemberSelectorReferences(index, fixture, file);
      });
    },
  );

  it.each(MEMBER_SELECTOR_FIXTURES)(
    "excludes $language member selectors from complete lexical references",
    async (fixture) => {
      await withMemberSelectorFixture(fixture, async (index, file) => {
        await expectMemberSelectorReferences(index, fixture, file);
      });
    },
  );

  it.each(Object.values(KEYWORD_ARGUMENT_FIXTURES))(
    "excludes $language labels from complete references without dropping values",
    async (fixture) => {
      useTypeScriptEngine("a Python argument label", /\bpython\b/);
      await withKeywordArgumentProject(fixture, async (root) => {
        await expectKeywordArgumentReferences(root, await buildProjectIndex(root, { cache: "off" }), fixture);
      });
    },
  );

  it("parses disk-cached files once across lookups without full native extraction", async () => {
    useTypeScriptEngine("query syntax cache");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-reference-parse-cache-"));
    try {
      const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
      const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
      await fsp.writeFile(
        sourceFile,
        "export function first() { return 1; }\nexport function second() { return 2; }\n",
      );
      await fsp.writeFile(consumerFile, 'import { first, second } from "./source";\nfirst();\nsecond();\n');
      const cacheDir = path.join(root, "cache");
      await indexer.buildProjectIndex(root, { cache: "disk", cacheDir });
      const index = await indexer.buildProjectIndex(root, { cache: "disk", cacheDir });
      expect(index.parsed).toBeUndefined();

      const state = loadBinding();
      if (!state.loaded) throw new Error("Native addon required for reference lookup test");
      const originalExtract = state.binding.extractLanguage;
      const originalParse = state.binding.parseSyntaxTree;
      if (!originalParse) throw new Error("Native syntax-tree parser required for reference lookup test");
      let extractions = 0;
      const reads = new Map<string, number>();
      __setNativeTreeSitterBindingForTests({
        ...state,
        binding: {
          ...state.binding,
          extractLanguage: (source, querySetId) => {
            extractions += 1;
            return originalExtract(source, querySetId);
          },
          parseSyntaxTree: (source, languageId) => {
            const key = source.includes("function first()") ? "source" : "consumer";
            reads.set(key, (reads.get(key) ?? 0) + 1);
            return originalParse(source, languageId);
          },
        },
      });
      try {
        const first = await indexer.findReferences(index, { file: sourceFile, line: 1, column: 17 });
        const second = await indexer.findReferences(index, { file: sourceFile, line: 2, column: 17 });
        expect(first.status).toBe("ok");
        expect(second.status).toBe("ok");
        if (first.status === "ok" && second.status === "ok") {
          expect(first.references.map((ref) => ref.file + ":" + ref.range.start.line).sort()).toEqual([
            consumerFile + ":1",
            consumerFile + ":2",
            sourceFile + ":1",
          ]);
          expect(second.references.map((ref) => ref.file + ":" + ref.range.start.line).sort()).toEqual([
            consumerFile + ":1",
            consumerFile + ":3",
            sourceFile + ":2",
          ]);
        }
        expect(reads.get("source")).toBe(1);
        expect(reads.get("consumer")).toBe(1);
        expect(extractions).toBe(0);
      } finally {
        __resetNativeTreeSitterBindingForTests();
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("indexes spellings once per tree across member reference and rename lookups", async () => {
    useTypeScriptEngine("query syntax cache");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-reference-spellings-"));
    const source = "export class Box {\n  first() { return 1; }\n  second() { return 2; }\n}\n";
    const consumer = [
      'import { Box } from "./source";',
      "const box = new Box();",
      "export function invoke() { box.first(); box.second(); }",
      "function unrelated() { const noise = 1; return noise; }",
      "",
    ].join("\n");
    try {
      const files = await writeFixtureFiles(root, { "source.ts": source, "consumer.ts": consumer });
      const index = await buildProjectIndex(root, { cache: "off" });
      await buildSymbolGraphDetailed(index);
      const parsed = await ensureParsedContextForIndex(index, files["consumer.ts"]!);
      const start = consumer.indexOf("unrelated");
      const unrelated = parsed.tree.rootNode.descendantForIndex(start, start).parent;
      if (!unrelated || unrelated.type !== "function_declaration") throw new Error("Expected unrelated function");
      const walk = vi.spyOn(unrelated, "namedChildren", "get");
      try {
        const first = await findReferences(index, { file: files["source.ts"]!, line: 2, column: 3 });
        expect(first.status).toBe("ok");
        if (first.status !== "ok") throw new Error("Expected first member references");
        expect(first.references.map((ref) => [path.basename(ref.file), ref.range.start.line])).toEqual([
          ["consumer.ts", 3],
          ["source.ts", 2],
        ]);
        expect(first.referenceCoverage.state).toBe("complete");
        expect(walk).toHaveBeenCalled();
        walk.mockClear();

        const second = await findReferences(index, { file: files["source.ts"]!, line: 3, column: 3 });
        expect(second.status).toBe("ok");
        if (second.status !== "ok") throw new Error("Expected second member references");
        expect(second.references.map((ref) => [path.basename(ref.file), ref.range.start.line])).toEqual([
          ["consumer.ts", 3],
          ["source.ts", 3],
        ]);
        expect(second.referenceCoverage.state).toBe("complete");
        expect(walk).not.toHaveBeenCalled();
        walk.mockClear();
        const def = index.byFile
          .get(fileIdentityKey(files["source.ts"]!))
          ?.locals.find((local) => local.localName === "second");
        if (!def) throw new Error("Expected second member declaration");
        const rename = await findRenameReferences(index, def);
        expect(rename.status).toBe("ok");
        if (rename.status !== "ok") throw new Error("Expected second member rename references");
        expect(rename.references.map((ref) => [path.basename(ref.file), ref.range.start.line])).toEqual([
          ["consumer.ts", 3],
        ]);
        expect(rename.referenceCoverage.state).toBe("complete");
        expect(walk).not.toHaveBeenCalled();
      } finally {
        walk.mockRestore();
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reuses member name facts without including same-named members of another owner", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-member-name-facts-"));
    const source = [
      "class Box { public int First() => 1; public int Second() => 2; }",
      "class Decoy { public int Second() => 3; public int Different() => 4; }",
      "class Caller { int Call(Box box) => box.Second(); }",
      "",
    ].join("\n");
    try {
      const files = await writeFixtureFiles(root, { "members.cs": source });
      const file = files["members.cs"]!;
      const index = await buildProjectIndex(root, { cache: "off" });
      const context = await ensureParsedContextForIndex(index, file);
      const module = index.byFile.get(fileIdentityKey(file));
      const start = source.indexOf("Box");
      const owner = context.tree.rootNode.descendantForIndex(start, start).parent;
      if (!module || !owner || owner.type !== "class_declaration") throw new Error("Expected Box owner");
      const decoyStart = source.indexOf("Decoy");
      const decoy = context.tree.rootNode.descendantForIndex(decoyStart, decoyStart).parent;
      if (!decoy || decoy.type !== "class_declaration") throw new Error("Expected Decoy owner");
      const normalize = vi.spyOn(context.sup, "normalizeIdentifier");
      try {
        const lookup = (name: string, container = owner) =>
          memberLookupDeps.findDirectLocalsWithinNode(
            module.locals,
            name,
            container,
            context,
            context.sup.normalizeIdentifier,
          );
        expect(lookup("First").map((def) => def.localName)).toEqual(["First"]);
        expect(normalize.mock.calls.some(([name]) => name === "Different")).toBe(true);
        normalize.mockClear();
        expect(lookup("Second").map((def) => def.range.start.line)).toEqual([1]);
        expect(lookup("Second", decoy).map((def) => def.range.start.line)).toEqual([2]);
        expect(lookup("Missing")).toEqual([]);
        expect(normalize.mock.calls.some(([name]) => name === "Different")).toBe(false);
      } finally {
        normalize.mockRestore();
      }
      const hit = await goToDefinition(index, { file, line: 3, column: source.split("\n")[2]!.indexOf("Second") + 1 });
      expect(hit.status).toBe("ok");
      if (hit.status !== "ok") throw new Error("Expected Box.Second target");
      expect(hit.definition.range.start.line).toBe(1);
      const refs = await findReferences(index, { def: hit.definition });
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") throw new Error("Expected Box.Second references");
      expect(refs.references.map((ref) => ref.range.start.line)).toEqual([1, 3]);
      expect(refs.referenceCoverage.state).toBe("complete");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  for (const order of [
    "graph then references",
    "references then graph",
    "graph concurrently with references",
  ] as const) {
    const graphFirst = order === "graph then references";
    it(`${order} share each indexed syntax tree`, async () => {
      useTypeScriptEngine("query syntax cache");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-graph-reference-tree-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(
          sourceFile,
          "export function first() { return 1; }\nexport function second() { return 2; }\n",
        );
        await fsp.writeFile(consumerFile, 'import { first, second } from "./source";\nfirst();\nsecond();\n');
        const cacheDir = path.join(root, "cache");
        await indexer.buildProjectIndex(root, { cache: "disk", cacheDir });
        const index = await indexer.buildProjectIndex(root, { cache: "disk", cacheDir });
        expect(index.parsed).toBeUndefined();

        const state = loadBinding();
        if (!state.loaded) throw new Error("Native addon required for graph/reference reuse test");
        const originalExtract = state.binding.extractLanguage;
        const originalParse = state.binding.parseSyntaxTree;
        if (!originalParse) throw new Error("Native syntax-tree parser required for graph/reference reuse test");
        let extractions = 0;
        const reads = new Map<string, number>();
        __setNativeTreeSitterBindingForTests({
          ...state,
          binding: {
            ...state.binding,
            extractLanguage: (source, querySetId) => {
              extractions += 1;
              return originalExtract(source, querySetId);
            },
            parseSyntaxTree: (source, languageId) => {
              const file = source.includes("function first()") ? "source" : "consumer";
              reads.set(file, (reads.get(file) ?? 0) + 1);
              return originalParse(source, languageId);
            },
          },
        });
        try {
          let result: Awaited<ReturnType<typeof indexer.findReferences>>;
          if (order === "graph concurrently with references") {
            let notifyGraphRead!: () => void;
            const graphReadStarted = new Promise<void>((resolve) => {
              notifyGraphRead = resolve;
            });
            let releaseGraphRead!: () => void;
            const graphReadGate = new Promise<void>((resolve) => {
              releaseGraphRead = resolve;
            });
            const originalReadFile = fsp.readFile.bind(fsp);
            let intercepted = false;
            const readSpy = vi.spyOn(fsp, "readFile").mockImplementation(async (file, options) => {
              if (file === sourceFile && !intercepted) {
                intercepted = true;
                notifyGraphRead();
                await graphReadGate;
              }
              return originalReadFile(file, options);
            });
            try {
              const graphPromise = buildSymbolGraphDetailed(index);
              await graphReadStarted;
              const lookupPromise = indexer.findReferences(index, { file: sourceFile, line: 1, column: 17 });
              releaseGraphRead();
              [, result] = await Promise.all([graphPromise, lookupPromise]);
            } finally {
              releaseGraphRead();
              readSpy.mockRestore();
            }
          } else {
            if (graphFirst) await buildSymbolGraphDetailed(index);
            result = await indexer.findReferences(index, { file: sourceFile, line: 1, column: 17 });
            if (!graphFirst) await buildSymbolGraphDetailed(index);
          }
          expect(result.status).toBe("ok");
          if (result.status === "ok") {
            expect(result.references.map((ref) => ref.file + ":" + ref.range.start.line).sort()).toEqual([
              consumerFile + ":1",
              consumerFile + ":2",
              sourceFile + ":1",
            ]);
            expect(result.references.some((ref) => ref.file === consumerFile && ref.range.start.line === 3)).toBe(
              false,
            );
          }
          expect(reads.get("source")).toBe(1);
          expect(reads.get("consumer")).toBe(1);
          expect(extractions).toBe(0);
          for (const file of [sourceFile, consumerFile]) {
            const parsed = await ensureParsedContextForIndex(index, file);
            const scopeRoot = index.scopeCache.get(fileIdentityKey(file))?.allScopes[0]?.node;
            expect(scopeRoot).toBe(parsed.tree.rootNode);
          }
        } finally {
          __resetNativeTreeSitterBindingForTests();
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  }

  it("marks Python property accessors as strategy-unavailable", async () => {
    useTypeScriptEngine("a Python list that needs no doubt");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-property-references-"));
    try {
      const file = path.join(root, "models.py").replace(/\\/g, "/");
      const source = [
        "class Decorated:",
        "    @property",
        "    def count(self):",
        "        value = self._count",
        "        return value",
        "    @count.setter",
        "    def count(self, value):",
        "        self._count = value",
        "    @count.deleter",
        "    def count(self):",
        "        del self._count",
        "    def read(self):",
        "        return self.count",
        "",
        "class Assigned:",
        "    def get_count(self):",
        "        return self._count",
        "    def set_count(self, value):",
        "        self._count = value",
        "    count = property(get_count, set_count)",
      ].join("\n");
      await fsp.writeFile(file, source, "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      for (const line of [3, 7, 20]) {
        const definition = index.byFile
          .get(fileIdentityKey(file))
          ?.locals.find((local) => local.localName === "count" && local.range.start.line === line);
        expect(definition).toBeDefined();
        if (!definition) throw new Error(`Expected property definition at line ${line}`);
        const result = await indexer.findReferences(index, { def: definition });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") continue;
        expect(result.referenceCoverage?.state).toBe("partial");
        expect(result.referenceCoverage?.reasons).toContain("strategy_unavailable");
        expect(result.referenceCoverage?.affectedFiles).toEqual([file]);
      }
      const getterLocalDefinition = index.byFile
        .get(fileIdentityKey(file))
        ?.locals.find((local) => local.localName === "value" && local.range.start.line === 4);
      expect(getterLocalDefinition).toBeDefined();
      if (!getterLocalDefinition) throw new Error("Expected getter-local value definition");
      const getterLocal = await indexer.findReferences(index, { def: getterLocalDefinition });
      expect(getterLocal.status).toBe("ok");
      if (getterLocal.status === "ok") {
        expect(getterLocal.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
        expect(getterLocal.references.map((reference) => reference.range.start.line)).toEqual([4, 5]);
      }
      const deleterDefinition = index.byFile
        .get(fileIdentityKey(file))
        ?.locals.find((local) => local.localName === "count" && local.range.start.line === 10);
      expect(deleterDefinition).toBeDefined();
      if (!deleterDefinition) throw new Error("Expected property deleter definition");
      const deleter = await indexer.findReferences(index, { def: deleterDefinition });
      expect(deleter.status).toBe("ok");
      if (deleter.status === "ok") {
        expect(deleter.referenceCoverage?.state).toBe("partial");
        expect(deleter.referenceCoverage?.reasons).toContain("strategy_unavailable");
        expect(deleter.referenceCoverage?.affectedFiles).toEqual([file]);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  it("narrows candidate files to importers that can resolve the definition", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-reference-candidates-"));
    try {
      const aFile = path.join(root, "a.ts").replace(/\\/g, "/");
      const bFile = path.join(root, "b.ts").replace(/\\/g, "/");
      const cFile = path.join(root, "c.ts").replace(/\\/g, "/");
      const dFile = path.join(root, "d.ts").replace(/\\/g, "/");
      const otherFile = path.join(root, "other.ts").replace(/\\/g, "/");

      await fsp.writeFile(aFile, "export function target() { return 1; }\n", "utf8");
      await fsp.writeFile(bFile, 'export { target } from "./a";\n', "utf8");
      await fsp.writeFile(cFile, 'import { target } from "./b";\ntarget();\n', "utf8");
      await fsp.writeFile(dFile, 'import { other } from "./other";\nother();\n', "utf8");
      await fsp.writeFile(otherFile, "export function other() { return 2; }\n", "utf8");

      const index = await createTestIndexFromFiles(root, [aFile, bFile, cFile, dFile, otherFile]);
      const def = index.byFile.get(fileIdentityKey(aFile))?.locals.find((local) => local.localName === "target");
      if (!def) throw new Error("Expected target definition");

      const candidates = getCachedReferenceCandidateFiles(index, def, ["target"], false, "ts");

      expect(candidates).toContain(cFile);
      expect(candidates).not.toContain(dFile);
      expect(candidates).not.toContain(otherFile);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("labels re-export declarations and preserves the label through the reference cache", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-reexport-reference-"));
    try {
      const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
      const barrelFile = path.join(root, "barrel.ts").replace(/\\/g, "/");
      const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
      await fsp.writeFile(sourceFile, "export const target = 1;\n", "utf8");
      await fsp.writeFile(barrelFile, 'export { target } from "./source";\n', "utf8");
      await fsp.writeFile(consumerFile, 'import { target } from "./barrel";\ntarget;\n', "utf8");

      const index = await createTestIndexFromFiles(root, [sourceFile, barrelFile, consumerFile]);
      const def = index.byFile.get(fileIdentityKey(sourceFile))?.locals.find((local) => local.localName === "target");
      if (!def) throw new Error("Expected target definition");

      const cache = createReferenceLookupCache();
      expect(getCachedReferenceCandidateFiles(index, def, ["target"], false, "ts")).toContain(barrelFile);
      const cold = await cache.get(index, def);
      const warm = await cache.get(index, def);

      expect(cold.status).toBe("ok");
      expect(warm.status).toBe("ok");
      if (cold.status !== "ok" || warm.status !== "ok") return;

      const expectedReexport = expect.objectContaining({
        file: barrelFile,
        range: expect.objectContaining({ start: expect.objectContaining({ line: 1 }) }),
        via: { reexport: true },
      });
      expect(cold.references).toContainEqual(expectedReexport);
      expect(warm.references).toContainEqual(expectedReexport);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("applies usage bounds after excluding re-export declarations", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-reexport-usage-bound-"));
    try {
      const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
      const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
      await fsp.writeFile(sourceFile, "export function target() { return 1; }\n", "utf8");
      await fsp.writeFile(
        consumerFile,
        [
          'export { target as first } from "./source";',
          'export { target as second } from "./source";',
          'import { target } from "./source";',
          "target();",
          "",
        ].join("\n"),
        "utf8",
      );
      const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);
      const def = index.byFile.get(fileIdentityKey(sourceFile))?.locals.find((local) => local.localName === "target");
      if (!def) throw new Error("Expected target definition");

      const result = await findUsageReferences(index, { def }, { maxReferences: 1 });

      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.references).toEqual([
        expect.objectContaining({
          file: consumerFile,
          range: expect.objectContaining({ start: expect.objectContaining({ line: 4 }) }),
        }),
      ]);
      expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  it("labels path-alias re-export declarations", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-path-alias-reexport-reference-"));
    try {
      const sourceFile = path.join(root, "src", "mod.ts").replace(/\\/g, "/");
      const barrelFile = path.join(root, "barrel.ts").replace(/\\/g, "/");
      const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
      await fsp.mkdir(path.dirname(sourceFile), { recursive: true });
      await fsp.writeFile(
        path.join(root, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@scope/*": ["src/*"] } } }),
        "utf8",
      );
      await fsp.writeFile(sourceFile, "export const target = 1;\n", "utf8");
      for (const name of ["unrelatedOne", "unrelatedTwo", "unrelatedThree"]) {
        await fsp.writeFile(path.join(root, "src", `${name}.ts`), `export const ${name} = 1;\n`, "utf8");
      }
      await fsp.writeFile(
        barrelFile,
        [
          'export { target } from "@scope/mod";',
          'export { unrelatedOne } from "@scope/unrelatedOne";',
          'export { unrelatedTwo } from "@scope/unrelatedTwo";',
          'export { unrelatedThree } from "@scope/unrelatedThree";',
        ].join("\n"),
        "utf8",
      );
      await fsp.writeFile(consumerFile, 'import { target } from "./barrel";\ntarget;\n', "utf8");

      const index = await createTestIndexFromPath(root);
      const def = index.byFile.get(fileIdentityKey(sourceFile))?.locals.find((local) => local.localName === "target");
      if (!def) throw new Error("Expected target definition");

      const result = await createReferenceLookupCache().get(index, def);

      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.references).toContainEqual(
        expect.objectContaining({
          file: barrelFile,
          range: expect.objectContaining({ start: expect.objectContaining({ line: 1 }) }),
          via: { reexport: true },
        }),
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  describe("SQL", () => {
    it("finds SQL object references across SQL files", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "sql", "graph");
      const schemaFile = path.join(samplePath, "001_create_users.sql").replace(/\\/g, "/");
      const alterFile = path.join(samplePath, "002_alter_users.sql").replace(/\\/g, "/");
      const reportFile = path.join(samplePath, "report.sql").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [schemaFile, alterFile, reportFile]);

      const result = await testFindReferences(index, schemaFile, 1, 16, [
        { file: schemaFile, line: 1, column: 14 },
        { file: alterFile, line: 1, column: 13 },
        { file: reportFile, line: 1, column: 23 },
      ]);

      expect(result.status).toBe("ok");
      expectReferenceAt(result, schemaFile, 1);
      expectReferenceAt(result, alterFile, 1);
      expectReferenceAt(result, reportFile, 1);
      if (result.status === "ok") {
        expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      }
    });

    it("reuses SQL source and fact caches across repeated reference lookups", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "sql", "graph");
      const schemaFile = path.join(samplePath, "001_create_users.sql").replace(/\\/g, "/");
      const alterFile = path.join(samplePath, "002_alter_users.sql").replace(/\\/g, "/");
      const reportFile = path.join(samplePath, "report.sql").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [schemaFile, alterFile, reportFile]);
      delete index.parsed;

      await testFindReferences(index, schemaFile, 1, 16, 3);
      const cachedFacts = new Map(index.sqlNavigation?.factsByFile);
      const cachedSources = new Map(index.sqlNavigation?.sourceByFile);

      await testFindReferences(index, schemaFile, 1, 16, 3);

      expect(index.sqlNavigation?.factsByFile.size).toBe(3);
      expect(index.sqlNavigation?.sourceByFile.size).toBe(3);
      expect(index.sqlNavigation?.factsByFile.get(schemaFile)).toBe(cachedFacts.get(schemaFile));
      expect(index.sqlNavigation?.factsByFile.get(alterFile)).toBe(cachedFacts.get(alterFile));
      expect(index.sqlNavigation?.factsByFile.get(reportFile)).toBe(cachedFacts.get(reportFile));
      expect(index.sqlNavigation?.sourceByFile.get(schemaFile)).toBe(cachedSources.get(schemaFile));
      expect(index.sqlNavigation?.sourceByFile.get(alterFile)).toBe(cachedSources.get(alterFile));
      expect(index.sqlNavigation?.sourceByFile.get(reportFile)).toBe(cachedSources.get(reportFile));
    });

    it("finds schema-qualified SQL object references", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "sql", "graph");
      const schemaFile = path.join(samplePath, "qualified_schema.sql").replace(/\\/g, "/");
      const reportFile = path.join(samplePath, "qualified_report.sql").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [schemaFile, reportFile]);

      const result = await testFindReferences(index, schemaFile, 1, 22, [
        { file: schemaFile, line: 1, column: 14 },
        { file: reportFile, line: 1, column: 16 },
      ]);

      expect(result.status).toBe("ok");
      expectReferenceAt(result, schemaFile, 1);
      expectReferenceAt(result, reportFile, 1);
    });

    it("finds schema-qualified SQL references to unqualified definitions", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-qualified-to-unqualified-refs-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(schemaFile, "CREATE TABLE users (id integer);\n", "utf8");
        await fsp.writeFile(reportFile, "SELECT id FROM public.users;\n", "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        const result = await testFindReferences(index, schemaFile, 1, 16, [
          { file: schemaFile, line: 1, column: 14 },
          { file: reportFile, line: 1, column: 16 },
        ]);

        expect(result.status).toBe("ok");
        expectReferenceAt(result, schemaFile, 1);
        expectReferenceAt(result, reportFile, 1);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds unqualified SQL references to schema-qualified definitions", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "sql", "graph");
      const schemaFile = path.join(samplePath, "qualified_schema.sql").replace(/\\/g, "/");
      const reportFile = path.join(samplePath, "report.sql").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [schemaFile, reportFile]);

      const result = await testFindReferences(index, schemaFile, 1, 22, 2);

      expect(result.status).toBe("ok");
      expectReferenceAt(result, schemaFile, 1);
      expectReferenceAt(result, reportFile, 1);
    });

    it("uses basename fallback only for unambiguous SQL definitions and returns token ranges", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-schema-reference-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        const schemaLines = [
          "CREATE TABLE schema1.users (id integer);",
          "CREATE TABLE schema2.users (id integer);",
          "CREATE TABLE schema3.audit_users (id integer);",
        ];
        const reportLines = [
          "SELECT id FROM schema1.users;",
          "SELECT id FROM schema2.users;",
          "SELECT id FROM users;",
          "  SELECT id FROM audit_users;",
        ];
        await fsp.writeFile(schemaFile, schemaLines.join("\n"), "utf8");
        await fsp.writeFile(reportFile, reportLines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        const schema1Result = await testFindReferences(
          index,
          schemaFile,
          1,
          schemaLines[0]!.indexOf("schema1.users") + 1,
          2,
        );
        const auditUsersResult = await testFindReferences(
          index,
          schemaFile,
          3,
          schemaLines[2]!.indexOf("schema3.audit_users") + 1,
          2,
        );

        expect(schema1Result.status).toBe("ok");
        if (schema1Result.status === "ok") {
          const reportReferences = schema1Result.references.filter((reference) => reference.file === reportFile);
          expect(reportReferences).toEqual([
            expect.objectContaining({
              range: expect.objectContaining({
                start: expect.objectContaining({
                  line: 1,
                  column: reportLines[0]!.indexOf("schema1.users") + 1,
                }),
              }),
            }),
          ]);
        }

        expect(auditUsersResult.status).toBe("ok");
        if (auditUsersResult.status === "ok") {
          expect(auditUsersResult.references).toContainEqual(
            expect.objectContaining({
              file: reportFile,
              range: {
                start: { line: 4, column: reportLines[3]!.indexOf("audit_users") + 1 },
                end: { line: 4, column: reportLines[3]!.indexOf("audit_users") + "audit_users".length + 1 },
              },
            }),
          );
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not conflate quoted SQL identifiers with different case", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-quoted-reference-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        const schemaLines = ['CREATE TABLE "Users" (id integer);', 'CREATE TABLE "users" (id integer);'];
        const reportLines = ['SELECT id FROM "Users";', 'SELECT id FROM "users";'];
        await fsp.writeFile(schemaFile, schemaLines.join("\n"), "utf8");
        await fsp.writeFile(reportFile, reportLines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        const upperCaseResult = await testFindReferences(
          index,
          schemaFile,
          1,
          schemaLines[0]!.indexOf('"Users"') + 1,
          2,
        );

        expect(upperCaseResult.status).toBe("ok");
        if (upperCaseResult.status === "ok") {
          expect(upperCaseResult.references).toContainEqual(
            expect.objectContaining({
              file: reportFile,
              range: expect.objectContaining({ start: expect.objectContaining({ line: 1 }) }),
            }),
          );
          expect(
            upperCaseResult.references.some(
              (reference) => reference.file === reportFile && reference.range.start.line === 2,
            ),
          ).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds alias-qualified and table-qualified SQL object references", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-qualified-refs-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(
          schemaFile,
          [
            "CREATE TABLE schema1.table1 (id integer primary key);",
            "CREATE TABLE schema2.table2 (table1_id integer not null);",
          ].join("\n"),
          "utf8",
        );
        const queryLines = [
          "SELECT *",
          "FROM schema1.table1 t1",
          "JOIN schema2.table2 t2 ON t2.table1_id = t1.id;",
          "SELECT schema1.table1.id FROM schema1.table1;",
          "SELECT table1.id FROM schema1.table1;",
        ];
        await fsp.writeFile(reportFile, queryLines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        const table1Result = await testFindReferences(index, schemaFile, 1, 22, 2);
        const table2Result = await testFindReferences(index, schemaFile, 2, 22, 2);
        const aliasResult = await testFindReferences(index, reportFile, 3, queryLines[2].indexOf("t1.id") + 1, 2);

        expect(table1Result.status).toBe("ok");
        expect(table2Result.status).toBe("ok");
        expectReferenceAt(table1Result, reportFile, 3);
        expectReferenceAt(table1Result, reportFile, 4);
        expectReferenceAt(table1Result, reportFile, 5);
        expectReferenceAt(table2Result, reportFile, 3);
        expectReferenceAt(aliasResult, schemaFile, 1);
        expectReferenceAt(aliasResult, reportFile, 3);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("reports SQL qualified-reference columns from indented statement starts", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-indented-ref-columns-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(schemaFile, "CREATE TABLE schema1.table1 (id integer primary key);\n", "utf8");
        const query = "  SELECT schema1.table1.id FROM schema1.table1;\n";
        await fsp.writeFile(reportFile, query, "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        const result = await testFindReferences(index, schemaFile, 1, 22, 2);

        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.references).toContainEqual(
            expect.objectContaining({
              file: reportFile,
              range: expect.objectContaining({
                start: expect.objectContaining({
                  line: 1,
                  column: query.indexOf("schema1.table1.id") + 1,
                }),
              }),
            }),
          );
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not include ambiguous table-qualified basename references", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-ambiguous-basename-refs-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(
          schemaFile,
          ["CREATE TABLE schema1.table1 (id integer);", "CREATE TABLE schema2.table1 (id integer);"].join("\n"),
          "utf8",
        );
        await fsp.writeFile(reportFile, "SELECT table1.id;\n", "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        const schema1Result = await testFindReferences(index, schemaFile, 1, 22, 1);
        const schema2Result = await testFindReferences(index, schemaFile, 2, 22, 1);

        expect(schema1Result.status).toBe("ok");
        expect(schema2Result.status).toBe("ok");
        if (schema1Result.status === "ok") {
          expect(schema1Result.references.some((reference) => reference.file === reportFile)).toBe(false);
        }
        if (schema2Result.status === "ok") {
          expect(schema2Result.references.some((reference) => reference.file === reportFile)).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not include CTE-qualified column references as schema object references", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-cte-qualified-refs-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(
          schemaFile,
          ["CREATE TABLE schema1.table1 (id integer);", "CREATE TABLE recent_users (id integer);"].join("\n"),
          "utf8",
        );
        await fsp.writeFile(
          reportFile,
          ["WITH recent_users AS (SELECT id FROM schema1.table1)", "SELECT recent_users.id FROM recent_users;"].join(
            "\n",
          ),
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        const result = await testFindReferences(index, schemaFile, 2, 15, 1);

        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.references.some((reference) => reference.file === reportFile)).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not include dotted SQL object text inside string literals as references", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-string-literal-refs-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(schemaFile, "CREATE TABLE schema1.table1 (id integer);\n", "utf8");
        await fsp.writeFile(reportFile, "SELECT 'schema1.table1.id';\n", "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        const result = await testFindReferences(index, schemaFile, 1, 22, 1);

        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.references.some((reference) => reference.file === reportFile)).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("keeps complete SQL coverage with the existing definition reference", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-unused-coverage-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        await fsp.writeFile(schemaFile, "CREATE TABLE unused_table (id integer);\n", "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile]);
        const result = await indexer.findReferences(index, { file: schemaFile, line: 1, column: 16 });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.references).toHaveLength(1);
        expect(result.references[0]?.file).toBe(schemaFile);
        expect(result.references[0]?.range.start.line).toBe(1);
        expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
    it("excludes SQL definitions and applies limits to usage-only reference scans", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-usage-bound-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(schemaFile, "CREATE TABLE users (id integer);\n", "utf8");
        await fsp.writeFile(reportFile, "SELECT id FROM users;\nSELECT count(*) FROM users;\n", "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        const result = await findUsageReferences(
          index,
          { file: schemaFile, line: 1, column: 16 },
          { maxReferences: 1 },
        );

        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.references).toHaveLength(1);
        expect(result.references[0]?.file).toBe(reportFile);
        expect(result.references.some((reference) => reference.file === schemaFile)).toBe(false);
        expect(result.referenceCoverage).toEqual({
          scope: "indexed_candidates",
          state: "partial",
          reasons: ["truncated"],
        });
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("marks a parser-degraded SQL candidate file as partial coverage", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-degraded-coverage-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(schemaFile, "CREATE TABLE users (id integer);\n", "utf8");
        await fsp.writeFile(reportFile, "SELECT id FROM users;\n", "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);
        markCandidateParserDegraded(index, reportFile);
        const result = await indexer.findReferences(index, { file: schemaFile, line: 1, column: 16 });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expectReferenceAt(result, schemaFile, 1);
        expect(result.referenceCoverage.state).toBe("partial");
        expect(result.referenceCoverage.reasons).toEqual(["parser_degraded"]);
        expect(result.referenceCoverage.affectedFiles).toEqual([reportFile]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("TypeScript enum references", () => {
    it("finds references to exported enum declarations", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-enum-refs-"));
      try {
        const typesFile = path.join(root, "statement-fund-col-groups.model.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "statement-config.model.ts").replace(/\\/g, "/");
        await fsp.writeFile(typesFile, "export enum FundColGroupType {\n  BreakOut,\n  Other,\n}\n", "utf8");
        const importLine = 'import { FundColGroupType } from "./statement-fund-col-groups.model";';
        const typeUseLine = "interface Config { group: FundColGroupType }";
        const valueUseLine = "const selected = FundColGroupType.BreakOut;";
        await fsp.writeFile(consumerFile, [importLine, typeUseLine, valueUseLine, ""].join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [typesFile, consumerFile]);

        const result = await testFindReferences(index, typesFile, 1, 13, [
          { file: typesFile, line: 1, column: 13 },
          { file: consumerFile, line: 1, column: tokenColumn(importLine, "FundColGroupType") },
          { file: consumerFile, line: 2, column: tokenColumn(typeUseLine, "FundColGroupType") },
          { file: consumerFile, line: 3, column: tokenColumn(valueUseLine, "FundColGroupType") },
        ]);

        expect(result.status).toBe("ok");
        expectReferenceAt(result, typesFile, 1);
        expectReferenceAt(result, consumerFile, 1);
        expectReferenceAt(result, consumerFile, 2);
        expectReferenceAt(result, consumerFile, 3);
        if (result.status === "ok") {
          const imported = result.references.find(
            (reference) => reference.file === consumerFile && reference.range.start.line === 1,
          );
          expect(imported?.via?.importBinding).toBe("imported");
          expect(imported?.via?.import).toBeDefined();
          expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
        }

        await testFindReferences(index, typesFile, 2, 3, [
          { file: typesFile, line: 2, column: 3 },
          { file: consumerFile, line: 3, column: tokenColumn(valueUseLine, "BreakOut") },
        ]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
    it("includes receiver-scan files in parser-degradation coverage", async () => {
      useTypeScriptEngine("parser fault injection");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-enum-member-coverage-"));
      try {
        const typesFile = path.join(root, "types.ts").replace(/\\/g, "/");
        const barrelFile = path.join(root, "barrel.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(typesFile, "export enum Mode {\n  Light,\n}\n", "utf8");
        await fsp.writeFile(barrelFile, 'export { Mode } from "./types";\n', "utf8");
        await fsp.writeFile(
          consumerFile,
          ['import { Mode } from "./barrel";', "const selected = Mode.Light;", ""].join("\n"),
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [typesFile, barrelFile, consumerFile]);
        const def = index.byFile.get(fileIdentityKey(typesFile))?.locals.find((local) => local.localName === "Light");
        if (!def) throw new Error("Expected enum member definition");
        expect(getCachedReferenceCandidateFiles(index, def, [], false, "ts")).not.toContain(consumerFile);
        markCandidateParserDegraded(index, consumerFile);

        const result = await indexer.findReferences(index, { def });

        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expectReferenceAt(result, consumerFile, 2);
        expect(result.referenceCoverage.state).toBe("partial");
        expect(result.referenceCoverage.reasons).toEqual(["parser_degraded"]);
        expect(result.referenceCoverage.affectedFiles).toEqual([consumerFile]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("import binding references and coverage", () => {
    it("counts a generic unused named import as an imported reference", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-import-only-refs-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export function target() { return 1; }\n", "utf8");
        const consumerSource = 'import { target } from "./source";\n';
        await fsp.writeFile(consumerFile, consumerSource, "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);
        const importedColumn = tokenColumn('import { target } from "./source";', "target");
        const result = await testFindReferences(index, sourceFile, 1, 17, [
          { file: sourceFile, line: 1, column: 17 },
          { file: consumerFile, line: 1, column: importedColumn },
        ]);
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        const imported = result.references.find((reference) => reference.file === consumerFile);
        expect(imported?.via?.importBinding).toBe("imported");
        expect(imported?.via?.import).toBeDefined();
        expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("returns imported and local tokens for an aliased named import", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-import-alias-refs-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export function target() { return 1; }\n", "utf8");
        const importLine = 'import { target as localTarget } from "./source";';
        await fsp.writeFile(consumerFile, [importLine, "localTarget();", ""].join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);
        const importedColumn = tokenColumn(importLine, "target");
        const localColumn = tokenColumn(importLine, "localTarget");
        const useColumn = tokenColumn("localTarget();", "localTarget");
        const result = await testFindReferences(index, sourceFile, 1, 17, [
          { file: sourceFile, line: 1, column: 17 },
          { file: consumerFile, line: 1, column: importedColumn },
          { file: consumerFile, line: 1, column: localColumn },
          { file: consumerFile, line: 2, column: useColumn },
        ]);
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        const imported = result.references.find(
          (reference) =>
            reference.file === consumerFile &&
            reference.range.start.line === 1 &&
            reference.range.start.column === importedColumn,
        );
        const local = result.references.find(
          (reference) =>
            reference.file === consumerFile &&
            reference.range.start.line === 1 &&
            reference.range.start.column === localColumn,
        );
        const use = result.references.find(
          (reference) => reference.file === consumerFile && reference.range.start.line === 2,
        );
        expect(imported?.via?.importBinding).toBe("imported");
        expect(local?.via?.importBinding).toBe("local");
        expect(use?.via?.import).toBeDefined();
        expect(use?.via?.importBinding).toBeUndefined();
        expect(uniqueReferenceSiteCount(result)).toBe(result.references.length);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("returns the imported token for a type-only import and its type uses", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-import-type-only-refs-"));
      try {
        const typesFile = path.join(root, "types.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(typesFile, 'export type Mode = "light" | "dark";\n', "utf8");
        const importLine = 'import type { Mode } from "./types";';
        const aliasLine = "type Alias = Mode;";
        const useLine = 'const value: Mode = "light";';
        await fsp.writeFile(consumerFile, [importLine, aliasLine, useLine, ""].join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [typesFile, consumerFile]);
        const importedColumn = tokenColumn(importLine, "Mode");
        const aliasColumn = tokenColumn(aliasLine, "Mode");
        const useColumn = tokenColumn(useLine, "Mode");
        const result = await testFindReferences(index, typesFile, 1, 13, [
          { file: typesFile, line: 1, column: 13 },
          { file: consumerFile, line: 1, column: importedColumn },
          { file: consumerFile, line: 2, column: aliasColumn },
          { file: consumerFile, line: 3, column: useColumn },
        ]);
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        const imported = result.references.find(
          (reference) => reference.file === consumerFile && reference.range.start.line === 1,
        );
        expect(imported?.via?.importBinding).toBe("imported");
        expect(imported?.via?.import?.typeOnly).toBe(true);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("returns a default import local token after it resolves to the definition", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-import-default-refs-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export default function run() { return 1; }\n", "utf8");
        const importLine = 'import run from "./source";';
        await fsp.writeFile(consumerFile, [importLine, "run();", ""].join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);
        const localColumn = tokenColumn(importLine, "run");
        const useColumn = tokenColumn("run();", "run");
        const result = await testFindReferences(index, sourceFile, 1, 25, [
          { file: sourceFile, line: 1, column: 25 },
          { file: consumerFile, line: 1, column: localColumn },
          { file: consumerFile, line: 2, column: useColumn },
        ]);
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        const local = result.references.find(
          (reference) => reference.file === consumerFile && reference.range.start.line === 1,
        );
        expect(local?.via?.importBinding).toBe("local");
        expect(local?.via?.import).toBeDefined();
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("unifies direct and barrel import tokens without duplicate ranges", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-import-barrel-refs-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const barrelFile = path.join(root, "barrel.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export function target() { return 1; }\n", "utf8");
        await fsp.writeFile(barrelFile, 'export { target } from "./source";\n', "utf8");
        const importLine = 'import { target } from "./barrel";';
        await fsp.writeFile(consumerFile, [importLine, "target();", ""].join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, barrelFile, consumerFile]);
        const result = await indexer.findReferences(index, { file: sourceFile, line: 1, column: 17 });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        const imported = result.references.find(
          (reference) => reference.file === consumerFile && reference.range.start.line === 1,
        );
        const use = result.references.find(
          (reference) => reference.file === consumerFile && reference.range.start.line === 2,
        );
        const reexport = result.references.find((reference) => reference.file === barrelFile);
        expect(imported?.via?.importBinding).toBe("imported");
        expect(imported?.via?.import).toBeDefined();
        expect(use?.via?.import).toBeDefined();
        expect(use?.via?.importBinding).toBeUndefined();
        expect(reexport?.via?.reexport).toBe(true);
        expect(uniqueReferenceSiteCount(result)).toBe(result.references.length);
        const consumerImportSites = result.references.filter(
          (reference) => reference.file === consumerFile && reference.range.start.line === 1,
        );
        expect(consumerImportSites).toHaveLength(1);
        expect(result.referenceCoverage.state).toBe("complete");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not count a namespace import declaration as a per-export reference", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-import-namespace-refs-"));
      try {
        const typesFile = path.join(root, "types.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(typesFile, "export enum Mode {\n  Light,\n}\n", "utf8");
        await fsp.writeFile(
          consumerFile,
          ['import * as shared from "./types";', "const selected = shared.Mode;", ""].join("\n"),
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [typesFile, consumerFile]);
        const result = await indexer.findReferences(index, { file: typesFile, line: 1, column: 13 });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(
          result.references.some(
            (reference) => reference.file === consumerFile && reference.via?.importBinding !== undefined,
          ),
        ).toBe(false);
        const member = result.references.find(
          (reference) => reference.file === consumerFile && reference.via?.namespaceMember === "Mode",
        );
        expect(member).toBeDefined();
        expect(member?.range.start.line).toBe(2);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not attribute shadowed local uses to an imported binding", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-import-shadow-refs-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export function target() { return 1; }\n", "utf8");
        await fsp.writeFile(
          consumerFile,
          [
            'import { target } from "./source";',
            "function wrap() {",
            "  const target = 2;",
            "  return target;",
            "}",
            "export const used = target;",
            "",
          ].join("\n"),
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);
        const result = await indexer.findReferences(index, { file: sourceFile, line: 1, column: 17 });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(
          result.references.some((reference) => reference.file === consumerFile && reference.range.start.line === 3),
        ).toBe(false);
        expect(
          result.references.some((reference) => reference.file === consumerFile && reference.range.start.line === 4),
        ).toBe(false);
        expectReferenceAt(result, consumerFile, 1);
        expectReferenceAt(result, consumerFile, 6);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("marks parser-degraded candidate files as partial coverage", async () => {
      useTypeScriptEngine("parser fault injection");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-import-degraded-refs-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export function target() { return 1; }\n", "utf8");
        await fsp.writeFile(consumerFile, 'import { target } from "./source";\ntarget();\n', "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);
        markCandidateParserDegraded(index, consumerFile);
        const result = await indexer.findReferences(index, { file: sourceFile, line: 1, column: 17 });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.referenceCoverage.state).toBe("partial");
        expect(result.referenceCoverage.reasons).toEqual(["parser_degraded"]);
        expect(result.referenceCoverage.affectedFiles).toEqual([consumerFile]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("marks coverage partial when the degraded-file report omits a candidate after its cap", async () => {
      useTypeScriptEngine("parser fault injection");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-import-capped-degraded-refs-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export function target() { return 1; }\n", "utf8");
        await fsp.writeFile(consumerFile, 'import { target } from "./source";\ntarget();\n', "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);
        markCandidateParserDegraded(index, path.join(root, "listed.ts").replace(/\\/g, "/"));
        const parser = index.buildReport?.backend?.parser;
        if (!parser) throw new Error("Expected parser degradation report");
        parser.total = 21;
        parser.files = Array.from({ length: 20 }, (_, entryIndex) => ({
          file: path.join(root, `listed-${entryIndex}.ts`).replace(/\\/g, "/"),
          languageId: "typescript",
        }));

        const result = await indexer.findReferences(index, { file: sourceFile, line: 1, column: 17 });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.referenceCoverage.state).toBe("partial");
        expect(result.referenceCoverage.reasons).toEqual(["parser_degraded"]);
        expect(result.referenceCoverage.affectedFiles).toBeUndefined();
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("keeps an unrelated unresolved same-name import out of references and points to the doubt", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-import-unrelated-unresolved-refs-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const otherFile = path.join(root, "other.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export function Mode() { return 1; }\n", "utf8");
        await fsp.writeFile(otherFile, 'import { Mode } from "not-a-real-package";\n', "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, otherFile]);
        const result = await indexer.findReferences(index, { file: sourceFile, line: 1, column: 17 });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        const doubted = {
          scope: "indexed_candidates",
          state: "partial",
          reasons: ["unaccounted_occurrence"],
          unaccountedOccurrence: {
            file: otherFile,
            range: {
              start: { line: 1, column: 10, index: 9 },
              end: { line: 1, column: 14, index: 13 },
            },
          },
        };
        const proven = { scope: "indexed_candidates", state: "complete" };
        expect(result.referenceCoverage).toEqual(byEngine("a name of an outside module", doubted, proven));
        expect(result.references.some((reference) => reference.file === otherFile)).toBe(false);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("reports unresolved_import only for a structurally linked unresolved name", async () => {
      useTypeScriptEngine("module rows");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-import-linked-unresolved-refs-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export function target() { return 1; }\n", "utf8");
        await fsp.writeFile(consumerFile, 'import { target } from "./source";\n', "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);
        const sourceModule = index.byFile.get(fileIdentityKey(sourceFile));
        const def = sourceModule?.locals.find((local) => local.localName === "target");
        if (!sourceModule || !def) throw new Error("Expected source definition");
        sourceModule.exports = [];
        sourceModule.locals = sourceModule.locals.filter((local) => local.localName !== "target");
        index.exportCache.clear();
        const result = await indexer.findReferences(index, { def });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.referenceCoverage.state).toBe("partial");
        expect(result.referenceCoverage.reasons).toEqual(["unresolved_import"]);
        expect(result.referenceCoverage.affectedFiles).toEqual([consumerFile]);
        expect(result.references.some((reference) => reference.file === consumerFile)).toBe(false);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
    it("reports unresolved imports through an aliased re-export chain", async () => {
      useTypeScriptEngine("module rows");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-import-aliased-reexport-unresolved-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const barrelFile = path.join(root, "barrel.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export function target() { return 1; }\n", "utf8");
        await fsp.writeFile(barrelFile, 'export { target as renamed } from "./source";\n', "utf8");
        await fsp.writeFile(consumerFile, 'import { renamed } from "./barrel";\n', "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, barrelFile, consumerFile]);
        const sourceModule = index.byFile.get(fileIdentityKey(sourceFile));
        const def = sourceModule?.locals.find((local) => local.localName === "target");
        if (!sourceModule || !def) throw new Error("Expected source definition");
        sourceModule.exports = [];
        sourceModule.locals = sourceModule.locals.filter((local) => local.localName !== "target");
        index.exportCache.clear();

        const result = await indexer.findReferences(index, { def });

        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.referenceCoverage.state).toBe("partial");
        expect(result.referenceCoverage.reasons).toContain("unresolved_import");
        expect(result.referenceCoverage.affectedFiles).toContain(consumerFile);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not lower coverage for an unrelated alias on a barrel that also reaches the definition", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-import-aliased-reexport-unrelated-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const otherFile = path.join(root, "other.ts").replace(/\\/g, "/");
        const barrelFile = path.join(root, "barrel.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export function target() { return 1; }\n", "utf8");
        await fsp.writeFile(otherFile, "export function other() { return 2; }\n", "utf8");
        await fsp.writeFile(
          barrelFile,
          ['export { target as renamed } from "./source";', 'export { other as target } from "./other";', ""].join(
            "\n",
          ),
          "utf8",
        );
        await fsp.writeFile(consumerFile, 'import { target } from "./barrel";\ntarget();\n', "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, otherFile, barrelFile, consumerFile]);

        const result = await indexer.findReferences(index, { file: sourceFile, line: 1, column: 17 });

        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
        expect(result.references.some((reference) => reference.file === consumerFile)).toBe(false);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("marks exact maxReferences truncation as partial coverage", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-import-truncation-refs-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export function target() { return 1; }\n", "utf8");
        await fsp.writeFile(consumerFile, 'import { target } from "./source";\ntarget();\n', "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);
        const result = await indexer.findReferences(
          index,
          { file: sourceFile, line: 1, column: 17 },
          { maxReferences: 1 },
        );
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.references).toHaveLength(1);
        expect(result.referenceCoverage.state).toBe("partial");
        expect(result.referenceCoverage.reasons).toEqual(["truncated"]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("preserves coverage when the reference cache bounds a complete result", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-import-cache-bound-refs-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export function target() { return 1; }\n", "utf8");
        await fsp.writeFile(consumerFile, 'import { target } from "./source";\ntarget();\n', "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);
        const def = index.byFile.get(fileIdentityKey(sourceFile))?.locals.find((local) => local.localName === "target");
        if (!def) throw new Error("Expected target definition");
        const cache = createReferenceLookupCache();
        const unbounded = await cache.get(index, def);
        const bounded = await cache.get(index, def, { maxReferences: 1 });
        const unboundedAgain = await cache.get(index, def);
        expect(unbounded.status).toBe("ok");
        expect(bounded.status).toBe("ok");
        expect(unboundedAgain.status).toBe("ok");
        if (unbounded.status !== "ok" || bounded.status !== "ok" || unboundedAgain.status !== "ok") return;
        expect(unbounded.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
        expect(bounded.references).toHaveLength(1);
        expect(bounded.referenceCoverage.state).toBe("partial");
        expect(bounded.referenceCoverage.reasons).toEqual(["truncated"]);
        expect(unboundedAgain.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
        expect(unboundedAgain.references.length).toBeGreaterThan(1);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("keeps complete indexed-candidate coverage for an unused export", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-unused-export-coverage-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export function unused() { return 1; }\n", "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile]);
        const result = await indexer.findReferences(index, { file: sourceFile, line: 1, column: 17 });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.references).toHaveLength(1);
        expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("keeps complete coverage for an unused export when maxReferences is 1", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-unused-export-maxrefs-coverage-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export function unused() { return 1; }\n", "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile]);
        const result = await indexer.findReferences(
          index,
          { file: sourceFile, line: 1, column: 17 },
          { maxReferences: 1 },
        );
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(result.references).toHaveLength(1);
        expect(result.references[0]?.file).toBe(sourceFile);
        expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("applies the import-binding contract to const enum owners", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-const-enum-import-refs-"));
      try {
        const typesFile = path.join(root, "types.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(typesFile, "export const enum Mode {\n  Light,\n}\n", "utf8");
        const importLine = 'import { Mode } from "./types";';
        const useLine = "const selected = Mode.Light;";
        await fsp.writeFile(consumerFile, [importLine, useLine, ""].join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [typesFile, consumerFile]);
        const importedColumn = tokenColumn(importLine, "Mode");
        const useColumn = tokenColumn(useLine, "Mode");
        const result = await testFindReferences(index, typesFile, 1, 19, [
          { file: typesFile, line: 1, column: 19 },
          { file: consumerFile, line: 1, column: importedColumn },
          { file: consumerFile, line: 2, column: useColumn },
        ]);
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        const imported = result.references.find(
          (reference) => reference.file === consumerFile && reference.range.start.line === 1,
        );
        expect(imported?.via?.importBinding).toBe("imported");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  it("keeps nearest verbatim aliases separate from sibling and reopened namespace blocks", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-verbatim-scoped-references-"));
    try {
      const useLines = [
        "namespace Outer {",
        "  using @B = N.First;",
        "  class One { void M() { B.Run(); } }",
        "  namespace Inner {",
        "    using B = Q;",
        "    class Two { void M() { @B.Second.Run(); } }",
        "  }",
        "}",
        "namespace Sibling { using Other; class Three { void M() { B.Run(); } } }",
        "namespace Outer { using Other; class Four { void M() { @B.Run(); } } }",
      ];
      const declaration = "public static void Run() {}";
      const sources = {
        "First.cs": `namespace N;\npublic class First { ${declaration} }\n`,
        "Second.cs": `namespace Q;\npublic class Second { ${declaration} }\n`,
        "Decoy.cs": `namespace Other;\npublic class B { ${declaration} }\n`,
      };
      const paths = await writeFixtureFiles(root, { ...sources, "Use.cs": useLines.join("\n") });
      const index = await createTestIndexFromFiles(root, Object.values(paths));
      for (const [file, expected] of [
        ["First.cs", [3]],
        ["Second.cs", [6]],
        ["Decoy.cs", [9, 10]],
      ] as const) {
        const result = await indexer.findReferences(index, {
          file: paths[file]!,
          line: 2,
          column: sources[file].split("\n")[1]!.indexOf("Run") + 1,
        });
        expect(result.status, file).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected scoped alias references");
        expect(result.referenceCoverage.state, file).toBe("complete");
        expect(
          result.references
            .filter((reference) => reference.file === paths["Use.cs"])
            .map((reference) => reference.range.start.line),
          file,
        ).toEqual(expected);
        for (const line of expected) {
          const goto = await goToDefinition(index, {
            file: paths["Use.cs"]!,
            line,
            column: columnInLines(useLines, line, "Run"),
          });
          expect(goto.status, `${file}:${line}`).toBe("ok");
          if (goto.status !== "ok") throw new Error("Expected scoped alias navigation");
          expect(goto.definition.file, `${file}:${line}`).toBe(paths[file]);
        }
      }
      const graph = await buildSymbolGraphDetailed(index);
      const calls = graph.edges.flatMap((edge) => {
        if (edge.label !== "calls" || graph.nodes.get(edge.from)?.file !== paths["Use.cs"]) return [];
        return [`${edge.site?.range.start.line}:${path.basename(graph.nodes.get(edge.to)!.file)}`];
      });
      expect(calls.sort()).toEqual(["10:Decoy.cs", "3:First.cs", "6:Second.cs", "9:Decoy.cs"]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  describe("cross-language import binding references", () => {
    const cases: Array<{
      label: string;
      files: Record<string, string>;
      sourceFile: string;
      consumerFile: string;
      exportedName: string;
      importedName: string;
      importedOccurrence?: number;
      localName?: string;
      localOccurrence?: number;
      definitionLine: number;
      importLine: number;
      usageLine: number;
      usageName: string;
    }> = [
      {
        label: "Java unaliased import",
        files: {
          "pkg/Target.java": ["package pkg;", "public class Target {}", ""].join("\n"),
          "Consumer.java": ["import pkg.Target;", "class Consumer {", "  Target value;", "}", ""].join("\n"),
        },
        sourceFile: "pkg/Target.java",
        consumerFile: "Consumer.java",
        exportedName: "Target",
        importedName: "Target",
        definitionLine: 2,
        importLine: 1,
        usageLine: 3,
        usageName: "Target",
      },
      {
        label: "Kotlin explicit alias",
        files: {
          "pkg/Target.kt": ["package pkg", "class Target", ""].join("\n"),
          "Consumer.kt": ["import pkg.Target as LocalTarget", "fun use() {", "  LocalTarget()", "}", ""].join("\n"),
        },
        sourceFile: "pkg/Target.kt",
        consumerFile: "Consumer.kt",
        exportedName: "Target",
        importedName: "Target",
        localName: "LocalTarget",
        definitionLine: 2,
        importLine: 1,
        usageLine: 3,
        usageName: "LocalTarget",
      },
      {
        label: "Python explicit alias",
        files: {
          "source.py": ["def target():", "    return 1", ""].join("\n"),
          "consumer.py": ["from source import target as local_target", "local_target()", ""].join("\n"),
        },
        sourceFile: "source.py",
        consumerFile: "consumer.py",
        exportedName: "target",
        importedName: "target",
        localName: "local_target",
        definitionLine: 1,
        importLine: 1,
        usageLine: 2,
        usageName: "local_target",
      },
      {
        label: "PHP grouped alias",
        files: {
          "source.php": ["<?php", "namespace App;", "class Target", "{", "}", ""].join("\n"),
          "consumer.php": [
            "<?php",
            "use App\\{Target /* Target */ as LocalTarget /* LocalTarget */};",
            "$x = new LocalTarget();",
            "",
          ].join("\n"),
        },
        sourceFile: "source.php",
        consumerFile: "consumer.php",
        exportedName: "Target",
        importedName: "Target",
        localName: "LocalTarget",
        definitionLine: 3,
        importLine: 2,
        usageLine: 3,
        usageName: "LocalTarget",
      },
      {
        label: "Rust grouped alias",
        files: {
          "source.rs": ["pub fn target() {}", ""].join("\n"),
          "consumer.rs": [
            "mod source;",
            "use source::{target as local_target};",
            "fn run() {",
            "    local_target();",
            "}",
            "",
          ].join("\n"),
        },
        sourceFile: "source.rs",
        consumerFile: "consumer.rs",
        exportedName: "target",
        importedName: "target",
        localName: "local_target",
        definitionLine: 1,
        importLine: 2,
        usageLine: 4,
        usageName: "local_target",
      },
      {
        label: "C# alias using",
        files: {
          "Utils.cs": ["namespace Utils {", "  public class Target {}", "}", ""].join("\n"),
          "Consumer.cs": ["using AliasType = Utils.Target;", "class Consumer {", "  AliasType value;", "}", ""].join(
            "\n",
          ),
        },
        sourceFile: "Utils.cs",
        consumerFile: "Consumer.cs",
        exportedName: "Target",
        importedName: "Target",
        localName: "AliasType",
        definitionLine: 2,
        importLine: 1,
        usageLine: 3,
        usageName: "AliasType",
      },
      {
        label: "C# verbatim alias with plain use",
        files: {
          "Utils.cs": "namespace Utils { public class Target {} }\n",
          "Consumer.cs": "using @AliasType = Utils.Target;\nclass Consumer { AliasType value; }\n",
        },
        sourceFile: "Utils.cs",
        consumerFile: "Consumer.cs",
        exportedName: "Target",
        importedName: "Target",
        localName: "@AliasType",
        definitionLine: 1,
        importLine: 1,
        usageLine: 2,
        usageName: "AliasType",
      },
      {
        label: "C# plain alias with verbatim use",
        files: {
          "Utils.cs": "namespace Utils { public class Target {} }\n",
          "Consumer.cs": "using AliasType = Utils.Target;\nclass Consumer { @AliasType value; }\n",
        },
        sourceFile: "Utils.cs",
        consumerFile: "Consumer.cs",
        exportedName: "Target",
        importedName: "Target",
        localName: "AliasType",
        definitionLine: 1,
        importLine: 1,
        usageLine: 2,
        usageName: "@AliasType",
      },
      {
        label: "Swift dotted symbol import",
        files: {
          "Utils.swift": ["public struct Target {}", ""].join("\n"),
          "Consumer.swift": [
            "import struct Utils.Target /* outer /* inner */ Target */ // Target",
            "func use() {",
            "  Target()",
            "}",
            "",
          ].join("\n"),
        },
        sourceFile: "Utils.swift",
        consumerFile: "Consumer.swift",
        exportedName: "Target",
        importedName: "Target",
        definitionLine: 1,
        importLine: 1,
        usageLine: 3,
        usageName: "Target",
      },
      {
        label: "JavaScript destructured CommonJS require",
        files: {
          "source.js": "export function target() { return 1; }\n",
          "consumer.js": [
            'const { target: localTarget /* target: localTarget */ } = require("./source");',
            "localTarget();",
            "",
          ].join("\n"),
        },
        sourceFile: "source.js",
        consumerFile: "consumer.js",
        exportedName: "target",
        importedName: "target",
        localName: "localTarget",
        definitionLine: 1,
        importLine: 1,
        usageLine: 2,
        usageName: "localTarget",
      },
      {
        label: "TypeScript same-spelling alias",
        files: {
          "source.ts": "export class Target {}\n",
          "consumer.ts": ['import { Target as Target } from "./source";', "new Target();", ""].join("\n"),
        },
        sourceFile: "source.ts",
        consumerFile: "consumer.ts",
        exportedName: "Target",
        importedName: "Target",
        localName: "Target",
        localOccurrence: 1,
        definitionLine: 1,
        importLine: 1,
        usageLine: 2,
        usageName: "Target",
      },
      {
        label: "Python same-spelling alias",
        files: {
          "source.py": "class Target:\n    pass\n",
          "consumer.py": ["from source import Target as Target", "Target()", ""].join("\n"),
        },
        sourceFile: "source.py",
        consumerFile: "consumer.py",
        exportedName: "Target",
        importedName: "Target",
        localName: "Target",
        localOccurrence: 1,
        definitionLine: 1,
        importLine: 1,
        usageLine: 2,
        usageName: "Target",
      },
      {
        label: "PHP same-spelling alias",
        files: {
          "source.php": ["<?php", "namespace App;", "class Target {}", ""].join("\n"),
          "consumer.php": ["<?php", "use App\\Target as Target;", "new Target();", ""].join("\n"),
        },
        sourceFile: "source.php",
        consumerFile: "consumer.php",
        exportedName: "Target",
        importedName: "Target",
        localName: "Target",
        localOccurrence: 1,
        definitionLine: 3,
        importLine: 2,
        usageLine: 3,
        usageName: "Target",
      },
      {
        label: "Rust same-spelling alias",
        files: {
          "source.rs": "pub fn target() {}\n",
          "consumer.rs": ["mod source;", "use source::target as target;", "fn run() { target(); }", ""].join("\n"),
        },
        sourceFile: "source.rs",
        consumerFile: "consumer.rs",
        exportedName: "target",
        importedName: "target",
        localName: "target",
        localOccurrence: 1,
        definitionLine: 1,
        importLine: 2,
        usageLine: 3,
        usageName: "target",
      },
      {
        label: "Kotlin same-spelling alias",
        files: {
          "pkg/Target.kt": ["package pkg", "class Target", ""].join("\n"),
          "Consumer.kt": [
            "import pkg./* outer /* inner */ Target */Target as Target // Target",
            "fun use() { Target() }",
            "",
          ].join("\n"),
        },
        importedOccurrence: 1,
        sourceFile: "pkg/Target.kt",
        consumerFile: "Consumer.kt",
        exportedName: "Target",
        importedName: "Target",
        localName: "Target",
        localOccurrence: 2,
        definitionLine: 2,
        importLine: 1,
        usageLine: 2,
        usageName: "Target",
      },
      {
        label: "C# same-spelling alias",
        files: {
          "Utils.cs": ["namespace Utils {", "  public class Target {}", "}", ""].join("\n"),
          "Consumer.cs": ["using Target = Utils.Target;", "class Consumer { Target value; }", ""].join("\n"),
        },
        sourceFile: "Utils.cs",
        consumerFile: "Consumer.cs",
        exportedName: "Target",
        importedName: "Target",
        importedOccurrence: 1,
        localName: "Target",
        localOccurrence: 0,
        definitionLine: 2,
        importLine: 1,
        usageLine: 2,
        usageName: "Target",
      },
      {
        label: "CommonJS same-spelling alias",
        files: {
          "source.js": "export function target() { return 1; }\n",
          "consumer.js": ['const { target: target } = require("./source");', "target();", ""].join("\n"),
        },
        sourceFile: "source.js",
        consumerFile: "consumer.js",
        exportedName: "target",
        importedName: "target",
        localName: "target",
        localOccurrence: 1,
        definitionLine: 1,
        importLine: 1,
        usageLine: 2,
        usageName: "target",
      },
    ];

    for (const testCase of cases) {
      it(`returns import declaration tokens for ${testCase.label}`, async () => {
        useTypeScriptEngine("a Python list that needs no doubt", /Python same-spelling alias/);
        const root = await fsp.mkdtemp(
          path.join(os.tmpdir(), `cg-xl-import-${testCase.label.toLowerCase().replace(/\s+/g, "-")}-`),
        );
        try {
          const written = new Map<string, string>();
          for (const [relativePath, contents] of Object.entries(testCase.files)) {
            const absolutePath = path.join(root, relativePath).replace(/\\/g, "/");
            await fsp.mkdir(path.dirname(absolutePath), { recursive: true });
            await fsp.writeFile(absolutePath, contents, "utf8");
            written.set(relativePath, absolutePath);
          }
          const sourceFile = written.get(testCase.sourceFile);
          const consumerFile = written.get(testCase.consumerFile);
          if (!sourceFile || !consumerFile) throw new Error(`Expected files for ${testCase.label}`);

          const sourceLine = (testCase.files[testCase.sourceFile] ?? "").split("\n")[testCase.definitionLine - 1] ?? "";
          const importSource = (testCase.files[testCase.consumerFile] ?? "").split("\n")[testCase.importLine - 1] ?? "";
          const usageSource = (testCase.files[testCase.consumerFile] ?? "").split("\n")[testCase.usageLine - 1] ?? "";
          const definitionColumn = tokenColumn(sourceLine, testCase.exportedName);
          const importedColumn = tokenColumn(importSource, testCase.importedName, testCase.importedOccurrence ?? 0);
          const localColumn = testCase.localName
            ? tokenColumn(importSource, testCase.localName, testCase.localOccurrence ?? 0)
            : undefined;
          const usageColumn = tokenColumn(usageSource, testCase.usageName);
          const expected = [
            { file: sourceFile, line: testCase.definitionLine, column: definitionColumn },
            { file: consumerFile, line: testCase.importLine, column: importedColumn },
            ...(localColumn === undefined
              ? []
              : [{ file: consumerFile, line: testCase.importLine, column: localColumn }]),
            { file: consumerFile, line: testCase.usageLine, column: usageColumn },
          ];

          const index = await createTestIndexFromFiles(root, [...written.values()]);
          const result = await testFindReferences(
            index,
            sourceFile,
            testCase.definitionLine,
            definitionColumn,
            expected,
          );

          expect(result.status).toBe("ok");
          if (result.status !== "ok") return;
          const imported = findReferenceSite(result, consumerFile, testCase.importLine, importedColumn);
          const usage = findReferenceSite(result, consumerFile, testCase.usageLine, usageColumn);
          expect(imported?.via?.importBinding).toBe("imported");
          expect(imported?.via?.import).toBeDefined();
          if (localColumn !== undefined) {
            const local = findReferenceSite(result, consumerFile, testCase.importLine, localColumn);
            expect(local?.via?.importBinding).toBe("local");
            expect(local?.via?.import).toBeDefined();
            expect(local?.range.start.column).not.toBe(imported?.range.start.column);
          } else {
            expect(
              result.references.some(
                (reference) =>
                  reference.file === consumerFile &&
                  reference.range.start.line === testCase.importLine &&
                  reference.via?.importBinding === "local",
              ),
            ).toBe(false);
          }
          expect(usage?.via?.import).toBeDefined();
          expect(usage?.via?.importBinding).toBeUndefined();
          expect(uniqueReferenceSiteCount(result)).toBe(result.references.length);
        } finally {
          await fsp.rm(root, { recursive: true, force: true });
        }
      });
    }

    it("keeps CommonJS default-value references out of the local binding declaration range", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cjs-binding-default-"));
      try {
        const sourceFile = path.join(root, "source.js").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.js").replace(/\\/g, "/");
        const sourceLine = "export function target() { return 1; }";
        const importLine = 'const { target: localTarget = localTarget } = require("./source");';
        await fsp.writeFile(sourceFile, `${sourceLine}\n`, "utf8");
        await fsp.writeFile(consumerFile, `${importLine}\nlocalTarget();\n`, "utf8");

        const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);
        const result = await indexer.findReferences(index, {
          file: sourceFile,
          line: 1,
          column: tokenColumn(sourceLine, "target"),
        });

        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        const importedColumn = tokenColumn(importLine, "target");
        const localBindingColumn = tokenColumn(importLine, "localTarget");
        const defaultReferenceColumn = tokenColumn(importLine, "localTarget", 1);
        const isImport = byEngine("a default in a loaded pattern", true, false);
        const imported = findReferenceSite(result, consumerFile, 1, importedColumn);
        expect(imported?.via?.importBinding).toBe(isImport ? "imported" : undefined);
        expect(!!imported).toBe(true);
        const local = findReferenceSite(result, consumerFile, 1, localBindingColumn);
        expect(local?.via?.importBinding).toBe(isImport ? "local" : undefined);
        expect(!!local).toBe(isImport);
        expect(
          result.references.some(
            (reference) =>
              reference.file === consumerFile &&
              reference.range.start.line === 1 &&
              reference.range.start.column === defaultReferenceColumn &&
              reference.via?.importBinding !== undefined,
          ),
        ).toBe(false);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("keeps grouped import aliases from claiming another binding's same-spelled token", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-xl-import-grouped-alias-collision-"));
      try {
        const sourceFile = path.join(root, "source.rs").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.rs").replace(/\\/g, "/");
        const source = ["pub fn Bar() {}", "pub fn Baz() {}", ""].join("\n");
        const importLine = "use source::{Bar /* Bar /* Bar */ Bar */ as X, Baz as Bar};";
        const consumer = ["mod source;", importLine, "fn run() {", "    X();", "    Bar();", "}", ""].join("\n");
        await fsp.writeFile(sourceFile, source, "utf8");
        await fsp.writeFile(consumerFile, consumer, "utf8");

        const barDefinitionColumn = tokenColumn("pub fn Bar() {}", "Bar");
        const bazDefinitionColumn = tokenColumn("pub fn Baz() {}", "Baz");
        const importedBarColumn = tokenColumn(importLine, "Bar");
        const localXColumn = tokenColumn(importLine, "X");
        const importedBazColumn = tokenColumn(importLine, "Baz");
        const commentBarColumn = tokenColumn(importLine, "Bar", 1);
        const localBarColumn = tokenColumn(importLine, "Bar", 4);
        const usageXColumn = tokenColumn("    X();", "X");
        const usageBarColumn = tokenColumn("    Bar();", "Bar");
        expect(importedBarColumn).not.toBe(localBarColumn);

        const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);

        const barResult = await testFindReferences(index, sourceFile, 1, barDefinitionColumn, [
          { file: sourceFile, line: 1, column: barDefinitionColumn },
          { file: consumerFile, line: 2, column: importedBarColumn },
          { file: consumerFile, line: 2, column: localXColumn },
          { file: consumerFile, line: 4, column: usageXColumn },
        ]);
        expect(barResult.status).toBe("ok");
        if (barResult.status !== "ok") return;
        const barImported = findReferenceSite(barResult, consumerFile, 2, importedBarColumn);
        const barLocal = findReferenceSite(barResult, consumerFile, 2, localXColumn);
        const barUsage = findReferenceSite(barResult, consumerFile, 4, usageXColumn);
        expect(barImported?.via?.importBinding).toBe("imported");
        expect(barImported?.via?.import).toMatchObject({ imported: "Bar", local: "X" });
        expect(barLocal?.via?.importBinding).toBe("local");
        expect(barLocal?.via?.import).toMatchObject({ imported: "Bar", local: "X" });
        expect(barLocal?.range.start.column).not.toBe(barImported?.range.start.column);
        expect(barUsage?.via?.import).toBeDefined();
        expect(barUsage?.via?.importBinding).toBeUndefined();
        expect(findReferenceSite(barResult, consumerFile, 2, localBarColumn)).toBeUndefined();
        expect(findReferenceSite(barResult, consumerFile, 2, importedBazColumn)).toBeUndefined();
        expect(findReferenceSite(barResult, consumerFile, 2, commentBarColumn)).toBeUndefined();
        expect(uniqueReferenceSiteCount(barResult)).toBe(barResult.references.length);

        const bazResult = await testFindReferences(index, sourceFile, 2, bazDefinitionColumn, [
          { file: sourceFile, line: 2, column: bazDefinitionColumn },
          { file: consumerFile, line: 2, column: importedBazColumn },
          { file: consumerFile, line: 2, column: localBarColumn },
          { file: consumerFile, line: 5, column: usageBarColumn },
        ]);
        expect(bazResult.status).toBe("ok");
        if (bazResult.status !== "ok") return;
        const bazImported = findReferenceSite(bazResult, consumerFile, 2, importedBazColumn);
        const bazLocal = findReferenceSite(bazResult, consumerFile, 2, localBarColumn);
        const bazUsage = findReferenceSite(bazResult, consumerFile, 5, usageBarColumn);
        expect(bazImported?.via?.importBinding).toBe("imported");
        expect(bazImported?.via?.import).toMatchObject({ imported: "Baz", local: "Bar" });
        expect(bazLocal?.via?.importBinding).toBe("local");
        expect(bazLocal?.via?.import).toMatchObject({ imported: "Baz", local: "Bar" });
        expect(bazLocal?.range.start.column).not.toBe(bazImported?.range.start.column);
        expect(bazUsage?.via?.import).toBeDefined();
        expect(bazUsage?.via?.importBinding).toBeUndefined();
        expect(findReferenceSite(bazResult, consumerFile, 2, importedBarColumn)).toBeUndefined();
        expect(findReferenceSite(bazResult, consumerFile, 2, localXColumn)).toBeUndefined();
        expect(findReferenceSite(bazResult, consumerFile, 2, commentBarColumn)).toBeUndefined();
        expect(uniqueReferenceSiteCount(bazResult)).toBe(bazResult.references.length);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("TypeScript method references", () => {
    it("finds class method references only through verified receivers", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-method-refs-"));
      try {
        const serviceFile = path.join(root, "service.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(
          serviceFile,
          [
            "export class Service {",
            "  run(value: number) {",
            "    return value;",
            "  }",
            "}",
            "export class Other {",
            "  run(value: number) {",
            "    return value;",
            "  }",
            "}",
            "",
          ].join("\n"),
          "utf8",
        );
        await fsp.writeFile(
          consumerFile,
          [
            'import { Other, Service } from "./service";',
            "new Service().run(1);",
            "const service = new Service();",
            "service.run(2);",
            "new Other().run(3);",
            "",
          ].join("\n"),
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [serviceFile, consumerFile]);

        const result = await testFindReferences(index, serviceFile, 2, 3, [
          { file: serviceFile, line: 2, column: 3 },
          { file: consumerFile, line: 2, column: 15 },
          { file: consumerFile, line: 4, column: 9 },
        ]);

        expect(result.status).toBe("ok");
        expectReferenceAt(result, serviceFile, 2);
        expectReferenceAt(result, consumerFile, 2);
        expectReferenceAt(result, consumerFile, 4);
        if (result.status === "ok") {
          expect(
            result.references.some((reference) => reference.file === consumerFile && reference.range.start.line === 5),
          ).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not treat class methods as module namespace exports", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-method-refs-namespace-export-"));
      try {
        const serviceFile = path.join(root, "service.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(serviceFile, "export class Service {\n  run(): void {}\n}\n", "utf8");
        await fsp.writeFile(
          consumerFile,
          'import * as api from "./service";\napi.run();\nconst service = new api.Service();\nservice.run();\n',
          "utf8",
        );

        const index = await createTestIndexFromFiles(root, [serviceFile, consumerFile]);
        const result = await indexer.findReferences(index, { file: serviceFile, line: 2, column: 3 });

        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.references).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                file: serviceFile,
                range: expect.objectContaining({
                  start: expect.objectContaining({ line: 2 }),
                }),
              }),
            ]),
          );
          expect(
            result.references.some((reference) => reference.file === consumerFile && reference.range.start.line === 2),
          ).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("cross-language method references", () => {
    const cases: Array<{
      label: string;
      fileName: string;
      source: string;
      definition: { line: number; column: number };
      expectedLines: number[];
      rejectedLines: number[];
    }> = [
      {
        label: "Java",
        fileName: "Service.java",
        source: [
          "class Service {",
          "  int run(int value) { return value; }",
          "}",
          "class Other {",
          "  int run(int value) { return value; }",
          "}",
          "class Consumer {",
          "  int test() {",
          "    Service service = new Service();",
          "    return service.run(1) + new Other().run(2);",
          "  }",
          "}",
          "",
        ].join("\n"),
        definition: { line: 2, column: 7 },
        expectedLines: [2, 10],
        rejectedLines: [5],
      },
      {
        label: "C#",
        fileName: "Service.cs",
        source: [
          "class Service {",
          "  public int Run(int value) { return value; }",
          "}",
          "class Other {",
          "  public int Run(int value) { return value; }",
          "}",
          "class Consumer {",
          "  int Test() {",
          "    Service service = new Service();",
          "    return service.Run(1) + new Other().Run(2);",
          "  }",
          "}",
          "",
        ].join("\n"),
        definition: { line: 2, column: 14 },
        expectedLines: [2, 10],
        rejectedLines: [5],
      },
      {
        label: "Rust",
        fileName: "service.rs",
        source: [
          "struct Service;",
          "impl Service {",
          "  fn run(&self, value: i32) -> i32 { value }",
          "}",
          "struct Other;",
          "impl Other {",
          "  fn run(&self, value: i32) -> i32 { value }",
          "}",
          "fn test() -> i32 {",
          "  let service = Service;",
          "  service.run(1) + Other.run(2)",
          "}",
          "",
        ].join("\n"),
        definition: { line: 3, column: 6 },
        expectedLines: [3, 11],
        rejectedLines: [7],
      },
    ];

    for (const testCase of cases) {
      it(`finds ${testCase.label} method references only through verified receivers`, async () => {
        const root = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-${testCase.label.toLowerCase()}-method-refs-`));
        try {
          const file = path.join(root, testCase.fileName).replace(/\\/g, "/");
          await fsp.writeFile(file, testCase.source, "utf8");
          const index = await createTestIndexFromFiles(root, [file]);

          const sourceLines = testCase.source.split("\n");
          const definitionLine = sourceLines[testCase.definition.line - 1] ?? "";
          const methodName = definitionLine.match(/\b([A-Za-z_]\w*)\s*\(/)?.[1];
          if (!methodName) {
            throw new Error(`Expected a method name in ${testCase.label} definition`);
          }
          const expectedReferences = testCase.expectedLines.map((line) => {
            const column = (sourceLines[line - 1] ?? "").indexOf(methodName) + 1;
            if (column < 1) {
              throw new Error(`Expected ${methodName} on line ${line} for ${testCase.label}`);
            }
            return { file, line, column };
          });
          const result = await testFindReferences(
            index,
            file,
            testCase.definition.line,
            testCase.definition.column,
            expectedReferences,
          );

          expect(result.status).toBe("ok");
          for (const line of testCase.expectedLines) {
            expectReferenceAt(result, file, line);
          }
          if (result.status === "ok") {
            for (const line of testCase.rejectedLines) {
              expect(
                result.references.some((reference) => reference.file === file && reference.range.start.line === line),
              ).toBe(false);
            }
          }
        } finally {
          await fsp.rm(root, { recursive: true, force: true });
        }
      });
    }
  });

  describe("unqualified same-name method resolution across files", () => {
    const cases: Array<{
      label: string;
      fileName: string;
      source: string;
      ownDefinition: { line: number; column: number };
      callsiteLine: number;
      expectsOwnMethodReference: boolean;
      otherDefinition: { line: number; column: number };
    }> = [
      {
        label: "Java",
        fileName: "Main.java",
        source: [
          "class Main {",
          "  void helper() { }",
          "  void run() {",
          "    helper();",
          "  }",
          "}",
          "class Other {",
          "  void helper() { }",
          "}",
          "",
        ].join("\n"),
        ownDefinition: { line: 2, column: 8 },
        callsiteLine: 4,
        expectsOwnMethodReference: true,
        otherDefinition: { line: 8, column: 8 },
      },
      {
        label: "C#",
        fileName: "Main.cs",
        source: [
          "class Main {",
          "  void Helper() { }",
          "  void Run() {",
          "    Helper();",
          "  }",
          "}",
          "class Other {",
          "  void Helper() { }",
          "}",
          "",
        ].join("\n"),
        ownDefinition: { line: 2, column: 8 },
        callsiteLine: 4,
        expectsOwnMethodReference: true,
        otherDefinition: { line: 8, column: 8 },
      },
      {
        label: "JavaScript",
        fileName: "main.js",
        source: [
          "class Main {",
          "  helper() { }",
          "  run() {",
          "    helper();",
          "  }",
          "}",
          "class Other {",
          "  helper() { }",
          "}",
          "",
        ].join("\n"),
        ownDefinition: { line: 2, column: 3 },
        callsiteLine: 4,
        expectsOwnMethodReference: false,
        otherDefinition: { line: 8, column: 3 },
      },
      {
        label: "TypeScript",
        fileName: "main.ts",
        source: [
          "class Main {",
          "  helper() { }",
          "  run() {",
          "    helper();",
          "  }",
          "}",
          "class Other {",
          "  helper() { }",
          "}",
          "",
        ].join("\n"),
        ownDefinition: { line: 2, column: 3 },
        callsiteLine: 4,
        expectsOwnMethodReference: false,
        otherDefinition: { line: 8, column: 3 },
      },
    ];
    for (const testCase of cases) {
      it(`resolves each ${testCase.label} bare call according to its receiver semantics`, async () => {
        const root = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-${testCase.label.toLowerCase()}-unqualified-`));
        try {
          const file = path.join(root, testCase.fileName).replace(/\\/g, "/");
          await fsp.writeFile(file, testCase.source, "utf8");
          const index = await createTestIndexFromFiles(root, [file]);

          const ownResult = await testFindReferences(
            index,
            file,
            testCase.ownDefinition.line,
            testCase.ownDefinition.column,
            testCase.expectsOwnMethodReference ? 2 : 1,
          );
          expect(ownResult.status).toBe("ok");
          if (ownResult.status === "ok") {
            expect(
              ownResult.references.some(
                (reference) => reference.file === file && reference.range.start.line === testCase.callsiteLine,
              ),
            ).toBe(testCase.expectsOwnMethodReference);
          }

          const otherResult = await testFindReferences(
            index,
            file,
            testCase.otherDefinition.line,
            testCase.otherDefinition.column,
            1,
          );
          expect(otherResult.status).toBe("ok");
          if (otherResult.status === "ok") {
            expect(
              otherResult.references.some(
                (reference) => reference.file === file && reference.range.start.line === testCase.callsiteLine,
              ),
            ).toBe(false);
            expect(
              otherResult.references.some(
                (reference) => reference.file === file && reference.range.start.line === testCase.ownDefinition.line,
              ),
            ).toBe(false);
          }
        } finally {
          await fsp.rm(root, { recursive: true, force: true });
        }
      });
    }
  });

  describe("JavaScript and TypeScript explicit receiver methods", () => {
    const cases = [
      {
        label: "JavaScript",
        extension: "js",
        helperSource: "export function helper() { return 42; }\n",
        mainSource: [
          'import { helper } from "./helper.js";',
          "class Widget {",
          "  helper() { return 1; }",
          "  run() {",
          "    helper();",
          "    this.helper();",
          "  }",
          "}",
          "",
        ].join("\n"),
      },
      {
        label: "TypeScript",
        extension: "ts",
        helperSource: "export function helper(): number { return 42; }\n",
        mainSource: [
          'import { helper } from "./helper.js";',
          "class Widget {",
          "  helper(): number { return 1; }",
          "  run(): number {",
          "    helper();",
          "    return this.helper();",
          "  }",
          "}",
          "",
        ].join("\n"),
      },
    ];

    for (const testCase of cases) {
      it(`keeps ${testCase.label} bare calls bound to imports and receiver calls bound to methods`, async () => {
        const root = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-${testCase.extension}-explicit-receiver-`));
        try {
          const helperFile = path.join(root, `helper.${testCase.extension}`).replace(/\\/g, "/");
          const mainFile = path.join(root, `main.${testCase.extension}`).replace(/\\/g, "/");
          await fsp.writeFile(helperFile, testCase.helperSource, "utf8");
          await fsp.writeFile(mainFile, testCase.mainSource, "utf8");
          const index = await createTestIndexFromFiles(root, [helperFile, mainFile]);

          const importedHelper = await testFindReferences(index, helperFile, 1, 17, 2);
          expect(importedHelper.status).toBe("ok");
          expectReferenceAt(importedHelper, mainFile, 5);
          if (importedHelper.status === "ok") {
            expect(
              importedHelper.references.some(
                (reference) => reference.file === mainFile && reference.range.start.line === 6,
              ),
            ).toBe(false);
          }

          const methodHelper = await testFindReferences(index, mainFile, 3, 3, 1);
          expect(methodHelper.status).toBe("ok");
          expectReferenceAt(methodHelper, mainFile, 6);
          if (methodHelper.status === "ok") {
            expect(
              methodHelper.references.some(
                (reference) => reference.file === mainFile && reference.range.start.line === 5,
              ),
            ).toBe(false);
          }
        } finally {
          await fsp.rm(root, { recursive: true, force: true });
        }
      });
    }
  });

  describe("Python match bindings and stubs", () => {
    it("finds exact references for pattern bindings and stub exports", async () => {
      const fixturePath = path.resolve(process.cwd(), "tests", "samples", "language-regressions", "python");
      const matchFile = path.join(fixturePath, "match_bindings.py").replace(/\\/g, "/");
      const stubFile = path.join(fixturePath, "stubs.pyi").replace(/\\/g, "/");
      const consumerFile = path.join(fixturePath, "stub_consumer.py").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(fixturePath, [matchFile, stubFile, consumerFile]);

      const tupleReferences = await testFindReferences(index, matchFile, 3, 15, 2);
      expect(tupleReferences.status).toBe("ok");
      expectReferenceAt(tupleReferences, matchFile, 3);
      expectReferenceAt(tupleReferences, matchFile, 4);

      const stubReferences = await testFindReferences(index, stubFile, 5, 5, 2);
      expect(stubReferences.status).toBe("ok");
      expectReferenceAt(stubReferences, stubFile, 5);
      expectReferenceAt(stubReferences, consumerFile, 4);
    });
  });

  describe("TypeScript", () => {
    it("should find all references to exported function", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");
      const utilsFile = path.join(samplePath, "utils.ts").replace(/\\/g, "/");

      // Test find-references on helperFunction definition on line 1
      const result = await testFindReferences(index, utilsFile, 1, 16, 3);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.references.length).toBeGreaterThanOrEqual(1);
        expect(result.provenance?.resolution).toBe("exact");
        expect(result.provenance?.confidence).toBe("high");

        // Should include the definition itself
        const definitionRef = result.references.find((ref) => ref.file === utilsFile && ref.range.start.line === 1);
        expect(definitionRef).toBeDefined();
      }
    });

    it("should find all references to exported class", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");
      const utilsFile = path.join(samplePath, "utils.ts").replace(/\\/g, "/");

      // Test find-references on UtilityClass definition on line 5
      const result = await testFindReferences(index, utilsFile, 5, 14, 2);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.references.length).toBeGreaterThanOrEqual(1);

        // Should include the definition itself
        const definitionRef = result.references.find((ref) => ref.file === utilsFile && ref.range.start.line === 5);
        expect(definitionRef).toBeDefined();
      }
    });

    it("should find references to namespace member", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");
      const utilsFile = path.join(samplePath, "utils.ts").replace(/\\/g, "/");

      // Test find-references on helperFunction definition
      const result = await testFindReferences(index, utilsFile, 1, 16, 3);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        // Should find both direct usage and namespace usage
        const namespaceUsage = result.references.find(
          (ref) => ref.file.includes("main.ts") && ref.via?.namespaceMember,
        );
        expect(namespaceUsage?.range).toEqual({
          start: { line: 7, column: 27, index: 266 },
          end: { line: 7, column: 41, index: 280 },
        });
      }
    });

    it("finds namespace member references through forwarded namespace exports", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-forwarded-namespace-"));
      try {
        const file = (name: string): string => path.join(root, name).replace(/\\/g, "/");
        const files = new Map([
          ["source.ts", "export function value() {}\n"],
          ["base.ts", 'export * as nested from "./source";\n'],
          ["forwarded-named.ts", 'export { nested } from "./base";\n'],
          ["forwarded-star.ts", 'export * from "./base";\n'],
          ["outer.ts", 'export * as outer from "./forwarded-named";\n'],
          ["outer-use.ts", 'import { outer } from "./outer";\nouter.nested.value();\n'],
          ["namespace-use.ts", 'import * as ns from "./forwarded-star";\nns.nested.value();\n'],
        ]);
        await Promise.all([...files].map(([name, source]) => fsp.writeFile(file(name), source, "utf8")));

        const sourceFile = file("source.ts");
        const outerUseFile = file("outer-use.ts");
        const namespaceUseFile = file("namespace-use.ts");
        const index = await createTestIndexFromPath(root);
        const result = await testFindReferences(index, sourceFile, 1, 17, 1);

        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(
            result.references
              .filter((reference) => reference.file === outerUseFile && reference.via?.namespaceMember === "value")
              .map((reference) => reference.range.start.line)
              .sort((left, right) => left - right),
          ).toEqual([2]);
          expect(
            result.references.some(
              (reference) =>
                reference.file === namespaceUseFile &&
                reference.range.start.line === 2 &&
                reference.via?.namespaceMember === "value",
            ),
          ).toBe(true);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds both direct and nested namespace members from the same barrel", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-direct-and-nested-namespace-"));
      try {
        const file = (name: string): string => path.join(root, name).replace(/\\/g, "/");
        const files = new Map([
          ["source.ts", "export function value() {}\n"],
          ["barrel.ts", ['export { value } from "./source";', 'export * as nested from "./source";', ""].join("\n")],
          ["use.ts", ['import * as ns from "./barrel";', "ns.value();", "ns.nested.value();", ""].join("\n")],
        ]);
        await Promise.all([...files].map(([name, source]) => fsp.writeFile(file(name), source, "utf8")));

        const sourceFile = file("source.ts");
        const useFile = file("use.ts");
        const index = await createTestIndexFromPath(root);
        const result = await testFindReferences(index, sourceFile, 1, 17, 1);

        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(
            result.references
              .filter((reference) => reference.file === useFile && reference.via?.namespaceMember === "value")
              .map((reference) => reference.range.start.line)
              .sort((left, right) => left - right),
          ).toEqual([2, 3]);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("matches formatted namespace member chains and excludes a same-named decoy", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-formatted-namespace-chain-"));
      try {
        const file = (name: string): string => path.join(root, name).replace(/\\/g, "/");
        const files = new Map([
          ["source.ts", "export function value() {}\n"],
          ["base.ts", 'export * as nested from "./source";\n'],
          ["outer.ts", 'export * as outer from "./base";\n'],
          [
            "use.ts",
            [
              'import { outer } from "./outer";',
              "outer.nested.value();",
              "outer . nested.value();",
              "outer",
              "  .nested.value();",
              "outer /* c */ .nested.value();",
              "function decoy(outer: { nested: { value(): void } }) {",
              "  outer . nested.value();",
              "}",
              "",
            ].join("\n"),
          ],
        ]);
        await Promise.all([...files].map(([name, source]) => fsp.writeFile(file(name), source, "utf8")));

        const sourceFile = file("source.ts");
        const useFile = file("use.ts");
        const index = await createTestIndexFromPath(root);
        const result = await testFindReferences(index, sourceFile, 1, 17, 1);

        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(
            result.references
              .filter((reference) => reference.file === useFile && reference.via?.namespaceMember === "value")
              .map((reference) => reference.range.start.line)
              .sort((left, right) => left - right),
          ).toEqual([2, 3, 5, 6]);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds aliased namespace members without including a same-named decoy", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-aliased-namespace-"));
      try {
        const file = (name: string): string => path.join(root, name).replace(/\\/g, "/");
        const files = new Map([
          ["source.ts", "export function value() {}\n"],
          ["renamed.ts", 'export { value as renamed } from "./source";\n'],
          ["nested.ts", 'export * as nested from "./renamed";\n'],
          ["decoy.ts", "export function renamed() {}\n"],
          [
            "use.ts",
            [
              'import { nested } from "./nested";',
              'import { renamed } from "./decoy";',
              "nested.renamed();",
              "renamed();",
              "",
            ].join("\n"),
          ],
        ]);
        await Promise.all([...files].map(([name, source]) => fsp.writeFile(file(name), source, "utf8")));

        const sourceFile = file("source.ts");
        const useFile = file("use.ts");
        const index = await createTestIndexFromPath(root);
        const result = await testFindReferences(index, sourceFile, 1, 17, 1);

        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(
            result.references.some(
              (reference) =>
                reference.file === useFile &&
                reference.range.start.line === 3 &&
                reference.via?.namespaceMember === "renamed",
            ),
          ).toBe(true);
          expect(
            result.references.some((reference) => reference.file === useFile && reference.range.start.line === 4),
          ).toBe(false);
        }

        const goto = await goToDefinition(index, { file: useFile, line: 3, column: 8 });
        expect(goto.status).toBe("ok");
        if (goto.status === "ok") expect(fileIdentityKey(goto.definition.file)).toBe(fileIdentityKey(sourceFile));
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("TSX", () => {
    it("should keep block context scoped to the enclosing component", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-tsx-block-context-"));
      try {
        const buttonFile = path.join(root, "Button.tsx");
        const appFile = path.join(root, "App.tsx");
        await fsp.writeFile(
          buttonFile,
          [
            "export function Button(props: { label: string }) {",
            "  return <button>{props.label}</button>;",
            "}",
            "",
          ].join("\n"),
          "utf8",
        );
        await fsp.writeFile(
          appFile,
          [
            "import { Button } from './Button';",
            "",
            "function unrelated() {",
            "  return 'nope';",
            "}",
            "",
            "export function App() {",
            '  return <Button label="hi" />;',
            "}",
            "",
            "function trailing() {",
            "  return 'tail';",
            "}",
            "",
          ].join("\n"),
          "utf8",
        );

        const index = await createTestIndexFromPath(root);
        const result = await indexer.findReferences(
          index,
          { file: buttonFile.replace(/\\/g, "/"), line: 1, column: 17 },
          { context: "block", blockMaxLines: 50, maxReferences: 5 },
        );

        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          const appReference = result.references.find(
            (reference) => reference.file === appFile.replace(/\\/g, "/") && reference.range.start.line === 8,
          );
          expect(appReference?.context).toContain("function App()");
          expect(appReference?.context).toContain('<Button label="hi" />');
          expect(appReference?.context).not.toContain("function unrelated()");
          expect(appReference?.context).not.toContain("function trailing()");
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("should find references for JSX imports authored with .jsx extensions", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "tsx");
      const appFile = path.join(samplePath, "JsxImportApp.tsx").replace(/\\/g, "/");
      const buttonFile = path.join(samplePath, "components", "Button.tsx").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [appFile, buttonFile]);

      const result = await testFindReferences(index, buttonFile, 5, 17, 2);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expectReferenceAt(result, buttonFile, 5);
        expectReferenceAt(result, appFile, 4);
      }
    });
  });

  describe("Python", () => {
    it.each(PYTHON_DECORATED_CASES)("finds only the $declaration.token declaration and its uses", async (scenario) => {
      await withBatch3Fixture("cg-python-decorated-refs-", PYTHON_DECORATED_SOURCES, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        await expectReferences(
          fixture,
          index,
          scenario.declaration,
          [scenario.declaration, ...scenario.uses],
          "complete",
        );
      });
    });

    it.each(PYTHON_MODULE_EXPORT_CASES)(
      "finds only the Python module export $declaration.token and its imported uses",
      async ({ declaration, imported, call }) => {
        useTypeScriptEngine("a Python name with several bindings", /over/);
        await withBatch3Fixture("cg-python-module-export-refs-", PYTHON_MODULE_EXPORT_SOURCES, async (fixture) => {
          const index = await buildProjectIndex(fixture.root, { cache: "off" });
          await expectReferences(fixture, index, declaration, [declaration, imported, call], "complete");
        });
      },
    );

    it("counts forward closure calls before claiming complete Python references", async () => {
      await withBatch3Fixture("cg-python-closure-refs-", PYTHON_FORWARD_SOURCES, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        await expectReferences(fixture, index, PYTHON_FORWARD_DECLARATION, PYTHON_FORWARD_REFERENCES, "complete");
      });
    });

    it("keeps the real import sites but reports partial Python references for an ambiguous closure", async () => {
      useTypeScriptEngine("a Python name with several bindings");
      const { sources, decoy, decoySites, candidates } = pythonConditionalClosure(PYTHON_CONDITIONAL_CLOSURES[0]!);
      await withBatch3Fixture("cg-python-conditional-refs-", sources, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        await expectReferences(fixture, index, decoy, decoySites, "partial");
        for (const candidate of candidates) await expectReferences(fixture, index, candidate, [candidate], "partial");
      });
    });

    it("reports partial Python references for both sites that bind a wrapped closure name", async () => {
      useTypeScriptEngine("a Python name with several bindings");
      const { sources, def, assignment, rhs, decoy, importSite, controlUse, use } = pythonReboundClosure(
        "wrapped",
        false,
      );
      await withBatch3Fixture("cg-python-rebound-refs-", sources, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        await expectReferences(fixture, index, def, [def, { ...rhs!, nth: rhs!.occurrence ?? 1 }], "partial");
        await expectReferences(fixture, index, assignment!, [assignment!], "partial");
        await expectReferences(fixture, index, decoy, [decoy, importSite, controlUse], {
          ...use,
          nth: use.occurrence ?? 1,
        });
      });
    });

    it("keeps an eager Python read on its assignment and the RHS on the def, with partial coverage", async () => {
      useTypeScriptEngine("a Python name with several bindings");
      const { sources, def, assignment, rhs, use } = pythonReboundClosure("wrapped", false, { reader: "eager" });
      await withBatch3Fixture("cg-python-eager-refs-", sources, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        await expectReferences(fixture, index, def, [def, { ...rhs!, nth: rhs!.occurrence ?? 1 }], "partial");
        await expectReferences(fixture, index, assignment!, [assignment!, use], "partial");
      });
    });

    it("finds the same Python module rebindings from the loop and the importing reader", async () => {
      const { loop, importedRead, sites } = pythonModuleRebindSites();
      await withBatch3Fixture("cg-python-module-rebind-refs-", PYTHON_MODULE_REBIND_SOURCES, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        await expectReferences(fixture, index, loop, sites, "complete");
        await expectReferences(fixture, index, importedRead, sites, "complete");
      });
    });

    it("should find all references to exported function", async () => {
      const index = await createTestIndex("python");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "python");
      const utilsFile = path.join(samplePath, "utils.py").replace(/\\/g, "/");

      // Test find-references on helper_function definition on line 1
      const result = await testFindReferences(index, utilsFile, 1, 16, 3);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.references.length).toBeGreaterThanOrEqual(1);

        // Should include the definition itself
        const definitionRef = result.references.find((ref) => ref.file === utilsFile && ref.range.start.line === 1);
        expect(definitionRef).toBeDefined();
      }
    });

    it("should find all references to exported class", async () => {
      const index = await createTestIndex("python");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "python");
      const utilsFile = path.join(samplePath, "utils.py").replace(/\\/g, "/");

      // Test find-references on UtilityClass definition on line 5
      const result = await testFindReferences(index, utilsFile, 5, 7, 2);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.references.length).toBeGreaterThanOrEqual(1);

        // Should include the definition itself
        const definitionRef = result.references.find((ref) => ref.file === utilsFile && ref.range.start.line === 5);
        expect(definitionRef).toBeDefined();
      }
    });

    it("should find references to namespace member", async () => {
      const index = await createTestIndex("python");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "python");
      const utilsFile = path.join(samplePath, "utils.py").replace(/\\/g, "/");

      // Test find-references on helper_function definition
      const result = await testFindReferences(index, utilsFile, 1, 16, 3);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        // Should find usages in main.py
        const mainPyRefs = result.references.filter((ref) => ref.file.includes("main.py"));
        expect(mainPyRefs.length).toBeGreaterThan(0);
      }
    });

    it("should ignore shadowed names for wildcard imports while keeping real references", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-py-star-refs-"));
      try {
        const utilFile = path.join(root, "util.py");
        const mainFile = path.join(root, "main.py");
        await fsp.writeFile(utilFile, ["foo = 1", "bar = 2", ""].join("\n"), "utf8");
        await fsp.writeFile(
          mainFile,
          ["from util import *", "foo = 2", "print(foo)", "print(bar)", ""].join("\n"),
          "utf8",
        );

        const index = await createTestIndexFromPath(root);
        const normalizedUtil = utilFile.replace(/\\/g, "/");
        const normalizedMain = mainFile.replace(/\\/g, "/");

        const fooRefs = await testFindReferences(index, normalizedUtil, 1, 1, 1);
        expect(fooRefs.status).toBe("ok");
        if (fooRefs.status === "ok") {
          expect(fooRefs.references.some((reference) => reference.file === normalizedMain)).toBe(false);
        }

        const barRefs = await testFindReferences(index, normalizedUtil, 2, 1, 2);
        expect(barRefs.status).toBe("ok");
        if (barRefs.status === "ok") {
          expectReferenceAt(barRefs, normalizedMain, 4);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("should avoid semantic fallback work for expanded wildcard imports", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "dg-py-star-expanded-"));
      try {
        const utilFile = path.join(root, "util.py");
        const mainFile = path.join(root, "main.py");
        await fsp.writeFile(utilFile, ["foo = 1", ""].join("\n"), "utf8");
        await fsp.writeFile(mainFile, ["from util import *", "print(foo)", ""].join("\n"), "utf8");

        const index = await createTestIndexFromPath(root);
        const normalizedUtil = utilFile.replace(/\\/g, "/");
        const utilModule = index.byFile.get(fileIdentityKey(normalizedUtil));
        const fooDef = utilModule?.locals.find((local) => local.localName === "foo");

        expect(fooDef).toBeDefined();
        if (!fooDef) {
          throw new Error("Expected foo definition to exist");
        }

        const goToDefinitionSpy = vi.spyOn(indexer, "goToDefinition");
        try {
          const result = await indexer.findReferences(index, { def: fooDef }, { maxReferences: 2 });

          expect(result.status).toBe("ok");
          if (result.status === "ok") {
            expect(result.references).toHaveLength(2);
            expectReferenceAt(result, mainFile.replace(/\\/g, "/"), 2);
          }
          expect(goToDefinitionSpy).not.toHaveBeenCalled();
        } finally {
          goToDefinitionSpy.mockRestore();
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("PHP", () => {
    it("keeps qualified PHP reference sites separate from same-named imports", async () => {
      await withPhpFiles(PHP_QUALIFIED_NAME_FILES, async (index, files) => {
        for (const test of PHP_QUALIFIED_NAME_CASES) await expectPhpQualifiedReferences(index, files, test);
        await expectPhpUnindexedRootedExceptionReferences(index, files);
      });
    });

    it("lists the uses of a PHP class a composer.json above the nearest maps, partial for a stub a `use` spells", async () => {
      await withPhpFiles(PHP_NESTED_MANIFEST_FILES, async (index, _files, root) => {
        await expectPhpNestedManifestReferences(index, root);
      });
    });

    it("keeps a method a class inherits to implement an interface, and the interface method, partial", async () => {
      for (const variant of PHP_INHERITED_IMPLEMENTATION_VARIANTS) {
        await withPhpFiles(phpInheritedImplementationSources(variant), async (index, _files, root) => {
          await expectPhpInheritedImplementationReferences(index, root, variant);
        });
      }
    });

    it("keeps nested trait methods and their inherited decoys apart, partial where a trait chain is unproven", async () => {
      for (const project of [PHP_NESTED_TRAIT_PROJECT, PHP_UNPROVEN_TRAIT_PROJECT]) {
        await withPhpNestedTraitProject(project, async (index, files, root) => {
          await expectPhpNestedTraitReferences(project, index, files, root);
        });
      }
    });

    it("lists PHP constant reads in namespace order, lists only the declaration of an unread constant, and stays partial when constants compete", async () => {
      await withPhpFiles(PHP_CONSTANT_FILES, async (index, paths) => {
        await expectPhpConstantReferences(index, paths);
      });
      await withPhpFiles(PHP_COMPETING_CONSTANT_FILES, async (index, paths) => {
        await expectPhpCompetingConstants(index, paths);
      });
    });

    it("finds exact PHP case-variant, namespaced, parent, and trait references without decoys", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-accuracy-refs-"));
      try {
        const files = await writeFixtureFiles(root, PHP_ACCURACY_SOURCES);
        const index = await buildProjectIndex(root, { cache: "off" });
        for (const [line, token, sites, coverage] of [
          [3, "Render", ["app.php:3", "client.php:4", "client.php:4", "client.php:5"], "complete"],
          [4, "factory", ["app.php:4", "app.php:10"], "complete"],
          [6, "label", ["app.php:6", "app.php:10", "client.php:5"], "complete"],
          [9, "$name", ["app.php:6", "app.php:9"], "complete"],
        ] as const) {
          const references = await findReferences(index, {
            file: files["app.php"]!,
            line,
            column: columnInLines(PHP_ACCURACY_LINES["app.php"], line, token),
          });
          expect(references.status, token).toBe("ok");
          if (references.status !== "ok") throw new Error("Expected PHP accuracy references");
          expect(references.referenceCoverage?.state).toBe(coverage);
          expect(
            references.references
              .map((reference) => `${path.basename(reference.file)}:${reference.range.start.line}`)
              .sort(),
          ).toEqual([...sites].sort());
          expect(
            references.references.some(
              (reference) => fileIdentityKey(reference.file) === fileIdentityKey(files["decoy.php"]!),
            ),
          ).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("should find all references to imported function", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const utilsFile = path.join(samplePath, "utils.php").replace(/\\/g, "/");

      const result = await testFindReferences(index, utilsFile, 19, 11, 2);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expectReferenceAt(result, utilsFile, 19);
        expectReferenceAt(result, path.join(samplePath, "main.php").replace(/\\/g, "/"), 9);
      }
    });

    it("should find all references to imported class", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const utilsFile = path.join(samplePath, "utils.php").replace(/\\/g, "/");

      const result = await testFindReferences(index, utilsFile, 5, 7, 2);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expectReferenceAt(result, utilsFile, 5);
        expectReferenceAt(result, path.join(samplePath, "main.php").replace(/\\/g, "/"), 10);
      }
    });
    it("finds references for typed, untyped, and static properties", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const propertiesFile = path.join(samplePath, "properties.php").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [propertiesFile]);

      for (const [column, line] of [
        [16, 5],
        [12, 6],
        [19, 7],
      ]) {
        const result = await testFindReferences(index, propertiesFile, line, column, 2);
        expectReferenceAt(result, propertiesFile, line);
        expectReferenceAt(result, propertiesFile, 11);
      }
    });

    it("should find references through grouped use aliases", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const toolboxFile = path.join(samplePath, "src", "Support", "Toolbox.php").replace(/\\/g, "/");
      const helperFile = path.join(samplePath, "src", "Support", "support_helper.php").replace(/\\/g, "/");
      const groupedFile = path.join(samplePath, "grouped-consumer.php").replace(/\\/g, "/");

      const toolboxResult = await testFindReferences(index, toolboxFile, 5, 7, 2);
      expect(toolboxResult.status).toBe("ok");
      if (toolboxResult.status === "ok") {
        expectReferenceAt(toolboxResult, toolboxFile, 5);
        expectReferenceAt(toolboxResult, groupedFile, 8);
      }

      const helperResult = await testFindReferences(index, helperFile, 5, 10, 2);
      expect(helperResult.status).toBe("ok");
      if (helperResult.status === "ok") {
        expectReferenceAt(helperResult, helperFile, 5);
        expectReferenceAt(helperResult, groupedFile, 9);
      }
    });

    it("should find references for fully-qualified Composer-mapped classes", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const serviceFile = path.join(samplePath, "src", "Domain", "Service.php").replace(/\\/g, "/");
      const qualifiedConsumerFile = path.join(samplePath, "composer-qualified-consumer.php").replace(/\\/g, "/");
      const staticConsumerFile = path.join(samplePath, "composer-static-qualified-consumer.php").replace(/\\/g, "/");
      const staticConstantConsumerFile = path
        .join(samplePath, "composer-static-constant-consumer.php")
        .replace(/\\/g, "/");
      const staticPropertyConsumerFile = path
        .join(samplePath, "composer-static-property-consumer.php")
        .replace(/\\/g, "/");
      const typedConsumerFile = path.join(samplePath, "composer-type-qualified-consumer.php").replace(/\\/g, "/");

      const result = await testFindReferences(index, serviceFile, 5, 7, 7);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expectReferenceAt(result, serviceFile, 5);
        expectReferenceAt(result, path.join(samplePath, "composer-consumer.php").replace(/\\/g, "/"), 5);
        expectReferenceAt(result, qualifiedConsumerFile, 3);
        expectReferenceAt(result, staticConsumerFile, 3);
        expectReferenceAt(result, staticConstantConsumerFile, 3);
        expectReferenceAt(result, staticPropertyConsumerFile, 3);
        expectReferenceAt(result, typedConsumerFile, 3);
        const uniqueRanges = new Set(
          result.references.map((reference) =>
            [reference.file, reference.range.start.index ?? -1, reference.range.end.index ?? -1].join(":"),
          ),
        );
        expect(uniqueRanges.size).toBe(result.references.length);
      }
    });

    it("should find references for Composer PSR-0, autoload-dev, classmap, and files entries", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const cases = [
        {
          definitionFile: path.join(samplePath, "legacy", "Tools", "Box.php").replace(/\\/g, "/"),
          definitionLine: 5,
          definitionColumn: 7,
          referenceFile: path.join(samplePath, "composer-psr0-consumer.php").replace(/\\/g, "/"),
          referenceLine: 5,
        },
        {
          definitionFile: path.join(samplePath, "dev-src", "Tool.php").replace(/\\/g, "/"),
          definitionLine: 5,
          definitionColumn: 7,
          referenceFile: path.join(samplePath, "composer-dev-psr4-consumer.php").replace(/\\/g, "/"),
          referenceLine: 5,
        },
        {
          definitionFile: path.join(samplePath, "dev-legacy", "Tools", "Box.php").replace(/\\/g, "/"),
          definitionLine: 5,
          definitionColumn: 7,
          referenceFile: path.join(samplePath, "composer-dev-psr0-consumer.php").replace(/\\/g, "/"),
          referenceLine: 5,
        },
        {
          definitionFile: path.join(samplePath, "classmap", "Specific.php").replace(/\\/g, "/"),
          definitionLine: 5,
          definitionColumn: 7,
          referenceFile: path.join(samplePath, "composer-classmap-consumer.php").replace(/\\/g, "/"),
          referenceLine: 5,
        },
        {
          definitionFile: path.join(samplePath, "dev-classmap", "DevSpecific.php").replace(/\\/g, "/"),
          definitionLine: 5,
          definitionColumn: 7,
          referenceFile: path.join(samplePath, "composer-dev-classmap-consumer.php").replace(/\\/g, "/"),
          referenceLine: 5,
        },
        {
          definitionFile: path.join(samplePath, "classmap", "Excluded", "PsrMapped.php").replace(/\\/g, "/"),
          definitionLine: 5,
          definitionColumn: 7,
          referenceFile: path.join(samplePath, "composer-excluded-psr4-consumer.php").replace(/\\/g, "/"),
          referenceLine: 6,
        },
        {
          definitionFile: path.join(samplePath, "classmap", "Excluded", "psr_helper.php").replace(/\\/g, "/"),
          definitionLine: 5,
          definitionColumn: 10,
          referenceFile: path.join(samplePath, "composer-excluded-psr4-consumer.php").replace(/\\/g, "/"),
          referenceLine: 7,
        },
        {
          definitionFile: path.join(samplePath, "autoload", "global_helper.php").replace(/\\/g, "/"),
          definitionLine: 3,
          definitionColumn: 10,
          referenceFile: path.join(samplePath, "composer-files-consumer.php").replace(/\\/g, "/"),
          referenceLine: 3,
        },
        {
          definitionFile: path.join(samplePath, "classmap", "Excluded", "excluded_helper.php").replace(/\\/g, "/"),
          definitionLine: 3,
          definitionColumn: 10,
          referenceFile: path.join(samplePath, "composer-excluded-files-consumer.php").replace(/\\/g, "/"),
          referenceLine: 3,
        },
      ];

      for (const testCase of cases) {
        const result = await testFindReferences(
          index,
          testCase.definitionFile,
          testCase.definitionLine,
          testCase.definitionColumn,
          2,
        );
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expectReferenceAt(result, testCase.definitionFile, testCase.definitionLine);
          expectReferenceAt(result, testCase.referenceFile, testCase.referenceLine);
        }
      }
    });

    it("should find references for function imports when class names collide", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const functionFile = path.join(samplePath, "src", "Collision", "ThingFunction.php").replace(/\\/g, "/");
      const consumerFile = path.join(samplePath, "function-import-consumer.php").replace(/\\/g, "/");

      const result = await testFindReferences(index, functionFile, 5, 10, 2);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expectReferenceAt(result, functionFile, 5);
        expectReferenceAt(result, consumerFile, 5);
      }
    });

    it("should find references for classes declared in PHP bracketed namespace blocks", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const libraryFile = path.join(samplePath, "multi-namespace", "Library.php").replace(/\\/g, "/");
      const consumerFile = path.join(samplePath, "bracketed-consumer.php").replace(/\\/g, "/");
      const qualifiedConsumerFile = path.join(samplePath, "bracketed-qualified-consumer.php").replace(/\\/g, "/");

      const result = await testFindReferences(index, libraryFile, 8, 11, 3);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expectReferenceAt(result, libraryFile, 8);
        expectReferenceAt(result, consumerFile, 5);
        expectReferenceAt(result, qualifiedConsumerFile, 3);
      }
    });

    it("should find fully-qualified references for classes declared in later PHP namespace blocks", async () => {
      const root = path.resolve(process.cwd(), "tests", "samples", "php");
      const files = [
        path.join(root, "multi-namespace", "Library.php"),
        path.join(root, "bracketed-qualified-consumer.php"),
      ];
      const index = await createTestIndexFromFiles(root, files);
      const libraryFile = path.join(root, "multi-namespace", "Library.php").replace(/\\/g, "/");
      const qualifiedConsumerFile = path.join(root, "bracketed-qualified-consumer.php").replace(/\\/g, "/");

      const result = await testFindReferences(index, libraryFile, 8, 11, 2);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expectReferenceAt(result, libraryFile, 8);
        expectReferenceAt(result, qualifiedConsumerFile, 3);
      }
    });
  });

  describe("JavaScript", () => {
    it("should find all references to exported function", async () => {
      const index = await createTestIndex("javascript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "javascript");
      const utilsFile = path.join(samplePath, "utils.js").replace(/\\/g, "/");

      // Test find-references on helperFunction definition on line 1
      const result = await testFindReferences(index, utilsFile, 1, 16, 3);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.references.length).toBeGreaterThanOrEqual(1);

        // Should include the definition itself
        const definitionRef = result.references.find((ref) => ref.file === utilsFile && ref.range.start.line === 1);
        expect(definitionRef).toBeDefined();
      }
    });

    it("should find all references to exported class", async () => {
      const index = await createTestIndex("javascript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "javascript");
      const utilsFile = path.join(samplePath, "utils.js").replace(/\\/g, "/");

      // Test find-references on UtilityClass definition on line 5
      const result = await testFindReferences(index, utilsFile, 5, 14, 2);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.references.length).toBeGreaterThanOrEqual(1);

        // Should include the definition itself
        const definitionRef = result.references.find((ref) => ref.file === utilsFile && ref.range.start.line === 5);
        expect(definitionRef).toBeDefined();
      }
    });

    it("should find references to namespace member", async () => {
      const index = await createTestIndex("javascript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "javascript");
      const utilsFile = path.join(samplePath, "utils.js").replace(/\\/g, "/");

      // Test find-references on helperFunction definition
      const result = await testFindReferences(index, utilsFile, 1, 16, 3);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        // Should find both direct usage and namespace usage
        const namespaceUsage = result.references.find(
          (ref) => ref.file.includes("main.js") && ref.via?.namespaceMember,
        );
        expect(namespaceUsage).toBeDefined();
      }
    });

    it("should find references to CommonJS exports", async () => {
      const index = await createTestIndex("javascript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "javascript");
      const legacyFile = path.join(samplePath, "legacy.js").replace(/\\/g, "/");

      // Test find-references on legacyFunction definition on line 2
      const result = await testFindReferences(index, legacyFile, 2, 16, 3);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.references.length).toBeGreaterThanOrEqual(1);

        // Should include the definition itself
        const definitionRef = result.references.find((ref) => ref.file === legacyFile && ref.range.start.line === 2);
        expect(definitionRef).toBeDefined();
      }
    });

    it("should find references in mixed module systems", async () => {
      const index = await createTestIndex("javascript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "javascript");
      const mixedFile = path.join(samplePath, "mixed.js").replace(/\\/g, "/");

      // Test find-references on mixedFunction definition on line 5
      const result = await testFindReferences(index, mixedFile, 5, 16, 1);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.references.length).toBeGreaterThanOrEqual(1);

        // Should include the definition itself
        const definitionRef = result.references.find((ref) => ref.file === mixedFile && ref.range.start.line === 5);
        expect(definitionRef).toBeDefined();
      }
    });
  });

  describe("Go", () => {
    it("keeps indirect Go written-receiver method references and interface renames conservative", async () => {
      await withBatch3Fixture("cg-go-written-refs-", GO_WRITTEN_RECEIVER_SOURCES, (fixture) =>
        eachIndexMode(fixture, (index) => expectGoWrittenReceiverReferences(fixture, index)),
      );
    });

    it("excludes unproven Go receivers from same-named method references", async () => {
      await withBatch3Fixture("cg-go-receiver-refs-", GO_RECEIVER_OWNER_SOURCES, (fixture) =>
        eachIndexMode(fixture, (index) => expectGoReceiverOwnerReferences(fixture, index)),
      );
    });

    it("leaves Go promoted references partial beside an unreadable peer", async () => {
      await withBatch3Fixture("cg-go-promotion-refs-", GO_PROMOTION_UNREADABLE_SOURCES, (fixture) => {
        const sites = byEngine(
          "a Go package file known only by its words",
          [GO_PROMOTED_METHOD],
          [GO_PROMOTED_METHOD, GO_PROMOTED_CALL, GO_PROMOTED_IMPORT_CALL],
        );
        return eachIndexMode(fixture, (index) =>
          expectReferences(fixture, index, GO_PROMOTED_METHOD, sites, "partial"),
        );
      });
    });

    it("leaves cross-package Go promotion partial without claiming unrelated fields", async () => {
      await withBatch3Fixture("cg-go-qualified-promotion-refs-", GO_CROSS_PACKAGE_PROMOTION_SOURCES, (fixture) =>
        eachIndexMode(fixture, (index) => expectGoCrossPackagePromotionReferences(fixture, index)),
      );
    });

    it("does not parse Go owner-only importers when the field's references are already partial", async () => {
      useTypeScriptEngine("resolver reads");
      await expectGoFieldSkipsOwnerOnlyImporters();
    });

    it("keeps Go interface method declarations out of concrete method references", async () => {
      await withBatch3Fixture("cg-go-interface-refs-", GO_INTERFACE_METHOD_SOURCES, (fixture) =>
        eachIndexMode(fixture, (index) => expectGoInterfaceMethodReferences(fixture, index)),
      );
    });

    it("finds anonymous Go struct fields without claiming other literals' keys", async () => {
      const file = "model/fields.go";
      const sources = {
        "go.mod": "module example.com/anonfields\n\ngo 1.22\n",
        "foreign/types.go": "package foreign\ntype Record struct{ Pos int }\n",
        [file]: [
          "package model",
          'import "example.com/anonfields/foreign"',
          "type Record struct{ Pos int }",
          "var Anon = struct{ Pos int }{Pos: 3}",
          "func UseAnon() int { return Anon.Pos }",
          "var Nested = []foreign.Record{{Pos: 1}}",
          'var Mapped = map[string]foreign.Record{"x": {Pos: 2}}',
          "var Pointer = &foreign.Record{Pos: 3}",
          "",
        ].join("\n"),
      };
      await withBatch3Fixture("cg-go-anon-field-", sources, async (fixture) => {
        const declaration = { file, line: 4, token: "Pos" };
        const sites = [declaration, { ...declaration, nth: 2 }, { file, line: 5, token: "Pos" }];
        const options = { cache: "disk", threads: 1, logLevel: "silent" } as const;
        const check = async (index: ProjectIndex) => {
          for (const site of sites) {
            await expectGoto(fixture, index, site, declaration);
            await expectReferences(fixture, index, site, sites, "complete");
          }
          const named = { file, line: 3, token: "Pos" };
          await expectReferences(fixture, index, named, [named], "complete");
          const foreign = { file: "foreign/types.go", line: 2, token: "Pos" };
          const keys = [6, 7, 8].map((line) => ({ file, line, token: "Pos" }));
          for (const key of keys) await expectGoto(fixture, index, key, foreign);
          await expectReferences(fixture, index, foreign, [foreign, ...keys], "complete");
        };
        try {
          await check(await buildProjectIndex(fixture.root, { ...options, cache: "memory" }));
          await check(await buildProjectIndex(fixture.root, options));
          closeDiskCacheDatabase(fixture.root, options);
          await check(await buildProjectIndex(fixture.root, options));
        } finally {
          closeDiskCacheDatabase(fixture.root, options);
        }
      });
    });

    it("selects only the field from the proven anonymous Go receiver body", async () => {
      const file = "fields.go";
      const sources = {
        [file]: [
          "package model",
          "var Anon = struct{ Pos int }{Pos: 3}",
          "func UseAnon() int {",
          "    Pos := 1",
          "    return Anon.Pos + Pos",
          "}",
          "func UseRange(values []struct{ Pos string }) string {",
          "    for _, Anon := range values { return Anon.Pos }",
          '    return ""',
          "}",
          "",
        ].join("\n"),
      };
      await withBatch3Fixture("cg-go-anon-field-owner-", sources, (fixture) =>
        eachIndexMode(fixture, async (index) => {
          const field = { file, line: 2, token: "Pos" };
          const decoy = { file, line: 4, token: "Pos" };
          const selector = { file, line: 5, token: "Pos" };
          const lexicalUse = { ...selector, nth: 2 };
          await expectGoto(fixture, index, selector, field);
          await expectGoto(fixture, index, lexicalUse, decoy);
          const ranged = byEngine("a Go method or field reached through a known value", "not_found", {
            file,
            line: 7,
            token: "Pos",
          });
          await expectGoto(fixture, index, { file, line: 8, token: "Pos" }, ranged);
          await expectReferences(fixture, index, decoy, [decoy, lexicalUse], "complete");
          const coverage = byEngine("a Go method or field reached through a known value", "partial", "complete");
          await expectReferences(fixture, index, field, [field, { ...field, nth: 2 }, selector], coverage);
        }),
      );
    });

    it("keeps Go literal field and complementary type references complete without claiming decoys", async () => {
      await withBatch3Fixture("cg-go-key-refs-", GO_LITERAL_KEY_SOURCES, (fixture) =>
        eachIndexMode(fixture, (index) => expectGoLiteralKeyReferences(fixture, index)),
      );
    });

    it("separates proven Go build alternatives from overlapping or malformed constraints", async () => {
      await expectUnprovenGoBuildTagCounterparts();
    });

    it("includes both Go callable alternatives and every proven use", async () => {
      await withBatch3Fixture("cg-go-callable-refs-", GO_BUILD_TAG_CALLABLE_SOURCES, (fixture) =>
        eachIndexMode(fixture, (index) => expectGoBuildTagCallableReferences(fixture, index)),
      );
    });

    it("keeps Go duplicate callables unsafe without a proven pair", async () => {
      await expectUnprovenGoCallableCounterparts();
    });

    it("keeps Go paired methods unsafe even when the factory proves its receiver", async () => {
      await expectGoPairedMethodWithUnprovenUse();
    });

    it("keeps Go field renames unsafe for unproven literal types", async () => {
      await expectUnprovenGoLiteralKeys();
    });

    it("excludes Go import qualifiers and selectors from same-named local references", async () => {
      await withBatch3Fixture("cg-go-qualifier-", GO_PACKAGE_QUALIFIER_SOURCES, (fixture) =>
        eachIndexMode(fixture, (index) => expectGoPackageQualifierReferences(fixture, index)),
      );
    });

    it("includes Go result types in exact references without claiming the decoys", async () => {
      await withBatch3Fixture("cg-go-results-", GO_TYPE_REFERENCE_SOURCES, (fixture) =>
        eachIndexMode(fixture, (index) => expectGoResultTypeReferences(fixture, index)),
      );
    });

    it("leaves Go result type coverage partial for a malformed candidate signature", async () => {
      await withBatch3Fixture(
        "cg-go-unproven-result-",
        {
          "types.go": "package p\ntype Widget struct{}\n",
          "broken.go": "package p\nfunc Read() (Widget, {\n",
        },
        (fixture) =>
          eachIndexMode(fixture, async (index) => {
            const result = await findReferences(index, { file: fixture.files["types.go"]!, line: 2, column: 6 });
            expect(result.status).toBe("ok");
            if (result.status !== "ok") return;
            expect(result.referenceCoverage).toMatchObject({
              state: "partial",
              reasons: expect.arrayContaining(["parse_error"]),
              affectedFiles: expect.arrayContaining([fixture.files["broken.go"]]),
            });
          }),
      );
    });

    it("should find all references to exported function", async () => {
      const index = await createTestIndex("go");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "go");
      const utilsFile = path.join(samplePath, "utils.go").replace(/\\/g, "/");

      const result = await testFindReferences(index, utilsFile, 5, 6, 1);
      if (result.status === "ok") {
        expect(
          result.references.some((reference) => reference.file === utilsFile && reference.range.start.line === 5),
        ).toBe(true);
      }
    });

    it("should find all references to exported struct type", async () => {
      const index = await createTestIndex("go");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "go");
      const utilsFile = path.join(samplePath, "utils.go").replace(/\\/g, "/");
      const mainFile = path.join(samplePath, "main.go").replace(/\\/g, "/");

      const result = await testFindReferences(index, utilsFile, 9, 6, 3);
      expectReferenceAt(result, utilsFile, 9);
      expectReferenceAt(result, mainFile, 12);
    });

    it("should find aliased and interface references to exported struct type", async () => {
      const index = await createTestIndex("go");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "go");
      const utilsFile = path.join(samplePath, "utils.go").replace(/\\/g, "/");
      const aliasedFile = path.join(samplePath, "aliased-types.go").replace(/\\/g, "/");
      const interfacesFile = path.join(samplePath, "interfaces.go").replace(/\\/g, "/");

      const result = await testFindReferences(index, utilsFile, 9, 6, 4);
      expectReferenceAt(result, aliasedFile, 9);
      expectReferenceAt(result, interfacesFile, 9);
    });

    it("should find embedded struct fields at direct and promoted uses", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "go");
      const embeddingFile = path.join(samplePath, "embedding.go").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [embeddingFile]);

      const result = await testFindReferences(index, embeddingFile, 4, 2, 4);
      expectReferenceAt(result, embeddingFile, 4);
      expectReferenceAt(result, embeddingFile, 8);
      expectReferenceAt(result, embeddingFile, 21);
      expectReferenceAt(result, embeddingFile, 22);
    });
    it("finds references for range index and value variables without indexing blanks", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "go");
      const rangeFile = path.join(samplePath, "range-variables.go").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [rangeFile]);

      const indexResult = await testFindReferences(index, rangeFile, 5, 6, 2);
      expectReferenceAt(indexResult, rangeFile, 5);
      expectReferenceAt(indexResult, rangeFile, 6);

      const valueResult = await testFindReferences(index, rangeFile, 5, 9, 2);
      expectReferenceAt(valueResult, rangeFile, 5);
      expectReferenceAt(valueResult, rangeFile, 6);
    });

    it("finds references to a generic type parameter within its own declaration, not a same-named type parameter on a sibling type", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-go-generic-references-"));
      try {
        const file = path.join(root, "main.go").replace(/\\/g, "/");
        await fsp.writeFile(
          file,
          [
            "package main",
            "",
            "type Box[T any] struct {",
            "\tValue T",
            "}",
            "",
            "type Pair[T any] struct {",
            "\tA T",
            "\tB T",
            "}",
            "",
          ].join("\n"),
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [file]);
        // Box's own T (line 3 col 10): only its own field use at line 4 should match, not Pair's T uses.
        const result = await testFindReferences(index, file, 3, 10, 1);
        expectReferenceAt(result, file, 4);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("C", () => {
    it("should find all references to shared function declaration", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "c");
      const utilsFile = path.join(samplePath, "utils.h").replace(/\\/g, "/");
      const mainFile = path.join(samplePath, "main.c").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers.h").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, utilsFile, helpersFile]);

      const result = await testFindReferences(index, utilsFile, 8, 5, 2);
      expectReferenceAt(result, utilsFile, 8);
      expectReferenceAt(result, mainFile, 5);
    });

    it("should retain the typedef struct definition in references", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "c");
      const utilsFile = path.join(samplePath, "utils.h").replace(/\\/g, "/");
      const mainFile = path.join(samplePath, "main.c").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers.h").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, utilsFile, helpersFile]);

      await testFindReferences(index, utilsFile, 6, 3, [
        { file: utilsFile, line: 6, column: 3 },
        { file: mainFile, line: 6, column: 3 },
      ]);
      await testFindReferences(index, utilsFile, 4, 16, [{ file: utilsFile, line: 4, column: 16 }]);
    });

    it("should find references to function-pointer typedef use sites", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "c");
      const advancedUseFile = path.join(samplePath, "advanced-use.c").replace(/\\/g, "/");
      const functionPointersFile = path.join(samplePath, "function-pointers.h").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [advancedUseFile, functionPointersFile]);

      const result = await testFindReferences(index, functionPointersFile, 3, 15, 2);
      expectReferenceAt(result, functionPointersFile, 3);
      expectReferenceAt(result, advancedUseFile, 4);
    });

    it("does not recover macro-expanded typedef use sites", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "c");
      const advancedUseFile = path.join(samplePath, "advanced-use.c").replace(/\\/g, "/");
      const functionPointersFile = path.join(samplePath, "function-pointers.h").replace(/\\/g, "/");
      const macroHeaderFile = path.join(samplePath, "macro-typedef.h").replace(/\\/g, "/");
      const macroUseFile = path.join(samplePath, "macro-typedef-use.c").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [
        advancedUseFile,
        functionPointersFile,
        macroHeaderFile,
        macroUseFile,
      ]);

      const result = await testFindReferences(index, functionPointersFile, 3, 15, 2);
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expectReferenceAt(result, functionPointersFile, 3);
        expectReferenceAt(result, advancedUseFile, 4);
        const macroInvocationRecovered = result.references.some(
          (reference) => reference.file === macroUseFile && reference.range.start.line === 4,
        );
        expect(macroInvocationRecovered).toBe(false);
      }
    });

    it("keeps same-spelled C tags and typedefs in disjoint reference sets across an included header", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-c-tag-typedef-references-"));
      try {
        const headerFile = path.join(root, "shapes.h").replace(/\\/g, "/");
        const consumerFile = path.join(root, "use.c").replace(/\\/g, "/");
        const headerLines = [
          "#pragma once",
          "",
          "struct Item {",
          "  int value;",
          "};",
          "",
          "struct Item *header_item_ptr;",
          "",
          "union Value {",
          "  int as_int;",
          "  float as_float;",
          "};",
          "",
          "union Value *header_value_ptr;",
          "",
          "enum Color {",
          "  COLOR_RED,",
          "  COLOR_GREEN,",
          "};",
          "",
          "enum Color *header_color_ptr;",
          "",
          "typedef struct Item Item;",
          "typedef union Value Value;",
          "typedef enum Color Color;",
          "",
          "Item header_item_alias;",
          "Value header_value_alias;",
          "Color header_color_alias;",
          "",
        ];
        const consumerLines = [
          '#include "./shapes.h"',
          "struct Item; union Value; enum Color;",
          "struct Item *consumer_item_tag;",
          "Item *consumer_item_alias;",
          "union Value *consumer_value_tag;",
          "Value *consumer_value_alias;",
          "enum Color *consumer_color_tag;",
          "Color *consumer_color_alias;",
          "",
          "/* Item Value Color */",
          "int main(void) {",
          "  struct Item *tag_item = header_item_ptr;",
          "  Item *alias_item = &header_item_alias;",
          "  union Value *tag_value = header_value_ptr;",
          "  Value *alias_value = &header_value_alias;",
          "  enum Color *tag_color = header_color_ptr;",
          "  Color *alias_color = &header_color_alias;",
          "  /* struct Item union Value enum Color */",
          "  return tag_item->value + alias_item->value;",
          "}",
          "",
        ];
        await fsp.writeFile(headerFile, headerLines.join("\n"), "utf8");
        await fsp.writeFile(consumerFile, consumerLines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [headerFile, consumerFile]);

        for (const kind of [
          {
            name: "Item",
            tagDeclLine: 3,
            tagUseLine: 7,
            typedefLine: 23,
            aliasUseLine: 27,
            consumerTagLine: 3,
            consumerAliasLine: 4,
            consumerTagUseLine: 12,
            consumerAliasUseLine: 13,
          },
          {
            name: "Value",
            tagDeclLine: 9,
            tagUseLine: 14,
            typedefLine: 24,
            aliasUseLine: 28,
            consumerTagLine: 5,
            consumerAliasLine: 6,
            consumerTagUseLine: 14,
            consumerAliasUseLine: 15,
          },
          {
            name: "Color",
            tagDeclLine: 16,
            tagUseLine: 21,
            typedefLine: 25,
            aliasUseLine: 29,
            consumerTagLine: 7,
            consumerAliasLine: 8,
            consumerTagUseLine: 16,
            consumerAliasUseLine: 17,
          },
        ]) {
          const tagColumn = tokenColumn(headerLines[kind.typedefLine - 1]!, kind.name, 0);
          const aliasColumn = tokenColumn(headerLines[kind.typedefLine - 1]!, kind.name, 1);
          const tagDeclColumn = tokenColumn(headerLines[kind.tagDeclLine - 1]!, kind.name);
          const tagUseColumn = tokenColumn(headerLines[kind.tagUseLine - 1]!, kind.name);
          const aliasUseColumn = tokenColumn(headerLines[kind.aliasUseLine - 1]!, kind.name);
          const consumerTagColumn = tokenColumn(consumerLines[kind.consumerTagLine - 1]!, kind.name);
          const consumerAliasColumn = tokenColumn(consumerLines[kind.consumerAliasLine - 1]!, kind.name);
          const consumerTagUseColumn = tokenColumn(consumerLines[kind.consumerTagUseLine - 1]!, kind.name);
          const consumerAliasUseColumn = tokenColumn(consumerLines[kind.consumerAliasUseLine - 1]!, kind.name);

          const tagExpectedLocations = [
            { file: headerFile, line: kind.tagDeclLine, column: tagDeclColumn },
            { file: headerFile, line: kind.tagUseLine, column: tagUseColumn },
            { file: headerFile, line: kind.typedefLine, column: tagColumn },
            { file: consumerFile, line: 2, column: tokenColumn(consumerLines[1]!, kind.name) },
            { file: consumerFile, line: kind.consumerTagLine, column: consumerTagColumn },
            { file: consumerFile, line: kind.consumerTagUseLine, column: consumerTagUseColumn },
          ];
          const aliasExpectedLocations = [
            { file: headerFile, line: kind.typedefLine, column: aliasColumn },
            { file: headerFile, line: kind.aliasUseLine, column: aliasUseColumn },
            { file: consumerFile, line: kind.consumerAliasLine, column: consumerAliasColumn },
            { file: consumerFile, line: kind.consumerAliasUseLine, column: consumerAliasUseColumn },
          ];
          // Exact sets exclude the other namespace and comment text from either lookup direction.
          await testFindReferences(index, headerFile, kind.tagDeclLine, tagDeclColumn, tagExpectedLocations);
          await testFindReferences(index, headerFile, kind.typedefLine, aliasColumn, aliasExpectedLocations);
          await testFindReferences(index, consumerFile, kind.consumerTagLine, consumerTagColumn, tagExpectedLocations);
          await testFindReferences(
            index,
            consumerFile,
            kind.consumerAliasLine,
            consumerAliasColumn,
            aliasExpectedLocations,
          );
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("C++", () => {
    it("should find all references to shared function declaration", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "cpp");
      const utilsFile = path.join(samplePath, "utils.hpp").replace(/\\/g, "/");
      const mainFile = path.join(samplePath, "main.cpp").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers.hpp").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, utilsFile, helpersFile]);

      const result = await testFindReferences(index, utilsFile, 7, 5, 2);
      expectReferenceAt(result, utilsFile, 7);
      expectReferenceAt(result, mainFile, 5);
    });

    it("should find all references to shared struct type", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "cpp");
      const utilsFile = path.join(samplePath, "utils.hpp").replace(/\\/g, "/");
      const mainFile = path.join(samplePath, "main.cpp").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers.hpp").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, utilsFile, helpersFile]);

      const result = await testFindReferences(index, utilsFile, 3, 8, 2);
      expectReferenceAt(result, utilsFile, 3);
      expectReferenceAt(result, mainFile, 6);
    });

    it("should find references to namespace-qualified alias targets", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "cpp");
      const usageFile = path.join(samplePath, "namespace-usage.cpp").replace(/\\/g, "/");
      const namespaceFile = path.join(samplePath, "namespaces.hpp").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [usageFile, namespaceFile]);

      const result = await testFindReferences(index, namespaceFile, 4, 7, 3);
      expectReferenceAt(result, namespaceFile, 4);
      expectReferenceAt(result, namespaceFile, 12);
      expectReferenceAt(result, usageFile, 4);
    });

    it("keeps same-named C++ namespace members' references separate", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "cpp");
      const usageFile = path.join(samplePath, "namespace-usage.cpp").replace(/\\/g, "/");
      const namespaceFile = path.join(samplePath, "namespaces.hpp").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [usageFile, namespaceFile]);

      const result = await testFindReferences(index, namespaceFile, 17, 19, 2);
      expectReferenceAt(result, namespaceFile, 17);
      expectReferenceAt(result, usageFile, 10);
      const decoy = await testFindReferences(index, namespaceFile, 21, 19, 1);
      expectReferenceAt(decoy, namespaceFile, 21);
    });

    it("reports partial coverage for both ambiguous modules and the decoy, but not the static helper", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-module-refs-"));
      try {
        const sources: Record<string, string> = {
          "alpha.cpp": "export module shared;\nexport int greet() { return 1; }\nstatic int helper() { return 3; }\n",
          "beta.cpp": "export module shared;\nexport int greet() { return 2; }\n",
          "decoy.cpp": "export module other;\nexport int greet() { return 4; }\n",
          "main.cpp": "import shared;\nint use() { return greet(); }\n",
        };
        const paths: Record<string, string> = {};
        for (const [name, text] of Object.entries(sources)) {
          paths[name] = path.join(root, name).replace(/\\/g, "/");
          await fsp.writeFile(paths[name], text, "utf8");
        }
        const index = await createTestIndexFromFiles(root, Object.values(paths));
        const coverageOf = async (name: string, line: number, token: string) => {
          const result = await indexer.findReferences(index, {
            file: paths[name]!,
            line,
            column: sources[name]!.split("\n")[line - 1]!.indexOf(token) + 1,
          });
          if (result.status !== "ok") throw new Error(`${name}:${line} ${token}: ${result.reason}`);
          const doubt = referenceDoubtSite(result.referenceCoverage, root);
          return {
            state: result.referenceCoverage.state,
            reasons: result.referenceCoverage.reasons ?? [],
            affected: (result.referenceCoverage.affectedFiles ?? []).map((file) => path.basename(file)),
            ...(doubt && { doubt }),
          };
        };

        // Neither declaration proves the call in `main.cpp` is not its own, so both are partial and name the importer.
        const unproven = { state: "partial", reasons: ["unresolved_import"], affected: ["main.cpp"] };
        expect(await coverageOf("alpha.cpp", 2, "greet")).toEqual(unproven);
        expect(await coverageOf("beta.cpp", 2, "greet")).toEqual(unproven);
        // The static function cannot be imported; the other module still has an unplaced same-name call.
        const complete = { state: "complete", reasons: [], affected: [] };
        expect(await coverageOf("alpha.cpp", 3, "helper")).toEqual(complete);
        expect(await coverageOf("decoy.cpp", 2, "greet")).toEqual({
          state: "partial",
          reasons: ["unaccounted_occurrence"],
          affected: [],
          doubt: "main.cpp:2:20",
        });
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("includes C++ member typedef construction in an out-of-line body", async () => {
      await withBatch3Fixture(
        "cg-cpp-member-typedef-body-",
        {
          "table.hpp": [
            "struct Table {",
            "  typedef int* iterator;",
            "  iterator begin();",
            "};",
            "inline Table::iterator Table::begin() { return iterator(); }",
            "namespace decoy { using iterator = short*; inline iterator next() { return iterator(); } }",
            "",
          ].join("\n"),
          "use.cpp": '#include "table.hpp"\nint main() { Table t; return t.begin() ? 0 : 1; }\n',
        },
        async (fixture) => {
          const target = { file: "table.hpp", line: 2, token: "iterator" };
          const index = await buildProjectIndex(fixture.root, { cache: "off", threads: 1 });
          const body = { ...target, line: 5, nth: 2 };
          await expectGoto(fixture, index, body, target);
          await expectReferences(
            fixture,
            index,
            target,
            [target, { ...target, line: 3 }, { ...target, line: 5 }, body],
            "complete",
          );
        },
      );
    });

    it("edits proven C++ type qualifiers without editing the terminal member or a decoy", async () => {
      const cell = cppCells.find(({ id }) => id === "cpp/static-receiver");
      if (!cell) throw new Error("Missing C++ static receiver fixture");
      await withBatch3Fixture(
        "cg-cpp-unproven-qualifier-",
        {
          ...cell.files,
          "widget.hpp": "namespace toolkit { struct Widget { int draw(); }; }\n",
          "impl.cpp": '#include "widget.hpp"\nint toolkit::Widget::draw() { return 1; }\n',
          "decoy.cpp": [
            '#include "widget.hpp"',
            "namespace decoy { struct Widget { static int draw(); }; }",
            "int other = decoy::Widget::draw();",
            "",
          ].join("\n"),
        },
        async (fixture) => {
          const snapshot = await coldSnapshot(fixture.root);
          const { index } = snapshot;
          const counter = { file: "counter.hpp", line: 1, token: "Counter" };
          const widget = { file: "widget.hpp", line: 1, token: "Widget" };
          const qualifiedCounter = { ...cell.use, token: "Counter" };
          const qualifiedWidget = { file: "impl.cpp", line: 2, token: "Widget" };
          await expectGoto(fixture, index, qualifiedCounter, counter);
          await expectGoto(fixture, index, cell.use, cell.expected);
          await expectGoto(fixture, index, qualifiedWidget, widget);
          for (const [target, use] of [
            [counter, qualifiedCounter],
            [widget, qualifiedWidget],
          ] as const) {
            const request = { file: fixture.files[target.file]!, ...placeOf(fixture.sources, target) };
            await expectReferences(fixture, index, target, [target, use], "complete");
            const hit = await goToDefinition(index, request);
            if (hit.status !== "ok") throw new Error(`Missing declaration for ${target.token}`);
            const rename = await previewRenameInSnapshot(snapshot, {
              root: fixture.root,
              handle: symbolId(hit.definition),
              newName: `Renamed${target.token}`,
            });
            expect(rename.safe).toBe(target !== counter);
            if (target === counter) {
              expect(rename.unsafeSites.map(({ reason }) => reason)).toEqual(["unsupported_syntax"]);
            }
            expect(rename.edits.map((edit) => [edit.file, edit.oldText])).toEqual(
              [target.file, use.file].sort().map((file) => [file, target.token]),
            );
          }
        },
      );
    });

    it("keeps nested qualifiers partial and names the namespace type outside a local class's function", async () => {
      await withBatch3Fixture(
        "cg-cpp-qualifier-gaps-",
        {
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
          "plain.cpp": '#include "types.hpp"\ntoolkit::Holder holder;\n',
          "shadow.cpp": [
            '#include "types.hpp"',
            "using namespace toolkit;",
            "int f() { struct Widget { static int weight() { return 0; } }; return Widget::weight(); }",
            "int g() { return Widget::weight(); }",
            "int h() { Widget w; return sizeof(w); }",
            "int k() { return Gadget::make(); }",
            "",
          ].join("\n"),
          "legit.cpp": [
            '#include "types.hpp"',
            "using namespace toolkit;",
            "int f() { struct Widget { static int weight() { return 0; } }; return Widget::weight(); }",
            "",
          ].join("\n"),
        },
        async (fixture) => {
          const snapshot = await coldSnapshot(fixture.root);
          const { index } = snapshot;
          const inner = { file: "types.hpp", line: 5, token: "Inner" };
          const cases = [
            // The qualifier of `Inner::make` is no export and no lookup places it; `plain.cpp` never spells it.
            { target: inner, uses: [{ ...inner, nth: 2 }], coverage: "partial", affected: ["nested.cpp"] },
            // `g` and `h` see the namespace type. `f` and `legit.cpp` see their local types instead.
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
          for (const { target, uses, coverage, affected } of cases) {
            await expectReferences(fixture, index, target, [target, ...uses], coverage);
            const request = { file: fixture.files[target.file]!, ...placeOf(fixture.sources, target) };
            const references = await findReferences(index, request);
            if (references.status !== "ok") throw new Error(`Missing references for ${target.token}`);
            expect(references.referenceCoverage.affectedFiles?.map((file) => path.basename(file)) ?? []).toEqual(
              affected,
            );
            const hit = await goToDefinition(index, request);
            if (hit.status !== "ok") throw new Error(`Missing declaration for ${target.token}`);
            const rename = await previewRenameInSnapshot(snapshot, {
              root: fixture.root,
              handle: symbolId(hit.definition),
              newName: `Renamed${target.token}`,
            });
            expect(rename.safe, target.token).toBe(coverage === "complete");
            const sites = [target, ...uses].map((site) => {
              const { line, column } = placeOf(fixture.sources, site);
              return `${site.file}:${line}:${column}`;
            });
            expect(
              rename.edits.map(({ file, range }) => `${file}:${range.start.line}:${range.start.column}`).sort(),
              target.token,
            ).toEqual(sites.sort());
          }
        },
      );
    });

    it("keeps C++ plain transitive include uses unsafe without parsing their file", async () => {
      await withBatch3Fixture(
        "cg-cpp-indirect-type-use-",
        {
          "types.hpp": "namespace toolkit { struct Widget {}; }\n",
          "bridge.hpp": '#include "types.hpp"\n',
          "use.cpp": '#include "bridge.hpp"\ntoolkit::Widget value;\n',
          "direct.cpp": '#include "types.hpp"\ntoolkit::Widget direct;\n',
          "other.cpp": '#include "bridge.hpp"\nint unrelated = 0;\n',
          "decoy.cpp": "namespace decoy { struct Widget {}; Widget value; }\n",
        },
        async (fixture) => {
          const index = await buildProjectIndex(fixture.root, { cache: "off", threads: 1 });
          const target = { file: "types.hpp", line: 1, token: "Widget" };
          const refs = await findReferences(index, {
            file: fixture.files[target.file]!,
            ...placeOf(fixture.sources, target),
          });
          if (refs.status !== "ok") throw new Error("Missing C++ type references");
          expect(refs.referenceCoverage.state).toBe("partial");
          expect(refs.referenceCoverage.affectedFiles?.map((file) => path.basename(file))).toEqual(["use.cpp"]);
          expect(refs.references.map(({ file }) => path.basename(file)).sort()).toEqual(["direct.cpp", "types.hpp"]);
          const parsed = Object.entries(fixture.files)
            .filter(([, file]) => cachedParsedContextForIndexSync(index, file))
            .map(([name]) => name)
            .sort();
          expect(parsed).toEqual(["bridge.hpp", "direct.cpp", "types.hpp"]);
          const rename = await previewRenameInSnapshot(await snapshotOf(fixture.root, index), {
            root: fixture.root,
            handle: symbolId(refs.definition),
            newName: "RenamedWidget",
          });
          expect(rename.safe).toBe(false);
          expect(rename.edits.map(({ file }) => file)).toEqual(["direct.cpp", "types.hpp"]);
        },
      );
    });

    it("bounds C++ type reference parsing to proven include candidates", async () => {
      await withBatch3Fixture(
        "cg-cpp-type-reference-work-",
        {
          "types.hpp": "namespace toolkit { struct Widget {}; }\n",
          "direct.cpp": '#include "types.hpp"\ntoolkit::Widget direct;\n',
          "bridge.hpp": '#include "types.hpp"\n',
          "opaque.hpp": '#include "bridge.hpp"\nusing Alias = toolkit::Widget;\n',
          "reexport.hpp": '#include "bridge.hpp"\nnamespace away { using toolkit::Widget; }\n',
          "use.cpp": '#include "reexport.hpp"\naway::Widget value;\n',
          "unrelated.hpp": '#include "bridge.hpp"\nnamespace decoy { struct Widget {}; Widget value; }\n',
          "unrelated.c": '#include "bridge.hpp"\ntypedef struct Widget { int num; } Wrapper;\n',
        },
        async (fixture) => {
          const index = await buildProjectIndex(fixture.root, { cache: "off", threads: 1 });
          const target = { file: "types.hpp", line: 1, token: "Widget" };
          const direct = { file: "direct.cpp", line: 2, token: "Widget" };
          const references = await findReferences(index, {
            file: fixture.files[target.file]!,
            ...placeOf(fixture.sources, target),
          });
          if (references.status !== "ok") throw new Error("Missing C++ type references");
          expect(
            references.references.map(({ file, range }) => [path.basename(file), range.start.line, range.start.column]),
          ).toEqual(
            [direct, target].map((site) => {
              const { line, column } = placeOf(fixture.sources, site);
              return [site.file, line, column];
            }),
          );
          expect(references.referenceCoverage.affectedFiles?.map((file) => path.basename(file))).toEqual([
            "opaque.hpp",
            "reexport.hpp",
            "unrelated.hpp",
            "use.cpp",
          ]);
          const parsed = Object.entries(fixture.files)
            .filter(([, file]) => cachedParsedContextForIndexSync(index, file))
            .map(([name]) => name)
            .sort();
          expect(parsed).toEqual(["bridge.hpp", "direct.cpp", "types.hpp"]);
        },
      );
    });

    it("keeps C++ indirect header aliases and typedefs unsafe without parsing them", async () => {
      await withBatch3Fixture(
        "cg-cpp-indirect-header-aliases-",
        {
          "types.h": "namespace toolkit { struct Widget {}; }\n",
          "direct.cpp": '#include "types.h"\ntoolkit::Widget direct;\n',
          "bridge.hpp": '#include "types.h"\n',
          "alias.hpp": '#include "bridge.hpp"\nusing Alias = toolkit::Widget;\n',
          "alias.h": '#include "bridge.hpp"\nusing OtherAlias = toolkit::Widget;\n',
          "legacy.hpp": '#include "bridge.hpp"\ntypedef toolkit::Widget Legacy;\n',
          "decoy.c": '#include "bridge.hpp"\ntypedef struct Widget { int value; } Decoy;\n',
        },
        async (fixture) => {
          const index = await buildProjectIndex(fixture.root, { cache: "off", threads: 1 });
          const target = { file: "types.h", line: 1, token: "Widget" };
          const request = { file: fixture.files[target.file]!, ...placeOf(fixture.sources, target) };
          const references = await findReferences(index, request);
          if (references.status !== "ok") throw new Error("Missing C++ header type references");
          expect(references.referenceCoverage.state).toBe("partial");
          expect(references.referenceCoverage.affectedFiles?.map((file) => path.basename(file))).toEqual([
            "alias.h",
            "alias.hpp",
            "legacy.hpp",
          ]);
          expect(references.references.map(({ file }) => path.basename(file)).sort()).toEqual([
            "direct.cpp",
            "types.h",
          ]);
          const parsed = Object.entries(fixture.files)
            .filter(([, file]) => cachedParsedContextForIndexSync(index, file))
            .map(([name]) => name)
            .sort();
          expect(parsed).toEqual(["bridge.hpp", "direct.cpp", "types.h"]);
          const snapshot = await snapshotOf(fixture.root, index);
          const rename = await previewRenameInSnapshot(snapshot, {
            root: fixture.root,
            handle: symbolId(references.definition),
            newName: "RenamedWidget",
          });
          expect(rename.safe).toBe(false);
          expect(rename.edits.map(({ file }) => file)).toEqual(["direct.cpp", "types.h"]);
        },
      );
    });

    it("renames same-file C++ qualified type uses without a using declaration", async () => {
      await withBatch3Fixture(
        "cg-cpp-qualified-self-use-",
        {
          "types.hpp": [
            "namespace toolkit { struct Widget {}; }",
            "namespace decoy { struct Widget {}; }",
            "inline void build() { decoy::Widget wrong; toolkit::Widget right; }",
            "",
          ].join("\n"),
          "use.cpp": '#include "types.hpp"\ntoolkit::Widget direct;\ndecoy::Widget other;\n',
        },
        async (fixture) => {
          const snapshot = await coldSnapshot(fixture.root);
          const declarations = ["toolkit", "decoy"].map((namespace, index) => ({
            namespace,
            target: { file: "types.hpp", line: index + 1, token: "Widget" },
            uses: [
              { file: "types.hpp", line: 3, token: "Widget", nth: 2 - index },
              { file: "use.cpp", line: index + 2, token: "Widget" },
            ],
          }));
          for (const { namespace, target, uses } of declarations) {
            const sites = [target, ...uses];
            await expectReferences(fixture, snapshot.index, target, sites, "complete");
            const hit = await goToDefinition(snapshot.index, {
              file: fixture.files[target.file]!,
              ...placeOf(fixture.sources, target),
            });
            if (hit.status !== "ok") throw new Error(`Missing ${namespace} type`);
            const rename = await previewRenameInSnapshot(snapshot, {
              root: fixture.root,
              handle: symbolId(hit.definition),
              newName: "RenamedWidget",
            });
            expect(rename.safe).toBe(true);
            expect(
              rename.edits.map(({ file, range }) => `${file}:${range.start.line}:${range.start.column}`).sort(),
            ).toEqual(
              sites
                .map((site) => {
                  const { line, column } = placeOf(fixture.sources, site);
                  return `${site.file}:${line}:${column}`;
                })
                .sort(),
            );
          }
        },
      );
    });

    it("renames C++ self-qualified static and enum qualifier uses in the declaring namespace", async () => {
      const sources = {
        "types.hpp": [
          "namespace toolkit {",
          "struct Widget { static int weight(); };",
          "namespace decoy { struct Widget { static int weight(); }; }",
          "inline int f() { return toolkit::Widget::weight() + decoy::Widget::weight(); }",
          "enum class Color { Red };",
          "inline Color color = toolkit::Color::Red;",
          "}",
          "",
        ].join("\n"),
        "use.cpp": '#include "types.hpp"\nint main() { return 0; }\n',
      };
      await withBatch3Fixture("cg-cpp-self-qualified-owners-", sources, async (fixture) => {
        const snapshot = await coldSnapshot(fixture.root);
        for (const [token, line, useLine, useOrdinals] of [
          ["Widget", 2, 4, [1]],
          ["Color", 5, 6, [1, 2]],
        ] as const) {
          const target = { file: "types.hpp", line, token };
          const sites = [target, ...useOrdinals.map((nth) => ({ ...target, line: useLine, nth }))];
          await expectReferences(fixture, snapshot.index, target, sites, "complete");
          const hit = await goToDefinition(snapshot.index, {
            file: fixture.files[target.file]!,
            ...placeOf(sources, target),
          });
          if (hit.status !== "ok") throw new Error(`Missing ${token} type`);
          const rename = await previewRenameInSnapshot(snapshot, {
            root: fixture.root,
            handle: symbolId(hit.definition),
            newName: `Renamed${token}`,
          });
          expect(rename.safe).toBe(true);
          expect(rename.edits.map(({ file, range }) => [file, range.start.line, range.start.column])).toEqual(
            sites.map((site) => {
              const { line, column } = placeOf(sources, site);
              return [site.file, line, column];
            }),
          );
        }
      });
    });
  });

  describe("Kotlin", () => {
    it("excludes unread wildcard overload calls and callable references from reference sets", async () => {
      useTypeScriptEngine("a JVM package with a file that nobody could read");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-jvm-incomplete-wildcard-refs-"));
      try {
        const sources = jvmIncompleteWildcardSources();
        const paths = await writeFixtureFiles(root, sources);
        const index = await createTestIndexFromFiles(root, Object.values(paths));
        for (const row of JVM_INCOMPLETE_WILDCARD_REFERENCES) {
          const result = await indexer.findReferences(index, {
            file: paths[row.file]!,
            line: row.line,
            column: columnInLines(sources[row.file]!.split("\n"), row.line, row.name),
          });
          expect(result.status, row.file).toBe("ok");
          if (result.status !== "ok") throw new Error(`missing reference definition: ${row.file}`);
          const consumerSites = result.references.filter(
            (ref) => fileIdentityKey(ref.file) === fileIdentityKey(paths[row.consumer]!),
          );
          expect(consumerSites.map((ref) => ref.range.start.line).sort(), row.file).toEqual([...row.lines]);
          if (row.partial) expect(result.referenceCoverage.state, row.file).toBe("partial");
          if (row.file === "big/Small.kt" || row.file === "gap/Small.kt") {
            expect(
              consumerSites.every(
                (ref) =>
                  ref.range.start.column ===
                  sources[row.consumer]!.split("\n")[ref.range.start.line - 1]!.indexOf("Service") + 1,
              ),
              row.file,
            ).toBe(true);
          }
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("should find all references to imported function", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "kotlin");
      const utilsFile = path.join(samplePath, "utils", "helperFunction.kt").replace(/\\/g, "/");
      const mainFile = path.join(samplePath, "main.kt").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers", "helperFromHelpers.kt").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, utilsFile, helpersFile]);

      const result = await testFindReferences(index, utilsFile, 3, 5, 2);
      expectReferenceAt(result, utilsFile, 3);
      expectReferenceAt(result, mainFile, 6);
    });

    it("should retain the imported class definition in references", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "kotlin");
      const utilsFile = path.join(samplePath, "utils", "helperFunction.kt").replace(/\\/g, "/");
      const mainFile = path.join(samplePath, "main.kt").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers", "helperFromHelpers.kt").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, utilsFile, helpersFile]);

      const result = await testFindReferences(index, utilsFile, 7, 7, 2);
      expectReferenceAt(result, utilsFile, 7);
      expectReferenceAt(result, mainFile, 7);
    });

    it("should find wildcard-imported references to type aliases", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "kotlin");
      const consumerFile = path.join(samplePath, "TypeConsumers.kt").replace(/\\/g, "/");
      const moreTypesFile = path.join(samplePath, "utils", "MoreTypes.kt").replace(/\\/g, "/");
      const helperFile = path.join(samplePath, "utils", "helperFunction.kt").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [consumerFile, moreTypesFile, helperFile]);

      const result = await testFindReferences(index, moreTypesFile, 3, 11, 2);
      expectReferenceAt(result, moreTypesFile, 3);
      expectReferenceAt(result, consumerFile, 3);
    });

    it("should find wildcard-imported references to helper functions", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "kotlin");
      const consumerFile = path.join(samplePath, "TypeConsumers.kt").replace(/\\/g, "/");
      const moreTypesFile = path.join(samplePath, "utils", "MoreTypes.kt").replace(/\\/g, "/");
      const helperFile = path.join(samplePath, "utils", "helperFunction.kt").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [consumerFile, moreTypesFile, helperFile]);

      const result = await testFindReferences(index, helperFile, 3, 5, 2);
      expectReferenceAt(result, helperFile, 3);
      expectReferenceAt(result, consumerFile, 12);
    });

    it("finds property and method navigation without same-named decoy or local uses", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-member-refs-"));
      try {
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
        const index = await createTestIndexFromFiles(root, [file]);
        const columnOf = (line: number, token: string): number => {
          const text = source.split("\n")[line - 1];
          if (!text) throw new Error(`missing line ${line}`);
          const indexOf = text.indexOf(token);
          if (indexOf < 0) throw new Error(`token not found on line ${line}: ${token}`);
          return indexOf + 1;
        };

        const payloadRefs = await testFindReferences(index, file, 2, columnOf(2, "payload"), 3);
        expectReferenceAt(payloadRefs, file, 2);
        expectReferenceAt(payloadRefs, file, 3);
        expectReferenceAt(payloadRefs, file, 12);
        if (payloadRefs.status === "ok") {
          const payloadLines = payloadRefs.references.map((reference) => reference.range.start.line);
          expect(payloadLines).not.toContain(6);
          expect(payloadLines).not.toContain(10);
          expect(payloadLines).not.toContain(16);
        }

        const pingRefs = await testFindReferences(index, file, 3, columnOf(3, "ping"), 2);
        expectReferenceAt(pingRefs, file, 3);
        expectReferenceAt(pingRefs, file, 13);
        if (pingRefs.status === "ok") {
          const pingLines = pingRefs.references.map((reference) => reference.range.start.line);
          expect(pingLines).not.toContain(7);
          expect(pingLines).not.toContain(11);
          expect(pingLines).not.toContain(17);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds references to CJK, Hangul, and supplementary-plane names across packages without the same-named decoy", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-unicode-refs-"));
      try {
        const { cls, fn, astral } = KOTLIN_UNICODE_NAMES;
        const paths = await writeFixtureFiles(root, KOTLIN_UNICODE_SOURCES);
        const defs = paths[KOTLIN_UNICODE_FILES.defs]!;
        const use = paths[KOTLIN_UNICODE_FILES.use]!;
        const decoy = paths[KOTLIN_UNICODE_FILES.decoy]!;
        const defsLines = KOTLIN_UNICODE_LINES[KOTLIN_UNICODE_FILES.defs]!;
        const useLines = KOTLIN_UNICODE_LINES[KOTLIN_UNICODE_FILES.use]!;
        const decoyLines = KOTLIN_UNICODE_LINES[KOTLIN_UNICODE_FILES.decoy]!;
        const index = await createTestIndexFromFiles(root, Object.values(paths));
        // A site is where `token` starts on a line of a fixture file, `offset` columns further on. Columns are 1-based
        // UTF-16 code units, which is what `columnInLines` counts, and U+20BB7 is two of them.
        const site = (
          file: string,
          lines: readonly string[],
          line: number,
          token: string,
          offset = 0,
        ): ReferenceLocation => ({ file, line, column: columnInLines(lines, line, token) + offset });
        // The references of a name are its declaration and exactly the given uses, and the coverage is complete.
        const expectExactly = async (declaration: ReferenceLocation, uses: readonly ReferenceLocation[]) => {
          const result = await testFindReferences(index, declaration.file, declaration.line, declaration.column, [
            declaration,
            ...uses,
          ]);
          expect(result.status).toBe("ok");
          if (result.status === "ok") {
            expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
          }
        };

        // The class is imported and constructed in the client, the functions are imported and called, and `fn`
        // follows `astral` on line 9. A member of the constructed value is a use of the class's property.
        await expectExactly(site(defs, defsLines, 3, cls), [site(use, useLines, 3, cls), site(use, useLines, 8, cls)]);
        await expectExactly(site(defs, defsLines, 5, fn), [site(use, useLines, 4, fn), site(use, useLines, 9, fn)]);
        await expectExactly(site(defs, defsLines, 7, astral), [
          site(use, useLines, 5, astral),
          site(use, useLines, 9, astral),
        ]);
        await expectExactly(site(defs, defsLines, 3, "x"), [site(use, useLines, 9, "made.x", "made.".length)]);

        // The decoy package has only its own declarations and its own uses, none from the client.
        await expectExactly(site(decoy, decoyLines, 3, cls), [site(decoy, decoyLines, 9, cls)]);
        await expectExactly(site(decoy, decoyLines, 5, fn), [site(decoy, decoyLines, 9, fn)]);
        await expectExactly(site(decoy, decoyLines, 7, astral), [site(decoy, decoyLines, 9, astral)]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("counts Swift extension headers as type uses but excludes a private same-named decoy", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-swift-extension-header-refs-"));
      try {
        const models = ["struct Widget {}", "extension Widget { func own() {} }"];
        const extensions = ["import Models", "extension Widget { func added() {} }"];
        const paths = await writeFixtureFiles(root, {
          "Models.swift": `${models.join("\n")}\n`,
          "Extensions.swift": `${extensions.join("\n")}\n`,
          "Decoy.swift": "private struct Widget {}\n",
        });
        const index = await createTestIndexFromFiles(root, Object.values(paths));
        const declaration = { file: paths["Models.swift"]!, line: 1, column: columnInLines(models, 1, "Widget") };
        const extension = { file: paths["Extensions.swift"]!, line: 2, column: columnInLines(extensions, 2, "Widget") };
        const expected = [
          `${declaration.file}:${declaration.line}:${declaration.column}`,
          `${paths["Models.swift"]}:2:${columnInLines(models, 2, "Widget")}`,
          `${extension.file}:${extension.line}:${extension.column}`,
        ].sort();
        for (const position of [declaration, extension]) {
          const refs = await findReferences(index, position);
          expect(refs.status).toBe("ok");
          if (refs.status !== "ok") throw new Error("Expected Swift type references");
          expect(refs.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
          expect(
            refs.references
              .map((reference) => `${reference.file}:${reference.range.start.line}:${reference.range.start.column}`)
              .sort(),
          ).toEqual(expected);
          expect(refs.references.some((reference) => reference.file === paths["Decoy.swift"])).toBe(false);
        }
        const decoy = await findReferences(index, { file: paths["Decoy.swift"]!, line: 1, column: 16 });
        expect(decoy.status).toBe("ok");
        if (decoy.status !== "ok") throw new Error("Expected the private decoy declaration");
        expect(decoy.references.map((reference) => reference.file)).toEqual([paths["Decoy.swift"]]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("keeps function references free of extension headers and marks a dotted owner suffix partial", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-swift-extension-namespace-refs-"));
      try {
        const paths = await writeFixtureFiles(root, {
          "Factory.swift": "import Foundation\nfunc URL(_ number: Int) -> Int { return number }\n",
          "Extensions.swift":
            "import Foundation\nextension URL { func custom() {} }\nextension Outer.Inner { func nested() {} }\n",
          "Models.swift": "struct Outer { struct Inner {} }\n",
        });
        const index = await createTestIndexFromFiles(root, Object.values(paths));
        const sites = (refs: FindReferencesResult): string[] => {
          if (refs.status !== "ok") throw new Error("Expected references");
          return refs.references
            .map((reference) => `${path.basename(reference.file)}:${reference.range.start.line}`)
            .sort();
        };
        const functionRefs = await findReferences(index, { file: paths["Factory.swift"]!, line: 2, column: 6 });
        expect(sites(functionRefs)).toEqual(["Factory.swift:2"]);
        if (functionRefs.status !== "ok") throw new Error("Expected function references");
        expectReferenceDoubt(functionRefs.referenceCoverage, root, "Extensions.swift:2:11");
        const outerRefs = await findReferences(index, { file: paths["Models.swift"]!, line: 1, column: 8 });
        expect(sites(outerRefs)).toEqual(["Extensions.swift:3", "Models.swift:1"]);
        const innerRefs = await findReferences(index, { file: paths["Models.swift"]!, line: 1, column: 23 });
        expect(sites(innerRefs)).toEqual(["Models.swift:1"]);
        if (innerRefs.status !== "ok") throw new Error("Expected nested type references");
        expect(innerRefs.referenceCoverage.state).toBe("partial");
        expect(innerRefs.referenceCoverage.reasons).toEqual(["strategy_unavailable"]);
        expect(innerRefs.referenceCoverage.affectedFiles).toEqual([paths["Extensions.swift"]]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("includes member uses reached through a typealias base and excludes a same-named decoy member", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-swift-alias-base-refs-"));
      try {
        const paths = await writeFixtureFiles(root, {
          "Models.swift": "class Base { func helper() {} }\nclass Decoy { func helper() {} }\n",
          "Aliases.swift": "typealias Alias = Base\n",
          "Derived.swift": "class Derived: Alias {\n  func run() {\n    super.helper()\n    helper()\n  }\n}\n",
        });
        const index = await createTestIndexFromFiles(root, Object.values(paths));
        const site = (refs: FindReferencesResult): string[] => {
          if (refs.status !== "ok") throw new Error("Expected references");
          return refs.references
            .map((reference) => `${path.basename(reference.file)}:${reference.range.start.line}`)
            .sort();
        };
        const baseRefs = await findReferences(index, { file: paths["Models.swift"]!, line: 1, column: 19 });
        expect(site(baseRefs)).toEqual(["Derived.swift:3", "Derived.swift:4", "Models.swift:1"]);
        if (baseRefs.status !== "ok") throw new Error("Expected base member references");
        expect(baseRefs.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
        const decoyRefs = await findReferences(index, { file: paths["Models.swift"]!, line: 2, column: 20 });
        expect(site(decoyRefs)).toEqual(["Models.swift:2"]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("reports complete Swift references for both spellings without including same-named decoys", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-swift-quoted-references-"));
      try {
        const paths = await writeFixtureFiles(root, SWIFT_QUOTED_SOURCES);
        const index = await createTestIndexFromFiles(root, Object.values(paths));
        const site = (name: string, line: number, token: string, occurrence = 0) =>
          swiftQuotedSite(paths, name, line, token, occurrence);
        const assertExact = async (
          declaration: ReferenceLocation,
          expected: readonly ReferenceLocation[],
        ): Promise<void> => {
          const result = await findReferences(index, declaration);
          expect(result.status).toBe("ok");
          if (result.status !== "ok") return;
          expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
          const locations = result.references
            .map((reference) => `${reference.file}:${reference.range.start.line}:${reference.range.start.column}`)
            .sort();
          const expectedLocations = expected
            .map((location) => `${location.file}:${location.line}:${location.column}`)
            .sort();
          expect(locations).toEqual(expectedLocations);
        };
        await assertExact(site("Api.swift", 1, "`top`"), [
          site("Api.swift", 1, "`top`"),
          site("Use.swift", 2, "top"),
          site("Use.swift", 4, "top"),
          site("Use.swift", 5, "`top`"),
          site("Imports.swift", 2, "`top`"),
          site("Imports.swift", 3, "top"),
        ]);
        await assertExact(site("Api.swift", 2, "regular"), [
          site("Api.swift", 2, "regular"),
          site("Use.swift", 6, "regular"),
          site("Use.swift", 7, "`regular`"),
        ]);
        await assertExact(site("Api.swift", 4, "`helper`"), [
          site("Api.swift", 4, "`helper`"),
          site("Api.swift", 5, "helper"),
          site("Api.swift", 5, "helper", 1),
          site("Api.swift", 5, "`helper`"),
          site("Use.swift", 11, "helper"),
          site("Use.swift", 12, "`helper`"),
          site("Use.swift", 14, "helper"),
          site("Imports.swift", 3, "helper"),
          site("Extension.swift", 2, "`helper`"),
        ]);
        await assertExact(site("Api.swift", 8, "helper"), [
          site("Api.swift", 8, "helper"),
          site("Api.swift", 9, "`helper`"),
          site("Use.swift", 16, "`helper`"),
          site("Extension.swift", 5, "helper"),
        ]);
        await assertExact(site("Api.swift", 18, "plainOnly"), [
          site("Api.swift", 18, "plainOnly"),
          site("Api.swift", 19, "`plainOnly`"),
          site("Use.swift", 18, "`plainOnly`"),
          site("Use.swift", 19, "`plainOnly`"),
        ]);
        await assertExact(site("Other.swift", 6, "plainOnly"), [site("Other.swift", 6, "plainOnly")]);
        await assertExact(site("Api.swift", 3, "`Widget`"), [
          site("Api.swift", 3, "`Widget`"),
          site("Use.swift", 1, "Widget"),
          site("Use.swift", 10, "Widget"),
          site("Use.swift", 10, "Widget", 1),
          site("Use.swift", 13, "`Widget`"),
          site("Use.swift", 13, "`Widget`", 1),
          site("Imports.swift", 1, "`Widget`"),
          site("Imports.swift", 3, "`Widget`"),
          site("Extension.swift", 1, "Widget"),
        ]);
        await assertExact(site("Api.swift", 12, "`class`"), [
          site("Api.swift", 12, "`class`"),
          site("Api.swift", 13, "`class`"),
        ]);
        await assertExact(site("Api.swift", 15, "`default`"), [
          site("Api.swift", 15, "`default`"),
          site("Api.swift", 16, "`default`"),
        ]);
        await assertExact(site("Other.swift", 2, "`helper`"), [
          site("Other.swift", 2, "`helper`"),
          site("Other.swift", 4, "helper"),
        ]);
        await assertExact(site("Other.swift", 5, "`default`"), [
          site("Other.swift", 5, "`default`"),
          site("Other.swift", 4, "`default`"),
        ]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("keeps Kotlin quoted receiver and inherited-member references separate from companion and alias decoys", async () => {
      useTypeScriptEngine("a receiver in Kotlin");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-quoted-scope-refs-"));
      try {
        const paths = await writeFixtureFiles(root, KOTLIN_QUOTED_SCOPE_SOURCES);
        const index = await createTestIndexFromFiles(root, Object.values(paths));
        const { value, gadget, receivers, api, aliases } = KOTLIN_QUOTED_SCOPE_FILES;
        const site = (file: string, line: number, token: string): ReferenceLocation => ({
          file: paths[file]!,
          line,
          column: columnInLines(KOTLIN_QUOTED_SCOPE_LINES[file]!, line, token),
        });
        const expectExactly = async (declaration: ReferenceLocation, uses: readonly ReferenceLocation[]) => {
          const result = await testFindReferences(index, declaration.file, declaration.line, declaration.column, [
            declaration,
            ...uses,
          ]);
          expect(result.status).toBe("ok");
          if (result.status === "ok") {
            expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
          }
        };
        await expectExactly(
          site(value, 2, "work"),
          [2, 3, 6, 10, 13, 14].map((line) => site(receivers, line, "work")),
        );
        await expectExactly(site(gadget, 2, "work"), [site(gadget, 3, "work")]);
        await expectExactly(site(aliases, 4, "mark"), [site(aliases, 5, "mark()")]);
        await expectExactly(site(api, 3, "go"), [
          site(aliases, 3, "go"),
          site(aliases, 3, "mark"),
          site(aliases, 6, "mark()"),
        ]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds exact references to backtick-quoted and plain spellings of Kotlin declarations, including Java, and excludes the decoy", async () => {
      useTypeScriptEngine("a receiver in Kotlin");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-quoted-refs-"));
      try {
        const paths = await writeFixtureFiles(root, KOTLIN_QUOTED_SOURCES);
        const defs = paths[KOTLIN_QUOTED_FILES.defs]!;
        const boxed = paths[KOTLIN_QUOTED_FILES.boxed]!;
        const use = paths[KOTLIN_QUOTED_FILES.use]!;
        const pkgUse = paths[KOTLIN_QUOTED_FILES.quotedPackageUse]!;
        const java = paths[KOTLIN_QUOTED_FILES.java]!;
        const decoy = paths[KOTLIN_QUOTED_FILES.decoy]!;
        const defsLines = KOTLIN_QUOTED_LINES[KOTLIN_QUOTED_FILES.defs]!;
        const boxedLines = KOTLIN_QUOTED_LINES[KOTLIN_QUOTED_FILES.boxed]!;
        const useLines = KOTLIN_QUOTED_LINES[KOTLIN_QUOTED_FILES.use]!;
        const pkgLines = KOTLIN_QUOTED_LINES[KOTLIN_QUOTED_FILES.quotedPackageUse]!;
        const javaLines = KOTLIN_QUOTED_LINES[KOTLIN_QUOTED_FILES.java]!;
        const decoyLines = KOTLIN_QUOTED_LINES[KOTLIN_QUOTED_FILES.decoy]!;
        const index = await createTestIndexFromFiles(root, Object.values(paths));
        const site = (file: string, lines: readonly string[], line: number, token: string): ReferenceLocation => ({
          file,
          line,
          column: columnInLines(lines, line, token),
        });
        const expectExactly = async (declaration: ReferenceLocation, uses: readonly ReferenceLocation[]) => {
          const result = await testFindReferences(index, declaration.file, declaration.line, declaration.column, [
            declaration,
            ...uses,
          ]);
          expect(result.status).toBe("ok");
          if (result.status === "ok") {
            expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
          }
        };

        await expectExactly(site(defs, defsLines, 3, "`Widget`"), [
          site(use, useLines, 3, "Widget"),
          site(use, useLines, 11, "Widget"),
          site(java, javaLines, 3, "Widget"),
          site(java, javaLines, 6, "Widget"),
        ]);
        await expectExactly(site(defs, defsLines, 5, "`quoted name`"), [
          site(use, useLines, 4, "`quoted name`"),
          site(use, useLines, 6, "`quoted name`"),
          site(use, useLines, 6, "Alias"),
          site(use, useLines, 13, "`quoted name`"),
          site(use, useLines, 13, "Alias"),
          site(use, useLines, 13, "`Alias`"),
        ]);
        await expectExactly(site(defs, defsLines, 7, "plainName"), [
          site(use, useLines, 5, "`plainName`"),
          site(use, useLines, 13, "plainName"),
        ]);
        await expectExactly(site(boxed, boxedLines, 3, "Boxed"), [
          site(use, useLines, 9, "Boxed"),
          site(pkgUse, pkgLines, 3, "Boxed"),
          site(pkgUse, pkgLines, 5, "Boxed"),
          site(use, useLines, 15, "Boxed"),
        ]);

        await expectExactly(site(decoy, decoyLines, 3, "`Widget`"), [site(decoy, decoyLines, 9, "Widget")]);
        await expectExactly(site(decoy, decoyLines, 5, "`quoted name`"), [site(decoy, decoyLines, 9, "`quoted name`")]);
        await expectExactly(site(decoy, decoyLines, 7, "plainName"), [site(decoy, decoyLines, 9, "plainName")]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("keeps distinct quoted identifiers, aliases, wildcard uses, and Java references separate", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-quoted-boundary-refs-"));
      try {
        const paths = await writeFixtureFiles(root, KOTLIN_QUOTED_BOUNDARY_SOURCES);
        const index = await createTestIndexFromFiles(root, Object.values(paths));
        const { defs, peer, javaDef, use, collisions, star, nestedStar, nestedReverse, javaUse, javaStar, decoy } =
          KOTLIN_QUOTED_BOUNDARY_FILES;
        const site = (file: string, line: number, token: string): ReferenceLocation => ({
          file: paths[file]!,
          line,
          column: columnInLines(KOTLIN_QUOTED_BOUNDARY_LINES[file]!, line, token),
        });
        const sitesFor = async (declaration: ReferenceLocation, expected: readonly ReferenceLocation[]) => {
          const result = await findReferences(index, declaration);
          expect(result.status).toBe("ok");
          if (result.status !== "ok") throw new Error("Expected reference results");
          expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
          const sites = result.references.map((reference) => ({
            file: reference.file,
            line: reference.range.start.line,
            column: reference.range.start.column,
          }));
          expect(sites).toEqual(expect.arrayContaining([declaration, ...expected]));
          expect(sites.some((reference) => reference.file === paths[decoy])).toBe(false);
          return sites;
        };

        await sitesFor(site(defs, 2, "`Gadget`"), [
          site(use, 2, "Gadget"),
          site(use, 17, "`Gadget`"),
          site(peer, 2, "Gadget"),
          site(star, 3, "Gadget"),
          site(javaUse, 2, "Gadget"),
          site(javaUse, 3, "Gadget"),
          site(javaStar, 3, "Gadget"),
        ]);
        await sitesFor(site(defs, 3, "Regular"), [site(use, 3, "`Regular`"), site(use, 17, "PlainAlias")]);
        const quoted = await sitesFor(site(defs, 4, "`-JsonWriter`"), [
          site(use, 4, "`-JsonWriter`"),
          site(use, 17, "`-JsonWriter`"),
        ]);
        expect(quoted).not.toContainEqual(site(use, 17, "JsonWriter,"));
        const plain = await sitesFor(site(defs, 5, "JsonWriter"), [
          site(use, 5, "JsonWriter"),
          site(use, 17, "JsonWriter,"),
        ]);
        expect(plain).not.toContainEqual(site(use, 17, "`-JsonWriter`"));
        await sitesFor(site(defs, 6, "`123Widget`"), [site(use, 6, "`123Widget`"), site(use, 17, "`123Widget`")]);
        await sitesFor(site(defs, 7, "`fun`"), [site(use, 7, "`fun`"), site(use, 18, "`fun`")]);
        await sitesFor(site(defs, 8, "`is`"), [site(use, 18, "`is`"), site(star, 3, "`is`")]);
        await sitesFor(site(defs, 9, "`in`"), [site(use, 9, "`in`"), site(use, 18, "`in`")]);
        await sitesFor(site(defs, 10, "`with space`"), [site(use, 10, "`with space`"), site(use, 18, "`with space`")]);
        const task = await sitesFor(site(defs, 11, "`task`"), [
          site(use, 11, "`task`"),
          site(use, 19, "TaskAlias"),
          site(use, 19, "`TaskAlias`"),
          site(use, 19, "task(3)"),
          site(use, 19, "`task`"),
          site(peer, 2, "task(1)"),
          site(peer, 2, "`task`"),
          site(star, 3, "task(1)"),
          site(star, 3, "`task`"),
        ]);
        expect(task.some((reference) => reference.file === paths[use] && reference.line === 20)).toBe(false);
        await sitesFor(site(defs, 13, "`AliasType`"), [site(use, 13, "AliasType"), site(use, 17, "AliasType")]);
        await sitesFor(site(defs, 14, "`produce`"), [site(use, 21, "`produce`")]);
        await sitesFor(site(defs, 15, "Inner"), [site(nestedStar, 3, "`Inner`"), site(nestedStar, 4, "`Inner`")]);
        await sitesFor(site(defs, 20, "`QuotedInner`"), [
          site(nestedReverse, 3, "QuotedInner"),
          site(nestedReverse, 4, "QuotedInner"),
        ]);
        const spaced = await sitesFor(site(defs, 16, "`Space Name`"), [
          site(collisions, 2, "`Space Name`"),
          site(collisions, 6, "`Space Name`"),
        ]);
        expect(spaced).not.toContainEqual(site(collisions, 6, "SpaceName"));
        const compact = await sitesFor(site(defs, 17, "SpaceName"), [
          site(collisions, 3, "SpaceName"),
          site(collisions, 6, "SpaceName"),
        ]);
        expect(compact).not.toContainEqual(site(collisions, 6, "`Space Name`"));
        const lower = await sitesFor(site(defs, 18, "`lowercase`"), [
          site(collisions, 4, "lowercase"),
          site(collisions, 6, "lowercase"),
        ]);
        expect(lower).not.toContainEqual(site(collisions, 6, "`Lowercase`"));
        const upper = await sitesFor(site(defs, 19, "Lowercase"), [
          site(collisions, 5, "`Lowercase`"),
          site(collisions, 6, "`Lowercase`"),
        ]);
        expect(upper).not.toContainEqual(site(collisions, 6, "lowercase"));
        await sitesFor(site(javaDef, 2, "JavaThing"), [
          site(use, 15, "`JavaThing`"),
          site(use, 17, "JavaThing"),
          site(javaStar, 3, "JavaThing"),
        ]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("Swift", () => {
    it.each(BATCH3_CASES.filter((fixture) => fixture.language === "swift"))("$name", async ({ sources, check }) => {
      await withBatch3Fixture("cg-swift-batch6-references-", sources, async (fixture) => {
        await eachIndexMode(fixture, (index) => check(fixture, index));
      });
    });

    it("keeps type uses out of the references of a Swift member that shares their spelling", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-swift-type-member-refs-"));
      try {
        const lines = [
          "protocol I { func I() }",
          "class C: I { func I() {}; var f: I? = nil; func use(_ p: I) { I() } }",
          "class Base { func Base() {} }",
          "class A: Base { }",
        ];
        const file = path.join(root, "types.swift").replace(/\\/g, "/");
        await fsp.writeFile(file, lines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [file]);
        const second = lines[1]!;
        // The class's `I` has its declaration and the unqualified call; the three type uses are not references of it.
        await testFindReferences(index, file, 2, second.indexOf("func I") + 6, [
          { file, line: 2, column: second.indexOf("func I") + 6 },
          { file, line: 2, column: second.indexOf("{ I()") + 3 },
        ]);
        // `Base` the method is referenced only by its declaration; the header names the class.
        await testFindReferences(index, file, 3, lines[2]!.indexOf("func Base") + 6, [
          { file, line: 3, column: lines[2]!.indexOf("func Base") + 6 },
        ]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("should find all references to imported function", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "swift");
      const utilsFile = path.join(samplePath, "Utils.swift").replace(/\\/g, "/");
      const mainFile = path.join(samplePath, "main.swift").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "Helpers.swift").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, utilsFile, helpersFile]);

      const result = await testFindReferences(index, utilsFile, 1, 13, 2);
      expectReferenceAt(result, utilsFile, 1);
      expectReferenceAt(result, mainFile, 5);
    });

    it("should find all references to imported struct", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "swift");
      const utilsFile = path.join(samplePath, "Utils.swift").replace(/\\/g, "/");
      const mainFile = path.join(samplePath, "main.swift").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "Helpers.swift").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, utilsFile, helpersFile]);

      const result = await testFindReferences(index, utilsFile, 5, 15, 2);
      expectReferenceAt(result, utilsFile, 5);
      expectReferenceAt(result, mainFile, 6);
    });

    it("should find references to imported static factory types", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "swift");
      const usageFile = path.join(samplePath, "AdvancedUsage.swift").replace(/\\/g, "/");
      const staticMembersFile = path.join(samplePath, "StaticMembers.swift").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "Utils.swift").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [usageFile, staticMembersFile, utilsFile]);

      const result = await testFindReferences(index, staticMembersFile, 6, 8, 2);
      expectReferenceAt(result, staticMembersFile, 6);
      expectReferenceAt(result, usageFile, 4);
    });
  });

  describe("Zig", () => {
    it("should find references to imported function members", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "zig");
      const mainFile = path.join(samplePath, "main.zig").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers.zig").replace(/\\/g, "/");
      const mathFile = path.join(samplePath, "math.zig").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, helpersFile, mathFile]);

      const result = await testFindReferences(index, helpersFile, 1, 8, 2);
      expectReferenceAt(result, helpersFile, 1);
      expectReferenceAt(result, mainFile, 5);
    });

    it("should find references to imported type members", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "zig");
      const mainFile = path.join(samplePath, "main.zig").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers.zig").replace(/\\/g, "/");
      const mathFile = path.join(samplePath, "math.zig").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, helpersFile, mathFile]);

      const result = await testFindReferences(index, mathFile, 1, 11, 2);
      expectReferenceAt(result, mathFile, 1);
      expectReferenceAt(result, mainFile, 5);
    });
  });

  describe("C#", () => {
    describe.each(BATCH3_CASES.filter((batch3Case) => batch3Case.references && batch3Case.language === "csharp"))(
      "C# header parameter, attribute, and member references: $name",
      ({ sources, check }) => {
        it("lists exactly the uses goto resolves to the declaration, with their coverage", async () => {
          await withBatch3Fixture("cg-csharp-batch3-references-", sources, async (fixture) => {
            await check(fixture, await buildProjectIndex(fixture.root, { cache: "off" }));
          });
        });
      },
    );
    it("does not parse unrelated same-name files while finding named parameter references", async () => {
      const sources = {
        "Api.cs": "class Api { public int Echo(int item) => item; }\n",
        "Unrelated.cs": [
          "#if true",
          'class Unrelated { int item; int Echo() => item; string Text() => "\u00e9"; }',
          "#endif",
          "",
        ].join("\n"),
        "OtherMethod.cs": "class OtherMethod { int Other(int item) => item; int Run() => Other(item: 1); }\n",
      };
      await withBatch3Fixture("cg-csharp-parameter-candidates-", sources, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        expect(cachedParsedContextForIndexSync(index, fixture.files["Unrelated.cs"]!)).toBeUndefined();
        expect(cachedParsedContextForIndexSync(index, fixture.files["OtherMethod.cs"]!)).toBeUndefined();
        const bloom = index.bloomFilters?.get(fileIdentityKey(fixture.files["OtherMethod.cs"]!));
        if (!bloom) throw new Error("Expected a reference Bloom filter");
        bloom.add("Echo");
        const declaration = { file: "Api.cs", token: "item", nth: 1 };
        await expectReferences(
          fixture,
          index,
          declaration,
          [declaration, { file: "Api.cs", token: "item", nth: 2 }],
          "complete",
        );
        expect(cachedParsedContextForIndexSync(index, fixture.files["Unrelated.cs"]!)).toBeUndefined();
        expect(cachedParsedContextForIndexSync(index, fixture.files["OtherMethod.cs"]!)).toBeUndefined();
        await fsp.writeFile(
          fixture.files["Unrelated.cs"]!,
          "class Unrelated { int item; int Run(Api api) => api.Echo(item: 1); }\n",
        );
        await expect(
          findReferences(index, { file: fixture.files["Api.cs"]!, ...placeOf(sources, declaration) }),
        ).rejects.toThrow("Query source changed or disappeared");
      });
    });
    it("keeps a named parameter reference separated from its colon by Unicode whitespace", async () => {
      const sources = {
        "Api.cs": "class Api { public int Echo(int item) => item; }\n",
        "Caller.cs": "class Caller { int Run(Api api) => api.Echo(item\u00a0: 1); }\n",
      };
      await withBatch3Fixture("cg-csharp-parameter-trivia-", sources, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        const declaration = { file: "Api.cs", token: "item", nth: 1 };
        await expectReferences(
          fixture,
          index,
          declaration,
          [declaration, { file: "Api.cs", token: "item", nth: 2 }, { file: "Caller.cs", token: "item" }],
          "complete",
        );
      });
    });
    it("parses possible calls with formatting characters or escapes and reports partial coverage", async () => {
      const sources = {
        "Api.cs": "class Api { public int Echo(int item) => item; }\n",
        "Caller.cs": "class Caller { int Run(Api api) => api.E\u200ccho(item: 1); }\n",
        "Escaped.cs": "class Escaped { int Run(Api api) => api.\\u0045cho(item: 1); }\n",
      };
      await withBatch3Fixture("cg-csharp-complex-call-", sources, async (fixture) => {
        await eachIndexMode(fixture, async (index) => {
          const declaration = { file: "Api.cs", token: "item", nth: 1 };
          for (const file of ["Caller.cs", "Escaped.cs"]) {
            const bloom = index.bloomFilters?.get(fileIdentityKey(fixture.files[file]!));
            expect(bloom?.mightContain(UNPROBEABLE_IDENTIFIER_BLOOM_TOKEN)).toBe(true);
          }
          await expectReferences(
            fixture,
            index,
            declaration,
            [declaration, { file: "Api.cs", token: "item", nth: 2 }],
            "partial",
          );
          expect(cachedParsedContextForIndexSync(index, fixture.files["Caller.cs"]!)).toBeDefined();
          expect(cachedParsedContextForIndexSync(index, fixture.files["Escaped.cs"]!)).toBeDefined();
        });
      });
    });
    it("finds named parameters around comments, line breaks, and verbatim labels", async () => {
      const sources = {
        "Api.cs": "class Api { public int Echo(int number) => number; }\n",
        "Caller.cs": [
          "class Caller {",
          "  int Comment(Api api) => api.Echo(number /* label */ : 1);",
          "  int Line(Api api) => api.Echo(number",
          "    : 1);",
          "  int Verbatim(Api api) => api.Echo(@number: 1);",
          "}",
          "",
        ].join("\n"),
      };
      await withBatch3Fixture("cg-csharp-named-trivia-", sources, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        const declaration = { file: "Api.cs", token: "number", nth: 1 };
        const labels = [2, 3, 5].map((line) => ({ file: "Caller.cs", token: "number", line }));
        for (const label of labels) await expectGoto(fixture, index, label, declaration);
        await expectReferences(
          fixture,
          index,
          declaration,
          [declaration, { file: "Api.cs", token: "number", nth: 2 }, ...labels],
          "complete",
        );
      });
    });
    it("keeps directive-split named arguments unresolved with partial coverage", async () => {
      const sources = {
        "Api.cs": "class Api { public int Echo(int number) => number; }\n",
        "Directives.cs": [
          "class Directives {",
          "  int number;",
          "  int Run(Api api) => api.Echo(number",
          "#if true",
          "    :",
          "#endif",
          "    1);",
          "}",
          "",
        ].join("\n"),
      };
      await withBatch3Fixture("cg-csharp-directive-label-", sources, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        const declaration = { file: "Api.cs", token: "number", nth: 1 };
        await expectGoto(fixture, index, { file: "Directives.cs", line: 3, token: "number" }, "not_found");
        await expectReferences(
          fixture,
          index,
          declaration,
          [declaration, { file: "Api.cs", token: "number", nth: 2 }],
          "partial",
        );
      });
    });
    it("should find all references to static method", async () => {
      const index = await createTestIndex("csharp");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "csharp");
      const utilsFile = path.join(samplePath, "Utils.cs").replace(/\\/g, "/");
      // helperFunction definition line 3 col ~24
      await testFindReferences(index, utilsFile, 3, 24, 3);
    });

    it("should find all references to nested class", async () => {
      const index = await createTestIndex("csharp");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "csharp");
      const utilsFile = path.join(samplePath, "Utils.cs").replace(/\\/g, "/");
      // UtilityClass definition line 4 col ~20
      await testFindReferences(index, utilsFile, 4, 20, 2);
    });

    it("should find references to namespace member", async () => {
      const index = await createTestIndex("csharp");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "csharp");
      const utilsFile = path.join(samplePath, "Utils.cs").replace(/\\/g, "/");
      // UtilsClass definition line 2 col 23
      await testFindReferences(index, utilsFile, 2, 23, 3);
    });

    it("should find references to aliased member", async () => {
      const index = await createTestIndex("csharp");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "csharp");
      const utilsFile = path.join(samplePath, "Utils.cs").replace(/\\/g, "/");
      await testFindReferences(index, utilsFile, 2, 23, 3);
    });

    it("keeps C# alias targets out of dynamic parameter and local references", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-shadow-refs-"));
      try {
        const files = await writeFixtureFiles(root, CSHARP_ALIAS_SHADOW_FILES);
        const index = await createTestIndexFromFiles(root, Object.values(files));
        const use = files["Use.cs"]!;
        const sitesFor = async (file: "Plain.cs" | "Second.cs", token: "Run" | "Second") => {
          const result = await indexer.findReferences(index, {
            file: files[file]!,
            line: 1,
            column: CSHARP_ALIAS_SHADOW_FILES[file].indexOf(token) + 1,
          });
          expect(result.status).toBe("ok");
          if (result.status !== "ok") throw new Error(`Expected references to ${file}::${token}`);
          return result.references
            .filter((reference) => fileIdentityKey(reference.file) === fileIdentityKey(use))
            .map((reference) => reference.range.start.line)
            .sort((left, right) => left - right);
        };
        expect(await sitesFor("Second.cs", "Run")).toEqual([
          CSHARP_ALIAS_SHADOW_SITES.visible,
          CSHARP_ALIAS_SHADOW_SITES.restored,
        ]);
        expect(await sitesFor("Plain.cs", "Run")).toEqual([
          CSHARP_ALIAS_SHADOW_SITES.outer,
          CSHARP_ALIAS_SHADOW_SITES.outside,
        ]);
        const typeSites = await sitesFor("Second.cs", "Second");
        expect(typeSites).toContain(CSHARP_ALIAS_SHADOW_SITES.typed);
        for (const line of [
          CSHARP_ALIAS_SHADOW_SITES.parameter,
          CSHARP_ALIAS_SHADOW_SITES.unused,
          CSHARP_ALIAS_SHADOW_SITES.local,
        ]) {
          expect(typeSites).not.toContain(line);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it.each(CSHARP_ALIAS_TYPE_FORMS)("keeps C# $name references off parameters", async (form) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-type-refs-"));
      try {
        const fixture = csharpAliasTypeFixture(form);
        const files = await writeFixtureFiles(root, fixture.files);
        const index = await createTestIndexFromFiles(root, Object.values(files));
        const result = await indexer.findReferences(index, {
          file: files["Second.cs"]!,
          line: 1,
          column: fixture.files["Second.cs"].indexOf("Second") + 1,
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          const bodySites = result.references.filter(
            (site) => site.file === files["Use.cs"] && site.range.start.line === fixture.use,
          );
          expect(bodySites).toHaveLength(form.aliasUse ? 1 : 0);
          expect(result.references.some((site) => site.file === files["Use.cs"] && site.range.start.line === 3)).toBe(
            false,
          );
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it.each(CSHARP_INSTANTIATED_RECEIVER_SCOPES)("keeps C# generic receiver references through %s", async (scope) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-instantiated-refs-"));
      try {
        const fixture = csharpInstantiatedReceiverFixture(scope);
        const files = await writeFixtureFiles(root, fixture.files);
        const index = await createTestIndexFromFiles(root, Object.values(files));
        await expectInstantiatedReceiverReferences(index, files, fixture);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it.each(CSHARP_DOTTED_USING_CASES)("keeps C# dotted-root references on $name", async (testCase) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-dotted-using-refs-"));
      try {
        const files = await writeFixtureFiles(root, testCase.files);
        const index = await createTestIndexFromFiles(root, Object.values(files));
        await expectDottedUsingReferences(index, files, testCase);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it.each(CSHARP_INHERITED_ALIAS_CASES)(
      "keeps C# $name references on the binding member's target ($outcome)",
      async (testCase) => {
        const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-inherited-alias-refs-"));
        try {
          const files = await writeFixtureFiles(root, testCase.files);
          const index = await createTestIndexFromFiles(root, Object.values(files));
          await expectInheritedAliasReferences(index, files, testCase);
        } finally {
          await fsp.rm(root, { recursive: true, force: true });
        }
      },
    );

    it.each(CSHARP_INHERITED_TYPE_CASES)("keeps C# type references beside an inherited $name", async (testCase) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-inherited-types-refs-"));
      try {
        const files = await writeFixtureFiles(root, testCase.files);
        const index = await createTestIndexFromFiles(root, Object.values(files));
        await expectInheritedTypeConsumers(index, files, testCase);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it.each(CSHARP_INHERITED_ALIAS_CALL_CASES)(
      "keeps C# $name references off inapplicable methods",
      async (testCase) => {
        const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-inherited-overload-refs-"));
        try {
          const files = await writeFixtureFiles(root, testCase.files);
          const index = await createTestIndexFromFiles(root, Object.values(files));
          await expectInheritedAliasCallConsumers(index, files, testCase);
        } finally {
          await fsp.rm(root, { recursive: true, force: true });
        }
      },
    );

    it("keeps a local function's references scoped to its own method, not a same-named local function in another method", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-localfn-references-"));
      try {
        const mainFile = path.join(root, "Main.cs").replace(/\\/g, "/");
        await fsp.writeFile(
          mainFile,
          [
            "class Program {",
            "  void RunA() {",
            "    void Local() { }",
            "    Local();",
            "  }",
            "  void RunB() {",
            "    void Local() { }",
            "    Local();",
            "  }",
            "}",
            "",
          ].join("\n"),
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [mainFile]);
        // RunA's Local() declaration, line 3 col 10: only its own call at line 4 should match.
        const result = await testFindReferences(index, mainFile, 3, 10, 1);
        expectReferenceAt(result, mainFile, 4);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("includes namespace alias-qualified uses and excludes missing aliases and same-named decoys", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-qualified-refs-"));
      try {
        const declared = [
          "namespace Project.Model {",
          "  public class Target {}",
          "  public class Generic<T> {}",
          "}",
          "",
        ].join("\n");
        const decoy = ["namespace Other {", "  public class Target {}", "  public class Generic<T> {}", "}", ""].join(
          "\n",
        );
        const useLines = [
          "using X = Project.Model;",
          "class Use {",
          "  X::Target AliasMake() => new X::Target();",
          "  Project.Model.Target DotMake() => new Project.Model.Target();",
          "  global::Project.Model.Target RootMake() => new global::Project.Model.Target();",
          "  Missing::Target MissingMake() => new Missing::Target();",
          "}",
          "namespace A {",
          "  using X = Project.Model;",
          "  class AUse { X::Target Make() => new X::Target(); }",
          "}",
          "namespace B {",
          "  using X = Other;",
          "  class BUse { X::Target Make() => new X::Target(); }",
          "}",
          "class GenericUse {",
          "  Project.Model.Generic<int> Dot() => new Project.Model.Generic<int>();",
          "  global::Project.Model.Generic<int> Root() => new global::Project.Model.Generic<int>();",
          "  X::Generic<int> Alias() => new X::Generic<int>();",
          "  Missing::Generic<int> Missing() => new Missing::Generic<int>();",
          "}",
          "",
        ];
        const declaredFile = path.join(root, "Declared.cs").replace(/\\/g, "/");
        const decoyFile = path.join(root, "Decoy.cs").replace(/\\/g, "/");
        const useFile = path.join(root, "Use.cs").replace(/\\/g, "/");
        await fsp.writeFile(declaredFile, declared, "utf8");
        await fsp.writeFile(decoyFile, decoy, "utf8");
        await fsp.writeFile(useFile, useLines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [declaredFile, decoyFile, useFile]);

        await testFindReferences(index, declaredFile, 2, tokenColumn("  public class Target {}", "Target"), [
          { file: declaredFile, line: 2, column: tokenColumn("  public class Target {}", "Target") },
          { file: useFile, line: 3, column: tokenColumn(useLines[2]!, "Target", 0) },
          { file: useFile, line: 3, column: tokenColumn(useLines[2]!, "Target", 1) },
          { file: useFile, line: 4, column: tokenColumn(useLines[3]!, "Target", 0) },
          { file: useFile, line: 4, column: tokenColumn(useLines[3]!, "Target", 1) },
          { file: useFile, line: 5, column: tokenColumn(useLines[4]!, "Target", 0) },
          { file: useFile, line: 5, column: tokenColumn(useLines[4]!, "Target", 1) },
          { file: useFile, line: 10, column: tokenColumn(useLines[9]!, "Target", 0) },
          { file: useFile, line: 10, column: tokenColumn(useLines[9]!, "Target", 1) },
        ]);

        await testFindReferences(index, decoyFile, 2, tokenColumn("  public class Target {}", "Target"), [
          { file: decoyFile, line: 2, column: tokenColumn("  public class Target {}", "Target") },
          { file: useFile, line: 14, column: tokenColumn(useLines[13]!, "Target", 0) },
          { file: useFile, line: 14, column: tokenColumn(useLines[13]!, "Target", 1) },
        ]);
        await testFindReferences(index, declaredFile, 3, tokenColumn("  public class Generic<T> {}", "Generic"), [
          { file: declaredFile, line: 3, column: tokenColumn("  public class Generic<T> {}", "Generic") },
          { file: useFile, line: 17, column: tokenColumn(useLines[16]!, "Generic", 0) },
          { file: useFile, line: 17, column: tokenColumn(useLines[16]!, "Generic", 1) },
          { file: useFile, line: 18, column: tokenColumn(useLines[17]!, "Generic", 0) },
          { file: useFile, line: 18, column: tokenColumn(useLines[17]!, "Generic", 1) },
          { file: useFile, line: 19, column: tokenColumn(useLines[18]!, "Generic", 0) },
          { file: useFile, line: 19, column: tokenColumn(useLines[18]!, "Generic", 1) },
        ]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("keeps comment-trivia using alias references scoped and excludes leaks, decoys, and unknown aliases", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-trivia-refs-"));
      try {
        const declared = ["namespace Project.Model {", "  public class Target {}", "}", ""].join("\n");
        const decoy = ["namespace Other {", "  public class Target {}", "}", ""].join("\n");
        // A comment carrying `;` before the `=` must not truncate the using statement at the
        // comment: the alias range has to survive so each `X` stays inside its own namespace.
        const useLines = [
          "namespace A {",
          "  using X /* ; */ = Project.Model;",
          "  using Y /* ; */ = Project.Model;",
          "  class AUse { X::Target Make() => new X::Target(); }",
          "}",
          "namespace B {",
          "  using X /* ; */ = Other;",
          "  class BUse { X::Target Make() => new X::Target(); }",
          "}",
          "class Outside {",
          "  Y::Target Leak() => new Y::Target();",
          "  Missing::Target Unknown() => new Missing::Target();",
          "}",
          "",
        ];
        const declaredFile = path.join(root, "Declared.cs").replace(/\\/g, "/");
        const decoyFile = path.join(root, "Decoy.cs").replace(/\\/g, "/");
        const useFile = path.join(root, "Use.cs").replace(/\\/g, "/");
        await fsp.writeFile(declaredFile, declared, "utf8");
        await fsp.writeFile(decoyFile, decoy, "utf8");
        await fsp.writeFile(useFile, useLines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [declaredFile, decoyFile, useFile]);

        // Only AUse's in-scope uses join Project.Model.Target; BUse belongs to the decoy and
        // `Y` outside namespace A must not leak into the set.
        await testFindReferences(index, declaredFile, 2, tokenColumn("  public class Target {}", "Target"), [
          { file: declaredFile, line: 2, column: tokenColumn("  public class Target {}", "Target") },
          { file: useFile, line: 4, column: tokenColumn(useLines[3]!, "Target", 0) },
          { file: useFile, line: 4, column: tokenColumn(useLines[3]!, "Target", 1) },
        ]);
        // The same-spelled decoy keeps only its own namespace B uses.
        await testFindReferences(index, decoyFile, 2, tokenColumn("  public class Target {}", "Target"), [
          { file: decoyFile, line: 2, column: tokenColumn("  public class Target {}", "Target") },
          { file: useFile, line: 8, column: tokenColumn(useLines[7]!, "Target", 0) },
          { file: useFile, line: 8, column: tokenColumn(useLines[7]!, "Target", 1) },
        ]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("Java", () => {
    describe.each(BATCH3_CASES.filter((batch3Case) => batch3Case.references && batch3Case.language === "java"))(
      "Java record component references: $name",
      ({ sources, check }) => {
        it("lists exactly the uses goto resolves to the declaration, with their coverage", async () => {
          useTypeScriptEngine("a label of a Java switch", /switch|enum label|pattern variables|annotation/);
          await withBatch3Fixture("cg-java-batch3-references-", sources, async (fixture) => {
            await check(fixture, await buildProjectIndex(fixture.root, { cache: "off" }));
          });
        });
      },
    );
    it("should find references to imported annotation types", async () => {
      const index = await createTestIndex("java");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "java");
      const annotationFile = path.join(samplePath, "AnnotationTypes.java").replace(/\\/g, "/");
      const consumerFile = path.join(samplePath, "AnnotationConsumer.java").replace(/\\/g, "/");

      const result = await testFindReferences(index, annotationFile, 3, 19, 3);
      expectReferenceAt(result, annotationFile, 3);
      expectReferenceAt(result, consumerFile, 3);
      expectReferenceAt(result, consumerFile, 5);
    });

    it("should find references to wildcard-imported interfaces", async () => {
      const index = await createTestIndex("java");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "java");
      const packageFile = path.join(samplePath, "pkg", "ServiceContract.java").replace(/\\/g, "/");
      const wildcardFile = path.join(samplePath, "WildcardImports.java").replace(/\\/g, "/");

      const result = await testFindReferences(index, packageFile, 3, 18, 2);
      expectReferenceAt(result, packageFile, 3);
      expectReferenceAt(result, wildcardFile, 7);
    });

    it("should find references to wildcard-imported package interfaces across files", async () => {
      const index = await createTestIndex("java");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "java");
      const packageFile = path.join(samplePath, "pkg", "PackageService.java").replace(/\\/g, "/");
      const wildcardFile = path.join(samplePath, "WildcardImports.java").replace(/\\/g, "/");

      const result = await testFindReferences(index, packageFile, 3, 18, 2);
      expectReferenceAt(result, packageFile, 3);
      expectReferenceAt(result, wildcardFile, 8);
    });

    it("should find references to static wildcard-imported methods", async () => {
      const index = await createTestIndex("java");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "java");
      const utilsFile = path.join(samplePath, "utils", "Utils.java").replace(/\\/g, "/");
      const wildcardFile = path.join(samplePath, "StaticWildcardImports.java").replace(/\\/g, "/");

      const result = await testFindReferences(index, utilsFile, 4, 22, 2);
      expectReferenceAt(result, utilsFile, 4);
      expectReferenceAt(result, wildcardFile, 7);
    });
  });
  describe("Ruby", () => {
    it("should find all references to module function", async () => {
      const index = await createTestIndex("ruby");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "ruby");
      const utilsFile = path.join(samplePath, "utils.rb").replace(/\\/g, "/");
      // helper_function definition line 2 col 12
      await testFindReferences(index, utilsFile, 2, 12, 2);
    });
    it("should find all references to class", async () => {
      const index = await createTestIndex("ruby");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "ruby");
      const utilsFile = path.join(samplePath, "utils.rb").replace(/\\/g, "/");
      // UtilityClass definition line 4 col 10
      await testFindReferences(index, utilsFile, 4, 10, 2);
    });

    it("should find references to namespaced classes", async () => {
      const index = await createTestIndex("ruby");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "ruby");
      const namespacedFile = path.join(samplePath, "namespaced.rb").replace(/\\/g, "/");
      const consumerFile = path.join(samplePath, "consumer.rb").replace(/\\/g, "/");

      const result = await testFindReferences(index, namespacedFile, 5, 11, 2);
      expectReferenceAt(result, namespacedFile, 5);
      expectReferenceAt(result, consumerFile, 3);
    });
  });

  describe("Rust", () => {
    it("collects field and method references through a cross-file receiver without collecting a decoy", async () => {
      await withRustWrittenReceiverFixture(expectRustWrittenReceiverReferences);
    });

    it("should find all references to helper_function", async () => {
      const index = await createTestIndex("rust");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "rust");
      const utilsFile = path.join(samplePath, "utils.rs").replace(/\\/g, "/");
      // helper_function definition line 1 col 8
      await testFindReferences(index, utilsFile, 1, 8, 2);
    });
    it("should find all references to helper_from_helpers", async () => {
      const index = await createTestIndex("rust");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "rust");
      const helpersFile = path.join(samplePath, "helpers.rs").replace(/\\/g, "/");
      // helper_from_helpers definition line 1 col 8
      await testFindReferences(index, helpersFile, 1, 8, 2);
    });

    it("should find references to nested module types", async () => {
      const index = await createTestIndex("rust");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "rust");
      const nestedFile = path.join(samplePath, "nested.rs").replace(/\\/g, "/");
      const nestedServiceFile = path.join(samplePath, "nested_service.rs").replace(/\\/g, "/");

      const result = await testFindReferences(index, nestedServiceFile, 1, 12, 2);
      expectReferenceAt(result, nestedServiceFile, 1);
      expectReferenceAt(result, nestedFile, 6);
    });

    it("should find references through aliased Rust imports", async () => {
      const index = await createTestIndex("rust");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "rust");
      const utilsFile = path.join(samplePath, "utils.rs").replace(/\\/g, "/");
      const aliasFile = path.join(samplePath, "aliased-use.rs").replace(/\\/g, "/");

      const result = await testFindReferences(index, utilsFile, 1, 8, 3);
      expectReferenceAt(result, aliasFile, 9);
    });

    it("finds references through crate #[path] modules and ignores conventional decoys", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-attr-refs-"));
      try {
        const src = path.join(root, "src");
        await fsp.mkdir(src, { recursive: true });
        await fsp.writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "path-attr-refs"\nversion = "0.1.0"\n');
        await fsp.writeFile(path.join(src, "lib.rs"), '#[path = "custom.rs"]\nmod external;\npub mod consumer;\n');
        const customFile = path.join(src, "custom.rs").replace(/\\/g, "/");
        const decoyFile = path.join(src, "external.rs").replace(/\\/g, "/");
        const consumerFile = path.join(src, "consumer.rs").replace(/\\/g, "/");
        await fsp.writeFile(customFile, "pub struct Thing;\n");
        await fsp.writeFile(decoyFile, "pub struct Decoy;\n");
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
        await fsp.writeFile(path.join(src, "decoy.rs"), "pub struct Thing;\n");
        const index = await createTestIndexFromFiles(root, [
          path.join(src, "lib.rs"),
          customFile,
          decoyFile,
          consumerFile,
          path.join(src, "decoy.rs"),
        ]);
        const result = await testFindReferences(index, customFile, 1, 12, 2);
        expect(result.status).toBe("ok");
        expectReferenceAt(result, customFile, 1);
        expectReferenceAt(result, consumerFile, 5);
        if (result.status === "ok") {
          expect(result.references.some((reference) => path.basename(reference.file) === "external.rs")).toBe(false);
          expect(result.references.some((reference) => path.basename(reference.file) === "decoy.rs")).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds references to the reachable #[path] module owner and never the undeclared decoy", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-refs-"));
      try {
        const src = path.join(root, "src");
        await fsp.mkdir(src, { recursive: true });
        await fsp.writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "path-owner"\nversion = "0.1.0"\n');
        const realFile = path.join(src, "real.rs").replace(/\\/g, "/");
        const orphanFile = path.join(src, "aaa_orphan.rs").replace(/\\/g, "/");
        const sharedFile = path.join(src, "shared.rs").replace(/\\/g, "/");
        await fsp.writeFile(path.join(src, "lib.rs"), "mod real;\npub struct RootThing;\n");
        await fsp.writeFile(realFile, '#[path = "shared.rs"]\nmod shared;\npub struct RealThing;\n');
        await fsp.writeFile(orphanFile, '#[path = "shared.rs"]\nmod shared;\npub struct OrphanThing;\n');
        await fsp.writeFile(
          sharedFile,
          ["use super::RealThing;", "pub fn take() -> RealThing {", "    RealThing", "}", ""].join("\n"),
        );
        const index = await createTestIndexFromFiles(root, [
          path.join(src, "lib.rs"),
          realFile,
          orphanFile,
          sharedFile,
        ]);
        const declLine = "pub struct RealThing;";
        const result = await testFindReferences(index, realFile, 3, declLine.indexOf("RealThing") + 1, 3);
        expectReferenceAt(result, realFile, 3);
        expectReferenceAt(result, sharedFile, 1);
        expectReferenceAt(result, sharedFile, 3);
        if (result.status === "ok") {
          expect(result.references.some((reference) => path.basename(reference.file) === "aaa_orphan.rs")).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds references through a custom library path and never a stray src/lib.rs", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-custom-lib-refs-"));
      try {
        const src = path.join(root, "src");
        const customDir = path.join(root, "custom");
        await fsp.mkdir(src, { recursive: true });
        await fsp.mkdir(customDir, { recursive: true });
        await fsp.writeFile(
          path.join(root, "Cargo.toml"),
          '[package]\nname = "path-owner-custom-lib"\nversion = "0.1.0"\n\n[lib]\npath = "custom/root.rs"\n',
        );
        const customFile = path.join(customDir, "root.rs").replace(/\\/g, "/");
        const strayLib = path.join(src, "lib.rs").replace(/\\/g, "/");
        const sharedFile = path.join(src, "shared.rs").replace(/\\/g, "/");
        await fsp.writeFile(customFile, '#[path = "../src/shared.rs"]\nmod shared;\npub struct CustomThing;\n');
        await fsp.writeFile(strayLib, '#[path = "shared.rs"]\nmod shared;\npub struct StrayThing;\n');
        await fsp.writeFile(
          sharedFile,
          ["use super::CustomThing;", "pub fn take() -> CustomThing {", "    CustomThing", "}", ""].join("\n"),
        );
        const index = await createTestIndexFromFiles(root, [customFile, strayLib, sharedFile]);
        const declLine = "pub struct CustomThing;";
        const result = await testFindReferences(index, customFile, 3, declLine.indexOf("CustomThing") + 1, 3);
        expectReferenceAt(result, customFile, 3);
        expectReferenceAt(result, sharedFile, 1);
        expectReferenceAt(result, sharedFile, 3);
        if (result.status === "ok") {
          expect(result.references.some((reference) => path.basename(reference.file) === "lib.rs")).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds references without treating src/main.rs as a crate root when autobins is false", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-autobins-refs-"));
      try {
        const src = path.join(root, "src");
        await fsp.mkdir(src, { recursive: true });
        await fsp.writeFile(
          path.join(root, "Cargo.toml"),
          '[package]\nname = "path-owner-autobins"\nversion = "0.1.0"\nautobins = false\n',
        );
        const realFile = path.join(src, "real.rs").replace(/\\/g, "/");
        const mainFile = path.join(src, "main.rs").replace(/\\/g, "/");
        const sharedFile = path.join(src, "shared.rs").replace(/\\/g, "/");
        await fsp.writeFile(path.join(src, "lib.rs"), "mod real;\n");
        await fsp.writeFile(realFile, '#[path = "shared.rs"]\nmod shared;\npub struct RealThing;\n');
        await fsp.writeFile(mainFile, '#[path = "shared.rs"]\nmod shared;\nfn main() {}\n');
        await fsp.writeFile(
          sharedFile,
          ["use super::RealThing;", "pub fn take() -> RealThing {", "    RealThing", "}", ""].join("\n"),
        );
        const index = await createTestIndexFromFiles(root, [path.join(src, "lib.rs"), realFile, mainFile, sharedFile]);
        const declLine = "pub struct RealThing;";
        const result = await testFindReferences(index, realFile, 3, declLine.indexOf("RealThing") + 1, 3);
        expectReferenceAt(result, realFile, 3);
        expectReferenceAt(result, sharedFile, 1);
        expectReferenceAt(result, sharedFile, 3);
        if (result.status === "ok") {
          expect(result.references.some((reference) => path.basename(reference.file) === "main.rs")).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds references through an explicit named bin without path when autobins is false", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-named-bin-refs-"));
      try {
        const src = path.join(root, "src");
        const binDir = path.join(src, "bin");
        await fsp.mkdir(binDir, { recursive: true });
        await fsp.writeFile(
          path.join(root, "Cargo.toml"),
          '[package]\nname = "named-bin"\nversion = "0.1.0"\nautobins = false\nautolib = false\n\n[[bin]]\nname = "tool"\n',
        );
        const ownerFile = path.join(binDir, "tool.rs").replace(/\\/g, "/");
        const decoyFile = path.join(src, "aaa_decoy.rs").replace(/\\/g, "/");
        const sharedFile = path.join(src, "shared.rs").replace(/\\/g, "/");
        await fsp.writeFile(ownerFile, '#[path = "../shared.rs"]\nmod shared;\npub struct NamedThing;\n');
        await fsp.writeFile(decoyFile, '#[path = "shared.rs"]\nmod shared;\npub struct DecoyThing;\n');
        await fsp.writeFile(
          sharedFile,
          ["use super::NamedThing;", "pub fn take() -> NamedThing {", "    NamedThing", "}", ""].join("\n"),
        );
        const index = await createTestIndexFromFiles(root, [ownerFile, decoyFile, sharedFile]);
        const declLine = "pub struct NamedThing;";
        const result = await testFindReferences(index, ownerFile, 3, declLine.indexOf("NamedThing") + 1, 3);
        expectReferenceAt(result, ownerFile, 3);
        expectReferenceAt(result, sharedFile, 1);
        expectReferenceAt(result, sharedFile, 3);
        if (result.status === "ok") {
          expect(result.references.some((reference) => path.basename(reference.file) === "aaa_decoy.rs")).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds references through an explicit [lib] table when autolib is false", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-explicit-lib-refs-"));
      try {
        const src = path.join(root, "src");
        await fsp.mkdir(src, { recursive: true });
        await fsp.writeFile(
          path.join(root, "Cargo.toml"),
          '[package]\nname = "explicit-lib"\nversion = "0.1.0"\nautolib = false\n\n[lib]\n',
        );
        const libFile = path.join(src, "lib.rs").replace(/\\/g, "/");
        const decoyFile = path.join(src, "aaa_decoy.rs").replace(/\\/g, "/");
        const sharedFile = path.join(src, "shared.rs").replace(/\\/g, "/");
        await fsp.writeFile(libFile, '#[path = "shared.rs"]\nmod shared;\npub struct LibThing;\n');
        await fsp.writeFile(decoyFile, '#[path = "shared.rs"]\nmod shared;\npub struct DecoyThing;\n');
        await fsp.writeFile(
          sharedFile,
          ["use super::LibThing;", "pub fn take() -> LibThing {", "    LibThing", "}", ""].join("\n"),
        );
        const index = await createTestIndexFromFiles(root, [libFile, decoyFile, sharedFile]);
        const declLine = "pub struct LibThing;";
        const result = await testFindReferences(index, libFile, 3, declLine.indexOf("LibThing") + 1, 3);
        expectReferenceAt(result, libFile, 3);
        expectReferenceAt(result, sharedFile, 1);
        expectReferenceAt(result, sharedFile, 3);
        if (result.status === "ok") {
          expect(result.references.some((reference) => path.basename(reference.file) === "aaa_decoy.rs")).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds references without treating a virtual workspace root as a package", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-virtual-ws-refs-"));
      try {
        const src = path.join(root, "src");
        const pkgSrc = path.join(root, "pkg", "src");
        await fsp.mkdir(src, { recursive: true });
        await fsp.mkdir(pkgSrc, { recursive: true });
        await fsp.writeFile(path.join(root, "Cargo.toml"), '[workspace]\nmembers = ["pkg"]\n');
        await fsp.writeFile(path.join(root, "pkg", "Cargo.toml"), '[package]\nname = "pkg"\nversion = "0.1.0"\n');
        await fsp.writeFile(path.join(pkgSrc, "lib.rs"), "");
        const strayBuild = path.join(root, "build.rs").replace(/\\/g, "/");
        const ownerFile = path.join(src, "aaa_owner.rs").replace(/\\/g, "/");
        const sharedFile = path.join(src, "shared.rs").replace(/\\/g, "/");
        await fsp.writeFile(strayBuild, '#[path = "src/shared.rs"]\nmod shared;\npub struct WorkspaceThing;\n');
        await fsp.writeFile(ownerFile, '#[path = "shared.rs"]\nmod shared;\npub struct OwnerThing;\n');
        await fsp.writeFile(
          sharedFile,
          ["use super::OwnerThing;", "pub fn take() -> OwnerThing {", "    OwnerThing", "}", ""].join("\n"),
        );
        const index = await createTestIndexFromFiles(root, [strayBuild, ownerFile, sharedFile]);
        const declLine = "pub struct OwnerThing;";
        const result = await testFindReferences(index, ownerFile, 3, declLine.indexOf("OwnerThing") + 1, 3);
        expectReferenceAt(result, ownerFile, 3);
        expectReferenceAt(result, sharedFile, 1);
        expectReferenceAt(result, sharedFile, 3);
        if (result.status === "ok") {
          expect(result.references.some((reference) => path.basename(reference.file) === "build.rs")).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds references when a reachable #[path] uses a differently cased spelling of the target", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-case-fold-refs-"));
      try {
        const src = path.join(root, "src");
        await fsp.mkdir(src, { recursive: true });
        await fsp.writeFile(
          path.join(root, "Cargo.toml"),
          '[package]\nname = "path-owner-case-fold"\nversion = "0.1.0"\n',
        );
        const libFile = path.join(src, "lib.rs").replace(/\\/g, "/");
        const decoyFile = path.join(src, "aaa_decoy.rs").replace(/\\/g, "/");
        const sharedFile = path.join(src, "shared.rs").replace(/\\/g, "/");
        await fsp.writeFile(libFile, '#[path = "SHARED.rs"]\nmod shared;\npub struct CaseThing;\n');
        await fsp.writeFile(decoyFile, '#[path = "shared.rs"]\nmod shared;\npub struct DecoyThing;\n');
        await fsp.writeFile(
          sharedFile,
          ["use super::CaseThing;", "pub fn take() -> CaseThing {", "    CaseThing", "}", ""].join("\n"),
        );
        try {
          await fsp.stat(path.join(src, "SHARED.rs"));
        } catch {
          return;
        }
        const index = await createTestIndexFromFiles(root, [libFile, decoyFile, sharedFile]);
        const declLine = "pub struct CaseThing;";
        const result = await testFindReferences(index, libFile, 3, declLine.indexOf("CaseThing") + 1, 3);
        expectReferenceAt(result, libFile, 3);
        expectReferenceAt(result, sharedFile, 1);
        expectReferenceAt(result, sharedFile, 3);
        if (result.status === "ok") {
          expect(result.references.some((reference) => path.basename(reference.file) === "aaa_decoy.rs")).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds references through a conventional child of a custom crate-root filename", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-custom-child-refs-"));
      try {
        const src = path.join(root, "src");
        const customDir = path.join(root, "custom");
        await fsp.mkdir(src, { recursive: true });
        await fsp.mkdir(path.join(customDir, "root"), { recursive: true });
        await fsp.writeFile(
          path.join(root, "Cargo.toml"),
          '[package]\nname = "custom-child"\nversion = "0.1.0"\n\n[lib]\npath = "custom/root.rs"\n',
        );
        const customRoot = path.join(customDir, "root.rs").replace(/\\/g, "/");
        const ownerFile = path.join(customDir, "owner.rs").replace(/\\/g, "/");
        const nestedDecoy = path.join(customDir, "root", "owner.rs").replace(/\\/g, "/");
        const sharedFile = path.join(src, "shared.rs").replace(/\\/g, "/");
        await fsp.writeFile(customRoot, "mod owner;\n");
        await fsp.writeFile(ownerFile, '#[path = "../src/shared.rs"]\nmod shared;\npub struct OwnerThing;\n');
        await fsp.writeFile(nestedDecoy, '#[path = "../../src/shared.rs"]\nmod shared;\npub struct NestedThing;\n');
        await fsp.writeFile(
          sharedFile,
          ["use super::OwnerThing;", "pub fn take() -> OwnerThing {", "    OwnerThing", "}", ""].join("\n"),
        );
        const index = await createTestIndexFromFiles(root, [customRoot, ownerFile, nestedDecoy, sharedFile]);
        const declLine = "pub struct OwnerThing;";
        const result = await testFindReferences(index, ownerFile, 3, declLine.indexOf("OwnerThing") + 1, 3);
        expectReferenceAt(result, ownerFile, 3);
        expectReferenceAt(result, sharedFile, 1);
        expectReferenceAt(result, sharedFile, 3);
        if (result.status === "ok") {
          expect(
            result.references.some(
              (reference) =>
                path.basename(reference.file) === "owner.rs" && path.basename(path.dirname(reference.file)) === "root",
            ),
          ).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds references through a raw-identifier conventional module", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-raw-ident-refs-"));
      try {
        const src = path.join(root, "src");
        await fsp.mkdir(src, { recursive: true });
        await fsp.writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "raw-ident"\nversion = "0.1.0"\n');
        const libFile = path.join(src, "lib.rs").replace(/\\/g, "/");
        const typeFile = path.join(src, "type.rs").replace(/\\/g, "/");
        const decoyFile = path.join(src, "aaa_decoy.rs").replace(/\\/g, "/");
        const sharedFile = path.join(src, "shared.rs").replace(/\\/g, "/");
        await fsp.writeFile(libFile, "mod r#type;\n");
        await fsp.writeFile(typeFile, '#[path = "shared.rs"]\nmod shared;\npub struct TypeThing;\n');
        await fsp.writeFile(decoyFile, '#[path = "shared.rs"]\nmod shared;\npub struct DecoyThing;\n');
        await fsp.writeFile(
          sharedFile,
          ["use super::TypeThing;", "pub fn take() -> TypeThing {", "    TypeThing", "}", ""].join("\n"),
        );
        const index = await createTestIndexFromFiles(root, [libFile, typeFile, decoyFile, sharedFile]);
        const declLine = "pub struct TypeThing;";
        const result = await testFindReferences(index, typeFile, 3, declLine.indexOf("TypeThing") + 1, 3);
        expectReferenceAt(result, typeFile, 3);
        expectReferenceAt(result, sharedFile, 1);
        expectReferenceAt(result, sharedFile, 3);
        if (result.status === "ok") {
          expect(result.references.some((reference) => path.basename(reference.file) === "aaa_decoy.rs")).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds macro_rules definitions and invocations", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "rust");
      const macroFile = path.join(samplePath, ".regressions", "macros.rs").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [macroFile]);
      const result = await testFindReferences(index, macroFile, 1, 14, 2);

      expect(result.status).toBe("ok");
      expectReferenceAt(result, macroFile, 1);
      expectReferenceAt(result, macroFile, 6);
    });
  });
  describe("JavaScript and TypeScript export-from references", () => {
    it("reuses the re-export scan for repeated lookups without dropping re-export sites", async () => {
      useTypeScriptEngine("reference collector");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-export-scan-cache-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const barrelFile = path.join(root, "barrel.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export function target() { return 1; }\n");
        await fsp.writeFile(barrelFile, 'export { target } from "./source";\n');
        await fsp.writeFile(consumerFile, 'import { target } from "./barrel";\ntarget();\n');
        const index = await createTestIndexFromFiles(root, [sourceFile, barrelFile, consumerFile]);

        const originalExec = RegExp.prototype.exec;
        let scanCalls = 0;
        const spy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, input: string) {
          if (this.source.startsWith("\\bexport\\s+") || this.source.startsWith("\\bexport\\s*\\*")) {
            scanCalls += 1;
          }
          return originalExec.call(this, input);
        });
        try {
          const first = await indexer.findReferences(index, { file: sourceFile, line: 1, column: 17 });
          const callsAfterFirst = scanCalls;
          const second = await indexer.findReferences(index, { file: sourceFile, line: 1, column: 17 });
          expect(first.status).toBe("ok");
          expect(second).toEqual(first);
          if (first.status === "ok") {
            expect(first.references.some((reference) => reference.file === barrelFile && reference.via?.reexport)).toBe(
              true,
            );
            expect(
              first.references.some((reference) => reference.file === consumerFile && reference.range.start.line === 2),
            ).toBe(true);
            expect(
              first.references.some((reference) => reference.file === consumerFile && reference.range.start.line === 3),
            ).toBe(false);
          }
          expect(callsAfterFirst).toBeGreaterThan(0);
          expect(scanCalls).toBe(callsAfterFirst);
        } finally {
          spy.mockRestore();
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    const sampleCases = [
      {
        label: "TypeScript",
        language: "typescript" as const,
        extension: "ts",
        utilsFile: "utils.ts",
        mainFile: "main.ts",
        localLines: [1, 7, 11, 16],
      },
      {
        label: "JavaScript",
        language: "javascript" as const,
        helperFile: "helpers.js",
        utilsFile: "utils.js",
        mainFile: "main.js",
        localLines: [1, 7, 11, 16, 31],
      },
    ];

    for (const testCase of sampleCases) {
      it(`excludes ${testCase.label} export-from clauses from local references`, async () => {
        const index = await createTestIndex(testCase.language);
        const samplePath = path.resolve(process.cwd(), "tests", "samples", testCase.language);
        const utilsFile = path.join(samplePath, testCase.utilsFile).replace(/\\/g, "/");
        const mainFile = path.join(samplePath, testCase.mainFile).replace(/\\/g, "/");

        const localResult = await testFindReferences(index, utilsFile, 1, 16, testCase.localLines.length);
        expect(localResult.status).toBe("ok");
        if (localResult.status === "ok") {
          const expectedLocalSites = [
            [mainFile, 1],
            [mainFile, 3],
            [mainFile, 3],
            ...testCase.localLines
              .slice(1)
              .filter((line) => line !== 31)
              .map((line) => [mainFile, line]),
            [utilsFile, testCase.localLines[0]],
            ...(testCase.localLines.at(-1) === 31 ? [[utilsFile, 31]] : []),
          ];
          expect(localResult.references.map((reference) => [reference.file, reference.range.start.line])).toEqual(
            expectedLocalSites,
          );
          const reexportLine = testCase.extension === "ts" ? 29 : 22;
          expect(
            localResult.references.some(
              (reference) => reference.file === utilsFile && reference.range.start.line === reexportLine,
            ),
          ).toBe(false);
        }
      });
    }

    for (const testCase of [
      { label: "TypeScript", extension: "ts", sourceImport: "./source" },
      { label: "JavaScript", extension: "js", sourceImport: "./source.js" },
    ]) {
      it(`keeps plain local exports distinct from ${testCase.label} export-from clauses`, async () => {
        useTypeScriptEngine("query syntax cache");
        const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-export-from-"));
        try {
          const sourceFile = path.join(root, `source.${testCase.extension}`).replace(/\\/g, "/");
          const entryFile = path.join(root, `entry.${testCase.extension}`).replace(/\\/g, "/");
          const consumerFile = path.join(root, `consumer.${testCase.extension}`).replace(/\\/g, "/");
          const functionSuffix = testCase.extension === "ts" ? "(): string" : "()";
          await fsp.writeFile(
            sourceFile,
            [`export function helper${functionSuffix} { return "source"; }`].join("\n"),
            "utf8",
          );
          await fsp.writeFile(
            entryFile,
            [
              `export function localHelper${functionSuffix} { return "entry"; }`,
              "export { localHelper };",
              `export { helper as forwarded } from "${testCase.sourceImport}";`,
              `export { helper } from "${testCase.sourceImport}";`,
              `export * from "${testCase.sourceImport}";`,
              `export * as ns from "${testCase.sourceImport}";`,
            ].join("\n"),
            "utf8",
          );
          await fsp.writeFile(
            consumerFile,
            [`import { localHelper } from "./entry.${testCase.extension}";`, "localHelper();"].join("\n"),
            "utf8",
          );

          const index = await createTestIndexFromFiles(root, [sourceFile, entryFile, consumerFile]);
          const scopeBuildSpy = vi.spyOn(scopeModule, "buildScopeIndexFromSource");
          try {
            const localResult = await testFindReferences(index, entryFile, 1, 16, 3);
            expect(localResult.status).toBe("ok");
            if (localResult.status === "ok") {
              const firstReferences = localResult.references.map((reference) => [
                reference.file,
                reference.range.start.line,
              ]);
              expect(firstReferences).toEqual([
                [consumerFile, 1],
                [consumerFile, 2],
                [entryFile, 1],
                [entryFile, 2],
              ]);
              expect(index.scopeCache.has(fileIdentityKey(entryFile))).toBe(true);

              const buildCountAfterFirst = scopeBuildSpy.mock.calls.length;
              const warmResult = await testFindReferences(index, entryFile, 1, 16, 3);
              expect(scopeBuildSpy.mock.calls.length).toBe(buildCountAfterFirst);
              expect(warmResult.status).toBe("ok");
              if (warmResult.status === "ok") {
                expect(warmResult.references.map((reference) => [reference.file, reference.range.start.line])).toEqual(
                  firstReferences,
                );
              }
            }
          } finally {
            scopeBuildSpy.mockRestore();
          }
        } finally {
          await fsp.rm(root, { recursive: true, force: true });
        }
      });
    }

    it("excludes type and namespace re-export clauses from same-name local references", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-export-from-forms-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const entryFile = path.join(root, "entry.ts").replace(/\\/g, "/");
        await fsp.writeFile(sourceFile, "export type Foo = string;\nexport const value = 1;\n", "utf8");
        await fsp.writeFile(
          entryFile,
          ['const ns = "local";', 'export type { Foo } from "./source";', 'export * as ns from "./source";'].join("\n"),
          "utf8",
        );

        const index = await createTestIndexFromFiles(root, [sourceFile, entryFile]);
        const typeResult = await testFindReferences(index, sourceFile, 1, 13, 1);
        expect(typeResult.status).toBe("ok");
        if (typeResult.status === "ok") {
          expect(typeResult.references.map((reference) => [reference.file, reference.range.start.line])).toEqual([
            [entryFile, 2],
            [sourceFile, 1],
          ]);
          expect(typeResult.references).toContainEqual(
            expect.objectContaining({ file: entryFile, via: { reexport: true } }),
          );
        }

        const localNamespace = await testFindReferences(index, entryFile, 1, 7, 1);
        expect(localNamespace.status).toBe("ok");
        if (localNamespace.status === "ok") {
          expect(localNamespace.references.map((reference) => [reference.file, reference.range.start.line])).toEqual([
            [entryFile, 1],
          ]);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("finds member uses through export * as, including a star import and not an unrelated namespace", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ns-reexport-refs-"));
      try {
        const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
        const decoyFile = path.join(root, "decoy.ts").replace(/\\/g, "/");
        const barrelFile = path.join(root, "barrel.ts").replace(/\\/g, "/");
        const passthroughFile = path.join(root, "passthrough.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        const starConsumerFile = path.join(root, "star-consumer.ts").replace(/\\/g, "/");
        const indirectFile = path.join(root, "indirect.ts").replace(/\\/g, "/");
        const decoyConsumerFile = path.join(root, "decoy-consumer.ts").replace(/\\/g, "/");
        const idleFile = path.join(root, "idle.ts").replace(/\\/g, "/");
        const source = "export const namespaceValue = 1;\n";
        const consumer = ['import { nested } from "./barrel";', "const namespaced = nested.namespaceValue;", ""].join(
          "\n",
        );
        const starConsumer = [
          'import * as ns from "./barrel";',
          "const namespaced = ns.nested.namespaceValue;",
          "",
        ].join("\n");
        const indirect = [
          'import { nested as bundle } from "./passthrough";',
          "const namespaced = bundle.namespaceValue;",
          "",
        ].join("\n");
        const decoyConsumer = [
          'import { other } from "./barrel";',
          "const missed = other.namespaceValue;",
          "const unrelated = other.unrelated;",
          "",
        ].join("\n");
        await fsp.writeFile(sourceFile, source, "utf8");
        await fsp.writeFile(decoyFile, "export const unrelated = 2;\n", "utf8");
        await fsp.writeFile(
          barrelFile,
          ['export * as nested from "./source";', 'export * as other from "./decoy";', ""].join("\n"),
          "utf8",
        );
        await fsp.writeFile(passthroughFile, 'export { nested } from "./barrel";\n', "utf8");
        await fsp.writeFile(consumerFile, consumer, "utf8");
        await fsp.writeFile(starConsumerFile, starConsumer, "utf8");
        await fsp.writeFile(indirectFile, indirect, "utf8");
        await fsp.writeFile(decoyConsumerFile, decoyConsumer, "utf8");
        await fsp.writeFile(idleFile, "const namespaceValue = 0;\n", "utf8");

        const index = await createTestIndexFromFiles(root, [
          sourceFile,
          decoyFile,
          barrelFile,
          passthroughFile,
          consumerFile,
          starConsumerFile,
          indirectFile,
          decoyConsumerFile,
          idleFile,
        ]);
        const def = index.byFile
          .get(fileIdentityKey(sourceFile))
          ?.locals.find((local) => local.localName === "namespaceValue");
        if (!def) throw new Error("Expected namespaceValue definition");
        const candidates = getCachedReferenceCandidateFiles(index, def, ["namespaceValue"], false, "ts");
        expect(candidates).toContain(consumerFile);
        expect(candidates).toContain(starConsumerFile);
        expect(candidates).toContain(indirectFile);
        expect(candidates).not.toContain(decoyFile);
        expect(candidates).not.toContain(idleFile);

        const definitionColumn = tokenColumn(source, "namespaceValue");
        const consumerColumn = tokenColumn(consumer.split("\n")[1] ?? "", "namespaceValue");
        const starColumn = tokenColumn(starConsumer.split("\n")[1] ?? "", "namespaceValue");
        const indirectColumn = tokenColumn(indirect.split("\n")[1] ?? "", "namespaceValue");
        const namedGoto = await goToDefinition(index, { file: consumerFile, line: 2, column: consumerColumn });
        const starGoto = await goToDefinition(index, { file: starConsumerFile, line: 2, column: starColumn });
        expect(namedGoto.status).toBe("ok");
        expect(starGoto.status).toBe("ok");
        if (namedGoto.status === "ok") expect(namedGoto.definition.localName).toBe("namespaceValue");
        if (starGoto.status === "ok") expect(starGoto.definition.localName).toBe("namespaceValue");

        const result = await testFindReferences(index, sourceFile, 1, definitionColumn, [
          { file: sourceFile, line: 1, column: definitionColumn },
          { file: consumerFile, line: 2, column: consumerColumn },
          { file: starConsumerFile, line: 2, column: starColumn },
          { file: indirectFile, line: 2, column: indirectColumn },
        ]);
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expectReferenceDoubt(result.referenceCoverage, root, "decoy-consumer.ts:2:22");
          expect(result.references.some((reference) => reference.file === decoyConsumerFile)).toBe(false);
          expect(result.references).toContainEqual(
            expect.objectContaining({
              file: consumerFile,
              via: expect.objectContaining({ namespaceMember: "namespaceValue" }),
            }),
          );
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });
});

describe("Find References: Unicode identifiers (C11)", () => {
  it("finds every cross-file reference to a Unicode-named function, matching an ASCII control", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-references-unicode-"));
    try {
      // Mirrors the audit's V1 repro: a definition file whose source begins with non-ASCII
      // text (byte offset drift), consumed twice each by six files. An ASCII control with the
      // identical structure proves the counts are byte-offset-driven, not incidental.
      const uDefFile = path.join(root, "u1.py").replace(/\\/g, "/");
      await fsp.writeFile(uDefFile, 'x = "ééé"\ndef créer():\n    return 1\n', "utf8");
      const uConsumerFiles: string[] = [];
      for (let i = 1; i <= 6; i += 1) {
        const file = path.join(root, `cu${i}.py`).replace(/\\/g, "/");
        await fsp.writeFile(file, `from u1 import créer\n\ndef use${i}():\n    créer()\n    créer()\n`, "utf8");
        uConsumerFiles.push(file);
      }

      const aDefFile = path.join(root, "a1.py").replace(/\\/g, "/");
      await fsp.writeFile(aDefFile, 'x = "eee"\ndef creer():\n    return 1\n', "utf8");
      const aConsumerFiles: string[] = [];
      for (let i = 1; i <= 6; i += 1) {
        const file = path.join(root, `ca${i}.py`).replace(/\\/g, "/");
        await fsp.writeFile(file, `from a1 import creer\n\ndef use${i}():\n    creer()\n    creer()\n`, "utf8");
        aConsumerFiles.push(file);
      }

      const index = await createTestIndexFromFiles(root, [uDefFile, aDefFile, ...uConsumerFiles, ...aConsumerFiles]);

      const uResult = await testFindReferences(index, uDefFile, 2, "def créer".indexOf("créer") + 1, 19);
      expect(uResult.status).toBe("ok");
      if (uResult.status === "ok") expect(uResult.references).toHaveLength(19);

      const aResult = await testFindReferences(index, aDefFile, 2, "def creer".indexOf("creer") + 1, 19);
      expect(aResult.status).toBe("ok");
      if (aResult.status === "ok") expect(aResult.references).toHaveLength(19);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: Unicode cross-file fixtures", () => {
  it("finds references to a Java combining-mark class imported across files", async () => {
    const samplePath = path.resolve(process.cwd(), "tests", "samples", "java");
    const consumerFile = path.join(samplePath, ".regressions", "unicode_consumer.java").replace(/\\/g, "/");
    const definitionFile = path.join(samplePath, ".regressions", "unicode_def.java").replace(/\\/g, "/");
    const index = await createTestIndexFromFiles(samplePath, [consumerFile, definitionFile]);
    const result = await testFindReferences(index, definitionFile, 3, 7, 2);

    expect(result.status).toBe("ok");
    expectReferenceAt(result, definitionFile, 3);
    expectReferenceAt(result, consumerFile, 7);
  });

  // The alias fixture's package `unicode_fixture` also holds unicode_nfd_consumer.kt, whose combining mark is not a
  // letter to the grammar, so it ends in a syntax error at the top of its tree. The package is incomplete, so the alias
  // import is unproven and its use is not a reference, and the coverage says why: a file with a parse error. With a
  // complete package the alias use is found (tests/languages/kotlin.test.ts).
  it("reports partial coverage for a Kotlin Unicode import alias while a peer in its package has a syntax error", async () => {
    useTypeScriptEngine("a JVM package with a file that nobody could read");
    const samplePath = path.resolve(process.cwd(), "tests", "samples", "kotlin");
    const consumerFile = path.join(samplePath, ".regressions", "unicode_consumer.kt").replace(/\\/g, "/");
    const definitionFile = path.join(samplePath, ".regressions", "unicode_def.kt").replace(/\\/g, "/");
    const peerFile = path.join(samplePath, ".regressions", "unicode_nfd_consumer.kt").replace(/\\/g, "/");
    const index = await createTestIndexFromPath(samplePath);
    const result = await testFindReferences(index, definitionFile, 3, 5, 1);

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expectReferenceAt(result, definitionFile, 3);
    expect(result.references.some((reference) => reference.file === consumerFile)).toBe(false);
    expect(result.referenceCoverage).toMatchObject({ state: "partial", reasons: ["parse_error"] });
    expect(result.referenceCoverage.affectedFiles).toEqual([peerFile]);
  });

  it("finds references to a Go Unicode-named function through a Unicode-letter alias", async () => {
    const samplePath = path.resolve(process.cwd(), "tests", "samples", "go");
    const consumerFile = path.join(samplePath, ".regressions", "unicode_consumer.go").replace(/\\/g, "/");
    const definitionFile = path.join(samplePath, ".regressions", "unicodepkg.go").replace(/\\/g, "/");
    const index = await createTestIndexFromFiles(samplePath, [consumerFile, definitionFile]);
    const result = await testFindReferences(index, definitionFile, 3, 6, 2);

    expect(result.status).toBe("ok");
    expectReferenceAt(result, definitionFile, 3);
    expectReferenceAt(result, consumerFile, 6);
  });

  it("finds references to a PHP non-letter use alias across files", async () => {
    const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
    const consumerFile = path.join(samplePath, "src", "Collision", "unicode_consumer.php").replace(/\\/g, "/");
    const definitionFile = path.join(samplePath, "src", "Collision", "unicode_def.php").replace(/\\/g, "/");
    const index = await createTestIndexFromFiles(samplePath, [consumerFile, definitionFile]);
    const result = await testFindReferences(index, definitionFile, 5, 10, 2);

    expect(result.status).toBe("ok");
    expectReferenceAt(result, definitionFile, 5);
    expectReferenceAt(result, consumerFile, 7);
  });
  it("finds references to a Rust Unicode-named function through an XID-continuation alias", async () => {
    const samplePath = path.resolve(process.cwd(), "tests", "samples", "rust");
    const consumerFile = path.join(samplePath, ".regressions", "unicode_consumer.rs").replace(/\\/g, "/");
    const definitionFile = path.join(samplePath, ".regressions", "unicode_def.rs").replace(/\\/g, "/");
    const index = await createTestIndexFromFiles(samplePath, [consumerFile, definitionFile]);
    const result = await testFindReferences(index, definitionFile, 1, 8, 2);

    expect(result.status).toBe("ok");
    expectReferenceAt(result, definitionFile, 1);
    expectReferenceAt(result, consumerFile, 6);
  });
});

describe("Find References: canonical Unicode identifier equality", () => {
  for (const testCase of [
    {
      language: "python",
      definition: "unicode_nfc_def.py",
      consumer: "unicode_nfc_consumer.py",
      definitionColumn: 5,
      consumerLine: 3,
    },
    {
      language: "python",
      definition: "unicode_nfd_def.py",
      consumer: "unicode_nfd_consumer.py",
      definitionColumn: 5,
      consumerLine: 3,
    },
    {
      language: "rust",
      definition: "unicode_nfc_def.rs",
      consumer: "unicode_nfc_consumer.rs",
      definitionColumn: 8,
      consumerLine: 6,
    },
    {
      language: "rust",
      definition: "unicode_nfd_def.rs",
      consumer: "unicode_nfd_consumer.rs",
      definitionColumn: 8,
      consumerLine: 6,
    },
  ]) {
    it(`includes the consumer for ${testCase.language} canonical equality`, async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", testCase.language, ".regressions");
      const definitionFile = path.join(samplePath, testCase.definition).replace(/\\/g, "/");
      const consumerFile = path.join(samplePath, testCase.consumer).replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [definitionFile, consumerFile]);
      const result = await testFindReferences(index, definitionFile, 1, testCase.definitionColumn, 2);

      expectReferenceAt(result, consumerFile, testCase.consumerLine);
    });
  }

  for (const testCase of [
    {
      language: "java",
      definition: "Foo.java",
      consumer: "unicode_ignorable_consumer.java",
      definitionLine: 3,
      definitionColumn: 7,
      consumerLine: 7,
    },
    {
      language: "csharp",
      definition: "unicode_verbatim.cs",
      consumer: "unicode_verbatim.cs",
      definitionLine: 3,
      definitionColumn: 11,
      consumerLine: 9,
    },
  ]) {
    it(`includes the consumer for ${testCase.language} canonical equality`, async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", testCase.language, ".regressions");
      const definitionFile = path.join(samplePath, testCase.definition).replace(/\\/g, "/");
      const consumerFile = path.join(samplePath, testCase.consumer).replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [definitionFile, consumerFile]);
      const result = await testFindReferences(
        index,
        definitionFile,
        testCase.definitionLine,
        testCase.definitionColumn,
        2,
      );

      expectReferenceAt(result, consumerFile, testCase.consumerLine);
    });
  }

  for (const testCase of [
    { language: "kotlin", definition: "unicode_nfc_def.kt", consumer: "unicode_nfd_consumer.kt", column: 7 },
    { language: "go", definition: "unicode_negative_pkg/def.go", consumer: "unicode_nfd_consumer.go", column: 6 },
    { language: "typescript", definition: "unicode_nfc_def.ts", consumer: "unicode_nfd_consumer.ts", column: 17 },
  ]) {
    it(`excludes distinct ${testCase.language} spellings`, async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", testCase.language, ".regressions");
      const definitionFile = path.join(samplePath, testCase.definition).replace(/\\/g, "/");
      const consumerFile = path.join(samplePath, testCase.consumer).replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [definitionFile, consumerFile]);
      const module = index.byFile.get(fileIdentityKey(definitionFile));
      const def = module?.locals[0];
      if (!def) throw new Error("Expected Unicode definition");

      const result = await indexer.findReferences(index, { def });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.references.some((reference) => reference.file === consumerFile)).toBe(false);
      }
    });
  }

  it("excludes distinct PHP spellings", async () => {
    const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
    const definitionFile = path.join(samplePath, "src", "Collision", "unicode_nfc_def.php").replace(/\\/g, "/");
    const consumerFile = path.join(samplePath, "src", "Collision", "unicode_nfd_consumer.php").replace(/\\/g, "/");
    const index = await createTestIndexFromFiles(samplePath, [definitionFile, consumerFile]);
    const def = index.byFile.get(fileIdentityKey(definitionFile))?.locals[0];
    if (!def) throw new Error("Expected Unicode PHP definition");

    const result = await indexer.findReferences(index, { def });
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.references.some((reference) => reference.file === consumerFile)).toBe(false);
    }
  });
});

describe("Find References: Python receiver member resolution", () => {
  const source = [
    "class Service:",
    "    def __init__(self, name):",
    "        self.name = name",
    "",
    "    def run(self):",
    "        return self.name",
    "",
    "    def call_self(self):",
    "        return self.run()",
    "",
    "class Base:",
    "    def base_method(self):",
    "        return 1",
    "",
    "class Derived(Base):",
    "    def use_inherited(self):",
    "        return self.base_method()",
    "",
    "def run():",
    "    return 0",
    "",
    "def bare_call():",
    "    return run()",
    "",
    "def make_service():",
    '    return Service("x")',
    "",
    "def via_constructor():",
    "    svc = Service()",
    "    return svc.run()",
    "",
    "def via_factory():",
    "    svc = make_service()",
    "    return svc.run()",
    "",
    "def via_param(svc):",
    "    return svc.run()",
    "",
    "class KindHolder:",
    '    kind = "svc"',
    "",
    "    @classmethod",
    "    def from_kind(cls):",
    "        return cls.kind",
    "",
    "class Left:",
    "    def shared(self):",
    '        return "L"',
    "",
    "class Right:",
    "    def shared(self):",
    '        return "R"',
    "",
    "class Ambiguous(Left, Right):",
    "    def use_shared(self):",
    "        return self.shared()",
    "",
    "class Other:",
    "    def run(self):",
    "        return 2",
    "",
    "class Shadow:",
    "    def run(self):",
    "        return 1",
    "",
    "    def call(self):",
    "        run = 0",
    "        return self.run()",
    "",
    "def via_annotated():",
    "    svc: Service = Service()",
    "    return svc.run()",
    "",
    "def via_other():",
    "    other = Other()",
    "    return other.run()",
    "",
    "def via_typed_parameter(svc: Service):",
    "    return svc.run()",
    "",
  ].join("\n");
  const lines = source.split("\n");

  function columnOf(line: number, token: string): number {
    const index = lines[line - 1]!.indexOf(token);
    if (index < 0) throw new Error(`Expected token ${token} on fixture line ${line}`);
    return index + 1;
  }

  async function buildReceiverFixture(): Promise<{ root: string; file: string; index: ProjectIndex }> {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-receiver-refs-"));
    const file = path.join(root, "models.py").replace(/\\/g, "/");
    await fsp.writeFile(file, source, "utf8");
    return { root, file, index: await createTestIndexFromFiles(root, [file]) };
  }

  it("resolves references from a Python self member call or attribute", async () => {
    const { root, file, index } = await buildReceiverFixture();
    try {
      const methodRefs = await testFindReferences(index, file, 5, columnOf(5, "run"), 3);
      if (methodRefs.status === "ok") {
        expectReferenceAt(methodRefs, file, 5);
        expectReferenceAt(methodRefs, file, 9);
        expectReferenceAt(methodRefs, file, 30);
        expectReferenceAt(methodRefs, file, 79);
        expect(methodRefs.references.some((reference) => reference.range.start.line === 23)).toBe(false);
        expect(methodRefs.references.some((reference) => reference.range.start.line === 34)).toBe(false);
        expect(methodRefs.references.some((reference) => reference.range.start.line === 37)).toBe(false);
        expect(methodRefs.references.some((reference) => reference.range.start.line === 59)).toBe(false);
      }

      const nameRefs = await testFindReferences(index, file, 6, columnOf(6, "name"), 2);
      if (nameRefs.status === "ok") {
        expectReferenceAt(nameRefs, file, 3);
        expectReferenceAt(nameRefs, file, 6);
      }

      const inheritedRefs = await testFindReferences(index, file, 17, columnOf(17, "base_method"), 2);
      if (inheritedRefs.status === "ok") {
        expectReferenceAt(inheritedRefs, file, 12);
        expectReferenceAt(inheritedRefs, file, 17);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a Python module-level function separate from a same-named method", async () => {
    const { root, file, index } = await buildReceiverFixture();
    try {
      // The module-level `def run` on line 19 owns the bare `run()` call on line 23 but not
      // the method declaration on line 5 or the `self.run()` receiver on line 9.
      const moduleRefs = await testFindReferences(index, file, 19, columnOf(19, "run"), 2);
      if (moduleRefs.status === "ok") {
        expectReferenceAt(moduleRefs, file, 19);
        expectReferenceAt(moduleRefs, file, 23);
        expect(moduleRefs.references.some((reference) => reference.range.start.line === 5)).toBe(false);
        expect(moduleRefs.references.some((reference) => reference.range.start.line === 9)).toBe(false);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves references through a Python constructor-assigned receiver", async () => {
    const { root, file, index } = await buildReceiverFixture();
    try {
      const refs = await testFindReferences(index, file, 30, columnOf(30, "run"), 2);
      if (refs.status === "ok") {
        expectReferenceAt(refs, file, 5);
        expectReferenceAt(refs, file, 30);
        expect(refs.references.some((reference) => reference.range.start.line === 23)).toBe(false);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not resolve references through an unproven Python receiver", async () => {
    const { root, file, index } = await buildReceiverFixture();
    try {
      // `svc.run()` on line 34 (receiver from a factory call) and on line 37 (unannotated
      // parameter) have no proven receiver type.
      await testFindReferences(index, file, 34, columnOf(34, "run"), 0, "not_found");
      await testFindReferences(index, file, 37, columnOf(37, "run"), 0, "not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves references from a Python cls class-level member", async () => {
    const { root, file, index } = await buildReceiverFixture();
    try {
      const refs = await testFindReferences(index, file, 44, columnOf(44, "kind"), 2);
      if (refs.status === "ok") {
        expectReferenceAt(refs, file, 40);
        expectReferenceAt(refs, file, 44);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not resolve references for an ambiguous Python inherited member", async () => {
    useTypeScriptEngine("a Python member of a known value");
    const { root, file, index } = await buildReceiverFixture();
    try {
      await testFindReferences(index, file, 56, columnOf(56, "shared"), 0, "not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: keyword receiver scope and coverage", () => {
  it("keeps TypeScript static and instance members separate for the same spelling", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-keyword-scope-refs-"));
    try {
      const file = path.join(root, "box.ts").replace(/\\/g, "/");
      const source = [
        "class StaticBox {",
        "  static run(): void {}",
        "  callInstance(): void { this.run(); }",
        "  static callStatic(): void { this.run(); }",
        "}",
        "class InstanceBox {",
        "  run(): void {}",
        "  callInstance(): void { this.run(); }",
        "  static callStatic(): void { this.run(); }",
        "}",
      ].join("\n");
      await fsp.writeFile(file, source, "utf8");
      const index = await createTestIndexFromFiles(root, [file]);

      const staticRefs = await testFindReferences(index, file, 2, source.split("\n")[1]!.indexOf("run") + 1, 2);
      if (staticRefs.status === "ok") {
        expect(staticRefs.references.map((reference) => reference.range.start.line)).toEqual([2, 4]);
        expectReferenceDoubt(staticRefs.referenceCoverage, root, "box.ts:3:31");
      }

      const instanceRefs = await testFindReferences(index, file, 7, source.split("\n")[6]!.indexOf("run") + 1, 2);
      if (instanceRefs.status === "ok") {
        expect(instanceRefs.references.map((reference) => reference.range.start.line)).toEqual([7, 8]);
        expectReferenceDoubt(instanceRefs.referenceCoverage, root, "box.ts:3:31");
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reports partial coverage when JavaScript dynamic this prevents receiver proof", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-js-dynamic-this-refs-"));
    try {
      const file = path.join(root, "box.js").replace(/\\/g, "/");
      const source = [
        "class Box {",
        "  helper() {}",
        "  run() {",
        "    function nested() { this.helper(); }",
        "    const arrow = () => this.helper();",
        "  }",
        "}",
      ].join("\n");
      await fsp.writeFile(file, source, "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const refs = await testFindReferences(index, file, 2, source.split("\n")[1]!.indexOf("helper") + 1, 2);
      if (refs.status === "ok") {
        expect(refs.references.map((reference) => reference.range.start.line)).toEqual([2, 5]);
        expect(refs.referenceCoverage).toMatchObject({
          scope: "indexed_candidates",
          state: "partial",
          reasons: [byEngine("the place of a doubt", "strategy_unavailable", "unaccounted_occurrence")],
          affectedFiles: [file],
        });
        const doubt = byEngine("the place of a doubt", undefined, "box.js:4:30");
        expect(referenceDoubtSite(refs.referenceCoverage, root)).toBe(doubt);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("finds a namespaced C++ base member from an out-of-line this call", async () => {
    const sources = {
      "box.hpp": [
        "namespace app { class Base { public: void helper() {} }; }",
        "namespace decoy { class Base { public: void helper() {} }; }",
        "namespace app { class Child : public Base { public: void run(); }; }",
      ].join("\n"),
      "box.cpp": ['#include "box.hpp"', "namespace app { void Child::run() { this->helper(); } }"].join("\n"),
    };
    const base = { file: "box.hpp", line: 1, token: "helper" };
    const decoy = { ...base, line: 2 };
    await withBatch3Fixture("cg-cpp-out-of-line-refs-", sources, async (fixture) => {
      const index = await buildProjectIndex(fixture.root, { cache: "off" });
      await expectReferences(fixture, index, base, [base, { file: "box.cpp", token: "helper" }], "complete");
      await expectReferences(fixture, index, decoy, [decoy], "complete");
    });
  });

  it("finds typed receiver calls for an out-of-line C++ definition", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-out-of-line-target-refs-"));
    try {
      const headerFile = path.join(root, "box.hpp").replace(/\\/g, "/");
      const implementationFile = path.join(root, "box.cpp").replace(/\\/g, "/");
      const consumerFile = path.join(root, "use.cpp").replace(/\\/g, "/");
      const header = "class Box { public: int run(int run); };";
      const implementation = ['#include "box.hpp"', "int Box::run(int run) { return run; }"].join("\n");
      const consumer = ['#include "box.hpp"', "int use(Box& box) { return box.run(1); }"].join("\n");
      await fsp.writeFile(headerFile, header, "utf8");
      await fsp.writeFile(implementationFile, implementation, "utf8");
      await fsp.writeFile(consumerFile, consumer, "utf8");
      const index = await createTestIndexFromFiles(root, [headerFile, implementationFile, consumerFile]);
      const refs = await testFindReferences(
        index,
        implementationFile,
        2,
        implementation.split("\n")[1]!.indexOf("run") + 1,
        3,
      );
      if (refs.status === "ok") {
        expect(refs.references.map((reference) => path.basename(reference.file)).sort()).toEqual([
          "box.cpp",
          "box.hpp",
          "use.cpp",
        ]);
        expect(refs.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      }
      const declarationRefs = await testFindReferences(index, headerFile, 1, header.indexOf("run") + 1, 3);
      if (declarationRefs.status === "ok") {
        expect(declarationRefs.references.map((reference) => path.basename(reference.file)).sort()).toEqual([
          "box.cpp",
          "box.hpp",
          "use.cpp",
        ]);
        expect(declarationRefs.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("uses the full namespace path for C++ out-of-line member references", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-qualified-owner-refs-"));
    try {
      const aHeader = path.join(root, "a.hpp").replace(/\\/g, "/");
      const bHeader = path.join(root, "b.hpp").replace(/\\/g, "/");
      const implementationFile = path.join(root, "b.cpp").replace(/\\/g, "/");
      const consumerFile = path.join(root, "use.cpp").replace(/\\/g, "/");
      await fsp.writeFile(aHeader, "namespace a { class Box { public: int run(); }; }", "utf8");
      await fsp.writeFile(bHeader, "namespace b { class Box { public: int run(); }; }", "utf8");
      const implementation = ['#include "a.hpp"', '#include "b.hpp"', "int b::Box::run() { return 1; }"].join("\n");
      const consumer = [
        '#include "a.hpp"',
        '#include "b.hpp"',
        "int use_a(a::Box& box) { return box.run(); }",
        "int use_b(b::Box& box) { return box.run(); }",
      ].join("\n");
      await fsp.writeFile(implementationFile, implementation, "utf8");
      await fsp.writeFile(consumerFile, consumer, "utf8");
      const index = await createTestIndexFromFiles(root, [aHeader, bHeader, implementationFile, consumerFile]);
      const refs = await testFindReferences(
        index,
        implementationFile,
        3,
        implementation.split("\n")[2]!.indexOf("run") + 1,
        3,
      );
      if (refs.status === "ok") {
        const sites = refs.references
          .map((reference) => `${path.basename(reference.file)}:${reference.range.start.line}`)
          .sort();
        expect(sites).toEqual(["b.cpp:3", "b.hpp:1", "use.cpp:4"]);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("groups a C++ prototype and definition without merging an overload", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-overload-entity-refs-"));
    try {
      const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
      const lines = [
        "int add(int left, int right);",
        "int add(double value);",
        "int add(int left, int right) { return left + right; }",
        "int call_pair() { return add(1, 2); }",
        "int call_double() { return add(1.0); }",
      ];
      await fsp.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const refs = await testFindReferences(index, file, 3, lines[2]!.indexOf("add") + 1, 3);

      if (refs.status === "ok") {
        expect(refs.references.map((reference) => reference.range.start.line)).toEqual([1, 3, 4]);
        expect(refs.referenceCoverage).toEqual({
          scope: "indexed_candidates",
          state: "complete",
        });
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("finds both include-connected C++ declarations without merging overloads or a static decoy", async () => {
    const { sources, prototype, definition, call, otherCallables, decoy, decoyUse } = headerCallableFixture(
      "cpp",
      "hpp",
    );
    const ownUse = { file: definition.file, line: 8, token: "area" };
    const indirectUse = { file: "indirect.cpp", line: 2, token: "area" };
    const files = {
      ...sources,
      [definition.file]: `${sources[definition.file]}int use_own() { return area(1); }\n`,
      "bridge.hpp": '#include "shapes.hpp"\n',
      [indirectUse.file]: '#include "bridge.hpp"\nint use_indirect() { return area(2); }\n',
    };
    await withBatch3Fixture("cg-cpp-header-call-refs-", files, async (fixture) => {
      const index = await buildProjectIndex(fixture.root, { cache: "off" });
      for (const target of [prototype, definition]) {
        await expectReferences(fixture, index, target, [prototype, definition, call, ownUse, indirectUse], "complete");
      }
      for (const row of otherCallables) {
        const sites = [row.prototype, row.definition, row.call];
        await expectReferences(fixture, index, row.prototype, sites, "complete");
        await expectReferences(fixture, index, row.definition, sites, "complete");
      }
      await expectReferences(fixture, index, decoy, [decoy, decoyUse], "complete");
    });
  });

  it.each(cFamilyHeaders)(
    "leaves elaborated tags out of $language value references regardless of declaration order",
    async ({ language, extension }) => {
      const { sources, sites, decoy } = elaboratedTagFixture(language, extension);
      await withBatch3Fixture("cg-c-family-tag-refs-", sources, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        for (const { value } of sites) await expectReferences(fixture, index, value, [value], "complete");
        await expectReferences(fixture, index, decoy, [decoy], "complete");
      });
    },
  );

  it("finds a namespaced free function's inline and using sites in its header", async () => {
    const sites = namespaceHeaderCallableSites;
    await withBatch3Fixture("cg-cpp-namespace-inline-refs-", namespaceHeaderCallableSources, async (fixture) => {
      const index = await buildProjectIndex(fixture.root, { cache: "off" });
      for (const target of [sites.definition, sites.prototype]) {
        await expectReferences(fixture, index, target, Object.values(sites), "complete");
      }
    });
  });

  it("omits invalid arity calls from unique C++ declaration references", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-unique-arity-refs-"));
    try {
      const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
      const lines = [
        "int f(int value);",
        "int f(int value) { return value; }",
        "int zero() { return f(); }",
        "int one() { return f(1); }",
        "int two() { return f(1, 2); }",
        "int (*ptr)(int) = f;",
      ];
      await fsp.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      for (const line of [1, 2]) {
        const refs = await testFindReferences(index, file, line, lines[line - 1]!.indexOf("f") + 1, 4);
        if (refs.status === "ok") {
          expect(refs.references.map((reference) => reference.range.start.line)).toEqual([1, 2, 4, 6]);
        }
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("groups a C++ parameter pack with calls that bind no trailing arguments", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-parameter-pack-refs-"));
    try {
      const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
      const lines = [
        "template<class T, class... Ts> int pack(T first, Ts... rest);",
        "template<class T, class... Ts> int pack(T first, Ts... rest) { return first; }",
        "int use_one() { return pack(1); }",
        "int use_two() { return pack(1, 2); }",
        "int use_zero() { return pack(); }",
      ];
      await fsp.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const refs = await testFindReferences(index, file, 2, lines[1]!.indexOf("pack") + 1, 4);
      if (refs.status === "ok") {
        expect(refs.references.map((reference) => reference.range.start.line)).toEqual([1, 2, 3, 4]);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("groups adjusted C++ parameter shapes in references without merging near neighbors", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-adjusted-shape-refs-"));
    try {
      const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
      const lines = [
        "int pick(int values[]);",
        "int pick(int* values) { return values ? 1 : 0; }",
        "int relay(void handler(int));",
        "int relay(void (*handler)(int)) { return handler ? 1 : 0; }",
        "int total(const int sum);",
        "int total(int sum) { return sum; }",
        "int exact(const int* values);",
        "int exact(int* values) { return values ? 1 : 0; }",
        "int use_pick(int* buf) { return pick(buf); }",
        "int use_relay() { return relay(nullptr); }",
        "int use_total() { return total(3); }",
        "int use_exact(int* buf) { return exact(buf); }",
      ];
      await fsp.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);

      const pick = await testFindReferences(index, file, 2, lines[1]!.indexOf("pick") + 1, 3);
      if (pick.status === "ok") {
        expect(pick.references.map((reference) => reference.range.start.line)).toEqual([1, 2, 9]);
      }
      const relay = await testFindReferences(index, file, 4, lines[3]!.indexOf("relay") + 1, 3);
      if (relay.status === "ok") {
        expect(relay.references.map((reference) => reference.range.start.line)).toEqual([3, 4, 10]);
      }
      const total = await testFindReferences(index, file, 6, lines[5]!.indexOf("total") + 1, 3);
      if (total.status === "ok") {
        expect(total.references.map((reference) => reference.range.start.line)).toEqual([5, 6, 11]);
      }
      const exact = await testFindReferences(index, file, 7, lines[6]!.indexOf("exact") + 1, 1);
      if (exact.status === "ok") {
        const exactLines = exact.references.map((reference) => reference.range.start.line);
        expect(exactLines).toContain(7);
        expect(exactLines).not.toContain(12);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps using-alias C++ overload references on their matching consumer calls", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-using-alias-overload-refs-"));
    try {
      const header = path.join(root, "api.h").replace(/\\/g, "/");
      const file = path.join(root, "use.cpp").replace(/\\/g, "/");
      const headerLines = [
        "namespace left {",
        "int run(int*);",
        "int pick();",
        "int pick(int);",
        "}",
        "namespace alias { inline namespace v1 { using left::pick; } }",
      ];
      const lines = [
        '#include "api.h"',
        "int invalid_zero() { return left::run(); }",
        "int invalid_two() { return left::run(nullptr, nullptr); }",
        "int zero() { return alias::pick(); }",
        "int one() { return alias::pick(1); }",
        "int too_many() { return alias::pick(1, 2); }",
        "int (*ptr)(int*) = &left::run;",
        "using left::pick;",
        "int direct_zero() { return pick(); }",
        "int direct_one() { return pick(1); }",
        "int direct_invalid() { return pick(1, 2); }",
      ];
      await fsp.writeFile(header, headerLines.join("\n"), "utf8");
      await fsp.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [header, file]);
      const pickZero = await testFindReferences(index, header, 3, headerLines[2]!.indexOf("pick") + 1, 3);
      const pickOne = await testFindReferences(index, header, 4, headerLines[3]!.indexOf("pick") + 1, 3);
      const runRefs = await testFindReferences(index, header, 2, headerLines[1]!.indexOf("run") + 1, 2);
      const sites = (result: Awaited<ReturnType<typeof testFindReferences>>): string[] =>
        result.status === "ok"
          ? result.references.map((reference) => `${path.basename(reference.file)}:${reference.range.start.line}`)
          : [];
      expect(sites(pickZero)).toEqual(["api.h:3", "use.cpp:4", "use.cpp:9"]);
      expect(sites(pickOne)).toEqual(["api.h:4", "use.cpp:5", "use.cpp:10"]);
      expect(sites(runRefs)).toEqual(expect.arrayContaining(["api.h:2", "use.cpp:7"]));
      expect(sites(runRefs).some((site: string) => site === "use.cpp:2" || site === "use.cpp:3")).toBe(false);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("uses free-function references for namespace-qualified C++ definitions", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-namespace-function-refs-"));
    try {
      const file = path.join(root, "free.cpp").replace(/\\/g, "/");
      const source = [
        "namespace tools { int run(); }",
        "int tools::run() { return 1; }",
        "int call() { return tools::run(); }",
        "int unrelated(auto& value) { return value.run(); }",
      ].join("\n");
      await fsp.writeFile(file, source, "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const refs = await testFindReferences(index, file, 2, source.split("\n")[1]!.indexOf("run") + 1, 2);
      if (refs.status === "ok") {
        const lines = refs.references.map((reference) => reference.range.start.line);
        expect(lines).toContain(3);
        expect(lines).not.toContain(4);
        expect(refs.referenceCoverage).toEqual({
          scope: "indexed_candidates",
          state: "complete",
        });
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps same-named C++ namespace functions disjoint", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-namespace-identity-refs-"));
    try {
      const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
      const lines = [
        "namespace left { int run(); }",
        "namespace right { int run(); }",
        "int left::run() { return 1; }",
        "int right::run() { return 2; }",
        "int call() { return left::run() + right::run(); }",
      ];
      await fsp.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const left = await testFindReferences(index, file, 1, lines[0]!.indexOf("run") + 1, 3);
      const right = await testFindReferences(index, file, 2, lines[1]!.indexOf("run") + 1, 3);

      if (left.status === "ok") {
        expect(left.references.map((reference) => reference.range.start.line)).toEqual([1, 3, 5]);
      }
      if (right.status === "ok") {
        expect(right.references.map((reference) => reference.range.start.line)).toEqual([2, 4, 5]);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("tracks explicit C++ template member definitions by their nested name", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-template-member-refs-"));
    try {
      const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
      const lines = [
        "class Box { public: template <class T> static int run(T value); };",
        "template <> int Box::run<int>(int value) { return value; }",
        "int call() { return Box::run<int>(1); }",
      ];
      await fsp.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const refs = await testFindReferences(index, file, 2, lines[1]!.indexOf("run") + 1, 3);
      const declarationRefs = await testFindReferences(index, file, 1, lines[0]!.indexOf("run") + 1, 3);

      if (refs.status === "ok") {
        expect(refs.references.map((reference) => reference.range.start.line)).toEqual([1, 2, 3]);
      }
      if (declarationRefs.status === "ok") {
        expect(declarationRefs.references.map((reference) => reference.range.start.line)).toEqual([1, 2, 3]);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("links C++ destructor and operator declarations with out-of-line definitions in both directions", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-special-member-refs-"));
    try {
      const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
      const lines = [
        "class A { public: ~A(); A& operator+=(int value); };",
        "A::~A() {}",
        "A& A::operator+=(int value) { return *this; }",
      ];
      await fsp.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const cases = [
        { line: 1, column: lines[0]!.indexOf("~A") + 1, expected: [1, 2] },
        { line: 2, column: lines[1]!.indexOf("~A") + 1, expected: [1, 2] },
        { line: 1, column: lines[0]!.indexOf("operator") + 1, expected: [1, 3] },
        { line: 3, column: lines[2]!.indexOf("operator") + 1, expected: [1, 3] },
      ];
      for (const probe of cases) {
        const refs = await testFindReferences(index, file, probe.line, probe.column, 2);
        if (refs.status === "ok") {
          expect(refs.references.map((reference) => reference.range.start.line)).toEqual(probe.expected);
          expect(refs.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
        }
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: PHP unproven receiver is not a bare-name hit", () => {
  it("does not treat $unknown->helper() as a reference to an imported helper", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-misattr-refs-"));
    try {
      const libFile = path.join(root, "lib.php").replace(/\\/g, "/");
      const hostFile = path.join(root, "host.php").replace(/\\/g, "/");
      await fsp.writeFile(libFile, ["<?php", "namespace Imported;", "function helper() {}", ""].join("\n"), "utf8");
      const host = [
        "<?php",
        "use function Imported\\helper;",
        "class Box { function helper() {} }",
        "function run() { $unknown->helper(); }",
        "",
      ].join("\n");
      await fsp.writeFile(hostFile, host, "utf8");
      const index = await createTestIndexFromFiles(root, [libFile, hostFile]);
      const helperColumn = host.split("\n")[3]!.indexOf("helper();") + 1;
      await testFindReferences(index, hostFile, 4, helperColumn, 0, "not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: PHP fallback syntax", () => {
  it("does not treat an unproven member call as a reference to Box::helper", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-box-member-refs-"));
    try {
      const sourceFile = path.join(root, "source.php").replace(/\\/g, "/");
      const consumerFile = path.join(root, "consumer.php").replace(/\\/g, "/");
      const sourceLine = "<?php class Box { function helper() {} }";
      const consumerLine = "<?php $unknown->helper();";
      await fsp.writeFile(sourceFile, `${sourceLine}\n`, "utf8");
      await fsp.writeFile(consumerFile, `${consumerLine}\n`, "utf8");
      const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);

      const result = await testFindReferences(index, sourceFile, 1, tokenColumn(sourceLine, "helper"), 1);

      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expectReferenceAt(result, sourceFile, 1);
      expect(result.references.some((reference) => reference.file === consumerFile)).toBe(false);
      expect(result.referenceCoverage).toEqual({
        scope: "indexed_candidates",
        state: "partial",
        reasons: ["strategy_unavailable"],
        affectedFiles: [consumerFile],
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not treat a bare function call as a reference to a same-named class", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-class-function-refs-"));
    try {
      const sourceFile = path.join(root, "source.php").replace(/\\/g, "/");
      const consumerFile = path.join(root, "consumer.php").replace(/\\/g, "/");
      const sourceLine = "<?php class helper {}";
      const consumerLines = ["<?php", "helper();", "new helper();", ""];
      await fsp.writeFile(sourceFile, `${sourceLine}\n`, "utf8");
      await fsp.writeFile(consumerFile, consumerLines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);

      const result = await testFindReferences(index, sourceFile, 1, tokenColumn(sourceLine, "helper"), 2);

      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expectReferenceAt(result, sourceFile, 1);
      expect(
        result.references.some((reference) => reference.file === consumerFile && reference.range.start.line === 2),
      ).toBe(false);
      expectReferenceAt(result, consumerFile, 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: PHP global-namespace symbols", () => {
  it("finds a no-use consumer reference for a global-namespace class", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-global-class-refs-"));
    try {
      const sourceFile = path.join(root, "source.php").replace(/\\/g, "/");
      const consumerFile = path.join(root, "consumer.php").replace(/\\/g, "/");
      const sourceLine = "<?php class GlobalService { function run() { return 1; } }";
      await fsp.writeFile(sourceFile, `${sourceLine}\n`, "utf8");
      await fsp.writeFile(consumerFile, "<?php $svc = new GlobalService(); $svc->run();\n", "utf8");
      const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);

      const result = await testFindReferences(index, sourceFile, 1, tokenColumn(sourceLine, "GlobalService"), 2);

      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expectReferenceAt(result, sourceFile, 1);
      expectReferenceAt(result, consumerFile, 1);
      expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("finds a no-use consumer reference for a global-namespace function", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-global-function-refs-"));
    try {
      const sourceFile = path.join(root, "source.php").replace(/\\/g, "/");
      const consumerFile = path.join(root, "consumer.php").replace(/\\/g, "/");
      const sourceLine = "<?php function globalHelper() { return 1; }";
      await fsp.writeFile(sourceFile, `${sourceLine}\n`, "utf8");
      await fsp.writeFile(consumerFile, "<?php $x = globalHelper();\n", "utf8");
      const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);

      const result = await testFindReferences(index, sourceFile, 1, tokenColumn(sourceLine, "globalHelper"), 2);

      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expectReferenceAt(result, sourceFile, 1);
      expectReferenceAt(result, consumerFile, 1);
      expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("finds a case-variant reference to a namespaced class", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-case-class-refs-"));
    try {
      const serviceFile = path.join(root, "service.php").replace(/\\/g, "/");
      const useFile = path.join(root, "use.php").replace(/\\/g, "/");
      const serviceLine = "<?php namespace App; class Service { function run() { return 1; } }";
      await fsp.writeFile(serviceFile, `${serviceLine}\n`, "utf8");
      await fsp.writeFile(
        useFile,
        ["<?php", "$svc = new \\app\\service();", "$match = $svc instanceof \\APP\\SERVICE;", ""].join("\n"),
        "utf8",
      );
      const index = await createTestIndexFromFiles(root, [serviceFile, useFile]);

      const result = await testFindReferences(index, serviceFile, 1, tokenColumn(serviceLine, "Service"), 3);

      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expectReferenceAt(result, serviceFile, 1);
      expectReferenceAt(result, useFile, 2);
      expectReferenceAt(result, useFile, 3);
      expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("finds a case-variant reference to a namespaced function", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-case-function-refs-"));
    try {
      const serviceFile = path.join(root, "service.php").replace(/\\/g, "/");
      const useFile = path.join(root, "use.php").replace(/\\/g, "/");
      const serviceLine = "<?php namespace App; function Helper() { return 1; }";
      await fsp.writeFile(serviceFile, `${serviceLine}\n`, "utf8");
      await fsp.writeFile(useFile, "<?php $x = \\app\\helper();\n", "utf8");
      const index = await createTestIndexFromFiles(root, [serviceFile, useFile]);

      const result = await testFindReferences(index, serviceFile, 1, tokenColumn(serviceLine, "Helper"), 2);

      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expectReferenceAt(result, serviceFile, 1);
      expectReferenceAt(result, useFile, 1);
      expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps class, function, and constant aliases in separate PHP symbol namespaces", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-alias-role-refs-"));
    try {
      const sourceFile = path.join(root, "source.php").replace(/\\/g, "/");
      const consumerFile = path.join(root, "consumer.php").replace(/\\/g, "/");
      const sourceLines = [
        "<?php",
        "namespace App\\Domain;",
        "class Service {}",
        "function helper() { return 1; }",
        "const TOKEN = 1;",
        "",
      ];
      const consumerLines = [
        "<?php",
        "namespace Client;",
        "use aPp\\dOmAiN\\sErViCe as Alias;",
        "use function APP\\DOMAIN\\HELPER as Alias;",
        "use const App\\domain\\TOKEN as Alias;",
        "$service = new ALIAS();",
        "$value = ALIAS();",
        "$constant = Alias;",
        "$wrong = ALIAS;",
        "",
      ];
      await fsp.writeFile(sourceFile, sourceLines.join("\n"), "utf8");
      await fsp.writeFile(consumerFile, consumerLines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);

      await testFindReferences(index, sourceFile, 3, tokenColumn(sourceLines[2]!, "Service"), [
        { file: sourceFile, line: 3, column: tokenColumn(sourceLines[2]!, "Service") },
        { file: consumerFile, line: 3, column: tokenColumn(consumerLines[2]!, "sErViCe") },
        { file: consumerFile, line: 3, column: tokenColumn(consumerLines[2]!, "Alias") },
        { file: consumerFile, line: 6, column: tokenColumn(consumerLines[5]!, "ALIAS") },
      ]);
      await testFindReferences(index, sourceFile, 4, tokenColumn(sourceLines[3]!, "helper"), [
        { file: sourceFile, line: 4, column: tokenColumn(sourceLines[3]!, "helper") },
        { file: consumerFile, line: 4, column: tokenColumn(consumerLines[3]!, "HELPER") },
        { file: consumerFile, line: 4, column: tokenColumn(consumerLines[3]!, "Alias") },
        { file: consumerFile, line: 7, column: tokenColumn(consumerLines[6]!, "ALIAS") },
      ]);
      await testFindReferences(index, sourceFile, 5, tokenColumn(sourceLines[4]!, "TOKEN"), [
        { file: sourceFile, line: 5, column: tokenColumn(sourceLines[4]!, "TOKEN") },
        { file: consumerFile, line: 5, column: tokenColumn(consumerLines[4]!, "TOKEN") },
        { file: consumerFile, line: 5, column: tokenColumn(consumerLines[4]!, "Alias") },
        { file: consumerFile, line: 8, column: tokenColumn(consumerLines[7]!, "Alias") },
      ]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps instanceof, catch, and constructor-argument aliases in their PHP namespaces", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-alias-type-contexts-"));
    try {
      const sourceFile = path.join(root, "source.php").replace(/\\/g, "/");
      const consumerFile = path.join(root, "consumer.php").replace(/\\/g, "/");
      const sourceLines = [
        "<?php",
        "namespace App\\Domain;",
        "class Service {}",
        "function helper() { return 1; }",
        "const TOKEN = 1;",
        "",
      ];
      const consumerLines = [
        "<?php",
        "namespace Client;",
        "use App\\Domain\\Service as Alias;",
        "use function App\\Domain\\helper as Alias;",
        "use const App\\Domain\\TOKEN as Alias;",
        "$service = new Alias();",
        "$withArg = new Alias(Alias);",
        "$is = $service instanceof Alias;",
        "try { throw $service; } catch (Alias $e) {}",
        "$value = Alias();",
        "$constant = Alias;",
        "",
      ];
      await fsp.writeFile(sourceFile, sourceLines.join("\n"), "utf8");
      await fsp.writeFile(consumerFile, consumerLines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);

      await testFindReferences(index, sourceFile, 3, tokenColumn(sourceLines[2]!, "Service"), [
        { file: sourceFile, line: 3, column: tokenColumn(sourceLines[2]!, "Service") },
        { file: consumerFile, line: 3, column: tokenColumn(consumerLines[2]!, "Service") },
        { file: consumerFile, line: 3, column: tokenColumn(consumerLines[2]!, "Alias") },
        { file: consumerFile, line: 6, column: tokenColumn(consumerLines[5]!, "Alias") },
        { file: consumerFile, line: 7, column: tokenColumn(consumerLines[6]!, "Alias") },
        { file: consumerFile, line: 8, column: tokenColumn(consumerLines[7]!, "Alias") },
        { file: consumerFile, line: 9, column: tokenColumn(consumerLines[8]!, "Alias") },
      ]);
      await testFindReferences(index, sourceFile, 4, tokenColumn(sourceLines[3]!, "helper"), [
        { file: sourceFile, line: 4, column: tokenColumn(sourceLines[3]!, "helper") },
        { file: consumerFile, line: 4, column: tokenColumn(consumerLines[3]!, "helper") },
        { file: consumerFile, line: 4, column: tokenColumn(consumerLines[3]!, "Alias") },
        { file: consumerFile, line: 10, column: tokenColumn(consumerLines[9]!, "Alias") },
      ]);
      await testFindReferences(index, sourceFile, 5, tokenColumn(sourceLines[4]!, "TOKEN"), [
        { file: sourceFile, line: 5, column: tokenColumn(sourceLines[4]!, "TOKEN") },
        { file: consumerFile, line: 5, column: tokenColumn(consumerLines[4]!, "TOKEN") },
        { file: consumerFile, line: 5, column: tokenColumn(consumerLines[4]!, "Alias") },
        { file: consumerFile, line: 7, column: tokenColumn(consumerLines[6]!, "Alias", 1) },
        { file: consumerFile, line: 11, column: tokenColumn(consumerLines[10]!, "Alias") },
      ]);

      const instanceofHit = await goToDefinition(index, {
        file: consumerFile,
        line: 8,
        column: tokenColumn(consumerLines[7]!, "Alias"),
      });
      expect(instanceofHit.status).toBe("ok");
      if (instanceofHit.status === "ok") {
        expect(fileIdentityKey(instanceofHit.definition.file)).toBe(fileIdentityKey(sourceFile));
        expect(instanceofHit.definition.range.start.line).toBe(3);
      }

      const catchHit = await goToDefinition(index, {
        file: consumerFile,
        line: 9,
        column: tokenColumn(consumerLines[8]!, "Alias"),
      });
      expect(catchHit.status).toBe("ok");
      if (catchHit.status === "ok") {
        expect(fileIdentityKey(catchHit.definition.file)).toBe(fileIdentityKey(sourceFile));
        expect(catchHit.definition.range.start.line).toBe(3);
      }

      const argumentHit = await goToDefinition(index, {
        file: consumerFile,
        line: 7,
        column: tokenColumn(consumerLines[6]!, "Alias", 1),
      });
      expect(argumentHit.status).toBe("ok");
      if (argumentHit.status === "ok") {
        expect(fileIdentityKey(argumentHit.definition.file)).toBe(fileIdentityKey(sourceFile));
        expect(argumentHit.definition.range.start.line).toBe(5);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps namespaced PHP constants case-sensitive", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-constant-case-refs-"));
    try {
      const file = path.join(root, "constants.php").replace(/\\/g, "/");
      const lines = ["<?php", "namespace App;", "const TOKEN = 1;", "$value = TOKEN;", "$other = token;", ""];
      await fsp.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);

      await testFindReferences(index, file, 3, tokenColumn(lines[2]!, "TOKEN"), [
        { file, line: 3, column: tokenColumn(lines[2]!, "TOKEN") },
        { file, line: 4, column: tokenColumn(lines[3]!, "TOKEN") },
      ]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps PHP variables and properties case-sensitive", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-case-variable-refs-"));
    try {
      const file = path.join(root, "props.php").replace(/\\/g, "/");
      const lines = [
        "<?php",
        "class Box {",
        "  public $value = 1;",
        "  public $Value = 2;",
        "  function read() { return $this->value + $this->Value; }",
        "}",
        "",
      ];
      await fsp.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const readLine = lines[4]!;

      const lower = await indexer.findReferences(index, { file, line: 3, column: tokenColumn(lines[2]!, "value") });
      expect(lower.status).toBe("ok");
      if (lower.status === "ok") {
        expect(
          lower.references.some(
            (reference) =>
              reference.range.start.line === 5 && reference.range.start.column === tokenColumn(readLine, "value"),
          ),
        ).toBe(true);
        expect(
          lower.references.some(
            (reference) =>
              reference.range.start.line === 5 && reference.range.start.column === tokenColumn(readLine, "Value"),
          ),
        ).toBe(false);
      }

      const upper = await indexer.findReferences(index, { file, line: 4, column: tokenColumn(lines[3]!, "Value") });
      expect(upper.status).toBe("ok");
      if (upper.status === "ok") {
        expect(
          upper.references.some(
            (reference) =>
              reference.range.start.line === 5 && reference.range.start.column === tokenColumn(readLine, "Value"),
          ),
        ).toBe(true);
        expect(
          upper.references.some(
            (reference) =>
              reference.range.start.line === 5 && reference.range.start.column === tokenColumn(readLine, "value"),
          ),
        ).toBe(false);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: PHP trait case-insensitivity", () => {
  it("matches a case-variant trait reference across files", async () => {
    // A PHP trait is class-like and its name is case-insensitive. The indexer's kind mapping has
    // no `trait` entry, so classifying it as anything other than `class` collapses it to
    // `variable`, which the comparator treats as case-sensitive and the reference is lost.
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-trait-case-"));
    try {
      const traitFile = path.join(root, "trait.php").replace(/\\/g, "/");
      const useFile = path.join(root, "use.php").replace(/\\/g, "/");
      await fsp.writeFile(
        traitFile,
        ["<?php", "namespace App;", "trait Greets {", "  public function hello() { return 1; }", "}", ""].join("\n"),
        "utf8",
      );
      await fsp.writeFile(useFile, ["<?php", "namespace App;", "class Host { use greets; }", ""].join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [traitFile, useFile]);

      const declared = index.byFile
        .get(fileIdentityKey(traitFile))
        ?.locals.find((local) => local.localName === "Greets");
      expect(declared?.kind).toBe("class");

      const result = await indexer.findReferences(index, { file: traitFile, line: 3, column: 7 });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expectReferenceAt(result, useFile, 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a case-variant consumer past bloom-filter narrowing", async () => {
    // PHP bloom filters store each identifier in its source spelling and ASCII-case-folded.
    // Candidate narrowing must fold a case-insensitive class probe the same way so the
    // comparator can verify `sErViCe` against `Service`.
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-bloom-case-"));
    try {
      const serviceFile = path.join(root, "service.php").replace(/\\/g, "/");
      const consumerFile = path.join(root, "consumer.php").replace(/\\/g, "/");
      await fsp.writeFile(
        serviceFile,
        ["<?php", "namespace App;", "class Service {", "  public function run() { return 1; }", "}", ""].join("\n"),
        "utf8",
      );
      await fsp.writeFile(consumerFile, ["<?php", "$svc = new \\App\\sErViCe();", ""].join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [serviceFile, consumerFile]);
      expect(index.bloomFilters).toBeDefined();

      const result = await indexer.findReferences(index, { file: serviceFile, line: 3, column: 7 });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expectReferenceAt(result, consumerFile, 2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps namespaced PHP property consumers through exact-case Bloom narrowing", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-property-bloom-"));
    try {
      const definition = path.join(root, "box.php").replace(/\\/g, "/");
      const consumer = path.join(root, "use.php").replace(/\\/g, "/");
      const declaration = "class Box { public $field; }";
      await fsp.writeFile(definition, `<?php\nnamespace App;\n${declaration}\n`);
      await fsp.writeFile(
        consumer,
        ["<?php", "namespace Client;", "use App\\Box;", "$box = new Box();", "$box->field;", "$box->FIELD;"].join("\n"),
      );
      for (const useBloomFilters of [true, false]) {
        const index = await indexer.buildProjectIndexFromFiles(root, [definition, consumer], { useBloomFilters });
        const result = await indexer.findReferences(index, {
          file: definition,
          line: 3,
          column: declaration.indexOf("field") + 1,
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected PHP property references");
        expect(
          result.references
            .filter((ref) => fileIdentityKey(ref.file) === fileIdentityKey(consumer))
            .map((ref) => ref.range.start.line),
        ).toEqual([5]);
        expect(result.referenceCoverage.state).toBe("complete");
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: same-file strategy execution", () => {
  it("keeps coverage complete for a C definition that simply has no same-file uses", async () => {
    // `executed` records that the same-file scan ran, not that it found uses. Deriving it from
    // the occurrence count downgrades every unused C or C++ declaration to partial.
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-c-zero-use-coverage-"));
    try {
      const file = path.join(root, "lonely.c").replace(/\\/g, "/");
      // A file-scope prototype registers in the enclosing module scope. A definition
      // name that landed only inside its own function scope is not a correct scan.
      await fsp.writeFile(file, "int lonely(void);\n", "utf8");
      const index = await createTestIndexFromFiles(root, [file]);

      const result = await indexer.findReferences(index, { file, line: 1, column: 5 });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: reference coverage honesty", () => {
  it("reports partial coverage when an applicable strategy never ran", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-coverage-strategy-"));
    try {
      const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
      await fsp.writeFile(sourceFile, "export function target() { return 1; }\n", "utf8");
      const index = await createTestIndexFromFiles(root, [sourceFile]);
      const def = index.byFile.get(fileIdentityKey(sourceFile))?.locals.find((local) => local.localName === "target");
      if (!def) throw new Error("Expected a definition for target");

      const strategies = describeReferenceStrategies({
        languageId: "cpp",
        phpQualifiedNames: [],
        sameFileOccurrence: { applicable: true, executed: false },
      });
      expect(strategies.applicable).toEqual(["same_file_occurrence"]);
      expect(strategies.executed).toEqual([]);

      // The PHP qualified-name scan is required for every PHP definition; an empty probe set
      // means the scan never ran, which must not be reported as complete.
      expect(describeReferenceStrategies({ languageId: "php", phpQualifiedNames: [] })).toEqual({
        applicable: ["php_qualified_name"],
        executed: [],
      });
      expect(describeReferenceStrategies({ languageId: "php", phpQualifiedNames: ["App\\Service"] })).toEqual({
        applicable: ["php_qualified_name"],
        executed: ["php_qualified_name"],
      });
      expect(describeReferenceStrategies({ languageId: "ts", phpQualifiedNames: [] })).toEqual({
        applicable: [],
        executed: [],
      });

      expect(
        buildIndexedCandidateCoverage({
          index,
          def,
          languageId: "ts",
          exportedNames: [],
          candidateFiles: [],
          scannedFiles: [sourceFile],
          truncated: false,
          strategies,
        }),
      ).toEqual({ scope: "indexed_candidates", state: "partial", reasons: ["strategy_unavailable"] });

      // The strategy report is optional: without it the historical file-count behavior stands.
      expect(
        buildIndexedCandidateCoverage({
          index,
          def,
          languageId: "ts",
          exportedNames: [],
          candidateFiles: [],
          scannedFiles: [sourceFile],
          truncated: false,
        }),
      ).toEqual({ scope: "indexed_candidates", state: "complete" });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reports complete coverage for a bare case-variant PHP function call", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-coverage-name-equivalence-"));
    try {
      const serviceFile = path.join(root, "service.php").replace(/\\/g, "/");
      const useFile = path.join(root, "use.php").replace(/\\/g, "/");
      const serviceLine = "<?php namespace App; function Service() { return 1; }";
      await fsp.writeFile(serviceFile, `${serviceLine}\n`, "utf8");
      await fsp.writeFile(useFile, "<?php namespace App; $svc = service();\n", "utf8");
      const index = await createTestIndexFromFiles(root, [serviceFile, useFile]);

      const result = await indexer.findReferences(index, {
        file: serviceFile,
        line: 1,
        column: tokenColumn(serviceLine, "Service"),
      });

      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      // A PHP call names a function even when a same-named case-sensitive constant exists.
      expectReferenceAt(result, useFile, 1);
      expect(result.referenceCoverage).toEqual({
        scope: "indexed_candidates",
        state: "complete",
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reports complete coverage for a case-variant PHP class instantiation", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-coverage-class-case-"));
    try {
      const serviceFile = path.join(root, "service.php").replace(/\\/g, "/");
      const useFile = path.join(root, "use.php").replace(/\\/g, "/");
      const serviceLine = "<?php namespace App; class Service { function run() { return 1; } }";
      await fsp.writeFile(serviceFile, `${serviceLine}\n`, "utf8");
      await fsp.writeFile(useFile, "<?php namespace App; $svc = new service();\n", "utf8");
      const index = await createTestIndexFromFiles(root, [serviceFile, useFile]);

      const result = await indexer.findReferences(index, {
        file: serviceFile,
        line: 1,
        column: tokenColumn(serviceLine, "Service"),
      });

      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      // `new service()` can only name a class, and PHP class names are case-insensitive.
      expectReferenceAt(result, useFile, 1);
      expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("orders direct and bounded-cache coverage reasons through one table", async () => {
    useTypeScriptEngine("parser fault injection");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-coverage-order-"));
    try {
      const sourceFile = path.join(root, "source.ts").replace(/\\/g, "/");
      const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
      await fsp.writeFile(sourceFile, "export function target() { return 1; }\n", "utf8");
      await fsp.writeFile(
        consumerFile,
        ['import { target } from "./source";', "const a = target();", "const b = target();", ""].join("\n"),
        "utf8",
      );
      const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);
      markCandidateParserDegraded(index, consumerFile);

      const direct = await indexer.findReferences(index, { file: sourceFile, line: 1, column: 17 });
      expect(direct.status).toBe("ok");
      if (direct.status !== "ok") return;
      expect(direct.referenceCoverage.state).toBe("partial");
      expect(direct.referenceCoverage.reasons).toEqual(
        REFERENCE_COVERAGE_REASON_ORDER.filter((reason) => direct.referenceCoverage.reasons?.includes(reason)),
      );

      const bounded = await createReferenceLookupCache().get(index, direct.definition, { maxReferences: 1 });
      expect(bounded.status).toBe("ok");
      if (bounded.status !== "ok") return;
      expect(bounded.referenceCoverage.reasons).toEqual(
        REFERENCE_COVERAGE_REASON_ORDER.filter((reason) => bounded.referenceCoverage.reasons?.includes(reason)),
      );
      expect(bounded.referenceCoverage.reasons).toEqual(["parser_degraded", "truncated"]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: PHP use-alias and global-function fallback", () => {
  it("resolves a case-variant use alias before the current namespace", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-use-alias-case-"));
    try {
      const serviceFile = path.join(root, "service.php").replace(/\\/g, "/");
      const clientFile = path.join(root, "client.php").replace(/\\/g, "/");
      const serviceLine = "<?php namespace App; class Service { function run() { return 1; } }";
      const clientLines = ["<?php", "namespace Client;", "use App\\Service;", "$svc = new service();", ""];
      await fsp.writeFile(serviceFile, `${serviceLine}\n`, "utf8");
      await fsp.writeFile(clientFile, clientLines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [serviceFile, clientFile]);

      const result = await indexer.findReferences(index, {
        file: serviceFile,
        line: 1,
        column: tokenColumn(serviceLine, "Service"),
      });

      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expectReferenceAt(result, clientFile, 4);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a qualified function through a plain namespace alias", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-qualified-function-alias-"));
    try {
      const functionFile = path.join(root, "helper.php").replace(/\\/g, "/");
      const clientFile = path.join(root, "client.php").replace(/\\/g, "/");
      const functionLines = ["<?php", "namespace Vendor\\Sub;", "function Helper() { return 1; }", ""];
      const clientLines = ["<?php", "namespace Client;", "use Vendor\\Sub;", "$value = sub\\hElPeR();", ""];
      await fsp.writeFile(functionFile, functionLines.join("\n"), "utf8");
      await fsp.writeFile(clientFile, clientLines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [functionFile, clientFile]);

      const result = await indexer.findReferences(index, {
        file: functionFile,
        line: 3,
        column: tokenColumn(functionLines[2]!, "Helper"),
      });

      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expectReferenceAt(result, functionFile, 3);
      expectReferenceAt(result, clientFile, 4);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("falls back to a global function from a namespace, but not a global class", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-global-fallback-"));
    try {
      const helperFile = path.join(root, "helper.php").replace(/\\/g, "/");
      const boxFile = path.join(root, "box.php").replace(/\\/g, "/");
      const clientFile = path.join(root, "client.php").replace(/\\/g, "/");
      const helperLine = "<?php function globalHelper() { return 1; }";
      const boxLine = "<?php class GlobalBox {}";
      const clientLines = ["<?php", "namespace Client;", "globalHelper();", "new GlobalBox();", ""];
      await fsp.writeFile(helperFile, `${helperLine}\n`, "utf8");
      await fsp.writeFile(boxFile, `${boxLine}\n`, "utf8");
      await fsp.writeFile(clientFile, clientLines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [helperFile, boxFile, clientFile]);

      const helperRefs = await indexer.findReferences(index, {
        file: helperFile,
        line: 1,
        column: tokenColumn(helperLine, "globalHelper"),
      });
      expect(helperRefs.status).toBe("ok");
      if (helperRefs.status === "ok") {
        expectReferenceAt(helperRefs, clientFile, 3);
      }

      const boxRefs = await indexer.findReferences(index, {
        file: boxFile,
        line: 1,
        column: tokenColumn(boxLine, "GlobalBox"),
      });
      expect(boxRefs.status).toBe("ok");
      if (boxRefs.status === "ok") {
        expect(boxRefs.references.some((reference) => reference.file === clientFile)).toBe(false);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("binds a namespaced case-variant call to the namespaced function, not the global fallback", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-ns-fn-precedence-"));
    try {
      const clientFile = path.join(root, "client.php").replace(/\\/g, "/");
      const globalFile = path.join(root, "global.php").replace(/\\/g, "/");
      const clientLines = ["<?php", "namespace Client;", "function helper() { return 1; }", "HELPER();", ""];
      const globalLine = "<?php function Helper() { return 2; }";
      await fsp.writeFile(clientFile, clientLines.join("\n"), "utf8");
      await fsp.writeFile(globalFile, `${globalLine}\n`, "utf8");
      const index = await createTestIndexFromFiles(root, [clientFile, globalFile]);

      const namespaced = await indexer.findReferences(index, {
        file: clientFile,
        line: 3,
        column: tokenColumn(clientLines[2]!, "helper"),
      });
      expect(namespaced.status).toBe("ok");
      if (namespaced.status === "ok") {
        expectReferenceAt(namespaced, clientFile, 3);
        expectReferenceAt(namespaced, clientFile, 4);
        expect(namespaced.references.some((reference) => reference.file === globalFile)).toBe(false);
      }

      const global = await indexer.findReferences(index, {
        file: globalFile,
        line: 1,
        column: tokenColumn(globalLine, "Helper"),
      });
      expect(global.status).toBe("ok");
      if (global.status === "ok") {
        expectReferenceAt(global, globalFile, 1);
        expect(
          global.references.some((reference) => reference.file === clientFile && reference.range.start.line === 4),
        ).toBe(false);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: PHP method case-insensitivity", () => {
  it("resolves a proven receiver method through a case-variant spelling", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-method-case-"));
    try {
      const file = path.join(root, "service.php").replace(/\\/g, "/");
      const lines = [
        "<?php",
        "class Service {",
        "  function run() { return 1; }",
        "}",
        "$svc = new Service();",
        "$svc->RUN();",
        "",
      ];
      await fsp.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);

      const result = await indexer.findReferences(index, { file, line: 3, column: tokenColumn(lines[2]!, "run") });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expectReferenceAt(result, file, 3);
      expectReferenceAt(result, file, 6);
      expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  it("uses the source range to select a same-named PHP method owner", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-method-owner-range-"));
    try {
      const file = path.join(root, "service.php").replace(/\\/g, "/");
      const lines = [
        "<?php",
        "namespace One {",
        "  class Box { function run() {} }",
        "}",
        "namespace Two {",
        "  class Box { function run() {} }",
        "}",
        "namespace Consumer {",
        "  $box = new \\Two\\Box();",
        "  $box->RUN();",
        "}",
        "",
      ];
      await fsp.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      await testFindReferences(index, file, 6, tokenColumn(lines[5]!, "run"), [
        { file, line: 6, column: tokenColumn(lines[5]!, "run") },
        { file, line: 10, column: tokenColumn(lines[9]!, "RUN") },
      ]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("treats PHP attributes as class references without matching same-named functions", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-attribute-class-refs-"));
    try {
      const sourceFile = path.join(root, "route.php").replace(/\\/g, "/");
      const consumerFile = path.join(root, "consumer.php").replace(/\\/g, "/");
      const sourceLines = ["<?php", "namespace App;", "class Route {}", ""];
      const consumerLines = ["<?php", "#[\\app\\route]", "class Controller {}", "function route() {}", "route();", ""];
      await fsp.writeFile(sourceFile, sourceLines.join("\n"), "utf8");
      await fsp.writeFile(consumerFile, consumerLines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);
      await testFindReferences(index, sourceFile, 3, tokenColumn(sourceLines[2]!, "Route"), [
        { file: sourceFile, line: 3, column: tokenColumn(sourceLines[2]!, "Route") },
        { file: consumerFile, line: 2, column: tokenColumn(consumerLines[1]!, "\\app\\route") },
      ]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: C/C++ enclosing-scope occurrence strategy", () => {
  it("reports complete coverage for function definitions and unused enclosing declarations", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-c-enclosing-coverage-"));
    try {
      const file = path.join(root, "pair.c").replace(/\\/g, "/");
      const lines = [
        "int unused_proto(void);",
        "",
        "int target(void) { return 1; }",
        "int caller(void) { return target(); }",
        "",
      ];
      await fsp.writeFile(file, lines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [file]);

      const functionScope = await indexer.findReferences(index, {
        file,
        line: 3,
        column: tokenColumn(lines[2]!, "target"),
      });
      expect(functionScope.status).toBe("ok");
      if (functionScope.status === "ok") {
        expect(functionScope.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      }

      const enclosing = await indexer.findReferences(index, {
        file,
        line: 1,
        column: tokenColumn(lines[0]!, "unused_proto"),
      });
      expect(enclosing.status).toBe("ok");
      if (enclosing.status === "ok") {
        expect(enclosing.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: PHP candidate walk count", () => {
  it("walks the admitted PHP candidate file once and never walks a decoy with no matching identifier", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-walk-once-"));
    try {
      const serviceFile = path.join(root, "service.php").replace(/\\/g, "/");
      const consumerFile = path.join(root, "consumer.php").replace(/\\/g, "/");
      const decoyFile = path.join(root, "decoy.php").replace(/\\/g, "/");
      await fsp.writeFile(
        serviceFile,
        ["<?php", "namespace App;", "class Service {", "  public function run() { return 1; }", "}", ""].join("\n"),
        "utf8",
      );
      await fsp.writeFile(consumerFile, ["<?php", "$svc = new \\App\\sErViCe();", ""].join("\n"), "utf8");
      await fsp.writeFile(decoyFile, ["<?php", "$other = 1;", ""].join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [serviceFile, consumerFile, decoyFile]);

      const walkSpy = vi.spyOn(navigationReferences, "collectVerifiedNamedNodeReferences");
      try {
        const result = await indexer.findReferences(index, { file: serviceFile, line: 3, column: 7 });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expectReferenceAt(result, consumerFile, 2);
        expect(walkSpy.mock.calls.filter((call) => call[1] === consumerFile)).toHaveLength(1);
        // `decoy.php` never spells the class name in any case variant, so the case-folded
        // identifier prefilter must reject it before the AST walk ever runs.
        expect(walkSpy.mock.calls.filter((call) => call[1] === decoyFile)).toHaveLength(0);
      } finally {
        walkSpy.mockRestore();
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("bounds the candidate walk across many unrelated PHP and non-PHP decoys", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-walk-bounded-"));
    try {
      const serviceFile = path.join(root, "service.php").replace(/\\/g, "/");
      const consumerFile = path.join(root, "consumer.php").replace(/\\/g, "/");
      await fsp.writeFile(
        serviceFile,
        ["<?php", "namespace App;", "class Service {", "  public function run() { return 1; }", "}", ""].join("\n"),
        "utf8",
      );
      await fsp.writeFile(consumerFile, ["<?php", "$svc = new \\App\\sErViCe();", ""].join("\n"), "utf8");

      const phpDecoyFiles: string[] = [];
      for (let i = 0; i < 12; i += 1) {
        const decoyFile = path.join(root, `decoy${i}.php`).replace(/\\/g, "/");
        await fsp.writeFile(decoyFile, ["<?php", `function unrelated${i}() { return ${i}; }`, ""].join("\n"), "utf8");
        phpDecoyFiles.push(decoyFile);
      }

      // Non-PHP decoys, one of which spells the exact class name: language alone must reject
      // them, since a PHP symbol can never be referenced from a file a different parser owns.
      const nonPhpDecoyFiles: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const decoyFile = path.join(root, `decoy${i}.ts`).replace(/\\/g, "/");
        await fsp.writeFile(decoyFile, [`export function unrelated${i}() { return ${i}; }`, ""].join("\n"), "utf8");
        nonPhpDecoyFiles.push(decoyFile);
      }
      const exactNameDecoyFile = path.join(root, "exact-name-decoy.ts").replace(/\\/g, "/");
      await fsp.writeFile(exactNameDecoyFile, ["export class Service {}", ""].join("\n"), "utf8");
      nonPhpDecoyFiles.push(exactNameDecoyFile);

      const index = await createTestIndexFromFiles(root, [
        serviceFile,
        consumerFile,
        ...phpDecoyFiles,
        ...nonPhpDecoyFiles,
      ]);

      const walkSpy = vi.spyOn(navigationReferences, "collectVerifiedNamedNodeReferences");
      try {
        const result = await indexer.findReferences(index, { file: serviceFile, line: 3, column: 7 });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expectReferenceAt(result, consumerFile, 2);
        expect(walkSpy.mock.calls.filter((call) => call[1] === consumerFile)).toHaveLength(1);
        for (const decoyFile of [...phpDecoyFiles, ...nonPhpDecoyFiles]) {
          expect(walkSpy.mock.calls.some((call) => call[1] === decoyFile)).toBe(false);
        }
      } finally {
        walkSpy.mockRestore();
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: imported superclass member through super", () => {
  function columnOf(source: string, line: number, token: string): number {
    const lines = source.split("\n");
    const index = lines[line - 1]!.indexOf(token);
    if (index < 0) throw new Error(`Expected token ${token} on fixture line ${line}`);
    return index + 1;
  }

  it("includes the super.helper() call as a reference to the imported base member", async () => {
    for (const kind of ["ts", "js"] as const) {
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
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-${kind}-super-imported-refs-`));
      const baseFile = path.join(root, `base.${kind}`).replace(/\\/g, "/");
      const derivedFile = path.join(root, `derived.${kind}`).replace(/\\/g, "/");
      try {
        await fsp.writeFile(baseFile, base, "utf8");
        await fsp.writeFile(derivedFile, derived, "utf8");
        const index = await createTestIndexFromFiles(root, [baseFile, derivedFile]);
        const defColumn = columnOf(base, 2, "helper()");
        const callColumn = columnOf(derived, 4, "helper()");
        const overrideColumn = columnOf(derived, 3, "helper()");

        const gotoFromCall = await goToDefinition(index, { file: derivedFile, line: 4, column: callColumn });
        expect(gotoFromCall.status).toBe("ok");
        if (gotoFromCall.status === "ok") {
          expect(fileIdentityKey(gotoFromCall.definition.file)).toBe(fileIdentityKey(baseFile));
          expect(gotoFromCall.definition.range.start.line).toBe(2);
          expect(gotoFromCall.definition.range.start.column).toBe(defColumn);
          expect(gotoFromCall.provenance?.resolution).toBe("member-access");
        }

        const fromDef = await testFindReferences(index, baseFile, 2, defColumn, [
          { file: baseFile, line: 2, column: defColumn },
          { file: derivedFile, line: 4, column: callColumn },
        ]);
        if (fromDef.status === "ok") {
          expect(
            fromDef.references.some(
              (reference) =>
                fileIdentityKey(reference.file) === fileIdentityKey(derivedFile) &&
                reference.range.start.line === 3 &&
                reference.range.start.column === overrideColumn,
            ),
          ).toBe(false);
        }

        const fromCall = await testFindReferences(index, derivedFile, 4, callColumn, [
          { file: baseFile, line: 2, column: defColumn },
          { file: derivedFile, line: 4, column: callColumn },
        ]);
        if (fromCall.status === "ok") {
          expect(
            fromCall.references.some(
              (reference) =>
                fileIdentityKey(reference.file) === fileIdentityKey(derivedFile) && reference.range.start.line === 3,
            ),
          ).toBe(false);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    }
  });
});

describe("Find References: authoritative JVM package imports", () => {
  it("includes declared imports and excludes undeclared names and Java imports of Kotlin functions", async () => {
    useTypeScriptEngine("a member of a known Java or Kotlin value");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-jvm-authoritative-package-refs-"));
    try {
      const paths = await writeFixtureFiles(root, JVM_PACKAGE_IMPORT_SOURCES);
      const index = await createTestIndexFromFiles(root, Object.values(paths));
      for (const row of JVM_PACKAGE_IMPORT_CASES) {
        if (!row.target) continue;
        const lines = JVM_PACKAGE_IMPORT_SOURCES[row.target.file]!.split("\n");
        const result = await indexer.findReferences(index, {
          file: paths[row.target.file]!,
          line: row.target.line,
          column: columnInLines(lines, row.target.line, row.name),
        });
        expect(result.status, row.file).toBe("ok");
        if (result.status !== "ok") continue;
        if (row.name === "Hidden")
          expectReferenceDoubt(result.referenceCoverage, root, "app/JavaEmpty.java:2:20", row.file);
        else expect(result.referenceCoverage.state, row.file).toBe("complete");
        const sites = result.references.map((reference) => `${reference.file}:${reference.range.start.line}`);
        expect(sites, row.file).toContain(`${paths[row.file]}:2`);
        expect(sites, row.file).toContain(`${paths[row.file]}:3`);
        for (const other of JVM_PACKAGE_IMPORT_CASES) {
          if (other.target?.file === row.target.file) continue;
          expect(
            sites.some((site) => site.startsWith(`${paths[other.file]}:`)),
            other.file,
          ).toBe(false);
        }
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: implicit compilation-unit peers", () => {
  it("includes a Go same-package sibling call without an import and excludes a same-spelling package in another directory", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-go-unit-peer-refs-"));
    try {
      await fsp.mkdir(path.join(root, "other"), { recursive: true });
      const packageFile = path.join(root, "a.go").replace(/\\/g, "/");
      const siblingFile = path.join(root, "b.go").replace(/\\/g, "/");
      const decoyFile = path.join(root, "other", "c.go").replace(/\\/g, "/");
      const sharedDeclaration = "func Shared() int { return 1 }";
      const siblingUse = "func Use() int { return Shared() }";
      const decoyUse = "func Other() int { return Shared() }";
      await fsp.writeFile(packageFile, ["package p", sharedDeclaration, ""].join("\n"), "utf8");
      await fsp.writeFile(siblingFile, ["package p", siblingUse, ""].join("\n"), "utf8");
      await fsp.writeFile(decoyFile, ["package p", decoyUse, ""].join("\n"), "utf8");

      const index = await createTestIndexFromFiles(root, [packageFile, siblingFile, decoyFile]);
      const result = await testFindReferences(index, packageFile, 2, tokenColumn(sharedDeclaration, "Shared"), [
        { file: packageFile, line: 2, column: tokenColumn(sharedDeclaration, "Shared") },
        { file: siblingFile, line: 2, column: tokenColumn(siblingUse, "Shared") },
      ]);
      if (result.status === "ok") {
        expectReferenceDoubt(result.referenceCoverage, root, "other/c.go:2:27");
      }

      // The same package spelling in another directory is a different Go package: its bare
      // call neither lands in the reference set nor resolves to this package's function.
      const decoyGoto = await goToDefinition(index, {
        file: decoyFile,
        line: 2,
        column: tokenColumn(decoyUse, "Shared"),
      });
      expect(decoyGoto.status).toBe("not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps implicit C# type references inside the use site's namespace", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-use-namespace-"));
    try {
      const targetFile = path.join(root, "Target.cs").replace(/\\/g, "/");
      const useFile = path.join(root, "Use.cs").replace(/\\/g, "/");
      const declaration = "namespace P { public class Target {} }";
      const uses = [
        "namespace P { class Allowed { Target Make() => new Target(); } }",
        "namespace Q { class Rejected { Target Make() => new Target(); } }",
        "class GlobalRejected { Target Make() => new Target(); }",
      ];
      await fsp.writeFile(targetFile, declaration, "utf8");
      await fsp.writeFile(useFile, uses.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [targetFile, useFile]);
      for (let line = 1; line <= uses.length; line += 1) {
        const result = await goToDefinition(index, {
          file: useFile,
          line,
          column: tokenColumn(uses[line - 1]!, "Target"),
        });
        expect(result.status).toBe(line === 1 ? "ok" : "not_found");
        if (result.status === "ok") expect(result.definition.file).toBe(targetFile);
      }
      await testFindReferences(index, targetFile, 1, tokenColumn(declaration, "Target"), [
        { file: targetFile, line: 1, column: tokenColumn(declaration, "Target") },
        { file: useFile, line: 1, column: tokenColumn(uses[0]!, "Target") },
        { file: useFile, line: 1, column: uses[0]!.lastIndexOf("Target") + 1 },
      ]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("includes Java same-package sibling uses at the return type and constructor and rejects a same-named class outside the package", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-java-unit-peer-refs-"));
    try {
      const targetFile = path.join(root, "Target.java").replace(/\\/g, "/");
      const useFile = path.join(root, "Use.java").replace(/\\/g, "/");
      const decoyFile = path.join(root, "Decoy.java").replace(/\\/g, "/");
      const consumerFile = path.join(root, "Consumer.java").replace(/\\/g, "/");
      const targetDeclaration = "public class Target {}";
      const uses = "class Use { Target make() { return new Target(); } }";
      const consumerUses = "class Consumer { Target make() { return new Target(); } }";
      await fsp.writeFile(targetFile, ["package p;", targetDeclaration, ""].join("\n"), "utf8");
      await fsp.writeFile(useFile, ["package p;", uses, ""].join("\n"), "utf8");
      await fsp.writeFile(decoyFile, ["package q;", "public class Target {}", ""].join("\n"), "utf8");
      await fsp.writeFile(consumerFile, ["package q;", consumerUses, ""].join("\n"), "utf8");

      const index = await createTestIndexFromFiles(root, [targetFile, useFile, decoyFile, consumerFile]);
      const result = await testFindReferences(index, targetFile, 2, tokenColumn(targetDeclaration, "Target"), [
        { file: targetFile, line: 2, column: tokenColumn(targetDeclaration, "Target") },
        { file: useFile, line: 2, column: tokenColumn(uses, "Target", 0) },
        { file: useFile, line: 2, column: tokenColumn(uses, "Target", 1) },
      ]);
      if (result.status === "ok") {
        expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      }

      // A same-named class in another package is a separate unit: its consumers resolve to
      // their own declaration and never join this one's reference set.
      for (const occurrence of [0, 1]) {
        const consumerGoto = await goToDefinition(index, {
          file: consumerFile,
          line: 2,
          column: tokenColumn(consumerUses, "Target", occurrence),
        });
        expect(consumerGoto.status).toBe("ok");
        if (consumerGoto.status === "ok") {
          expect(consumerGoto.definition.file).toBe(decoyFile);
        }
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("includes Kotlin same-package sibling uses at the return type and constructor and rejects a same-named class outside the package", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-unit-peer-refs-"));
    try {
      const targetFile = path.join(root, "Target.kt").replace(/\\/g, "/");
      const useFile = path.join(root, "Use.kt").replace(/\\/g, "/");
      const decoyFile = path.join(root, "Decoy.kt").replace(/\\/g, "/");
      const consumerFile = path.join(root, "Consumer.kt").replace(/\\/g, "/");
      const uses = "class Use { fun make(): Target = Target() }";
      const consumerUses = "class Consumer { fun make(): Target = Target() }";
      await fsp.writeFile(targetFile, ["package p", "class Target", ""].join("\n"), "utf8");
      await fsp.writeFile(useFile, ["package p", uses, ""].join("\n"), "utf8");
      await fsp.writeFile(decoyFile, ["package q", "class Target", ""].join("\n"), "utf8");
      await fsp.writeFile(consumerFile, ["package q", consumerUses, ""].join("\n"), "utf8");

      const index = await createTestIndexFromFiles(root, [targetFile, useFile, decoyFile, consumerFile]);
      const result = await testFindReferences(index, targetFile, 2, tokenColumn("class Target", "Target"), [
        { file: targetFile, line: 2, column: tokenColumn("class Target", "Target") },
        { file: useFile, line: 2, column: tokenColumn(uses, "Target", 0) },
        { file: useFile, line: 2, column: tokenColumn(uses, "Target", 1) },
      ]);
      if (result.status === "ok") {
        expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      }

      const consumerGoto = await goToDefinition(index, {
        file: consumerFile,
        line: 2,
        column: tokenColumn(consumerUses, "Target", 0),
      });
      expect(consumerGoto.status).toBe("ok");
      if (consumerGoto.status === "ok") {
        expect(consumerGoto.definition.file).toBe(decoyFile);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("includes C# same-namespace sibling uses at the return type and constructor and rejects a same-named class outside the namespace", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-unit-peer-refs-"));
    try {
      const targetFile = path.join(root, "Target.cs").replace(/\\/g, "/");
      const useFile = path.join(root, "Use.cs").replace(/\\/g, "/");
      const decoyFile = path.join(root, "Decoy.cs").replace(/\\/g, "/");
      const consumerFile = path.join(root, "Consumer.cs").replace(/\\/g, "/");
      const targetDeclaration = "namespace P; public class Target {}";
      const uses = "namespace P; public class Use { Target Make() => new Target(); }";
      const consumerUses = "namespace Q; public class Consumer { Target Make() => new Target(); }";
      await fsp.writeFile(targetFile, `${targetDeclaration}\n`, "utf8");
      await fsp.writeFile(useFile, `${uses}\n`, "utf8");
      await fsp.writeFile(decoyFile, "namespace Q; public class Target {}\n", "utf8");
      await fsp.writeFile(consumerFile, `${consumerUses}\n`, "utf8");

      const index = await createTestIndexFromFiles(root, [targetFile, useFile, decoyFile, consumerFile]);
      const result = await testFindReferences(index, targetFile, 1, tokenColumn(targetDeclaration, "Target"), [
        { file: targetFile, line: 1, column: tokenColumn(targetDeclaration, "Target") },
        { file: useFile, line: 1, column: tokenColumn(uses, "Target", 0) },
        { file: useFile, line: 1, column: tokenColumn(uses, "Target", 1) },
      ]);
      if (result.status === "ok") {
        expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      }

      const consumerGoto = await goToDefinition(index, {
        file: consumerFile,
        line: 1,
        column: tokenColumn(consumerUses, "Target", 0),
      });
      expect(consumerGoto.status).toBe("ok");
      if (consumerGoto.status === "ok") {
        expect(consumerGoto.definition.file).toBe(decoyFile);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("includes C# using static call sites for the imported owner's overload and excludes a same-named owner in another namespace", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-using-static-refs-"));
    try {
      const utilFile = path.join(root, "Util.cs").replace(/\\/g, "/");
      const useFile = path.join(root, "Use.cs").replace(/\\/g, "/");
      const decoyUseFile = path.join(root, "DecoyUse.cs").replace(/\\/g, "/");
      const utilLines = [
        "namespace P {",
        "  public static class Util {",
        "    public static int Go() => 1;",
        "    public static int Two(int a) => a;",
        "    public static int Two(int a, int b) => a + b;",
        "  }",
        "}",
        "namespace R {",
        "  public static class Util {",
        "    public static int Go() => 2;",
        "  }",
        "}",
      ];
      const useLines = [
        "using static P.Util;",
        "namespace Q;",
        "public class Use {",
        "  public int A() => Go();",
        "  public int B() => Two(1);",
        "  public int C() => Two(1, 2);",
        "}",
      ];
      const decoyUseLines = [
        "using static R.Util;",
        "namespace S;",
        "public class DecoyUse {",
        "  public int A() => Go();",
        "}",
      ];
      await fsp.writeFile(utilFile, `${utilLines.join("\n")}\n`, "utf8");
      await fsp.writeFile(useFile, `${useLines.join("\n")}\n`, "utf8");
      await fsp.writeFile(decoyUseFile, `${decoyUseLines.join("\n")}\n`, "utf8");
      const index = await createTestIndexFromFiles(root, [utilFile, useFile, decoyUseFile]);
      await testFindReferences(index, utilFile, 3, tokenColumn(utilLines[2]!, "Go"), [
        { file: utilFile, line: 3, column: tokenColumn(utilLines[2]!, "Go") },
        { file: useFile, line: 4, column: tokenColumn(useLines[3]!, "Go") },
      ]);
      await testFindReferences(index, utilFile, 4, tokenColumn(utilLines[3]!, "Two"), [
        { file: utilFile, line: 4, column: tokenColumn(utilLines[3]!, "Two") },
        { file: useFile, line: 5, column: tokenColumn(useLines[4]!, "Two") },
      ]);
      await testFindReferences(index, utilFile, 5, tokenColumn(utilLines[4]!, "Two"), [
        { file: utilFile, line: 5, column: tokenColumn(utilLines[4]!, "Two") },
        { file: useFile, line: 6, column: tokenColumn(useLines[5]!, "Two") },
      ]);
      await testFindReferences(index, utilFile, 10, tokenColumn(utilLines[9]!, "Go"), [
        { file: utilFile, line: 10, column: tokenColumn(utilLines[9]!, "Go") },
        { file: decoyUseFile, line: 4, column: tokenColumn(decoyUseLines[3]!, "Go") },
      ]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("includes uses through a C# using namespace declared in several files and excludes a same-named type in another namespace", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-using-namespace-refs-"));
    try {
      const mixFile = path.join(root, "lib", "Mix.cs").replace(/\\/g, "/");
      await fsp.mkdir(path.join(root, "lib"), { recursive: true });
      const otherFile = path.join(root, "Other.cs").replace(/\\/g, "/");
      const decoyFile = path.join(root, "Decoy.cs").replace(/\\/g, "/");
      const useFile = path.join(root, "Use.cs").replace(/\\/g, "/");
      const mixLines = ["namespace P;", "public class Mix {", "  public static int M(int a) => a;", "}"];
      const useLines = [
        "using P;",
        "namespace Q;",
        "public class Use {",
        "  public int A() => Mix.M(1);",
        "  public int B() => P.Mix.M(2);",
        "  public int C() => R.Mix.M(3);",
        "}",
      ];
      await fsp.writeFile(mixFile, `${mixLines.join("\n")}\n`, "utf8");
      await fsp.writeFile(otherFile, "namespace P;\npublic class Other { }\n", "utf8");
      await fsp.writeFile(
        decoyFile,
        "namespace R;\npublic class Mix {\n  public static int M(int a) => 2;\n}\n",
        "utf8",
      );
      await fsp.writeFile(useFile, `${useLines.join("\n")}\n`, "utf8");
      const index = await createTestIndexFromFiles(root, [mixFile, otherFile, decoyFile, useFile]);
      await testFindReferences(index, mixFile, 3, tokenColumn(mixLines[2]!, "M"), [
        { file: mixFile, line: 3, column: tokenColumn(mixLines[2]!, "M") },
        { file: useFile, line: 4, column: useLines[3]!.lastIndexOf("M(") + 1 },
        { file: useFile, line: 5, column: useLines[4]!.lastIndexOf("M(") + 1 },
      ]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps same-file C# namespace regions separate when one file declares several namespaces", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-multispace-refs-"));
    try {
      const boxFile = path.join(root, "Box.cs").replace(/\\/g, "/");
      const useFile = path.join(root, "Use.cs").replace(/\\/g, "/");
      const firstDeclaration = "namespace P { public class Target { } }";
      const secondDeclaration = "namespace Q { public class Target { } }";
      const uses = "namespace P; class Use { Target Make() => new Target(); }";
      await fsp.writeFile(boxFile, [firstDeclaration, secondDeclaration, ""].join("\n"), "utf8");
      await fsp.writeFile(useFile, `${uses}\n`, "utf8");

      const index = await createTestIndexFromFiles(root, [boxFile, useFile]);
      const inNamespaceP = await testFindReferences(index, boxFile, 1, tokenColumn(firstDeclaration, "Target"), [
        { file: boxFile, line: 1, column: tokenColumn(firstDeclaration, "Target") },
        { file: useFile, line: 1, column: tokenColumn(uses, "Target", 0) },
        { file: useFile, line: 1, column: tokenColumn(uses, "Target", 1) },
      ]);
      expect(inNamespaceP.status).toBe("ok");

      // The same short name in the file's other namespace is not visible from `namespace P`,
      // so those uses never join its reference set and navigate to the visible declaration.
      const inNamespaceQ = await testFindReferences(index, boxFile, 2, tokenColumn(secondDeclaration, "Target"), [
        { file: boxFile, line: 2, column: tokenColumn(secondDeclaration, "Target") },
      ]);
      expect(inNamespaceQ.status).toBe("ok");

      const useGoto = await goToDefinition(index, {
        file: useFile,
        line: 1,
        column: tokenColumn(uses, "Target", 0),
      });
      expect(useGoto.status).toBe("ok");
      if (useGoto.status === "ok") {
        expect(useGoto.definition.file).toBe(boxFile);
        expect(useGoto.definition.range.start.line).toBe(1);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("includes Swift same-module sibling calls and reports complete coverage for a flat module", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-swift-unit-peer-refs-"));
    try {
      const apiFile = path.join(root, "Api.swift").replace(/\\/g, "/");
      const useFile = path.join(root, "Use.swift").replace(/\\/g, "/");
      const declaration = "func target(_ value: Int) -> Int { return value }";
      const call = "func caller() -> Int { return target(1) }";
      await fsp.writeFile(apiFile, `${declaration}\n`, "utf8");
      await fsp.writeFile(useFile, `${call}\n`, "utf8");

      const index = await createTestIndexFromFiles(root, [apiFile, useFile]);
      const result = await testFindReferences(index, apiFile, 1, tokenColumn(declaration, "target"), [
        { file: apiFile, line: 1, column: tokenColumn(declaration, "target") },
        { file: useFile, line: 1, column: tokenColumn(call, "target") },
      ]);
      if (result.status === "ok") {
        expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a Swift same-named function in another directory separate and reports partial coverage", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-swift-unit-decoy-refs-"));
    try {
      await fsp.mkdir(path.join(root, "sub"), { recursive: true });
      const apiFile = path.join(root, "Api.swift").replace(/\\/g, "/");
      const useFile = path.join(root, "Use.swift").replace(/\\/g, "/");
      const decoyFile = path.join(root, "sub", "Decoy.swift").replace(/\\/g, "/");
      const subFile = path.join(root, "sub", "Sub.swift").replace(/\\/g, "/");
      const declaration = "func target(_ value: Int) -> Int { return value }";
      const call = "func caller() -> Int { return target(1) }";
      const subCall = "func subCaller() -> Int { return target(2) }";
      await fsp.writeFile(apiFile, `${declaration}\n`, "utf8");
      await fsp.writeFile(useFile, `${call}\n`, "utf8");
      await fsp.writeFile(decoyFile, "func target(_ value: Int) -> Int { return 2 }\n", "utf8");
      await fsp.writeFile(subFile, `${subCall}\n`, "utf8");

      const index = await createTestIndexFromFiles(root, [apiFile, useFile, decoyFile, subFile]);
      const result = await testFindReferences(index, apiFile, 1, tokenColumn(declaration, "target"), [
        { file: apiFile, line: 1, column: tokenColumn(declaration, "target") },
        { file: useFile, line: 1, column: tokenColumn(call, "target") },
      ]);
      if (result.status === "ok") {
        // Swift module membership is not declared in source, so the sibling directory keeps
        // the unit boundary unproven even though the proven peer results are retained.
        expect(result.referenceCoverage).toEqual({
          scope: "indexed_candidates",
          state: "partial",
          reasons: ["strategy_unavailable"],
        });
      }

      // The other directory resolves within its own unit: its call joins its own declaration.
      const subGoto = await goToDefinition(index, {
        file: subFile,
        line: 1,
        column: tokenColumn(subCall, "target"),
      });
      expect(subGoto.status).toBe("ok");
      if (subGoto.status === "ok") {
        expect(subGoto.definition.file).toBe(decoyFile);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reports partial C# coverage when another directory can contain qualified namespace uses", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-qualified-boundary-"));
    try {
      await fsp.mkdir(path.join(root, "other"));
      const targetFile = path.join(root, "Target.cs").replace(/\\/g, "/");
      const useFile = path.join(root, "Use.cs").replace(/\\/g, "/");
      const outsideFile = path.join(root, "other", "Use.cs").replace(/\\/g, "/");
      const declaration = "namespace P { public class Target {} }";
      const use = "namespace Q { class Use { P.Target value; } }";
      await fsp.writeFile(targetFile, declaration);
      await fsp.writeFile(useFile, use);
      await fsp.writeFile(outsideFile, use);
      const index = await createTestIndexFromFiles(root, [targetFile, useFile, outsideFile]);
      const result = await testFindReferences(index, targetFile, 1, tokenColumn(declaration, "Target"), [
        { file: targetFile, line: 1, column: tokenColumn(declaration, "Target") },
        { file: useFile, line: 1, column: tokenColumn(use, "Target") },
      ]);
      if (result.status === "ok") {
        expect(result.referenceCoverage).toEqual({
          scope: "indexed_candidates",
          state: "partial",
          reasons: ["strategy_unavailable"],
        });
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("retains proven JVM package results while reporting partial coverage when the package exists in another directory", async () => {
    useTypeScriptEngine("the package of a Java or Kotlin file");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-jvm-unit-incomplete-refs-"));
    try {
      await fsp.mkdir(path.join(root, "other"), { recursive: true });
      const targetFile = path.join(root, "Target.java").replace(/\\/g, "/");
      const useFile = path.join(root, "Use.java").replace(/\\/g, "/");
      const extraFile = path.join(root, "other", "Extra.java").replace(/\\/g, "/");
      const targetDeclaration = "public class Target {}";
      const uses = "class Use { Target make() { return new Target(); } }";
      await fsp.writeFile(targetFile, ["package p;", targetDeclaration, ""].join("\n"), "utf8");
      await fsp.writeFile(useFile, ["package p;", uses, ""].join("\n"), "utf8");
      await fsp.writeFile(
        extraFile,
        ["package p;", "class Extra { Target make() { return new Target(); } }", ""].join("\n"),
        "utf8",
      );

      const index = await createTestIndexFromFiles(root, [targetFile, useFile, extraFile]);
      const result = await testFindReferences(index, targetFile, 2, tokenColumn(targetDeclaration, "Target"), [
        { file: targetFile, line: 2, column: tokenColumn(targetDeclaration, "Target") },
        { file: useFile, line: 2, column: tokenColumn(uses, "Target", 0) },
        { file: useFile, line: 2, column: tokenColumn(uses, "Target", 1) },
      ]);
      if (result.status === "ok") {
        expect(result.referenceCoverage).toEqual({
          scope: "indexed_candidates",
          state: "partial",
          reasons: ["strategy_unavailable"],
        });
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: SCSS Sass modules", () => {
  async function scssProject(files: Record<string, string>) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-scss-references-"));
    const paths: Record<string, string> = {};
    for (const [name, text] of Object.entries(files)) {
      paths[name] = path.join(root, name).replace(/\\/g, "/");
      await fsp.writeFile(paths[name], text, "utf8");
    }
    const index = await createTestIndexFromFiles(root, Object.values(paths));
    return { root, paths, index };
  }

  it("finds the uses of a variable from either of two top-level assignments, with complete coverage", async () => {
    const files = {
      "_theme.scss": "$accent: 10px !default;\n$accent: $accent * 2;\n",
      "main.scss": '@use "theme";\n.a { width: theme.$accent; }\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const expected = [
        { file: paths["_theme.scss"]!, line: 1, column: 1 },
        { file: paths["_theme.scss"]!, line: 2, column: 1 },
        { file: paths["_theme.scss"]!, line: 2, column: tokenColumn("$accent: $accent * 2;", "$accent", 1) },
        { file: paths["main.scss"]!, line: 2, column: tokenColumn(".a { width: theme.$accent; }", "$accent") },
      ];
      for (const line of [1, 2]) {
        const result = await testFindReferences(index, paths["_theme.scss"]!, line, 1, expected);
        expect(result.status === "ok" ? result.referenceCoverage?.state : undefined).toBe("complete");
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("lists no parameter, loop variable, or keyword name as a use of the module variable", async () => {
    const files = {
      "_vars.scss": "$size: 1px;\n@mixin box($w, $size: 2px) { width: $w; height: $size; }\n",
      "star.scss":
        '@use "vars" as *;\n.a { @include box(1px, $size: 3px); width: $size; @each $size in 1px, 2px { margin: $size; } }\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const expected = [
        { file: paths["_vars.scss"]!, line: 1, column: 1 },
        {
          file: paths["star.scss"]!,
          line: 2,
          column: tokenColumn(".a { @include box(1px, $size: 3px); width: $size;", "$size", 1),
        },
      ];
      const result = await testFindReferences(index, paths["_vars.scss"]!, 1, 1, expected);
      expect(result.status === "ok" ? result.referenceCoverage?.state : undefined).toBe("complete");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps declarations that follow an apostrophe in a // comment", async () => {
    const files = {
      "_colors.scss": "// Bootstrap's palette\n$primary: red;\n.swatch { color: $primary; }\n",
      "main.scss": '@use "colors";\n.a { color: colors.$primary; }\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const expected = [
        { file: paths["_colors.scss"]!, line: 2, column: 1 },
        { file: paths["_colors.scss"]!, line: 3, column: tokenColumn(".swatch { color: $primary; }", "$primary") },
        { file: paths["main.scss"]!, line: 2, column: tokenColumn(".a { color: colors.$primary; }", "$primary") },
      ];
      const result = await testFindReferences(index, paths["_colors.scss"]!, 2, 1, expected);
      expect(result.status === "ok" ? result.referenceCoverage?.state : undefined).toBe("complete");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reports partial coverage when a Vue style block may load the declaring module", async () => {
    const files = {
      "_colors.scss": "$primary: red;\n",
      "main.scss": '@use "colors";\n.a { color: colors.$primary; }\n',
      "Comp.vue":
        '<template><div /></template>\n<style lang="scss">\n@use "./colors";\n.a { color: colors.$primary; }\n</style>\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const result = await indexer.findReferences(index, { file: paths["_colors.scss"]!, line: 1, column: 1 });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.referenceCoverage?.state).toBe("partial");
      expect(result.referenceCoverage?.reasons).toContain("strategy_unavailable");
      expect(result.referenceCoverage?.affectedFiles).toEqual([paths["Comp.vue"]]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("finds the use in a partial that an @import runs inside the scope of the declaring file", async () => {
    const files = {
      "_vars.scss": "$primary: red;\n",
      "_buttons.scss": ".btn { color: $primary; }\n",
      "main.scss": '@import "vars";\n@import "buttons";\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const expected = [
        { file: paths["_vars.scss"]!, line: 1, column: 1 },
        { file: paths["_buttons.scss"]!, line: 1, column: tokenColumn(files["_buttons.scss"], "$primary") },
      ];
      const result = await testFindReferences(index, paths["_vars.scss"]!, 1, 1, expected);
      expect(result.status === "ok" ? result.referenceCoverage?.state : undefined).toBe("complete");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reports partial coverage when two importers give a partial's name different definitions", async () => {
    const files = {
      "_buttons.scss": ".btn { color: $primary; }\n",
      "m1.scss": '$primary: red;\n@import "buttons";\n',
      "m2.scss": '$primary: blue;\n@import "buttons";\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const result = await indexer.findReferences(index, { file: paths["m1.scss"]!, line: 1, column: 1 });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.references.map((reference) => reference.file)).toEqual([paths["m1.scss"]]);
      expect(result.referenceCoverage?.state).toBe("partial");
      expect(result.referenceCoverage?.affectedFiles).toEqual([paths["_buttons.scss"]]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reports partial coverage when a file assigns a variable that its `as *` module declares", async () => {
    // dart-sass compiles this to `.a { width: 2 }`: the assignment assigns the variable of the module.
    const files = {
      "_vars.scss": "$x: 1;\n",
      "main.scss": '@use "vars" as *;\n$x: 2;\n.a { width: $x; }\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const result = await indexer.findReferences(index, { file: paths["_vars.scss"]!, line: 1, column: 1 });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.referenceCoverage?.state).toBe("partial");
      expect(result.referenceCoverage?.affectedFiles).toEqual([paths["main.scss"]]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("finds the with key that configures a private variable of the module", async () => {
    // dart-sass accepts `with ($-accent: blue)` for a private `!default` variable.
    const files = {
      "_c.scss": "$-accent: red !default;\n.x { w: $-accent; }\n",
      "main.scss": '@use "c" with ($-accent: blue);\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const expected = [
        { file: paths["_c.scss"]!, line: 1, column: 1 },
        { file: paths["_c.scss"]!, line: 2, column: tokenColumn(".x { w: $-accent; }", "$-accent") },
        { file: paths["main.scss"]!, line: 1, column: tokenColumn(files["main.scss"], "$-accent") },
      ];
      const result = await testFindReferences(index, paths["_c.scss"]!, 1, 1, expected);
      expect(result.status === "ok" ? result.referenceCoverage?.state : undefined).toBe("complete");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reports partial coverage when an @import nested in a rule may declare the name in its own block", async () => {
    // dart-sass declares what `.a { @import "vars"; }` imports inside `.a` only, and this scan does
    // not follow blocks, so the use in `.a` is not proved.
    const files = { "_vars.scss": "$x: 1;\n", "main.scss": '.a { @import "vars"; w: $x; }\n' };
    const { root, paths, index } = await scssProject(files);
    try {
      const result = await indexer.findReferences(index, { file: paths["_vars.scss"]!, line: 1, column: 1 });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.referenceCoverage?.state).toBe("partial");
      expect(result.referenceCoverage?.affectedFiles).toEqual([paths["main.scss"]]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("finds the read in the default of a parameter with the member's name, and not the read of the parameter", async () => {
    const files = {
      "_vars.scss": "$size: 1px;\n",
      "star.scss": '@use "vars" as *;\n@mixin box($size: $size) { width: $size; }\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const line = files["star.scss"].split("\n")[1]!;
      const expected = [
        { file: paths["_vars.scss"]!, line: 1, column: 1 },
        { file: paths["star.scss"]!, line: 2, column: tokenColumn(line, "$size", 1) },
      ];
      const result = await testFindReferences(index, paths["_vars.scss"]!, 1, 1, expected);
      expect(result.status === "ok" ? result.referenceCoverage?.state : undefined).toBe("complete");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reports partial coverage when a style block loads a forwarding module by an unresolved URL", async () => {
    // The graph reads the URL of a style block as `external`, and `_theme.scss` forwards the declaring
    // module, so the block reaches `$primary` through the stem `theme`, not `colors`.
    const files = {
      "_colors.scss": "$primary: red;\n",
      "_theme.scss": '@forward "colors";\n',
      "main.scss": '@use "theme";\n.a { color: theme.$primary; }\n',
      "Comp.vue":
        '<template><div /></template>\n<style lang="scss">\n@use "./theme";\n.a { color: theme.$primary; }\n</style>\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const result = await indexer.findReferences(index, { file: paths["_colors.scss"]!, line: 1, column: 1 });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.referenceCoverage?.state).toBe("partial");
      expect(result.referenceCoverage?.affectedFiles).toEqual([paths["Comp.vue"]]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reports partial coverage for a file that looks a mixin up by name", async () => {
    const files = {
      "_lib.scss": "@mixin pad { padding: 1px; }\n",
      "main.scss": '@use "sass:meta";\n@use "lib";\n.a { @include lib.pad; x: meta.get-mixin("pad", "lib"); }\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const result = await indexer.findReferences(index, { file: paths["_lib.scss"]!, line: 1, column: 8 });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.referenceCoverage?.state).toBe("partial");
      expect(result.referenceCoverage?.affectedFiles).toEqual([paths["main.scss"]]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("finds every declaration of a placeholder and the use in another module, with complete coverage", async () => {
    // dart-sass: `.x { @extend %btn }` extends the rule in the media query too.
    const files = {
      "_lib.scss": "%btn { a: b; }\n@media screen { %btn { c: d; } }\n",
      "main.scss": '@use "lib";\n.x { @extend %btn; }\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const expected = [
        { file: paths["_lib.scss"]!, line: 1, column: 2 },
        { file: paths["_lib.scss"]!, line: 2, column: tokenColumn(files["_lib.scss"].split("\n")[1]!, "btn") },
        { file: paths["main.scss"]!, line: 2, column: tokenColumn(files["main.scss"].split("\n")[1]!, "btn") },
      ];
      for (const [line, column] of [
        [1, 2],
        [2, expected[1]!.column],
      ] as const) {
        const result = await testFindReferences(index, paths["_lib.scss"]!, line, column, expected);
        expect(result.status === "ok" ? result.referenceCoverage?.state : undefined).toBe("complete");
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("reports partial coverage for a file that looks a function up with an underscore spelling", async () => {
    // dart-sass reads `_` as `-` in a function name, so `meta.get_function` is `meta.get-function`.
    const files = {
      "_lib.scss": "@function pad() { @return 1px; }\n",
      "main.scss":
        '@use "sass:meta";\n@use "lib";\n.a { w: lib.pad(); x: meta.get_function("pad", $module: "lib"); }\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const result = await indexer.findReferences(index, { file: paths["_lib.scss"]!, line: 1, column: 11 });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.referenceCoverage?.state).toBe("partial");
      expect(result.referenceCoverage?.affectedFiles).toEqual([paths["main.scss"]]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  it("finds the import-only member from @import and the ordinary member from @use", async () => {
    const files = {
      "_lib.import.scss": "$from-import: 1;\n",
      "_lib.scss": "$from-use: 2;\n",
      "legacy.scss": '@import "lib";\n.a { w: $from-import; }\n',
      "use.scss": '@use "lib";\n.a { w: lib.$from-use; }\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const imported = await testFindReferences(index, paths["_lib.import.scss"]!, 1, 1, [
        { file: paths["_lib.import.scss"]!, line: 1, column: 1 },
        {
          file: paths["legacy.scss"]!,
          line: 2,
          column: tokenColumn(files["legacy.scss"]!.split("\n")[1]!, "$from-import"),
        },
      ]);
      expect(imported.status === "ok" ? imported.referenceCoverage?.state : undefined).toBe("complete");
      const used = await testFindReferences(index, paths["_lib.scss"]!, 1, 1, [
        { file: paths["_lib.scss"]!, line: 1, column: 1 },
        {
          file: paths["use.scss"]!,
          line: 2,
          column: tokenColumn(files["use.scss"]!.split("\n")[1]!, "$from-use"),
        },
      ]);
      expect(used.status === "ok" ? used.referenceCoverage?.state : undefined).toBe("complete");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("finds the with key when a later assignment uses !default, and not when none does", async () => {
    // dart-sass accepts ($x: 2) because the second assignment is !default, and rejects ($y: 3).
    const files = {
      "_vars.scss": "$x: null;\n$x: 1 !default;\n.a { w: $x; }\n$y: 1;\n",
      "main.scss": '@use "vars" with ($x: 2, $y: 3);\n.b { w: vars.$x; }\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const varsRead = files["_vars.scss"]!.split("\n")[2]!;
      const main = files["main.scss"]!.split("\n");
      const expected = [
        { file: paths["_vars.scss"]!, line: 1, column: 1 },
        { file: paths["_vars.scss"]!, line: 2, column: 1 },
        { file: paths["_vars.scss"]!, line: 3, column: tokenColumn(varsRead, "$x") },
        { file: paths["main.scss"]!, line: 1, column: tokenColumn(main[0]!, "$x") },
        { file: paths["main.scss"]!, line: 2, column: tokenColumn(main[1]!, "$x") },
      ];
      const fromDeclaration = await testFindReferences(index, paths["_vars.scss"]!, 1, 1, expected);
      expect(fromDeclaration.status === "ok" ? fromDeclaration.referenceCoverage?.state : undefined).toBe("complete");
      const fromKey = await testFindReferences(index, paths["main.scss"]!, 1, tokenColumn(main[0]!, "$x"), expected);
      expect(fromKey.status === "ok" ? fromKey.referenceCoverage?.state : undefined).toBe("complete");
      const plain = await testFindReferences(index, paths["_vars.scss"]!, 4, 1, [
        { file: paths["_vars.scss"]!, line: 4, column: 1 },
      ]);
      expect(plain.status === "ok" ? plain.referenceCoverage?.state : undefined).toBe("complete");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("includes a nested function call and keeps an include outside the block on the outer mixin", async () => {
    const main = [
      "@function inset() { @return 1px; }",
      "@mixin inset { color: red; }",
      ".a {",
      "  width: inset();",
      "  @include inset;",
      "  @function inset() { @return inset(1); }",
      "  @mixin inset { color: blue; }",
      "  width: inset();",
      "  @include inset;",
      "}",
      ".b { width: inset(); @include inset; }",
      "",
    ].join("\n");
    const { root, paths, index } = await scssProject({ "main.scss": main });
    const lines = main.split("\n");
    const at = (line: number, token: string, occurrence = 0) => ({
      file: paths["main.scss"]!,
      line,
      column: tokenColumn(lines[line - 1]!, token, occurrence),
    });
    try {
      const nestedFn = [at(6, "inset", 0), at(6, "inset", 1), at(8, "inset")];
      const fn = await testFindReferences(index, paths["main.scss"]!, 6, nestedFn[0]!.column, nestedFn);
      expect(fn.status === "ok" ? fn.referenceCoverage?.state : undefined).toBe("complete");
      const nestedMixin = [at(7, "inset"), at(9, "inset")];
      const mixin = await testFindReferences(index, paths["main.scss"]!, 7, nestedMixin[0]!.column, nestedMixin);
      expect(mixin.status === "ok" ? mixin.referenceCoverage?.state : undefined).toBe("complete");
      const outerFn = [at(1, "inset"), at(4, "inset"), at(11, "inset", 0)];
      const outerFnResult = await testFindReferences(index, paths["main.scss"]!, 1, outerFn[0]!.column, outerFn);
      expect(outerFnResult.status === "ok" ? outerFnResult.referenceCoverage?.state : undefined).toBe("complete");
      const outerMixin = [at(2, "inset"), at(5, "inset"), at(11, "inset", 1)];
      const outerMixinResult = await testFindReferences(
        index,
        paths["main.scss"]!,
        2,
        outerMixin[0]!.column,
        outerMixin,
      );
      expect(outerMixinResult.status === "ok" ? outerMixinResult.referenceCoverage?.state : undefined).toBe("complete");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps proved scoped calls and marks coverage partial when a lookup in the block may name the callable", async () => {
    const inside = [
      ".a {",
      "  @function inset() { @return 1px; }",
      "  width: inset();",
      '  exists: function-exists("inset");',
      "}",
      "",
    ].join("\n");
    const lines = inside.split("\n");
    const { root, paths, index } = await scssProject({ "main.scss": inside });
    try {
      const expected = [
        { file: paths["main.scss"]!, line: 2, column: tokenColumn(lines[1]!, "inset") },
        { file: paths["main.scss"]!, line: 3, column: tokenColumn(lines[2]!, "inset") },
      ];
      const result = await testFindReferences(index, paths["main.scss"]!, 2, expected[0]!.column, expected);
      expect(result.status === "ok" ? result.referenceCoverage?.state : undefined).toBe("partial");
      expect(result.status === "ok" ? result.referenceCoverage?.reasons : undefined).toContain("strategy_unavailable");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not let a lookup outside a scoped callable's block affect its references", async () => {
    const outside = [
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
    ].join("\n");
    const lines = outside.split("\n");
    const { root, paths, index } = await scssProject({ "main.scss": outside });
    try {
      const expected = [
        { file: paths["main.scss"]!, line: 3, column: tokenColumn(lines[2]!, "inset") },
        { file: paths["main.scss"]!, line: 4, column: tokenColumn(lines[3]!, "inset") },
      ];
      const result = await testFindReferences(index, paths["main.scss"]!, 3, expected[0]!.column, expected);
      expect(result.status === "ok" ? result.referenceCoverage?.state : undefined).toBe("complete");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("finds a scoped mixin from its include and a scoped function from its call", async () => {
    const main = [
      ".a {",
      "  @mixin inset { color: blue; }",
      "  @include inset;",
      "  @function to-ne() { @return 1px; }",
      "  width: to-ne();",
      "  width: to_ne();",
      "}",
      "",
    ].join("\n");
    const lines = main.split("\n");
    const { root, paths, index } = await scssProject({ "main.scss": main });
    const at = (line: number, token: string) => ({
      file: paths["main.scss"]!,
      line,
      column: tokenColumn(lines[line - 1]!, token),
    });
    try {
      const mixin = [at(2, "inset"), at(3, "inset")];
      const mixinResult = await testFindReferences(index, paths["main.scss"]!, 3, mixin[1]!.column, mixin);
      expect(mixinResult.status === "ok" ? mixinResult.referenceCoverage?.state : undefined).toBe("complete");
      const fn = [at(4, "to-ne"), at(5, "to-ne"), at(6, "to_ne")];
      const fnResult = await testFindReferences(index, paths["main.scss"]!, 6, fn[2]!.column, fn);
      expect(fnResult.status === "ok" ? fnResult.referenceCoverage?.state : undefined).toBe("complete");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: Python formatted property accessors", () => {
  it.each([
    {
      name: "formatted decorators",
      source: [
        "class Counter:",
        "    @ property",
        "    def count(self):",
        "        return self._count",
        "    @count . setter",
        "    def count(self, value):",
        "        self._count = value",
        "    def __init__(self):",
        "        self.count = 3",
        "    def read(self):",
        "        return self.count",
      ].join("\n"),
      setterLine: 6,
    },
    {
      name: "owner-qualified setter",
      source: [
        "class Base:",
        "    @property",
        "    def count(self):",
        "        return self._count",
        "class Child(Base):",
        "    @Base.count.setter",
        "    def count(self, value):",
        "        self._count = value",
        "    def __init__(self):",
        "        self.count = 3",
      ].join("\n"),
      setterLine: 7,
    },
  ])("reports partial coverage for $name setter references", async ({ source, setterLine }) => {
    useTypeScriptEngine("a Python list that needs no doubt");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-formatted-property-refs-"));
    try {
      const file = path.join(root, "models.py").replace(/\\/g, "/");
      await fsp.writeFile(file, source, "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const definition = index.byFile
        .get(fileIdentityKey(file))
        ?.locals.find((local) => local.localName === "count" && local.range.start.line === setterLine);
      expect(definition).toBeDefined();
      if (!definition) throw new Error("Expected property setter definition");
      const result = await indexer.findReferences(index, { def: definition });
      expect(result.status).toBe("ok");
      if (result.status === "ok") expect(result.referenceCoverage?.state).toBe("partial");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: Python runtime import rebinding", () => {
  // A module-level `def` is the same-name local decoy for the import that follows it: the
  // module-level call before the import still names the local, while the deferred call inside
  // `run` reads the module binding at call time and so names the imported function.
  const lines = [
    "def helper():",
    "    return 1",
    "print(helper())",
    "def run():",
    "    return helper()",
    "from other import helper",
    "",
  ];
  const mainSource = lines.join("\n");
  const otherSource = "def helper():\n    return 2\n";

  it("keeps the local declaration and its own call, and attributes the deferred call to the import", async () => {
    useTypeScriptEngine("a Python name read before its binding");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-runtime-rebinding-refs-"));
    const mainFile = path.join(root, "main.py").replace(/\\/g, "/");
    const otherFile = path.join(root, "other.py").replace(/\\/g, "/");
    try {
      await fsp.writeFile(mainFile, mainSource, "utf8");
      await fsp.writeFile(otherFile, otherSource, "utf8");
      const index = await createTestIndexFromFiles(root, [mainFile, otherFile]);
      const localColumn = tokenColumn(lines[0]!, "helper");

      const local = await testFindReferences(index, mainFile, 1, localColumn, [
        { file: mainFile, line: 1, column: localColumn },
        { file: mainFile, line: 3, column: tokenColumn(lines[2]!, "helper") },
      ]);
      expect(local.status === "ok" ? local.referenceCoverage?.state : undefined).toBe("complete");
      const bounded = await indexer.findReferences(
        index,
        { file: mainFile, line: 1, column: localColumn },
        { maxReferences: 1 },
      );
      expect(bounded.status).toBe("ok");
      if (bounded.status !== "ok") throw new Error("Expected bounded local references");
      expect(bounded.references.map((reference) => reference.range.start.line)).toEqual([1]);
      expect(bounded.referenceCoverage).toEqual({
        scope: "indexed_candidates",
        state: "partial",
        reasons: ["truncated"],
      });

      const imported = await testFindReferences(index, otherFile, 1, tokenColumn("def helper():", "helper"), [
        { file: otherFile, line: 1, column: tokenColumn("def helper():", "helper") },
        { file: mainFile, line: 5, column: tokenColumn(lines[4]!, "helper") },
        { file: mainFile, line: 6, column: tokenColumn(lines[5]!, "helper") },
      ]);
      expect(imported.status === "ok" ? imported.referenceCoverage?.state : undefined).toBe("complete");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: star-export cycles", () => {
  const CYCLE_SOURCES = {
    a: "export * from './b';\n",
    b: "export * from './a';\nexport * from './def';\n",
    def: "export function target(): number { return 1; }\n",
    consumer:
      "import { target } from './a';\nexport function use() { return target(); }\nexport function shadow(target: () => number) { return target(); }\n",
  } as const;

  type CycleName = keyof typeof CYCLE_SOURCES;

  /** Writes one naming variant of the cycle fixture and indexes exactly `order`, which fixes module order. */
  async function indexCycle(
    prefix: string,
    order: readonly CycleName[],
    names: Record<CycleName, string> = { a: "a", b: "b", def: "def", consumer: "consumer" },
  ): Promise<{ root: string; index: ProjectIndex; fileOf: (name: CycleName) => string }> {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    const fileOf = (name: CycleName): string => path.join(root, `${names[name]}.ts`).replace(/\\/g, "/");
    for (const name of ["a", "b", "def", "consumer"] as CycleName[]) {
      const source = CYCLE_SOURCES[name]
        .replace("'./b'", `'./${names.b}'`)
        .replace("'./a'", `'./${names.a}'`)
        .replace("'./def'", `'./${names.def}'`);
      await fsp.writeFile(fileOf(name), source, "utf8");
    }
    const index = await buildProjectIndexFromFiles(root, order.map(fileOf), { cache: "off" });
    return { root, index, fileOf };
  }

  function targetColumn(file: CycleName): number {
    return tokenColumn(CYCLE_SOURCES[file].split("\n").find((line) => line.includes("function target"))!, "target");
  }
  /** The consumer sites a definition reference set must always contain, whatever the module order. */
  function consumerSites(result: Awaited<ReturnType<typeof indexer.findReferences>>, consumerFile: string) {
    if (result.status !== "ok") return [];
    return result.references
      .filter((reference) => reference.file === consumerFile)
      .map((reference) => reference.range.start.line)
      .sort((left, right) => left - right);
  }

  it("finds the consumer of a target reached around a star-export cycle in either module order", async () => {
    const forwards = await indexCycle("cg-cycle-order-forwards-", ["a", "b", "consumer", "def"]);
    const backwards = await indexCycle("cg-cycle-order-backwards-", ["consumer", "def", "b", "a"]);
    // The same graph under other file names must answer identically: module order, not spelling, is the variable.
    const renamed = await indexCycle("cg-cycle-renamed-", ["consumer", "def", "b", "a"], {
      a: "m1",
      b: "m2",
      def: "def",
      consumer: "consumer",
    });
    try {
      const expectedLines = [1, 2];
      for (const [label, project] of [
        ["forwards", forwards],
        ["backwards", backwards],
        ["renamed", renamed],
      ] as const) {
        const result = await indexer.findReferences(project.index, {
          file: project.fileOf("def"),
          line: 1,
          column: targetColumn("def"),
        });
        expect(result.status, label).toBe("ok");
        if (result.status !== "ok") continue;
        expect(consumerSites(result, project.fileOf("consumer")), label).toEqual(expectedLines);
        expect(result.referenceCoverage, label).toEqual({ scope: "indexed_candidates", state: "complete" });
      }
    } finally {
      await fsp.rm(forwards.root, { recursive: true, force: true });
      await fsp.rm(backwards.root, { recursive: true, force: true });
      await fsp.rm(renamed.root, { recursive: true, force: true });
    }
  });

  it("answers the same on a cold and a warm index and after the cycle module is looked up first", async () => {
    const project = await indexCycle("cg-cycle-warm-", ["consumer", "def", "b", "a"]);
    try {
      const lookup = async () =>
        await indexer.findReferences(project.index, {
          file: project.fileOf("def"),
          line: 1,
          column: targetColumn("def"),
        });

      // Warm the cycle's own module first: a lookup that only walks the ring must not decide the consumer answer.
      expect(resolveExport(project.index, project.fileOf("b"), "target")).not.toBeNull();
      const warm = await lookup();
      const repeated = await lookup();
      expect(warm.status === "ok" ? consumerSites(warm, project.fileOf("consumer")) : []).toEqual([1, 2]);
      expect(repeated.status === "ok" ? consumerSites(repeated, project.fileOf("consumer")) : []).toEqual([1, 2]);

      const cold = await indexer.findReferences(
        await buildProjectIndexFromFiles(
          project.root,
          [project.fileOf("consumer"), project.fileOf("def"), project.fileOf("b"), project.fileOf("a")],
          { cache: "off" },
        ),
        { file: project.fileOf("def"), line: 1, column: targetColumn("def") },
      );
      expect(cold.status === "ok" ? consumerSites(cold, project.fileOf("consumer")) : []).toEqual([1, 2]);
    } finally {
      await fsp.rm(project.root, { recursive: true, force: true });
    }
  });

  it("does not bind a missing cycle export to a same-named declaration elsewhere", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cycle-missing-"));
    try {
      const files = await writeFixtureFiles(root, {
        "a.ts": "export * from './b';\n",
        "b.ts": "export * from './a';\n",
        "decoy.ts": "export function absent() { return 1; }\n",
        "consumer.ts": "import { absent } from './a';\nexport function use() { return absent(); }\n",
      });
      const index = await buildProjectIndexFromFiles(root, Object.values(files), { cache: "off" });
      expect(resolveExport(index, files["a.ts"]!, "absent")).toBeNull();
      expect(resolveExport(index, files["b.ts"]!, "absent")).toBeNull();
      const goto = await goToDefinition(index, { file: files["consumer.ts"]!, line: 2, column: 32 });
      expect(goto.status).toBe("not_found");
      const references = await indexer.findReferences(index, {
        file: files["decoy.ts"]!,
        line: 1,
        column: 17,
      });
      expect(references.status).toBe("ok");
      expect(consumerSites(references, files["consumer.ts"]!)).toEqual([]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps conflicting cycle exports ambiguous for consumers after either module is warmed", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cycle-competing-"));
    try {
      const files = await writeFixtureFiles(root, {
        "p.ts": "export * from './q';\nexport * from './defA';\n",
        "q.ts": "export * from './p';\nexport * from './defB';\n",
        "defA.ts": "export function target(): number { return 1; }\n",
        "defB.ts": "export function target(): number { return 2; }\n",
        "consumer.ts":
          "import { target as fromP } from './p';\nimport { target as fromQ } from './q';\nexport function rejected() { return fromP() + fromQ(); }\n",
        "direct.ts": "import { target } from './defA';\nexport function accepted() { return target(); }\n",
      });
      for (const order of [
        [files["p.ts"]!, files["q.ts"]!],
        [files["q.ts"]!, files["p.ts"]!],
      ]) {
        const index = await buildProjectIndexFromFiles(
          root,
          [...order, files["defA.ts"]!, files["defB.ts"]!, files["consumer.ts"]!, files["direct.ts"]!],
          { cache: "off" },
        );
        for (const file of order) expect(resolveExport(index, file, "target")).toBeNull();
        for (const token of ["fromP", "fromQ"]) {
          const goto = await goToDefinition(index, {
            file: files["consumer.ts"]!,
            line: 3,
            column: tokenColumn("export function rejected() { return fromP() + fromQ(); }", token),
          });
          expect(goto.status).toBe("not_found");
        }
        for (const name of ["defA.ts", "defB.ts"]) {
          const references = await indexer.findReferences(index, { file: files[name]!, line: 1, column: 17 });
          expect(references.status).toBe("ok");
          expect(consumerSites(references, files["consumer.ts"]!)).toEqual([]);
          expect(consumerSites(references, files["direct.ts"]!)).toEqual(name === "defA.ts" ? [1, 2] : []);
        }
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("answers the same for every module order of the same cycle", async () => {
    // The whole project is small enough to try every permutation, which is what a caller cannot do
    // when discovery happens to return one order. Every order must give the identical answer.
    const project = await indexCycle("cg-cycle-permutations-", ["a", "b", "consumer", "def"]);
    try {
      const names: CycleName[] = ["a", "b", "consumer", "def"];
      const answers = new Map<string, string[]>();
      const walk = async (prefix: CycleName[], rest: CycleName[]): Promise<void> => {
        if (!rest.length) {
          const index = await buildProjectIndexFromFiles(project.root, prefix.map(project.fileOf), {
            cache: "off",
          });
          const result = await indexer.findReferences(index, {
            file: project.fileOf("def"),
            line: 1,
            column: targetColumn("def"),
          });
          const signature = `${consumerSites(result, project.fileOf("consumer")).join(",")}|${result.status === "ok" ? result.referenceCoverage.state : result.status}`;
          const orders = answers.get(signature) ?? [];
          orders.push(prefix.join(","));
          answers.set(signature, orders);
          return;
        }
        for (const [position, name] of rest.entries()) {
          await walk([...prefix, name], [...rest.slice(0, position), ...rest.slice(position + 1)]);
        }
      };
      await walk([], names);
      expect([...answers.keys()]).toEqual(["1,2|complete"]);
      expect(answers.get("1,2|complete")).toHaveLength(24);
    } finally {
      await fsp.rm(project.root, { recursive: true, force: true });
    }
  });

  it("bounds each resolver walk in a fully indexed dense cycle and reuses its root answer", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cycle-dense-"));
    try {
      const moduleCount = 7;
      const sources: Record<string, string> = {
        "def.ts": CYCLE_SOURCES.def,
        "consumer.ts": "import { target } from './m0';\nexport function use() { return target(); }\n",
      };
      for (let from = 0; from < moduleCount; from += 1) {
        const exports: string[] = [];
        for (let to = 0; to < moduleCount; to += 1) {
          if (from !== to) exports.push(`export * from './m${to}';`);
        }
        if (from === moduleCount - 1) exports.push("export * from './def';");
        sources[`m${from}.ts`] = `${exports.join("\n")}\n`;
      }
      const files = await writeFixtureFiles(root, sources);
      const index = await buildProjectIndexFromFiles(root, Object.values(files), { cache: "off" });
      expect(index.byFile.size).toBe(moduleCount + 2);
      for (const [name, file] of Object.entries(files)) {
        const module = index.byFile.get(fileIdentityKey(file));
        expect(module?.nativeOutcome, name).toBe("used");
        if (!name.startsWith("m")) continue;
        const starExports = module?.exports.filter((entry) => entry.type === "exportStar") ?? [];
        const expectedStars = name === `m${moduleCount - 1}.ts` ? moduleCount : moduleCount - 1;
        expect(starExports, name).toHaveLength(expectedStars);
      }
      index.exportCache.clear();
      const visits = vi.spyOn(index.byFile, "get");
      try {
        const target = resolveExport(index, files["m0.ts"]!, "target");
        expect(target?.kind).toBe("resolved");
        if (target?.kind === "resolved") expect(target.def.file).toBe(files["def.ts"]);
        // One initial visit, each directed cycle edge, and the edge to the definition.
        const coldVisits = visits.mock.calls.length;
        expect(coldVisits).toBe(2 + moduleCount * (moduleCount - 1));
        for (let repeat = 0; repeat < 3; repeat += 1) {
          const repeated = resolveExport(index, files["m0.ts"]!, "target");
          expect(repeated?.kind).toBe("resolved");
          if (repeated?.kind === "resolved") expect(repeated.def.file).toBe(files["def.ts"]);
        }
        expect(visits.mock.calls.length - coldVisits).toBe(3);
      } finally {
        visits.mockRestore();
      }
      const references = await indexer.findReferences(index, {
        file: files["def.ts"]!,
        line: 1,
        column: targetColumn("def"),
      });
      expect(references.status).toBe("ok");
      expect(consumerSites(references, files["consumer.ts"]!)).toEqual([1, 2]);
      if (references.status === "ok") {
        expect(references.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: Python module-level use before a later local declaration", () => {
  // The import binds `helper` first, so the module-level call on line 2 names the imported
  // function. The local `def` on line 5 replaces that binding, so only the deferred call inside
  // `run` names the local. Each declaration is the other's same-name decoy.
  const lines = [
    "from other import helper",
    "print(helper())",
    "def run():",
    "    return helper()",
    "def helper():",
    "    return 3",
    "",
  ];
  const mainSource = lines.join("\n");
  const otherSource = "def helper():\n    return 2\n";

  it("attributes the module-level call to the import and keeps it off the later local declaration", async () => {
    useTypeScriptEngine("a Python name read before its binding");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-later-local-refs-"));
    const mainFile = path.join(root, "main.py").replace(/\\/g, "/");
    const otherFile = path.join(root, "other.py").replace(/\\/g, "/");
    try {
      await fsp.writeFile(mainFile, mainSource, "utf8");
      await fsp.writeFile(otherFile, otherSource, "utf8");
      const index = await createTestIndexFromFiles(root, [mainFile, otherFile]);

      const imported = await testFindReferences(index, otherFile, 1, tokenColumn("def helper():", "helper"), [
        { file: otherFile, line: 1, column: tokenColumn("def helper():", "helper") },
        { file: mainFile, line: 1, column: tokenColumn(lines[0]!, "helper") },
        { file: mainFile, line: 2, column: tokenColumn(lines[1]!, "helper") },
      ]);
      expect(imported.status === "ok" ? imported.referenceCoverage?.state : undefined).toBe("complete");
      const importedSites = imported.status === "ok" ? imported.references.map((ref) => ref.range.start.line) : [];
      expect(importedSites).not.toContain(4);
      expect(importedSites).not.toContain(5);

      const localColumn = tokenColumn(lines[4]!, "helper");
      const local = await testFindReferences(index, mainFile, 5, localColumn, [
        { file: mainFile, line: 4, column: tokenColumn(lines[3]!, "helper") },
        { file: mainFile, line: 5, column: localColumn },
      ]);
      expect(local.status === "ok" ? local.referenceCoverage?.state : undefined).toBe("complete");
      const localSites = local.status === "ok" ? local.references.map((ref) => ref.range.start.line) : [];
      expect(localSites).not.toContain(2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("removed duplicate declaration references", () => {
  it.each(DUPLICATE_DECLARATION_CASES)(
    "finds the importer's $languageId uses after the $declarer duplicate is removed by $mutation, and excludes decoys",
    async ({ fixture, mutation, declarer }) => {
      await withDuplicateDeclarations(fixture, { cache: "disk", mutation, declarer }, async (project) => {
        const {
          removed,
          removedCold,
          restored,
          restoredCold,
          declaration,
          consumer,
          decoy,
          unrelated,
          first,
          survivor,
        } = project;
        const usesConsumer = (result: FindReferencesResult): boolean =>
          result.status === "ok" &&
          result.references.some(
            (reference) =>
              fileIdentityKey(reference.file) === fileIdentityKey(consumer) &&
              reference.range.start.line === fixture.useLine,
          );
        const usesExcluded = (result: FindReferencesResult): boolean =>
          result.status === "ok" &&
          result.references.some(
            (reference) =>
              fileIdentityKey(reference.file) === fileIdentityKey(decoy) ||
              fileIdentityKey(reference.file) === fileIdentityKey(unrelated),
          );
        const afterRemoval = await findReferences(removed, declaration);
        expect(afterRemoval).toEqual(await findReferences(removedCold, declaration));
        expect(afterRemoval.status).toBe("ok");
        expect(usesConsumer(afterRemoval)).toBe(true);
        expect(usesExcluded(afterRemoval)).toBe(false);

        // Restoring the duplicate makes the name ambiguous, so the survivor loses the importer's use. PHP binds
        // the first declaring file, which is the survivor only when the second duplicate was edited.
        const afterRestore = await findReferences(restored, declaration);
        expect(afterRestore).toEqual(await findReferences(restoredCold, declaration));
        const importerStillBindsSurvivor = fixture.duplicatedTarget === "first" && survivor === first;
        expect(usesConsumer(afterRestore)).toBe(importerStillBindsSurvivor);
        expect(usesExcluded(afterRestore)).toBe(false);
      });
    },
  );
});

describe("restored declaration import references", () => {
  it.each(RESTORED_DECLARATION_FIXTURES)(
    "finds the restored $languageId importer's uses and excludes decoys",
    async (fixture) => {
      useTypeScriptEngine("the package of a Java or Kotlin file", /\bkotlin\b/);
      await withRestoredDeclarationImport(fixture, "disk", async (project) => {
        const { restored, cold, declaration, consumer, decoy, unrelated, root } = project;
        const actual = await findReferences(restored, declaration);
        const expected = await findReferences(cold, declaration);
        expect(actual).toEqual(expected);
        expect(actual.status).toBe("ok");
        if (actual.status !== "ok") throw new Error("expected references to the restored declaration");
        if ("doubt" in fixture) {
          expectReferenceDoubt(actual.referenceCoverage, root, `extra/Unrelated.${fixture.extension}:${fixture.doubt}`);
        } else {
          expect(actual.referenceCoverage).toEqual({
            scope: "indexed_candidates",
            state: "partial",
            reasons: ["strategy_unavailable"],
          });
        }
        expect(
          actual.references.some(
            (reference) =>
              fileIdentityKey(reference.file) === fileIdentityKey(consumer) &&
              reference.range.start.line === fixture.useLine,
          ),
        ).toBe(true);
        expect(
          actual.references.some(
            (reference) =>
              fileIdentityKey(reference.file) === fileIdentityKey(decoy) ||
              fileIdentityKey(reference.file) === fileIdentityKey(unrelated),
          ),
        ).toBe(false);
      });
    },
  );
});
describe("Find References: Kotlin default-package imports", () => {
  it("includes class and aliased function uses and excludes named-package decoys", async () => {
    useTypeScriptEngine("a member of a known Java or Kotlin value");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-default-refs-"));
    try {
      const files = await writeFixtureFiles(root, KOTLIN_DEFAULT_PACKAGE_SOURCES);
      const index = await createTestIndexFromFiles(root, Object.values(files));
      for (const [name, declaration, useLines] of [
        ["DefaultThing", 1, [2, 5, 7]],
        ["defaultFn", 2, [3, 3, 6]],
      ] as const) {
        for (const [file, line, expected] of [
          ["Default.kt", declaration, useLines],
          ["Named.kt", declaration + 1, []],
        ] as const) {
          const lines = KOTLIN_DEFAULT_PACKAGE_SOURCES[file].split("\n");
          const result = await findReferences(index, {
            file: files[file]!,
            line,
            column: columnInLines(lines, line, name),
          });
          expect(result.status).toBe("ok");
          if (result.status !== "ok") throw new Error("Expected default-package reference result");
          if (name === "DefaultThing") expectReferenceDoubt(result.referenceCoverage, root, "PackageDecoy.kt:1:9");
          else expect(result.referenceCoverage.state).toBe("complete");
          expect(
            result.references
              .filter((ref) => ref.file === files["app/Use.kt"])
              .map((ref) => ref.range.start.line)
              .sort(),
          ).toEqual([...expected]);
        }
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
describe("Find References: qualified types beside imports", () => {
  it.each(QUALIFIED_TYPE_CASES)("separates $language qualified uses from the imported decoy", async (row) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-${row.language}-qualified-refs-`));
    try {
      const sources: Readonly<Record<string, string>> = row.sources;
      const files = await writeFixtureFiles(root, sources);
      const index = await createTestIndexFromFiles(root, Object.values(files));
      const importedLines = row.language === "csharp" ? [row.bareLine] : [2, row.bareLine];
      if (row.language === "kotlin") importedLines.push(6);
      if (row.language === "csharp") importedLines.push(5);
      const qualifiedLines: number[] = row.qualifiedStatus === "ok" ? [row.qualifiedLine] : [];
      if (row.language === "kotlin") qualifiedLines.push(7);
      for (const [target, expectedLines] of [
        [row.imported, importedLines],
        [row.qualified, qualifiedLines],
      ] as const) {
        const lines = sources[target]!.split("\n");
        const result = await findReferences(index, {
          file: files[target]!,
          line: row.declarationLine,
          column: columnInLines(lines, row.declarationLine, "Widget"),
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected qualified-type reference result");
        expect(result.referenceCoverage.state).toBe(row.coverage);
        expect(
          result.references
            .filter((ref) => ref.file === files[row.consumer])
            .map((ref) => ref.range.start.line)
            .sort(),
        ).toEqual(expectedLines);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Find References: JVM package and nested type identities", () => {
  it.each(JVM_QUALIFIED_REVIEW_CASES)("keeps $language qualified targets and same-name imports apart", async (row) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-${row.language}-qualified-review-refs-`));
    try {
      const sources: Readonly<Record<string, string>> = row.sources;
      const files = await writeFixtureFiles(root, sources);
      const index = await createTestIndexFromFiles(root, Object.values(files));
      const otherSites = row.language === "java" ? [5, 9, 9] : [5, 9];
      for (const [target, line, name, expected] of [
        [row.imported, 2, "Widget", [2, 6, 10]],
        [row.other, 2, "Widget", otherSites],
        [row.nested, row.nestedLine, "Inner", [7, 8]],
        [row.otherNested, row.otherNestedLine, "Inner", []],
      ] as const) {
        const lines = sources[target]!.split("\n");
        const result = await findReferences(index, {
          file: files[target]!,
          line,
          column: columnInLines(lines, line, name),
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected qualified JVM references");
        expect(result.referenceCoverage.state).toBe("complete");
        expect(
          result.references
            .filter((ref) => ref.file === files[row.consumer])
            .map((ref) => ref.range.start.line)
            .sort((left, right) => left - right),
        ).toEqual(expected);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  it.each(JVM_QUALIFIED_REVIEW_CASES)("marks unproven $language type qualifiers partial", async (row) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-${row.language}-unknown-qualified-`));
    try {
      const sources: Readonly<Record<string, string>> = row.sources;
      const consumer =
        row.language === "kotlin"
          ? "package app\nimport lib.Widget\nfun uncertain(value: unknown.Widget) {}\n"
          : "package app;\nimport lib.Widget;\nclass Use { void uncertain(unknown.Widget value) {} }\n";
      const files = await writeFixtureFiles(root, { [row.imported]: sources[row.imported]!, [row.consumer]: consumer });
      const index = await createTestIndexFromFiles(root, Object.values(files));
      const result = await goToDefinition(index, {
        file: files[row.consumer]!,
        line: 3,
        column: consumer.split("\n")[2]!.indexOf("Widget") + 1,
      });
      expect(result.status).toBe("not_found");
      const targetLines = sources[row.imported]!.split("\n");
      const references = await findReferences(index, {
        file: files[row.imported]!,
        line: 2,
        column: columnInLines(targetLines, 2, "Widget"),
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected imported declaration references");
      expect(references.referenceCoverage.state).toBe("partial");
      expect(references.references.some((ref) => ref.file === files[row.consumer] && ref.range.start.line === 3)).toBe(
        false,
      );
      const graph = await buildSymbolGraphDetailed(index);
      expect(
        graph.edges.some(
          (edge) =>
            graph.nodes.get(edge.from)?.name === "uncertain" && graph.nodes.get(edge.to)?.file === files[row.imported],
        ),
      ).toBe(false);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  it.each(JVM_QUALIFIED_REVIEW_CASES)("leaves ambiguous $language package paths unresolved", async (row) => {
    useTypeScriptEngine("a receiver in Kotlin");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-${row.language}-ambiguous-qualified-`));
    try {
      const sources: Readonly<Record<string, string>> = row.sources;
      const extension = row.language === "java" ? "java" : "kt";
      const conflict =
        row.language === "java" ? "package lib.Outer;\npublic class Inner {}\n" : "package lib.Outer\nclass Inner\n";
      const files = await writeFixtureFiles(root, {
        ...sources,
        [`conflict/one/Inner.${extension}`]: conflict,
        [`conflict/two/Inner.${extension}`]: conflict,
      });
      const index = await createTestIndexFromFiles(root, Object.values(files));
      const consumerLines = sources[row.consumer]!.split("\n");
      const result = await goToDefinition(index, {
        file: files[row.consumer]!,
        line: 8,
        column: columnInLines(consumerLines, 8, "Inner"),
      });
      expect(result.status).toBe("not_found");
      const declarationLines = sources[row.nested]!.split("\n");
      const references = await findReferences(index, {
        file: files[row.nested]!,
        line: row.nestedLine,
        column: columnInLines(declarationLines, row.nestedLine, "Inner"),
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected nested declaration references");
      expect(references.referenceCoverage.state).toBe("partial");
      const sites = references.references
        .filter((ref) => ref.file === files[row.consumer])
        .map((ref) => ref.range.start.line);
      expect(sites).toContain(7);
      expect(sites).not.toContain(8);
      const graph = await buildSymbolGraphDetailed(index);
      expect(
        graph.edges.some(
          (edge) => graph.nodes.get(edge.from)?.name === "d" && graph.nodes.get(edge.to)?.name === "Inner",
        ),
      ).toBe(false);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

it.each(JVM_VALUE_SHADOW_CASES)("finds $language qualified type references past value bindings", async (row) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-jvm-value-shadow-refs-"));
  try {
    const files = await writeFixtureFiles(root, row.sources);
    const index = await createTestIndexFromFiles(root, Object.values(files));
    for (const [target, count] of [
      [row.target, row.language === "java" ? 2 : 1],
      [row.decoy, 0],
    ] as const) {
      const sources: Readonly<Record<string, string>> = row.sources;
      const lines = sources[target]!.split("\n");
      const result = await findReferences(index, {
        file: files[target]!,
        line: 2,
        column: columnInLines(lines, 2, "Widget"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected type references");
      expect(result.references.filter((ref) => ref.file === files[row.consumer])).toHaveLength(count);
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
describe("Find References: C# qualified receiver types", () => {
  it.each(CSHARP_QUALIFIED_RECEIVER_TYPES)("keeps %s calls separate from the namespace decoy", async (type) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-qualified-receiver-refs-"));
    try {
      const fixture = csharpQualifiedReceiverFixture(type);
      const files = await writeFixtureFiles(root, fixture.files);
      const index = await createTestIndexFromFiles(root, Object.values(files));
      for (const file of ["Value.cs", "Other.cs"] as const) {
        const result = await findReferences(index, {
          file: files[file]!,
          line: 1,
          column: fixture.files[file].indexOf("Run") + 1,
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected qualified receiver references");
        expect(result.referenceCoverage.state).toBe("complete");
        const expected = file === "Value.cs" ? fixture.calls : [fixture.decoyCall];
        expect(
          result.references.filter((site) => site.file === files["Use.cs"]).map((site) => site.range.start.line),
        ).toEqual(expected);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each(CSHARP_NEARER_RECEIVER_CASES)(
    "excludes $scope-rooted $root calls from the global decoy",
    async ({ root, scope }) => {
      const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-nearer-receiver-refs-"));
      try {
        const fixture = csharpNearerReceiverFixture(root, scope);
        const files = await writeFixtureFiles(dir, fixture.files);
        const index = await createTestIndexFromFiles(dir, Object.values(files));
        const result = await findReferences(index, {
          file: files["Global.cs"]!,
          line: 1,
          column: fixture.files["Global.cs"].indexOf("Run") + 1,
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected nearer receiver decoy references");
        expect(result.referenceCoverage.state).toBe(fixture.target ? "complete" : "partial");
        expect(
          result.references.filter((site) => site.file === files["Use.cs"]).map((site) => site.range.start.line),
        ).toEqual([fixture.globalCall]);
      } finally {
        await fsp.rm(dir, { recursive: true, force: true });
      }
    },
  );
});
describe("Find References: C# lowercase and keyword-verbatim aliases", () => {
  it.each(CSHARP_ALIAS_CALL_SPELLINGS)("keeps %s alias references separate from value receivers", async (alias) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-lowercase-alias-refs-"));
    try {
      const fixture = csharpAliasCallFixture(alias);
      const files = await writeFixtureFiles(root, fixture.files);
      const index = await createTestIndexFromFiles(root, Object.values(files));
      for (const file of ["Target.cs", "Decoy.cs"] as const) {
        const result = await findReferences(index, {
          file: files[file]!,
          line: 1,
          column: fixture.files[file].indexOf("Run") + 1,
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected alias call references");
        expect(result.referenceCoverage.state).toBe("complete");
        expect(
          result.references.filter((site) => site.file === files["Use.cs"]).map((site) => site.range.start.line),
        ).toEqual(fixture.sites.filter((site) => site.target === file).map((site) => site.line));
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each(CSHARP_GENERIC_ALIAS_CASES)(
    "keeps alias $alias references partial beside $scope parameter $parameter",
    async ({ alias, parameter, scope }) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-generic-alias-refs-"));
      try {
        const fixture = csharpGenericAliasReceiverFixture(alias, parameter, scope);
        const files = await writeFixtureFiles(root, fixture.files);
        const index = await createTestIndexFromFiles(root, Object.values(files));
        for (const file of ["Target.cs", "Decoy.cs"] as const) {
          const result = await findReferences(index, {
            file: files[file]!,
            line: 1,
            column: fixture.files[file].indexOf("Run") + 1,
          });
          expect(result.status).toBe("ok");
          if (result.status !== "ok") throw new Error("Expected generic alias references");
          expect(result.referenceCoverage.state).toBe("partial");
          expect(
            result.references.filter((site) => site.file === files["Use.cs"]).map((site) => site.range.start.line),
          ).toEqual(file === "Target.cs" ? [fixture.restoredCall] : []);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );
});
describe("PHP path-fallback import references", () => {
  for (const mapping of PHP_PATH_MAPPINGS) {
    it.each(PHP_PATH_IMPORT_FORMS.filter((form) => form.name === form.role))(
      `excludes namespace decoys after a ${mapping} $name declaration is renamed`,
      async (form) => {
        const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-path-refs-"));
        try {
          const fixture = phpPathFallbackFixture(mapping, form);
          const files = await writeFixtureFiles(root, { ...fixture.files, [fixture.owner]: fixture.missingSource });
          const owner = files[fixture.owner]!;
          const consumer = files["Use.php"]!;
          const column = fixture.form.declaration.indexOf("Gadget") + 1;
          const missing = await createTestIndexFromFiles(root, Object.values(files));
          expect(missing.byFile.get(fileIdentityKey(consumer))?.imports[0]?.resolved).toEqual({
            external: "App\\Gadget",
          });
          const decoyReferences = await findReferences(missing, { file: files["Decoy.php"]!, line: 3, column });
          expect(decoyReferences.status).toBe("ok");
          if (decoyReferences.status !== "ok") throw new Error("Expected references for PHP namespace decoy");
          expect(
            decoyReferences.references.some((site) => fileIdentityKey(site.file) === fileIdentityKey(consumer)),
          ).toBe(false);
          await fsp.writeFile(owner, fixture.ownerSource, "utf8");
          const restored = await createTestIndexFromFiles(root, Object.values(files));
          const result = await findReferences(restored, { file: owner, line: 3, column });
          expect(result.status).toBe("ok");
          if (result.status !== "ok") throw new Error("Expected restored PHP import references");
          expect(result.referenceCoverage.state).toBe("complete");
          expect(
            result.references
              .filter((site) => fileIdentityKey(site.file) === fileIdentityKey(consumer))
              .map((site) => site.range.start.line),
          ).toEqual([3, 4]);
          expect(
            result.references.some((site) => fileIdentityKey(site.file) === fileIdentityKey(files["Decoy.php"]!)),
          ).toBe(false);
        } finally {
          await fsp.rm(root, { recursive: true, force: true });
        }
      },
    );
  }
});

import { INTERFACE_MEMBER_FIXTURES, expectInterfaceMemberReferences } from "./helpers/interface-member-fixture.js";

describe("references to members inherited through a child interface", () => {
  it.each(INTERFACE_MEMBER_FIXTURES)(
    "includes the child-interface call of a $language parent member and excludes a same-named decoy",
    async (fixture) => {
      await expectInterfaceMemberReferences(fixture);
    },
  );
});

describe("references to a Kotlin base member called through a class with only secondary constructors", () => {
  it("includes every super call, complete, and excludes a same-named decoy base", async () => {
    await expectKotlinSecondaryConstructorSuperReferences();
  });
});

it("keeps Python signature references on the enclosing declarations, not the same-named parameters", async () => {
  useTypeScriptEngine("a Python list that needs no doubt");
  await withBatch3Fixture("cg-python-signature-refs-", PYTHON_SIGNATURE_SOURCES, async (fixture) => {
    await expectPythonSignatureReferences(fixture, await buildProjectIndex(fixture.root, { cache: "off" }));
  });
});

it("finds Python typed attribute calls without including the same-named method", expectPythonAttributeReferences);

describe("Python packaged source root references", () => {
  it("collects calls through a re-export and a dotted import without claiming a nested project's call", async () => {
    useTypeScriptEngine("the name of a Python module");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-src-refs-"));
    try {
      await writeFixtureFiles(root, { ...PYTHON_SRC_LAYOUT_FILES, ...PYTHON_SRC_INSIDE_FILES });
      const index = await buildProjectIndex(root, { cache: "off" });
      const refs = await findReferences(index, await requestAt(root, PYTHON_SRC_DECLARATION));
      expect(refs.status).toBe("ok");
      if (refs.status !== "ok") throw new Error("Missing references for the packaged declaration");
      const sites = refs.references.map((ref) => siteOf(root, ref.file, ref.range));
      for (const site of [PYTHON_SRC_USE, PYTHON_SRC_DIRECT, ...PYTHON_SRC_INSIDE_USES]) {
        const { column } = await requestAt(root, site);
        expect(sites).toContain(`${site.file}:${site.line}:${column}`);
      }
      const decoy = await findReferences(
        index,
        await requestAt(root, { ...PYTHON_SRC_DECLARATION, file: "src/widget/widget.py" }),
      );
      expect(decoy.status).toBe("ok");
      if (decoy.status !== "ok") throw new Error("Missing source-root decoy");
      expect(decoy.references.map((ref) => siteOf(root, ref.file, ref.range))).toEqual(["src/widget/widget.py:1:5"]);
      expect(sites).not.toContainEqual(expect.stringContaining(PYTHON_SRC_NESTED.file));
      expectReferenceDoubt(refs.referenceCoverage, root, "examples/tutorial/run.py:1:20");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps outside uses incomplete for both indexed candidates of a conflicting import", async () => {
    useTypeScriptEngine("a Python project in another one");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-src-conflicting-references-"));
    try {
      await writeFixtureFiles(root, {
        ...PYTHON_SRC_LAYOUT_FILES,
        "widget/__init__.py": "from .core import invoke as invoke\n",
        "widget/core.py": "def invoke():\n    return 3\n",
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const file of [PYTHON_SRC_DECLARATION.file, "widget/core.py"]) {
        const result = await findReferences(index, await requestAt(root, { ...PYTHON_SRC_DECLARATION, file }));
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Missing conflict candidate");
        expect(result.referenceCoverage).toMatchObject({
          state: "partial",
          reasons: ["unresolved_import"],
          affectedFiles: [expect.stringContaining("/tests/use.py")],
        });
        expect(result.references.map((ref) => siteOf(root, ref.file, ref.range))).not.toContain("tests/use.py:4:30");
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("qualified reopening and dotted import references", () => {
  it("retains lazy package attributes and the proven Ruby and Python targets without decoys", async () => {
    useTypeScriptEngine("the name of a Python module");
    const ruby = QUALIFIED_BASE_FIXTURES.find((fixture) => fixture.language === "Ruby");
    if (!ruby) throw new Error("Missing Ruby qualified base fixture");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-qualified-binding-refs-"));
    try {
      await writeFixtureFiles(root, PYTHON_DOTTED_IMPORT_FILES);
      await writeFixtureFiles(root, ruby.files);
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const [files, definition, included, excluded] of [
        [
          PYTHON_DOTTED_IMPORT_FILES,
          { file: "pkg/__init__.py", marker: "def sub", offset: 4 },
          ["lazy.py", 5],
          ["lazy.py", 8],
        ],
        [
          PYTHON_DOTTED_IMPORT_FILES,
          { file: "other/sub.py", marker: "helper" },
          ["use_rebound.py", 9],
          ["use_rebound.py", 12],
        ],
        [
          PYTHON_DOTTED_IMPORT_FILES,
          { file: "use_self/selfimp.py", marker: "def target", offset: 4 },
          ["use_self/selfimp.py", 7],
          ["use_self/selfimp.py", 10],
        ],
        [
          PYTHON_DOTTED_IMPORT_FILES,
          { file: "use_self/selfimp.py", marker: "def target", offset: 4 },
          ["use_self/selfimp.py", 8],
          ["use_self/selfimp.py", 10],
        ],
        [ruby.files, { file: "reopen_real.rb", marker: "Base" }, ["reopen_use.rb", 5], ["reopen_lexical_use.rb", 5]],
        [ruby.files, { file: "parent.rb", marker: "Parent" }, ["child.rb", 3], ["child.rb", 13]],
        [ruby.files, { file: "global.rb", marker: "Parent" }, ["child.rb", 13], ["child.rb", 3]],
      ] as const) {
        const result = await findReferences(index, {
          file: path.join(root, definition.file),
          ...positionOf(files, definition),
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error(`Missing references for ${definition.file}`);
        const locations = result.references.map((ref) => `${fileIdentityKey(ref.file)}:${ref.range.start.line}`);
        expect(locations).toContain(`${fileIdentityKey(path.join(root, included[0]))}:${included[1]}`);
        expect(locations).not.toContain(`${fileIdentityKey(path.join(root, excluded[0]))}:${excluded[1]}`);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

it("finds C# global-using references without counting nearer declarations or other projects", async () => {
  await withCsharpGlobalUsingFixture(async ({ root, files }) => {
    await expectCsharpGlobalUsingReferences(await buildProjectIndex(root, { cache: "off" }), files);
  });
});

import {
  expectPhpTraitCompositionReferences,
  withPhpTraitComposition,
} from "./helpers/php-trait-composition-fixture.js";

it("keeps PHP trait-body requirements and composed-member references separate from inherited decoys", async () => {
  await withPhpTraitComposition(async (index, files, root) => {
    await expectPhpTraitCompositionReferences(index, files, root);
  });
});

describe("Swift contextual references", () => {
  it("keeps differently labeled overloads separate", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-swift-accuracy-refs-"));
    try {
      const paths = await writeFixtureFiles(root, SWIFT_ACCURACY_SOURCES);
      await expectSwiftAccuracyReferences(await buildProjectIndex(root, { cache: "off" }), paths);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  it("lists a protocol property requirement's protocol-typed uses apart from its witness and a decoy", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-swift-requirement-refs-"));
    try {
      const paths = await writeFixtureFiles(root, SWIFT_REQUIREMENT_SOURCES);
      await expectSwiftRequirementReferences(await buildProjectIndex(root, { cache: "off" }), paths);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Swift and Java reference coverage", () => {
  it("ignores unrelated rejected Swift calls while retaining partial Swift overload coverage", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-swift-java-coverage-"));
    const java = "class Box { int target(int x) { return x; } int use() { return target(1); } }\n";
    const rejected = "class Other { func target(_ x: Int) -> Int { x }; func use() -> Int { self.target(1, 2) } }\n";
    const swift = [
      "struct Choices {",
      "  func target(_ value: Int) -> Int { value }",
      "  func target(_ value: String) -> Int { value.count }",
      "  func run(_ value: Int) -> Int { target(value) }",
      "}",
    ];
    try {
      const paths = await writeFixtureFiles(root, {
        "Box.java": java,
        "Other.swift": rejected,
        "Choices.swift": `${swift.join("\n")}\n`,
      });
      for (let pass = 0; pass < 2; pass += 1) {
        clearMemoryCache();
        const index = await buildProjectIndex(root, { cache: "disk", threads: 1 });
        for (const module of index.byFile.values()) expect(module.nativeOutcome).toBe("used");
        const javaReferences = await findReferences(index, { file: paths["Box.java"]!, line: 1, column: 17 });
        expect(javaReferences.status).toBe("ok");
        if (javaReferences.status !== "ok") throw new Error("Missing Java references");
        expect(javaReferences.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
        expect(javaReferences.references.map((reference) => [reference.file, reference.range.start.column])).toEqual([
          [paths["Box.java"], 17],
          [paths["Box.java"], 64],
        ]);

        const swiftReferences = await findReferences(index, {
          file: paths["Choices.swift"]!,
          line: 2,
          column: columnInLines(swift, 2, "target"),
        });
        expect(swiftReferences.status).toBe("ok");
        if (swiftReferences.status !== "ok") throw new Error("Missing Swift references");
        expect(swiftReferences.referenceCoverage.state).toBe("partial");
        expect(swiftReferences.referenceCoverage.reasons).toContain("strategy_unavailable");
        expect(swiftReferences.referenceCoverage.affectedFiles).toContain(paths["Choices.swift"]);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Ruby member names, generated accessors, and writer calls", () => {
  it("lists the exact sites of ? and ! names, attr_* accessors, and writers beside same-named decoys", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ruby-members-references-"));
    try {
      const paths = await writeFixtureFiles(root, RUBY_MEMBER_SOURCES);
      const index = await createTestIndexFromFiles(root, Object.values(paths));
      await expectRubyMemberReferences(index, paths);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Ruby generated methods outside their own class", () => {
  it("lists only the sites inside the owner, wrapped attr macros and nested calls included, and reports the coverage a same-shaped def does", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ruby-scope-references-"));
    try {
      const paths = await writeFixtureFiles(root, RUBY_SCOPE_SOURCES);
      const index = await createTestIndexFromFiles(root, Object.values(paths));
      await expectRubyScopeReferences(index, paths);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Ruby suffixed names used from a file that does not require the declaring file", () => {
  it("includes ?, !, and = calls but not the plain name", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ruby-suffix-references-"));
    try {
      const paths = await writeFixtureFiles(root, RUBY_SUFFIX_SOURCES);
      await expectRubySuffixCoverage(await buildProjectIndex(root, { cache: "off" }), paths);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
