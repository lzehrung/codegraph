/** Turns the engine's module columns into the ordinary objects of a project index. */
import type { ImportBinding } from "../indexer/import-types.js";
import { SymbolKind, type ExportEntry, type ModuleIndex, type SymbolDef } from "../indexer/types.js";
import type { CallableIdentity } from "../languages/callable-arity.js";
import type { Edge, Range } from "../types.js";
import type { EngineModuleColumns } from "./contracts.js";

/** One file of a generation: its module, and its declarations by the engine's numbers. */
export type EngineModule = {
  module: ModuleIndex;
  declarations: (SymbolDef | undefined)[];
  edges: Edge[];
};

const DECL_WORDS = 12;
const IMPORT_WORDS = 15;
const EXPORT_WORDS = 8;

/** The bits of `Flags` in `engine/facts` that the index shows. */
const FLAG = { member: 2, local: 8, typeParameter: 16, signature: 512, unlisted: 8192 } as const;

/** By the number of a `DeclKind`. Interfaces, enums and namespaces are types to the index. */
const KINDS: readonly SymbolKind[] = [
  SymbolKind.Function,
  SymbolKind.Class,
  SymbolKind.TypeAlias,
  SymbolKind.TypeAlias,
  SymbolKind.TypeAlias,
  SymbolKind.TypeAlias,
  SymbolKind.Variable,
];

/** A token as line, column, index and length. */
export function readToken(words: Uint32Array, at: number): Range {
  const line = words[at]!;
  const column = words[at + 1]!;
  const index = words[at + 2]!;
  const length = words[at + 3]!;
  return { start: { line, column, index }, end: { line, column: column + length, index: index + length } };
}

/** Decodes the files of `columns`, calling `add` once per file in their order. */
export function decodeModules(
  columns: EngineModuleColumns,
  pathOf: (file: number) => string,
  add: (file: number, decoded: EngineModule) => void,
): void {
  const { strings, files } = columns;
  let declAt = 0;
  let importAt = 0;
  let exportAt = 0;
  let errorAt = 0;
  for (let at = 0; at < files.length; at += 7) {
    const number = files[at]!;
    const file = pathOf(number);
    const failed = files[at + 1] === 1;
    const module: ModuleIndex = { file, exports: [], imports: [], locals: [], parseErrorRanges: [] };
    if (failed) module.parserDegraded = true;
    else {
      module.nativeOutcome = "used";
      module.docstringsChecked = true;
    }
    const declarations: (SymbolDef | undefined)[] = [];
    for (const end = declAt + files[at + 2]! * DECL_WORDS; declAt < end; declAt += DECL_WORDS) {
      const flags = columns.decls[declAt + 3]!;
      const def = decodeDeclaration(columns.decls, declAt, strings, file, flags);
      declarations[columns.decls[declAt]!] = def;
      if (!(flags & FLAG.unlisted)) module.locals.push(def);
    }
    const edges: Edge[] = [];
    for (const end = importAt + files[at + 3]! * IMPORT_WORDS; importAt < end; importAt += IMPORT_WORDS) {
      const target = decodeTarget(columns.imports, importAt + 4, strings[columns.imports[importAt + 1]!]!, pathOf);
      const binding = decodeImport(columns.imports, importAt, strings, target);
      if (binding) module.imports.push(binding);
      edges.push(importEdge(file, strings[columns.imports[importAt + 1]!]!, target));
    }
    for (const end = exportAt + files[at + 4]! * EXPORT_WORDS; exportAt < end; exportAt += EXPORT_WORDS) {
      const entry = decodeExport(columns.exports, exportAt, strings, declarations);
      if (entry) module.exports.push(entry);
    }
    for (const end = errorAt + files[at + 5]! * 2; errorAt < end; errorAt += 2) {
      const [startIndex, endIndex] = [columns.errors[errorAt]!, columns.errors[errorAt + 1]!];
      module.parseErrorRanges!.push({ startIndex, endIndex });
    }
    const tag = files[at + 6]!;
    if (tag) module.goBuildTag = strings[tag - 1]!;
    add(number, { module, declarations, edges });
  }
}

function decodeDeclaration(
  words: Uint32Array,
  at: number,
  strings: readonly string[],
  file: string,
  flags: number,
): SymbolDef {
  const localName = strings[words[at + 1]!]!;
  const kind = KINDS[words[at + 2]!]!;
  const range = readToken(words, at + 4);
  const def: SymbolDef = { file, localName, kind, range, lineSpan: 1 };
  if (kind === SymbolKind.Function) {
    def.callable = decodeCallable(words, at, strings, def);
    def.complexity = 1;
  }
  if (flags & FLAG.member && flags & FLAG.signature) def.isMember = true;
  if (flags & FLAG.typeParameter) def.typeParameter = true;
  if (flags & FLAG.local) def.functionScoped = true;
  const doc = words[at + 11]!;
  if (doc) def.docstring = strings[doc - 1]!;
  return def;
}

function decodeCallable(
  words: Uint32Array,
  at: number,
  strings: readonly string[],
  { file, localName, range }: SymbolDef,
): CallableIdentity {
  const least = words[at + 8]!;
  const most = words[at + 9]!;
  const owner = words[at + 10]!;
  return {
    kind: owner ? "instance-method" : "function",
    arity: least ? { minArgs: least - 1, maxArgs: most ? most - 1 : null } : null,
    owner: owner ? strings[owner - 1]! : "",
    key: `${file}\0${localName}\0${range.start.index}\0${range.end.index}`,
  };
}

type ImportTarget = string | { external: string };

function decodeTarget(words: Uint32Array, at: number, from: string, pathOf: (file: number) => string): ImportTarget {
  return words[at] === 1 ? pathOf(words[at + 1]!) : { external: from };
}

function decodeImport(
  words: Uint32Array,
  at: number,
  strings: readonly string[],
  resolved: ImportTarget,
): ImportBinding | null {
  const from = strings[words[at + 1]!]!;
  const local = words[at + 2]!;
  switch (words[at]) {
    case 0:
      return {
        kind: "namespace",
        localNS: local ? strings[local - 1]! : from.slice(from.lastIndexOf("/") + 1),
        from,
        resolved,
      };
    case 3:
      return { kind: "star", from, resolved };
    default:
      return null;
  }
}

function importEdge(from: string, raw: string, target: ImportTarget): Edge {
  if (typeof target === "string") return { from, to: { type: "file", path: target }, raw };
  return { from, to: { type: "external", name: target.external }, raw };
}

function decodeExport(
  words: Uint32Array,
  at: number,
  strings: readonly string[],
  declarations: readonly (SymbolDef | undefined)[],
): ExportEntry | null {
  const target = declarations[words[at + 2]! - 1];
  const name = words[at + 1]!;
  if (words[at] !== 0 || !target || !name) return null;
  return { type: "local", exportedAs: strings[name - 1]!, target };
}
