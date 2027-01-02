/** Turns the engine's module columns into the ordinary objects of a project index. */
import type { ImportBinding } from "../indexer/import-types.js";
import { unexpandedModule } from "../indexer/unexpanded-modules.js";
import { SymbolKind, type ExportEntry, type ModuleIndex, type SymbolDef } from "../indexer/types.js";
import type { CallableIdentity } from "../languages/callable-arity.js";
import type { NativeFallbackReason } from "../native/contracts.js";
import type { Edge, Range } from "../types.js";
import { appendToArrayMap } from "../util/collections.js";
import type { EngineDeclarationColumns, EngineModuleColumns } from "./contracts.js";

/** One file of a generation. */
export type EngineModule = {
  module: ModuleIndex;
  /** Its imports by the engine's numbers, without those that bind nothing. */
  imports: (ImportBinding | undefined)[];
  /** What the names of packages of several files open, by the numbers of the imports. */
  packages: SymbolDef[];
  edges: Edge[];
  /** Whether `edges` leaves out dependencies because nobody had asked for the file graph. */
  lacksEdges?: boolean;
  /** The written script specifiers, only requested by the single-text API. */
  specifiers?: ReadonlyArray<{ spec: string; typeOnly: boolean; byRequire: boolean; binding: ImportBinding | null }>;
  /** The Python imports that stand inside of another statement. */
  nested?: ReadonlySet<ImportBinding>;
  /** Why the file has no symbols. */
  failure?: string;
  /** Why what the parser said of it may be incomplete. */
  degraded?: string;
  fallbackReason?: NativeFallbackReason;
  /** Whether the file spells `angular`, the global object of AngularJS. */
  hasAngular: boolean;
  hasGlobs?: boolean;
  /** Files whose names this text passes on, for a reader outside the engine. */
  passesOn?: readonly string[];
  isPython: boolean;
  /** What `scriptOf` said about the files that a component leads to. */
  note?: string;
};

/** Which rules of its own the index has for the family of a file. */
type FamilyMarks = { hasExports: boolean; isPython: boolean; isProgram: boolean; exportsOnly: boolean };

/** Why a file has no symbols, by the number of its outcome (`Outcome::code`). */
export const FAILURES: Readonly<Record<number, string>> = {
  2: "The file could not be read",
  3: "The parser failed on the file",
  4: "The source nests too deeply to be read",
  5: "The source is too large to be read",
  6: "The Rust engine failed on the file",
};

const SOURCE_TOO_LARGE = 5;
const NO_TEXT = 2;

/** The code of a file that was read although its bytes are not UTF-8 (`SourceFile::code`): its lists are partial. */
const REPLACED_BYTES = 7;

/** The kinds of an import that binds nothing: of a module, and of a package that only stands around one. */
const LOADED = 4;
const AROUND = 5;

/** The marks of an import: it is about types only, only the tests of the file need it, and `require` loads it. */
const TYPE_ONLY = 1;
const FOR_TESTS = 2;
const BY_REQUIRE = 4;
const WITHIN = 8;
const LIKELY = 16;

/** Program import marks in binding/columns.rs; zero also marks inferred dependencies. */
const MEMBER_IMPORT = 2;
const PACKAGE_IMPORT = 4;
const SAME_PACKAGE = 8;
/** What a PHP clause takes, by the number behind these marks. */
const PHP_IMPORT_TYPES = [undefined, "class", "function", "const"] as const;

const FILE_WORDS = 8;
const IMPORT_WORDS = 19;
const DECLARED_WORDS = 4;
const DECL_WORDS = 14;
const EXPORT_WORDS = 8;

/** The bits of `Flags` in `engine/facts` that the index reads. */
export const FLAG = {
  member: 1 << 1,
  method: 1 << 2,
  typeParameter: 1 << 4,
  parameter: 1 << 8,
  signature: 1 << 9,
  structural: 1 << 10,
  callable: 1 << 12,
  unlisted: 1 << 13,
  overridable: 1 << 14,
  optional: 1 << 20,
  outlineHidden: 1 << 21,
  guarded: 1 << 18,
  static: 1 << 28,
  extension: 1 << 29,
  inFunction: 1 << 30,
} as const;

/** Python-only marks in the high half of the kind word. */
const PYTHON_CLASS_RECEIVER = 1 << 16;
const DECL_KIND_MASK = 0xffff;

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

/** What Terraform and SQL call a declaration, by the high half of the kind word less one. */
const BLOCK_KINDS: readonly SymbolKind[] = [
  SymbolKind.Resource,
  SymbolKind.DataSource,
  SymbolKind.Module,
  SymbolKind.Output,
  SymbolKind.Table,
  SymbolKind.View,
  SymbolKind.Index,
  SymbolKind.Constraint,
  SymbolKind.Routine,
  SymbolKind.Column,
];

/** The number of an interface, which only C# has a kind of its own for. */
const INTERFACE = 2;
/** The number of a `DeclKind` for a namespace of C#. */
const NAMESPACE = 5;

/** The mark of an export beside the one for types: it is the one value that the module hands out. */
const WHOLE_VALUE = 2;

/** A range as line, column and index of both ends. */
export function readRange(words: Uint32Array, at: number): Range {
  return {
    start: { line: words[at]!, column: words[at + 1]!, index: words[at + 2]! },
    end: { line: words[at + 3]!, column: words[at + 4]!, index: words[at + 5]! },
  };
}

type ModuleList = "exports" | "locals";

type ReadLists = (module: ModuleIndex) => EngineDeclarations;

/** Who says what the lists of a module hold that nobody has read yet. */
const listsOf = new WeakMap<ModuleIndex, ReadLists>();
const hiddenFromOutline = new WeakMap<SymbolDef, "constructor" | "local">();

/** A constructor has an exact position, but is not a second meaning of the type's path. */
export function hasOwnSymbolPath(definition: SymbolDef): boolean {
  return hiddenFromOutline.get(definition) !== "constructor";
}

/** A list that the first read works out. From then on, or once somebody has set it, it is a property like any other. */
function readLater(name: ModuleList): PropertyDescriptor & ThisType<ModuleIndex> {
  // False for a frozen or sealed module. That one keeps the accessor, which finds the same list each time.
  const settle = (module: ModuleIndex, value: unknown): boolean =>
    Reflect.defineProperty(module, name, { value, writable: true, enumerable: true, configurable: true });
  return {
    enumerable: true,
    configurable: true,
    get() {
      const list = listsOf.get(this)!(this)[name];
      settle(this, list);
      return list;
    },
    set(list: unknown) {
      if (!settle(this, list)) throw new TypeError(`Nobody can change the ${name} of this module any more.`);
    },
  };
}

/** One pair for all modules, because V8 only keeps objects small whose accessors are the same. */
const LISTS = { exports: readLater("exports"), locals: readLater("locals") };

/**
 * Lets `lists` say what the lists of a module hold. Those that somebody has read or set are forgotten, except in a module
 * that somebody has frozen or sealed. That one keeps them, and they are the same in every state that has the module.
 */
export function readListsFrom(module: ModuleIndex, lists: ReadLists): void {
  listsOf.set(module, lists);
  for (const name of ["locals", "exports"] as const) {
    if (!Object.getOwnPropertyDescriptor(module, name)?.get) Reflect.defineProperty(module, name, LISTS[name]);
  }
}

/**
 * Decodes the files of `columns`, calling `add` once per file in their order. The declarations, which are most of a
 * project, wait until somebody reads a list of the module (`readListsFrom`).
 */
export function decodeModules(
  columns: EngineModuleColumns,
  pathOf: (file: number) => string,
  add: (file: number, decoded: EngineModule) => void,
  writtenSpecifiers = false,
): void {
  const { strings, files } = columns;
  let importAt = 0;
  let errorAt = 0;
  let publicNameAt = 0;
  for (let at = 0; at < files.length; at += FILE_WORDS) {
    const number = files[at]!;
    const file = pathOf(number);
    const code = files[at + 1]!;
    const failure = FAILURES[code];
    const marks = files[at + 5]!;
    const isEcma = (marks & 1) !== 0;
    const aliases = (marks & 4) !== 0;
    // Nobody imports a file, so what its names lead to stands here as if somebody had.
    const isProgram = (marks & 32) !== 0;
    const isRust = (marks & 64) !== 0;
    const takesText = (marks & 128) !== 0;
    const lacksEdges = (marks & 512) !== 0;
    // Only a module without export clauses publishes its imported aliases again.
    const isPython = !isProgram && !isEcma && aliases;
    const hasAngular = isEcma && (marks & 2) !== 0;
    const eager: Omit<ModuleIndex, ModuleList> = { file, imports: [], parseErrorRanges: [] };
    const module = Object.defineProperties(eager, LISTS) as ModuleIndex;
    const tooLarge = code === SOURCE_TOO_LARGE;
    const replaced = code === REPLACED_BYTES ? "The source contains bytes that are not UTF-8" : undefined;
    const degraded = tooLarge ? undefined : (failure ?? replaced);
    if (degraded) module.parserDegraded = true;
    const fallbackReason = tooLarge ? "sourceTooLarge" : failure && code !== NO_TEXT && "queryFailure";
    if (fallbackReason) module.nativeOutcome = "skipped";
    if (!failure) {
      module.nativeOutcome = "used";
      module.docstringsChecked = true;
    }
    if (marks & 8) {
      module.exportsUnchecked = true;
      module.pythonStarNames = "dynamic";
    } else if (marks & 16) {
      const end = publicNameAt + files[at + 7]!;
      const names = new Set<string>();
      for (; publicNameAt < end; publicNameAt++) names.add(strings[columns.publicNames[publicNameAt]!]!);
      module.pythonStarNames = [...names];
    }
    const imports: (ImportBinding | undefined)[] = [];
    const packages: SymbolDef[] = [];
    const edges: Edge[] = [];
    const loaded = new Set<string>();
    let hasGlobs = false;
    let passesOn: string[] | undefined;
    const specifiers: NonNullable<EngineModule["specifiers"]>[number][] | undefined =
      writtenSpecifiers && isEcma ? [] : undefined;
    let nested: Set<ImportBinding> | undefined;
    let loadedModule: ImportTarget | undefined;
    const decodeOther = isEcma ? decodeEcmaImport : decodeImport;
    const addEdge = (raw: string, target: ImportTarget, typeOnly: boolean, form?: EdgeForm): void => {
      // Several names from one module are one dependency.
      const key = `${typeof target === "string" ? target : target.external}\0${typeOnly}\0${form?.includeForm ?? ""}`;
      const isOnce = isEcma || isPython || takesText || (isRust && typeof target !== "string");
      if (isOnce && loaded.size === loaded.add(key).size) return;
      edges.push({ ...importEdge(file, raw, target, typeOnly), ...form });
    };
    for (const end = importAt + files[at + 2]! * IMPORT_WORDS; importAt < end; importAt += IMPORT_WORDS) {
      const kind = columns.imports[importAt]!;
      if (marks & 256 && kind === 3) hasGlobs = true;
      const written = strings[columns.imports[importAt + 1]!]!;
      if (takesText) {
        const { from, form } = writtenInclude(written);
        const resolved = decodeTarget(columns.imports, importAt + 4, from, pathOf, strings);
        if (columns.imports[importAt + 6]! & 16 && typeof resolved === "string") (passesOn ??= []).push(resolved);
        const binding: ImportBinding = { kind: "star", from, resolved, isExpanded: true, ...form };
        imports.push(binding);
        module.imports.push(binding);
        if (resolved !== file) addEdge(from, resolved, false, form);
        continue;
      }
      const owner = written;
      const from = isRust ? rustImportPath(owner, kind, columns.imports, importAt, strings) : owner;
      const target = decodeTarget(columns.imports, importAt + 4, from, pathOf, strings);
      // The clause of a module comes before the names that it takes from there.
      if (kind === LOADED) loadedModule = target;
      const pathDecoder = kind === 1 && isRust ? decodeEcmaImport : decodeOther;
      const decode = isPython ? decodePythonImport : pathDecoder;
      const binding = decode(columns.imports, importAt, strings, target, loadedModule);
      if (isProgram && !aliases && (binding?.kind === "star" || binding?.kind === "named")) {
        const visibility = columns.imports[importAt + 6]!;
        const phpImportType = PHP_IMPORT_TYPES[visibility >> 4];
        if (phpImportType && binding.kind === "named") Object.assign(binding, { mechanism: "php", phpImportType });
        else if (visibility & SAME_PACKAGE) binding.jvmSamePackage = true;
        if (binding.kind === "star") {
          if (visibility & MEMBER_IMPORT) binding.jvmStaticWildcardName = from.slice(from.lastIndexOf(".") + 1);
          else if (visibility & PACKAGE_IMPORT && typeof target === "string") binding.jvmPackageFiles = [target];
          else binding.isExpanded = true;
        }
      }
      imports.push(binding ?? undefined);
      if (!isEcma && !isPython && !isProgram) {
        // A name of its own stands before the path.
        const range = readRange(columns.imports, importAt + (columns.imports[importAt + 2] ? 7 : 13));
        packages.push({
          file,
          localName: packageName(columns.imports, importAt, strings),
          kind: SymbolKind.Module,
          range,
        });
      }
      const next = importAt + IMPORT_WORDS;
      if (isPython && binding?.kind === "namespace" && (kind === 0 || kind === AROUND)) {
        let last = importAt;
        for (let part = next; part < end && columns.imports[part + 2] === 0; part += IMPORT_WORDS) {
          const dotted = strings[columns.imports[part + 1]!]!;
          if (!dotted.startsWith(`${binding.from}.`)) break;
          binding.from = dotted;
          last = part;
        }
        if (last !== importAt) {
          const resolved = decodeTarget(columns.imports, last + 4, binding.from, pathOf, strings);
          if (typeof binding.resolved !== "string") binding.resolved = resolved;
          else if (typeof resolved === "string") binding.loadedModule = resolved;
        }
      }
      if (binding) module.imports.push(binding);
      // Of an outside `a.b`, only the last part says what the file needs.
      const isPart = isPython && typeof target !== "string" && next < end && columns.imports[next + 2] === 0;
      const isAround = isPart && strings[columns.imports[next + 1]!]!.startsWith(`${from}.`);
      const relativePackage = isPython && /^\.+$/.test(from);
      if (target === file && (relativePackage || isRust)) continue;
      const raw =
        relativePackage && binding?.kind === "namespace" ? from + strings[columns.imports[importAt + 3]! - 1]! : from;
      const mark = columns.imports[importAt + 6]!;
      const likely = mark & LIKELY ? LIKELY_EDGE : undefined;
      if (kind !== AROUND && !isAround && !(isRust && mark === FOR_TESTS)) {
        addEdge(raw, target, !!(mark & TYPE_ONLY), likely);
      }
      specifiers?.push({ spec: raw, typeOnly: !!(mark & TYPE_ONLY), byRequire: !!(mark & BY_REQUIRE), binding });
      if (isPython && binding && mark & WITHIN) (nested ??= new Set()).add(binding);
    }
    for (const end = errorAt + files[at + 3]! * 2; errorAt < end; errorAt += 2) {
      const [startIndex, endIndex] = [columns.errors[errorAt]!, columns.errors[errorAt + 1]!];
      module.parseErrorRanges!.push({ startIndex, endIndex });
    }
    const tag = files[at + 4]!;
    if (tag) module.goBuildTag = strings[tag - 1]!;
    const note = files[at + 6]!;
    add(number, {
      module,
      imports,
      packages,
      edges,
      ...(lacksEdges ? { lacksEdges } : {}),
      hasAngular,
      isPython,
      ...(hasGlobs ? { hasGlobs } : {}),
      ...(passesOn ? { passesOn } : {}),
      ...(specifiers ? { specifiers } : {}),
      ...(nested ? { nested } : {}),
      ...(note ? { note: strings[note - 1]! } : {}),
      ...(failure ? { failure } : {}),
      ...(degraded ? { degraded } : {}),
      ...(fallbackReason ? { fallbackReason } : {}),
    });
  }
}

/**
 * What the declarations of a file say, and the two lists of its module that show them. All of it stays in the columns of
 * the engine, which take a tenth of the room, until somebody asks for a declaration. That one is the same object from
 * then on.
 */
export class EngineDeclarations {
  readonly length: number;
  private readonly made: SymbolDef[] = [];
  private listed: SymbolDef[] | undefined;
  private given: ExportEntry[] | undefined;

  constructor(
    readonly file: string,
    private readonly family: FamilyMarks,
    private readonly strings: readonly string[],
    private readonly decls: Uint32Array,
    private readonly exported: Uint32Array,
    private readonly pathOf: (file: number) => string,
  ) {
    this.length = decls.length / DECL_WORDS;
  }

  /** The declaration with this number of the engine. */
  at(number: number): SymbolDef | undefined {
    const place = this.placeOf(number);
    return place === undefined ? undefined : this.make(place);
  }

  /** The number of the declaration with this name at this start of the text. */
  numberOf(name: string, start: number | undefined): number | undefined {
    for (let place = 0; place < this.length; place += 1) {
      if (this.word(place, 6) === start && this.nameAt(place) === name) return this.word(place, 0);
    }
    return undefined;
  }

  /** The place of a declaration in the list. They stand in the order of their numbers, of which some are left out. */
  placeOf(number: number): number | undefined {
    let low = 0;
    let high = this.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.word(middle, 0) < number) low = middle + 1;
      else high = middle;
    }
    return low < this.length && this.word(low, 0) === number ? low : undefined;
  }

  nameAt(place: number): string {
    return this.strings[this.word(place, 1)]!;
  }

  has(place: number, flag: number): boolean {
    return (this.word(place, 3) & flag) !== 0;
  }

  /** Whether the declaration with this number has the flag. */
  is(number: number, flag: number): boolean {
    const place = this.placeOf(number);
    return place !== undefined && this.has(place, flag);
  }

  get locals(): SymbolDef[] {
    if (!this.listed) {
      const listed: SymbolDef[] = [];
      for (let place = 0; place < this.length; place += 1) {
        if (!this.has(place, FLAG.unlisted)) listed.push(this.make(place));
      }
      this.listed = listed;
    }
    return this.listed;
  }

  withoutFunctionLocals(): SymbolDef[] {
    const locals: SymbolDef[] = [];
    for (let place = 0; place < this.length; place += 1) {
      if (!this.has(place, FLAG.unlisted | FLAG.parameter | FLAG.inFunction)) locals.push(this.make(place));
    }
    return locals;
  }

  /** The places of exported declarations, without decoding their names, ranges or signatures. */
  localExportPlaces(): ReadonlySet<number> | undefined {
    if (this.given) return undefined;
    const places = new Set<number>();
    for (let at = 0; at < this.exported.length; at += EXPORT_WORDS) {
      if (this.exported[at] !== 0 || !this.exported[at + 1]) continue;
      const place = this.placeOf(this.exported[at + 2]! - 1);
      if (place !== undefined) places.add(place);
    }
    return places;
  }

  get exports(): ExportEntry[] {
    if (!this.given) {
      this.given = [];
      for (let at = 0; at < this.exported.length; at += EXPORT_WORDS) {
        const entry = decodeExport(this.exported, at, this.strings, this, this.pathOf);
        if (entry) this.given.push(entry);
      }
    }
    return this.given;
  }

  /** The declaration at a place in the list, the same object each time. */
  make(place: number): SymbolDef {
    const known = this.made[place];
    if (known) return known;
    const def = this.look(place);
    if (this.has(place, FLAG.outlineHidden)) {
      const constructor = this.family.isProgram && this.has(place, FLAG.method);
      hiddenFromOutline.set(def, constructor ? "constructor" : "local");
    }
    return (this.made[place] = def);
  }

  /** The declaration at a place in the list, for somebody who does not keep it. */
  look(place: number): SymbolDef {
    return this.made[place] ?? decodeDeclaration(this.decls, place * DECL_WORDS, this.strings, this.file, this.family);
  }

  /** What the function or method with this number can be called with. */
  callable(number: number): CallableIdentity | undefined {
    const place = this.placeOf(number);
    return place === undefined ? undefined : this.look(place).callable;
  }

  /** Whether the declaration with this number is a namespace, which the index only calls a type. */
  isNamespace(number: number): boolean {
    const place = this.placeOf(number);
    return place !== undefined && (this.word(place, 2) & DECL_KIND_MASK) === NAMESPACE;
  }

  private word(place: number, at: number): number {
    return this.decls[place * DECL_WORDS + at]!;
  }
}

/** Whether the Rust engine reads the file. Nothing in it answers a question about a language that it does not read. */
export function isEngineModule(module: ModuleIndex): boolean {
  // The names that an import of everything brings are added to a copy, which has no lists of its own.
  return listsOf.has(unexpandedModule(module));
}

/**
 * Shows what a module declares to somebody who keeps none of it, and makes no lasting object for it. The names that
 * `isWanted` refuses cost less still. {@link localAt} gives a definition to keep.
 */
export function visitLocals(
  module: ModuleIndex,
  show: (local: SymbolDef, place: number) => void,
  isWanted: (name: string) => boolean = () => true,
  visibility: "all" | "outline" = "all",
): void {
  const unread = unreadDeclarations(module);
  const outline = visibility === "outline";
  const excluded = FLAG.unlisted | (outline ? FLAG.outlineHidden : 0);
  if (!unread) {
    module.locals.forEach((local, place) => {
      if (isWanted(local.localName) && (!outline || !hiddenFromOutline.has(local))) show(local, place);
    });
    return;
  }
  for (let place = 0; place < unread.length; place += 1) {
    if (!unread.has(place, excluded) && isWanted(unread.nameAt(place))) {
      show(unread.look(place), place);
    }
  }
}

/** The definition at the place where {@link visitLocals} has just shown it, as the lists of the module hold it. */
export function localAt(module: ModuleIndex, place: number): SymbolDef {
  return unreadDeclarations(module)?.make(place) ?? module.locals[place]!;
}

/**
 * The declaration with a handle that no list, outline or search has, such as the namespace of a Sass `@use`.
 * Go-to-definition opens it, so its handle has to work.
 */
export function unlistedLocal(
  module: ModuleIndex,
  name: string,
  isMeant: (local: SymbolDef) => boolean,
): SymbolDef | undefined {
  const all = listsOf.get(module)?.(module);
  for (let place = 0; place < (all?.length ?? 0); place += 1) {
    const isHidden = all!.has(place, FLAG.unlisted) && all!.has(place, FLAG.outlineHidden);
    if (isHidden && all!.nameAt(place) === name && isMeant(all!.look(place))) return all!.make(place);
  }
  return undefined;
}

/** Exported places in {@link visitLocals} when both lists still come from the engine's columns. */
export function localExportPlaces(module: ModuleIndex): ReadonlySet<number> | undefined {
  if (Object.getOwnPropertyDescriptor(module, "exports")?.get !== LISTS.exports.get) return undefined;
  return unreadDeclarations(module)?.localExportPlaces();
}

/** Finds the locals of a module by name, in a form that both names get, and makes an object only for those it finds. */
export function localsNamed(module: ModuleIndex, normalize: (name: string) => string): (name: string) => SymbolDef[] {
  const places = new Map<string, number[]>();
  const unread = unreadDeclarations(module);
  if (unread) {
    for (let place = 0; place < unread.length; place += 1) {
      if (!unread.has(place, FLAG.unlisted)) {
        appendToArrayMap(places, normalize(unread.nameAt(place)), place);
      }
    }
    return (name) => (places.get(name) ?? []).map((place) => unread.make(place));
  }
  const { locals } = module;
  locals.forEach(({ localName }, at) => appendToArrayMap(places, normalize(localName), at));
  return (name) => (places.get(name) ?? []).map((at) => locals[at]!);
}

/** The columns behind the lists of a module, unless somebody has read or set the lists. */
function unreadDeclarations(module: ModuleIndex): EngineDeclarations | undefined {
  const isUnread = !!Object.getOwnPropertyDescriptor(module, "locals")?.get;
  return isUnread ? listsOf.get(module)?.(module) : undefined;
}

/** Reads the declarations of the files of `columns`, calling `add` once per file in their order. */
export function decodeDeclarations(
  { strings, files, decls, exports }: EngineDeclarationColumns,
  pathOf: (file: number) => string,
  add: (file: number, declared: EngineDeclarations) => void,
): void {
  let declAt = 0;
  let exportAt = 0;
  for (let at = 0; at < files.length; at += DECLARED_WORDS) {
    const own = decls.subarray(declAt, (declAt += files[at + 1]! * DECL_WORDS));
    const exported = exports.subarray(exportAt, (exportAt += files[at + 2]! * EXPORT_WORDS));
    // The marks of a file with export clauses, of one whose imports can give a name, and of one that shares its names with
    // all others.
    const marks = files[at + 3]!;
    const family = {
      hasExports: (marks & 1) !== 0,
      isPython: marks === 2,
      isProgram: marks === 4,
      exportsOnly: marks === 1,
    };
    add(files[at]!, new EngineDeclarations(pathOf(files[at]!), family, strings, own, exported, pathOf));
  }
}

function shownKind(word: number, hasReceiverMarks: boolean, isProgram: boolean): SymbolKind {
  const blockKind = hasReceiverMarks ? 0 : word >>> 16;
  if (blockKind) return BLOCK_KINDS[blockKind - 1]!;
  const declaredKind = word & DECL_KIND_MASK;
  return isProgram && declaredKind === INTERFACE ? SymbolKind.Interface : KINDS[declaredKind]!;
}

function decodeDeclaration(
  words: Uint32Array,
  at: number,
  strings: readonly string[],
  file: string,
  { hasExports, isPython, isProgram, exportsOnly }: FamilyMarks,
): SymbolDef {
  const flags = words[at + 3]!;
  const localName = strings[words[at + 1]!]!;
  const kind = shownKind(words[at + 2]!, isPython || exportsOnly, isProgram);
  const range = readRange(words, at + 4);
  const def: SymbolDef = { file, localName, kind, range, lineSpan: 1 };
  const isFunction = kind === SymbolKind.Function;
  const callableField = !!(flags & FLAG.member) && !!(flags & FLAG.callable) && !!words[at + 10];
  if (isFunction || callableField) {
    // Zig publishes its own declarations but not its imports. There are no overload sets.
    if (exportsOnly) def.callable = decodeCallable(words, at, strings, def, !!(words[at + 2]! >>> 16));
    else if (hasExports) def.callable = decodeEcmaCallable(words, at, strings, def);
    else if (isPython) def.callable = decodePythonCallable(words, at, def);
    else def.callable = decodeCallable(words, at, strings, def);
  }
  if (isFunction || kind === SymbolKind.Class) def.complexity = 1;
  // The index marks the members of a type, but among Go's only the methods of an interface.
  if (flags & FLAG.member && (hasExports || isPython || isProgram || flags & FLAG.signature)) def.isMember = true;
  if (isProgram && flags & FLAG.static) {
    const owner = strings[words[at + 12]! - 1];
    if (owner?.startsWith("member:")) {
      def.jvmStaticMember = true;
      def.jvmTypeOwnerStartIndex = Number(owner.slice(7));
      if (flags & FLAG.guarded) def.javaPackagePrivate = true;
    }
  }
  if (flags & FLAG.structural) def.structuralProperty = true;
  if (flags & FLAG.typeParameter) def.typeParameter = true;
  if (flags & FLAG.inFunction) def.functionScoped = true;
  const doc = words[at + 13]!;
  if (doc) def.docstring = strings[doc - 1]!;
  return def;
}

function decodeCallable(
  words: Uint32Array,
  at: number,
  strings: readonly string[],
  { file, localName, range }: SymbolDef,
  hasReceiver = false,
): CallableIdentity {
  const number = words[at + 12]!;
  const owner = number ? strings[number - 1]! : "";
  const key = `${file}\0${localName}\0${range.start.index}\0${range.end.index}`;
  const arity = decodeArity(words, at);
  const flags = words[at + 3]!;
  const extension = flags & FLAG.extension && flags & FLAG.static;
  if ((hasReceiver || extension) && arity) return instanceArity(arity, owner, key);
  if (flags & FLAG.static) return { kind: "static-method", arity, owner, key };
  return { kind: owner ? "instance-method" : "function", arity, owner, key };
}

function decodeArity(words: Uint32Array, at: number): CallableIdentity["arity"] {
  const least = words[at + 10]!;
  const most = words[at + 11]!;
  return least ? { minArgs: least - 1, maxArgs: most ? most - 1 : null } : null;
}

/** A method is called without its receiver, which is its first parameter. */
function decodePythonCallable(words: Uint32Array, at: number, { file, localName, range }: SymbolDef): CallableIdentity {
  const arity = decodeArity(words, at);
  const key = `${file}\0${localName}\0${range.start.index}\0${range.end.index}`;
  const flags = words[at + 3]!;
  if (flags & FLAG.static) return { kind: "static-method", arity, owner: "", key };
  if (words[at + 2]! & PYTHON_CLASS_RECEIVER) return { kind: "class-method", arity, owner: "", key };
  if (!(flags & FLAG.method) || !arity) return { kind: "function", arity, owner: "", key };
  return instanceArity(arity, "", key);
}

/** A receiver is the first parameter of the declaration, not an argument to a bound call. */
function instanceArity(arity: NonNullable<CallableIdentity["arity"]>, owner: string, key: string): CallableIdentity {
  const bound = { minArgs: Math.max(arity.minArgs - 1, 0), maxArgs: arity.maxArgs && arity.maxArgs - 1 };
  return { kind: "instance-method", arity: bound, unboundArity: arity, owner, key };
}

function decodeEcmaCallable(
  words: Uint32Array,
  at: number,
  strings: readonly string[],
  { file, localName }: SymbolDef,
): CallableIdentity {
  const owner = strings[words[at + 12]! - 1]!;
  const role = words[at + 3]! & FLAG.signature ? "signature" : "implementation";
  return { kind: "function", arity: decodeArity(words, at), owner, key: `${file}\0${owner}\0${localName}`, role };
}

type ImportTarget = string | { external: string };

function decodeTarget(
  words: Uint32Array,
  at: number,
  from: string,
  pathOf: (file: number) => string,
  strings: readonly string[],
): ImportTarget {
  const value = words[at + 1]!;
  if (words[at] === 3) return strings[value]!;
  return words[at] === 1 ? pathOf(value) : { external: from };
}

/** A Rust use path includes the leaf, even if its parent module could not be found. A path that leads outside names the module. */
function rustImportPath(
  owner: string,
  kind: number,
  words: Uint32Array,
  at: number,
  strings: readonly string[],
): string {
  const leaf = kind === 1 ? strings[words[at + 3]! - 1]! : "*";
  if (!owner) return leaf;
  const isOutside = words[at + 4] === 2;
  return (kind === 1 || kind === 3) && !isOutside ? `${owner}::${leaf}` : owner;
}

type IncludeForm = Pick<Edge, "includeForm">;
type EdgeForm = Pick<Edge, "includeForm" | "confidence">;

/** A dependency that only a likely use of a name says. */
const LIKELY_EDGE: EdgeForm = { confidence: 0.5 };

/** `"kit.h"` and `<kit.h>` name a text, and `#KIT` one that only a macro knows. Anything else is a C++ module. */
function writtenInclude(written: string): { from: string; form: IncludeForm } {
  if (written.startsWith('"')) return { from: written.slice(1, -1), form: { includeForm: "literal" } };
  if (written.startsWith("<")) return { from: written, form: { includeForm: "angle" } };
  if (written.startsWith("#")) return { from: written.slice(1), form: { includeForm: "macro" } };
  return { from: written, form: {} };
}

/** The name that an import gives a package, or else the last part of its path. */
function packageName(words: Uint32Array, at: number, strings: readonly string[]): string {
  const from = strings[words[at + 1]!]!;
  const local = words[at + 2]!;
  return local ? strings[local - 1]! : from.slice(from.lastIndexOf("/") + 1);
}

function decodeImport(
  words: Uint32Array,
  at: number,
  strings: readonly string[],
  resolved: ImportTarget,
): ImportBinding | null {
  const from = strings[words[at + 1]!]!;
  switch (words[at]) {
    case 0:
      return { kind: "namespace", localNS: packageName(words, at, strings), from, resolved };
    case AROUND:
    case 1: {
      // A PHP clause can name a namespace, which is no file. The name is bound all the same.
      if (words[at] === AROUND && !words[at + 2]) return null;
      const imported = words[at + 3] ? strings[words[at + 3]! - 1]! : from.slice(from.lastIndexOf("\\") + 1);
      const local = words[at + 2] ? strings[words[at + 2]! - 1]! : imported;
      const importedRange = readRange(words, at + 13);
      const localRange = words[at + 7] ? readRange(words, at + 7) : importedRange;
      return { kind: "named", local, imported, from, resolved, importedRange, localRange };
    }
    case 3:
      return { kind: "star", from, resolved };
    default:
      return null;
  }
}

function decodeEcmaImport(
  words: Uint32Array,
  at: number,
  strings: readonly string[],
  resolved: ImportTarget,
): ImportBinding | null {
  const from = strings[words[at + 1]!]!;
  const local = words[at + 2]! && strings[words[at + 2]! - 1]!;
  if (!local) return null;
  const localRange = readRange(words, at + 7);
  const typeOnly = !!(words[at + 6]! & TYPE_ONLY);
  if (words[at] === 0 || words[at] === AROUND) {
    return { kind: "namespace", localNS: local, from, localRange, resolved, typeOnly };
  }
  if (words[at] === 2) return { kind: "default", local, from, localRange, resolved, typeOnly };
  const imported = strings[words[at + 3]! - 1]!;
  const importedRange = readRange(words, at + 13);
  const isAlias = importedRange.start.index !== localRange.start.index;
  return {
    kind: "named",
    local,
    imported,
    from,
    ...(isAlias ? { explicitAlias: true } : {}),
    importedRange,
    localRange,
    resolved,
    typeOnly,
  };
}

/** `from package import module` binds a module, which is another file than the one that the clause names. */
function decodePythonImport(
  words: Uint32Array,
  at: number,
  strings: readonly string[],
  resolved: ImportTarget,
  module: ImportTarget | undefined,
): ImportBinding | null {
  const binding =
    words[at] === 3 ? decodeImport(words, at, strings, resolved) : decodeEcmaImport(words, at, strings, resolved);
  if (!binding) return null;
  if (binding.kind !== "named" || typeof resolved !== "string" || resolved === module) {
    return { ...binding, mechanism: "python" };
  }
  const { local, from, localRange, typeOnly } = binding;
  return {
    kind: "namespace",
    localNS: local,
    from,
    resolved,
    mechanism: "python",
    ...(localRange ? { localRange } : {}),
    ...(typeOnly ? { typeOnly } : {}),
  };
}

function importEdge(from: string, raw: string, target: ImportTarget, typeOnly: boolean): Edge {
  const rest = typeOnly ? { raw, typeOnly } : { raw };
  if (typeof target === "string") return { from, to: { type: "file", path: target }, ...rest };
  return { from, to: { type: "external", name: target.external }, ...rest };
}

function decodeExport(
  words: Uint32Array,
  at: number,
  strings: readonly string[],
  declarations: EngineDeclarations,
  pathOf: (file: number) => string,
): ExportEntry | null {
  const exportedAs = strings[words[at + 1]! - 1] ?? "";
  if (words[at] === 0) {
    const target = declarations.at(words[at + 2]! - 1);
    if (!target || !exportedAs) return null;
    const isWhole = !!(words[at + 7]! & WHOLE_VALUE);
    return { type: "local", exportedAs, target, ...(isWhole ? { mechanism: "cjs-module-value" } : {}) };
  }
  if (words[at] === 5) {
    const unknown = `<unresolved cjs spread: ${exportedAs}>`;
    return { type: "namespaceReexport", exportedAs: unknown, fromModule: unknown };
  }
  const moduleSpecifier = strings[words[at + 3]! - 1]!;
  const resolved = decodeTarget(words, at + 5, moduleSpecifier, pathOf, strings);
  const fromModule = typeof resolved === "string" ? resolved : moduleSpecifier;
  const typeOnly = !!(words[at + 7]! & TYPE_ONLY);
  const ofTypes = typeOnly ? { typeOnly } : {};
  const forwards = words[at + 2] ? { forwardsImportBinding: true } : {};
  switch (words[at]) {
    case 2: {
      const sourceSpecifier = strings[words[at + 4]! - 1]!;
      return { type: "reexport", exportedAs, fromModule, moduleSpecifier, sourceSpecifier, typeOnly, ...forwards };
    }
    case 3:
      return { type: "namespaceReexport", exportedAs, fromModule, moduleSpecifier, ...forwards, ...ofTypes };
    default:
      return { type: "exportStar", fromModule, moduleSpecifier, sourceSpecifier: moduleSpecifier, ...ofTypes };
  }
}
