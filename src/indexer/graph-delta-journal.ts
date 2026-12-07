import { isProjectEdgeDigest } from "../graphs/project-edge-digest.js";
import type { Edge, Graph } from "../types.js";
import { compareEdges, edgeKey, toRelativeEdge } from "../util/graph-edges.js";
import { fileIdentityKey, toProjectDisplayPath } from "../util/paths.js";
import type { FileSignature, IndexManifest, ManifestFileEntry } from "./build-cache.js";
import type { GraphDeltaReport } from "./types.js";

/** Missing is null; an unreadable or incompatible baseline is undefined. */
export type GraphDeltaBaseline = Readonly<IndexManifest> | null | undefined;

type AllOwners = {
  kind: "all";
  digest: string;
  rows: ReadonlyArray<readonly [file: string, module: unknown, edges: readonly Edge[], ...unknown[]]>;
  signatures: ReadonlyMap<string, FileSignature>;
};

type Replacements = {
  kind: "replacements";
  digest: string;
  replaced: ReadonlySet<string>;
  retired: ReadonlySet<string>;
  rows: ReadonlyMap<string, ManifestFileEntry>;
};

type Publication = { kind: "unchanged" } | Replacements | AllOwners | { kind: "unknown" };

/** An operation's actual graph writes. Reconciliation never mutates the pinned baseline's rows. */
export class GraphDeltaJournal {
  publication: Publication = { kind: "unknown" };
  readonly selected = new Set<string>();
  readonly sourceChanges = new Set<string>();

  constructor(
    readonly baseline: GraphDeltaBaseline,
    readonly selection: "all" | "files" | "range",
    readonly baselineReadMs: number | undefined,
  ) {}

  report(root: string, graph: Graph): GraphDeltaReport {
    const { baseline, publication, selection, selected, sourceChanges } = this;
    const changed = selection === "all" ? sourceChanges : selected;
    const displayPath = (file: string): string => toProjectDisplayPath(root, file);
    const changedFiles = () => Array.from(changed, displayPath).sort();
    const reload = (): GraphDeltaReport => ({
      changedFiles: changedFiles(),
      added: [],
      removed: [],
      requiresFullGraph: true,
    });
    if (publication.kind === "unknown" || baseline === undefined) return reload();

    const selectedKeys = selection === "all" ? undefined : new Set(Array.from(selected, fileIdentityKey));
    if (baseline === null) {
      // Initialization is not a patch to an older graph. Include project-pass edges of the named sources too.
      const added: Edge[] = [];
      for (const edge of graph.edges) {
        if (!selectedKeys || selectedKeys.has(fileIdentityKey(edge.from))) added.push(toRelativeEdge(root, edge));
      }
      return { changedFiles: changedFiles(), added: added.sort(compareEdges), removed: [] };
    }

    if (!isProjectEdgeDigest(baseline.projectEdgesDigest)) return reload();
    if (publication.kind === "unchanged") return { changedFiles: changedFiles(), added: [], removed: [] };
    if (publication.digest !== baseline.projectEdgesDigest) return reload();

    const added: Edge[] = [];
    const removed: Edge[] = [];
    const touchedOwners = new Set<string>();
    const compareBucket = (file: string, after?: readonly Edge[]): boolean => {
      const before = baseline.files[file]?.edges;
      if (!before?.length && !after?.length) return true;
      const remaining = new Map<string, Edge>();
      for (const edge of before ?? []) remaining.set(edgeKey(edge, true, displayPath), edge);
      const addedStart = added.length;
      for (const edge of after ?? []) {
        if (!remaining.delete(edgeKey(edge, true, displayPath))) added.push(toRelativeEdge(root, edge));
      }
      if (!remaining.size && added.length === addedStart) return true;
      if (selectedKeys && !selectedKeys.has(fileIdentityKey(file))) return false;
      touchedOwners.add(file);
      for (const edge of remaining.values()) removed.push(toRelativeEdge(root, edge));
      return true;
    };
    if (publication.kind === "replacements") {
      for (const file of publication.replaced) {
        const row = publication.rows.get(file);
        if (!row || !compareBucket(file, row.edges)) return reload();
      }
      for (const file of publication.retired) {
        if (!publication.replaced.has(file) && !compareBucket(file)) return reload();
      }
    } else {
      for (const [file, , edges] of publication.rows) {
        if (!compareBucket(file, edges)) return reload();
      }
      for (const file of Object.keys(baseline.files)) {
        if (!publication.signatures.has(file) && !compareBucket(file)) return reload();
      }
    }
    for (const file of touchedOwners) changed.add(file);
    return { changedFiles: changedFiles(), added: added.sort(compareEdges), removed: removed.sort(compareEdges) };
  }
}
