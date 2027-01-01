import { engineCounterparts } from "../../engine/navigation.js";
import { normalizeCsharpIdentifier } from "../../util/identifiers.js";
import { fileIdentityKey } from "../../util/paths.js";
import { compareStrings } from "../../util/strings.js";
import { definitionIdentityKey } from "../reference-context.js";
import type { ImportBinding, ProjectIndex, SymbolDef } from "../types.js";
import type { ImportNameRules } from "../import-name-types.js";

/**
 * The name that a C# binding looks up in its file. A `using N;` and an alias for `N.Type` mean a type of that namespace,
 * never one that the file declares in another one. `from` of an alias is the namespace, or the full name of the type.
 */
function csharpImportLookupName(imp: ImportBinding, exportedName: string): string {
  const isSimple = exportedName && !exportedName.includes(".") && !exportedName.startsWith("global::");
  if (!isSimple || (imp.kind !== "named" && imp.kind !== "star")) return exportedName;
  const from = imp.from.trim();
  if (!from) return exportedName;
  const last = from.split(".").filter(Boolean).at(-1);
  const isOfType =
    imp.kind === "named" && !!last && normalizeCsharpIdentifier(last) === normalizeCsharpIdentifier(exportedName);
  return isOfType ? from : `${from}.${exportedName}`;
}

/** Leaves the first part of each `partial` type, in the order of files and places. */
export function withoutFurtherParts(index: ProjectIndex, candidates: readonly SymbolDef[]): SymbolDef[] {
  if (candidates.length < 2) return [...candidates];
  const ordered = candidates.toSorted(
    (left, right) =>
      compareStrings(fileIdentityKey(left.file), fileIdentityKey(right.file)) ||
      (left.range.start.index ?? 0) - (right.range.start.index ?? 0),
  );
  const further = new Set<string>();
  return ordered.filter((candidate) => {
    if (further.has(definitionIdentityKey(candidate))) return false;
    for (const part of engineCounterparts(index, candidate) ?? []) further.add(definitionIdentityKey(part));
    return true;
  });
}

export const CSHARP_IMPORT_NAME_RULES: ImportNameRules = {
  namespaceLookup: { separator: ".", globalPrefix: "global::", coalesce: withoutFurtherParts },
  resolveTarget(index, imp, targetFile, exportedName, options, _namespace, deps) {
    const lookupName = csharpImportLookupName(imp, exportedName);
    if (imp.kind === "star") return deps.resolveCsharpNamespaceImport(index, imp, targetFile, lookupName, options);
    const hit = deps.resolveExport(index, targetFile, lookupName, options);
    if (hit?.kind === "resolved") return hit.def;
    return hit ? { namespace: hit.file } : null;
  },
};
