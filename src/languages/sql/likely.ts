import { engineReferences } from "../../engine/navigation.js";
import { createNavigationProvenance, okGoToResult } from "../../indexer/navigation-provenance.js";
import type {
  FindReferencesResult,
  GoToRequest,
  GoToResult,
  ProjectIndex,
  Reference,
  SymbolDef,
} from "../../indexer/types.js";
import { fileIdentityKey } from "../../util/paths.js";
import { compareStrings } from "../../util/strings.js";
import { isSqlFilePath } from "./classify-sql-file.js";
import { isUnreadSqlObject, likelySqlUses } from "./unread.js";

/** What a name in a SQL file most likely means where the engine finds nothing. A column stands for its table. */
export function likelySqlDefinition(index: ProjectIndex, request: GoToRequest): GoToResult | undefined {
  if (!isSqlFilePath(request.file, index.languageExtensions)) return undefined;
  const use = likelySqlUses(index)
    ?.get(fileIdentityKey(request.file))
    ?.find(({ written }) => isWithin(written, request));
  return use && okGoToResult(index, use.target, { resolution: "exact", confidence: "low" });
}

function isWithin({ start, end }: Reference["range"], { line, column }: GoToRequest): boolean {
  return start.line === line && column >= start.column && column < end.column;
}

/**
 * The uses of a SQL object with those that are only likely. `known` is what the engine says. It knows nothing of an
 * object that only the older reader finds.
 */
export function withLikelySqlUses(
  index: ProjectIndex,
  request: GoToRequest | { def: SymbolDef },
  mode: "all" | "usages" | "rename",
  maxReferences: number | undefined,
  known: FindReferencesResult,
): FindReferencesResult {
  if (known.status !== "ok") {
    const meant = "def" in request ? undefined : likelySqlDefinition(index, request);
    const def = "def" in request ? request.def : meant?.status === "ok" && meant.definition;
    if (!def) return known;
    if (!isUnreadSqlObject(index, def)) {
      const found =
        "def" in request
          ? undefined
          : engineReferences(index, { def }, mode, maxReferences === undefined ? {} : { maxReferences });
      return found?.status === "ok" ? withLikelySqlUses(index, { def }, mode, maxReferences, found) : known;
    }
    const provenance = createNavigationProvenance("exact", "low");
    const referenceCoverage = { scope: "indexed_candidates", state: "partial", reasons: ["parse_error"] } as const;
    known = {
      status: "ok",
      definition: def,
      references: [],
      provenance,
      referenceCoverage: { ...referenceCoverage, reasons: [...referenceCoverage.reasons], affectedFiles: [def.file] },
    };
  }
  const { definition, references, referenceCoverage } = known;
  const likely: Reference[] = [];
  for (const uses of likelySqlUses(index)?.values() ?? []) {
    for (const { file, target, range, role } of uses) {
      const isOne = target.file === definition.file && target.range.start.index === definition.range.start.index;
      const isListed = role === "use" || (role === "declaration" && mode !== "usages");
      if (isOne && isListed) likely.push({ file, range });
    }
  }
  if (!likely.length) return known;
  const all = [...references, ...likely].sort(
    (left, right) =>
      compareStrings(left.file, right.file) ||
      left.range.start.line - right.range.start.line ||
      left.range.start.column - right.range.start.column,
  );
  const isTruncated = maxReferences !== undefined && all.length > maxReferences;
  const reasons = new Set([...(referenceCoverage.reasons ?? []), "parse_error" as const]);
  if (isTruncated) reasons.add("truncated");
  return {
    ...known,
    references: isTruncated ? all.slice(0, maxReferences) : all,
    referenceCoverage: { ...referenceCoverage, state: "partial", reasons: [...reasons] },
  };
}
