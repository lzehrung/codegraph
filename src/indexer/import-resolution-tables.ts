import { GO_IDENTIFIER_SOURCE, normalizeKotlinIdentifier, normalizeKotlinQualifiedName } from "../util/identifiers.js";
import type { CargoManifestRead } from "../util/resolution/cargo-targets.js";
import { pythonChangedModuleMatcher } from "../util/resolution/python.js";
import { rustChangedSpecifierMatcher } from "../util/resolution/rust.js";
import { scssPartialSpecifierStems } from "../util/resolution/scss-partials.js";

/**
 * Per-language import-resolution capabilities for declaration-resolved imports, implicit
 * compilation units, and external-specifier re-resolution. Rows are keyed by language id,
 * following the trivia-table precedent in `../util/trivia-tables.ts`: resolvers keep the
 * algorithms; this table keeps the per-language facts.
 *
 * Every registered language has a row. A document, style, or data format row carries only
 * `omittedReason`; a source-language row declares each capability it has and names a one-line
 * reason for each capability it omits, so an omission cannot flip silently.
 * `implicitCompilationUnitGroup` is not its own capability: absent means the language id.
 * `tests/import-resolution-tables.test.ts` asserts both halves.
 *
 * `DECLARATION_RESOLVED_IMPORT_LANGUAGES`, `IMPLICIT_UNIT_LANGUAGES`, and the external-specifier
 * rule are derived from these rows.
 */

/**
 * How an added file can satisfy an external import specifier.
 * Separator names stay data; the incremental plan compiles them into patterns.
 */
export type ExternalSpecifierSeparator = "path" | "slash" | "dot" | "python" | "rust";

export type AddedSpecifierMatcher = (
  importer: string,
) => ((specifier: string, unresolved: boolean) => boolean) | undefined;

export type ExternalSpecifierResolutionData = {
  separator: ExternalSpecifierSeparator;
  /** Directory names an import can name: the parent only, or every ancestor. */
  importNamesDirectory?: "parent" | "ancestors";
  /**
   * Declaration imports name packages, not files.
   * Any added file with one of these extensions re-resolves this language's importers.
   */
  reResolveAnyAddedExtensions?: readonly string[];
  /** An added file stem may match any module segment, not only the last. */
  matchesModuleSegments?: boolean;
  /** A removed path can change resolution without being a previous target, for example by removing a conflict. */
  recheckDeletedPaths?: "matcher" | "matcher-and-stems";
  /** Additional specifier candidates that do not name any added file's stem. */
  addedSpecifierMatcher?: (
    projectRoot: string,
    addedFiles: readonly string[],
    manifests: readonly CargoManifestRead[],
    editedDeclarations: readonly string[],
  ) => Promise<AddedSpecifierMatcher> | undefined;
};

/**
 * Files of this language can name each other's top-level declarations without an import.
 * `package` reads a package clause. `namespace` reads namespace declarations.
 * `module` is the file's directory.
 */
export type ImplicitCompilationUnitKind = "package" | "namespace" | "module";

/** Syntax of package and import directives for a compilation unit. */
export type PackageSyntax = Readonly<{
  packageNodeType?: string;
  packageNameField?: string;
  importNodeType?: string;
  normalizeQualifiedName?: (name: string) => string;
  normalizeImportName?: (name: string) => string;
  /** A source-read package clause; absent package syntax reads the module's indexed facts. */
  sourcePattern?: RegExp;
  /** Top-level declaration node types and the fields that spell their importable names. */
  topLevelNames?: Readonly<Record<string, string>>;
  /** Declarations that another language's type imports can name. */
  peerTypeDeclarations?: Readonly<Record<string, true>>;
  /** A package import names only types, or any top-level declaration. */
  importKind?: "type" | "declaration";
  /** The other language sharing this package identity. */
  peerLanguageId?: "java" | "kotlin";
}>;

export type ImportResolutionRow = {
  /** Why the language has none of these resolution capabilities. */
  omittedReason?: string;
  /** Package syntax; absent keeps the generic unit behavior. */
  packageSyntax?: PackageSyntax;
  /** Per-importer path mapping inputs. */
  resolutionConfig?: "tsconfig";
  /** Ancestor manifests read while resolving this language's imports. */
  resolverManifests?: readonly string[];
  /**
   * Specifier stems an added file satisfies beyond its own file name, by the resolver's naming rules for this
   * importer language: a Sass partial `_c.scss` satisfies `c`, and `lib/_index.scss` satisfies `lib`. The hook runs
   * the resolver's own candidate rule, so the planner never keeps a second copy of it.
   */
  addedFileStems?: (file: string) => readonly string[];
  /**
   * Imports name declarations in other files, so a content change can move the target.
   */
  resolvesImportsFromDeclarations?: true;
  /** Why imports do not resolve through declarations in other files. */
  resolvesImportsFromDeclarationsOmittedReason?: string;
  /** Implicit compilation unit for this language, when it has one. */
  implicitCompilationUnit?: ImplicitCompilationUnitKind;
  /** Why files cannot name each other's top-level declarations without an import. */
  implicitCompilationUnitOmittedReason?: string;
  /**
   * Languages that share one unit identity. Java and Kotlin use `jvm`.
   * Absent means the language id.
   */
  implicitCompilationUnitGroup?: string;
  /**
   * How an added file can satisfy an external specifier.
   * Absent means a path separator and no declaration-wide re-resolution.
   */
  externalSpecifierResolution?: ExternalSpecifierResolutionData;
  /** Why the language keeps the default path separator and does not re-resolve every added file. */
  externalSpecifierResolutionOmittedReason?: string;
};

const ECMASCRIPT_DECLARATION_OMITTED = "An import names a module specifier, not a declaration in another file.";
const ECMASCRIPT_UNIT_OMITTED = "A cross-file name arrives through an import; files are not bare-name peers.";
const ECMASCRIPT_SPECIFIER_OMITTED =
  "Specifiers use the default path separator and match the resolved file stem, not every added file.";
const STYLESHEET_OMITTED =
  "Style language; no declaration imports, implicit compilation unit, or external-specifier rule.";

const ECMASCRIPT_ROW: ImportResolutionRow = {
  resolvesImportsFromDeclarationsOmittedReason: ECMASCRIPT_DECLARATION_OMITTED,
  implicitCompilationUnitOmittedReason: ECMASCRIPT_UNIT_OMITTED,
  externalSpecifierResolutionOmittedReason: ECMASCRIPT_SPECIFIER_OMITTED,
};

const JVM_DECLARATION_EXTENSIONS = [".java", ".kt", ".kts", ".ktm"];

export const IMPORT_RESOLUTION_ROWS: Record<string, ImportResolutionRow> = {
  adoc: { omittedReason: "AsciiDoc document format; embedded code blocks parse as their own language." },
  astro: { omittedReason: "Astro document format; scripts parse as js/ts and templates as html." },
  c: {
    resolvesImportsFromDeclarationsOmittedReason: "A #include names a header file, not a declaration in another file.",
    implicitCompilationUnitOmittedReason:
      "Each translation unit is one file; a cross-file name arrives through an include.",
    externalSpecifierResolutionOmittedReason:
      "Include paths use the default path separator and match the header file stem.",
  },
  cpp: {
    resolvesImportsFromDeclarations: true,
    implicitCompilationUnitOmittedReason:
      "Each translation unit is one file; a cross-file name arrives through an include or module import.",
    externalSpecifierResolutionOmittedReason:
      "Includes use the default path separator; named modules re-resolve from declaration history, not an extension rule.",
  },
  css: { omittedReason: STYLESHEET_OMITTED },
  csharp: {
    resolvesImportsFromDeclarations: true,
    packageSyntax: { importNodeType: "using_directive" },
    implicitCompilationUnit: "namespace",
    externalSpecifierResolution: {
      separator: "path",
      reResolveAnyAddedExtensions: [".cs", ".csx"],
    },
  },
  go: {
    resolvesImportsFromDeclarationsOmittedReason:
      "An import path names a package directory, not a declaration scanned from another file.",
    implicitCompilationUnit: "package",
    packageSyntax: {
      packageNodeType: "package_clause",
      sourcePattern: new RegExp(String.raw`^\s*package\s+(${GO_IDENTIFIER_SOURCE})`, "mu"),
    },
    externalSpecifierResolution: {
      separator: "slash",
      importNamesDirectory: "parent",
    },
  },
  "dotnet-markup": { omittedReason: "Razor and XAML document format; nothing parses the C# in it." },
  hbs: { omittedReason: "Handlebars document format; embedded scripts parse as their own language." },
  html: { omittedReason: "Document format; embedded scripts parse as their own language." },
  java: {
    resolvesImportsFromDeclarations: true,
    implicitCompilationUnit: "package",
    implicitCompilationUnitGroup: "jvm",
    packageSyntax: {
      packageNodeType: "package_declaration",
      importNodeType: "import_declaration",
      topLevelNames: {
        class_declaration: "name",
        interface_declaration: "name",
        enum_declaration: "name",
        record_declaration: "name",
        annotation_type_declaration: "name",
      },
      importKind: "type",
      peerLanguageId: "kotlin",
    },
    externalSpecifierResolution: {
      separator: "dot",
      reResolveAnyAddedExtensions: JVM_DECLARATION_EXTENSIONS,
    },
  },
  js: ECMASCRIPT_ROW,
  kotlin: {
    resolvesImportsFromDeclarations: true,
    implicitCompilationUnit: "package",
    implicitCompilationUnitGroup: "jvm",
    packageSyntax: {
      packageNodeType: "package_header",
      importNodeType: "import",
      normalizeQualifiedName: normalizeKotlinQualifiedName,
      normalizeImportName: normalizeKotlinIdentifier,
      topLevelNames: {
        class_declaration: "name",
        object_declaration: "name",
        type_alias: "type",
        function_declaration: "name",
      },
      peerTypeDeclarations: { class_declaration: true, object_declaration: true },
      importKind: "declaration",
      peerLanguageId: "java",
    },
    externalSpecifierResolution: {
      separator: "dot",
      reResolveAnyAddedExtensions: JVM_DECLARATION_EXTENSIONS,
    },
  },
  less: { omittedReason: STYLESHEET_OMITTED },
  markdown: { omittedReason: "Document format; fenced code blocks parse as their own language." },
  mdx: { omittedReason: "MDX document format; scripts parse as js/ts and templates as html." },
  php: {
    resolvesImportsFromDeclarations: true,
    implicitCompilationUnitOmittedReason:
      "A cross-file name arrives through a use or include, not a shared package, namespace, or module unit.",
    externalSpecifierResolution: {
      separator: "path",
      reResolveAnyAddedExtensions: [".php", ".phtml", ".php4", ".php8"],
    },
  },
  python: {
    resolvesImportsFromDeclarationsOmittedReason:
      "An import names a module path, not a declaration that can move to another file.",
    implicitCompilationUnitOmittedReason:
      "A cross-file name arrives through an import; the same directory is not a bare-name unit.",
    externalSpecifierResolution: {
      separator: "python",
      importNamesDirectory: "ancestors",
      recheckDeletedPaths: "matcher",
      addedSpecifierMatcher: (_projectRoot, paths) => pythonChangedModuleMatcher(paths),
    },
  },
  rst: { omittedReason: "reStructuredText document format; embedded code blocks parse as their own language." },
  ruby: {
    resolvesImportsFromDeclarationsOmittedReason: "require and load name a file, not a declaration in another file.",
    implicitCompilationUnitOmittedReason: "A cross-file name arrives through require, load, or autoload.",
    externalSpecifierResolutionOmittedReason:
      "Require paths use the default path separator and match the loaded file stem.",
  },
  rust: {
    resolvesImportsFromDeclarationsOmittedReason:
      "A use path names a module file, not a declaration discovered by scanning other files.",
    implicitCompilationUnitOmittedReason: "A cross-file name arrives through a use or mod item.",
    resolverManifests: ["Cargo.toml"],
    externalSpecifierResolution: {
      separator: "rust",
      matchesModuleSegments: true,
      recheckDeletedPaths: "matcher-and-stems",
      addedSpecifierMatcher: rustChangedSpecifierMatcher,
    },
  },
  scss: { omittedReason: STYLESHEET_OMITTED, addedFileStems: scssPartialSpecifierStems },
  sql: {
    omittedReason: "Data language; no declaration imports, implicit compilation unit, or external-specifier rule.",
  },
  svelte: { omittedReason: "Svelte component format; script blocks parse as js/ts and templates as html." },
  terraform: {
    resolvesImportsFromDeclarationsOmittedReason:
      "A module source names a directory, not a declaration in another file.",
    implicitCompilationUnit: "module",
    // A module source names a directory, possibly through `..`, so an added `.tf` file anywhere
    // can join a called module and re-resolves the calls.
    externalSpecifierResolution: {
      separator: "path",
      reResolveAnyAddedExtensions: [".tf"],
    },
  },
  "ruby-template": { omittedReason: "Templates such as ERB; nothing parses the Ruby in them." },
  "terraform-values": { omittedReason: "Terraform variable values; nothing parses them." },
  swift: {
    resolvesImportsFromDeclarationsOmittedReason:
      "An import names a module; same-module declarations are visible without resolving that import to a file.",
    implicitCompilationUnit: "module",
    externalSpecifierResolutionOmittedReason:
      "Module imports are not file stems, so an added file does not re-resolve importers through an extension rule.",
  },
  ts: { ...ECMASCRIPT_ROW, resolutionConfig: "tsconfig" },
  tsx: { ...ECMASCRIPT_ROW, resolutionConfig: "tsconfig" },
  vue: { omittedReason: "Vue component format; script blocks parse as js/ts and templates as html." },
  zig: {
    resolvesImportsFromDeclarationsOmittedReason: "@import names a file path, not a declaration in another file.",
    implicitCompilationUnitOmittedReason: "A cross-file name arrives through @import.",
    externalSpecifierResolutionOmittedReason:
      "@import paths use the default path separator and match the imported file stem.",
  },
};

/**
 * Languages that resolve imports through declarations in other files
 * (C# namespaces, JVM packages, PHP namespaces, C++ named modules).
 * A content change in a dependency can move the target.
 */
export const DECLARATION_RESOLVED_IMPORT_LANGUAGES: ReadonlySet<string> = new Set(
  Object.entries(IMPORT_RESOLUTION_ROWS)
    .filter(([, row]) => row.resolvesImportsFromDeclarations)
    .map(([languageId]) => languageId),
);
