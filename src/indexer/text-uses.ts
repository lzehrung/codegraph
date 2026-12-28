import type { PreparedSFCEmbeddedBlock } from "../languages/file-prep.js";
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

/** A name that code around a script writes: the one of a tag, that of a member behind a dot, or another one. */
export type TemplateUse = { text: string; start: number; isTag: boolean; isMember: boolean };

/**
 * Where the markup or styles of a Vue or Svelte file write what `pattern` finds as code: inside braces, in a bound
 * attribute, as a component tag or an attribute of one, or in `v-bind()` of a style. No symbol table reads them, and words
 * in the text of a page are not code.
 */
export function* templateUses(blocks: readonly PreparedSFCEmbeddedBlock[], pattern: RegExp): Generator<TemplateUse> {
  for (const { block, source, sup } of blocks) {
    const isStyle = block.type === "style";
    if (isStyle && !source.includes("v-bind(")) continue;
    let parsed;
    let openBraces = 0;
    let counted = 0;
    for (const { 0: text, index: start } of source.matchAll(pattern)) {
      parsed ??= parseSyntaxTree(source, sup);
      const node = parsed.tree?.rootNode.descendantForIndex(start, start + text.length);
      if (node?.type === "comment") continue;
      for (; counted < start; counted++) {
        if (source[counted] === "{") openBraces++;
        else if (source[counted] === "}") openBraces--;
      }
      const before = source.slice(Math.max(0, start - 200), start);
      const isTag = node?.type === "tag_name";
      // In markup that nobody could parse, any word can be code.
      const isMarkupCode = !node || isTag || openBraces > 0 || isCodeInTag(node);
      if (isStyle ? !/v-bind\([^)]*$/.test(before) : !isMarkupCode) continue;
      yield { text, start, isTag, isMember: /(?<!\.\.)\.\s*$/.test(before) };
    }
  }
}

function isCodeInTag(node: SyntaxNodeLike): boolean {
  let attribute = node;
  while (attribute.parent && attribute.type !== "attribute") attribute = attribute.parent;
  if (CODE_ATTRIBUTE.test(attribute.text)) return true;
  // `<Card title="one">` names a property of the component. The name of the tag stands before its attributes.
  return node.type === "attribute_name" && /^\p{Lu}|[-.]/u.test(attribute.parent?.namedChildren[0]?.text ?? "");
}

/** The first place where the markup or styles of a component write `name` as code (`templateUses`). */
export async function findTemplateUse(index: ProjectIndex, file: FileId, name: string): Promise<Range | undefined> {
  // A component `MyCard` can also be written `<my-card>`, and a directive `vFocus` is written `v-focus`.
  const kebab = escapeRegExp(name.replace(/\B[A-Z]/g, "-$&").toLowerCase());
  const spelled = `(?:${escapeRegExp(name)}|(?<=</?|\\s(?=v-))${kebab})`;
  const pattern = new RegExp(`(?<!\\p{ID_Continue})${spelled}(?![\\p{ID_Continue}$])`, "gu");
  const { source, embeddedBlocks = [] } = await ensureParsedContextForIndex(index, file);
  for (const { text, start } of templateUses(embeddedBlocks, pattern)) {
    const lines = collectLineStartOffsets(source);
    return { start: positionAtOffset(lines, start), end: positionAtOffset(lines, start + text.length) };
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
