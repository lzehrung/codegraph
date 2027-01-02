import {
  MEMBER_SELECTOR_FIXTURES,
  RUST_QUALIFIED_ITEM_FIXTURE,
  RUST_NAMESPACE_COLLISION_FIXTURE,
  RUST_RETURN_RECORD_FIXTURE,
  expectRustQualifiedItemGoto,
  expectMemberSelectorGoto,
  RUST_SELECTOR_NAMESPACE_SOURCES,
  expectRustSelectorNamespace,
  withMemberSelectorFixture,
} from "./helpers/member-selector-fixture.js";
import { TERRAFORM_DEPENDENCY } from "./helpers/terraform-dependency-fixture.js";
import { byEngine, byStylesheetEngine, useTypeScriptEngine } from "./helpers/engine.js";
import { expectRustSuperGoto, RUST_PARENT_PATHS, rustSuperSources } from "./helpers/rust-super-import-fixture.js";
import {
  RUST_BLOCK_PARENT_GLOB_SOURCES,
  RUST_INLINE_IMPORT_SOURCES,
  RUST_SCOPED_TYPE_SOURCES,
} from "./helpers/rust-inline-module-fixture.js";
import {
  expectKeywordArgumentGoto,
  KEYWORD_ARGUMENT_FIXTURES,
  withKeywordArgumentProject,
} from "./helpers/keyword-argument-fixture.js";
import {
  expectTypeScriptSplitMethods,
  typescriptSplitMethodSources,
} from "./helpers/typescript-split-method-fixture.js";
import {
  TYPESCRIPT_MEMBER_CALL_CASES,
  TYPESCRIPT_MEMBER_CALL_SOURCES,
} from "./helpers/typescript-member-calls-fixture.js";
import {
  PARAMETER_PROPERTY,
  PARAMETER_PROPERTY_CALLS,
  PARAMETER_PROPERTY_SOURCES,
  PARAMETER_PROPERTY_USES,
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
  expectCsharpGlobalUsingNavigation,
  withCsharpGlobalUsingFixture,
} from "./helpers/csharp-global-using-fixture.js";
import {
  PYTHON_DECORATED_CASES,
  PYTHON_DECORATED_LOCAL_READS,
  PYTHON_DECORATED_SOURCES,
} from "./helpers/python-decorated-definition-fixture.js";
import {
  PYTHON_MODULE_EXPORT_CASES,
  PYTHON_MODULE_EXPORT_SOURCES,
  PYTHON_MODULE_REBIND_SOURCES,
  pythonModuleRebindSites,
} from "./helpers/python-module-export-fixture.js";
import {
  expectPythonPlainDeclaration,
  PYTHON_PLAIN_DECLARATION_CASES,
  PYTHON_PLAIN_DECLARATION_SOURCES,
} from "./helpers/python-plain-declaration-fixture.js";
import { expectPythonSignatureGoto, PYTHON_SIGNATURE_SOURCES } from "./helpers/python-signature-fixture.js";
import { expectPythonAttributeGoto } from "./helpers/python-attribute-fixture.js";
import { PYTHON_FORWARD_GOTOS, PYTHON_FORWARD_SOURCES } from "./helpers/python-forward-closure-fixture.js";
import { pythonConditionalClosure, PYTHON_CONDITIONAL_CLOSURES } from "./helpers/python-conditional-closure-fixture.js";
import { pythonReboundClosure } from "./helpers/python-rebound-closure-fixture.js";
import { describe, it, expect, vi } from "vitest";
import { GO_INTERFACE_METHOD_SOURCES, expectGoInterfaceMethodGoto } from "./helpers/go-interface-method-fixture.js";
import {
  GO_PROMOTED_CALL,
  GO_PROMOTED_METHOD,
  GO_PROMOTION_UNREADABLE_SOURCES,
} from "./helpers/go-promotion-readability-fixture.js";
import {
  expectRustWrittenReceiverGoto,
  withRustWrittenReceiverFixture,
} from "./helpers/rust-written-receiver-fixture.js";
import {
  CSHARP_BINDER_SOURCES,
  CSHARP_COLOR_COLOR_SOURCES,
  CSHARP_DESIGNATOR_SOURCES,
  CSHARP_HERITAGE_SOURCES,
  CSHARP_NAMED_ARGUMENT_SOURCES,
  CSHARP_PARTIAL_SOURCES,
  CSHARP_TWIN_NO_TREE_MARKER,
  CSHARP_TWIN_SOURCES,
  JAVA_BINDER_SOURCES,
  expectCsharpBinderForms,
  expectCsharpColorColorHeaders,
  expectCsharpDesignators,
  expectCsharpHeritageArguments,
  expectCsharpNamedArgumentsThroughEdits,
  expectCsharpPartialAndInheritedMembers,
  expectAttributeTwinThroughEdits,
  expectCsharpTwinRecordStructs,
  expectJavaBinderForms,
  expectPartialPartThroughEdits,
} from "./helpers/header-parameter-fixture.js";
import { failNativeTreeReconstructionFor } from "./helpers/native-tree.js";
import { __resetNativeTreeSitterBindingForTests } from "../src/native/tree-sitter-native.js";
import {
  CSHARP_ATTRIBUTE_SOURCES,
  CSHARP_RECORD_SOURCES,
  CSHARP_STATIC_RECEIVER_SOURCES,
  JAVA_RECORD_SOURCES,
  eachIndexMode,
  expectGoto,
  expectCsharpAttributeNames,
  expectCsharpRecordComponents,
  expectJavaRecordComponents,
  expectStaticReceiverEdges,
  placeOf,
  withBatch3Fixture,
} from "./helpers/csharp-java-batch3-fixture.js";
import { headerCallableFixture } from "./helpers/header-callable-fixture.js";
import { GO_PACKAGE_QUALIFIER_SOURCES, expectGoPackageQualifierGoto } from "./helpers/go-package-qualifier-fixture.js";
import { GO_TYPE_REFERENCE_SOURCES, expectGoResultTypeGoto } from "./helpers/go-type-reference-fixture.js";
import { GO_LITERAL_KEY_SOURCES, expectGoLiteralKeyGoto } from "./helpers/go-literal-key-fixture.js";
import {
  GO_BUILD_TAG_CALLABLE_SOURCES,
  expectGoBuildTagCallableGoto,
} from "./helpers/go-build-tag-callable-fixture.js";
import {
  GO_CROSS_PACKAGE_PROMOTION_SOURCES,
  expectGoCrossPackagePromotionGoto,
} from "./helpers/go-cross-package-promotion-fixture.js";
import { GO_RECEIVER_OWNER_SOURCES, expectGoReceiverOwnerGoto } from "./helpers/go-receiver-owner-fixture.js";
import { GO_WRITTEN_RECEIVER_SOURCES, expectGoWrittenReceiverGoto } from "./helpers/go-written-receiver-fixture.js";
import { cFamilyHeaders, elaboratedTagFixture } from "./helpers/c-family-elaborated-tags.js";
import {
  CSHARP_BATCH5_SOURCES,
  JAVA_BATCH5_SOURCES,
  expectCsharpBatch5,
  expectJavaBatch5,
} from "./helpers/csharp-java-batch5-fixture.js";
import { BATCH6_CASES, expectBatch6CacheTransitions } from "./helpers/csharp-java-swift-batch6-fixture.js";
import path from "node:path";
import os from "node:os";
import fsp from "node:fs/promises";
import {
  buildProjectIndex,
  buildProjectIndexFromFiles,
  buildSymbolGraphDetailed,
  goToDefinition,
  type ProjectIndex,
} from "../src/index.js";
import { JAVA_SUPPORT } from "../src/languages.js";
import { namedImportStageFor } from "../src/indexer/name-import-stages/index.js";
import { fileIdentityKey } from "../src/util/paths.js";
import { defNodeId } from "../src/graphs/symbol-graph.js";
import { clearTsconfigCache } from "../src/util/resolution/tsconfig.js";
import {
  createTestIndex,
  createTestIndexFromFiles,
  createTestIndexFromPath,
  testGoToDefinition,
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
  expectSwiftAccuracyGoto,
  expectSwiftRequirementGoto,
  SWIFT_ACCURACY_SOURCES,
  SWIFT_REQUIREMENT_SOURCES,
} from "./helpers/swift-accuracy-fixture.js";
import { JVM_PACKAGE_IMPORT_CASES, JVM_PACKAGE_IMPORT_SOURCES } from "./helpers/jvm-package-import-fixture.js";
import { expectKotlinSecondaryConstructorSuperCalls } from "./helpers/kotlin-secondary-constructor-fixture.js";
import { KOTLIN_DEFAULT_PACKAGE_SOURCES } from "./helpers/kotlin-default-package-fixture.js";
import {
  KOTLIN_EXTENSION_RECEIVER_LINES,
  KOTLIN_EXTENSION_RECEIVER_SOURCES,
} from "./helpers/kotlin-extension-receiver-fixture.js";
import {
  JVM_QUALIFIED_REVIEW_CASES,
  JVM_VALUE_SHADOW_CASES,
  QUALIFIED_TYPE_CASES,
} from "./helpers/qualified-type-import-fixture.js";
import {
  jvmIncompleteWildcardSources,
  JVM_INCOMPLETE_WILDCARD_CALLS,
  JVM_INCOMPLETE_WILDCARD_CALLABLE_REFERENCES,
  JVM_INCOMPLETE_WILDCARD_TYPES,
} from "./helpers/jvm-incomplete-wildcard-fixture.js";
import {
  CSHARP_ALIAS_TYPE_FORMS,
  csharpAliasTypeFixture,
  CSHARP_ALIAS_SHADOW_FILES,
  CSHARP_ALIAS_SHADOW_LINES,
  CSHARP_ALIAS_SHADOW_SITES,
} from "./helpers/csharp-alias-shadow-fixture.js";
import {
  CSHARP_INHERITED_ALIAS_CASES,
  CSHARP_INHERITED_ALIAS_CALL_CASES,
  CSHARP_INHERITED_TYPE_CASES,
} from "./helpers/csharp-inherited-alias-fixture.js";
import {
  expectInheritedAliasGoto,
  expectInheritedAliasName,
  expectInheritedAliasCallConsumers,
  expectInheritedTypeConsumers,
} from "./helpers/csharp-inherited-alias-assertions.js";
import { CSHARP_DOTTED_USING_CASES, expectDottedUsingGoto } from "./helpers/csharp-dotted-using-fixture.js";
import {
  CSHARP_INSTANTIATED_RECEIVER_SCOPES,
  csharpInstantiatedReceiverFixture,
  expectInstantiatedReceiverGoto,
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
import { RUBY_MEMBER_SOURCES, expectRubyMemberGoto } from "./helpers/ruby-member-names-fixture.js";
import { RUBY_SCOPE_SOURCES, expectRubyScopeGoto } from "./helpers/ruby-generated-scope-fixture.js";
import {
  PHP_PATH_IMPORT_FORMS,
  PHP_PATH_MAPPINGS,
  phpPathFallbackFixture,
} from "./helpers/php-path-fallback-fixture.js";
import { PHP_ACCURACY_LINES, PHP_ACCURACY_SOURCES } from "./helpers/php-accuracy-fixture.js";
import {
  PHP_NESTED_TRAIT_PROJECT,
  PHP_UNPROVEN_TRAIT_PROJECT,
  expectPhpNestedTraitGoto,
  withPhpNestedTraitProject,
} from "./helpers/php-nested-trait-fixture.js";
import {
  PHP_COMPETING_CONSTANT_FILES,
  PHP_CONSTANT_FILES,
  expectPhpCompetingConstants,
  expectPhpConstantGoto,
} from "./helpers/php-constant-fixture.js";
import { withPhpFiles } from "./helpers/php-project-fixture.js";
import { expectPhpNestedManifestGoto, PHP_NESTED_MANIFEST_FILES } from "./helpers/php-composer-scope-fixture.js";
import {
  expectPhpInheritedImplementationGoto,
  PHP_INHERITED_IMPLEMENTATION_VARIANTS,
  phpInheritedImplementationSources,
} from "./helpers/php-inherited-implementation-fixture.js";
import {
  expectPhpQualifiedGoto,
  expectPhpUnindexedRootedExceptionGoto,
  PHP_QUALIFIED_NAME_CASES,
  PHP_QUALIFIED_NAME_FILES,
} from "./helpers/php-qualified-name-fixture.js";
import {
  CSHARP_SCOPE_READ_FILES,
  CSHARP_SCOPE_READ_LINES,
  KOTLIN_TYPE_VALUE_FILES,
  KOTLIN_TYPE_VALUE_LINES,
  KOTLIN_TYPE_VALUE_TYPE_LINES,
} from "./helpers/scope-binding-read-fixtures.js";
import { PYTHON_DOTTED_IMPORT_FILES } from "./helpers/python-dotted-import-fixture.js";
import {
  PYTHON_SRC_CHILD,
  PYTHON_SRC_CHILD_BOUNDARY,
  PYTHON_SRC_CHILD_FILES,
  PYTHON_SRC_CHILD_USES,
  PYTHON_SRC_DIRECT,
  PYTHON_SRC_INSIDE_FILES,
  PYTHON_SRC_INSIDE_USES,
  PYTHON_SRC_LAYOUT_FILES,
  PYTHON_SRC_NESTED,
  PYTHON_SRC_USE,
} from "./helpers/python-src-layout-fixture.js";
import { requestAt } from "./helpers/warm-builds.js";
import { QUALIFIED_BASE_FIXTURES, positionOf } from "./helpers/qualified-base-fixture.js";
import {
  expectKotlinReceiverReview,
  KOTLIN_RECEIVER_REVIEW_SOURCES,
} from "./helpers/kotlin-receiver-review-fixture.js";
import {
  expectInheritedMethodGoto,
  INHERITED_METHOD_LANGUAGES,
  INHERITED_METHOD_SOURCES,
} from "./helpers/inherited-method-rename-fixture.js";

it.each(INHERITED_METHOD_LANGUAGES)("keeps %s unique and unrelated uses on their own method", async (language) => {
  await withBatch3Fixture("cg-inherited-method-goto-", INHERITED_METHOD_SOURCES[language], async (fixture) => {
    const index = await buildProjectIndex(fixture.root, { cache: "off", threads: 1 });
    await expectInheritedMethodGoto(fixture, index, language);
  });
});

describe("Go to Definition", () => {
  it("opens the named Terraform output in depends_on", async () => {
    const { sources, use, left } = TERRAFORM_DEPENDENCY;
    await withBatch3Fixture("cg-dependency-goto-", sources, async (fixture) => {
      await expectGoto(fixture, await buildProjectIndex(fixture.root, { cache: "off" }), use, left);
    });
  });
  it.each(BATCH6_CASES)("resolves $language $name without same-name decoys", async ({ sources, check }) => {
    useTypeScriptEngine(
      "a label of a Java switch",
      /java' 'unproven switch subject enum and fiel…|java' 'same-package enum label uncertainty|java' 'unrelated switch label constants/,
    );
    await withBatch3Fixture("cg-batch6-goto-", sources, async (fixture) => {
      await eachIndexMode(fixture, (index) => check(fixture, index));
    });
  });

  it.each(BATCH6_CASES)("keeps $language $name current through cache transitions", async ({ sources, check }) => {
    useTypeScriptEngine(
      "a label of a Java switch",
      /java' 'unproven switch subject enum and fiel…|java' 'same-package enum label uncertainty|java' 'unrelated switch label constants/,
    );
    await withBatch3Fixture("cg-batch6-cache-transitions-", sources, (fixture) =>
      expectBatch6CacheTransitions(fixture, check),
    );
  });

  it.each(RUST_PARENT_PATHS)("jumps through Rust super imports to %s, not to decoys", async (parent) => {
    await withBatch3Fixture("cg-rust-super-goto-", rustSuperSources("glob", parent), (fixture) =>
      eachIndexMode(fixture, (index) => expectRustSuperGoto(fixture, index, parent)),
    );
  });

  it("reaches a name that the parent of a Rust test module gets from a wildcard import", async () => {
    const sources = {
      "Cargo.toml": '[package]\nname = "glob-parent"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [
        "mod prelude;",
        "use crate::prelude::*;",
        "mod tests {",
        "    use super::*;",
        "    fn t() { make(); }",
        "}",
        "mod closed { fn t() { make(); } }",
        "",
      ].join("\n"),
      "src/prelude.rs": "pub fn make() {}\n",
    };
    await withBatch3Fixture("cg-rust-glob-parent-", sources, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const make = { file: "src/prelude.rs", line: 1, token: "make" };
        await expectGoto(fixture, index, { file: "src/lib.rs", line: 5, token: "make" }, make);
        await expectGoto(fixture, index, { file: "src/lib.rs", line: 7, token: "make" }, "not_found");
      }),
    );
  });

  it("leaves a Rust name open when build configurations declare it differently", async () => {
    const sources = {
      "Cargo.toml": '[package]\nname = "variants"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": [
        "pub mod shim;",
        "mod user;",
        '#[cfg(not(feature = "std"))]',
        "use crate::shim::Plain as Failure;",
        '#[cfg(feature = "std")]',
        "use std::io::Error as Failure;",
        "",
      ].join("\n"),
      "src/shim.rs": [
        "pub struct Plain;",
        "#[cfg(unix)]",
        "mod global { pub struct Seed; impl Seed { pub fn new() {} } }",
        "#[cfg(not(unix))]",
        "mod global { pub struct Seed; impl Seed { pub fn new() {} } }",
        "pub use global::Seed;",
        "",
      ].join("\n"),
      "src/user.rs": "use crate::shim::{Plain, Seed};\nfn seed() { Seed::new(); }\nfn plain(_: Plain) {}\n",
    };
    await withBatch3Fixture("cg-rust-variants-", sources, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        await expectGoto(fixture, index, { file: "src/lib.rs", line: 6, token: "Error" }, "not_found");
        await expectGoto(fixture, index, { file: "src/user.rs", line: 2, token: "Seed" }, "not_found");
        const plain = { file: "src/shim.rs", line: 1, token: "Plain" };
        await expectGoto(fixture, index, { file: "src/user.rs", line: 3, token: "Plain" }, plain);
      }),
    );
  });

  it("uses the inline Rust module's import without granting it to the outside or a nested module", async () => {
    await withBatch3Fixture("cg-rust-inline-import-goto-", RUST_INLINE_IMPORT_SOURCES, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const use = { file: "src/lib.rs", token: "act" };
        await expectGoto(fixture, index, { ...use, line: 2 }, { ...use, file: "src/decoy.rs", line: 1 });
        await expectGoto(fixture, index, { ...use, line: 5 }, { ...use, file: "src/tools.rs", line: 1 });
        await expectGoto(fixture, index, { ...use, line: 6 }, "not_found");
      }),
    );
  });

  it("uses a Rust block parent glob only inside that block", async () => {
    await withBatch3Fixture("cg-rust-block-super-goto-", RUST_BLOCK_PARENT_GLOB_SOURCES, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const site = { file: "src/lib.rs", token: "helper" };
        await expectGoto(fixture, index, { ...site, line: 6 }, { ...site, line: 1 });
        await expectGoto(fixture, index, { ...site, line: 7 }, "not_found");
        await expectGoto(fixture, index, { ...site, line: 9 }, "not_found");
      }),
    );
  });

  it("follows the path of a Rust aliased import source instead of a local declaration", async () => {
    await withBatch3Fixture("cg-rust-aliased-source-goto-", RUST_SCOPED_TYPE_SOURCES, (fixture) =>
      eachIndexMode(fixture, async (index) => {
        const source = { file: "src/lib.rs", line: 9, token: "ContextSeparator" };
        await expectGoto(fixture, index, source, { ...source, file: "src/data.rs", line: 2 });
        const decoy = { ...source, line: 8 };
        await expectGoto(fixture, index, decoy, decoy);
      }),
    );
  });

  it("selects Rust values and namespace qualifiers separately", async () => {
    await withMemberSelectorFixture(RUST_NAMESPACE_COLLISION_FIXTURE, async (index, file) => {
      await expectMemberSelectorGoto(index, RUST_NAMESPACE_COLLISION_FIXTURE, file);
    });
  });

  it("resolves Rust bare return types and record literals separately from same-named functions", async () => {
    await withMemberSelectorFixture(RUST_RETURN_RECORD_FIXTURE, async (index, file) => {
      await expectMemberSelectorGoto(index, RUST_RETURN_RECORD_FIXTURE, file);
    });
  });

  it("preserves qualified Rust function, const, static, and associated item targets", async () => {
    await withMemberSelectorFixture(RUST_QUALIFIED_ITEM_FIXTURE, async (index, file) => {
      await expectRustQualifiedItemGoto(index, file);
    });
  });

  it("preserves Rust namespace roots and aliased import sources beside member selector exclusions", async () => {
    await withBatch3Fixture("cg-rust-selector-namespaces-", RUST_SELECTOR_NAMESPACE_SOURCES, async (fixture) => {
      await eachIndexMode(fixture, async (index) => {
        await expectRustSelectorNamespace(index, fixture.files);
      });
    });
  });

  it.each(MEMBER_SELECTOR_FIXTURES)("keeps $language member selectors out of lexical goto", async (fixture) => {
    await withMemberSelectorFixture(fixture, async (index, file) => {
      await expectMemberSelectorGoto(index, fixture, file);
    });
  });

  it.each(Object.values(KEYWORD_ARGUMENT_FIXTURES))(
    "does not navigate from a $language label to a lexical name",
    async (fixture) => {
      await withKeywordArgumentProject(fixture, async (root) => {
        await expectKeywordArgumentGoto(root, await buildProjectIndex(root, { cache: "off" }), fixture);
      });
    },
  );

  it.each(["ts", "tsx"] as const)(
    "resolves cross-file %s split methods ahead of inherited decoys",
    async (extension) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-split-method-goto-"));
      try {
        const files = await writeFixtureFiles(root, typescriptSplitMethodSources(extension));
        const index = await createTestIndexFromFiles(root, Object.values(files));
        await expectTypeScriptSplitMethods(index, root, extension);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );

  it("opens TypeScript members on the constructed owner before same-name decoys", async () => {
    await withBatch3Fixture("cg-ts-member-call-goto-", TYPESCRIPT_MEMBER_CALL_SOURCES, async (fixture) => {
      const index = await createTestIndexFromFiles(fixture.root, Object.values(fixture.files));
      for (const { use, target } of TYPESCRIPT_MEMBER_CALL_CASES) await expectGoto(fixture, index, use, target);
    });
  });

  it("opens TypeScript constructor parameter properties and their methods without capturing decoys", async () => {
    await withBatch3Fixture("cg-ts-parameter-property-goto-", PARAMETER_PROPERTY_SOURCES, async (fixture) => {
      const index = await createTestIndexFromFiles(fixture.root, Object.values(fixture.files));
      for (const use of PARAMETER_PROPERTY_USES) await expectGoto(fixture, index, use, PARAMETER_PROPERTY);
      for (const { use, target } of PARAMETER_PROPERTY_CALLS) await expectGoto(fixture, index, use, target);
      await expectGoto(
        fixture,
        index,
        { file: "host.ts", line: 7, token: "repo", nth: 3 },
        {
          file: "host.ts",
          line: 7,
          token: "repo",
        },
      );
      await expectGoto(
        fixture,
        index,
        { file: "host.ts", line: 8, token: "repo" },
        {
          file: "host.ts",
          line: 3,
          token: "repo",
        },
      );
      await expectGoto(
        fixture,
        index,
        { file: "shadow.ts", line: 5, token: "repo" },
        {
          file: "shadow.ts",
          line: 4,
          token: "repo",
        },
      );
    });
  });

  it.each(["class", "interface"] as const)("opens an import-equals receiver from a TypeScript %s", async (owner) => {
    for (const language of ["ts", "tsx"] as const) {
      const { sources, property, method, uses, methodUses } = exportAssignmentReceiverFixture(language, owner);
      await withBatch3Fixture("cg-ts-export-assignment-goto-", sources, async (fixture) => {
        const index = await createTestIndexFromFiles(fixture.root, Object.values(fixture.files));
        for (const use of uses) await expectGoto(fixture, index, use, property);
        for (const use of methodUses) await expectGoto(fixture, index, use, method);
      });
    }
  });

  it("opens only the declared property of the proven TypeScript or TSX receiver", async () => {
    await withBatch3Fixture("cg-ts-interface-goto-", INTERFACE_PROPERTY_SOURCES, async (fixture) => {
      const index = await createTestIndexFromFiles(fixture.root, Object.values(fixture.files));
      for (const use of SKU_USES) await expectGoto(fixture, index, use, SKU);
      await expectGoto(fixture, index, OTHER_SKU_USE, OTHER_SKU);
      await expectGoto(fixture, index, COUNT_USE, COUNT);
      for (const [name, declaration] of [
        ["merged", 8],
        ["display", 3],
        ["written", 11],
      ] as const) {
        await expectGoto(
          fixture,
          index,
          { file: "uses.tsx", line: 3, token: name },
          {
            file: "types.ts",
            line: declaration,
            token: name,
          },
        );
      }
      await expectGoto(fixture, index, { file: "uses.tsx", line: 8, token: "sku" }, { ...SKU, line: 16 });
      await expectGoto(
        fixture,
        index,
        { file: "uses.tsx", line: 10, token: "sku", nth: 2 },
        {
          file: "uses.tsx",
          line: 10,
          token: "sku",
        },
      );
      await expectGoto(
        fixture,
        index,
        { file: "uses.tsx", line: 23, token: "sku" },
        {
          file: "uses.tsx",
          line: 17,
          token: "sku",
        },
      );
      for (const line of [11, 12, 14, 30]) {
        await expectGoto(fixture, index, { file: "uses.tsx", line, token: "sku" }, "not_found");
      }
      // An intersection has the members of both sides, and the parameter of a function type has a written type.
      for (const line of [13, 31, 40]) {
        const target = SKU;
        await expectGoto(fixture, index, { file: "uses.tsx", line, token: "sku" }, target);
      }
      await expectGoto(fixture, index, { file: "uses.tsx", line: 41, token: "sku", nth: 2 }, "not_found");
      const key = { file: "types.ts", line: 6, token: "hidden" };
      const nested = key;
      await expectGoto(fixture, index, { file: "uses.tsx", line: 15, token: "hidden" }, nested);
      await expectGoto(fixture, index, { file: "uses.tsx", line: 26, token: "merged" }, "not_found");
      await expectGoto(fixture, index, { file: "uses.tsx", line: 33, token: "ghost" }, "not_found");

      const graph = await buildSymbolGraphDetailed(index);
      const types = fixture.files["types.ts"]!;
      const definitions = new Map(
        [...index.byFile.values()].flatMap((module) => module.locals.map((def) => [defNodeId(def), def] as const)),
      );
      const ownership = graph.edges
        .filter((edge) => edge.label === "member_of" && graph.nodes.get(edge.from)?.file === types)
        .map((edge) => {
          const member = definitions.get(edge.from)!;
          const owner = definitions.get(edge.to)!;
          return `${member.localName}:${member.range.start.line}->${owner.localName}:${owner.range.start.line}`;
        })
        .sort();
      expect(ownership).toEqual([
        "display:3->OrderLine:1",
        "itemCount:4->OrderLine:1",
        "merged:8->OrderLine:8",
        "method:5->OrderLine:1",
        "nested:6->OrderLine:1",
        "sku:10->Other:10",
        "sku:2->OrderLine:1",
        "written:11->LineAlias:11",
      ]);
      const exports = index.byFile.get(fileIdentityKey(types))?.exports;
      expect(exports?.filter((entry) => entry.type === "local" && entry.target.isMember)).toEqual([]);
      const calls = graph.edges.filter(
        (edge) => edge.label === "calls" && edge.site?.file === fixture.files["uses.tsx"],
      );
      expect(
        calls.map((edge) => [graph.nodes.get(edge.from)?.name, definitions.get(edge.to)?.range.start.line]),
      ).toEqual([["call", 20]]);
    });
  });

  it("separates Kotlin accessor call targets and factory-named receiver types", async () => {
    useTypeScriptEngine("a receiver in Kotlin");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-receiver-review-goto-"));
    try {
      const files = await writeFixtureFiles(root, KOTLIN_RECEIVER_REVIEW_SOURCES);
      await expectKotlinReceiverReview(await buildProjectIndex(root, { cache: "off" }), files);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves Kotlin extension-body calls before enclosing and file decoys", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-extension-goto-"));
    try {
      const files = await writeFixtureFiles(root, KOTLIN_EXTENSION_RECEIVER_SOURCES);
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const [line, token, target, declaration] of [
        [4, "hit", "model/Box.kt", 3],
        [8, "hit", "model/Box.kt", 3],
        [9, "extra", "app/Extensions.kt", 3],
        [11, "extra", "app/Extensions.kt", 3],
      ] as const) {
        const result = await goToDefinition(index, {
          file: files["app/Use.kt"]!,
          line,
          column: columnInLines(KOTLIN_EXTENSION_RECEIVER_LINES["app/Use.kt"], line, token),
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.definition.file).toBe(files[target]);
          expect(result.definition.range.start.line).toBe(declaration);
        }
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("separates C# declaration headers from default reads and restores aliases after loop and catch scopes", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-header-goto-"));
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
      ] as const) {
        const result = await goToDefinition(index, {
          file: files["Use.cs"]!,
          line,
          column: columnInLines(CSHARP_SCOPE_READ_LINES, line, token),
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
          column: columnInLines(CSHARP_SCOPE_READ_LINES, line, "Run"),
        });
        expect(result.status).toBe("not_found");
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("looks through Kotlin value bindings only for user types", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-type-value-goto-"));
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
      const value = await goToDefinition(index, { file: files["Use.kt"]!, line: 6, column: 10 });
      expect(value.status).toBe("ok");
      if (value.status === "ok") {
        expect(value.definition.file).toBe(files["Use.kt"]);
        expect(value.definition.range.start.line).toBe(3);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  describe("SQL", () => {
    it("resolves SQL object references to SQL definitions", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "sql", "graph");
      const schemaFile = path.join(samplePath, "001_create_users.sql").replace(/\\/g, "/");
      const reportFile = path.join(samplePath, "report.sql").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [schemaFile, reportFile]);

      const result = await testGoToDefinition(index, reportFile, 1, 25, schemaFile, 1);

      expect(result.status).toBe("ok");
    });

    it("resolves schema-qualified SQL object references", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "sql", "graph");
      const schemaFile = path.join(samplePath, "qualified_schema.sql").replace(/\\/g, "/");
      const reportFile = path.join(samplePath, "qualified_report.sql").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [schemaFile, reportFile]);

      const result = await testGoToDefinition(index, reportFile, 1, 25, schemaFile, 1);

      expect(result.status).toBe("ok");
    });

    it("resolves schema-qualified SQL references to unqualified definitions", async () => {
      useTypeScriptEngine("the schema in front of a SQL name");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-qualified-to-unqualified-goto-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(schemaFile, "CREATE TABLE users (id integer);\n", "utf8");
        const query = "SELECT id FROM public.users;\n";
        await fsp.writeFile(reportFile, query, "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        const result = await testGoToDefinition(index, reportFile, 1, query.indexOf("public.users") + 1, schemaFile, 1);

        expect(result.status).toBe("ok");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves quoted SQL identifiers with their exact case", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-quoted-goto-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        const schemaLines = ['CREATE TABLE "Users" (id integer);', 'CREATE TABLE "users" (id integer);'];
        const reportLines = ['SELECT id FROM "Users";', 'SELECT id FROM "users";'];
        await fsp.writeFile(schemaFile, schemaLines.join("\n"), "utf8");
        await fsp.writeFile(reportFile, reportLines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        await testGoToDefinition(index, reportFile, 1, reportLines[0]!.indexOf('"Users"') + 1, schemaFile, 1);
        await testGoToDefinition(index, reportFile, 2, reportLines[1]!.indexOf('"users"') + 1, schemaFile, 2);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves alias-qualified and table-qualified SQL object references", async () => {
      useTypeScriptEngine("a column of a SQL table");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-qualified-goto-"));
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

        const t2Column = queryLines[2].indexOf("t2.table1_id") + 1;
        const t1Column = queryLines[2].indexOf("t1.id") + 1;
        const qualifiedColumn = queryLines[3].indexOf("schema1.table1.id") + 1;
        const basenameColumn = queryLines[4].indexOf("table1.id") + 1;

        await testGoToDefinition(index, reportFile, 3, t2Column, schemaFile, 2);
        await testGoToDefinition(index, reportFile, 3, t1Column, schemaFile, 1);
        await testGoToDefinition(index, reportFile, 4, qualifiedColumn, schemaFile, 1);
        await testGoToDefinition(index, reportFile, 5, basenameColumn, schemaFile, 1);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not guess SQL definitions for unresolved statement aliases", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-unresolved-alias-goto-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(schemaFile, "CREATE TABLE schema1.table1 (id integer primary key);\n", "utf8");
        const query = "SELECT missing_alias.id FROM schema1.table1 t1;";
        await fsp.writeFile(reportFile, query, "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        const result = await testGoToDefinition(
          index,
          reportFile,
          1,
          query.indexOf("missing_alias.id") + 1,
          undefined,
          undefined,
          "not_found",
        );

        expect(result.status).toBe("not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves an implicit table qualifier from its source and not from an ambiguous or missing one", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-ambiguous-basename-goto-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(
          schemaFile,
          ["CREATE TABLE schema1.table1 (id integer);", "CREATE TABLE schema2.table1 (id integer);"].join("\n"),
          "utf8",
        );
        const queries = [
          "SELECT table1.id FROM schema1.table1;",
          "SELECT table1.id;",
          "SELECT table1.id FROM schema1.table1, schema2.table1;",
        ];
        await fsp.writeFile(reportFile, queries.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        // The unaliased source identifies the table even when another schema defines the same basename.
        await testGoToDefinition(index, reportFile, 1, queries[0]!.indexOf("table1.id") + 1, schemaFile, 1);
        // Without a source, a shared basename is still ambiguous.
        await testGoToDefinition(
          index,
          reportFile,
          2,
          queries[1]!.indexOf("table1.id") + 1,
          undefined,
          undefined,
          "not_found",
        );
        // Two sources in one list share the basename, so the qualifier names neither.
        await testGoToDefinition(
          index,
          reportFile,
          3,
          queries[2]!.indexOf("table1.id") + 1,
          undefined,
          undefined,
          "not_found",
        );
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not resolve CTE aliases as schema object definitions", async () => {
      useTypeScriptEngine("a column of a SQL table");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-cte-alias-goto-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(
          schemaFile,
          ["CREATE TABLE schema1.table1 (id integer);", "CREATE TABLE recent_users (id integer);"].join("\n"),
          "utf8",
        );
        const queryLines = [
          "WITH recent_users AS (SELECT id FROM schema1.table1)",
          "SELECT ru.id FROM recent_users ru;",
        ];
        await fsp.writeFile(reportFile, queryLines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        const result = await testGoToDefinition(
          index,
          reportFile,
          2,
          queryLines[1].indexOf("ru.id") + 1,
          undefined,
          undefined,
          "not_found",
        );

        expect(result.status).toBe("not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not resolve CTE-qualified columns as schema object definitions", async () => {
      useTypeScriptEngine("a column of a SQL table");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-cte-name-goto-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(
          schemaFile,
          ["CREATE TABLE schema1.table1 (id integer);", "CREATE TABLE recent_users (id integer);"].join("\n"),
          "utf8",
        );
        const queryLines = [
          "WITH recent_users AS (SELECT id FROM schema1.table1)",
          "SELECT recent_users.id FROM recent_users;",
        ];
        await fsp.writeFile(reportFile, queryLines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        const result = await testGoToDefinition(
          index,
          reportFile,
          2,
          queryLines[1].indexOf("recent_users.id") + 1,
          undefined,
          undefined,
          "not_found",
        );

        expect(result.status).toBe("not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not resolve dotted SQL object text inside string literals", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-string-literal-goto-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(schemaFile, "CREATE TABLE schema1.table1 (id integer);\n", "utf8");
        const query = "SELECT 'schema1.table1.id' FROM schema1.table1;";
        await fsp.writeFile(reportFile, query, "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        const result = await testGoToDefinition(
          index,
          reportFile,
          1,
          query.indexOf("schema1.table1.id") + 1,
          undefined,
          undefined,
          "not_found",
        );

        expect(result.status).toBe("not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not resolve SQL objects when the cursor is immediately after the token", async () => {
      useTypeScriptEngine("SQL scanner");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-token-boundary-goto-"));
      try {
        const schemaFile = path.join(root, "schema.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(schemaFile, "CREATE TABLE users (id integer);\n", "utf8");
        const query = "SELECT id FROM users;";
        await fsp.writeFile(reportFile, query, "utf8");
        const index = await createTestIndexFromFiles(root, [schemaFile, reportFile]);

        const semicolonColumn = query.indexOf(";") + 1;
        const result = await testGoToDefinition(
          index,
          reportFile,
          1,
          semicolonColumn,
          undefined,
          undefined,
          "not_found",
        );

        expect(result.status).toBe("not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not guess SQL definitions for duplicate exact qualified prefixes", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-ambiguous-exact-prefix-goto-"));
      try {
        const schemaAFile = path.join(root, "schema_a.sql").replace(/\\/g, "/");
        const schemaBFile = path.join(root, "schema_b.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(schemaAFile, "CREATE TABLE schema1.table1 (id integer);\n", "utf8");
        await fsp.writeFile(schemaBFile, "CREATE TABLE schema1.table1 (id integer);\n", "utf8");
        const query = "SELECT schema1.table1.id FROM schema1.table1;";
        await fsp.writeFile(reportFile, query, "utf8");
        const index = await createTestIndexFromFiles(root, [schemaAFile, schemaBFile, reportFile]);

        const result = await testGoToDefinition(
          index,
          reportFile,
          1,
          query.indexOf("schema1.table1.id") + 1,
          undefined,
          undefined,
          "not_found",
        );

        expect(result.status).toBe("not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not guess SQL definitions for duplicate exact object names", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-sql-ambiguous-exact-goto-"));
      try {
        const schemaAFile = path.join(root, "schema_a.sql").replace(/\\/g, "/");
        const schemaBFile = path.join(root, "schema_b.sql").replace(/\\/g, "/");
        const reportFile = path.join(root, "report.sql").replace(/\\/g, "/");
        await fsp.writeFile(schemaAFile, "CREATE TABLE schema1.table1 (id integer);\n", "utf8");
        await fsp.writeFile(schemaBFile, "CREATE TABLE schema1.table1 (id integer);\n", "utf8");
        const query = "SELECT id FROM schema1.table1;";
        await fsp.writeFile(reportFile, query, "utf8");
        const index = await createTestIndexFromFiles(root, [schemaAFile, schemaBFile, reportFile]);

        const result = await testGoToDefinition(
          index,
          reportFile,
          1,
          query.indexOf("schema1.table1") + 1,
          undefined,
          undefined,
          "not_found",
        );

        expect(result.status).toBe("not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("Go", () => {
    it("resolves promoted struct fields through embedding", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "go");
      const embeddingFile = path.join(samplePath, "embedding.go").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [embeddingFile]);

      await testGoToDefinition(index, embeddingFile, 22, 8, embeddingFile, 4);
    });
    it("resolves range variables to their declarations", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "go");
      const rangeFile = path.join(samplePath, "range-variables.go").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [rangeFile]);

      await testGoToDefinition(index, rangeFile, 6, 12, rangeFile, 5);
      await testGoToDefinition(index, rangeFile, 6, 16, rangeFile, 5);
    });
  });

  describe("TypeScript", () => {
    it("resolves TypeScript enum imports to enum declarations", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-enum-goto-"));
      try {
        const typesFile = path.join(root, "types.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(typesFile, "export enum Mode {\n  Light,\n  Dark,\n}\n", "utf8");
        const usageLine = "const selected = Mode.Light;";
        const consumer = ['import { Mode } from "./types";', usageLine, ""].join("\n");
        await fsp.writeFile(consumerFile, consumer, "utf8");
        const index = await createTestIndexFromFiles(root, [typesFile, consumerFile]);

        await testGoToDefinition(index, consumerFile, 2, usageLine.indexOf("Mode.Light") + 1, typesFile, 1);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves relative re-export declarations", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-relative-reexport-goto-"));
      try {
        const sourceFile = path.join(root, "x.ts").replace(/\\/g, "/");
        const barrelFile = path.join(root, "barrel.ts").replace(/\\/g, "/");
        const barrelSource = 'export { X } from "./x";\n';
        await fsp.writeFile(sourceFile, "export const X = 1;\n", "utf8");
        await fsp.writeFile(barrelFile, barrelSource, "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, barrelFile]);

        await testGoToDefinition(index, barrelFile, 1, barrelSource.indexOf("X") + 1, sourceFile, 1);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves cycle imports in either module order without rebinding a shadowed parameter", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-cycle-goto-"));
      try {
        const consumerLines = [
          "import { target as imported } from './a';",
          "export function use() { return imported(); }",
          "export function shadow(imported: () => number) { return imported(); }",
        ];
        const files = await writeFixtureFiles(root, {
          "a.ts": "export * from './b';\n",
          "b.ts": "export * from './a';\nexport * from './def';\n",
          "def.ts": "export function target() { return 1; }\n",
          "consumer.ts": `${consumerLines.join("\n")}\n`,
        });
        for (const names of [
          ["a.ts", "b.ts", "consumer.ts", "def.ts"],
          ["consumer.ts", "def.ts", "b.ts", "a.ts"],
        ]) {
          const index = await buildProjectIndexFromFiles(
            root,
            names.map((name) => files[name]!),
            { cache: "off" },
          );
          await testGoToDefinition(
            index,
            files["consumer.ts"]!,
            1,
            columnInLines(consumerLines, 1, "target"),
            files["def.ts"]!,
            1,
          );
          await testGoToDefinition(
            index,
            files["consumer.ts"]!,
            2,
            columnInLines(consumerLines, 2, "imported"),
            files["def.ts"]!,
            1,
          );
          await testGoToDefinition(
            index,
            files["consumer.ts"]!,
            3,
            consumerLines[2]!.lastIndexOf("imported") + 1,
            files["consumer.ts"]!,
            3,
          );
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not resolve a nested ambiguous star export through a sibling route to one contender", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-nested-star-ambiguity-"));
      try {
        const files = await writeFixtureFiles(root, {
          "outer.ts": "export * from './bridge';\nexport * from './sibling';\n",
          "bridge.ts": "export * from './conflict';\n",
          "conflict.ts": "export * from './left';\nexport * from './right';\n",
          "sibling.ts": "export * from './right';\n",
          "left.ts": "export function target() { return 1; }\n",
          "right.ts": "export function target() { return 2; }\n",
          "consumer.ts": "import { target } from './outer';\nexport function rejected() { return target(); }\n",
        });
        const index = await createTestIndexFromFiles(root, Object.values(files));
        for (let repeat = 0; repeat < 2; repeat += 1) {
          await testGoToDefinition(index, files["consumer.ts"]!, 1, 10, undefined, undefined, "not_found");
          await testGoToDefinition(index, files["consumer.ts"]!, 2, 37, undefined, undefined, "not_found");
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not read tsconfig for a relative re-export goto", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-reexport-goto-no-tsconfig-"));
      try {
        const sourceFile = path.join(root, "x.ts").replace(/\\/g, "/");
        const barrelFile = path.join(root, "barrel.ts").replace(/\\/g, "/");
        const barrelSource = 'export { X } from "./x";\n';
        // A real tsconfig must exist, otherwise the nearest-tsconfig walk reads nothing and
        // the assertion below would hold whether or not the load is deferred.
        await fsp.writeFile(
          path.join(root, "tsconfig.json"),
          JSON.stringify({ compilerOptions: { baseUrl: "." } }),
          "utf8",
        );
        await fsp.writeFile(sourceFile, "export const X = 1;\n", "utf8");
        await fsp.writeFile(barrelFile, barrelSource, "utf8");
        const index = await createTestIndexFromPath(root);

        // Index construction already normalized "./x" into an in-root file, so goto takes the
        // fast path and never needs matchPath. Clear the cache first, or a load during index
        // construction would mask a load during goto.
        clearTsconfigCache();
        const readSpy = vi.spyOn(fsp, "readFile");
        try {
          await testGoToDefinition(index, barrelFile, 1, barrelSource.indexOf("X") + 1, sourceFile, 1);
          const tsconfigReads = readSpy.mock.calls.filter(([file]) => String(file).endsWith("tsconfig.json")).length;
          expect(tsconfigReads).toBe(0);
        } finally {
          readSpy.mockRestore();
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves tsconfig path-alias re-export declarations", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-path-alias-reexport-goto-"));
      try {
        const sourceFile = path.join(root, "src", "x.ts").replace(/\\/g, "/");
        const barrelFile = path.join(root, "barrel.ts").replace(/\\/g, "/");
        const barrelSource = 'export { X } from "@scope/x";\n';
        await fsp.mkdir(path.dirname(sourceFile), { recursive: true });
        await fsp.writeFile(
          path.join(root, "tsconfig.json"),
          JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@scope/*": ["src/*"] } } }),
          "utf8",
        );
        await fsp.writeFile(sourceFile, "export const X = 1;\n", "utf8");
        await fsp.writeFile(barrelFile, barrelSource, "utf8");
        const index = await createTestIndexFromPath(root);

        await testGoToDefinition(index, barrelFile, 1, barrelSource.indexOf("X") + 1, sourceFile, 1);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves default imports to anonymous default exports", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-anon-default-goto-"));
      try {
        const widgetFile = path.join(root, "widget.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(widgetFile, "export default function(value: string) {\n  return value;\n}\n", "utf8");
        const usageLine = 'render("ok");';
        const consumer = ['import render from "./widget";', usageLine, ""].join("\n");
        await fsp.writeFile(consumerFile, consumer, "utf8");
        const index = await createTestIndexFromFiles(root, [widgetFile, consumerFile]);

        await testGoToDefinition(index, consumerFile, 2, usageLine.indexOf("render(") + 1, widgetFile, 1);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves named default exports without synthetic defaults", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-named-default-goto-"));
      try {
        const widgetFile = path.join(root, "widget.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(widgetFile, "export default abstract class Widget {\n  abstract run(): void;\n}\n", "utf8");
        const usageLine = "class Impl extends Widget { run() {} }";
        const consumer = ['import Widget from "./widget";', usageLine, ""].join("\n");
        await fsp.writeFile(consumerFile, consumer, "utf8");
        const index = await createTestIndexFromFiles(root, [widgetFile, consumerFile]);
        const widgetModule = index.byFile.get(fileIdentityKey(widgetFile));
        const defaultExport = widgetModule?.exports.find(
          (entry) => entry.type === "local" && entry.exportedAs === "default",
        );

        expect(widgetModule?.locals.some((local) => local.localName === "__default_export__")).toBe(false);
        expect(defaultExport?.type).toBe("local");
        if (defaultExport?.type === "local") {
          expect(defaultExport.target.localName).toBe("Widget");
        }
        await testGoToDefinition(index, consumerFile, 2, usageLine.indexOf("Widget") + 1, widgetFile, 1);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves shorthand object properties through imports", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-shorthand-goto-"));
      try {
        const valuesFile = path.join(root, "values.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(valuesFile, "export const value = 1;\n", "utf8");
        const usageLine = "const packet = { value };";
        const consumer = ['import { value } from "./values";', usageLine, ""].join("\n");
        await fsp.writeFile(consumerFile, consumer, "utf8");
        const index = await createTestIndexFromFiles(root, [valuesFile, consumerFile]);

        await testGoToDefinition(index, consumerFile, 2, usageLine.indexOf("value };") + 1, valuesFile, 1);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves class method calls with high-confidence receivers", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-method-goto-"));
      try {
        const serviceFile = path.join(root, "service.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(
          serviceFile,
          ["export class Service {", "  run(value: number) {", "    return value;", "  }", "}", ""].join("\n"),
          "utf8",
        );
        await fsp.writeFile(
          consumerFile,
          [
            'import { Service } from "./service";',
            "new Service().run(1);",
            "const service = new Service();",
            "service.run(2);",
            "",
          ].join("\n"),
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [serviceFile, consumerFile]);

        await testGoToDefinition(index, consumerFile, 2, 15, serviceFile, 2);
        await testGoToDefinition(index, consumerFile, 4, 9, serviceFile, 2);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not resolve ambiguous same-name methods without receiver proof", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-method-goto-ambiguous-"));
      try {
        const serviceFile = path.join(root, "service.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(
          serviceFile,
          [
            "export class First {",
            "  run() { return 1; }",
            "}",
            "export class Second {",
            "  run() { return 2; }",
            "}",
            "",
          ].join("\n"),
          "utf8",
        );
        await fsp.writeFile(
          consumerFile,
          [
            'import { First, Second } from "./service";',
            "declare const unknown: First | Second;",
            "unknown.run();",
            "",
          ].join("\n"),
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [serviceFile, consumerFile]);

        await testGoToDefinition(index, consumerFile, 3, 9, undefined, undefined, "not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not reuse constructor proof across a shadowed receiver binding", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-method-goto-shadowed-receiver-"));
      try {
        const serviceFile = path.join(root, "service.ts").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.ts").replace(/\\/g, "/");
        await fsp.writeFile(
          serviceFile,
          [
            "export class Service {",
            "  run() { return 1; }",
            "}",
            "export class Other {",
            "  run() { return 2; }",
            "}",
            "",
          ].join("\n"),
          "utf8",
        );
        await fsp.writeFile(
          consumerFile,
          [
            'import { Service, Other } from "./service";',
            "const service = new Service();",
            "function call(service: Other) {",
            "  service.run();",
            "}",
            "",
          ].join("\n"),
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [serviceFile, consumerFile]);

        const result = await goToDefinition(index, { file: consumerFile, line: 4, column: 11 });

        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.definition.file).toBe(serviceFile);
          expect(result.definition.range.start.line).toBe(5);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("should find definition of imported function", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");
      const mainFile = path.join(samplePath, "main.ts").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.ts").replace(/\\/g, "/");

      // Line 11 calls the named import directly, rather than qualifying it with `utils`.
      await testGoToDefinition(index, mainFile, 11, 16, utilsFile, 1);
    });

    it("should find definition of imported class", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");
      const mainFile = path.join(samplePath, "main.ts").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.ts").replace(/\\/g, "/");

      // Test go-to-definition on UtilityClass() call on line 12
      const result = await testGoToDefinition(index, mainFile, 12, 18);

      if (result.status === "ok") {
        expect(result.definition.file).toBe(utilsFile);
        expect(result.definition.range.start.line).toBe(5); // UtilityClass definition
      }
    });

    it("should find definition of namespace member", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");
      const mainFile = path.join(samplePath, "main.ts").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.ts").replace(/\\/g, "/");

      // Point at `helperFunction`, not at the namespace `utils`.
      await testGoToDefinition(index, mainFile, 7, 27, utilsFile, 1);
    });

    it("should find definition of alias import", async () => {
      const index = await createTestIndex("typescript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "typescript");
      const mainFile = path.join(samplePath, "main.ts").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.ts").replace(/\\/g, "/");

      // Test go-to-definition on helperAlias() call on line 16
      const result = await testGoToDefinition(index, mainFile, 16, 20);

      if (result.status === "ok") {
        expect(result.definition.file).toBe(utilsFile);
        expect(result.definition.range.start.line).toBe(1); // helperFunction definition
      }
    });

    it("resolves bare imported calls separately from explicit receiver method calls", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ts-method-goto-explicit-receiver-"));
      try {
        const helperFile = path.join(root, "helper.ts").replace(/\\/g, "/");
        const mainFile = path.join(root, "main.ts").replace(/\\/g, "/");
        await fsp.writeFile(helperFile, "export function helper(): number { return 42; }\n", "utf8");
        await fsp.writeFile(
          mainFile,
          [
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
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [helperFile, mainFile]);

        await testGoToDefinition(index, mainFile, 5, 5, helperFile, 1);
        await testGoToDefinition(index, mainFile, 6, 17, mainFile, 3);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("TSX", () => {
    it("should find definition of JSX imports authored with .jsx extensions", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "tsx");
      const appFile = path.join(samplePath, "JsxImportApp.tsx").replace(/\\/g, "/");
      const buttonFile = path.join(samplePath, "components", "Button.tsx").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [appFile, buttonFile]);

      const result = await testGoToDefinition(index, appFile, 4, 11);

      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.definition.file).toBe(buttonFile);
        expect(result.definition.range.start.line).toBe(5);
      }
    });
  });

  describe("Python", () => {
    it.each(PYTHON_DECORATED_CASES)("resolves the decorated $declaration.token name and uses", async (scenario) => {
      await withBatch3Fixture("cg-python-decorated-goto-", PYTHON_DECORATED_SOURCES, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        for (const site of [scenario.declaration, ...scenario.uses]) {
          await expectGoto(fixture, index, site, scenario.declaration);
        }
      });
    });

    it("keeps same-named local and parameter reads separate from decorated definitions", async () => {
      await withBatch3Fixture("cg-python-decorated-locals-", PYTHON_DECORATED_SOURCES, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        for (const { use, target } of PYTHON_DECORATED_LOCAL_READS) {
          await expectGoto(fixture, index, use, target);
        }
      });
    });

    it("resolves Python signature reads outside the function's value parameters", async () => {
      await withBatch3Fixture("cg-python-signature-goto-", PYTHON_SIGNATURE_SOURCES, async (fixture) => {
        await expectPythonSignatureGoto(fixture, await buildProjectIndex(fixture.root, { cache: "off" }));
      });
    });

    it("follows Python attribute types for calls and reads beside a namesake", expectPythonAttributeGoto);

    it.each(PYTHON_PLAIN_DECLARATION_CASES)(
      "resolves the undecorated $declaration.token name and uses",
      async (scenario) => {
        await withBatch3Fixture("cg-python-plain-goto-", PYTHON_PLAIN_DECLARATION_SOURCES, async (fixture) => {
          const index = await buildProjectIndex(fixture.root, { cache: "off" });
          await expectPythonPlainDeclaration(fixture, index, scenario);
        });
      },
    );

    it.each(PYTHON_MODULE_EXPORT_CASES)(
      "resolves the Python module export $declaration.token instead of nested names",
      async ({ declaration, imported, call }) => {
        await withBatch3Fixture("cg-python-module-export-goto-", PYTHON_MODULE_EXPORT_SOURCES, async (fixture) => {
          const index = await buildProjectIndex(fixture.root, { cache: "off" });
          await expectGoto(fixture, index, imported, declaration);
          await expectGoto(fixture, index, call, declaration);
        });
      },
    );

    it("goes to a later enclosing Python def, not the module or intervening class binding", async () => {
      await withBatch3Fixture("cg-python-closure-goto-", PYTHON_FORWARD_SOURCES, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        for (const { use, target } of PYTHON_FORWARD_GOTOS) await expectGoto(fixture, index, use, target);
      });
    });

    it("goes to the first def of a conditional Python cell, not to the import", async () => {
      const { sources, use, candidates, controlUse, decoy } = pythonConditionalClosure(PYTHON_CONDITIONAL_CLOSURES[0]!);
      await withBatch3Fixture("cg-python-conditional-goto-", sources, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        await expectGoto(fixture, index, use, candidates[0]!);
        await expectGoto(fixture, index, controlUse, decoy);
      });
    });

    it("leads a Python method's rebound closure call to the assignment, and the wrapper's input to the def", async () => {
      const { sources, def, assignment, rhs, use, controlUse, decoy } = pythonReboundClosure("wrapped", true);
      await withBatch3Fixture("cg-python-rebound-goto-", sources, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        await expectGoto(fixture, index, use, assignment!);
        await expectGoto(fixture, index, { ...rhs!, nth: rhs!.occurrence ?? 1 }, def);
        await expectGoto(fixture, index, controlUse, decoy);
      });
    });

    it("goes to an executed Python assignment, not its original nested def or the import decoy", async () => {
      const { sources, def, assignment, rhs, use, controlUse, decoy } = pythonReboundClosure("wrapped", true, {
        reader: "eager",
      });
      await withBatch3Fixture("cg-python-eager-goto-", sources, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        await expectGoto(fixture, index, use, assignment!);
        await expectGoto(fixture, index, assignment!, assignment!);
        await expectGoto(fixture, index, { ...rhs!, nth: rhs!.occurrence ?? 1 }, def);
        await expectGoto(fixture, index, controlUse, decoy);
      });
    });

    it("resolves a Python module variable from a nested global write and a qualified import", async () => {
      const { declaration, globalWrite, importedRead } = pythonModuleRebindSites();
      await withBatch3Fixture("cg-python-module-rebind-goto-", PYTHON_MODULE_REBIND_SOURCES, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        await expectGoto(fixture, index, globalWrite, declaration);
        await expectGoto(fixture, index, importedRead, declaration);
      });
    });

    it("should find definition of imported function", async () => {
      const index = await createTestIndex("python");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "python");
      const mainFile = path.join(samplePath, "main.py").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.py").replace(/\\/g, "/");

      // Test go-to-definition on helper_function() call on line 11
      const result = await testGoToDefinition(index, mainFile, 11, 18);

      if (result.status === "ok") {
        expect(result.definition.file).toBe(utilsFile);
        expect(result.definition.range.start.line).toBe(1); // helper_function definition
      }
    });

    it("should find definition of imported class", async () => {
      const index = await createTestIndex("python");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "python");
      const mainFile = path.join(samplePath, "main.py").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.py").replace(/\\/g, "/");

      // Test go-to-definition on UtilityClass() call on line 12
      const result = await testGoToDefinition(index, mainFile, 12, 18);

      if (result.status === "ok") {
        expect(result.definition.file).toBe(utilsFile);
        expect(result.definition.range.start.line).toBe(5); // UtilityClass definition
      }
    });

    it("should find definition of namespace member", async () => {
      const index = await createTestIndex("python");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "python");
      const mainFile = path.join(samplePath, "main.py").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.py").replace(/\\/g, "/");

      // Test go-to-definition on utils.helper_function() call on line 7
      const result = await testGoToDefinition(index, mainFile, 7, 25);

      if (result.status === "ok") {
        expect(result.definition.file).toBe(utilsFile);
        expect(result.definition.range.start.line).toBe(1); // helper_function definition
      }
    });

    it("should find definition of alias import", async () => {
      const index = await createTestIndex("python");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "python");
      const mainFile = path.join(samplePath, "main.py").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.py").replace(/\\/g, "/");

      // Test go-to-definition on helper_alias() call on line 16
      const result = await testGoToDefinition(index, mainFile, 16, 18);

      if (result.status === "ok") {
        expect(result.definition.file).toBe(utilsFile);
        expect(result.definition.range.start.line).toBe(1); // helper_function definition
      }
    });

    it("does not fabricate a definition for a missing imported symbol", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-missing-import-goto-"));
      const moduleFile = path.join(root, "module.py").replace(/\\/g, "/");
      const mainFile = path.join(root, "main.py").replace(/\\/g, "/");
      try {
        await fsp.writeFile(moduleFile, "def existing():\n    return 1\n", "utf8");
        await fsp.writeFile(mainFile, "from module import missing\nmissing()\n", "utf8");

        const index = await createTestIndexFromFiles(root, [moduleFile, mainFile]);
        const result = await goToDefinition(index, { file: mainFile, line: 2, column: 2 });

        expect(result.status).toBe("not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("keeps a real Python submodule reachable through a from-import binding", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-submodule-import-"));
      const packageDir = path.join(root, "package");
      const packageFile = path.join(packageDir, "__init__.py").replace(/\\/g, "/");
      const childFile = path.join(packageDir, "child.py").replace(/\\/g, "/");
      const mainFile = path.join(root, "main.py").replace(/\\/g, "/");
      try {
        await fsp.mkdir(packageDir);
        await fsp.writeFile(packageFile, "", "utf8");
        await fsp.writeFile(childFile, "value = 1\n", "utf8");
        const mainSource = "from package import child\n\nchild.value\n";
        await fsp.writeFile(mainFile, mainSource, "utf8");

        const index = await createTestIndexFromFiles(root, [packageFile, childFile, mainFile]);
        // `child` has no real symbol of its own name in `package/__init__.py`, so the binding
        // still resolves through the submodule fallback regardless of its internal import kind.
        const result = await goToDefinition(index, {
          file: mainFile,
          line: 3,
          column: mainSource.split("\n")[2]!.indexOf("value") + 1,
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") return;
        expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(childFile));
        expect(result.definition.range.start.line).toBe(1);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves Python match bindings and Python stub imports", async () => {
      const fixturePath = path.resolve(process.cwd(), "tests", "samples", "language-regressions", "python");
      const matchFile = path.join(fixturePath, "match_bindings.py").replace(/\\/g, "/");
      const stubFile = path.join(fixturePath, "stubs.pyi").replace(/\\/g, "/");
      const consumerFile = path.join(fixturePath, "stub_consumer.py").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(fixturePath, [matchFile, stubFile, consumerFile]);

      await testGoToDefinition(index, matchFile, 4, 20, matchFile, 3);
      await testGoToDefinition(index, matchFile, 6, 20, matchFile, 5);
      await testGoToDefinition(index, consumerFile, 4, 10, stubFile, 5);
    });

    it("resolves a function-body call to a later module-level import instead of an earlier local helper", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-rebinding-import-goto-"));
      const otherFile = path.join(root, "other.py").replace(/\\/g, "/");
      const mainFile = path.join(root, "main.py").replace(/\\/g, "/");
      try {
        await fsp.writeFile(otherFile, "def helper():\n    return 2\n", "utf8");
        const mainLines = [
          "def helper():",
          "    return 1",
          "def run():",
          "    return helper()",
          "from other import helper",
          "",
        ];
        await fsp.writeFile(mainFile, mainLines.join("\n"), "utf8");

        const index = await createTestIndexFromFiles(root, [otherFile, mainFile]);
        await testGoToDefinition(index, mainFile, 4, mainLines[3]!.indexOf("helper") + 1, otherFile, 1);

        const graph = await buildSymbolGraphDetailed(index);
        const callTargets = graph.edges
          .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "run")
          .map((edge) => graph.nodes.get(edge.to)?.file);
        expect(callTargets).toEqual([otherFile]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves a module-level call to the import a later local declaration replaces", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-later-local-goto-"));
      const otherFile = path.join(root, "other.py").replace(/\\/g, "/");
      const mainFile = path.join(root, "main.py").replace(/\\/g, "/");
      try {
        await fsp.writeFile(otherFile, "def helper():\n    return 2\n", "utf8");
        const mainLines = [
          "from other import helper",
          "print(helper())",
          "def run():",
          "    return helper()",
          "def helper():",
          "    return 3",
          "",
        ];
        await fsp.writeFile(mainFile, mainLines.join("\n"), "utf8");

        const index = await createTestIndexFromFiles(root, [otherFile, mainFile]);
        const immediateColumn = mainLines[1]!.indexOf("helper") + 1;
        await testGoToDefinition(index, mainFile, 2, immediateColumn, otherFile, 1);
        await testGoToDefinition(index, mainFile, 4, mainLines[3]!.indexOf("helper") + 1, mainFile, 5);

        const graph = await buildSymbolGraphDetailed(index);
        const runCallSites = graph.edges
          .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "run")
          .map((edge) => `${graph.nodes.get(edge.to)?.file}:${edge.site?.range.start.line}`);
        expect(runCallSites).toEqual([`${mainFile}:4`]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("PHP", () => {
    it("resolves PHP qualified paths before a same-named use alias", async () => {
      await withPhpFiles(PHP_QUALIFIED_NAME_FILES, async (index, files) => {
        for (const test of PHP_QUALIFIED_NAME_CASES) await expectPhpQualifiedGoto(index, files, test);
        await expectPhpUnindexedRootedExceptionGoto(index, files);
      });
    });

    it("resolves a PHP import that only a composer.json above the nearest one maps", async () => {
      await withPhpFiles(PHP_NESTED_MANIFEST_FILES, async (index, _files, root) => {
        await expectPhpNestedManifestGoto(index, root);
      });
    });

    it("follows the class chain for a method a class inherits to implement an interface", async () => {
      for (const variant of PHP_INHERITED_IMPLEMENTATION_VARIANTS) {
        await withPhpFiles(phpInheritedImplementationSources(variant), async (index, _files, root) => {
          await expectPhpInheritedImplementationGoto(index, root, variant);
        });
      }
    });

    it("resolves nested trait members ahead of inherited ones and leaves unproven trait chains unresolved", async () => {
      for (const project of [PHP_NESTED_TRAIT_PROJECT, PHP_UNPROVEN_TRAIT_PROJECT]) {
        await withPhpNestedTraitProject(project, async (index, files) => {
          await expectPhpNestedTraitGoto(project, index, files);
        });
      }
    });

    it("resolves PHP constant reads in namespace order and leaves competing constants unresolved", async () => {
      await withPhpFiles(PHP_CONSTANT_FILES, async (index, paths) => {
        await expectPhpConstantGoto(index, paths);
      });
      await withPhpFiles(PHP_COMPETING_CONSTANT_FILES, async (index, paths) => {
        await expectPhpCompetingConstants(index, paths);
      });
    });

    it("resolves PHP namespaced, case-folded, parent, and trait uses without taking decoys", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-accuracy-goto-"));
      try {
        const files = await writeFixtureFiles(root, PHP_ACCURACY_SOURCES);
        const index = await buildProjectIndex(root, { cache: "off" });
        for (const [useFile, line, token, targetLine] of [
          ["client.php", 5, "Target", 7],
          ["client.php", 5, "AliasRENDER", 3],
          ["client.php", 5, "LABEL", 6],
          ["app.php", 10, "FaCtOrY", 4],
          ["app.php", 10, "LaBeL", 6],
          ...byEngine("a PHP trait that uses what its class has", [["app.php", 6, "name", 9]] as const, []),
        ] as const) {
          const result = await goToDefinition(index, {
            file: files[useFile],
            line,
            column: columnInLines(PHP_ACCURACY_LINES[useFile], line, token),
          });
          expect(result.status, `${useFile}:${line}:${token}`).toBe("ok");
          if (result.status !== "ok") throw new Error("Expected PHP accuracy fixture target");
          expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(files["app.php"]!));
          expect(result.definition.range.start.line).toBe(targetLine);
          expect(fileIdentityKey(result.definition.file)).not.toBe(fileIdentityKey(files["decoy.php"]!));
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("folds PHP method names but keeps property and constant names exact", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-member-case-goto-"));
      try {
        const file = path.join(root, "probe.php").replace(/\\/g, "/");
        const lines = [
          "<?php",
          "class Box {",
          "  public $field;",
          "  public const Limit = 1;",
          "  public function run() {}",
          "  public function relay() { $this->RUN(); return $this->FIELD; }",
          "  public static function read() { return self::limit; }",
          "}",
          "$svc = new Box();",
          "$svc->RUN();",
          "$svc->field;",
          "$svc->FIELD;",
          "Box::Limit;",
          "Box::limit;",
        ];
        await fsp.writeFile(file, lines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [file]);
        for (const [line, name, targetLine] of [
          [6, "RUN", 5],
          [6, "FIELD", undefined],
          [7, "limit", undefined],
          [10, "RUN", 5],
          [11, "field", 3],
          [12, "FIELD", undefined],
          [13, "Limit", 4],
          [14, "limit", undefined],
        ] as const) {
          const result = await goToDefinition(index, { file, line, column: lines[line - 1]!.lastIndexOf(name) + 1 });
          if (targetLine === undefined) {
            expect(result.status, `${line}:${name}`).toBe("not_found");
          } else {
            expect(result.status, `${line}:${name}`).toBe("ok");
            if (result.status !== "ok") throw new Error("Expected a PHP member definition");
            expect(result.definition.range.start.line).toBe(targetLine);
          }
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("should find definition of imported function", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const mainFile = path.join(samplePath, "main.php").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.php").replace(/\\/g, "/");

      const result = await testGoToDefinition(index, mainFile, 9, 11);

      if (result.status === "ok") {
        expect(result.definition.file).toBe(utilsFile);
        expect(result.definition.range.start.line).toBe(19);
      }
    });

    it("should find definition of imported class", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const mainFile = path.join(samplePath, "main.php").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.php").replace(/\\/g, "/");

      const result = await testGoToDefinition(index, mainFile, 10, 12);

      if (result.status === "ok") {
        expect(result.definition.file).toBe(utilsFile);
        expect(result.definition.range.start.line).toBe(5);
      }
    });
    it("keeps PHP class, function, and constant aliases in separate symbol namespaces", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-alias-role-goto-"));
      try {
        const sourceFile = path.join(root, "source.php").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.php").replace(/\\/g, "/");
        const sourceLines = [
          "<?php",
          "namespace App;",
          "class Service {}",
          "function helper() { return 1; }",
          "const TOKEN = 1;",
          "",
        ];
        const consumerLines = [
          "<?php",
          "namespace Client;",
          "use App\\Service as Alias;",
          "use function App\\HELPER as Alias;",
          "use const App\\TOKEN as Alias;",
          "$service = new ALIAS();",
          "$value = ALIAS();",
          "$constant = Alias;",
          "$wrong = ALIAS;",
          "",
        ];
        await fsp.writeFile(sourceFile, sourceLines.join("\n"), "utf8");
        await fsp.writeFile(consumerFile, consumerLines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);
        const aliasColumn = (line: number): number => consumerLines[line - 1]!.lastIndexOf("Alias") + 1;

        await testGoToDefinition(index, consumerFile, 6, consumerLines[5]!.indexOf("ALIAS") + 1, sourceFile, 3);
        await testGoToDefinition(index, consumerFile, 7, consumerLines[6]!.indexOf("ALIAS") + 1, sourceFile, 4);
        await testGoToDefinition(index, consumerFile, 8, aliasColumn(8), sourceFile, 5);
        await testGoToDefinition(
          index,
          consumerFile,
          9,
          consumerLines[8]!.indexOf("ALIAS") + 1,
          undefined,
          undefined,
          "not_found",
        );
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves PHP members through a case-variant imported receiver type", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-member-alias-case-goto-"));
      try {
        const sourceFile = path.join(root, "source.php").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.php").replace(/\\/g, "/");
        const sourceLines = [
          "<?php",
          "namespace App;",
          "class Service {",
          "  public static function Run() {}",
          "  public function Go() {}",
          "}",
        ];
        const consumerLines = [
          "<?php",
          "use App\\Service as Foo;",
          "fOo::run();",
          "function invoke(FOO $service) { $service->go(); }",
        ];
        await fsp.writeFile(sourceFile, sourceLines.join("\n"), "utf8");
        await fsp.writeFile(consumerFile, consumerLines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);

        await testGoToDefinition(index, consumerFile, 3, consumerLines[2]!.indexOf("run") + 1, sourceFile, 4);
        await testGoToDefinition(index, consumerFile, 4, consumerLines[3]!.indexOf("go") + 1, sourceFile, 5);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves same-spelled aliases as classes in PHP type contexts", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-alias-type-contexts-"));
      try {
        const sourceFile = path.join(root, "source.php").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.php").replace(/\\/g, "/");
        const sourceLines = [
          "<?php",
          "namespace App;",
          "class BaseType { public $field; }",
          "interface ContractType {}",
          "#[\\Attribute] class RouteType {}",
          "class ProblemType extends \\Exception {}",
          "function baseFunction() {}",
          "function contractFunction() {}",
          "function routeFunction() {}",
          "function problemFunction() {}",
          "const TOKEN = 1;",
          "",
        ];
        const consumerLines = [
          "<?php",
          "namespace Client;",
          "use App\\BaseType as BaseAlias;",
          "use function App\\baseFunction as BaseAlias;",
          "use App\\ContractType as ContractAlias;",
          "use function App\\contractFunction as ContractAlias;",
          "use App\\RouteType as RouteAlias;",
          "use function App\\routeFunction as RouteAlias;",
          "use App\\ProblemType as ProblemAlias;",
          "use function App\\problemFunction as ProblemAlias;",
          "function accepts(BASEALIAS $value): basealias { return $value; }",
          "class Child extends BASEALIAS implements contractalias {}",
          "#[routealias]",
          "class Marked {}",
          "try {} catch (PROBLEMALIAS $error) {}",
          "use const App\\TOKEN as BaseAlias;",
          "$value = new BaseAlias(BaseAlias);",
          "$is = $value instanceof BaseAlias;",
          "$function = BaseAlias();",
          "$value->field;",
          "$value->FIELD;",
          "",
        ];
        await fsp.writeFile(sourceFile, sourceLines.join("\n"), "utf8");
        await fsp.writeFile(consumerFile, consumerLines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);

        for (const [line, token, fromEnd, expectedLine] of [
          [11, "BASEALIAS", false, 3],
          [11, "basealias", true, 3],
          [12, "BASEALIAS", false, 3],
          [12, "contractalias", false, 4],
          [13, "routealias", false, 5],
          [15, "PROBLEMALIAS", false, 6],
          [17, "BaseAlias", false, 3],
          [17, "BaseAlias", true, 11],
          [18, "BaseAlias", false, 3],
          [19, "BaseAlias", false, 7],
        ] as const) {
          const sourceLine = consumerLines[line - 1]!;
          const tokenIndex = fromEnd ? sourceLine.lastIndexOf(token) : sourceLine.indexOf(token);
          await testGoToDefinition(index, consumerFile, line, tokenIndex + 1, sourceFile, expectedLine);
        }
        await testGoToDefinition(index, consumerFile, 20, consumerLines[19]!.indexOf("field") + 1, sourceFile, 3);
        expect(
          (
            await goToDefinition(index, {
              file: consumerFile,
              line: 21,
              column: consumerLines[20]!.indexOf("FIELD") + 1,
            })
          ).status,
        ).toBe("not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves imported and fully qualified PHP interfaces and enums through the class namespace", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-qualified-class-namespace-"));
      try {
        const sourceFile = path.join(root, "source.php").replace(/\\/g, "/");
        const consumerFile = path.join(root, "consumer.php").replace(/\\/g, "/");
        const sourceLines = ["<?php", "namespace App\\Domain;", "interface Contract {}", "enum State { case Ready; }"];
        const consumerLines = [
          "<?php",
          "use aPp\\dOmAiN\\cOnTrAcT as ContractAlias;",
          "use APP\\DOMAIN\\sTaTe as StateAlias;",
          "class QualifiedChild implements \\App\\domain\\CONTRACT {}",
          "class ImportedChild implements ContractAlias {}",
          "function accepts(\\app\\Domain\\state $state): StateAlias { return $state; }",
        ];
        await fsp.writeFile(sourceFile, sourceLines.join("\n"), "utf8");
        await fsp.writeFile(consumerFile, consumerLines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);

        for (const [line, token, fromEnd, expectedLine] of [
          [4, "CONTRACT", false, 3],
          [5, "ContractAlias", false, 3],
          [6, "state", false, 4],
          [6, "StateAlias", true, 4],
        ] as const) {
          const sourceLine = consumerLines[line - 1]!;
          const tokenIndex = fromEnd ? sourceLine.lastIndexOf(token) : sourceLine.indexOf(token);
          await testGoToDefinition(index, consumerFile, line, tokenIndex + 1, sourceFile, expectedLine);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves typed, untyped, and static properties to their declarations", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const propertiesFile = path.join(samplePath, "properties.php").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [propertiesFile]);

      await testGoToDefinition(index, propertiesFile, 11, 23, propertiesFile, 5);
      await testGoToDefinition(index, propertiesFile, 11, 38, propertiesFile, 6);
      await testGoToDefinition(index, propertiesFile, 11, 53, propertiesFile, 7);
    });

    it("keeps PHP property spelling exact while resolving instance declarations", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-property-case-goto-"));
      try {
        const file = path.join(root, "Box.php").replace(/\\/g, "/");
        const lines = [
          "<?php",
          "class Box {",
          "  public int $field = 1;",
          "  public int $Field = 2;",
          "  function run() { return $this->field + $this->Field + $this->FIELD; }",
          "}",
          "class Other { public int $field = 3; }",
          "function runWith(Box $box, Other $other) { return $box->field + $other->field + $box->FIELD; }",
        ];
        await fsp.writeFile(file, lines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [file]);
        await testGoToDefinition(index, file, 5, lines[4]!.indexOf("->field") + 3, file, 3);
        await testGoToDefinition(index, file, 5, lines[4]!.indexOf("->Field") + 3, file, 4);
        const wrongCase = await goToDefinition(index, {
          file,
          line: 5,
          column: lines[4]!.indexOf("->FIELD") + 3,
        });
        expect(wrongCase.status).toBe("not_found");
        const typedUse = lines[7]!;
        await testGoToDefinition(index, file, 8, typedUse.indexOf("$box->field") + "$box->".length + 1, file, 3);
        await testGoToDefinition(index, file, 8, typedUse.indexOf("$other->field") + "$other->".length + 1, file, 7);
        const typedWrongCase = await goToDefinition(index, {
          file,
          line: 8,
          column: typedUse.indexOf("$box->FIELD") + "$box->".length + 1,
        });
        expect(typedWrongCase.status).toBe("not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
    it("should find definition of grouped use aliases", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const groupedFile = path.join(samplePath, "grouped-consumer.php").replace(/\\/g, "/");
      const toolboxFile = path.join(samplePath, "src", "Support", "Toolbox.php").replace(/\\/g, "/");
      const helperFile = path.join(samplePath, "src", "Support", "support_helper.php").replace(/\\/g, "/");

      await testGoToDefinition(index, groupedFile, 8, 10, toolboxFile, 5);
      await testGoToDefinition(index, groupedFile, 9, 12, helperFile, 5);
    });

    it("should find definition of Composer-mapped classes", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const mainFile = path.join(samplePath, "composer-consumer.php").replace(/\\/g, "/");
      const serviceFile = path.join(samplePath, "src", "Domain", "Service.php").replace(/\\/g, "/");

      const result = await testGoToDefinition(index, mainFile, 5, 16);

      if (result.status === "ok") {
        expect(result.definition.file).toBe(serviceFile);
        expect(result.definition.range.start.line).toBe(5);
      }
    });

    it("should find definition through PHP __DIR__ includes", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const consumerFile = path.join(samplePath, "dir-include-consumer.php").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers.php").replace(/\\/g, "/");

      await testGoToDefinition(index, consumerFile, 5, 6, helpersFile, 3);
    });

    it("should find definition of fully-qualified Composer-mapped classes", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const consumerFile = path.join(samplePath, "composer-qualified-consumer.php").replace(/\\/g, "/");
      const serviceFile = path.join(samplePath, "src", "Domain", "Service.php").replace(/\\/g, "/");

      await testGoToDefinition(index, consumerFile, 3, 27, serviceFile, 5);
    });

    it("should find definition of fully-qualified Composer-mapped static class references", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const consumerFile = path.join(samplePath, "composer-static-qualified-consumer.php").replace(/\\/g, "/");
      const serviceFile = path.join(samplePath, "src", "Domain", "Service.php").replace(/\\/g, "/");

      await testGoToDefinition(index, consumerFile, 3, 23, serviceFile, 5);
    });

    it("should find definition of fully-qualified Composer-mapped static constant references", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const consumerFile = path.join(samplePath, "composer-static-constant-consumer.php").replace(/\\/g, "/");
      const serviceFile = path.join(samplePath, "src", "Domain", "Service.php").replace(/\\/g, "/");

      await testGoToDefinition(index, consumerFile, 3, 23, serviceFile, 5);
    });

    it("should find definition of fully-qualified Composer-mapped static property references", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const consumerFile = path.join(samplePath, "composer-static-property-consumer.php").replace(/\\/g, "/");
      const serviceFile = path.join(samplePath, "src", "Domain", "Service.php").replace(/\\/g, "/");

      await testGoToDefinition(index, consumerFile, 3, 25, serviceFile, 5);
    });

    it("should not treat fully-qualified PHP type names as receiver members", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const consumerFile = path.join(samplePath, "composer-type-qualified-consumer.php").replace(/\\/g, "/");
      const serviceFile = path.join(samplePath, "src", "Domain", "Service.php").replace(/\\/g, "/");

      const result = await testGoToDefinition(index, consumerFile, 3, 37, serviceFile, 5);
      if (result.status === "ok") {
        expect(result.provenance).toEqual({
          backend: "native",
          resolution: byEngine("the place of a PHP name behind its namespace", "php-qualified", "exact"),
          confidence: "high",
        });
      }
    });

    it("should find definitions through Composer PSR-0, autoload-dev, classmap, and files entries", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");

      await testGoToDefinition(
        index,
        path.join(samplePath, "composer-psr0-consumer.php").replace(/\\/g, "/"),
        5,
        6,
        path.join(samplePath, "legacy", "Tools", "Box.php").replace(/\\/g, "/"),
        5,
      );
      await testGoToDefinition(
        index,
        path.join(samplePath, "composer-dev-psr4-consumer.php").replace(/\\/g, "/"),
        5,
        6,
        path.join(samplePath, "dev-src", "Tool.php").replace(/\\/g, "/"),
        5,
      );
      await testGoToDefinition(
        index,
        path.join(samplePath, "composer-dev-psr0-consumer.php").replace(/\\/g, "/"),
        5,
        6,
        path.join(samplePath, "dev-legacy", "Tools", "Box.php").replace(/\\/g, "/"),
        5,
      );
      await testGoToDefinition(
        index,
        path.join(samplePath, "composer-classmap-consumer.php").replace(/\\/g, "/"),
        5,
        6,
        path.join(samplePath, "classmap", "Specific.php").replace(/\\/g, "/"),
        5,
      );
      await testGoToDefinition(
        index,
        path.join(samplePath, "composer-dev-classmap-consumer.php").replace(/\\/g, "/"),
        5,
        6,
        path.join(samplePath, "dev-classmap", "DevSpecific.php").replace(/\\/g, "/"),
        5,
      );
      await testGoToDefinition(
        index,
        path.join(samplePath, "composer-excluded-psr4-consumer.php").replace(/\\/g, "/"),
        6,
        6,
        path.join(samplePath, "classmap", "Excluded", "PsrMapped.php").replace(/\\/g, "/"),
        5,
      );
      await testGoToDefinition(
        index,
        path.join(samplePath, "composer-excluded-psr4-consumer.php").replace(/\\/g, "/"),
        7,
        3,
        path.join(samplePath, "classmap", "Excluded", "psr_helper.php").replace(/\\/g, "/"),
        5,
      );
      await testGoToDefinition(
        index,
        path.join(samplePath, "composer-files-consumer.php").replace(/\\/g, "/"),
        3,
        3,
        path.join(samplePath, "autoload", "global_helper.php").replace(/\\/g, "/"),
        3,
      );
      await testGoToDefinition(
        index,
        path.join(samplePath, "composer-excluded-files-consumer.php").replace(/\\/g, "/"),
        3,
        3,
        path.join(samplePath, "classmap", "Excluded", "excluded_helper.php").replace(/\\/g, "/"),
        3,
      );
    });

    it("should not resolve Composer classes excluded from classmap", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const consumerFile = path.join(samplePath, "composer-excluded-classmap-consumer.php").replace(/\\/g, "/");

      const result = await testGoToDefinition(index, consumerFile, 5, 6, undefined, undefined, "not_found");

      expect(result.status).toBe("not_found");
    });

    it("should respect PHP function import kinds when class names collide", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const consumerFile = path.join(samplePath, "function-import-consumer.php").replace(/\\/g, "/");
      const functionFile = path.join(samplePath, "src", "Collision", "ThingFunction.php").replace(/\\/g, "/");

      await testGoToDefinition(index, consumerFile, 5, 10, functionFile, 5);
    });

    it("should find definitions from PHP bracketed namespace blocks", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const consumerFile = path.join(samplePath, "bracketed-consumer.php").replace(/\\/g, "/");
      const libraryFile = path.join(samplePath, "multi-namespace", "Library.php").replace(/\\/g, "/");

      await testGoToDefinition(index, consumerFile, 5, 17, libraryFile, 8);
    });

    it("should find fully-qualified definitions from later PHP namespace blocks", async () => {
      const index = await createTestIndex("php");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
      const consumerFile = path.join(samplePath, "bracketed-qualified-consumer.php").replace(/\\/g, "/");
      const libraryFile = path.join(samplePath, "multi-namespace", "Library.php").replace(/\\/g, "/");

      await testGoToDefinition(index, consumerFile, 3, 29, libraryFile, 8);
    });
  });

  describe("JavaScript", () => {
    it("should find definition of imported function", async () => {
      const index = await createTestIndex("javascript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "javascript");
      const mainFile = path.join(samplePath, "main.js").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.js").replace(/\\/g, "/");

      await testGoToDefinition(index, mainFile, 11, 16, utilsFile, 1);
    });

    it("should find definition of imported class", async () => {
      const index = await createTestIndex("javascript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "javascript");
      const mainFile = path.join(samplePath, "main.js").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.js").replace(/\\/g, "/");

      // Test go-to-definition on UtilityClass() call on line 12
      const result = await testGoToDefinition(index, mainFile, 12, 18);

      if (result.status === "ok") {
        expect(result.definition.file).toBe(utilsFile);
        expect(result.definition.range.start.line).toBe(5); // UtilityClass definition
      }
    });

    it("should find definition of namespace member", async () => {
      const index = await createTestIndex("javascript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "javascript");
      const mainFile = path.join(samplePath, "main.js").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.js").replace(/\\/g, "/");

      await testGoToDefinition(index, mainFile, 7, 27, utilsFile, 1);
    });

    it("should find definition of alias import", async () => {
      const index = await createTestIndex("javascript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "javascript");
      const mainFile = path.join(samplePath, "main.js").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.js").replace(/\\/g, "/");

      // Test go-to-definition on helperAlias() call on line 16
      const result = await testGoToDefinition(index, mainFile, 16, 20);

      if (result.status === "ok") {
        expect(result.definition.file).toBe(utilsFile);
        expect(result.definition.range.start.line).toBe(1); // helperFunction definition
      }
    });

    it("should find definition of CommonJS require", async () => {
      const index = await createTestIndex("javascript");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "javascript");
      const mainFile = path.join(samplePath, "main.js").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers.js").replace(/\\/g, "/");

      // Test go-to-definition on requireHelper() call on line 33
      const result = await testGoToDefinition(index, mainFile, 33, 18);

      if (result.status === "ok") {
        expect(result.definition.file).toBe(helpersFile);
        expect(result.definition.range.start.line).toBe(1); // helperFunction definition
      }
    });

    it("resolves bare imported calls separately from explicit receiver method calls", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-js-method-goto-explicit-receiver-"));
      try {
        const helperFile = path.join(root, "helper.js").replace(/\\/g, "/");
        const mainFile = path.join(root, "main.js").replace(/\\/g, "/");
        await fsp.writeFile(helperFile, "export function helper() { return 42; }\n", "utf8");
        await fsp.writeFile(
          mainFile,
          [
            'import { helper } from "./helper.js";',
            "class Widget {",
            "  helper() { return 1; }",
            "  run() {",
            "    helper();",
            "    return this.helper();",
            "  }",
            "}",
            "",
          ].join("\n"),
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [helperFile, mainFile]);

        await testGoToDefinition(index, mainFile, 5, 5, helperFile, 1);
        await testGoToDefinition(index, mainFile, 6, 17, mainFile, 3);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("Go", () => {
    it("follows Go written pointers and promoted methods without guessing an external annotation", async () => {
      await withBatch3Fixture("cg-go-written-goto-", GO_WRITTEN_RECEIVER_SOURCES, (fixture) =>
        eachIndexMode(fixture, (index) => expectGoWrittenReceiverGoto(fixture, index)),
      );
    });

    it("requires a proven Go receiver type even when a local is named like a package type", async () => {
      await withBatch3Fixture("cg-go-receiver-goto-", GO_RECEIVER_OWNER_SOURCES, (fixture) =>
        eachIndexMode(fixture, (index) => expectGoReceiverOwnerGoto(fixture, index)),
      );
    });

    it("navigates Go interface method calls and declarations to the proven owner only", async () => {
      await withBatch3Fixture("cg-go-interface-goto-", GO_INTERFACE_METHOD_SOURCES, (fixture) =>
        eachIndexMode(fixture, (index) => expectGoInterfaceMethodGoto(fixture, index)),
      );
    });

    it("does not navigate from a Go import qualifier or selector to an unrelated local", async () => {
      await withBatch3Fixture("cg-go-qualifier-", GO_PACKAGE_QUALIFIER_SOURCES, (fixture) =>
        eachIndexMode(fixture, (index) => expectGoPackageQualifierGoto(fixture, index)),
      );
    });

    it("resolves Go result types past same-named parameters and fields", async () => {
      await withBatch3Fixture("cg-go-results-", GO_TYPE_REFERENCE_SOURCES, (fixture) =>
        eachIndexMode(fixture, (index) => expectGoResultTypeGoto(fixture, index)),
      );
    });

    it("navigates explicit and elided Go composite literal keys to the named type's fields", async () => {
      await withBatch3Fixture("cg-go-key-goto-", GO_LITERAL_KEY_SOURCES, (fixture) =>
        eachIndexMode(fixture, (index) => expectGoLiteralKeyGoto(fixture, index)),
      );
    });

    it("navigates Go callable alternatives without selecting an active build", async () => {
      await withBatch3Fixture("cg-go-callable-goto-", GO_BUILD_TAG_CALLABLE_SOURCES, (fixture) =>
        eachIndexMode(fixture, (index) => expectGoBuildTagCallableGoto(fixture, index)),
      );
    });

    it("does not guess a Go selector or literal key through a package-qualified embed", async () => {
      await withBatch3Fixture("cg-go-qualified-promotion-goto-", GO_CROSS_PACKAGE_PROMOTION_SOURCES, (fixture) =>
        eachIndexMode(fixture, (index) => expectGoCrossPackagePromotionGoto(fixture, index)),
      );
    });

    it("should find definition of imported function", async () => {
      const index = await createTestIndex("go");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "go");
      const mainFile = path.join(samplePath, "main.go").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.go").replace(/\\/g, "/");

      await testGoToDefinition(index, mainFile, 9, 9, utilsFile, 5);
    });

    it("only navigates to a promoted Go method beside a skipped file if the skim rules it out", async () => {
      await withBatch3Fixture("cg-go-promotion-goto-", GO_PROMOTION_UNREADABLE_SOURCES, (fixture) => {
        const target = GO_PROMOTED_METHOD;
        return eachIndexMode(fixture, (index) => expectGoto(fixture, index, GO_PROMOTED_CALL, target));
      });
    });

    it("should find definition of imported struct type", async () => {
      const index = await createTestIndex("go");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "go");
      const mainFile = path.join(samplePath, "main.go").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.go").replace(/\\/g, "/");

      await testGoToDefinition(index, mainFile, 12, 20, utilsFile, 9);
    });

    it("should find definition of aliased imported struct type", async () => {
      const index = await createTestIndex("go");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "go");
      const aliasFile = path.join(samplePath, "aliased-types.go").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.go").replace(/\\/g, "/");

      await testGoToDefinition(index, aliasFile, 9, 24, utilsFile, 9);
    });

    it("should find definition of dot-imported constructor", async () => {
      const index = await createTestIndex("go");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "go");
      const dotImportFile = path.join(samplePath, "dot-imports.go").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.go").replace(/\\/g, "/");

      await testGoToDefinition(index, dotImportFile, 9, 15, utilsFile, 13);
    });

    it("resolves a generic type parameter used inside its own declaration, not a same-named type parameter on a sibling type", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-go-generic-goto-"));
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
            "func F[T any](v T) T {",
            "\treturn v",
            "}",
            "",
          ].join("\n"),
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [file]);
        // Box's field type T (line 4) resolves to Box's own T (line 3), not Pair's.
        await testGoToDefinition(index, file, 4, 8, file, 3);
        // Pair's field type T (line 8) resolves to Pair's own T (line 7), not Box's.
        await testGoToDefinition(index, file, 8, 4, file, 7);
        // func F's parameter type T and return type T both resolve to F's own T (line 12).
        await testGoToDefinition(index, file, 12, 17, file, 12);
        await testGoToDefinition(index, file, 12, 20, file, 12);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("C", () => {
    it("should find definition of included function declaration", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "c");
      const mainFile = path.join(samplePath, "main.c").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.h").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers.h").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, utilsFile, helpersFile]);

      await testGoToDefinition(index, mainFile, 5, 15, utilsFile, 8);
    });

    it("should find definition of included typedef struct", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "c");
      const mainFile = path.join(samplePath, "main.c").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.h").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers.h").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, utilsFile, helpersFile]);

      // The bare name selects the typedef alias, not the struct tag on line 4.
      await testGoToDefinition(index, mainFile, 6, 3, utilsFile, 6);
    });

    it("should find definition of function-pointer typedef", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "c");
      const advancedUseFile = path.join(samplePath, "advanced-use.c").replace(/\\/g, "/");
      const functionPointersFile = path.join(samplePath, "function-pointers.h").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [advancedUseFile, functionPointersFile]);

      await testGoToDefinition(index, advancedUseFile, 4, 3, functionPointersFile, 3);
    });

    it("resolves same-spelled C tags and typedefs to distinct declarations across an included header", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-c-tag-typedef-goto-"));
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
          "",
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

        // A header declares separate struct/union/enum tags and same-spelled ordinary typedefs. Tag
        // syntax targets the tag; a bare name targets the typedef. Each namespace has its own
        // declaration line so a kind-only choice is visible.
        for (const kind of [
          { name: "Item", tagLine: 3, typedefLine: 23, consumerTagLine: 3, consumerAliasLine: 4 },
          { name: "Value", tagLine: 9, typedefLine: 24, consumerTagLine: 5, consumerAliasLine: 6 },
          { name: "Color", tagLine: 16, typedefLine: 25, consumerTagLine: 7, consumerAliasLine: 8 },
        ]) {
          for (const consumerLine of [kind.consumerTagLine, kind.consumerTagLine + 9]) {
            await testGoToDefinition(
              index,
              consumerFile,
              consumerLine,
              consumerLines[consumerLine - 1]!.indexOf(kind.name) + 1,
              headerFile,
              kind.tagLine,
            );
          }
          for (const consumerLine of [kind.consumerAliasLine, kind.consumerAliasLine + 9]) {
            await testGoToDefinition(
              index,
              consumerFile,
              consumerLine,
              consumerLines[consumerLine - 1]!.indexOf(kind.name) + 1,
              headerFile,
              kind.typedefLine,
            );
          }
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("points C header tag uses at the tag declaration instead of a self-declaration", async () => {
      useTypeScriptEngine("a C or C++ function that several files declare");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-c-header-tag-use-goto-"));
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
        await fsp.writeFile(headerFile, headerLines.join("\n"), "utf8");
        await fsp.writeFile(
          consumerFile,
          '#include "./shapes.h"\nstruct Item;\nstruct Item *outer;\nvoid nested(void) {\n  struct Item;\n  struct Item *inner;\n}\n',
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [headerFile, consumerFile]);

        // The tag token in `typedef struct Item Item;` is a tag reference, so it resolves to the
        // struct tag declaration, not to the typedef on the same line.
        await testGoToDefinition(index, headerFile, 23, headerLines[22]!.indexOf("Item") + 1, headerFile, 3);
        await testGoToDefinition(index, headerFile, 24, headerLines[23]!.indexOf("Value") + 1, headerFile, 9);
        await testGoToDefinition(index, headerFile, 25, headerLines[24]!.indexOf("Color") + 1, headerFile, 16);
        // The alias token in the same statements is the typedef definition itself.
        await testGoToDefinition(index, headerFile, 23, headerLines[22]!.lastIndexOf("Item") + 1, headerFile, 23);
        await testGoToDefinition(index, headerFile, 24, headerLines[23]!.lastIndexOf("Value") + 1, headerFile, 24);
        await testGoToDefinition(index, headerFile, 25, headerLines[24]!.lastIndexOf("Color") + 1, headerFile, 25);
        // A file-scope tag use resolves to the tag declaration rather than to itself.
        await testGoToDefinition(index, headerFile, 7, headerLines[6]!.indexOf("Item") + 1, headerFile, 3);
        await testGoToDefinition(index, headerFile, 14, headerLines[13]!.indexOf("Value") + 1, headerFile, 9);
        await testGoToDefinition(index, headerFile, 21, headerLines[20]!.indexOf("Color") + 1, headerFile, 16);
        // A file-scope typedef use resolves to the typedef definition.
        await testGoToDefinition(index, headerFile, 27, headerLines[26]!.indexOf("Item") + 1, headerFile, 23);
        await testGoToDefinition(index, headerFile, 28, headerLines[27]!.indexOf("Value") + 1, headerFile, 24);
        await testGoToDefinition(index, headerFile, 29, headerLines[28]!.indexOf("Color") + 1, headerFile, 25);
        await testGoToDefinition(index, consumerFile, 2, 8, headerFile, 3);
        await testGoToDefinition(index, consumerFile, 3, 8, headerFile, 3);
        await testGoToDefinition(index, consumerFile, 5, 10, consumerFile, 5);
        await testGoToDefinition(index, consumerFile, 6, 10, consumerFile, 5);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it.each(cFamilyHeaders)(
      "never opens a same-spelled value at a $language elaborated tag",
      async ({ language, extension }) => {
        const { sources, sites, headerUse, visible } = elaboratedTagFixture(language, extension);
        await withBatch3Fixture("cg-c-family-tag-goto-", sources, async (fixture) => {
          const index = await buildProjectIndex(fixture.root, { cache: "off" });
          await expectGoto(fixture, index, headerUse, visible);
          for (const { value, type, visibleTag } of sites) {
            await expectGoto(fixture, index, value, value);
            if (language === "c" && visibleTag) await expectGoto(fixture, index, type, visible);
            const result = await goToDefinition(index, { file: fixture.files[type.file]!, ...placeOf(sources, type) });
            if (result.status === "ok") {
              expect(result.definition.kind).toBe("class");
              if (!visibleTag) expect(result.definition.file).toBe(fixture.files[type.file]);
            }
          }
        });
      },
    );
  });

  describe("C++", () => {
    it("finds a bare macro and the member it no longer hides", async () => {
      const root = path.resolve("tests", "edge-corpus", "cpp", "qt-object");
      const config = path.join(root, "config.hpp").replace(/\\/g, "/");
      const widget = path.join(root, "widget.hpp").replace(/\\/g, "/");
      const use = path.join(root, "use.cpp").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(root, [config, widget, use]);
      await testGoToDefinition(index, widget, 6, 3, config, 2);
      await testGoToDefinition(index, use, 11, 17, widget, 10);
    });

    it("should find definition of included function declaration", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "cpp");
      const mainFile = path.join(samplePath, "main.cpp").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.hpp").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers.hpp").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, utilsFile, helpersFile]);

      await testGoToDefinition(index, mainFile, 5, 15, utilsFile, 7);
    });

    it("should find definition of included struct type", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "cpp");
      const mainFile = path.join(samplePath, "main.cpp").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.hpp").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers.hpp").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, utilsFile, helpersFile]);

      await testGoToDefinition(index, mainFile, 6, 3, utilsFile, 3);
    });

    it("should find definition of namespace-qualified alias target", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "cpp");
      const usageFile = path.join(samplePath, "namespace-usage.cpp").replace(/\\/g, "/");
      const namespaceFile = path.join(samplePath, "namespaces.hpp").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [usageFile, namespaceFile]);

      await testGoToDefinition(index, usageFile, 4, 12, namespaceFile, 4);
      await testGoToDefinition(index, namespaceFile, 12, 16, namespaceFile, 4);
    });

    it("finds a typed receiver's member in an enclosing C++ namespace", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "cpp");
      const usageFile = path.join(samplePath, "namespace-usage.cpp").replace(/\\/g, "/");
      const namespaceFile = path.join(samplePath, "namespaces.hpp").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [usageFile, namespaceFile]);

      await testGoToDefinition(index, usageFile, 10, 15, namespaceFile, 17);
    });

    it("selects same-scope C++ overloads by call argument count", async () => {
      useTypeScriptEngine("a likely definition");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-local-overload-goto-"));
      try {
        const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
        const lines = [
          "int pick(void);",
          "int pick(int value);",
          "int zero() { return pick(); }",
          "int one() { return pick(1); }",
          "int choose(int value);",
          "int choose(double value);",
          "int unresolved() { return choose(1); }",
          "",
        ];
        await fsp.writeFile(file, lines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [file]);

        await testGoToDefinition(index, file, 3, lines[2]!.indexOf("pick") + 1, file, 1);
        await testGoToDefinition(index, file, 4, lines[3]!.indexOf("pick") + 1, file, 2);
        const ambiguous = await goToDefinition(index, {
          file,
          line: 7,
          column: lines[6]!.indexOf("choose") + 1,
        });
        expect(ambiguous).toEqual({ status: "not_found", reason: "Ambiguous C++ overload" });
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("leaves a call through a module that two files declare unresolved, and binds a module with one declarer", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-module-goto-"));
      try {
        const alpha = path.join(root, "alpha.cpp").replace(/\\/g, "/");
        const beta = path.join(root, "beta.cpp").replace(/\\/g, "/");
        const decoy = path.join(root, "decoy.cpp").replace(/\\/g, "/");
        const main = path.join(root, "main.cpp").replace(/\\/g, "/");
        await fsp.writeFile(alpha, "export module shared;\nexport int greet() { return 1; }\n", "utf8");
        await fsp.writeFile(beta, "export module shared;\nexport int greet() { return 2; }\n", "utf8");
        await fsp.writeFile(decoy, "export module other;\nexport int greet() { return 3; }\n", "utf8");
        await fsp.writeFile(main, "import shared;\nint use() { return greet(); }\n", "utf8");
        const column = "int use() { return greet(); }".indexOf("greet") + 1;

        // `import shared;` binds neither declarer, so the call may reach either `greet`, and the decoy's never.
        const ambiguous = await createTestIndexFromFiles(root, [alpha, beta, decoy, main]);
        expect((await goToDefinition(ambiguous, { file: main, line: 2, column })).status).toBe("not_found");

        // With the second declarer deleted, the same import binds the one that is left.
        await fsp.rm(beta);
        const bound = await createTestIndexFromFiles(root, [alpha, decoy, main]);
        await testGoToDefinition(bound, main, 2, column, alpha, 2);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves each C++ overload declaration name to its own callable", async () => {
      useTypeScriptEngine("a C or C++ function that several files declare");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-overload-decl-goto-"));
      try {
        const file = path.join(root, "tools.hpp").replace(/\\/g, "/");
        const lines = [
          "namespace tools {",
          "  int add(int left, int right) { return left + right; }",
          "  int add(const char* text) { return 1; }",
          "}",
          "int f(int a, int b = 0);",
          "int f(int a);",
          "int f(int a) { return a; }",
          "",
        ];
        await fsp.writeFile(file, lines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [file]);

        // Each name sits on its own declaration, so no call arity is needed. A prototype
        // lands on the definition of the same signature, never on the other overload.
        await testGoToDefinition(index, file, 2, lines[1]!.indexOf("add") + 1, file, 2);
        await testGoToDefinition(index, file, 3, lines[2]!.indexOf("add") + 1, file, 3);
        await testGoToDefinition(index, file, 5, lines[4]!.indexOf("f") + 1, file, 5);
        await testGoToDefinition(index, file, 6, lines[5]!.indexOf("f") + 1, file, 7);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("groups C++ redeclarations and accepts default and variadic arguments", async () => {
      useTypeScriptEngine("a likely definition");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-callable-shape-goto-"));
      try {
        const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
        const lines = [
          "int add(int left, int right);",
          "int add(double value);",
          "int add(int left, int right) { return left + right; }",
          "int call_add() { return add(1, 2); }",
          "int defaults(int left, int right = 0);",
          "int defaults(int first, int second, int third);",
          "int call_default() { return defaults(1); }",
          "int spread(int first, ...);",
          "int spread();",
          "int call_spread() { return spread(1, 2, 3); }",
          "int log(const char* format, ...);",
          "int log(int code);",
          "int call_log() { return log(1); }",
          "",
        ];
        await fsp.writeFile(file, lines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [file]);

        await testGoToDefinition(index, file, 4, lines[3]!.lastIndexOf("add") + 1, file, 3);
        await testGoToDefinition(index, file, 7, lines[6]!.lastIndexOf("defaults") + 1, file, 5);
        await testGoToDefinition(index, file, 10, lines[9]!.lastIndexOf("spread") + 1, file, 8);
        const overlappingLog = await goToDefinition(index, {
          file,
          line: 13,
          column: lines[12]!.lastIndexOf("log") + 1,
        });
        expect(overlappingLog.status).toBe("not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("accepts a C++ parameter pack that binds no trailing arguments", async () => {
      useTypeScriptEngine("a likely definition");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-parameter-pack-goto-"));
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

        // The pack binds zero trailing arguments; the fixed parameter is still required.
        await testGoToDefinition(index, file, 3, lines[2]!.lastIndexOf("pack") + 1, file, 2);
        await testGoToDefinition(index, file, 4, lines[3]!.lastIndexOf("pack") + 1, file, 2);
        await testGoToDefinition(index, file, 5, lines[4]!.lastIndexOf("pack") + 1, undefined, undefined, "not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves C++ declarations whose parameters differ only by language adjustments", async () => {
      useTypeScriptEngine("a likely definition");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-adjusted-shape-goto-"));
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
          "int use_pick_invalid() { return pick(); }",
        ];
        await fsp.writeFile(file, lines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [file]);

        await testGoToDefinition(index, file, 9, lines[8]!.lastIndexOf("pick") + 1, file, 2);
        await testGoToDefinition(index, file, 10, lines[9]!.lastIndexOf("relay") + 1, file, 4);
        await testGoToDefinition(index, file, 11, lines[10]!.lastIndexOf("total") + 1, file, 6);
        const ambiguous = await goToDefinition(index, {
          file,
          line: 12,
          column: lines[11]!.lastIndexOf("exact") + 1,
        });
        expect(ambiguous.status).toBe("not_found");
        const invalidArity = await goToDefinition(index, {
          file,
          line: 13,
          column: lines[12]!.lastIndexOf("pick") + 1,
        });
        expect(invalidArity.status).toBe("not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not rank overlapping C++ default-argument overloads", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-default-overlap-goto-"));
      try {
        const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
        const lines = [
          "int f();",
          "int f(int value = 0);",
          "int zero() { return f(); }",
          "int one() { return f(1); }",
          "",
        ];
        await fsp.writeFile(file, lines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [file]);

        const ambiguous = await goToDefinition(index, {
          file,
          line: 3,
          column: lines[2]!.lastIndexOf("f()") + 1,
        });
        expect(ambiguous.status).toBe("not_found");
        await testGoToDefinition(index, file, 4, lines[3]!.lastIndexOf("f(") + 1, file, 2);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("rejects invalid arity for a unique C++ declaration and keeps non-call references", async () => {
      useTypeScriptEngine("a likely definition");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-unique-arity-goto-"));
      try {
        const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
        const lines = [
          "int f(int value);",
          "int zero() { return f(); }",
          "int one() { return f(1); }",
          "int two() { return f(1, 2); }",
          "int (*ptr)(int) = f;",
        ];
        await fsp.writeFile(file, lines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [file]);

        await testGoToDefinition(index, file, 2, lines[1]!.indexOf("f()") + 1, undefined, undefined, "not_found");
        await testGoToDefinition(index, file, 3, lines[2]!.indexOf("f(1)") + 1, file, 1);
        await testGoToDefinition(index, file, 4, lines[3]!.indexOf("f(1, 2)") + 1, undefined, undefined, "not_found");
        await testGoToDefinition(index, file, 5, lines[4]!.lastIndexOf("f;") + 1, file, 1);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves header prototypes by arity and qualified owner, separate from a static decoy", async () => {
      useTypeScriptEngine("a C or C++ function that several files declare");
      const { sources, prototype, call, otherCallables, decoy, decoyUse } = headerCallableFixture("cpp", "hpp");
      await withBatch3Fixture("cg-cpp-header-call-goto-", sources, async (fixture) => {
        const index = await buildProjectIndex(fixture.root, { cache: "off" });
        await expectGoto(fixture, index, call, prototype);
        for (const overload of otherCallables) await expectGoto(fixture, index, overload.call, overload.prototype);
        await expectGoto(fixture, index, decoyUse, decoy);
      });
    });

    it("uses default arguments from a C++ declaration separate from its definition", async () => {
      useTypeScriptEngine("a likely definition");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-default-decl-def-goto-"));
      try {
        const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
        const lines = [
          "int f(int value = 0);",
          "int f(int value) { return value; }",
          "int zero() { return f(); }",
          "int one() { return f(1); }",
          "int two() { return f(1, 2); }",
        ];
        await fsp.writeFile(file, lines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [file]);

        await testGoToDefinition(index, file, 3, lines[2]!.indexOf("f()") + 1, file, 2);
        await testGoToDefinition(index, file, 4, lines[3]!.indexOf("f(1)") + 1, file, 2);
        await testGoToDefinition(index, file, 5, lines[4]!.indexOf("f(1, 2)") + 1, undefined, undefined, "not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("selects namespace-level using overload aliases by call argument count", async () => {
      useTypeScriptEngine("a likely definition");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-using-alias-overload-goto-"));
      try {
        const header = path.join(root, "api.hpp").replace(/\\/g, "/");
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
          '#include "api.hpp"',
          "int invalid_zero() { return left::run(); }",
          "int invalid_two() { return left::run(nullptr, nullptr); }",
          "int zero() { return alias::pick(); }",
          "int one() { return alias::pick(1); }",
          "int too_many() { return alias::pick(1, 2); }",
          "using left::pick;",
          "int direct_zero() { return pick(); }",
          "int direct_one() { return pick(1); }",
          "int direct_invalid() { return pick(1, 2); }",
        ];
        await fsp.writeFile(header, headerLines.join("\n"), "utf8");
        await fsp.writeFile(file, lines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [header, file]);

        await testGoToDefinition(index, file, 2, lines[1]!.lastIndexOf("run") + 1, undefined, undefined, "not_found");
        await testGoToDefinition(index, file, 3, lines[2]!.lastIndexOf("run") + 1, undefined, undefined, "not_found");
        await testGoToDefinition(index, file, 4, lines[3]!.lastIndexOf("pick") + 1, header, 3);
        await testGoToDefinition(index, file, 5, lines[4]!.lastIndexOf("pick") + 1, header, 4);
        await testGoToDefinition(index, file, 6, lines[5]!.lastIndexOf("pick") + 1, undefined, undefined, "not_found");
        await testGoToDefinition(index, file, 8, lines[7]!.lastIndexOf("pick") + 1, header, 3);
        await testGoToDefinition(index, file, 9, lines[8]!.lastIndexOf("pick") + 1, header, 4);
        await testGoToDefinition(index, file, 10, lines[9]!.lastIndexOf("pick") + 1, undefined, undefined, "not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("keeps overlapping default and variadic C++ using aliases unresolved", async () => {
      useTypeScriptEngine("a likely definition");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-using-alias-overlap-goto-"));
      try {
        const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
        const lines = [
          "namespace tools { int log(const char* format, ...); int log(int code); }",
          "namespace alias { using tools::log; }",
          "int call() { return alias::log(1); }",
        ];
        await fsp.writeFile(file, lines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [file]);
        const unresolved = await goToDefinition(index, {
          file,
          line: 3,
          column: lines[2]!.lastIndexOf("log") + 1,
        });
        expect(unresolved.status).toBe("not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it.each([
      {
        name: "unnamed pointer parameters",
        declarations: ["int pick(int*);", "int pick(int* value) { return 1; }"],
        call: "pick(nullptr)",
        targetLine: 2,
      },
      {
        name: "renamed reference parameters",
        declarations: ["int pick(int&);", "int pick(int& value) { return value; }"],
        call: "pick(value)",
        targetLine: 2,
      },
      {
        name: "nested callback parameter names",
        declarations: ["int pick(void (*)(int));", "int pick(void (*callback)(int value)) { return 1; }"],
        call: "pick(nullptr)",
        targetLine: 2,
      },
      {
        name: "distinct reference operators",
        declarations: ["int pick(int& value);", "int pick(int&& value);"],
        call: "pick(value)",
        targetLine: undefined,
      },
      {
        name: "distinct array-bound operators",
        declarations: ["int pick(int (*value)[2+3]) { return 1; }", "int pick(int (*value)[2*3]) { return 2; }"],
        call: "pick(nullptr)",
        targetLine: undefined,
      },
    ])("preserves C++ callable identity for $name", async ({ declarations, call, targetLine }) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-signature-goto-"));
      try {
        const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
        const lines = [...declarations, `int use(int& value) { return ${call}; }`];
        await fsp.writeFile(file, lines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [file]);
        const result = await goToDefinition(index, {
          file,
          line: 3,
          column: lines[2]!.indexOf("pick") + 1,
        });
        if (targetLine === undefined) {
          expect(result.status).toBe("not_found");
        } else {
          expect(result.status).toBe("ok");
          if (result.status !== "ok") throw new Error("Expected one C++ callable entity");
          expect(result.definition.range.start.line).toBe(targetLine);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("links namespace-qualified free definitions to bare and qualified calls", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-namespace-definition-goto-"));
      try {
        const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
        const lines = [
          "namespace tools { int run(); int call() { return run(); } }",
          "int tools::run() { return 1; }",
          "int outside() { return tools::run(); }",
          "",
        ];
        await fsp.writeFile(file, lines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [file]);

        await testGoToDefinition(index, file, 1, lines[0]!.lastIndexOf("run();") + 1, file, 2);
        await testGoToDefinition(index, file, 3, lines[2]!.lastIndexOf("run();") + 1, file, 2);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("models named, unnamed, inline, and nested C++ namespaces", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-namespace-scope-goto-"));
      try {
        const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
        const lines = [
          "namespace named { int isolated() { return 1; } }",
          "namespace { int hidden() { return 2; } }",
          "inline namespace v1 { int versioned() { return 3; } }",
          "namespace outer::inner { int nested() { return 4; } }",
          "int use_hidden() { return hidden(); }",
          "int use_versioned() { return versioned(); }",
          "int use_nested() { return outer::inner::nested(); }",
          "int invalid_bare() { return isolated(); }",
        ];
        await fsp.writeFile(file, lines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [file]);

        await testGoToDefinition(index, file, 5, lines[4]!.lastIndexOf("hidden") + 1, file, 2);
        await testGoToDefinition(index, file, 6, lines[5]!.lastIndexOf("versioned") + 1, file, 3);
        await testGoToDefinition(index, file, 7, lines[6]!.lastIndexOf("nested") + 1, file, 4);
        await testGoToDefinition(index, file, 8, lines[7]!.indexOf("isolated") + 1, undefined, undefined, "not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not resolve a qualified name through a local class in an included header", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-qualified-local-type-"));
      try {
        const types = path.join(root, "types.hpp").replace(/\\/g, "/");
        const local = path.join(root, "local.hpp").replace(/\\/g, "/");
        const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
        await fsp.writeFile(types, "namespace api {\nstruct Widget { static int get(); };\n}\n", "utf8");
        await fsp.writeFile(local, "inline void f() { struct Widget { static int get() { return 1; } }; }\n", "utf8");
        const lines = [
          '#include "types.hpp"',
          '#include "local.hpp"',
          "using namespace api;",
          "int g() { return Widget::get(); }",
        ];
        await fsp.writeFile(file, lines.join("\n"), "utf8");
        const index = await createTestIndexFromFiles(root, [types, local, file]);
        const answer = await goToDefinition(index, { file, line: 4, column: lines[3]!.indexOf("Widget") + 1 });
        expect(answer).toMatchObject({
          status: "ok",
          definition: { file: types, localName: "Widget", range: { start: { line: 2 } } },
        });
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("returns safely for an incomplete C++ base clause", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-cpp-incomplete-base-goto-"));
      try {
        const file = path.join(root, "probe.cpp").replace(/\\/g, "/");
        const source = "class Derived : public { int run() { return this->missing(); } };\n";
        await fsp.writeFile(file, source, "utf8");
        const index = await createTestIndexFromFiles(root, [file]);

        await testGoToDefinition(index, file, 1, source.indexOf("missing") + 1, undefined, undefined, "not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("Kotlin", () => {
    it("should find definition of imported function", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "kotlin");
      const mainFile = path.join(samplePath, "main.kt").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils", "helperFunction.kt").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers", "helperFromHelpers.kt").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, utilsFile, helpersFile]);

      await testGoToDefinition(index, mainFile, 6, 15, utilsFile, 3);
    });

    it("should find definition of imported class", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "kotlin");
      const mainFile = path.join(samplePath, "main.kt").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils", "helperFunction.kt").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers", "helperFromHelpers.kt").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, utilsFile, helpersFile]);

      await testGoToDefinition(index, mainFile, 7, 17, utilsFile, 7);
    });

    it("should find definition of aliased imported class", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "kotlin");
      const aliasFile = path.join(samplePath, "Aliases.kt").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils", "helperFunction.kt").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [aliasFile, utilsFile]);

      await testGoToDefinition(index, aliasFile, 3, 24, utilsFile, 7);
    });

    it("should find definition of wildcard-imported type alias", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "kotlin");
      const consumerFile = path.join(samplePath, "TypeConsumers.kt").replace(/\\/g, "/");
      const moreTypesFile = path.join(samplePath, "utils", "MoreTypes.kt").replace(/\\/g, "/");
      const helperFile = path.join(samplePath, "utils", "helperFunction.kt").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [consumerFile, moreTypesFile, helperFile]);

      await testGoToDefinition(index, consumerFile, 3, 21, moreTypesFile, 3);
    });

    it("should find definition of wildcard-imported helper functions", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "kotlin");
      const consumerFile = path.join(samplePath, "TypeConsumers.kt").replace(/\\/g, "/");
      const moreTypesFile = path.join(samplePath, "utils", "MoreTypes.kt").replace(/\\/g, "/");
      const helperFile = path.join(samplePath, "utils", "helperFunction.kt").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [consumerFile, moreTypesFile, helperFile]);

      await testGoToDefinition(index, consumerFile, 12, 10, helperFile, 3);
    });

    it("resolves property and method navigation on a typed receiver", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-member-goto-"));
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

        await testGoToDefinition(index, file, 12, columnOf(12, "payload"), file, 2);
        await testGoToDefinition(index, file, 13, columnOf(13, "ping"), file, 3);
        await testGoToDefinition(index, file, 16, columnOf(16, "payload"), file, 6);
        await testGoToDefinition(index, file, 10, columnOf(10, "payload"), file, 10);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves CJK, Hangul, and supplementary-plane names across packages and keeps a same-named decoy out", async () => {
      useTypeScriptEngine("the package of a Java or Kotlin file");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-unicode-goto-"));
      try {
        const { cls, fn, astral } = KOTLIN_UNICODE_NAMES;
        const paths = await writeFixtureFiles(root, KOTLIN_UNICODE_SOURCES);
        const defs = paths[KOTLIN_UNICODE_FILES.defs]!;
        const use = paths[KOTLIN_UNICODE_FILES.use]!;
        const decoy = paths[KOTLIN_UNICODE_FILES.decoy]!;
        const useLines = KOTLIN_UNICODE_LINES[KOTLIN_UNICODE_FILES.use]!;
        const decoyLines = KOTLIN_UNICODE_LINES[KOTLIN_UNICODE_FILES.decoy]!;
        const index = await createTestIndexFromFiles(root, Object.values(paths));

        // The client's imports, its construction of the class, and its calls reach the declarations in `app`. `fn`
        // follows `astral` on line 9, so its column counts the two UTF-16 code units of U+20BB7.
        await testGoToDefinition(index, use, 3, columnInLines(useLines, 3, cls), defs, 3);
        await testGoToDefinition(index, use, 4, columnInLines(useLines, 4, fn), defs, 5);
        await testGoToDefinition(index, use, 5, columnInLines(useLines, 5, astral), defs, 7);
        await testGoToDefinition(index, use, 8, columnInLines(useLines, 8, cls), defs, 3);
        await testGoToDefinition(index, use, 9, columnInLines(useLines, 9, astral), defs, 7);
        await testGoToDefinition(index, use, 9, columnInLines(useLines, 9, fn), defs, 5);
        // A member of the constructed value is found through the class name.
        await testGoToDefinition(index, use, 9, columnInLines(useLines, 9, "made.x") + "made.".length, defs, 3);

        // The decoy package reaches its own declarations, never those of `app`.
        await testGoToDefinition(index, decoy, 9, columnInLines(decoyLines, 9, astral), decoy, 7);
        await testGoToDefinition(index, decoy, 9, columnInLines(decoyLines, 9, fn), decoy, 5);
        await testGoToDefinition(index, decoy, 9, columnInLines(decoyLines, 9, cls), decoy, 3);

        // The detailed graph agrees: every name in `app` is called from `useNames` alone and every name in the decoy
        // package from `useDecoys` alone. Kotlin writes the construction of a class as a call, so it is a `calls` edge.
        const graph = await buildSymbolGraphDetailed(index);
        const callersOf = (targetFile: string, targetName: string): string[] =>
          graph.edges
            .filter((edge) => {
              const node = graph.nodes.get(edge.to);
              return (
                edge.label === "calls" &&
                node?.name === targetName &&
                fileIdentityKey(node.file) === fileIdentityKey(targetFile)
              );
            })
            .map((edge) => graph.nodes.get(edge.from)?.name)
            .filter((name): name is string => !!name)
            .sort();
        for (const name of [cls, fn, astral]) {
          expect(callersOf(defs, name), `callers of ${name} in app`).toEqual(["useNames"]);
          expect(callersOf(decoy, name), `callers of ${name} in the decoy package`).toEqual(["useDecoys"]);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves Swift quoted and plain names across imports and receiver calls without choosing a same-named owner", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-swift-quoted-goto-"));
      try {
        const paths = await writeFixtureFiles(root, SWIFT_QUOTED_SOURCES);
        const index = await createTestIndexFromFiles(root, Object.values(paths));
        const site = (name: string, line: number, token: string, occurrence = 0) =>
          swiftQuotedSite(paths, name, line, token, occurrence);
        for (const [use, target, line] of [
          [site("Api.swift", 5, "helper"), "Api.swift", 4],
          [site("Api.swift", 5, "helper", 1), "Api.swift", 4],
          [site("Use.swift", 4, "top"), "Api.swift", 1],
          [site("Use.swift", 5, "`top`"), "Api.swift", 1],
          [site("Use.swift", 6, "regular"), "Api.swift", 2],
          [site("Use.swift", 7, "`regular`"), "Api.swift", 2],
          [site("Use.swift", 10, "Widget"), "Api.swift", 3],
          [site("Use.swift", 13, "`Widget`"), "Api.swift", 3],
          [site("Use.swift", 11, "helper"), "Api.swift", 4],
          [site("Use.swift", 12, "`helper`"), "Api.swift", 4],
          [site("Use.swift", 16, "`helper`"), "Api.swift", 8],
          [site("Imports.swift", 1, "`Widget`"), "Api.swift", 3],
          [site("Imports.swift", 2, "`top`"), "Api.swift", 1],
          [site("Extension.swift", 1, "Widget"), "Api.swift", 3],
          [site("Extension.swift", 4, "`Plain`"), "Api.swift", 7],
          [site("Extension.swift", 2, "`helper`"), "Api.swift", 4],
          [site("Extension.swift", 5, "helper"), "Api.swift", 8],
          [site("Api.swift", 13, "`class`"), "Api.swift", 12],
          [site("Api.swift", 16, "`default`"), "Api.swift", 15],
          [site("Other.swift", 4, "helper"), "Other.swift", 2],
          [site("Other.swift", 4, "`default`"), "Other.swift", 5],
          [site("Api.swift", 19, "`plainOnly`"), "Api.swift", 18],
          [site("Use.swift", 18, "`plainOnly`"), "Api.swift", 18],
          [site("Use.swift", 19, "`plainOnly`"), "Api.swift", 18],
          [site("Other.swift", 6, "plainOnly"), "Other.swift", 6],
        ] as const) {
          await testGoToDefinition(index, use.file, use.line, use.column, paths[target]!, line);
        }
        const imported = index.byFile.get(fileIdentityKey(paths["Imports.swift"]!));
        const namedImports = imported?.imports.filter((binding) => binding.kind === "named");
        expect(namedImports?.map((binding) => binding.local)).toEqual(["`Widget`", "`top`"]);
        expect(namedImports?.map((binding) => binding.resolved)).toEqual([paths["Api.swift"], paths["Api.swift"]]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves Kotlin quoted receiver bindings and keeps inherited members ahead of import aliases", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-quoted-scope-goto-"));
      try {
        const paths = await writeFixtureFiles(root, KOTLIN_QUOTED_SCOPE_SOURCES);
        const index = await createTestIndexFromFiles(root, Object.values(paths));
        const { value, gadget, receivers, api, aliases } = KOTLIN_QUOTED_SCOPE_FILES;
        const cases: Array<[string, number, string, string, number]> = [
          ...[2, 3, 6, 10, 13, 14].map((line): [string, number, string, string, number] => [
            receivers,
            line,
            "work",
            value,
            2,
          ]),
          [gadget, 3, "work", gadget, 2],
          [aliases, 5, "mark()", aliases, 4],
          [aliases, 6, "mark()", api, 3],
          [aliases, 10, "Widget", aliases, 8],
          [aliases, 12, "Widget }", aliases, 12],
          [aliases, 13, "mark }", aliases, 13],
        ];
        for (const [file, line, token, target, targetLine] of cases) {
          const column = columnInLines(KOTLIN_QUOTED_SCOPE_LINES[file]!, line, token);
          await testGoToDefinition(index, paths[file]!, line, column, paths[target]!, targetLine);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves backtick-quoted and plain spellings of one Kotlin declaration across packages and keeps the decoy out", async () => {
      useTypeScriptEngine("a receiver in Kotlin");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-quoted-goto-"));
      try {
        const paths = await writeFixtureFiles(root, KOTLIN_QUOTED_SOURCES);
        const defs = paths[KOTLIN_QUOTED_FILES.defs]!;
        const boxed = paths[KOTLIN_QUOTED_FILES.boxed]!;
        const use = paths[KOTLIN_QUOTED_FILES.use]!;
        const pkgUse = paths[KOTLIN_QUOTED_FILES.quotedPackageUse]!;
        const javaUse = paths[KOTLIN_QUOTED_FILES.java]!;
        const decoy = paths[KOTLIN_QUOTED_FILES.decoy]!;
        const useLines = KOTLIN_QUOTED_LINES[KOTLIN_QUOTED_FILES.use]!;
        const pkgLines = KOTLIN_QUOTED_LINES[KOTLIN_QUOTED_FILES.quotedPackageUse]!;
        const javaLines = KOTLIN_QUOTED_LINES[KOTLIN_QUOTED_FILES.java]!;
        const decoyLines = KOTLIN_QUOTED_LINES[KOTLIN_QUOTED_FILES.decoy]!;
        const index = await createTestIndexFromFiles(root, Object.values(paths));

        await testGoToDefinition(index, use, 3, columnInLines(useLines, 3, "Widget"), defs, 3);
        await testGoToDefinition(index, use, 4, columnInLines(useLines, 4, "`quoted name`"), defs, 5);
        await testGoToDefinition(index, use, 5, columnInLines(useLines, 5, "`plainName`"), defs, 7);
        await testGoToDefinition(index, use, 9, columnInLines(useLines, 9, "Boxed"), boxed, 3);
        await testGoToDefinition(index, use, 13, columnInLines(useLines, 13, "Alias(3)"), defs, 5);
        await testGoToDefinition(index, use, 13, columnInLines(useLines, 13, "`Alias`(4)"), defs, 5);
        await testGoToDefinition(index, use, 11, columnInLines(useLines, 11, "Widget"), defs, 3);
        await testGoToDefinition(index, pkgUse, 3, columnInLines(pkgLines, 3, "Boxed"), boxed, 3);
        await testGoToDefinition(index, javaUse, 3, columnInLines(javaLines, 3, "Widget"), defs, 3);
        await testGoToDefinition(index, javaUse, 6, columnInLines(javaLines, 6, "Widget"), defs, 3);
        await testGoToDefinition(index, decoy, 9, columnInLines(decoyLines, 9, "`quoted name`"), decoy, 5);
        await testGoToDefinition(index, decoy, 9, columnInLines(decoyLines, 9, "plainName"), decoy, 7);

        const graph = await buildSymbolGraphDetailed(index);
        const callersOf = (targetFile: string, targetName: string): string[] => {
          const targetKey = fileIdentityKey(targetFile);
          const callers: string[] = [];
          for (const edge of graph.edges) {
            if (edge.label !== "calls") continue;
            const callee = graph.nodes.get(edge.to);
            if (callee?.name !== targetName || fileIdentityKey(callee.file) !== targetKey) continue;
            const caller = graph.nodes.get(edge.from)?.name;
            if (caller !== undefined) callers.push(caller);
          }
          return [...new Set(callers)].sort();
        };
        expect(callersOf(defs, "`quoted name`"), "callers of quoted name in app").toEqual(["useNames"]);
        expect(callersOf(defs, "plainName"), "callers of plainName in app").toEqual(["useNames"]);
        expect(callersOf(decoy, "`quoted name`"), "callers of quoted name in the decoy package").toEqual(["useDecoys"]);
        expect(callersOf(decoy, "plainName"), "callers of plainName in the decoy package").toEqual(["useDecoys"]);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves quoted Kotlin boundary names without linking shadowed aliases or foreign-package decoys", async () => {
      useTypeScriptEngine("the package of a Java or Kotlin file");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-quoted-boundary-goto-"));
      try {
        const paths = await writeFixtureFiles(root, KOTLIN_QUOTED_BOUNDARY_SOURCES);
        const index = await createTestIndexFromFiles(root, Object.values(paths));
        const { defs, peer, javaDef, use, collisions, star, nestedStar, nestedReverse, javaUse, javaStar, decoy } =
          KOTLIN_QUOTED_BOUNDARY_FILES;
        const cases: Array<[string, number, string, string, number]> = [
          [use, 17, "`Gadget`", defs, 2],
          [use, 17, "PlainAlias", defs, 3],
          [use, 17, "`-JsonWriter`", defs, 4],
          [use, 17, "JsonWriter,", defs, 5],
          [use, 17, "`123Widget`", defs, 6],
          [use, 17, "AliasType", defs, 13],
          [use, 17, "JavaThing", javaDef, 2],
          [use, 18, "`fun`", defs, 7],
          [use, 18, "`is`", defs, 8],
          [use, 18, "`in`", defs, 9],
          [use, 18, "`with space`", defs, 10],
          [use, 19, "TaskAlias", defs, 11],
          [use, 19, "`TaskAlias`", defs, 11],
          [use, 19, "task(3)", defs, 11],
          [use, 19, "`task`", defs, 11],
          [use, 21, "`produce`", defs, 14],
          [collisions, 6, "`Space Name`", defs, 16],
          [collisions, 6, "SpaceName", defs, 17],
          [collisions, 6, "lowercase", defs, 18],
          [collisions, 6, "`Lowercase`", defs, 19],
          [peer, 2, "Gadget", defs, 2],
          [peer, 2, "task(1)", defs, 11],
          [peer, 2, "`task`", defs, 11],
          [star, 3, "Gadget", defs, 2],
          [star, 3, "task(1)", defs, 11],
          [star, 3, "`task`", defs, 11],
          [star, 3, "`is`", defs, 8],
          [nestedStar, 3, "`Inner`", defs, 15],
          [nestedStar, 4, "`Inner`", defs, 15],
          [nestedReverse, 3, "QuotedInner", defs, 20],
          [nestedReverse, 4, "QuotedInner", defs, 20],
          [javaUse, 3, "Gadget", defs, 2],
          [javaStar, 3, "Gadget", defs, 2],
          [javaStar, 3, "JavaThing", javaDef, 2],
        ];
        for (const [file, line, token, target, targetLine] of cases) {
          const column = columnInLines(KOTLIN_QUOTED_BOUNDARY_LINES[file]!, line, token);
          await testGoToDefinition(index, paths[file]!, line, column, paths[target]!, targetLine);
        }
        const nested = await goToDefinition(index, {
          file: paths[nestedStar]!,
          line: 3,
          column: columnInLines(KOTLIN_QUOTED_BOUNDARY_LINES[nestedStar]!, 3, "`Inner`"),
        });
        expect(nested.status).toBe("ok");
        if (nested.status === "ok") expect(nested.definition.localName).toBe("Inner");
        const reverseNested = await goToDefinition(index, {
          file: paths[nestedReverse]!,
          line: 3,
          column: columnInLines(KOTLIN_QUOTED_BOUNDARY_LINES[nestedReverse]!, 3, "QuotedInner"),
        });
        expect(reverseNested.status).toBe("ok");
        if (reverseNested.status === "ok") expect(reverseNested.definition.localName).toBe("`QuotedInner`");

        const graph = await buildSymbolGraphDetailed(index);
        const edgesFrom = (file: string, name: string) => {
          const caller = [...graph.nodes.values()].find((node) => node.file === paths[file] && node.name === name);
          expect(caller, `${file}::${name}`).toBeDefined();
          return graph.edges.flatMap((edge) => {
            if (edge.from !== caller?.id) return [];
            const target = graph.nodes.get(edge.to);
            return target ? [{ label: edge.label, file: target.file, name: target.name }] : [];
          });
        };
        for (const [file, caller, target, name] of [
          [use, "taskCalls", defs, "`task`"],
          [peer, "peer", defs, "`task`"],
          [star, "star", defs, "`task`"],
          [nestedStar, "makeNested", defs, "Inner"],
          [nestedReverse, "createReverse", defs, "`QuotedInner`"],
        ]) {
          const edges = edgesFrom(file!, caller!);
          expect(edges).toContainEqual({ label: "calls", file: paths[target!], name });
          expect(edges.some((edge) => edge.file === paths[decoy])).toBe(false);
        }
        expect(edgesFrom(use, "shadow").some((edge) => edge.file === paths[defs] && edge.name === "`task`")).toBe(
          false,
        );
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("Swift", () => {
    it("keeps a Swift type name on its type when a member shares the spelling", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-swift-type-member-goto-"));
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
        // Inheritance clause, property type, and parameter type name the protocol, never the member `I`.
        await testGoToDefinition(index, file, 2, second.indexOf(": I") + 3, file, 1);
        await testGoToDefinition(index, file, 2, second.indexOf("f: I") + 4, file, 1);
        await testGoToDefinition(index, file, 2, second.indexOf("p: I") + 4, file, 1);
        // The unqualified call is the member of the class.
        await testGoToDefinition(index, file, 2, second.indexOf("{ I()") + 3, file, 2);
        // A base class named in the header is the class, not its method of the same spelling.
        await testGoToDefinition(index, file, 4, lines[3]!.indexOf(": Base") + 3, file, 3);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("should find definition of imported function", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "swift");
      const mainFile = path.join(samplePath, "main.swift").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "Utils.swift").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "Helpers.swift").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, utilsFile, helpersFile]);

      await testGoToDefinition(index, mainFile, 5, 21, utilsFile, 1);
    });

    it("should find definition of imported struct", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "swift");
      const mainFile = path.join(samplePath, "main.swift").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "Utils.swift").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "Helpers.swift").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, utilsFile, helpersFile]);

      await testGoToDefinition(index, mainFile, 6, 23, utilsFile, 5);
    });

    it("should find definition of imported static factory type", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "swift");
      const usageFile = path.join(samplePath, "AdvancedUsage.swift").replace(/\\/g, "/");
      const staticMembersFile = path.join(samplePath, "StaticMembers.swift").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "Utils.swift").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [usageFile, staticMembersFile, utilsFile]);

      await testGoToDefinition(index, usageFile, 4, 10, staticMembersFile, 6);
    });
  });

  describe("Zig", () => {
    it("should find definition of imported function member", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "zig");
      const mainFile = path.join(samplePath, "main.zig").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers.zig").replace(/\\/g, "/");
      const mathFile = path.join(samplePath, "math.zig").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, helpersFile, mathFile]);

      await testGoToDefinition(index, mainFile, 5, 43, helpersFile, 1);
    });

    it("should find definition of imported type member", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "zig");
      const mainFile = path.join(samplePath, "main.zig").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers.zig").replace(/\\/g, "/");
      const mathFile = path.join(samplePath, "math.zig").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [mainFile, helpersFile, mathFile]);

      await testGoToDefinition(index, mainFile, 5, 23, mathFile, 1);
    });
  });

  describe("JVM authoritative package imports", () => {
    it("withholds incomplete wildcard function and factory calls without losing proven types", async () => {
      useTypeScriptEngine("a JVM package with a file that nobody could read");
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-jvm-incomplete-wildcard-goto-"));
      try {
        const sources = jvmIncompleteWildcardSources();
        const paths = await writeFixtureFiles(root, sources);
        const index = await createTestIndexFromFiles(root, Object.values(paths));
        for (const row of [...JVM_INCOMPLETE_WILDCARD_CALLS, ...JVM_INCOMPLETE_WILDCARD_CALLABLE_REFERENCES]) {
          const text = sources[row.file]!.split("\n")[row.line - 1]!;
          const result = await goToDefinition(index, {
            file: paths[row.file]!,
            line: row.line,
            column: text.lastIndexOf(row.name) + 1,
          });
          expect(result.status, row.caller).toBe(row.target ? "ok" : "not_found");
          if (row.target && result.status === "ok") expect(result.definition.file).toBe(paths[row.target.file]);
        }
        for (const row of JVM_INCOMPLETE_WILDCARD_TYPES) {
          await testGoToDefinition(
            index,
            paths[row.file]!,
            row.line,
            columnInLines(sources[row.file]!.split("\n"), row.line, row.name),
            paths[row.target.file]!,
            row.target.line,
          );
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("navigates only to declared imports while retaining nested-type fallback", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-jvm-authoritative-package-goto-"));
      try {
        const paths = await writeFixtureFiles(root, JVM_PACKAGE_IMPORT_SOURCES);
        const index = await createTestIndexFromFiles(root, Object.values(paths));
        for (const row of JVM_PACKAGE_IMPORT_CASES) {
          const lines = JVM_PACKAGE_IMPORT_SOURCES[row.file]!.split("\n");
          for (const line of [2, 3]) {
            const result = await goToDefinition(index, {
              file: paths[row.file]!,
              line,
              column: columnInLines(lines, line, row.name),
            });
            expect(result.status, `${row.file}:${line}`).toBe(row.target ? "ok" : "not_found");
            if (row.target && result.status === "ok") {
              expect(result.definition.file, row.file).toBe(paths[row.target.file]);
              expect(result.definition.range.start.line, row.file).toBe(row.target.line);
            }
          }
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("Java", () => {
    it("binds switch labels and lambda parameters without capturing fields", async () => {
      useTypeScriptEngine("a label of a Java switch");
      await withBatch3Fixture("cg-java-switch-lambda-", JAVA_BATCH5_SOURCES, async (fixture) => {
        await eachIndexMode(fixture, (index) => expectJavaBatch5(fixture, index));
      });
    });

    it("resolves record components inside the record, its compact constructor, and inner classes only", async () => {
      await withBatch3Fixture("cg-java-record-components-", JAVA_RECORD_SOURCES, async (fixture) => {
        await eachIndexMode(fixture, (index) => expectJavaRecordComponents(fixture, index));
      });
    });

    it("stops at a lambda, loop, catch, resource, or pattern variable that hides a record component", async () => {
      await withBatch3Fixture("cg-java-record-binders-", JAVA_BINDER_SOURCES, async (fixture) => {
        await eachIndexMode(fixture, (index) => expectJavaBinderForms(fixture, index));
      });
    });

    it("should find definition of imported annotation types", async () => {
      const index = await createTestIndex("java");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "java");
      const consumerFile = path.join(samplePath, "AnnotationConsumer.java").replace(/\\/g, "/");
      const annotationFile = path.join(samplePath, "AnnotationTypes.java").replace(/\\/g, "/");

      await testGoToDefinition(index, consumerFile, 5, 2, annotationFile, 3);
    });

    it("should find definition of imported static method", async () => {
      const index = await createTestIndex("java");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "java");
      const mainFile = path.join(samplePath, "main.java").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils", "Utils.java").replace(/\\/g, "/");
      // Test go-to-definition on Utils.helperFunction() call line 8 col 11
      await testGoToDefinition(index, mainFile, 8, 11, utilsFile, 4);
    });

    it("should find definition of static nested class", async () => {
      const index = await createTestIndex("java");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "java");
      const mainFile = path.join(samplePath, "main.java").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils", "Utils.java").replace(/\\/g, "/");
      // Test go-to-definition on new Utils.UtilityClass() UtilityClass line 9 col 15
      await testGoToDefinition(index, mainFile, 9, 15, utilsFile, 5);
    });

    it("should find definition of wildcard-imported nested type", async () => {
      const index = await createTestIndex("java");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "java");
      const wildcardFile = path.join(samplePath, "WildcardImports.java").replace(/\\/g, "/");
      const packageFile = path.join(samplePath, "pkg", "PackageTypes.java").replace(/\\/g, "/");

      await testGoToDefinition(index, wildcardFile, 6, 16, packageFile, 4);
    });

    it("should find definition of wildcard-imported package interfaces across files", async () => {
      const index = await createTestIndex("java");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "java");
      const wildcardFile = path.join(samplePath, "WildcardImports.java").replace(/\\/g, "/");
      const packageFile = path.join(samplePath, "pkg", "PackageService.java").replace(/\\/g, "/");

      await testGoToDefinition(index, wildcardFile, 8, 3, packageFile, 3);
    });

    it("should find definition of static wildcard-imported methods", async () => {
      const index = await createTestIndex("java");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "java");
      const wildcardFile = path.join(samplePath, "StaticWildcardImports.java").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils", "Utils.java").replace(/\\/g, "/");

      await testGoToDefinition(index, wildcardFile, 7, 5, utilsFile, 4);
    });

    it("resolves receiver method calls through typed locals", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-java-method-goto-receiver-"));
      try {
        const serviceFile = path.join(root, "Service.java").replace(/\\/g, "/");
        await fsp.writeFile(
          serviceFile,
          [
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
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [serviceFile]);
        const callLine = "    return service.run(1) + new Other().run(2);";

        await testGoToDefinition(
          index,
          serviceFile,
          10,
          callLine.indexOf("service.run") + "service.".length + 1,
          serviceFile,
          2,
        );
        await testGoToDefinition(
          index,
          serviceFile,
          10,
          callLine.indexOf("Other().run") + "Other().".length + 1,
          serviceFile,
          5,
        );
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves a static import alias that differs only by an ignorable character", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-java-unicode-import-goto-"));
      try {
        const utilFile = path.join(root, "demo", "Util.java").replace(/\\/g, "/");
        const consumerFile = path.join(root, "demo", "Consumer.java").replace(/\\/g, "/");
        await fsp.mkdir(path.dirname(utilFile), { recursive: true });
        await fsp.writeFile(
          utilFile,
          ["package demo;", "class Util\u200c {", "  static void helper() {}", "}", ""].join("\n"),
          "utf8",
        );
        await fsp.writeFile(
          consumerFile,
          [
            "package demo;",
            "import static demo.Util.helper;",
            "class Consumer {",
            "  void run() {",
            "    helper();",
            "  }",
            "}",
            "",
          ].join("\n"),
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [utilFile, consumerFile]);
        const module = index.byFile.get(fileIdentityKey(consumerFile));
        const imported = module?.imports.find((imp) => imp.kind === "named");

        expect(imported).toBeDefined();
        if (!module || !imported || imported.kind !== "named") return;
        imported.local = "help\u200cer";
        const result = namedImportStageFor(JAVA_SUPPORT.id)(index, module, consumerFile, JAVA_SUPPORT, "helper");

        expect(result?.status).toBe("ok");
        if (result?.status === "ok") {
          expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(utilFile));
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves an unqualified call to the same-file method, not a same-named method in another class", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-java-method-goto-unqualified-"));
      try {
        const mainFile = path.join(root, "Main.java").replace(/\\/g, "/");
        await fsp.writeFile(
          mainFile,
          [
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
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [mainFile]);
        await testGoToDefinition(index, mainFile, 4, 5, mainFile, 2);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("C#", () => {
    it("binds query ranges and ignores pointer-shaped multiplication", async () => {
      await withBatch3Fixture("cg-csharp-query-pointer-", CSHARP_BATCH5_SOURCES, async (fixture) => {
        await eachIndexMode(fixture, (index) => expectCsharpBatch5(fixture, index));
      });
    });

    it("keeps the call edge of T.Static() beside a field, property, local, or parameter typed T", async () => {
      await withBatch3Fixture("cg-csharp-static-receiver-", CSHARP_STATIC_RECEIVER_SOURCES, async (fixture) => {
        await eachIndexMode(fixture, (index) => expectStaticReceiverEdges(fixture, index));
      });
    });

    it("resolves record components and primary-constructor parameters inside their own type", async () => {
      await withBatch3Fixture("cg-csharp-record-components-", CSHARP_RECORD_SOURCES, async (fixture) => {
        await eachIndexMode(fixture, (index) => expectCsharpRecordComponents(fixture, index));
      });
    });

    it("resolves attribute names with and without the Attribute suffix", async () => {
      await withBatch3Fixture("cg-csharp-attribute-names-", CSHARP_ATTRIBUTE_SOURCES, async (fixture) => {
        await eachIndexMode(fixture, (index) => expectCsharpAttributeNames(fixture, index));
      });
    });

    it("keeps a nearer binder beside a header parameter", async () => {
      await withBatch3Fixture("cg-csharp-header-binders-", CSHARP_BINDER_SOURCES, async (fixture) => {
        await eachIndexMode(fixture, (index) => expectCsharpBinderForms(fixture, index));
      });
    });

    it("reads base-constructor arguments as expressions, not as base types", async () => {
      await withBatch3Fixture("cg-csharp-heritage-arguments-", CSHARP_HERITAGE_SOURCES, async (fixture) => {
        await eachIndexMode(fixture, (index) => expectCsharpHeritageArguments(fixture, index));
      });
    });

    it("keeps the type reading for a header parameter named like its own type", async () => {
      await withBatch3Fixture("cg-csharp-color-color-header-", CSHARP_COLOR_COLOR_SOURCES, async (fixture) => {
        await eachIndexMode(fixture, (index) => expectCsharpColorColorHeaders(fixture, index));
      });
    });

    it("agrees between goto and references for members of other parts and base classes", async () => {
      await withBatch3Fixture("cg-csharp-header-outer-members-", CSHARP_PARTIAL_SOURCES, async (fixture) => {
        await eachIndexMode(fixture, (index) => expectCsharpPartialAndInheritedMembers(fixture, index));
      });
    });

    it("keeps a warm build equal to a cold one through edits, deletes, and renames of a part or a twin", async () => {
      await withBatch3Fixture("cg-csharp-part-edits-", CSHARP_PARTIAL_SOURCES, expectPartialPartThroughEdits);
      await withBatch3Fixture("cg-csharp-twin-edits-", CSHARP_ATTRIBUTE_SOURCES, expectAttributeTwinThroughEdits);
    });

    it("keeps named argument goto and references correct through declaration edits and cache reopen", async () => {
      await withBatch3Fixture(
        "cg-csharp-named-argument-edits-",
        CSHARP_NAMED_ARGUMENT_SOURCES,
        expectCsharpNamedArgumentsThroughEdits,
      );
    });

    it("resolves proven designators and leaves anonymous labels unbound", async () => {
      await withBatch3Fixture("cg-csharp-designators-", CSHARP_DESIGNATOR_SOURCES, async (fixture) => {
        await eachIndexMode(fixture, (index) => expectCsharpDesignators(fixture, index));
      });
    });

    it("does not let an unreadable peer hide the parameter of a record struct declared under #if", async () => {
      failNativeTreeReconstructionFor(CSHARP_TWIN_NO_TREE_MARKER);
      try {
        await withBatch3Fixture("cg-csharp-twin-record-structs-", CSHARP_TWIN_SOURCES, async (fixture) => {
          await eachIndexMode(fixture, (index) => expectCsharpTwinRecordStructs(fixture, index));
        });
      } finally {
        __resetNativeTreeSitterBindingForTests();
      }
    });

    it("should find definition of static method", async () => {
      const index = await createTestIndex("csharp");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "csharp");
      const mainFile = path.join(samplePath, "Main.cs").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "Utils.cs").replace(/\\/g, "/");
      // UtilsClass.HelperFunction() on 'H' line 7 col 16
      await testGoToDefinition(index, mainFile, 7, 16, utilsFile, 3);
    });

    it("should find definition of nested class", async () => {
      const index = await createTestIndex("csharp");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "csharp");
      const mainFile = path.join(samplePath, "Main.cs").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "Utils.cs").replace(/\\/g, "/");
      // new UtilsClass.UtilityClass() on 'U' UtilityClass line 8 col 20
      await testGoToDefinition(index, mainFile, 8, 20, utilsFile, 4);
    });

    it("should find definition of namespace member", async () => {
      const index = await createTestIndex("csharp");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "csharp");
      const mainFile = path.join(samplePath, "Main.cs").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "Utils.cs").replace(/\\/g, "/");
      // UtilsClass.HelperFunction() on 'U' UtilsClass line 7 col 5
      await testGoToDefinition(index, mainFile, 7, 5, utilsFile, 2);
    });

    it("should find definition of alias", async () => {
      const index = await createTestIndex("csharp");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "csharp");
      const mainFile = path.join(samplePath, "Main.cs").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "Utils.cs").replace(/\\/g, "/");
      // UUtils.HelperFunction() on 'U' UUtils line 10 col 5
      await testGoToDefinition(index, mainFile, 10, 5, utilsFile, 2);
    });

    it("does not navigate dynamic parameter or block-local calls to an in-scope C# alias", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-binding-goto-"));
      try {
        const files = await writeFixtureFiles(root, CSHARP_ALIAS_SHADOW_FILES);
        const index = await createTestIndexFromFiles(root, Object.values(files));
        for (const line of [CSHARP_ALIAS_SHADOW_SITES.visible, CSHARP_ALIAS_SHADOW_SITES.restored]) {
          await testGoToDefinition(
            index,
            files["Use.cs"]!,
            line,
            columnInLines(CSHARP_ALIAS_SHADOW_LINES, line, "Run"),
            files["Second.cs"]!,
            1,
          );
        }
        for (const line of [CSHARP_ALIAS_SHADOW_SITES.parameter, CSHARP_ALIAS_SHADOW_SITES.local]) {
          const result = await goToDefinition(index, {
            file: files["Use.cs"]!,
            line,
            column: columnInLines(CSHARP_ALIAS_SHADOW_LINES, line, "Run"),
          });
          expect(result.status).toBe("not_found");
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it.each(CSHARP_ALIAS_TYPE_FORMS)("keeps C# $name separate from same-named parameters", async (form) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-type-goto-"));
      try {
        const fixture = csharpAliasTypeFixture(form);
        const files = await writeFixtureFiles(root, fixture.files);
        const index = await createTestIndexFromFiles(root, Object.values(files));
        const result = await goToDefinition(index, {
          file: files["Use.cs"]!,
          line: fixture.use,
          column: columnInLines(fixture.lines, fixture.use, "B"),
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.definition.file).toBe(form.aliasUse ? files["Second.cs"] : files["Use.cs"]);
          expect(result.definition.localName).toBe(form.aliasUse ? "Second" : "B");
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it.each(CSHARP_INSTANTIATED_RECEIVER_SCOPES)("navigates C# generic receiver arities through %s", async (scope) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-instantiated-goto-"));
      try {
        const fixture = csharpInstantiatedReceiverFixture(scope);
        const files = await writeFixtureFiles(root, fixture.files);
        const index = await createTestIndexFromFiles(root, Object.values(files));
        await expectInstantiatedReceiverGoto(index, files, fixture);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it.each(CSHARP_DOTTED_USING_CASES)("navigates C# dotted roots on $name", async (testCase) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-dotted-using-goto-"));
      try {
        const files = await writeFixtureFiles(root, testCase.files);
        const index = await createTestIndexFromFiles(root, Object.values(files));
        await expectDottedUsingGoto(index, files, testCase);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it.each(CSHARP_INHERITED_ALIAS_CASES)("binds C# $name before a using alias ($outcome)", async (testCase) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-inherited-alias-goto-"));
      try {
        const files = await writeFixtureFiles(root, testCase.files);
        const index = await createTestIndexFromFiles(root, Object.values(files));
        await expectInheritedAliasGoto(index, files, testCase);
        await expectInheritedAliasName(index, files, testCase);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it.each(CSHARP_INHERITED_TYPE_CASES)("navigates C# type positions beside an inherited $name", async (testCase) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-inherited-types-goto-"));
      try {
        const files = await writeFixtureFiles(root, testCase.files);
        const index = await createTestIndexFromFiles(root, Object.values(files));
        await expectInheritedTypeConsumers(index, files, testCase);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it.each(CSHARP_INHERITED_ALIAS_CALL_CASES)("navigates C# $name before an alias", async (testCase) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-inherited-overload-goto-"));
      try {
        const files = await writeFixtureFiles(root, testCase.files);
        const index = await createTestIndexFromFiles(root, Object.values(files));
        await expectInheritedAliasCallConsumers(index, files, testCase);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves local and global static usings by owner and arity and rejects their conflicting members", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-using-static-goto-"));
      try {
        const utilFile = path.join(root, "Util.cs").replace(/\\/g, "/");
        const useFile = path.join(root, "Use.cs").replace(/\\/g, "/");
        const decoyUseFile = path.join(root, "DecoyUse.cs").replace(/\\/g, "/");
        const globalFile = path.join(root, "Global.cs").replace(/\\/g, "/");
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
        const globalLines = [
          "global using static P.Util;",
          "namespace T;",
          "public class G {",
          "  public int A() => Go();",
          "}",
        ];
        await fsp.writeFile(utilFile, `${utilLines.join("\n")}\n`, "utf8");
        await fsp.writeFile(useFile, `${useLines.join("\n")}\n`, "utf8");
        await fsp.writeFile(decoyUseFile, `${decoyUseLines.join("\n")}\n`, "utf8");
        await fsp.writeFile(globalFile, `${globalLines.join("\n")}\n`, "utf8");
        const index = await createTestIndexFromFiles(root, [utilFile, useFile, decoyUseFile, globalFile]);
        await testGoToDefinition(index, useFile, 4, useLines[3]!.indexOf("Go") + 1, utilFile, 3);
        await testGoToDefinition(index, useFile, 5, useLines[4]!.indexOf("Two") + 1, utilFile, 4);
        await testGoToDefinition(index, useFile, 6, useLines[5]!.indexOf("Two") + 1, utilFile, 5);
        const conflicting = await goToDefinition(index, {
          file: decoyUseFile,
          line: 4,
          column: decoyUseLines[3]!.indexOf("Go") + 1,
        });
        expect(conflicting.status).toBe("not_found");
        const globalGoto = await goToDefinition(index, {
          file: globalFile,
          line: 4,
          column: globalLines[3]!.indexOf("Go") + 1,
        });
        expect(globalGoto.status).toBe("ok");
        if (globalGoto.status !== "ok") throw new Error("Expected global static target");
        expect(globalGoto.definition.file).toBe(utilFile);
        expect(globalGoto.definition.range.start.line).toBe(3);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves types through a using namespace declared in several files and by namespace-qualified calls", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-using-namespace-goto-"));
      try {
        const mixFile = path.join(root, "Mix.cs").replace(/\\/g, "/");
        const otherFile = path.join(root, "more", "Other.cs").replace(/\\/g, "/");
        await fsp.mkdir(path.join(root, "more"), { recursive: true });
        const decoyFile = path.join(root, "Decoy.cs").replace(/\\/g, "/");
        const useFile = path.join(root, "Use.cs").replace(/\\/g, "/");
        const useLines = [
          "using P;",
          "namespace Q;",
          "public class Use {",
          "  public int A() => Mix.M(1);",
          "  public object B() => new Other();",
          "  public int C() => R.Mix.M(1);",
          "}",
        ];
        await fsp.writeFile(
          mixFile,
          "namespace P;\npublic class Mix {\n  public static int M(int a) => a;\n}\n",
          "utf8",
        );
        await fsp.writeFile(otherFile, "namespace P;\npublic class Other { }\n", "utf8");
        await fsp.writeFile(
          decoyFile,
          "namespace R;\npublic class Mix {\n  public static int M(int a) => 2;\n}\n",
          "utf8",
        );
        await fsp.writeFile(useFile, `${useLines.join("\n")}\n`, "utf8");
        const index = await createTestIndexFromFiles(root, [mixFile, otherFile, decoyFile, useFile]);
        await testGoToDefinition(index, useFile, 4, useLines[3]!.lastIndexOf("M(") + 1, mixFile, 3);
        await testGoToDefinition(index, useFile, 5, useLines[4]!.indexOf("Other") + 1, otherFile, 2);
        await testGoToDefinition(index, useFile, 6, useLines[5]!.lastIndexOf("M(") + 1, decoyFile, 3);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves receiver method calls through typed locals", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-method-goto-receiver-"));
      try {
        const serviceFile = path.join(root, "Service.cs").replace(/\\/g, "/");
        await fsp.writeFile(
          serviceFile,
          [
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
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [serviceFile]);
        const callLine = "    return service.Run(1) + new Other().Run(2);";

        await testGoToDefinition(
          index,
          serviceFile,
          10,
          callLine.indexOf("service.Run") + "service.".length + 1,
          serviceFile,
          2,
        );
        await testGoToDefinition(
          index,
          serviceFile,
          10,
          callLine.indexOf("Other().Run") + "Other().".length + 1,
          serviceFile,
          5,
        );
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves an unqualified call to the same-file method, not a same-named method in another class", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-method-goto-unqualified-"));
      try {
        const mainFile = path.join(root, "Main.cs").replace(/\\/g, "/");
        await fsp.writeFile(
          mainFile,
          [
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
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [mainFile]);
        await testGoToDefinition(index, mainFile, 4, 5, mainFile, 2);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves a call to a local function from a sibling statement in the same method, not a same-named local function in another method", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-localfn-goto-"));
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
        // "Local();" in RunA (line 4) resolves to RunA's own local function (line 3).
        await testGoToDefinition(index, mainFile, 4, 5, mainFile, 3);
        // "Local();" in RunB (line 8) resolves to RunB's own local function (line 7), not RunA's.
        await testGoToDefinition(index, mainFile, 8, 5, mainFile, 7);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("selects the nearest C# alias across verbatim spellings and namespace blocks", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-verbatim-scope-"));
      try {
        const api = path.join(root, "Api.cs").replace(/\\/g, "/");
        const use = path.join(root, "Use.cs").replace(/\\/g, "/");
        await fsp.writeFile(
          api,
          [
            "namespace N { public class First { public static void Run() {} }",
            "public class Second { public static void Run() {} } }",
          ].join("\n"),
        );
        const lines = [
          "using @B = N.First;",
          "namespace Outer {",
          "  class One { void M() { B.Run(); } }",
          "  namespace Inner { using B = N.Second;",
          "    class Two { void M() { @B.Run(); } }",
          "  }",
          "}",
          "namespace Sibling { class Three { void M() { @B.Run(); } } }",
        ];
        await fsp.writeFile(use, lines.join("\n"));
        const index = await createTestIndexFromFiles(root, [api, use]);
        const graph = await buildSymbolGraphDetailed(index);
        for (const [line, targetLine] of [
          [3, 1],
          [5, 2],
          [8, 1],
        ] as const) {
          await testGoToDefinition(index, use, line, lines[line - 1]!.indexOf("Run") + 1, api, targetLine);
          const target = index.byFile
            .get(fileIdentityKey(api))
            ?.locals.find((definition) => definition.localName === "Run" && definition.range.start.line === targetLine);
          if (!target) throw new Error("Missing alias target declaration");
          const calls = graph.edges.filter((edge) => edge.label === "calls" && edge.site?.range.start.line === line);
          expect(calls.map((edge) => edge.to)).toEqual([defNodeId(target)]);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves namespace alias-qualified types and keeps decoys, global::, and nested lookup intact", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-qualified-goto-"));
      try {
        const declared = [
          "namespace Project.Model {",
          "  public class Target {}",
          "  public class Outer { public class Inner {} }",
          "  public class Generic<T> {}",
          "}",
          "",
        ].join("\n");
        const decoy = [
          "namespace Other {",
          "  public class Target {}",
          "  public class Generic<T> {}",
          "  public class X { public class Target {} }",
          "}",
          "",
        ].join("\n");
        const useLines = [
          "using X = Project.Model;",
          "class Use {",
          "  X::Target AliasMake() => new X::Target();",
          "  Project.Model.Target DotMake() => new Project.Model.Target();",
          "  global::Project.Model.Target RootMake() => new global::Project.Model.Target();",
          "  X::Outer.Inner NestedMake() => new X::Outer.Inner();",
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
        const use = useLines.join("\n");
        const declaredFile = path.join(root, "Declared.cs").replace(/\\/g, "/");
        const decoyFile = path.join(root, "Decoy.cs").replace(/\\/g, "/");
        const useFile = path.join(root, "Use.cs").replace(/\\/g, "/");
        await fsp.writeFile(declaredFile, declared, "utf8");
        await fsp.writeFile(decoyFile, decoy, "utf8");
        await fsp.writeFile(useFile, use, "utf8");
        const index = await createTestIndexFromFiles(root, [declaredFile, decoyFile, useFile]);
        const columnOn = (line: number, token: string, occurrence = 0): number => {
          const text = useLines[line - 1];
          if (!text) throw new Error(`missing line ${line}`);
          let fromIndex = 0;
          for (let index = 0; index <= occurrence; index += 1) {
            const at = text.indexOf(token, fromIndex);
            if (at < 0) throw new Error(`token ${token} not found on line ${line}`);
            if (index === occurrence) return at + 1;
            fromIndex = at + token.length;
          }
          throw new Error(`token ${token} not found on line ${line}`);
        };

        await testGoToDefinition(index, useFile, 3, columnOn(3, "Target", 0), declaredFile, 2);
        await testGoToDefinition(index, useFile, 3, columnOn(3, "Target", 1), declaredFile, 2);
        await testGoToDefinition(index, useFile, 4, columnOn(4, "Target", 0), declaredFile, 2);
        await testGoToDefinition(index, useFile, 5, columnOn(5, "Target", 0), declaredFile, 2);
        await testGoToDefinition(index, useFile, 6, columnOn(6, "Inner", 0), declaredFile, 3);
        await testGoToDefinition(index, useFile, 7, columnOn(7, "Target", 0), undefined, undefined, "not_found");
        await testGoToDefinition(index, useFile, 11, columnOn(11, "Target", 0), declaredFile, 2);
        await testGoToDefinition(index, useFile, 15, columnOn(15, "Target", 0), decoyFile, 2);
        await testGoToDefinition(index, useFile, 18, columnOn(18, "Generic", 0), declaredFile, 4);
        await testGoToDefinition(index, useFile, 18, columnOn(18, "Generic", 1), declaredFile, 4);
        await testGoToDefinition(index, useFile, 19, columnOn(19, "Generic", 0), declaredFile, 4);
        await testGoToDefinition(index, useFile, 19, columnOn(19, "Generic", 1), declaredFile, 4);
        await testGoToDefinition(index, useFile, 20, columnOn(20, "Generic", 0), declaredFile, 4);
        await testGoToDefinition(index, useFile, 20, columnOn(20, "Generic", 1), declaredFile, 4);
        await testGoToDefinition(index, useFile, 21, columnOn(21, "Generic", 1), undefined, undefined, "not_found");

        const graph = await buildSymbolGraphDetailed(index);
        const constructedFrom = (targetFile: string, targetName = "Target"): string[] =>
          graph.edges
            .filter((edge) => {
              const node = graph.nodes.get(edge.to);
              return (
                edge.label === "instantiates" &&
                node?.name === targetName &&
                fileIdentityKey(node.file) === fileIdentityKey(targetFile)
              );
            })
            .map((edge) => graph.nodes.get(edge.from)?.name)
            .filter((name): name is string => !!name)
            .sort();
        expect(constructedFrom(declaredFile)).toEqual(["AliasMake", "DotMake", "Make", "RootMake"]);
        expect(constructedFrom(decoyFile)).toEqual(["Make"]);
        expect(constructedFrom(declaredFile, "Generic")).toEqual(["Alias", "Dot", "Root"]);
        expect(constructedFrom(decoyFile, "Generic")).toEqual([]);
        expect(
          graph.edges.some(
            (edge) => edge.label === "instantiates" && graph.nodes.get(edge.from)?.name === "MissingMake",
          ),
        ).toBe(false);
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("scopes comment-trivia using aliases to their declaration namespace and keeps decoys and unknown aliases unresolved", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-alias-trivia-goto-"));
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
        const use = useLines.join("\n");
        const declaredFile = path.join(root, "Declared.cs").replace(/\\/g, "/");
        const decoyFile = path.join(root, "Decoy.cs").replace(/\\/g, "/");
        const useFile = path.join(root, "Use.cs").replace(/\\/g, "/");
        await fsp.writeFile(declaredFile, declared, "utf8");
        await fsp.writeFile(decoyFile, decoy, "utf8");
        await fsp.writeFile(useFile, use, "utf8");
        const index = await createTestIndexFromFiles(root, [declaredFile, decoyFile, useFile]);
        const columnOn = (line: number, token: string, occurrence = 0): number => {
          const text = useLines[line - 1];
          if (!text) throw new Error(`missing line ${line}`);
          let fromIndex = 0;
          for (let index = 0; index <= occurrence; index += 1) {
            const at = text.indexOf(token, fromIndex);
            if (at < 0) throw new Error(`token ${token} not found on line ${line}`);
            if (index === occurrence) return at + 1;
            fromIndex = at + token.length;
          }
          throw new Error(`token ${token} not found on line ${line}`);
        };

        // AUse's `X` stays inside namespace A and reaches Project.Model.Target.
        await testGoToDefinition(index, useFile, 4, columnOn(4, "Target", 0), declaredFile, 2);
        await testGoToDefinition(index, useFile, 4, columnOn(4, "Target", 1), declaredFile, 2);
        // BUse's same-spelled `X` resolves through namespace B to the decoy instead.
        await testGoToDefinition(index, useFile, 8, columnOn(8, "Target", 0), decoyFile, 2);
        await testGoToDefinition(index, useFile, 8, columnOn(8, "Target", 1), decoyFile, 2);
        // `Y` is declared inside namespace A, so it must not leak to top-level `Outside`.
        await testGoToDefinition(index, useFile, 11, columnOn(11, "Target", 0), undefined, undefined, "not_found");
        await testGoToDefinition(index, useFile, 11, columnOn(11, "Target", 1), undefined, undefined, "not_found");
        // An alias that is never declared stays unresolved.
        await testGoToDefinition(index, useFile, 12, columnOn(12, "Target", 0), undefined, undefined, "not_found");
        await testGoToDefinition(index, useFile, 12, columnOn(12, "Target", 1), undefined, undefined, "not_found");
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });
  });

  describe("Ruby", () => {
    it("should find definition of module function", async () => {
      const index = await createTestIndex("ruby");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "ruby");
      const mainFile = path.join(samplePath, "main.rb").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.rb").replace(/\\/g, "/");
      // Test go-to-definition on Utils.helper_function call line 4 col 7
      await testGoToDefinition(index, mainFile, 4, 7, utilsFile, 2);
    });
    it("should find definition of class", async () => {
      const index = await createTestIndex("ruby");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "ruby");
      const mainFile = path.join(samplePath, "main.rb").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.rb").replace(/\\/g, "/");
      // Test go-to-definition on Utils::UtilityClass line 6 col 13
      await testGoToDefinition(index, mainFile, 6, 13, utilsFile, 4);
    });

    it("should find definition of namespaced class", async () => {
      const index = await createTestIndex("ruby");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "ruby");
      const consumerFile = path.join(samplePath, "consumer.rb").replace(/\\/g, "/");
      const namespacedFile = path.join(samplePath, "namespaced.rb").replace(/\\/g, "/");

      await testGoToDefinition(index, consumerFile, 3, 22, namespacedFile, 5);
    });
  });

  describe("Rust", () => {
    it("opens the field and its method through the declarations in other modules", async () => {
      await withRustWrittenReceiverFixture(expectRustWrittenReceiverGoto);
    });

    it("should find definition of helper_function", async () => {
      const index = await createTestIndex("rust");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "rust");
      const mainFile = path.join(samplePath, "main.rs").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.rs").replace(/\\/g, "/");
      // helper_function() on line 8 col 5
      await testGoToDefinition(index, mainFile, 8, 5, utilsFile, 1);
    });
    it("should find definition of helper_from_helpers", async () => {
      const index = await createTestIndex("rust");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "rust");
      const mainFile = path.join(samplePath, "main.rs").replace(/\\/g, "/");
      const helpersFile = path.join(samplePath, "helpers.rs").replace(/\\/g, "/");
      // helper_from_helpers() on line 9 col 5
      await testGoToDefinition(index, mainFile, 9, 5, helpersFile, 1);
    });

    it("should find definition of nested module type", async () => {
      const index = await createTestIndex("rust");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "rust");
      const nestedFile = path.join(samplePath, "nested.rs").replace(/\\/g, "/");
      const nestedServiceFile = path.join(samplePath, "nested_service.rs").replace(/\\/g, "/");

      await testGoToDefinition(index, nestedFile, 6, 18, nestedServiceFile, 1);
    });

    it("should find definition of aliased Rust imports", async () => {
      const index = await createTestIndex("rust");
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "rust");
      const aliasFile = path.join(samplePath, "aliased-use.rs").replace(/\\/g, "/");
      const utilsFile = path.join(samplePath, "utils.rs").replace(/\\/g, "/");

      await testGoToDefinition(index, aliasFile, 9, 5, utilsFile, 1);
    });

    it("resolves crate #[path] modules to the attributed file instead of importer or conventional decoys", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-attr-goto-"));
      try {
        const src = path.join(root, "src");
        await fsp.mkdir(src, { recursive: true });
        await fsp.writeFile(path.join(root, "Cargo.toml"), '[package]\nname = "path-attr-goto"\nversion = "0.1.0"\n');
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
        const usage = "    let _t = Thing;";
        const result = await testGoToDefinition(index, consumerFile, 5, usage.indexOf("Thing") + 1, customFile, 1);
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(path.basename(result.definition.file)).toBe("custom.rs");
          expect(path.basename(result.definition.file)).not.toBe("external.rs");
          expect(path.basename(result.definition.file)).not.toBe("decoy.rs");
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves super to the crate module tree owner, not an undeclared decoy in the same directory", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-goto-"));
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
        const usage = "    RealThing";
        const result = await testGoToDefinition(index, sharedFile, 3, usage.indexOf("RealThing") + 1, realFile, 3);
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(path.basename(result.definition.file)).toBe("real.rs");
          expect(path.basename(result.definition.file)).not.toBe("aaa_orphan.rs");
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves super through a custom library path, not a stray src/lib.rs", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-custom-lib-goto-"));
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
        const usage = "    CustomThing";
        const result = await testGoToDefinition(index, sharedFile, 3, usage.indexOf("CustomThing") + 1, customFile, 3);
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(path.basename(result.definition.file)).toBe("root.rs");
          expect(path.basename(result.definition.file)).not.toBe("lib.rs");
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves super without treating src/main.rs as a crate root when autobins is false", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-autobins-goto-"));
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
        const usage = "    RealThing";
        const result = await testGoToDefinition(index, sharedFile, 3, usage.indexOf("RealThing") + 1, realFile, 3);
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(path.basename(result.definition.file)).toBe("real.rs");
          expect(path.basename(result.definition.file)).not.toBe("main.rs");
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves super through an explicit named bin without path when autobins is false", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-named-bin-goto-"));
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
        const usage = "    NamedThing";
        const result = await testGoToDefinition(index, sharedFile, 3, usage.indexOf("NamedThing") + 1, ownerFile, 3);
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(path.basename(result.definition.file)).toBe("tool.rs");
          expect(path.basename(result.definition.file)).not.toBe("aaa_decoy.rs");
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves super through an explicit [lib] table when autolib is false", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-explicit-lib-goto-"));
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
        const usage = "    LibThing";
        const result = await testGoToDefinition(index, sharedFile, 3, usage.indexOf("LibThing") + 1, libFile, 3);
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(path.basename(result.definition.file)).toBe("lib.rs");
          expect(path.basename(result.definition.file)).not.toBe("aaa_decoy.rs");
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("does not treat a virtual workspace root as a package when resolving super", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-virtual-ws-goto-"));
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
        const usage = "    OwnerThing";
        const result = await testGoToDefinition(index, sharedFile, 3, usage.indexOf("OwnerThing") + 1, ownerFile, 3);
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(path.basename(result.definition.file)).toBe("aaa_owner.rs");
          expect(path.basename(result.definition.file)).not.toBe("build.rs");
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves super when a reachable #[path] uses a differently cased spelling of the target", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-case-fold-goto-"));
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
        const usage = "    CaseThing";
        const result = await testGoToDefinition(index, sharedFile, 3, usage.indexOf("CaseThing") + 1, libFile, 3);
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(path.basename(result.definition.file)).toBe("lib.rs");
          expect(path.basename(result.definition.file)).not.toBe("aaa_decoy.rs");
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves super through a conventional child of a custom crate-root filename", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-custom-child-goto-"));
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
        const usage = "    OwnerThing";
        const result = await testGoToDefinition(index, sharedFile, 3, usage.indexOf("OwnerThing") + 1, ownerFile, 3);
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(path.basename(path.dirname(result.definition.file))).toBe("custom");
          expect(path.basename(result.definition.file)).toBe("owner.rs");
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves super through a raw-identifier conventional module", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-path-owner-raw-ident-goto-"));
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
        const usage = "    TypeThing";
        const result = await testGoToDefinition(index, sharedFile, 3, usage.indexOf("TypeThing") + 1, typeFile, 3);
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(path.basename(result.definition.file)).toBe("type.rs");
          expect(path.basename(result.definition.file)).not.toBe("aaa_decoy.rs");
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves receiver method calls through impl-backed locals", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-method-goto-receiver-"));
      try {
        const serviceFile = path.join(root, "service.rs").replace(/\\/g, "/");
        await fsp.writeFile(
          serviceFile,
          [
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
          "utf8",
        );
        const index = await createTestIndexFromFiles(root, [serviceFile]);
        const callLine = "  service.run(1) + Other.run(2)";

        await testGoToDefinition(
          index,
          serviceFile,
          11,
          callLine.indexOf("service.run") + "service.".length + 1,
          serviceFile,
          3,
        );
        await testGoToDefinition(
          index,
          serviceFile,
          11,
          callLine.indexOf("Other.run") + "Other.".length + 1,
          serviceFile,
          7,
        );
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves a receiver member with an NFC declaration and NFD call", async () => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-rust-unicode-member-goto-"));
      try {
        const serviceFile = path.join(root, "service.rs").replace(/\\/g, "/");
        const methodName = "caf\u00e9";
        const calledMethodName = "cafe\u0301";
        const source = [
          "struct Service;",
          "impl Service {",
          `  fn ${methodName}(&self) {}`,
          "}",
          "fn test() {",
          "  let service = Service;",
          `  service.${calledMethodName}();`,
          "}",
          "",
        ].join("\n");
        await fsp.writeFile(serviceFile, source, "utf8");
        const index = await createTestIndexFromFiles(root, [serviceFile]);

        await testGoToDefinition(
          index,
          serviceFile,
          7,
          source.split("\n")[6]!.indexOf(calledMethodName) + 1,
          serviceFile,
          3,
        );
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    });

    it("resolves macro invocations to macro_rules definitions", async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", "rust");
      const macroFile = path.join(samplePath, ".regressions", "macros.rs").replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [macroFile]);

      await testGoToDefinition(index, macroFile, 6, 5, macroFile, 1);
    });
  });
});

describe("Go to Definition: Unicode identifiers (C11)", () => {
  it("resolves a call to a Unicode-named function to its exact identifier position", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-goto-unicode-"));
    try {
      const defFile = path.join(root, "u1.py").replace(/\\/g, "/");
      const useFile = path.join(root, "consumer.py").replace(/\\/g, "/");
      const defSource = 'x = "ééé"\ndef créer():\n    return 1\n';
      const useSource = "from u1 import créer\n\ncréer()\n";
      await fsp.writeFile(defFile, defSource, "utf8");
      await fsp.writeFile(useFile, useSource, "utf8");
      const index = await createTestIndexFromFiles(root, [defFile, useFile]);

      const callColumn = useSource.split("\n")[2]!.indexOf("créer") + 1;
      const result = await goToDefinition(index, { file: useFile, line: 3, column: callColumn });

      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(defFile));
      // The definition range must land exactly on "créer" in def source, not offset by the
      // byte length of the preceding non-ASCII string literal.
      expect(result.definition.range.start.index).toBe(defSource.indexOf("créer"));
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Go to Definition: Unicode cross-file fixtures", () => {
  it("resolves a Java combining-mark class imported across files", async () => {
    const samplePath = path.resolve(process.cwd(), "tests", "samples", "java");
    const consumerFile = path.join(samplePath, ".regressions", "unicode_consumer.java").replace(/\\/g, "/");
    const definitionFile = path.join(samplePath, ".regressions", "unicode_def.java").replace(/\\/g, "/");
    const index = await createTestIndexFromFiles(samplePath, [consumerFile, definitionFile]);

    await testGoToDefinition(index, consumerFile, 7, 12, definitionFile, 3);
  });

  // unicode_nfd_consumer.kt shares package `unicode_fixture` with the alias fixture. Its combining mark is not a letter
  // to the grammar, so the file ends in a syntax error at the top of its tree and the package is incomplete: that file
  // may declare the aliased function, so the alias import is unproven and go-to-definition finds nothing. With a
  // complete package the alias resolves (tests/languages/kotlin.test.ts).
  it("leaves a Kotlin Unicode import alias unresolved while a peer in its package has a syntax error", async () => {
    useTypeScriptEngine("a JVM package with a file that nobody could read");
    const samplePath = path.resolve(process.cwd(), "tests", "samples", "kotlin");
    const consumerFile = path.join(samplePath, ".regressions", "unicode_consumer.kt").replace(/\\/g, "/");
    const peerFile = path.join(samplePath, ".regressions", "unicode_nfd_consumer.kt").replace(/\\/g, "/");
    const index = await createTestIndexFromPath(samplePath);

    expect(
      index.byFile.get(fileIdentityKey(peerFile))?.parseErrorRanges?.length,
      "the pinned grammar no longer fails on the NFD file",
    ).toBeTruthy();
    expect(index.byFile.get(fileIdentityKey(consumerFile))).toMatchObject({
      parserDegraded: true,
      importLookupIncomplete: true,
    });
    await testGoToDefinition(index, consumerFile, 6, 10, undefined, undefined, "not_found");
  });

  it("resolves a Go Unicode-letter import alias across files", async () => {
    const samplePath = path.resolve(process.cwd(), "tests", "samples", "go");
    const consumerFile = path.join(samplePath, ".regressions", "unicode_consumer.go").replace(/\\/g, "/");
    const definitionFile = path.join(samplePath, ".regressions", "unicodepkg.go").replace(/\\/g, "/");
    const index = await createTestIndexFromFiles(samplePath, [consumerFile, definitionFile]);

    await testGoToDefinition(index, consumerFile, 6, 5, definitionFile, 3);
  });

  it("resolves a PHP non-letter use alias across files", async () => {
    const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
    const consumerFile = path.join(samplePath, "src", "Collision", "unicode_consumer.php").replace(/\\/g, "/");
    const definitionFile = path.join(samplePath, "src", "Collision", "unicode_def.php").replace(/\\/g, "/");
    const index = await createTestIndexFromFiles(samplePath, [consumerFile, definitionFile]);

    await testGoToDefinition(index, consumerFile, 7, 1, definitionFile, 5);
  });
  it("resolves a Rust XID-continuation alias across files", async () => {
    const samplePath = path.resolve(process.cwd(), "tests", "samples", "rust");
    const consumerFile = path.join(samplePath, ".regressions", "unicode_consumer.rs").replace(/\\/g, "/");
    const definitionFile = path.join(samplePath, ".regressions", "unicode_def.rs").replace(/\\/g, "/");
    const index = await createTestIndexFromFiles(samplePath, [consumerFile, definitionFile]);

    await testGoToDefinition(index, consumerFile, 6, 5, definitionFile, 1);
  });
});

describe("Go to Definition: canonical Unicode identifier equality", () => {
  for (const testCase of [
    {
      label: "Python NFC declaration and NFD consumer",
      language: "python",
      definition: "unicode_nfc_def.py",
      consumer: "unicode_nfc_consumer.py",
      consumerLine: 3,
      consumerColumn: 1,
    },
    {
      label: "Python NFD declaration and NFC consumer",
      language: "python",
      definition: "unicode_nfd_def.py",
      consumer: "unicode_nfd_consumer.py",
      consumerLine: 3,
      consumerColumn: 1,
    },
    {
      label: "Rust NFC declaration and NFD consumer",
      language: "rust",
      definition: "unicode_nfc_def.rs",
      consumer: "unicode_nfc_consumer.rs",
      consumerLine: 6,
      consumerColumn: 5,
    },
    {
      label: "Rust NFD declaration and NFC consumer",
      language: "rust",
      definition: "unicode_nfd_def.rs",
      consumer: "unicode_nfd_consumer.rs",
      consumerLine: 6,
      consumerColumn: 5,
    },
  ]) {
    it(`resolves ${testCase.label}`, async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", testCase.language, ".regressions");
      const definitionFile = path.join(samplePath, testCase.definition).replace(/\\/g, "/");
      const consumerFile = path.join(samplePath, testCase.consumer).replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [definitionFile, consumerFile]);

      await testGoToDefinition(index, consumerFile, testCase.consumerLine, testCase.consumerColumn, definitionFile, 1);
    });
  }

  it("resolves a Java identifier that differs only by an ignorable character", async () => {
    const samplePath = path.resolve(process.cwd(), "tests", "samples", "java", ".regressions");
    const definitionFile = path.join(samplePath, "Foo.java").replace(/\\/g, "/");
    const consumerFile = path.join(samplePath, "unicode_ignorable_consumer.java").replace(/\\/g, "/");
    const index = await createTestIndexFromFiles(samplePath, [definitionFile, consumerFile]);

    await testGoToDefinition(index, consumerFile, 7, 12, definitionFile, 3);
  });

  it("resolves a C# verbatim identifier in the declaring file", async () => {
    const samplePath = path.resolve(process.cwd(), "tests", "samples", "csharp", ".regressions");
    const file = path.join(samplePath, "unicode_verbatim.cs").replace(/\\/g, "/");
    const index = await createTestIndexFromFiles(samplePath, [file]);

    await testGoToDefinition(index, file, 9, 9, file, 3);
  });

  for (const testCase of [
    { language: "kotlin", definition: "unicode_nfc_def.kt", consumer: "unicode_nfd_consumer.kt", line: 6, column: 17 },
    {
      language: "go",
      definition: "unicode_negative_pkg/def.go",
      consumer: "unicode_nfd_consumer.go",
      line: 6,
      column: 16,
    },
    {
      language: "typescript",
      definition: "unicode_nfc_def.ts",
      consumer: "unicode_nfd_consumer.ts",
      line: 3,
      column: 1,
    },
  ]) {
    it(`does not normalize distinct ${testCase.language} identifiers`, async () => {
      const samplePath = path.resolve(process.cwd(), "tests", "samples", testCase.language, ".regressions");
      const definitionFile = path.join(samplePath, testCase.definition).replace(/\\/g, "/");
      const consumerFile = path.join(samplePath, testCase.consumer).replace(/\\/g, "/");
      const index = await createTestIndexFromFiles(samplePath, [definitionFile, consumerFile]);

      const result = await goToDefinition(index, {
        file: consumerFile,
        line: testCase.line,
        column: testCase.column,
      });
      expect(result.status).not.toBe("ok");
    });
  }

  it("does not normalize distinct PHP identifiers", async () => {
    const samplePath = path.resolve(process.cwd(), "tests", "samples", "php");
    const definitionFile = path.join(samplePath, "src", "Collision", "unicode_nfc_def.php").replace(/\\/g, "/");
    const consumerFile = path.join(samplePath, "src", "Collision", "unicode_nfd_consumer.php").replace(/\\/g, "/");
    const index = await createTestIndexFromFiles(samplePath, [definitionFile, consumerFile]);

    const result = await goToDefinition(index, { file: consumerFile, line: 7, column: 1 });
    expect(result.status).not.toBe("ok");
  });
});

describe("Python receiver member resolution", () => {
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
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-receiver-goto-"));
    const file = path.join(root, "models.py").replace(/\\/g, "/");
    await fsp.writeFile(file, source, "utf8");
    return { root, file, index: await createTestIndexFromFiles(root, [file]) };
  }

  it("resolves a Python self member inside the declaring class", async () => {
    const { root, file, index } = await buildReceiverFixture();
    try {
      await testGoToDefinition(index, file, 9, columnOf(9, "run"), file, 5);
      await testGoToDefinition(index, file, 6, columnOf(6, "name"), file, 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a Python inherited member reached through self", async () => {
    const { root, file, index } = await buildReceiverFixture();
    try {
      await testGoToDefinition(index, file, 17, columnOf(17, "base_method"), file, 12);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a Python constructor-assigned local receiver", async () => {
    const { root, file, index } = await buildReceiverFixture();
    try {
      await testGoToDefinition(index, file, 30, columnOf(30, "run"), file, 5);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not resolve an unproven Python receiver", async () => {
    const { root, file, index } = await buildReceiverFixture();
    try {
      // `svc.run()` on line 34 after `svc = make_service()` on line 32: a factory call proves
      // no constructor.
      await testGoToDefinition(index, file, 34, columnOf(34, "run"), undefined, undefined, "not_found");
      // `svc.run()` on line 37: an unannotated parameter proves no receiver type.
      await testGoToDefinition(index, file, 37, columnOf(37, "run"), undefined, undefined, "not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a Python module-level function separate from a same-named method", async () => {
    const { root, file, index } = await buildReceiverFixture();
    try {
      // The bare `run()` call on line 23 resolves to the module-level `def run` on line 19,
      // not to `Service.run` on line 5.
      await testGoToDefinition(index, file, 23, columnOf(23, "run"), file, 19);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a Python cls class-level member", async () => {
    const { root, file, index } = await buildReceiverFixture();
    try {
      await testGoToDefinition(index, file, 44, columnOf(44, "kind"), file, 40);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("opens the member of the first base that has it in Python", async () => {
    const { root, file, index } = await buildReceiverFixture();
    try {
      await testGoToDefinition(index, file, 56, columnOf(56, "shared"), file, 47);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not attribute a Python method to a same-named member on an unrelated class", async () => {
    const { root, file, index } = await buildReceiverFixture();
    try {
      await testGoToDefinition(index, file, 30, columnOf(30, "run"), file, 5);
      await testGoToDefinition(index, file, 76, columnOf(76, "run"), file, 59);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not let a Python method-local variable shadow a class member", async () => {
    const { root, file, index } = await buildReceiverFixture();
    try {
      await testGoToDefinition(index, file, 68, columnOf(68, "run"), file, 63);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a Python annotated constructor-assigned local receiver", async () => {
    const { root, file, index } = await buildReceiverFixture();
    try {
      await testGoToDefinition(index, file, 72, columnOf(72, "run"), file, 5);
      await testGoToDefinition(index, file, 79, columnOf(79, "run"), file, 5);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Receiver construction, reassignment, typed parameters, and static scope", () => {
  function columnOf(source: string, line: number, token: string): number {
    const lines = source.split("\n");
    const index = lines[line - 1]!.indexOf(token);
    if (index < 0) throw new Error(`Expected token ${token} on fixture line ${line}`);
    return index + 1;
  }

  async function buildFiles(
    prefix: string,
    files: Record<string, string>,
  ): Promise<{ root: string; paths: Record<string, string>; index: ProjectIndex }> {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    const paths: Record<string, string> = {};
    for (const [name, source] of Object.entries(files)) {
      const file = path.join(root, name).replace(/\\/g, "/");
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, source, "utf8");
      paths[name] = file;
    }
    return { root, paths, index: await createTestIndexFromFiles(root, Object.values(paths)) };
  }

  it("resolves a PHP named receiver assigned from new", async () => {
    const source = [
      "<?php",
      "class Box { function helper() {} }",
      "function run() { $box = new Box(); $box->helper(); }",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-php-named-goto-", { "box.php": source });
    try {
      await testGoToDefinition(index, paths["box.php"]!, 3, columnOf(source, 3, "helper();"), paths["box.php"]!, 2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not resolve an unproven PHP receiver to an imported function of the same name", async () => {
    const lib = ["<?php", "namespace Imported;", "function helper() {}", ""].join("\n");
    const host = [
      "<?php",
      "use function Imported\\helper;",
      "class Box { function helper() {} }",
      "function run() { $unknown->helper(); }",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-php-misattr-goto-", { "lib.php": lib, "host.php": host });
    try {
      await testGoToDefinition(
        index,
        paths["host.php"]!,
        4,
        columnOf(host, 4, "helper();"),
        undefined,
        undefined,
        "not_found",
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a Zig struct-literal receiver", async () => {
    const source = [
      "const Box = struct {",
      "    fn helper(self: Box) void {}",
      "};",
      "fn run() void { var box = Box{}; box.helper(); }",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-zig-literal-goto-", { "box.zig": source });
    try {
      await testGoToDefinition(index, paths["box.zig"]!, 4, columnOf(source, 4, "helper();"), paths["box.zig"]!, 2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a Ruby instance-variable receiver assigned from .new", async () => {
    const source = [
      "class Box",
      "  def helper",
      "  end",
      "end",
      "def run",
      "  @box = Box.new",
      "  @box.helper",
      "end",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-rb-ivar-goto-", { "box.rb": source });
    try {
      await testGoToDefinition(index, paths["box.rb"]!, 7, columnOf(source, 7, "helper"), paths["box.rb"]!, 2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a JavaScript this-receiver method", async () => {
    const source = ["class JsBox {", "  helper() {}", "  run() { this.helper(); }", "}"].join("\n");
    const { root, paths, index } = await buildFiles("cg-js-this-goto-", { "box.js": source });
    try {
      await testGoToDefinition(index, paths["box.js"]!, 3, columnOf(source, 3, "helper();"), paths["box.js"]!, 2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a Go constructor-assigned receiver", async () => {
    const source = [
      "package gox",
      "type GoBox struct{}",
      "func (b GoBox) GoHelper() {}",
      "func GoRun() { b := GoBox{}; b.GoHelper() }",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-go-ctor-goto-", { "gox.go": source });
    try {
      await testGoToDefinition(index, paths["gox.go"]!, 4, columnOf(source, 4, "GoHelper()"), paths["gox.go"]!, 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a Swift self-receiver method", async () => {
    const source = ["class SwBox {", "  func swHelper() {}", "  func swRun() { self.swHelper() }", "}"].join("\n");
    const { root, paths, index } = await buildFiles("cg-swift-self-goto-", { "swx.swift": source });
    try {
      await testGoToDefinition(
        index,
        paths["swx.swift"]!,
        3,
        columnOf(source, 3, "swHelper()"),
        paths["swx.swift"]!,
        2,
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a TypeScript typed-parameter receiver", async () => {
    const source = [
      "export class Lib { target(): number { return 1; } }",
      "export function run(box: Lib): number { return box.target(); }",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-typed-goto-", { "run.ts": source });
    try {
      await testGoToDefinition(index, paths["run.ts"]!, 2, columnOf(source, 2, "target();"), paths["run.ts"]!, 1);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps the type of a receiver that gets a new value", async () => {
    const ts = [
      "export class Lib { target(): number { return 1; } }",
      "export function other(): Lib { return new Lib(); }",
      "export function run(): number { let l = new Lib(); l = other(); return l.target(); }",
      "",
    ].join("\n");
    const java = [
      "class Lib { void target() {} }",
      "class Host {",
      "  Lib other() { return new Lib(); }",
      "  void run() { Lib l = new Lib(); l = other(); l.target(); }",
      "}",
      "",
    ].join("\n");
    const go = [
      "package run",
      "type Lib struct{}",
      "func (l Lib) Target() {}",
      "func other() Lib { return Lib{} }",
      "func Run() { l := Lib{}; l = other(); l.Target() }",
      "",
    ].join("\n");
    const tsFix = await buildFiles("cg-ts-reassign-goto-", { "run.ts": ts });
    const javaFix = await buildFiles("cg-java-reassign-goto-", { "Run.java": java });
    const goFix = await buildFiles("cg-go-reassign-goto-", { "run.go": go });
    try {
      await testGoToDefinition(
        tsFix.index,
        tsFix.paths["run.ts"]!,
        3,
        columnOf(ts, 3, "target();"),
        tsFix.paths["run.ts"]!,
        1,
        "ok",
      );
      await testGoToDefinition(
        javaFix.index,
        javaFix.paths["Run.java"]!,
        4,
        columnOf(java, 4, "target();"),
        javaFix.paths["Run.java"]!,
        1,
      );
      await testGoToDefinition(
        goFix.index,
        goFix.paths["run.go"]!,
        5,
        columnOf(go, 5, "Target()"),
        goFix.paths["run.go"]!,
        3,
      );
    } finally {
      await fsp.rm(tsFix.root, { recursive: true, force: true });
      await fsp.rm(javaFix.root, { recursive: true, force: true });
      await fsp.rm(goFix.root, { recursive: true, force: true });
    }
  });

  it("resolves TypeScript static members on the class and instance members only on a constructed receiver", async () => {
    const source = [
      "export class Box {",
      "  static staticValue = 1;",
      "  instanceValue = 2;",
      "}",
      "export function run(): number {",
      "  const fromClass = Box.staticValue;",
      "  const invalid = Box.instanceValue;",
      "  const fromNew = new Box().instanceValue;",
      "  return fromClass + invalid + fromNew;",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-static-instance-goto-", { "box.ts": source });
    try {
      await testGoToDefinition(index, paths["box.ts"]!, 6, columnOf(source, 6, "staticValue"), paths["box.ts"]!, 2);
      await testGoToDefinition(
        index,
        paths["box.ts"]!,
        7,
        columnOf(source, 7, "instanceValue"),
        undefined,
        undefined,
        "not_found",
      );
      await testGoToDefinition(index, paths["box.ts"]!, 8, columnOf(source, 8, "instanceValue"), paths["box.ts"]!, 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("admits a static method through a Java value without crossing C# or PHP member scopes", async () => {
    const cs = [
      "class Cfg {",
      "  public void InstanceMethod() {}",
      "  public static void StaticMethod() {}",
      "  public void Run() { var c = new Cfg(); c.StaticMethod(); }",
      "}",
      "",
    ].join("\n");
    const java = [
      "class Cfg {",
      "  void instanceMethod() {}",
      "  static void staticMethod() {}",
      "  void run() { Cfg c = new Cfg(); c.staticMethod(); }",
      "}",
      "",
    ].join("\n");
    const php = [
      "<?php",
      "class Cfg {",
      "    function instanceMethod() {}",
      "    static function staticMethod() {}",
      "    function run() { $c = new Cfg(); $c->staticMethod(); Cfg::instanceMethod(); }",
      "}",
      "",
    ].join("\n");
    const csFix = await buildFiles("cg-cs-static-goto-", { "Cfg.cs": cs });
    const javaFix = await buildFiles("cg-java-static-goto-", { "Cfg.java": java });
    const phpFix = await buildFiles("cg-php-static-goto-", { "cfg.php": php });
    try {
      await testGoToDefinition(
        csFix.index,
        csFix.paths["Cfg.cs"]!,
        4,
        columnOf(cs, 4, "StaticMethod();"),
        undefined,
        undefined,
        "not_found",
      );
      await testGoToDefinition(
        javaFix.index,
        javaFix.paths["Cfg.java"]!,
        4,
        columnOf(java, 4, "staticMethod();"),
        javaFix.paths["Cfg.java"]!,
        3,
      );
      await testGoToDefinition(
        phpFix.index,
        phpFix.paths["cfg.php"]!,
        5,
        columnOf(php, 5, "staticMethod();"),
        undefined,
        undefined,
        "not_found",
      );
      await testGoToDefinition(
        phpFix.index,
        phpFix.paths["cfg.php"]!,
        5,
        columnOf(php, 5, "instanceMethod();"),
        undefined,
        undefined,
        "not_found",
      );
    } finally {
      await fsp.rm(csFix.root, { recursive: true, force: true });
      await fsp.rm(javaFix.root, { recursive: true, force: true });
      await fsp.rm(phpFix.root, { recursive: true, force: true });
    }
  });
});

describe("Keyword-receiver member navigation", () => {
  function columnOf(source: string, line: number, token: string): number {
    const lines = source.split("\n");
    const index = lines[line - 1]!.indexOf(token);
    if (index < 0) throw new Error(`Expected token ${token} on fixture line ${line}`);
    return index + 1;
  }

  async function buildFiles(
    prefix: string,
    files: Record<string, string>,
  ): Promise<{ root: string; paths: Record<string, string>; index: ProjectIndex }> {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    const paths: Record<string, string> = {};
    for (const [name, source] of Object.entries(files)) {
      const file = path.join(root, name).replace(/\\/g, "/");
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, source, "utf8");
      paths[name] = file;
    }
    return { root, paths, index: await createTestIndexFromFiles(root, Object.values(paths)) };
  }

  async function expectMemberAccess(
    index: ProjectIndex,
    file: string,
    line: number,
    column: number,
    expectedLine: number | undefined,
  ): Promise<void> {
    const result = await goToDefinition(index, { file, line, column });
    expect(result.status).toBe(expectedLine ? "ok" : "not_found");
    if (result.status !== "ok") return;
    expect(result.definition.range.start.line).toBe(expectedLine);
    expect(result.provenance?.resolution).toBe("member-access");
  }

  it("resolves C++ this-> method and field through member-access", async () => {
    const source = [
      "class Box {",
      " public:",
      "  int field = 1;",
      "  int target() { return 1; }",
      "  int run() { return this->field + this->target(); }",
      "};",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-cpp-this-goto-", { "box.cpp": source });
    try {
      await expectMemberAccess(index, paths["box.cpp"]!, 5, columnOf(source, 5, "field"), 3);
      await expectMemberAccess(index, paths["box.cpp"]!, 5, columnOf(source, 5, "target()"), 4);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves an export-macro C++ class qualifier separately from its out-of-line static call", async () => {
    useTypeScriptEngine("a C or C++ function that several files declare");
    const header = [
      "#define API",
      "class API Box {",
      " public:",
      "  static int make(int value);",
      "  int run(int value);",
      "};",
      "",
    ].join("\n");
    const implementation = [
      '#include "box.hpp"',
      "int Box::make(int value) { return value; }",
      "int Box::run(int value) { return make(value); }",
      "",
    ].join("\n");
    const consumer = ['#include "box.hpp"', "int use() { return Box::make(1); }", ""].join("\n");
    const { root, paths, index } = await buildFiles("cg-cpp-out-of-line-goto-", {
      "box.hpp": header,
      "box.cpp": implementation,
      "use.cpp": consumer,
    });
    try {
      const result = await goToDefinition(index, {
        file: paths["use.cpp"]!,
        line: 2,
        column: columnOf(consumer, 2, "make"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.definition.file).toBe(paths["box.hpp"]);
      expect(result.definition.range.start.line).toBe(4);
      expect(result.provenance?.resolution).toBe("member-access");
      const qualifier = await goToDefinition(index, {
        file: paths["use.cpp"]!,
        line: 2,
        column: columnOf(consumer, 2, "Box"),
      });
      expect(qualifier).toMatchObject({
        status: "ok",
        definition: { file: paths["box.hpp"], localName: "Box", kind: "class", range: { start: { line: 2 } } },
      });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves C# this. method and field through member-access", async () => {
    const source = [
      "class Box {",
      "  public int field = 1;",
      "  public int Target() { return 1; }",
      "  public int Run() { return this.field + this.Target(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-cs-this-goto-", { "Box.cs": source });
    try {
      await expectMemberAccess(index, paths["Box.cs"]!, 4, columnOf(source, 4, "field"), 2);
      await expectMemberAccess(index, paths["Box.cs"]!, 4, columnOf(source, 4, "Target()"), 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves Java this. method and field through member-access", async () => {
    const source = [
      "class Box {",
      "  int field = 1;",
      "  int target() { return 1; }",
      "  int run() { return this.field + this.target(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-java-this-goto-", { "Box.java": source });
    try {
      await expectMemberAccess(index, paths["Box.java"]!, 4, columnOf(source, 4, "field"), 2);
      await expectMemberAccess(index, paths["Box.java"]!, 4, columnOf(source, 4, "target()"), 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves Java this members through interfaces but keeps super on the class chain", async () => {
    const source = [
      "class Base {}",
      "interface Face { default int target() { return 1; } }",
      "class Box extends Base implements Face {",
      "  int own() { return this.target(); }",
      "  int inherited() { return super.target(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-java-interface-goto-", { "Box.java": source });
    try {
      await expectMemberAccess(index, paths["Box.java"]!, 4, columnOf(source, 4, "target()"), 2);
      const result = await goToDefinition(index, {
        file: paths["Box.java"]!,
        line: 5,
        column: columnOf(source, 5, "target()"),
      });
      expect(result.status).toBe("not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves Kotlin this. method and field through member-access", async () => {
    const source = [
      "class Box {",
      "  val field = 1",
      "  fun target(): Int = 1",
      "  fun run(): Int = this.field + this.target()",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-kt-this-goto-", { "Box.kt": source });
    try {
      await expectMemberAccess(index, paths["Box.kt"]!, 4, columnOf(source, 4, "field"), 2);
      await expectMemberAccess(index, paths["Box.kt"]!, 4, columnOf(source, 4, "target()"), 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves Ruby self. method through member-access", async () => {
    const source = ["class Box", "  def target", "  end", "  def run", "    self.target", "  end", "end", ""].join(
      "\n",
    );
    const { root, paths, index } = await buildFiles("cg-rb-self-goto-", { "box.rb": source });
    try {
      await expectMemberAccess(index, paths["box.rb"]!, 5, columnOf(source, 5, "target"), 2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves PHP $this members through used traits", async () => {
    const source = [
      "<?php",
      "trait Greeter { function target() {} }",
      "class Box {",
      "  use Greeter;",
      "  function run() { $this->target(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-php-trait-goto-", { "box.php": source });
    try {
      await expectMemberAccess(index, paths["box.php"]!, 5, columnOf(source, 5, "target()"), 2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves Ruby self members through included mixins", async () => {
    const source = [
      "module Greeter",
      "  def target",
      "  end",
      "end",
      "class Box",
      "  include Greeter",
      "  def run",
      "    self.target",
      "  end",
      "end",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ruby-mixin-goto-", { "box.rb": source });
    try {
      await expectMemberAccess(index, paths["box.rb"]!, 8, columnOf(source, 8, "target"), 2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves Swift self. method through member-access", async () => {
    const source = [
      "class Box {",
      "  var field = 1",
      "  func target() -> Int { return 1 }",
      "  func run() -> Int { return self.target() }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-swift-self-goto-", { "Box.swift": source });
    try {
      await expectMemberAccess(index, paths["Box.swift"]!, 4, columnOf(source, 4, "target()"), 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  it("resolves C# this members without selecting method-local or nested-class declarations", async () => {
    const source = [
      "class Box {",
      "  public void Run() { int helper = 0; this.helper(); }",
      "  class Nested { public void target() {} }",
      "  public void RunNested() { this.target(); }",
      "  public void helper() {}",
      "  public void target() {}",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-cs-this-direct-goto-", { "Box.cs": source });
    try {
      await expectMemberAccess(index, paths["Box.cs"]!, 2, columnOf(source, 2, "helper()"), 5);
      await expectMemberAccess(index, paths["Box.cs"]!, 4, columnOf(source, 4, "target()"), 6);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves TypeScript this members through unique ancestors and rejects same-depth ambiguity", async () => {
    const source = [
      "class Base {",
      "  helper(): number { return 1; }",
      "}",
      "class Left {",
      "  helper(): number { return 2; }",
      "}",
      "class Right {",
      "  helper(): number { return 3; }",
      "}",
      "class Derived extends Base {",
      "  run(): number { return this.helper(); }",
      "}",
      "class Ambiguous extends Left, Right {",
      "  run(): number { return this.helper(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-this-ancestor-goto-", { "Box.ts": source });
    try {
      await expectMemberAccess(index, paths["Box.ts"]!, 11, columnOf(source, 11, "helper()"), 2);
      const target = 5;
      await expectMemberAccess(index, paths["Box.ts"]!, 14, columnOf(source, 14, "helper()"), target);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not resolve this.member when shallow bases are ambiguous even with a shared grandparent", async () => {
    const source = [
      "class Grand {",
      "  helper(): number { return 0; }",
      "}",
      "class Left extends Grand {",
      "  helper(): number { return 1; }",
      "}",
      "class Right extends Grand {",
      "  helper(): number { return 2; }",
      "}",
      "class Ambiguous extends Left, Right {",
      "  run(): number { return this.helper(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-this-grandparent-goto-", { "Box.ts": source });
    try {
      const target = 5;
      await expectMemberAccess(index, paths["Box.ts"]!, 11, columnOf(source, 11, "helper()"), target);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps instance and type receiver member scopes separate", async () => {
    const csharp = [
      "class Box {",
      "  public static void helper() {}",
      "  public void Run() { this.helper(); }",
      "}",
      "",
    ].join("\n");
    const php = [
      "<?php",
      "class Box {",
      "  public static function helper() {}",
      "  public function run() { static::helper(); }",
      "}",
      "",
    ].join("\n");
    const csharpFix = await buildFiles("cg-cs-this-static-goto-", { "Box.cs": csharp });
    const phpFix = await buildFiles("cg-php-static-goto-", { "Box.php": php });
    try {
      const csharpResult = await goToDefinition(csharpFix.index, {
        file: csharpFix.paths["Box.cs"]!,
        line: 3,
        column: columnOf(csharp, 3, "helper()"),
      });
      expect(csharpResult.status).toBe("not_found");
      await expectMemberAccess(phpFix.index, phpFix.paths["Box.php"]!, 4, columnOf(php, 4, "helper()"), 3);
    } finally {
      await fsp.rm(csharpFix.root, { recursive: true, force: true });
      await fsp.rm(phpFix.root, { recursive: true, force: true });
    }
  });

  it("resolves TypeScript static this to static members while instance contexts stay instance-only", async () => {
    const source = [
      "class Box {",
      "  static helper(): number { return 1; }",
      "  member(): number { return 2; }",
      "  static run(): number { return this.helper(); }",
      "  static run2(): number { return this.member(); }",
      "  run(): number { return this.member(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-static-this-goto-", { "Box.ts": source });
    try {
      await expectMemberAccess(index, paths["Box.ts"]!, 4, columnOf(source, 4, "helper()"), 2);
      const instanceMemberFromStatic = await goToDefinition(index, {
        file: paths["Box.ts"]!,
        line: 5,
        column: columnOf(source, 5, "member()"),
      });
      expect(instanceMemberFromStatic.status).toBe("not_found");
      await expectMemberAccess(index, paths["Box.ts"]!, 6, columnOf(source, 6, "member()"), 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not resolve this.member across a nested ordinary function and keeps lexical this through arrows", async () => {
    const source = [
      "class Box {",
      "  helper(): number { return 1; }",
      "  static helperStatic(): number { return 2; }",
      "  run(): number {",
      "    function inner() { return this.helper(); }",
      "    const expr = function named() { return this.helper(); };",
      "    const object = { nested() { return this.helper(); } };",
      "    const arrow = () => this.helper();",
      "    const nested = () => { const innerArrow = () => this.helper(); return innerArrow(); };",
      "    return arrow() + nested();",
      "  }",
      "  static runStatic(): number {",
      "    function inner() { return this.helperStatic(); }",
      "    const arrow = () => this.helperStatic();",
      "    return arrow();",
      "  }",
      "}",
      "",
    ].join("\n");
    const js = source.replaceAll(": number", "");
    const tsx = [
      "class Box {",
      "  helper() { return 1; }",
      "  run() {",
      "    function inner() { return <span>{this.helper()}</span>; }",
      "    const object = { nested() { return <span>{this.helper()}</span>; } };",
      "    const arrow = () => <span>{this.helper()}</span>;",
      "    return arrow();",
      "  }",
      "}",
      "",
    ].join("\n");
    const tsFix = await buildFiles("cg-ts-this-nested-fn-goto-", { "Box.ts": source });
    const jsFix = await buildFiles("cg-js-this-nested-fn-goto-", { "box.js": js });
    const tsxFix = await buildFiles("cg-tsx-this-nested-fn-goto-", { "Box.tsx": tsx });
    try {
      for (const { index, file, helperLine } of [
        { index: tsFix.index, file: tsFix.paths["Box.ts"]!, helperLine: 2 },
        { index: jsFix.index, file: jsFix.paths["box.js"]!, helperLine: 2 },
      ]) {
        const inner = await goToDefinition(index, { file, line: 5, column: columnOf(source, 5, "helper()") });
        expect(inner.status).toBe("not_found");
        const named = await goToDefinition(index, { file, line: 6, column: columnOf(source, 6, "helper()") });
        expect(named.status).toBe("not_found");
        const objectMethod = await goToDefinition(index, {
          file,
          line: 7,
          column: columnOf(source, 7, "helper()"),
        });
        expect(objectMethod.status).toBe("not_found");
        await expectMemberAccess(index, file, 8, columnOf(source, 8, "helper()"), helperLine);
        await expectMemberAccess(index, file, 9, columnOf(source, 9, "helper()"), helperLine);
        const staticInner = await goToDefinition(index, {
          file,
          line: 13,
          column: columnOf(source, 13, "helperStatic()"),
        });
        expect(staticInner.status).toBe("not_found");
        await expectMemberAccess(index, file, 14, columnOf(source, 14, "helperStatic()"), 3);
      }
      const innerTsx = await goToDefinition(tsxFix.index, {
        file: tsxFix.paths["Box.tsx"]!,
        line: 4,
        column: columnOf(tsx, 4, "helper()"),
      });
      expect(innerTsx.status).toBe("not_found");
      const objectMethodTsx = await goToDefinition(tsxFix.index, {
        file: tsxFix.paths["Box.tsx"]!,
        line: 5,
        column: columnOf(tsx, 5, "helper()"),
      });
      expect(objectMethodTsx.status).toBe("not_found");
      await expectMemberAccess(tsxFix.index, tsxFix.paths["Box.tsx"]!, 6, columnOf(tsx, 6, "helper()"), 2);
    } finally {
      await fsp.rm(tsFix.root, { recursive: true, force: true });
      await fsp.rm(jsFix.root, { recursive: true, force: true });
      await fsp.rm(tsxFix.root, { recursive: true, force: true });
    }
  });

  it("resolves Swift static and class self to type members while instance self stays instance-only", async () => {
    const source = [
      "class Box {",
      "  static func a() -> Int { return 1 }",
      "  class func b() -> Int { return 2 }",
      "  func c() -> Int { return 3 }",
      "  static func runA() -> Int { return self.a() }",
      "  class func runB() -> Int { return self.b() }",
      "  func runC() -> Int { return self.c() }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-swift-static-self-goto-", { "Box.swift": source });
    try {
      await expectMemberAccess(index, paths["Box.swift"]!, 5, columnOf(source, 5, "a()"), 2);
      await expectMemberAccess(index, paths["Box.swift"]!, 6, columnOf(source, 6, "b()"), 3);
      await expectMemberAccess(index, paths["Box.swift"]!, 7, columnOf(source, 7, "c()"), 4);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("selects TypeScript this overloads by known call argument count", async () => {
    const source = [
      "declare class Box {",
      "  helper(): number;",
      "  helper(x: number): number;",
      "}",
      "class Child extends Box {",
      "  run(): number { return this.helper(); }",
      "  run2(x: number): number { return this.helper(x); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-this-overload-goto-", { "Box.ts": source });
    try {
      await expectMemberAccess(index, paths["Box.ts"]!, 6, columnOf(source, 6, "helper()"), 2);
      await expectMemberAccess(index, paths["Box.ts"]!, 7, columnOf(source, 7, "helper(x)"), 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("stops ancestor lookup when shallow overloads reject a known argument count", async () => {
    const source = [
      "class Grand {",
      "  helper(): number { return 0; }",
      "}",
      "class Base extends Grand {",
      "  helper(x: number): number { return x; }",
      "  helper(x: number, y: number): number { return x + y; }",
      "}",
      "class Child extends Base {",
      "  run(): number { return this.helper(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-this-overload-shadow-goto-", { "Box.ts": source });
    try {
      const target = 5;
      await expectMemberAccess(index, paths["Box.ts"]!, 9, columnOf(source, 9, "helper()"), target);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("stops ancestor lookup when one shallow member rejects a known argument count", async () => {
    const source = [
      "class Grand {",
      "  helper(): number { return 0; }",
      "}",
      "class Base extends Grand {",
      "  helper(x: number): number { return x; }",
      "}",
      "class Child extends Base {",
      "  run(): number { return this.helper(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-this-single-shadow-goto-", { "Box.ts": source });
    try {
      const target = 5;
      await expectMemberAccess(index, paths["Box.ts"]!, 8, columnOf(source, 8, "helper()"), target);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps an unknown argument count ambiguous for this overloads", async () => {
    const source = [
      "class Box {",
      "  helper(): number { return 1; }",
      "  helper(x: number): number { return 2; }",
      "  run(): number { const fn = this.helper; return fn(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-this-overload-unknown-goto-", { "Box.ts": source });
    try {
      const target = 2;
      await expectMemberAccess(index, paths["Box.ts"]!, 4, columnOf(source, 4, "helper;"), target);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("selects Java this overloads by known call argument count", async () => {
    const source = [
      "class Box {",
      "  void helper() {}",
      "  void helper(int a) {}",
      "  void run() { this.helper(); }",
      "  void run2(int a) { this.helper(a); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-java-this-overload-goto-", { "Box.java": source });
    try {
      await expectMemberAccess(index, paths["Box.java"]!, 4, columnOf(source, 4, "helper()"), 2);
      await expectMemberAccess(index, paths["Box.java"]!, 5, columnOf(source, 5, "helper(a)"), 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("selects C# this overloads by known call argument count", async () => {
    const source = [
      "class Box {",
      "  public void Helper() {}",
      "  public void Helper(int a) {}",
      "  public void Run() { this.Helper(); }",
      "  public void Run2(int a) { this.Helper(a); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-cs-this-overload-goto-", { "Box.cs": source });
    try {
      await expectMemberAccess(index, paths["Box.cs"]!, 4, columnOf(source, 4, "Helper()"), 2);
      await expectMemberAccess(index, paths["Box.cs"]!, 5, columnOf(source, 5, "Helper(a)"), 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves an inherited Kotlin interface member through this", async () => {
    const source = [
      "interface Face {",
      "  fun helper(): Int { return 3 }",
      "}",
      "class Derived : Face {",
      "  fun run(): Int { return this.helper() }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-kt-this-interface-goto-", { "box.kt": source });
    try {
      await expectMemberAccess(index, paths["box.kt"]!, 5, columnOf(source, 5, "helper()"), 2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a member through an imported named type alias", async () => {
    const namedFace = ["export type NamedFace = {", "  fromAlias(): number", "}", ""].join("\n");
    const child = [
      'import { NamedFace } from "./named-face";',
      "class AliasChild implements NamedFace {",
      "  run(): number { return this.fromAlias() }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-imported-type-alias-goto-", {
      "named-face.ts": namedFace,
      "child.ts": child,
    });
    try {
      await testGoToDefinition(
        index,
        paths["child.ts"]!,
        3,
        columnOf(child, 3, "fromAlias()"),
        paths["named-face.ts"]!,
        2,
        "not_found",
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a member through an imported Java interface", async () => {
    const face = ["package api;", "public interface Face {", "  default int helper() { return 1; }", "}", ""].join(
      "\n",
    );
    const child = [
      "package app;",
      "import api.Face;",
      "class Child implements Face {",
      "  int run() { return this.helper(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-java-imported-interface-goto-", {
      "api/Face.java": face,
      "app/Child.java": child,
    });
    try {
      await testGoToDefinition(
        index,
        paths["app/Child.java"]!,
        4,
        columnOf(child, 4, "helper()"),
        paths["api/Face.java"]!,
        3,
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("selects C++ this-> overloads by known call argument count", async () => {
    const source = [
      "struct Box {",
      " public:",
      "  void helper() {}",
      "  void helper(int a) {}",
      "  void run() { this->helper(); }",
      "  void run2(int a) { this->helper(a); }",
      "};",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-cpp-this-overload-goto-", { "box.cpp": source });
    try {
      await expectMemberAccess(index, paths["box.cpp"]!, 5, columnOf(source, 5, "helper()"), 3);
      await expectMemberAccess(index, paths["box.cpp"]!, 6, columnOf(source, 6, "helper(a)"), 4);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Supertype keyword member navigation", () => {
  function columnOf(source: string, line: number, token: string): number {
    const lines = source.split("\n");
    const index = lines[line - 1]!.indexOf(token);
    if (index < 0) throw new Error(`Expected token ${token} on fixture line ${line}`);
    return index + 1;
  }

  async function buildFiles(
    prefix: string,
    files: Record<string, string>,
  ): Promise<{ root: string; paths: Record<string, string>; index: ProjectIndex }> {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    const paths: Record<string, string> = {};
    for (const [name, source] of Object.entries(files)) {
      const file = path.join(root, name).replace(/\\/g, "/");
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, source, "utf8");
      paths[name] = file;
    }
    return { root, paths, index: await createTestIndexFromFiles(root, Object.values(paths)) };
  }

  async function expectMemberAccess(
    index: ProjectIndex,
    file: string,
    line: number,
    column: number,
    expectedLine: number | undefined,
  ): Promise<void> {
    const result = await goToDefinition(index, { file, line, column });
    expect(result.status).toBe(expectedLine ? "ok" : "not_found");
    if (result.status !== "ok") return;
    expect(result.definition.range.start.line).toBe(expectedLine);
    expect(result.provenance?.resolution).toBe("member-access");
  }

  it("resolves TypeScript super.helper() to the base declaration, not the derived override", async () => {
    const source = [
      "class Base {",
      "  helper(): number { return 1; }",
      "}",
      "class Derived extends Base {",
      "  helper(): number { return 2; }",
      "  run(): number { return super.helper(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-super-goto-", { "box.ts": source });
    try {
      const result = await goToDefinition(index, {
        file: paths["box.ts"]!,
        line: 6,
        column: columnOf(source, 6, "helper()"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.definition.range.start.line).toBe(2);
      expect(result.definition.range.start.line).not.toBe(5);
      expect(result.provenance?.resolution).toBe("member-access");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps Swift super on the class ancestor and excludes protocols", async () => {
    const source = [
      "protocol Face { func helper() -> Int }",
      "class Base { func helper() -> Int { return 1 } }",
      "class Derived: Base, Face {",
      "  override func helper() -> Int { return 2 }",
      "  func run() -> Int { return super.helper() }",
      "}",
      "class ProtocolOnly: Face {",
      "  func helper() -> Int { return 3 }",
      "  func run() -> Int { return super.helper() }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-swift-super-goto-", { "box.swift": source });
    try {
      await expectMemberAccess(index, paths["box.swift"]!, 5, columnOf(source, 5, "helper()"), 2);
      const protocolOnly = await goToDefinition(index, {
        file: paths["box.swift"]!,
        line: 9,
        column: columnOf(source, 9, "helper()"),
      });
      expect(protocolOnly.status).toBe("not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("offers only a likely superclass member through a generic TypeScript identity function", async () => {
    const source = [
      "class Base {",
      "  helper(): number { return 1; }",
      "}",
      "function mixin<T>(base: T): T { return base; }",
      "class Derived extends mixin(Base) {",
      "  run(): number { return super.helper(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-computed-super-goto-", { "box.ts": source });
    try {
      const result = await goToDefinition(index, {
        file: paths["box.ts"]!,
        line: 6,
        column: columnOf(source, 6, "helper()"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.provenance?.confidence).toBe("low");
      expect(result.definition.range.start.line).toBe(2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not fall back to a same-named module-level function for super.missing()", async () => {
    const source = [
      "function missing(): number { return 0; }",
      "class Base {}",
      "class Derived extends Base {",
      "  run(): number { return super.missing(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-super-missing-goto-", { "box.ts": source });
    try {
      const result = await goToDefinition(index, {
        file: paths["box.ts"]!,
        line: 4,
        column: columnOf(source, 4, "missing()"),
      });
      expect(result.status).toBe("not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not resolve super.helper() when two same-level ancestors declare helper", async () => {
    const source = [
      "class Left {",
      "  helper(): number { return 1; }",
      "}",
      "class Right {",
      "  helper(): number { return 2; }",
      "}",
      "class Derived extends Left, Right {",
      "  run(): number { return super.helper(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-super-ambiguous-goto-", { "box.ts": source });
    try {
      const target = 2;
      await expectMemberAccess(index, paths["box.ts"]!, 8, columnOf(source, 8, "helper()"), target);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not resolve super.helper() through a shared grandparent when direct bases are ambiguous", async () => {
    const source = [
      "class Grand {",
      "  helper(): number { return 0; }",
      "}",
      "class Left extends Grand {",
      "  helper(): number { return 1; }",
      "}",
      "class Right extends Grand {",
      "  helper(): number { return 2; }",
      "}",
      "class Derived extends Left, Right {",
      "  run(): number { return super.helper(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-super-grandparent-goto-", { "box.ts": source });
    try {
      const target = 5;
      await expectMemberAccess(index, paths["box.ts"]!, 11, columnOf(source, 11, "helper()"), target);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("skips an interface base when a class ancestor declares the member", async () => {
    // `base` follows class ancestors. C# lists the superclass and every interface in one
    // `base_list`, so an interface declaration must never answer the keyword.
    const source = [
      "interface IShape {",
      "  int Area();",
      "}",
      "class Base {",
      "  public virtual int Area() { return 1; }",
      "}",
      "class Square : Base, IShape {",
      "  public override int Area() { return base.Area(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-cs-base-interface-goto-", { "shapes.cs": source });
    try {
      const result = await goToDefinition(index, {
        file: paths["shapes.cs"]!,
        line: 8,
        column: columnOf(source, 8, "Area();"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.definition.range.start.line).toBe(5);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not resolve base.Area() to an interface-only base", async () => {
    const source = [
      "interface IShape {",
      "  int Area();",
      "}",
      "class Square : IShape {",
      "  public int Area() { return base.Area(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-cs-base-interface-only-goto-", { "shapes.cs": source });
    try {
      const result = await goToDefinition(index, {
        file: paths["shapes.cs"]!,
        line: 5,
        column: columnOf(source, 5, "Area();"),
      });
      expect(result.status).toBe("not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves C++ this members through an exact namespace-qualified base", async () => {
    const source = [
      "namespace decoy { class Base { public: int inherited() { return 0; } }; }",
      "namespace ns { class Base { public: int inherited() { return 1; } }; }",
      "class Derived : public ns::Base { public: int use() { return this->inherited(); } };",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-cpp-qualified-base-goto-", { "derived.cpp": source });
    try {
      await expectMemberAccess(index, paths["derived.cpp"]!, 3, columnOf(source, 3, "inherited()"), 2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves C++ this members through an unqualified base", async () => {
    const source = [
      "class Base { public: int inherited() { return 1; } };",
      "class Derived : public Base { public: int use() { return this->inherited(); } };",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-cpp-unqualified-base-goto-", { "derived.cpp": source });
    try {
      await expectMemberAccess(index, paths["derived.cpp"]!, 2, columnOf(source, 2, "inherited()"), 1);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves C++ this members through an unqualified base in a reopened namespace", async () => {
    const sources = {
      "base.hpp": [
        "namespace decoy { class Base { public: int inherited() { return 0; } }; }",
        "namespace ns { class Base { public: int inherited() { return 1; } }; }",
      ].join("\n"),
      "derived.cpp": [
        '#include "base.hpp"',
        "namespace ns { class Derived : public Base { public: int use() { return this->inherited(); } }; }",
      ].join("\n"),
    };
    await withBatch3Fixture("cg-cpp-positioned-base-goto-", sources, async (fixture) => {
      const index = await buildProjectIndex(fixture.root, { cache: "off" });
      await expectGoto(
        fixture,
        index,
        { file: "derived.cpp", token: "inherited" },
        {
          file: "base.hpp",
          line: 2,
          token: "inherited",
        },
      );
    });
  });

  it("resolves C++ members through every base in a base clause", async () => {
    const source = [
      "class Left { public: int left_only() { return 1; } };",
      "class Right { public: int right_only() { return 2; } };",
      "class Derived : public Left, public Right { public: int use() { return this->right_only(); } };",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-cpp-multiple-base-goto-", { "derived.cpp": source });
    try {
      await expectMemberAccess(index, paths["derived.cpp"]!, 3, columnOf(source, 3, "right_only()"), 2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves TypeScript super.helper() through a namespace-imported qualified base", async () => {
    const imported = ["export class Base {", "  helper(): number { return 1; }", "}", ""].join("\n");
    const derived = [
      'import * as ns from "./imported";',
      "class Base {",
      "  helper(): number { return 0; }",
      "}",
      "class Derived extends ns.Base {",
      "  helper(): number { return 2; }",
      "  run(): number { return super.helper(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-super-ns-goto-", {
      "imported.ts": imported,
      "derived.ts": derived,
    });
    try {
      const result = await goToDefinition(index, {
        file: paths["derived.ts"]!,
        line: 7,
        column: columnOf(derived, 7, "helper()"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(paths["imported.ts"]!));
      expect(result.definition.range.start.line).toBe(2);
      expect(result.definition.range.start.line).not.toBe(3);
      expect(result.provenance?.resolution).toBe("member-access");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves TypeScript super.helper() through a default-import base", async () => {
    const base = ["export default class Base {", "  helper(): number { return 1; }", "}", ""].join("\n");
    const derived = [
      'import Base from "./base";',
      "class Derived extends Base {",
      "  helper(): number { return 2; }",
      "  run(): number { return super.helper(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-super-default-goto-", {
      "base.ts": base,
      "derived.ts": derived,
    });
    try {
      const result = await goToDefinition(index, {
        file: paths["derived.ts"]!,
        line: 4,
        column: columnOf(derived, 4, "helper()"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(paths["base.ts"]!));
      expect(result.definition.range.start.line).toBe(2);
      expect(result.provenance?.resolution).toBe("member-access");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves JavaScript super.helper() through a default-import base", async () => {
    const base = ["export default class Base {", "  helper() { return 1; }", "}", ""].join("\n");
    const derived = [
      'import Base from "./base";',
      "class Derived extends Base {",
      "  helper() { return 2; }",
      "  run() { return super.helper(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-js-super-default-goto-", {
      "base.js": base,
      "derived.js": derived,
    });
    try {
      const result = await goToDefinition(index, {
        file: paths["derived.js"]!,
        line: 4,
        column: columnOf(derived, 4, "helper()"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(paths["base.js"]!));
      expect(result.definition.range.start.line).toBe(2);
      expect(result.provenance?.resolution).toBe("member-access");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not fall back to a simple-name Base decoy when a qualified base is unresolved or ambiguous", async () => {
    const empty = ["export const value = 1;", ""].join("\n");
    const left = ["export class Base {", "  helper(): number { return 1; }", "}", ""].join("\n");
    const right = ["export class Base {", "  helper(): number { return 2; }", "}", ""].join("\n");
    const unresolved = [
      'import * as ns from "./empty";',
      "class Base {",
      "  helper(): number { return 0; }",
      "}",
      "class Derived extends ns.Base {",
      "  run(): number { return super.helper(); }",
      "}",
      "",
    ].join("\n");
    const missingQualifier = [
      "class Base {",
      "  helper(): number { return 0; }",
      "}",
      "class Derived extends ns.Base {",
      "  run(): number { return super.helper(); }",
      "}",
      "",
    ].join("\n");
    const ambiguous = [
      'import * as ns from "./left";',
      'import * as ns from "./right";',
      "class Base {",
      "  helper(): number { return 0; }",
      "}",
      "class Derived extends ns.Base {",
      "  run(): number { return super.helper(); }",
      "}",
      "",
    ].join("\n");
    const unresolvedFix = await buildFiles("cg-ts-super-unresolved-qual-goto-", {
      "empty.ts": empty,
      "derived.ts": unresolved,
    });
    const missingFix = await buildFiles("cg-ts-super-missing-qual-goto-", { "derived.ts": missingQualifier });
    const ambiguousFix = await buildFiles("cg-ts-super-ambiguous-qual-goto-", {
      "left.ts": left,
      "right.ts": right,
      "derived.ts": ambiguous,
    });
    try {
      const unresolvedResult = await goToDefinition(unresolvedFix.index, {
        file: unresolvedFix.paths["derived.ts"]!,
        line: 6,
        column: columnOf(unresolved, 6, "helper()"),
      });
      expect(unresolvedResult.status).toBe("not_found");
      const missingResult = await goToDefinition(missingFix.index, {
        file: missingFix.paths["derived.ts"]!,
        line: 5,
        column: columnOf(missingQualifier, 5, "helper()"),
      });
      expect(missingResult.status).toBe("not_found");
      const ambiguousResult = await goToDefinition(ambiguousFix.index, {
        file: ambiguousFix.paths["derived.ts"]!,
        line: 7,
        column: columnOf(ambiguous, 7, "helper()"),
      });
      const isFirst = true;
      expect(ambiguousResult.status).toBe(isFirst ? "ok" : "not_found");
      if (ambiguousResult.status === "ok") {
        expect(ambiguousResult.definition.file).toBe(ambiguousFix.paths["left.ts"]);
        expect(ambiguousResult.definition.range.start.line).toBe(2);
      }
    } finally {
      await fsp.rm(unresolvedFix.root, { recursive: true, force: true });
      await fsp.rm(missingFix.root, { recursive: true, force: true });
      await fsp.rm(ambiguousFix.root, { recursive: true, force: true });
    }
  });

  it("selects TypeScript super overloads by known call argument count", async () => {
    const source = [
      "declare class Base {",
      "  helper(): number;",
      "  helper(x: number): number;",
      "}",
      "class Derived extends Base {",
      "  run(): number { return super.helper(); }",
      "  run2(x: number): number { return super.helper(x); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-ts-super-overload-goto-", { "box.ts": source });
    try {
      await expectMemberAccess(index, paths["box.ts"]!, 6, columnOf(source, 6, "helper()"), 2);
      await expectMemberAccess(index, paths["box.ts"]!, 7, columnOf(source, 7, "helper(x)"), 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("selects Java super overloads by known call argument count", async () => {
    const source = [
      "class Base {",
      "  void helper() {}",
      "  void helper(int a) {}",
      "}",
      "class Derived extends Base {",
      "  void run() { super.helper(); }",
      "  void run2(int a) { super.helper(a); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-java-super-overload-goto-", { "Box.java": source });
    try {
      await expectMemberAccess(index, paths["Box.java"]!, 6, columnOf(source, 6, "helper()"), 2);
      await expectMemberAccess(index, paths["Box.java"]!, 7, columnOf(source, 7, "helper(a)"), 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("selects C# base overloads by known call argument count", async () => {
    const source = [
      "class Base {",
      "  public void Helper() {}",
      "  public void Helper(int a) {}",
      "}",
      "class Derived : Base {",
      "  public void Run() { base.Helper(); }",
      "  public void Run2(int a) { base.Helper(a); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-cs-base-overload-goto-", { "Box.cs": source });
    try {
      await expectMemberAccess(index, paths["Box.cs"]!, 6, columnOf(source, 6, "Helper()"), 2);
      await expectMemberAccess(index, paths["Box.cs"]!, 7, columnOf(source, 7, "Helper(a)"), 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves PHP parent members through case-variant local class and method names", async () => {
    const source = [
      "<?php",
      "class Base { function helper() { return 1; } }",
      "class Derived extends bAsE {",
      "  function run() { return parent::HELPER(); }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-php-parent-case-goto-", { "box.php": source });
    try {
      await expectMemberAccess(index, paths["box.php"]!, 4, columnOf(source, 4, "HELPER()"), 2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves PHP parent members through a case-variant imported alias", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-parent-alias-case-goto-"));
    const baseFile = path.join(root, "src", "Base.php").replace(/\\/g, "/");
    const derivedFile = path.join(root, "Derived.php").replace(/\\/g, "/");
    const base = ["<?php", "namespace App;", "class Base {", "  function helper() { return 1; }", "}", ""].join("\n");
    const derived = [
      "<?php",
      "namespace Client;",
      "use App\\Base as ParentBase;",
      "class Derived extends pArEnTbAsE {",
      "  function run() { return parent::HELPER(); }",
      "}",
      "",
    ].join("\n");
    try {
      await fsp.mkdir(path.dirname(baseFile), { recursive: true });
      await fsp.writeFile(
        path.join(root, "composer.json"),
        JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }),
        "utf8",
      );
      await fsp.writeFile(baseFile, base, "utf8");
      await fsp.writeFile(derivedFile, derived, "utf8");
      const index = await createTestIndexFromPath(root);
      const result = await goToDefinition(index, {
        file: derivedFile,
        line: 5,
        column: columnOf(derived, 5, "HELPER()"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(baseFile));
      expect(result.definition.range.start.line).toBe(4);
      expect(result.provenance?.resolution).toBe("member-access");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("follows the Kotlin constructor-invocation superclass over a same-kind interface base", async () => {
    // `Base()` and `Face` both classify as SymbolKind.Class, so `super` must identify the
    // superclass syntactically: the delegation-specifier entry written as a constructor
    // invocation. The interface entry never answers the keyword.
    const source = [
      "interface Face {",
      "  fun helper(): Int {",
      "    return 3",
      "  }",
      "}",
      "open class Base {",
      "  open fun helper(): Int {",
      "    return 1",
      "  }",
      "}",
      "class Derived : Base(), Face {",
      "  override fun helper(): Int {",
      "    return 2",
      "  }",
      "  fun run(): Int {",
      "    return super.helper()",
      "  }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-kt-super-class-goto-", { "box.kt": source });
    try {
      await expectMemberAccess(index, paths["box.kt"]!, 16, columnOf(source, 16, "helper()"), 7);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not resolve a Kotlin super member through an interface-only base list", async () => {
    useTypeScriptEngine("a super call in an interface");
    const source = [
      "interface Face {",
      "  fun helper(): Int {",
      "    return 3",
      "  }",
      "}",
      "class OnlyFace : Face {",
      "  override fun helper(): Int {",
      "    return 4",
      "  }",
      "  fun run(): Int {",
      "    return super.helper()",
      "  }",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-kt-super-interface-only-goto-", { "box.kt": source });
    try {
      const result = await goToDefinition(index, {
        file: paths["box.kt"]!,
        line: 11,
        column: columnOf(source, 11, "helper()"),
      });
      expect(result.status).toBe("not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Shared-owner member navigation (C# partials, Swift extensions, Zig imports)", () => {
  function columnOf(source: string, line: number, token: string): number {
    const lines = source.split("\n");
    const index = lines[line - 1]!.indexOf(token);
    if (index < 0) throw new Error(`Expected token ${token} on fixture line ${line}`);
    return index + 1;
  }

  async function buildFiles(
    prefix: string,
    files: Record<string, string>,
  ): Promise<{ root: string; paths: Record<string, string>; index: ProjectIndex }> {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    const paths: Record<string, string> = {};
    for (const [name, source] of Object.entries(files)) {
      const file = path.join(root, name).replace(/\\/g, "/");
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, source, "utf8");
      paths[name] = file;
    }
    return { root, paths, index: await createTestIndexFromFiles(root, Object.values(paths)) };
  }

  it("resolves a C# this member declared in another partial part", async () => {
    const a = [
      "namespace App {",
      "  public partial class Box {",
      "    public void Ping() {}",
      "    public void Run() { this.Pong(); }",
      "  }",
      "}",
      "",
    ].join("\n");
    const b = ["namespace App {", "  public partial class Box {", "    public void Pong() {}", "  }", "}", ""].join(
      "\n",
    );
    const { root, paths, index } = await buildFiles("cg-csharp-partial-goto-", { "A.cs": a, "B.cs": b });
    try {
      await testGoToDefinition(index, paths["A.cs"]!, 4, columnOf(a, 4, "Pong();"), paths["B.cs"]!, 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a C# named receiver member declared in another partial part", async () => {
    const a = [
      "namespace App {",
      "  public partial class Box {",
      "    public void Ping() {}",
      "  }",
      "  class Consumer {",
      "    void Run() {",
      "      var box = new Box();",
      "      box.Pong();",
      "    }",
      "  }",
      "}",
      "",
    ].join("\n");
    const b = ["namespace App {", "  public partial class Box {", "    public void Pong() {}", "  }", "}", ""].join(
      "\n",
    );
    const { root, paths, index } = await buildFiles("cg-csharp-partial-named-goto-", {
      "A.cs": a,
      "B.cs": b,
    });
    try {
      await testGoToDefinition(index, paths["A.cs"]!, 8, columnOf(a, 8, "Pong();"), paths["B.cs"]!, 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("prefers the same-namespace C# partial over wrong-namespace and non-partial decoys", async () => {
    const a = [
      "namespace App {",
      "  public partial class Box {",
      "    public void Run() { this.Pong(); }",
      "  }",
      "}",
      "",
    ].join("\n");
    const b = ["namespace App {", "  public partial class Box {", "    public void Pong() {}", "  }", "}", ""].join(
      "\n",
    );
    const c = ["namespace Other {", "  public partial class Box {", "    public void Pong() {}", "  }", "}", ""].join(
      "\n",
    );
    const e = ["namespace App {", "  public class Box {", "    public void Pong() {}", "  }", "}", ""].join("\n");
    const { root, paths, index } = await buildFiles("cg-csharp-partial-decoy-goto-", {
      "A.cs": a,
      "B.cs": b,
      "C.cs": c,
      "E.cs": e,
    });
    try {
      const result = await goToDefinition(index, {
        file: paths["A.cs"]!,
        line: 3,
        column: columnOf(a, 3, "Pong();"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.definition.file).toBe(paths["B.cs"]!);
      expect(result.definition.range.start.line).toBe(3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not resolve a C# member to a non-partial same-named owner", async () => {
    const a = [
      "namespace App {",
      "  public partial class Box {",
      "    public void Run() { this.Missing(); }",
      "  }",
      "}",
      "",
    ].join("\n");
    const e = ["namespace App {", "  public class Box {", "    public void Missing() {}", "  }", "}", ""].join("\n");
    const { root, paths, index } = await buildFiles("cg-csharp-nonpartial-decoy-goto-", {
      "A.cs": a,
      "E.cs": e,
    });
    try {
      const result = await goToDefinition(index, {
        file: paths["A.cs"]!,
        line: 3,
        column: columnOf(a, 3, "Missing();"),
      });
      expect(result.status).toBe("not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("opens the nominal Swift type from extension headers, not the extension or a private decoy", async () => {
    const models = ["protocol Proto {}", "struct Widget {}", "extension Widget { func own() {} }"].join("\n");
    const extensions = [
      "import Models",
      "extension Widget: Proto { func added() {} }",
      "extension String { func builtIn() {} }",
      "extension Outer.Inner { func nested() {} }",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-swift-extension-header-goto-", {
      "Models.swift": models,
      "Extensions.swift": extensions,
      "Decoy.swift": "private struct Widget {}",
    });
    try {
      await testGoToDefinition(
        index,
        paths["Models.swift"]!,
        3,
        columnOf(models, 3, "Widget"),
        paths["Models.swift"]!,
        2,
      );
      await testGoToDefinition(
        index,
        paths["Extensions.swift"]!,
        2,
        columnOf(extensions, 2, "Widget"),
        paths["Models.swift"]!,
        2,
      );
      await testGoToDefinition(
        index,
        paths["Extensions.swift"]!,
        2,
        columnOf(extensions, 2, "Proto"),
        paths["Models.swift"]!,
        1,
      );
      for (const [line, token] of [
        [3, "String"],
        [4, "Outer"],
        [4, "Inner"],
      ] as const) {
        const result = await goToDefinition(index, {
          file: paths["Extensions.swift"]!,
          line,
          column: columnOf(extensions, line, token),
        });
        expect(result.status, token).toBe("not_found");
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves Swift extension headers in the type namespace and keeps dotted owner suffixes unproven", async () => {
    const factory = ["import Foundation", "func URL(_ number: Int) -> Int { return number }"].join("\n");
    const extensions = [
      "import Foundation",
      "extension URL { func custom() {} }",
      "extension Outer.Inner { func nested() {} }",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-swift-extension-namespace-goto-", {
      "Factory.swift": factory,
      "Extensions.swift": extensions,
      "Models.swift": "struct Outer { struct Inner {} }",
    });
    try {
      const unindexed = await goToDefinition(index, {
        file: paths["Extensions.swift"]!,
        line: 2,
        column: columnOf(extensions, 2, "URL"),
      });
      expect(unindexed.status).toBe("not_found");
      await testGoToDefinition(
        index,
        paths["Extensions.swift"]!,
        3,
        columnOf(extensions, 3, "Outer"),
        paths["Models.swift"]!,
        1,
      );
      const suffix = await goToDefinition(index, {
        file: paths["Extensions.swift"]!,
        line: 3,
        column: columnOf(extensions, 3, "Inner"),
      });
      expect(suffix).toEqual({ status: "not_found", reason: "Unresolved qualified type" });
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves Swift members through a typealias base across files and leaves an unproven alias unresolved", async () => {
    const derived = [
      "class Derived: Alias {",
      "  func run() {",
      "    super.helper()",
      "    helper()",
      "  }",
      "}",
      "class FromGeneric: IntGeneric {",
      "  func run() { helper() }",
      "}",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-swift-alias-base-goto-", {
      "Models.swift": "class Base { func helper() {} }\nclass Decoy { func helper() {} }",
      "Generic.swift": "class Generic<Element> { func helper() {} }",
      "Aliases.swift": "typealias Alias = Base\ntypealias IntGeneric = Generic<Int>",
      "Derived.swift": derived,
    });
    try {
      for (const line of [3, 4]) {
        await testGoToDefinition(
          index,
          paths["Derived.swift"]!,
          line,
          columnOf(derived, line, "helper"),
          paths["Models.swift"]!,
          1,
        );
      }
      // A generic specialization proves no base, so its member stays unresolved instead of being guessed.
      const unproven = await goToDefinition(index, {
        file: paths["Derived.swift"]!,
        line: 8,
        column: columnOf(derived, 8, "helper"),
      });
      expect(unproven.status).toBe("not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a Swift self member declared in an extension", async () => {
    const a = ["class Box {", "  func ping() {}", "  func run() { self.pong() }", "}"].join("\n");
    const b = ["extension Box {", "  func pong() {}", "}"].join("\n");
    const { root, paths, index } = await buildFiles("cg-swift-ext-goto-", { "A.swift": a, "B.swift": b });
    try {
      await testGoToDefinition(index, paths["A.swift"]!, 3, columnOf(a, 3, "pong()"), paths["B.swift"]!, 2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a Swift named receiver member declared in an extension", async () => {
    const a = ["class Box {", "  func ping() {}", "}", "func run() {", "  let box = Box()", "  box.pong()", "}"].join(
      "\n",
    );
    const b = ["extension Box {", "  func pong() {}", "}"].join("\n");
    const { root, paths, index } = await buildFiles("cg-swift-ext-named-goto-", {
      "A.swift": a,
      "B.swift": b,
    });
    try {
      await testGoToDefinition(index, paths["A.swift"]!, 6, columnOf(a, 6, "pong()"), paths["B.swift"]!, 2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("does not resolve a Swift member to an unrelated same-named non-extension owner", async () => {
    const a = ["class Box {", "  func run() { self.pong() }", "}"].join("\n");
    const c = ["class Box {", "  func pong() {}", "}"].join("\n");
    const { root, paths, index } = await buildFiles("cg-swift-unrelated-decoy-goto-", {
      "A.swift": a,
      "C.swift": c,
    });
    try {
      const result = await goToDefinition(index, {
        file: paths["A.swift"]!,
        line: 2,
        column: columnOf(a, 2, "pong()"),
      });
      expect(result.status).toBe("not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves Zig @import functions with zero and one argument", async () => {
    const helpers = ["pub fn helper() i32 { return 42; }", "pub fn helperArg(x: i32) i32 { return x; }", ""].join("\n");
    const main = [
      'const h = @import("./helpers.zig");',
      "pub fn run() void {",
      "    const a = h.helper();",
      "    const b = h.helperArg(1);",
      "    _ = a; _ = b;",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-zig-import-arity-goto-", {
      "main.zig": main,
      "helpers.zig": helpers,
    });
    try {
      await testGoToDefinition(index, paths["main.zig"]!, 3, columnOf(main, 3, "helper();"), paths["helpers.zig"]!, 1);
      await testGoToDefinition(
        index,
        paths["main.zig"]!,
        4,
        columnOf(main, 4, "helperArg(1)"),
        paths["helpers.zig"]!,
        2,
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a bare Zig @import specifier to its sibling file", async () => {
    const api = [
      "pub fn target(value: i32) i32 {",
      "    return value;",
      "}",
      "",
      "pub fn zero_target() i32 {",
      "    return 0;",
      "}",
      "",
    ].join("\n");
    const use = [
      'const api = @import("api.zig");',
      "",
      "pub fn caller() i32 {",
      "    return api.target(1);",
      "}",
      "",
      "pub fn zeroCaller() i32 {",
      "    return api.zero_target();",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-zig-import-bare-goto-", {
      "use.zig": use,
      "api.zig": api,
    });
    try {
      await testGoToDefinition(index, paths["use.zig"]!, 4, columnOf(use, 4, "target(1)"), paths["api.zig"]!, 1);
      await testGoToDefinition(index, paths["use.zig"]!, 8, columnOf(use, 8, "zero_target()"), paths["api.zig"]!, 5);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps Zig pub @import members reachable and excludes non-pub names from exports and navigation", async () => {
    const api = [
      "pub fn visible() i32 { return 1; }",
      "fn hidden() i32 { return 2; }",
      "pub const flag: i32 = 3;",
      "const secret: i32 = 4;",
      "",
    ].join("\n");
    const use = [
      'const api = @import("api.zig");',
      "pub fn caller() i32 {",
      "    return api.visible();",
      "}",
      "pub fn hiddenCaller() i32 {",
      "    return api.hidden();",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-zig-import-pub-goto-", {
      "use.zig": use,
      "api.zig": api,
    });
    try {
      const apiMod = index.byFile.get(fileIdentityKey(paths["api.zig"]!));
      const exported = (apiMod?.exports ?? []).flatMap((entry) => (entry.type === "local" ? [entry.exportedAs] : []));
      expect(exported).toEqual(expect.arrayContaining(["visible", "flag"]));
      expect(exported).not.toContain("hidden");
      expect(exported).not.toContain("secret");

      await testGoToDefinition(index, paths["use.zig"]!, 3, columnOf(use, 3, "visible()"), paths["api.zig"]!, 1);
      const hidden = await goToDefinition(index, {
        file: paths["use.zig"]!,
        line: 6,
        column: columnOf(use, 6, "hidden()"),
      });
      expect(hidden.status).toBe("not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps Zig @import ownership on the importing alias with a same-named local decoy", async () => {
    const helpers = ["pub fn helper() i32 { return 42; }", ""].join("\n");
    const main = [
      'const h = @import("./helpers.zig");',
      "fn helper() i32 { return 7; }",
      "pub fn run() void {",
      "    const a = h.helper();",
      "    _ = a;",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-zig-import-owner-goto-", {
      "main.zig": main,
      "helpers.zig": helpers,
    });
    try {
      const result = await goToDefinition(index, {
        file: paths["main.zig"]!,
        line: 4,
        column: columnOf(main, 4, "helper();"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.definition.file).toBe(paths["helpers.zig"]!);
      expect(result.definition.range.start.line).toBe(1);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("selects the innermost Zig @import alias and keeps the outer same-named binding outside that scope", async () => {
    const helpers = ["pub fn helper() i32 { return 42; }", ""].join("\n");
    const wrong = ["pub fn helper() i32 { return 7; }", ""].join("\n");
    const main = [
      'const h = @import("./wrong.zig");',
      "pub fn run() i32 {",
      '    const h = @import("./helpers.zig");',
      "    return h.helper();",
      "}",
      "",
      "pub fn outer() i32 {",
      "    return h.helper();",
      "}",
      "",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-zig-import-nested-goto-", {
      "main.zig": main,
      "helpers.zig": helpers,
      "wrong.zig": wrong,
    });
    try {
      const nested = await goToDefinition(index, {
        file: paths["main.zig"]!,
        line: 4,
        column: columnOf(main, 4, "helper();"),
      });
      expect(nested.status).toBe("ok");
      if (nested.status !== "ok") return;
      expect(nested.definition.file).toBe(paths["helpers.zig"]!);
      expect(nested.definition.range.start.line).toBe(1);

      const outer = await goToDefinition(index, {
        file: paths["main.zig"]!,
        line: 8,
        column: columnOf(main, 8, "helper();"),
      });
      expect(outer.status).toBe("ok");
      if (outer.status !== "ok") return;
      expect(outer.definition.file).toBe(paths["wrong.zig"]!);
      expect(outer.definition.range.start.line).toBe(1);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("selects C# this overloads by shared callable ranges", async () => {
    const source = [
      "class Box {",
      "  void Foo() {}",
      "  void Foo(int x) {}",
      "  void RunZero() { this.Foo(); }",
      "  void RunOne() { this.Foo(1); }",
      "}",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-csharp-overload-range-goto-", { "A.cs": source });
    try {
      await testGoToDefinition(index, paths["A.cs"]!, 4, columnOf(source, 4, "Foo();"), paths["A.cs"]!, 2);
      await testGoToDefinition(index, paths["A.cs"]!, 5, columnOf(source, 5, "Foo(1)"), paths["A.cs"]!, 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("accepts a C# default-argument range shared with overload selection", async () => {
    const source = [
      "class Box {",
      "  void Foo() {}",
      "  void Foo(int x, int y = 0) {}",
      "  void Run() { this.Foo(1); }",
      "}",
    ].join("\n");
    const { root, paths, index } = await buildFiles("cg-csharp-default-range-goto-", { "A.cs": source });
    try {
      await testGoToDefinition(index, paths["A.cs"]!, 4, columnOf(source, 4, "Foo(1)"), paths["A.cs"]!, 3);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Go to Definition: SCSS Sass modules", () => {
  async function scssProject(files: Record<string, string>) {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-scss-goto-"));
    const paths: Record<string, string> = {};
    for (const [name, text] of Object.entries(files)) {
      paths[name] = path.join(root, name).replace(/\\/g, "/");
      await fsp.writeFile(paths[name], text, "utf8");
    }
    const index = await createTestIndexFromFiles(root, Object.values(paths));
    return { root, paths, index };
  }

  function columnOf(source: string, needle: string, delta = 0): number {
    const at = source.indexOf(needle);
    if (at < 0) throw new Error(`Expected ${needle} in ${source}`);
    return at - (source.lastIndexOf("\n", at - 1) + 1) + 1 + delta;
  }

  it("resolves namespaced, unnamespaced star, and imported members to the declaring partial", async () => {
    const files = {
      "_colors.scss": "$primary: red;\n@mixin pad { padding: 1px; }\n",
      "main.scss": '@use "colors";\n.a { color: colors.$primary; @include colors.pad; }\n',
      "star.scss": '@use "colors" as *;\n.a { color: $primary; @include pad; }\n',
      "legacy.scss": '@import "colors";\n.a { color: $primary; }\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const colors = paths["_colors.scss"]!;
      const mainLine = files["main.scss"].split("\n")[1]!;
      await testGoToDefinition(index, paths["main.scss"]!, 2, columnOf(mainLine, "$primary"), colors, 1);
      await testGoToDefinition(index, paths["main.scss"]!, 2, columnOf(mainLine, "colors.pad", 7), colors, 2);
      const starLine = files["star.scss"].split("\n")[1]!;
      await testGoToDefinition(index, paths["star.scss"]!, 2, columnOf(starLine, "$primary"), colors, 1);
      await testGoToDefinition(index, paths["star.scss"]!, 2, columnOf(starLine, "pad"), colors, 2);
      const legacyLine = files["legacy.scss"].split("\n")[1]!;
      await testGoToDefinition(index, paths["legacy.scss"]!, 2, columnOf(legacyLine, "$primary"), colors, 1);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("never resolves a parameter, loop variable, or keyword name to a module member", async () => {
    const files = {
      "_vars.scss": "$size: 1px;\n@mixin box($w, $size: 2px) { width: $w; height: $size; }\n",
      "star.scss":
        '@use "vars" as *;\n.a { @include box(1px, $size: 3px); width: $size; @each $size in 1px, 2px { margin: $size; } }\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const starLine = files["star.scss"].split("\n")[1]!;
      // The plain use resolves to the module member.
      await testGoToDefinition(
        index,
        paths["star.scss"]!,
        2,
        columnOf(starLine, "width: $size", 7),
        paths["_vars.scss"]!,
        1,
      );
      const hidden: Array<[string, number, number]> = [
        ["_vars.scss", 2, columnOf(files["_vars.scss"].split("\n")[1]!, "height: $size", 8)],
        ["star.scss", 2, columnOf(starLine, "$size: 3px")],
        ["star.scss", 2, columnOf(starLine, "margin: $size", 8)],
      ];
      for (const [name, line, column] of hidden) {
        const result = await goToDefinition(index, { file: paths[name]!, line, column });
        const resolvedToModule =
          result.status === "ok" &&
          result.definition.file === paths["_vars.scss"] &&
          result.definition.range.start.line === 1;
        expect(resolvedToModule, `${name}:${line}:${column}`).toBe(false);
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("matches forward show names with the prefix and keeps the first of two assignments", async () => {
    const files = {
      "_source.scss": "$ink: black !default;\n$ink: white;\n@mixin pad { padding: 1px; }\n",
      "agg.scss": '@forward "source" as theme-* show $theme-ink, theme-pad;\n',
      "user.scss": '@use "agg";\n.a { color: agg.$theme-ink; @include agg.theme-pad; }\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const userLine = files["user.scss"].split("\n")[1]!;
      await testGoToDefinition(
        index,
        paths["user.scss"]!,
        2,
        columnOf(userLine, "$theme-ink"),
        paths["_source.scss"]!,
        1,
      );
      await testGoToDefinition(
        index,
        paths["user.scss"]!,
        2,
        columnOf(userLine, "theme-pad"),
        paths["_source.scss"]!,
        3,
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves what a partial reads from the file that imports it, and not from a file that uses it", async () => {
    // dart-sass runs an imported partial inside the scope of its importer, and a used module in its own.
    const files = {
      "_vars.scss": "$primary: red;\n@mixin pad { padding: 1px; }\n",
      "_buttons.scss": ".btn { color: $primary; @include pad; }\n",
      "main.scss": '@import "vars";\n@import "buttons";\n',
      "_card.scss": ".card { color: $primary; }\n",
      "other.scss": '@use "vars" as *;\n@use "card";\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const buttonsLine = files["_buttons.scss"].split("\n")[0]!;
      await testGoToDefinition(
        index,
        paths["_buttons.scss"]!,
        1,
        columnOf(buttonsLine, "$primary"),
        paths["_vars.scss"]!,
        1,
      );
      await testGoToDefinition(
        index,
        paths["_buttons.scss"]!,
        1,
        columnOf(buttonsLine, "pad"),
        paths["_vars.scss"]!,
        2,
      );
      await testGoToDefinition(
        index,
        paths["_card.scss"]!,
        1,
        columnOf(files["_card.scss"], "$primary"),
        undefined,
        undefined,
        "not_found",
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a rule's nested @import separate from the variable of the next import", async () => {
    // dart-sass declares what `.a { @import "vars"; }` imports inside `.a` only.
    const nested = { "_vars.scss": "$x: 1;\n", "main.scss": '.a { @import "vars"; w: $x; }\n' };
    const first = await scssProject(nested);
    try {
      const [file, line, status] = byStylesheetEngine(
        "an import inside a Sass rule",
        [undefined, undefined, "not_found"] as const,
        [first.paths["_vars.scss"]!, 1, "ok"] as const,
      );
      await testGoToDefinition(
        first.index,
        first.paths["main.scss"]!,
        1,
        columnOf(nested["main.scss"], "$x"),
        file,
        line,
        status,
      );
    } finally {
      await fsp.rm(first.root, { recursive: true, force: true });
    }
    // The `$x` that `_lib.scss` imports inside `.a` is no global: `.b` reads the variable of `_other.scss`.
    const files = {
      "_vars.scss": "$x: 1;\n",
      "_lib.scss": '.a { @import "vars"; }\n',
      "_other.scss": "$x: 2;\n",
      "main.scss": '@import "lib";\n@import "other";\n.b { w: $x; }\n',
    };
    const second = await scssProject(files);
    try {
      const mainLine = files["main.scss"].split("\n")[2]!;
      await testGoToDefinition(
        second.index,
        second.paths["main.scss"]!,
        3,
        columnOf(mainLine, "$x"),
        second.paths["_other.scss"]!,
        1,
      );
    } finally {
      await fsp.rm(second.root, { recursive: true, force: true });
    }
  });

  it("reads the module variable in the default of a parameter with its name, and the parameter in the body", async () => {
    // dart-sass: `@mixin box($size: $size)` reads the module `$size` in its default.
    const files = {
      "_vars.scss": "$size: 1px;\n",
      "star.scss": '@use "vars" as *;\n@mixin box($size: $size) { width: $size; }\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const line = files["star.scss"].split("\n")[1]!;
      await testGoToDefinition(
        index,
        paths["star.scss"]!,
        2,
        columnOf(line, "$size: $size", 7),
        paths["_vars.scss"]!,
        1,
      );
      const [file, bodyLine, status] = byStylesheetEngine(
        "a Sass parameter with the module variable's name",
        [undefined, undefined, "not_found"] as const,
        [paths["star.scss"]!, 2, "ok"] as const,
      );
      await testGoToDefinition(
        index,
        paths["star.scss"]!,
        2,
        columnOf(line, "width: $size", 7),
        file,
        bodyLine,
        status,
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("compares a placeholder as written, so %foo-bar and %foo_bar are two placeholders", async () => {
    // dart-sass: `@extend %foo_bar` finds no target when only `%foo-bar` exists.
    const files = {
      "_ph.scss": "%foo-bar { color: red; }\n",
      "main.scss": '@use "ph";\n.a { @extend %foo-bar; }\n.b { @extend %foo_bar; }\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const lines = files["main.scss"].split("\n");
      await testGoToDefinition(index, paths["main.scss"]!, 2, columnOf(lines[1]!, "foo-bar"), paths["_ph.scss"]!, 1);
      await testGoToDefinition(
        index,
        paths["main.scss"]!,
        3,
        columnOf(lines[2]!, "foo_bar"),
        undefined,
        undefined,
        "not_found",
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves @extend to a placeholder that a media query or a rule declares, here and in a used module", async () => {
    // dart-sass extends a placeholder wherever its rule sits.
    const files = {
      "_lib.scss": "@media screen {\n  %in-media { a: b; }\n}\n.rule { %in-rule { c: d; } }\n",
      "main.scss": '@use "lib";\n.a { @extend %in-rule; }\n@media screen { .b { @extend %in-media; } }\n',
      "alone.scss": "@media screen {\n  %ph { color: red; }\n  .a { @extend %ph; }\n}\n",
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const main = files["main.scss"].split("\n");
      await testGoToDefinition(index, paths["main.scss"]!, 2, columnOf(main[1]!, "in-rule"), paths["_lib.scss"]!, 4);
      await testGoToDefinition(index, paths["main.scss"]!, 3, columnOf(main[2]!, "in-media"), paths["_lib.scss"]!, 2);
      const alone = files["alone.scss"].split("\n");
      await testGoToDefinition(index, paths["alone.scss"]!, 3, columnOf(alone[2]!, "ph"), paths["alone.scss"]!, 2);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  it("prefers an import-only partial for @import and the ordinary partial for @use", async () => {
    // dart-sass loads _lib.import.scss from @import "lib" and _lib.scss from @use "lib".
    const files = {
      "_lib.import.scss": "$from-import: 1;\n",
      "_lib.scss": "$from-use: 2;\n",
      "legacy.scss": '@import "lib";\n.a { w: $from-import; }\n',
      "use.scss": '@use "lib";\n.a { w: lib.$from-use; }\n',
      "miss.scss": '@use "lib";\n.a { w: lib.$from-import; }\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const legacyLine = files["legacy.scss"]!.split("\n")[1]!;
      await testGoToDefinition(
        index,
        paths["legacy.scss"]!,
        2,
        columnOf(legacyLine, "$from-import"),
        paths["_lib.import.scss"]!,
        1,
      );
      const useLine = files["use.scss"]!.split("\n")[1]!;
      await testGoToDefinition(index, paths["use.scss"]!, 2, columnOf(useLine, "$from-use"), paths["_lib.scss"]!, 1);
      const missLine = files["miss.scss"]!.split("\n")[1]!;
      await testGoToDefinition(
        index,
        paths["miss.scss"]!,
        2,
        columnOf(missLine, "$from-import"),
        undefined,
        undefined,
        "not_found",
      );
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a with key when a later assignment uses !default, and not when none does", async () => {
    // dart-sass accepts with ($x: 2) when a later assignment is !default, and rejects ($y: 3).
    const files = {
      "_vars.scss": "$x: null;\n$x: 1 !default;\n$y: 1;\n",
      "main.scss": '@use "vars" with ($x: 2, $y: 3);\n',
    };
    const { root, paths, index } = await scssProject(files);
    try {
      const main = files["main.scss"]!;
      await testGoToDefinition(index, paths["main.scss"]!, 1, columnOf(main, "$x"), paths["_vars.scss"]!, 1);
      await testGoToDefinition(index, paths["main.scss"]!, 1, columnOf(main, "$y"), undefined, undefined, "not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("resolves a scoped mixin include and a scoped function call to the nearest indexed owner", async () => {
    const main = [
      ".a {",
      "  @mixin inset { color: blue; }",
      "  @include inset;",
      "  .b {",
      "    @mixin in_set { color: red; }",
      "    @include in-set;",
      "    @include inset;",
      "  }",
      "  @function to-ne() { @return 1px; }",
      "  width: to-ne();",
      "  width: to_ne();",
      "}",
      "",
    ].join("\n");
    const lines = main.split("\n");
    const { root, paths, index } = await scssProject({ "main.scss": main });
    try {
      const file = paths["main.scss"]!;
      await testGoToDefinition(index, file, 3, columnOf(lines[2]!, "inset"), file, 2);
      await testGoToDefinition(index, file, 6, columnOf(lines[5]!, "in-set"), file, 5);
      await testGoToDefinition(index, file, 7, columnOf(lines[6]!, "inset"), file, 2);
      await testGoToDefinition(index, file, 10, columnOf(lines[9]!, "to-ne"), file, 9);
      await testGoToDefinition(index, file, 11, columnOf(lines[10]!, "to_ne"), file, 9);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
describe("removed duplicate declaration navigation", () => {
  it.each(DUPLICATE_DECLARATION_CASES)(
    "navigates a $languageId import to the survivor after the $declarer duplicate is removed by $mutation, not a decoy",
    async ({ fixture, mutation, declarer }) => {
      await withDuplicateDeclarations(fixture, { cache: "disk", mutation, declarer }, async (project) => {
        const { removed, removedCold, restored, restoredCold, query, first, survivor, decoy, unrelated } = project;
        const afterRemoval = await goToDefinition(removed, query);
        expect(afterRemoval).toEqual(await goToDefinition(removedCold, query));
        expect(afterRemoval.status).toBe("ok");
        if (afterRemoval.status !== "ok") throw new Error("expected the import to navigate to the survivor");
        expect(fileIdentityKey(afterRemoval.definition.file)).toBe(fileIdentityKey(survivor));
        expect(fileIdentityKey(afterRemoval.definition.file)).not.toBe(fileIdentityKey(decoy));
        const unrelatedQuery = {
          file: unrelated,
          line: fixture.useLine,
          column: columnInLines(fixture.unrelatedLines, fixture.useLine, "Gadget"),
        };
        expect((await goToDefinition(removed, unrelatedQuery)).status).toBe("not_found");

        // Restoring the duplicate makes the name ambiguous again; PHP binds the first declaring file.
        const afterRestore = await goToDefinition(restored, query);
        expect(afterRestore).toEqual(await goToDefinition(restoredCold, query));
        if (fixture.duplicatedTarget === "ambiguous") {
          expect(afterRestore.status).toBe("not_found");
          return;
        }
        expect(afterRestore.status).toBe("ok");
        if (afterRestore.status !== "ok") throw new Error("expected PHP to bind the first declaring file");
        expect(fileIdentityKey(afterRestore.definition.file)).toBe(fileIdentityKey(first));
      });
    },
  );
});

describe("restored declaration import navigation", () => {
  it.each(RESTORED_DECLARATION_FIXTURES)(
    "navigates to the restored $languageId declaration, not a decoy",
    async (fixture) => {
      await withRestoredDeclarationImport(fixture, "disk", async (project) => {
        const { restored, cold, query, owner, decoy, unrelated } = project;
        const actual = await goToDefinition(restored, query);
        const expected = await goToDefinition(cold, query);
        expect(actual).toEqual(expected);
        expect(actual.status).toBe("ok");
        if (actual.status !== "ok") throw new Error("expected the restored import to navigate");
        expect(fileIdentityKey(actual.definition.file)).toBe(fileIdentityKey(owner));
        expect(fileIdentityKey(actual.definition.file)).not.toBe(fileIdentityKey(decoy));
        const unrelatedQuery = {
          file: unrelated,
          line: fixture.useLine,
          column: columnInLines(fixture.unrelatedLines, fixture.useLine, "Gadget"),
        };
        expect((await goToDefinition(restored, unrelatedQuery)).status).toBe("not_found");
      });
    },
  );
});
describe("Go to Definition: Kotlin default-package imports", () => {
  it("follows class and aliased function imports, never the same-named package decoy", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-kotlin-default-goto-"));
    try {
      const files = await writeFixtureFiles(root, KOTLIN_DEFAULT_PACKAGE_SOURCES);
      const index = await createTestIndexFromFiles(root, Object.values(files));
      const lines = KOTLIN_DEFAULT_PACKAGE_SOURCES["app/Use.kt"].split("\n");
      for (const [line, token, declaration] of [
        [5, "DefaultThing", 1],
        [6, "chosen", 2],
        [7, "DefaultThing", 1],
      ] as const) {
        await testGoToDefinition(
          index,
          files["app/Use.kt"]!,
          line,
          columnInLines(lines, line, token),
          files["Default.kt"]!,
          declaration,
        );
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
describe("Go to Definition: qualified types beside imports", () => {
  it.each(QUALIFIED_TYPE_CASES)("keeps $language qualified types apart from bare imports", async (row) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-${row.language}-qualified-goto-`));
    try {
      const sources: Readonly<Record<string, string>> = row.sources;
      const files = await writeFixtureFiles(root, sources);
      const index = await createTestIndexFromFiles(root, Object.values(files));
      const lines = sources[row.consumer]!.split("\n");
      const qualified = await goToDefinition(index, {
        file: files[row.consumer]!,
        line: row.qualifiedLine,
        column: columnInLines(lines, row.qualifiedLine, "Widget"),
      });
      expect(qualified.status).toBe(row.qualifiedStatus);
      if (qualified.status === "ok") expect(qualified.definition.file).toBe(files[row.qualified]);
      const bare = await goToDefinition(index, {
        file: files[row.consumer]!,
        line: row.bareLine,
        column: columnInLines(lines, row.bareLine, "Widget"),
      });
      expect(bare.status).toBe("ok");
      if (bare.status !== "ok") throw new Error("Expected bare imported type");
      expect(bare.definition.file).toBe(files[row.imported]);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Go to Definition: JVM package and nested type identities", () => {
  it.each(JVM_QUALIFIED_REVIEW_CASES)(
    "resolves $language qualified targets instead of same-name decoys",
    async (row) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), `cg-${row.language}-qualified-review-goto-`));
      try {
        const sources: Readonly<Record<string, string>> = row.sources;
        const files = await writeFixtureFiles(root, sources);
        const index = await createTestIndexFromFiles(root, Object.values(files));
        const lines = sources[row.consumer]!.split("\n");
        for (const [line, token, target, expected] of [
          [5, "Widget", row.other, "Widget"],
          [6, "Widget", row.imported, "Widget"],
          [7, "Inner", row.nested, "Inner"],
          [8, "Inner", row.nested, "Inner"],
          [9, "Widget", row.other, "Widget"],
          [10, "Widget", row.imported, "Widget"],
        ] as const) {
          const result = await goToDefinition(index, {
            file: files[row.consumer]!,
            line,
            column: columnInLines(lines, line, token),
          });
          expect(result.status).toBe("ok");
          if (result.status !== "ok") throw new Error("Expected qualified JVM declaration");
          expect(result.definition.file).toBe(files[target]);
          expect(result.definition.localName).toBe(expected);
        }
        if (row.language === "java") {
          const result = await goToDefinition(index, {
            file: files[row.consumer]!,
            line: 9,
            column: lines[8]!.lastIndexOf("Widget") + 1,
          });
          expect(result.status).toBe("ok");
          if (result.status === "ok") expect(result.definition.file).toBe(files[row.other]);
        }
        if (row.language === "kotlin") {
          const result = await goToDefinition(index, {
            file: files[row.consumer]!,
            line: 11,
            column: columnInLines(lines, 11, "Widget"),
          });
          expect(result.status).toBe("ok");
          if (result.status !== "ok") throw new Error("Expected the receiver's method");
          expect(result.definition.file).toBe(files[row.consumer]);
          expect(result.definition.range.start.line).toBe(13);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );
});

it.each(JVM_VALUE_SHADOW_CASES)("resolves $language qualified types past value bindings", async (row) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-jvm-value-shadow-goto-"));
  try {
    const files = await writeFixtureFiles(root, row.sources);
    const index = await createTestIndexFromFiles(root, Object.values(files));
    const sources: Readonly<Record<string, string>> = row.sources;
    const line = sources[row.consumer]!.split("\n")[1]!;
    const columns = [line.indexOf("Widget") + 1];
    if (row.language === "java") columns.push(line.lastIndexOf("Widget") + 1);
    for (const column of columns) {
      const result = await goToDefinition(index, { file: files[row.consumer]!, line: 2, column });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected qualified type");
      expect(result.definition.file).toBe(files[row.target]);
      expect(result.definition.file).not.toBe(files[row.decoy]);
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

it.each(JVM_VALUE_SHADOW_CASES)("resolves $language qualified types past local values", async (row) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-jvm-local-shadow-goto-"));
  try {
    const consumer =
      row.language === "java"
        ? "package app;\nclass Use { void f() { int p = 0; p.Widget x = new p.Widget(); } }\n"
        : "package app\nfun f() { val p = 0; val x: p.Widget? = null }\n";
    const files = await writeFixtureFiles(root, { ...row.sources, [row.consumer]: consumer });
    const index = await createTestIndexFromFiles(root, Object.values(files));
    const line = consumer.split("\n")[1]!;
    const columns = [line.indexOf("Widget") + 1];
    if (row.language === "java") columns.push(line.lastIndexOf("Widget") + 1);
    for (const column of columns) {
      const result = await goToDefinition(index, { file: files[row.consumer]!, line: 2, column });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected qualified type");
      expect(result.definition.file).toBe(files[row.target]);
      expect(result.definition.file).not.toBe(files[row.decoy]);
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

it.each([
  {
    language: "java",
    owner: "lib/Owner.java",
    consumer: "app/Use.java",
    sources: {
      "lib/Owner.java": "package lib;\npublic class Owner { public static class Inner {} }\n",
      "Owner/Inner.java": "package Owner;\npublic class Inner {}\n",
      "app/Use.java": "package app;\nimport lib.Owner;\nclass Use { void f(int Owner) { Owner.Inner x = null; } }\n",
    },
  },
  {
    language: "kotlin",
    owner: "lib/Owner.kt",
    consumer: "app/Use.kt",
    sources: {
      "lib/Owner.kt": "package lib\nclass Owner { class Inner }\n",
      "Owner/Inner.kt": "package Owner\nclass Inner\n",
      "app/Use.kt": "package app\nimport lib.Owner\nfun f(Owner: Int) { val x: Owner.Inner? = null }\n",
    },
  },
])("prefers an imported $language type owner over a value and package", async (row) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-jvm-type-owner-shadow-"));
  try {
    const files = await writeFixtureFiles(root, row.sources);
    const index = await createTestIndexFromFiles(root, Object.values(files));
    const sources: Readonly<Record<string, string>> = row.sources;
    const line = sources[row.consumer]!.split("\n")[2]!;
    const result = await goToDefinition(index, {
      file: files[row.consumer]!,
      line: 3,
      column: line.indexOf("Inner") + 1,
    });
    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("Expected nested type");
    expect(result.definition.file).toBe(files[row.owner]);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
describe("Go to Definition: C# qualified receiver types", () => {
  it.each(CSHARP_QUALIFIED_RECEIVER_TYPES)("resolves %s receiver types without decoys", async (type) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-qualified-receiver-goto-"));
    try {
      const fixture = csharpQualifiedReceiverFixture(type);
      const files = await writeFixtureFiles(root, fixture.files);
      const index = await createTestIndexFromFiles(root, Object.values(files));
      for (const line of [...fixture.calls, fixture.decoyCall]) {
        await testGoToDefinition(
          index,
          files["Use.cs"]!,
          line,
          columnInLines(fixture.lines, line, "Run"),
          files[line === fixture.decoyCall ? "Other.cs" : "Value.cs"]!,
          1,
        );
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each(CSHARP_NEARER_RECEIVER_CASES)("retains the $scope root of $root receivers", async ({ root, scope }) => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-nearer-receiver-goto-"));
    try {
      const fixture = csharpNearerReceiverFixture(root, scope);
      const files = await writeFixtureFiles(dir, fixture.files);
      const index = await createTestIndexFromFiles(dir, Object.values(files));
      for (const line of [...fixture.calls, fixture.globalCall]) {
        const target = line === fixture.globalCall ? "Global.cs" : fixture.target;
        const result = await goToDefinition(index, {
          file: files["Use.cs"]!,
          line,
          column: columnInLines(fixture.lines, line, "Run"),
        });
        expect(result.status).toBe(target ? "ok" : "not_found");
        if (target && result.status === "ok") expect(result.definition.file).toBe(files[target]);
      }
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
describe("Go to Definition: C# lowercase and keyword-verbatim aliases", () => {
  it.each(CSHARP_ALIAS_CALL_SPELLINGS)("keeps %s alias and value calls on their own target", async (alias) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-lowercase-alias-goto-"));
    try {
      const fixture = csharpAliasCallFixture(alias);
      const files = await writeFixtureFiles(root, fixture.files);
      const index = await createTestIndexFromFiles(root, Object.values(files));
      for (const site of fixture.sites) {
        await testGoToDefinition(
          index,
          files["Use.cs"]!,
          site.line,
          columnInLines(fixture.lines, site.line, "Run"),
          files[site.target]!,
          1,
        );
      }
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it.each(CSHARP_GENERIC_ALIAS_CASES)(
    "does not bind $scope parameter $parameter to alias $alias",
    async ({ alias, parameter, scope }) => {
      const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-csharp-generic-alias-goto-"));
      try {
        const fixture = csharpGenericAliasReceiverFixture(alias, parameter, scope);
        const files = await writeFixtureFiles(root, fixture.files);
        const index = await createTestIndexFromFiles(root, Object.values(files));
        for (const line of [...fixture.shadowedCalls, fixture.restoredCall]) {
          const result = await goToDefinition(index, {
            file: files["Use.cs"]!,
            line,
            column: columnInLines(fixture.lines, line, "Run"),
          });
          expect(result.status).toBe(line === fixture.restoredCall ? "ok" : "not_found");
          if (result.status === "ok") expect(result.definition.file).toBe(files["Target.cs"]);
        }
      } finally {
        await fsp.rm(root, { recursive: true, force: true });
      }
    },
  );
});
describe("PHP path-fallback import navigation", () => {
  for (const mapping of PHP_PATH_MAPPINGS) {
    it.each(PHP_PATH_IMPORT_FORMS.filter((form) => form.name === form.role))(
      `does not navigate a renamed $name through a ${mapping} filename`,
      async (form) => {
        const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-php-path-goto-"));
        try {
          const fixture = phpPathFallbackFixture(mapping, form);
          const files = await writeFixtureFiles(root, { ...fixture.files, [fixture.owner]: fixture.missingSource });
          const consumer = files["Use.php"]!;
          const query = { file: consumer, line: 4, column: columnInLines(fixture.lines, 4, "Gadget") };
          const missing = await createTestIndexFromFiles(root, Object.values(files));
          expect((await goToDefinition(missing, query)).status).toBe("not_found");
          expect(missing.byFile.get(fileIdentityKey(consumer))?.imports[0]?.resolved).toEqual({
            external: "App\\Gadget",
          });
          await fsp.writeFile(files[fixture.owner]!, fixture.ownerSource, "utf8");
          const restored = await createTestIndexFromFiles(root, Object.values(files));
          const result = await goToDefinition(restored, query);
          expect(result.status).toBe("ok");
          if (result.status !== "ok") throw new Error("Expected restored qualified PHP import");
          expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(files[fixture.owner]!));
          expect(result.definition.range.start.line).toBe(3);
          expect(fileIdentityKey(result.definition.file)).not.toBe(fileIdentityKey(files["Decoy.php"]!));
        } finally {
          await fsp.rm(root, { recursive: true, force: true });
        }
      },
    );
  }
});

import { INTERFACE_MEMBER_FIXTURES, expectInterfaceMemberGoto } from "./helpers/interface-member-fixture.js";

describe("members inherited through a child interface", () => {
  it.each(INTERFACE_MEMBER_FIXTURES)(
    "resolves a $language member declared in the parent interface from a child-interface receiver",
    async (fixture) => {
      await expectInterfaceMemberGoto(fixture);
    },
  );
});

describe("Kotlin super calls through a class with only secondary constructors", () => {
  it("resolves super.run() in go-to-definition and the detailed graph, never reaching a same-named decoy base", async () => {
    await expectKotlinSecondaryConstructorSuperCalls();
  });
});

describe("Python packaged source roots", () => {
  it("navigates a package re-export and a dotted import, but not an independent project's dependency", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-src-goto-"));
    try {
      await writeFixtureFiles(root, { ...PYTHON_SRC_LAYOUT_FILES, ...PYTHON_SRC_INSIDE_FILES });
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const site of [PYTHON_SRC_USE, PYTHON_SRC_DIRECT, ...PYTHON_SRC_INSIDE_USES]) {
        const result = await goToDefinition(index, await requestAt(root, site));
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error(`Missing ${site.token}`);
        expect(result.definition).toMatchObject({ localName: "invoke", range: { start: { line: 1, column: 5 } } });
        expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(path.join(root, "src/widget/core.py")));
      }
      expect((await goToDefinition(index, await requestAt(root, PYTHON_SRC_NESTED))).status).toBe("ok");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("prefers a packaged child over a sibling module but does not enter a nested project", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-python-src-child-"));
    try {
      await writeFixtureFiles(root, PYTHON_SRC_CHILD_FILES);
      const before = await buildProjectIndex(root, { cache: "off" });
      for (const site of PYTHON_SRC_CHILD_USES) {
        const result = await goToDefinition(before, await requestAt(root, site));
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Missing packaged child");
        expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(path.join(root, PYTHON_SRC_CHILD)));
      }
      await writeFixtureFiles(root, PYTHON_SRC_CHILD_BOUNDARY);
      const after = await buildProjectIndex(root, { cache: "off" });
      for (const site of PYTHON_SRC_CHILD_USES) {
        expect((await goToDefinition(after, await requestAt(root, site))).status).toBe("ok");
      }
      expect((await goToDefinition(after, await requestAt(root, PYTHON_SRC_USE))).status).toBe("ok");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("qualified reopening and dotted import binding navigation", () => {
  it("uses the positioned Python binding and Ruby reopened root, not their decoys", async () => {
    const ruby = QUALIFIED_BASE_FIXTURES.find((fixture) => fixture.language === "Ruby");
    if (!ruby) throw new Error("Missing Ruby qualified base fixture");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-qualified-binding-goto-"));
    try {
      await writeFixtureFiles(root, PYTHON_DOTTED_IMPORT_FILES);
      await writeFixtureFiles(root, ruby.files);
      const index = await buildProjectIndex(root, { cache: "off" });
      for (const [files, site, expected] of [
        [PYTHON_DOTTED_IMPORT_FILES, { file: "use_rebound.py", marker: "identify()" }, "other/__init__.py"],
        [PYTHON_DOTTED_IMPORT_FILES, { file: "use_rebound.py", marker: "helper()", occurrence: 0 }, "other/sub.py"],
        [
          PYTHON_DOTTED_IMPORT_FILES,
          { file: "use_self/selfimp.py", marker: "target()", occurrence: 1 },
          "use_self/selfimp.py",
        ],
        [
          PYTHON_DOTTED_IMPORT_FILES,
          { file: "use_self/selfimp.py", marker: "target()", occurrence: 2 },
          "use_self/selfimp.py",
        ],
        [ruby.files, { file: "reopen_use.rb", marker: "Lib::Base", offset: 5 }, "reopen_real.rb"],
        [ruby.files, { file: "reopen_lexical_use.rb", marker: "Lib::Base", offset: 5 }, "reopen_lexical_defs.rb"],
        [ruby.files, { file: "child.rb", marker: "Parent" }, "parent.rb"],
        [ruby.files, { file: "child.rb", marker: "Parent", occurrence: 1 }, "global.rb"],
      ] as const) {
        const result = await goToDefinition(index, {
          file: path.join(root, site.file),
          ...positionOf(files, site),
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error(`Missing target for ${site.file}`);
        expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(path.join(root, expected)));
      }
      const shadowed = { file: "use_function_rebind.py", marker: "helper()", occurrence: 1 };
      const result = await goToDefinition(index, {
        file: path.join(root, shadowed.file),
        ...positionOf(PYTHON_DOTTED_IMPORT_FILES, shadowed),
      });
      expect(result.status).toBe("not_found");
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

it("resolves C# global usings from other files and project items before same-named decoys", async () => {
  await withCsharpGlobalUsingFixture(async ({ root, files }) => {
    await expectCsharpGlobalUsingNavigation(await buildProjectIndex(root, { cache: "off" }), files);
  });
});

import { expectPhpTraitCompositionGoto, withPhpTraitComposition } from "./helpers/php-trait-composition-fixture.js";

it("retains unadapted PHP trait members and blocks adapted inherited decoys after cache reload", async () => {
  await withPhpTraitComposition(async (index, files) => {
    await expectPhpTraitCompositionGoto(index, files);
  });
});

describe("Swift contextual navigation", () => {
  it("selects enum cases and callable labels through their declared types", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-swift-accuracy-goto-"));
    try {
      const paths = await writeFixtureFiles(root, SWIFT_ACCURACY_SOURCES);
      await expectSwiftAccuracyGoto(await buildProjectIndex(root, { cache: "off" }), paths);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
  it("resolves a protocol property requirement and its witness through their own receivers, never a decoy's", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-swift-requirement-goto-"));
    try {
      const paths = await writeFixtureFiles(root, SWIFT_REQUIREMENT_SOURCES);
      await expectSwiftRequirementGoto(await buildProjectIndex(root, { cache: "off" }), paths);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Ruby member names, generated accessors, and writer calls", () => {
  it("resolves ? and ! names, attr_* accessors, and writer calls without choosing a same-named decoy", async () => {
    useTypeScriptEngine("a Ruby name that a word makes");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ruby-members-goto-"));
    try {
      const paths = await writeFixtureFiles(root, RUBY_MEMBER_SOURCES);
      const index = await createTestIndexFromFiles(root, Object.values(paths));
      await expectRubyMemberGoto(index, paths);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Ruby generated methods outside their own class", () => {
  it("names a generated method only inside its owner's instance methods, reads wrapped attr macros and nested calls, and keeps decoy classes and scope gates apart", async () => {
    useTypeScriptEngine("a Ruby call on a known value");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ruby-scope-goto-"));
    try {
      const paths = await writeFixtureFiles(root, RUBY_SCOPE_SOURCES);
      const index = await createTestIndexFromFiles(root, Object.values(paths));
      await expectRubyScopeGoto(index, paths);
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });
});
