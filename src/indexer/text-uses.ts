import type { SyntaxNodeLike } from "../languages/types.js";
import type { FileId, Range } from "../types.js";
import { collectLineStartOffsets, positionAtOffset } from "../util/lines.js";
import { escapeRegExp } from "../util/strings.js";
import { parseSyntaxTree } from "../util/syntax-tree.js";
import type { ParsedFileContext } from "./parse-context.js";
import { ensureParsedContextForIndex } from "./parsed-cache.js";
import type { ProjectIndex } from "./types.js";

/** Attributes that hold or name code: Vue bindings, events, directives and template refs, and Svelte directives. */
const CODE_ATTRIBUTE = /^(?:[:@#.]|v-|ref=|(?:animate|bind|class|in|let|out|style|transition|use):)/;

/**
 * Where the markup or styles of a Vue or Svelte file write `name` as code: inside braces, in a bound attribute, as a
 * component tag, or in `v-bind()` of a style. No symbol table reads them, and words in the text of a page are not code.
 */
export async function findTemplateUse(index: ProjectIndex, file: FileId, name: string): Promise<Range | undefined> {
  // A component `MyCard` can also be written `<my-card>`.
  const kebab = escapeRegExp(name.replace(/\B[A-Z]/g, "-$&").toLowerCase());
  const spelled = `(?:${escapeRegExp(name)}|(?<=</?)${kebab})`;
  const pattern = new RegExp(`(?<!\\p{ID_Continue})${spelled}(?![\\p{ID_Continue}$])`, "gu");
  const { embeddedBlocks } = await ensureParsedContextForIndex(index, file);
  for (const { source, sup } of embeddedBlocks ?? []) {
    let tree;
    for (const { 0: text, index: start } of source.matchAll(pattern)) {
      tree ??= parseSyntaxTree(source, sup).tree;
      const node = tree?.rootNode.descendantForIndex(start, start + text.length);
      if (!node || node.type === "comment") continue;
      const before = source.slice(0, start);
      let attribute = node;
      while (attribute.parent && attribute.type !== "attribute") attribute = attribute.parent;
      const inBraces = before.split("{").length > before.split("}").length;
      const isMarkupCode = node.type === "tag_name" || inBraces || CODE_ATTRIBUTE.test(attribute.text);
      if (tree?.rootNode.type === "stylesheet" ? !/v-bind\(["'\s]*$/.test(before) : !isMarkupCode) continue;
      const lines = collectLineStartOffsets(source);
      return { start: positionAtOffset(lines, start), end: positionAtOffset(lines, start + text.length) };
    }
  }
}

/** The strings of a file whose text is `name` (`getattr(x, "save")`) or that read it as a template field (`{{.Title}}`). */
export function stringsNaming({ source, tree }: ParsedFileContext, name: string): SyntaxNodeLike[] {
  const spelled = escapeRegExp(name);
  const pattern = new RegExp(`(["'\`])${spelled}\\1|\\{\\{[^{}]*\\.${spelled}(?!\\p{ID_Continue})`, "gu");
  const nodes = Array.from(source.matchAll(pattern), ({ 0: text, index }) => {
    const start = index + text.lastIndexOf(name);
    return tree.rootNode.descendantForIndex(start, start + name.length);
  });
  return nodes.filter((node) => classifyTextualOccurrence(node) === "string");
}

export function classifyTextualOccurrence(node: {
  type: string;
  parent: { type: string; parent: (typeof node)["parent"] } | null;
}): "comment" | "string" | null {
  let current: { type: string; parent: (typeof node)["parent"] } | null = node;
  let stringLike = false;
  while (current) {
    const type = current.type.toLocaleLowerCase();
    if (type.includes("comment")) return "comment";
    if (type.includes("import") || type === "use_declaration" || type === "template_substitution") {
      return null;
    }
    if (type.includes("string") || type.includes("template") || type.includes("quoted") || type === "char_literal") {
      stringLike = true;
    }
    current = current.parent;
  }
  return stringLike ? "string" : null;
}
