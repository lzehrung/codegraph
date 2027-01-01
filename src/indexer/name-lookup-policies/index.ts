/**
 * Per-language additions to the shared bare-name lookup order in `../name-resolution.ts`.
 * New lookup rules belong in a policy here, never in a consumer (go-to-definition, references,
 * or the detailed graph), so every consumer answers the same way.
 */
import {
  EXTERNAL_PACKAGE_SELECTOR_REASON,
  NON_LEXICAL_SELECTOR_REASON,
  UNPROVEN_RUST_PATTERN_REASON,
} from "../ambiguous-resolution.js";
import {
  zigDeclarationContainer,
  zigFieldDeclarationName,
  zigInitializerFieldKey,
  zigSelectorObject,
} from "../../languages/definitions/zig.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { rustTokenTreeNameFollowsSeparator } from "../../util/member-access.js";
import { fileIdentityKey } from "../../util/paths.js";
import { okGoToResult } from "../navigation-provenance.js";
import { resolveImported } from "../navigation-resolve.js";
import { rustTypeParameter } from "../scope-nodes.js";
import {
  rustDoubtfulPatternRead,
  rustFieldReadSelector,
  rustQualifiedAliasBlocker,
  rustUnprovenInitializerScope,
} from "../scope-binding-policies/rust-binding.js";
import { rustMemberType, rustPatternOwnerOfBinding } from "../scope-binding-policies/rust-pattern-syntax.js";
import { findClosestScopeBinding } from "../scope-lookup.js";
import type { NameLookupPolicy } from "../name-resolution-types.js";
import { cLookupPolicy, cppLookupPolicy } from "./c-family.js";
import { csharpLookupPolicy, javaLookupPolicy, kotlinLookupPolicy, swiftLookupPolicy } from "./implicit-self.js";
import { phpLookupPolicy } from "./php.js";
import { rubyLookupPolicy } from "./ruby.js";
import { importNamePolicyFor } from "./imports.js";
import { rustModuleInScope } from "./rust-imports.js";
import { rustImportAlias } from "../scope-binding-policies/rust-modules.js";
import { cReferenceHooks, cppReferenceHooks } from "./c-family-references.js";
import { csharpGraphImportHooks, csharpReferenceHooks } from "./csharp-references.js";
import { javaReferenceHooks, kotlinGraphImportHooks, kotlinReferenceHooks } from "./jvm-references.js";
import { phpReferenceHooks } from "./php-references.js";
import { rubyReferenceHooks } from "./ruby-references.js";
import { rustReferenceHooks } from "./rust-references.js";
import { scssReferenceHooks } from "./scss-references.js";
import { swiftGraphImportHooks, swiftReferenceHooks } from "./swift-references.js";
import { cNamedImportStage } from "../name-import-stages/c-family.js";
import { genericNamedImportStage } from "../navigation-named-core.js";
import { csharpNamedImportStage } from "../name-import-stages/csharp.js";
import { namedImportStageFor } from "../name-import-stages/index.js";
import { kotlinNamedImportStage } from "../name-import-stages/kotlin.js";

/** Rust: macro arguments stay unparsed token trees. */
const rustLookupPolicy: NameLookupPolicy = {
  lookupName: ({ node, name }) => rustImportAlias(node) ?? name,
  // A name preceded by `.` or `::` there is a member or path receiver the raw tokens cannot
  // prove, so bare-name resolution would answer with an unrelated same-named free function.
  beforeLexical(use) {
    const owner = use.node.parent;
    const isMemberName = owner?.type === "enum_variant" || rustMemberType(owner);
    if (isMemberName && owner?.childForFieldName("name")?.startIndex === use.node.startIndex) {
      // The name is a declaration in its enum, trait or impl, not a use of a same-named import.
      const declaration = use.mod.locals.find(
        ({ range }) => range.start.index === use.node.startIndex && range.end.index === use.node.endIndex,
      );
      return declaration
        ? okGoToResult(use.index, declaration, { resolution: "exact", confidence: "high" })
        : { status: "not_found", reason: "Rust member declaration is not indexed" };
    }
    const bindingAt = (name: SyntaxNodeLike, spelling = name.text) =>
      findClosestScopeBinding(use.scopeIndex, spelling, name, use.parsed.sup);
    const alias = rustImportAlias(use.node);
    if (alias !== undefined && bindingAt(use.node, alias)?.earlierSameScope) {
      return { status: "not_found", reason: "Several Rust declarations share this import's alias" };
    }
    const qualifierBlocked = rustQualifiedAliasBlocker(use.node, (qualifier) => bindingAt(qualifier));
    if (qualifierBlocked === "unplaced") return null;
    if (qualifierBlocked === "external") return { status: "not_found", reason: EXTERNAL_PACKAGE_SELECTOR_REASON };
    if (rustFieldReadSelector(use.node)) return { status: "not_found", reason: "Rust field owner is not proven" };
    if (use.node.type === "shorthand_field_identifier" && !rustPatternOwnerOfBinding(use.node)) {
      return { status: "not_found", reason: "Rust shorthand pattern binding is not indexed" };
    }
    if (rustTypeParameter(use.node, use.parsed.sup.normalizeIdentifier)) {
      return { status: "not_found", reason: "Rust type names a generic parameter" };
    }
    if (!rustTokenTreeNameFollowsSeparator(use.node)) return undefined;
    return { status: "not_found", reason: "No resolvable receiver inside a Rust macro token tree" };
  },
  fromClosestBinding({ use, closestBinding }) {
    if (closestBinding) return undefined;
    if (rustDoubtfulPatternRead(use.node)) return { status: "not_found", reason: UNPROVEN_RUST_PATTERN_REASON };
    if (!rustUnprovenInitializerScope(use.node)) return undefined;
    return { status: "not_found", reason: "Nested Rust pattern may shadow this name" };
  },
  /** Only an import in reach of this position can bind the name; the tables of the file hold every module of it. */
  beforeCrossModule({ use, lookupName, closestBinding }) {
    const { index, mod, file, parsed, node, scopeIndex } = use;
    const scoped = rustModuleInScope(mod, scopeIndex, node, parsed.sup, closestBinding);
    if (!scoped.imports.length) return null;
    const callSite = { node, source: parsed.source };
    const found = genericNamedImportStage(index, scoped, file, parsed.sup, lookupName, undefined, undefined, callSite);
    if (found?.status !== "ok") return found;
    // The stage falls back to any export of the file and to the first export of a module.
    const resolution = found.provenance?.resolution;
    return resolution === "import" || resolution === "import-star" ? found : null;
  },
};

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
  rust: { ...rustLookupPolicy, references: rustReferenceHooks },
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
