import { parsePhpImportStatement } from "../../languages/import-statement-parsers.js";
import { collectLineStartOffsets } from "../../util/lines.js";
import { attributeNamedBindingRanges, maskImportBindingTrivia, sourceRangeFromOffsets } from "./binding-ranges.js";
import type { Range } from "../../types.js";
import type { CFamilyIncludeForm, RubyLoadForm } from "../../util/specifiers.js";
import type { ImportBinding } from "../types.js";
import type { LanguageSpecificImportContext, ResolvedImportTarget } from "./context.js";
import { appendPhpComposerImplicitImports } from "./php-imports.js";

/**
 * Per-language import-binding registry for statement overrides, tree/capture extraction,
 * implicit native-capture mapping, and file-boundary completion. `imports.ts` and
 * `language-specific.ts` keep their existing extraction and completion order while reading
 * these preselected operations. `text-import-extractors.ts` remains the discovery source.
 *
 * `tests/import-binding-tables.test.ts` asserts every registered language has a row, that an
 * omission names a reason, and that a capability row names a reason for each handler it lacks.
 */

export type ImplicitImportBindingArgs = {
  from: string;
  resolved: ResolvedImportTarget;
  typeOnly: boolean;
  stmtText: string;
  /** UTF-16 start index of `stmtText` within the source file, when known. */
  stmtStartIndex?: number;
  source?: string;
  alias?: string;
  /** UTF-16 range of the captured alias token, when the native alias capture proved it. */
  localRange?: Range;
  includeForm?: CFamilyIncludeForm;
  rubyLoadForm?: RubyLoadForm;
};

export type ApplyStatementImportOverride = (
  context: LanguageSpecificImportContext,
  parserStmt: string,
  typeOnly: boolean,
  statementStartIndex?: number,
) => Promise<boolean>;

export type AppendImplicitImportBinding = (
  context: LanguageSpecificImportContext,
  args: ImplicitImportBindingArgs,
) => void;

/**
 * How a statement override prepares text before the parser: mask only PHP `use` statements
 * (includes keep string payloads), or leave the trimmed source untouched (Rust).
 */
export type StatementTriviaMask = false | "use-keyword";

export type ImportBindingRow = {
  /** Why the language has no statement override and no implicit mapper. */
  omittedReason?: string;
  applyStatement?: ApplyStatementImportOverride;
  appendImplicit?: AppendImplicitImportBinding;
  appendImplicitFiles?: (context: LanguageSpecificImportContext) => Promise<void>;
  fallbackBindingsFromSpecifiers?: true;
  /** Present only with `applyStatement`. */
  maskTrivia?: StatementTriviaMask;
  /** Why the language declares no statement override. */
  statementOmittedReason?: string;
  /** Why the language declares no implicit mapper. */
  implicitOmittedReason?: string;
};

async function applyPhpStatementOverride(
  context: LanguageSpecificImportContext,
  normalizedStmt: string,
  typeOnly: boolean,
): Promise<boolean> {
  const parsed = parsePhpImportStatement(normalizedStmt, context.file);
  if (!parsed.length) return false;

  for (const entry of parsed) {
    if (entry.kind === "include") {
      const resolved = await context.resolveFrom(entry.from);
      context.pushBinding({
        kind: "star",
        from: entry.from,
        resolved,
        typeOnly,
        mechanism: "php",
      });
      continue;
    }
    const resolved = await context.resolveFrom(entry.from, entry.importType);
    context.pushBinding({
      kind: "named",
      local: entry.local,
      imported: entry.imported,
      from: entry.from,
      ...(entry.explicitAlias ? { explicitAlias: true } : {}),
      phpImportType: entry.importType,
      resolved,
      typeOnly,
      mechanism: "php",
    });
  }
  return true;
}

function pushNamedImplicitBinding(
  context: LanguageSpecificImportContext,
  binding: ImportBinding,
  stmtText: string,
  stmtStartIndex: number | undefined,
  source: string | undefined,
): void {
  if (stmtStartIndex !== undefined && source !== undefined) {
    attributeNamedBindingRanges({
      bindings: [binding],
      fromIndex: 0,
      text: maskImportBindingTrivia(stmtText, context.languageId),
      textStartIndex: stmtStartIndex,
      source,
    });
  }
  context.pushBinding(binding);
}

function appendRubyImplicitBinding(
  context: LanguageSpecificImportContext,
  { from, resolved, rubyLoadForm }: ImplicitImportBindingArgs,
): void {
  context.pushBinding({ kind: "star", from, resolved, ...(rubyLoadForm ? { rubyLoadForm } : {}) });
}

function swiftModuleLocalRange(
  source: string | undefined,
  statementStartIndex: number | undefined,
  statementText: string,
  name: string,
): Range | undefined {
  if (!source || statementStartIndex === undefined || !name) return undefined;
  const masked = maskImportBindingTrivia(statementText, "swift");
  let found = -1;
  let searchFrom = 0;
  for (;;) {
    const index = masked.indexOf(name, searchFrom);
    if (index < 0) break;
    const before = index === 0 ? "" : masked[index - 1]!;
    const after = masked[index + name.length] ?? "";
    const boundary = /[^\p{L}\p{N}_]/u;
    if ((index === 0 || boundary.test(before)) && (after === "" || boundary.test(after))) found = index;
    searchFrom = index + name.length;
  }
  if (found < 0) return undefined;
  const startIndex = statementStartIndex + found;
  return sourceRangeFromOffsets(collectLineStartOffsets(source), startIndex, startIndex + name.length);
}

function appendSwiftImplicitBinding(
  context: LanguageSpecificImportContext,
  { from, resolved, typeOnly, stmtText, stmtStartIndex, source }: ImplicitImportBindingArgs,
): void {
  const parts = from.split(".");
  const last = parts[parts.length - 1];
  if (!last) return;
  if (parts.length === 1) {
    // The module name keeps its source range so `import Utils` stays an explicit namespace
    // binding. The companion star import has no range and remains the expansion source.
    const localRange = swiftModuleLocalRange(source, stmtStartIndex, stmtText, last);
    context.pushBinding({
      kind: "namespace",
      localNS: last,
      from,
      resolved,
      typeOnly,
      ...(localRange ? { localRange } : {}),
    });
    context.pushBinding({ kind: "star", from, resolved, typeOnly });
  } else {
    pushNamedImplicitBinding(
      context,
      { kind: "named", local: last, imported: last, from, resolved, typeOnly },
      stmtText,
      stmtStartIndex,
      source,
    );
  }
}

function appendZigImplicitBinding(
  context: LanguageSpecificImportContext,
  { from, resolved, typeOnly, alias, localRange }: ImplicitImportBindingArgs,
): void {
  if (!alias) return;
  context.pushBinding({
    kind: "namespace",
    localNS: alias,
    from,
    resolved,
    typeOnly,
    ...(localRange ? { localRange } : {}),
  });
}

function appendIncludeStarImplicitBinding(
  context: LanguageSpecificImportContext,
  { from, resolved, typeOnly, includeForm }: ImplicitImportBindingArgs,
): void {
  context.pushBinding({
    kind: "star",
    from,
    resolved,
    typeOnly,
    ...(includeForm ? { includeForm } : {}),
  });
}

const RUST_ENGINE = "The Rust engine reads this language; `engine/text.ts` gives the imports of a single file.";
const STYLESHEET_OMITTED = "Style language; import bindings are graph-only stylesheet specifiers, not this registry.";
const INCLUDE_STATEMENT_OMITTED =
  "C/C++ #include bindings are implicit star imports from native captures; there is no statement parser override.";

export const IMPORT_BINDING_ROWS: Record<string, ImportBindingRow> = {
  adoc: { omittedReason: "AsciiDoc document format; embedded code blocks parse as their own language." },
  astro: { omittedReason: "Astro document format; scripts parse as js/ts and templates as html." },
  c: {
    appendImplicit: appendIncludeStarImplicitBinding,
    statementOmittedReason: INCLUDE_STATEMENT_OMITTED,
  },
  cpp: {
    appendImplicit: appendIncludeStarImplicitBinding,
    statementOmittedReason: INCLUDE_STATEMENT_OMITTED,
  },
  css: {
    statementOmittedReason: STYLESHEET_OMITTED,
    implicitOmittedReason: STYLESHEET_OMITTED,
    fallbackBindingsFromSpecifiers: true,
  },
  csharp: { omittedReason: RUST_ENGINE },
  go: { omittedReason: RUST_ENGINE },
  "dotnet-markup": { omittedReason: "Razor and XAML document format; nothing parses the C# in it." },
  "terraform-values": { omittedReason: "Terraform variable values; nothing parses them." },
  hbs: { omittedReason: "Handlebars document format; embedded scripts parse as their own language." },
  html: {
    statementOmittedReason: "Document imports come from graph specifiers, not statement overrides.",
    implicitOmittedReason: "Document imports come from graph specifiers, not native binding captures.",
    fallbackBindingsFromSpecifiers: true,
  },
  java: { omittedReason: RUST_ENGINE },
  js: { omittedReason: RUST_ENGINE },
  kotlin: { omittedReason: RUST_ENGINE },
  less: {
    statementOmittedReason: STYLESHEET_OMITTED,
    implicitOmittedReason: STYLESHEET_OMITTED,
    fallbackBindingsFromSpecifiers: true,
  },
  markdown: { omittedReason: "Document format; fenced code blocks parse as their own language." },
  mdx: { omittedReason: "MDX document format; scripts parse as js/ts and templates as html." },
  php: {
    appendImplicitFiles: appendPhpComposerImplicitImports,
    applyStatement: applyPhpStatementOverride,
    maskTrivia: "use-keyword",
    implicitOmittedReason: "PHP use and include statements are fully handled by the statement override.",
  },
  python: { omittedReason: RUST_ENGINE },
  rst: { omittedReason: "reStructuredText document format; embedded code blocks parse as their own language." },
  ruby: {
    appendImplicit: appendRubyImplicitBinding,
    statementOmittedReason:
      "Ruby require/load/autoload bindings are implicit star imports from native captures; there is no statement parser override.",
  },
  rust: { omittedReason: RUST_ENGINE },
  scss: {
    statementOmittedReason: STYLESHEET_OMITTED,
    implicitOmittedReason: STYLESHEET_OMITTED,
    fallbackBindingsFromSpecifiers: true,
  },
  sql: { omittedReason: "Data language; no import-statement or implicit-binding dispatch." },
  terraform: {
    omittedReason: "A module call binds no local names; `module.<name>` resolves in src/languages/terraform/.",
  },
  svelte: { omittedReason: "Svelte component format; script blocks parse as js/ts and templates as html." },
  swift: {
    appendImplicit: appendSwiftImplicitBinding,
    statementOmittedReason:
      "Swift import bindings are implicit namespace/star (or named) mappings from native captures; there is no statement parser override.",
  },
  ts: { omittedReason: RUST_ENGINE },
  tsx: { omittedReason: RUST_ENGINE },
  vue: { omittedReason: "Vue component format; script blocks parse as js/ts and templates as html." },
  zig: {
    appendImplicit: appendZigImplicitBinding,
    statementOmittedReason:
      "Zig @import bindings are implicit namespace mappings from the captured alias; there is no statement parser override.",
  },
};
