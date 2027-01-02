import type { ChunkKind } from "../chunking/types.js";
import type { Range } from "../types.js";

export interface SyntaxPositionLike {
  row: number;
  column: number;
}

export interface SyntaxNodeLike {
  readonly id?: number;
  type: string;
  text: string;
  startIndex: number;
  endIndex: number;
  startPosition: SyntaxPositionLike;
  endPosition: SyntaxPositionLike;
  parent: SyntaxNodeLike | null;
  namedChildren: SyntaxNodeLike[];
  previousSibling?: SyntaxNodeLike | null;
  previousNamedSibling?: SyntaxNodeLike | null;
  nextSibling?: SyntaxNodeLike | null;
  child(index: number): SyntaxNodeLike | null;
  childForFieldName(fieldName: string): SyntaxNodeLike | null;
  /**
   * The child with this field name that starts at `startIndex`, or null.
   * Uses the ordered child positions without allocating when no child matches.
   */
  childForFieldNameAt?(fieldName: string, startIndex: number): SyntaxNodeLike | null;
  /** Find the smallest named descendant containing a UTF-16 range in this subtree. */
  descendantForIndex?(startIndex: number, endIndex: number): SyntaxNodeLike;
}

export interface SyntaxTreeLike {
  rootNode: SyntaxNodeLike & {
    descendantForIndex(startIndex: number, endIndex: number): SyntaxNodeLike;
    descendantForPosition(start: SyntaxPositionLike, end: SyntaxPositionLike): SyntaxNodeLike;
  };
}

export type NativeQueryKind = "imports" | "exports" | "locals" | "importBindings";

export interface NativeCompatibility {
  /** @deprecated Never called, because no query is rewritten any more. */
  normalizeQuery?: (kind: NativeQueryKind | "adHoc", query: string) => string;
  /** The exact query for a kind whose usual matches are checked in the projected tree. */
  queryWithoutTree?: (query: string, kind: "exports" | "locals") => string;
  authoritativeKinds?: NativeQueryKind[];
  notes?: string[];
}

export {
  GRAPH_IMPORT_CAPTURES,
  GRAPH_IMPORT_OPTIONAL_CAPTURES,
  GRAPH_IMPORT_REQUIRED_CAPTURES,
  graphCapture,
  importCapture,
} from "./graph-captures.js";
export type {
  GraphImportCapture,
  GraphImportCaptureExcludesMod,
  GraphImportCaptureMap,
  GraphImportOptionalCapture,
  GraphImportRequiredCapture,
} from "./graph-captures.js";

/** Identifier spelling accepted by rename, including any member-only private prefix. */
export type IdentifierValidation = Readonly<{
  /** Absent means the default Unicode identifier. */
  pattern?: RegExp;
  privatePrefix?: string;
  reservedPrivateNames?: Readonly<Record<string, true>>;
  /** A prefix of a declared name (PHP `$`) that a new name may omit and an edit keeps only where the token has it. */
  sigil?: string;
  /** A wider spelling a declared name may have; it does not widen the new names a rename accepts. */
  writtenPattern?: RegExp;
  /** Source spelling of a normalized rename in an engine-owned file, or undefined for an illegal name. */
  engineSpelling?(name: string): string | undefined;
  /** Name behind an existing source token when only the engine unquotes it. */
  engineSourceName?(text: string): string;
  /** The spelling of a function or method name where it is wider than `pattern` (Ruby `ready?`, `save!`). */
  callablePattern?: RegExp;
  /** Words that cannot name a declaration. A member is tested as `.name`, which some languages allow for any word. */
  reservedNames?: RegExp;
  /** Whether a member can be called with nothing in front of it, where such a word stands for itself (Ruby `nil`). */
  hasBareCalls?: true;
  /** Words that cannot name a type. */
  reservedTypeNames?: RegExp;
  /** Names the language calls or reads itself (`main`, `__add__`): a rename to or from one changes the program. */
  fixedNames?: RegExp;
  /** Names kept by the language only when declaring a function or method. */
  fixedCallableNames?: RegExp;
  /** Default test discovery on project-relative paths. The matched prefix or exact name identifies the role. */
  discoveredTestNames?: readonly Readonly<{
    files: RegExp;
    functions?: RegExp;
    methods?: RegExp;
    classes?: RegExp;
  }>[];
  /** No code finds a member by a string here, so a string that equals its name is no use of it. */
  namesNotReadAtRuntime?: true;
}>;

/** Syntax shapes that impact analysis can classify as definitions. */
export type ImpactDefinitionShapes = Readonly<{
  wholeChangedNode?: boolean;
  names: readonly Readonly<{ nodeType: string; parentType?: string; field?: string }>[];
  acceptsName?: (node: SyntaxNodeLike, source: string) => boolean;
}>;

export interface LanguageDefinition {
  id: string;
  extensions: string[];

  /** Rename spelling rules; absent uses the conservative generic identifier pattern. */
  identifierValidation?: IdentifierValidation;
  /** Cross-package member visibility by spelling; absent permits all names. Does not filter module exports. */
  exportedNamePattern?: RegExp;
  /** An additional Bloom key for a normalized identifier; absent adds no key. */
  bloomAlternateKey?: (normalized: string) => string;
  /** Additional Bloom markers derived once from a file's source. */
  bloomSourceTokens?: (source: string, add: (token: string) => void) => void;
  /** Whether native captures provide definition docstrings; absent means false. */
  capturesDocstrings?: boolean;
  /** Declarations have a field of their own for what they are, such as `description`, so a missing comment says nothing. */
  hasDescriptions?: true;
  /** Enclosing-block priorities for reference context; absent node types have priority zero. */
  referenceBlockPriorities?: Readonly<Record<string, 0 | 1 | 2>>;
  /** Definition forms specific to impact analysis; absent uses generic classification. */
  impactDefinitionTypes?: ImpactDefinitionShapes;

  /**
   * Configuration for semantic chunking.
   * Defines how to split code into meaningful blocks.
   */
  structure: {
    /** Node types that represent cohesive units (functions, classes) */
    blocks: BlockDefinition[];
    /** Node types that represent inner control flow to split on (if, loops) */
    splitPoints: string[];
    /** Node types for comments */
    comments: string[];
    /** Nodes that wrap a declaration and belong to its chunk, such as `export` or a Python decorator list. */
    wrappers?: ChunkWrapperDefinition[];
    /** Sibling node types before a declaration that belong to its chunk, such as decorators and attributes. */
    leading?: string[];
    /**
     * Anonymous function forms with a block body, such as test callbacks. Chunk output gives them no chunk and keeps
     * the comments inside them in the chunk around them.
     */
    callbacks?: ChunkCallbackDefinition[];
    /**
     * Declaration statements that can bind several names. Chunk output gives a statement with several declarators,
     * whether they bind identifiers or destructure, one chunk without a `name` that lists every name it binds, so no
     * chunk takes one binding's name.
     */
    bindingStatements?: ChunkBindingStatementDefinition[];
  };

  /**
   * Configuration for dependency graphing and symbol indexing.
   */
  graph: {
    /** Tree-sitter query string for imports */
    imports: string;
    /** Tree-sitter query string for exports */
    exports: string;
    /** Tree-sitter query string for local definitions */
    locals: string;
    /** Tree-sitter query string for import bindings */
    importBindings: string;
  };

  /**
   * Whether native local-definition captures are authoritative for this language.
   */
  usesQueryDrivenLocals?: boolean;

  /**
   * Helper to classify a definition node (function vs class vs var).
   */
  classifyDefinition?: (node: SyntaxNodeLike) => string;

  /**
   * Helper to check if a node is a declaration name.
   */
  isDeclarationName?: (node: SyntaxNodeLike) => boolean;

  /**
   * Names that must be registered by scope construction in addition to its
   * structural declaration handling. "all" preserves a language's established
   * declaration-name semantics; a predicate can opt in a missing node shape.
   */
  scopeDeclarationNames?: "all" | ((node: SyntaxNodeLike) => boolean);

  /**
   * Normalizes syntax-specific identifier spelling for lexical scope matching.
   */
  normalizeIdentifier?: (name: string) => string;

  /** Rename edits may use equivalent identifier spellings rather than identical source text. */
  renameMatchesNormalizedIdentifiers?: boolean;

  /**
   * Helper to check if a node creates a block scope.
   */
  createsBlockScope?: (node: SyntaxNodeLike) => boolean;

  /**
   * Helper to check if a node creates a function scope.
   */
  createsFunctionScope?: (node: SyntaxNodeLike) => boolean;

  /**
   * Whether an unqualified call within a type can resolve to one of its members.
   * Defaults to false; set true only for languages whose unqualified names really
   * do resolve against enclosing members (Java, C#, Kotlin, Swift, Ruby, C++).
   */
  membersAreImplicitlyInScope?: boolean;

  /**
   * The methods one node defines without a `def`. Any other node defines none. Indexing, lexical scope, and the
   * detailed graph all read this, so a generated method resolves wherever a declared one does.
   */
  generatedMembers?: (node: SyntaxNodeLike) => readonly GeneratedMember[];

  /**
   * Text every call that generates members contains (Ruby `attr_`). A file without it generates nothing, so the walks
   * that look for generated members skip it.
   */
  generatedMembersMarker?: string;

  /**
   * Whether the class or module `owner` that declares a generated method names it at `use`. Every class of a file shares
   * the file scope, so scope alone would bind the method in unrelated classes: Ruby `attr_reader :name` is a method of
   * its own class, reached by a bare name only inside that class's instance methods.
   */
  generatedMemberVisibleAt?: (owner: SyntaxNodeLike, use: SyntaxNodeLike) => boolean;

  /**
   * Whether a bare name at `use` can name the method declared at the name token `declaration`. Every type of a Ruby file
   * shares the file scope, so scope alone would bind a method of one class in an unrelated class that comes before or
   * after it. A language that answers lets scope lookup skip the methods of types its rules do not reach from `use`.
   */
  methodVisibleAt?: (declaration: SyntaxNodeLike, use: SyntaxNodeLike) => boolean;

  /**
   * Whether the member-access property `property` calls two methods through one spelling, so editing its text renames
   * a call of each: Ruby `x.total += 1` and `x.total ||= 2` call the reader `total` and the writer `total=`.
   */
  siteCallsMemberPair?: (property: SyntaxNodeLike) => boolean;

  /**
   * Whether the receiver `self` at `use` is an instance of the enclosing class, rather than the class itself. A
   * generated method is an instance method, so `self.name` reaches it only where `self` is an instance: Ruby inside an
   * instance method, never in a singleton method, a `class << self` body, or a class body.
   */
  selfIsInstanceAt?: (use: SyntaxNodeLike) => boolean;

  /**
   * The method that a member-access property invokes, when its text does not say so: Ruby `x.name = value` invokes
   * the writer `name=`.
   */
  invokedMemberName?: (property: SyntaxNodeLike) => string;

  /**
   * How call sites spell a declared method name, for reference candidates: Ruby writes the setter `name=` as `name`.
   */
  useSiteMemberName?: (declared: string) => string;

  /**
   * Whether the name token `node` only spells a declaration, though its text equals the use-site spelling of another
   * name: the `name` of Ruby `def name=(value)` declares the writer `name=` and is no use of a reader `name`. Reference
   * candidates skip it.
   */
  isDeclarationSpelling?: (node: SyntaxNodeLike) => boolean;

  /**
   * Reference candidate key after identifier normalization, or null for a nested spelling already covered by its
   * parent. Without a node this keys the queried name; `identifierTypes` is the walk's complete identifier vocabulary.
   * A literal can also supply other candidate keys (each prefix segment of a dynamic constant path).
   */
  referenceSpelling?: (
    normalizedName: string,
    node?: SyntaxNodeLike,
    identifierTypes?: ReadonlySet<string>,
    addCandidate?: (name: string, node: SyntaxNodeLike) => void,
  ) => string | null;

  /** The editable name inside an opted-in reference token, such as the name after Ruby's symbol colon. */
  referenceRange?: (node: SyntaxNodeLike) => Range;

  /**
   * The identifier token a Bloom filter holds for a method name that is not one itself: Ruby `empty?` is stored as
   * `empty`, because `?` is no identifier character.
   */
  bloomProbeName?: (name: string) => string;

  /**
   * The language family (`dependencyFamilyOfLanguage`) of script that files of this language can hold, but that no parser
   * reads: Astro front matter, or a `<script>` in HTML. A use in it is never listed.
   */
  unreadScriptFamily?: string;

  /** Whether such script names what other files declare without an import: markup of .NET, and templates of Ruby. */
  unreadScriptSharesNames?: true;

  /** Set for files whose text can hold secrets. Search finds them by path and neither stores nor shows their text. */
  isTextHidden?: true;

  /**
   * Set for a language the Rust engine can index: the kind of manifest that places its imports, or "none". With
   * "include-path" no manifest does, but the options of the build can. A family has it
   * in all of its languages or in none. Its files name each other's declarations, so an engine that sees only some of them would
   * call a list of uses complete although another file uses the name too.
   */
  rustEngineManifests?:
    | "composer"
    | "csharp-project"
    | "go-module"
    | "node-package"
    | "python-project"
    | "cargo"
    | "include-path"
    | "none";

  /** Set for a language of the Rust engine that the TypeScript engine can read as well (`CODEGRAPH_ENGINE=typescript`). */
  hasOlderRules?: true;

  /** Mark files whose identifier spellings cannot be ruled out by a single normalized Bloom probe. */
  bloomUnprobeableIdentifiers?: boolean;

  /**
   * Other spellings under which a use can name a declaration, for reference candidates: a C# attribute class
   * `MarkerAttribute` is written `Marker` in an attribute list. A token with one of these names is only a candidate;
   * navigation decides whether it names the declaration.
   */
  alternateUseNames?: (declared: string) => readonly string[];

  /**
   * Whether the language supports cross-module symbol resolution.
   */
  supportsCrossModuleSymbols?: boolean;

  /**
   * Node types whose subtree is not module scope. An `exports` capture with one of these as an
   * ancestor is dropped, so a name declared inside a function body never becomes a module export.
   * Write `parent>node` when the body node type is reused elsewhere: Python function and class
   * bodies are both `block`, so only `function_definition>block` blocks.
   *
   * Languages whose `exports` query can anchor on the file root do that instead. C and C++ cannot:
   * a header wraps its declarations in an include guard, so the anchor would have to enumerate
   * every preprocessor nesting depth.
   */
  exportScopeBlockers?: readonly string[];

  /**
   * Helper to check if a statement represents a type-only dependency.
   */
  isTypeOnly?: (stmtText: string) => boolean;

  /**
   * Whether export-from declarations can be reported as symbol references.
   */
  supportsExportFromReferences?: boolean;

  /**
   * Specific node types used for symbol resolution
   */
  nodeTypes?: {
    identifier: string[];
    propertyIdentifier?: string[];
    shorthandPropertyIdentifier?: string[];
    /** A shorthand wrapper whose identifier child, not the wrapper, is the name token. */
    shorthandPropertyParent?: string;
    memberExpression?: string;
  };

  /**
   * Optional native-runtime compatibility hooks for grammar/query differences.
   */
  native?: NativeCompatibility;
}

/**
 * A method that a declaration-like call defines without a `def`, such as Ruby's `attr_reader :name`. `node` is the
 * argument token that names it, so go-to-definition lands there.
 */
export interface GeneratedMember {
  name: string;
  node: SyntaxNodeLike;
  /** Positional arguments the generated method accepts. */
  arity: number;
}

export interface BlockDefinition {
  type: string;
  nameQuery?: string; // Optional sub-query to find the name node
  captureId?: string; // Custom capture name (defaults to type); it becomes the chunk's `type`
  /**
   * The chunk's normalized kind. A `function` or `variable` directly inside a `class`, `struct`, `interface`, `enum`
   * or `impl` chunk becomes a `method` or `property`. A block without one reports `code`.
   */
  kind?: ChunkKind;
  /**
   * Parent node type, or types, the captured node must be a direct child of (e.g. "program"), so a declaration
   * kind that is also a local statement chunks only where it declares a module or type member.
   */
  parentType?: string | readonly string[];
  isBlock?: boolean; // If false, do not capture the outer node as a block (default: true)
}

/** A node type that wraps a declaration, with the field that holds the declaration when there is one. */
export interface ChunkWrapperDefinition {
  type: string;
  field?: string;
}

/** An anonymous function's node type, with the node type of the block in its `body` field. */
export interface ChunkCallbackDefinition {
  type: string;
  body: string;
}

/**
 * A statement whose `declarator` children each bind names, such as `const a = 1, { b } = c`, with the parent node
 * type, or types, it must be a direct child of. Every declarator counts, whatever its name is made of.
 */
export interface ChunkBindingStatementDefinition {
  type: string;
  declarator: string;
  parentType?: string | readonly string[];
  /**
   * The `type` of the chunk of a statement that binds several names (default: the statement's node type); its kind is
   * the kind the blocks declare for that capture id.
   */
  captureId?: string;
  /**
   * Sub-query on a declarator that captures its name as `@chunk.name` when it is one name, optional so that the
   * statement pattern still counts every declarator (`name: (identifier)? @chunk.name`).
   */
  nameQuery?: string;
  /**
   * Sub-query on a declarator that captures each name its destructuring pattern binds as `@chunk.name`. It runs as a
   * root pattern on every declarator, since nesting it under the statement and its parents costs compile time in every
   * process; the chunker keeps the names of the declarators the statement holds.
   */
  patternNameQuery?: string;
}
