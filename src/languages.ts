import fs from "node:fs";
import path from "node:path";
import { engineChoice } from "./engine/choice.js";
import type { GeneratedMember, LanguageDefinition, NativeCompatibility, SyntaxNodeLike } from "./languages/types.js";
import { getAllLanguages, getLanguageById } from "./languages/registry.js";
import { maskJsLikeCommentsAndStrings } from "./util/comments.js";
import "./languages/all.js";
import { compareStrings } from "./util/strings.js";
import { mappedLanguageIdForFile } from "./languages/extension-mapping.js";
import { isTerraformIgnoredBasename } from "./languages/terraform/files.js";

export type IdentifierNodeType = string;

export type LanguageSupport = {
  id: string;
  matchExts: string[];
  nodeTypes: {
    identifier: IdentifierNodeType[];
    propertyIdentifier?: IdentifierNodeType[];
    shorthandPropertyIdentifier?: IdentifierNodeType[];
    shorthandPropertyParent?: string;
    memberExpression?: string;
  };
  queries: {
    imports: string;
    exports: string;
    locals: string;
    importBindings: string;
  };
  classifyDefinition: (nameNode: SyntaxNodeLike) => string;
  isDeclarationName: (node: SyntaxNodeLike) => boolean;
  scopeDeclarationNames: (node: SyntaxNodeLike) => boolean;
  createsBlockScope: (node: SyntaxNodeLike) => boolean;
  createsFunctionScope: (node: SyntaxNodeLike) => boolean;
  membersAreImplicitlyInScope: boolean;
  supportsCrossModuleSymbols: boolean;
  exportScopeBlockers: readonly string[];
  isTypeOnly: (stmtText: string) => boolean;
  usesQueryDrivenLocals: boolean;
  supportsExportFromReferences: boolean;
  native?: NativeCompatibility;
  generatedMembers?: (node: SyntaxNodeLike) => readonly GeneratedMember[];
  generatedMembersMarker?: string;
  generatedMemberVisibleAt?: (owner: SyntaxNodeLike, use: SyntaxNodeLike) => boolean;
  methodVisibleAt?: (declaration: SyntaxNodeLike, use: SyntaxNodeLike) => boolean;
  siteCallsMemberPair?: (property: SyntaxNodeLike) => boolean;
  selfIsInstanceAt?: (use: SyntaxNodeLike) => boolean;
  invokedMemberName?: (property: SyntaxNodeLike) => string;
  useSiteMemberName?: (declared: string) => string;
  isDeclarationSpelling?: (node: SyntaxNodeLike) => boolean;
  referenceSpelling?: LanguageDefinition["referenceSpelling"];
  identifierValidation?: LanguageDefinition["identifierValidation"];
  exportedNamePattern?: LanguageDefinition["exportedNamePattern"];
  bloomAlternateKey?: LanguageDefinition["bloomAlternateKey"];
  bloomSourceTokens?: LanguageDefinition["bloomSourceTokens"];
  capturesDocstrings?: LanguageDefinition["capturesDocstrings"];
  hasDescriptions?: true;
  referenceBlockPriorities?: LanguageDefinition["referenceBlockPriorities"];
  impactDefinitionTypes?: LanguageDefinition["impactDefinitionTypes"];
  referenceRange?: LanguageDefinition["referenceRange"];
  bloomProbeName?: (name: string) => string;
  unreadScriptFamily?: string;
  unreadScriptSharesNames?: true;
  isTextHidden?: true;
  rustEngineManifests?: LanguageDefinition["rustEngineManifests"];
  bloomUnprobeableIdentifiers?: boolean;
  alternateUseNames?: (declared: string) => readonly string[];
  normalizeIdentifier: (name: string) => string;
  renameMatchesNormalizedIdentifiers?: boolean;
};

const EMPTY_REFERENCE_BLOCK_PRIORITIES: Readonly<Record<string, 0 | 1 | 2>> = Object.freeze({});

function adaptDefinition(def: LanguageDefinition): LanguageSupport {
  return {
    id: def.id,
    matchExts: def.extensions,
    nodeTypes: def.nodeTypes || { identifier: ["identifier"] },
    queries: def.graph,
    classifyDefinition: def.classifyDefinition || (() => "variable"),
    isDeclarationName: def.isDeclarationName || (() => false),
    scopeDeclarationNames:
      def.scopeDeclarationNames === "all" ? () => true : (def.scopeDeclarationNames ?? (() => false)),
    createsBlockScope: def.createsBlockScope || (() => false),
    createsFunctionScope: def.createsFunctionScope || (() => false),
    membersAreImplicitlyInScope: def.membersAreImplicitlyInScope ?? false,
    supportsCrossModuleSymbols: def.supportsCrossModuleSymbols || false,
    isTypeOnly: def.isTypeOnly || (() => false),
    exportScopeBlockers: def.exportScopeBlockers ?? [],
    supportsExportFromReferences: def.supportsExportFromReferences ?? false,
    usesQueryDrivenLocals: def.usesQueryDrivenLocals || false,
    normalizeIdentifier: def.normalizeIdentifier || ((name) => name),
    capturesDocstrings: def.capturesDocstrings ?? false,
    ...(def.hasDescriptions ? { hasDescriptions: def.hasDescriptions } : {}),
    referenceBlockPriorities: def.referenceBlockPriorities ?? EMPTY_REFERENCE_BLOCK_PRIORITIES,
    ...(def.identifierValidation ? { identifierValidation: def.identifierValidation } : {}),
    ...(def.exportedNamePattern ? { exportedNamePattern: def.exportedNamePattern } : {}),
    ...(def.bloomAlternateKey ? { bloomAlternateKey: def.bloomAlternateKey } : {}),
    ...(def.bloomSourceTokens ? { bloomSourceTokens: def.bloomSourceTokens } : {}),
    ...(def.impactDefinitionTypes ? { impactDefinitionTypes: def.impactDefinitionTypes } : {}),
    ...(def.native ? { native: def.native } : {}),
    ...(def.generatedMembers ? { generatedMembers: def.generatedMembers } : {}),
    ...(def.generatedMembersMarker ? { generatedMembersMarker: def.generatedMembersMarker } : {}),
    ...(def.generatedMemberVisibleAt ? { generatedMemberVisibleAt: def.generatedMemberVisibleAt } : {}),
    ...(def.methodVisibleAt ? { methodVisibleAt: def.methodVisibleAt } : {}),
    ...(def.siteCallsMemberPair ? { siteCallsMemberPair: def.siteCallsMemberPair } : {}),
    ...(def.selfIsInstanceAt ? { selfIsInstanceAt: def.selfIsInstanceAt } : {}),
    ...(def.invokedMemberName ? { invokedMemberName: def.invokedMemberName } : {}),
    ...(def.useSiteMemberName ? { useSiteMemberName: def.useSiteMemberName } : {}),
    ...(def.isDeclarationSpelling ? { isDeclarationSpelling: def.isDeclarationSpelling } : {}),
    ...(def.referenceSpelling ? { referenceSpelling: def.referenceSpelling } : {}),
    ...(def.referenceRange ? { referenceRange: def.referenceRange } : {}),
    ...(def.bloomProbeName ? { bloomProbeName: def.bloomProbeName } : {}),
    ...(def.unreadScriptFamily ? { unreadScriptFamily: def.unreadScriptFamily } : {}),
    ...(def.unreadScriptSharesNames ? { unreadScriptSharesNames: true } : {}),
    ...(def.isTextHidden ? { isTextHidden: def.isTextHidden } : {}),
    get rustEngineManifests() {
      return def.rustEngineManifests;
    },
    ...(def.bloomUnprobeableIdentifiers ? { bloomUnprobeableIdentifiers: true } : {}),
    ...(def.alternateUseNames ? { alternateUseNames: def.alternateUseNames } : {}),
    get renameMatchesNormalizedIdentifiers() {
      return !!def.renameMatchesNormalizedIdentifiers;
    },
  };
}

export const TS_SUPPORT = adaptDefinition(getLanguageById("ts")!);
export const TSX_SUPPORT = adaptDefinition(getLanguageById("tsx")!);
export const JS_SUPPORT = adaptDefinition(getLanguageById("js")!);
export const PY_SUPPORT = adaptDefinition(getLanguageById("python")!);
export const PHP_SUPPORT = adaptDefinition(getLanguageById("php")!);
export const HTML_SUPPORT = adaptDefinition(getLanguageById("html")!);
export const CSS_SUPPORT = adaptDefinition(getLanguageById("css")!);
export const SCSS_SUPPORT = adaptDefinition(getLanguageById("scss")!);
export const LESS_SUPPORT = adaptDefinition(getLanguageById("less")!);
export const VUE_SUPPORT = adaptDefinition(getLanguageById("vue")!);
export const SVELTE_SUPPORT = adaptDefinition(getLanguageById("svelte")!);
export const RUBY_SUPPORT = adaptDefinition(getLanguageById("ruby")!);
export const GO_SUPPORT = adaptDefinition(getLanguageById("go")!);
export const JAVA_SUPPORT = adaptDefinition(getLanguageById("java")!);
export const CSHARP_SUPPORT = adaptDefinition(getLanguageById("csharp")!);
export const RUST_SUPPORT = adaptDefinition(getLanguageById("rust")!);
export const C_SUPPORT = adaptDefinition(getLanguageById("c")!);
export const CPP_SUPPORT = adaptDefinition(getLanguageById("cpp")!);
export const KOTLIN_SUPPORT = adaptDefinition(getLanguageById("kotlin")!);
export const SWIFT_SUPPORT = adaptDefinition(getLanguageById("swift")!);
export const ZIG_SUPPORT = adaptDefinition(getLanguageById("zig")!);
export const SQL_SUPPORT = adaptDefinition(getLanguageById("sql")!);
export const TERRAFORM_SUPPORT = adaptDefinition(getLanguageById("terraform")!);

export const LANGUAGE_SUPPORTS: LanguageSupport[] = getAllLanguages().map(adaptDefinition);

export type LanguageExtensionMap = Record<string, string>;

const LANGUAGE_EXTENSION_KEY_PATTERN = /^\.[a-z0-9][a-z0-9._+-]*$/;
const NON_REMAPPABLE_EXTENSIONS = new Set([".vue", ".svelte"]);

export function isLiteralLanguageExtension(extension: string): boolean {
  return LANGUAGE_EXTENSION_KEY_PATTERN.test(extension.trim().toLowerCase());
}

export function isRemappableLanguageExtension(extension: string): boolean {
  return !NON_REMAPPABLE_EXTENSIONS.has(extension.trim().toLowerCase());
}

/** Whether a config can give the language other extensions. Files with hidden text are known by their own names alone. */
function isMappableLanguage(languageId: string): boolean {
  const support = supportById(languageId);
  return !!support && !support.isTextHidden;
}

export function normalizeLanguageExtensions(
  extensions: LanguageExtensionMap | undefined,
): LanguageExtensionMap | undefined {
  const entries = Object.entries(extensions ?? {})
    .map(([extension, languageId]) => [extension.trim().toLowerCase(), languageId.trim().toLowerCase()] as const)
    .filter(
      ([extension, languageId]) =>
        isLiteralLanguageExtension(extension) &&
        isRemappableLanguageExtension(extension) &&
        isMappableLanguage(languageId),
    )
    .sort((left, right) => compareStrings(left[0], right[0]));
  if (!entries.length) return undefined;
  return Object.fromEntries(entries);
}

function caseInsensitiveExtensionPattern(extension: string): string {
  const suffix = extension.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);
  return `**/*${suffix}`;
}

export function languageExtensionPatterns(extensions: LanguageExtensionMap | undefined): string[] {
  return Object.keys(normalizeLanguageExtensions(extensions) ?? {}).map(caseInsensitiveExtensionPattern);
}

function mappedSupportForFile(
  filename: string,
  extensionMap: LanguageExtensionMap | undefined,
): LanguageSupport | undefined {
  if (!extensionMap) return undefined;
  const languageId = mappedLanguageIdForFile(filename, normalizeLanguageExtensions(extensionMap));
  return languageId ? supportById(languageId) : undefined;
}

/**
 * Classifies a file from the configured extension mapping and its extension alone, never reading
 * it. A mapping still resolves first, exactly as in `supportForFile`; only an unmapped `.h` header
 * differs, falling back to C because separating C from C++ needs a content sample. Use this only
 * where C and C++ lead to the same answer, such as a `sql` check or native-worker eligibility;
 * anything that selects the parser or extractor for a header must use `supportForFile`.
 */
export function supportForFileWithoutHeaderSample(
  filename: string,
  extensionMap?: LanguageExtensionMap | undefined,
): LanguageSupport | undefined {
  const mapped = mappedSupportForFile(filename, extensionMap);
  if (mapped) return mapped;
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".tf" && isTerraformIgnoredBasename(path.basename(filename))) return undefined;
  const known = LANGUAGE_SUPPORTS.find((s) => s.matchExts.includes(ext)) ?? supportForLongEnding(filename);
  return known ?? (ext ? undefined : supportForScript(filename));
}

/** Which program runs a file without an ending: `#!/usr/bin/env php`. Nobody asks before the Rust rules for PHP do. */
function supportForScript(filename: string): LanguageSupport | undefined {
  if (!engineChoice().trials.has("php") || !path.isAbsolute(filename)) return undefined;
  const head = Buffer.alloc(64);
  let file: number | undefined;
  try {
    file = fs.openSync(filename, "r");
    const length = fs.readSync(file, head);
    return /^#![^\n]*\bphp[\d.]*\s/.test(head.toString("latin1", 0, length)) ? PHP_SUPPORT : undefined;
  } catch {
    return undefined;
  } finally {
    if (file !== undefined) fs.closeSync(file);
  }
}

/** The endings that hold more than the last extension of a file, such as `.tfvars.json`, and whole names of files. */
const LONG_ENDINGS = LANGUAGE_SUPPORTS.flatMap((support) =>
  support.matchExts.filter((ending) => path.extname(`file${ending}`) !== ending).map((ending) => ({ ending, support })),
);

function supportForLongEnding(filename: string): LanguageSupport | undefined {
  // path-identity: spelling -- This is a case-insensitive suffix check, not a path identity comparison.
  const lowerFilename = filename.toLowerCase();
  return LONG_ENDINGS.find(({ ending }) =>
    ending.startsWith(".") ? lowerFilename.endsWith(ending) : path.basename(lowerFilename) === ending,
  )?.support;
}

export function supportForFile(
  filename: string,
  extensionMap?: LanguageExtensionMap | undefined,
): LanguageSupport | undefined {
  if (path.extname(filename).toLowerCase() !== ".h") {
    return supportForFileWithoutHeaderSample(filename, extensionMap);
  }
  const mapped = mappedSupportForFile(filename, extensionMap);
  if (mapped) return mapped;
  const sample = readFileSample(filename);
  if (sample && isLikelyCppHeader(sample)) return CPP_SUPPORT;
  return C_SUPPORT;
}

/**
 * Classifies a file exactly as `supportForFile` does, except that an unmapped `.h` header is
 * separated from C++ using `source` instead of a fresh sample read. The mapping still resolves
 * first and the same leading bytes decide the header, so the answer matches `supportForFile`
 * whenever `source` holds the file's contents. Use it wherever the caller already has the text,
 * and for a file missing from the worktree, where a sample read would silently report C.
 */
export function supportForFileWithSource(
  filename: string,
  source: string,
  extensionMap?: LanguageExtensionMap | undefined,
): LanguageSupport | undefined {
  if (path.extname(filename).toLowerCase() !== ".h") {
    return supportForFileWithoutHeaderSample(filename, extensionMap);
  }
  const mapped = mappedSupportForFile(filename, extensionMap);
  if (mapped) return mapped;
  if (isLikelyCppHeader(source.slice(0, HEADER_SAMPLE_SIZE))) return CPP_SUPPORT;
  return C_SUPPORT;
}

export function supportById(id: string): LanguageSupport | undefined {
  return LANGUAGE_SUPPORTS.find((s) => s.id === id);
}

const HEADER_SAMPLE_SIZE = 8000;
// `class`/`namespace`/`template`/`typename`/`constexpr` are valid C identifiers (e.g. `int class;`
// as a struct member); only treat them as C++ signals when followed by real declaration syntax
// rather than a terminator or call delimiter that marks the word as a plain identifier.
const CPP_HEADER_HINT =
  /\b(?:class|namespace|template|typename|constexpr)\b(?!\s*(?:;|,|\)|=|\[|\())|\boperator\b(?!\s*[;,):])|\bconcept\s+\w+\s*=|\bco_await\s+\w|\busing\s+(?:namespace|\w+\s*=)|::/;
const CPP_MODULE_IMPORT_HINT = /^\s*(?:export\s+)?import\s+(?:[\w.:]+|<[^>\n]+>|"[^"\n]*")\s*;/m;

function readFileSample(filePath: string): string | null {
  try {
    const contents = fs.readFileSync(filePath, "utf8");
    return contents.slice(0, HEADER_SAMPLE_SIZE);
  } catch {
    return null;
  }
}

function isLikelyCppHeader(sample: string): boolean {
  const masked = maskJsLikeCommentsAndStrings(sample);
  return CPP_HEADER_HINT.test(masked) || CPP_MODULE_IMPORT_HINT.test(masked);
}
