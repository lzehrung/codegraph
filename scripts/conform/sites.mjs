import { identifierSites, loadAnswerApi, metadataToken, quoted, span } from "../answer-snapshot-lib.mjs";
import { contextCallLine, describeSymbolNode, symbolEdgeLine, symbolPositions } from "../graph-edge-snapshot.mjs";
import { caseKey, compared } from "./contract.mjs";
import { decode, digest, relative } from "./format.mjs";
import { loadEngine, runCase } from "./replay.mjs";
import { family, plannedCases, projectStates, recordedGaps, siteCases, siteCount, visitOf, visits } from "./states.mjs";

/**
 * A name and what the recorded engine answered there. An answer that is the usual one is left out.
 * @typedef {object} Identifier
 * @property {number} line
 * @property {number} column
 * @property {string} name
 * @property {string} definition with the cursor before the first letter
 * @property {string} [inside] before the last letter, unless it is the same
 *
 * @typedef {object} Mention a comment, string or keyword that spells the name of a declaration in the project
 * @property {number} line
 * @property {number} column
 * @property {string} name
 * @property {string} [definition] unless nothing is found
 * @property {string} [gap] why the definition is known to be wrong
 *
 * @typedef {object} Declaration
 * @property {number} line
 * @property {number} column
 * @property {string} name
 * @property {string} declaration
 * @property {string[]} references
 * @property {[path: string, line: number, column: number] | null} use the last use elsewhere
 * @property {string[]} [fromUse] the references asked from that use, unless they are the same
 * @property {string} newName
 * @property {string[]} rename
 * @property {true} [refused] the recorded engine does not allow `newName`: `rename` has only edits and doubts
 * @property {string | null} takenName another name in the same file
 * @property {string[]} [taken] doubts and conflicts of a rename to it
 *
 * @typedef {object} SiteFile
 * @property {string} path
 * @property {string} [language]
 * @property {string} syntax
 * @property {{ identifiers: number, mentions: number, declarations: number }} counts
 * @property {Identifier[]} identifiers
 * @property {Mention[]} mentions
 * @property {Declaration[]} declarations
 *
 * @typedef {object} ProjectState
 * @property {string[]} asked each case and generation that must give these answers, a fresh build first. After an
 * update (`g1 after g2`), the replaced index must still give its own definitions, or refuse because a file changed.
 * @property {string[]} families
 * @property {Record<string, string>} gaps lines where these answers are known to be wrong
 * @property {Record<string, Failure[]>} [stale] by visit, what the recorded engine itself answered instead
 * @property {string} positions digest of everything asked
 * @property {SiteFile[]} files
 * @property {string[]} graph
 *
 * @typedef {object} Failure
 * @property {string} id the recorded case
 * @property {string} [state] the project
 * @property {string} [visit] the case and generation
 * @property {string} [test]
 * @property {string} [at] file:line:column
 * @property {string} [name]
 * @property {string} [question]
 * @property {string} [expected]
 * @property {string} [actual]
 * @property {string} [gap] why the expected answer is known to be wrong
 * @property {string} [key] by the contract, names the difference in the list of judged ones
 * @property {string} [error] set when a case could not be asked
 */

// SQL uses have no index.
const offsets = ({ start, end }) => (start.index === undefined ? "" : `@${start.index}:${end.index}`);
const exact = (range) => span(range) + offsets(range);
const start = ({ start: { line, column } }) => `${line}:${column}`;
const NOTHING = "not_found";

// Answers are text, one line for each fact, so that a difference reads the same in every engine.
// Confidence and free-form reasons are advisory in a recording and are left out here.
function writer(root) {
  const names = new Map();
  const place = (file) => {
    if (!names.has(file)) names.set(file, relative(root, file));
    return names.get(file);
  };
  const declaration = (def) => `${exact(def.range)} ${def.kind} ${quoted(def.localName)}`;
  const target = (def) => `${place(def.file)}:${declaration(def)}`;
  const evidence = ({ via, provenance }) => {
    const proof = provenance && { backend: provenance.backend, resolution: provenance.resolution };
    return metadataToken("via", via, place) + metadataToken("prov", proof, place);
  };
  return {
    place,
    declaration,
    goto: (result) => (result.status === "ok" ? target(result.definition) + evidence(result) : result.status),
    references(result) {
      if (result.status !== "ok") return [result.status];
      const { state, reasons = [], affectedFiles = [], unaccountedOccurrence: doubt } = result.referenceCoverage;
      const affected = affectedFiles.map(place);
      return [
        `${state} reasons=${JSON.stringify(reasons)} affected=${JSON.stringify(affected)}`,
        ...(doubt ? [`doubt ${place(doubt.file)}:${exact(doubt.range)}`] : []),
        `definition ${target(result.definition)}`,
        ...result.references.map((site) => `use ${place(site.file)}:${exact(site.range)}${evidence(site)}`),
      ];
    },
    rename: ({ safe, edits, unsafeSites, conflicts, omittedCounts }) => [
      `${safe ? "safe" : "unsafe"} omitted=${omittedCounts.edits}`,
      ...edits.map((e) => `edit ${e.file}:${exact(e.range)} ${e.kind} ${quoted(e.oldText)} -> ${quoted(e.newText)}`),
      ...unsafeSites.map(({ location, text, reason, uncheckedFiles = [] }) => {
        const unchecked = JSON.stringify(uncheckedFiles);
        return `doubt ${location.file}:${exact(location.range)} ${reason} ${quoted(text)} unchecked=${unchecked}`;
      }),
      ...conflicts.map(({ file, location, reason, existingHandle = "none" }) => {
        return `conflict ${file}:${location ? exact(location.range) : "?"} ${reason} existing=${existingHandle}`;
      }),
    ],
    /** Each row starts with the place and the name that it is about. */
    graph(index, graph, { defNodeId, definitionWithId }) {
      const known = symbolPositions(index, defNodeId, graph, definitionWithId);
      const describe = (id) => describeSymbolNode(id, graph, known, place);
      const rows = [];
      const add = (id, text, { file, range } = graph.nodes.get(id)) => {
        const position = range ? start(range) : (known.get(id) ?? "import");
        const end = range ? offsets(range) : "";
        rows.push([`${place(file)}:${position}`, graph.nodes.get(id).name, text + end].join("\t"));
      };
      for (const [id, { file, name, id: _, callableAlternatives: twins, ...facts }] of graph.nodes) {
        const twin = twins ? ` twins=${describe(twins.representative)},${describe(twins.alternate)}` : "";
        add(id, `node ${describe(id)}${metadataToken("facts", facts, place)}${twin}`);
      }
      for (const edge of graph.edges)
        add(edge.site ? edge.to : edge.from, symbolEdgeLine(edge, graph, known, place), edge.site);
      for (const call of graph.callerContextCalls ?? []) {
        const site = { file: call.origin.file, range: call.range };
        add(call.to, contextCallLine(call, graph, known, place), site);
      }
      return rows;
    },
  };
}

// Unused names in the style of the old one. A quote, as in `fun` or @class, is not part of a name.
function newNames(name) {
  const [, before, first, after] = /^([^\p{L}_]*)(.?).*?([^\p{L}\p{N}_]*)$/su.exec(name);
  const plain = first === first.toLowerCase() ? "conformRenamed" : "ConformRenamed";
  const styled = before + plain + after;
  return /^[`@]/u.test(name) ? [styled, plain] : [styled];
}

const isRefusal = (line) => line.startsWith("conflict ") && line.includes(" invalid_identifier ");
const isRefused = (rename) => Array.isArray(rename) && rename.some(isRefusal);
/** What a preview says about the project, whether or not the language allows the new name. */
const aboutProject = (rename) => (Array.isArray(rename) ? rename.slice(1).filter((line) => !isRefusal(line)) : rename);
/** Why a rename is not safe. Its edits are those of the other rename. */
const doubts = (rename) => (Array.isArray(rename) ? rename.filter((line) => !line.startsWith("edit ")) : rename);

/** The preview for the first name that the language allows, or for the last one. */
async function firstAllowed(names, preview) {
  let found = { to: null, rename: [] };
  for (const to of names) {
    found = { to, rename: await preview(to) };
    if (!isRefused(found.rename)) break;
  }
  return found;
}

/** The last listed use that is not the declaration itself. */
function lastUse(references, path, def) {
  const own = `use ${path}:${start(def.range)}-`;
  const isOther = (line) => line.startsWith("use ") && !line.startsWith(own);
  const use = Array.isArray(references) ? references.findLast(isOther) : undefined;
  if (!use) return null;
  const [, file, line, column] = /^use (.+?):(\d+):(\d+)-/u.exec(use);
  return [file, Number(line), Number(column)];
}

/** The edge corpus marks sites in comments. A comment belongs to its own line, or to the next one when it stands alone. */
function markers(path, lines, identifiers) {
  return lines.flatMap((text, row) => {
    const tags = [...text.matchAll(/@(def|ref|goto|coverage|rename|known-gap)\s+([\w.-]+)/gu)];
    const isTrailing = identifiers.some(({ line, column }) => line === row + 1 && column <= tags[0]?.index);
    return tags.map(([, kind, id]) => ({ kind, id, at: `${path}:${row + (isTrailing ? 1 : 2)}` }));
  });
}

/** The marked lines, and the declarations that their markers name: a better answer changes both. */
function knownGaps(tags) {
  const declared = new Map(tags.filter(({ kind }) => kind === "def").map(({ id, at }) => [id, at]));
  const gaps = {};
  for (const { id: gap, at } of tags.filter(({ kind }) => kind === "known-gap")) {
    gaps[at] = gap;
    for (const { id, at: line } of tags) if (line === at && declared.has(id)) gaps[declared.get(id)] = gap;
  }
  return gaps;
}

// Every other place that spells the name of a declaration. An engine that looks for words and not names finds these.
function mentions(lines, identifiers, declared) {
  const found = [];
  const names = Map.groupBy(identifiers, ({ line }) => line);
  for (const [row, text] of lines.entries()) {
    const taken = names.get(row + 1) ?? [];
    for (const { 0: name, index } of text.matchAll(/[\p{ID_Start}_$@][\p{ID_Continue}$]*/gu)) {
      const column = index + 1;
      const isName = taken.some(
        (other) => column < other.column + other.name.length && other.column < column + name.length,
      );
      if (!isName && declared.has(name)) found.push({ line: row + 1, column, name });
    }
  }
  return found;
}

/** An answer about the code around a comment, string or keyword, and not about the word itself. */
function isAround({ node, name, definition }) {
  const word = quoted(name).slice(1, -1);
  const [, found] = /"((?:[^"\\]|\\.)*)"/u.exec(definition);
  // SCSS reads `-` and `_` as one character, and a word can be a part of a name in Terraform.
  const isPart = found.replaceAll("-", "_").includes(word.replaceAll("-", "_"));
  return /comment/u.test(node) || !isPart || (/string/u.test(node) && found !== word);
}

const kinds = ["identifiers", "mentions", "declarations"];
const questions = (files) =>
  files.map((file) => [
    file.path,
    ...kinds.map((kind) =>
      file[kind].map(({ line, column, name, declaration, newName, takenName, use }) => [
        line,
        column,
        name,
        declaration,
        newName,
        takenName,
        use,
      ]),
    ),
  ]);

/**
 * Where to ask. Only a recording reads the names from an engine's syntax tree, once, and checks each against the source.
 * A replay asks at the stored positions, so an engine that loses a name cannot shorten its own exam.
 */
async function positions(api, root, index) {
  const { place, declaration } = writer(root);
  const files = [];
  const tags = [];
  const families = new Set();
  const modules = Array.from(index.byFile.values());
  const declared = new Set(modules.flatMap((module) => module.locals.map((def) => def.localName)));
  for (const module of modules) {
    const path = place(module.file);
    const language = api.supportForFile(module.file, index.languageExtensions)?.id;
    if (language) families.add(family(language));
    const file = { path, language, syntax: "available", counts: {}, identifiers: [], mentions: [], declarations: [] };
    try {
      const parsed = await api.ensureParsedContextForIndex(index, module.file);
      const lines = parsed.source.split(/\r\n|[\r\n]/u);
      for (const { line, column, text: name } of identifierSites(parsed)) {
        const spelled = lines[line - 1].slice(column - 1, column - 1 + name.length);
        if (spelled.toLowerCase() !== name.toLowerCase()) throw new Error(`${path}:${line}:${column} is not ${name}`);
        file.identifiers.push({ line, column, name });
      }
      file.mentions = mentions(lines, file.identifiers, declared).map((row) => {
        const point = { row: row.line - 1, column: row.column - 1 };
        return { ...row, node: parsed.tree.rootNode.descendantForPosition(point, point).type };
      });
      tags.push(...markers(path, lines, file.identifiers));
    } catch (error) {
      // Declarations of an oversized or link-only file are still known. There is no tree to read other names from.
      if (!["SyntaxTreeUnavailableError", "UnsupportedParserInputError"].includes(error.name)) throw error;
      file.syntax = error.name;
    }
    file.declarations = module.locals.map((def, i) => {
      const { line, column } = def.range.start;
      const name = def.localName;
      const others = [...module.locals.slice(i + 1), ...module.locals.slice(0, i)].map((other) => other.localName);
      const takenNames = new Set(others.filter((other) => other !== name));
      return { line, column, name, declaration: declaration(def), takenNames };
    });
    files.push(file);
  }
  return { families: [...families], gaps: knownGaps(tags), files };
}

/** The exam is fixed: a position can be neither dropped nor added without a new recording. */
function checkPositions(state) {
  for (const file of state.files) {
    for (const kind of kinds) {
      const problem = file[kind].length < file.counts[kind] ? "missing" : "extra";
      if (file[kind].length !== file.counts[kind])
        throw new Error(`${file.path}: ${problem} position: ${file[kind].length} of ${file.counts[kind]} ${kind}`);
    }
  }
  if (digest(JSON.stringify(questions(state.files))) !== state.positions) throw new Error("a position changed");
}

async function attempt(run) {
  try {
    return await run();
  } catch (error) {
    return `throws ${error.constructor.name}`;
  }
}

function asker(api, root, index) {
  const text = writer(root);
  const fileOf = (path) => decode(root, { $path: path });
  const find = (path, line, column) =>
    attempt(async () => text.goto(await api.goToDefinition(index, { file: fileOf(path), line, column })));
  return { text, fileOf, find };
}

/** Ask an index about every stored position. */
async function answers(api, root, index, files) {
  const { text, fileOf, find } = asker(api, root, index);
  const { modules: indexed } = await api.project(index, "modules");
  const modules = new Map(indexed.map((module) => [text.place(module.file), module]));
  const symbolGraph = await api.buildSymbolGraphDetailed(index, { logLevel: "silent" });
  const selected = Array.from(index.byFile.values(), (module) => module.file);
  const analysis = api.summarizeAnalysis({ index });
  const snapshot = { root, files: selected, index, fileGraph: index.graph, symbolGraph, analysis };
  const uses = (request) => attempt(async () => text.references(await api.findReferences(index, request)));
  const results = [];
  for (const { path, ...asked } of files) {
    const module = modules.get(path);
    modules.delete(path);
    const file = { identifiers: [], mentions: [], declarations: [] };
    results.push(file);
    if (!module) continue;
    for (const { line, column, name } of asked.identifiers) {
      const definition = await find(path, line, column);
      const inside = name.length > 1 ? await find(path, line, column + name.length - 1) : definition;
      file.identifiers.push({ definition, inside });
    }
    for (const { line, column } of asked.mentions) file.mentions.push({ definition: await find(path, line, column) });
    const locals = Map.groupBy(module.locals, text.declaration);
    for (const row of asked.declarations) {
      const { name, declaration, use, newName, takenName } = row;
      const def = locals.get(declaration)?.shift();
      if (!def) {
        file.declarations.push({});
        continue;
      }
      const references = await uses({ def });
      // Only a recording chooses the use and the new names, from its own first answers.
      const last = use === undefined ? lastUse(references, path, def) : use;
      const fromUse = last ? await uses({ file: fileOf(last[0]), line: last[1], column: last[2] }) : references;
      const preview = (to) => {
        const request = { root, handle: api.symbolId(def), newName: to };
        return attempt(async () => text.rename(await api.previewRenameInSnapshot(snapshot, request)));
      };
      const free = await firstAllowed(newName ? [newName] : newNames(name), preview);
      const taken = await firstAllowed(row.takenNames ?? [takenName].filter(Boolean), preview);
      const answer = { declaration, references, use: last, fromUse, newName: free.to, rename: free.rename };
      file.declarations.push({ ...answer, takenName: taken.to, taken: taken.rename });
    }
    file.extra = Array.from(locals.values()).flat();
  }
  const graph = await attempt(() => text.graph(index, symbolGraph, api));
  return { files: results, unknown: Array.from(modules.keys()), graph };
}

/** Put the first answers next to their questions, without the usual ones. */
function store({ files, ...state }, { files: answered, graph }) {
  for (const [i, file] of files.entries()) {
    for (const kind of kinds) {
      file.counts[kind] = file[kind].length;
      for (const [j, row] of file[kind].entries()) Object.assign(row, answered[i][kind][j]);
    }
    for (const row of file.identifiers) if (row.inside === row.definition) delete row.inside;
    for (const row of file.mentions) {
      if (row.definition === NOTHING) delete row.definition;
      else if (isAround(row)) row.gap = "the declaration around a comment, string or keyword";
      delete row.node;
    }
    for (const row of file.declarations) {
      if (!firstDifference(row.references, row.fromUse)) delete row.fromUse;
      if (isRefused(row.rename)) Object.assign(row, { refused: true, rename: aboutProject(row.rename) });
      if (isRefused(row.taken)) row.takenName = null;
      if (row.takenName) row.taken = doubts(row.taken);
      else delete row.taken;
      delete row.takenNames;
    }
  }
  return { ...state, positions: digest(JSON.stringify(questions(files))), files, graph };
}

const brief = (answer) => (typeof answer === "string" ? answer : (answer[0] ?? "nothing"));

// The first line that differs. A line that only moved is reported at its old and new place.
function firstDifference(expected, actual) {
  if (typeof expected === "string" || typeof actual === "string")
    return expected === actual ? null : [brief(expected), brief(actual)];
  for (let i = 0; i < Math.max(expected.length, actual.length); i++) {
    if (expected[i] === actual[i]) continue;
    const isMissing = expected[i] !== undefined && !actual.includes(expected[i]);
    const isExtra = actual[i] !== undefined && !expected.includes(actual[i]);
    if (isMissing && !isExtra) return [expected[i], "nothing"];
    if (isExtra && !isMissing) return ["nothing", actual[i]];
    return [expected[i] ?? "nothing", actual[i] ?? "nothing"];
  }
  return null;
}

/** Collects the questions whose answer differs, by file, line, column and name. A known gap is named, never skipped. */
function reporter(state, visit, byContract) {
  const found = [];
  const form = byContract ? compared : (answer) => answer;
  const keyOf = ({ at, question }) => (question === "graph" ? question : `${at} ${question}`);
  const stale = new Map((state.stale?.[visit] ?? []).map((row) => [keyOf(row), row]));
  const gapAt = (...texts) => {
    const words = texts.join(" ").split(/[\s=]/u);
    return state.gaps[Object.keys(state.gaps).find((line) => words.some((word) => word.startsWith(`${line}:`)))];
  };
  /** Both answers in the compared form, with the first line by which they differ. */
  const between = (expected, actual) => {
    const forms = [form(expected), form(actual)];
    return { forms, change: firstDifference(...forms) };
  };
  const report = (at, name, question, { forms, change }, known) => {
    const own = stale.get(keyOf({ at, question }));
    // Here the recorded engine was wrong itself. The same answer again is no news, and the right one is better.
    if (own && !change)
      found.push({ ...own, expected: own.actual, actual: own.expected, gap: "stale after an update" });
    if (!change || change[1] === form(own?.actual)) return;
    const [expected, got] = change;
    const failed = expected.startsWith("throws ") ? "an error in the recorded engine" : undefined;
    const gap = known ?? failed ?? gapAt(at, expected, got);
    const key = byContract ? caseKey(at, question, ...forms) : undefined;
    found.push({ at, name, question, expected, actual: got, ...(gap && { gap }), ...(key && { key }) });
  };
  return { found, between, report };
}

/** The differences from the answers to every stored question. */
function differences(state, actual, visit, byContract) {
  const { found, between, report } = reporter(state, visit, byContract);
  for (const [i, { path, identifiers, mentions, declarations }] of state.files.entries()) {
    const file = actual.files[i];
    if (!file.extra) {
      report(`${path}:1:1`, path, "module", between("indexed", "nothing"));
      continue;
    }
    for (const [j, { line, column, name, definition, inside = definition }] of identifiers.entries()) {
      const answer = file.identifiers[j];
      const last = column + name.length - 1;
      report(`${path}:${line}:${column}`, name, "definition", between(definition, answer.definition));
      report(`${path}:${line}:${last}`, name, "definition inside the name", between(inside, answer.inside));
    }
    for (const [j, { line, column, name, definition = NOTHING, gap }] of mentions.entries()) {
      const change = between(definition, file.mentions[j].definition);
      report(`${path}:${line}:${column}`, name, "definition of a mention", change, gap);
    }
    for (const [j, row] of declarations.entries()) {
      const { line, column, name, declaration, references, use, fromUse = references, takenName } = row;
      const at = `${path}:${line}:${column}`;
      const answer = file.declarations[j];
      if (!answer.declaration) {
        report(at, name, "declaration", between(declaration, "nothing"));
        continue;
      }
      report(at, name, "references", between(references, answer.references));
      if (use) report(use.join(":"), name, "references from a use", between(fromUse, answer.fromUse));
      const renamed = row.refused ? aboutProject(answer.rename) : answer.rename;
      report(at, name, "rename", between(row.rename, renamed));
      if (takenName) report(at, name, `rename to ${takenName}`, between(row.taken, doubts(answer.taken)));
    }
    for (const def of file.extra) {
      const { line, column } = def.range.start;
      const added = between("nothing", `${def.kind} ${def.localName}`);
      report(`${path}:${line}:${column}`, def.localName, "declaration", added);
    }
  }
  for (const path of actual.unknown) report(`${path}:1:1`, path, "module", between("nothing", "indexed"));
  const { forms, change } = between(state.graph, actual.graph);
  const [at, name] = change?.find((line) => line !== "nothing").split("\t") ?? [];
  report(at, name, "graph", { forms, change: change?.map((line) => line.split("\t").at(-1)) });
  return found;
}

/** The definitions of an index that an update replaced: never those of the new files. */
async function oldDifferences(api, root, index, state, visit, byContract) {
  const { found, between, report } = reporter(state, visit, byContract);
  const { find } = asker(api, root, index);
  for (const { path, identifiers } of state.files) {
    for (const { line, column, name, definition } of identifiers) {
      const answer = await find(path, line, column);
      const isRefused = answer === "throws StaleQuerySourceError";
      const change = isRefused ? { change: null } : between(definition, answer);
      report(`${path}:${line}:${column}`, name, "definition from the old index", change);
    }
  }
  return found;
}

/** Ask an index everything that a `site` step stands for, and return the answers that differ. */
export async function visitSite(api, root, index, state, entry, step, byContract) {
  checkPositions(state);
  const visit = visitOf(entry, step);
  if (step.after) return oldDifferences(api, root, index, state, visit, byContract);
  return differences(state, await answers(api, root, index, state.files), visit, byContract);
}

/**
 * Ask everything about each new project state of a recorded suite, and keep the answers.
 * @returns {Promise<Record<string, ProjectState>>}
 */
export async function recordSites(suite, blobs, base, mine = (cases) => cases) {
  const api = { ...(await loadAnswerApi()), ...(await loadEngine()) };
  const ids = projectStates(suite);
  const asked = visits(siteCases(suite, ids));
  const gaps = recordedGaps(suite, ids);
  const states = {};
  for (const entry of mine(siteCases(suite, ids, { updates: false }))) {
    const visit = async (root, index, { state }) => {
      const questions = await positions(api, root, index);
      Object.assign(questions.gaps, gaps[state]);
      states[state] = {
        asked: asked[state],
        ...store(questions, await answers(api, root, index, questions.files)),
      };
    };
    await runCase(entry, blobs, base, api, { visit });
  }
  return states;
}

function questionCount({ files }, { after }) {
  if (after) return files.reduce((sum, { identifiers }) => sum + identifiers.length, 0);
  let count = 1;
  for (const { identifiers, mentions, declarations } of files) {
    count += 2 * (identifiers.length + declarations.length) + mentions.length;
    for (const { use, takenName } of declarations) count += Number(!!use) + Number(!!takenName);
  }
  return count;
}

/**
 * Ask everything again after each build, update and reopening that reaches a stored state, or that replaces it.
 * @returns {Promise<{ cases: number, questions: number, projects: number, sites: number, failures: Failure[] }>}
 */
export async function replaySites(suite, states, blobs, base, api, options = {}) {
  const { mine = (cases) => cases, wanted, byContract } = options;
  const result = { cases: 0, questions: 0, projects: 0, sites: 0, failures: [] };
  for (const entry of mine(plannedCases(suite, states, wanted))) {
    result.cases++;
    const visit = async (root, index, step) => {
      const { state, test } = step;
      const stored = states[state];
      const here = visitOf(entry, step);
      for (const difference of await visitSite(api, root, index, stored, entry, step, byContract))
        result.failures.push({ id: entry.id, state, visit: here, test, ...difference });
      result.questions += questionCount(stored, step);
      if (here !== stored.asked[0]) return;
      result.projects++;
      result.sites += siteCount(stored);
    };
    try {
      await runCase(entry, blobs, base, api, { visit });
    } catch (error) {
      result.failures.push({ id: entry.id, test: error.step?.test, error: error.message });
    }
  }
  return result;
}

/**
 * Label the answers that the recorded engine itself gets wrong after an update. A better engine need not repeat them.
 * A fresh build must repeat its answers, or they are no evidence at all.
 */
export function labelStale(states, failures) {
  for (const { state, visit, error, at, name, question, expected, actual } of failures) {
    if (error || states[state].asked[0] === visit)
      throw new Error(`not repeatable: ${error ?? `${visit} ${at} ${name} ${question}`}`);
    ((states[state].stale ??= {})[visit] ??= []).push({ at, name, question, expected, actual });
  }
}
