import {
  parsePhpImportStatement,
  parseRustImportStatements,
  type ParsedRustImportStatement,
} from "../../languages/import-statement-parsers.js";
import type { SyntaxNodeLike, SyntaxTreeLike } from "../../languages/types.js";
import {
  collectCsharpImportDirectives,
  csharpExternAlias,
  csharpUsingDirective,
  type CsharpUsingDirective,
} from "../../util/csharp-tree.js";
import { collectJvmImportDirectives, type JvmImportDirective } from "../../util/jvm-tree.js";
import { isJvmLanguage } from "../../util/syntax-tree.js";
import { toRange } from "../../util/ast.js";
import { normalizeCsharpIdentifier, normalizeCsharpQualifiedName } from "../../util/identifiers.js";
import { isRustCfgTestStatement } from "../../util/rust-test-modules.js";
import { resolveCsharpDottedTypeImportPath, resolveCsharpNamespaceImportPaths } from "../../util/resolution/csharp.js";
import { lookupJvmImport } from "../../util/resolution/jvm.js";
import {
  extractRustModPathAttribute,
  isRustSuperSpecifier,
  rustItemKeywordIndex,
  rustLeadingAttributesIncludeCfgTest,
} from "../../util/resolution/rust.js";
import { collectLineStartOffsets } from "../../util/lines.js";
import { attributeNamedBindingRanges, maskImportBindingTrivia, sourceRangeFromOffsets } from "./binding-ranges.js";
import type { Range } from "../../types.js";
import type { CFamilyIncludeForm, RubyLoadForm } from "../../util/specifiers.js";
import type { ImportBinding } from "../types.js";
import type { LanguageSpecificImportContext, ResolvedImportTarget } from "./context.js";
import type { CsharpProjectUsing } from "../../util/csharp-project-usings.js";
import { normalizeGoImports } from "./go-imports.js";
import { appendPhpComposerImplicitImports } from "./php-imports.js";
import { collectPythonImportsFromNativeMatches } from "./python.js";
import { needsValueRequireSupplement } from "./js-text-imports.js";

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
  normalizeBindings?: (context: LanguageSpecificImportContext) => void;
  appendImplicitFiles?: (context: LanguageSpecificImportContext) => Promise<void>;
  captureBindings?: typeof collectPythonImportsFromNativeMatches;
  treeBindings?: (context: LanguageSpecificImportContext, tree: SyntaxTreeLike) => Promise<void>;
  needsValueRequireSupplement?: (source: string) => boolean;
  fallbackBindingsFromSpecifiers?: true;
  /** Present only with `applyStatement`. */
  maskTrivia?: StatementTriviaMask;
  /**
   * Include the statement start offset in the override de-dupe key (Rust). Required when the
   * same statement text can appear in several scopes and each must keep its own range.
   */
  statementKeyUsesOffset?: true;
  /** Reduced-mode text bindings re-run even when native already produced some (Rust). */
  rescanTextBindings?: true;
  /** Why the language declares no statement override. */
  statementOmittedReason?: string;
  /** Why the language declares no implicit mapper. */
  implicitOmittedReason?: string;
};

function csharpNodeRange(node: SyntaxNodeLike, source: string, lineStarts: number[]): Range {
  let startIndex = node.startIndex;
  if (startIndex && source[startIndex - 1] === "@") startIndex -= 1;
  return sourceRangeFromOffsets(lineStarts, startIndex, node.endIndex);
}
function csharpAliasTargetLeaf(node: SyntaxNodeLike): SyntaxNodeLike | null {
  if (node.type === "identifier" || node.type === "predefined_type") return node;
  // A generic name is its identifier followed by type arguments; only the identifier names the target.
  if (node.type === "generic_name") return node.namedChildren.find((child) => child.type === "identifier") ?? null;
  if (node.type === "qualified_name" || node.type === "alias_qualified_name") {
    const name = node.childForFieldName("name");
    if (name) return csharpAliasTargetLeaf(name);
  }
  for (let index = node.namedChildren.length - 1; index >= 0; index -= 1) {
    const leaf = csharpAliasTargetLeaf(node.namedChildren[index]!);
    if (leaf) return leaf;
  }
  return null;
}

function csharpGlobalUsing(parsed: CsharpUsingDirective): CsharpProjectUsing {
  return {
    from: parsed.value,
    isStatic: parsed.isStatic,
    ...(parsed.alias ? { alias: normalizeCsharpIdentifier(parsed.alias.text) } : {}),
  };
}

function pushCsharpOverride(
  context: LanguageSpecificImportContext,
  parsed: CsharpUsingDirective,
  directiveStartIndex: number,
  typeOnly: boolean,
  fromValue: string,
  resolved: ResolvedImportTarget,
  localRange?: Range,
  importedRange?: Range,
): void {
  if (parsed.alias) {
    const localStart = localRange?.start.index;
    const importedStart = importedRange?.start.index;
    const local =
      localStart === undefined ? parsed.alias.text : context.source.slice(localStart, parsed.alias.endIndex);
    const imported =
      importedStart === undefined ? parsed.leaf.text : context.source.slice(importedStart, parsed.leaf.endIndex);
    context.pushBinding({
      kind: "named",
      local,
      imported,
      from: fromValue,
      explicitAlias: true,
      ...(localRange ? { localRange } : {}),
      ...(importedRange ? { importedRange } : {}),
      resolved,
      typeOnly,
      ...(parsed.isGlobal ? { csharpGlobal: csharpGlobalUsing(parsed) } : {}),
    });
    return;
  }

  context.pushBinding({
    kind: "star",
    from: fromValue,
    resolved,
    typeOnly,
    csharpDirectiveStartIndex: directiveStartIndex,
    ...(parsed.isGlobal ? { csharpGlobal: csharpGlobalUsing(parsed) } : {}),
  });
}

/**
 * Binds one C# `using` or `extern alias` directive. The node comes from `collectCsharpImportDirectives`, so the
 * directive is never found again by its text or offset. C# has no type-only imports.
 */
export async function applyCsharpImportDirective(
  context: LanguageSpecificImportContext,
  directive: SyntaxNodeLike,
): Promise<void> {
  const typeOnly = false;

  const externAlias = csharpExternAlias(directive);
  if (externAlias) {
    // An extern alias names a compiler-provided assembly alias, so it remains unresolved and
    // does not produce a dependency edge: the graph query does not treat it as an import.
    context.pushBinding({ kind: "namespace", localNS: externAlias, from: externAlias });
    return;
  }

  const parsed = csharpUsingDirective(directive);
  if (!parsed) {
    const alias = directive.childForFieldName("name");
    if (alias?.type === "identifier") {
      const target = directive.namedChildren.find((child) => child !== alias && child.type !== "comment");
      if (target) {
        const leaf = csharpAliasTargetLeaf(target) ?? target;
        const unresolved: CsharpUsingDirective = {
          value: target.text,
          leaf,
          rawValue: target.text,
          alias,
          isStatic: false,
          isGlobal: false,
        };
        const lineStarts = collectLineStartOffsets(context.source);
        // The binding stays unresolved, so it cannot restore a target token it claims: only the alias
        // name is a binding token, and every name in the target remains an ordinary reference.
        pushCsharpOverride(
          context,
          unresolved,
          directive.startIndex,
          typeOnly,
          unresolved.value,
          { external: unresolved.value },
          csharpNodeRange(alias, context.source, lineStarts),
        );
      }
      return;
    }
    return;
  }
  const lineStarts = parsed.alias ? collectLineStartOffsets(context.source) : undefined;
  const localRange = parsed.alias && lineStarts ? csharpNodeRange(parsed.alias, context.source, lineStarts) : undefined;
  const importedRange =
    parsed.alias && lineStarts ? csharpNodeRange(parsed.leaf, context.source, lineStarts) : undefined;

  // Static imports bind to a declaring type only when exactly one file owns that type.
  if (parsed.isStatic) {
    const typeMatch = await resolveCsharpDottedTypeImportPath(
      context.projectRoot,
      parsed.value,
      context.file,
      context.languageExtensions,
      context.report,
      context.parsedFiles,
    );
    // `partial`: a C# file of the project could not be read, so it may declare the type too and the binding stays
    // external. The module records that, so a later build resolves it again once every file reads.
    if (typeMatch.status === "partial") context.onDegraded?.("lookup");
    const qualifiedType = normalizeCsharpQualifiedName(parsed.value).replace(/^global::/u, "");
    if (typeMatch.status === "found" && !typeMatch.parts) {
      context.pushBinding({
        kind: "star",
        from: parsed.value,
        resolved: typeMatch.file.replace(/\\/g, "/"),
        typeOnly,
        staticMembersOf: qualifiedType,
        csharpDirectiveStartIndex: directive.startIndex,
        ...(parsed.isGlobal ? { csharpGlobal: csharpGlobalUsing(parsed) } : {}),
      });
      return;
    }
    context.pushBinding({
      kind: "star",
      from: parsed.rawValue,
      resolved: { external: parsed.rawValue },
      typeOnly,
      csharpDirectiveStartIndex: directive.startIndex,
      ...(parsed.isGlobal ? { csharpGlobal: csharpGlobalUsing(parsed) } : {}),
    });
    return;
  }

  // A target declared as a namespace remains a namespace alias, even when written with alias
  // syntax. Ambiguous namespaces stay unresolved rather than claiming one declaring file.
  const namespaceTargets = await resolveCsharpNamespaceImportPaths(
    context.projectRoot,
    parsed.value,
    context.file,
    context.languageExtensions,
    context.report,
    context.parsedFiles,
  );
  if (parsed.alias && namespaceTargets.length) {
    context.pushBinding({
      kind: "namespace",
      localNS: normalizeCsharpIdentifier(parsed.alias.text),
      from: parsed.value,
      ...(namespaceTargets.length === 1 ? { resolved: namespaceTargets[0]!.replace(/\\/g, "/") } : {}),
      typeOnly,
      ...(localRange ? { localRange } : {}),
      ...(parsed.isGlobal ? { csharpGlobal: csharpGlobalUsing(parsed) } : {}),
    });
    return;
  }

  let fromValue = parsed.value;
  // A plain using names a namespace, which ordinary C# declares across many files. Bind it to a
  // representative declaring file; namespace-qualified export lookup reaches all files through
  // the compilation-unit relation. Path-like resolution applies only when no file declares it.
  let resolved: ResolvedImportTarget;
  if (parsed.alias) {
    resolved = await context.resolveFrom(fromValue);
  } else if (namespaceTargets.length) {
    resolved = namespaceTargets[0]!.replace(/\\/g, "/");
  } else {
    resolved = await context.resolveFrom(fromValue);
  }
  if (parsed.alias) {
    const fromParts = parsed.value.split(".");
    if (fromParts.length > 1) {
      const fallbackFrom = fromParts.slice(0, -1).join(".");
      if (fallbackFrom) {
        // A type alias names a type in a namespace. Resolve the type across every namespace file; any
        // result but one proven declaration stays external instead of selecting a path-like first match
        // or the namespace's file.
        const fallbackNamespaceTargets = await resolveCsharpNamespaceImportPaths(
          context.projectRoot,
          fallbackFrom,
          context.file,
          context.languageExtensions,
          context.report,
          context.parsedFiles,
        );
        const namespaceDeclared =
          fallbackNamespaceTargets.length > 1 ||
          (fallbackNamespaceTargets.length === 1 && typeof resolved !== "string");
        if (namespaceDeclared) {
          const typeMatch = await resolveCsharpDottedTypeImportPath(
            context.projectRoot,
            parsed.value,
            context.file,
            context.languageExtensions,
            context.report,
            context.parsedFiles,
          );
          // `partial` leaves the alias external and marks the module, as for a static using.
          if (typeMatch.status === "partial") context.onDegraded?.("lookup");
          if (typeMatch.status === "found") {
            fromValue = fallbackFrom;
            resolved = typeMatch.file;
          } else {
            fromValue = parsed.value;
            resolved = { external: parsed.value };
          }
        } else if (typeof resolved !== "string") {
          const fallbackResolved = await context.resolveFrom(fallbackFrom);
          if (typeof fallbackResolved === "string") {
            fromValue = fallbackFrom;
            resolved = fallbackResolved;
          }
        }
      }
    }
  }
  pushCsharpOverride(context, parsed, directive.startIndex, typeOnly, fromValue, resolved, localRange, importedRange);
}

/**
 * Binds one Java or Kotlin `import`. The directive comes from `collectJvmImportDirectives`, so its ranges are its
 * nodes' own and it is never found again by its text or offset. Neither language has type-only imports. Every form
 * resolves `directive.from`, the name its dependency edge resolves too: the type, the owner of a static member, or the
 * package or type of a wildcard.
 */
export async function applyJvmImportDirective(
  context: LanguageSpecificImportContext,
  { from, leaf, isStatic, wildcard, alias }: JvmImportDirective,
): Promise<void> {
  const packageWildcard = wildcard && !isStatic;
  const resolved = await context.resolveFrom(
    from,
    undefined,
    packageWildcard ? { jvmPackageWildcard: true } : undefined,
  );
  let jvmPackageIncomplete: boolean | undefined;
  // A file that was not read in full may declare what an import names, and a file whose package could not be read may
  // be one of a package's files. The module records that, so a later build resolves the import again once every file
  // reads. A resolved import names a file that proves it, except a package wildcard, which names every file of its
  // package.
  if (isJvmLanguage(context.languageId)) {
    const lookupOptions = { languageId: context.languageId, fromFile: context.file };
    let incomplete = false;
    if (packageWildcard) {
      const lookup = await lookupJvmImport(context.projectRoot, `${from}.*`, lookupOptions);
      incomplete = lookup.incomplete;
      if (lookup.packageKnown) jvmPackageIncomplete = incomplete;
    }
    if (!incomplete && typeof resolved !== "string") {
      incomplete = (await lookupJvmImport(context.projectRoot, from, lookupOptions)).incomplete;
    }
    if (incomplete) context.onDegraded?.("lookup");
  }
  const owner = from.slice(from.lastIndexOf(".") + 1);
  if (wildcard) {
    context.pushBinding({
      kind: "star",
      from,
      resolved,
      ...(isStatic ? { jvmStaticWildcardName: owner } : { jvmTypeWildcardName: owner }),
      ...(jvmPackageIncomplete !== undefined ? { jvmPackageIncomplete } : {}),
      typeOnly: false,
    });
    return;
  }
  const importedRange = toRange(leaf);
  context.pushBinding({
    kind: "named",
    local: alias?.text ?? leaf.text,
    imported: leaf.text,
    from,
    ...(isStatic ? { jvmStaticWildcardName: owner } : {}),
    ...(alias ? { explicitAlias: true } : {}),
    importedRange,
    localRange: alias ? toRange(alias) : importedRange,
    resolved,
    typeOnly: false,
  });
}

async function applyRustStatementOverride(
  context: LanguageSpecificImportContext,
  normalizedStmt: string,
  typeOnly: boolean,
  statementStartIndex?: number,
): Promise<boolean> {
  const at = statementStartIndex === undefined ? undefined : rustItemKeywordIndex(context.source, statementStartIndex);
  if (at !== undefined && rustLeadingAttributesIncludeCfgTest(context.source, at)) return true;
  const parsedList = parseRustImportStatements(normalizedStmt);
  if (!parsedList.length) return false;
  // A test module's file stays out of the index; its `use` declarations bind names in the test module alone.
  const declaresFile = /^(?:pub\b.*?\s)?mod\s/.test(normalizedStmt);
  if (declaresFile && isRustCfgTestStatement(context.source, normalizedStmt, at)) return true;
  const seen = new Set(context.getBindings().map(rustBindingKey));
  await pushParsedRustImports(context, parsedList, typeOnly, at, seen);
  return true;
}

async function resolveRustParsedFrom(
  context: LanguageSpecificImportContext,
  from: string,
  pathAttribute?: string,
  statementStartIndex?: number,
): Promise<ResolvedImportTarget> {
  // Only a `super` path and a `#[path]` directory depend on the module around the statement.
  const isPositioned = statementStartIndex !== undefined && (!!pathAttribute || isRustSuperSpecifier(from));
  return context.resolveFrom(from, undefined, {
    ...(pathAttribute ? { pathAttribute } : {}),
    ...(isPositioned ? { statementStartIndex } : {}),
  });
}

function rustBindingKey(binding: ImportBinding): string {
  const at = `${JSON.stringify(binding.resolved)}@${binding.rustStatementStartIndex}`;
  if (binding.kind === "named") return `named:${binding.local}:${binding.imported}:${binding.from}:${at}`;
  if (binding.kind === "namespace") return `namespace:${binding.localNS}:${binding.from}:${at}`;
  if (binding.kind === "star") return `star:${binding.from}:${at}`;
  return JSON.stringify(binding);
}

function buildRustBinding(
  parsed: ParsedRustImportStatement,
  resolved: ResolvedImportTarget,
  typeOnly: boolean,
): ImportBinding {
  if (parsed.kind === "member") {
    return {
      kind: "named",
      local: parsed.local,
      imported: parsed.imported,
      from: parsed.from,
      ...(parsed.explicitAlias ? { explicitAlias: true } : {}),
      resolved,
      typeOnly,
    };
  }
  if (parsed.kind === "module") {
    return { kind: "namespace", localNS: parsed.local, from: parsed.from, resolved, typeOnly };
  }
  return { kind: "star", from: parsed.from, resolved, typeOnly };
}

async function pushParsedRustImports(
  context: LanguageSpecificImportContext,
  parsedList: ReturnType<typeof parseRustImportStatements>,
  typeOnly: boolean,
  statementStartIndex: number | undefined,
  seen: Set<string>,
): Promise<void> {
  const statementPathAttribute = extractRustModPathAttribute(context.source, undefined, statementStartIndex);
  for (const parsed of parsedList) {
    const pathAttribute =
      parsed.kind === "module" && !parsed.isExternCrate ? (parsed.pathAttribute ?? statementPathAttribute) : undefined;
    const resolved = await resolveRustParsedFrom(context, parsed.from, pathAttribute, statementStartIndex);
    const binding = buildRustBinding(parsed, resolved, typeOnly);
    if (statementStartIndex !== undefined) binding.rustStatementStartIndex = statementStartIndex;
    const key = rustBindingKey(binding);
    if (seen.has(key)) continue;
    seen.add(key);
    context.pushBinding(binding);
  }
}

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

function appendGoImplicitBinding(
  context: LanguageSpecificImportContext,
  { from, resolved, alias }: ImplicitImportBindingArgs,
): void {
  if (alias === "_") return;
  if (alias === ".") {
    context.pushBinding({ kind: "star", from, resolved });
    return;
  }
  if (alias) {
    context.pushBinding({ kind: "namespace", localNS: alias, from, resolved });
    return;
  }
  const parts = from.replace(/"/g, "").split("/");
  const last = parts[parts.length - 1];
  if (last) context.pushBinding({ kind: "namespace", localNS: last, from, resolved });
}

function appendRustImplicitBinding(
  context: LanguageSpecificImportContext,
  { from, resolved, stmtText, stmtStartIndex, source }: ImplicitImportBindingArgs,
): void {
  if (stmtText.startsWith("mod ")) {
    context.pushBinding({ kind: "namespace", localNS: from, from, resolved });
  } else {
    const parts = from.split("::");
    const last = parts[parts.length - 1];
    if (!last) return;
    if (last === "*") {
      context.pushBinding({ kind: "star", from, resolved });
    } else {
      pushNamedImplicitBinding(
        context,
        { kind: "named", local: last, imported: last, from, resolved },
        stmtText,
        stmtStartIndex,
        source,
      );
    }
  }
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

async function appendCsharpTreeBindings(context: LanguageSpecificImportContext, tree: SyntaxTreeLike): Promise<void> {
  for (const directive of collectCsharpImportDirectives(tree)) await applyCsharpImportDirective(context, directive);
}

async function appendJvmTreeBindings(context: LanguageSpecificImportContext, tree: SyntaxTreeLike): Promise<void> {
  if (!isJvmLanguage(context.languageId)) return;
  const bound = new Set<string>();
  for (const directive of collectJvmImportDirectives(tree, context.languageId)) {
    if (bound.has(directive.statement.text)) continue;
    bound.add(directive.statement.text);
    await applyJvmImportDirective(context, directive);
  }
}

const ECMASCRIPT_STATEMENT_OMITTED =
  "ECMAScript import bindings come from native captures and the JS text fallback, not a statement parser override.";
const ECMASCRIPT_IMPLICIT_OMITTED =
  "ECMAScript named/default/namespace/star bindings are emitted from native captures; implicit mapping is unused.";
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
  csharp: {
    treeBindings: appendCsharpTreeBindings,
    statementOmittedReason:
      "C# using directives are bound from syntax-tree nodes by applyCsharpImportDirective, not from statement text.",
    implicitOmittedReason: "C# using directives are bound from syntax-tree nodes; no native capture is mapped.",
  },
  go: {
    normalizeBindings: normalizeGoImports,
    appendImplicit: appendGoImplicitBinding,
    statementOmittedReason:
      "Go import bindings come from native captures plus implicit alias/blank/dot mapping; there is no statement parser override.",
  },
  "dotnet-markup": { omittedReason: "Razor and XAML document format; nothing parses the C# in it." },
  hbs: { omittedReason: "Handlebars document format; embedded scripts parse as their own language." },
  html: {
    statementOmittedReason: "Document imports come from graph specifiers, not statement overrides.",
    implicitOmittedReason: "Document imports come from graph specifiers, not native binding captures.",
    fallbackBindingsFromSpecifiers: true,
  },
  java: {
    treeBindings: appendJvmTreeBindings,
    statementOmittedReason:
      "Java imports are bound from syntax-tree nodes by applyJvmImportDirective, not from statement text.",
    implicitOmittedReason: "Java imports are bound from syntax-tree nodes; no native capture is mapped.",
  },
  js: {
    statementOmittedReason: ECMASCRIPT_STATEMENT_OMITTED,
    implicitOmittedReason: ECMASCRIPT_IMPLICIT_OMITTED,
  },
  kotlin: {
    treeBindings: appendJvmTreeBindings,
    statementOmittedReason:
      "Kotlin imports are bound from syntax-tree nodes by applyJvmImportDirective, not from statement text.",
    implicitOmittedReason: "Kotlin imports are bound from syntax-tree nodes; no native capture is mapped.",
  },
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
  python: {
    captureBindings: collectPythonImportsFromNativeMatches,
    statementOmittedReason: "Python import bindings are collected in python.ts, not through statement overrides.",
    implicitOmittedReason: "Python import bindings are collected in python.ts, not through implicit mapping.",
  },
  rst: { omittedReason: "reStructuredText document format; embedded code blocks parse as their own language." },
  ruby: {
    appendImplicit: appendRubyImplicitBinding,
    statementOmittedReason:
      "Ruby require/load/autoload bindings are implicit star imports from native captures; there is no statement parser override.",
  },
  rust: {
    applyStatement: applyRustStatementOverride,
    appendImplicit: appendRustImplicitBinding,
    maskTrivia: false,
    statementKeyUsesOffset: true,
    rescanTextBindings: true,
  },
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
  ts: {
    needsValueRequireSupplement,
    statementOmittedReason: ECMASCRIPT_STATEMENT_OMITTED,
    implicitOmittedReason: ECMASCRIPT_IMPLICIT_OMITTED,
  },
  tsx: {
    needsValueRequireSupplement,
    statementOmittedReason: ECMASCRIPT_STATEMENT_OMITTED,
    implicitOmittedReason: ECMASCRIPT_IMPLICIT_OMITTED,
  },
  vue: { omittedReason: "Vue component format; script blocks parse as js/ts and templates as html." },
  zig: {
    appendImplicit: appendZigImplicitBinding,
    statementOmittedReason:
      "Zig @import bindings are implicit namespace mappings from the captured alias; there is no statement parser override.",
  },
};
