import path from "node:path";
import { previewRenameInSnapshot } from "../../src/agent/rename-preview.js";
import type { AgentProjectSnapshot } from "../../src/agent/session.js";
import { findReferences, goToDefinition, symbolId } from "../../src/index.js";
import { normalizePath } from "../../src/util/paths.js";
import { requestAt, siteOf, type Site } from "./warm-builds.js";

/** Coverage with its reason and file or token location, the exact reference sites, and rename safety. */
export type DeclarationAnswer = { coverage: string; sites: string[]; safe: boolean; renameOccurrence?: string };
export type Answers = {
  gotos: Record<string, string>;
  declarations: Record<string, DeclarationAnswer>;
  /** Every call and construction edge of the detailed graph as `label from -> to @site`, when the probe asks for them. */
  edges?: string[];
};
/** `maxReferences` bounds each `findReferences` as a consumer that wants few references does; the rename stays unbounded. */
export type Probe = {
  uses: Record<string, Site>;
  declarations: Record<string, Site>;
  edges?: true;
  maxReferences?: number;
};

function edgesOf(root: string, snapshot: AgentProjectSnapshot): string[] {
  const { nodes, edges } = snapshot.symbolGraph;
  const where = (file: string | undefined): string => (file ? normalizePath(path.relative(root, file)) : "");
  return edges
    .filter((edge) => edge.label === "calls" || edge.label === "instantiates")
    .map((edge) => {
      const from = nodes.get(edge.from);
      const to = nodes.get(edge.to);
      const site = edge.site ? siteOf(root, edge.site.file, edge.site.range) : "";
      return `${edge.label ?? "edge"} ${where(from?.file)}:${from?.name} -> ${where(to?.file)}:${to?.name} @${site}`;
    })
    .sort();
}

/** What go-to-definition, find-references, the rename preview and, when asked, the graph edges answer for a snapshot. */
export async function answersAt(root: string, snapshot: AgentProjectSnapshot, probe: Probe): Promise<Answers> {
  const gotos: Answers["gotos"] = {};
  for (const [label, use] of Object.entries(probe.uses)) {
    const answer = await goToDefinition(snapshot.index, await requestAt(root, use));
    gotos[label] =
      answer.status === "ok" ? siteOf(root, answer.definition.file, answer.definition.range) : answer.status;
  }
  const declarations: Answers["declarations"] = {};
  for (const [label, site] of Object.entries(probe.declarations)) {
    const found = await findReferences(
      snapshot.index,
      await requestAt(root, site),
      probe.maxReferences ? { maxReferences: probe.maxReferences } : undefined,
    );
    if (found.status !== "ok") throw new Error(`${label}: ${found.reason}`);
    const { state, reasons = [], affectedFiles = [], unaccountedOccurrence } = found.referenceCoverage;
    const witness = unaccountedOccurrence && siteOf(root, unaccountedOccurrence.file, unaccountedOccurrence.range);
    const affected =
      witness ??
      affectedFiles
        .map((file) => normalizePath(path.relative(root, file)))
        .sort()
        .join(" ");
    const preview = await previewRenameInSnapshot(snapshot, {
      root,
      handle: symbolId(found.definition),
      newName: "Renamed",
    });
    const renameDoubt = !witness && preview.unsafeSites.find(({ reason }) => reason === "unaccounted_occurrence");
    declarations[label] = {
      coverage: state === "complete" ? state : `${state} ${reasons.join(",")}: ${affected}`,
      sites: found.references.map((reference) => siteOf(root, reference.file, reference.range)).sort(),
      safe: preview.safe,
      ...(renameDoubt
        ? { renameOccurrence: siteOf(root, path.join(root, renameDoubt.location.file), renameDoubt.location.range) }
        : {}),
    };
  }
  return { gotos, declarations, ...(probe.edges ? { edges: edgesOf(root, snapshot) } : {}) };
}

/** The coverage of a declaration whose name an import cannot bind: partial, naming each importing file. */
export function doubtedBy(...files: string[]): string {
  return `partial unresolved_import: ${files.join(" ")}`;
}

export function unaccountedAt(site: string): Pick<DeclarationAnswer, "coverage" | "safe"> {
  return { coverage: `partial unaccounted_occurrence: ${site}`, safe: false };
}
