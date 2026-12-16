import type { Range } from "../types.js";
import type { SyntaxNodeLike } from "../languages/types.js";

/** Node-like interface for AST nodes with position info */
interface NodeLike {
  startIndex: number;
  endIndex: number;
  startPosition: { row: number; column: number };
  endPosition: { row: number; column: number };
}

export function containsNode(container: NodeLike, node: NodeLike): boolean {
  return container.startIndex <= node.startIndex && container.endIndex >= node.endIndex;
}

/** True when `node` is any child stored under `field`, including a repeated field name. */
export function fieldIncludesNode(parent: SyntaxNodeLike, field: string, node: SyntaxNodeLike): boolean {
  if (parent.childForFieldNameAt) {
    const child = parent.childForFieldNameAt(field, node.startIndex);
    return !!child && child.endIndex === node.endIndex;
  }
  const selector = parent.childForFieldName(field);
  return !!selector && selector.startIndex === node.startIndex && selector.endIndex === node.endIndex;
}

/** The topmost ancestor of a node, or the node itself when it has no parent. */
export function rootNodeOf<T extends { parent: T | null }>(node: T): T {
  let current = node;
  while (current.parent) current = current.parent;
  return current;
}

export function sliceText(node: NodeLike | null | undefined, src: string): string {
  if (!node || !src) return "";
  return src.slice(node.startIndex, node.endIndex);
}
/**
 * A copy of `value` that shares no storage with the text it was sliced from. In V8 a slice of 13 or more characters
 * keeps its whole parent string alive; joining it to another string and slicing again copies the characters into a
 * new string. Use it for names that outlive the source text they were read from.
 */
export function detachedString(value: string): string {
  return ` ${value}`.slice(1);
}
export function unquote(s: string): string {
  if (!s || typeof s !== "string") return s;
  const t = s.trim();
  return (t.startsWith('"') && t.endsWith('"')) ||
    (t.startsWith("'") && t.endsWith("'")) ||
    (t.startsWith("`") && t.endsWith("`"))
    ? t.slice(1, -1)
    : t;
}
export function toRange(node: NodeLike | null | undefined): Range {
  if (!node) {
    return {
      start: { line: 0, column: 0, index: 0 },
      end: { line: 0, column: 0, index: 0 },
    };
  }
  return {
    start: {
      line: node.startPosition.row + 1,
      column: node.startPosition.column + 1,
      index: node.startIndex,
    },
    end: {
      line: node.endPosition.row + 1,
      column: node.endPosition.column + 1,
      index: node.endIndex,
    },
  };
}
