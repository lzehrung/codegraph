/**
 * Runs one call-form matrix cell (`./types.ts`) through the same checks every cell needs:
 *
 *  - the primary check: `goToDefinition`, `findReferences`, and `buildSymbolGraphDetailed` agree
 *    on the use site, and the same-named decoy is excluded (`../helpers/consumer-agreement.ts`
 *    already proves these facts together; this module adapts a `MatrixCell` to its site shape);
 *  - an unrelated same-named decoy file added in another directory must not change the answer;
 *  - a warm disk-cache build must match a cold build after EACH of a sequence of file mutations
 *    (add a decoy, rewrite the declaring file, delete the decoy, and -- for languages that
 *    resolve by declaration, not path -- rename the declaring file), matching the pattern in
 *    `../warm-cache-import-resolution.test.ts`. The comparison runs after every mutation, not
 *    only once at the end, so a warm/cold divergence is caught at the step that introduced it
 *    instead of being masked by a later step;
 *  - when a cell gives a `moved` variant, the answer follows the moved declaration.
 *
 * Both metamorphic checks above compare a richer snapshot than a bare goto label: the goto
 * target, the sorted `file:line:column` reference sites of both the tracked declaration and the
 * cell's own decoy (duplicates kept), whether the decoy wrongly shows up among the tracked
 * declaration's references, the sorted set of `calls`/`instantiates` edges from the enclosing
 * caller, and every declared `extraEdges` present/absent assertion. The warm/cold check also
 * compares `referenceCoverage.state` for both declarations, since warm and cold see the exact same
 * project files. A mutation that leaves goto unchanged but adds a stray edge, drops/gains a
 * reference site, or changes warm/cold coverage still fails the comparison.
 *
 * A cell marked `knownGap` runs through `it.fails`, so every assertion for it is expected to
 * fail today and the suite still flags the day it starts passing.
 *
 * Scenario cells (scope and safety, `./scenarios/`) ask more questions of one program. Their
 * known wrong and cautious answers are listed exactly (`./scenarios/gaps.ts`), so a change in
 * either direction fails the suite.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildProjectIndex,
  buildProjectIndexIncremental,
  findReferences,
  goToDefinition,
  type ProjectIndex,
} from "../../src/index.js";
import { DECLARATION_RESOLVED_IMPORT_LANGUAGES } from "../../src/indexer/import-resolution-tables.js";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import { buildSymbolGraphDetailed, type DetailedSymbolGraph } from "../../src/graphs/symbol-graph-detailed.js";
import { previewRenameInSnapshot } from "../../src/agent/rename-preview.js";
import { createAgentSession, type AgentProjectSnapshot } from "../../src/agent/session.js";
import { symbolId } from "../../src/indexer/symbols.js";
import type { SymbolDef } from "../../src/indexer/types.js";
import type { Range } from "../../src/types.js";
import { normalizePath } from "../../src/util/paths.js";
import {
  assertConsumerAgreement,
  buildConsumerAgreementFixture,
  disposeConsumerAgreementFixture,
  type ConsumerAgreementEdge,
  type ConsumerAgreementFixture,
  type ConsumerAgreementSite,
} from "../helpers/consumer-agreement.js";
import { PREFERS_RUST, PHP_TRIAL, SWIFT_TRIAL, useTypeScriptEngine } from "../helpers/engine.js";
import { mkTmpDir } from "../helpers/filesystem.js";
import { elsewhereDecoyFiles } from "./decoys.js";
import { scenarioCells, type PlacedScenario } from "./scenarios/cells.js";
import { cellsOf, RUST_ENGINE_CELLS, RUST_ENGINE_GAPS, scenarioGaps } from "./scenarios/rust-engine-gaps.js";
import type {
  Language,
  LanguageScenarios,
  MatrixCell,
  MatrixExtraEdge,
  MovedVariant,
  ScenarioMeaning,
  ScenarioReferences,
  ScenarioRename,
  TokenAddress,
} from "./types.js";

const LINE_COMMENT: Readonly<Record<Language, string>> = {
  ts: "//",
  tsx: "//",
  js: "//",
  python: "#",
  php: "//",
  go: "//",
  java: "//",
  c: "//",
  cpp: "//",
  csharp: "//",
  kotlin: "//",
  ruby: "#",
  rust: "//",
  swift: "//",
  zig: "//",
};

const DISK_BUILD = { cache: "disk" as const };
const COLD_BUILD = { cache: "off" as const };

/** A fixture-directory prefix for one phase of one cell's checks, e.g. "cgcf-cpp-bare-call-cell-". Scenario ids
 * contain characters such as "/", which Windows rejects in directory names, so this slugifies first. */
function fixturePrefix(cell: MatrixCell, phase: string): string {
  const slug = cell.id
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `cgcf-${slug}-${phase}-`;
}

/** 1-based column of the `occurrence`-th (default first) match of `token` on a 1-based line. Also validates the
 * address: a cell author's wrong line or token number fails here with a clear message, not a confusing goto diff. */
function columnAt(source: string, line: number, token: string, occurrence: number, label: string): number {
  const text = source.split("\n")[line - 1];
  if (text === undefined) {
    throw new Error(`${label}: line ${line} does not exist (file has ${source.split("\n").length} lines)`);
  }
  let index = -1;
  for (let seen = 0; seen < occurrence; seen += 1) {
    index = text.indexOf(token, index + 1);
    if (index < 0) {
      throw new Error(
        `${label}: occurrence ${occurrence} of "${token}" not found on line ${line}: ${JSON.stringify(text)}`,
      );
    }
  }
  return index + 1;
}

function requireFile(files: Readonly<Record<string, string>>, name: string, label: string): string {
  const source = files[name];
  if (source === undefined) throw new Error(`${label}: no file "${name}" in this cell's fixture`);
  return source;
}

function addressSite(address: TokenAddress): { file: string; line: number; token: string; occurrence?: number } {
  return {
    file: address.file,
    line: address.line,
    token: address.token,
    ...(address.occurrence !== undefined ? { occurrence: address.occurrence } : {}),
  };
}

function agreementEdge(edge: MatrixCell["edge"]): ConsumerAgreementEdge | undefined {
  if (!edge) return undefined;
  return { label: edge.label, from: { file: edge.fromFile, name: edge.fromName }, atUse: edge.atUse };
}

/**
 * The primary cross-consumer check: goto/references/graph edge agree on the expected answer (or
 * `not_found`), and the same-named decoy is excluded. Delegates to
 * `../helpers/consumer-agreement.ts`, which already carries this logic.
 */
export async function runCellCore(cell: MatrixCell): Promise<void> {
  columnAt(
    requireFile(cell.files, cell.use.file, `${cell.id} use`),
    cell.use.line,
    cell.use.token,
    cell.use.occurrence ?? 1,
    `${cell.id} use`,
  );
  if (cell.expected !== "not_found") {
    columnAt(
      requireFile(cell.files, cell.expected.file, `${cell.id} expected`),
      cell.expected.line,
      cell.expected.token,
      cell.expected.occurrence ?? 1,
      `${cell.id} expected`,
    );
  }
  columnAt(
    requireFile(cell.files, cell.decoy.file, `${cell.id} decoy`),
    cell.decoy.line,
    cell.decoy.token,
    cell.decoy.occurrence ?? 1,
    `${cell.id} decoy`,
  );

  const fixture = await buildConsumerAgreementFixture(fixturePrefix(cell, "cell"), cell.files);
  try {
    const edge = agreementEdge(cell.edge);
    const site = { ...addressSite(cell.use), partialCoverageReason: cell.partialCoverageReason };
    if (cell.expected === "not_found") {
      const unresolved: ConsumerAgreementSite = {
        ...site,
        expected: "not_found",
        sameNameDeclaration: cell.decoy,
        unaccountedOccurrence: cell.decoyOccurrence,
        ...(cell.decoyAmbiguous ? {} : { provablyNotAReference: true }),
        ...(edge ? { edges: [{ ...edge, absent: true }] } : {}),
      };
      await assertConsumerAgreement(fixture, unresolved);
      return;
    }
    const edges: ConsumerAgreementEdge[] = [];
    if (edge) edges.push(edge);
    for (const extra of cell.extraEdges ?? []) {
      const from = extra.fromKind
        ? { file: extra.fromFile, name: extra.fromName, kind: extra.fromKind }
        : { file: extra.fromFile, name: extra.fromName };
      let to: ConsumerAgreementEdge["to"];
      if (extra.toFile && extra.toName) {
        to = extra.toKind
          ? { file: extra.toFile, name: extra.toName, kind: extra.toKind }
          : { file: extra.toFile, name: extra.toName };
      }
      edges.push({
        label: extra.label,
        from,
        ...(to ? { to } : {}),
        ...(extra.absent ? { absent: true } : {}),
      });
    }
    const resolved: ConsumerAgreementSite = {
      ...site,
      expected: { file: cell.expected.file, line: cell.expected.line },
      unaccountedOccurrence: cell.targetOccurrence,
      requireCompleteCoverage: !cell.partialCoverageReason,
      ...(cell.keywordUse ? { keywordReceiver: true } : {}),
      ...(edges.length ? { edges } : {}),
    };
    await assertConsumerAgreement(fixture, resolved);
    const decoyExcluded: ConsumerAgreementSite = {
      ...site,
      mustNotMatch: cell.decoy,
      unaccountedOccurrence: cell.decoyOccurrence,
      ...(cell.decoyAmbiguous ? {} : { provablyNotAReference: true }),
      ...(edge ? { absentEdge: edge } : {}),
    };
    await assertConsumerAgreement(fixture, decoyExcluded);
  } finally {
    await disposeConsumerAgreementFixture(fixture);
  }
}

/**
 * A comparable answer for one use site, richer than a bare goto label so a metamorphic check
 * catches a regression goto alone would miss:
 *  - `goto`: the resolved declaration, relative to the project root, or "not_found";
 *  - `referenceSites` and `referenceCoverage`: sorted `file:line:column` sites (duplicates kept) and coverage state
 *    that `findReferences` reports for the tracked declaration (`expected`, or `decoy` when `expected` is `not_found`);
 *  - `decoyReferenceSites` and `decoyReferenceCoverage`: sorted `file:line:column` sites and coverage state that
 *    `findReferences` reports for the cell's own decoy declaration (when distinct from the tracked declaration);
 *  - `decoyInReferences`: whether the cell's own decoy declaration wrongly shows up among the tracked declaration's
 *    reference sites -- a sign the decoy and the real declaration were conflated;
 *  - `callerEdges`: sorted `label->file#name@start` strings (start is the target's start index) for every
 *    `calls`/`instantiates` edge from the enclosing caller the cell names, or `null` when the cell has no `edge`;
 *  - `extraEdgeStates`: presence of each declared `extraEdges` entry on the detailed graph, or `null` when the cell
 *    declares none.
 */
type AnswerSnapshot = {
  goto: string;
  referenceSites: readonly string[];
  referenceCoverage: string | null;
  decoyReferenceSites: readonly string[] | null;
  decoyReferenceCoverage: string | null;
  decoyInReferences: boolean;
  callerEdges: readonly string[] | null;
  extraEdgeStates: readonly string[] | null;
};

type ResolvedExtraEdge = {
  label: MatrixExtraEdge["label"];
  fromFile: string;
  fromName: string;
  fromKind?: string;
  toFile?: string;
  toName?: string;
  toKind?: string;
  absent?: boolean;
};

function findGraphNodeBySpec(
  graph: DetailedSymbolGraph,
  file: string,
  name: string,
  kind: string | undefined,
  label: string,
): DetailedSymbolGraph["nodes"] extends Map<string, infer Node> ? Node : never {
  const targetFile = normalizePath(file);
  const matches = [...graph.nodes.values()].filter(
    (node) => node.name === name && normalizePath(node.file) === targetFile && (!kind || node.kind === kind),
  );
  if (matches.length !== 1) {
    const kindNote = kind ? ` (${kind})` : "";
    const foundKinds = matches.length ? ` (kinds: ${matches.map((node) => node.kind).join(", ")})` : "";
    throw new Error(
      `${label}: expected exactly one detailed-graph node named "${name}"${kindNote} in ${file}, found ${matches.length}${foundKinds}`,
    );
  }
  return matches[0]!;
}

function resolveDefaultTargetNodeId(
  graph: DetailedSymbolGraph,
  goto: Awaited<ReturnType<typeof goToDefinition>>,
): string | null {
  if (goto.status !== "ok") return null;
  const directId = defNodeId(goto.definition);
  if (graph.nodes.has(directId)) return directId;
  const targetFile = normalizePath(goto.definition.file);
  const matches = [...graph.nodes.values()].filter(
    (node) => node.name === goto.definition.localName && normalizePath(node.file) === targetFile,
  );
  return matches.length === 1 ? matches[0]!.id : null;
}

function resolveExtraEdges(
  extraEdges: readonly MatrixExtraEdge[] | undefined,
  resolvePath: (relative: string) => string,
): ResolvedExtraEdge[] | undefined {
  if (!extraEdges?.length) return undefined;
  return extraEdges.map((extra) => ({
    label: extra.label,
    fromFile: resolvePath(extra.fromFile),
    fromName: extra.fromName,
    ...(extra.fromKind ? { fromKind: extra.fromKind } : {}),
    ...(extra.toFile ? { toFile: resolvePath(extra.toFile) } : {}),
    ...(extra.toName ? { toName: extra.toName } : {}),
    ...(extra.toKind ? { toKind: extra.toKind } : {}),
    ...(extra.absent ? { absent: true } : {}),
  }));
}

function evaluateExtraEdges(args: {
  graph: DetailedSymbolGraph;
  goto: Awaited<ReturnType<typeof goToDefinition>>;
  extraEdges: readonly ResolvedExtraEdge[];
  relative: (file: string) => string;
  assertMatches: boolean;
  contextLabel: string;
}): string[] {
  const defaultTargetId = resolveDefaultTargetNodeId(args.graph, args.goto);
  const states: string[] = [];
  for (const extra of args.extraEdges) {
    const fromNode = findGraphNodeBySpec(args.graph, extra.fromFile, extra.fromName, extra.fromKind, args.contextLabel);
    let toId: string | null = defaultTargetId;
    let toLabel =
      args.goto.status === "ok"
        ? `${args.relative(args.goto.definition.file)}#${args.goto.definition.localName}`
        : "(none)";
    if (extra.toFile && extra.toName) {
      const toNode = findGraphNodeBySpec(args.graph, extra.toFile, extra.toName, extra.toKind, args.contextLabel);
      toId = toNode.id;
      toLabel = `${args.relative(extra.toFile)}#${extra.toName}`;
    }
    if (!toId) {
      throw new Error(
        `${args.contextLabel}: extra edge "${extra.label}" from ${extra.fromName} has no resolved target`,
      );
    }
    const present = args.graph.edges.some(
      (edge) => edge.from === fromNode.id && edge.to === toId && edge.label === extra.label,
    );
    const fromKindSuffix = extra.fromKind ? `(${extra.fromKind})` : "";
    const edgeDesc = `${args.relative(extra.fromFile)}#${extra.fromName}${fromKindSuffix} -[${extra.label}]-> ${toLabel}`;
    if (args.assertMatches) {
      const fromEdges = args.graph.edges
        .filter((edge) => edge.from === fromNode.id)
        .map((edge) => `${edge.label ?? "(none)"}->${args.graph.nodes.get(edge.to)?.name ?? edge.to}`)
        .join(", ");
      const expectation = extra.absent ? `expected NO ${edgeDesc}` : `expected ${edgeDesc}`;
      expect(present, `${args.contextLabel}: ${expectation}; edges from ${extra.fromName}: [${fromEdges}]`).toBe(
        !extra.absent,
      );
    }
    states.push(`${edgeDesc}=${present}`);
  }
  return states;
}

async function snapshotAnswer(args: {
  index: ProjectIndex;
  graph: DetailedSymbolGraph;
  root: string;
  useFile: string;
  useLine: number;
  useColumn: number;
  /** The declaration whose `findReferences` call anchors `referenceSites`, resolved to this
   * build's current file path (a declaring file may have been renamed by the mutation sequence). */
  declaration: { file: string; line: number; column: number };
  /** The cell's own same-named decoy, resolved to this build's current file path. */
  decoySite: { file: string; line: number; column?: number };
  /** Whether to also snapshot exact references (and coverage when `includeCoverage` is true) for
   * the decoy declaration (distinct from `declaration`). */
  snapshotDecoyReferences?: boolean;
  /** Whether to record `referenceCoverage.state` in the snapshot. Enabled for warm/cold parity
   * (same files), omitted for unrelated-decoy noise checks where adding an unrelated file in
   * another directory/namespace can legitimately widen project-level coverage to `partial`. */
  includeCoverage?: boolean;
  /** The enclosing caller a `calls`/`instantiates` edge must originate from, when the cell names one. */
  caller?: { fromFile: string; fromName: string } | undefined;
  /** Additional present/absent edges from `cell.extraEdges`, resolved to current file paths. */
  extraEdges?: readonly ResolvedExtraEdge[] | undefined;
  /** When true, assert every `extraEdges` expectation holds on `args.graph`. */
  assertExtraEdges?: boolean;
  /** Label for assertion messages when `assertExtraEdges` is set. */
  contextLabel?: string;
}): Promise<AnswerSnapshot> {
  const rootNorm = normalizePath(args.root).replace(/\/$/, "");
  const relative = (file: string) => {
    const normalized = normalizePath(file);
    return normalized.startsWith(rootNorm + "/") ? normalized.slice(rootNorm.length + 1) : normalized;
  };

  const goto = await goToDefinition(args.index, { file: args.useFile, line: args.useLine, column: args.useColumn });
  const gotoLabel =
    goto.status === "ok" ? `${relative(goto.definition.file)}:${goto.definition.range.start.line}` : "not_found";

  const refs = await findReferences(args.index, {
    file: args.declaration.file,
    line: args.declaration.line,
    column: args.declaration.column,
  });
  // Every reference keeps its column and its duplicates, so two uses on one line stay two entries.
  const referenceSites =
    refs.status === "ok"
      ? refs.references
          .map(
            (reference) => `${relative(reference.file)}:${reference.range.start.line}:${reference.range.start.column}`,
          )
          .sort()
      : [];
  let referenceCoverage: string | null = null;
  if (args.includeCoverage) {
    referenceCoverage = refs.status === "ok" ? refs.referenceCoverage.state : refs.status;
  }
  const decoyLine = `${relative(args.decoySite.file)}:${args.decoySite.line}:`;
  const decoyInReferences = referenceSites.some((site) => site.startsWith(decoyLine));

  let decoyReferenceSites: readonly string[] | null = null;
  let decoyReferenceCoverage: string | null = null;
  if (args.snapshotDecoyReferences && args.decoySite.column !== undefined) {
    const decoyRefs = await findReferences(args.index, {
      file: args.decoySite.file,
      line: args.decoySite.line,
      column: args.decoySite.column,
    });
    decoyReferenceSites =
      decoyRefs.status === "ok"
        ? decoyRefs.references
            .map(
              (reference) =>
                `${relative(reference.file)}:${reference.range.start.line}:${reference.range.start.column}`,
            )
            .sort()
        : [];
    if (args.includeCoverage) {
      decoyReferenceCoverage = decoyRefs.status === "ok" ? decoyRefs.referenceCoverage.state : decoyRefs.status;
    }
  }

  let callerEdges: readonly string[] | null = null;
  const caller = args.caller;
  if (caller) {
    const fromMatches = [...args.graph.nodes.values()].filter(
      (node) => node.name === caller.fromName && normalizePath(node.file) === normalizePath(caller.fromFile),
    );
    if (fromMatches.length !== 1) {
      throw new Error(
        `expected exactly one caller node named "${caller.fromName}" in ${caller.fromFile}, found ${fromMatches.length}`,
      );
    }
    const fromNode = fromMatches[0]!;
    callerEdges = args.graph.edges
      .filter((edge) => edge.from === fromNode.id && (edge.label === "calls" || edge.label === "instantiates"))
      .map((edge) => {
        const toNode = args.graph.nodes.get(edge.to);
        // The node id ends with the declaration's start index, which separates a target from a
        // same-named decoy in the same file.
        const start = edge.to.slice(edge.to.lastIndexOf("::") + 2);
        return `${edge.label}->${toNode ? `${relative(toNode.file)}#${toNode.name}@${start}` : edge.to}`;
      })
      .sort();
  }

  let extraEdgeStates: readonly string[] | null = null;
  if (args.extraEdges?.length) {
    extraEdgeStates = evaluateExtraEdges({
      graph: args.graph,
      goto,
      extraEdges: args.extraEdges,
      relative,
      assertMatches: args.assertExtraEdges ?? false,
      contextLabel: args.contextLabel ?? "extraEdges",
    });
  }

  return {
    goto: gotoLabel,
    referenceSites,
    referenceCoverage,
    decoyReferenceSites,
    decoyReferenceCoverage,
    decoyInReferences,
    callerEdges,
    extraEdgeStates,
  };
}

async function cellSnapshot(
  fixture: ConsumerAgreementFixture,
  cell: MatrixCell,
  assertExtraEdges = false,
): Promise<AnswerSnapshot> {
  const useFile = fixture.paths[cell.use.file]!;
  const useSource = fixture.sources[cell.use.file]!;
  const useColumn = columnAt(useSource, cell.use.line, cell.use.token, cell.use.occurrence ?? 1, `${cell.id} use`);

  const trackedAddress = cell.expected === "not_found" ? cell.decoy : cell.expected;
  const trackedSource = fixture.sources[trackedAddress.file]!;
  const trackedColumn = columnAt(
    trackedSource,
    trackedAddress.line,
    trackedAddress.token,
    trackedAddress.occurrence ?? 1,
    `${cell.id} tracked declaration`,
  );
  const decoySource = fixture.sources[cell.decoy.file]!;
  const decoyColumn = columnAt(
    decoySource,
    cell.decoy.line,
    cell.decoy.token,
    cell.decoy.occurrence ?? 1,
    `${cell.id} decoy`,
  );

  const caller = cell.edge ? { fromFile: fixture.paths[cell.edge.fromFile]!, fromName: cell.edge.fromName } : undefined;
  const extraEdges = resolveExtraEdges(cell.extraEdges, (rel) => fixture.paths[rel]!);

  return snapshotAnswer({
    index: fixture.index,
    graph: fixture.graph,
    root: fixture.root,
    useFile,
    useLine: cell.use.line,
    useColumn,
    declaration: { file: fixture.paths[trackedAddress.file]!, line: trackedAddress.line, column: trackedColumn },
    decoySite: { file: fixture.paths[cell.decoy.file]!, line: cell.decoy.line, column: decoyColumn },
    snapshotDecoyReferences: cell.expected !== "not_found",
    includeCoverage: false,
    caller,
    extraEdges,
    assertExtraEdges,
    contextLabel: cell.id,
  });
}

/** Metamorphic check (a): an unrelated same-named decoy file, added in a directory nothing else in the
 * project reaches, must not change the use site's answer. */
export async function runUnrelatedDecoyMetamorphic(cell: MatrixCell): Promise<void> {
  const baseline = await buildConsumerAgreementFixture(fixturePrefix(cell, "base"), cell.files);
  try {
    const before = await cellSnapshot(baseline, cell, true);
    const name = cell.expected === "not_found" ? cell.decoy.token : cell.expected.token;
    const decoyFiles = elsewhereDecoyFiles(cell.language, name, cell.decoyKind);
    const noisy = await buildConsumerAgreementFixture(fixturePrefix(cell, "noise"), { ...cell.files, ...decoyFiles });
    try {
      const after = await cellSnapshot(noisy, cell, true);
      expect(after, `${cell.id}: an unrelated same-named decoy elsewhere must not change the answer`).toEqual(before);
    } finally {
      await disposeConsumerAgreementFixture(noisy);
    }
  } finally {
    await disposeConsumerAgreementFixture(baseline);
  }
}

/**
 * Metamorphic check (b): a warm disk-cache build must match a cold build after EACH of a
 * sequence of mutations applied to one project (add a decoy, rewrite the declaring file, delete
 * the decoy, and, for declaration-resolved languages, rename the declaring file). Warm and cold
 * share one on-disk project (`root`): the cold build just re-reads it with `cache: "off"`, so
 * comparing after every step costs one extra from-scratch build per step, not a second project.
 */
export async function runWarmColdMetamorphic(cell: MatrixCell): Promise<void> {
  const root = await mkTmpDir(fixturePrefix(cell, "wc"));
  try {
    const current = new Map<string, string>();
    for (const [relative, source] of Object.entries(cell.files)) {
      const absolute = path.join(root, relative);
      await fsp.mkdir(path.dirname(absolute), { recursive: true });
      await fsp.writeFile(absolute, source, "utf8");
      current.set(relative, absolute);
    }

    const declarationName = cell.expected === "not_found" ? cell.decoy.token : cell.expected.token;
    const declaringRelative = cell.expected === "not_found" ? cell.decoy.file : cell.expected.file;
    const trackedAddress = cell.expected === "not_found" ? cell.decoy : cell.expected;
    const trackedSource = requireFile(cell.files, trackedAddress.file, `${cell.id} tracked declaration`);
    const trackedColumn = columnAt(
      trackedSource,
      trackedAddress.line,
      trackedAddress.token,
      trackedAddress.occurrence ?? 1,
      `${cell.id} tracked declaration`,
    );
    const decoySource = requireFile(cell.files, cell.decoy.file, `${cell.id} decoy`);
    const decoyColumn = columnAt(
      decoySource,
      cell.decoy.line,
      cell.decoy.token,
      cell.decoy.occurrence ?? 1,
      `${cell.id} decoy`,
    );
    const useSource = requireFile(cell.files, cell.use.file, `${cell.id} use`);
    const useColumn = columnAt(useSource, cell.use.line, cell.use.token, cell.use.occurrence ?? 1, `${cell.id} use`);

    let warmIndex = await buildProjectIndex(root, DISK_BUILD);

    /** Snapshots the current on-disk state through both the just-rebuilt `warmIndex` and a fresh
     * cold build, asserts every declared `extraEdges` expectation on both graphs, and asserts
     * their full snapshots (including reference sites and coverage states) agree. Called after
     * every mutation below, so a divergence is caught at the step that introduced it instead of
     * being masked by a later step. */
    const compareWarmToCold = async (step: string): Promise<void> => {
      const coldIndex = await buildProjectIndex(root, COLD_BUILD);
      const warmGraph = await buildSymbolGraphDetailed(warmIndex);
      const coldGraph = await buildSymbolGraphDetailed(coldIndex);
      const useFile = current.get(cell.use.file)!;
      const declaration = {
        file: current.get(trackedAddress.file)!,
        line: trackedAddress.line,
        column: trackedColumn,
      };
      const decoySite = { file: current.get(cell.decoy.file)!, line: cell.decoy.line, column: decoyColumn };
      const caller = cell.edge
        ? { fromFile: current.get(cell.edge.fromFile)!, fromName: cell.edge.fromName }
        : undefined;
      const extraEdges = resolveExtraEdges(cell.extraEdges, (rel) => current.get(rel)!);
      const warmSnapshot = await snapshotAnswer({
        index: warmIndex,
        graph: warmGraph,
        root,
        useFile,
        useLine: cell.use.line,
        useColumn,
        declaration,
        decoySite,
        snapshotDecoyReferences: cell.expected !== "not_found",
        includeCoverage: true,
        caller,
        extraEdges,
        assertExtraEdges: true,
        contextLabel: `${cell.id} (warm after ${step})`,
      });
      const coldSnapshot = await snapshotAnswer({
        index: coldIndex,
        graph: coldGraph,
        root,
        useFile,
        useLine: cell.use.line,
        useColumn,
        declaration,
        decoySite,
        snapshotDecoyReferences: cell.expected !== "not_found",
        includeCoverage: true,
        caller,
        extraEdges,
        assertExtraEdges: true,
        contextLabel: `${cell.id} (cold after ${step})`,
      });
      expect(warmSnapshot, `${cell.id}: warm disk-cache build must match a cold build after ${step}`).toEqual(
        coldSnapshot,
      );
    };

    // Add an unrelated same-named decoy file.
    const decoyFiles = elsewhereDecoyFiles(cell.language, declarationName, cell.decoyKind);
    const decoyAbsolutePaths: string[] = [];
    for (const [relative, source] of Object.entries(decoyFiles)) {
      const absolute = path.join(root, relative);
      await fsp.mkdir(path.dirname(absolute), { recursive: true });
      await fsp.writeFile(absolute, source, "utf8");
      decoyAbsolutePaths.push(absolute);
    }
    warmIndex = await buildProjectIndexIncremental(root, DISK_BUILD);
    await compareWarmToCold("adding an unrelated same-named decoy file");

    // Rewrite the declaring file: append a trailing comment, which never shifts an earlier line.
    const declaringAbsolute = current.get(declaringRelative)!;
    const originalSource = requireFile(cell.files, declaringRelative, `${cell.id} declaring file`);
    const comment = LINE_COMMENT[cell.language];
    await fsp.writeFile(declaringAbsolute, `${originalSource}\n${comment} metamorphic-rewrite\n`, "utf8");
    warmIndex = await buildProjectIndexIncremental(root, DISK_BUILD);
    await compareWarmToCold("rewriting the declaring file");

    // Delete the decoy.
    for (const absolute of decoyAbsolutePaths) await fsp.rm(absolute, { force: true });
    warmIndex = await buildProjectIndexIncremental(root, DISK_BUILD);
    await compareWarmToCold("deleting the unrelated decoy file");

    // Rename the declaring file, only where the language resolves by declaration, not path (see the top-of-file
    // comment): renaming a path-resolved import's target would break the import itself.
    if (DECLARATION_RESOLVED_IMPORT_LANGUAGES.has(cell.language) && !cell.renameRequiresUpdatedImports) {
      const renamed = declaringAbsolute.replace(/(\.[^./\\]+)$/, "-renamed$1");
      await fsp.rename(declaringAbsolute, renamed);
      current.set(declaringRelative, renamed);
      warmIndex = await buildProjectIndexIncremental(root, DISK_BUILD);
      await compareWarmToCold("renaming the declaring file");
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

/** Metamorphic check (c): when a cell gives a `moved` variant, the answer must follow the moved declaration. */
export async function runMovedVariant(cell: MatrixCell, moved: MovedVariant): Promise<void> {
  columnAt(
    requireFile(moved.files, moved.expected.file, `${cell.id} moved.expected`),
    moved.expected.line,
    moved.expected.token,
    moved.expected.occurrence ?? 1,
    `${cell.id} moved.expected`,
  );
  const fixture = await buildConsumerAgreementFixture(fixturePrefix(cell, "moved"), moved.files);
  try {
    const edge = agreementEdge(cell.edge);
    const site: ConsumerAgreementSite = {
      ...addressSite(cell.use),
      expected: { file: moved.expected.file, line: moved.expected.line },
      requireCompleteCoverage: true,
      ...(edge ? { edges: [edge] } : {}),
    };
    await assertConsumerAgreement(fixture, site);
    const decoy = moved.decoy ?? cell.decoy;
    columnAt(
      requireFile(moved.files, decoy.file, `${cell.id} moved decoy`),
      decoy.line,
      decoy.token,
      decoy.occurrence ?? 1,
      `${cell.id} moved decoy`,
    );
    await assertConsumerAgreement(fixture, {
      ...addressSite(cell.use),
      mustNotMatch: decoy,
      ...(cell.decoyAmbiguous ? {} : { provablyNotAReference: true }),
      ...(edge ? { absentEdge: edge } : {}),
    });
  } finally {
    await disposeConsumerAgreementFixture(fixture);
  }
}

/**
 * Registers every check for every cell under the enclosing `describe`.
 *
 * A `knownGap` cell runs only the primary check, through `it.fails`: the gap is already known to
 * break goto, references, or the graph edge, so a metamorphic check could pass or fail on its own
 * schedule (an unrelated-noise or warm/cold comparison of two equally wrong answers often still
 * agrees), which would make `it.fails` flag a confusing, unrelated "no longer failing" result.
 * Metamorphic checks only run once the primary answer is correct.
 */
export function registerMatrixSuite(cells: readonly MatrixCell[]): void {
  for (const cell of cellsOf(cells, PREFERS_RUST, PHP_TRIAL)) {
    describe(cell.id, () => {
      const difference = RUST_ENGINE_CELLS[cell.id];
      const checkCell = (): Promise<void> => {
        if (difference) useTypeScriptEngine(difference);
        return runCellCore(cell);
      };
      // The other checks follow the edges of the cell, which lead to another declaration if the body stands elsewhere.
      const isElsewhere = difference === "a C or C++ function that several files declare";
      const ask =
        (check: () => Promise<void>): (() => Promise<void>) =>
        () => {
          if (isElsewhere) useTypeScriptEngine(difference);
          return check();
        };
      const gap = cell.knownGap;
      if (gap) {
        it.fails(
          `${cell.id}: resolves and agrees across goto, references, and the detailed graph (${gap.reason})`,
          checkCell,
        );
        return;
      }
      it(`${cell.id}: resolves and agrees across goto, references, and the detailed graph`, checkCell);
      it(
        `${cell.id}: an unrelated same-named decoy elsewhere does not change the answer`,
        ask(() => {
          // The only method of a name is a likely answer, and with a second one there is none.
          if (difference === "a Ruby call that stays open") useTypeScriptEngine(difference);
          return runUnrelatedDecoyMetamorphic(cell);
        }),
      );
      it(
        `${cell.id}: a warm disk-cache build matches a cold build across a mutation sequence`,
        ask(() => runWarmColdMetamorphic(cell)),
      );
      const moved = cell.moved;
      if (moved) {
        it(
          `${cell.id}: moving the declaration keeps the answer on the moved declaration`,
          ask(() => runMovedVariant(cell, moved)),
        );
      }
    });
  }
}

/** The calls a scenario asks of an engine, so that another engine can answer the same table. */
export type ScenarioEngine = {
  createAgentSession: typeof createAgentSession;
  buildSymbolGraphDetailed: typeof buildSymbolGraphDetailed;
  goToDefinition: typeof goToDefinition;
  findReferences: typeof findReferences;
  previewRenameInSnapshot: typeof previewRenameInSnapshot;
};

export const CURRENT_ENGINE: ScenarioEngine = {
  createAgentSession,
  buildSymbolGraphDetailed,
  goToDefinition,
  findReferences,
  previewRenameInSnapshot,
};

/** A marked name: where it is after the markers are removed, and its spelling. */
export type ScenarioPlace = { file: string; line: number; column: number; token: string };

const SCENARIO_MARKER = /@\[([A-Za-z0-9_]+)\]/g;
const SCENARIO_TOKEN = /^(?:@"[^"]*"|`[^`]*`|r#\w+|[$@]?(?:\\u[0-9a-fA-F]{4}|[\p{ID_Continue}$])+)/u;

/** The files of a scenario without their markers, and the place of each tag. */
export function readScenarioSources(files: Readonly<Record<string, string>>): {
  sources: Record<string, string>;
  places: Map<string, ScenarioPlace>;
} {
  const sources: Record<string, string> = {};
  const places = new Map<string, ScenarioPlace>();
  for (const [file, marked] of Object.entries(files)) {
    let source = "";
    let copied = 0;
    for (const match of marked.matchAll(SCENARIO_MARKER)) {
      source += marked.slice(copied, match.index);
      copied = match.index + match[0].length;
      const tag = match[1]!;
      const token = SCENARIO_TOKEN.exec(marked.slice(copied))?.[0];
      if (!token) throw new Error(`${file}: no name follows the marker ${tag}`);
      if (places.has(tag)) throw new Error(`${file}: duplicate tag ${tag}`);
      const line = source.split("\n").length;
      places.set(tag, { file, line, column: source.length - source.lastIndexOf("\n"), token });
    }
    sources[file] = source + marked.slice(copied);
  }
  return { sources, places };
}

/** The tags a cell treats as declarations, in the order their names appear. */
function declarationTags(cell: PlacedScenario, places: ReadonlyMap<string, ScenarioPlace>): string[] {
  const tags = new Set<string>([...Object.keys(cell.refs ?? {}), ...(cell.renames ?? []).map((rename) => rename.of)]);
  for (const meaning of Object.values(cell.uses ?? {})) {
    for (const tag of meantTags(meaning)) tags.add(tag);
  }
  return [...places.keys()].filter((tag) => tags.has(tag));
}

/** Every declaration a use may open or call, without the ones nothing proves. */
function meantTags(meaning: ScenarioMeaning): string[] {
  if (meaning === null) return [];
  if (typeof meaning === "string") return [meaning];
  if ("either" in meaning) return [...meaning.either];
  if ("builds" in meaning) return [...meaning.builds];
  return meaning.filter((tag): tag is string => tag !== null);
}

/** Whether an engine may leave the use without a target. */
function mayMeanNothing(meaning: ScenarioMeaning): boolean {
  if (typeof meaning === "string") return false;
  return !Array.isArray(meaning) || meaning.includes(null);
}

type ScenarioWorld = {
  root: string;
  engine: ScenarioEngine;
  snapshot: AgentProjectSnapshot;
  index: ProjectIndex;
  graph: DetailedSymbolGraph;
  sources: Readonly<Record<string, string>>;
  places: ReadonlyMap<string, ScenarioPlace>;
  declarations: readonly string[];
  /** The declaration tag of each definition id the engine answers with. */
  identities: Map<string, string>;
};

function relativeFile(world: ScenarioWorld, file: string): string {
  const root = normalizePath(world.root).replace(/\/$/, "");
  const normalized = normalizePath(file);
  return normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : normalized;
}

function absolutePosition(world: ScenarioWorld, tag: string) {
  const place = world.places.get(tag)!;
  return { file: normalizePath(path.join(world.root, place.file)), line: place.line, column: place.column };
}

/** Whether a range starts on the marked name. */
function startsOn(range: Range, place: ScenarioPlace): boolean {
  const { line, column } = range.start;
  return line === place.line && column >= place.column && column < place.column + place.token.length;
}

/** Whether a range is the marked name, or a qualified name such as `\Lib\load` that ends with it. */
function namesPlace(range: Range, place: ScenarioPlace): boolean {
  if (startsOn(range, place)) return true;
  const oneLine = range.start.line === place.line && range.end.line === place.line;
  return oneLine && range.start.column < place.column && range.end.column === place.column + place.token.length;
}

/** Whether a declaration's range holds the marked name. */
function holds(range: Range, place: ScenarioPlace): boolean {
  const after =
    place.line > range.start.line || (place.line === range.start.line && place.column >= range.start.column);
  const before = place.line < range.end.line || (place.line === range.end.line && place.column < range.end.column);
  return after && before;
}

/** Names a location by its tag: the marked name the range is, else the declaration it holds. */
function nameLocation(world: ScenarioWorld, file: string, range: Range): string {
  const relative = relativeFile(world, file);
  const inFile = [...world.places].filter(([, place]) => place.file === relative);
  const declared = inFile.filter(([tag]) => world.declarations.includes(tag));
  const match =
    declared.find(([, place]) => namesPlace(range, place)) ??
    inFile.find(([, place]) => namesPlace(range, place)) ??
    declared.find(([, place]) => holds(range, place));
  return match?.[0] ?? `${relative}:${range.start.line}:${range.start.column}`;
}

function nameDefinition(world: ScenarioWorld, def: SymbolDef): string {
  return world.identities.get(defNodeId(def)) ?? nameLocation(world, def.file, def.range);
}

/** A graph node's declaration tag; null for an import node, which names no declaration of its own. */
function nameNode(world: ScenarioWorld, id: string): string | null {
  const known = world.identities.get(id);
  if (known) return known;
  const node = world.graph.nodes.get(id);
  if (!node) return id;
  if (node.kind === "import" || node.kind === "namespaceImport") return null;
  const source = world.sources[relativeFile(world, node.file)];
  const index = Number(id.slice(id.lastIndexOf("::") + 2));
  if (source === undefined || !Number.isInteger(index)) return `${relativeFile(world, node.file)}#${node.name}`;
  const lines = source.slice(0, index).split("\n");
  const position = { line: lines.length, column: lines[lines.length - 1]!.length + 1, index };
  return nameLocation(world, node.file, { start: position, end: position });
}

/** Whether the marked use is followed by an argument list. */
function isCall(world: ScenarioWorld, place: ScenarioPlace): boolean {
  const line = world.sources[place.file]!.split("\n")[place.line - 1]!;
  return /^\s*\(/.test(line.slice(place.column - 1 + place.token.length));
}

async function checkDefinition(world: ScenarioWorld, tag: string, meaning: ScenarioMeaning): Promise<string[]> {
  const goto = await world.engine.goToDefinition(world.index, absolutePosition(world, tag));
  if (goto.status !== "ok") return mayMeanNothing(meaning) ? [] : [`cautious: definition ${tag}: not found`];
  const unproven = meaning === null || (typeof meaning === "object" && "either" in meaning);
  const byBuild = meaning !== null && typeof meaning === "object" && "builds" in meaning;
  const meant = byBuild ? meaning.builds.slice(0, 1) : meantTags(meaning);
  const opened = nameDefinition(world, goto.definition);
  if (unproven || !meant.includes(opened)) return [`wrong: definition ${tag}: opens ${opened}`];
  return [];
}

/**
 * The graph's claims at one use: every edge or module-level call recorded there must reach a
 * declaration the use can mean.
 */
function checkEdges(world: ScenarioWorld, tag: string, meaning: ScenarioMeaning): string[] {
  const place = world.places.get(tag)!;
  const file = absolutePosition(world, tag).file;
  const claims = [
    ...world.graph.edges.flatMap((edge) => (edge.site ? [{ ...edge.site, to: edge.to }] : [])),
    ...(world.graph.callerContextCalls ?? []).map((call) => ({
      file: call.origin.file,
      range: call.range,
      to: call.to,
    })),
  ];
  const targets = new Set<string>();
  for (const claim of claims) {
    if (normalizePath(claim.file) !== file || !namesPlace(claim.range, place)) continue;
    const name = nameNode(world, claim.to);
    if (name) targets.add(name);
  }
  const meant = meantTags(meaning);
  const failures: string[] = [];
  const either = meaning !== null && typeof meaning === "object" && "either" in meaning;
  const partOfAChoice = either && targets.size < meant.length;
  for (const name of targets) {
    if (!meant.includes(name) || partOfAChoice) failures.push(`wrong: graph ${tag}: edge to ${name}`);
  }
  const provenCall = !mayMeanNothing(meaning) && meant.length && isCall(world, place);
  // A call of a variable or property value needs no edge; a call of a function or class does.
  const callable = [...world.identities].some(([id, name]) => {
    const kind = world.graph.nodes.get(id)?.kind;
    return meant.includes(name) && (kind === "function" || kind === "class");
  });
  if (provenCall && callable && !targets.size) failures.push(`cautious: graph ${tag}: no call edge`);
  return failures;
}

/** A list means exact sites with complete coverage. */
function referenceSpec(expected: ScenarioReferences) {
  if (Array.isArray(expected)) return { sites: expected as readonly string[], optional: [], possible: [] };
  const spec = expected as Exclude<ScenarioReferences, readonly string[]>;
  return { sites: spec.sites ?? [], optional: spec.optional ?? [], possible: spec.possible ?? [] };
}

async function checkReferences(world: ScenarioWorld, tag: string, expected: ScenarioReferences): Promise<string[]> {
  const { sites, optional, possible } = referenceSpec(expected);
  const found = await world.engine.findReferences(world.index, absolutePosition(world, tag));
  if (found.status !== "ok") return [`cautious: references ${tag}: not found`];
  const target = nameDefinition(world, found.definition);
  if (target !== tag) return [`wrong: references ${tag}: are those of ${target}`];
  const declaration = world.places.get(tag)!;
  const listed = new Set<string>();
  for (const reference of found.references) {
    if (relativeFile(world, reference.file) === declaration.file && namesPlace(reference.range, declaration)) continue;
    listed.add(nameLocation(world, reference.file, reference.range));
  }
  const complete = found.referenceCoverage.state === "complete";
  const failures: string[] = [];
  const allowed = new Set([...sites, ...optional, ...possible]);
  for (const name of [...listed].sort()) {
    if (!allowed.has(name)) failures.push(`wrong: references ${tag}: lists ${name}`);
  }
  const missing = sites.filter((site) => !listed.has(site));
  if (missing.length) {
    const kind = complete ? "wrong" : "cautious";
    const suffix = complete ? ", says complete" : "";
    failures.push(`${kind}: references ${tag}: misses ${missing.join(", ")}${suffix}`);
  }
  const unlisted = possible.filter((site) => !listed.has(site));
  if (complete && !missing.length && unlisted.length) failures.push(`wrong: references ${tag}: says complete`);
  if (!complete && !missing.length && !possible.length) failures.push(`cautious: references ${tag}: says partial`);
  return failures;
}

/** The sources after replacing each place's name, last first so earlier offsets stay valid. */
function applyReplacements(
  sources: Readonly<Record<string, string>>,
  replacements: readonly { file: string; start: number; end: number; text: string }[],
): Record<string, string> {
  const edited = { ...sources };
  for (const change of [...replacements].sort((left, right) => right.start - left.start)) {
    const source = edited[change.file] ?? "";
    edited[change.file] = source.slice(0, change.start) + change.text + source.slice(change.end);
  }
  return edited;
}

export function expectedEditSites(
  edits: NonNullable<ScenarioRename["edits"]>,
  to: string,
  sources: Readonly<Record<string, string>>,
  places: ReadonlyMap<string, ScenarioPlace>,
) {
  return edits.map((edit) => {
    const [tag, text, token]: readonly (string | undefined)[] = typeof edit === "string" ? [edit] : edit;
    const place = places.get(tag!);
    if (!place) throw new Error(`no tag ${tag} for an edit to ${to}`);
    const lines = sources[place.file]!.split("\n");
    const start = lines.slice(0, place.line - 1).reduce((total, line) => total + line.length + 1, place.column - 1);
    return { file: place.file, start, end: start + (token ?? place.token).length, text: text ?? to };
  });
}

async function checkRename(world: ScenarioWorld, rename: ScenarioRename): Promise<string[]> {
  const label = `rename ${rename.of} to ${rename.to}`;
  const goto = await world.engine.goToDefinition(world.index, absolutePosition(world, rename.of));
  if (goto.status !== "ok") return rename.unsafe ? [] : [`cautious: ${label}: no symbol at the declaration`];
  const target = nameDefinition(world, goto.definition);
  // Two declarations of one symbol (build variants) or of one name renamed together may answer as each other.
  const accepted = [...(rename.unsafe ? (rename.edits ?? []) : []), ...(rename.alternative ?? [])];
  const sameSymbol = accepted.some((edit) => (typeof edit === "string" ? edit : edit[0]) === target);
  if (target !== rename.of && !sameSymbol) return [`wrong: ${label}: renames ${target} instead`];
  let preview;
  try {
    preview = await world.engine.previewRenameInSnapshot(world.snapshot, {
      root: world.root,
      handle: symbolId(goto.definition),
      newName: rename.to,
    });
  } catch {
    return rename.unsafe ? [] : [`cautious: ${label}: refused`];
  }
  if (!preview.safe) return rename.unsafe ? [] : [`cautious: ${label}: says unsafe`];
  if (rename.unsafe && !rename.edits) return [`wrong: ${label}: says safe`];
  const actual = preview.edits.map((edit) => ({
    file: relativeFile(world, path.resolve(world.root, edit.file)),
    start: edit.range.start.index!,
    end: edit.range.end.index!,
    text: edit.newText,
    name: nameLocation(world, path.resolve(world.root, edit.file), edit.range),
  }));
  const after = applyReplacements(world.sources, actual);
  const matches = (edits: NonNullable<ScenarioRename["edits"]>) => {
    const wanted = applyReplacements(world.sources, expectedEditSites(edits, rename.to, world.sources, world.places));
    return Object.keys(world.sources).every((file) => after[file] === wanted[file]);
  };
  if (matches(rename.edits ?? []) || (rename.alternative && matches(rename.alternative))) return [];
  if (rename.unsafe) return [`wrong: ${label}: says safe`];
  const edited = actual.map((edit) => (edit.text === rename.to ? edit.name : `${edit.name}="${edit.text}"`)).sort();
  return [`wrong: ${label}: says safe but edits [${edited.join(", ")}]`];
}

/**
 * Asks every question of a scenario cell and lists the answers that differ from the language:
 * `wrong:` for a claim the source disproves, `cautious:` for a refusal where an answer exists.
 */
export async function evaluateScenario(
  cell: PlacedScenario,
  engine: ScenarioEngine = CURRENT_ENGINE,
): Promise<string[]> {
  const { sources, places } = readScenarioSources(cell.files);
  const root = await mkTmpDir(`cgsc-${cell.id.replace(/[^a-z0-9]+/g, "-")}-`);
  try {
    for (const [relative, source] of Object.entries(sources)) {
      const target = path.join(root, relative);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, source, "utf8");
    }
    // A session, as the CLI and MCP use it: it keeps the syntax trees of the build, which a bare index does not.
    const snapshot = await engine.createAgentSession({ root, buildOptions: { cache: "off" } }).loadProject();
    const { index } = snapshot;
    const graph = await engine.buildSymbolGraphDetailed(index);
    const declarations = declarationTags(cell, places);
    const world: ScenarioWorld = {
      root,
      engine,
      snapshot,
      index,
      graph,
      sources,
      places,
      declarations,
      identities: new Map(),
    };
    for (const tag of declarations) {
      const goto = await engine.goToDefinition(index, absolutePosition(world, tag));
      if (goto.status !== "ok") continue;
      const place = places.get(tag)!;
      const atTag = relativeFile(world, goto.definition.file) === place.file && holds(goto.definition.range, place);
      if (atTag) world.identities.set(defNodeId(goto.definition), tag);
    }
    const failures: string[] = [];
    for (const [tag, meaning] of Object.entries(cell.uses ?? {})) {
      failures.push(...(await checkDefinition(world, tag, meaning)), ...checkEdges(world, tag, meaning));
    }
    for (const [tag, expected] of Object.entries(cell.refs ?? {})) {
      failures.push(...(await checkReferences(world, tag, expected)));
    }
    for (const rename of cell.renames ?? []) failures.push(...(await checkRename(world, rename)));
    return failures;
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
}

/** Registers one test per scenario cell of a language under the enclosing `describe`. */
export function registerScenarioSuite(language: Language, scenarios: LanguageScenarios): void {
  const isOnTrial = (language === "swift" && SWIFT_TRIAL) || (language === "php" && PHP_TRIAL);
  const gaps = isOnTrial ? RUST_ENGINE_GAPS : scenarioGaps(PREFERS_RUST);
  for (const cell of scenarioCells(language, scenarios)) {
    const gap = gaps[cell.id];
    it(`${cell.id}: answers match the language, apart from its listed gaps`, async () => {
      expect(await evaluateScenario(cell)).toEqual(gap?.failures ?? []);
    });
  }
}
