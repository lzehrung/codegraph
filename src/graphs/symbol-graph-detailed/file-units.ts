import {
  dependencyRecording,
  recordModuleRead,
  recordTableRead,
  withoutDependencyRecording,
  type RecordedDependencies,
} from "../../indexer/dependency-recorder.js";
import type { ProjectIndex, SymbolDef } from "../../indexer/types.js";
import type { LogLevel } from "../../logging.js";
import { logWithLevel } from "../../logging.js";
import type { SyntaxNodeLike } from "../../languages/types.js";
import { detachedString, toRange } from "../../util/ast.js";
import { pushAll, replaceContents } from "../../util/collections.js";
import { foldPhpIdentifierCase } from "../../util/identifiers.js";
import { fileIdentityKey } from "../../util/paths.js";
import {
  defNodeId,
  nodeForDef,
  type CallerContextCall,
  type CallerContextOrigin,
  type CallerContextSyntax,
  type SymbolEdge,
  type SymbolNode,
  type SymbolNodeKind,
} from "../symbol-graph.js";
import type { MemberArityRange, ReceiverCallCandidate } from "./receiver-calls.js";
import type { ReceiverMemberScope, ReceiverProperty } from "./receiver-types.js";

/**
 * Per-file units of the detailed symbol graph build.
 *
 * A file's passes write every fact they produce into that file's unit instead of into the graph: new nodes, node
 * properties, edges, receiver candidates, and the side tables the global phase reads. The passes read the base graph,
 * the index, and their own unit's writes through {@link FileUnitWriter}, never another unit's writes, so a unit is the
 * same whichever units were built or replayed before it. The assembly replays each unit as soon as its passes finish,
 * in `index.byFile` order. Each collection of a unit keeps its writes in the order the passes made them. Writes to
 * different collections never depend on each other, so replaying collection by collection equals replaying one
 * interleaved log, including node and map key order.
 */

type EdgeSite = NonNullable<SymbolEdge["site"]>;

const CALLER_CONTEXT_PREFIX = "\0caller-context:";

function isCallerContextId(id: string): boolean {
  return id.startsWith(CALLER_CONTEXT_PREFIX);
}

export type PythonMemberAccessResolver = (node: SyntaxNodeLike) => Promise<SymbolDef | null>;

/** The node properties a unit writes, in the order it first wrote each. */
type NodePatch = { implementationTarget?: true; memberArity?: number; kind?: SymbolNodeKind; callable?: true };

type CallableNameNote = {
  name: string;
  caseInsensitive: boolean;
  normalizeIdentifier: ((value: string) => string) | undefined;
};

/**
 * The writes of one file's passes, each collection in the order the passes made them. A table holds the unit's part of
 * the {@link DetailedGraphAssembly} table of the same name.
 */
export type FileUnit = {
  file: string;
  fileKey: string;
  /** Nodes the base graph does not hold, each where the passes first named it. */
  newNodes?: Map<string, SymbolNode>;
  nodePatches?: Map<string, NodePatch>;
  /** One recorded edge per position: its ends, label, and site. */
  edgeFrom: string[];
  edgeTo: string[];
  edgeLabel: Array<string | undefined>;
  edgeSite: Array<EdgeSite | undefined>;
  /** No edge of the unit repeats another one, so that nobody has to remember them for it. */
  hasDistinctEdges?: true;
  /** Syntax-only scopes keyed by file identity and span; the corresponding calls use the ordinary edge log. */
  callerContexts?: Map<string, CallerContextOrigin>;
  /** Calls outside any symbol that nothing behind the passes can change. */
  outerCalls?: CallerContextCall[];
  receiverCalls?: ReceiverCallCandidate[];
  receiverMemberScopes?: Map<string, ReceiverMemberScope>;
  receiverMemberArities?: Map<string, MemberArityRange>;
  receiverProperties?: Map<string, ReceiverProperty>;
  sharedOwnerAnchors?: Map<string, string>;
  sharedOwnerAccessibleMembers?: Map<string, Set<string>>;
  fileHiddenMemberIds?: Set<string>;
  nodeAliases?: Map<string, string>;
  phpAdaptedTraitMembers?: Map<string, ReadonlySet<string>>;
  phpAbstractTraitMembers?: Set<string>;
  phpUnprovenTraitOwners?: Set<string>;
  generatedMemberIds?: Set<string>;
  replacedByGeneratedMemberIds?: Set<string>;
  callableNameNotes?: CallableNameNote[];
  /** Resolves the file's Python instance receivers in the global phase, with the file's own context. */
  pythonMemberAccessResolver?: PythonMemberAccessResolver;
  /** What the passes read, when the index records dependencies; never reused while a key changed or a doubt is set. */
  dependencies?: RecordedDependencies;
  /** No syntax tree was available for the file. */
  skippedSyntaxTree?: true;
  /** What a failing pass threw; the writes made before it stay in the unit. */
  failure?: { error: unknown };
};

export type CallableNames = {
  exact: Set<string>;
  /** Names of functions that are not members of a type. */
  free: Set<string>;
  phpFolded?: Set<string>;
  swiftNormalized?: Set<string>;
};

/** Dependency tables of the indexed callable names: one key per name a unit tests, a negative answer included. */
export const CALLABLE_EXACT_NAME_TABLE = "callable-exact";
export const CALLABLE_FREE_NAME_TABLE = "callable-free";

/**
 * The names a receiver call is tested against: built on first use from every indexed function, then grown by the
 * names units prove callable (function-valued bindings, whose locals index as variables). Those proofs replay with
 * their units, so a unit reads only indexed function names; the global phase reads every name. A unit's read records
 * the name's key in {@link CALLABLE_EXACT_NAME_TABLE} or {@link CALLABLE_FREE_NAME_TABLE}.
 */
export class CallableNameTable {
  private names: CallableNames | undefined;
  /** Names in `exact` that only a proof added, so a read can tell them from indexed function names. */
  private readonly proven = new Set<string>();

  constructor(
    readonly index: ProjectIndex,
    private readonly scan: () => CallableNames,
  ) {}

  /** The table, or `undefined` while nothing has read or grown it. */
  get current(): CallableNames | undefined {
    return this.names;
  }

  ensure(): CallableNames {
    this.names ??= withoutDependencyRecording(this.scan);
    return this.names;
  }

  /** Whether an indexed function carries `name`, which no unit's proof changes. */
  indexedFunctionNamed(name: string): boolean {
    if (dependencyRecording.enabled) recordTableRead(this.index, CALLABLE_EXACT_NAME_TABLE, name);
    return this.ensure().exact.has(name) && !this.proven.has(name);
  }

  /** Whether an indexed function that is not a member carries `name`. */
  freeFunctionNamed(name: string): boolean {
    if (dependencyRecording.enabled) recordTableRead(this.index, CALLABLE_FREE_NAME_TABLE, name);
    return this.ensure().free.has(name);
  }

  note(name: string, caseInsensitive = false, normalizeIdentifier?: (value: string) => string): void {
    const names = this.ensure();
    if (!names.exact.has(name)) {
      names.exact.add(name);
      this.proven.add(name);
    }
    if (caseInsensitive) (names.phpFolded ??= new Set()).add(foldPhpIdentifierCase(name));
    if (normalizeIdentifier) (names.swiftNormalized ??= new Set()).add(normalizeIdentifier(name));
  }
}

/** The identity under which the detailed graph keeps one edge: its ends, label, and site. */
export function detailedEdgeKey(fromId: string, toId: string, label?: string, site?: EdgeSite): string {
  const siteKey = site ? `${site.file}:${site.range.start.index ?? ""}:${site.range.end.index ?? ""}` : "";
  return `${fromId}->${toId}::${label ?? ""}::${siteKey}`;
}

/** The detailed graph that units replay into, and the facts the global phase reads once every unit has replayed. */
export class DetailedGraphAssembly {
  readonly nodes = new Map<string, SymbolNode>();
  readonly edges: SymbolEdge[] = [];
  /**
   * Keys {@link recordEdge} dedups against, by label: each edge it recorded (base edges are not among them). After
   * {@link replaceEdges} every edge counts, and the first one with a label brings the keys of the others.
   */
  private readonly added = new Map<string | undefined, Set<string>>();
  private everyEdgeCounts = false;
  private edgeCount = 0;
  omittedEdges = 0;
  private callerContexts: Map<string, CallerContextOrigin> | undefined;
  private readonly outerCalls: CallerContextCall[] = [];
  /** Nodes that replayed units added; every other node is the base graph's. */
  private readonly unitNodeIds = new Set<string>();
  /** Receiver calls whose target needs the completed graph; resolved after every module. */
  readonly receiverCalls: ReceiverCallCandidate[] = [];
  /** Proven static or instance scope for callable members, keyed by graph node id. */
  readonly receiverMemberScopes = new Map<string, ReceiverMemberScope>();
  /** Accepted argument-count range for arity-selected members, keyed by graph node id. */
  readonly receiverMemberArities = new Map<string, MemberArityRange>();
  readonly receiverProperties = new Map<string, ReceiverProperty>();
  /** Swift extension / C# partial owner def id mapped to the coalesced type identity. */
  readonly sharedOwnerAnchors = new Map<string, string>();
  /** Visible members a constrained Swift owner can use without donating them to its nominal type. */
  readonly sharedOwnerAccessibleMembers = new Map<string, Set<string>>();
  /**
   * Members hidden from other files: Java `private`, Kotlin `private`/`internal`, and Swift
   * `private`/`fileprivate` (including a private extension). Same-file calls stay.
   */
  readonly fileHiddenMemberIds = new Set<string>();
  /** Definition-node ids that collapse into their declaration-node id. */
  readonly nodeAliases = new Map<string, string>();
  /** Names whose adapted PHP trait composition must not fall through to inherited calls; only with PHP modules. */
  readonly phpAdaptedTraitMembers: Map<string, ReadonlySet<string>> | undefined;
  /** Composed abstract PHP trait methods require implementations; trait-body calls name their declarations. */
  readonly phpAbstractTraitMembers: Set<string> | undefined;
  /** PHP owners that compose a trait no indexed declaration names: their members are unknown. */
  readonly phpUnprovenTraitOwners: Set<string> | undefined;
  generatedMemberIds: Set<string> | undefined;
  replacedByGeneratedMemberIds: Set<string> | undefined;
  readonly pythonMemberAccessResolvers = new Map<string, PythonMemberAccessResolver>();
  skippedSyntaxTreeFiles?: Set<string>;

  constructor(
    private readonly maxEdges: number,
    phpModules: boolean,
    readonly callableNames: CallableNameTable,
    private readonly logLevel: LogLevel | undefined,
  ) {
    this.phpAdaptedTraitMembers = phpModules ? new Map() : undefined;
    this.phpAbstractTraitMembers = phpModules ? new Set() : undefined;
    this.phpUnprovenTraitOwners = phpModules ? new Set() : undefined;
  }

  /** Appends a base edge; past the edge limit it only counts as omitted. */
  readonly pushBaseEdge = (edge: SymbolEdge): void => {
    if (this.edgeCount >= this.maxEdges) {
      this.omittedEdges += 1;
      return;
    }
    this.edges.push(edge);
    this.edgeCount += 1;
  };

  /**
   * Records an edge unless one with the same ends, label, and site was recorded. Returns false only past the edge
   * limit, where the edge counts as omitted.
   */
  readonly recordEdge = (fromId: string, toId: string, label?: string, site?: EdgeSite): boolean => {
    if (isCallerContextId(fromId) && (label !== "calls" || !site)) return false;
    const key = detailedEdgeKey(fromId, toId, label, site);
    const added = this.addedWith(label || undefined);
    if (added.has(key)) return true;
    added.add(key);
    return this.appendEdge(fromId, toId, label, site);
  };

  private addedWith(label: string | undefined): Set<string> {
    let keys = this.added.get(label);
    if (!keys) {
      const others = this.everyEdgeCounts ? this.edges.filter((edge) => edge.label === label) : [];
      keys = new Set(others.map((edge) => detailedEdgeKey(edge.from, edge.to, edge.label, edge.site)));
      this.added.set(label, keys);
    }
    return keys;
  }

  /** {@link recordEdge} for an edge that nobody recorded before. */
  private readonly appendEdge = (fromId: string, toId: string, label?: string, site?: EdgeSite): boolean => {
    const callerContext = isCallerContextId(fromId);
    if (!callerContext && this.edgeCount >= this.maxEdges) {
      this.omittedEdges += 1;
      return false;
    }
    this.edges.push({
      from: fromId,
      to: toId,
      ...(label ? { label } : {}),
      ...(site ? { site } : {}),
    });
    if (!callerContext) this.edgeCount += 1;
    return true;
  };

  /** Forgets edges the global phase removed from {@link edges}, for the edge limit and for dedup. */
  forgetRemovedEdges(removed: readonly SymbolEdge[]): void {
    for (const edge of removed) {
      if (!isCallerContextId(edge.from)) this.edgeCount -= 1;
      this.added.get(edge.label)?.delete(detailedEdgeKey(edge.from, edge.to, edge.label, edge.site));
    }
  }

  /** Replaces every edge with `replacement`, which then alone counts toward the edge limit and dedup. */
  replaceEdges(replacement: SymbolEdge[]): void {
    replaceContents(this.edges, replacement);
    this.added.clear();
    this.everyEdgeCounts = true;
    this.edgeCount = this.edges.filter((edge) => !isCallerContextId(edge.from)).length;
  }

  /**
   * Separate context sites from symbol-to-symbol edges after both have passed the same receiver and alias
   * reconciliation. Contexts neither consume the symbol edge budget nor introduce synthetic graph nodes.
   */
  takeCallerContextCalls(): CallerContextCall[] | undefined {
    const calls = this.outerCalls;
    const scopes = this.callerContexts;
    if (!scopes) return calls.length ? calls : undefined;
    let write = 0;
    for (const edge of this.edges) {
      let origin = scopes.get(edge.from);
      if (!origin) {
        this.edges[write++] = edge;
        continue;
      }
      const target = this.nodes.get(edge.to);
      if (edge.site && (target?.kind === "function" || target?.callable)) {
        if (origin.kind === "anonymous" && origin.enclosingId) {
          const enclosingId = this.nodeAliases.get(origin.enclosingId) ?? origin.enclosingId;
          const visibleId = this.nodes.has(enclosingId) ? enclosingId : undefined;
          if (visibleId !== origin.enclosingId) {
            origin = { kind: "anonymous", syntax: origin.syntax, file: origin.file, range: origin.range };
            if (visibleId) origin.enclosingId = visibleId;
            scopes.set(edge.from, origin);
          }
        }
        calls.push({ origin, to: edge.to, range: edge.site.range });
      }
    }
    this.edges.length = write;
    return calls.length ? calls : undefined;
  }

  /** Whether the base graph holds node `id`. */
  hasBaseNode(id: string): boolean {
    if (dependencyRecording.enabled) this.recordBaseNodeRead(id);
    return this.nodes.has(id) && !this.unitNodeIds.has(id);
  }

  /** The base graph's node `id`, never one that only a unit added. */
  baseNode(id: string): SymbolNode | undefined {
    if (dependencyRecording.enabled) this.recordBaseNodeRead(id);
    return this.unitNodeIds.has(id) ? undefined : this.nodes.get(id);
  }

  /** A base node comes from its file's module (a local or an import), which a node id names before its first `::`. */
  private recordBaseNodeRead(id: string): void {
    const separator = id.indexOf("::");
    recordModuleRead(this.callableNames.index, fileIdentityKey(separator < 0 ? id : id.slice(0, separator)));
  }

  /**
   * Applies every write of `unit` to the graph and its side tables, in the order its passes made them. The graph gets
   * its own copy of what later units change (new nodes, member sets), so a replay leaves the unit as it was.
   */
  replay(unit: FileUnit): void {
    if (unit.newNodes) {
      for (const [id, node] of unit.newNodes) {
        if (this.nodes.has(id)) continue;
        this.nodes.set(id, { ...node });
        this.unitNodeIds.add(id);
      }
    }
    if (unit.nodePatches) {
      for (const [id, patch] of unit.nodePatches) {
        const node = this.nodes.get(id);
        if (node) Object.assign(node, patch);
      }
    }
    if (unit.callerContexts) mergeMap((this.callerContexts ??= new Map()), unit.callerContexts);
    if (unit.outerCalls) pushAll(this.outerCalls, unit.outerCalls);
    const { edgeFrom, edgeTo, edgeLabel, edgeSite } = unit;
    const record = unit.hasDistinctEdges ? this.appendEdge : this.recordEdge;
    for (let position = 0; position < edgeFrom.length; position += 1) {
      record(edgeFrom[position]!, edgeTo[position]!, edgeLabel[position], edgeSite[position]);
    }
    if (unit.receiverCalls) for (const candidate of unit.receiverCalls) this.receiverCalls.push(candidate);
    mergeMap(this.receiverMemberScopes, unit.receiverMemberScopes);
    mergeMap(this.receiverMemberArities, unit.receiverMemberArities);
    mergeMap(this.receiverProperties, unit.receiverProperties);
    mergeMap(this.sharedOwnerAnchors, unit.sharedOwnerAnchors);
    if (unit.sharedOwnerAccessibleMembers) {
      for (const [ownerId, memberIds] of unit.sharedOwnerAccessibleMembers) {
        const accessible = this.sharedOwnerAccessibleMembers.get(ownerId);
        if (!accessible) {
          this.sharedOwnerAccessibleMembers.set(ownerId, new Set(memberIds));
          continue;
        }
        for (const memberId of memberIds) accessible.add(memberId);
      }
    }
    mergeSet(this.fileHiddenMemberIds, unit.fileHiddenMemberIds);
    mergeMap(this.nodeAliases, unit.nodeAliases);
    if (this.phpAdaptedTraitMembers) mergeMap(this.phpAdaptedTraitMembers, unit.phpAdaptedTraitMembers);
    if (this.phpAbstractTraitMembers) mergeSet(this.phpAbstractTraitMembers, unit.phpAbstractTraitMembers);
    if (this.phpUnprovenTraitOwners) mergeSet(this.phpUnprovenTraitOwners, unit.phpUnprovenTraitOwners);
    if (unit.generatedMemberIds) {
      this.generatedMemberIds ??= new Set();
      mergeSet(this.generatedMemberIds, unit.generatedMemberIds);
    }
    if (unit.replacedByGeneratedMemberIds) {
      this.replacedByGeneratedMemberIds ??= new Set();
      mergeSet(this.replacedByGeneratedMemberIds, unit.replacedByGeneratedMemberIds);
    }
    if (unit.callableNameNotes) {
      for (const note of unit.callableNameNotes) {
        this.callableNames.note(note.name, note.caseInsensitive, note.normalizeIdentifier);
      }
    }
    if (unit.pythonMemberAccessResolver) {
      this.pythonMemberAccessResolvers.set(unit.fileKey, unit.pythonMemberAccessResolver);
    }
    if (unit.skippedSyntaxTree) (this.skippedSyntaxTreeFiles ??= new Set()).add(unit.fileKey);
    if (unit.failure) {
      logWithLevel(
        this.logLevel,
        "warn",
        `Warning: Failed to build detailed symbol edges for ${unit.file}:`,
        unit.failure.error,
      );
    }
  }
}

/** Sets each entry in insertion order: a new key lands where the unit first set it, the last value wins. */
function mergeMap<K, V>(target: Map<K, V>, source: ReadonlyMap<K, V> | undefined): void {
  if (source) for (const [key, value] of source) target.set(key, value);
}

function mergeSet<T>(target: Set<T>, source: ReadonlySet<T> | undefined): void {
  if (source) for (const value of source) target.add(value);
}

/**
 * Collects one file's unit while its passes run. Reads answer from the base graph and from this unit's own writes,
 * never from another unit's: a node only another unit added is not there yet, and only a file's own unit proves its
 * callable bindings and the members its shared owners can use. Units patch the kind of their own file's nodes only.
 * {@link finish} hands the unit over; a per-file closure that outlives the passes then holds no writes.
 */
export class FileUnitWriter {
  private current: FileUnit | undefined;

  constructor(
    file: string,
    private readonly assembly: DetailedGraphAssembly,
  ) {
    this.current = { file, fileKey: fileIdentityKey(file), edgeFrom: [], edgeTo: [], edgeLabel: [], edgeSite: [] };
  }

  /** The unit; the writer takes no writes after this. */
  finish(): FileUnit {
    const unit = this.unit();
    this.current = undefined;
    return unit;
  }

  /** The id of `def`'s node, which the unit adds when neither the base graph nor the unit holds it yet. */
  ensureNode(def: SymbolDef): string {
    const id = defNodeId(def);
    if (!this.hasNode(id)) (this.unit().newNodes ??= new Map()).set(id, nodeForDef(def));
    return id;
  }

  hasNode(id: string): boolean {
    return this.assembly.hasBaseNode(id) || !!this.current?.newNodes?.has(id);
  }

  nodeKind(id: string): SymbolNodeKind | undefined {
    return this.current?.nodePatches?.get(id)?.kind ?? this.node(id)?.kind;
  }

  markImplementationTarget(id: string): void {
    if (this.hasNode(id)) this.patch(id).implementationTarget = true;
  }

  setMemberArity(id: string, arity: number): void {
    if (this.hasNode(id)) this.patch(id).memberArity = arity;
  }

  /** A class node becomes an interface node. */
  markInterface(id: string): void {
    if (this.nodeKind(id) === "class") this.patch(id).kind = "interface";
  }

  /** The binding of node `id` was proven to hold a function. */
  markProvenCallable(id: string): void {
    this.patch(id).callable = true;
  }

  /**
   * Whether the node of `def`, which is not a function, was proven to hold one. Only the unit of a definition's own
   * file proves its binding, so a definition of another file never counts.
   */
  definitionIsProvenCallable(def: SymbolDef): boolean {
    const unit = this.unit();
    return fileIdentityKey(def.file) === unit.fileKey && !!unit.nodePatches?.get(defNodeId(def))?.callable;
  }

  recordEdge(fromId: string, toId: string, label?: string, site?: EdgeSite): void {
    const unit = this.unit();
    unit.edgeFrom.push(fromId);
    unit.edgeTo.push(toId);
    unit.edgeLabel.push(label);
    unit.edgeSite.push(site);
  }

  callerContextId(node: SyntaxNodeLike, syntax?: CallerContextSyntax, enclosingId?: string): string {
    const unit = this.unit();
    const id = `${CALLER_CONTEXT_PREFIX}${unit.fileKey}:${node.startIndex}:${node.endIndex}:${syntax ?? "module"}`;
    const contexts = (unit.callerContexts ??= new Map());
    if (!contexts.has(id)) {
      const location = { file: unit.file, range: toRange(node) };
      const origin: CallerContextOrigin = syntax
        ? { kind: "anonymous", ...location, syntax, ...(enclosingId ? { enclosingId } : {}) }
        : { kind: "module", ...location };
      contexts.set(id, origin);
    }
    return id;
  }

  addReceiverCall(candidate: ReceiverCallCandidate): void {
    // A session keeps units across index generations: a member name sliced from the source keeps the whole file text.
    candidate.memberName = detachedString(candidate.memberName);
    (this.unit().receiverCalls ??= []).push(candidate);
  }

  /** This unit's receiver calls whose receiver may be a Python instance attribute, in the order the passes added them. */
  pythonInstanceReceiverCalls(): ReceiverCallCandidate[] {
    return this.unit().receiverCalls?.filter((candidate) => candidate.pythonInstanceReceiver) ?? [];
  }

  setReceiverMemberScope(id: string, scope: ReceiverMemberScope): void {
    (this.unit().receiverMemberScopes ??= new Map()).set(id, scope);
  }

  setReceiverMemberArity(id: string, arity: MemberArityRange): void {
    (this.unit().receiverMemberArities ??= new Map()).set(id, arity);
  }

  setReceiverProperty(id: string, property: ReceiverProperty): void {
    (this.unit().receiverProperties ??= new Map()).set(id, property);
  }

  setSharedOwnerAnchor(ownerId: string, anchorId: string): void {
    (this.unit().sharedOwnerAnchors ??= new Map()).set(ownerId, anchorId);
  }

  /** Whether this unit recorded the members `ownerId` can use; only the owner's own file records them. */
  hasSharedOwnerAccessibleMembers(ownerId: string): boolean {
    return !!this.unit().sharedOwnerAccessibleMembers?.has(ownerId);
  }

  /** Records `memberIds` as usable by `ownerId`; the owner gets an entry even when the list is empty. */
  addSharedOwnerAccessibleMembers(ownerId: string, memberIds: readonly string[]): void {
    const owners = (this.unit().sharedOwnerAccessibleMembers ??= new Map());
    const accessible = owners.get(ownerId) ?? new Set<string>();
    for (const memberId of memberIds) accessible.add(memberId);
    owners.set(ownerId, accessible);
  }

  addFileHiddenMember(id: string): void {
    (this.unit().fileHiddenMemberIds ??= new Set()).add(id);
  }

  setNodeAlias(aliasId: string, canonicalId: string): void {
    (this.unit().nodeAliases ??= new Map()).set(aliasId, canonicalId);
  }

  setPhpAdaptedTraitMembers(ownerId: string, names: ReadonlySet<string>): void {
    if (this.assembly.phpAdaptedTraitMembers) (this.unit().phpAdaptedTraitMembers ??= new Map()).set(ownerId, names);
  }

  addPhpAbstractTraitMember(id: string): void {
    if (this.assembly.phpAbstractTraitMembers) (this.unit().phpAbstractTraitMembers ??= new Set()).add(id);
  }

  addPhpUnprovenTraitOwner(id: string): void {
    if (this.assembly.phpUnprovenTraitOwners) (this.unit().phpUnprovenTraitOwners ??= new Set()).add(id);
  }

  addGeneratedMember(id: string): void {
    (this.unit().generatedMemberIds ??= new Set()).add(id);
  }

  addReplacedByGeneratedMember(id: string): void {
    (this.unit().replacedByGeneratedMemberIds ??= new Set()).add(id);
  }

  /** Registers a name the passes proved callable (a function-valued binding). */
  noteCallableName(name: string, caseInsensitive = false, normalizeIdentifier?: (value: string) => string): void {
    (this.unit().callableNameNotes ??= []).push({ name: detachedString(name), caseInsensitive, normalizeIdentifier });
  }

  /** Whether an indexed function, or a binding this unit proved callable, has exactly this name. */
  mayNameCallable(name: string): boolean {
    return (
      this.assembly.callableNames.indexedFunctionNamed(name) ||
      !!this.unit().callableNameNotes?.some((note) => note.name === name)
    );
  }

  setPythonMemberAccessResolver(resolver: PythonMemberAccessResolver): void {
    this.unit().pythonMemberAccessResolver = resolver;
  }

  markSkippedSyntaxTree(): void {
    this.unit().skippedSyntaxTree = true;
  }

  recordFailure(error: unknown): void {
    this.unit().failure = { error };
  }

  private unit(): FileUnit {
    if (!this.current) throw new Error("A detailed graph file unit was written after its passes finished.");
    return this.current;
  }

  private node(id: string): SymbolNode | undefined {
    return this.assembly.baseNode(id) ?? this.current?.newNodes?.get(id);
  }

  private patch(id: string): NodePatch {
    const patches = (this.unit().nodePatches ??= new Map());
    let patch = patches.get(id);
    if (!patch) {
      patch = {};
      patches.set(id, patch);
    }
    return patch;
  }
}
