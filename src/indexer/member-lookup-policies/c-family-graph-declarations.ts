import type { SyntaxNodeLike } from "../../languages/types.js";
import { fieldIncludesNode } from "../../util/ast.js";
import { SymbolKind, type ParseErrorRange } from "../types.js";

/** A proven declaration-only name, not the broader rule that places names in a scope. */
export function cFamilyAliasDeclarationName(
  node: SyntaxNodeLike,
  errors: readonly ParseErrorRange[] | undefined,
  targetKind: SymbolKind,
  introducesTag: (name: SyntaxNodeLike, specifier: SyntaxNodeLike) => boolean,
  oldStyleParameter?: (name: SyntaxNodeLike, parameters: SyntaxNodeLike) => boolean,
): boolean {
  // Both macro forms use the same indexed kind as ordinary variables.
  if (targetKind === SymbolKind.Variable) return false;
  if (node.startIndex === node.endIndex) return false;
  let child = node;
  for (let parent = child.parent; parent; parent = child.parent) {
    switch (parent.type) {
      case "declaration":
        // A friend prototype can designate an existing callable.
        if (parent.parent?.type === "friend_declaration" || !fieldIncludesNode(parent, "declarator", child)) {
          return false;
        }
        return !recoveredDeclaration(parent, errors);
      case "function_definition": {
        if (!fieldIncludesNode(parent, "declarator", child)) return false;
        if (!errors?.length) return true;
        // Recovery in a constructor signature can turn a base initializer into its declared name.
        const body = parent.childForFieldName("body");
        return !!body && !overlapsRecovery(parent.startIndex, body.startIndex, errors);
      }
      case "type_definition":
      case "parameter_declaration":
      case "optional_parameter_declaration":
      case "variadic_parameter_declaration":
      case "for_range_loop":
        return fieldIncludesNode(parent, "declarator", child);
      case "field_declaration":
        // An anonymous bit-field width can occupy a recovered declarator field.
        return fieldIncludesNode(parent, "declarator", child) && !recoveredDeclaration(parent, errors);
      case "parameter_list":
        return oldStyleParameter?.(child, parent) ?? false;
      case "function_declarator":
        // Directly stacked function declarators can be unexpanded declaration macros.
        if (child.type === "function_declarator") return false;
      // falls through
      case "init_declarator":
      case "pointer_declarator":
      case "pointer_type_declarator":
      case "array_declarator":
        if (!fieldIncludesNode(parent, "declarator", child)) return false;
        break;
      case "parenthesized_declarator":
      case "reference_declarator":
      case "variadic_declarator":
      case "attributed_declarator":
        // The grammar puts the declarator directly under these wrappers, without a field.
        break;
      case "structured_binding_declarator":
      case "destructor_name":
      case "operator_name":
        if (child.type !== "identifier") return false;
        break;
      case "qualified_identifier":
      case "template_function":
        if (!fieldIncludesNode(parent, "name", child)) return false;
        break;
      case "enumerator":
      case "alias_declaration":
      case "namespace_alias_definition":
      case "preproc_def":
      case "preproc_function_def":
      case "optional_type_parameter_declaration":
        return fieldIncludesNode(parent, "name", child);
      case "preproc_params":
        return child.type === "identifier";
      case "type_parameter_declaration":
      case "variadic_type_parameter_declaration":
        return child.type === "type_identifier";
      case "struct_specifier":
      case "union_specifier":
      case "enum_specifier":
      case "class_specifier": {
        if (child.type !== "type_identifier" || !fieldIncludesNode(parent, "name", child)) return false;
        if (!introducesTag(child, parent)) return false;
        const statement = parent.parent;
        if (statement?.type !== "field_declaration" && statement?.type !== "declaration") return true;
        return !recoveredDeclaration(statement, errors);
      }
      default:
        return false;
    }
    child = parent;
  }
  return false;
}

function recoveredDeclaration(declaration: SyntaxNodeLike, errors: readonly ParseErrorRange[] | undefined): boolean {
  return !!errors?.length && overlapsRecovery(declaration.startIndex, declaration.endIndex, errors);
}

function overlapsRecovery(start: number, end: number, errors: readonly ParseErrorRange[]): boolean {
  for (const error of errors) {
    if (error.startIndex < end && start < error.endIndex) return true;
  }
  return false;
}
