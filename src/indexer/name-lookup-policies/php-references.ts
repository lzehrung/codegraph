import { containsNode, sliceText, toRange } from "../../util/ast.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../../languages/types.js";
import { foldPhpIdentifierCase } from "../../util/identifiers.js";
import { collectLineStartOffsets } from "../../util/lines.js";
import type { Range } from "../../types.js";
import { sourceRangeFromOffsets } from "../imports/binding-ranges.js";
import {
  comparePhpReferenceNames,
  isInsidePhpUseDeclaration,
  phpLastIdentifierSegment,
  readPhpNamespaceFromRange,
} from "../navigation-php.js";
import type { ReferenceHooks } from "../name-resolution-types.js";
import { PHP_CLASS_LIKE_KINDS, phpFilesWithUnboundUseOf } from "../php-namespace-symbols.js";
import { SymbolKind } from "../types.js";

const FUNCTION_TYPES: Readonly<Record<string, true>> = {
  function_definition: true,
  method_declaration: true,
  anonymous_function: true,
  arrow_function: true,
};

function isVariableToken(node: SyntaxNodeLike): boolean {
  return node.type === "variable_name" || node.parent?.type === "variable_name";
}

/** The outermost function around a `$variable` that it declares, or undefined when an outer scope can share it. */
function variableFunction(declaration: SyntaxNodeLike): SyntaxNodeLike | undefined {
  if (!isVariableToken(declaration)) return undefined;
  let outermost: SyntaxNodeLike | undefined;
  for (let node = declaration.parent; node; node = node.parent) {
    if (node.type === "global_declaration" || node.type === "anonymous_function_use_clause") return undefined;
    if (FUNCTION_TYPES[node.type]) outermost = node;
  }
  return outermost;
}

// Only whole identifier strings can be callable or class names, not interpolation or words in prose.
const NAME = String.raw`[a-zA-Z_\u0080-\uFFFF][\w\u0080-\uFFFF]*`;
const LITERAL_NAME = new RegExp(`^${NAME}$`);
const DOC_METHOD = new RegExp(
  String.raw`(?:^|[\s*])@[a-zA-Z_]\w*[ \t]+(?:\\?(?:${NAME}\\)*${NAME}::)?(${NAME})(?![\w\u0080-\uFFFF\\:])`,
  "g",
);
const literalNames = new WeakMap<SyntaxTreeLike, Map<string, Range[]>>();

function namesInLiterals(tree: SyntaxTreeLike, source: string): ReadonlyMap<string, readonly Range[]> {
  const cached = literalNames.get(tree);
  if (cached) return cached;
  const names = new Map<string, Range[]>();
  let lineStarts: number[] | undefined;
  const add = (name: string, range: Range): void => {
    const previous = names.get(name);
    if (previous) previous.push(range);
    else names.set(name, [range]);
  };
  const walk = (node: SyntaxNodeLike): void => {
    if (node.type === "comment") {
      const text = node.text;
      if (!text.startsWith("/**")) return;
      for (const match of text.matchAll(DOC_METHOD)) {
        const name = match[1]!;
        const end = node.startIndex + match.index + match[0].length;
        lineStarts ??= collectLineStartOffsets(source);
        add(`@doc:${name}`, sourceRangeFromOffsets(lineStarts, end - name.length, end));
      }
      return;
    }
    if (node.type === "string" || node.type === "encapsed_string") {
      const parts = node.namedChildren;
      if (
        !parts.every(
          (part) => part.type === "string_content" || (part.type === "escape_sequence" && part.text === "\\\\"),
        )
      ) {
        for (const part of parts) walk(part);
        return;
      }
      const text = node.text.slice(1, -1).replace(/\\\\/g, "\\");
      const separator = text.indexOf("::");
      const qualified = separator < 0 ? text : text.slice(0, separator);
      const bare = !qualified.includes("\\");
      const path = qualified.replace(/^\\/, "");
      if (!path.split("\\").every((name) => LITERAL_NAME.test(name))) return;
      const key = bare ? path : `\\${foldPhpIdentifierCase(path)}`;
      if (separator < 0) {
        const range = toRange(node);
        add(key, range);
        if (bare) add(`()${foldPhpIdentifierCase(path)}`, range);
      } else {
        const member = text.slice(separator + 2);
        if (!LITERAL_NAME.test(member)) return;
        const range = toRange(node);
        add(`@${key}`, range); // The receiver of a qualified callback names a type, not a function.
        add(`::${foldPhpIdentifierCase(member)}`, range);
      }
      return;
    }
    for (const child of node.namedChildren) walk(child);
  };
  walk(tree.rootNode);
  literalNames.set(tree, names);
  return names;
}

export const phpReferenceHooks: ReferenceHooks = {
  occurrenceLiterals(target, origin) {
    const callable = target.kind === SymbolKind.Function;
    const type = PHP_CLASS_LIKE_KINDS.has(target.kind);
    if (!callable && !type) return undefined;
    const name = target.localName;
    const folded = foldPhpIdentifierCase(name);
    let keys: readonly string[];
    let probeName = folded;
    if (callable && target.isMember) {
      keys = [name, `::${folded}`, `@doc:${name}`];
    } else {
      const namespace = readPhpNamespaceFromRange(origin.tree, origin.source, target.range);
      if (namespace) {
        const qualified = `\\${foldPhpIdentifierCase(namespace)}\\${folded}`;
        keys = type ? [qualified, `@${qualified}`] : [qualified];
      } else if (type) {
        keys = [name, `@${name}`];
        probeName = name;
      } else {
        keys = [`()${folded}`];
      }
    }
    return {
      probeName,
      firstUnlisted({ tree, source }, listed) {
        const names = namesInLiterals(tree, source);
        for (const key of keys) {
          for (const range of names.get(key) ?? []) {
            if (!listed(range)) return range;
          }
        }
        return undefined;
      },
    };
  },
  // In a qualified PHP name only the terminal segment can name a class, function or constant.
  occurrenceNameNode(node) {
    if (node.type === "qualified_name" || node.type === "relative_name") return node.namedChildren.at(-1);
    return node;
  },
  occurrenceFileLocal: (node) => !!variableFunction(node),
  occurrenceRole(node, target, declaration) {
    if (node.parent?.type === "argument" && node.parent.childForFieldName("name")?.id === node.id) {
      return target.isMember && target.kind === SymbolKind.Variable ? "multiple" : "label";
    }
    const variable = isVariableToken(node);
    // `$name` never names a function, type or constant; a bare `name` names a variable only as a property selector.
    if (variable !== isVariableToken(declaration) && (variable || !target.isMember)) return "other";
    const scope = target.isMember ? undefined : variableFunction(declaration);
    return scope && !containsNode(scope, node) ? "other" : undefined;
  },
  labelledParameterOwner: ({ parent }) => (parent?.type.endsWith("_parameter") ? parent.parent?.parent : undefined),
  globalNameStrategy: "php_qualified_name",
  unboundImportFiles: phpFilesWithUnboundUseOf,
  namedNodeVisitor(parsed, canonicalName, symbolKind, filter, importDeclarationKeys, collection, rangeKey) {
    return (node): void => {
      const text = parsed.sup.normalizeIdentifier(sliceText(node, parsed.source));
      const comparisonText =
        node.type === "qualified_name" || node.type === "relative_name" ? phpLastIdentifierSegment(text) : text;
      const comparison = comparePhpReferenceNames(comparisonText, phpLastIdentifierSegment(canonicalName), {
        caseSensitiveForm: node.type === "variable_name" || node.type === "constant",
        ...(symbolKind ? { symbolKind } : {}),
      });
      if (comparison === "unverified") collection.nameEquivalenceUnavailable = true;
      if (comparison !== "equivalent") return;
      if (filter && !filter.includes(node)) return;
      const range = toRange(node);
      if (!importDeclarationKeys.has(rangeKey(range)) && !isInsidePhpUseDeclaration(node)) {
        collection.matched.push({ range, node });
      }
    };
  },
};
