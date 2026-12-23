import { cFieldSelector } from "../../languages/definitions/c.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { toRange } from "../../util/ast.js";
import { bloomFilterMayContainName } from "../../util/bloom-filter.js";
import { fileIdentityKey } from "../../util/paths.js";
import {
  cachedParsedContextForIndexSync,
  readQuerySourceForIndexSync,
  tryEnsureParsedContextForIndex,
} from "../parsed-cache.js";
import { reverseReachableModules } from "../reference-query-index.js";
import type { MemberLookupPolicy } from "./types.js";

function cFieldOwnerNames(name: SyntaxNodeLike): string[] {
  let record = name.parent;
  while (record && record.type !== "struct_specifier" && record.type !== "union_specifier") record = record.parent;
  const tag = record?.childForFieldName("name");
  const names = tag ? [tag.text] : [];
  // A direct typedef of the record spells the owner without its tag.
  const typedef = record?.parent;
  if (typedef?.type === "type_definition") {
    for (const child of typedef.namedChildren) {
      if (child.type === "type_identifier") names.push(child.text);
    }
  }
  return names;
}

// A comment must end at its first terminator; do not backtrack across adjacent comments.
const C_TRIVIA = String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\r\n]*(?=[\r\n]|$)|\\\r?\n)*`;

function cDesignatorPattern(name: string): RegExp {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\.${C_TRIVIA}${escaped}${C_TRIVIA}=(?!=)`, "u");
}

/** Only report the first possible missing use. The normal scan has already collected the proven sites. */
export const cUnprovenFieldFile: NonNullable<MemberLookupPolicy["findUnprovenReferenceFile"]> = async (
  index,
  definition,
  name,
  context,
  hasReference,
) => {
  if (name.type !== "field_identifier" || name.parent?.type !== "field_declaration") return;
  const spelling = definition.localName;
  const fieldNames = [spelling];
  const ownerNames = cFieldOwnerNames(name);
  const declaringKey = fileIdentityKey(definition.file);
  let designator: RegExp | undefined;
  const { modules } = reverseReachableModules(index, [definition.file], { throughImports: true });
  for (const { file } of modules) {
    const key = fileIdentityKey(file);
    const filter = index.bloomFilters?.get(key);
    if (!bloomFilterMayContainName(filter, context.sup, fieldNames)) continue;
    let parsed = key === declaringKey ? context : cachedParsedContextForIndexSync(index, file);
    if (!parsed && !bloomFilterMayContainName(filter, context.sup, ownerNames)) {
      // A designator may use the record without naming it here, for example through a typedef from an includer.
      const source = readQuerySourceForIndexSync(index, file);
      if (source === null) return file;
      if (!(designator ??= cDesignatorPattern(spelling)).test(source)) continue;
    }
    parsed ??= (await tryEnsureParsedContextForIndex(index, file)) ?? undefined;
    if (!parsed) return file;
    const visit = (node: SyntaxNodeLike): boolean => {
      if (cFieldSelector(node) && node.text === spelling && !hasReference(file, toRange(node))) return true;
      for (const child of node.namedChildren) {
        if (visit(child)) return true;
      }
      return false;
    };
    if (visit(parsed.tree.rootNode)) return file;
  }
};
