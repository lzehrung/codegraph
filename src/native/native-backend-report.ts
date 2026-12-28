import type { LanguageSupport } from "../languages.js";
import {
  getNativeTreeSitterLoadError,
  getNativeTreeSitterSupportedLanguageIds,
  getNativeQueryMetadataForSupport,
  isNativeTreeSitterAvailable,
} from "./tree-sitter-native.js";
import type {
  BackendReport,
  BuildReport,
  NativeBackendFallbackReason,
  NativeBackendLanguageReport,
  ParserBackendDegradationReport,
} from "../indexer/types.js";
import { compareStrings, stringifyUnknown } from "../util/strings.js";
import { fileIdentityKey } from "../util/paths.js";

const parserDegradedFilesByReport = new WeakMap<BuildReport, Set<string>>();

export type NativeBackendOutcome = {
  usedNative: boolean;
  support?: LanguageSupport;
  file?: string;
  languageId?: string;
  fallbackReason?: NativeBackendFallbackReason;
  error?: string;
};

export type NativeExecutionOutcome = {
  support?: LanguageSupport;
  file?: string;
  languageId?: string;
  results?: unknown;
  fallbackReason?: NativeBackendFallbackReason;
  error?: string;
};

function stringifyNativeLoadError(error: unknown): string | undefined {
  if (!error) return undefined;
  if (error instanceof Error) return error.message;
  return stringifyUnknown(error);
}

export function initNativeBackendReport(report: BuildReport | undefined): BackendReport | undefined {
  if (!report) return undefined;
  if (!report.backend) {
    const loadError = stringifyNativeLoadError(getNativeTreeSitterLoadError());
    report.backend = {
      native: {
        available: isNativeTreeSitterAvailable(),
        enabled: false,
        supportedLanguageIds: getNativeTreeSitterSupportedLanguageIds(),
        filesUsed: 0,
        filesFellBack: 0,
        fallbackReasons: {
          unavailable: 0,
          unsupportedLanguage: 0,
          queryFailure: 0,
          sourceTooLarge: 0,
        },
        byLanguage: {},
        errors: [],
      },
    };
    if (loadError) {
      report.backend.native.loadError = loadError;
    }
  }
  return report.backend;
}

/** Files finish in any order, and two builds of one project have to report the same. */
function withLanguage<T>(byLanguage: Record<string, T>, languageId: string, entry: T): Record<string, T> {
  const entries = [...Object.entries(byLanguage), [languageId, entry] as const];
  return Object.fromEntries(entries.sort(([left], [right]) => compareStrings(left, right)));
}

function getOrCreateNativeLanguageReport(
  backend: BackendReport,
  support: LanguageSupport,
): NativeBackendLanguageReport {
  const existing = backend.native.byLanguage[support.id];
  if (existing) {
    return existing;
  }
  const metadata = getNativeQueryMetadataForSupport(support);
  const created: NativeBackendLanguageReport = {
    filesSeen: 0,
    filesUsed: 0,
    filesFellBack: 0,
    fallbackReasons: {
      unavailable: 0,
      unsupportedLanguage: 0,
      queryFailure: 0,
      sourceTooLarge: 0,
    },
    ...(metadata.normalizedQueryKinds.length ? { normalizedQueryKinds: [...metadata.normalizedQueryKinds] } : {}),
    ...(metadata.skippedQueryKinds.length ? { skippedQueryKinds: [...metadata.skippedQueryKinds] } : {}),
  };
  backend.native.byLanguage = withLanguage(backend.native.byLanguage, support.id, created);
  return created;
}

export function recordNativeBackendOutcome(report: BuildReport | undefined, outcome: NativeBackendOutcome): void {
  const backend = initNativeBackendReport(report);
  if (!backend) return;
  const resolvedLanguageId = outcome.languageId ?? outcome.support?.id;
  if (outcome.support) {
    const languageReport = getOrCreateNativeLanguageReport(backend, outcome.support);
    languageReport.filesSeen += 1;
    if (outcome.usedNative) {
      languageReport.filesUsed += 1;
    } else if (outcome.fallbackReason) {
      languageReport.filesFellBack += 1;
      languageReport.fallbackReasons[outcome.fallbackReason] += 1;
    }
  }
  if (outcome.usedNative) {
    backend.native.enabled = true;
    backend.native.filesUsed += 1;
    return;
  }
  if (!outcome.fallbackReason) return;
  backend.native.filesFellBack += 1;
  backend.native.fallbackReasons[outcome.fallbackReason] += 1;
  if (outcome.error && outcome.file && resolvedLanguageId && backend.native.errors.length < 20) {
    backend.native.errors.push({
      file: outcome.file,
      languageId: resolvedLanguageId,
      reason: outcome.fallbackReason,
      message: outcome.error,
    });
  }
}

export function recordNativeExecutionOutcome(report: BuildReport | undefined, outcome: NativeExecutionOutcome): void {
  recordNativeBackendOutcome(report, {
    usedNative: outcome.results !== null && outcome.results !== undefined,
    ...(outcome.support ? { support: outcome.support } : {}),
    ...(outcome.file ? { file: outcome.file } : {}),
    ...(outcome.languageId ? { languageId: outcome.languageId } : {}),
    ...(outcome.fallbackReason ? { fallbackReason: outcome.fallbackReason } : {}),
    ...(outcome.error ? { error: outcome.error } : {}),
  });
}

export function recordParserBackendDegradation(
  report: BuildReport | undefined,
  entry: ParserBackendDegradationReport["files"][number],
): void {
  const backend = initNativeBackendReport(report);
  if (!backend || !report) return;

  let degradedFiles = parserDegradedFilesByReport.get(report);
  if (!degradedFiles) {
    degradedFiles = new Set();
    parserDegradedFilesByReport.set(report, degradedFiles);
  }
  const key = entry.languageId + "\0" + fileIdentityKey(entry.file);
  if (degradedFiles.has(key)) return;
  degradedFiles.add(key);

  backend.parser ??= { total: 0, byLanguage: {}, files: [] };
  const parserReport = backend.parser;
  parserReport.total += 1;
  const { [entry.languageId]: count = 0 } = parserReport.byLanguage;
  if (count) parserReport.byLanguage[entry.languageId] = count + 1;
  else parserReport.byLanguage = withLanguage(parserReport.byLanguage, entry.languageId, 1);
  if (parserReport.files.length >= 20) return;
  parserReport.files.push(entry);
}
