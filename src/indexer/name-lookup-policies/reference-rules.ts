import { zigFieldDeclarationName, zigImportExpression, zigSelectorObject } from "../../languages/definitions/zig.js";
import { cReferenceHooks, cppReferenceHooks } from "./c-family-references.js";
import { csharpGraphImportHooks, csharpReferenceHooks } from "./csharp-references.js";
import {
  javaGraphImportHooks,
  javaReferenceHooks,
  kotlinGraphImportHooks,
  kotlinReferenceHooks,
} from "./jvm-references.js";
import { phpReferenceHooks } from "./php-references.js";
import { rubyReferenceHooks } from "./ruby-references.js";
import { rustGraphImportHooks, rustReferenceHooks } from "./rust-references.js";
import { scssReferenceHooks } from "./scss-references.js";
import { swiftGraphImportHooks, swiftReferenceHooks } from "./swift-references.js";
import { isExportedDeclaration } from "../declaration-visibility.js";
import type { ImportNameHooks, ReferenceHooks } from "../name-resolution-types.js";

const NO_REFERENCE_RULES: ReferenceHooks = {};
const REFERENCE_RULES: Readonly<Record<string, ReferenceHooks>> = {
  c: cReferenceHooks,
  cpp: cppReferenceHooks,
  csharp: csharpReferenceHooks,
  java: javaReferenceHooks,
  kotlin: kotlinReferenceHooks,
  php: phpReferenceHooks,
  ruby: rubyReferenceHooks,
  rust: rustReferenceHooks,
  scss: scssReferenceHooks,
  swift: swiftReferenceHooks,
  zig: {
    namespaceBindingScope: "lexical-alias",
    graphImporterOccurrence: (node) => !!zigImportExpression(zigSelectorObject(node)),
    verifyLexicalOccurrence: (node) => !!zigSelectorObject(node) || zigFieldDeclarationName(node),
    occurrenceRole: (node) => (zigFieldDeclarationName(node) ? "other" : undefined),
    occurrenceFileLocal: (node, { sup }) => sup.isDeclarationName(node) && !isExportedDeclaration(sup.id, node),
  },
};

const NO_GRAPH_IMPORT_RULES: ImportNameHooks = {};
const GRAPH_IMPORT_RULES: Readonly<Record<string, ImportNameHooks>> = {
  csharp: csharpGraphImportHooks,
  java: javaGraphImportHooks,
  kotlin: kotlinGraphImportHooks,
  rust: rustGraphImportHooks,
  swift: swiftGraphImportHooks,
};

/** Leaf selection for reference and graph consumers already used by bare-name policy dependencies. */
export function referenceRulesFor(languageId: string): ReferenceHooks {
  return REFERENCE_RULES[languageId] ?? NO_REFERENCE_RULES;
}

export function graphImportRulesFor(languageId: string): ImportNameHooks {
  return GRAPH_IMPORT_RULES[languageId] ?? NO_GRAPH_IMPORT_RULES;
}
