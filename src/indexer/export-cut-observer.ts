/**
 * Debug-only observer of `resolveExport` walks that a repeated module visit cut short (a re-export cycle, or a second
 * route to a module whose first walk was not cached). `graphs/detailed-graph-debug.ts` installs it for one detailed
 * graph build when `CODEGRAPH_DEBUG_EXPORT_CUTS=1`; otherwise it stays unset and the cut branch calls nothing.
 */
export type ExportCutObserver = (rootFileKey: string, rootExportedName: string) => void;

export let exportCutObserver: ExportCutObserver | undefined;

export function setExportCutObserver(observer: ExportCutObserver | undefined): void {
  exportCutObserver = observer;
}
