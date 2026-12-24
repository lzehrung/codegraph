import type { LanguageSupport } from "../languages.js";
import { errorMessage } from "../util/errors.js";
import type {
  CompactImportsExecution,
  NativeBindingState,
  NativeQueryExecution,
  NativeDuplicateTokens,
  NativeExtractionExecution,
  NativeQueryResults,
  NativeQueryScope,
  NativeSingleQueryExecution,
  NativeSyntaxTreeExecution,
} from "./contracts.js";
import { getNativeQuerySetId, normalizeNativeQueryForSupport } from "./queries.js";
import { assertNativeRequiredAvailable, loadBinding } from "./runtime.js";
import {
  isColumnarSyntaxTree,
  nativeShapeMismatchMessage,
  REQUIRED_NATIVE_EXTRACTION_VERSION,
  takeSyntaxTree,
} from "./tree-shape.js";

export function isNativeDuplicateTokenizationAvailable(): boolean {
  const state = loadBinding();
  assertNativeRequiredAvailable(state);
  return typeof state.binding.tokenizeDuplicateSource === "function";
}

export function getNativeDuplicateTokens(source: string): NativeDuplicateTokens | null {
  const state = loadBinding();
  assertNativeRequiredAvailable(state);
  if (!state.binding.tokenizeDuplicateSource) return null;
  try {
    return state.binding.tokenizeDuplicateSource(source);
  } catch {
    return null;
  }
}
export function runNativeLanguageQueries(source: string, support: LanguageSupport): NativeQueryResults | null {
  return getNativeQueryExecution(source, support).results;
}

export function getNativeQueryExecutionForState(
  source: string,
  support: LanguageSupport,
  state: NativeBindingState = loadBinding(),
  scope: NativeQueryScope = "full",
): NativeQueryExecution {
  assertNativeRequiredAvailable(state);
  if (!state.supportedLanguageIds.has(support.id)) {
    return { results: null, fallbackReason: "unsupportedLanguage" };
  }
  try {
    return {
      results: state.binding.runLanguageQueries(source, getNativeQuerySetId(state.binding, support, scope)),
    };
  } catch (error) {
    return {
      results: null,
      fallbackReason: "queryFailure",
      error: errorMessage(error),
    };
  }
}

export function getNativeQueryExecution(
  source: string,
  support: LanguageSupport,
  scope: NativeQueryScope = "full",
): NativeQueryExecution {
  const state = loadBinding();
  assertNativeRequiredAvailable(state);
  return getNativeQueryExecutionForState(source, support, state, scope);
}

/**
 * Run only the imports query with a compact payload (name + text only).
 * Falls back to the full execution path if the compact entrypoint is not
 * available in the native binding.
 */
export function getCompactImportsExecution(source: string, support: LanguageSupport): CompactImportsExecution {
  const state = loadBinding();
  assertNativeRequiredAvailable(state);
  if (!state.supportedLanguageIds.has(support.id)) {
    return { results: null, fallbackReason: "unsupportedLanguage" };
  }
  try {
    if (state.binding.runImportsQueryCompact) {
      return {
        results: state.binding.runImportsQueryCompact(source, getNativeQuerySetId(state.binding, support, "imports")),
      };
    }
    const full = getNativeQueryExecutionForState(source, support, state, "imports");
    if (!full.results)
      return {
        results: null,
        ...(full.fallbackReason ? { fallbackReason: full.fallbackReason } : {}),
        ...(full.error ? { error: full.error } : {}),
      };
    return {
      results: {
        imports: full.results.imports.map((match) => ({
          patternIndex: match.patternIndex,
          captures: match.captures.map((capture) => ({
            name: capture.name,
            text: capture.text,
            startIndex: capture.start.index,
          })),
        })),
      },
    };
  } catch (error) {
    return {
      results: null,
      fallbackReason: "queryFailure",
      error: errorMessage(error),
    };
  }
}

/**
 * Runs one caller query. With `textCaptureNames`, only the captures of those names carry their source text and the
 * others have empty `text`; without it, every capture does.
 */
export function getNativeSingleQueryExecution(
  source: string,
  support: LanguageSupport,
  queryText: string,
  textCaptureNames?: readonly string[],
): NativeSingleQueryExecution {
  const state = loadBinding();
  assertNativeRequiredAvailable(state);
  if (!state.supportedLanguageIds.has(support.id)) {
    return { matches: null, fallbackReason: "unsupportedLanguage" };
  }
  if (!state.binding.runQuery) {
    return {
      matches: null,
      fallbackReason: "unavailable",
      error: "native binding does not expose runQuery",
    };
  }
  const normalizedQuery = normalizeNativeQueryForSupport(support, "adHoc", queryText);
  try {
    return {
      matches: state.binding.runQuery(source, support.id, normalizedQuery, textCaptureNames).matches,
    };
  } catch (error) {
    return {
      matches: null,
      fallbackReason: "queryFailure",
      error: errorMessage(error),
    };
  }
}

/**
 * Runs the full query set and projects the syntax tree from one Tree-sitter parse.
 * Prefer this over calling {@link getNativeQueryExecution} and
 * {@link getNativeSyntaxTreeExecution} on the same source: each parses independently,
 * so calling both parses the file twice for no benefit. This is what the native worker
 * pool already uses (`extractLanguage`, one parse per file); this is the same call for
 * callers that need both results outside a worker.
 */
export function getNativeExtractionExecution(source: string, support: LanguageSupport): NativeExtractionExecution {
  const state = loadBinding();
  assertNativeRequiredAvailable(state);
  if (!state.supportedLanguageIds.has(support.id)) {
    return { results: null, tree: null, fallbackReason: "unsupportedLanguage" };
  }
  if (typeof state.binding.extractLanguage !== "function") {
    return {
      results: null,
      tree: null,
      fallbackReason: "unavailable",
      error:
        `@lzehrung/codegraph-native >= ${REQUIRED_NATIVE_EXTRACTION_VERSION} is required; ` +
        "the installed native binary does not provide extractLanguage. Reinstall the native package.",
    };
  }
  try {
    const extraction = state.binding.extractLanguage(source, getNativeQuerySetId(state.binding, support, "full"));
    const tree = extraction.syntaxTree ?? null;
    // A missing tree is a tolerated state; a present-but-legacy tree means the installed
    // native package predates the columnar projection and cannot be read here. Query
    // results are unaffected by that mismatch, so they still come back.
    if (tree !== null && !isColumnarSyntaxTree(tree)) {
      return {
        results: extraction.results,
        tree: null,
        fallbackReason: "unavailable",
        error: nativeShapeMismatchMessage(),
      };
    }
    return { results: extraction.results, tree: tree && takeSyntaxTree(tree) };
  } catch (error) {
    return {
      results: null,
      tree: null,
      fallbackReason: "queryFailure",
      error: errorMessage(error),
    };
  }
}

export function getNativeSyntaxTreeExecution(source: string, support: LanguageSupport): NativeSyntaxTreeExecution {
  const state = loadBinding();
  assertNativeRequiredAvailable(state);
  if (!state.supportedLanguageIds.has(support.id)) {
    return { tree: null, fallbackReason: "unsupportedLanguage" };
  }
  if (!state.binding.parseSyntaxTree) {
    return {
      tree: null,
      fallbackReason: "unavailable",
      error: "native binding does not expose parseSyntaxTree",
    };
  }
  try {
    const tree = state.binding.parseSyntaxTree(source, support.id) ?? null;
    // A missing tree is a tolerated state; a present-but-legacy tree means the installed
    // native package predates the columnar projection and cannot be read here.
    if (tree !== null && !isColumnarSyntaxTree(tree)) {
      return { tree: null, fallbackReason: "unavailable", error: nativeShapeMismatchMessage() };
    }
    return { tree: tree && takeSyntaxTree(tree) };
  } catch (error) {
    return {
      tree: null,
      fallbackReason: "queryFailure",
      error: errorMessage(error),
    };
  }
}
