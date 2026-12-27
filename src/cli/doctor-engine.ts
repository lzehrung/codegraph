import { loadCodegraphConfig } from "../config.js";
import { isGraphOnlyLanguage } from "../document-links/language-ids.js";
import { selectEngine } from "../engine/selection.js";
import type { BuildReport, EngineBuildReport } from "../indexer/types.js";
import { errorMessage } from "../util/errors.js";
import { listProjectFiles } from "../util/project-files.js";

type EngineFamily = EngineBuildReport["families"][string];
export type EngineReason = NonNullable<EngineFamily["fallback"]>["reason"];
export type DoctorEngineReport = {
  /** By language family. Without a reason, `CODEGRAPH_ENGINE` asks for the TypeScript engine. */
  families: Record<string, Pick<EngineFamily, "engine" | "files"> & { reason?: EngineReason }>;
  error?: string;
};

/** Asks which engine a build with the project's config would give each language family, without a build. */
export async function readProjectEngines(root: string): Promise<DoctorEngineReport> {
  const families: DoctorEngineReport["families"] = {};
  try {
    const { discovery, graph, languages } = await loadCodegraphConfig(root);
    const files = await listProjectFiles(root, undefined, discovery);
    const report: BuildReport = { timings: {} };
    const extensions = languages?.extensions;
    const opts = { ...(graph ? { graph } : {}), ...(extensions ? { languageExtensions: extensions } : {}) };
    const selected = selectEngine(files, opts, report);
    for (const [family, { fallback, ...row }] of Object.entries(report.engine?.families ?? {})) {
      if (isGraphOnlyLanguage(family)) continue;
      const engine = selected?.families.includes(family) ? "rust" : row.engine;
      families[family] = { engine, files: row.files, ...(fallback ? { reason: fallback.reason } : {}) };
    }
    return { families };
  } catch (error) {
    return { families, error: errorMessage(error) };
  }
}
