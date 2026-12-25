/** Gives the detailed symbol graph the edges of the files that the Rust engine owns, as units like any other file's. */
import type { FileUnit } from "../graphs/symbol-graph-detailed/file-units.js";
import { defNodeId, type CallerContextOrigin } from "../graphs/symbol-graph.js";
import type { ProjectIndex } from "../indexer/types.js";
import type { Range } from "../types.js";
import { fileIdentityKey } from "../util/paths.js";
import { readToken } from "./modules.js";
import { engineFileOf, engineViewOf, type EngineView } from "./view.js";

const EDGE_WORDS = 10;
const CALL_WORDS = 14;

/** Units by file key for the owned files among `fileKeys`, or for all of them. */
export function engineGraphUnits(
  index: ProjectIndex,
  fileKeys: ReadonlySet<string> | undefined,
  threads: number | undefined,
): ReadonlyMap<string, FileUnit> | undefined {
  const view = engineViewOf(index);
  if (!view) return undefined;
  const units = new Map<string, FileUnit>();
  const byNumber = new Map<number, FileUnit>();
  for (const [fileKey, number] of view.numbers) {
    if (fileKeys && !fileKeys.has(fileKey)) continue;
    // A module that somebody replaced since the build is not the one the engine knows.
    const owned = engineFileOf(index, view.files.get(number)!.module.file);
    if (!owned) continue;
    const { file } = owned.module;
    const unit: FileUnit = { file, fileKey, edgeFrom: [], edgeTo: [], edgeLabel: [], edgeSite: [] };
    for (const def of view.files.get(number)!.callables) patchNode(unit, defNodeId(def), { callable: true });
    units.set(fileKey, unit);
    byNumber.set(number, unit);
  }
  const columns = view.generation.graph(Uint32Array.from(byNumber.keys()), threads ?? 0);
  const idOf = nodeIds(view);
  addEdges(columns.edges, view.binding.engineEdgeLabels(), view, byNumber, idOf);
  addOuterCalls(columns.calls, byNumber, idOf);
  return units;
}

type NodePatch = NonNullable<FileUnit["nodePatches"]> extends Map<string, infer Patch> ? Patch : never;

function patchNode(unit: FileUnit, id: string, patch: NodePatch): void {
  const patches = (unit.nodePatches ??= new Map());
  patches.set(id, { ...patches.get(id), ...patch });
}

/** Node ids of declarations, each built once. */
function nodeIds(view: EngineView): (file: number, decl: number) => string | undefined {
  const known = new Map<number, (string | undefined)[]>();
  return (file, decl) => {
    let ids = known.get(file);
    if (!ids) known.set(file, (ids = []));
    if (ids[decl] !== undefined) return ids[decl];
    const def = view.files.get(file)?.declarations[decl];
    return def ? (ids[decl] = defNodeId(def)) : undefined;
  };
}

function addEdges(
  words: Uint32Array,
  labels: readonly string[],
  view: EngineView,
  units: ReadonlyMap<number, FileUnit>,
  idOf: (file: number, decl: number) => string | undefined,
): void {
  for (let at = 0; at < words.length; at += EDGE_WORDS) {
    const unit = units.get(words[at]!);
    const from = idOf(words[at]!, words[at + 1]!);
    const to = idOf(words[at + 2]!, words[at + 3]!);
    if (!unit || from === undefined || to === undefined) continue;
    const label = labels[words[at + 4]!]!;
    unit.edgeFrom.push(from);
    unit.edgeTo.push(to);
    unit.edgeLabel.push(label);
    unit.edgeSite.push(words[at + 6] ? { file: unit.file, range: readToken(words, at + 6) } : undefined);
    if (label !== "member_of") continue;
    const { arity, kind, role } = view.files.get(words[at]!)?.declarations[words[at + 1]!]?.callable ?? {};
    // Go relates no methods through its interfaces here, so theirs have no arity in the graph.
    if (!arity || (kind === "function" && !role)) continue;
    // The number of written parameters, a variadic one included.
    const memberArity = arity.maxArgs ?? arity.minArgs + 1;
    const target = words[at + 5] === 1 ? { implementationTarget: true as const } : {};
    patchNode(unit, from, { memberArity, ...target });
  }
}

/** Calls outside any named function hang on the place where they run instead of on a node. */
function addOuterCalls(
  words: Uint32Array,
  units: ReadonlyMap<number, FileUnit>,
  idOf: (file: number, decl: number) => string | undefined,
): void {
  for (let at = 0; at < words.length; at += CALL_WORDS) {
    const unit = units.get(words[at]!);
    const to = idOf(words[at + 8]!, words[at + 9]!);
    if (!unit || to === undefined) continue;
    const range: Range = {
      start: { line: words[at + 1]!, column: words[at + 2]!, index: words[at + 3]! },
      end: { line: words[at + 4]!, column: words[at + 5]!, index: words[at + 6]! },
    };
    const unnamed = words[at + 7]!;
    const origin: CallerContextOrigin = unnamed
      ? { kind: "anonymous", file: unit.file, range, syntax: unnamed === 2 ? "arrow" : "function" }
      : { kind: "module", file: unit.file, range };
    const contextId = `\0caller-context:${fileIdentityKey(unit.file)}:${range.start.index}:${range.end.index}`;
    (unit.callerContexts ??= new Map()).set(contextId, origin);
    unit.edgeFrom.push(contextId);
    unit.edgeTo.push(to);
    unit.edgeLabel.push("calls");
    unit.edgeSite.push({ file: unit.file, range: readToken(words, at + 10) });
  }
}
