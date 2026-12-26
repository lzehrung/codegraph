import type { ReferenceHooks } from "../name-resolution-types.js";

export const rubyReferenceHooks: ReferenceHooks = {
  occurrenceTokenTypes: ["hash_key_symbol"],
  labelledParameterOwner: ({ parent }) => (parent?.type === "keyword_parameter" ? parent.parent?.parent : undefined),
  occurrenceRole(node) {
    if (node.type === "string_content") return "other";
    // `{ name: }` both writes a key and reads a local name or calls a bare method.
    if (node.type === "hash_key_symbol" && node.parent?.type === "pair") {
      return node.parent.namedChildren.length === 1 ? "multiple" : "label";
    }
  },
  exportedNameSeparator: "::",
  // `def Foo.name` and `def klass.name` define a method of that object wherever they stand, so its calls go through the
  // object (`Foo.name`) and each same-named site is checked as a receiver member call.
  memberDefinition: { functionType: "singleton_method", containerTypes: { singleton_method: true } },
  projectConstant({ range }, { tree }) {
    if (range.start.index === undefined || range.end.index === undefined) return undefined;
    const name = tree.rootNode.descendantForIndex(range.start.index, range.end.index);
    return name.type === "constant" || name.type === "scope_resolution" ? name : undefined;
  },
};
