import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildSymbolGraphDetailed } from "../../src/graphs/symbol-graph-detailed.js";
import { buildSymbolGraph, defNodeId } from "../../src/graphs/symbol-graph.js";
import {
  type BuildReport,
  buildProjectIndex,
  buildProjectIndexIncremental,
  collectLocalsAndExportsFromSource,
  findReferences,
  goToDefinition,
  parseFile,
} from "../../src/index.js";
import { findCallHierarchy } from "../../src/indexer/call-hierarchy.js";
import { findReferencesById, goToDefinitionById, listSymbols } from "../../src/indexer/symbols.js";
import { findImplementations } from "../../src/indexer/type-hierarchy.js";
import { fileIdentityKey, normalizePath } from "../../src/util/paths.js";
import { createTestIndexFromFiles } from "../test-utils.js";
import { columnOf, writeFixtureFiles } from "./callable-consumer-fixtures.js";
import { runLanguageTests } from "./runner.js";
import type { LanguageTestDefinition } from "./types.js";
import { expectUnicodeSymbolRangeIdentity } from "./unicode-symbol-range.js";
import { expectReferenceDoubt } from "../helpers/coverage-witness.js";
import { engineChoice } from "../../src/engine/choice.js";
import { byEngine, useTypeScriptEngine } from "../helpers/engine.js";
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
import {
  PHP_PATH_IMPORT_FORMS,
  PHP_PATH_MAPPINGS,
  phpPathFallbackFixture,
  PHP_INCOMPLETE_DECLARATION_SOURCES,
} from "../helpers/php-path-fallback-fixture.js";
import { DEFAULT_NATIVE_SOURCE_MAX_BYTES } from "../../src/native/source-limits.js";
import {
  __resetNativeTreeSitterBindingForTests,
  __setNativeTreeSitterBindingForTests,
} from "../../src/native/tree-sitter-native.js";
import { loadBinding } from "../../src/native/runtime.js";
import { collectPhpModuleImportNames, phpNamespaceSymbolIndexFor } from "../../src/indexer/php-namespace-symbols.js";
import * as phpNavigation from "../../src/indexer/navigation-php.js";
import { clearMemoryCache, closeDiskCacheDatabase } from "../../src/indexer/build-cache.js";
import type { ProjectIndex } from "../../src/indexer/types.js";
import {
  PHP_COMPETING_CONSTANT_FILES,
  PHP_CONSTANT_FILES,
  expectPhpCompetingConstants,
  expectPhpConstantGoto,
  expectPhpConstantReferences,
} from "../helpers/php-constant-fixture.js";
import { workspaceSymbols } from "../../src/indexer/workspace-symbols.js";
import {
  expectPhpTraitCompositionGoto,
  expectPhpTraitCompositionReferences,
  expectPhpTraitCompositionGraph,
  withPhpTraitComposition,
} from "../helpers/php-trait-composition-fixture.js";
import {
  PHP_NESTED_TRAIT_PROJECT,
  PHP_UNPROVEN_TRAIT_PROJECT,
  expectPhpNestedTraitGoto,
  expectPhpNestedTraitGraph,
  expectPhpNestedTraitReferences,
  withPhpNestedTraitProject,
} from "../helpers/php-nested-trait-fixture.js";
import { withPhpFiles } from "../helpers/php-project-fixture.js";
import { recordFileProbes } from "../helpers/file-probes.js";
import {
  expectPhpNestedManifestGoto,
  expectPhpNestedManifestGraph,
  expectPhpNestedManifestReferences,
  expectPhpNestedManifestRenames,
  PHP_NESTED_MANIFEST_FILES,
  phpEdgesFrom,
  phpGotoAnswer,
  type PhpReferencesAnswer,
  phpReferencesAnswer,
  type PhpRenameAnswer,
  phpRenameAnswer,
} from "../helpers/php-composer-scope-fixture.js";
import {
  expectPhpInheritedImplementationGoto,
  expectPhpInheritedImplementationReferences,
  expectPhpInheritedImplementationRenames,
  PHP_INHERITED_IMPLEMENTATION_VARIANTS,
  phpInheritedImplementationSources,
} from "../helpers/php-inherited-implementation-fixture.js";
import {
  expectPhpQualifiedGoto,
  expectPhpQualifiedGraphs,
  expectPhpQualifiedReferences,
  expectPhpQualifiedRenames,
  expectPhpUnindexedRootedExceptionGoto,
  expectPhpUnindexedRootedExceptionGraph,
  expectPhpUnindexedRootedExceptionReferences,
  PHP_QUALIFIED_NAME_CASES,
  PHP_QUALIFIED_NAME_FILES,
} from "../helpers/php-qualified-name-fixture.js";
import { phpCells } from "../call-form-matrix/languages/php.js";
import type { TokenAddress } from "../call-form-matrix/types.js";
import {
  assertConsumerAgreement,
  buildConsumerAgreementFixture,
  disposeConsumerAgreementFixture,
} from "../helpers/consumer-agreement.js";
import {
  expectKeywordArgumentConsumers,
  KEYWORD_ARGUMENT_FIXTURES,
  withKeywordArgumentProject,
} from "../helpers/keyword-argument-fixture.js";
import { WARM_BUILDS, probeAnswers, snapshotOf, warmMatchingCold, writeFiles } from "../helpers/warm-builds.js";

type GraphEdges = NonNullable<NonNullable<LanguageTestDefinition["parity"]>["exact"]["dependencyGraph"]>;

const definition: LanguageTestDefinition = {
  id: "php",
  samples: [
    {
      name: "chunks PHP structures",
      sourceFile: "php.sample.php",
      exactChunks: [
        { type: "misc", kind: "code", startLine: 1, endLine: 2 },
        { type: "namespace", kind: "module", name: "App\\Core", startLine: 3, endLine: 4 },
        { type: "const", kind: "variable", name: "APP_MODE", startLine: 5, endLine: 6 },
        { type: "enum", kind: "enum", name: "AppMode", startLine: 7, endLine: 12 },
        { type: "class", kind: "class", name: "UtilityClass", startLine: 13, endLine: 20 },
        { type: "method", kind: "method", name: "run", startLine: 15, endLine: 20 },
        { type: "function", kind: "function", name: "helper_function", startLine: 21, endLine: 24 },
      ],
    },
  ],
  parity: {
    sampleDir: "php",
    exact: {
      dependencyGraph: [
        { from: "main.php", to: { type: "file", path: "utils.php" } },
        { from: "main.php", to: { type: "file", path: "helpers.php" } },
        { from: "dir-include-consumer.php", to: { type: "file", path: "helpers.php" } },
        { from: "grouped-consumer.php", to: { type: "file", path: "helpers.php" } },
        { from: "grouped-consumer.php", to: { type: "file", path: "partials/shared.php" } },
        {
          from: "grouped-consumer.php",
          to: { type: "file", path: "src/Support/Toolbox.php" },
        },
        {
          from: "grouped-consumer.php",
          to: { type: "file", path: "src/Support/support_helper.php" },
        },
        {
          from: "grouped-consumer.php",
          to: { type: "file", path: "src/Support/DEFAULT_NAME.php" },
        },
        {
          from: "composer-consumer.php",
          to: { type: "file", path: "src/Domain/Service.php" },
        },
        {
          from: "composer-qualified-consumer.php",
          to: { type: "file", path: "src/Domain/Service.php" },
        },
        {
          from: "composer-static-qualified-consumer.php",
          to: { type: "file", path: "src/Domain/Service.php" },
        },
        {
          from: "composer-static-constant-consumer.php",
          to: { type: "file", path: "src/Domain/Service.php" },
        },
        {
          from: "composer-static-property-consumer.php",
          to: { type: "file", path: "src/Domain/Service.php" },
        },
        {
          from: "composer-type-qualified-consumer.php",
          to: { type: "file", path: "src/Domain/Service.php" },
        },
        {
          from: "composer-psr0-consumer.php",
          to: { type: "file", path: "legacy/Tools/Box.php" },
        },
        {
          from: "composer-dev-psr4-consumer.php",
          to: { type: "file", path: "dev-src/Tool.php" },
        },
        {
          from: "composer-dev-psr0-consumer.php",
          to: { type: "file", path: "dev-legacy/Tools/Box.php" },
        },
        {
          from: "composer-classmap-consumer.php",
          to: { type: "file", path: "classmap/Specific.php" },
        },
        {
          from: "composer-dev-classmap-consumer.php",
          to: { type: "file", path: "dev-classmap/DevSpecific.php" },
        },
        {
          from: "composer-excluded-psr4-consumer.php",
          to: { type: "file", path: "classmap/Excluded/PsrMapped.php" },
        },
        {
          from: "composer-excluded-psr4-consumer.php",
          to: { type: "file", path: "classmap/Excluded/psr_helper.php" },
        },
        {
          from: "composer-excluded-classmap-consumer.php",
          to: { type: "external", name: "ClassMap\\Excluded\\Hidden" },
        },
        // `main.php` includes the file that declares both, and Composer loads the files with the helpers.
        ...byEngine<GraphEdges>(
          "the file where a PHP class should be",
          [
            { from: "main.php", to: { type: "external", name: "App\\Utils\\UtilityClass" } },
            { from: "main.php", to: { type: "external", name: "App\\Utils\\helper_function" } },
          ],
          [
            { from: "main.php", to: { type: "file", path: "utils.php" } },
            { from: "main.php", to: { type: "file", path: "utils.php" } },
            { from: "composer-files-consumer.php", to: { type: "file", path: "autoload/global_helper.php" } },
            { from: "composer-files-consumer.php", to: { type: "file", path: "autoload/dev_helper.php" } },
            {
              from: "composer-excluded-files-consumer.php",
              to: { type: "file", path: "classmap/Excluded/excluded_helper.php" },
            },
          ],
        ),
        {
          from: "function-import-consumer.php",
          to: { type: "file", path: "src/Collision/ThingFunction.php" },
        },
        {
          from: "bracketed-consumer.php",
          to: { type: "file", path: "multi-namespace/Library.php" },
        },
        {
          from: "bracketed-qualified-consumer.php",
          to: { type: "file", path: "multi-namespace/Library.php" },
        },
        {
          from: "src/Collision/unicode_consumer.php",
          to: { type: "file", path: "src/Collision/unicode_def.php" },
        },
      ],
      references: [
        {
          name: "find references for PHP helper class",
          file: "utils.php",
          line: 5,
          column: 7,
          references: [
            { file: "utils.php", line: 5 },
            { file: "main.php", line: 6 },
            { file: "main.php", line: 10 },
            ...byEngine(
              "a PHP class by `self`",
              [],
              [
                { file: "utils.php", line: 7 },
                { file: "utils.php", line: 9 },
              ],
            ),
          ],
        },
        {
          name: "find references for PHP grouped use class alias",
          file: "src/Support/Toolbox.php",
          line: 5,
          column: 7,
          references: [
            { file: "src/Support/Toolbox.php", line: 5 },
            { file: "grouped-consumer.php", line: 6 },
            { file: "grouped-consumer.php", line: 8 },
            ...byEngine(
              "a PHP class by `self`",
              [],
              [
                { file: "src/Support/Toolbox.php", line: 7 },
                { file: "src/Support/Toolbox.php", line: 9 },
              ],
            ),
          ],
        },
        {
          name: "find references for PHP grouped use function import",
          file: "src/Support/support_helper.php",
          line: 5,
          column: 10,
          references: [
            { file: "src/Support/support_helper.php", line: 5 },
            { file: "grouped-consumer.php", line: 6 },
            { file: "grouped-consumer.php", line: 9 },
          ],
        },
        {
          name: "find references for PHP function imports with colliding class names",
          file: "src/Collision/ThingFunction.php",
          line: 5,
          column: 10,
          references: [
            { file: "src/Collision/ThingFunction.php", line: 5 },
            { file: "function-import-consumer.php", line: 3 },
            { file: "function-import-consumer.php", line: 5 },
          ],
        },
        {
          name: "find references for Composer-mapped fully-qualified PHP classes",
          file: "src/Domain/Service.php",
          line: 5,
          column: 7,
          references: [
            { file: "src/Domain/Service.php", line: 5 },
            { file: "composer-consumer.php", line: 3 },
            { file: "composer-consumer.php", line: 5 },
            { file: "composer-qualified-consumer.php", line: 3 },
            { file: "composer-static-qualified-consumer.php", line: 3 },
            { file: "composer-static-constant-consumer.php", line: 3 },
            { file: "composer-static-property-consumer.php", line: 3 },
            { file: "composer-type-qualified-consumer.php", line: 3 },
            ...byEngine(
              "a PHP class by `self`",
              [],
              [
                { file: "src/Domain/Service.php", line: 11 },
                { file: "src/Domain/Service.php", line: 13 },
                { file: "src/Domain/Service.php", line: 16 },
                { file: "src/Domain/Service.php", line: 23 },
              ],
            ),
          ],
        },
        {
          name: "find references for Composer PSR-0 classes",
          file: "legacy/Tools/Box.php",
          line: 5,
          column: 7,
          references: [
            { file: "legacy/Tools/Box.php", line: 5 },
            ...byEngine(
              "a PHP class beside the place of the autoloader",
              [
                { file: "composer-psr0-consumer.php", line: 3 },
                { file: "composer-psr0-consumer.php", line: 5 },
              ],
              [],
            ),
          ],
        },
        {
          name: "find references for Composer autoload-dev PSR-4 classes",
          file: "dev-src/Tool.php",
          line: 5,
          column: 7,
          references: [
            { file: "dev-src/Tool.php", line: 5 },
            { file: "composer-dev-psr4-consumer.php", line: 3 },
            { file: "composer-dev-psr4-consumer.php", line: 5 },
          ],
        },
        {
          name: "find references for Composer autoload-dev PSR-0 classes",
          file: "dev-legacy/Tools/Box.php",
          line: 5,
          column: 7,
          references: [
            { file: "dev-legacy/Tools/Box.php", line: 5 },
            ...byEngine(
              "a PHP class beside the place of the autoloader",
              [
                { file: "composer-dev-psr0-consumer.php", line: 3 },
                { file: "composer-dev-psr0-consumer.php", line: 5 },
              ],
              [],
            ),
          ],
        },
        {
          name: "find references for Composer classmap classes",
          file: "classmap/Specific.php",
          line: 5,
          column: 7,
          references: [
            { file: "classmap/Specific.php", line: 5 },
            { file: "composer-classmap-consumer.php", line: 3 },
            { file: "composer-classmap-consumer.php", line: 5 },
          ],
        },
        {
          name: "find references for Composer autoload-dev classmap classes",
          file: "dev-classmap/DevSpecific.php",
          line: 5,
          column: 7,
          references: [
            { file: "dev-classmap/DevSpecific.php", line: 5 },
            { file: "composer-dev-classmap-consumer.php", line: 3 },
            { file: "composer-dev-classmap-consumer.php", line: 5 },
          ],
        },
        {
          name: "find references for PSR-4 classes inside Composer excluded classmap paths",
          file: "classmap/Excluded/PsrMapped.php",
          line: 5,
          column: 7,
          references: [
            { file: "classmap/Excluded/PsrMapped.php", line: 5 },
            { file: "composer-excluded-psr4-consumer.php", line: 3 },
            { file: "composer-excluded-psr4-consumer.php", line: 6 },
          ],
        },
        {
          name: "find references for PSR-4 functions inside Composer excluded classmap paths",
          file: "classmap/Excluded/psr_helper.php",
          line: 5,
          column: 10,
          references: [
            { file: "classmap/Excluded/psr_helper.php", line: 5 },
            { file: "composer-excluded-psr4-consumer.php", line: 4 },
            { file: "composer-excluded-psr4-consumer.php", line: 7 },
          ],
        },
        {
          name: "find references for Composer files autoload functions",
          file: "autoload/global_helper.php",
          line: 3,
          column: 10,
          references: [
            { file: "autoload/global_helper.php", line: 3 },
            { file: "composer-files-consumer.php", line: 3 },
          ],
        },
        {
          name: "find references for Composer autoload-dev files functions",
          file: "autoload/dev_helper.php",
          line: 3,
          column: 10,
          references: [
            { file: "autoload/dev_helper.php", line: 3 },
            { file: "composer-files-consumer.php", line: 4 },
          ],
        },
        {
          name: "find references for Composer files inside excluded classmap paths",
          file: "classmap/Excluded/excluded_helper.php",
          line: 3,
          column: 10,
          references: [
            { file: "classmap/Excluded/excluded_helper.php", line: 3 },
            { file: "composer-excluded-files-consumer.php", line: 3 },
          ],
        },
        {
          name: "find references for PHP classes from bracketed namespace blocks",
          file: "multi-namespace/Library.php",
          line: 8,
          column: 11,
          references: [
            { file: "multi-namespace/Library.php", line: 8 },
            { file: "bracketed-consumer.php", line: 3 },
            { file: "bracketed-consumer.php", line: 5 },
            { file: "bracketed-qualified-consumer.php", line: 3 },
          ],
        },
      ],
      symbols: [
        {
          file: "utils.php",
          symbols: [
            { name: "UtilityClass", kind: "class" },
            { name: "create", kind: "function" },
            { name: "UtilityMode", kind: "type" },
            { name: "Fast", kind: "variable" },
            { name: "Slow", kind: "variable" },
            { name: "helper_function", kind: "function" },
          ],
        },
        {
          file: "src/Domain/Service.php",
          symbols: [
            { name: "Service", kind: "class" },
            { name: "NAME", kind: "variable" },
            { name: "$shared", kind: "variable" },
            { name: "make", kind: "function" },
            { name: "fromQualified", kind: "function" },
            { name: "run", kind: "function" },
          ],
        },
        {
          file: "src/Support/Toolbox.php",
          symbols: [
            { name: "Toolbox", kind: "class" },
            { name: "make", kind: "function" },
          ],
        },
        {
          file: "src/Support/support_helper.php",
          symbols: [
            { name: "support_helper", kind: "function" },
            ...byEngine("a PHP variable", [], [{ name: "$name", kind: "variable" }]),
          ],
        },
        { file: "src/Support/DEFAULT_NAME.php", symbols: [{ name: "DEFAULT_NAME", kind: "variable" }] },
        { file: "src/Collision/Thing.php", symbols: [{ name: "Thing", kind: "class" }] },
        { file: "src/Collision/ThingFunction.php", symbols: [{ name: "Thing", kind: "function" }] },
        { file: "legacy/Tools/Box.php", symbols: [{ name: "Tools_Box", kind: "class" }] },
        { file: "dev-src/Tool.php", symbols: [{ name: "Tool", kind: "class" }] },
        { file: "dev-legacy/Tools/Box.php", symbols: [{ name: "Tools_Box", kind: "class" }] },
        { file: "classmap/Specific.php", symbols: [{ name: "Specific", kind: "class" }] },
        { file: "dev-classmap/DevSpecific.php", symbols: [{ name: "DevSpecific", kind: "class" }] },
        { file: "classmap/Excluded/PsrMapped.php", symbols: [{ name: "PsrMapped", kind: "class" }] },
        { file: "classmap/Excluded/psr_helper.php", symbols: [{ name: "psr_helper", kind: "function" }] },
        { file: "autoload/global_helper.php", symbols: [{ name: "global_helper", kind: "function" }] },
        { file: "autoload/dev_helper.php", symbols: [{ name: "dev_helper", kind: "function" }] },
        {
          file: "classmap/Excluded/excluded_helper.php",
          symbols: [{ name: "excluded_helper", kind: "function" }],
        },
        {
          file: "multi-namespace/Library.php",
          symbols: [
            { name: "FirstService", kind: "class" },
            { name: "SecondService", kind: "class" },
          ],
        },
        {
          file: "EnumImplementation.php",
          symbols: [
            { name: "EnumContract", kind: "interface" },
            { name: "label", kind: "function" },
            { name: "EnumStatus", kind: "type" },
            { name: "Ready", kind: "variable" },
            { name: "label", kind: "function" },
          ],
        },
        {
          file: "properties.php",
          symbols: [
            { name: "PropertyHolder", kind: "class" },
            { name: "$count", kind: "variable" },
            { name: "$label", kind: "variable" },
            { name: "$shared", kind: "variable" },
            { name: "read", kind: "function" },
          ],
        },
      ],
    },
    absentDependencyGraph: [
      {
        from: "composer-excluded-classmap-consumer.php",
        to: { type: "file", path: "classmap/Excluded/Hidden.php" },
      },
    ],
    goToDefinition: [
      {
        name: "go to definition resolves PHP use-imported class",
        file: "main.php",
        line: 10,
        column: 12,
        expectedDefinition: { file: "utils.php", line: 5 },
      },
      {
        name: "go to definition resolves PHP grouped use alias",
        file: "grouped-consumer.php",
        line: 8,
        column: 10,
        expectedDefinition: { file: "src/Support/Toolbox.php", line: 5 },
      },
      {
        name: "go to definition resolves PHP grouped function import",
        file: "grouped-consumer.php",
        line: 9,
        column: 12,
        expectedDefinition: { file: "src/Support/support_helper.php", line: 5 },
      },
      {
        name: "go to definition resolves Composer-mapped class",
        file: "composer-consumer.php",
        line: 5,
        column: 16,
        expectedDefinition: { file: "src/Domain/Service.php", line: 5 },
      },
      {
        name: "go to definition resolves PHP __DIR__ includes",
        file: "dir-include-consumer.php",
        line: 5,
        column: 6,
        expectedDefinition: { file: "helpers.php", line: 3 },
      },
      {
        name: "go to definition resolves Composer-mapped fully-qualified PHP classes",
        file: "composer-qualified-consumer.php",
        line: 3,
        column: 27,
        expectedDefinition: { file: "src/Domain/Service.php", line: 5 },
      },
      {
        name: "go to definition resolves Composer-mapped fully-qualified PHP static class references",
        file: "composer-static-qualified-consumer.php",
        line: 3,
        column: 23,
        expectedDefinition: { file: "src/Domain/Service.php", line: 5 },
      },
      {
        name: "go to definition resolves Composer-mapped fully-qualified PHP static constant references",
        file: "composer-static-constant-consumer.php",
        line: 3,
        column: 23,
        expectedDefinition: { file: "src/Domain/Service.php", line: 5 },
      },
      {
        name: "go to definition resolves the Composer-mapped class used for static property access",
        file: "composer-static-property-consumer.php",
        line: 3,
        column: 25,
        expectedDefinition: { file: "src/Domain/Service.php", line: 5 },
      },
      {
        name: "go to definition resolves typed PHP properties",
        file: "properties.php",
        line: 11,
        column: 23,
        expectedDefinition: { file: "properties.php", line: 5 },
      },
      {
        name: "go to definition resolves untyped PHP properties",
        file: "properties.php",
        line: 11,
        column: 38,
        expectedDefinition: { file: "properties.php", line: 6 },
      },
      {
        name: "go to definition resolves static PHP properties",
        file: "properties.php",
        line: 11,
        column: 53,
        expectedDefinition: { file: "properties.php", line: 7 },
      },
      {
        name: "go to definition resolves Composer-mapped fully-qualified PHP type references",
        file: "composer-type-qualified-consumer.php",
        line: 3,
        column: 37,
        expectedDefinition: { file: "src/Domain/Service.php", line: 5 },
      },
      {
        name: "go to definition resolves Composer PSR-0 classes",
        file: "composer-psr0-consumer.php",
        line: 5,
        column: 6,
        expectedDefinition: { file: "legacy/Tools/Box.php", line: 5 },
      },
      {
        name: "go to definition resolves Composer autoload-dev PSR-4 classes",
        file: "composer-dev-psr4-consumer.php",
        line: 5,
        column: 6,
        expectedDefinition: { file: "dev-src/Tool.php", line: 5 },
      },
      {
        name: "go to definition resolves Composer autoload-dev PSR-0 classes",
        file: "composer-dev-psr0-consumer.php",
        line: 5,
        column: 6,
        expectedDefinition: { file: "dev-legacy/Tools/Box.php", line: 5 },
      },
      {
        name: "go to definition resolves Composer classmap classes",
        file: "composer-classmap-consumer.php",
        line: 5,
        column: 6,
        expectedDefinition: { file: "classmap/Specific.php", line: 5 },
      },
      {
        name: "go to definition resolves Composer autoload-dev classmap classes",
        file: "composer-dev-classmap-consumer.php",
        line: 5,
        column: 6,
        expectedDefinition: { file: "dev-classmap/DevSpecific.php", line: 5 },
      },
      {
        name: "go to definition skips Composer excluded classmap classes",
        file: "composer-excluded-classmap-consumer.php",
        line: 5,
        column: 6,
        expectedStatus: "not_found",
      },
      {
        name: "go to definition resolves PSR-4 classes inside Composer excluded classmap paths",
        file: "composer-excluded-psr4-consumer.php",
        line: 6,
        column: 6,
        expectedDefinition: { file: "classmap/Excluded/PsrMapped.php", line: 5 },
      },
      {
        name: "go to definition resolves PSR-4 functions inside Composer excluded classmap paths",
        file: "composer-excluded-psr4-consumer.php",
        line: 7,
        column: 3,
        expectedDefinition: { file: "classmap/Excluded/psr_helper.php", line: 5 },
      },
      {
        name: "go to definition resolves Composer files autoload functions",
        file: "composer-files-consumer.php",
        line: 3,
        column: 3,
        expectedDefinition: { file: "autoload/global_helper.php", line: 3 },
      },
      {
        name: "go to definition resolves Composer autoload-dev files functions",
        file: "composer-files-consumer.php",
        line: 4,
        column: 3,
        expectedDefinition: { file: "autoload/dev_helper.php", line: 3 },
      },
      {
        name: "go to definition resolves Composer files inside excluded classmap paths",
        file: "composer-excluded-files-consumer.php",
        line: 3,
        column: 3,
        expectedDefinition: { file: "classmap/Excluded/excluded_helper.php", line: 3 },
      },
      {
        name: "go to definition respects PHP function import kind",
        file: "function-import-consumer.php",
        line: 5,
        column: 10,
        expectedDefinition: { file: "src/Collision/ThingFunction.php", line: 5 },
      },
      {
        name: "go to definition resolves PHP imports from bracketed namespace blocks",
        file: "bracketed-consumer.php",
        line: 5,
        column: 17,
        expectedDefinition: { file: "multi-namespace/Library.php", line: 8 },
      },
      {
        name: "go to definition resolves fully-qualified PHP references from later namespace blocks",
        file: "bracketed-qualified-consumer.php",
        line: 3,
        column: 29,
        expectedDefinition: { file: "multi-namespace/Library.php", line: 8 },
      },
    ],
  },
};

runLanguageTests(definition);

it("keeps PHP call and attribute argument labels out of imported constant rename edits", async () => {
  const fixture = KEYWORD_ARGUMENT_FIXTURES.php;
  await withKeywordArgumentProject(fixture, async (root) => {
    await expectKeywordArgumentConsumers(root, await buildProjectIndex(root, { cache: "off" }), fixture);
  });
});

describe("PHP-only index work", () => {
  it.each([false, true])("keeps TypeScript consumers unchanged with PHP present: %s", async (includePhp) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-language-guards-"));
    const promotionParameter = vi.spyOn(phpNavigation, "phpPropertyPromotionParameter");
    const promotedVariable = vi.spyOn(phpNavigation, "phpConstructorPromotedVariable");
    try {
      const sources: Record<string, string> = {
        "box.ts": ["export class Box {", "  run() { return this.helper(); }", "  helper() { return 1; }", "}"].join(
          "\n",
        ),
      };
      if (includePhp) {
        sources["traits.php"] = [
          "<?php",
          "trait Helper { public function WORK() { return 1; } }",
          "class Uses { use Helper; public function run() { return $this->work(); } }",
        ].join("\n");
      }
      const files = await writeFixtureFiles(root, sources);
      const index = await buildProjectIndex(root, { cache: "off", threads: 1, useNativeWorkers: false });
      const graph = await buildSymbolGraphDetailed(index);
      const tsFile = files["box.ts"]!;
      const calls = graph.edges.filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "run");
      expect(
        calls
          .filter((edge) => graph.nodes.get(edge.from)?.file === normalizePath(tsFile))
          .map((edge) => graph.nodes.get(edge.to)?.name),
      ).toEqual(["helper"]);
      const target = await goToDefinition(index, { file: tsFile, line: 2, column: 23 });
      expect(target.status).toBe("ok");
      if (target.status !== "ok") throw new Error("Expected TypeScript member target");
      expect(target.definition.range.start.line).toBe(3);
      const references = await findReferences(index, { def: target.definition });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected TypeScript member references");
      expect(references.references.some((site) => site.file === tsFile && site.range.start.line === 2)).toBe(true);
      if (includePhp) {
        // Only the older rules keep this index, and the Rust engine never asks for it.
        expect(!phpNamespaceSymbolIndexFor(index)).toBe(engineChoice().isRust);
        expect(calls.filter((edge) => graph.nodes.get(edge.to)?.name === "WORK")).toHaveLength(1);
      } else {
        expect(phpNamespaceSymbolIndexFor(index)).toBeNull();
        expect(promotionParameter).not.toHaveBeenCalled();
        expect(promotedVariable).not.toHaveBeenCalled();
      }
    } finally {
      vi.restoreAllMocks();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("PHP import symbol namespaces", () => {
  it("resolves each same-spelled alias declaration by its import role", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-alias-role-declarations-"));
    const sourceFile = path.join(root, "source.php");
    const consumerFile = path.join(root, "consumer.php");
    const source = [
      "<?php",
      "namespace App;",
      "class Service {}",
      "function helper() { return 1; }",
      "const TOKEN = 1;",
      "",
    ].join("\n");
    const consumerLines = [
      "<?php",
      "namespace Client;",
      "use App\\Service as Alias;",
      "use function App\\helper as Alias;",
      "use const App\\TOKEN as Alias;",
      "",
    ];

    try {
      await writeFile(sourceFile, source, "utf8");
      await writeFile(consumerFile, consumerLines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);

      for (const [line, expectedLine] of [
        [3, 3],
        [4, 4],
        [5, 5],
      ] as const) {
        const result = await goToDefinition(index, {
          file: consumerFile,
          line,
          column: consumerLines[line - 1]!.lastIndexOf("Alias") + 1,
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") continue;
        const declaring = byEngine("another name that a PHP clause gives", sourceFile, consumerFile);
        expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(declaring));
        expect(result.definition.range.start.line).toBe(expectedLine);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("resolves instanceof, catch, and constructor-argument aliases by PHP import role", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-alias-type-contexts-"));
    const sourceFile = path.join(root, "source.php");
    const consumerFile = path.join(root, "consumer.php");
    const source = [
      "<?php",
      "namespace App;",
      "class Service { public $field; }",
      "function helper() { return 1; }",
      "const TOKEN = 1;",
      "",
    ].join("\n");
    const consumerLines = [
      "<?php",
      "namespace Client;",
      "use App\\Service as Alias;",
      "use function App\\helper as Alias;",
      "use const App\\TOKEN as Alias;",
      "$service = new Alias();",
      "$withArg = new Alias(Alias);",
      "$is = $service instanceof Alias;",
      "try { throw $service; } catch (Alias $e) {}",
      "$value = Alias();",
      "$constant = Alias;",
      "$service->field;",
      "$service->FIELD;",
      "",
    ];

    try {
      await writeFile(sourceFile, source, "utf8");
      await writeFile(consumerFile, consumerLines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);

      const cases: Array<{ line: number; column: number; expectedLine: number }> = [
        { line: 6, column: consumerLines[5]!.indexOf("Alias") + 1, expectedLine: 3 },
        { line: 7, column: consumerLines[6]!.indexOf("Alias") + 1, expectedLine: 3 },
        { line: 7, column: consumerLines[6]!.lastIndexOf("Alias") + 1, expectedLine: 5 },
        { line: 8, column: consumerLines[7]!.indexOf("Alias") + 1, expectedLine: 3 },
        { line: 9, column: consumerLines[8]!.indexOf("Alias") + 1, expectedLine: 3 },
        { line: 10, column: consumerLines[9]!.indexOf("Alias") + 1, expectedLine: 4 },
        { line: 11, column: consumerLines[10]!.indexOf("Alias") + 1, expectedLine: 5 },
      ];
      for (const { line, column, expectedLine } of cases) {
        const result = await goToDefinition(index, { file: consumerFile, line, column });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") continue;
        expect(fileIdentityKey(result.definition.file)).toBe(fileIdentityKey(sourceFile));
        expect(result.definition.range.start.line).toBe(expectedLine);
      }

      const classRefs = await findReferences(index, {
        file: sourceFile,
        line: 3,
        column: "class Service {}".indexOf("Service") + 1,
      });
      expect(classRefs.status).toBe("ok");
      if (classRefs.status === "ok") {
        expect(
          classRefs.references.some(
            (reference) =>
              fileIdentityKey(reference.file) === fileIdentityKey(consumerFile) && reference.range.start.line === 8,
          ),
        ).toBe(true);
        expect(
          classRefs.references.some(
            (reference) =>
              fileIdentityKey(reference.file) === fileIdentityKey(consumerFile) &&
              reference.range.start.line === 7 &&
              reference.range.start.column === consumerLines[6]!.lastIndexOf("Alias") + 1,
          ),
        ).toBe(false);
      }
      const propertyRefs = await findReferences(index, {
        file: sourceFile,
        line: 3,
        column: "class Service { public $field; }".indexOf("field") + 1,
      });
      expect(propertyRefs.status).toBe("ok");
      if (propertyRefs.status !== "ok") throw new Error("Expected PHP property references");
      expect(
        propertyRefs.references
          .filter((ref) => fileIdentityKey(ref.file) === fileIdentityKey(consumerFile))
          .map((ref) => ref.range.start.line),
      ).toEqual(byEngine("a PHP call at the top of a file", [12], []));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("keeps same-spelled class, function, and constant imports distinct in lists and graphs", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-alias-role-ids-"));
    const sourceFile = path.join(root, "source.php");
    const consumerFile = path.join(root, "consumer.php");
    const source = [
      "<?php",
      "namespace App;",
      "class Service {}",
      "function Service() { return 1; }",
      "const Service = 2;",
      "",
    ].join("\n");
    const consumerLines = [
      "<?php",
      "namespace Client;",
      "use App\\Service as Alias;",
      "use function App\\Service as Alias;",
      "use const App\\Service as Alias;",
      "function caller() {",
      "    new Alias();",
      "    Alias();",
      "    return Alias;",
      "}",
      "function constantsOnly() {",
      "    return Alias;",
      "}",
      "function wrongCaseConstants() {",
      "    return ALIAS;",
      "    return aLiAs;",
      "}",
      "function typedOnly(ALIAS $a): aLiAs {",
      "    return $a;",
      "}",
      "function mixedCaseCalls() {",
      "    ALIAS();",
      "    new ALIAS();",
      "    return alias;",
      "}",
      "",
    ];

    try {
      await writeFile(sourceFile, source, "utf8");
      await writeFile(consumerFile, consumerLines.join("\n"), "utf8");
      const index = await createTestIndexFromFiles(root, [sourceFile, consumerFile]);

      const targetIds = new Map<string, string>();
      const sourceModule = [...index.byFile.values()].find(
        (module) => fileIdentityKey(module.file) === fileIdentityKey(sourceFile),
      );
      expect(sourceModule).toBeDefined();
      for (const def of sourceModule?.locals ?? []) {
        if (
          def.localName === "Service" &&
          (def.kind === "class" || def.kind === "function" || def.kind === "variable")
        ) {
          targetIds.set(def.kind, defNodeId(def));
        }
      }
      expect([...targetIds.keys()].sort()).toEqual(["class", "function", "variable"]);

      const listEntries = listSymbols(index, { file: consumerFile, includeImports: true }).filter(
        (entry) => entry.kind === "import" && entry.name === "Alias",
      );
      expect(listEntries).toHaveLength(3);
      expect(new Set(listEntries.map((entry) => entry.id)).size).toBe(3);
      const entryByRole = new Map(
        listEntries.map((entry) => [entry.id.slice(entry.id.lastIndexOf(":") + 1), entry] as const),
      );
      expect([...entryByRole.keys()].sort()).toEqual(["class", "const", "function"]);

      for (const [role, expectedKind] of [
        ["class", "class"],
        ["function", "function"],
        ["const", "variable"],
      ] as const) {
        const entry = entryByRole.get(role);
        expect(entry, `missing ${role} list entry`).toBeDefined();
        if (!entry) continue;
        const gotoResult = goToDefinitionById(index, entry.id);
        expect(gotoResult.status, `${role} role ID should resolve`).toBe("ok");
        if (gotoResult.status === "ok") {
          expect(gotoResult.definition.kind).toBe(expectedKind);
          expect(fileIdentityKey(gotoResult.definition.file)).toBe(fileIdentityKey(sourceFile));
        }
      }

      const classEntry = entryByRole.get("class");
      expect(classEntry).toBeDefined();
      if (classEntry) {
        const unknownRoleId = `${classEntry.id.slice(0, classEntry.id.lastIndexOf(":") + 1)}unknown`;
        expect(goToDefinitionById(index, unknownRoleId).status).toBe("not_found");
      }

      for (const [role, expectedLine] of [
        ["class", 7],
        ["function", 8],
        ["const", 9],
      ] as const) {
        const entry = entryByRole.get(role);
        expect(entry, `missing ${role} list entry for references`).toBeDefined();
        if (!entry) continue;
        const refs = await findReferencesById(index, entry.id);
        expect(refs.status, `${role} role references should resolve`).toBe("ok");
        if (refs.status !== "ok") continue;
        const refLines = refs.references
          .filter((reference) => fileIdentityKey(reference.file) === fileIdentityKey(consumerFile))
          .map((reference) => reference.range.start.line);
        expect(refLines, `${role} role should see its own use`).toContain(expectedLine);
        for (const otherLine of [7, 8, 9]) {
          if (otherLine !== expectedLine) expect(refLines).not.toContain(otherLine);
        }
      }

      const [compact, detailed] = await Promise.all([buildSymbolGraph(index), buildSymbolGraphDetailed(index)]);
      for (const graph of [compact, detailed]) {
        const aliasNodes = [...graph.nodes.values()].filter(
          (node) =>
            fileIdentityKey(node.file) === fileIdentityKey(consumerFile) &&
            node.kind === "import" &&
            node.name === "Alias",
        );
        expect(aliasNodes).toHaveLength(3);
        expect(new Set(aliasNodes.map((node) => node.id)).size).toBe(3);
        const aliasEdges = graph.edges.filter((edge) => aliasNodes.some((node) => node.id === edge.from));
        expect(aliasEdges).toHaveLength(3);
        expect(new Set(aliasEdges.map((edge) => edge.to))).toEqual(new Set(targetIds.values()));
        for (const edge of aliasEdges) {
          const role = edge.from.slice(edge.from.lastIndexOf(":") + 1);
          const target = graph.nodes.get(edge.to);
          expect(target, `alias ${role} edge target should exist`).toBeDefined();
          if (!target) continue;
          expect(fileIdentityKey(target.file)).toBe(fileIdentityKey(sourceFile));
          expect(target.kind).toBe(role === "const" ? "variable" : role);
        }
      }

      const functionEdges = (functionName: string): { uses: Set<string>; calls: string[] } => {
        const node = [...detailed.nodes.values()].find(
          (candidate) =>
            fileIdentityKey(candidate.file) === fileIdentityKey(consumerFile) &&
            candidate.kind === "function" &&
            candidate.name === functionName,
        );
        expect(node, `${functionName} should appear in the detailed graph`).toBeDefined();
        if (!node) return { uses: new Set<string>(), calls: [] };
        const outgoing = detailed.edges.filter((edge) => edge.from === node.id);
        return {
          uses: new Set(outgoing.filter((edge) => edge.label === "uses").map((edge) => edge.to)),
          calls: outgoing.filter((edge) => edge.label === "calls").map((edge) => edge.to),
        };
      };

      // Each occurrence resolves through its own import namespace: the instantiation
      // occurrence uses the class, the call occurrence uses the function, and the bare
      // return uses the constant.
      const caller = functionEdges("caller");
      expect(caller.uses).toEqual(
        new Set([targetIds.get("class"), targetIds.get("function"), targetIds.get("variable")]),
      );
      expect(caller.calls).toEqual([targetIds.get("function")]);

      // A constant-only function must not inherit the class or function aliases.
      expect(functionEdges("constantsOnly").uses).toEqual(new Set([targetIds.get("variable")]));

      // Constants compare exactly: folded class or function spellings satisfy no const use.
      expect(functionEdges("wrongCaseConstants").uses).toEqual(new Set<string>());

      // Type positions use the class alias, folded ASCII-case-insensitively, and nothing else.
      expect(functionEdges("typedOnly").uses).toEqual(new Set([targetIds.get("class")]));

      // Mixed-case call and instantiation occurrences resolve their own roles, while the
      // exact-case constant `alias` must not bind the function or any other role's target.
      const mixed = functionEdges("mixedCaseCalls");
      expect(mixed.uses).toEqual(new Set([targetIds.get("function"), targetIds.get("class")]));
      expect(mixed.calls).toEqual([targetIds.get("function")]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves constant reads in PHP namespace order, never to a same-named constant of another namespace", async () => {
    await withPhpFiles(PHP_CONSTANT_FILES, async (index, paths) => {
      await expectPhpConstantGoto(index, paths);
      await expectPhpConstantReferences(index, paths);
    });
  });

  it("leaves a constant read unresolved, and its declarations in use, when several constants compete for it", async () => {
    await withPhpFiles(PHP_COMPETING_CONSTANT_FILES, async (index, paths) => {
      await expectPhpCompetingConstants(index, paths);
    });
  });

  it.each(["disk", "memory"] as const)(
    "keeps constant reads equal to a cold build across an add, an edit, a delete, and a restore (%s cache)",
    async (cache) => {
      const temporary = await mkdtemp(path.join(os.tmpdir(), "cg-php-constant-warm-"));
      const root = path.join(temporary, "project");
      const diskOptions = { cache: "disk", cacheDir: path.join(temporary, "cache") } as const;
      const options = cache === "disk" ? { ...diskOptions, threads: 1 } : { cache, threads: 1 };
      const sources = {
        "app.php": "<?php\nnamespace App;\nconst LIMIT = 1;\n",
        "other.php": "<?php\nnamespace Other;\nconst LIMIT = 2;\n",
        "reader.php":
          "<?php\nnamespace App;\nfunction readApp() { return LIMIT; }\nfunction readOther() { return \\Other\\LIMIT; }\n",
      };
      // What a consumer sees: both reads, and the references and coverage of every declaration.
      const observe = async (index: ProjectIndex): Promise<string[]> => {
        const seen: string[] = [];
        const reader = path.join(root, "reader.php");
        for (const [line, column] of [
          [3, 31],
          [4, 38],
        ] as const) {
          const result = await goToDefinition(index, { file: reader, line, column });
          seen.push(
            result.status === "ok"
              ? `${line}->${path.basename(result.definition.file)}:${result.definition.range.start.line}`
              : `${line}->${result.reason}`,
          );
        }
        for (const file of ["app.php", "other.php", "rival.php"]) {
          if (!index.byFile.has(fileIdentityKey(path.join(root, file)))) continue;
          const references = await findReferences(index, { file: path.join(root, file), line: 3, column: 7 });
          if (references.status !== "ok") throw new Error(`Expected references for ${file}`);
          const sites = references.references.map((site) => `${path.basename(site.file)}:${site.range.start.line}`);
          seen.push(`${file} ${references.referenceCoverage.state} ${sites.sort().join(",")}`);
        }
        return seen;
      };
      const write = async (file: string, text: string) => {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), text);
      };
      try {
        clearMemoryCache();
        for (const [file, text] of Object.entries(sources)) await write(file, text);
        const steps: Array<{ name: string; mutate: () => Promise<void>; expected: string[] }> = [
          { name: "initial", mutate: async () => undefined, expected: ["3->app.php:3", "4->other.php:3"] },
          {
            name: "a competing App constant is added",
            mutate: async () => write("rival.php", "<?php\nnamespace App;\nconst LIMIT = 3;\n"),
            expected: [
              byEngine(
                "the reason of an open PHP list",
                "3->Ambiguous PHP constant",
                "3->Several members have this name",
              ),
              "4->other.php:3",
            ],
          },
          {
            name: "the rival moves to its own namespace",
            mutate: async () => write("rival.php", "<?php\nnamespace Rival;\nconst LIMIT = 3;\n"),
            expected: ["3->app.php:3", "4->other.php:3"],
          },
          {
            name: "the Other constant is deleted",
            mutate: async () => rm(path.join(root, "other.php")),
            expected: [
              "3->app.php:3",
              byEngine(
                "the reason of an open PHP list",
                "4->No matching PHP constant",
                "4->No declaration of the name is visible here",
              ),
            ],
          },
          {
            name: "the Other constant is restored",
            mutate: async () => write("other.php", sources["other.php"]),
            expected: ["3->app.php:3", "4->other.php:3"],
          },
        ];
        // The first build seeds the warm cache; every later build reads it.
        if (cache === "disk") closeDiskCacheDatabase(root, diskOptions);
        await buildProjectIndex(root, options);
        for (const step of steps) {
          await step.mutate();
          const warm = await buildProjectIndex(root, options);
          const cold = await buildProjectIndex(root, { cache: "off", threads: 1 });
          const observed = await observe(warm);
          expect(observed, step.name).toEqual(await observe(cold));
          expect(observed.slice(0, 2), step.name).toEqual(step.expected);
        }
      } finally {
        closeDiskCacheDatabase(root, diskOptions);
        clearMemoryCache();
        await rm(temporary, { recursive: true, force: true });
      }
    },
  );
});

describe("PHP enum interface conformance", () => {
  it("emits an implements edge and returns the enum from implementation lookup", async () => {
    const sampleDir = path.resolve(process.cwd(), "tests", "samples", "php");
    const fixture = path.join(sampleDir, "EnumImplementation.php");
    const index = await createTestIndexFromFiles(sampleDir, [fixture]);
    const graph = await buildSymbolGraphDetailed(index);
    const interfaceNode = [...graph.nodes.values()].find((node) => node.name === "EnumContract");
    const enumNode = [...graph.nodes.values()].find((node) => node.name === "EnumStatus");

    expect(interfaceNode).toBeDefined();
    expect(enumNode).toBeDefined();
    if (!interfaceNode || !enumNode) return;

    expect(graph.edges).toContainEqual(
      expect.objectContaining({
        from: enumNode.id,
        to: interfaceNode.id,
        label: "implements",
      }),
    );

    const result = findImplementations(index, graph, interfaceNode.id);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.implementations).toEqual([
      expect.objectContaining({
        symbolId: enumNode.id,
        relation: "implements",
      }),
    ]);
  });
});

describe("PHP interface inheritance", () => {
  it("finds conformers of a refining interface as implementations of the inherited interface, never the interface", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-interface-extends-"));
    try {
      const paths = await writeFixtureFiles(root, {
        "Contracts.php":
          "<?php\ninterface Contract { public function run(): void; }\ninterface Refined extends Contract {}\ninterface Lonely extends Contract {}\n",
        "Worker.php": "<?php\nclass Worker implements Refined { public function run(): void {} }\n",
        "Direct.php": "<?php\nclass Direct implements Contract { public function run(): void {} }\n",
      });
      const index = await createTestIndexFromFiles(root, Object.values(paths));
      const graph = await buildSymbolGraphDetailed(index);
      const contract = [...graph.nodes.values()].find((node) => node.name === "Contract");
      expect(contract).toBeDefined();
      const implementations = findImplementations(index, graph, contract!.id);
      if (implementations.status !== "ok") throw new Error("Expected PHP interface implementations");
      expect(implementations.implementations.map((match) => graph.nodes.get(match.symbolId)?.name).sort()).toEqual([
        "Direct",
        "Worker",
      ]);
      const owners = new Map(
        graph.edges.filter(({ label }) => label === "member_of").map(({ from, to }) => [from, to]),
      );
      const nameOf = (id: string | undefined): string => graph.nodes.get(id ?? "")?.name ?? "";
      const method = [...graph.nodes.values()].find(
        ({ id, name }) => name === "run" && owners.get(id) === contract!.id,
      );
      const methods = findImplementations(index, graph, method!.id);
      if (methods.status !== "ok") throw new Error("Expected PHP method implementations");
      expect(
        methods.implementations.map(({ symbolId }) => `${nameOf(owners.get(symbolId))}::${nameOf(symbolId)}`),
      ).toEqual(["Direct::run"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("PHP explicit method receivers", () => {
  it("resolves instance and static receiver calls while preserving function imports", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-member-navigation-"));
    const classFile = path.join(root, "example.php");
    const helperFile = path.join(root, "helpers.php");
    const classSource = `<?php
namespace App;
use function Imported\\helper;
class Example {
    function helper() {}
    function run() {
        $this->helper();
        self::helper();
        static::helper();
        helper();
    }
}
`;

    try {
      await writeFile(classFile, classSource, "utf8");
      await writeFile(helperFile, "<?php namespace Imported; function helper() {}", "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const receiverCalls = [
        { line: 7, column: 17 },
        { line: 8, column: 15 },
        { line: 9, column: 17 },
      ];

      for (const position of receiverCalls) {
        const result = await goToDefinition(index, { file: classFile, ...position });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.definition.file.replace(/\\/g, "/")).toBe(classFile.replace(/\\/g, "/"));
          expect(result.definition.range.start.line).toBe(5);
        }
      }

      const imported = await goToDefinition(index, { file: classFile, line: 10, column: 9 });
      expect(imported.status).toBe("ok");
      if (imported.status === "ok") {
        expect(imported.definition.file.replace(/\\/g, "/")).toBe(helperFile.replace(/\\/g, "/"));
        expect(imported.definition.range.start.line).toBe(1);
      }

      // The receiver calls above must also be recorded as resolved `calls` edges, so
      // `codegraph callers` reports them instead of reporting an empty caller set.
      const graph = await buildSymbolGraphDetailed(index);
      const classPath = classFile.replace(/\\/g, "/");
      const methodNode = (name: string) =>
        [...graph.nodes.values()].find(
          (node) => node.name === name && node.kind === "function" && node.file.replace(/\\/g, "/") === classPath,
        );
      const helperMethod = methodNode("helper");
      const runMethod = methodNode("run");
      expect(helperMethod).toBeDefined();
      expect(runMethod).toBeDefined();
      if (!helperMethod || !runMethod) return;

      const callers = findCallHierarchy(graph, helperMethod.id, "incoming");
      expect(callers.status).toBe("ok");
      if (callers.status !== "ok") return;
      const runEntry = callers.entries.find((entry) => entry.symbolId === runMethod.id);
      expect(runEntry).toBeDefined();
      expect(runEntry?.callsites.map((site) => site.range.start.line)).toEqual([7, 8, 9]);
      const importedHelper = [...graph.nodes.values()].find(
        (node) =>
          node.name === "helper" &&
          node.kind === "function" &&
          node.file.replace(/\\/g, "/") === helperFile.replace(/\\/g, "/"),
      );
      expect(importedHelper).toBeDefined();
      const importedCallers = importedHelper
        ? findCallHierarchy(graph, importedHelper.id, "incoming")
        : { status: "not_found" as const, reason: "missing" };
      expect(importedCallers.status).toBe("ok");
      if (importedCallers.status !== "ok") return;
      expect(importedCallers.entries.map((entry) => entry.symbolId)).toEqual([runMethod.id]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("PHP full sample use declarations", () => {
  it("keeps imported class and function declaration sites in navigation and complete references", async () => {
    const root = path.resolve(process.cwd(), "tests", "samples", "php");
    const mainFile = path.join(root, "main.php");
    const utilsFile = path.join(root, "utils.php");
    const index = await buildProjectIndex(root, { cache: "off" });
    for (const [line, column, definitionLine, definitionColumn, sites] of [
      [
        6,
        15,
        5,
        7,
        [
          "main.php:6:15",
          "main.php:10:12",
          "utils.php:5:7",
          ...byEngine("a PHP class by `self`", [], ["utils.php:7:38", "utils.php:9:20"]),
        ],
      ],
      [7, 24, 19, 10, ["main.php:7:24", "main.php:9:11", "utils.php:19:10"]],
    ] as const) {
      const result = await goToDefinition(index, { file: mainFile, line, column });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected imported PHP declaration");
      expect(normalizePath(result.definition.file)).toBe(normalizePath(utilsFile));
      expect(result.definition.range.start.line).toBe(definitionLine);
      const references = await findReferences(index, {
        file: utilsFile,
        line: definitionLine,
        column: definitionColumn,
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected imported PHP references");
      expect(references.referenceCoverage?.state).toBe("complete");
      expect(
        references.references
          .map(
            (reference) =>
              `${path.basename(reference.file)}:${reference.range.start.line}:${reference.range.start.column}`,
          )
          .sort(),
      ).toEqual([...sites].sort());
    }
  });
});

describe("PHP Unicode symbol ranges (C11)", () => {
  it("publishes a UTF-16 string index for a function name preceded by multibyte text", async () => {
    await expectUnicodeSymbolRangeIdentity({
      fileName: "widget.php",
      source: "<?php\n// café ☕ prüfung\n/* über */ function créer() {\n\treturn 1;\n}\n",
      symbolName: "créer",
    });
  });
});

describe("PHP property_element and const_element initializer references", () => {
  it("does not create a phantom duplicate declaration for a class constant used as another constant's initializer", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-const-init-"));
    const file = path.join(root, "consts.php");
    const source = ["<?php", "class C {", "  const SOME_CONST = 1;", "  const OTHER = SOME_CONST;", "}", ""].join("\n");
    try {
      await writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });

      // Regression: only one declaration for SOME_CONST -- the initializer use in
      // `const OTHER = SOME_CONST;` must not create a phantom duplicate declaration.
      const module = index.byFile.get(fileIdentityKey(file));
      expect(module?.locals.filter((entry) => entry.localName === "SOME_CONST")).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("finds a reference to a property used as another property's default value", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-prop-init-"));
    const file = path.join(root, "props.php");
    const source = ["<?php", "class C {", "  public $y = 1;", "  public $x = $y;", "}", ""].join("\n");
    try {
      await writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });

      // Regression: only one declaration for `$y` -- the default-value use in
      // `public $x = $y;` must not create a phantom duplicate declaration.
      const module = index.byFile.get(fileIdentityKey(file));
      expect(module?.locals.filter((entry) => entry.localName === "$y")).toHaveLength(1);

      // The default-value occurrence of `$y` must be found as a reference to the
      // `$y` property declaration, not suppressed as if it were itself a declaration.
      const references = await findReferences(index, { file, line: 3, column: 11 });
      expect(references.status).toBe("ok");
      if (references.status === "ok") {
        // PHP refuses this program. A variable is no property, so only the older rules list it.
        const lines = references.references.map((entry) => entry.range.start.line);
        expect(lines).toEqual(byEngine("a PHP variable", [3, 4], [3]));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("PHP registered extension namespace resolution", () => {
  it("resolves a class in a .phtml file through its namespace", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-phtml-namespace-"));
    const declaring = path.join(root, "widget.phtml");
    const importing = path.join(root, "main.php");
    try {
      await writeFile(declaring, "<?php\nnamespace App\\View;\nclass Widget {}\n", "utf8");
      await writeFile(importing, "<?php\nuse App\\View\\Widget;\n$widget = new Widget();\n", "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const fromMain = index.graph.edges.filter((edge) => fileIdentityKey(edge.from) === fileIdentityKey(importing));
      expect(fromMain.map((edge) => edge.to)).toEqual([{ type: "file", path: declaring.replace(/\\/g, "/") }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("PHP nested function export exclusion", () => {
  it("does not publish a function nested inside another function as a module export", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-nested-function-"));
    const file = path.join(root, "nested.php");
    const source = [
      "<?php",
      "function outer() {",
      "  function inner() { return 1; }",
      "  return inner();",
      "}",
      "",
    ].join("\n");
    try {
      await writeFile(file, source, "utf8");
      const index = await createTestIndexFromFiles(root, [file]);
      const module = index.byFile.get(fileIdentityKey(file));
      const exported = (module?.exports ?? []).flatMap((entry) => (entry.type === "local" ? [entry.exportedAs] : []));
      expect(exported).toContain("outer");
      // PHP only hoists nested function definitions to visibility when the outer function
      // runs; the nested name is not a module export.
      expect(exported).not.toContain("inner");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("PHP parent:: member navigation", () => {
  it("resolves parent::helper() to the base declaration, not the derived override", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-parent-goto-"));
    const file = path.join(root, "box.php");
    const source = [
      "<?php",
      "class Base {",
      "  function helper() { return 1; }",
      "}",
      "class Derived extends Base {",
      "  function helper() { return 2; }",
      "  function run() { return parent::helper(); }",
      "}",
      "",
    ].join("\n");
    try {
      await writeFile(file, source, "utf8");
      const index = await buildProjectIndex(root, { cache: "off" });
      const column = source.split("\n")[6]!.indexOf("helper()") + 1;
      const result = await goToDefinition(index, { file, line: 7, column });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.definition.range.start.line).toBe(3);
      expect(result.definition.range.start.line).not.toBe(6);
      expect(result.provenance?.resolution).toBe("member-access");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("PHP qualified name aliases", () => {
  it.each(PHP_QUALIFIED_NAME_CASES)("keeps $spelling separate from its imported suffix", async (test) => {
    await withPhpFiles(PHP_QUALIFIED_NAME_FILES, async (index, files, root) => {
      await expectPhpQualifiedGoto(index, files, test);
      await expectPhpQualifiedReferences(index, files, test);
      await expectPhpQualifiedGraphs(index, files, [test]);
      await expectPhpQualifiedRenames(root, test);
    });
  });

  it("excludes unindexed rooted exceptions from a same-named import", async () => {
    await withPhpFiles(PHP_QUALIFIED_NAME_FILES, async (index, files) => {
      await expectPhpUnindexedRootedExceptionGoto(index, files);
      await expectPhpUnindexedRootedExceptionReferences(index, files);
      await expectPhpUnindexedRootedExceptionGraph(index, files);
    });
  });

  it.each(["braced", "semicolon"])("keeps identically spelled prefixes local to each %s namespace", async (form) => {
    const braced = form === "braced";
    const consumer = [
      "<?php",
      braced ? "namespace Consumer {" : "namespace One;",
      "  use Lib as P;",
      "  function first() { return P\\Calls\\helper(); }",
      "  function accepts($value) { return $value instanceof \\Vendor\\Thing || $value instanceof P\\Models\\Item; }",
      "  function makeExternal() { return new \\Vendor\\Thing(); }",
      braced ? "}" : "",
      braced ? "namespace Consumer {" : "namespace Two;",
      "  use Other as P;",
      "  function second() { return P\\Calls\\helper(); }",
      braced ? "}" : "",
    ];
    await withPhpFiles(
      {
        "Use.php": consumer.join("\n"),
        "LeftFunctions.php": "<?php namespace Lib\\Calls; function helper() { return 1; }",
        "Item.php": "<?php namespace Lib\\Models; class Item {}",
        "ItemDecoy.php": "<?php namespace Lib\\Models; const Item = 1;",
        "RightFunctions.php": "<?php namespace Other\\Calls; function helper() { return 2; }",
      },
      async (index, files) => {
        const sites = [
          [4, "helper", "LeftFunctions.php"],
          [5, "Item", "Item.php"],
          [10, "helper", "RightFunctions.php"],
        ] as const;
        for (const [line, token, file] of sites) {
          const hit = await goToDefinition(index, {
            file: files["Use.php"]!,
            line,
            column: columnOf(consumer, line, token),
          });
          expect(hit.status === "ok" && fileIdentityKey(hit.definition.file)).toBe(fileIdentityKey(files[file]!));
        }
        const graph = await buildSymbolGraphDetailed(index);
        expect(
          graph.edges
            .filter((edge) => edge.label === "calls")
            .map((edge) => [graph.nodes.get(edge.from)!.name, path.basename(graph.nodes.get(edge.to)!.file)])
            .sort(),
        ).toEqual([
          ["first", "LeftFunctions.php"],
          ["second", "RightFunctions.php"],
        ]);
        const consumerFile = fileIdentityKey(files["Use.php"]!);
        const fileTargets = index.graph.edges.flatMap(({ from, to, nameOnly }) =>
          to.type === "file" && fileIdentityKey(from) === consumerFile ? [[fileIdentityKey(to.path), nameOnly]] : [],
        );
        const isNameOnly = byEngine("a PHP edge that only a name makes", true, undefined);
        expect(fileTargets.sort()).toEqual(
          ["Item.php", "LeftFunctions.php", "RightFunctions.php"]
            .map((file) => [fileIdentityKey(files[file]!), isNameOnly])
            .sort(),
        );
        expect(
          index.graph.edges.some(
            ({ from, to }) =>
              fileIdentityKey(from) === consumerFile &&
              to.type === "external" &&
              to.name === byEngine("the file where a PHP class should be", "\\Vendor\\Thing", "Vendor\\Thing"),
          ),
        ).toBe(true);
      },
    );
  });

  it("leaves a qualified call unresolved after repeating an identical alias in a second namespace block", async () => {
    const consumer = [
      "<?php",
      "namespace One {",
      "  use Lib as P;",
      "  function first() { return P\\helper(); }",
      "}",
      "namespace Two {",
      "  use Lib as P;",
      "  function second() { return P\\helper(); }",
      "}",
    ];
    await withPhpFiles(
      {
        "Use.php": consumer.join("\n"),
        "Functions.php": "<?php namespace Lib; function helper() { return 1; }",
      },
      async (index, files) => {
        const targets = await Promise.all(
          [4, 8].map(async (line) => {
            const hit = await goToDefinition(index, {
              file: files["Use.php"]!,
              line,
              column: columnOf(consumer, line, "helper"),
            });
            return hit.status === "ok" ? path.basename(hit.definition.file) : hit.status;
          }),
        );
        const second = byEngine("a PHP alias of a second namespace", "not_found", "Functions.php");
        expect(targets).toEqual(["Functions.php", second]);
        const graph = await buildSymbolGraphDetailed(index);
        const calls = graph.edges
          .filter(({ label }) => label === "calls")
          .map(({ from, to }) => [graph.nodes.get(from)!.name, path.basename(graph.nodes.get(to)!.file)]);
        expect(calls.sort()).toEqual([
          ["first", "Functions.php"],
          ...byEngine("a PHP alias of a second namespace", [], [["second", "Functions.php"]]),
        ]);
      },
    );
  });
});

describe("PHP fully qualified function calls", () => {
  it("records the namespaced call edge without taking a same-named function elsewhere", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-qualified-call-"));
    try {
      const useLines = ["<?php", "namespace Client;", "function call() { return \\App\\Math\\sum(1, 2); }"];
      const paths = await writeFixtureFiles(root, {
        "app.php": "<?php namespace App\\Math; function sum(int $a, int $b): int { return $a + $b; }",
        "decoy.php": "<?php namespace Other; function sum(int $a, int $b): int { return -1; }",
        "use.php": useLines.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const result = await goToDefinition(index, {
        file: paths["use.php"]!,
        line: 3,
        column: columnOf(useLines, 3, "sum"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected fully qualified PHP function");
      expect(normalizePath(result.definition.file)).toBe(paths["app.php"]);
      const references = await findReferences(index, {
        file: result.definition.file,
        line: result.definition.range.start.line,
        column: result.definition.range.start.column,
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected qualified function references");
      expect(new Set(references.references.map((ref) => normalizePath(ref.file)))).toEqual(
        new Set([paths["app.php"], paths["use.php"]]),
      );
      const graph = await buildSymbolGraphDetailed(index);
      const targets = graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "call")
        .map((edge) => normalizePath(graph.nodes.get(edge.to)!.file));
      expect(targets).toEqual([paths["app.php"]]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("PHP inherited member lookup", () => {
  it("reaches a grandparent method through memberless subclasses without taking a decoy", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-grandparent-"));
    try {
      const lines = ["<?php", "namespace App;", "function call() { $object = new Derived(); return $object->run(); }"];
      const paths = await writeFixtureFiles(root, {
        "Grand.php": "<?php namespace App; class Grand { public function run(): int { return 1; } }",
        "Base.php": "<?php namespace App; class Base extends Grand {}",
        "Derived.php": "<?php namespace App; class Derived extends Base {}",
        "Decoy.php": "<?php namespace App; class Decoy { public function run(): int { return -1; } }",
        "Use.php": lines.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const result = await goToDefinition(index, {
        file: paths["Use.php"]!,
        line: 3,
        column: columnOf(lines, 3, "run"),
      });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("Expected inherited PHP method");
      expect(normalizePath(result.definition.file)).toBe(paths["Grand.php"]);
      const graph = await buildSymbolGraphDetailed(index);
      const targets = graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "call")
        .map((edge) => normalizePath(graph.nodes.get(edge.to)!.file));
      expect(targets).toEqual([paths["Grand.php"]]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("PHP members a parent class declares beside an implemented interface", () => {
  // As in Laravel's queue tests, `FakeJob` inherits `isDeleted` from its parent class and implements an interface that
  // only the root composer.json maps and that declares `isDeleted` too. PHP takes the method from the class chain, at
  // any depth, before an interface. `SiblingJob` declares a same-named method outside the hierarchy and is never an
  // answer.
  const interfaceSource = (name: string): string =>
    [
      "<?php",
      "namespace Lib\\Contracts;",
      `interface ${name}`,
      "{",
      "    public function isDeleted(): bool;",
      "}",
      "",
    ].join("\n");
  const sources: Record<string, string> = {
    "composer.json": JSON.stringify({ autoload: { "psr-4": { "Lib\\": "src/Lib/" } } }),
    "src/Lib/Queue/composer.json": JSON.stringify({ autoload: { "psr-4": { "Lib\\Queue\\": "" } } }),
    "src/Lib/Contracts/Job.php": interfaceSource("Job"),
    "src/Lib/Queue/BaseJob.php": [
      "<?php",
      "namespace Lib\\Queue;",
      "class BaseJob",
      "{",
      "    public function isDeleted(): bool { return false; }",
      "}",
      "",
    ].join("\n"),
    "src/Lib/Queue/MiddleJob.php": "<?php\nnamespace Lib\\Queue;\nclass MiddleJob extends BaseJob {}\n",
    "src/Lib/Queue/FakeJob.php": [
      "<?php",
      "namespace Lib\\Queue;",
      "use Lib\\Contracts\\Job;",
      "class FakeJob extends BaseJob implements Job",
      "{",
      "    public function deleted(): bool { return $this->isDeleted(); }",
      "}",
      "",
    ].join("\n"),
    "src/Lib/Queue/DeepJob.php": [
      "<?php",
      "namespace Lib\\Queue;",
      "use Lib\\Contracts\\Job;",
      "class DeepJob extends MiddleJob implements Job",
      "{",
      "    public function deep(): bool { return $this->isDeleted(); }",
      "}",
      "",
    ].join("\n"),
    "src/Lib/Queue/SiblingJob.php": [
      "<?php",
      "namespace Lib\\Queue;",
      "class SiblingJob",
      "{",
      "    public function isDeleted(): bool { return true; }",
      "}",
      "",
    ].join("\n"),
    "tests/QueueTest.php": [
      "<?php",
      "namespace Tests;",
      "use Lib\\Queue\\FakeJob;",
      "function typed(): bool { $job = new FakeJob(); return $job->isDeleted(); }",
      "",
    ].join("\n"),
  };
  const parentMethod = "src/Lib/Queue/BaseJob.php:5";
  const complete = (sites: string[]): PhpReferencesAnswer => ({ state: "complete", reasons: [], affected: [], sites });

  it("reaches the parent's method through `$this` and a constructed receiver, at any depth, in every build", async () => {
    await withPhpFiles(sources, async (index, _paths, root) => {
      const project = { root, sources };
      const answers: Record<string, string> = {};
      for (const [file, line] of [
        ["src/Lib/Queue/FakeJob.php", 6],
        ["src/Lib/Queue/DeepJob.php", 6],
        ["tests/QueueTest.php", 4],
      ] as const) {
        answers[file] = await phpGotoAnswer(index, project, { file, line, token: "isDeleted" });
      }
      expect(answers).toEqual({
        "src/Lib/Queue/FakeJob.php": parentMethod,
        "src/Lib/Queue/DeepJob.php": parentMethod,
        "tests/QueueTest.php": parentMethod,
      });
      const edges: Record<string, string[]> = {};
      for (const caller of ["deleted", "deep", "typed"]) {
        edges[caller] = await phpEdgesFrom(index, project, caller, ["calls"]);
      }
      expect(edges).toEqual({
        deleted: ["calls src/Lib/Queue/BaseJob.php#isDeleted"],
        deep: ["calls src/Lib/Queue/BaseJob.php#isDeleted"],
        typed: ["calls src/Lib/Queue/BaseJob.php#isDeleted"],
      });
    });
  });

  it("gives the parent's method every call site, the interface and the sibling none, and keeps both partial", async () => {
    // `FakeJob` and `DeepJob` take `isDeleted` from `BaseJob` to implement `Job`, and no rename links the two methods,
    // so neither claims complete references. The sibling implements no interface and stays complete.
    const inherited = (sites: string[]): PhpReferencesAnswer =>
      byEngine(
        "a PHP method that a base gives to an interface",
        {
          state: "partial",
          reasons: ["strategy_unavailable"],
          affected: ["src/Lib/Queue/DeepJob.php", "src/Lib/Queue/FakeJob.php"],
          sites,
        },
        complete(sites),
      );
    await withPhpFiles(sources, async (index, _paths, root) => {
      const project = { root, sources };
      const references = async (file: string): Promise<PhpReferencesAnswer> =>
        await phpReferencesAnswer(index, project, { file, line: 5, token: "isDeleted" });
      expect(await references("src/Lib/Queue/BaseJob.php")).toEqual(
        inherited([
          parentMethod,
          "src/Lib/Queue/DeepJob.php:6",
          "src/Lib/Queue/FakeJob.php:6",
          "tests/QueueTest.php:4",
        ]),
      );
      expect(await references("src/Lib/Contracts/Job.php")).toEqual(inherited(["src/Lib/Contracts/Job.php:5"]));
      expect(await references("src/Lib/Queue/SiblingJob.php")).toEqual(complete(["src/Lib/Queue/SiblingJob.php:5"]));
    });
  });

  it("leaves a call open that only two unrelated interfaces declare", async () => {
    // No class of `PendingJob` declares `isDeleted`, so its interfaces answer, and two of them at one depth tie.
    const pendingSources: Record<string, string> = {
      ...sources,
      "src/Lib/Contracts/Releasable.php": interfaceSource("Releasable"),
      "src/Lib/Queue/PendingJob.php": [
        "<?php",
        "namespace Lib\\Queue;",
        "use Lib\\Contracts\\Job;",
        "use Lib\\Contracts\\Releasable;",
        "abstract class PendingJob implements Job, Releasable",
        "{",
        "    public function pending(): bool { return $this->isDeleted(); }",
        "}",
        "",
      ].join("\n"),
    };
    await withPhpFiles(pendingSources, async (index, _paths, root) => {
      const project = { root, sources: pendingSources };
      const site = { file: "src/Lib/Queue/PendingJob.php", line: 7, token: "isDeleted" };
      expect(await phpGotoAnswer(index, project, site)).toBe("not_found");
      expect(await phpEdgesFrom(index, project, "pending", ["calls"])).toEqual([]);
      const references = async (file: string): Promise<PhpReferencesAnswer> =>
        await phpReferencesAnswer(index, project, { file, line: 5, token: "isDeleted" });
      const unresolved = (file: string, affected: string[]): PhpReferencesAnswer => ({
        state: "partial",
        sites: [`${file}:5`],
        ...byEngine(
          "the reason of an open PHP list",
          { reasons: ["strategy_unavailable"], affected },
          {
            reasons: ["unaccounted_occurrence"],
            affected: ["src/Lib/Queue/PendingJob.php"],
            unaccountedOccurrence: "src/Lib/Queue/PendingJob.php:7:53",
          },
        ),
      });
      // `FakeJob` and `DeepJob` also take `Job`'s method from `BaseJob`.
      expect(await references("src/Lib/Contracts/Job.php")).toEqual(
        unresolved("src/Lib/Contracts/Job.php", [
          "src/Lib/Queue/DeepJob.php",
          "src/Lib/Queue/FakeJob.php",
          "src/Lib/Queue/PendingJob.php",
        ]),
      );
      expect(await references("src/Lib/Contracts/Releasable.php")).toEqual(
        unresolved("src/Lib/Contracts/Releasable.php", ["src/Lib/Queue/PendingJob.php"]),
      );
    });
  });
});

describe("PHP methods a class inherits to implement an interface method", () => {
  it.each(PHP_INHERITED_IMPLEMENTATION_VARIANTS)("keeps goto on the class chain through $receiver", async (variant) => {
    await withPhpFiles(phpInheritedImplementationSources(variant), async (index, _paths, root) => {
      await expectPhpInheritedImplementationGoto(index, root, variant);
    });
  });

  it.each(PHP_INHERITED_IMPLEMENTATION_VARIANTS)(
    "keeps both methods partial when called through $receiver, and the others complete",
    async (variant) => {
      await withPhpFiles(phpInheritedImplementationSources(variant), async (index, _paths, root) => {
        await expectPhpInheritedImplementationReferences(index, root, variant);
      });
    },
  );

  it.each(PHP_INHERITED_IMPLEMENTATION_VARIANTS)(
    "reports both renames unsafe when called through $receiver, and the others safe",
    async (variant) => {
      await withPhpFiles(phpInheritedImplementationSources(variant), async (_index, _paths, root) => {
        await expectPhpInheritedImplementationRenames(root, variant);
      });
    },
  );
});

describe("PHP trait composition", () => {
  it.each([false, true])("keeps trait members out of bare lookup and file exports (globals: %s)", async (globals) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-trait-bare-"));
    const diskOptions = { cache: "disk", cacheDir: path.join(root, "cache") } as const;
    try {
      const traitLines = [
        "<?php",
        "trait A {",
        "  public function helper() { return 'trait'; }",
        "  public $conf = 'property';",
        "}",
      ];
      const useLines = [
        "<?php",
        "function f() { return helper(); }",
        "function constantValue() { return conf; }",
        "class K {",
        "  use A;",
        "  public function run() { return helper(); }",
        "  public function read() { return conf; }",
        "  public function method() { return $this->helper(); }",
        "  public function property() { return $this->conf; }",
        "}",
      ];
      const paths = await writeFixtureFiles(root, {
        "trait.php": traitLines.join("\n"),
        "use.php": useLines.join("\n"),
        "globals.php": globals
          ? "<?php\nfunction helper() { return 'global'; }\nconst conf = 'constant';\nfunction orphan() {}\n"
          : "<?php\nfunction orphan() {}\n",
      });
      const traitFile = paths["trait.php"]!;
      const useFile = paths["use.php"]!;
      for (const cache of ["off", "disk", "disk"] as const) {
        closeDiskCacheDatabase(root, diskOptions);
        const index = await buildProjectIndex(root, { ...diskOptions, cache, threads: 1 });
        expect(index.byFile.get(fileIdentityKey(traitFile))?.nativeOutcome).toBe("used");
        for (const line of [2, 6]) {
          const result = await goToDefinition(index, {
            file: useFile,
            line,
            column: columnOf(useLines, line, "helper"),
          });
          expect(result.status).toBe(globals ? "ok" : "not_found");
          if (result.status === "ok") expect(normalizePath(result.definition.file)).toBe(paths["globals.php"]);
        }
        for (const line of [3, 7]) {
          const result = await goToDefinition(index, { file: useFile, line, column: columnOf(useLines, line, "conf") });
          // Bare constants can stay unresolved, but a property is never their declaration.
          if (result.status === "ok") expect(normalizePath(result.definition.file)).toBe(paths["globals.php"]);
          else expect(result.status).toBe("not_found");
        }
        for (const [name, declarationLine, callLine] of [
          ["helper", 3, 8],
          ["$conf", 4, 9],
        ] as const) {
          const declaration = {
            file: traitFile,
            line: declarationLine,
            column: columnOf(traitLines, declarationLine, name),
          };
          const token = name.replace("$", "");
          const member = { file: useFile, line: callLine, column: columnOf(useLines, callLine, token) };
          const result = await goToDefinition(index, member);
          expect(result.status).toBe("ok");
          if (result.status !== "ok") throw new Error("Expected the explicit trait member");
          expect(normalizePath(result.definition.file)).toBe(traitFile);
          expect(result.definition.range.start.line).toBe(declarationLine);
          const references = await findReferences(index, declaration);
          expect(references.status).toBe("ok");
          if (references.status !== "ok") throw new Error("Expected trait member references");
          const isComplete = globals || byEngine("a PHP method with the name of a called function", false, true);
          if (isComplete) expect(references.referenceCoverage.state).toBe("complete");
          else {
            const line = declarationLine - 1;
            expectReferenceDoubt(
              references.referenceCoverage,
              root,
              `use.php:${line}:${columnOf(useLines, line, token)}`,
            );
          }
          expect(
            references.references
              .map((reference) => `${path.basename(reference.file)}:${reference.range.start.line}`)
              .sort(),
          ).toEqual([`trait.php:${declarationLine}`, `use.php:${callLine}`]);
        }
        if (globals) {
          const references = await findReferences(index, { file: paths["globals.php"]!, line: 2, column: 10 });
          expect(references.status).toBe("ok");
          if (references.status !== "ok") throw new Error("Expected the global function");
          expect(references.referenceCoverage.state).toBe("complete");
          expect(
            references.references
              .map((reference) => `${path.basename(reference.file)}:${reference.range.start.line}`)
              .sort(),
          ).toEqual(["globals.php:2", "use.php:2", "use.php:6"]);
        }
        const symbols = await workspaceSymbols(index, { query: "", fileGlob: "**/trait.php" });
        expect(symbols.symbols.map((symbol) => [symbol.name, !!symbol.def.isMember, symbol.exported]).sort()).toEqual([
          ["$conf", true, false],
          ["A", false, true],
          ["helper", true, false],
        ]);
        const exported = await workspaceSymbols(index, { query: "", fileGlob: "**/trait.php", exportedOnly: true });
        expect(exported.symbols.map((symbol) => symbol.name)).toEqual(["A"]);
        const graph = await buildSymbolGraphDetailed(index);
        expect(
          graph.edges
            .filter((edge) => edge.label === "calls")
            .map((edge) => `${edge.site!.range.start.line}->${path.basename(graph.nodes.get(edge.to)!.file)}`)
            .sort(),
        ).toEqual(globals ? ["2->globals.php", "6->globals.php", "8->trait.php"] : ["8->trait.php"]);
      }
    } finally {
      closeDiskCacheDatabase(root, diskOptions);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves adapted-use hierarchy and ordinary members across cold and reopened caches", async () => {
    await withPhpTraitComposition(async (index, files) => {
      await expectPhpTraitCompositionGoto(index, files);
      await expectPhpTraitCompositionGraph(index, files);
    });
  });

  it("preserves trait reference inclusions and exclusions with partial adapted-name coverage after cache reload", async () => {
    await withPhpTraitComposition(async (index, files, root) => {
      await expectPhpTraitCompositionReferences(index, files, root);
    });
  });

  it("selects concrete inherited and own implementations over abstract trait requirements", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-abstract-trait-"));
    try {
      const lines = [
        "<?php",
        "trait Requirement { abstract public function shared(): string; }",
        "class Base { public function shared(): string { return 'base'; } }",
        "class Child extends Base {",
        "  use Requirement;",
        "  public function run(): string { return $this->shared(); }",
        "}",
        "class Own extends Base {",
        "  use Requirement;",
        "  public function shared(): string { return 'own'; }",
        "  public function run(): string { return $this->shared(); }",
        "}",
      ];
      const paths = await writeFixtureFiles(root, { "model.php": lines.join("\n") });
      const file = paths["model.php"]!;
      const cold = await buildProjectIndex(root, { cache: "off", threads: 1 });
      const firstDisk = await buildProjectIndex(root, { cache: "disk", threads: 1 });
      const reopenedDisk = await buildProjectIndex(root, { cache: "disk", threads: 1 });
      for (const index of [cold, firstDisk, reopenedDisk]) {
        for (const [callLine, targetLine] of [
          [6, 3],
          [11, 10],
        ] as const) {
          const result = await goToDefinition(index, {
            file,
            line: callLine,
            column: columnOf(lines, callLine, "shared"),
          });
          expect(result.status).toBe("ok");
          if (result.status !== "ok") throw new Error("Expected concrete PHP method implementation");
          expect(result.definition.range.start.line).toBe(targetLine);
          const references = await findReferences(index, {
            file,
            line: targetLine,
            column: columnOf(lines, targetLine, "shared"),
          });
          expect(references.status).toBe("ok");
          if (references.status !== "ok") throw new Error("Expected concrete PHP method references");
          expect(references.referenceCoverage?.state).toBe("complete");
          expect(references.references.map((reference) => reference.range.start.line).sort()).toEqual(
            [targetLine, callLine].sort(),
          );
        }
        const graph = await buildSymbolGraphDetailed(index);
        const owners = new Map(
          graph.edges
            .filter((edge) => edge.label === "member_of")
            .map((edge) => [edge.from, graph.nodes.get(edge.to)?.name] as const),
        );
        const calls = graph.edges
          .filter((edge) => edge.label === "calls" && [6, 11].includes(edge.site?.range.start.line ?? -1))
          .map((edge) => `${edge.site?.range.start.line}->${owners.get(edge.to)}`)
          .sort();
        expect(calls).toEqual(["11->Own", "6->Base"]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(WARM_BUILDS)(
    "does not claim complete promoted parameters with named constructor arguments ($name)",
    async (warm) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-promoted-name-"));
      const file = "Main.php";
      const declaration = { file, line: 3, token: "$prom" };
      const expose = (expression: string) =>
        `<?php\nnamespace App;\nfunction make(): object { return ${expression}; }\n`;
      const query = { uses: [], declarations: [declaration], rename: true, newName: "replacement" };
      try {
        await writeFiles(root, {
          [file]: "<?php\nnamespace App;\nclass Main { public function __construct(private int $prom) {} }\n",
          "Other.php": "<?php\nnamespace App;\nclass Other { public function __construct(private int $prom) {} }\n",
          "Child.php": "<?php\nnamespace App;\nclass Child extends Main {}\n",
          "Consumer.php": expose("new Main(17)"),
        });
        // The label of a call is a use of the parameter that the constructor has.
        const check = async (expression: string, label?: string) => {
          const isListed = byEngine("an argument that PHP passes by name", false, !!label);
          const coverage = label && !isListed ? "partial" : "complete";
          const sites = ["Main.php:3:54", ...(label && isListed ? [label] : [])].sort();
          await writeFiles(root, { "Consumer.php": expose(expression) });
          const { index, cold } = await warmMatchingCold(warm, root);
          const answer = await probeAnswers(root, await snapshotOf(root, index), query);
          expect(answer).toEqual(await probeAnswers(root, await snapshotOf(root, cold), query));
          expect(answer.references).toEqual([{ coverage, sites }]);
          // A property rename is unsafe even when its reference list is complete.
          expect(answer.renames).toEqual([{ safe: false, sites }]);
        };
        await check("new Main(17)");
        await check("new \\App\\oThEr(prom: 17)");
        await check("new Child(prom: 17)", "Consumer.php:3:44");
        await check("new Main(prom: 17)", "Consumer.php:3:43");
        closeDiskCacheDatabase(root);
        await check("new Main(prom: 17)", "Consumer.php:3:43");
        await check("new Other(prom: 17)");
      } finally {
        closeDiskCacheDatabase(root);
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("binds a trait property read to the sole using class's promoted property, not a same-named decoy", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-trait-property-"));
    try {
      const traitLines = [
        "<?php",
        "namespace App;",
        "trait HasLabel {",
        "  public function label(): string { return $this->name; }",
        "}",
      ];
      const recordLines = [
        "<?php",
        "namespace App;",
        "class Record {",
        "  use HasLabel;",
        "  public function __construct(public string $name) {}",
        "  public function describe(): string { $obj = new Record('ok'); return $this->label() . $obj->label() . $this->name; }",
        "}",
      ];
      const decoyLines = [
        "<?php",
        "namespace Other;",
        "class Ghost { public function __construct(public string $name) {} }",
      ];
      const paths = await writeFixtureFiles(root, {
        "trait.php": traitLines.join("\n"),
        "record.php": recordLines.join("\n"),
        "decoy.php": decoyLines.join("\n"),
      });
      const traitProperty = { file: paths["trait.php"]!, line: 4, column: columnOf(traitLines, 4, "name") };
      const property = { file: paths["record.php"]!, line: 5, column: columnOf(recordLines, 5, "$name") };
      const decoyProperty = { file: paths["decoy.php"]!, line: 3, column: columnOf(decoyLines, 3, "$name") };
      const objectProperty = { file: paths["record.php"]!, line: 6, column: columnOf(recordLines, 6, "name") };
      const isFollowed = byEngine("a PHP trait that uses what its class has", true, false);
      const referenceSites = [
        ...(isFollowed ? [`${normalizePath(paths["trait.php"]!)}:4:${traitProperty.column}`] : []),
        `${normalizePath(paths["record.php"]!)}:5:${property.column}`,
        `${normalizePath(paths["record.php"]!)}:6:${objectProperty.column}`,
      ].sort();
      const cold = await buildProjectIndex(root, { cache: "off", threads: 1 });
      const firstDisk = await buildProjectIndex(root, { cache: "disk", threads: 1 });
      const reopenedDisk = await buildProjectIndex(root, { cache: "disk", threads: 1 });
      for (const index of [cold, firstDisk, reopenedDisk]) {
        const target = await goToDefinition(index, traitProperty);
        expect(target.status).toBe(isFollowed ? "ok" : "not_found");
        if (target.status === "ok") {
          expect(normalizePath(target.definition.file)).toBe(normalizePath(property.file));
          expect(target.definition.range.start.line).toBe(property.line);
        }
        const references = await findReferences(index, property);
        expect(references.status).toBe("ok");
        if (references.status !== "ok") throw new Error("Expected promoted property references");
        expect(references.referenceCoverage?.state).toBe(isFollowed ? "complete" : "partial");
        expect(
          references.references
            .map((reference) => {
              const start = reference.range.start;
              return `${normalizePath(reference.file)}:${start.line}:${start.column}`;
            })
            .sort(),
        ).toEqual(referenceSites);
        const decoyReferences = await findReferences(index, decoyProperty);
        expect(decoyReferences.status).toBe("ok");
        if (decoyReferences.status !== "ok") throw new Error("Expected decoy property's declaration");
        expect(
          decoyReferences.references.every(
            (reference) => normalizePath(reference.file) === normalizePath(decoyProperty.file),
          ),
        ).toBe(true);
        const graph = await buildSymbolGraphDetailed(index);
        const calls = graph.edges
          .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "describe")
          .map(
            (edge) =>
              `${graph.nodes.get(edge.to)?.name}:${normalizePath(graph.nodes.get(edge.to)!.file)}:${edge.site?.range.start.line}`,
          );
        expect(calls).toEqual([
          `label:${normalizePath(paths["trait.php"]!)}:6`,
          `label:${normalizePath(paths["trait.php"]!)}:6`,
        ]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("does not guess a promoted property when two classes use the same trait", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-trait-ambiguous-"));
    try {
      const traitLines = ["<?php", "trait Label {", "  public function label(): string { return $this->name; }", "}"];
      const firstLines = [
        "<?php",
        "class First {",
        "  use Label;",
        "  public function __construct(public string $name) {}",
        "}",
      ];
      const secondLines = [
        "<?php",
        "class Second {",
        "  use Label;",
        "  public function __construct(public string $name) {}",
        "}",
      ];
      const paths = await writeFixtureFiles(root, {
        "trait.php": traitLines.join("\n"),
        "first.php": firstLines.join("\n"),
        "second.php": secondLines.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      const traitProperty = { file: paths["trait.php"]!, line: 3, column: columnOf(traitLines, 3, "name") };
      expect((await goToDefinition(index, traitProperty)).status).toBe("not_found");
      for (const [file, lines] of [
        [paths["first.php"]!, firstLines],
        [paths["second.php"]!, secondLines],
      ] as const) {
        const references = await findReferences(index, {
          file,
          line: 4,
          column: columnOf(lines, 4, "$name"),
        });
        expect(references.status).toBe("ok");
        if (references.status !== "ok") throw new Error("Expected each promoted property declaration");
        expect(references.referenceCoverage?.state).toBe("partial");
        expect(references.references.map((reference) => normalizePath(reference.file))).toEqual([normalizePath(file)]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("keeps adapted trait method aliases unresolved rather than inventing a call target", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-trait-adapted-"));
    try {
      const traitLines = [
        "<?php",
        "trait A { public function label(): string { return 'A'; } }",
        "trait B { public function label(): string { return 'B'; } }",
      ];
      const recordLines = [
        "<?php",
        "class Record {",
        "  use A, B { A::label insteadof B; B::label as alternate; }",
        "  public function call(): string { return $this->alternate(); }",
        "}",
      ];
      const paths = await writeFixtureFiles(root, {
        "traits.php": traitLines.join("\n"),
        "record.php": recordLines.join("\n"),
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      expect(
        (
          await goToDefinition(index, {
            file: paths["record.php"]!,
            line: 4,
            column: columnOf(recordLines, 4, "alternate"),
          })
        ).status,
      ).toBe(byEngine("a PHP method that a class takes with a choice", "not_found", "ok"));
      const references = await findReferences(index, {
        file: paths["traits.php"]!,
        line: 3,
        column: columnOf(traitLines, 3, "label"),
      });
      expect(references.status).toBe("ok");
      if (references.status !== "ok") throw new Error("Expected the trait method's declaration");
      const isTaken = byEngine("a PHP method that a class takes with a choice", false, true);
      expect(references.referenceCoverage?.state).toBe(isTaken ? "complete" : "partial");
      const graph = await buildSymbolGraphDetailed(index);
      const callees = graph.edges.filter(
        (edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "call",
      );
      expect(callees.map((edge) => graph.nodes.get(edge.to)?.name)).toEqual(isTaken ? ["label"] : []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("does not bind adapted trait calls to an inherited same-name decoy", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-trait-adapted-parent-"));
    try {
      const traitLines = [
        "<?php",
        "trait A { public function shared(): string { return 'A'; } }",
        "trait B { public function shared(): string { return 'B'; } }",
      ];
      const baseLines = ["<?php", "class Base { public function shared(): string { return 'base'; } }"];
      const recordLines = [
        "<?php",
        "class Record extends Base {",
        "  use A, B { A::shared insteadof B; B::shared as alternate; }",
        "  public function run(): string {",
        "    $one = $this->shared();",
        "    $two = $this->alternate();",
        "    return $one . $two . parent::shared();",
        "  }",
        "}",
      ];
      const paths = await writeFixtureFiles(root, {
        "traits.php": traitLines.join("\n"),
        "base.php": baseLines.join("\n"),
        "record.php": recordLines.join("\n"),
      });
      const cold = await buildProjectIndex(root, { cache: "off", threads: 1 });
      const firstDisk = await buildProjectIndex(root, { cache: "disk", threads: 1 });
      const reopenedDisk = await buildProjectIndex(root, { cache: "disk", threads: 1 });
      for (const index of [cold, firstDisk, reopenedDisk]) {
        for (const line of [5, 6]) {
          const member = line === 5 ? "shared" : "alternate";
          const target = await goToDefinition(index, {
            file: paths["record.php"]!,
            line,
            column: columnOf(recordLines, line, member),
          });
          expect(target.status).toBe(byEngine("a PHP method that a class takes with a choice", "not_found", "ok"));
          if (target.status !== "ok") continue;
          expect(normalizePath(target.definition.file)).toBe(normalizePath(paths["traits.php"]!));
          expect(target.definition.range.start.line).toBe(line === 5 ? 2 : 3);
        }
        const parent = await goToDefinition(index, {
          file: paths["record.php"]!,
          line: 7,
          column: columnOf(recordLines, 7, "shared"),
        });
        expect(parent.status).toBe("ok");
        if (parent.status !== "ok") throw new Error("Expected PHP parent method");
        expect(parent.definition.range.start.line).toBe(2);
        expect(normalizePath(parent.definition.file)).toBe(normalizePath(paths["base.php"]!));
        const references = await findReferences(index, {
          file: paths["base.php"]!,
          line: 2,
          column: columnOf(baseLines, 2, "shared"),
        });
        expect(references.status).toBe("ok");
        if (references.status !== "ok") throw new Error("Expected PHP inherited method references");
        expect(references.referenceCoverage?.state).toBe(
          byEngine("a PHP method that a class takes with a choice", "partial", "complete"),
        );
        expect(
          references.references
            .map((reference) => `${path.basename(reference.file)}:${reference.range.start.line}`)
            .sort(),
        ).toEqual(["base.php:2", "record.php:7"]);
        const graph = await buildSymbolGraphDetailed(index);
        const calls = graph.edges
          .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "run")
          .map((edge) => `${edge.site?.range.start.line}:${path.basename(graph.nodes.get(edge.to)?.file ?? "")}`);
        expect(calls.sort()).toEqual([
          ...byEngine("a PHP method that a class takes with a choice", [], ["5:traits.php", "6:traits.php"]),
          "7:base.php",
        ]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("selects a method composed through nested traits over an inherited method across cold and reopened caches", async () => {
    await withPhpNestedTraitProject(PHP_NESTED_TRAIT_PROJECT, async (index, files, root) => {
      await expectPhpNestedTraitGoto(PHP_NESTED_TRAIT_PROJECT, index, files);
      await expectPhpNestedTraitReferences(PHP_NESTED_TRAIT_PROJECT, index, files, root);
      await expectPhpNestedTraitGraph(PHP_NESTED_TRAIT_PROJECT, index, files);
    });
  });

  it("leaves a member unresolved, never inherited, when a composed trait is not indexed", async () => {
    await withPhpNestedTraitProject(PHP_UNPROVEN_TRAIT_PROJECT, async (index, files, root) => {
      await expectPhpNestedTraitGoto(PHP_UNPROVEN_TRAIT_PROJECT, index, files);
      await expectPhpNestedTraitReferences(PHP_UNPROVEN_TRAIT_PROJECT, index, files, root);
      await expectPhpNestedTraitGraph(PHP_UNPROVEN_TRAIT_PROJECT, index, files);
    });
  });

  it("reports an unindexed PHP trait only against PHP definitions", async () => {
    const files = {
      "base.php": "<?php\nclass Base { public function foo() { return 1; } }\n",
      "use.php":
        "<?php\nclass Ext extends Base { use \\Vendor\\Missing; public function run() { return $this->foo(); } }\n",
      "other.ts": "export class Other {\n  foo(): number {\n    return 2;\n  }\n}\n",
    };
    await withPhpFiles(files, async (index, paths) => {
      const php = await findReferences(index, { file: paths["base.php"]!, line: 2, column: 30 });
      expect(php.status === "ok" ? php.referenceCoverage.reasons : null).toEqual([
        byEngine("the reason of an open PHP list", "unindexed_trait", "unresolved_import"),
      ]);
      const other = await findReferences(index, { file: paths["other.ts"]!, line: 2, column: 3 });
      expect(other.status).toBe("ok");
      expect(other.status === "ok" ? (other.referenceCoverage.reasons ?? []) : null).not.toContain("unindexed_trait");
    });
  });

  it("resolves the reported nested-trait call to the inner trait method, not the inherited one", async () => {
    const lines = [
      "<?php",
      'trait Inner { public function foo() { return "inner"; } }',
      "trait Outer { use Inner; }",
      'class Base { public function foo() { return "base"; } }',
      "class C extends Base { use Outer; public function run() { return $this->foo(); } }",
    ];
    await withPhpFiles({ "repro.php": lines.join("\n") }, async (index, paths) => {
      const file = paths["repro.php"]!;
      const call = await goToDefinition(index, { file, line: 5, column: columnOf(lines, 5, "foo") });
      expect(call.status).toBe("ok");
      expect(call.status === "ok" ? call.definition.range.start.line : 0).toBe(2);
      const referenceSites = async (line: number) => {
        const result = await findReferences(index, { file, line, column: columnOf(lines, line, "foo") });
        if (result.status !== "ok") throw new Error("Expected references");
        return {
          lines: result.references.map((site) => site.range.start.line).sort(),
          state: result.referenceCoverage.state,
        };
      };
      expect(await referenceSites(2)).toEqual({ lines: [2, 5], state: "complete" });
      expect(await referenceSites(4)).toEqual({ lines: [4], state: "complete" });
      const graph = await buildSymbolGraphDetailed(index);
      const inner = index.byFile
        .get(fileIdentityKey(file))!
        .locals.find((local) => local.localName === "foo" && local.range.start.line === 2);
      expect(inner).toBeDefined();
      const targets = graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "run")
        .map((edge) => edge.to);
      expect(targets).toEqual([defNodeId(inner!)]);
    });
  });
});

describe("PHP removed duplicate declarations", () => {
  it.each(DUPLICATE_DECLARATION_CASES.filter((candidate) => candidate.languageId === "php"))(
    "follows the first declaring file after the $declarer duplicate is removed by $mutation, then restores it",
    async ({ fixture, mutation, declarer }) => {
      await withDuplicateDeclarations(fixture, { cache: "disk", mutation, declarer }, async (project) => {
        expectDuplicateRemovalMatchesColdBuilds(fixture, project);
      });
    },
  );
});

describe("PHP restored declaration imports", () => {
  it.each(RESTORED_DECLARATION_FIXTURES.filter((fixture) => fixture.languageId === "php"))(
    "restores a namespace import when its class returns in a non-path-matching file",
    async (fixture) => {
      await withRestoredDeclarationImport(fixture, "disk", async ({ restored, cold, owner, consumer, decoy }) => {
        expect(declarationImportTargets(restored, consumer)).toEqual(declarationImportTargets(cold, consumer));
        expect(declarationImportTargets(restored, consumer)).toEqual([`file:${fileIdentityKey(owner)}`]);
        expect(declarationImportTargets(restored, consumer)).not.toContain(`file:${fileIdentityKey(decoy)}`);
      });
    },
  );
});

describe("PHP namespace-only declaration moves", () => {
  it.each([
    ["a sibling namespace", "Lib2"],
    ["a deeper namespace", "Lib\\Sub"],
  ])(
    "binds a class import after the class moves from %s into the imported namespace, and unbinds it on the way back",
    async (_name, from) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-namespace-move-"));
      try {
        const declaration = (namespace: string): string => `<?php\nnamespace ${namespace};\nclass Gadget {}\n`;
        const consumerLines = [
          "<?php",
          "namespace App;",
          "use Lib\\Gadget;",
          "function consume(Gadget $value): Gadget { return $value; }",
          "",
        ];
        const files = await writeFixtureFiles(root, {
          "lib/Gadget.php": declaration(from),
          "app/Use.php": consumerLines.join("\n"),
          "other/Decoy.php": declaration("Decoy"),
        });
        const declarer = files["lib/Gadget.php"]!;
        const consumer = files["app/Use.php"]!;
        const decoy = files["other/Decoy.php"]!;
        const options = { cache: "disk", threads: 1 } as const;
        await buildProjectIndex(root, options);
        const query = { file: consumer, line: 4, column: columnOf(consumerLines, 4, "Gadget") };
        const declarationSite = {
          file: declarer,
          line: 3,
          column: columnOf(declaration("Lib").split("\n"), 3, "Gadget"),
        };

        await writeFile(declarer, declaration("Lib"), "utf8");
        const moved = await buildProjectIndexIncremental(root, options);
        const movedCold = await buildProjectIndex(root, { cache: "off", threads: 1 });
        expect(declarationImportTargets(moved, consumer)).toEqual([`file:${fileIdentityKey(declarer)}`]);
        expect(declarationImportTargets(moved, consumer)).toEqual(declarationImportTargets(movedCold, consumer));
        expect(declarationImportTargets(moved, consumer)).not.toContain(`file:${fileIdentityKey(decoy)}`);
        const definition = await goToDefinition(moved, query);
        expect(definition).toEqual(await goToDefinition(movedCold, query));
        expect(definition.status).toBe("ok");
        if (definition.status !== "ok") throw new Error("expected the moved class to be navigable");
        expect(fileIdentityKey(definition.definition.file)).toBe(fileIdentityKey(declarer));
        const references = await findReferences(moved, declarationSite);
        expect(references).toEqual(await findReferences(movedCold, declarationSite));
        expect(references.status).toBe("ok");
        if (references.status !== "ok") throw new Error("expected references to the moved class");
        expect(
          references.references.some(
            (reference) =>
              fileIdentityKey(reference.file) === fileIdentityKey(consumer) && reference.range.start.line === 4,
          ),
        ).toBe(true);
        expect(
          references.references.some((reference) => fileIdentityKey(reference.file) === fileIdentityKey(decoy)),
        ).toBe(false);

        await writeFile(declarer, declaration(from), "utf8");
        const back = await buildProjectIndexIncremental(root, options);
        const backCold = await buildProjectIndex(root, { cache: "off", threads: 1 });
        expect(declarationImportTargets(back, consumer)).toEqual(["external:Lib\\Gadget"]);
        expect(declarationImportTargets(back, consumer)).toEqual(declarationImportTargets(backCold, consumer));
        expect(await goToDefinition(back, query)).toEqual(await goToDefinition(backCold, query));
        expect((await goToDefinition(back, query)).status).toBe("not_found");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("PHP path-fallback declaration proof", () => {
  for (const mapping of PHP_PATH_MAPPINGS) {
    it.each(PHP_PATH_IMPORT_FORMS)(
      `checks the qualified $name declaration before binding a ${mapping} path`,
      async (form) => {
        const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-path-proof-"));
        try {
          const fixture = phpPathFallbackFixture(mapping, form, true);
          const files = await writeFixtureFiles(root, { ...fixture.files, [fixture.owner]: fixture.missingSource });
          const consumer = files["Use.php"]!;
          const missing = await buildProjectIndex(root, { cache: "off", threads: 1 });
          expect(declarationImportTargets(missing, consumer)).toEqual(["external:App\\Gadget"]);
          expect(missing.byFile.get(fileIdentityKey(consumer))?.imports[0]?.resolved).toEqual({
            external: "App\\Gadget",
          });

          await writeFile(files[fixture.owner]!, fixture.ownerSource, "utf8");
          const present = await buildProjectIndex(root, { cache: "off", threads: 1 });
          expect(declarationImportTargets(present, consumer)).toEqual([
            `file:${fileIdentityKey(files[fixture.owner]!)}`,
          ]);
          expect(declarationImportTargets(present, consumer)).not.toContain(
            `file:${fileIdentityKey(files["Decoy.php"]!)}`,
          );
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    );

    it(`preserves namespace-prefix aliases beside a misleading ${mapping} filename`, async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-prefix-proof-"));
      try {
        const fixture = phpPathFallbackFixture(mapping);
        const prefixOwner = mapping === "plain" ? "App/Models.php" : "src/Models.php";
        // Composer looks for the whole name below a PSR-0 directory. Only the older rules leave the prefix out.
        const psr0 = byEngine(
          "a PHP class beside the place of the autoloader",
          "src/Models/User.php",
          "src/App/Models/User.php",
        );
        const userOwners = { plain: "App/Models/User.php", psr4: "src/Models/User.php", psr0 };
        const userOwner = userOwners[mapping];
        // Under Composer the competing import is mapped too; an unmapped namespace stays external and proves nothing.
        const otherOwners = { plain: "Other.php", psr4: "other/User.php", psr0: "other/Other/User.php" };
        const otherOwner = otherOwners[mapping];
        const composerKind = mapping === "psr4" ? "psr-4" : "psr-0";
        const composerFiles =
          mapping === "plain"
            ? {}
            : {
                "composer.json": JSON.stringify({
                  autoload: { [composerKind]: { "App\\": "src/", "Other\\": "other/" } },
                }),
              };
        const lines = [
          "<?php",
          "namespace Client;",
          "use App\\Models;",
          // A fallback that read `Models\User` through its last name would bind this unrelated import.
          "use Other\\User;",
          "function consume() { return new Models\\User(); }",
          "function suffix() { return new User(); }",
        ];
        const files = await writeFixtureFiles(root, {
          ...fixture.files,
          [prefixOwner]: "<?php namespace Wrong; class Models {}",
          [userOwner]: "<?php namespace App\\Models; class User {}",
          ...composerFiles,
          [otherOwner]: "<?php namespace Other; class User {}",
          "Use.php": lines.join("\n"),
          "Function.php": "<?php\nuse function App\\Models;\n",
        });
        const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
        const useFile = files["Use.php"]!;
        const userKey = fileIdentityKey(files[userOwner]!);
        const otherKey = fileIdentityKey(files[otherOwner]!);
        expect(declarationImportTargets(index, useFile)).toContain(`file:${userKey}`);
        expect(declarationImportTargets(index, useFile)).not.toContain(`file:${fileIdentityKey(files[prefixOwner]!)}`);
        expect(declarationImportTargets(index, files["Function.php"]!)).toEqual(["external:App\\Models"]);
        const binding = index.byFile.get(fileIdentityKey(useFile))?.imports[0];
        expect(binding?.from).toBe("App\\Models");
        const prefixed = byEngine("the file where a PHP class should be", userKey, false);
        expect(typeof binding?.resolved === "string" && fileIdentityKey(binding.resolved)).toBe(prefixed);

        // The prefixed name reaches the namespace's own class, and the same-last-name import keeps its own.
        for (const [line, ownerKey] of [
          [5, userKey],
          [6, otherKey],
        ] as const) {
          const hit = await goToDefinition(index, { file: useFile, line, column: columnOf(lines, line, "User") });
          expect(hit.status === "ok" && fileIdentityKey(hit.definition.file), `goto line ${line}`).toBe(ownerKey);
        }
        const graph = await buildSymbolGraphDetailed(index);
        const instantiated = (caller: string): string[] =>
          graph.edges
            .filter((edge) => edge.label === "instantiates" && graph.nodes.get(edge.from)?.name === caller)
            .map((edge) => fileIdentityKey(graph.nodes.get(edge.to)!.file));
        expect(instantiated("consume")).toEqual([userKey]);
        expect(instantiated("suffix")).toEqual([otherKey]);
        for (const [owner, declarationColumn, siteLine, otherSiteLine] of [
          [userOwner, "<?php namespace App\\Models; class User {}".indexOf("User") + 1, 5, 6],
          [otherOwner, "<?php namespace Other; class User {}".indexOf("User") + 1, 6, 5],
        ] as const) {
          const references = await findReferences(index, {
            file: files[owner]!,
            line: 1,
            column: declarationColumn,
          });
          expect(references.status).toBe("ok");
          if (references.status !== "ok") throw new Error("Expected PHP class references");
          const useLines = references.references
            .filter((site) => fileIdentityKey(site.file) === fileIdentityKey(useFile))
            .map((site) => site.range.start.line);
          expect(useLines, `${owner} references`).toContain(siteLine);
          expect(useLines, `${owner} references`).not.toContain(otherSiteLine);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it(`retains the ${mapping} path when the candidate cannot be parsed`, async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-unparsed-proof-"));
      try {
        const fixture = phpPathFallbackFixture(mapping);
        const files = await writeFixtureFiles(root, {
          ...fixture.files,
          [fixture.owner]: `<?php\n/*${"x".repeat(DEFAULT_NATIVE_SOURCE_MAX_BYTES)}*/\n`,
        });
        const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
        expect(declarationImportTargets(index, files["Use.php"]!)).toEqual([
          byEngine(
            "the file where a PHP class should be",
            `file:${fileIdentityKey(files[fixture.owner]!)}`,
            "external:App\\Gadget",
          ),
        ]);
        expect(index.byFile.get(fileIdentityKey(files[fixture.owner]!))?.locals).toEqual([]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }

  it("keeps file includes independent of the declarations they contain", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-include-proof-"));
    try {
      const files = await writeFixtureFiles(root, {
        "App/Gadget.php": "<?php namespace App; class Different {}",
        "Use.php": "<?php\nrequire_once 'App/Gadget.php';\n",
      });
      const index = await buildProjectIndex(root, { cache: "off" });
      expect(declarationImportTargets(index, files["Use.php"]!)).toEqual([
        `file:${fileIdentityKey(files["App/Gadget.php"]!)}`,
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("PHP path-proof native extraction reuse", () => {
  it("extracts each indexed file once and refreshes memory-cached proofs after a declaration changes", async () => {
    useTypeScriptEngine("parsed files");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-proof-extraction-"));
    try {
      const fixture = phpPathFallbackFixture("psr4");
      const files = await writeFixtureFiles(root, fixture.files);
      const state = loadBinding();
      if (!state.loaded || !state.binding.extractLanguage) throw new Error("Native addon required for PHP extraction");
      const extractLanguage = state.binding.extractLanguage;
      const extractedSources: string[] = [];
      __setNativeTreeSitterBindingForTests({
        ...state,
        binding: {
          ...state.binding,
          extractLanguage: (source, querySetId) => {
            extractedSources.push(source);
            return extractLanguage(source, querySetId);
          },
        },
      });
      const options = { cache: "memory" as const, useNativeWorkers: false, threads: 1 };
      const initial = await buildProjectIndex(root, options);
      const owner = files[fixture.owner]!;
      const consumer = files["Use.php"]!;
      expect(declarationImportTargets(initial, consumer)).toEqual([`file:${fileIdentityKey(owner)}`]);
      const expectedSources = Object.entries(fixture.files)
        .filter(([name]) => name.endsWith(".php"))
        .map(([, source]) => source);
      expect(extractedSources.sort()).toEqual(expectedSources.sort());

      for (const [source, expected] of [
        [fixture.missingSource, ["external:App\\Gadget"]],
        [fixture.ownerSource, [`file:${fileIdentityKey(owner)}`]],
      ] as const) {
        extractedSources.length = 0;
        await writeFile(owner, source, "utf8");
        const updated = await buildProjectIndexIncremental(root, options);
        expect(declarationImportTargets(updated, consumer)).toEqual(expected);
        expect(extractedSources.sort()).toEqual([source, fixture.files["Use.php"]!].sort());
      }
    } finally {
      __resetNativeTreeSitterBindingForTests();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("extracts each indexed PHP file once through native workers with the serial import results", async () => {
    useTypeScriptEngine("native workers");
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-worker-extraction-"));
    try {
      const fixture = phpPathFallbackFixture("psr4");
      const files = await writeFixtureFiles(root, fixture.files);
      const serial = await buildProjectIndex(root, { cache: "off", useNativeWorkers: false, threads: 1 });
      const report: BuildReport = { timings: {} };
      const workers = await buildProjectIndex(root, {
        cache: "off",
        useNativeWorkers: true,
        nativeThreads: 1,
        threads: 1,
        keepParsed: true,
        report,
      });
      const phpFileCount = Object.keys(fixture.files).filter((name) => name.endsWith(".php")).length;
      expect(report.workerPool?.enabled).toBe(true);
      expect(report.workerPool?.tasksFailed).toBe(0);
      expect(report.workerPool?.tasksSubmitted).toBe(phpFileCount);
      const retained = workers.parsed?.get(fileIdentityKey(files["Use.php"]!));
      expect(retained?.sup.id).toBe("php");
      expect(retained?.nativeQueries).toBeUndefined();
      expect(declarationImportTargets(workers, files["Use.php"]!)).toEqual([
        `file:${fileIdentityKey(files[fixture.owner]!)}`,
      ]);
      for (const file of Object.values(files)) {
        expect(declarationImportTargets(workers, file)).toEqual(declarationImportTargets(serial, file));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("PHP incomplete path-candidate proof", () => {
  for (const mapping of PHP_PATH_MAPPINGS) {
    for (const form of PHP_PATH_IMPORT_FORMS.filter((entry) => entry.name === entry.role)) {
      it.each(PHP_INCOMPLETE_DECLARATION_SOURCES)(
        `preserves ${mapping} ${form.role} resolution for $name`,
        async ({ source }) => {
          const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-incomplete-proof-"));
          try {
            const fixture = phpPathFallbackFixture(mapping, form);
            const files = await writeFixtureFiles(root, { ...fixture.files, [fixture.owner]: source });
            const owner = files[fixture.owner]!;
            const consumer = files["Use.php"]!;
            // Composer filename mappings are class-only; plain paths also serve function and const imports.
            const hasPathFallback = mapping === "plain" || form.role === "class";
            const expectedTargets =
              hasPathFallback && byEngine("the file where a PHP class should be", true, false)
                ? [`file:${fileIdentityKey(owner)}`]
                : ["external:App\\Gadget"];
            const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
            expect(index.byFile.get(fileIdentityKey(owner))?.parseErrorRanges?.length).toBeGreaterThan(0);
            expect(declarationImportTargets(index, consumer)).toEqual(expectedTargets);
            expect(declarationImportTargets(index, consumer)).not.toContain(
              `file:${fileIdentityKey(files["Decoy.php"]!)}`,
            );
            const result = await goToDefinition(index, {
              file: consumer,
              line: 4,
              column: columnOf(fixture.lines, 4, "Gadget"),
            });
            expect(result.status).toBe("not_found");
            const graph = await buildSymbolGraphDetailed(index);
            expect(graph.edges.filter((edge) => graph.nodes.get(edge.from)?.name === "consume")).toEqual([]);
          } finally {
            await rm(root, { recursive: true, force: true });
          }
        },
      );
    }
  }
});

describe("PHP namespace region collection", () => {
  it.each(["semicolon", "braced"] as const)(
    "maps %s namespaces in one root pass, including reversed declaration order",
    async (style) => {
      const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-namespace-regions-"));
      try {
        const lines = ["<?php"];
        if (style === "braced") lines.push("namespace { function globalFn() { return -1; } }");
        const decoyLines: number[] = [];
        for (let namespace = 0; namespace < 4; namespace += 1) {
          lines.push(`namespace N${namespace}${style === "braced" ? " {" : ";"}`);
          lines.push("class Box {}", `const TOKEN = ${namespace};`);
          for (let fn = 0; fn < 64; fn += 1) {
            lines.push(`function f${fn}() { return ${namespace * 1000 + fn}; }`);
            if (fn === 63) decoyLines.push(lines.length);
          }
          if (style === "braced") lines.push("}");
        }
        const useLines = [
          "<?php",
          "namespace Client;",
          "use function N3\\f63;",
          "function consume() { return f63(); }",
        ];
        const files = await writeFixtureFiles(root, {
          "Functions.php": lines.join("\n"),
          "Use.php": useLines.join("\n"),
        });
        const parsed = await parseFile(files["Functions.php"]!);
        if (!parsed.nativeQueries) throw new Error("Expected native PHP extraction queries");
        const module = collectLocalsAndExportsFromSource(files["Functions.php"]!, parsed.source, parsed.sup, [], {
          tree: parsed.tree,
          nativeQueries: parsed.nativeQueries,
        });
        const rootChildren = parsed.tree.rootNode.namedChildren.length;
        const childReads = vi.spyOn(parsed.tree.rootNode, "child");
        const positionLookups = vi.spyOn(parsed.tree.rootNode, "descendantForPosition");
        const names = collectPhpModuleImportNames({ ...module, locals: [...module.locals].reverse() }, parsed);
        expect(names.incomplete).toBe(false);
        expect(names.functions.size).toBe(style === "braced" ? 257 : 256);
        expect(names.functions.has("globalfn")).toBe(style === "braced");
        expect(names.classes.size).toBe(4);
        expect(names.consts.size).toBe(4);
        for (let namespace = 0; namespace < 4; namespace += 1) {
          expect(names.functions.has(`n${namespace}\\f0`)).toBe(true);
          expect(names.functions.has(`n${namespace}\\f63`)).toBe(true);
          expect(names.classes.has(`n${namespace}\\box`)).toBe(true);
          expect(names.consts.has(`n${namespace}\\TOKEN`)).toBe(true);
          expect(names.consts.has(`n${namespace}\\token`)).toBe(false);
        }
        expect(childReads.mock.calls.length).toBeLessThanOrEqual(rootChildren + 1);
        expect(positionLookups).not.toHaveBeenCalled();
        childReads.mockRestore();
        positionLookups.mockRestore();

        const index = await buildProjectIndex(root, { cache: "off", threads: 1 });
        const result = await goToDefinition(index, {
          file: files["Use.php"]!,
          line: 4,
          column: columnOf(useLines, 4, "f63"),
        });
        expect(result.status).toBe("ok");
        if (result.status !== "ok") throw new Error("Expected exact PHP namespace function");
        expect(result.definition.range.start.line).toBe(decoyLines[3]);
        const references = await findReferences(index, {
          file: result.definition.file,
          line: result.definition.range.start.line,
          column: result.definition.range.start.column,
        });
        expect(references.status).toBe("ok");
        if (references.status !== "ok") throw new Error("Expected namespaced PHP function references");
        expect(
          references.references.some((site) => site.file === files["Use.php"] && site.range.start.line === 4),
        ).toBe(true);
        expect(
          references.references.some(
            (site) => site.file === files["Functions.php"] && decoyLines.slice(0, 3).includes(site.range.start.line),
          ),
        ).toBe(false);
        const graph = await buildSymbolGraphDetailed(index);
        const calls = graph.edges.filter(
          (edge) => edge.label === "calls" && graph.nodes.get(edge.from)?.name === "consume",
        );
        expect(calls.map((edge) => edge.to)).toEqual([defNodeId(result.definition)]);
      } finally {
        vi.restoreAllMocks();
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("PHP qualified-name matrix cells: uses edges and competing references", () => {
  // The matrix harness proves goto, the calls or instantiates edge, and that the competing declaration is not the
  // answer. These cells also need the `uses` edge to the declaration and the competing declaration's own references:
  // its name, plus the import that really names it.
  const cases = [
    { id: "php/qualified-call", decoyReferences: ["decoy.php:5"] },
    { id: "php/qualified-call-imported-suffix-decoy", decoyReferences: ["decoy.php:3", "use.php:4"] },
    { id: "php/namespaced-construction", decoyReferences: ["decoy.php:3"] },
    { id: "php/alias-prefixed-construction-imported-suffix-decoy", decoyReferences: ["decoy.php:3", "use.php:4"] },
  ] as const;

  it.each(cases)("$id records the uses edge and leaves the competing declaration its own references", async (test) => {
    const cell = phpCells.find((candidate) => candidate.id === test.id);
    if (!cell || cell.expected === "not_found" || !cell.edge) throw new Error(`Expected resolved PHP cell ${test.id}`);
    const { edge } = cell;
    const variants: { files: Readonly<Record<string, string>>; expected: TokenAddress; decoy: TokenAddress }[] = [
      { files: cell.files, expected: cell.expected, decoy: cell.decoy },
    ];
    if (cell.moved) {
      variants.push({ files: cell.moved.files, expected: cell.moved.expected, decoy: cell.moved.decoy ?? cell.decoy });
    }
    for (const variant of variants) {
      const fixture = await buildConsumerAgreementFixture("cg-php-qualified-cell-", variant.files);
      try {
        const from = { file: edge.fromFile, name: edge.fromName };
        const site = {
          file: cell.use.file,
          line: cell.use.line,
          token: cell.use.token,
          ...(cell.use.occurrence ? { occurrence: cell.use.occurrence } : {}),
        };
        await assertConsumerAgreement(fixture, {
          ...site,
          expected: { file: variant.expected.file, line: variant.expected.line },
          requireCompleteCoverage: true,
          edges: [
            { label: "uses", from },
            { label: edge.label, from },
          ],
        });
        await assertConsumerAgreement(fixture, {
          ...site,
          mustNotMatch: variant.decoy,
          provablyNotAReference: true,
          absentEdge: { label: "uses", from },
        });

        const decoySource = fixture.sources[variant.decoy.file]!.split("\n");
        const references = await findReferences(fixture.index, {
          file: fixture.paths[variant.decoy.file]!,
          line: variant.decoy.line,
          column: columnOf(decoySource, variant.decoy.line, variant.decoy.token),
        });
        expect(references.status).toBe("ok");
        if (references.status !== "ok") throw new Error("Expected competing declaration references");
        expect(references.referenceCoverage.state).toBe("complete");
        expect(
          references.references
            .map((ref) => {
              const file = Object.entries(fixture.paths).find(([, absolute]) => absolute === normalizePath(ref.file));
              return `${file?.[0]}:${ref.range.start.line}`;
            })
            .sort(),
        ).toEqual(test.decoyReferences);
      } finally {
        await disposeConsumerAgreementFixture(fixture);
      }
    }
  });
});

describe("PHP namespace prefix over duplicate declarations", () => {
  // Documented limit (docs/language-parity.md, PHP limits): when several files declare the same class, the import
  // binds one of them even where Composer maps the namespace, so every declaration still claims the prefixed
  // reference in `findReferences` while the detailed graph records no edge. This pins main's behavior, not a goal.
  const declaration = "<?php namespace App\\Models; class User {}";
  const consumer = [
    "<?php",
    "namespace Client;",
    "use App\\Models;",
    "function consume() { return new Models\\User(); }",
    "",
  ];
  it.each([
    {
      name: "no Composer mapping",
      files: { "First/User.php": declaration, "Second/User.php": declaration },
      selected: "First/User.php",
      other: "Second/User.php",
    },
    {
      // `Copy/` sorts before `src/`, so choosing `src/` shows the Composer mapping, not path order, selected it.
      name: "a Composer psr-4 mapping",
      files: {
        "composer.json": JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }),
        "src/Models/User.php": declaration,
        "Copy/User.php": declaration,
      },
      selected: "src/Models/User.php",
      other: "Copy/User.php",
    },
  ])("binds the prefixed class to one declaration while both claim the reference: $name", async (test) => {
    await withPhpFiles({ ...test.files, "Use.php": consumer.join("\n") }, async (index, paths) => {
      const hit = await goToDefinition(index, {
        file: paths["Use.php"]!,
        line: 4,
        column: columnOf(consumer, 4, "User"),
      });
      const selected = fileIdentityKey(paths[test.selected]!);
      // Without a manifest, nobody knows which of the files a run loads.
      const isOpen = byEngine("a PHP class that several files declare", false, test.name === "no Composer mapping");
      expect(hit.status === "ok" && fileIdentityKey(hit.definition.file)).toBe(!isOpen && selected);
      const isShared = byEngine("a PHP class that several files declare", true, false);
      for (const owner of [test.selected, test.other]) {
        const references = await findReferences(index, {
          file: paths[owner]!,
          line: 1,
          column: declaration.indexOf("User") + 1,
        });
        expect(references.status).toBe("ok");
        if (references.status !== "ok") throw new Error("Expected PHP class references");
        const useLines = references.references
          .filter((site) => fileIdentityKey(site.file) === fileIdentityKey(paths["Use.php"]!))
          .map((site) => site.range.start.line);
        const isUsed = isShared || (!isOpen && owner === test.selected);
        expect(useLines.includes(4), `${owner} references`).toBe(isUsed);
        if (isOpen) expect(references.referenceCoverage.state).toBe("partial");
      }
      const graph = await buildSymbolGraphDetailed(index);
      const consumeEdges = graph.edges.filter(
        (edge) => graph.nodes.get(edge.from)?.name === "consume" && ["instantiates", "uses"].includes(edge.label ?? ""),
      );
      const targets = consumeEdges.map((edge) => fileIdentityKey(graph.nodes.get(edge.to)!.file));
      expect([...new Set(targets)]).toEqual(isShared || isOpen ? [] : [selected]);
    });
  });
});

describe("PHP guarded declarations beside an unrelated Composer autoload set", () => {
  const guarded = (guard: string): string =>
    [
      "<?php",
      "namespace Lib;",
      `${guard} {`,
      "    class Gadget",
      "    {",
      "        public static function ping(): int { return 40; }",
      "    }",
      "}",
      "",
    ].join("\n");
  const plain = "<?php\nnamespace Lib;\nclass Gadget\n{\n    public static function ping(): int { return 41; }\n}\n";
  const consumer = [
    "<?php",
    "namespace Client;",
    "require_once 'z/Gadget.php';",
    "use Lib\\Gadget;",
    "function make() { return new Gadget(); }",
    "function pingIt() { return Gadget::ping(); }",
    "",
  ];
  const unrelatedAutoloads = [
    {
      name: "psr-4, files, and classmap entries",
      autoload: { "psr-4": { "Vendor\\": "vendor/src/" }, files: ["boot.php"], classmap: ["vendor/classes/"] },
    },
    { name: "psr-0 entries", autoload: { "psr-0": { Vendor_: "vendor/lib/" } } },
  ];
  const guards = [
    ["if (false)", "complete"],
    ["if (!class_exists('Lib\\\\Gadget'))", "partial"],
  ] as const;

  for (const [guard, coverage] of guards) {
    it.each(unrelatedAutoloads)(`keeps the required declaration, not one under \`${guard}\`: $name`, async (set) => {
      const files = {
        "composer.json": JSON.stringify({ autoload: set.autoload }),
        "boot.php": "<?php\nfunction boot() {}\n",
        "vendor/src/Thing.php": "<?php\nnamespace Vendor;\nclass Thing {}\n",
        "vendor/classes/Legacy.php": "<?php\nclass Legacy {}\n",
        "vendor/lib/Vendor/Old.php": "<?php\nnamespace Vendor;\nclass Old {}\n",
        "a/Gadget.php": guarded(guard),
        "z/Gadget.php": plain,
        "use.php": consumer.join("\n"),
      };
      await withPhpFiles(files, async (index, paths) => {
        const required = fileIdentityKey(paths["z/Gadget.php"]!);
        const use = paths["use.php"]!;
        const construct = await goToDefinition(index, { file: use, line: 5, column: columnOf(consumer, 5, "Gadget") });
        expect(construct.status === "ok" && fileIdentityKey(construct.definition.file)).toBe(required);
        const staticCall = await goToDefinition(index, {
          file: use,
          line: 6,
          column: columnOf(consumer, 6, "::ping") + 2,
        });
        expect(staticCall.status === "ok" && fileIdentityKey(staticCall.definition.file)).toBe(required);

        const classReferences = async (file: string, source: string, line: number) => {
          const column = columnOf(source.split("\n"), line, "Gadget");
          const result = await findReferences(index, { file, line, column });
          if (result.status !== "ok") throw new Error("Expected PHP class references");
          return result;
        };
        const requiredRefs = await classReferences(paths["z/Gadget.php"]!, plain, 3);
        expect(requiredRefs.referenceCoverage.state).toBe(coverage);
        expect(
          requiredRefs.references
            .filter((site) => fileIdentityKey(site.file) === fileIdentityKey(use))
            .map((site) => site.range.start.line),
        ).toEqual([4, 5, 6]);
        const guardedRefs = await classReferences(paths["a/Gadget.php"]!, guarded(guard), 4);
        expect(guardedRefs.referenceCoverage.state).toBe(coverage);
        if (coverage === "partial") {
          for (const { referenceCoverage } of [requiredRefs, guardedRefs]) {
            expect(referenceCoverage.unaccountedOccurrence?.range.start.line).toBe(3);
            expect(fileIdentityKey(referenceCoverage.unaccountedOccurrence!.file)).toBe(
              fileIdentityKey(paths["a/Gadget.php"]!),
            );
          }
        }
        expect(guardedRefs.references.map((site) => fileIdentityKey(site.file))).toEqual([
          fileIdentityKey(paths["a/Gadget.php"]!),
        ]);

        const graph = await buildSymbolGraphDetailed(index);
        const edgeTargets = (caller: string, label: string): string[] =>
          graph.edges
            .filter((edge) => edge.label === label && graph.nodes.get(edge.from)?.name === caller)
            .map((edge) => fileIdentityKey(graph.nodes.get(edge.to)!.file));
        expect(edgeTargets("make", "instantiates")).toEqual([required]);
        expect(edgeTargets("pingIt", "calls")).toEqual([required]);
        // The require proves the class for the `uses` edge too, as it does for goto and the two edges above.
        expect(edgeTargets("make", "uses")).toEqual([required]);
        expect(edgeTargets("pingIt", "uses")).toEqual([required]);
      });
    });
  }
});

describe("PHP imports that a require proves under a composer.json that does not map them", () => {
  // The composer.json maps only `App\`, so the `use` of `Lib\Gadget` binds through the require. goto, references, every
  // edge, and a rename read that one rule; a function that names the class only as a parameter type gets its `uses`
  // edge. `Other\Gadget` shares the short name and is never an answer.
  const gadget = [
    "<?php",
    "namespace Lib;",
    "class Gadget",
    "{",
    "    public static function make(): int { return 1; }",
    "}",
    "",
  ];
  const decoy = ["<?php", "namespace Other;", "class Gadget {}", ""];
  const filesWith = (requireLine: string): Record<string, string> => ({
    "composer.json": JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }),
    "lib/Gadget.php": gadget.join("\n"),
    "other/Gadget.php": decoy.join("\n"),
    "src/App.php": [
      "<?php",
      "namespace App;",
      requireLine,
      "use Lib\\Gadget;",
      "function build() { return new Gadget(); }",
      "function produce() { return Gadget::make(); }",
      "function typed(Gadget $gadget): void {}",
      "",
    ].join("\n"),
  });
  const sites = [4, 5, 6, 7].map((line) => ({ file: "src/App.php", line, token: "Gadget" }));

  it("binds every site and records each edge through the require, never to the same-named class", async () => {
    const sources = filesWith('require_once __DIR__ . "/../lib/Gadget.php";');
    await withPhpFiles(sources, async (index, _paths, root) => {
      const project = { root, sources };
      for (const site of sites) {
        expect(await phpGotoAnswer(index, project, site), `goto line ${site.line}`).toBe("lib/Gadget.php:3");
      }
      expect(await phpEdgesFrom(index, project, "build")).toEqual([
        "instantiates lib/Gadget.php#Gadget",
        "uses lib/Gadget.php#Gadget",
      ]);
      expect(await phpEdgesFrom(index, project, "produce")).toEqual([
        "calls lib/Gadget.php#make",
        "uses lib/Gadget.php#Gadget",
      ]);
      expect(await phpEdgesFrom(index, project, "typed")).toEqual(["uses lib/Gadget.php#Gadget"]);
      expect(await phpReferencesAnswer(index, project, { file: "lib/Gadget.php", line: 3, token: "Gadget" })).toEqual({
        state: "complete",
        reasons: [],
        affected: [],
        sites: ["lib/Gadget.php:3", "src/App.php:4", "src/App.php:5", "src/App.php:6", "src/App.php:7"],
      });
      expect(await phpReferencesAnswer(index, project, { file: "other/Gadget.php", line: 3, token: "Gadget" })).toEqual(
        { state: "complete", reasons: [], affected: [], sites: ["other/Gadget.php:3"] },
      );
    });
  });

  it("renames every site the require proves, and none for the same-named class", async () => {
    const sources = filesWith('require_once __DIR__ . "/../lib/Gadget.php";');
    await withPhpFiles(sources, async (_index, _paths, root) => {
      expect(await phpRenameAnswer(root, { file: "lib/Gadget.php", line: 3, name: "Gadget" }, "Widget")).toEqual({
        safe: true,
        edits: ["lib/Gadget.php:3", "src/App.php:4", "src/App.php:5", "src/App.php:6", "src/App.php:7"],
        unsafe: [],
      });
      expect(await phpRenameAnswer(root, { file: "other/Gadget.php", line: 3, name: "Gadget" }, "Widget")).toEqual({
        safe: true,
        edits: ["other/Gadget.php:3"],
        unsafe: [],
      });
    });
  });

  it("records no edge without the require, as goto finds no declaration", async () => {
    const sources = filesWith("// Lib\\Gadget is not required here.");
    await withPhpFiles(sources, async (index, _paths, root) => {
      const project = { root, sources };
      for (const site of sites.slice(1)) {
        expect(await phpGotoAnswer(index, project, site), `goto line ${site.line}`).toBe("not_found");
      }
      for (const caller of ["build", "produce", "typed"]) {
        expect(await phpEdgesFrom(index, project, caller), `edges from ${caller}`).toEqual([]);
      }
    });
  });
});

describe("PHP imports that neither a composer.json nor a require proves", () => {
  // The composer.json maps only `App\` and nothing requires `lib/Gadget.php`, so the `use` of `Lib\Gadget` binds nothing
  // and goto finds no declaration. A rename of that class can prove neither the uses in `App` nor its `use` line, so its
  // references stay partial and the rename unsafe. `App\Model\Gadget` shares only the short name, and `App\Model\Widget`
  // is imported through the mapping: both keep complete answers.
  const sources: Record<string, string> = {
    "composer.json": JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }),
    "lib/Gadget.php": [
      "<?php",
      "namespace Lib;",
      "",
      "class Gadget",
      "{",
      "    public function run(): int { return 1; }",
      "    public static function make(): Gadget { return new Gadget(); }",
      "}",
      "",
    ].join("\n"),
    "src/App.php": [
      "<?php",
      "namespace App;",
      "",
      "use Lib\\Gadget;",
      "use App\\Model\\Widget;",
      "",
      "class App",
      "{",
      "    public function go(): int",
      "    {",
      "        $g = new Gadget();",
      "        $x = Gadget::make();",
      "        $w = new Widget();",
      "        return $g->run();",
      "    }",
      "}",
      "",
    ].join("\n"),
    "src/Model/Gadget.php": "<?php\nnamespace App\\Model;\nclass Gadget {}\n",
    "src/Model/Widget.php": "<?php\nnamespace App\\Model;\nclass Widget {}\n",
  };
  const unresolved = "unresolved_reference: Reference coverage is partial (unresolved_import).";

  it("keeps the references of the class an unbound `use` names partial, and its rename unsafe", async () => {
    await withPhpFiles(sources, async (index, _paths, root) => {
      const project = { root, sources };
      expect(await phpGotoAnswer(index, project, { file: "src/App.php", line: 11, token: "Gadget" })).toBe("not_found");
      const own = ["lib/Gadget.php:4", "lib/Gadget.php:7", "lib/Gadget.php:7"];
      const sites = byEngine("the reason of an open PHP list", [...own, "src/App.php:11", "src/App.php:12"], own);
      expect(await phpReferencesAnswer(index, project, { file: "lib/Gadget.php", line: 4, token: "Gadget" })).toEqual({
        state: "partial",
        sites,
        ...byEngine(
          "the reason of an open PHP list",
          { reasons: ["unresolved_import"], affected: ["src/App.php"] },
          { reasons: ["unresolved_import"], affected: ["src/App.php"], unaccountedOccurrence: "src/App.php:4:9" },
        ),
      });
      expect(await phpRenameAnswer(root, { file: "lib/Gadget.php", line: 4, name: "Gadget" }, "Device")).toEqual({
        safe: false,
        edits: sites,
        unsafe: [byEngine("the reason of an open PHP list", unresolved, "unaccounted_occurrence:src/App.php:4:9")],
      });
    });
  });

  it("keeps an unbound import out of a decoy's references and finds the class the mapping imports", async () => {
    await withPhpFiles(sources, async (index, _paths, root) => {
      const project = { root, sources };
      expect(
        await phpReferencesAnswer(index, project, { file: "src/Model/Gadget.php", line: 3, token: "Gadget" }),
      ).toEqual({
        sites: ["src/Model/Gadget.php:3"],
        affected: [],
        ...byEngine(
          "a PHP clause that says another full name",
          { state: "partial", reasons: ["unaccounted_occurrence"], unaccountedOccurrence: "src/App.php:4:9" },
          { state: "complete", reasons: [] },
        ),
      });
      expect(
        await phpReferencesAnswer(index, project, { file: "src/Model/Widget.php", line: 3, token: "Widget" }),
      ).toEqual({
        state: "complete",
        reasons: [],
        affected: [],
        sites: ["src/App.php:13", "src/App.php:5", "src/Model/Widget.php:3"],
      });
      expect(await phpRenameAnswer(root, { file: "src/Model/Widget.php", line: 3, name: "Widget" }, "Part")).toEqual({
        safe: false,
        edits: ["src/App.php:13", "src/App.php:5", "src/Model/Widget.php:3"],
        unsafe: [
          'unsupported_syntax: The public type must have the same name as its source file. Rename the file to "src/Model/Part.php" too.',
        ],
      });
    });
  });
});

describe("PHP unbound imports of every role, kind, and `use` form", () => {
  // `App` imports an interface, a trait, an enum, a function, a constant, an aliased class, and two classes of a group
  // `use` from `Lib\`, which neither the composer.json nor a require maps, so each `use` binds nothing and the
  // references of each such declaration stay partial. `App\Model` declares the same names, which `Consumer` imports
  // through the PSR-4 mapping and the `files` entry. The shared check reports the unbound import as a doubt even for
  // these decoys, including the class `Lib\helper`, which the unbound `use function Lib\helper` cannot name.
  const body = (className: string): string[] => [
    `class ${className} implements Contract`,
    "{",
    "    use Tr;",
    "    public function go(): int",
    "    {",
    "        $k = Kind::A;",
    "        $a = new Al();",
    "        $g = new G1();",
    "        $h = new G2();",
    "        return helper() + LIMIT;",
    "    }",
    "}",
    "",
  ];
  const imports = (namespace: string): string[] => [
    `use ${namespace}\\Contract;`,
    `use ${namespace}\\Tr;`,
    `use ${namespace}\\Kind;`,
    `use function ${namespace}\\helper;`,
    `use const ${namespace}\\LIMIT;`,
    `use ${namespace}\\Aliased as Al;`,
    `use ${namespace}\\{G1, G2};`,
  ];
  const declarations = (namespace: string, prefix: string): Record<string, string> => ({
    [`${prefix}/Contract.php`]: `<?php\nnamespace ${namespace};\ninterface Contract {}\n`,
    [`${prefix}/Tr.php`]: `<?php\nnamespace ${namespace};\ntrait Tr {}\n`,
    [`${prefix}/Kind.php`]: `<?php\nnamespace ${namespace};\nenum Kind { case A; }\n`,
    [`${prefix}/functions.php`]: `<?php\nnamespace ${namespace};\nfunction helper(): int { return 1; }\nconst LIMIT = 3;\n`,
    [`${prefix}/Aliased.php`]: `<?php\nnamespace ${namespace};\nclass Aliased {}\n`,
    [`${prefix}/G1.php`]: `<?php\nnamespace ${namespace};\nclass G1 {}\n`,
    [`${prefix}/G2.php`]: `<?php\nnamespace ${namespace};\nclass G2 {}\n`,
  });
  const sources: Record<string, string> = {
    "composer.json": JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" }, files: ["src/Model/functions.php"] } }),
    ...declarations("Lib", "lib"),
    "lib/helper.php": "<?php\nnamespace Lib;\nclass helper {}\n",
    "src/App.php": ["<?php", "namespace App;", ...imports("Lib"), ...body("App")].join("\n"),
    ...declarations("App\\Model", "src/Model"),
    "src/Consumer.php": ["<?php", "namespace App;", ...imports("App\\Model"), ...body("Consumer")].join("\n"),
  };
  // Each declaration by its file, line, and name.
  const targets = (prefix: string): Array<readonly [string, number, string]> => [
    [`${prefix}/Contract.php`, 3, "Contract"],
    [`${prefix}/Tr.php`, 3, "Tr"],
    [`${prefix}/Kind.php`, 3, "Kind"],
    [`${prefix}/functions.php`, 3, "helper"],
    [`${prefix}/functions.php`, 4, "LIMIT"],
    [`${prefix}/Aliased.php`, 3, "Aliased"],
    [`${prefix}/G1.php`, 3, "G1"],
    [`${prefix}/G2.php`, 3, "G2"],
  ];
  const unbound = "unresolved_reference: Reference coverage is partial (unresolved_import).";
  const importWitnesses: Readonly<Record<string, string>> = {
    Contract: "src/App.php:3:9",
    Tr: "src/App.php:4:9",
    Kind: "src/App.php:5:9",
    helper: "src/App.php:6:18",
    LIMIT: "src/App.php:7:15",
    Aliased: "src/App.php:8:9",
    G1: "src/App.php:9:10",
    G2: "src/App.php:9:14",
  };

  /** PHP loads no function by its name, so the only one of the project with the full name is the one that runs. */
  const isLoaded = (file: string): boolean =>
    file.endsWith("/functions.php") && byEngine("a PHP function that no manifest loads", false, true);
  /** The list of a declaration whose short name a clause takes from another namespace. */
  const beside = (token: string): Omit<PhpReferencesAnswer, "sites"> =>
    byEngine(
      "a PHP clause that says another full name",
      {
        state: "partial",
        reasons: ["unaccounted_occurrence"],
        affected: [],
        unaccountedOccurrence: importWitnesses[token]!,
      },
      { state: "complete", reasons: [], affected: [] },
    );

  it("reports the unbound import without listing it as a use of a same-named declaration", async () => {
    await withPhpFiles(sources, async (index, _paths, root) => {
      const project = { root, sources };
      const coverage = async (file: string, line: number, token: string): Promise<string> => {
        const answer = await phpReferencesAnswer(index, project, { file, line, token });
        return `${answer.state} ${answer.reasons.join(",")} ${answer.affected.join(",")}`.trim();
      };
      for (const [file, line, token] of targets("lib")) {
        const open = "partial unresolved_import src/App.php";
        const expected = isLoaded(file) ? "complete" : open;
        expect(await coverage(file, line, token), `${file} ${token}`).toBe(expected);
      }
      for (const [file, line, token] of targets("src/Model")) {
        const { sites, ...coverage } = await phpReferencesAnswer(index, project, { file, line, token });
        expect(coverage, `${file} ${token}`).toEqual(beside(token));
        expect(
          sites.some((site) => site.startsWith("src/Consumer.php:")),
          `${file} ${token} is used`,
        ).toBe(true);
        expect(
          sites.some((site) => site.startsWith("src/App.php:")),
          `${file} ${token} is not used by App`,
        ).toBe(false);
      }
      expect(await phpReferencesAnswer(index, project, { file: "lib/helper.php", line: 3, token: "helper" })).toEqual({
        ...beside("helper"),
        sites: ["lib/helper.php:3"],
      });
    });
  });

  it("keeps both renames unsafe without editing the unbound import for the decoy", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cg-php-unbound-roles-"));
    try {
      await writeFixtureFiles(root, sources);
      for (const [file, line, name] of targets("lib")) {
        const answer = await phpRenameAnswer(root, { file, line, name }, `${name}Renamed`);
        const open = byEngine(
          "the reason of an open PHP list",
          unbound,
          `unaccounted_occurrence:${importWitnesses[name]}`,
        );
        expect({ safe: answer.safe, unsafe: answer.unsafe }, `${file} ${name}`).toEqual({
          safe: isLoaded(file),
          unsafe: isLoaded(file) ? [] : [open],
        });
      }
      for (const [file, line, name] of targets("src/Model")) {
        const answer = await phpRenameAnswer(root, { file, line, name }, `${name}Renamed`);
        const moved = file.endsWith(`/${name}.php`)
          ? [expect.stringContaining(`Rename the file to "src/Model/${name}Renamed.php" too.`)]
          : [];
        const unsafe = [
          ...byEngine(
            "a PHP clause that says another full name",
            [`unaccounted_occurrence:${importWitnesses[name]}`],
            [],
          ),
          ...moved,
        ];
        expect({ safe: answer.safe, unsafe: answer.unsafe }, `${file} ${name}`).toEqual({
          safe: !unsafe.length,
          unsafe,
        });
        expect(
          answer.edits.some((edit) => edit.startsWith("src/Consumer.php:")),
          `${file} ${name} edits its uses`,
        ).toBe(true);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("PHP imports that only a composer.json above the nearest one maps", () => {
  // A package's own composer.json maps only its namespace, so `Store` reaches its sibling packages through the root
  // composer.json: PSR-4 for the resolver, `files` and classmap entries for goto and the edges. A same-named class of
  // its own package and a class that only a test stub declares are never answers; the stub's references stay partial.
  it("answers goto, references, and edges through the root manifest in cold and reopened builds", async () => {
    await withPhpFiles(PHP_NESTED_MANIFEST_FILES, async (index, _paths, root) => {
      await expectPhpNestedManifestGoto(index, root);
      await expectPhpNestedManifestReferences(index, root);
      await expectPhpNestedManifestGraph(index, root);
    });
  });

  it("renames the imported class at every use, the same-named class of the package alone, and the stub unsafely", async () => {
    await withPhpFiles(PHP_NESTED_MANIFEST_FILES, async (_index, _paths, root) => {
      await expectPhpNestedManifestRenames(root);
    });
  });
});

describe("PHP composer.json above the project root", () => {
  // A composer.json one level above the project root maps `Shared\` to a class of the project. It lies outside the
  // boundary, so no answer reads it: they equal those of the project without it, and no call looks at the file. The same
  // manifest inside the root maps the name, which shows the fixture can resolve it.
  const base: Record<string, string> = {
    "shared/Thing.php": "<?php\nnamespace Shared;\nclass Thing {}\n",
    "pkg/composer.json": JSON.stringify({ autoload: { "psr-4": { "P\\": "src/" } } }),
    "pkg/src/User.php": [
      "<?php",
      "namespace P;",
      "use Shared\\Thing;",
      "class User { public function make() { return new Thing(); } }",
      "",
    ].join("\n"),
  };
  const manifestMapping = (directory: string): string =>
    JSON.stringify({ autoload: { "psr-4": { "Shared\\": directory } } });
  type Answers = { goto: string; references: PhpReferencesAnswer; edges: string[]; rename: PhpRenameAnswer };
  type Run = { builds: Answers[]; root: string };
  const unmapped: Answers = {
    goto: "not_found",
    references: {
      state: "partial",
      reasons: ["unresolved_import"],
      affected: ["pkg/src/User.php"],
      sites: ["pkg/src/User.php:4", "shared/Thing.php:3"],
    },
    edges: [],
    rename: {
      safe: false,
      edits: ["pkg/src/User.php:4", "shared/Thing.php:3"],
      unsafe: ["unresolved_reference: Reference coverage is partial (unresolved_import)."],
    },
  };
  const mapped: Answers = {
    goto: "shared/Thing.php:3",
    references: {
      state: "complete",
      reasons: [],
      affected: [],
      sites: ["pkg/src/User.php:3", "pkg/src/User.php:4", "shared/Thing.php:3"],
    },
    edges: ["instantiates shared/Thing.php#Thing", "uses shared/Thing.php#Thing"],
    rename: {
      safe: false,
      edits: ["pkg/src/User.php:3", "pkg/src/User.php:4", "shared/Thing.php:3"],
      unsafe: [
        'unsupported_syntax: The public type must have the same name as its source file. Rename the file to "shared/Piece.php" too.',
      ],
    },
  };
  // The Rust engine takes the only class of the project with the full name, if no manifest above it says otherwise.
  const withoutManifest: Answers = byEngine("a PHP class without a manifest above it", unmapped, {
    ...mapped,
    rename: { ...mapped.rename, safe: true, unsafe: [] },
  });
  /** The answers of the cold, first disk, and reopened disk builds of `files`, and the project's root. */
  const answersOf = async (files: Record<string, string>): Promise<Run> => {
    const builds: Answers[] = [];
    let projectRoot = "";
    await withPhpFiles(files, async (index, _paths, root) => {
      projectRoot = root;
      const project = { root, sources: files };
      builds.push({
        goto: await phpGotoAnswer(index, project, { file: "pkg/src/User.php", line: 4, token: "Thing" }),
        references: await phpReferencesAnswer(index, project, { file: "shared/Thing.php", line: 3, token: "Thing" }),
        edges: await phpEdgesFrom(index, project, "make"),
        rename: await phpRenameAnswer(root, { file: "shared/Thing.php", line: 3, name: "Thing" }, "Piece"),
      });
    });
    return { builds, root: projectRoot };
  };

  it("answers as the project without it does, and looks at no file above the root", async () => {
    const without = await answersOf(base);
    const probes = recordFileProbes();
    let above: Run;
    try {
      above = await answersOf({ ...base, "../composer.json": manifestMapping("project/shared/") });
    } finally {
      probes.stop();
    }
    expect(above.builds).toEqual(without.builds);
    expect(above.builds).toEqual([withoutManifest, withoutManifest, withoutManifest]);
    // The directory that holds the project has a name no other path in this run has.
    const holder = `/${path.basename(path.dirname(above.root)).toLowerCase()}`;
    const manifestProbes = (suffix: string): string[] =>
      probes.paths().filter((probed) => normalizePath(probed).toLowerCase().endsWith(`${holder}${suffix}`));
    expect(manifestProbes("/composer.json")).toEqual([]);
    // The probe records see a manifest of the project, so the empty list above is not blindness.
    expect(manifestProbes("/project/pkg/composer.json").length).toBeGreaterThan(0);
  });

  it("answers through the same manifest once it is the project's own", async () => {
    const inside = await answersOf({ ...base, "composer.json": manifestMapping("shared/") });
    expect(inside.builds).toEqual([mapped, mapped, mapped]);
  });
});

describe("PHP function, constant, and aliased-class imports that a require proves", () => {
  // The composer.json maps only `App\`, so the three `use` lines of `App` bind through the require of `lib/fns.php`: a
  // function, a constant, and a class under an alias. goto, the `uses` and `calls` edges, references, and renames read
  // that one rule. `other/fns.php` declares the same short names under `Other` and is never an answer.
  const declarations = (namespace: string, value: number): string =>
    [
      "<?php",
      `namespace ${namespace};`,
      `function helper(): int { return ${value}; }`,
      `const LIMIT = ${value};`,
      "class Gadget {}",
      "",
    ].join("\n");
  const filesWith = (requireLine: string): Record<string, string> => ({
    "composer.json": JSON.stringify({ autoload: { "psr-4": { "App\\": "src/" } } }),
    "lib/fns.php": declarations("Lib", 1),
    "other/fns.php": declarations("Other", 2),
    "src/App.php": [
      "<?php",
      "namespace App;",
      requireLine,
      "use function Lib\\helper;",
      "use const Lib\\LIMIT;",
      "use Lib\\Gadget as G;",
      "function a() { return helper(); }",
      "function b() { return LIMIT; }",
      "function c(G $g) {}",
      "function d() { return new G(); }",
      "",
    ].join("\n"),
  });
  const uses = [
    { line: 7, token: "helper" },
    { line: 8, token: "LIMIT" },
    { line: 9, token: "G" },
    { line: 10, token: "G" },
  ].map((site) => ({ file: "src/App.php", ...site }));
  // Each declaration of `lib/fns.php` and of `other/fns.php`: its file, line, and name.
  const declared = (directory: string): Array<readonly [string, number, string]> => [
    [`${directory}/fns.php`, 3, "helper"],
    [`${directory}/fns.php`, 4, "LIMIT"],
    [`${directory}/fns.php`, 5, "Gadget"],
  ];
  const complete = (sites: string[]): PhpReferencesAnswer => ({ state: "complete", reasons: [], affected: [], sites });

  it("binds each role through the require and records its uses edge, never to the same-named declaration", async () => {
    const sources = filesWith('require_once __DIR__ . "/../lib/fns.php";');
    await withPhpFiles(sources, async (index, _paths, root) => {
      const project = { root, sources };
      expect(await Promise.all(uses.map((site) => phpGotoAnswer(index, project, site)))).toEqual([
        "lib/fns.php:3",
        "lib/fns.php:4",
        "lib/fns.php:5",
        "lib/fns.php:5",
      ]);
      const edges: Record<string, string[]> = {};
      for (const caller of ["a", "b", "c", "d"]) edges[caller] = await phpEdgesFrom(index, project, caller);
      expect(edges).toEqual({
        a: ["calls lib/fns.php#helper", "uses lib/fns.php#helper"],
        b: ["uses lib/fns.php#LIMIT"],
        c: ["uses lib/fns.php#Gadget"],
        d: ["instantiates lib/fns.php#Gadget", "uses lib/fns.php#Gadget"],
      });
      const references: Record<string, PhpReferencesAnswer> = {};
      for (const [file, line, token] of [...declared("lib"), ...declared("other")]) {
        references[`${file}:${line}`] = await phpReferencesAnswer(index, project, { file, line, token });
      }
      expect(references).toEqual({
        "lib/fns.php:3": complete(["lib/fns.php:3", "src/App.php:4", "src/App.php:7"]),
        "lib/fns.php:4": complete(["lib/fns.php:4", "src/App.php:5", "src/App.php:8"]),
        "lib/fns.php:5": complete([
          "lib/fns.php:5",
          "src/App.php:10",
          "src/App.php:6",
          ...byEngine("another name that a PHP clause gives", ["src/App.php:6"], []),
          "src/App.php:9",
        ]),
        "other/fns.php:3": complete(["other/fns.php:3"]),
        "other/fns.php:4": complete(["other/fns.php:4"]),
        "other/fns.php:5": complete(["other/fns.php:5"]),
      });
    });
  });

  it("renames each role at its uses through the require, and none of the same-named declarations", async () => {
    const sources = filesWith('require_once __DIR__ . "/../lib/fns.php";');
    await withPhpFiles(sources, async (_index, _paths, root) => {
      const renames: Record<string, PhpRenameAnswer> = {};
      for (const [file, line, name] of [...declared("lib"), ...declared("other")]) {
        renames[`${file}:${line}`] = await phpRenameAnswer(root, { file, line, name }, `${name}Renamed`);
      }
      expect(renames).toEqual({
        "lib/fns.php:3": { safe: true, edits: ["lib/fns.php:3", "src/App.php:4", "src/App.php:7"], unsafe: [] },
        "lib/fns.php:4": { safe: true, edits: ["lib/fns.php:4", "src/App.php:5", "src/App.php:8"], unsafe: [] },
        // The alias keeps its name, so only the declaration and the `use` change.
        "lib/fns.php:5": { safe: true, edits: ["lib/fns.php:5", "src/App.php:6"], unsafe: [] },
        "other/fns.php:3": { safe: true, edits: ["other/fns.php:3"], unsafe: [] },
        "other/fns.php:4": { safe: true, edits: ["other/fns.php:4"], unsafe: [] },
        "other/fns.php:5": { safe: true, edits: ["other/fns.php:5"], unsafe: [] },
      });
    });
  });

  it("binds none and records no edge without the require, leaving the declarations it would name partial", async () => {
    const sources = filesWith("// Lib\\fns.php is not required here.");
    await withPhpFiles(sources, async (index, _paths, root) => {
      const project = { root, sources };
      // PHP loads no function or constant by its name, so the one of the project is the only one that can be meant. A class
      // can still be one of a package.
      const gotos = byEngine(
        "a PHP function that no manifest loads",
        ["not_found", "not_found", "not_found", "not_found"],
        ["lib/fns.php:3", "lib/fns.php:4", "src/App.php:6", "src/App.php:6"],
      );
      expect(await Promise.all(uses.map((site) => phpGotoAnswer(index, project, site)))).toEqual(gotos);
      const edges: Record<string, string[]> = byEngine(
        "a PHP function that no manifest loads",
        {},
        { a: ["calls lib/fns.php#helper", "uses lib/fns.php#helper"], b: ["uses lib/fns.php#LIMIT"] },
      );
      for (const caller of ["a", "b", "c", "d"]) {
        expect(await phpEdgesFrom(index, project, caller), `edges from ${caller}`).toEqual(edges[caller] ?? []);
      }
      for (const [file, line, token] of declared("lib")) {
        const answer = await phpReferencesAnswer(index, project, { file, line, token });
        const open = "partial unresolved_import src/App.php";
        const expected =
          token === "Gadget" ? open : byEngine("a PHP function that no manifest loads", open, "complete  ");
        expect(`${answer.state} ${answer.reasons.join(",")} ${answer.affected.join(",")}`, `${file}:${line}`).toBe(
          expected,
        );
      }
      for (const [file, line, token] of declared("other")) {
        const column = columnOf(sources["src/App.php"]!.split("\n"), line + 1, token);
        expect(await phpReferencesAnswer(index, project, { file, line, token }), `${file}:${line}`).toEqual({
          affected: [],
          sites: [`${file}:${line}`],
          ...byEngine(
            "a PHP clause that says another full name",
            {
              state: "partial",
              reasons: ["unaccounted_occurrence"],
              unaccountedOccurrence: `src/App.php:${line + 1}:${column}`,
            },
            { state: "complete", reasons: [] },
          ),
        });
      }
    });
  });
});

describe("PHP same-spelled alias roles across cold and reopened caches", () => {
  it("resolves a class, function, and constant alias, including the function call, in every build", async () => {
    const consumer = [
      "<?php",
      "namespace Client;",
      "use App\\Service as Alias;",
      "use function App\\Service as Alias;",
      "use const App\\Service as Alias;",
      "function caller() {",
      "    new Alias();",
      "    Alias();",
      "    return Alias;",
      "}",
      "function folded() {",
      "    return ALIAS();",
      "}",
    ];
    const source = [
      "<?php",
      "namespace App;",
      "class Service {}",
      "function Service() { return 1; }",
      "const Service = 2;",
    ];
    await withPhpFiles(
      { "source.php": source.join("\n"), "consumer.php": consumer.join("\n") },
      async (index, paths) => {
        const sourceKey = fileIdentityKey(paths["source.php"]!);
        const roles = [
          { role: "class", declaration: 3, uses: [7] },
          { role: "function", declaration: 4, uses: [8, 12] },
          { role: "const", declaration: 5, uses: [9] },
        ] as const;
        // goto at each use line, including the mixed-case call of the function alias on line 12.
        for (const [line, token, declaration] of [
          [7, "Alias", 3],
          [8, "Alias", 4],
          [9, "Alias", 5],
          [12, "ALIAS", 4],
        ] as const) {
          const hit = await goToDefinition(index, {
            file: paths["consumer.php"]!,
            line,
            column: columnOf(consumer, line, token),
          });
          expect(hit.status === "ok" && fileIdentityKey(hit.definition.file), `goto line ${line}`).toBe(sourceKey);
          expect(hit.status === "ok" && hit.definition.range.start.line, `goto line ${line} target`).toBe(declaration);
        }
        for (const entry of roles) {
          const references = await findReferences(index, {
            file: paths["source.php"]!,
            line: entry.declaration,
            column: columnOf(source, entry.declaration, "Service"),
          });
          expect(references.status).toBe("ok");
          if (references.status !== "ok") throw new Error(`Expected ${entry.role} references`);
          const consumerLines = references.references
            .filter((site) => fileIdentityKey(site.file) === fileIdentityKey(paths["consumer.php"]!))
            .map((site) => site.range.start.line);
          const otherLines = roles.filter((other) => other.role !== entry.role).flatMap((other) => other.uses);
          expect(consumerLines, `${entry.role} references`).toEqual(expect.arrayContaining([...entry.uses]));
          for (const otherLine of otherLines) expect(consumerLines).not.toContain(otherLine);
        }

        // The function alias is the only call; the class alias is instantiated; neither reaches the other role.
        const graph = await buildSymbolGraphDetailed(index);
        const targets = (caller: string, label: string): string[] =>
          graph.edges
            .filter((edge) => edge.label === label && graph.nodes.get(edge.from)?.name === caller)
            .map((edge) => graph.nodes.get(edge.to)!.kind);
        expect(targets("caller", "calls")).toEqual(["function"]);
        expect(targets("caller", "instantiates")).toEqual(["class"]);
        expect(targets("folded", "calls")).toEqual(["function"]);
        expect(targets("folded", "instantiates")).toEqual([]);
      },
    );
  });
});
