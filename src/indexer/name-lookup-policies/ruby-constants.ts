import type { SyntaxNodeLike } from "../../languages/types.js";
import { rubyConstantPath, rubyLexicalHeaders } from "../../util/ruby-tree.js";
import {
  EXTERNAL_PACKAGE_SELECTOR_REASON,
  UNPLACED_NAME_REASON,
  UNRESOLVED_QUALIFIED_TYPE_REASON,
} from "../ambiguous-resolution.js";
import type { RubyConstantReference } from "../member-lookup-policies/ruby-owner-types.js";
import { okGoToResult } from "../navigation-provenance.js";
import { localExportsByName } from "../reference-query-index.js";
import type { GoToResult, ModuleIndex, ProjectIndex, SymbolDef } from "../types.js";
import { rubyLoadOrderDeclaration } from "./ruby-imports.js";
import { rubyLookupPath, rubyReference } from "./ruby-constant-paths.js";

/** Bare and qualified names have the same root lookup. A compact header contributes just one scope. */
export function readRubyConstantReference(node: SyntaxNodeLike, index: ProjectIndex): RubyConstantReference | null {
  const written = rubyConstantPath(node);
  if (!written) return null;
  return rubyReference(written, rubyLexicalHeaders(node), localExportsByName(index));
}

/** Pick a representative only after resolving the entire path. Requires never limit candidate paths. */
export function resolveRubyConstantReference(
  index: ProjectIndex,
  mod: ModuleIndex,
  reference: RubyConstantReference,
): SymbolDef | null | undefined {
  const table = localExportsByName(index);
  const path = rubyLookupPath(table, reference);
  if (path === undefined || path === null) return path;
  let first: SymbolDef | undefined;
  let local: SymbolDef | undefined;
  let direct: SymbolDef | undefined;
  let superclass: SymbolDef | null | undefined;
  let kind: string | undefined;
  let reopened = false;
  const entries = table.get(path)!;
  for (const { module, entry } of entries) {
    const fact = entry.rubyConstant;
    if (!fact) continue;
    if (kind && (kind !== fact.kind || kind === "assignment")) return null;
    kind = fact.kind;
    if (first) reopened = true;
    first ??= entry.target;
    if (module === mod) local = entry.target;
    if (!direct && mod.imports.some((imp) => imp.kind === "namespace" && imp.resolved === module.file)) {
      direct = entry.target;
    }
    if (fact.superclass) superclass = superclass === undefined ? entry.target : null;
  }
  if (!reopened || !first) return first;
  if (local) return local;
  if (direct && (reference.anchor !== "lexical" || reference.names.length > 1)) return direct;
  const loaded = rubyLoadOrderDeclaration(index, mod.file, path, first.kind);
  if (loaded && entries.some(({ entry }) => entry.target === loaded)) return loaded;
  return superclass ?? null;
}

/** A declaration selects its own token. A path suffix never falls back to a bare name of the same spelling. */
export function rubyConstantResult(index: ProjectIndex, mod: ModuleIndex, node: SyntaxNodeLike): GoToResult {
  const parent = node.parent;
  const path = parent?.type === "scope_resolution" && parent.childForFieldName("name")?.id === node.id ? parent : node;
  const owner = path.parent;
  const opening = owner?.type === "module" || owner?.type === "class";
  if (
    (opening && owner.childForFieldName("name")?.id === path.id) ||
    (owner?.type === "assignment" && owner.childForFieldName("left")?.id === path.id)
  ) {
    const token = owner.type === "assignment" ? node : path;
    const own = mod.locals.find(
      (local) => local.range.start.index === token.startIndex && local.range.end.index === token.endIndex,
    );
    if (own) return okGoToResult(index, own, { resolution: "exact", confidence: "high" });
  }
  const reference = readRubyConstantReference(path, index);
  const def = reference && resolveRubyConstantReference(index, mod, reference);
  if (!def || !reference) {
    if (def === null) return { status: "not_found", reason: UNRESOLVED_QUALIFIED_TYPE_REASON };
    return { status: "not_found", reason: node === path ? UNPLACED_NAME_REASON : EXTERNAL_PACKAGE_SELECTOR_REASON };
  }
  if (node !== path)
    return okGoToResult(index, def, {
      via: { exportedName: reference.names.join("::") },
      resolution: "member-access",
      confidence: "medium",
    });
  const imported = mod.imports.find((imp) => imp.kind === "star" && imp.resolved === def.file);
  if (imported)
    return okGoToResult(index, def, {
      via: { importedFrom: def.file, exportedName: node.text },
      resolution: "import-star",
      confidence: "medium",
    });
  return okGoToResult(index, def, { resolution: "exact", confidence: "high" });
}
