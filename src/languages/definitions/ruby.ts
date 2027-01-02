import type { LanguageDefinition, SyntaxNodeLike } from "../types.js";
import { registerLanguage } from "../registry.js";
import { isNameFieldOnParent } from "./shared.js";
import { RUBY_FILE_NAMES } from "./ruby-template.js";

export const RUBY_DEF: LanguageDefinition = {
  id: "ruby",
  identifierValidation: {
    callablePattern: /^[_\p{ID_Start}][_\p{ID_Continue}]*[?!]?$/u,
    reservedNames:
      /^(?:__ENCODING__|__FILE__|__LINE__|BEGIN|END|alias|and|begin|break|case|class|def|defined\?|do|else|elsif|end|ensure|false|for|if|in|module|next|nil|not|or|redo|rescue|retry|return|self|super|then|true|undef|unless|until|when|while|yield)$/,
    hasBareCalls: true,
    fixedCallableNames:
      /^\.?(?:initialize(?:_copy|_dup|_clone)?|inherited|included|extended|prepended|method_added|method_removed|const_missing|method_missing|respond_to_missing\?|to_s|to_str|to_proc|inspect|==|hash|eql\?|<=>|each|coerce)$/,
    // Minitest requires `test_`; test-unit also recognizes `test` followed by another character.
    discoveredTestNames: [{ files: /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.rb$/, methods: /^test(?:_|(?=.))/ }],
  },
  extensions: [".rb", ".rbw", ".rake", ".gemspec", ...RUBY_FILE_NAMES.map((name) => name.toLowerCase())],
  rustEngineManifests: "none",
  structure: {
    blocks: [
      {
        type: "class",
        nameQuery: "name: [(constant) (scope_resolution)] @chunk.name",
        captureId: "class",
        kind: "class",
      },
      {
        type: "module",
        nameQuery: "name: [(constant) (scope_resolution)] @chunk.name",
        captureId: "module",
        kind: "module",
      },
      // Setter (`def amount=(value)`) and operator (`def ==(other)`) names are methods too.
      {
        type: "method",
        nameQuery: "name: [(identifier) (setter) (operator)] @chunk.name",
        captureId: "method",
        kind: "method",
      },
      {
        type: "singleton_method",
        nameQuery: "name: [(identifier) (setter) (operator)] @chunk.name",
        captureId: "method",
        kind: "method",
      },
    ],
    splitPoints: ["if", "unless", "case", "while", "until", "for", "begin"],
    comments: ["comment"],
  },
  graph: { imports: "", exports: "", locals: "", importBindings: "" },
  nodeTypes: {
    identifier: ["identifier", "constant", "simple_symbol"],
    // Literal strings are reference candidates, never lexical values or graph import-alias uses.
    propertyIdentifier: ["string_content"],
    memberExpression: "call",
  },
  supportsCrossModuleSymbols: true,
  siteCallsMemberPair: callsReaderAndWriter,
  isDeclarationName: (node) =>
    isNameFieldOnParent(node, ["class", "module", "method", "singleton_method"]) ||
    isNameFieldOnParent(node, ["assignment"], "left") ||
    isQualifiedAssignmentName(node),
};
/** Whether the call named at `property` is the target of a compound assignment: `x.total += 1`, `x.total ||= 2`. */
function callsReaderAndWriter(property: SyntaxNodeLike): boolean {
  const call = property.parent;
  if (call?.type !== "call" || call.childForFieldName("method")?.id !== property.id) return false;
  const assignment = call.parent;
  return assignment?.type === "operator_assignment" && assignment.childForFieldName("left")?.id === call.id;
}

function isQualifiedAssignmentName(node: SyntaxNodeLike): boolean {
  const parent = node.parent;
  return (
    parent?.type === "scope_resolution" &&
    parent.childForFieldName("name")?.id === node.id &&
    isNameFieldOnParent(parent, ["assignment"], "left")
  );
}

registerLanguage(RUBY_DEF);
