import type { MarkdownLinkCheckResult } from "../document-links/check.js";
import type { AnalysisSummary } from "../analysis-summary.js";
import type { FileId, Range } from "../types.js";
import { type SymbolHandle, type SymbolDef } from "../indexer/types.js";
import { type ProjectFileInfo } from "../util/project-files.js";

// Diff parsing types
export type Hunk = {
  oldStart: number; // 1-based line number in old file
  newStart: number; // 1-based line number in new file
  lines: string[]; // raw diff lines ("+", "-", " " prefixes)
};

export type FileChange = {
  path: FileId;
  kind: "added" | "modified" | "deleted" | "renamed";
  oldPath?: FileId; // for renames
  /** True when git reports a binary patch for this file */
  isBinary?: boolean;
  /** True when the file mode changed (for example chmod) */
  modeChanged?: boolean;
  /** Similarity score for rename/copy detection, when provided by git */
  similarityIndex?: number;
  hunks: Hunk[];
};

export type Diff = {
  files: FileChange[];
  warning?: string | undefined;
};

// Provider options
export type DiffProviderOptions =
  | {
      provider: "git";
      base: string;
      head: string;
      /**
       * Directory that `git diff` runs in. Impact analysis defaults it to its `projectRoot` argument, never to the
       * working directory of the process.
       */
      cwd?: string;
    }
  | {
      provider: "github";
      repo: string;
      pr: number;
      token?: string;
      timeoutMs?: number;
      maxBytes?: number;
      maxLines?: number;
    }
  | { provider: "raw"; diffText: string };

// Changed symbols
export type ChangedSymbol = {
  id: SymbolHandle;
  file: FileId;
  name: string;
  kind: SymbolDef["kind"];
  exported: boolean;
  /**
   * Set to `true` only for a local or a parameter of a function, lambda, or comprehension, which only code inside that
   * scope can name. It is `SymbolDef.functionScoped` of the declaration, so a caller that looks up references can
   * skip such a symbol. The index does not mark C and C++ parameters.
   */
  functionScoped?: boolean;
  range: Range;
  typeOnly?: boolean;
  /** Which specific lines (in the new file) changed within this symbol's range (sorted, unique). */
  changedLines?: readonly number[];
  /** True when the parameter list of a function/method byte-range-overlaps the changed content (from computeChangedByteRanges). */
  signatureChanged?: boolean;
  callCompatibility?: CallCompatibilityHint[];
};

export type CallCompatibilityStatus = "likely_mismatch" | "compatible" | "unknown";

export type CallCompatibilityReason =
  | "argument_count_below_minimum"
  | "argument_count_above_maximum"
  | "signature_or_callsite_unknown"
  | "compatible_argument_count";

export interface CallCompatibilityHint {
  status: CallCompatibilityStatus;
  reason: CallCompatibilityReason;
  changedSymbolId: string;
  callsiteFile: string;
  callsiteRange: Range;
  callerSymbolId?: string;
  expected: {
    minArgs: number;
    maxArgs: number | null;
    confidence: "high";
  };
  actual: {
    argCount: number;
    confidence: "high";
  };
}

// Impact findings
export type ImpactReason =
  | "directRef" // direct reference to changed symbol
  | "namespaceMember" // usage via namespace import (ns.symbol)
  | "importAlias" // usage via import alias
  | "transitive" // indirect impact through file dependencies
  | "exportChain" // impact through re-export chains
  | "fileLevelChange"; // fallback for changed files without symbol-level mapping

export type ImpactSuggestionKind =
  | "missingImport"
  | "missingExport"
  | "missingDeclaration"
  | "configImpact"
  | "breakingChange"
  | "untestedChange";

export type ImpactSuggestionConfidence = "high" | "medium" | "low";

export type ImpactSuggestion = {
  file: FileId;
  range?: Range;
  kind: ImpactSuggestionKind;
  symbol?: string;
  relatedFile?: FileId;
  details?: string;
  confidence: ImpactSuggestionConfidence;
};

export type ExportSummaryEntry = {
  file: FileId;
  symbols: string[];
};

export type ReexportChainEntry = {
  symbol: string;
  file: FileId;
  paths: FileId[][];
};

export type ImpactSurfaceAreaFile = {
  file: FileId;
  fanIn: number;
  fanOut: number;
  changed: boolean;
  impacted: boolean;
};

export type ImpactSurfaceArea = {
  files: ImpactSurfaceAreaFile[];
  topFanIn: FileId[];
  topFanOut: FileId[];
};

export type ImpactCluster = {
  id: number;
  files: FileId[];
  changedFiles: FileId[];
  totalSeverity: number;
};

export type CompactImpactSurfaceAreaFile = {
  file: number;
  fanIn: number;
  fanOut: number;
  changed: boolean;
  impacted: boolean;
};

export type CompactImpactSurfaceArea = {
  files: CompactImpactSurfaceAreaFile[];
  topFanIn: number[];
  topFanOut: number[];
};

export type CompactImpactCluster = {
  id: number;
  files: number[];
  changedFiles: number[];
  totalSeverity: number;
};

export type ImpactCycleEdge = {
  from: FileId;
  to: FileId;
  raw: string;
  typeOnly?: boolean;
};

export type ImpactCycle = {
  files: FileId[];
  entryEdges: ImpactCycleEdge[];
  internalEdges: ImpactCycleEdge[];
  fileCount: number;
  internalEdgeCount: number;
  fanInFromOutside: number;
  priorityScore: number;
  remediationHint: string;
  touchesChangedFile: boolean;
  touchesImpactedFile: boolean;
  severity: "medium" | "high";
};

export type ImpactTopItem = {
  file: FileId;
  symbols: string[];
  reasons: ImpactReason[];
  severity: number;
  confidence?: number;
  depth?: number;
  typeOnly?: boolean;
  explain?: ImpactItem["explain"];
};

export type ImpactItem = {
  file: FileId;
  symbols: string[]; // symbol names impacted in this file
  reasons: ImpactReason[];
  severity: number; // 0-1 score
  confidence?: number; // 0-1 confidence in the impact (1 = exact AST match, lower = heuristic)
  depth?: number; // transitive depth from changed files
  typeOnly?: boolean; // true if only type-level impact
  refs?: Array<{ range: Range; context?: string }>; // references with optional context snippets
  explain?: {
    exported?: boolean; // if any changed symbol is exported
    fanIn?: number; // number of files that depend on this one
    sameFile?: boolean; // if the impact is in the same file as the change
    typeOnly?: boolean; // if impact is type-only
    reason?: ImpactReason; // primary reason for impact
    depth?: number; // transitive depth
    refsCount?: number; // number of references found
    hints?: string[]; // lightweight hints like "signatureChanged", "exportChanged"
    /**
     * Set when a reference behind this impact was verified through
     * medium- or low-confidence resolution (e.g. member-access receiver
     * matching) rather than an exact scope/import binding. Absent means
     * every contributing reference was exactly resolved.
     */
    resolutionConfidence?: "medium" | "low";
  };
};

export type ImpactDiagnostics = {
  changedFilesTotal: number;
  changedFilesIgnored: number;
  changedFilesWithoutSymbols: number;
  symbolMappingParseFailures: number;
  refsScanned: number;
  refsFilteredTests: number;
  refsFilteredIgnored: number;
  refsDroppedByMaxRefs: number;
  fallbackSeededFiles: number;
  fallbackSeededDependents: number;
  /** Total changed symbols discovered before request-wide symbol budgets. */
  changedSymbolsTotal: number;
  /**
   * Changed symbols selected into the analysis queue after maxChangedSymbols ranking
   * (reduced if deadline aborts remaining batches). Does not decrease for maxReferenceLookups
   * skips — use referenceLookups* for that.
   */
  changedSymbolsAnalyzed: number;
  /** Changed symbols skipped by maxChangedSymbols selection, or remaining selected symbols abandoned when deadline is exceeded. */
  changedSymbolsOmitted: number;
  /** findReferences / call-compat lookups that were started. */
  referenceLookupsStarted: number;
  /** Lookups skipped by request-wide budgets (maxReferenceLookups, maxChangedSymbols selection, or deadline). */
  referenceLookupsOmitted: number;
  /** Reference sites retained in the report across the whole request. */
  referencesRetained: number;
  /** Reference sites omitted from retention by request-wide maxTotalReferences or per-symbol maxRefs truncation. */
  referencesOmitted: number;
  /** True when analysis returned early because timeBudgetMs elapsed. */
  deadlineExceeded: boolean;
  callCompatibility?: {
    supportedLanguages: string[];
    unsupportedLanguages: string[];
    skippedByReason: Record<string, number>;
    unknownCallsites: number;
    emittedHints: number;
  };
  memberResolutionCoverage?: MemberResolutionCoverage;
};

/**
 * Coverage of receiver/instance member-call resolution (e.g. `obj.method()`)
 * for the source languages touched by the changed symbols in this analysis.
 *
 * Consumer discovery for a changed symbol only needs receiver resolution when
 * some caller reaches it through a member-access expression rather than a
 * direct name, import, or same-file scope binding. `limitedLanguages` flags
 * source languages where codegraph cannot verify that kind of call site, so
 * the impacted/reference set for those languages may under-count consumers
 * reached only via an object/receiver.
 */
export type MemberResolutionCoverage = {
  /** Source languages among the changed files where receiver member-call resolution is supported and verified. */
  receiverAwareLanguages: string[];
  /** Source languages among the changed files where receiver member-call resolution is not implemented. */
  limitedLanguages: string[];
};

/**
 * Final structured payload emitted by `analyzeImpactStreaming()`.
 *
 * This is the function-call integration contract for streaming consumers. It is
 * intentionally close to the full batch impact report, while intermediate chunks
 * remain optimized for progressive agent work. When `streamSummary: "light"`
 * is used, optional terminal-only fields such as suggestions, export summaries,
 * and re-export chains are omitted, while ranked top impacts and
 * cycle/cluster arrays are empty. `graph` and `surfaceArea` remain objects with
 * nested empty arrays so consumers keep a stable required-field shape without
 * paying for the full summary pass.
 */
export type ImpactStreamSummaryReport = {
  schemaVersion: number;
  format: "stream-summary";
  analysis?: AnalysisSummary;
  changedFiles: ImpactReport["changedFiles"];
  changedSymbols: ChangedSymbol[];
  impacted: ImpactItem[];
  suggestions?: ImpactReport["suggestions"];
  exportSummary?: ImpactReport["exportSummary"];
  reexportChains?: ImpactReport["reexportChains"];
  topImpacts: ImpactTopItem[];
  surfaceArea: ImpactSurfaceArea;
  clusters: ImpactCluster[];
  cycles: ImpactCycle[];
  graph: ImpactReport["graph"];
  markdownLinks?: MarkdownLinkCheckResult;
  diagnostics: ImpactDiagnostics;
  warning?: string | undefined;
};

export const IMPACT_SCHEMA_VERSION = 1;

/**
 * Full impact report returned by `analyzeImpactFromDiff()` when `compact` is not set.
 *
 * Use this shape for deterministic review packs when repeated path strings are
 * acceptable and direct readability is more important than payload size.
 */
export type ImpactReport = {
  schemaVersion: number;
  format: "full";
  analysis?: AnalysisSummary;
  projectFiles?: ProjectFileInfo[];
  changedFiles: Array<{
    file: FileId;
    kind?: FileChange["kind"];
    oldFile?: FileId;
    similarityIndex?: number;
    hunks: Array<{ start: number; end: number }>; // new-file line ranges
  }>;
  changedSymbols: ChangedSymbol[];
  impacted: ImpactItem[];
  suggestions?: ImpactSuggestion[];
  exportSummary?: ExportSummaryEntry[];
  reexportChains?: {
    chains: ReexportChainEntry[];
  };
  topImpacts?: ImpactTopItem[];
  surfaceArea: ImpactSurfaceArea;
  clusters: ImpactCluster[];
  cycles?: ImpactCycle[];
  graph: {
    fileEdges: Array<{ from: FileId; to: FileId; typeOnly?: boolean }>;
    symbolEdges: Array<{ from: number; to: number; label: string }>; // indices into changedSymbols
    truncated?: boolean;
    limits?: { edges: number };
    omittedCounts?: { edges: number };
  };
  diagnostics?: ImpactDiagnostics;
  markdownLinks?: MarkdownLinkCheckResult;
  warning?: string | undefined;
};

/**
 * Compact impact report returned when `compact` is enabled.
 *
 * This shape deduplicates file paths through indexed arrays. Use it for larger
 * payloads or storage boundaries where consumers can resolve indices reliably.
 */
export type CompactImpactReport = {
  schemaVersion: number;
  format: "compact";
  analysis?: AnalysisSummary;
  projectFiles?: ProjectFileInfo[];
  files: FileId[]; // file index -> file path
  changedFiles: Array<{
    file: number; // index into files array
    kind?: FileChange["kind"];
    oldFile?: number;
    similarityIndex?: number;
    hunks: Array<{ start: number; end: number }>; // line ranges
  }>;
  changedSymbols: Array<{
    id: string; // symbol ID
    file: number; // index into files array
    name: string;
    kind: ChangedSymbol["kind"];
    exported: boolean;
    functionScoped?: boolean;
    range: Range;
    typeOnly?: boolean;
    changedLines?: readonly number[];
    signatureChanged?: boolean;
    callCompatibility?: CallCompatibilityHint[];
  }>;
  impacted: Array<{
    file: number; // index into files array
    symbols: string[]; // symbol names
    reasons: ImpactReason[];
    severity: number;
    confidence?: number;
    depth?: number;
    typeOnly?: boolean;
    refs?: ImpactItem["refs"];
    explain?: ImpactItem["explain"];
  }>;
  suggestions?: Array<{
    file: number;
    range?: Range;
    kind: ImpactSuggestionKind;
    symbol?: string;
    relatedFile?: number;
    details?: string;
    confidence: ImpactSuggestionConfidence;
  }>;
  exportSummary?: Array<{
    file: number;
    symbols: string[];
  }>;
  reexportChains?: {
    chains: Array<{
      symbol: string;
      file: number;
      paths: number[][];
    }>;
  };
  topImpacts?: Array<{
    file: number;
    symbols: string[];
    reasons: ImpactReason[];
    severity: number;
    confidence?: number;
    depth?: number;
    typeOnly?: boolean;
    explain?: ImpactItem["explain"];
  }>;
  surfaceArea: CompactImpactSurfaceArea;
  clusters: CompactImpactCluster[];
  cycles?: Array<{
    files: number[];
    entryEdges: Array<{
      from: number;
      to: number;
      raw: string;
      typeOnly?: boolean;
    }>;
    internalEdges: Array<{
      from: number;
      to: number;
      raw: string;
      typeOnly?: boolean;
    }>;
    fileCount: number;
    internalEdgeCount: number;
    fanInFromOutside: number;
    priorityScore: number;
    remediationHint: string;
    touchesChangedFile: boolean;
    touchesImpactedFile: boolean;
    severity: "medium" | "high";
  }>;
  graph: {
    fileEdges: Array<{ from: number; to: number; typeOnly?: boolean }>; // indices into files array
    symbolEdges: Array<{ from: number; to: number; label: string }>; // indices into changedSymbols
    truncated?: boolean;
    limits?: { edges: number };
    omittedCounts?: { edges: number };
  };
  diagnostics?: ImpactDiagnostics;
  markdownLinks?: MarkdownLinkCheckResult;
  warning?: string | undefined;
};

/**
 * Configurable severity weights for impact scoring.
 * All values are multipliers (1.0 = neutral, >1 = increase severity, <1 = decrease).
 */
export type SeverityWeights = {
  /** Multiplier for exported symbols (default: 1.2) */
  exported: number;
  /** Multiplier for type-only changes (default: 0.7) */
  typeOnly: number;
  /** Multiplier for same-file references (default: 1.2) */
  sameFile: number;
  /** Decay factor per depth level (default: 0.8) */
  depthDecay: number;
  /** Multiplier for direct references (default: 1.0) */
  directRef: number;
  /** Multiplier for namespace member access (default: 0.8) */
  namespaceMember: number;
  /** Multiplier for import alias usage (default: 0.6) */
  importAlias: number;
  /** Multiplier for transitive impact (default: 0.4) */
  transitive: number;
  /**
   * Confidence multiplier applied when a reference was verified through
   * medium-confidence resolution (e.g. member-access receiver matching)
   * rather than an exact scope/import binding (default: 0.85)
   */
  resolutionConfidenceMedium: number;
  /**
   * Confidence multiplier applied when a reference was verified through
   * low-confidence resolution (default: 0.6)
   */
  resolutionConfidenceLow: number;
};

/** Default severity weights */
export const DEFAULT_SEVERITY_WEIGHTS: SeverityWeights = {
  exported: 1.2,
  typeOnly: 0.7,
  sameFile: 1.2,
  depthDecay: 0.8,
  directRef: 1.0,
  namespaceMember: 0.8,
  importAlias: 0.6,
  transitive: 0.4,
  resolutionConfidenceMedium: 0.85,
  resolutionConfidenceLow: 0.6,
};

/**
 * Options for batch and streaming impact analysis.
 *
 * The diff provider selects the changed files. Agent-oriented callers usually
 * start with `provider: "git"` or `provider: "raw"`, reuse a shared index, and
 * enable only the optional suggestion/context fields they plan to preserve.
 */
export type ImpactOptions = DiffProviderOptions & {
  scope?: "all" | "imported";
  maxRefs?: number;
  /** Maximum changed symbols that receive precise reference analysis. Undefined = unlimited. */
  maxChangedSymbols?: number;
  /** Maximum findReferences / call-compat lookups for the whole request. Undefined = unlimited. */
  maxReferenceLookups?: number;
  /** Maximum retained reference sites across the whole request. Undefined = unlimited. */
  maxTotalReferences?: number;
  /** Soft post-index analysis deadline in milliseconds. Undefined = no deadline. */
  timeBudgetMs?: number;
  depth?: number;
  includeTests?: boolean;
  membersOnly?: boolean;
  /** Custom regex patterns used to detect test files */
  testPatterns?: string[];
  /** Return compact report with indexed arrays instead of repeated strings */
  compact?: boolean;
  /** File patterns to ignore in impact analysis */
  ignoreGlobs?: string[];
  /** Include context snippets for references */
  refContext?: "line" | "block";
  /** Number of lines around reference for line context (default: 5) */
  refContextLines?: number;
  /** Maximum lines for enclosing block context (default: 60) */
  refBlockMaxLines?: number;
  /** Validate references inside changed lines to surface missing imports/exports/declarations */
  verifyReferences?: boolean;
  /** Cap the number of suggestions returned when verifyReferences is enabled */
  maxSuggestions?: number;
  /** Add config-aware impact suggestions for changed config files */
  configImpactRules?: boolean;
  /** Add potential breaking-change suggestions for exported symbol edits */
  detectBreakingChanges?: boolean;
  /** Add untested-change suggestions when changed symbols have no test references */
  testCoverageSuggestions?: boolean;
  /** Optional LCOV file paths used to rank untested-change suggestions by actual line coverage */
  lcovPaths?: string[];
  /** Optional additional coverage reports (LCOV or Istanbul JSON) */
  coveragePaths?: string[];
  /** Optional command template used in untested-change suggestions (use {files} placeholder) */
  testCommandTemplate?: string;
  /** Custom severity weights for impact scoring */
  severityWeights?: Partial<SeverityWeights>;
  /** When true, propagate impact from changed files that map to zero changed symbols */
  fileLevelFallback?: boolean;
  /** @internal Internal use: absolute file paths that should trigger file-level fallback propagation */
  fileLevelFallbackPaths?: string[];
  /** @internal Mutable diagnostics accumulator used across impact analysis stages */
  diagnostics?: ImpactDiagnostics;
  /** @internal Internal callback used by streaming analysis to emit progressive impact snapshots */
  onImpactItem?: (item: ImpactItem, phase: "partial" | "final") => void;
  /** @internal Cancellation signal used to stop background streaming analysis at work boundaries. */
  signal?: AbortSignal;
};
