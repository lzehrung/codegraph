/**
 * Shared types for the call-form coverage matrix
 * (docs/plans/2026-09-28-unified-name-resolution.md, Step 1).
 *
 * A cell is one language and one call form: a small project, a use site, the declaration it
 * must resolve to (or `not_found`), and a same-named decoy declaration it must not resolve to.
 * `tests/call-form-matrix/harness.ts` runs every cell through `goToDefinition`, `findReferences`,
 * and `buildSymbolGraphDetailed`, plus three metamorphic checks.
 */

import type { ReferenceCoverageReason } from "../../src/indexer/types.js";

/** Internal language ids, matching `getLanguageById` in `src/languages.ts`. */
export type Language =
  | "ts"
  | "tsx"
  | "js"
  | "python"
  | "php"
  | "go"
  | "java"
  | "c"
  | "cpp"
  | "csharp"
  | "kotlin"
  | "ruby"
  | "rust"
  | "swift"
  | "zig";

/** Display order, matching the language table in `docs/language-parity.md`. */
export const LANGUAGE_ORDER: readonly Language[] = [
  "ts",
  "tsx",
  "js",
  "python",
  "php",
  "go",
  "java",
  "c",
  "cpp",
  "csharp",
  "kotlin",
  "ruby",
  "rust",
  "swift",
  "zig",
];

export const LANGUAGE_NAMES: Readonly<Record<Language, string>> = {
  ts: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  python: "Python",
  php: "PHP",
  go: "Go",
  java: "Java",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  kotlin: "Kotlin",
  ruby: "Ruby",
  rust: "Rust",
  swift: "Swift",
  zig: "Zig",
};

/** Calls and reads where a named value supplies the receiver. */
export const RECEIVER_FORMS = [
  "typed-parameter",
  "bare-field",
  "this-field",
  "constructor-property",
  "inherited-field",
  "typed-loop",
  "constructor-local",
  "member-read",
  "untyped-shadow",
] as const;

export type ReceiverForm = (typeof RECEIVER_FORMS)[number];

export type CallForm =
  | ReceiverForm
  | "bare-call"
  | "qualified-call"
  | "self-member-call"
  | "typed-local-receiver"
  | "static-receiver"
  | "construction"
  | "imported-alias"
  | "overload-arity"
  | "inherited-member"
  | "super-call";

export const CALL_FORM_ORDER: readonly CallForm[] = [
  "bare-call",
  "qualified-call",
  "self-member-call",
  "typed-local-receiver",
  "static-receiver",
  "construction",
  "imported-alias",
  "overload-arity",
  "inherited-member",
  "super-call",
  ...RECEIVER_FORMS,
];

export const CALL_FORM_NAMES: Readonly<Record<CallForm, string>> = {
  "bare-call": "Bare call",
  "qualified-call": "Qualified/namespace call",
  "self-member-call": "This/self member call",
  "typed-local-receiver": "Typed-local receiver",
  "static-receiver": "Static/type receiver",
  construction: "Construction",
  "imported-alias": "Imported/aliased name",
  "overload-arity": "Overload by argument count",
  "inherited-member": "Inherited member",
  "super-call": "Super/base call",
  "typed-parameter": "Typed parameter",
  "bare-field": "Bare field",
  "this-field": "This/self field",
  "constructor-property": "Constructor property",
  "inherited-field": "Inherited field",
  "typed-loop": "Typed loop",
  "constructor-local": "Constructed local",
  "member-read": "Member read",
  "untyped-shadow": "Untyped shadow",
};

/**
 * A call form a language has no idiomatic way to express, with the reason why. Keeps the
 * generated report's "Omitted" status tied to an explicit, data-driven reason instead of a
 * missing cell, so deleting a covered cell cannot regenerate a report that silently calls the
 * form omitted (`./omissions.ts` cross-checks this against the cell tables).
 */
export type CallFormOmission = {
  callForm: CallForm;
  reason: string;
};

/** A declaration address: a file, a 1-based line, and a token that appears on that line. */
export type TokenAddress = {
  file: string;
  line: number;
  token: string;
  /** Which occurrence of `token` on the line, 1-based. Defaults to the first. */
  occurrence?: number;
};

/** The shape of declaration the generated "elsewhere" decoy file should take (metamorphic check a). */
export type DecoyKind = "callable" | "type";

export type MovedVariant = {
  /** The whole project after moving the declaration. Usually `{ ...cell.files, ... }` with the declaring file moved. */
  files: Readonly<Record<string, string>>;
  /** Where the declaration lives after the move. */
  expected: TokenAddress;
  /** Where the decoy lives after the move, when the move shifts it. Defaults to the cell's decoy. */
  decoy?: TokenAddress;
};

export type MatrixEdge = {
  label: "calls" | "instantiates";
  fromFile: string;
  fromName: string;
  /** Match the edge's call site, not another call from the same function. */
  atUse?: true;
};

/** An additional detailed-graph edge (present or absent) checked alongside `edge`. */
export type MatrixExtraEdge = {
  label: "calls" | "instantiates" | "uses" | "member_of" | "overrides";
  fromFile: string;
  fromName: string;
  /** Optional node kind to disambiguate a declaration node from a same-named import node. */
  fromKind?: string;
  /** Explicit target; defaults to the cell's resolved `expected` target. */
  toFile?: string;
  toName?: string;
  toKind?: string;
  absent?: boolean;
};

export type GapClassification = "confident-wrong" | "common-code-miss" | "rare-form-miss";

export const GAP_CLASSIFICATION_LABELS: Readonly<Record<GapClassification, string>> = {
  "confident-wrong": "confident wrong answer",
  "common-code-miss": "common-code miss",
  "rare-form-miss": "rare-form miss",
};

export type KnownGap = {
  reason: string;
  classification: GapClassification;
  /** The minimal repro: current vs. expected behavior. */
  repro: string;
};

export type MatrixCell = {
  /** Unique id, e.g. "cpp/bare-call". Used as the fixture directory prefix and the report key. */
  id: string;
  language: Language;
  callForm: CallForm;
  /** Project-relative path -> source text. */
  files: Readonly<Record<string, string>>;
  use: TokenAddress;
  expected: TokenAddress | "not_found";
  /**
   * A same-named declaration, already part of `files`, that must not be the answer. Required:
   * inclusion and exclusion are tested together (AGENTS.md).
   */
  decoy: TokenAddress;
  decoyKind: DecoyKind;
  /** Set when the use site is a call, member call, or construction the detailed graph records. */
  edge?: MatrixEdge;
  /** Additional present or absent detailed-graph edges checked on the fixture (e.g. `uses` inclusion/exclusion). */
  extraEdges?: readonly MatrixExtraEdge[];
  /**
   * The decoy is a genuinely ambiguous candidate (ordinary code gives no proof it is excluded),
   * so `findReferences` coverage of it must stay partial rather than complete. Rare: most cells
   * resolve the decoy away by a proven fact (an import, a classified receiver, a visibility rule).
   */
  decoyAmbiguous?: boolean;
  /** A coverage limit on both declarations even when the call and decoy exclusion are proven. */
  partialCoverageReason?: ReferenceCoverageReason;
  /** Unaccounted tokens that limit the target or decoy coverage, as project-relative file:line:column. */
  targetOccurrence?: string;
  decoyOccurrence?: string;
  /** A variant of the project with the declaration moved; the answer must follow it. */
  moved?: MovedVariant;
  /** This target moves only when the fixture also updates its path-based imports. */
  renameRequiresUpdatedImports?: true;
  /**
   * The use token is a keyword, such as Ruby's bare `super`, not a name. References of the
   * declaration do not list a keyword, so the cell checks that they exclude it.
   */
  keywordUse?: boolean;
  /** Set when this cell fails today. The suite still runs it, through `it.fails`, so a fix is visible. */
  knownGap?: KnownGap;
};

/**
 * Rows of the scope and safety table: a mistake once found in one language, asked of all of
 * them. A row is a situation, not a call form, so its cells carry several questions.
 */
export const SCENARIO_ROWS = [
  "local-from-outer",
  "header-bindings",
  "reassignment",
  "two-types",
  "type-and-value",
  "unknown-receiver",
  "override-rename",
  "redeclared-member",
  "parameter-names",
  "neighbour-import",
  "re-export",
  "nesting",
  "build-variants",
  "two-meanings",
  "two-spellings",
  "unread-text",
  "broken-line",
  "rename-target",
  "static-and-mixin",
  "gained-member",
  "split-body",
  "implicit-name",
] as const;

export type ScenarioRow = (typeof SCENARIO_ROWS)[number];

export const SCENARIO_ROW_INFO: Readonly<Record<ScenarioRow, { title: string; why: string }>> = {
  "local-from-outer": {
    title: "New local built from the outer name",
    why: "Whether the initializer already sees the new local decides which function a call runs, and languages differ.",
  },
  "header-bindings": {
    title: "Loop, catch and header variables",
    why: "A header variable that leaks into the next statement makes a rename edit unrelated code.",
  },
  reassignment: {
    title: "Reassignment or redeclaration",
    why: "An assignment either reuses a variable or creates one, and a rename must follow only that variable.",
  },
  "two-types": {
    title: "A variable holding one of two types",
    why: "Opening or renaming only one of the two methods changes what the program does.",
  },
  "type-and-value": {
    title: "One name for a type and a value",
    why: "Renaming the type must not rewrite uses of the value, and the other way around.",
  },
  "unknown-receiver": {
    title: "Call on a receiver of unknown type",
    why: "The call may or may not reach the project method, so a use list that leaves it out cannot be complete.",
  },
  "override-rename": {
    title: "Renaming an override or a required method",
    why: "Renaming one member of an inheritance family, or one an outside contract names, breaks the program.",
  },
  "redeclared-member": {
    title: "Member redeclared in another form",
    why: "A child member of another form (method, property, field) hides the base one; mixing them edits the wrong code.",
  },
  "parameter-names": {
    title: "Parameters, types and members with one name",
    why: "A parameter named like its type, its member or a keyword argument is everyday code with three meanings.",
  },
  "neighbour-import": {
    title: "Import a neighbouring file could satisfy",
    why: "Binding a standard-library or directory import to a same-named local file invents a dependency.",
  },
  "re-export": {
    title: "Re-export, alias and star import",
    why: "Indirect names must reach their declaration, and names a star does not bring must not.",
  },
  nesting: {
    title: "Inner module, namespace or nested type",
    why: "Inner names must not leak out, and outer names must stay visible where the language says so.",
  },
  "build-variants": {
    title: "Declarations for different builds",
    why: "No source fact picks one variant; renaming only one breaks the other build.",
  },
  "two-meanings": {
    title: "One token with two meanings",
    why: "A shorthand, promoted or embedded name needs a split edit, or a rename changes a second thing.",
  },
  "two-spellings": {
    title: "One name written two ways",
    why: "Escapes, raw identifiers and case rules must not split one symbol in two.",
  },
  "unread-text": {
    title: "Use in text the engine does not read",
    why: "A macro or script can hold a use that the list misses, and a string that names a member breaks when it is renamed.",
  },
  "broken-line": {
    title: "Broken line next to a use",
    why: "Code being edited must still navigate, without calling a list complete that leaves a use out.",
  },
  "rename-target": {
    title: "Rename to a taken, reserved or captured name",
    why: "A rename called safe that collides, is invalid or is captured by a local breaks the program.",
  },
  "static-and-mixin": {
    title: "Static through a value, extension or mixin",
    why: "Members reached through a value or added from outside the type are common and easy to miss.",
  },
  "gained-member": {
    title: "Rename that meets a member from another type",
    why: "A type that gets members from several others takes one of each name, so a rename in one of them can change what a call on the type runs.",
  },
  "split-body": {
    title: "One body in several files",
    why: "A bare name in one part can mean what another file declares, so a list without it makes a breaking rename look safe.",
  },
  "implicit-name": {
    title: "Rename to a name that no source declares",
    why: "The language or its platform declares the name, so a search of the project finds no declaration that it clashes with.",
  },
};

/** How the expected answers of a cell are known: compiler or type checker, running it, or the language rule. */
export type ScenarioProof = "compiled" | "run" | "rule";

export type ScenarioRename = {
  /** Declaration tag. */
  of: string;
  to: string;
  /** Tags the edits must change, with the replacement text where it is not `to`. */
  edits?: readonly (string | readonly [string, string, string?])[];
  /** A second set of edits that is as right as `edits`, where the language allows renaming two declarations together. */
  alternative?: readonly (string | readonly [string, string, string?])[];
  /** A preview must not call this safe, unless its edits are exactly `edits` (a complete family). */
  unsafe?: true;
};

/**
 * What a use means: a declaration tag, a list of acceptable answers (`null` for "nothing"
 * among them), `either` where the source proves no single one (graph edges to all are allowed),
 * `builds` where a condition selects another one in each build (a definition opens the first,
 * which a build without conditions has, or nothing; graph edges to all are allowed), or `null`
 * where no target is proven.
 */
export type ScenarioMeaning =
  | string
  | readonly (string | null)[]
  | { either: readonly string[] }
  | { builds: readonly string[] }
  | null;

/**
 * The uses a declaration's references must list: `sites` exactly; `optional` may be listed or
 * not; `possible` must be listed or the coverage must be partial. A plain list means `sites`
 * with complete coverage.
 */
export type ScenarioReferences =
  | readonly string[]
  | {
      sites?: readonly string[];
      optional?: readonly string[];
      possible?: readonly string[];
    };

/**
 * One language's program for one row. `@[tag]` in a source marks the name that follows it; the
 * marker is removed before the files are written.
 */
export type ScenarioCell = {
  proof: ScenarioProof;
  files: Readonly<Record<string, string>>;
  uses?: Readonly<Record<string, ScenarioMeaning>>;
  refs?: Readonly<Record<string, ScenarioReferences>>;
  renames?: readonly ScenarioRename[];
  /** The program does not compile or run, on purpose. */
  broken?: true;
};

/** Every row, as a program or as the reason why the language has none. */
export type LanguageScenarios = Readonly<Record<ScenarioRow, ScenarioCell | string>>;

/** An engine's known wrong or cautious answers for one cell, as the harness reports them. */
export type ScenarioGap = {
  failures: readonly string[];
  reason: string;
  /** How often the code that shows it is written: in most projects, in many, or rarely. */
  frequency: "everyday" | "usual" | "rare";
};
