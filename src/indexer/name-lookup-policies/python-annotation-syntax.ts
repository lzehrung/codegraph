import type { SyntaxNodeLike } from "../../languages/types.js";

const TYPE_EXPRESSIONS: Readonly<Record<string, true>> = {
  binary_operator: true,
  generic_type: true,
  parenthesized_expression: true,
  splat_type: true,
  type: true,
  type_parameter: true,
};

/** The function whose parameter or return annotation contains this unqualified name. */
export function pythonSignatureAnnotationOwner(node: SyntaxNodeLike): SyntaxNodeLike | undefined {
  const kind = node.type;
  if (kind !== "identifier" && kind !== "string_content") return undefined;
  let parent = node.parent;
  if (kind === "string_content") parent = parent?.type === "string" ? parent.parent : null;
  let child = node;
  while (parent && TYPE_EXPRESSIONS[parent.type]) {
    child = parent;
    parent = parent.parent;
  }
  if (child === node) return undefined;
  if (parent?.type === "function_definition") {
    return parent.childForFieldName("return_type")?.id === child.id ? parent : undefined;
  }
  if (parent?.type !== "typed_parameter" && parent?.type !== "typed_default_parameter") return undefined;
  if (parent.childForFieldName("type")?.id !== child.id) return undefined;
  const parameters = parent.parent;
  return parameters?.type === "parameters" && parameters.parent?.type === "function_definition"
    ? parameters.parent
    : undefined;
}

/** A complete, unescaped identifier inside a directly quoted signature annotation. */
export function pythonQuotedAnnotationName(node: SyntaxNodeLike): string | undefined {
  if (node.type !== "string_content") return undefined;
  const string = node.parent;
  if (string?.type !== "string" || string.parent?.type !== "type") return undefined;
  const annotation = string.parent.parent;
  if (
    annotation?.type !== "typed_parameter" &&
    annotation?.type !== "typed_default_parameter" &&
    annotation?.type !== "function_definition"
  )
    return undefined;
  const [start, content, end] = string.namedChildren;
  if (start?.type !== "string_start" || content?.id !== node.id || end?.type !== "string_end") return undefined;
  if (!/^(?:'|"|'''|""")$/u.test(start.text) || !pythonSignatureAnnotationOwner(node)) return undefined;
  const text = node.text;
  return /^[_\p{ID_Start}][_\p{ID_Continue}]*$/u.test(text) ? text : undefined;
}

export function declarationSuite(declaration: SyntaxNodeLike): SyntaxNodeLike | null {
  const parent = declaration.parent;
  return parent?.type === "decorated_definition" ? parent.parent : parent;
}

export function classSuite(suite: SyntaxNodeLike | null): suite is SyntaxNodeLike {
  return suite?.type === "block" && suite.parent?.type === "class_definition";
}

/** Only direct module declarations and declarations in the method's own class can be forward targets. */
export function pythonForwardAnnotationCandidateFilter(
  name: SyntaxNodeLike,
): ((use: SyntaxNodeLike) => boolean) | undefined {
  const parent = name.parent;
  let suite: SyntaxNodeLike | null;
  if (parent?.type === "class_definition" || parent?.type === "function_definition") {
    if (parent.childForFieldName("name")?.id !== name.id) return undefined;
    suite = declarationSuite(parent);
  } else if (parent?.type === "assignment" && parent.parent?.type === "expression_statement") {
    if (parent.childForFieldName("left")?.id !== name.id) return undefined;
    suite = parent.parent.parent;
  } else {
    return undefined;
  }
  if (suite?.type !== "module" && !classSuite(suite)) return undefined;
  const classBody = suite.type === "block" ? suite.id : undefined;
  const before = name.startIndex;
  return (use) => {
    if (use.startIndex >= before) return false;
    const signature = pythonSignatureAnnotationOwner(use);
    return !!signature && (classBody === undefined || declarationSuite(signature)?.id === classBody);
  };
}
