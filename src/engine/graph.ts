/** Gives the detailed symbol graph the edges of the files that the Rust engine owns, as units like any other file's. */
import type { FileUnit } from "../graphs/symbol-graph-detailed/file-units.js";
import { defNodeId, nodeForDef, type CallerContextOrigin, type SymbolNode } from "../graphs/symbol-graph.js";
import type { ProjectIndex } from "../indexer/types.js";
import { FLAG, readRange, type EngineDeclarations } from "./modules.js";
import { dataIn, declarationAt, engineViewOf, type EngineView } from "./view.js";

const EDGE_WORDS = 12;
const CALL_WORDS = 16;
const JOINED_WORDS = 4;

/** What a function without a name is called, in the order of the addon. */
const UNNAMED = ["function", "arrow", "lambda", "closure", "block"] as const;

/**
 * Units by file key for the owned files among `fileKeys`, or for all of them. What only the engine knows of a
 * declaration goes to its node in `nodes` at once.
 */
export function engineGraphUnits(
  index: ProjectIndex,
  fileKeys: ReadonlySet<string> | undefined,
  membersOnly: boolean,
  nodes: ReadonlyMap<string, SymbolNode>,
): ReadonlyMap<string, FileUnit> | undefined {
  const view = engineViewOf(index);
  if (!view) return undefined;
  const units = new Map<string, FileUnit>();
  const byNumber = new Map<number, FileUnit>();
  for (const [fileKey, number] of view.numbers) {
    if (fileKeys && !fileKeys.has(fileKey)) continue;
    const edges = { edgeFrom: [], edgeTo: [], edgeLabel: [], edgeSite: [], hasDistinctEdges: true as const };
    const unit: FileUnit = { file: view.files.get(number)!.module.file, fileKey, ...edges };
    units.set(fileKey, unit);
    byNumber.set(number, unit);
    markDeclarations(view.declarationsOf(number), nodes);
  }
  const columns = view.generation.graph(Uint32Array.from(byNumber.keys()), membersOnly);
  const idOf = nodeIds(index, view, nodes);
  addEdges(columns.edges, view.binding.engineEdgeLabels(), view, byNumber, idOf, nodes);
  addOuterCalls(columns.calls, byNumber, idOf, nodes);
  joinNodes(columns.joined, byNumber, idOf);
  return units;
}

/** The ids of declarations that only announce something, each with the one that stands for it, in the wanted files. */
export function engineAnnouncements(index: ProjectIndex, isWanted: (file: string) => boolean): Map<string, string> {
  const standing = new Map<string, string>();
  const view = engineViewOf(index);
  const files = [...(view?.files ?? [])].filter(([, { module }]) => isWanted(module.file)).map(([number]) => number);
  if (!view || !files.length) return standing;
  const { joined } = view.generation.graph(Uint32Array.from(files), true);
  for (let at = 0; at < joined.length; at += JOINED_WORDS) {
    const [own, one] = [0, 2].map((from) => declarationAt(view, joined[at + from]!, joined[at + from + 1]!));
    if (own && one) standing.set(defNodeId(own), defNodeId(one));
  }
  return standing;
}

/** Marks the variables that hold a function and the abstract classes. */
function markDeclarations(declared: EngineDeclarations, nodes: ReadonlyMap<string, SymbolNode>): void {
  for (let place = 0; place < declared.length; place += 1) {
    const isCallable = declared.has(place, FLAG.callable);
    if ((!isCallable && !declared.has(place, FLAG.overridable)) || declared.has(place, FLAG.unlisted)) continue;
    const node = nodes.get(defNodeId(declared.look(place)));
    if (node && isCallable) node.callable = true;
    if (node?.kind === "class" && declared.has(place, FLAG.overridable)) node.implementationTarget = true;
  }
}

/** Marks a member of a type with what it can be called with, and whether others are meant to implement it. */
function markMember(node: SymbolNode | undefined, declared: EngineDeclarations, decl: number, flags: number): void {
  const { arity, kind, role } = declared.callable(decl) ?? {};
  // Go relates no methods through its interfaces here, so theirs have no arity in the graph.
  const isRelated = kind !== "function" || role || flags & 4;
  if (!node || !arity || !isRelated) return;
  // The number of written parameters, a variadic one included.
  node.memberArity = arity.maxArgs ?? arity.minArgs + 1;
  if (flags & 1) node.implementationTarget = true;
}

/** The node id of a declaration. A graph of some files gets the nodes that an edge of `unit` leads to with that unit. */
type NodeIds = (file: number, decl: number, unit?: FileUnit) => string | undefined;

/** Node ids of declarations, each built once. A node that is there already lends its own, so that no edge has a copy. */
function nodeIds(index: ProjectIndex, view: EngineView, nodes: ReadonlyMap<string, SymbolNode>): NodeIds {
  const known = new Map<number, (string | undefined)[]>();
  return (file, decl, unit) => {
    let ids = known.get(file);
    if (!ids) known.set(file, (ids = []));
    const cached = ids[decl];
    if (cached !== undefined && (!unit || nodes.has(cached))) return cached;
    const declared = view.files.has(file) ? view.declarationsOf(file) : undefined;
    const place = declared?.placeOf(decl);
    const def = declared && place !== undefined ? declared.look(place) : dataIn(index, view.generation.path(file));
    if (!def) return undefined;
    const id = (ids[decl] ??= nodes.get(defNodeId(def))?.id ?? defNodeId(def));
    // Even the complete graph can refer to an unlisted declaration, such as the T in impl<T> Trait for T.
    if (unit && !nodes.has(id) && !unit.newNodes?.has(id)) {
      const node = nodeForDef(def);
      if (declared && place !== undefined && declared.has(place, FLAG.callable)) node.callable = true;
      (unit.newNodes ??= new Map()).set(id, node);
    }
    return id;
  };
}

function addEdges(
  words: Uint32Array,
  labels: readonly string[],
  view: EngineView,
  units: ReadonlyMap<number, FileUnit>,
  idOf: NodeIds,
  nodes: ReadonlyMap<string, SymbolNode>,
): void {
  for (let at = 0; at < words.length; at += EDGE_WORDS) {
    const unit = units.get(words[at]!);
    const from = idOf(words[at]!, words[at + 1]!, unit);
    const to = from && idOf(words[at + 2]!, words[at + 3]!, unit);
    if (!unit || !from || !to) continue;
    const label = labels[words[at + 4]!]!;
    unit.edgeFrom.push(from);
    unit.edgeTo.push(to);
    unit.edgeLabel.push(label);
    unit.edgeSite.push(words[at + 6] ? { file: unit.file, range: readRange(words, at + 6) } : undefined);
    const flags = words[at + 5]!;
    if (label === "member_of") {
      const node = nodes.get(from) ?? unit.newNodes?.get(from);
      if (node && flags & 2) node.callable = true;
      markMember(node, view.declarationsOf(words[at]!), words[at + 1]!, flags);
    } else if (label === "calls" && flags & 2) {
      const node = nodes.get(to) ?? unit.newNodes?.get(to);
      if (node) node.callable = true;
    }
  }
}

/** What only announces something is no node of its own: a prototype in a header, whose function has its body elsewhere. */
function joinNodes(words: Uint32Array, units: ReadonlyMap<number, FileUnit>, idOf: NodeIds): void {
  for (let at = 0; at < words.length; at += JOINED_WORDS) {
    const unit = units.get(words[at + 2]!);
    const own = idOf(words[at]!, words[at + 1]!);
    const one = idOf(words[at + 2]!, words[at + 3]!, unit);
    if (unit && own && one && own !== one) (unit.nodeAliases ??= new Map()).set(own, one);
  }
}

/** Calls outside any named function hang on the place where they run instead of on a node. */
function addOuterCalls(
  words: Uint32Array,
  units: ReadonlyMap<number, FileUnit>,
  idOf: NodeIds,
  nodes: ReadonlyMap<string, SymbolNode>,
): void {
  let places = new Map<number, CallerContextOrigin>();
  let last: FileUnit | undefined;
  for (let at = 0; at < words.length; at += CALL_WORDS) {
    const unit = units.get(words[at]!);
    const [file, decl] = [words[at + 8]!, words[at + 9]!];
    const to = idOf(file, decl, unit);
    if (!unit || !to) continue;
    const node = nodes.get(to) ?? unit.newNodes?.get(to);
    if (node?.kind === "variable") node.callable = true;
    if (unit !== last) places = new Map();
    last = unit;
    // Whoever lists the calls of a place knows it by its object. Two ends below 2 ** 26 fit into one number.
    const place = words[at + 3]! * 2 ** 26 + words[at + 6]!;
    let origin = places.get(place);
    if (!origin) {
      const [range, unnamed] = [readRange(words, at + 1), words[at + 7]!];
      origin = unnamed
        ? { kind: "anonymous", file: unit.file, range, syntax: UNNAMED[unnamed - 1]! }
        : { kind: "module", file: unit.file, range };
      places.set(place, origin);
    }
    (unit.outerCalls ??= []).push({ origin, to, range: readRange(words, at + 10) });
  }
}
