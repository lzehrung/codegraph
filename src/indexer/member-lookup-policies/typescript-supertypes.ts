import { engineDefinition } from "../../engine/navigation.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { fileIdentityKey } from "../../util/paths.js";
import { ensureParsedContextForIndex } from "../parsed-cache.js";
import type { ProjectIndex, SymbolDef } from "../types.js";

const TYPES = new Set(["abstract_class_declaration", "class", "class_declaration", "interface_declaration"]);
const HERITAGE = new Set(["class_heritage", "extends_clause", "extends_type_clause", "implements_clause"]);
const NAMES = new Set(["identifier", "member_expression", "nested_type_identifier", "type_identifier"]);

/** The names that a heritage clause lists, without their type arguments. */
function namesIn(clause: SyntaxNodeLike): SyntaxNodeLike[] {
  return clause.namedChildren.flatMap((child) => {
    if (NAMES.has(child.type)) return [child];
    return HERITAGE.has(child.type) || child.type === "generic_type" ? namesIn(child) : [];
  });
}

function hasMember(index: ProjectIndex, file: string, type: SyntaxNodeLike, name: string): boolean {
  const locals = index.byFile.get(fileIdentityKey(file))?.locals ?? [];
  return locals.some(({ isMember, localName, range }) => {
    const start = range.start.index ?? -1;
    return isMember && localName === name && start >= type.startIndex && start < type.endIndex;
  });
}

/**
 * The nearest type outside of the project above the type of `member`, as the code spells it. A type of the project that
 * has the member itself ends the search there, because both take the new name.
 */
export async function outsideSupertype(index: ProjectIndex, member: SymbolDef): Promise<string | undefined> {
  const pending = [member];
  const seen = new Set<string>();
  for (const definition of pending) {
    const { file, range } = definition;
    const start = range.start.index ?? 0;
    const key = `${fileIdentityKey(file)}:${start}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const { tree } = await ensureParsedContextForIndex(index, file);
    let type: SyntaxNodeLike | null = tree.rootNode.descendantForIndex(start, start);
    while (type && !TYPES.has(type.type)) type = type.parent;
    if (!type || (definition !== member && hasMember(index, file, type, member.localName))) continue;
    const clauses = type.namedChildren.filter((child) => HERITAGE.has(child.type));
    for (const name of clauses.flatMap(namesIn)) {
      const { row, column } = (name.namedChildren.at(-1) ?? name).startPosition;
      const base = engineDefinition(index, { file, line: row + 1, column: column + 1 });
      if (base?.status !== "ok") return name.text;
      pending.push(base.definition);
    }
  }
  return undefined;
}
