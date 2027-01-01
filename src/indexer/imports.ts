import { prepareSourceInput } from "../languages/file-prep.js";
import { loadNearestTsconfigFor, type MatchPathFn } from "../util/resolution.js";
import { resolveSpecifierTargets } from "../util/resolution/specifier-targets.js";
import { loadWorkspaceConfig, type WorkspaceConfig } from "../util/workspace.js";
import type { LogLevel } from "../logging.js";
import { errorMessage } from "../util/errors.js";
import { recordNativeExecutionOutcome } from "../native/native-backend-report.js";
import type { BuildReport } from "./types.js";
import type { ParsedFileContext } from "./parse-context.js";
import { collectModuleSpecifiersFromSource } from "../graphs/specifiers.js";
import type { GraphBuildOptions } from "../graphs/types.js";
import type { LanguageExtensionMap } from "../languages.js";
import { isGraphOnlyLanguage } from "../document-links.js";
import {
  assertNativeRequiredAvailable,
  getNativeQueryExecution,
  isNativeRequiredUnavailableError,
} from "../native/tree-sitter-native.js";
import type { NativeQueryExecution, NativeQueryResults } from "../native/tree-sitter-native.js";
import type { SyntaxTreeLike } from "../languages/types.js";
import { IMPORT_BINDING_ROWS } from "./imports/import-binding-tables.js";
import type {
  ImportDegradedHook,
  ImportResolver,
  ImportResolverOptions,
  ResolvedImportTarget,
} from "./imports/context.js";
import { attributeNamedBindingRanges, maskImportBindingTrivia } from "./imports/binding-ranges.js";
import { collectGraphOnlyImports } from "./imports/graph-only.js";
import {
  applyStatementImportOverride,
  createStatementImportOverrideState,
  finalizeLanguageSpecificImports,
} from "./imports/language-specific.js";
import { collectNativeCaptureImportBindings } from "./imports/native-captures.js";
import type { LanguageSupport } from "../languages.js";
import type { ImportBinding } from "./types.js";
import { IMPORT_RESOLUTION_ROWS } from "./import-resolution-tables.js";
import { specifierTargetPolicyFor } from "../util/resolution/language-specifiers.js";
import { specifierExtractionPolicyFor } from "../graphs/specifiers/language-specifiers.js";

/** Inputs of a file's import resolver: everything that decides where an import specifier resolves. */
export type ImportResolutionOptions = {
  graphOptions?: GraphBuildOptions;
  logLevel?: LogLevel;
  languageExtensions?: LanguageExtensionMap;
  workspaceConfig?: WorkspaceConfig;
  report?: BuildReport;
  matchPath?: MatchPathFn;
  parsedFiles?: ReadonlyMap<string, ParsedFileContext>;
};

/** Resolves the imports of one file, each distinct request once. */
export type FileImportResolver = {
  resolve: ImportResolver;
  /** Every file of each Java or Kotlin package wildcard the resolver matched, by import source. */
  readonly jvmPackageFiles: ReadonlyMap<string, string[]>;
};

/** Identity of one resolution request: requests with the same key resolve once per file, to the same target. */
export function importResolutionKey(
  from: string,
  phpImportType?: "class" | "function" | "const",
  resolverOpts?: ImportResolverOptions,
): string {
  return `${from}\0${phpImportType ?? ""}\0${resolverOpts?.resolutionKind ?? ""}\0${resolverOpts?.includeForm ?? ""}\0${resolverOpts?.rubyLoadForm ?? ""}\0${resolverOpts?.jvmPackageWildcard ? "package" : "symbol"}\0${resolverOpts?.pathAttribute ?? ""}\0${resolverOpts?.statementStartIndex ?? ""}`;
}

/**
 * The import resolver of one file. `collectImportsForFile` resolves through it while it extracts, and
 * `finishModuleRecord` resolves the requests a module record deferred through it, so both resolve alike.
 */
export async function createFileImportResolver(
  file: string,
  projectRoot: string,
  languageId: string,
  opts?: ImportResolutionOptions,
): Promise<FileImportResolver> {
  let matchPath = opts?.matchPath;
  if (IMPORT_RESOLUTION_ROWS[languageId]?.resolutionConfig && !matchPath) {
    ({ matchPath } = await loadNearestTsconfigFor(file, projectRoot, opts?.logLevel));
  }
  const workspaceConfig = opts?.workspaceConfig ?? (await loadWorkspaceConfig(projectRoot));
  const resolvedImportCache = new Map<string, Promise<ResolvedImportTarget>>();
  const jvmPackageFiles = new Map<string, string[]>();
  const targetPolicy = specifierTargetPolicyFor(languageId);
  const resolve: ImportResolver = async (from, phpImportType, resolverOpts) => {
    const resolutionKind = resolverOpts?.resolutionKind;
    const includeForm = resolverOpts?.includeForm;
    const rubyLoadForm = resolverOpts?.rubyLoadForm;
    const cacheKey = importResolutionKey(from, phpImportType, resolverOpts);
    const cached = resolvedImportCache.get(cacheKey);
    if (cached) return await cached;
    const resolutionHints = opts?.graphOptions?.resolutionHints;
    const resolved = (async (): Promise<ResolvedImportTarget> => {
      const result = await resolveSpecifierTargets(
        file,
        from,
        languageId,
        {
          projectRoot,
          ...(matchPath ? { matchPath } : {}),
          ...(workspaceConfig ? { workspaceConfig } : {}),
          resolveNodeModules: !!opts?.graphOptions?.resolveNodeModules,
          ...(resolutionHints ? { resolutionHints } : {}),
          ...(opts?.languageExtensions ? { languageExtensions: opts.languageExtensions } : {}),
          ...(opts?.parsedFiles ? { parsedFiles: opts.parsedFiles } : {}),
          ...(opts?.report ? { report: opts.report } : {}),
          ...(resolverOpts?.jvmPackageWildcard ? { jvmPackageWildcard: true } : {}),
          ...(phpImportType ? { phpImportType } : {}),
          ...(resolutionKind ? { resolutionKind } : {}),
          ...(includeForm ? { includeForm } : {}),
          ...(rubyLoadForm ? { rubyLoadForm } : {}),
          ...(resolverOpts?.pathAttribute ? { pathAttribute: resolverOpts.pathAttribute } : {}),
          ...(resolverOpts?.statementStartIndex !== undefined
            ? { statementStartIndex: resolverOpts.statementStartIndex }
            : {}),
        },
        targetPolicy,
      );
      const resolvedFile = result.files[0];
      if (result.files.length === 1 && resolvedFile) return resolvedFile.replace(/\\/g, "/");
      return { external: result.externalName };
    })();
    resolvedImportCache.set(cacheKey, resolved);
    return await resolved;
  };
  return { resolve, jvmPackageFiles };
}

export async function collectImportsForFile(
  file: string,
  projectRoot: string,
  opts?: {
    source?: string;
    sup?: LanguageSupport;
    nativeQueries?: NativeQueryResults | null;
    tree?: SyntaxTreeLike | null;
    graphOptions?: GraphBuildOptions;
    logLevel?: LogLevel;
    languageExtensions?: LanguageExtensionMap;
    workspaceConfig?: WorkspaceConfig;
    report?: BuildReport;
    matchPath?: MatchPathFn;
    parsedFiles?: ReadonlyMap<string, ParsedFileContext>;
    /**
     * Called each time extraction fails and leaves this source's imports incomplete: native fell back for the source, a
     * C# syntax tree could not be built, reading the native captures threw, or (`"lookup"`) a C# alias or static using,
     * or a Java or Kotlin import (named, static, or wildcard), could not prove its target because the lookup over other
     * project files could not read one of them. `report` records the failure for this build only, so a caller that
     * keeps the imports, such as a module that a later build reuses from a cache, keeps the failure with them. A
     * `"lookup"` failure belongs to files outside this source, which can read again without this source changing, so
     * that caller should retry the source instead of reusing it.
     */
    onDegraded?: ImportDegradedHook;
  },
): Promise<ImportBinding[]> {
  let source = opts?.source;
  let sup = opts?.sup;

  if (!source || !sup) {
    const prep = await prepareSourceInput(
      file,
      source !== undefined
        ? { source, languageExtensions: opts?.languageExtensions }
        : { languageExtensions: opts?.languageExtensions },
    );
    source = prep.source;
    sup = prep.sup;
  }

  const resolvedSource = source;
  const resolvedSup = sup;

  if (isGraphOnlyLanguage(resolvedSup.id)) {
    return await collectGraphOnlyImports({
      file,
      projectRoot,
      source: resolvedSource,
      languageId: resolvedSup.id,
      ...(opts?.graphOptions ? { graphOptions: opts.graphOptions } : {}),
      ...(opts?.logLevel ? { logLevel: opts.logLevel } : {}),
    });
  }

  const imports: ImportBinding[] = [];
  assertNativeRequiredAvailable();
  const bindingRow = IMPORT_BINDING_ROWS[resolvedSup.id];
  const packageSyntax = IMPORT_RESOLUTION_ROWS[resolvedSup.id]?.packageSyntax;
  let nativeExecution: NativeQueryExecution | null = null;
  let resolvedNativeQueries: NativeQueryResults | null = opts?.nativeQueries ?? null;
  if (opts?.nativeQueries === undefined) {
    nativeExecution = getNativeQueryExecution(resolvedSource, resolvedSup);
    resolvedNativeQueries = nativeExecution.results;
  }
  if (nativeExecution?.fallbackReason) {
    recordNativeExecutionOutcome(opts?.report, {
      file: file.replace(/\\/g, "/"),
      support: resolvedSup,
      results: null,
      fallbackReason: nativeExecution.fallbackReason,
      ...(nativeExecution.error ? { error: nativeExecution.error } : {}),
    });
    opts?.onDegraded?.();
  }
  if (!resolvedNativeQueries) return imports;

  const resolver = await createFileImportResolver(file, projectRoot, resolvedSup.id, opts);
  const resolveFrom = resolver.resolve;

  const resolutionKind = specifierExtractionPolicyFor(resolvedSup.id).collect?.resolutionKind;
  const languageContext = {
    file,
    projectRoot,
    source: resolvedSource,
    languageId: resolvedSup.id,
    ...(opts?.parsedFiles ? { parsedFiles: opts.parsedFiles } : {}),
    ...(opts?.languageExtensions ? { languageExtensions: opts.languageExtensions } : {}),
    ...(opts?.onDegraded ? { onDegraded: opts.onDegraded } : {}),
    ...(opts?.report ? { report: opts.report } : {}),
    resolveFrom: (from: string, phpImportType?: "class" | "function" | "const", resolverOpts?: ImportResolverOptions) =>
      resolveFrom(from, phpImportType, {
        ...(resolutionKind ? { resolutionKind } : {}),
        ...resolverOpts,
      }),
    pushBinding: (binding: ImportBinding) => imports.push(binding),
    getBindings: () => imports,
  };
  const statementOverrideState = createStatementImportOverrideState();

  const finalizeImports = async (): Promise<void> => {
    await finalizeLanguageSpecificImports(languageContext);
    for (const binding of imports) {
      if (binding.kind !== "star" || typeof binding.resolved !== "string") continue;
      if (binding.jvmStaticWildcardName && packageSyntax?.importKind === "type") {
      }
    }
  };

  const applyStatementOverride = async (
    stmtText: string,
    typeOnly: boolean,
    statementStartIndex?: number,
  ): Promise<boolean> => {
    const bindingCountBefore = imports.length;
    const handled = await applyStatementImportOverride(
      languageContext,
      statementOverrideState,
      stmtText,
      typeOnly,
      statementStartIndex,
    );
    if (handled && statementStartIndex !== undefined) {
      attributeNamedBindingRanges({
        bindings: imports,
        fromIndex: bindingCountBefore,
        text: maskImportBindingTrivia(stmtText, resolvedSup.id),
        textStartIndex: statementStartIndex,
        source: resolvedSource,
      });
    }
    return handled;
  };

  if (resolvedNativeQueries) {
    try {
      if (resolvedNativeQueries) {
        await collectNativeCaptureImportBindings(
          {
            source: resolvedSource,
            languageId: resolvedSup.id,
            isTypeOnly: (stmtText) => resolvedSup.isTypeOnly(stmtText),
            resolveFrom,
            pushBinding: (binding) => imports.push(binding),
            languageContext,
            applyStatementOverride,
          },
          resolvedNativeQueries.importBindings,
        );
      }
      await finalizeImports();
      if (imports.length || !bindingRow?.fallbackBindingsFromSpecifiers) return imports;
    } catch (error) {
      if (isNativeRequiredUnavailableError(error)) throw error;
      recordNativeExecutionOutcome(opts?.report, {
        file: file.replace(/\\/g, "/"),
        support: resolvedSup,
        results: null,
        fallbackReason: "queryFailure",
        error: errorMessage(error),
      });
      opts?.onDegraded?.();
      return [];
    }
  }

  if (!imports.length && bindingRow?.fallbackBindingsFromSpecifiers) {
    const specifiers = collectModuleSpecifiersFromSource(resolvedSup, resolvedSource, {
      file,
      nativeQueries: resolvedNativeQueries,
      ...(opts?.logLevel ? { logLevel: opts.logLevel } : {}),
    });
    for (const specifier of specifiers) {
      imports.push({
        kind: "star",
        from: specifier.spec,
        resolved: await resolveFrom(
          specifier.spec,
          undefined,
          specifier.resolutionKind ? { resolutionKind: specifier.resolutionKind } : undefined,
        ),
        ...(specifier.typeOnly ? { typeOnly: true } : {}),
      });
    }
  }
  return imports;
}
