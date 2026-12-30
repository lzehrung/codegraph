import fs from "node:fs/promises";
import path from "node:path";
import { isAnalysisComplete } from "../analysis-summary.js";
import type { NewNameConflict, RenameObstacle } from "../engine/navigation.js";
import { engineFileOf, engineHoldsSource } from "../engine/view.js";
import type { FileStamp } from "../util/observation.js";
import { boundList } from "../presentation/bounds.js";
import { defNodeId } from "../graphs/symbol-graph.js";
import { shapeCandidateTests, type RenameCandidateTest } from "./candidate-tests.js";
export type { RenameCandidateTest };
import {
  canonicalizeReferenceDefinition,
  findRenameReferences,
  type NamedOccurrenceProof,
} from "../indexer/navigation.js";
import { resolveExport } from "../indexer/navigation-resolve.js";
import { listedReferenceTokens } from "../indexer/reference-context.js";
import { modulesExporting } from "../indexer/reference-query-index.js";
import { memberLookupPolicyFor } from "../indexer/member-lookup-policies/index.js";
import { memberLookupDeps } from "../indexer/navigation-goto.js";
import { getCachedScope, rangesEqual } from "../indexer/navigation-references.js";
import { resolveEcmaPrivateName } from "../indexer/member-selection.js";
import { ecmaPrivateNameKey } from "../util/identifiers.js";
import {
  findImplementations as queryImplementations,
  findTypeHierarchy as queryTypeHierarchy,
  type ImplementationsResult,
} from "../indexer/type-hierarchy.js";
import {
  SymbolKind,
  type BuildOptions,
  type ImportBinding,
  type ProjectIndex,
  type Reference,
  type ReferenceCoverage,
  type SymbolDef,
} from "../indexer/types.js";
import { supportForFile, supportForFileWithoutHeaderSample, type LanguageSupport } from "../languages.js";
import { isJsTsLanguage } from "../languages/js-family.js";
import type { IdentifierValidation, SyntaxNodeLike } from "../languages/types.js";
import type { Range } from "../types.js";
import { ensureParsedContextForIndex, rethrowStaleQuerySource } from "../indexer/parsed-cache.js";
import { classifyTextualOccurrence } from "../indexer/text-uses.js";
import { openConfinedReadableFile } from "../util/confined-file.js";
import { errorMessage } from "../util/errors.js";
import { toRange } from "../util/ast.js";
import { fileIdentityKey } from "../util/paths.js";
import { classifySensitiveFile } from "./file-view.js";
import { normalizeAgentFilePath } from "./normalize.js";
import type { SemanticLocation, SemanticProvenance, SemanticResponseEnvelope, SemanticSymbol } from "./semantic.js";
import { requireSemanticSymbol, semanticSymbolFromDef } from "./semantic-symbols.js";
import {
  checkSessionFreshness,
  createRequestSession,
  type AgentFreshnessResult,
  type AgentProjectSnapshot,
  type AgentSession,
} from "./session.js";
import { definitionWithId } from "./symbol-lookup.js";
import { newNameConflicts } from "./rename-new-name.js";
import {
  isTerraformFile,
  isTerraformReservedRename,
  terraformRenameCollisions,
  terraformScopedDataCaptures,
} from "../languages/terraform/resolution.js";
import {
  isScssFile,
  scssMemberForDefinition,
  scssRenameCollisions,
  scssRenameUseConflicts,
  scssScopedCallableRenameSites,
  scssRenamedName,
  scssReplacementText,
} from "../languages/scss/resolution.js";
import { sassCanonical } from "../languages/scss/syntax.js";
import { compareStrings } from "../util/strings.js";

export type RenamePreviewRequest = {
  root: string;
  handle: string;
  newName: string;
  includeComments?: boolean;
  includeStrings?: boolean;
  includeFilenames?: boolean;
  maxEdits?: number;
  buildOptions?: BuildOptions;
};

export type RenameEditKind = "definition" | "reference" | "import" | "export" | "comment" | "string";

export type RenameEdit = {
  file: string;
  range: Range;
  oldText: string;
  newText: string;
  kind: RenameEditKind;
  provenance: SemanticProvenance;
};

export type RenameUnsafeSite = {
  location: SemanticLocation;
  text: string;
  reason:
    | "ambiguous_target"
    | "unresolved_reference"
    | "unaccounted_occurrence"
    | "dynamic_access"
    | "unsupported_syntax"
    | "parse_degraded"
    | "generated_file"
    | "sensitive_file"
    | "outside_root"
    | "limit_exceeded";
  provenance: SemanticProvenance;
  /** For an `unresolved_reference` from partial reference coverage: the files that were not checked. */
  uncheckedFiles?: string[];
};

export type RenameConflict = {
  file: string;
  location?: SemanticLocation;
  reason: "name_collision" | "shadowing" | "duplicate_export" | "invalid_identifier" | "case_only_filesystem_risk";
  existingHandle?: string;
  message: string;
};

export type RenameFilenameSuggestion = {
  from: string;
  to: string;
  caseOnlyRisk: boolean;
};

export type RenamePreviewResponse = SemanticResponseEnvelope & {
  target: SemanticSymbol;
  newName: string;
  safe: boolean;
  edits: RenameEdit[];
  unsafeSites: RenameUnsafeSite[];
  conflicts: RenameConflict[];
  filenameSuggestions: RenameFilenameSuggestion[];
  candidateTests: RenameCandidateTest[];
};

type CandidateEdit = {
  file: string;
  range: Range;
  kind: "definition" | "reference" | "import" | "export";
  reference?: Reference;
};

type ImportDeclarationScan = {
  candidates: CandidateEdit[];
  missing: Reference[];
};

type ExportDeclarationScan = {
  candidates: CandidateEdit[];
  missingFiles: string[];
};

type IndexedExportDeclaration = {
  file: string;
  sourceName: string;
  exportedName: string;
  moduleSpecifier?: string;
  required: boolean;
};

type RenameSourceLoader = (file: string) => Promise<string | null>;

type LoadedRenameFile = {
  displayPath: string;
  realPath: string;
  source: string;
  before: FileStamp;
};
type TextualRenameScanInput = {
  snapshot: AgentProjectSnapshot;
  realRoot: string;
  oldName: string;
  newName: string;
  includeComments: boolean;
  includeStrings: boolean;
  remaining: number;
  loadedFiles: Map<string, Promise<LoadedRenameFile | null>>;
  unsafeSites: RenameUnsafeSite[];
  semanticProvenance: SemanticProvenance;
};

const DEFAULT_MAX_RENAME_EDITS = 5_000;
const MAX_RENAME_EDITS = 10_000;
const renameExportIndexCache = new WeakMap<ProjectIndex, ReadonlyMap<string, readonly IndexedExportDeclaration[]>>();
/** Keeps a byte order mark, because the places of an index count it. */
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function incompleteReferenceCoverageReason(coverage: ReferenceCoverage): string | undefined {
  if (coverage.state === "complete") return undefined;
  const reasons = (coverage.reasons ?? []).filter((reason) => reason !== "truncated");
  if (coverage.reasons?.length && !reasons.length) return undefined;
  return reasons.length ? `Reference coverage is partial (${reasons.join(", ")}).` : "Reference coverage is partial.";
}

export async function previewRename(request: RenamePreviewRequest): Promise<RenamePreviewResponse> {
  const session = createRequestSession(request);
  return await previewRenameWithSession(session, request);
}

export async function previewRenameWithSession(
  session: AgentSession,
  request: RenamePreviewRequest,
): Promise<RenamePreviewResponse> {
  const freshness = await checkSessionFreshness(session);
  const snapshot = await session.loadProject();
  return await previewRenameInSnapshot(snapshot, request, freshness);
}

export async function previewRenameInSnapshot(
  snapshot: AgentProjectSnapshot,
  request: Omit<RenamePreviewRequest, "buildOptions">,
  freshness: AgentFreshnessResult = { state: "fresh" },
): Promise<RenamePreviewResponse> {
  let resolved = requireSemanticSymbol(snapshot, request.handle);
  const canonical = await canonicalizeReferenceDefinition(snapshot.index, resolved.def);
  if (canonical?.status === "ok") {
    resolved = { id: defNodeId(canonical.definition), def: canonical.definition };
  }
  const maxEdits = normalizeMaxEdits(request.maxEdits);
  const provenance = semanticRenameProvenance(snapshot);
  const targetSupport = supportForFileWithoutHeaderSample(resolved.def.file, snapshot.index.languageExtensions);
  const validation = targetSupport?.identifierValidation;
  const spellsName = validation?.engineSpelling && engineFileOf(snapshot.index, resolved.def.file);
  const requested = spellsName && targetSupport ? targetSupport.normalizeIdentifier(request.newName) : request.newName;
  const written = spellsName ? validation.engineSpelling?.(requested) : undefined;
  const conflicts = validateNewName(snapshot, resolved.def, requested, spellsName ? !!written : undefined);
  const semanticDefinitions = new Map<string, SymbolDef>([[resolved.id, resolved.def]]);

  const targetLanguage = targetSupport?.id ?? "";
  // SCSS and PHP edits keep the declared sigil (`$y` for a request of `y`), so the scope checks and the textual
  // edits use that spelling.
  const sigil = declaredSigil(targetSupport?.identifierValidation, resolved.def);
  const sigilProperty = !!sigil && !!resolved.def.isMember;
  const bareName = withoutSigil(requested, sigil);
  const newName = isScssFile(snapshot.index, resolved.def.file)
    ? scssRenamedName(resolved.def.localName, request.newName)
    : sigil + bareName;
  const policy = memberLookupPolicyFor(targetLanguage);
  const unprovenLinkage = policy.renameLinkageUnproven?.(snapshot.symbolGraph, resolved.def, resolved.id);
  const findsRelatives = !!policy.engineFindsRelatives && !!engineFileOf(snapshot.index, resolved.def.file);
  let implementationResult: ImplementationsResult = { status: "unsupported_target", reason: "" };
  if (unprovenLinkage) implementationResult = { ...implementationResult, reason: unprovenLinkage.unsupportedReason };
  else if (!findsRelatives) {
    implementationResult = queryImplementations(snapshot.index, snapshot.symbolGraph, resolved.id, { limit: 500 });
  }
  let omittedImplementations = implementationResult.status === "ok" ? implementationResult.omitted : 0;
  let missingImplementationDefinitions = 0;
  let implementationAmbiguityReason: string | undefined = unprovenLinkage?.ambiguityReason;
  const implementationUnsafeSites: RenameUnsafeSite[] = [];
  if (implementationResult.status === "ok") {
    for (const unresolved of implementationResult.unresolved) {
      const unresolvedDef = definitionWithId(snapshot, unresolved.symbolId);
      const evidenceSite =
        unresolved.site ?? (unresolvedDef ? { file: unresolvedDef.file, range: unresolvedDef.range } : undefined);
      implementationUnsafeSites.push({
        location: evidenceSite
          ? {
              file: normalizeAgentFilePath(snapshot.root, evidenceSite.file),
              range: evidenceSite.range,
            }
          : {
              file: normalizeAgentFilePath(snapshot.root, resolved.def.file),
              range: resolved.def.range,
            },
        text: unresolvedDef?.localName ?? resolved.def.localName,
        reason: "ambiguous_target",
        provenance: {
          ...provenance,
          confidence: "low",
          reason: `Implementation identity could not be proven for ${unresolved.symbolId}.`,
        },
      });
    }
    for (const implementation of implementationResult.implementations) {
      if (!implementation.implementingTypeId) continue;
      const memberDef = definitionWithId(snapshot, implementation.symbolId);
      if (!memberDef) {
        const implementingType = definitionWithId(snapshot, implementation.implementingTypeId);
        const evidenceSite =
          implementation.site ??
          (implementingType ? { file: implementingType.file, range: implementingType.range } : undefined);
        implementationUnsafeSites.push({
          location: evidenceSite
            ? {
                file: normalizeAgentFilePath(snapshot.root, evidenceSite.file),
                range: evidenceSite.range,
              }
            : {
                file: normalizeAgentFilePath(snapshot.root, resolved.def.file),
                range: resolved.def.range,
              },
          text: implementingType?.localName ?? resolved.def.localName,
          reason: "unresolved_reference",
          provenance: {
            ...provenance,
            confidence: "low",
            reason: `Proven implementation ${implementation.symbolId} could not be resolved.`,
          },
        });
        missingImplementationDefinitions += 1;
        continue;
      }
      semanticDefinitions.set(implementation.symbolId, memberDef);
    }
  } else if (/\b(?:ambiguous|overload)\b/i.test(implementationResult.reason)) {
    implementationAmbiguityReason = implementationResult.reason;
  }
  const semanticReferences: Reference[] = [];
  let referenceFailure: string | undefined;
  const uncheckedFiles = new Set<string>();
  const occurrenceProofs: NamedOccurrenceProof[] = [];
  let referenceCounterparts: SymbolDef[] | undefined;
  let declaration: SymbolDef | undefined;
  const obstacles = new Map<string, RenameObstacle>();
  const shorthands = new Map<string, boolean>();
  let isVariable = false;
  const referenceOptions = {
    maxReferences: maxEdits + 1,
    newName,
    deferNamedOccurrenceProof(proof: NamedOccurrenceProof) {
      occurrenceProofs.push(proof);
    },
    includeCounterpart(definition: SymbolDef, origin: SymbolDef) {
      if (origin === resolved.def) declaration = definition;
      (referenceCounterparts ??= []).push(definition);
    },
    refuseRename(obstacle: RenameObstacle) {
      const { file, range, message } = obstacle;
      obstacles.set(`${file}:${range?.start.index ?? ""}:${message}`, obstacle);
    },
    refuseNewName({ file, range, reason, message }: NewNameConflict) {
      const shown = normalizeAgentFilePath(snapshot.root, file);
      const at = range?.start.index;
      const isKnown = ({ file, message: known, location }: RenameConflict): boolean =>
        file === shown && known === message && location?.range.start.index === at;
      if (conflicts.some(isKnown)) return;
      conflicts.push({ file: shown, ...(range ? { location: { file: shown, range } } : {}), reason, message });
    },
    noteShorthand(file: string, start: number, renamesKey: boolean) {
      shorthands.set(shorthandKey(file, start), renamesKey);
    },
    noteVariable() {
      isVariable = true;
    },
    // A rename can cover more declarations than a reference walk of one method can.
    ...(semanticDefinitions.size > 1
      ? { includesInheritedDeclaration: (definition: SymbolDef) => semanticDefinitions.has(defNodeId(definition)) }
      : {}),
  };
  const addMemberReferences = async (memberDef: SymbolDef): Promise<void> => {
    try {
      const memberReferences = await findRenameReferences(snapshot.index, memberDef, referenceOptions);
      if (memberReferences.status === "ok") {
        semanticReferences.push(...memberReferences.references);
        const incompleteReason = incompleteReferenceCoverageReason(memberReferences.referenceCoverage);
        const occurrence = memberReferences.referenceCoverage.unaccountedOccurrence;
        if (incompleteReason && occurrence) {
          // The doubt is about one token, so that token is what needs checking, and not the definition.
          referenceOptions.refuseRename({ ...occurrence, reason: "unaccounted_occurrence", message: incompleteReason });
        } else {
          referenceFailure ??= incompleteReason;
        }
        if (incompleteReason) {
          for (const file of memberReferences.referenceCoverage.affectedFiles ?? []) uncheckedFiles.add(file);
        }
      } else {
        referenceFailure ??= memberReferences.reason;
      }
    } catch (error: unknown) {
      rethrowStaleQuerySource(error);
      referenceFailure ??= errorMessage(error);
    }
  };
  for (const definition of semanticDefinitions.values()) await addMemberReferences(definition);
  // A language can require other declarations to share the target's name (the witnesses of a Swift protocol property).
  const companions = await policy.renameCompanions?.({
    index: snapshot.index,
    target: resolved.def,
    ...(declaration ? { declaration } : {}),
    deps: memberLookupDeps,
    relatedTypes(owner, direction) {
      const depth = 10;
      const result = queryTypeHierarchy(snapshot.symbolGraph, defNodeId(owner), direction, { depth, limit: 500 });
      if (result.status !== "ok") return undefined;
      const definitions: SymbolDef[] = [];
      let complete = !result.omitted;
      let directCount = 0;
      for (const relation of result.relations) {
        if (relation.depth === depth) complete = false;
        if (relation.depth === 1) directCount += 1;
        const definition = definitionWithId(snapshot, relation.targetId);
        if (definition) definitions.push(definition);
        else complete = false;
      }
      return { definitions, complete, directCount };
    },
    hasImplementers(owner) {
      const result = queryImplementations(snapshot.index, snapshot.symbolGraph, defNodeId(owner), { limit: 1 });
      return result.status === "ok" && !!(result.implementations.length || result.omitted);
    },
    usesOf: async (def) => {
      try {
        const uses = await findRenameReferences(snapshot.index, def, {
          maxReferences: maxEdits + 1,
          skipNamedOccurrenceProof: true,
        });
        if (uses.status !== "ok" || incompleteReferenceCoverageReason(uses.referenceCoverage)) return null;
        return uses.references;
      } catch (error: unknown) {
        rethrowStaleQuerySource(error);
        return null;
      }
    },
  });
  for (const companion of companions?.definitions ?? []) {
    semanticDefinitions.set(defNodeId(companion), companion);
    await addMemberReferences(companion);
  }
  for (const counterpart of referenceCounterparts ?? []) semanticDefinitions.set(defNodeId(counterpart), counterpart);
  if (companions?.unprovenReason) implementationAmbiguityReason ??= companions.unprovenReason;
  const supertypeReason = companions?.supertypeReason;
  if (supertypeReason) {
    implementationAmbiguityReason = implementationAmbiguityReason
      ? `${implementationAmbiguityReason} ${supertypeReason}`
      : supertypeReason;
  }
  omittedImplementations += missingImplementationDefinitions;
  const edits: RenameEdit[] = [];
  const unsafeSites: RenameUnsafeSite[] = [];
  unsafeSites.push(...implementationUnsafeSites);
  const loadedFiles = new Map<string, Promise<LoadedRenameFile | null>>();
  const realRoot = await fs.realpath(snapshot.root);
  const loadSource: RenameSourceLoader = async (file) => {
    const loaded = await loadRenameFile(snapshot, realRoot, file, loadedFiles, unsafeSites, provenance);
    return loaded?.source ?? null;
  };
  if (referenceFailure) {
    unsafeSites.push({
      location: {
        file: normalizeAgentFilePath(snapshot.root, resolved.def.file),
        range: resolved.def.range,
      },
      text: resolved.def.localName,
      reason: "unresolved_reference",
      provenance: { ...provenance, confidence: "low", reason: referenceFailure },
      ...(uncheckedFiles.size
        ? {
            uncheckedFiles: Array.from(uncheckedFiles, (file) => normalizeAgentFilePath(snapshot.root, file)).sort(
              compareStrings,
            ),
          }
        : {}),
    });
  }
  for (const { file, range, reason, message } of obstacles.values()) {
    unsafeSites.push({
      location: { file: normalizeAgentFilePath(snapshot.root, file), range: range ?? zeroRange() },
      text: resolved.def.localName,
      reason,
      provenance: { ...provenance, confidence: "low", reason: message },
    });
  }
  if (implementationAmbiguityReason) {
    unsafeSites.push({
      location: {
        file: normalizeAgentFilePath(snapshot.root, companions?.unprovenSite?.file ?? resolved.def.file),
        range: companions?.unprovenSite?.range ?? resolved.def.range,
      },
      text: resolved.def.localName,
      reason: "ambiguous_target",
      provenance: {
        ...provenance,
        confidence: "low",
        reason: implementationAmbiguityReason,
      },
    });
  }
  const definitionCandidates = [...semanticDefinitions.values()].map(
    (definition): CandidateEdit => ({
      file: definition.file,
      range: definition.range,
      kind: "definition",
    }),
  );
  const boundedSemanticReferences = boundList(semanticReferences, maxEdits);
  const referenceLimitExceeded = boundedSemanticReferences.omitted > 0;
  const selectedReferences = boundedSemanticReferences.items;
  // The Rust engine lists each name in an import or export clause that changes, and leaves out those that stay.
  const listsClauses = !!engineFileOf(snapshot.index, resolved.def.file);
  const importDeclarations: ImportDeclarationScan = listsClauses
    ? { candidates: [], missing: [] }
    : await collectImportDeclarationCandidates(selectedReferences, resolved.def.localName, loadSource);
  // Terraform exports are its `variable` and `output` declarations, which the definition and
  // reference edits already cover; the ECMAScript export-text scan would match comments.
  const hasOwnExports =
    isTerraformFile(snapshot.index, resolved.def.file) || isScssFile(snapshot.index, resolved.def.file);
  const scannedExports: ExportDeclarationScan = hasOwnExports
    ? { candidates: [], missingFiles: [] }
    : await collectExportDeclarationCandidates(snapshot, resolved.def, loadSource);
  // There the scan only tells which of the listed names stand in an export clause.
  const listed = new Set(selectedReferences.map(({ file, range }) => shorthandKey(file, range.start.index)));
  const exportDeclarations: ExportDeclarationScan = listsClauses
    ? {
        candidates: scannedExports.candidates.filter(({ file, range }) =>
          listed.has(shorthandKey(file, range.start.index)),
        ),
        missingFiles: [],
      }
    : scannedExports;
  const allCandidates: CandidateEdit[] = [
    ...definitionCandidates,
    ...importDeclarations.candidates,
    ...exportDeclarations.candidates,
    ...selectedReferences.map(
      (reference): CandidateEdit => ({
        file: reference.file,
        range: reference.range,
        kind: reference.via?.importBinding === "imported" ? "import" : "reference",
        reference,
      }),
    ),
  ];
  const boundedCandidates = boundList(allCandidates, maxEdits);
  const candidateLimitExceeded = boundedCandidates.omitted > 0;
  const candidates = boundedCandidates.items;
  await addScopeConflicts(
    snapshot,
    resolved.def,
    newName,
    selectedReferences,
    conflicts,
    unsafeSites,
    provenance,
    loadSource,
  );
  for (const definition of semanticDefinitions.values()) {
    if (defNodeId(definition) === resolved.id) continue;
    await addScopeConflicts(snapshot, definition, newName, [], conflicts, unsafeSites, provenance, loadSource);
  }
  // Terraform exports inputs and outputs in separate namespaces; addTerraformConflicts checks them.
  if (!isTerraformFile(snapshot.index, resolved.def.file) && !isScssFile(snapshot.index, resolved.def.file)) {
    addExportDeclarationConflicts(snapshot, semanticDefinitions, request.newName, conflicts);
  }

  for (const reference of importDeclarations.missing) {
    unsafeSites.push({
      location: {
        file: normalizeAgentFilePath(snapshot.root, reference.file),
        range: reference.range,
      },
      text: resolved.def.localName,
      reason: "unsupported_syntax",
      provenance: { ...provenance, confidence: "low", reason: "Import declaration range could not be proven." },
    });
  }

  for (const file of exportDeclarations.missingFiles) {
    unsafeSites.push({
      location: { file: normalizeAgentFilePath(snapshot.root, file), range: zeroRange() },
      text: resolved.def.localName,
      reason: "unsupported_syntax",
      provenance: { ...provenance, confidence: "low", reason: "Re-export declaration range could not be proven." },
    });
  }

  for (const candidate of candidates) {
    const loaded = await loadRenameFile(snapshot, realRoot, candidate.file, loadedFiles, unsafeSites, provenance);
    if (!loaded) continue;
    const oldText = textAtRange(loaded.source, candidate.range);
    const reference = candidate.reference;
    if (
      reference?.via?.import &&
      !reference.via.namespaceMember &&
      isPreservedImportAlias(reference, oldText, resolved.def.localName)
    ) {
      continue;
    }
    let newText = sigil && !oldText.startsWith(sigil) ? bareName : newName;
    if (written && written !== newName) {
      const language = supportForFileWithoutHeaderSample(candidate.file, snapshot.index.languageExtensions);
      if (language?.id !== targetLanguage) {
        conflicts.push({
          file: loaded.displayPath,
          location: { file: loaded.displayPath, range: candidate.range },
          reason: "invalid_identifier",
          message: `The spelling "${written}" is not shared by both languages.`,
        });
        continue;
      }
      newText = written;
    }
    if (isScssFile(snapshot.index, resolved.def.file)) {
      const replaced = scssReplacementText(resolved.def.localName, oldText, request.newName);
      if (replaced === null) {
        unsafeSites.push({
          location: { file: loaded.displayPath, range: candidate.range },
          text: oldText,
          reason: "unresolved_reference",
          provenance: {
            ...provenance,
            confidence: "low",
            reason: "Live source no longer matches indexed symbol text.",
          },
        });
        continue;
      }
      newText = replaced;
    } else if (listsClauses && targetSupport?.alternateUseNames?.(resolved.def.localName).includes(oldText)) {
      newText = targetSupport.alternateUseNames(newName)[0] ?? newName;
    } else if (
      oldText !== resolved.def.localName &&
      // An access such as PHP `$this->size` names the property `$size` without its sigil.
      !(sigilProperty && sigil + oldText === resolved.def.localName) &&
      (!targetSupport ||
        (!spellsName && !targetSupport.renameMatchesNormalizedIdentifiers) ||
        targetSupport.normalizeIdentifier(oldText) !== targetSupport.normalizeIdentifier(resolved.def.localName))
    ) {
      unsafeSites.push({
        location: { file: loaded.displayPath, range: candidate.range },
        text: oldText,
        reason: "unresolved_reference",
        provenance: { ...provenance, confidence: "low", reason: "Live source no longer matches indexed symbol text." },
      });
      continue;
    }
    if (reference && (await callsMemberPair(snapshot, reference))) {
      unsafeSites.push({
        location: { file: loaded.displayPath, range: candidate.range },
        text: oldText,
        reason: "unsupported_syntax",
        provenance: {
          ...provenance,
          confidence: "low",
          reason: "A compound assignment calls both the reader and the writer; rename them together.",
        },
      });
      continue;
    }
    // A shorthand names both a key and a binding. Keep whichever side is not being renamed.
    if (
      !isScssFile(snapshot.index, resolved.def.file) &&
      (await isShorthandPropertySite(snapshot, candidate, shorthands))
    ) {
      const noted = shorthands.get(shorthandKey(candidate.file, candidate.range.start.index));
      const renamesKey = noted ?? reference?.provenance?.resolution === "member-access";
      newText = renamesKey ? `${newText}: ${oldText}` : `${oldText}: ${newText}`;
    }
    edits.push({
      file: loaded.displayPath,
      range: candidate.range,
      oldText,
      newText,
      kind: candidate.kind,
      provenance,
    });
  }
  // A name that is not a plain identifier (`operator+`, `~V`, `"my-key"`) has uses written in other forms.
  const declarationPlain =
    isPlainName(targetSupport, resolved.def, resolved.def.localName) ||
    !!(spellsName && validation.engineSpelling?.(resolved.def.localName));
  const unplainEdit = declarationPlain && edits.find((edit) => !isPlainName(targetSupport, resolved.def, edit.oldText));
  if (sigilProperty || !declarationPlain || unplainEdit) {
    const text = unplainEdit ? unplainEdit.oldText : resolved.def.localName;
    let reason = `"${text}" is not a plain name; its uses may be written in another form.`;
    // A PHP property is reached through receivers, strings, and reflection that the preview does not prove.
    if (sigilProperty) reason = `Uses of the property "${text}" cannot all be proven.`;
    unsafeSites.push({
      location: unplainEdit
        ? { file: unplainEdit.file, range: unplainEdit.range }
        : { file: normalizeAgentFilePath(snapshot.root, resolved.def.file), range: resolved.def.range },
      text,
      reason: "unsupported_syntax",
      provenance: { ...provenance, confidence: "low", reason },
    });
  }
  let textualOmitted = 0;
  if (request.includeComments || request.includeStrings) {
    const textual = await collectTextualRenameEdits({
      snapshot,
      realRoot,
      oldName: resolved.def.localName,
      newName,
      includeComments: request.includeComments ?? false,
      includeStrings: request.includeStrings ?? false,
      remaining: Math.max(0, maxEdits - edits.length),
      loadedFiles,
      unsafeSites,
      semanticProvenance: provenance,
    });
    edits.push(...textual.edits);
    textualOmitted = textual.omitted;
  }

  const verifiedFiles = await verifyFilesUnchanged(loadedFiles, unsafeSites, provenance);
  const normalizedEdits = normalizeEdits(edits, unsafeSites, provenance);
  // SCSS and Terraform names have their own rules above, and a PHP property is never safe to rename.
  const ownRules = isTerraformFile(snapshot.index, resolved.def.file) || isScssFile(snapshot.index, resolved.def.file);
  if (!ownRules && !sigilProperty && !conflicts.length) {
    const code = normalizedEdits.filter((edit) => edit.kind !== "comment" && edit.kind !== "string");
    const found = newNameConflicts(snapshot, resolved.def, written ?? newName, code, isVariable);
    for await (const conflict of found) conflicts.push(conflict);
  }
  let limitReason = "Textual candidate scan exceeded the requested edit limit.";
  if (omittedImplementations) limitReason = "Implementation lookup exceeded its response limit.";
  else if (candidateLimitExceeded) limitReason = "Combined semantic edits exceeded the requested edit limit.";
  else if (referenceLimitExceeded) limitReason = "Reference scan exceeded the requested edit limit.";

  if (omittedImplementations || referenceLimitExceeded || candidateLimitExceeded || textualOmitted) {
    const targetFile = normalizeAgentFilePath(snapshot.root, resolved.def.file);
    unsafeSites.push({
      location: { file: targetFile, range: resolved.def.range },
      text: resolved.def.localName,
      reason: "limit_exceeded",
      provenance: {
        ...provenance,
        confidence: "low",
        reason: limitReason,
      },
    });
  }
  if (!isAnalysisComplete(snapshot.analysis)) {
    unsafeSites.push({
      location: {
        file: normalizeAgentFilePath(snapshot.root, resolved.def.file),
        range: resolved.def.range,
      },
      text: resolved.def.localName,
      reason: "parse_degraded",
      provenance: { ...provenance, confidence: "low", reason: snapshot.analysis.label },
    });
  }

  const editedFiles = [...new Set(normalizedEdits.map((edit) => edit.file))];
  const { candidateTests, omittedCandidateTests } = shapeCandidateTests(snapshot.index, snapshot.root, editedFiles, [
    ...semanticDefinitions.keys(),
  ]);
  if (omittedCandidateTests) {
    unsafeSites.push({
      location: {
        file: normalizeAgentFilePath(snapshot.root, resolved.def.file),
        range: resolved.def.range,
      },
      text: resolved.def.localName,
      reason: "limit_exceeded",
      provenance: {
        ...provenance,
        confidence: "low",
        reason: "Candidate test scan exceeded the response limit.",
      },
    });
  }
  const filenameSuggestions = request.includeFilenames
    ? buildFilenameSuggestions(snapshot, resolved.def, request.newName)
    : [];
  const safeFreshness = freshness.state === "fresh" || freshness.state === "refreshed";
  let safe =
    safeFreshness &&
    verifiedFiles &&
    !referenceLimitExceeded &&
    !candidateLimitExceeded &&
    !omittedImplementations &&
    isAnalysisComplete(snapshot.analysis) &&
    !unsafeSites.length &&
    !conflicts.length;
  if (safe && occurrenceProofs.length) {
    const hasEdit = listedReferenceTokens(normalizedEdits, (file) => path.join(snapshot.root, file));
    for (const prove of occurrenceProofs) {
      const coverage = await prove(hasEdit, (def) => semanticDefinitions.has(defNodeId(def)));
      if (!coverage) continue;
      const occurrence = coverage.unaccountedOccurrence;
      unsafeSites.push({
        location: {
          file: normalizeAgentFilePath(snapshot.root, occurrence?.file ?? resolved.def.file),
          range: occurrence?.range ?? resolved.def.range,
        },
        text: resolved.def.localName,
        reason: occurrence ? "unaccounted_occurrence" : "unresolved_reference",
        provenance: {
          ...provenance,
          confidence: "low",
          reason: incompleteReferenceCoverageReason(coverage) ?? "Reference coverage is partial.",
        },
        ...(coverage.affectedFiles && {
          uncheckedFiles: coverage.affectedFiles.map((file) => normalizeAgentFilePath(snapshot.root, file)),
        }),
      });
      safe = false;
      break;
    }
  }

  return {
    schemaVersion: 1,
    root: snapshot.root,
    analysis: snapshot.analysis,
    freshness,
    limits: { edits: maxEdits, candidateTests: 100 },
    omittedCounts: {
      edits:
        Math.max(boundedSemanticReferences.omitted, boundedCandidates.omitted) +
        textualOmitted +
        omittedImplementations,
      candidateTests: omittedCandidateTests,
    },
    target: semanticSymbolFromDef(snapshot, resolved.def),
    newName: request.newName,
    safe,
    edits: normalizedEdits,
    unsafeSites: unsafeSites.sort(compareUnsafeSites),
    conflicts: conflicts.sort(compareConflicts),
    filenameSuggestions,
    candidateTests,
  };
}
/**
 * Whether the reference `site` calls a pair of methods through one spelling (Ruby `x.total += 1` calls the reader
 * `total` and the writer `total=`): editing it renames one call and leaves the other to a method that no longer exists.
 */
async function callsMemberPair(snapshot: AgentProjectSnapshot, site: Reference): Promise<boolean> {
  const support = supportForFileWithoutHeaderSample(site.file, snapshot.index.languageExtensions);
  const start = site.range.start.index;
  if (!support?.siteCallsMemberPair || start === undefined) return false;
  const parsed = await ensureParsedContextForIndex(snapshot.index, site.file);
  return support.siteCallsMemberPair(parsed.tree.rootNode.descendantForIndex(start, site.range.end.index ?? start));
}

function shorthandKey(file: string, start: number | undefined): string {
  return `${fileIdentityKey(file)}:${start}`;
}

/**
 * Whether a candidate is a shorthand property or destructuring name, which stands for a property and a variable. The Rust
 * engine says so for its files.
 */
async function isShorthandPropertySite(
  snapshot: AgentProjectSnapshot,
  candidate: CandidateEdit,
  known: ReadonlyMap<string, boolean>,
): Promise<boolean> {
  const start = candidate.range.start.index;
  const end = candidate.range.end.index;
  if (start === undefined || end === undefined) return false;
  if (engineFileOf(snapshot.index, candidate.file)) return known.has(shorthandKey(candidate.file, start));
  try {
    const parsed = await ensureParsedContextForIndex(snapshot.index, candidate.file);
    const { identifier, shorthandPropertyIdentifier, shorthandPropertyParent } = parsed.sup.nodeTypes;
    if (!shorthandPropertyIdentifier && !shorthandPropertyParent) return false;
    const node = parsed.tree.rootNode.descendantForIndex(start, end);
    if (shorthandPropertyIdentifier?.includes(node.type)) return true;
    return !!shorthandPropertyParent && node.parent?.type === shorthandPropertyParent && identifier.includes(node.type);
  } catch (error) {
    rethrowStaleQuerySource(error);
    return false;
  }
}

function addExportDeclarationConflicts(
  snapshot: AgentProjectSnapshot,
  definitions: ReadonlyMap<string, SymbolDef>,
  newName: string,
  conflicts: RenameConflict[],
): void {
  for (const moduleIndex of modulesExporting(snapshot.index, newName)) {
    // The Rust engine has looked at the exports of its files.
    if (engineFileOf(snapshot.index, moduleIndex.file)) continue;
    const editedExport = moduleIndex.exports.some((entry) => {
      if (entry.type === "local") {
        return definitions.has(defNodeId(entry.target)) && entry.exportedAs === entry.target.localName;
      }
      if (entry.type !== "reexport" || entry.exportedAs !== entry.sourceSpecifier) return false;
      const resolved = resolveExport(snapshot.index, moduleIndex.file, entry.exportedAs, { allowLocalFallback: false });
      return resolved?.kind === "resolved" && definitions.has(defNodeId(resolved.def));
    });
    if (!editedExport) continue;
    const duplicate = moduleIndex.exports.find((entry) => {
      if (!("exportedAs" in entry) || entry.exportedAs !== newName) return false;
      if (entry.type === "local") return !definitions.has(defNodeId(entry.target));
      if (entry.type !== "reexport") return true;
      const resolved = resolveExport(snapshot.index, moduleIndex.file, entry.exportedAs, { allowLocalFallback: false });
      return resolved?.kind !== "resolved" || !definitions.has(defNodeId(resolved.def));
    });
    if (!duplicate) continue;
    const file = normalizeAgentFilePath(snapshot.root, moduleIndex.file);
    if (conflicts.some((conflict) => conflict.file === file && conflict.reason === "duplicate_export")) continue;
    conflicts.push({
      file,
      reason: "duplicate_export",
      message: `The edited export module already exports "${newName}".`,
    });
  }
}

function validateNewName(
  snapshot: AgentProjectSnapshot,
  def: SymbolDef,
  newName: string,
  validSpelling?: boolean,
): RenameConflict[] {
  const file = normalizeAgentFilePath(snapshot.root, def.file);
  const conflicts: RenameConflict[] = [];
  const invalidPathCharacters = newName.includes("/") || newName.includes("\\") || newName.includes("\0");
  const support = supportForFileWithoutHeaderSample(def.file, snapshot.index.languageExtensions);
  const validation = support?.identifierValidation;
  const sigil = declaredSigil(validation, def);
  const declared = def.localName.slice(sigil.length);
  const requested = withoutSigil(newName, sigil);
  const privatePrefix = validation?.privatePrefix;
  const privateMember = privatePrefix && def.isMember && def.localName.startsWith(privatePrefix);
  const missingPrivatePrefix = privateMember && !newName.startsWith(privatePrefix);
  const reservedPrivateName = privateMember && validation.reservedPrivateNames?.[newName];
  const identifier = privateMember && !missingPrivatePrefix ? newName.slice(privatePrefix.length) : requested;
  if (
    !newName ||
    invalidPathCharacters ||
    missingPrivatePrefix ||
    reservedPrivateName ||
    !(validSpelling ?? namePattern(validation, def).test(identifier))
  ) {
    const displaySupport = supportForFile(def.file, snapshot.index.languageExtensions);
    conflicts.push({
      file,
      location: { file, range: def.range },
      reason: "invalid_identifier",
      message: `"${newName}" is not a valid ${displaySupport?.id ?? "conservative"} identifier.`,
    });
  }
  if (requested !== declared && requested.toLocaleLowerCase() === declared.toLocaleLowerCase()) {
    conflicts.push({
      file,
      location: { file, range: def.range },
      reason: "case_only_filesystem_risk",
      message: "Case-only renames can collide on case-insensitive filesystems.",
    });
  }
  return conflicts;
}

const DEFAULT_IDENTIFIER_PATTERN = /^[_\p{ID_Start}][_\p{ID_Continue}]*$/u;

function namePattern(validation: IdentifierValidation | undefined, def: SymbolDef): RegExp {
  const callable = def.kind === SymbolKind.Function ? validation?.callablePattern : undefined;
  return callable ?? validation?.pattern ?? DEFAULT_IDENTIFIER_PATTERN;
}

/** The sigil the declaration is written with (PHP `$tool`), or "". */
function declaredSigil(validation: IdentifierValidation | undefined, def: SymbolDef): string {
  const sigil = validation?.sigil;
  return sigil && def.localName.startsWith(sigil) ? sigil : "";
}

function withoutSigil(name: string, sigil: string): string {
  return name.startsWith(sigil) ? name.slice(sigil.length) : name;
}

/** Whether `token` is an identifier of the declaration's language, written plainly or in its escaped form. */
function isPlainName(support: LanguageSupport | undefined, def: SymbolDef, token: string): boolean {
  const validation = support?.identifierValidation;
  const prefix = validation?.privatePrefix;
  const bare = prefix && def.isMember ? withoutSigil(token, prefix) : token;
  if (namePattern(validation, def).test(bare) || validation?.writtenPattern?.test(bare)) return true;
  // An escaped form, such as a Kotlin name in backticks or C# `@class`, is one the normalizer unwraps.
  return !!support && support.normalizeIdentifier(token) !== token;
}

/**
 * Terraform keeps one namespace per declaration kind (and per type for resources and data
 * sources) across the module directory, so the generic same-file and export checks do not apply.
 */
async function addTerraformConflicts(
  snapshot: AgentProjectSnapshot,
  target: SymbolDef,
  newName: string,
  references: readonly Reference[],
  conflicts: RenameConflict[],
): Promise<void> {
  if (await isTerraformReservedRename(snapshot.index, target, newName)) {
    const file = normalizeAgentFilePath(snapshot.root, target.file);
    conflicts.push({
      file,
      location: { file, range: target.range },
      reason: "invalid_identifier",
      message: `"${newName}" is reserved for Terraform module call arguments and cannot name an input variable.`,
    });
  }
  for (const collision of await terraformRenameCollisions(snapshot.index, target, newName)) {
    const collisionFile = normalizeAgentFilePath(snapshot.root, collision.file);
    conflicts.push({
      file: collisionFile,
      location: { file: collisionFile, range: collision.range },
      reason: "name_collision",
      existingHandle: semanticSymbolFromDef(snapshot, collision).handle,
      message: `The Terraform module already declares "${newName}".`,
    });
  }
  for (const capture of await terraformScopedDataCaptures(snapshot.index, target, newName, references)) {
    const captureFile = normalizeAgentFilePath(snapshot.root, capture.file);
    conflicts.push({
      file: captureFile,
      location: { file: captureFile, range: capture.range },
      reason: "shadowing",
      message: `A check block declares its own data source "${newName}", which would capture this reference.`,
    });
  }
}

/**
 * An SCSS name is a module member. A same-kind member that a scope seeing the renamed one
 * already declares or exposes under the new name collides. A scoped variable, mixin, or function
 * that would capture a bare use is a shadowing conflict. A new name that starts with `-` or `_` is private, so a use through
 * `@use` or `@forward` could no longer reach it, and a `@forward` hide list that names the new name
 * hides the member from the uses that read it through that forward. A show list that already
 * names the new name can newly expose the member, and that exposure is part of the collision check.
 */
async function addScssConflicts(
  snapshot: AgentProjectSnapshot,
  target: SymbolDef,
  newName: string,
  conflicts: RenameConflict[],
): Promise<void> {
  for (const collision of await scssRenameCollisions(snapshot.index, target, newName)) {
    const collisionFile = normalizeAgentFilePath(snapshot.root, collision.file);
    conflicts.push({
      file: collisionFile,
      location: { file: collisionFile, range: collision.range },
      reason: "name_collision",
      existingHandle: semanticSymbolFromDef(snapshot, collision).handle,
      message: `A scope that sees this member after the rename already uses "${newName}" for another member.`,
    });
  }
  const { captured, inaccessible, hidden } = await scssRenameUseConflicts(snapshot.index, target, newName);
  for (const capture of captured) {
    const captureFile = normalizeAgentFilePath(snapshot.root, capture.file);
    conflicts.push({
      file: captureFile,
      location: { file: captureFile, range: capture.range },
      reason: "shadowing",
      message: `A scoped variable or callable would capture this reference after the rename to "${newName}".`,
    });
  }
  const reportedFiles = new Set<string>();
  for (const site of inaccessible) {
    const siteFile = normalizeAgentFilePath(snapshot.root, site.file);
    if (reportedFiles.has(siteFile)) continue;
    reportedFiles.add(siteFile);
    conflicts.push({
      file: siteFile,
      location: { file: siteFile, range: site.range },
      reason: "invalid_identifier",
      message: `"${newName}" is private to its module, so this use through @use or @forward could no longer reach it.`,
    });
  }
  const hiddenFiles = new Set<string>();
  for (const site of hidden) {
    const siteFile = normalizeAgentFilePath(snapshot.root, site.file);
    if (hiddenFiles.has(siteFile)) continue;
    hiddenFiles.add(siteFile);
    conflicts.push({
      file: siteFile,
      location: { file: siteFile, range: site.range },
      reason: "invalid_identifier",
      message: `A @forward hide list would hide "${newName}" from this use after the rename.`,
    });
  }
}

/** Check the class-private namespace and any nested or enclosing name capture before a rename. */
async function addPrivateNameConflicts(
  snapshot: AgentProjectSnapshot,
  target: SymbolDef,
  newName: string,
  references: readonly Reference[],
  conflicts: RenameConflict[],
  unsafeSites: RenameUnsafeSite[],
  provenance: SemanticProvenance,
): Promise<void> {
  if (!newName.startsWith("#")) return;
  const requestedKey = ecmaPrivateNameKey(newName);
  if (requestedKey === ecmaPrivateNameKey(target.localName)) return;
  const file = normalizeAgentFilePath(snapshot.root, target.file);
  const moduleIndex = snapshot.index.byFile.get(fileIdentityKey(target.file));
  if (!moduleIndex) {
    unsafeSites.push({
      location: { file, range: target.range },
      text: target.localName,
      reason: "unresolved_reference",
      provenance: { ...provenance, confidence: "low", reason: "Private declaration module could not be found." },
    });
    return;
  }
  try {
    const parsed = await ensureParsedContextForIndex(snapshot.index, target.file);
    const position = { row: target.range.start.line - 1, column: target.range.start.column - 1 };
    const targetNode = parsed.tree.rootNode.descendantForPosition(position, position);
    const body = targetNode.parent?.parent;
    if (targetNode.type !== "private_property_identifier" || body?.type !== "class_body") {
      unsafeSites.push({
        location: { file, range: target.range },
        text: target.localName,
        reason: "unresolved_reference",
        provenance: { ...provenance, confidence: "low", reason: "Private declaration owner could not be proven." },
      });
      return;
    }
    const collision = resolveEcmaPrivateName(targetNode, moduleIndex.locals, newName);
    if (collision.status !== "not_found" && collision.owner.startIndex === body.startIndex) {
      const existing = collision.status === "resolved" ? collision.definitions[0] : undefined;
      conflicts.push({
        file,
        location: { file, range: existing?.range ?? target.range },
        reason: "name_collision",
        ...(existing ? { existingHandle: semanticSymbolFromDef(snapshot, existing).handle } : {}),
        message: `The owning class already declares "${newName}".`,
      });
      return;
    }
    for (const reference of references) {
      if (fileIdentityKey(reference.file) !== fileIdentityKey(target.file)) continue;
      const usePosition = { row: reference.range.start.line - 1, column: reference.range.start.column - 1 };
      const use = parsed.tree.rootNode.descendantForPosition(usePosition, usePosition);
      const lookup = resolveEcmaPrivateName(use, moduleIndex.locals, newName);
      if (lookup.status === "not_found") continue;
      const nearerClass = lookup.owner.startIndex > body.startIndex && lookup.owner.endIndex <= body.endIndex;
      if (!nearerClass) continue;
      conflicts.push({
        file,
        location: { file, range: reference.range },
        reason: "shadowing",
        message: `A nested class declares "${newName}" and would capture this reference.`,
      });
      return;
    }
    const pending: SyntaxNodeLike[] = [body];
    while (pending.length) {
      const node = pending.pop()!;
      for (const child of node.namedChildren) pending.push(child);
      if (node.type !== "private_property_identifier") continue;
      if (ecmaPrivateNameKey(node.text) !== requestedKey || parsed.sup.isDeclarationName(node)) continue;
      const existing = resolveEcmaPrivateName(node, moduleIndex.locals);
      const innerOwner = existing.status !== "not_found" && existing.owner.startIndex >= body.startIndex;
      if (innerOwner) continue;
      conflicts.push({
        file,
        location: { file, range: toRange(node) },
        reason: "shadowing",
        message: `The renamed member would capture this use of "${newName}".`,
      });
      return;
    }
  } catch (error) {
    rethrowStaleQuerySource(error);
    unsafeSites.push({
      location: { file, range: target.range },
      text: target.localName,
      reason: "unresolved_reference",
      provenance: { ...provenance, confidence: "low", reason: "Private name conflicts could not be checked." },
    });
  }
}

async function addScopeConflicts(
  snapshot: AgentProjectSnapshot,
  target: SymbolDef,
  newName: string,
  references: readonly Reference[],
  conflicts: RenameConflict[],
  unsafeSites: RenameUnsafeSite[],
  provenance: SemanticProvenance,
  loadSource: RenameSourceLoader,
): Promise<void> {
  // Scope checks parse indexed source. A failed verified load already reports
  // an unsafe site and must not be followed by parsing the replaced text.
  if ((await loadSource(target.file)) === null) return;
  // The Rust engine has looked at the new name where it found the uses.
  if (engineFileOf(snapshot.index, target.file)) return;
  const support = supportForFileWithoutHeaderSample(target.file, snapshot.index.languageExtensions);
  const ecmaScriptLanguage = !!support && isJsTsLanguage(support.id);
  const privateMember = target.isMember && target.localName.startsWith("#");
  if (ecmaScriptLanguage && privateMember) {
    await addPrivateNameConflicts(snapshot, target, newName, references, conflicts, unsafeSites, provenance);
    return;
  }
  if (isTerraformFile(snapshot.index, target.file)) {
    await addTerraformConflicts(snapshot, target, newName, references, conflicts);
    return;
  }
  if (isScssFile(snapshot.index, target.file)) {
    if (await scssMemberForDefinition(snapshot.index, target)) {
      await addScssConflicts(snapshot, target, newName, conflicts);
      return;
    }
    const scoped = await scssScopedCallableRenameSites(snapshot.index, target, newName, references);
    if (scoped) {
      // Includes a bare dynamic callee of the new name. A namespaced meta call is not a capture.
      for (const capture of scoped.captured) {
        const file = normalizeAgentFilePath(snapshot.root, capture.file);
        conflicts.push({
          file,
          location: { file, range: capture.range },
          reason: "shadowing",
          message: `A scoped callable renamed to "${newName}" would capture this unqualified call.`,
        });
      }
      for (const site of scoped.shadowed) {
        const file = normalizeAgentFilePath(snapshot.root, site.file);
        conflicts.push({
          file,
          location: { file, range: site.range },
          reason: "shadowing",
          message: `A different scoped callable named "${newName}" would capture this reference after the rename.`,
        });
      }
      for (const site of scoped.unaccounted) {
        const file = normalizeAgentFilePath(snapshot.root, site.file);
        unsafeSites.push({
          location: { file, range: site.range },
          text: site.text,
          reason: "unresolved_reference",
          provenance: {
            ...provenance,
            confidence: "low",
            reason: "Scoped callable reference was not included in the semantic rename edits.",
          },
        });
      }
      return;
    }
  }
  const moduleIndex = snapshot.index.byFile.get(fileIdentityKey(target.file));
  if (!moduleIndex) return;
  const file = normalizeAgentFilePath(snapshot.root, target.file);
  let localCollision: SymbolDef | undefined;
  // Sass folds `_` into `-` in a variable name, so `$a_b` and `$a-b` are one variable.
  const foldsName = isScssFile(snapshot.index, target.file) && target.localName.startsWith("$");
  const sameName = (name: string): boolean =>
    name === newName || (foldsName && sassCanonical(name) === sassCanonical(newName));
  try {
    const parsed = await ensureParsedContextForIndex(snapshot.index, target.file);
    const owner = memberLookupPolicyFor(parsed.sup.id).ownerResolution;
    const name =
      target.isMember && target.kind === SymbolKind.Variable && memberLookupDeps.nameNodeForDef(parsed, target);
    if (name && owner?.structuralPropertyOwner?.(name)) {
      const collision = owner.structuralRenameCollision?.(snapshot.index.byFile.values(), target, newName, parsed.sup);
      if (collision) {
        const location = normalizeAgentFilePath(snapshot.root, collision.file);
        conflicts.push({
          file: location,
          location: { file: location, range: collision.range },
          reason: "name_collision",
          existingHandle: semanticSymbolFromDef(snapshot, collision).handle,
          message: `A member named "${newName}" could collide with the renamed property.`,
        });
      }
      return;
    }
    const scopeIndex = getCachedScope(snapshot.index, target.file, moduleIndex, parsed);
    const targetBinding = scopeIndex.all.find(
      (binding) =>
        binding.name === target.localName &&
        binding.def?.start.index === target.range.start.index &&
        binding.def?.end.index === target.range.end.index,
    );
    // A scope binds a PHP variable under its written name. A property is no lexical binding.
    const sigil = target.isMember ? "" : declaredSigil(parsed.sup.identifierValidation, target);
    const scopeKey = (value: string): string => (sigil ? value : parsed.sup.normalizeIdentifier(value));
    const canonicalTargetName = scopeKey(target.localName);
    const targetScope = targetBinding
      ? scopeIndex.allScopes.find((scope) => scope.map.get(canonicalTargetName) === targetBinding)
      : undefined;
    let collisionBinding = targetScope?.map.get(scopeKey(newName));
    if (!collisionBinding && foldsName) {
      collisionBinding = [...(targetScope?.map.values() ?? [])].find(
        (binding) => binding !== targetBinding && sameName(binding.name),
      );
    }
    const collisionDef = collisionBinding?.def;
    if (collisionDef) {
      localCollision = moduleIndex.locals.find(
        (candidate) => sameName(candidate.localName) && candidate.range.start.index === collisionDef.start.index,
      );
    }
  } catch (error) {
    rethrowStaleQuerySource(error);
    localCollision = moduleIndex.locals.find((candidate) => candidate !== target && sameName(candidate.localName));
  }
  if (localCollision) {
    conflicts.push({
      file,
      location: { file, range: localCollision.range },
      reason: "name_collision",
      existingHandle: semanticSymbolFromDef(snapshot, localCollision).handle,
      message: `The target scope already declares "${newName}".`,
    });
  }

  const targetId = defNodeId(target);
  const ownerId = snapshot.symbolGraph.edges.find((edge) => edge.from === targetId && edge.label === "member_of")?.to;
  const memberCollisionId = ownerId
    ? snapshot.symbolGraph.edges
        .filter((edge) => edge.to === ownerId && edge.label === "member_of" && edge.from !== targetId)
        .map((edge) => edge.from)
        .find((id) => snapshot.symbolGraph.nodes.get(id)?.name === newName)
    : undefined;
  const memberCollision = memberCollisionId ? definitionWithId(snapshot, memberCollisionId) : undefined;
  if (memberCollision) {
    const location = normalizeAgentFilePath(snapshot.root, memberCollision.file);
    conflicts.push({
      file: location,
      location: { file: location, range: memberCollision.range },
      reason: "name_collision",
      existingHandle: semanticSymbolFromDef(snapshot, memberCollision).handle,
      message: `The owning type already declares a member named "${newName}".`,
    });
  }
  const memberCollisions = support && memberLookupPolicyFor(support.id).renameMemberCollisions;
  if (memberCollisions) {
    for await (const { file, range } of memberCollisions(snapshot.index, target, newName, references)) {
      const at = normalizeAgentFilePath(snapshot.root, file);
      const duplicate = conflicts.some(
        (c) => c.reason === "name_collision" && c.location?.file === at && rangesEqual(c.location.range, range),
      );
      if (duplicate) continue;
      conflicts.push({
        file: at,
        location: { file: at, range },
        reason: "name_collision",
        message: `The owning type already declares a member named "${newName}".`,
      });
    }
  }

  const duplicateExport = moduleIndex.exports.find((entry) => {
    if (!("exportedAs" in entry) || entry.exportedAs !== newName) return false;
    if (entry.type !== "local") return true;
    return defNodeId(entry.target) !== targetId;
  });
  if (duplicateExport) {
    const duplicateDef = duplicateExport.type === "local" ? duplicateExport.target : undefined;
    conflicts.push({
      file,
      ...(duplicateDef ? { location: { file, range: duplicateDef.range } } : {}),
      reason: "duplicate_export",
      ...(duplicateDef ? { existingHandle: semanticSymbolFromDef(snapshot, duplicateDef).handle } : {}),
      message: `The target module already exports "${newName}".`,
    });
  }

  const seenImportFiles = new Set<string>();
  for (const reference of references) {
    if (reference.via?.namespaceMember) continue;
    const activeImport = reference.via?.import;
    const localImportWillChange = activeImport?.kind === "named" && activeImport.local === target.localName;
    if (!activeImport || !localImportWillChange || seenImportFiles.has(fileIdentityKey(reference.file))) continue;
    seenImportFiles.add(fileIdentityKey(reference.file));
    const consumer = snapshot.index.byFile.get(fileIdentityKey(reference.file));
    if (!consumer || (await loadSource(reference.file)) === null) continue;
    let collides = false;
    try {
      const parsed = await ensureParsedContextForIndex(snapshot.index, reference.file);
      const scopeIndex = getCachedScope(snapshot.index, reference.file, consumer, parsed);
      const activeBinding = scopeIndex.all.find((binding) => binding.import === activeImport);
      const canonicalImportName = parsed.sup.normalizeIdentifier(activeImport.local);
      const activeScope = activeBinding
        ? scopeIndex.allScopes.find((scope) => scope.map.get(canonicalImportName) === activeBinding)
        : undefined;
      const collisionBinding = activeScope?.map.get(parsed.sup.normalizeIdentifier(newName));
      collides = !!collisionBinding && collisionBinding !== activeBinding;
    } catch (error) {
      rethrowStaleQuerySource(error);
      collides =
        consumer.locals.some((candidate) => candidate.localName === newName) ||
        consumer.imports.some((binding) => {
          if (binding === activeImport || binding.kind === "star") return false;
          const local = binding.kind === "namespace" ? binding.localNS : binding.local;
          return local === newName;
        });
    }
    if (!collides) continue;
    const consumerFile = normalizeAgentFilePath(snapshot.root, reference.file);
    conflicts.push({
      file: consumerFile,
      location: { file: consumerFile, range: reference.range },
      reason: "shadowing",
      message: `Renaming this import would collide with an existing "${newName}" binding.`,
    });
  }
}

async function loadRenameFile(
  snapshot: AgentProjectSnapshot,
  realRoot: string,
  file: string,
  cache: Map<string, Promise<LoadedRenameFile | null>>,
  unsafeSites: RenameUnsafeSite[],
  provenance: SemanticProvenance,
): Promise<LoadedRenameFile | null> {
  const cached = cache.get(file);
  if (cached) return await cached;
  const load = (async (): Promise<LoadedRenameFile | null> => {
    try {
      const opened = await openConfinedReadableFile(realRoot, snapshot.root, file);
      try {
        const sensitiveKind = classifySensitiveFile(opened.displayPath) ?? classifySensitiveFile(opened.realPath);
        if (sensitiveKind) {
          unsafeSites.push({
            location: { file: opened.displayPath, range: zeroRange() },
            text: "",
            reason: "sensitive_file",
            provenance: {
              ...provenance,
              confidence: "low",
              reason: `Rename preview does not read ${sensitiveKind} files.`,
            },
          });
          return null;
        }
        if (isGeneratedRenameFile(opened.displayPath) || isGeneratedRenameFile(opened.realPath)) {
          unsafeSites.push({
            location: { file: opened.displayPath, range: zeroRange() },
            text: "",
            reason: "generated_file",
            provenance: {
              ...provenance,
              confidence: "low",
              reason: "Generated or vendored files are not edited by rename preview.",
            },
          });
          return null;
        }
        const before = await opened.handle.stat();
        const indexedSignature = snapshot.fileSignatures?.get(file) ?? snapshot.fileSignatures?.get(opened.realPath);
        const bytes = await opened.handle.readFile();
        const isIndexed =
          (!indexedSignature ||
            (indexedSignature.size === before.size && indexedSignature.mtimeMs === before.mtimeMs)) &&
          engineHoldsSource(snapshot.index, file, bytes.toString("utf8")) !== false;
        if (!isIndexed) {
          unsafeSites.push({
            location: { file: opened.displayPath, range: zeroRange() },
            text: "",
            reason: "unresolved_reference",
            provenance: { ...provenance, confidence: "low", reason: "File changed after indexing." },
          });
          return null;
        }
        if (bytes.includes(0)) throw new Error("Binary source contains NUL bytes.");
        let source: string;
        try {
          source = strictUtf8Decoder.decode(bytes);
        } catch {
          throw new Error("Malformed UTF-8 source cannot be renamed safely.");
        }
        return { displayPath: opened.displayPath, realPath: opened.realPath, source, before };
      } finally {
        await opened.handle.close();
      }
    } catch (error: unknown) {
      const message = errorMessage(error);
      let reason: RenameUnsafeSite["reason"] = "unresolved_reference";
      if (/outside project root/i.test(message)) reason = "outside_root";
      else if (/binary source|malformed UTF-8/i.test(message)) reason = "unsupported_syntax";
      unsafeSites.push({
        location: { file: normalizeAgentFilePath(snapshot.root, file), range: zeroRange() },
        text: "",
        reason,
        provenance: { ...provenance, confidence: "low", reason: message },
      });
      return null;
    }
  })();
  cache.set(file, load);
  return await load;
}

function isGeneratedRenameFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return /(?:^|\/)(?:dist|build|generated|vendor)\//i.test(normalized) || /(?:^|\.)generated\.[^/]+$/i.test(normalized);
}

async function verifyFilesUnchanged(
  cache: Map<string, Promise<LoadedRenameFile | null>>,
  unsafeSites: RenameUnsafeSite[],
  provenance: SemanticProvenance,
): Promise<boolean> {
  let unchanged = true;
  for (const load of cache.values()) {
    const file = await load;
    if (!file) {
      unchanged = false;
      continue;
    }
    try {
      const after = await fs.stat(file.realPath);
      const { before } = file;
      const isSame = after.size === before.size && after.mtimeMs === before.mtimeMs && after.ctimeMs === before.ctimeMs;
      if (isSame) continue;
      unchanged = false;
      unsafeSites.push({
        location: { file: file.displayPath, range: zeroRange() },
        text: "",
        reason: "unresolved_reference",
        provenance: { ...provenance, confidence: "low", reason: "File changed during rename preview." },
      });
    } catch (error: unknown) {
      unchanged = false;
      unsafeSites.push({
        location: { file: file.displayPath, range: zeroRange() },
        text: "",
        reason: "unresolved_reference",
        provenance: {
          ...provenance,
          confidence: "low",
          reason: errorMessage(error),
        },
      });
    }
  }
  return unchanged;
}

async function collectTextualRenameEdits(
  input: TextualRenameScanInput,
): Promise<{ edits: RenameEdit[]; omitted: number }> {
  const edits: RenameEdit[] = [];
  let omitted = 0;
  const heuristicProvenance: SemanticProvenance = {
    ...input.semanticProvenance,
    capability: "heuristic",
    confidence: "low",
    reason: "Opt-in whole-identifier text candidate classified from syntax context.",
  };
  for (const file of [...input.snapshot.files].sort()) {
    const loaded = await loadRenameFile(
      input.snapshot,
      input.realRoot,
      file,
      input.loadedFiles,
      input.unsafeSites,
      input.semanticProvenance,
    );
    if (!loaded) continue;
    let parsed;
    try {
      parsed = await ensureParsedContextForIndex(input.snapshot.index, file);
    } catch (error: unknown) {
      rethrowStaleQuerySource(error);
      input.unsafeSites.push({
        location: { file: loaded.displayPath, range: zeroRange() },
        text: "",
        reason: "parse_degraded",
        provenance: {
          ...heuristicProvenance,
          reason: errorMessage(error),
        },
      });
      continue;
    }
    for (const startIndex of wholeIdentifierOffsets(loaded.source, input.oldName)) {
      const endIndex = startIndex + input.oldName.length;
      const kind = classifyTextualOccurrence(parsed.tree.rootNode.descendantForIndex(startIndex, endIndex));
      const included = (kind === "comment" && input.includeComments) || (kind === "string" && input.includeStrings);
      if (!included || !kind) continue;
      if (edits.length >= input.remaining) {
        omitted += 1;
        continue;
      }
      edits.push({
        file: loaded.displayPath,
        range: rangeFromOffsets(loaded.source, startIndex, endIndex),
        oldText: input.oldName,
        newText: input.newName,
        kind,
        provenance: heuristicProvenance,
      });
    }
  }
  return { edits, omitted };
}

function wholeIdentifierOffsets(source: string, identifier: string): number[] {
  const offsets: number[] = [];
  let offset = source.indexOf(identifier);
  while (offset >= 0) {
    const before = source[offset - 1];
    const after = source[offset + identifier.length];
    const startsAtBoundary = before === undefined || !/[$_\p{ID_Continue}]/u.test(before);
    const endsAtBoundary = after === undefined || !/[$_\p{ID_Continue}]/u.test(after);
    if (startsAtBoundary && endsAtBoundary) offsets.push(offset);
    offset = source.indexOf(identifier, offset + identifier.length);
  }
  return offsets;
}

async function collectImportDeclarationCandidates(
  references: readonly Reference[],
  oldName: string,
  loadSource: RenameSourceLoader,
): Promise<ImportDeclarationScan> {
  const candidates: CandidateEdit[] = [];
  const missing: Reference[] = [];
  const seenBindings = new Set<string>();
  const resolvedBindingKeys = new Set<string>();
  for (const reference of references) {
    if (reference.via?.importBinding !== "imported") continue;
    const binding = reference.via.import;
    if (binding && binding.kind === "named") {
      resolvedBindingKeys.add(namedImportBindingKey(reference.file, binding));
    }
  }
  for (const reference of references) {
    if (reference.via?.namespaceMember) continue;
    const binding = reference.via?.import;
    if (!binding || binding.kind !== "named" || binding.imported !== oldName) continue;
    const key = namedImportBindingKey(reference.file, binding);
    if (seenBindings.has(key)) continue;
    seenBindings.add(key);
    // Core already returns an exact "imported" role reference for this binding when the
    // extractor recorded a token range; that reference flows through as its own candidate,
    // so scanning text for the same import statement would duplicate the edit.
    if (resolvedBindingKeys.has(key)) continue;
    const source = await loadSource(reference.file);
    if (!source) continue;
    const range = findImportDeclarationRange(source, binding.from, oldName);
    if (range) candidates.push({ file: reference.file, range, kind: "import" });
    else missing.push(reference);
  }
  return { candidates, missing };
}

function namedImportBindingKey(file: string, binding: Extract<ImportBinding, { kind: "named" }>): string {
  return `${file}:${binding.from}:${binding.imported}:${binding.local}`;
}

async function collectExportDeclarationCandidates(
  snapshot: AgentProjectSnapshot,
  target: SymbolDef,
  loadSource: RenameSourceLoader,
): Promise<ExportDeclarationScan> {
  const candidates: CandidateEdit[] = [];
  const missingFiles: string[] = [];
  const seenRanges = new Set<string>();
  const declarations = getRenameExportIndex(snapshot.index).get(defNodeId(target)) ?? [];
  for (const declaration of declarations) {
    const source = await loadSource(declaration.file);
    if (!source) continue;
    const range = findExportDeclarationRange(
      source,
      declaration.sourceName,
      declaration.exportedName,
      declaration.moduleSpecifier,
    );
    if (range) pushExportCandidate(candidates, seenRanges, declaration.file, range);
    else if (declaration.required) missingFiles.push(declaration.file);
  }
  return { candidates, missingFiles: [...new Set(missingFiles)] };
}

function getRenameExportIndex(index: ProjectIndex): ReadonlyMap<string, readonly IndexedExportDeclaration[]> {
  const cached = renameExportIndexCache.get(index);
  if (cached) return cached;
  const byTarget = new Map<string, IndexedExportDeclaration[]>();
  const add = (targetId: string, declaration: IndexedExportDeclaration): void => {
    const declarations = byTarget.get(targetId) ?? [];
    declarations.push(declaration);
    byTarget.set(targetId, declarations);
  };
  for (const moduleIndex of index.byFile.values()) {
    for (const entry of moduleIndex.exports) {
      if (entry.type === "local") {
        add(defNodeId(entry.target), {
          file: moduleIndex.file,
          sourceName: entry.target.localName,
          exportedName: entry.exportedAs,
          required: false,
        });
        continue;
      }
      // An export clause that forwards an import names that binding, so its token is already an ordinary reference. A
      // default import binds a name of its own choosing, so the declaration's name proves nothing about the names
      // downstream: that forward stays an export declaration the preview must find, or the rename is unsafe.
      if (entry.type !== "reexport" || (entry.forwardsImportBinding && entry.sourceSpecifier !== "default")) continue;
      const resolved = resolveExport(index, moduleIndex.file, entry.exportedAs, {
        allowLocalFallback: false,
      });
      if (resolved?.kind !== "resolved") continue;
      add(defNodeId(resolved.def), {
        file: moduleIndex.file,
        sourceName: entry.sourceSpecifier,
        exportedName: entry.exportedAs,
        moduleSpecifier: entry.moduleSpecifier ?? entry.fromModule,
        required: true,
      });
    }
  }
  renameExportIndexCache.set(index, byTarget);
  return byTarget;
}

function pushExportCandidate(candidates: CandidateEdit[], seenRanges: Set<string>, file: string, range: Range): void {
  const key = `${file}:${range.start.index ?? ""}:${range.end.index ?? ""}`;
  if (seenRanges.has(key)) return;
  seenRanges.add(key);
  candidates.push({ file, range, kind: "export" });
}

function findExportDeclarationRange(
  source: string,
  sourceName: string,
  exportedName: string,
  moduleSpecifier?: string,
): Range | null {
  const ranges: Range[] = [];
  const statementPattern = /\bexport\s+(?:type\s+)?\{([\s\S]*?)\}\s*(?:from\s+(["'])([^"']+)\2)?\s*;?/gu;
  for (const statement of source.matchAll(statementPattern)) {
    const statementStart = statement.index;
    const statementText = statement[0];
    const specifiers = statement[1];
    const from = statement[3];
    if (statementStart === undefined || specifiers === undefined) continue;
    if (moduleSpecifier) {
      if (from === undefined || !sameModuleSpecifier(from, moduleSpecifier)) continue;
    } else if (from !== undefined) {
      continue;
    }
    const specifierStart = statementText.indexOf(specifiers);
    const specifierPattern =
      /([$_\p{ID_Start}][$_\p{ID_Continue}]*)\s*(?:\s+as\s+([$_\p{ID_Start}][$_\p{ID_Continue}]*))?\s*(?:,|$)/gu;
    for (const specifier of specifiers.matchAll(specifierPattern)) {
      const candidateSource = specifier[1];
      const candidateExport = specifier[2] ?? candidateSource;
      if (candidateSource !== sourceName || candidateExport !== exportedName || specifier.index === undefined) {
        continue;
      }
      const sourceOffset = specifier[0].indexOf(sourceName);
      const start = statementStart + specifierStart + specifier.index + sourceOffset;
      ranges.push(rangeFromOffsets(source, start, start + sourceName.length));
    }
  }
  return ranges.length === 1 ? ranges[0]! : null;
}

function findImportDeclarationRange(source: string, specifier: string, oldName: string): Range | null {
  const offsets: number[] = [];
  const esPattern = /\bimport\s+(?:type\s+)?\{([\s\S]*?)\}\s+from\s+(["'])([^"']+)\2\s*;?/gu;
  for (const statement of source.matchAll(esPattern)) {
    const statementStart = statement.index;
    const statementText = statement[0];
    const specifiers = statement[1];
    const from = statement[3];
    if (
      statementStart === undefined ||
      specifiers === undefined ||
      from === undefined ||
      !sameModuleSpecifier(from, specifier)
    ) {
      continue;
    }
    const specifierStart = statementText.indexOf(specifiers);
    for (const relativeOffset of namedImportSpecifierOffsets(specifiers, oldName)) {
      offsets.push(statementStart + specifierStart + relativeOffset);
    }
  }

  const pythonPattern = /(?:^|\n)\s*from\s+([^\s]+)\s+import\s+([^\r\n;]+)/gu;
  for (const statement of source.matchAll(pythonPattern)) {
    const statementStart = statement.index;
    const statementText = statement[0];
    const from = statement[1];
    const specifiers = statement[2];
    if (
      statementStart === undefined ||
      from === undefined ||
      specifiers === undefined ||
      !sameModuleSpecifier(from, specifier)
    ) {
      continue;
    }
    const specifierStart = statementText.indexOf(specifiers);
    for (const relativeOffset of namedImportSpecifierOffsets(specifiers, oldName)) {
      offsets.push(statementStart + specifierStart + relativeOffset);
    }
  }

  const phpPattern = /\buse\s+(?:function\s+|const\s+)?([^;]+);/gu;
  for (const statement of source.matchAll(phpPattern)) {
    const statementStart = statement.index;
    const statementText = statement[0];
    const imports = statement[1];
    if (
      statementStart === undefined ||
      imports === undefined ||
      (!statementText.includes(specifier) && !statementText.includes(path.basename(specifier)))
    ) {
      continue;
    }
    const importsStart = statementText.indexOf(imports);
    for (const imported of imports.matchAll(/(?:^|,)\s*([^,\s]+)(?:\s+as\s+[$_\p{ID_Start}][$_\p{ID_Continue}]*)?/gu)) {
      const qualifiedName = imported[1];
      if (qualifiedName === undefined || imported.index === undefined) continue;
      const nameOffset = qualifiedName.lastIndexOf(oldName);
      const before = qualifiedName[nameOffset - 1];
      const exactImportedName =
        nameOffset >= 0 &&
        nameOffset + oldName.length === qualifiedName.length &&
        (nameOffset === 0 || before === "\\");
      if (!exactImportedName) continue;
      offsets.push(statementStart + importsStart + imported.index + imported[0].indexOf(qualifiedName) + nameOffset);
    }
  }

  const uniqueOffsets = [...new Set(offsets)];
  if (uniqueOffsets.length !== 1) return null;
  const start = uniqueOffsets[0]!;
  return rangeFromOffsets(source, start, start + oldName.length);
}

function namedImportSpecifierOffsets(specifiers: string, oldName: string): number[] {
  const offsets: number[] = [];
  const pattern =
    /(?:^|,)\s*(?:type\s+)?([$_\p{ID_Start}][$_\p{ID_Continue}]*)(?:\s+as\s+[$_\p{ID_Start}][$_\p{ID_Continue}]*)?\s*(?=,|$)/gu;
  for (const specifier of specifiers.matchAll(pattern)) {
    if (specifier[1] !== oldName || specifier.index === undefined) continue;
    offsets.push(specifier.index + specifier[0].indexOf(oldName));
  }
  return offsets;
}

function sameModuleSpecifier(actual: string, expected: string): boolean {
  if (actual === expected || path.basename(actual) === path.basename(expected)) return true;
  const actualStem = path.basename(actual, path.extname(actual));
  const expectedStem = path.basename(expected, path.extname(expected));
  return actualStem === expectedStem;
}

function rangeFromOffsets(source: string, startIndex: number, endIndex: number): Range {
  const startPrefix = source.slice(0, startIndex);
  const endPrefix = source.slice(0, endIndex);
  const startLineBreak = startPrefix.lastIndexOf("\n");
  const endLineBreak = endPrefix.lastIndexOf("\n");
  return {
    start: {
      line: startPrefix.split("\n").length,
      column: startIndex - startLineBreak,
      index: startIndex,
    },
    end: {
      line: endPrefix.split("\n").length,
      column: endIndex - endLineBreak,
      index: endIndex,
    },
  };
}

function isPreservedImportAlias(reference: Reference, text: string, oldName: string): boolean {
  const binding = reference.via?.import;
  if (!binding || binding.kind === "star" || binding.kind === "namespace") return false;
  if (reference.via?.importBinding === "imported" && binding.kind === "named" && binding.imported === oldName) {
    return false;
  }
  if (binding.kind === "default") return true;
  return (binding.explicitAlias || binding.local !== oldName) && text === binding.local;
}

function normalizeEdits(
  edits: RenameEdit[],
  unsafeSites: RenameUnsafeSite[],
  provenance: SemanticProvenance,
): RenameEdit[] {
  const byRange = new Map<string, RenameEdit>();
  for (const edit of edits) {
    // A range without byte indices, as a SQL reference has, is told apart by its line and column.
    const { start, end } = edit.range;
    const startKey = start.index ?? `${start.line}:${start.column}`;
    const endKey = end.index ?? `${end.line}:${end.column}`;
    const key = `${edit.file}:${startKey}:${endKey}:${edit.oldText}:${edit.newText}`;
    if (!byRange.has(key)) byRange.set(key, edit);
  }
  const normalized = [...byRange.values()].sort(compareEdits);
  for (let index = 1; index < normalized.length; index += 1) {
    const previous = normalized[index - 1]!;
    const current = normalized[index]!;
    if (previous.file !== current.file) continue;
    const previousEnd = previous.range.end.index;
    const currentStart = current.range.start.index;
    if (previousEnd === undefined || currentStart === undefined || currentStart >= previousEnd) continue;
    unsafeSites.push({
      location: { file: current.file, range: current.range },
      text: current.oldText,
      reason: "unsupported_syntax",
      provenance: { ...provenance, confidence: "low", reason: "Rename edits overlap." },
    });
  }
  return normalized;
}

function buildFilenameSuggestions(
  snapshot: AgentProjectSnapshot,
  def: SymbolDef,
  newName: string,
): RenameFilenameSuggestion[] {
  const isPublicType =
    def.kind === SymbolKind.Class || def.kind === SymbolKind.Interface || def.kind === SymbolKind.TypeAlias;
  const isExported = snapshot.index.byFile
    .get(fileIdentityKey(def.file))
    ?.exports.some((entry) => entry.type === "local" && defNodeId(entry.target) === defNodeId(def));
  if (!isPublicType || !isExported) return [];
  const parsed = path.parse(normalizeAgentFilePath(snapshot.root, def.file));
  if (parsed.name !== def.localName) return [];
  const to = path.posix.join(parsed.dir.replace(/\\/g, "/"), `${newName}${parsed.ext}`);
  const source = normalizeAgentFilePath(snapshot.root, def.file);
  const destinationKey = to.toLowerCase();
  const destinationExists = snapshot.files.some((file) => {
    const candidate = normalizeAgentFilePath(snapshot.root, file);
    return candidate !== source && candidate.toLowerCase() === destinationKey;
  });
  if (destinationExists) return [];
  return [
    {
      from: normalizeAgentFilePath(snapshot.root, def.file),
      to,
      caseOnlyRisk: parsed.name !== newName && parsed.name.toLowerCase() === newName.toLowerCase(),
    },
  ];
}

function semanticRenameProvenance(snapshot: AgentProjectSnapshot): SemanticProvenance {
  const degraded = !isAnalysisComplete(snapshot.analysis);
  return {
    capability: degraded ? "graph" : "semantic",
    backend: snapshot.analysis.backend,
    confidence: degraded ? "medium" : "high",
    ...(degraded ? { reason: snapshot.analysis.label } : {}),
  };
}

function textAtRange(source: string, range: Range): string {
  if (range.start.index !== undefined && range.end.index !== undefined) {
    return source.slice(range.start.index, range.end.index);
  }
  const lines = source.split(/\r?\n/);
  if (range.start.line !== range.end.line) return "";
  const line = lines[range.start.line - 1] ?? "";
  return line.slice(range.start.column - 1, range.end.column - 1);
}

function normalizeMaxEdits(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_RENAME_EDITS;
  if (!Number.isInteger(value) || value < 1) throw new Error("Rename maxEdits must be a positive integer.");
  return Math.min(value, MAX_RENAME_EDITS);
}

function compareEdits(left: RenameEdit, right: RenameEdit): number {
  return (
    compareStrings(left.file, right.file) ||
    left.range.start.line - right.range.start.line ||
    left.range.start.column - right.range.start.column ||
    compareStrings(left.kind, right.kind)
  );
}

function compareUnsafeSites(left: RenameUnsafeSite, right: RenameUnsafeSite): number {
  return (
    compareStrings(left.location.file, right.location.file) ||
    left.location.range.start.line - right.location.range.start.line ||
    left.location.range.start.column - right.location.range.start.column ||
    compareStrings(left.reason, right.reason)
  );
}

function compareConflicts(left: RenameConflict, right: RenameConflict): number {
  return (
    compareStrings(left.file, right.file) ||
    compareStrings(left.reason, right.reason) ||
    compareStrings(left.message, right.message)
  );
}

function zeroRange(): Range {
  return {
    start: { line: 1, column: 1, index: 0 },
    end: { line: 1, column: 1, index: 0 },
  };
}
