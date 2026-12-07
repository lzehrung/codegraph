export type Pos = { line: number; column: number; index?: number };
export type Range = { start: Pos; end: Pos };
export type FileId = string;

export type EdgeTo = { type: "file"; path: FileId } | { type: "external"; name: string };

export type Edge = {
  from: FileId;
  to: EdgeTo;
  raw: string;
  typeOnly?: boolean;
  resolved?: "heuristic" | "precise";
  confidence?: number;
  /** C/C++ include form. Absent on older edges and on specifiers that are not includes. */
  includeForm?: "literal" | "angle" | "macro";
  /** A dependency proved by a qualified name rather than a whole-file load. */
  nameOnly?: true;
};

export type ProgressUpdate = {
  type: "progress";
  message: string;
  /**
   * Stable human-readable activity for display while the count is not meaningful.
   * `message` can identify a file and therefore is not safe to render as a status line.
   */
  activity?: string;
  current: number;
  total: number;
  /** Singular noun the count measures (`unit`, `pair`). The display pluralizes it. Defaults to `file`. */
  unit?: string;
  phase?: "start" | "update" | "complete";
  mode?: "build" | "update" | "check";
  elapsedMs?: number;
};

export type Graph = { nodes: Set<FileId>; edges: Edge[] };
