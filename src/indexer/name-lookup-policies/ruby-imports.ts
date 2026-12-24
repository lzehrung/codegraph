import { fileIdentityKey } from "../../util/paths.js";
import { rubyOpeningPath } from "./ruby-constant-paths.js";
import { sameDef } from "../reference-context.js";
import { SymbolKind, type ProjectIndex, type SymbolDef } from "../types.js";
import type { ImportNameRules } from "../import-name-types.js";

function exportedNameForDef(index: ProjectIndex, def: SymbolDef): string | undefined {
  const mod = index.byFile.get(fileIdentityKey(def.file));
  if (!mod) return undefined;
  for (const entry of mod.exports) {
    if (entry.type !== "local") continue;
    if (!sameDef(entry.target, def, index.languageExtensions)) continue;
    return entry.exportedAs;
  }
  return undefined;
}

/** Tie-break only among openings of one proven path: retain the existing first-loaded representative. */
export function rubyLoadOrderDeclaration(
  index: ProjectIndex,
  startFile: string,
  exportedName: string,
  kind: SymbolDef["kind"],
): SymbolDef | null {
  const seen = new Set<string>();
  const walk = (file: string): SymbolDef | null => {
    const key = fileIdentityKey(file);
    if (seen.has(key)) return null;
    seen.add(key);
    const mod = index.byFile.get(key);
    if (!mod) return null;
    for (const imp of mod.imports) {
      if (imp.kind !== "star" || imp.staticMembersOf || typeof imp.resolved !== "string") continue;
      const found = walk(imp.resolved);
      if (found) return found;
    }
    for (const entry of mod.exports) {
      if (entry.type !== "local" || entry.exportedAs !== exportedName || entry.target.kind !== kind) continue;
      return entry.target;
    }
    return null;
  };
  return walk(startFile);
}

/** Reopenings name the same qualified constant regardless of the files' require edges. */
function sameReopenedRubyConstant(index: ProjectIndex, left: SymbolDef, right: SymbolDef): boolean {
  if (left.kind !== SymbolKind.Class || right.kind !== SymbolKind.Class) return false;
  const leftName = exportedNameForDef(index, left);
  const rightName = exportedNameForDef(index, right);
  return !!leftName && leftName === rightName;
}

export const RUBY_IMPORT_NAME_RULES: ImportNameRules = {
  starExpansion: { excludeMembers: true, namespaceKinds: { [SymbolKind.Class]: true } },
  star: {
    localFallback: "exports-only",
    excludeMembers: true,
    sameIdentity: sameReopenedRubyConstant,
    representative(index, group, useFile) {
      const exported = exportedNameForDef(index, group[0]!);
      if (!exported) return undefined;
      const first = rubyLoadOrderDeclaration(index, useFile, exported, group[0]!.kind);
      return first && group.some((part) => sameDef(part, first, index.languageExtensions)) ? first : undefined;
    },
    reopenedParts(index, def, table) {
      const empty = { parts: [], incomplete: false };
      const own = index.byFile
        .get(fileIdentityKey(def.file))
        ?.exports.find((entry) => entry.type === "local" && sameDef(entry.target, def, index.languageExtensions));
      if (own?.type !== "local" || !own.rubyConstant) return empty;
      const exported = own.rubyConstant.opening
        ? rubyOpeningPath(own.rubyConstant.headers!, own.rubyConstant.opening, table)
        : own.exportedAs;
      if (!exported) return { parts: [], incomplete: true };
      const parts: SymbolDef[] = [];
      for (const { entry } of table.get(exported) ?? []) {
        if (!entry.rubyConstant || sameDef(entry.target, def, index.languageExtensions)) continue;
        if (own.rubyConstant.kind !== entry.rubyConstant.kind || own.rubyConstant.kind === "assignment") {
          return { parts: [], incomplete: true };
        }
        parts.push(entry.target);
      }
      return { parts, incomplete: false };
    },
  },
};
