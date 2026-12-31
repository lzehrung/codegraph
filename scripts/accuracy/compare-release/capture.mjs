import path from "node:path";
import { identifierSites } from "../../answer-snapshot-lib.mjs";
import { stable } from "../outputs/compare.mjs";

const IMPORT_CLAUSES = new Set([
  "extern_crate_declaration",
  "future_import_statement",
  "import",
  "import_declaration",
  "import_from_statement",
  "import_header",
  "import_statement",
  "namespace_use_declaration",
  "use_declaration",
  "using_declaration",
  "using_directive",
]);

export const compareText = (a, b) => Number(a > b) - Number(a < b);
export const rel = (root, file) => (path.isAbsolute(file) ? path.relative(root, file) : file).split(path.sep).join("/");
export const location = (file, range) => [file, range?.start.line ?? 1, range?.start.column ?? 1];
const siteKey = (place) => place.join(":");
// A parser can put the identifier inside a larger reference token (for example, after PHP's `$`).
function covers([file, line, column], [refFile, startLine, startColumn, endLine, endColumn]) {
  if (file !== refFile || line < startLine || line > endLine) return false;
  if (line === startLine && column < startColumn) return false;
  return line !== endLine || column < endColumn;
}
const RENAME_STRIDE = 101;
const TARGET_REFUSAL =
  /^(?:Symbol handle is stale or missing\.|No matching symbol for handle\.|Call hierarchy requires |Implementation lookup requires |Member implementation lookup (?:requires |is ambiguous ))/;

export const FIXTURE_EDIT = {
  file: "panel.ts",
  line: 4,
  before: "return styles.card;",
  after: "return styles.badge;",
};

/** Share the same fixed positions even when one build fails to extract a declaration or identifier. */
export function unionPositions(parts, files = false) {
  const positions = new Map();
  for (const part of parts) {
    for (const row of part) {
      const key = files ? siteKey(row.slice(0, 3)) : JSON.stringify(row);
      if (!positions.has(key)) positions.set(key, row);
    }
  }
  return [...positions.values()].sort(
    (a, b) => compareText(a[0], b[0]) || a[1] - b[1] || a[2] - b[2] || compareText(a[3], b[3]),
  );
}

export function sampleDeclarations(declarations, sampleAll) {
  if (sampleAll) return declarations;
  // A kind change does not move the declaration or change the handle used to query it.
  let previous;
  let count = -1;
  return declarations.filter((row) => {
    const handle = JSON.stringify(row.slice(0, 4));
    if (handle !== previous) {
      count++;
      previous = handle;
    }
    return count % RENAME_STRIDE === 0;
  });
}

const defPlace = (root, def) => [...location(rel(root, def.file), def.range), def.localName, def.kind];
const defKey = (root, def) => JSON.stringify(defPlace(root, def));

export async function inventory({ api, index, parse, preparation, root }) {
  const names = [];
  const definitions = new Map();
  const unsupported = [];
  const files = new Map();
  for (const { file, locals } of index.byFile.values()) {
    const short = rel(root, file);
    files.set(short, file);
    for (const def of locals) definitions.set(defKey(root, def), def);
    if (!api.supportForFile(file, index.languageExtensions)) {
      unsupported.push(short);
      continue;
    }
    try {
      for (const { line, column, text } of identifierSites(await parse(file))) names.push([short, line, column, text]);
    } catch (error) {
      if (!preparation.isUnsupportedParserInputError(error)) throw error;
      unsupported.push(short);
    }
  }
  return { names, definitions, unsupported, files };
}

/** In these syntactic roles a name need not be an ordinary use of the goto destination. */
function nonUse(parsed, line, column, name) {
  if (name === "Self") return "Self";
  if (!parsed) return undefined;
  const start = { row: line - 1, column: column - 1 };
  let node = parsed.tree.rootNode.descendantForPosition(start, { row: line - 1, column });
  const { shorthandPropertyIdentifier, shorthandPropertyParent } = parsed.sup.nodeTypes;
  if (
    shorthandPropertyIdentifier?.includes(node.type) ||
    (shorthandPropertyParent && node.parent?.type === shorthandPropertyParent)
  ) {
    return "object or pattern shorthand";
  }
  for (; node; node = node.parent) if (IMPORT_CLAUSES.has(node.type)) return "name in its own import clause";
}

export async function captureGoto({ api, index, parse, root, inventory: data }, names, checkLists) {
  const rows = [];
  const checks = [];
  const skipped = new Set(data.unsupported);
  let lastFile;
  let parsed;
  const targets = new Map(data.definitions);
  const harmless = {};
  for (const place of names) {
    const [name, line, column, text] = place;
    const file = data.files.get(name);
    if (lastFile !== name) {
      lastFile = name;
      parsed = file && !skipped.has(name) ? await parse(file) : undefined;
    }
    if (!parsed) {
      rows.push([place, { status: "unavailable", reason: file ? "file has no syntax tree" : "file is not indexed" }]);
      continue;
    }
    const answer = await api.goToDefinition(index, { file, line, column }, parsed);
    if (answer.status !== "ok") {
      rows.push([place, answer]);
      continue;
    }
    const { definition, provenance } = answer;
    const target = defPlace(root, definition);
    const key = JSON.stringify(target);
    if (!targets.has(key)) targets.set(key, definition);
    const found = { status: "ok", definition: target, confidence: provenance?.confidence };
    rows.push([place, found]);
    if (!checkLists) continue;
    const likely = provenance?.confidence === "low";
    const { end } = definition.range;
    const isDeclaration = covers(place, [...target.slice(0, 3), end.line, end.column]);
    if (isDeclaration && !likely) continue;
    const sameName = parsed.sup.normalizeIdentifier(text) === parsed.sup.normalizeIdentifier(definition.localName);
    if (!likely && !sameName) continue;
    const skippedRole = sameName ? nonUse(parsed, line, column, text) : undefined;
    if (skippedRole) harmless[skippedRole] = (harmless[skippedRole] ?? 0) + 1;
    checks.push([place, key, likely, sameName && !isDeclaration && !skippedRole]);
  }
  return { rows, targets, checks, harmless };
}

export async function captureRefs({ api, index, root }, targets) {
  const rows = [];
  const complete = new Map();
  let sites = 0;
  for (const [key, def] of targets) {
    const result = await api.findReferences(index, { def });
    const place = JSON.parse(key);
    if (result.status !== "ok") {
      rows.push([place, result]);
      continue;
    }
    const coverage = result.referenceCoverage;
    const refs = result.references.map(({ file, range }) => [
      ...location(rel(root, file), range),
      range.end.line,
      range.end.column,
    ]);
    refs.sort((a, b) => compareText(a[0], b[0]) || a[1] - b[1] || a[2] - b[2] || a[3] - b[3] || a[4] - b[4]);
    if (coverage.state === "complete") {
      complete.set(key, { refs, starts: new Set(refs.map((site) => siteKey(site.slice(0, 3)))) });
    }
    sites += refs.length;
    rows.push([
      place,
      {
        status: "ok",
        definition: defPlace(root, result.definition),
        coverage: coverage.state,
        reasons: [...(coverage.reasons ?? [])].sort(compareText),
        sites: refs,
      },
    ]);
  }
  return { rows, complete, sites };
}

export function checkAgreement({ checks }, { complete }) {
  const issues = [];
  for (const [place, key, likely, ordinaryUse] of checks) {
    const list = complete.get(key);
    if (!list) continue;
    const hadSite = list.starts.has(siteKey(place.slice(0, 3))) || list.refs.some((site) => covers(place, site));
    if (likely) issues.push([place, "likely goto but complete list", { definition: JSON.parse(key), hadSite }]);
    if (ordinaryUse && !hadSite)
      issues.push([place, "goto use missing from complete list", { definition: JSON.parse(key) }]);
  }
  return issues;
}

export async function captureQueries(side, declarations) {
  const {
    agent,
    handle,
    snapshot,
    session,
    root,
    inventory: { definitions },
  } = side;
  const rows = [];
  for (const at of declarations) {
    const [file, line, column, name] = at;
    if (!definitions.has(JSON.stringify(at))) continue;
    const request = { root, handle: handle({ file, name, line, column }) };
    for (const [kind, query] of [
      ["rename", () => agent.previewRenameInSnapshot(snapshot, { ...request, newName: "codegraphRenamed" })],
      ["implementations", () => agent.findImplementationsWithSession(session, request)],
      ["callers", () => agent.findCallersWithSession(session, request)],
      ["callees", () => agent.findCalleesWithSession(session, request)],
    ]) {
      try {
        const answer = await query();
        // Compare what the preview says to edit, rather than candidate test recommendations.
        if (kind === "rename") {
          const { safe, edits, conflicts, unsafeSites, omittedCounts } = answer;
          rows.push([kind, at, { safe, edits, conflicts, unsafeSites, omittedCounts }]);
        } else {
          const { entries, callerContexts, implementations, omittedCounts } = answer;
          rows.push([kind, at, { entries, callerContexts, implementations, omittedCounts }]);
        }
      } catch (error) {
        // A variable is not callable, but a broken command is not an expected target refusal.
        if (!(error instanceof Error) || !TARGET_REFUSAL.test(error.message)) throw error;
        rows.push([kind, at, { rejected: error.message }]);
      }
    }
  }
  return rows.map(([kind, at, answer]) => [kind, at, JSON.parse(stable(answer, root))]);
}

export async function captureOutputs(side, diff) {
  const { api, agent, session, outline, snapshot, root } = side;
  const { index, symbolGraph } = snapshot;
  const rows = [];
  const put = (kind, at, answer) => rows.push([kind, at, JSON.parse(stable(answer, root))]);
  const at = (item) => location(rel(root, item.file), item.range);
  const nodePlaces = new Map();
  for (const def of side.inventory.definitions.values()) {
    const id = [def.file.replaceAll("\\", "/"), def.localName, def.range.start.index].join("::");
    nodePlaces.set(id, at(def));
  }
  const graphSite = (id) => {
    const place = nodePlaces.get(id);
    if (place) return place;
    const file = symbolGraph.nodes.get(id)?.file;
    return file ? [rel(root, file), 1, 1] : diff.place;
  };
  const listing = await agent.workspaceSymbolsWithSession(session, { root, fileGlob: "**/*", query: "", limit: 500 });
  for (const item of listing.symbols) put("symbols", [...at(item.location), item.name, item.kind], item);
  const { symbols: _symbols, ...summary } = listing;
  put("symbols.report", diff.place, summary);
  for (const item of api.listSymbols(index)) put("symbolList", [...at(item), item.name, item.kind], item);
  for (const { file } of index.byFile.values()) {
    for (const item of outline(snapshot, file)?.symbols ?? []) {
      put("outline", [rel(root, file), item.line, 1, item.name, item.kind], item);
    }
  }
  for (const item of api.getApiSurface(index)) {
    const { exports, ...file } = item;
    put("apisurface.file", at(item), file);
    for (const exp of exports) put("apisurface.export", [...at(item), exp.exportedAs], exp);
  }
  const graph = await api.collectGraph(root, snapshot.files, { logLevel: "silent" });
  const deps = (query, kind, file) => {
    for (const edge of query(graph, file, { depth: 1 })) {
      put(kind, [rel(root, file), 1, 1, rel(root, edge.file)], edge);
    }
  };
  for (const file of graph.nodes) {
    deps(api.getDependencies, "deps", file);
    deps(api.getReverseDependencies, "rdeps", file);
  }
  for (const cycle of api.findDetailedCycles(graph)) put("cycles", [rel(root, cycle.files[0]), 1, 1], cycle);
  for (const item of api.getUnresolvedImports(graph, { projectRoot: root })) {
    for (const importer of item.importers) put("unresolved", [...at(importer), item.name], importer);
  }
  for (const node of symbolGraph.nodes.values()) put("graph.node", [...graphSite(node.id), node.name, node.kind], node);
  for (const edge of symbolGraph.edges) {
    const where = edge.site ? at(edge.site) : graphSite(edge.from);
    put(`graph.edge.${edge.label ?? "unlabeled"}`, where, edge);
  }
  for (const item of symbolGraph.callerContextCalls ?? []) {
    put("graph.callerContext", at({ file: item.origin.file, range: item.range }), item);
  }
  const impact = await api.analyzeImpactFromDiff(root, index, { provider: "raw", diffText: diff.text });
  const review = await api.buildReviewReport(root, { diffText: diff.text, reviewDepth: "standard" }, { index });
  if (!impact.changedFiles.length || review.status !== "ok") throw new Error("The edit produced no review or impact.");
  put("impact", diff.place, impact);
  put("review", diff.place, review);
  return rows;
}
