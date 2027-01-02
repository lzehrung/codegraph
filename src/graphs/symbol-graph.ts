import { visitLocals } from "../engine/modules.js";
import { declarationAt, engineViewOf } from "../engine/view.js";
import type { ImportBinding, ModuleIndex, ProjectIndex, ResolvedExport, SymbolDef } from "../indexer/types.js";
import {
  directModuleValueEntry,
  resolveExport,
  resolveImported,
  resolveModuleExports,
} from "../indexer/navigation-resolve.js";
import { importIdRoleSegment, importNodeId, phpNamedImportRole } from "../indexer/import-types.js";
import { graphRulesFor } from "../indexer/member-lookup-policies/graph-rules.js";
import type { GraphHooks } from "../indexer/member-lookup-policies/types.js";
import { supportForFileWithoutHeaderSample } from "../languages.js";
import { isJsTsLanguage } from "../languages/js-family.js";
import type { FileId, Range } from "../types.js";
import { fileIdentityKey, normalizePath } from "../util/paths.js";

export type SymbolNodeKind =
  | "function"
  | "class"
  | "variable"
  | "interface"
  | "type"
  | "default"
  | "table"
  | "view"
  | "column"
  | "index"
  | "constraint"
  | "routine"
  | "resource"
  | "data"
  | "module"
  | "output"
  | "import"
  | "namespaceImport";

export type SymbolVisibility = "public" | "private" | "protected" | "internal";

export type SymbolNode = {
  id: string;
  file: FileId;
  name: string;
  kind: SymbolNodeKind;
  docstring?: string;
  lineSpan?: number;
  complexity?: number;
  visibility?: SymbolVisibility;
  implementationTarget?: boolean;
  memberArity?: number;
  /** The detailed pass proved this binding holds a function (e.g. `const f = () => 1`). */
  callable?: true;
  /** Alternate declarations of one callable name; each keeps its own body and outgoing edges. */
  callableAlternatives?: Readonly<{ representative: string; alternate: string }>;
};

export type SymbolEdge = {
  from: string;
  to: string;
  label?: string;
  site?: { file: FileId; range: Range };
};

/** Executable source scopes without a caller symbol. These are not symbol graph nodes. */
export type CallerContextOrigin = { file: FileId; range: Range } & (
  | { kind: "module" }
  | { kind: "anonymous"; syntax: CallerContextSyntax; enclosingId?: string }
);

export const CALLER_CONTEXT_SYNTAX = ["arrow", "function", "lambda", "block", "closure"] as const;
export type CallerContextSyntax = (typeof CALLER_CONTEXT_SYNTAX)[number];

export type CallerContextCall = {
  origin: CallerContextOrigin;
  to: string;
  /** The callee token, in the origin's file. */
  range: Range;
};

export type SymbolGraph = {
  nodes: Map<string, SymbolNode>;
  edges: SymbolEdge[];
  /** The node that stands for a declaration without one: C and C++ can declare one thing in several places. */
  nodeAliases?: ReadonlyMap<string, string>;
  callerContextCalls?: CallerContextCall[];
};

/** The id of the node that stands for a declaration: its own, or that of another declaration of the same thing. */
export function standingNodeId(graph: SymbolGraph, id: string): string {
  return graph.nodes.has(id) ? id : (graph.nodeAliases?.get(id) ?? id);
}

export type BuildSymbolGraphOptions = {
  files?: Set<FileId>;
};

function normalizeSymbolNodeKind(kind: string): SymbolNodeKind {
  if (kind === "function") return "function";
  if (kind === "class") return "class";
  if (kind === "variable") return "variable";
  if (kind === "interface") return "interface";
  if (kind === "type") return "type";
  if (kind === "default") return "default";
  if (kind === "table") return "table";
  if (kind === "view") return "view";
  if (kind === "column") return "column";
  if (kind === "index") return "index";
  if (kind === "constraint") return "constraint";
  if (kind === "routine") return "routine";
  if (kind === "resource") return "resource";
  if (kind === "data") return "data";
  if (kind === "module") return "module";
  if (kind === "output") return "output";
  if (kind === "import") return "import";
  if (kind === "namespaceImport") return "namespaceImport";
  return "variable";
}

export function defNodeId(def: { file: string; localName: string; range?: { start: { index?: number } } }): string {
  const index = def.range?.start?.index ?? 0;
  const file = typeof def.file === "string" ? def.file.replace(/\\/g, "/") : def.file;
  // Joined, it is one string. A template would leave a chain of pieces, and add the one string on the first comparison.
  return [file, def.localName, index].join("::");
}

export function nodeForDef(def: {
  file: string;
  localName: string;
  kind: string;
  range?: { start: { index?: number } };
  docstring?: string;
  lineSpan?: number;
  complexity?: number;
}): SymbolNode {
  const kind = normalizeSymbolNodeKind(def.kind);
  const node: SymbolNode = { id: defNodeId(def), file: def.file, name: def.localName, kind };
  if (def.docstring) node.docstring = def.docstring;
  if (def.lineSpan) node.lineSpan = def.lineSpan;
  if (typeof def.complexity === "number") node.complexity = def.complexity;
  return node;
}

function normalizeFileFilter(files?: Set<FileId>): Set<string> | undefined {
  if (!files) return undefined;
  return new Set(Array.from(files, fileIdentityKey));
}

/**
 * One file's part of the base graph, in the order the build emits it: each node it adds unless the graph already holds
 * that id (an import alias node, or the definition an import names, whose node is built only when it is missing), and
 * its import edges.
 */
type BaseGraphSection = {
  nodeIds: string[];
  nodes: Array<SymbolNode | SymbolDef>;
  edges: SymbolEdge[];
};

/** Adds the nodes of `section` the graph lacks, and passes on each edge whose source, target, and label are new. */
function replayBaseGraphSection(
  section: BaseGraphSection,
  nodes: Map<string, SymbolNode>,
  seenEdges: Set<string>,
  pushEdge: (edge: SymbolEdge) => void,
): void {
  const { nodeIds } = section;
  for (let position = 0; position < nodeIds.length; position += 1) {
    const id = nodeIds[position]!;
    if (nodes.has(id)) continue;
    const node = section.nodes[position]!;
    nodes.set(id, "localName" in node ? nodeForDef(node) : node);
  }
  for (const edge of section.edges) {
    const key = `${edge.from}->${edge.to}::${edge.label ?? ""}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    pushEdge(edge);
  }
}

/** Computes each file's import section; the sections of one build share their export lookups. */
function createImportSectionBuilder(index: ProjectIndex): (mod: ModuleIndex, displayFile: string) => BaseGraphSection {
  const exportResolutions = new Map<string, SymbolDef | null>();
  const moduleExportResolutions = new Map<string, ReadonlyMap<string, ResolvedExport>>();
  // The target's language decides whether its locals are importable and who enforces its visibility.
  const targetGraphRules = new Map<string, GraphHooks>();

  const resolveDefinition = (
    targetFile: FileId,
    exportedName: string,
    imp?: Extract<ImportBinding, { kind: "named" }>,
  ): SymbolDef | null => {
    const targetKey = fileIdentityKey(targetFile);
    let targetRules = targetGraphRules.get(targetKey);
    if (!targetRules) {
      targetRules = graphRulesFor(supportForFileWithoutHeaderSample(targetFile, index.languageExtensions)?.id ?? "");
      targetGraphRules.set(targetKey, targetRules);
    }
    const allowLocalFallback = targetRules.aliasExportOptions?.allowLocalFallback ?? true;
    const roleSegment = imp ? importIdRoleSegment(imp) : undefined;
    const resolutionKey = `${targetKey}::${exportedName}::${roleSegment ?? ""}::${allowLocalFallback ? "local" : "export"}::${imp?.jvmTypeOwnerStartIndex ?? ""}::${imp?.jvmStaticWildcardName ?? ""}::${imp?.jvmSamePackage ? "same-jvm-package" : "other-jvm-package"}`;
    let def: SymbolDef | null;
    if (exportResolutions.has(resolutionKey)) {
      def = exportResolutions.get(resolutionKey)!;
    } else if (
      imp &&
      (phpNamedImportRole(imp) !== undefined ||
        imp.jvmTypeOwnerStartIndex !== undefined ||
        targetRules.importResolverVisibility)
    ) {
      // Import resolution also enforces the target's member visibility (Java).
      const resolved = resolveImported(index, imp, exportedName, { allowLocalFallback });
      def = resolved && !("namespace" in resolved) ? resolved : null;
      exportResolutions.set(resolutionKey, def);
    } else {
      const resolved = resolveExport(index, targetFile, exportedName, {
        allowLocalFallback,
        ...(imp?.cNamespace ? { cNamespace: imp.cNamespace } : {}),
      });
      def = resolved?.kind === "resolved" ? resolved.def : null;
      exportResolutions.set(resolutionKey, def);
    }
    return def;
  };

  return (mod, displayFile) => {
    const section: BaseGraphSection = { nodeIds: [], nodes: [], edges: [] };
    const addNode = (id: string, node: SymbolNode | SymbolDef): void => {
      section.nodeIds.push(id);
      section.nodes.push(node);
    };
    const addEdge = (from: string, to: string, label?: string) => {
      section.edges.push(label ? { from, to, label } : { from, to });
    };
    const addDefinitionEdge = (
      aliasId: string,
      targetFile: FileId,
      exportedName: string,
      label: string,
      imp?: Extract<ImportBinding, { kind: "named" }>,
    ): boolean => {
      const def = resolveDefinition(targetFile, exportedName, imp);
      if (!def) return false;
      const targetId = defNodeId(def);
      addNode(targetId, def);
      addEdge(aliasId, targetId, label);
      return true;
    };

    for (const imp of mod.imports) {
      if (!imp) continue;
      const targetFile = typeof imp.resolved === "string" ? normalizePath(imp.resolved) : undefined;

      if (imp.kind === "named") {
        const aliasId = importNodeId(displayFile, imp);
        addNode(aliasId, { id: aliasId, file: displayFile, name: imp.local, kind: "import" });
        if (targetFile) addDefinitionEdge(aliasId, targetFile, imp.imported, imp.imported, imp);
      } else if (imp.kind === "default") {
        const aliasId = importNodeId(displayFile, imp);
        addNode(aliasId, { id: aliasId, file: displayFile, name: imp.local, kind: "import" });
        if (targetFile && !addDefinitionEdge(aliasId, targetFile, "default", "default")) {
          const targetModule = index.byFile.get(fileIdentityKey(targetFile));
          const languageId = supportForFileWithoutHeaderSample(targetFile, index.languageExtensions)?.id;
          const fallbackExport = isJsTsLanguage(languageId ?? "")
            ? targetModule && directModuleValueEntry(targetModule)?.target
            : targetModule?.exports.find((entry) => entry.type === "local")?.target;
          if (fallbackExport) {
            const targetId = defNodeId(fallbackExport);
            addNode(targetId, fallbackExport);
            addEdge(aliasId, targetId, "default");
          }
        }
      } else if (imp.kind === "namespace") {
        const aliasId = importNodeId(displayFile, imp);
        addNode(aliasId, { id: aliasId, file: displayFile, name: imp.localNS, kind: "namespaceImport" });
        if (targetFile) {
          const targetKey = fileIdentityKey(targetFile);
          let exports: ReadonlyMap<string, ResolvedExport>;
          if (moduleExportResolutions.has(targetKey)) {
            exports = moduleExportResolutions.get(targetKey)!;
          } else {
            exports = resolveModuleExports(index, targetFile, { allowLocalFallback: false });
            moduleExportResolutions.set(targetKey, exports);
          }
          for (const [exportedName, resolved] of exports) {
            if (resolved.kind !== "resolved") continue;
            const def = resolved.def;
            const targetId = defNodeId(def);
            addNode(targetId, def);
            addEdge(aliasId, targetId, exportedName);
          }
        }
      }
    }
    return section;
  };
}

/**
 * Builds the base graph into `nodes` and `pushEdge`: the node of every local of every included file, then each file's
 * import section in file order, with each import edge passed on once per source, target, and label.
 */
export async function assembleBaseGraph(
  index: ProjectIndex,
  opts: BuildSymbolGraphOptions | undefined,
  nodes: Map<string, SymbolNode>,
  pushEdge: (edge: SymbolEdge) => void,
): Promise<void> {
  await Promise.resolve();
  const includedFiles = normalizeFileFilter(opts?.files);
  const shouldIncludeFile = (file: FileId): boolean => {
    if (!includedFiles) return true;
    return includedFiles.has(fileIdentityKey(file));
  };

  for (const mod of index.byFile.values()) {
    const displayFile = normalizePath(mod.file);
    if (!shouldIncludeFile(displayFile)) continue;
    visitLocals(mod, (local) => {
      const node = nodeForDef(local);
      if (!nodes.has(node.id)) nodes.set(node.id, node);
    });
  }
  const importSection = createImportSectionBuilder(index);
  const seenEdges = new Set<string>();
  for (const mod of index.byFile.values()) {
    const displayFile = normalizePath(mod.file);
    if (!shouldIncludeFile(displayFile)) continue;
    replayBaseGraphSection(importSection(mod, displayFile), nodes, seenEdges, pushEdge);
  }
  const view = engineViewOf(index);
  if (view) {
    const files: number[] = [];
    for (const [file, row] of view.files) {
      if (row.hasGlobs && shouldIncludeFile(row.module.file)) files.push(file);
    }
    if (!files.length) return;
    const { imports, strings } = view.generation.globImports(Uint32Array.from(files));
    for (let i = 0; i < imports.length; i += 4) {
      const file = view.files.get(imports[i]!)!.module.file;
      const name = strings[imports[i + 1]!]!;
      const def = declarationAt(view, imports[i + 2]!, imports[i + 3]!);
      if (!def) continue;
      const from = importNodeId(file, { kind: "named", local: name, imported: name, from: def.file });
      const to = defNodeId(def);
      if (!nodes.has(from)) nodes.set(from, { id: from, file, name, kind: "import" });
      if (!nodes.has(to)) nodes.set(to, nodeForDef(def));
      const key = `${from}->${to}::${name}`;
      if (seenEdges.has(key)) continue;
      seenEdges.add(key);
      pushEdge({ from, to, label: name });
    }
  }
}

export async function buildSymbolGraph(index: ProjectIndex, opts?: BuildSymbolGraphOptions): Promise<SymbolGraph> {
  const nodes = new Map<string, SymbolNode>();
  const edges: SymbolEdge[] = [];
  await assembleBaseGraph(index, opts, nodes, (edge) => {
    edges.push(edge);
  });
  return { nodes, edges };
}
