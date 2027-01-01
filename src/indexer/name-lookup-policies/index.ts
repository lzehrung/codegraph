/**
 * Per-language additions to the shared bare-name lookup order in `../name-resolution.ts`.
 * New lookup rules belong in a policy here, never in a consumer (go-to-definition, references,
 * or the detailed graph), so every consumer answers the same way.
 */
import { NON_LEXICAL_SELECTOR_REASON } from "../ambiguous-resolution.js";
import {
  zigDeclarationContainer,
  zigFieldDeclarationName,
  zigInitializerFieldKey,
  zigSelectorObject,
} from "../../languages/definitions/zig.js";
import { fileIdentityKey } from "../../util/paths.js";
import { okGoToResult } from "../navigation-provenance.js";
import { resolveImported } from "../navigation-resolve.js";
import { findClosestScopeBinding } from "../scope-lookup.js";
import type { NameLookupPolicy } from "../name-resolution-types.js";
import { cLookupPolicy, cppLookupPolicy } from "./c-family.js";
import { csharpLookupPolicy, javaLookupPolicy, kotlinLookupPolicy, swiftLookupPolicy } from "./implicit-self.js";
import { phpLookupPolicy } from "./php.js";
import { rubyLookupPolicy } from "./ruby.js";
import { importNamePolicyFor } from "./imports.js";
import { cReferenceHooks, cppReferenceHooks } from "./c-family-references.js";
import { csharpGraphImportHooks, csharpReferenceHooks } from "./csharp-references.js";
import { javaReferenceHooks, kotlinGraphImportHooks, kotlinReferenceHooks } from "./jvm-references.js";
import { phpReferenceHooks } from "./php-references.js";
import { rubyReferenceHooks } from "./ruby-references.js";
import { scssReferenceHooks } from "./scss-references.js";
import { swiftGraphImportHooks, swiftReferenceHooks } from "./swift-references.js";
import { cNamedImportStage } from "../name-import-stages/c-family.js";
import { csharpNamedImportStage } from "../name-import-stages/csharp.js";
import { namedImportStageFor } from "../name-import-stages/index.js";
import { kotlinNamedImportStage } from "../name-import-stages/kotlin.js";

/** A Zig declaration initialized from an imported member names the source symbol. */
const zigLookupPolicy: NameLookupPolicy = {
  beforeLexical: ({ node, scopeIndex, parsed: { sup } }, name) => {
    if (name === "_") return { status: "not_found", reason: "Zig discard does not bind a name" };
    if (zigInitializerFieldKey(node) || zigFieldDeclarationName(node)) {
      return { status: "not_found", reason: NON_LEXICAL_SELECTOR_REASON };
    }
    let receiver = zigSelectorObject(node);
    while (receiver?.type === "field_expression") receiver = receiver.childForFieldName("object");
    if (receiver?.type !== "identifier" || receiver.text === "Self") return undefined;
    const target = findClosestScopeBinding(scopeIndex, name, node, sup)?.node;
    if (!target || zigDeclarationContainer(target)?.type !== "source_file") return undefined;
    const binding = findClosestScopeBinding(scopeIndex, receiver.text, receiver, sup);
    if (binding && !binding.import && (!binding.node || !zigDeclarationContainer(binding.node))) {
      return { status: "not_found", reason: NON_LEXICAL_SELECTOR_REASON };
    }
    for (let use = receiver.parent; use && use.type !== "function_declaration"; use = use.parent) {
      const capture = use.namedChildren.find(
        (child) => child.type === "payload" && child.endIndex <= receiver.startIndex,
      );
      if (capture?.namedChildren.some((child) => child.text === receiver.text)) {
        return { status: "not_found", reason: NON_LEXICAL_SELECTOR_REASON };
      }
    }
    return undefined;
  },
  onLocal({ use, lookupName }, local) {
    const binding = use.mod.imports.find(
      (candidate) =>
        candidate.kind === "named" &&
        candidate.local === lookupName &&
        candidate.localRange?.start.index === local.range.start.index &&
        fileIdentityKey(local.file) === fileIdentityKey(use.file),
    );
    if (!binding || binding.kind !== "named") return undefined;
    const target = resolveImported(use.index, binding, binding.imported);
    if (!target || "namespace" in target) return { status: "not_found", reason: "Unresolved Zig symbol import" };
    return okGoToResult(use.index, target, {
      via: {
        ...(typeof binding.resolved === "string" ? { importedFrom: binding.resolved } : {}),
        exportedName: binding.imported,
      },
      resolution: "import",
      confidence: "high",
    });
  },
};

const NO_POLICY: NameLookupPolicy = {};

const POLICIES: Readonly<Record<string, NameLookupPolicy>> = {
  c: {
    ...cLookupPolicy,
    imports: importNamePolicyFor("c"),
    namedImports: cNamedImportStage,
    references: cReferenceHooks,
  },
  cpp: { ...cppLookupPolicy, references: cppReferenceHooks },
  csharp: {
    ...csharpLookupPolicy,
    imports: { ...importNamePolicyFor("csharp"), ...csharpGraphImportHooks },
    namedImports: csharpNamedImportStage,
    references: csharpReferenceHooks,
  },
  css: { imports: importNamePolicyFor("css") },
  less: { imports: importNamePolicyFor("less") },
  scss: { imports: importNamePolicyFor("scss"), references: scssReferenceHooks },
  java: { ...javaLookupPolicy, imports: importNamePolicyFor("java"), references: javaReferenceHooks },
  kotlin: {
    ...kotlinLookupPolicy,
    imports: { ...importNamePolicyFor("kotlin"), ...kotlinGraphImportHooks },
    namedImports: kotlinNamedImportStage,
    references: kotlinReferenceHooks,
  },
  php: { ...phpLookupPolicy, references: phpReferenceHooks },
  ruby: { ...rubyLookupPolicy, imports: importNamePolicyFor("ruby"), references: rubyReferenceHooks },
  swift: {
    ...swiftLookupPolicy,
    imports: { ...swiftLookupPolicy.imports, ...swiftGraphImportHooks },
    namedImports: namedImportStageFor("swift"),
    references: swiftReferenceHooks,
  },
  zig: zigLookupPolicy,
};

export function nameLookupPolicyFor(languageId: string): NameLookupPolicy {
  return POLICIES[languageId] ?? NO_POLICY;
}
