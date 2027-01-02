import { engineDefinition } from "../../engine/navigation.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../../languages/types.js";
import { fileIdentityKey } from "../../util/paths.js";
import { ensureParsedContextForIndex } from "../parsed-cache.js";
import type { ProjectIndex, SymbolDef } from "../types.js";

const TYPES = new Set(["abstract_class_declaration", "class", "class_declaration", "interface_declaration"]);
const ALIAS = "type_alias_declaration";
const HERITAGE = new Set([
  "class_heritage",
  "extends_clause",
  "extends_type_clause",
  "implements_clause",
  "superclass",
]);
const NAMES = new Set([
  "identifier",
  "member_expression",
  "nested_type_identifier",
  "type_identifier",
  "constant",
  "scope_resolution",
]);

const AROUND = new Set([...HERITAGE, "generic_type", "intersection_type"]);

/** The types that these parts of a heritage clause or of an alias name, without their type arguments. */
function namesIn(parts: readonly SyntaxNodeLike[]): SyntaxNodeLike[] {
  return parts.flatMap((part) => {
    if (NAMES.has(part.type)) return [part];
    return AROUND.has(part.type) ? namesIn(part.namedChildren) : [];
  });
}

/** The types above a type, or those that an alias stands for. */
function basesOf(type: SyntaxNodeLike): SyntaxNodeLike[] {
  if (type.type !== ALIAS) return namesIn(type.namedChildren.filter((child) => HERITAGE.has(child.type)));
  const value = type.childForFieldName("value");
  return value ? namesIn([value]) : [];
}

function hasMember(
  index: ProjectIndex,
  file: string,
  root: SyntaxTreeLike["rootNode"],
  type: SyntaxNodeLike,
  name: string,
): boolean {
  const locals = index.byFile.get(fileIdentityKey(file))?.locals ?? [];
  return locals.some(({ isMember, localName, range }) => {
    const start = range.start.index ?? -1;
    if (!isMember || localName !== name || start < type.startIndex || start >= type.endIndex) return false;
    return enclosingType(root.descendantForIndex(start, start))?.startIndex === type.startIndex;
  });
}

function enclosingType(node: SyntaxNodeLike | null): SyntaxNodeLike | null {
  while (node && !TYPES.has(node.type) && node.type !== ALIAS) node = node.parent;
  return node;
}

/**
 * The nearest type outside of the project above the type of `member`, as the code spells it, which can be an alias. A type
 * of the project that has the member itself ends the search there, because both take the new name.
 */
export async function outsideSupertype(index: ProjectIndex, member: SymbolDef): Promise<string | undefined> {
  const pending: Array<{ definition: SymbolDef; alias?: string }> = [{ definition: member }];
  const seen = new Set<string>();
  for (const { definition, alias } of pending) {
    const { file, range } = definition;
    const start = range.start.index ?? 0;
    const key = `${fileIdentityKey(file)}:${start}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const { tree } = await ensureParsedContextForIndex(index, file);
    const type = enclosingType(tree.rootNode.descendantForIndex(start, start));
    if (!type || (definition !== member && hasMember(index, file, tree.rootNode, type, member.localName))) continue;
    for (const name of basesOf(type)) {
      const written = (type.type === ALIAS && alias) || name.text;
      const { row, column } = (name.namedChildren.at(-1) ?? name).startPosition;
      const base = engineDefinition(index, { file, line: row + 1, column: column + 1 });
      if (base?.status !== "ok") return written;
      pending.push({ definition: base.definition, alias: written });
    }
  }
  return undefined;
}
