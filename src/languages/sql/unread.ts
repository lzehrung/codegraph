import { leavesNameOpen } from "../../engine/navigation.js";
import { localAt, visitLocals, type EngineModule } from "../../engine/modules.js";
import { engineViewOf, type EngineView } from "../../engine/view.js";
import { SymbolKind, type ModuleIndex, type ProjectIndex, type SymbolDef } from "../../indexer/types.js";
import type { LanguageExtensionMap } from "../../languages.js";
import type { Edge, Range } from "../../types.js";
import { appendToArrayMap } from "../../util/collections.js";
import { mapLimit } from "../../util/concurrency.js";
import { collectLineStartOffsets, positionAtOffset } from "../../util/lines.js";
import { fileIdentityKey } from "../../util/paths.js";
import { isSqlFilePath } from "./classify-sql-file.js";
import { splitSqlStatements } from "./extract-facts.js";
import { maskSqlStringsAndComments, sqlObjectBaseNameLookupKey, sqlObjectLookupKey } from "./lex.js";
import { sqlObjectNamesMatchConservatively } from "./lookup.js";
import {
  sqlDefinedNameSpan,
  sqlRelationReadSpans,
  sqlSyntacticObjectSpans,
  type SqlNameSpan,
} from "./object-mentions.js";
import { findSqlRoutineMentions } from "./routine-mentions.js";
import { buildSqlModuleIndex } from "./source-graph.js";

/*
 * The one place where the older SQL reader helps the Rust engine. The engine reads every dialect with the grammar of
 * PostgreSQL, which does not know all statements of T-SQL, MySQL and SQLite. From a statement with an error, this takes
 * the objects that only the older reader finds, and the names that the engine leaves open. All of it is likely: no list
 * is complete with it, and no rename safe. A project in which every SQL file parses never gets here.
 */

const READ_CONCURRENCY = 8;

/** The name of a declaration, a use of it, or a word that leads to it in the statement, as both do in `u.id`. */
type Role = "declaration" | "use" | "alias";

/** A name that the engine leaves open, where it stands without its schema, and what it most likely means. */
export type LikelySqlUse = { file: string; range: Range; target: SymbolDef; role: Role };

/** What a name in a statement calls: a routine, a table, or either of them, as `name(` does in T-SQL. */
type Called = "routine" | "relation" | "either";

/** A name in a statement, as the older reader finds it. An alias has the name of its table. */
type Mention = { name: string; range: Range; called: Called; role: Role };

type Word = SqlNameSpan & { isAlias?: boolean };

/** What only the older reader knows of a state of the project: the uses by file, and the objects by base name. */
type Unread = { uses: Map<string, LikelySqlUse[]>; objects: ReadonlyMap<string, SymbolDef[]> };

const unreadOf = new WeakMap<EngineView, Unread>();

/** The objects that only the older reader finds, by the module that got them. */
const foundObjects = new WeakMap<ModuleIndex, readonly SymbolDef[]>();

/** The edges of a file that the engine itself has found. */
const provenEdges = new WeakMap<EngineModule, readonly Edge[]>();

const OBJECT_KINDS = new Set([SymbolKind.Table, SymbolKind.View, SymbolKind.Index, SymbolKind.Routine]);

/** Completes the modules of SQL files with errors, and the edges of the files with the names in them. */
export async function addUnreadSql(
  view: EngineView,
  readSource: (file: string) => Promise<string | null>,
  languageExtensions: LanguageExtensionMap | undefined,
): Promise<void> {
  const isSql = ({ module }: EngineModule): boolean => isSqlFilePath(module.file, languageExtensions);
  const broken = [...view.files].filter(([, row]) => row.module.parseErrorRanges?.length && isSql(row));
  if (!broken.length) return;
  const texts = new Map<number, string>();
  const read = async (number: number): Promise<void> => {
    const text = texts.has(number) ? null : await readSource(view.files.get(number)!.module.file);
    // Whoever changes the file while it is read gets the names with the next build.
    if (text !== null && view.generation.holds(number, text)) texts.set(number, text);
  };
  await mapLimit(broken, READ_CONCURRENCY, ([number]) => read(number));
  const objects = new Map<string, SymbolDef[]>();
  for (const [number, { module }] of broken) {
    const text = texts.get(number);
    for (const object of text === undefined ? [] : addObjects(module, text)) {
      appendToArrayMap(objects, sqlObjectBaseNameLookupKey(object.localName), object);
    }
  }
  // The engine does not know these objects, so it cannot say that a name in another file means one of them.
  const spelling = new Set<number>();
  for (const name of objects.keys()) {
    for (const known of [`table.${name}`, `function.${name}`]) {
      for (const number of view.generation.spellingCandidates(known)) if (view.files.has(number)) spelling.add(number);
    }
  }
  await mapLimit([...spelling], READ_CONCURRENCY, read);
  const mentions = new Map<number, Mention[]>();
  for (const [number, text] of texts) {
    mentions.set(
      number,
      openMentions(view, number, text, (name) => objects.has(name)),
    );
  }
  const wanted = new Set([...mentions.values()].flat().map(({ name }) => sqlObjectBaseNameLookupKey(name)));
  const known = objectsNamed([...view.files.values()].filter(isSql), wanted);
  const uses = new Map<string, LikelySqlUse[]>();
  for (const [number, each] of mentions) {
    const row = view.files.get(number)!;
    const { file } = row.module;
    const proven = provenEdges.get(row) ?? row.edges;
    provenEdges.set(row, proven);
    row.edges = [...proven];
    for (const { name, range, called, role } of each) {
      const all = meanings(known.get(sqlObjectBaseNameLookupKey(name)) ?? [], name, called);
      const target = all.find((object) => object.file === file) ?? all[0];
      if (!target) continue;
      appendToArrayMap(uses, fileIdentityKey(file), { file, range, target, role });
      const isOne = target.file !== file && all.every((object) => object.file === target.file);
      const isKnown = row.edges.some(({ to }) => to.type === "file" && to.path === target.file);
      if (isOne && !isKnown) {
        row.edges.push({ from: file, to: { type: "file", path: target.file }, raw: name, confidence: 0.5 });
      }
    }
  }
  unreadOf.set(view, { uses, objects });
}

/** Gives a module the objects of its statements with errors, without those that the engine has found there. */
function addObjects(module: ModuleIndex, text: string): readonly SymbolDef[] {
  let found = foundObjects.get(module);
  if (!found) {
    const starts = new Map<string, number[]>();
    for (const { localName, range } of module.locals) {
      appendToArrayMap(starts, sqlObjectBaseNameLookupKey(localName), range.start.index ?? 0);
    }
    found = buildSqlModuleIndex(module.file, text).locals.filter(({ localName, range }) => {
      const [start, end] = [range.start.index ?? 0, range.end.index ?? 0];
      const isKnown = starts.get(sqlObjectBaseNameLookupKey(localName))?.some((at) => at >= start && at < end);
      return !isKnown && hasError(module, start, end);
    });
    foundObjects.set(module, found);
  }
  // A frozen module has kept its lists.
  if (found.length && !module.locals.includes(found[0]!)) {
    module.locals = [...module.locals, ...found];
    const exports = found.map((target) => ({ type: "local" as const, exportedAs: target.localName, target }));
    module.exports = [...module.exports, ...exports];
  }
  return found;
}

function hasError({ parseErrorRanges = [] }: ModuleIndex, start: number, end: number): boolean {
  return parseErrorRanges.some((error) => error.startIndex < end && error.endIndex > start);
}

/** The names that the engine leaves open in statements with an error, and those of objects that it does not know. */
function openMentions(
  view: EngineView,
  number: number,
  text: string,
  isFound: (baseName: string) => boolean,
): Mention[] {
  const { module } = view.files.get(number)!;
  const lineStarts = collectLineStartOffsets(text);
  const mentions: Mention[] = [];
  for (const { text: statement, startIndex, endIndex } of splitSqlStatements(text)) {
    const isBroken = hasError(module, startIndex, endIndex);
    if (!isBroken && !statement.match(/[\w$]+/g)?.some((word) => isFound(word.toLowerCase()))) continue;
    const defined = sqlDefinedNameSpan(statement)?.start;
    const calls = new Map<number, Called>();
    const routines = findSqlRoutineMentions(statement);
    for (const { start, speculative } of routines) calls.set(start, speculative ? "either" : "routine");
    const relations = sqlSyntacticObjectSpans(statement).filter(({ start }) => !calls.has(start));
    const words: Word[] = [...routines, ...relations, ...qualifiers(statement)];
    for (const { name, start, end, isAlias } of words) {
      const baseName = sqlObjectBaseNameLookupKey(name);
      const written = /(?:[^."`\[\]\s]+|"[^"]*"|`[^`]*`|\[[^\]]*\])$/.exec(statement.slice(start, end).trimEnd())?.[0];
      if (!written) continue;
      const quote = /^["`[]/.test(written) ? 1 : 0;
      const from = startIndex + start + statement.slice(start, end).lastIndexOf(written) + quote;
      const range = {
        start: positionAtOffset(lineStarts, from),
        end: positionAtOffset(lineStarts, from + written.length - 2 * quote),
      };
      if (!isFound(baseName) && !(isBroken && leavesNameOpen(view, number, range.start))) continue;
      const role = start === defined ? "declaration" : "use";
      mentions.push({ name, range, called: calls.get(start) ?? "relation", role: isAlias ? "alias" : role });
    }
  }
  return mentions;
}

/** The words of `u.id` with the table that they stand for, as in `select u.id from users u`. */
function qualifiers(statement: string): Word[] {
  const text = maskSqlStringsAndComments(statement);
  const sources = sqlRelationReadSpans(statement).map(({ name, start, end }) => {
    const alias = ALIAS.exec(text.slice(end))?.[1]?.toLowerCase();
    return { name, start, end, alias: alias && !NO_ALIAS.test(alias) ? alias : undefined };
  });
  const found: Word[] = [];
  for (const { 0: whole, 1: written = "", 2: column = "", index: start } of text.matchAll(QUALIFIED)) {
    const word = written.replace(/["`[\]]/g, "").toLowerCase();
    if (sources.some((source) => start >= source.start && start < source.end)) continue;
    const called = ({ name, alias }: (typeof sources)[number]): boolean =>
      (alias ?? sqlObjectBaseNameLookupKey(name)) === word;
    // A list of columns stands in front of its tables, and a condition behind them.
    const behind = sources.find((source) => source.start > start && called(source));
    const source = sources.findLast((each) => each.start < start && called(each)) ?? behind;
    if (!source) continue;
    const end = start + whole.length;
    found.push({ name: source.name, start, end: start + written.length, isAlias: !!source.alias });
    if (column !== "*") found.push({ name: source.name, start: end - column.length, end, isAlias: true });
  }
  return found;
}

const ALIAS = /^\s+(?:as\s+)?([A-Za-z_][\w$]*)/i;
const NO_ALIAS =
  /^(?:as|cross|for|full|group|having|inner|join|left|limit|natural|on|order|outer|right|set|union|using|where|with)$/;
const WORD = String.raw`[\w$]+|"[^"]*"|${"`[^`]*`"}|\[[^\]]*\]`;
const QUALIFIED = new RegExp(String.raw`(?<![\w$@#.\]"${"`"}])(${WORD})\s*\.\s*(${WORD}|\*)`, "g");

/** The objects of these files with one of the names, by base name. */
function objectsNamed(rows: readonly EngineModule[], wanted: ReadonlySet<string>): Map<string, SymbolDef[]> {
  const known = new Map<string, SymbolDef[]>();
  for (const { module } of rows) {
    const show = ({ kind, localName }: SymbolDef, place: number): void => {
      if (OBJECT_KINDS.has(kind)) {
        appendToArrayMap(known, sqlObjectBaseNameLookupKey(localName), localAt(module, place));
      }
    };
    visitLocals(module, show, (name) => wanted.has(sqlObjectBaseNameLookupKey(name)));
  }
  return known;
}

/** What a written name can mean. `name(` is a table with a hint in T-SQL if no routine has the name. */
function meanings(objects: readonly SymbolDef[], name: string, called: Called): readonly SymbolDef[] {
  const alike = objects.filter(({ localName }) => sqlObjectNamesMatchConservatively(name, localName));
  const exact = alike.filter(({ localName }) => sqlObjectLookupKey(localName) === sqlObjectLookupKey(name));
  const best = exact.length ? exact : alike;
  const fitting = best.filter(({ kind }) => (kind === SymbolKind.Routine) === (called !== "relation"));
  return fitting.length || called !== "either" ? fitting : best;
}

/** The likely uses in the SQL files of a project, by file. Nothing if the engine has read all of them. */
export function likelySqlUses(index: ProjectIndex): ReadonlyMap<string, readonly LikelySqlUse[]> | undefined {
  const view = engineViewOf(index);
  return view && unreadOf.get(view)?.uses;
}

/** Whether only the older reader knows the definition. Impact analysis asks with a copy. */
export function isUnreadSqlObject(index: ProjectIndex, { file, localName, range }: SymbolDef): boolean {
  const module = index.byFile.get(fileIdentityKey(file));
  const found = module && foundObjects.get(module);
  return !!found?.some((each) => each.localName === localName && each.range.start.index === range.start.index);
}
