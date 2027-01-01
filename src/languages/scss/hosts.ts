import path from "node:path";
import type { EngineView } from "../../engine/view.js";
import type { ProjectIndex, ReferenceCoverage } from "../../indexer/types.js";
import type { FileId } from "../../types.js";
import { fileIdentityKey } from "../../util/paths.js";
import { moduleStem } from "./syntax.js";

const HOST_EXTENSIONS = [".vue", ".svelte"];

function hasHostExtension(file: FileId): boolean {
  const lower = file.toLowerCase();
  return HOST_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

/**
 * Vue and Svelte files import stylesheets from `<style>` blocks that SCSS navigation does not
 * read. Their imports are kept by target when a resolver proved one and by stem when not.
 */
export function hostImports(index: ProjectIndex): {
  byStem: Map<string, FileId[]>;
  byTarget: Map<string, FileId[]>;
} {
  const byStem = new Map<string, FileId[]>();
  const byTarget = new Map<string, FileId[]>();
  const add = (table: Map<string, FileId[]>, key: string, host: FileId): void => {
    const files = table.get(key);
    if (!files) table.set(key, [host]);
    else if (!files.includes(host)) files.push(host);
  };
  for (const edge of index.graph.edges) {
    if (!hasHostExtension(edge.from)) continue;
    if (edge.to.type === "file") add(byTarget, fileIdentityKey(edge.to.path), edge.from);
    else add(byStem, moduleStem(edge.raw), edge.from);
  }
  return { byStem, byTarget };
}

const unread = new WeakMap<ProjectIndex, ReturnType<typeof hostImports> & { parents: Map<string, Set<string>> }>();

/** Style blocks see names through a barrel or legacy import, but not a private @use. */
export function unreadStyles(index: ProjectIndex, view: EngineView, file: FileId): ReferenceCoverage | undefined {
  let imports = unread.get(index);
  if (!imports) {
    const parents = new Map<string, Set<string>>();
    imports = { ...hostImports(index), parents };
    if (imports.byStem.size || imports.byTarget.size) {
      for (const [key, number] of view.numbers) {
        for (const source of view.files.get(number)?.passesOn ?? []) {
          const from = fileIdentityKey(source);
          const files = parents.get(from) ?? new Set<string>();
          parents.set(from, files.add(key));
        }
      }
    }
    unread.set(index, imports);
  }
  if (!imports.byStem.size && !imports.byTarget.size) return undefined;
  const hosts = new Set<FileId>();
  const pending = new Set([fileIdentityKey(file)]);
  for (const key of pending) {
    const row = view.files.get(view.numbers.get(key)!);
    if (!row) continue;
    const stem = moduleStem(row.module.file);
    for (const host of imports.byTarget.get(key) ?? []) hosts.add(host);
    for (const host of imports.byStem.get(stem) ?? []) hosts.add(host);
    if (stem === "index") {
      for (const host of imports.byStem.get(moduleStem(path.dirname(row.module.file))) ?? []) hosts.add(host);
    }
    for (const parent of imports.parents.get(key) ?? []) pending.add(parent);
  }
  if (hosts.size)
    return {
      scope: "indexed_candidates",
      state: "partial",
      reasons: ["strategy_unavailable"],
      affectedFiles: [...hosts],
    };
}
