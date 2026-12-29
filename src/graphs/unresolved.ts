import { builtinModules } from "node:module";
import { isGraphOnlyLanguage } from "../document-links.js";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import type { FileId, Graph } from "../types.js";
import { fileIdentityKey } from "../util/paths.js";
import {
  classifyExternalSpecifier,
  type ExternalSpecifierClassification,
  type ExternalSpecifierClassificationOptions,
} from "./external-classifier.js";

const NODE_BUILTIN_MODULES = new Set<string>([
  ...builtinModules,
  ...builtinModules.filter((name) => !name.startsWith("node:")).map((name) => `node:${name}`),
]);

function isNodeBuiltinSpecifier(specifier: string): boolean {
  return NODE_BUILTIN_MODULES.has(specifier);
}

export type UnresolvedImportOptions = ExternalSpecifierClassificationOptions & {
  includeGraphOnly?: boolean;
};

function isGraphOnlyImporter(file: FileId): boolean {
  const support = supportForFileWithoutHeaderSample(file);
  return support ? isGraphOnlyLanguage(support.id) : false;
}

export function getUnresolvedImports(
  graph: Graph,
  opts: UnresolvedImportOptions = {},
): Array<{
  name: string;
  importers: Array<{ file: FileId; raw: string }>;
}> {
  const unresolved = new Map<string, Map<FileId, { file: FileId; raw: string }>>();
  const classificationCache = new Map<string, ExternalSpecifierClassification>();
  const graphOnlyImporterCache = new Map<FileId, boolean>();
  for (const edge of graph.edges) {
    if (edge.to.type !== "external") continue;
    if (!opts.includeGraphOnly) {
      let graphOnly = graphOnlyImporterCache.get(edge.from);
      if (graphOnly === undefined) {
        graphOnly = isGraphOnlyImporter(edge.from);
        graphOnlyImporterCache.set(edge.from, graphOnly);
      }
      if (graphOnly) continue;
    }
    if (isNodeBuiltinSpecifier(edge.to.name) || isNodeBuiltinSpecifier(edge.raw)) continue;
    const classificationKey = `${edge.from}\0${edge.to.name}\0${edge.raw}\0${opts.projectRoot ?? ""}`;
    let classification = classificationCache.get(classificationKey);
    if (!classification) {
      classification = classifyExternalSpecifier({
        raw: edge.raw,
        externalName: edge.to.name,
        importerFile: edge.from,
        options: opts,
      });
      classificationCache.set(classificationKey, classification);
    }
    if (classification.status !== "unresolved") continue;
    let importers = unresolved.get(edge.to.name);
    if (!importers) unresolved.set(edge.to.name, (importers = new Map()));
    const file = fileIdentityKey(edge.from);
    if (!importers.has(file)) importers.set(file, { file: edge.from, raw: edge.raw });
  }
  return Array.from(unresolved.entries())
    .map(([name, importers]) => ({ name, importers: [...importers.values()] }))
    .sort((left, right) => right.importers.length - left.importers.length);
}
