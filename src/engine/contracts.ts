/**
 * The Rust engine as the native addon exports it (`packages/codegraph-native/src/engine/binding`).
 *
 * Files and declarations cross as numbers. A file keeps its number for the life of an engine project; a declaration's
 * number is valid for one generation of its file. Tables cross as rows of 32-bit words, whose layout is described at
 * the Rust types of the same names.
 */
export type EngineListedFile = { path: string; language?: string; signature: string };
export type EngineManifest = { path: string; text: string };

/** What it took to make a generation. */
export type EngineWork = {
  lowered: number;
  changedKeys: number;
  keptResults: number;
  droppedResults: number;
  /** Microseconds spent on the facts of the changed files, and on the tables. */
  factsUs: number;
  tablesUs: number;
};

export type EngineModuleColumns = {
  strings: string[];
  files: Uint32Array;
  decls: Uint32Array;
  imports: Uint32Array;
  exports: Uint32Array;
  errors: Uint32Array;
};

export type EngineGraphColumns = { edges: Uint32Array; calls: Uint32Array };

export type EngineDefinition = { kind: number; file: number; decl: number; how: number; reason: number };

export type EngineReferences = { sites: Uint32Array; doubts: Uint32Array; twins: Uint32Array };

/** One immutable state of a project. */
export type EngineGeneration = {
  /** Starts an update to the complete new listing. */
  update(files: EngineListedFile[]): EngineUpdate;
  work(): EngineWork;
  files(): Uint32Array;
  modules(files: Uint32Array): EngineModuleColumns;
  /** The edges that start in these files. */
  graph(files: Uint32Array): EngineGraphColumns;
  definition(file: number, line: number, column: number): EngineDefinition;
  references(file: number, decl: number, rename: boolean): EngineReferences;
};

/** One update on its way. It changes nothing that anybody else can see, however it ends. */
export type EngineUpdate = {
  /** The positions of the files whose text `finish` needs. */
  stale(): Uint32Array;
  /** Makes the next generation from one text for each stale file, or null for one that could not be read. */
  finish(texts: (string | null)[], manifests: EngineManifest[], threads: number): EngineGeneration;
};

/** What an addon with the engine exports beside the parser functions. */
export type EngineBinding = {
  EngineGeneration: { empty(root: string, foldCase: boolean): EngineGeneration };
  engineEdgeLabels: () => string[];
  engineLayout: () => number;
};
