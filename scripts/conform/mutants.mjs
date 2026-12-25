import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { relative } from "./format.mjs";
import { lineage } from "./replay.mjs";
import { at, projectStates, recordedCursors } from "./states.mjs";

const NOT_FOUND = { status: "not_found", reason: "broken on purpose" };
const declarations = (index) => Array.from(index.byFile.values(), (module) => module.locals).flat();
const names = new WeakMap();

function named(index, name) {
  if (!names.has(index)) {
    const groups = Map.groupBy(declarations(index), (def) => def.localName);
    names.set(index, groups);
  }
  return names.get(index).get(name) ?? [];
}

const same = (a, b) => a.file === b.file && a.range.start.index === b.range.start.index && a.localName === b.localName;
const moduleOf = (index, file) => Array.from(index.byFile.values()).find((module) => module.file === file);
const text = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
const lineOf = (file, line) => text(file).split("\n")[line - 1] ?? "";

function move({ start, end }, by) {
  return { start: { ...start, ...by(start) }, end: { ...end, ...by(end) } };
}

// Most mutants change only an answer that the engine found.
const found =
  (change) =>
  (result, ...rest) =>
    result.status === "ok" ? change(result, ...rest) : result;

const goto = (change) => ({ goToDefinition: change, goToDefinitionById: change });
const target = (change) => goto(found((result, args) => ({ ...result, definition: change(result.definition, args) })));
/** Answer with another declaration. The same one, read from the module, may carry more facts than the answer did. */
const instead = (choose) =>
  target((def, [index]) => {
    const other = choose(named(index, def.localName), def);
    return other && !same(other, def) ? other : def;
  });
const lists = (change) => {
  const list = found(change);
  return { findReferences: list, findReferencesById: list, findUsageReferences: list, findRenameReferences: list };
};
const uses = (change) => lists((result) => ({ ...result, references: change(result.references, result.definition) }));
const coverage = (change) =>
  lists((result) => ({ ...result, referenceCoverage: change(result.referenceCoverage, result) }));
const graph = (change) => ({ buildSymbolGraphDetailed: (result) => ({ ...result, ...change(result) }) });
const rename = (change) => ({ previewRenameInSnapshot: (result) => ({ ...result, ...change(result) }) });
const modules = (change) => ({
  project: (result, [index, kind]) =>
    kind === "modules" ? { ...result, modules: change(result.modules, index) } : result,
});
const facts = (change) => modules((list) => list.map((module) => ({ ...module, ...change(module) })));
/** Change every range that an engine returns for a definition or a use. */
const ranges = (change) => ({
  ...target((def) => ({ ...def, range: change(def.range, def.file) })),
  ...uses((list) => list.map((use) => ({ ...use, range: change(use.range, use.file) }))),
});

// The next declaration with the same name: every consumer then agrees on the same wrong target.
function decoy(all, def, step = 1) {
  const at = all.findIndex((other) => same(other, def));
  return at < 0 ? def : all[(at + step + all.length) % all.length];
}

/** What a cache would still say about a declaration in an edited file, asked from a file that did not change. */
function stale(result, [index, request]) {
  const old = lineage.get(index)?.parent;
  const asked = old && moduleOf(old, request.file);
  if (!asked || JSON.stringify(asked.locals) !== JSON.stringify(moduleOf(index, request.file).locals)) return result;
  const def = result.definition;
  const inFile = (generation) =>
    (moduleOf(generation, def.file)?.locals ?? []).filter((other) => other.localName === def.localName);
  const was = inFile(old)[inFile(index).findIndex((other) => same(other, def))];
  if (!was) return NOT_FOUND;
  return same(was, def) ? result : { ...result, definition: was };
}

/** Repeat the answer that the same question got before the last update, if it was asked then. */
function repeat(questionOf) {
  const answered = new WeakMap();
  return (result, [index, request]) => {
    if (!answered.has(index)) answered.set(index, new Map());
    const question = questionOf(request);
    answered.get(index).set(question, result);
    return answered.get(lineage.get(index)?.parent)?.get(question) ?? result;
  };
}

function swapLast(list) {
  return [...list.slice(0, -2), ...list.slice(-2).reverse()];
}

const wordAt = ({ file, line, column }) => /^[\p{ID_Continue}$@]*/u.exec(lineOf(file, line).slice(column - 1))[0];
const wordBefore = ({ file, line, column }) =>
  /[\p{ID_Continue}$@]*$/u.exec(lineOf(file, line).slice(0, column - 1))[0];
/** Find something where the engine rightly gave up. */
const guess = (choose) => ({
  async goToDefinition(result, [index, request], api) {
    if (result.status === "ok") return result;
    const match = await choose(index, request, api);
    return match ? { status: "ok", definition: match } : result;
  },
});

async function nodeType(api, index, { file, line, column }) {
  const { tree } = await api.parseNavigationContext(file, index.languageExtensions, text(file));
  const at = { row: line - 1, column: column - 1 };
  return tree.rootNode.descendantForPosition(at, at).type;
}

/**
 * Engines that are wrong in one way: each transform gets the right answer and the arguments of the call.
 * A replay must reject every one at a named place. One that passes shows a hole in the cases.
 */
export const mutants = {
  // Definitions
  "definition: first declaration with the name": instead((all) => all[0]),
  "definition: first declaration with the name in its file": instead((all, { file }) =>
    all.find((other) => other.file === file),
  ),
  "definition: nothing at a name no test asks about": {
    goToDefinition: found((result, [index, request], api) => {
      const end = request.column + wordAt(request).length;
      const isAsked = api.cursors(index, request).some((column) => column >= request.column && column <= end);
      return isAsked ? result : NOT_FOUND;
    }),
  },
  "definition: guessed from the name when unproven": guess((index, request) => named(index, wordAt(request))[0]),
  "definition: letter case ignored when unproven": guess((index, request) => {
    const word = wordAt(request);
    const sameLetters = ({ localName }) => localName !== word && localName.toLowerCase() === word.toLowerCase();
    return declarations(index).find(sameLetters);
  }),
  "definition: a name in a comment or string": guess(async (index, request, api) => {
    const [match] = named(index, wordBefore(request) + wordAt(request));
    return match && /comment|string/u.test(await nodeType(api, index, request)) ? match : undefined;
  }),
  "definition: the import and not the declaration": goto(
    found((result, [index, request]) => {
      if (!request.file || result.definition.file === request.file) return result;
      const word = wordAt(request);
      const isBinding = ({ local, localNS, localRange }) => localRange && (local ?? localNS) === word;
      const binding = moduleOf(index, request.file)?.imports.find(isBinding);
      if (!binding) return result;
      return { ...result, definition: { ...result.definition, file: request.file, range: binding.localRange } };
    }),
  ),
  "definition: a module-level name wins over a local": instead(
    (all, def) => def.functionScoped && all.find((other) => !other.functionScoped && !other.isMember),
  ),
  "definition: only at the first letter of a name": {
    goToDefinition: found((result, [, { file, line, column }]) =>
      /[\p{ID_Continue}$]$/u.test(lineOf(file, line).slice(0, column - 1)) ? NOT_FOUND : result,
    ),
  },
  "definition: no import evidence": goto(found(({ via, ...result }) => result)),
  "definition: wrong kind": target((def) => ({ ...def, kind: def.kind === "function" ? "variable" : def.kind })),
  "definition: previous generation after an edit": goto(found(stale)),
  "definition: a removed declaration after an edit": guess((index, request) => {
    const old = lineage.get(index)?.parent;
    const word = wordAt(request);
    return old && named(old, word).find((def) => !named(index, word).some((other) => same(other, def)));
  }),
  "definition: an error where nothing is found": {
    goToDefinition(result) {
      if (result.status !== "ok") throw new RangeError("broken on purpose");
      return result;
    },
  },
  "definition: an old reader sees the new generation": {
    goToDefinition(result, [index, ...rest], api) {
      const next = lineage.get(index)?.next;
      return next ? api.goToDefinition(next, ...rest) : result;
    },
  },
  // Positions
  "position: column one too far after a non-ASCII character": ranges((range, file) => {
    const before = lineOf(file, range.start.line).slice(0, range.start.column - 1);
    return /[^\0-\x7f]/u.test(before) ? move(range, ({ column }) => ({ column: column + 1 })) : range;
  }),
  "position: columns count code points": ranges((range, file) => {
    const line = lineOf(file, range.start.line);
    return move(range, ({ column }) => ({ column: [...line.slice(0, column - 1)].length + 1 }));
  }),
  "position: index counts UTF-8 bytes": ranges((range, file) => {
    const source = text(file);
    return move(range, ({ index }) => ({ index: Buffer.byteLength(source.slice(0, index)) }));
  }),
  "position: index counts CRLF as one": ranges((range, file) => {
    const source = text(file);
    return move(range, ({ index }) => ({ index: source.slice(0, index).replaceAll("\r\n", "\n").length }));
  }),
  // References
  "references: one importing file skipped": uses((list, { file }) => {
    const skipped = list.findLast((use) => use.file !== file)?.file;
    return list.filter((use) => use.file !== skipped);
  }),
  "references: two change places": uses(swapLast),
  "references: one use listed twice": uses((list) => [...list, ...list.slice(-1)]),
  "references: at a use, those of the first declaration with the name": {
    async findReferences(result, [index, request, options], api) {
      if (result.status !== "ok" || request.def) return result;
      const [first] = named(index, result.definition.localName);
      return !first || same(first, result.definition) ? result : api.findReferences(index, { def: first }, options);
    },
  },
  "references: the declaration left out": uses((list, def) =>
    list.filter((use) => use.file !== def.file || use.range.start.index !== def.range.start.index),
  ),
  "references: no import evidence": uses((list) => list.map(({ via, ...use }) => use)),
  "references: always complete": coverage(({ scope }) => ({ scope, state: "complete" })),
  "references: never complete": coverage((is) => ({ ...is, state: "partial" })),
  "references: no witness for a doubt": coverage(({ unaccountedOccurrence, ...is }) => is),
  "references: a cut list called complete": coverage((is) => {
    if (!is.reasons?.includes("truncated")) return is;
    return { ...is, state: "complete", reasons: is.reasons.filter((reason) => reason !== "truncated") };
  }),
  "references: unchecked files not named": coverage(({ affectedFiles, ...is }) => is),
  "references: a limit ignored": {
    findReferences(result, [index, request, options], api) {
      if (options?.maxReferences === undefined) return result;
      const { maxReferences, ...others } = options;
      return api.findReferences(index, request, others);
    },
  },
  "references: previous generation after an edit": {
    findReferences: repeat((request) =>
      request.def ? `${request.def.file} ${request.def.localName}` : JSON.stringify(request),
    ),
  },
  // Graph
  "graph: an edge dropped": graph(({ edges }) => ({ edges: edges.slice(0, -1) })),
  "graph: an edge drawn twice": graph(({ edges }) => ({ edges: [...edges, ...edges.slice(-1)] })),
  "graph: two edges change places": graph(({ edges }) => ({ edges: swapLast(edges) })),
  "graph: previous generation after an edit": { buildSymbolGraphDetailed: repeat(() => "graph") },
  "graph: a call shown as a use": graph(({ edges }) => {
    const at = edges.findLastIndex((edge) => edge.label === "calls");
    return { edges: edges.map((edge, i) => (i === at ? { ...edge, label: "uses" } : edge)) };
  }),
  "graph: a call site dropped": graph(({ edges }) => {
    const at = edges.findLastIndex((edge) => edge.site);
    return { edges: edges.map(({ site, ...edge }, i) => (site && i !== at ? { ...edge, site } : edge)) };
  }),
  "graph: a call site one column short": graph(({ edges }) => {
    const at = edges.findLastIndex((edge) => edge.site);
    const short = ({ file, range: { start, end } }) => ({
      file,
      range: { start, end: { ...end, index: end.index - 1 } },
    });
    return { edges: edges.map((edge, i) => (i === at ? { ...edge, site: short(edge.site) } : edge)) };
  }),
  "graph: one symbol without its facts": graph(({ nodes }) => {
    const [last] = Array.from(nodes.keys()).slice(-1);
    const bare = ({ id, file, name, kind }) => ({ id, file, name, kind });
    return { nodes: new Map(Array.from(nodes, ([id, node]) => [id, id === last ? bare(node) : node])) };
  }),
  "graph: calls outside functions dropped": graph(({ callerContextCalls }) =>
    callerContextCalls?.length ? { callerContextCalls: [] } : {},
  ),
  "graph: a symbol without edges dropped": graph(({ nodes, edges }) => {
    const linked = new Set(edges.flatMap(({ from, to }) => [from, to]));
    const alone = Array.from(nodes.keys()).findLast((id) => !linked.has(id));
    return { nodes: new Map(Array.from(nodes).filter(([id]) => id !== alone)) };
  }),
  // Every consumer
  "same decoy in definition, references and graph": {
    ...instead(decoy),
    findReferences: found(async (result, [index, , options], api) => {
      const source = decoy(named(index, result.definition.localName), result.definition, -1);
      if (same(source, result.definition)) return result;
      const other = await api.findReferences(index, { def: source }, options);
      return other.status === "ok" ? { ...other, definition: result.definition } : other;
    }),
    buildSymbolGraphDetailed(result, [index], api) {
      const targets = new Map(
        declarations(index).map((def) => [api.defNodeId(def), api.defNodeId(decoy(named(index, def.localName), def))]),
      );
      return { ...result, edges: result.edges.map((edge) => ({ ...edge, to: targets.get(edge.to) ?? edge.to })) };
    },
  },
  // Modules
  "modules: two change places": modules(swapLast),
  "modules: previous generation after an edit": modules((list, index) => {
    const old = lineage.get(index)?.parent;
    return old ? list.map((module) => moduleOf(old, module.file) ?? module) : list;
  }),
  "modules: a file with syntax errors not marked": modules((list) =>
    list.map(({ parserDegraded, ...module }) => module),
  ),
  "exports: the last one in a file missing": facts((module) => ({ exports: module.exports.slice(0, -1) })),
  "declarations: the last one in a file missing": facts((module) => ({ locals: module.locals.slice(0, -1) })),
  "declarations: one listed twice": facts(({ locals }) => ({ locals: [...locals, ...locals.slice(-1)] })),
  "imports: one left unresolved": facts(({ imports }) => ({
    imports: imports.map(({ resolved, ...binding }, i) =>
      i === imports.length - 1 || !resolved ? binding : { ...binding, resolved },
    ),
  })),
  "file graph: an edge dropped": {
    project: (result, [, kind]) => (kind === "fileGraph" ? { ...result, edges: result.edges.slice(0, -1) } : result),
  },
  // Rename
  "rename: always safe": rename(() => ({ safe: true })),
  "rename: a doubt not named": rename(() => ({ unsafeSites: [] })),
  "rename: one edit missing": rename(({ edits }) => ({ edits: edits.slice(0, -1) })),
  "rename: taken names not reported": rename(({ unsafeSites, conflicts }) => {
    const kept = conflicts.filter(({ reason }) => reason === "invalid_identifier");
    return { conflicts: kept, safe: !kept.length && !unsafeSites.length };
  }),
};

/** Tell the mutants which names the recorded tests of a suite point at. */
export function withCursors(engine, suite) {
  const states = projectStates(suite);
  const cursors = recordedCursors(suite, states);
  return {
    ...engine,
    cursors(index, { file, line }) {
      const { root, id, generation } = lineage.get(index);
      return cursors(states.get(at({ id }, generation.replace("-fresh", ""))), relative(root, file), line);
    },
  };
}

/** The file that a call asks about, or none for a question about the whole project. */
function askedFile([index, request]) {
  const handle = /^(?:symbol:)?(.+?)::/u.exec(request?.handle ?? request);
  const file = request?.def?.file ?? request?.file ?? handle?.[1];
  return file && relative(lineage.get(index.index ?? index).root, file);
}

/** Wrap an engine so that its answers pass through one mutant. `wrong` lists the file of each answer that it changed. */
export function breakEngine(api, name) {
  if (!Object.hasOwn(mutants, name)) throw new Error(`Unknown mutant ${name}`);
  const broken = { ...api, wrong: [], crash: undefined };
  for (const [call, change] of Object.entries(mutants[name])) {
    const apply = async (args, result) => {
      let changed;
      try {
        changed = await change(result, args, api);
      } catch (error) {
        // A mutant with a mistake of its own would look like one that the cases caught.
        if (error instanceof TypeError || error instanceof ReferenceError) broken.crash ??= error;
        broken.wrong.push(askedFile(args));
        throw error;
      }
      if (!isDeepStrictEqual(changed, result)) broken.wrong.push(askedFile(args));
      return changed;
    };
    broken[call] = async (...args) => apply(args, await api[call](...args));
  }
  return broken;
}
