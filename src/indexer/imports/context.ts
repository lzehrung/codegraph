import type { BuildReport, ImportBinding } from "../types.js";
import type { LanguageExtensionMap } from "../../languages.js";
import type { ParsedFileContext } from "../parse-context.js";
import type { CFamilyIncludeForm, ModuleSpecifierResolutionKind, RubyLoadForm } from "../../util/specifiers.js";

export type ResolvedImportTarget = Exclude<ImportBinding["resolved"], undefined>;

/**
 * Per-occurrence resolution facts the capture path can prove but the extracted specifier text
 * cannot. A C/C++ `#include` keeps its literal/angle/macro form here so resolution never infers
 * it from the file's other spellings.
 */
export type ImportResolverOptions = {
  includeForm?: CFamilyIncludeForm;
  rubyLoadForm?: RubyLoadForm;
  resolutionKind?: ModuleSpecifierResolutionKind;
  jvmPackageWildcard?: true;
  /** Rust `#[path = "..."]` on this module item. Resolved only inside the project root. */
  pathAttribute?: string;
  statementStartIndex?: number;
};

export type ImportResolver = (
  from: string,
  phpImportType?: "class" | "function" | "const",
  opts?: ImportResolverOptions,
) => Promise<ResolvedImportTarget>;

export type ImportBindingSink = {
  pushBinding: (binding: ImportBinding) => void;
};

/**
 * Marks the module whose imports are being extracted as incomplete. `cause: "lookup"` says the imports are incomplete
 * because a lookup over other project files could not read one of them, not because this source failed to extract, so
 * the same source can resolve differently in a later build without changing.
 */
export type ImportDegradedHook = (cause?: "lookup") => void;

export type LanguageSpecificImportContext = ImportBindingSink & {
  file: string;
  projectRoot: string;
  source: string;
  languageId: string;
  resolveFrom: ImportResolver;
  /** Active extension-to-language mapping, so a resolved file is classified as the language that parses it. */
  languageExtensions?: LanguageExtensionMap;
  parsedFiles?: ReadonlyMap<string, ParsedFileContext>;
  report?: BuildReport;
  /** Reports that this file's imports are incomplete, so the module that holds them is marked parser-degraded. */
  onDegraded?: ImportDegradedHook;
  getBindings: () => ImportBinding[];
  replaceBindings: (bindings: ImportBinding[]) => void;
};

/** The file an import binding resolved to, or `undefined` when it resolved to an external name or was not resolved. */
export function resolvedImportFile(binding: ImportBinding): string | undefined {
  return typeof binding.resolved === "string" ? binding.resolved : undefined;
}
