/**
 * Per-language additions to the shared bare-name lookup order in `../name-resolution.ts`.
 * New lookup rules belong in a policy here, never in a consumer (go-to-definition, references,
 * or the detailed graph), so every consumer answers the same way.
 */
import {
  EXTERNAL_PACKAGE_SELECTOR_REASON,
  NON_LEXICAL_SELECTOR_REASON,
  UNPLACED_NAME_REASON,
  UNPROVEN_RUST_PATTERN_REASON,
} from "../ambiguous-resolution.js";
import { getCallArgumentCount } from "../../languages/callable-arity.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { sliceText } from "../../util/ast.js";
import { rustTokenTreeNameFollowsSeparator } from "../../util/member-access.js";
import { fileIdentityKey } from "../../util/paths.js";
import { pythonSignatureStarNameAtUse } from "../navigation-goto.js";
import { okGoToResult } from "../navigation-provenance.js";
import { resolveImported } from "../navigation-resolve.js";
import { isNonLexicalValueUse, rustTypeParameter, scopeNodesFor } from "../scope-nodes.js";
import {
  GO_BLANK_IDENTIFIER_REASON,
  goAnonymousFieldUnprovenAtKey,
  goAnonymousStructFieldOwner,
  goBlankIdentifier,
  goIndexedCallQualifier,
  goPotentialLiteralFieldType,
  goQualifierSyntax,
  goSelectorQualifier,
  isGoFunctionTypeParameterName,
} from "../scope-binding-policies/go-binding.js";
import {
  rustDoubtfulPatternRead,
  rustFieldReadSelector,
  rustQualifiedAliasBlocker,
  rustUnprovenInitializerScope,
} from "../scope-binding-policies/rust-binding.js";
import { rustMemberType, rustPatternOwnerOfBinding } from "../scope-binding-policies/rust-pattern-syntax.js";
import { findClosestScopeBinding } from "../scope-lookup.js";
import { typescriptOverloadImplementationAcceptsCount } from "../ts-callables.js";
import { type ModuleIndex, type SymbolDef, SymbolKind } from "../types.js";
import type { NameLookupPolicy } from "../name-resolution-types.js";
import { pythonTypeParameterInHeader } from "../type-parameters.js";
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
import { pythonReferenceHooks } from "./python-references.js";
import { pythonQuotedAnnotationName } from "./python-annotation-syntax.js";
import { pythonForwardAnnotationAtUse } from "./python-annotations.js";
import { rubyReferenceHooks } from "./ruby-references.js";
import { rustReferenceHooks } from "./rust-references.js";
import { scssReferenceHooks } from "./scss-references.js";
import { swiftGraphImportHooks, swiftReferenceHooks } from "./swift-references.js";
import { typescriptReferenceHooks } from "./typescript-references.js";
import { cNamedImportStage } from "../name-import-stages/c-family.js";
import { genericNamedImportStage } from "../navigation-named-core.js";
import { csharpNamedImportStage } from "../name-import-stages/csharp.js";
import { namedImportStageFor } from "../name-import-stages/index.js";
import { kotlinNamedImportStage } from "../name-import-stages/kotlin.js";
import { pythonNamedImportStage } from "../name-import-stages/python.js";

/** Whether a function shares its name with another function in its file (an overload set). */
function hasSameNameSiblings(module: ModuleIndex, def: SymbolDef): boolean {
  return module.locals.some(
    (candidate) =>
      candidate.kind === def.kind &&
      candidate.localName === def.localName &&
      candidate.range.start.index !== def.range.start.index,
  );
}

/** TypeScript overloads: a call must match a signature of the implementation it names. */
const typescriptLookupPolicy: NameLookupPolicy = {
  onUnboundLocal({ use, closestBinding }) {
    if (closestBinding?.kind !== "function" || use.node.parent?.type !== "call_expression") return undefined;
    return { status: "not_found", reason: "No matching TypeScript overload signature" };
  },
  afterCrossModule({ use }, resolved) {
    const call = use.node.parent;
    if (call?.type !== "call_expression" || resolved?.status !== "ok") return undefined;
    const target = resolved.definition;
    if (target.kind !== SymbolKind.Function) return undefined;
    const argumentCount = getCallArgumentCount({ languageId: use.parsed.sup.id, source: use.parsed.source, call });
    const targetModule = use.index.byFile.get(fileIdentityKey(target.file));
    // Only an overload set needs the target's syntax; a single implementation accepts any count.
    if (argumentCount === null || !targetModule || !hasSameNameSiblings(targetModule, target)) return undefined;
    const targetContext = use.files.get(target.file);
    if (!targetContext || (targetContext.sup.id !== "ts" && targetContext.sup.id !== "tsx")) return undefined;
    const accepted = typescriptOverloadImplementationAcceptsCount({
      implementation: target,
      locals: targetModule.locals,
      argumentCount,
    });
    return accepted ? undefined : { status: "not_found", reason: "No matching TypeScript overload signature" };
  },
  // A re-exported overload set lives in another file than the module the import names.
  *preloadFiles(index, mod) {
    for (const imp of mod.imports) {
      if (imp.kind !== "named" && imp.kind !== "default") continue;
      const target = resolveImported(index, imp, imp.kind === "default" ? "default" : imp.imported);
      if (!target || "namespace" in target) continue;
      const targetModule = index.byFile.get(fileIdentityKey(target.file));
      if (targetModule && hasSameNameSiblings(targetModule, target)) yield target.file;
    }
  },
};

/** Python declarations and module calls. */
const pythonLookupPolicy: NameLookupPolicy = {
  beforeLexical({ index, mod, node, parsed, scopeIndex }, lookupName) {
    if (scopeNodesFor("python").nonLexicalUse?.(node)) {
      return { status: "not_found", reason: NON_LEXICAL_SELECTOR_REASON };
    }
    if (pythonTypeParameterInHeader(node)) {
      return { status: "not_found", reason: "No indexed definition for this Python type parameter" };
    }
    const { source, tree, sup } = parsed;
    if (node.type === "string_content" && lookupName === pythonQuotedAnnotationName(node)) {
      return (
        pythonForwardAnnotationAtUse(index, mod, node, source, tree, sup, scopeIndex, lookupName) ?? {
          status: "not_found",
          reason: UNPLACED_NAME_REASON,
        }
      );
    }
    const signature = pythonSignatureStarNameAtUse(index, mod, node, source, tree, sup, scopeIndex);
    if (signature?.status === "not_found" && signature.reason === UNPLACED_NAME_REASON) {
      return pythonForwardAnnotationAtUse(index, mod, node, source, tree, sup, scopeIndex, lookupName) ?? signature;
    }
    if (signature) return signature;
    const declaration = node.parent;
    if (declaration?.type !== "function_definition" && declaration?.type !== "class_definition") return undefined;
    if (declaration.childForFieldName("name")?.id !== node.id) return undefined;
    // A declaration's name is not a read of a same-named binding in its body.
    const own = mod.locals.find(
      (local) => local.range.start.index === node.startIndex && local.range.end.index === node.endIndex,
    );
    if (own) return okGoToResult(index, own, { resolution: "exact", confidence: "high" });
    return { status: "not_found", reason: "No indexed definition for this Python declaration" };
  },
  afterCrossModule({ use, closestBinding, lookupName }, resolved) {
    if (!resolved && !closestBinding) {
      const { index, mod, parsed, node, scopeIndex } = use;
      return pythonForwardAnnotationAtUse(
        index,
        mod,
        node,
        parsed.source,
        parsed.tree,
        parsed.sup,
        scopeIndex,
        lookupName,
        null,
      );
    }
    if (use.node.parent?.type !== "call" || resolved?.status !== "ok") return undefined;
    if (resolved.provenance?.resolution !== "namespace") return undefined;
    // A namespace binding holds a module object: the call is an error, not a call to the
    // module's first export.
    return { status: "not_found", reason: "No callable definition for a Python module binding" };
  },
};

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

/** Go package aliases yield to locals, but neither an alias nor a selector suffix reads a bare package name. */
const goLookupPolicy: NameLookupPolicy = {
  namedImports: namedImportStageFor("go"),
  beforeLexical({ index, file, node, parsed, scopeIndex }, lookupName) {
    // The blank identifier binds nothing, so it is neither a declaration to open nor a use of a same-spelled name.
    if (goBlankIdentifier(node)) return { status: "not_found", reason: GO_BLANK_IDENTIFIER_REASON };
    // These names declare themselves, not a same-named local or package member.
    if (parsed.sup.isDeclarationSpelling?.(node)) {
      if (goAnonymousStructFieldOwner(node)) {
        // Unlike an indexed field, an anonymous struct's field has only a scope binding at its declaration.
        const bindings = scopeIndex.bindings.get(parsed.sup.normalizeIdentifier(lookupName));
        const own = bindings?.find((binding) => binding.def?.start.index === node.startIndex);
        if (own?.def) {
          return okGoToResult(
            index,
            { file, localName: own.name, kind: SymbolKind.Variable, range: own.def },
            { resolution: "exact", confidence: "high" },
          );
        }
      }
      return null;
    }
    if (isGoFunctionTypeParameterName(node)) return null;
    const qualifier = goSelectorQualifier(node);
    if (qualifier) {
      const binding = findClosestScopeBinding(scopeIndex, sliceText(qualifier, parsed.source), qualifier, parsed.sup);
      const namespace = binding?.import;
      if (namespace?.kind === "namespace") {
        const reason = typeof namespace.resolved === "string" ? UNPLACED_NAME_REASON : EXTERNAL_PACKAGE_SELECTOR_REASON;
        return { status: "not_found", reason };
      }
      if (node.type === "type_identifier") return { status: "not_found", reason: UNPLACED_NAME_REASON };
    }
    if (node.type === "field_identifier" && isNonLexicalValueUse(scopeNodesFor(parsed.sup.id), node)) {
      return { status: "not_found", reason: NON_LEXICAL_SELECTOR_REASON };
    }
  },
  ignoresBinding: (_use, binding) => binding.callable?.kind === "instance-method",
  fromClosestBinding({ use, closestBinding }) {
    if (!goQualifierSyntax(use.node)) return undefined;
    const binding = closestBinding?.import;
    if (binding?.kind === "namespace" && typeof binding.resolved !== "string") {
      return { status: "not_found", reason: UNPLACED_NAME_REASON };
    }
    if (use.node.type === "package_identifier" && binding?.kind !== "namespace") {
      const value = closestBinding?.kind === "local" || closestBinding?.kind === "param";
      if (!value || !goIndexedCallQualifier(use.node)) return { status: "not_found", reason: UNPLACED_NAME_REASON };
    }
  },
  wrapRest({ use }, rest) {
    const type = goPotentialLiteralFieldType(use.node);
    if (!type || (type !== "elided" && type.type === "struct_type")) return rest();
    return { status: "deferred", request: { kind: "go-literal-key", type, valueFallback: rest }, fallback: null };
  },
  onLocal({ use: { node }, closestBinding }) {
    const declaration = closestBinding?.node;
    if (declaration && goAnonymousFieldUnprovenAtKey(declaration, node)) {
      return { status: "not_found", reason: UNPLACED_NAME_REASON };
    }
  },
  afterCrossModule({ use, closestBinding }, resolved) {
    if (closestBinding?.import?.kind !== "namespace" || !goQualifierSyntax(use.node)) return undefined;
    if (resolved?.status !== "ok" || resolved.provenance?.resolution !== "namespace") {
      return { status: "not_found", reason: UNPLACED_NAME_REASON };
    }
  },
  moduleAliasIsUnshadowed: ({ closestBinding }) => !closestBinding || closestBinding.import?.kind === "namespace",
};
/** A Zig declaration initialized from an imported member names the source symbol. */
const zigLookupPolicy: NameLookupPolicy = {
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
  go: goLookupPolicy,
  kotlin: {
    ...kotlinLookupPolicy,
    imports: { ...importNamePolicyFor("kotlin"), ...kotlinGraphImportHooks },
    namedImports: kotlinNamedImportStage,
    references: kotlinReferenceHooks,
  },
  php: { ...phpLookupPolicy, references: phpReferenceHooks },
  python: {
    ...pythonLookupPolicy,
    imports: importNamePolicyFor("python"),
    namedImports: pythonNamedImportStage,
    references: pythonReferenceHooks,
  },
  ruby: { ...rubyLookupPolicy, imports: importNamePolicyFor("ruby"), references: rubyReferenceHooks },
  rust: { ...rustLookupPolicy, references: rustReferenceHooks },
  swift: {
    ...swiftLookupPolicy,
    imports: { ...swiftLookupPolicy.imports, ...swiftGraphImportHooks },
    namedImports: namedImportStageFor("swift"),
    references: swiftReferenceHooks,
  },
  ts: { ...typescriptLookupPolicy, references: typescriptReferenceHooks },
  tsx: { ...typescriptLookupPolicy, references: typescriptReferenceHooks },
  zig: zigLookupPolicy,
};

export function nameLookupPolicyFor(languageId: string): NameLookupPolicy {
  return POLICIES[languageId] ?? NO_POLICY;
}
