import { containsNode, sliceText, toRange } from "../../util/ast.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../../languages/types.js";
import { foldPhpIdentifierCase } from "../../util/identifiers.js";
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
const LITERAL_NAME = /^[a-zA-Z_\u0080-\uFFFF][a-zA-Z_0-9\u0080-\uFFFF]*$/;
const literalNames = new WeakMap<SyntaxTreeLike, Map<string, SyntaxNodeLike[]>>();

function namesInLiterals(tree: SyntaxTreeLike): ReadonlyMap<string, readonly SyntaxNodeLike[]> {
  const cached = literalNames.get(tree);
  if (cached) return cached;
  const names = new Map<string, SyntaxNodeLike[]>();
  const add = (name: string, node: SyntaxNodeLike): void => {
    const previous = names.get(name);
    if (previous) previous.push(node);
    else names.set(name, [node]);
  };
  const walk = (node: SyntaxNodeLike): void => {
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
        add(key, node);
        if (bare) add(`()${foldPhpIdentifierCase(path)}`, node);
      } else {
        const member = text.slice(separator + 2);
        if (!LITERAL_NAME.test(member)) return;
        add(`@${key}`, node); // The receiver of a qualified callback names a type, not a function.
        add(`::${foldPhpIdentifierCase(member)}`, node);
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
      keys = [name, `::${folded}`];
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
      firstUnlisted({ tree }, listed) {
        const names = namesInLiterals(tree);
        for (const key of keys) {
          for (const node of names.get(key) ?? []) {
            const range = toRange(node);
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
