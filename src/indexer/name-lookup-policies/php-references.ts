import { containsNode, sliceText, toRange } from "../../util/ast.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { comparePhpReferenceNames, isInsidePhpUseDeclaration, phpLastIdentifierSegment } from "../navigation-php.js";
import type { ReferenceHooks } from "../name-resolution-types.js";
import { phpFilesWithUnboundUseOf } from "../php-namespace-symbols.js";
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

export const phpReferenceHooks: ReferenceHooks = {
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
