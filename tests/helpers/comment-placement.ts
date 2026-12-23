/** Where a comment sits in a parameter or argument list; `only` is a list with no other content. */
export type CommentPlace = "first" | "middle" | "last" | "only";

/** The comment spellings a language can put inside parentheses; a line comment ends with the newline it needs. */
export const BLOCK_COMMENT = "/* flag */";
export const LINE_COMMENT = "// flag\n";

/** The comma-separated `items` with `comment` at `place`; `only` ignores `items`. An empty comment adds nothing. */
export function listWithComment(items: readonly string[], place: CommentPlace, comment: string): string {
  const plain = items.join(", ");
  if (!comment) return plain;
  if (place === "first") return `${comment} ${plain}`;
  if (place === "last") return `${plain} ${comment}`;
  if (place === "only") return comment;
  return `${items[0]}, ${comment} ${items.slice(1).join(", ")}`;
}

/** The items a list at `place` holds: none for `only`, two otherwise. */
export function itemsAt(place: CommentPlace, item: (position: number) => string): string[] {
  return place === "only" ? [] : [item(1), item(2)];
}
