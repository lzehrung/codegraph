/**
 * The Rust engine as the native addon exports it (`packages/codegraph-native/src/engine/binding`).
 *
 * Files and declarations cross as numbers. A file keeps its number for the life of an engine project; a declaration's
 * number is valid for one generation of its file. Tables cross as rows of 32-bit words, whose layout is described at
 * the Rust types of the same names.
 */
/** A file with the language of the engine it belongs to, and what names its content. */
export type EngineListedFile = { path: string; language?: string; signature?: string };
/** A manifest without a text exists and could not be read. */
export type EngineManifest = { path: string; text?: string };

/** What of a text is script, in a file that holds something else as well (`EngineScript` in the binding). */
export type EngineScript = { language: string; text: string; names: string[]; places: Uint32Array; note?: string };

/** What it took to make a generation. */
export type EngineWork = {
  lowered: number;
  changedKeys: number;
  keptResults: number;
  droppedResults: number;
  /** Microseconds spent on the facts of the changed files, and on the tables. */
  factsUs: number;
  tablesUs: number;
  /** The owned files that failed for a reason that may be gone the next time. */
  unsettled: number;
};

export type EngineModuleColumns = {
  strings: string[];
  files: Uint32Array;
  imports: Uint32Array;
  errors: Uint32Array;
  publicNames: Uint32Array;
};

export type EngineDeclarationColumns = {
  strings: string[];
  files: Uint32Array;
  decls: Uint32Array;
  exports: Uint32Array;
};

/** What the scopes of one file bind, and where a bare name means it (`ScopeColumns` in the binding). */
export type EngineScopeColumns = Record<"scopes" | "decls" | "loaded" | "uses", Uint32Array>;

export type EngineGraphColumns = { edges: Uint32Array; calls: Uint32Array; joined: Uint32Array };

export type EngineDefinition = {
  kind: number;
  file: number;
  decl: number;
  how: number;
  reason: number;
  from: number;
  exported?: string;
  declares: number;
  /** For a place that only another build reads: the files whose texts `readElsewhere` needs before anybody can answer. */
  files?: Uint32Array;
  /** The declaration that the name means in such a build, by itself. */
  declared?: EngineDeclarationColumns;
};

export type EngineReferences = {
  names: string[];
  sites: Uint32Array;
  doubts: Uint32Array;
  /** Whether the engine has looked everywhere and left nothing open. It says so itself, whatever the doubts are. */
  complete: boolean;
  obstacles: Uint32Array;
  twins: Uint32Array;
  shorthands: Uint32Array;
  isVariable: boolean;
};

/** One immutable state of a project. */
export type EngineGeneration = {
  /** Starts an update to the complete new listing. */
  update(files: EngineListedFile[]): EngineUpdate;
  work(): EngineWork;
  files(): Uint32Array;
  path(file: number): string;
  /**
   * The paths that decide where imports lead and that nobody lists: those of files that an import would take before the
   * one it leads to, if they were there, and those of the files that `beside` added.
   */
  sought(): string[];
  /**
   * The same state with exactly those files beside the listed ones, some of those that were sought. Imports can lead to
   * them. At the `closed` paths stands something that nobody can or may read. The `manifests` stay until the next call.
   * Null if it has all of that already. After any other answer it can seek further paths.
   */
  beside(files: string[], closed: string[], manifests: EngineManifest[]): EngineGeneration | null;
  /**
   * Marks the files that spell `word`, and leaves out those that say what they said in `base`. Without `hasEdges` the
   * dependencies are missing that only the file graph shows, which take the meaning of every name.
   */
  modules(files: Uint32Array, word: string, hasEdges: boolean, base?: EngineGeneration): EngineModuleColumns;
  /** The rest of what an index shows of these files, which is most of it. */
  declarations(files: Uint32Array): EngineDeclarationColumns;
  /** The scopes of a file, or null for one without facts. */
  scopes(file: number): EngineScopeColumns | null;
  globImports(files: Uint32Array): { strings: string[]; imports: Uint32Array };
  /** Files with a spelling that can name a declaration outside their own local scopes. */
  spellingCandidates(name: string): Uint32Array;
  /** The edges that start in these files. `membersOnly` leaves out what functions take from imports by a bare name. */
  graph(files: Uint32Array, membersOnly: boolean): EngineGraphColumns;
  /** Names the sources of this engine. What it keeps of a text means nothing to another build. */
  builtFrom(): string;
  /** Names every text that the answers follow, also of manifests that are not listed. */
  texts(): string;
  /** What a store needs to know these files again without their texts, or nothing for one that has to be read again. */
  keep(files: Uint32Array): (Uint8Array<ArrayBuffer> | null | undefined)[];
  /** Whether a text is the one that the positions of the file belong to. */
  holds(file: number, text: string): boolean;
  /** Takes the texts that such an answer needs, with null for a file that cannot be read. They stay with this state. */
  readElsewhere(files: Uint32Array, texts: (string | null)[]): void;
  definition(file: number, line: number, column: number): EngineDefinition;
  references(file: number, decl: number, newName?: string): EngineReferences;
  /** The places that write the name of a module, by the `file` and `decl` of its definition. */
  moduleReferences(file: number, decl: number): EngineReferences;
};

/** One update on its way. It changes nothing that anybody else can see, however it ends. */
export type EngineUpdate = {
  /** The positions of the files whose text `finish` needs. */
  stale(): Uint32Array;
  /** Takes what `keep` once gave for the stale files, in their order. What came through is not stale any more. */
  restore(found: (Uint8Array | undefined)[], threads: number): void;
  /** The stale files, by their place among them, for which the engine takes what another reader finds in a broken text. */
  takesFound(): Uint32Array;
  /** Those of them whose text has a mistake. `texts` has null for every other file. */
  torn(texts: (string | null)[], threads: number): Uint32Array;
  /**
   * Makes the next generation from one text for each stale file, or null for one that could not be read. `scripts` say
   * what of a text is script, unless all of it is. `signed` says whether each text is the content that the signature of
   * its file names. The file is read again next time otherwise.
   * `utf8` says whether the bytes of each file are UTF-8.
   */
  finish(
    texts: (string | null)[],
    scripts: (EngineScript | undefined)[],
    signed: boolean[],
    utf8: boolean[],
    manifests: EngineManifest[],
    threads: number,
  ): EngineGeneration;
};

/** What an addon with the engine exports beside the parser functions. */
export type EngineBinding = {
  EngineGeneration: {
    empty(root: string, foldCase: boolean): EngineGeneration;
    /** From here on no generation is taken apart, because the process ends. */
    leaveMemory(): void;
  };
  engineEdgeLabels: () => string[];
  engineLayout: () => number;
};
