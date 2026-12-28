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

/** What a name in markup can be: a variable that it reads, a member of some object, a key, or what a tag sets. */
export const BARE = 1;
export const MEMBER = 2;
export const KEY = 8;
export const SET = 16;

/** A name that code around a script writes. */
export type TemplateUse = { text: string; start: number; isTag: boolean; roles: number };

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
    let isQuoted = false;
    let counted = 0;
    for (const { 0: text, index: start } of source.matchAll(pattern)) {
      // Only the markup of Svelte stands outside of a block.
      parsed ??= parseSyntaxTree(block.blockStart === block.startOffset ? foldBraces(source) : source, sup);
      const node = parsed.tree?.rootNode.descendantForIndex(start, start + text.length);
      if (node?.type === "comment") continue;
      const end = start + text.length;
      for (; counted < start; counted++) {
        if (source[counted] === "{") openBraces++;
        else if (source[counted] === "}" && openBraces) openBraces--;
        // Nobody looks for the end of a string or a comment, so every name behind the start of one can stand in it.
        isQuoted = openBraces > 0 && (isQuoted || /^(?:["'`]|\/[/*])/.test(source.slice(counted, counted + 2)));
      }
      const before = source.slice(Math.max(0, start - 200), start);
      const isTag = node?.type === "tag_name";
      // The one of `:[key]` is an expression.
      const isAttributeName = !openBraces && node?.type === "attribute_name" && !node.text.includes("[");
      // `aria-label` is one name, `.stop` and `|once` are none, and `v-focus` can say `focus`.
      if (isAttributeName && (source[end] === "-" || /(?<!\sv)-$|[.|]$/.test(before))) continue;
      const hasValue = isAttributeName && /^\s*=/.test(source.slice(end, end + 20));
      const isAttribute = !!node && isAttributeOfComponent(node);
      // In markup that nobody could parse, any word can be code.
      const isMarkupCode = !node || isTag || openBraces > 0 || isAttribute || isInCodeAttribute(node);
      if (isStyle ? !/v-bind\([^)]*$/.test(before) : !isMarkupCode) continue;
      // `{title}` and `use:title={other}` read a variable, `title={other}` does not.
      let roles = !hasValue || /\s(?:animate|in|out|transition|use):$/.test(before) ? BARE : 0;
      // Behind `//` the dot can end a comment, and then the name can be anything.
      const dot = /(\/\/.*)?(?<!\.\.)\.\s*$/.exec(before);
      if (dot) roles = dot[1] ? roles | MEMBER | KEY : MEMBER;
      else if (isAttribute || /#snippet\s+$/.test(before)) roles |= SET;
      else if (openBraces > 1 || isQuoted || /\slet:$/.test(before)) roles |= KEY;
      yield { text, start, isTag, roles };
    }
  }
}

/** HTML ends a tag at the `>` of `{() => close()}`, so everything in braces becomes one word of the same length. */
function foldBraces(source: string): string {
  const open: number[] = [];
  let folded = "";
  for (const { 0: brace, index } of source.matchAll(/[{}]/g)) {
    if (brace === "{") {
      open.push(index);
      continue;
    }
    const start = open.pop();
    if (start === undefined || open.length) continue;
    folded += source.slice(folded.length, start) + "0".repeat(index + 1 - start);
  }
  return folded + source.slice(folded.length);
}

function isInCodeAttribute(node: SyntaxNodeLike): boolean {
  let attribute = node;
  while (attribute.parent && attribute.type !== "attribute") attribute = attribute.parent;
  return CODE_ATTRIBUTE.test(attribute.text);
}

/** `<Card title="one">` names a property of the component. The name of the tag stands before its attributes. */
function isAttributeOfComponent({ type, parent }: SyntaxNodeLike): boolean {
  const tag = type === "attribute_name" ? parent?.parent?.namedChildren[0]?.text : undefined;
  return !!tag && /^\p{Lu}|[-.]|^(?:svelte:)?component$|^svelte:self$/u.test(tag);
}

/** The first place where the markup or styles of a component write `name` as code (`templateUses`). */
export async function findTemplateUse(index: ProjectIndex, file: FileId, name: string): Promise<Range | undefined> {
  // A component `MyCard` can also be written `<my-card>`, a directive `vFocus` is `v-focus`, and `:is-on` reads `isOn`.
  const kebab = escapeRegExp(name.replace(/\B[A-Z]/g, "-$&").toLowerCase());
  const spelled = `(?:${escapeRegExp(name)}|(?<=</?|\\s(?=v-))${kebab}|(?<=:)${kebab}(?=[\\s/>]))`;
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
