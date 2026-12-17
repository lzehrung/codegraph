/**
 * PHP additions to the shared name lookup order. Classes, functions, and constants occupy
 * separate namespaces, so the syntactic role of the use selects which one a name can bind.
 */
import { sliceText } from "../../util/ast.js";
import { getMemberAccessParts, isMemberAccessNode } from "../../util/member-access.js";
import { findClosestBinding } from "../navigation-local.js";
import {
  findPhpImportAlias,
  getPhpQualifiedReference,
  inferPhpQualifiedReferenceImportType,
  isPhpConstantRead,
  isPhpQualifiedReferenceNode,
} from "../navigation-php.js";
import { okGoToResult } from "../navigation-provenance.js";
import {
  lookupPhpConstant,
  phpClassReferenceMatchesDefinition,
  phpReferenceRoleMatchesKind,
  resolvePhpExplicitImport,
  resolvePhpNamespaceSymbol,
  resolvePhpSameScopeRoleDefinition,
} from "../php-namespace-symbols.js";
import { scopeNodesFor } from "../scope-nodes.js";
import { AMBIGUOUS_PHP_CONSTANT_REASON, NON_LEXICAL_SELECTOR_REASON } from "../ambiguous-resolution.js";
import type { SymbolDef } from "../types.js";
import type { BareNameUse, NameLookupPolicy, NameResolution } from "../name-resolution-types.js";

/** A class-reference form (`new X`, `X::y`, a type) cannot bind a same-named function. */
const isClassReference = (use: BareNameUse): boolean => inferPhpQualifiedReferenceImportType(use.node) === "class";

const classMatches = (use: BareNameUse, lookupName: string, def: SymbolDef): boolean =>
  phpClassReferenceMatchesDefinition(
    use.index,
    use.parsed.source,
    use.parsed.tree,
    use.node,
    lookupName,
    use.mod.imports,
    def,
  );

/**
 * A constant read follows PHP's namespace order (`CurrentNamespace\name`, then the global name), so a constant of
 * another namespace with the same spelling is never the answer. Nothing indexed under that order proves no constant.
 */
function resolveConstantRead(use: BareNameUse, spelling: string): NameResolution | undefined {
  const { index, mod, parsed, node } = use;
  const found = lookupPhpConstant(index, parsed, mod, node, spelling);
  if (!found) return undefined;
  if (found.status === "found") {
    return okGoToResult(index, found.def, { resolution: "php-qualified", confidence: "high" });
  }
  // A wrapper query may still reach an indexed declaration at that position (for example, a parameter default).
  // A failed path lookup must not rule that out. Reads at the final identifier keep normal constant diagnostics.
  if (isPhpQualifiedReferenceNode(node)) return undefined;
  return {
    status: "not_found",
    reason: found.status === "ambiguous" ? AMBIGUOUS_PHP_CONSTANT_REASON : "No matching PHP constant",
  };
}

export const phpLookupPolicy: NameLookupPolicy = {
  lookupName({ phpImport, node, name, parsed }) {
    if (phpImport || isPhpQualifiedReferenceNode(node)) return name;
    const parent = node.parent;
    return parent && isPhpQualifiedReferenceNode(parent) ? sliceText(parent, parsed.source) : name;
  },

  beforeLexical(use, lookupName) {
    const { index, mod, file, node, name, scopeIndex, parsed } = use;
    const row = scopeNodesFor("php");
    if (row.nonLexicalUse?.(node)) {
      return { status: "not_found", reason: NON_LEXICAL_SELECTOR_REASON };
    }
    const variableTypes = row.assignmentIdentifierTypes;
    if (variableTypes?.has(node.type) || (node.parent && variableTypes?.has(node.parent.type))) {
      const variable = findClosestBinding(scopeIndex, file, lookupName, node, parsed.sup, parsed.source, parsed.tree);
      if (!variable) return { status: "not_found", reason: "No matching PHP variable definition" };
      return okGoToResult(index, variable, { resolution: "exact", confidence: "high" });
    }
    // A declaration names itself even when an unrelated namespace uses the same spelling.
    const declaration = mod.locals.find(
      (local) => local.range.start.index === node.startIndex && local.range.end.index === node.endIndex,
    );
    if (declaration) return okGoToResult(index, declaration, { resolution: "exact", confidence: "high" });
    const access = node.parent;
    if (access && isMemberAccessNode(parsed.sup, access)) {
      const { property } = getMemberAccessParts(parsed.sup, access);
      if (property?.startIndex === node.startIndex) {
        return { status: "not_found", reason: "No matching PHP receiver member" };
      }
    }
    const role = use.phpImportType ?? inferPhpQualifiedReferenceImportType(node) ?? "const";
    const qualified = !use.phpImport && lookupName.includes("\\");
    const constantRead = role === "const" && isPhpConstantRead(node);
    // An import token names its own `use`; a qualified use in code never binds the alias of its last segment.
    const binding = use.phpImport ?? (qualified ? null : findPhpImportAlias(mod.imports, name, role));
    const alias = binding ? resolvePhpExplicitImport(index, binding, role) : null;
    if (alias) {
      return okGoToResult(index, alias, {
        via: { importedFrom: alias.file, exportedName: alias.localName },
        resolution: "import",
        confidence: "high",
      });
    }
    if (use.phpImport) {
      // The unresolved import cannot fall back to a symbol of its source token's spelling in the current namespace.
      if (role === "function" && getPhpQualifiedReference(node, parsed.source)) {
        return { status: "not_found", reason: "No matching PHP qualified function" };
      }
      return undefined;
    }
    if (constantRead && !binding) return resolveConstantRead(use, lookupName);
    if (role === "function") {
      const target = resolvePhpNamespaceSymbol(
        index,
        parsed.source,
        parsed.tree,
        node,
        lookupName,
        mod.imports,
        "function",
      );
      if (target) return okGoToResult(index, target, { resolution: "php-qualified", confidence: "high" });
      if (qualified) return { status: "not_found", reason: "No matching PHP qualified function" };
    }
    if (role !== "class") return undefined;
    const phpClass = resolvePhpNamespaceSymbol(index, parsed.source, parsed.tree, node, lookupName, mod.imports, role);
    if (!phpClass) return undefined;
    return okGoToResult(index, phpClass, {
      via: { exportedName: phpClass.localName },
      resolution: "php-qualified",
      confidence: "high",
    });
  },

  // Scope and export fallbacks may only name this exact class, or a symbol of the use's role.
  onLocal({ use, lookupName, closestBinding }, local) {
    const { index, mod, node, parsed } = use;
    if (use.phpImport) return { status: "not_found", reason: "No matching PHP symbol role" };
    if (isClassReference(use) && !classMatches(use, lookupName, local)) {
      return { status: "not_found", reason: "No matching PHP class" };
    }
    if (phpReferenceRoleMatchesKind(node, local.kind)) return undefined;
    const sameScope = closestBinding
      ? resolvePhpSameScopeRoleDefinition(index, mod, parsed.source, parsed.tree, node, lookupName, closestBinding)
      : null;
    if (sameScope) return okGoToResult(index, sameScope, { resolution: "exact", confidence: "high" });
    return { status: "not_found", reason: "No matching PHP symbol role" };
  },

  afterCrossModule({ use, lookupName }, resolved) {
    if (resolved?.status !== "ok") return undefined;
    if (use.phpImport) return { status: "not_found", reason: "No matching PHP symbol role" };
    if (isClassReference(use) && !classMatches(use, lookupName, resolved.definition)) {
      return { status: "not_found", reason: "No matching PHP class" };
    }
    if (!phpReferenceRoleMatchesKind(use.node, resolved.definition.kind)) {
      return { status: "not_found", reason: "No matching PHP symbol role" };
    }
    return undefined;
  },
};
