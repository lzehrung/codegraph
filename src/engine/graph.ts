/** Gives the detailed symbol graph the edges of the files that the Rust engine owns, as units like any other file's. */
import type { FileUnit } from "../graphs/symbol-graph-detailed/file-units.js";
import { defNodeId, nodeForDef, type CallerContextOrigin, type SymbolNode } from "../graphs/symbol-graph.js";
import type { ProjectIndex } from "../indexer/types.js";
import { fileIdentityKey } from "../util/paths.js";
import { readRange } from "./modules.js";
import { dataIn, declarationAt, engineViewOf, type EngineView } from "./view.js";

const EDGE_WORDS = 12;
const CALL_WORDS = 16;

/** Units by file key for the owned files among `fileKeys`, or for all of them. */
export function engineGraphUnits(
  index: ProjectIndex,
  fileKeys: ReadonlySet<string> | undefined,
  membersOnly: boolean,
  baseNodes: ReadonlyMap<string, SymbolNode>,
): ReadonlyMap<string, FileUnit> | undefined {
  const view = engineViewOf(index);
  if (!view) return undefined;
  const units = new Map<string, FileUnit>();
  const byNumber = new Map<number, FileUnit>();
  for (const [fileKey, number] of view.numbers) {
    if (fileKeys && !fileKeys.has(fileKey)) continue;
    const { module } = view.files.get(number)!;
    const { callables, abstracts } = view.declarationsOf(number);
    const edges = { edgeFrom: [], edgeTo: [], edgeLabel: [], edgeSite: [], hasDistinctEdges: true as const };
    const unit: FileUnit = { file: module.file, fileKey, ...edges };
    for (const def of callables) patchNode(unit, defNodeId(def), { callable: true });
    for (const def of abstracts) patchNode(unit, defNodeId(def), { implementationTarget: true });
    units.set(fileKey, unit);
    byNumber.set(number, unit);
  }
  const columns = view.generation.graph(Uint32Array.from(byNumber.keys()), membersOnly);
  const idOf = nodeIds(index, view, baseNodes, !!fileKeys);
  addEdges(columns.edges, view.binding.engineEdgeLabels(), view, byNumber, idOf);
  addOuterCalls(columns.calls, byNumber, idOf);
  return units;
}

type NodePatch = NonNullable<FileUnit["nodePatches"]> extends Map<string, infer Patch> ? Patch : never;

function patchNode(unit: FileUnit, id: string, patch: NodePatch): void {
  const patches = (unit.nodePatches ??= new Map());
  patches.set(id, { ...patches.get(id), ...patch });
}

/** The node id of a declaration. A graph of some files gets the nodes that an edge of `unit` leads to with that unit. */
type NodeIds = (file: number, decl: number, unit?: FileUnit) => string | undefined;

/** Node ids of declarations, each built once. A node that is there already lends its own, so that no edge has a copy. */
function nodeIds(
  index: ProjectIndex,
  view: EngineView,
  nodes: ReadonlyMap<string, SymbolNode>,
  isPartial: boolean,
): NodeIds {
  const known = new Map<number, (string | undefined)[]>();
  return (file, decl, unit) => {
    let ids = known.get(file);
    if (!ids) known.set(file, (ids = []));
    const target = isPartial ? unit : undefined;
    if (ids[decl] !== undefined && !target) return ids[decl];
    const isOwned = view.files.has(file);
    const def = isOwned ? declarationAt(view, file, decl) : dataIn(index, view.generation.path(file));
    if (!def) return undefined;
    const id = (ids[decl] ??= nodes.get(defNodeId(def))?.id ?? defNodeId(def));
    if (target && !nodes.has(id) && !target.newNodes?.has(id)) {
      const node = nodeForDef(def);
      if (isOwned && view.declarationsOf(file).callables.includes(def)) node.callable = true;
      (target.newNodes ??= new Map()).set(id, node);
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
): void {
  for (let at = 0; at < words.length; at += EDGE_WORDS) {
    const unit = units.get(words[at]!);
    const from = idOf(words[at]!, words[at + 1]!);
    const to = from && idOf(words[at + 2]!, words[at + 3]!, unit);
    if (!unit || !from || !to) continue;
    const label = labels[words[at + 4]!]!;
    unit.edgeFrom.push(from);
    unit.edgeTo.push(to);
    unit.edgeLabel.push(label);
    unit.edgeSite.push(words[at + 6] ? { file: unit.file, range: readRange(words, at + 6) } : undefined);
    if (label !== "member_of") continue;
    const { arity, kind, role } = declarationAt(view, words[at]!, words[at + 1]!)?.callable ?? {};
    // Go relates no methods through its interfaces here, so theirs have no arity in the graph.
    if (!arity || (kind === "function" && !role)) continue;
    // The number of written parameters, a variadic one included.
    const memberArity = arity.maxArgs ?? arity.minArgs + 1;
    const target = words[at + 5] === 1 ? { implementationTarget: true as const } : {};
    patchNode(unit, from, { memberArity, ...target });
  }
}

/** Calls outside any named function hang on the place where they run instead of on a node. */
function addOuterCalls(words: Uint32Array, units: ReadonlyMap<number, FileUnit>, idOf: NodeIds): void {
  for (let at = 0; at < words.length; at += CALL_WORDS) {
    const unit = units.get(words[at]!);
    const to = idOf(words[at + 8]!, words[at + 9]!, unit);
    if (!unit || !to) continue;
    const range = readRange(words, at + 1);
    const unnamed = words[at + 7]!;
    const origin: CallerContextOrigin = unnamed
      ? { kind: "anonymous", file: unit.file, range, syntax: unnamed === 2 ? "arrow" : "function" }
      : { kind: "module", file: unit.file, range };
    const contextId = `\0caller-context:${fileIdentityKey(unit.file)}:${range.start.index}:${range.end.index}`;
    (unit.callerContexts ??= new Map()).set(contextId, origin);
    unit.edgeFrom.push(contextId);
    unit.edgeTo.push(to);
    unit.edgeLabel.push("calls");
    unit.edgeSite.push({ file: unit.file, range: readRange(words, at + 10) });
  }
}
