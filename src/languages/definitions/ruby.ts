import type { LanguageDefinition, SyntaxNodeLike } from "../types.js";
import { registerLanguage } from "../registry.js";
import {
  rubyBloomProbeName,
  rubyCallsReaderAndWriter,
  rubyGeneratedMemberVisibleAt,
  rubyGeneratedMembers,
  rubyInvokedMethodName,
  rubyIsSetterDeclaration,
  rubyMethodVisibleAt,
  rubyReferenceRange,
  rubyReferenceSpelling,
  rubySelfIsInstanceAt,
  rubyUseSiteMethodName,
} from "../../util/ruby-tree.js";
import { isNameFieldOnParent } from "./shared.js";
import { engineChoice } from "../../engine/choice.js";
import { RUBY_FILE_NAMES } from "./ruby-template.js";

export const RUBY_DEF: LanguageDefinition = {
  id: "ruby",
  usesQueryDrivenLocals: true,
  identifierValidation: {
    callablePattern: /^[_\p{ID_Start}][_\p{ID_Continue}]*[?!]?$/u,
    reservedNames:
      /^(?:__ENCODING__|__FILE__|__LINE__|BEGIN|END|alias|and|begin|break|case|class|def|defined\?|do|else|elsif|end|ensure|false|for|if|in|module|next|nil|not|or|redo|rescue|retry|return|self|super|then|true|undef|unless|until|when|while|yield)$/,
    fixedCallableNames:
      /^\.?(?:initialize(?:_copy|_dup|_clone)?|inherited|included|extended|prepended|method_added|method_removed|const_missing|method_missing|respond_to_missing\?|to_s|to_str|to_proc|inspect|==|hash|eql\?|<=>|each|coerce)$/,
    // Minitest requires `test_`; test-unit also recognizes `test` followed by another character.
    discoveredTestNames: [{ files: /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.rb$/, methods: /^test(?:_|(?=.))/ }],
  },
  extensions: [
    ".rb",
    ".rbw",
    ".rake",
    ".gemspec",
    ...(engineChoice().trials.has("ruby") ? RUBY_FILE_NAMES.map((name) => name.toLowerCase()) : []),
  ],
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
  graph: {
    imports: `
      (call method: (identifier) @method arguments: (argument_list (string (string_content) @from)) (#match? @method "^(require|require_relative|load|autoload)$")) @stmt
    `,
    exports: `
      (class name: [(constant) (scope_resolution)] @name)
      (module name: [(constant) (scope_resolution)] @name)
      (method name: [(identifier) (setter)] @name)
      (singleton_method name: [(identifier) (setter)] @name)
      (assignment left: (constant) @name)
      (assignment left: (_ name: (constant) @name))
    `,
    // Only a `scope_resolution` target has a `name`. Naming the node type adds 7 ms of query compile time.
    // `@accessor` is the name token of a possible `attr_*` call. A pattern with no children compiles as fast as the
    // others; nesting it under class and module bodies added about 20 ms to every process. `generatedMembers` checks
    // that the call is a direct body statement.
    locals: `
      (class name: [(constant) (scope_resolution)] @name)
      (module name: [(constant) (scope_resolution)] @name)
      (method name: [(identifier) (setter)] @name)
      (singleton_method name: [(identifier) (setter)] @name)
      (assignment left: (identifier) @name)
      (assignment left: (constant) @name)
      (assignment left: (_ name: (constant) @name))
      ((identifier) @accessor (#any-of? @accessor "attr_reader" "attr_writer" "attr_accessor"))
    `,
    importBindings: `
      ((call method: (identifier) @method arguments: (argument_list (string (string_content) @from))) @stmt (#match? @method "^(require|require_relative|load|autoload)$"))
    `,
  },
  nodeTypes: {
    identifier: ["identifier", "constant", "simple_symbol"],
    // Literal strings are reference candidates, never lexical values or graph import-alias uses.
    propertyIdentifier: ["string_content"],
    memberExpression: "call",
  },
  supportsCrossModuleSymbols: true,
  membersAreImplicitlyInScope: true,
  generatedMembers: rubyGeneratedMembers,
  generatedMembersMarker: "attr_",
  generatedMemberVisibleAt: rubyGeneratedMemberVisibleAt,
  methodVisibleAt: rubyMethodVisibleAt,
  siteCallsMemberPair: rubyCallsReaderAndWriter,
  selfIsInstanceAt: rubySelfIsInstanceAt,
  invokedMemberName: rubyInvokedMethodName,
  useSiteMemberName: rubyUseSiteMethodName,
  isDeclarationSpelling: rubyIsSetterDeclaration,
  bloomProbeName: rubyBloomProbeName,
  referenceSpelling: rubyReferenceSpelling,
  referenceRange: rubyReferenceRange,
  // Query-driven locals capture the declared name inside a `class`, `module`, `method`, or
  // `singleton_method`, so classification must read the parent type the same way the scope
  // walker's structural handling does.
  classifyDefinition: (node) => {
    const parentType = node.parent?.type;
    if (parentType === "class" || parentType === "module") return "class";
    if (parentType === "method" || parentType === "singleton_method") return "method";
    const assignment = node.parent;
    const value = assignment?.childForFieldName("right");
    if (
      assignment?.type === "assignment" &&
      assignment.childForFieldName("left")?.id === node.id &&
      value?.type === "call" &&
      value.childForFieldName("receiver")?.text === "Struct" &&
      value.childForFieldName("method")?.text === "new"
    ) {
      return "class";
    }
    return "variable";
  },
  scopeDeclarationNames: (node) =>
    node.type === "constant" && (node.parent?.type === "assignment" || isQualifiedAssignmentName(node)),
  createsFunctionScope: (node) => node.type === "method" || node.type === "singleton_method",
  createsBlockScope: (node) => node.type === "do_block" || node.type === "block",
  isDeclarationName: (node) =>
    isNameFieldOnParent(node, ["class", "module", "method", "singleton_method"]) ||
    isNameFieldOnParent(node, ["assignment"], "left") ||
    isQualifiedAssignmentName(node),
};
function isQualifiedAssignmentName(node: SyntaxNodeLike): boolean {
  const parent = node.parent;
  return (
    parent?.type === "scope_resolution" &&
    parent.childForFieldName("name")?.id === node.id &&
    isNameFieldOnParent(parent, ["assignment"], "left")
  );
}

registerLanguage(RUBY_DEF);
