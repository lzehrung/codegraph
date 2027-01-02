import { extractSqlStatementDefinition, splitSqlStatements } from "./extract-facts.js";
import { maskSqlStringsAndComments, sqlObjectBaseNameLookupKey } from "./lex.js";
import {
  sqlDefinedNameSpan,
  sqlRelationReadSpans,
  sqlSyntacticObjectSpans,
  type SqlNameSpan,
} from "./object-mentions.js";
import { findSqlRoutineMentions } from "./routine-mentions.js";

/*
 * The one place where the older SQL reader helps the Rust engine. The engine reads every dialect with the grammar of
 * PostgreSQL, which does not know all statements of T-SQL, MySQL and SQLite. In a text with a mistake, this finds the
 * objects that are made and named there. The engine keeps the names with the facts of the file and uses those that it has
 * not understood itself. All that it says with them is likely: no list is complete with them, and no rename safe.
 */

/** What a name is called for (`KINDS` in `facts/sql/found.rs`). */
const KIND = { table: 1, view: 2, index: 3, routine: 4, trigger: 5 } as const;
/** It is used and not declared. */
const USE = 8;
/** It leads to the other name behind it, as both words do in `u.id`. */
const LEAD = 16;
/** It stands between double quotes, so its capitals count. */
const EXACT = 32;

type Word = SqlNameSpan & { role: number };

/** One word of a name such as `[dbo].[Orders]`, with its place without the quotes. */
type Part = { text: string; start: number; end: number; quote: string };

/** The names of a SQL text, each with its `[start, end, role]` in `places`. Behind `\0` stands a name without its schema. */
export function findSqlNames(text: string): { names: string[]; places: number[] } {
  const names: string[] = [];
  const places: number[] = [];
  const add = (name: string, start: number, end: number, role: number): void => {
    names.push(name);
    places.push(start, end, role);
  };
  for (const { text: statement, startIndex } of splitSqlStatements(text)) {
    for (const { start, end, role } of wordsOf(statement)) {
      const parts = partsOf(statement, start, end);
      const last = parts.at(-1);
      if (!last) continue;
      const schema = parts.at(-2);
      const name = schema ? `${schema.text}\0${last.text}` : last.text;
      const known = role | (last.quote === '"' ? EXACT : 0);
      add(name, startIndex + last.start, startIndex + last.end, known);
      // A bracket, and the schema in front, lead to the object as well.
      const lead = known | USE | LEAD;
      for (const part of schema ? [schema, last] : [last]) {
        const at = startIndex + part.start;
        if (part.quote === "[") add(`[\u0001${name}`, at - 1, at, lead);
        if (part === schema) add(`${part.text}\u0001${name}`, at, startIndex + part.end, lead);
      }
    }
    for (const { name, start, end, role } of qualifiers(statement)) {
      const target = partsOf(name, 0, name.length);
      const [word] = partsOf(statement, start, end);
      const last = target.at(-1);
      if (!word || !last) continue;
      const path = target.length > 1 ? `${target.at(-2)!.text}\0${last.text}` : last.text;
      const exact = last.quote === '"' ? EXACT : 0;
      const written = role & LEAD ? `${word.text}\u0001${path}` : path;
      add(written, startIndex + word.start, startIndex + word.end, role | exact);
    }
  }
  return { names, places };
}

const PART = /"([^"]*)"|`([^`]*)`|\[([^\]]*)\]|([^.\s"`[\]]+)/g;

function partsOf(text: string, start: number, end: number): Part[] {
  return [...text.slice(start, end).matchAll(PART)].map(({ 0: whole, index }) => {
    const quote = /^["`[]/.exec(whole)?.[0] ?? "";
    const inner = quote ? whole.slice(1, -1) : whole;
    const from = start + index + quote.length;
    return { text: inner, start: from, end: from + inner.length, quote };
  });
}

/** What a statement makes, and the tables and routines that it names. `name(` in T-SQL can be either of them. */
function wordsOf(statement: string): Word[] {
  const defined = sqlDefinedNameSpan(statement)?.start;
  const made = defined === undefined ? undefined : extractSqlStatementDefinition(statement);
  const words: Word[] = [];
  const seen = new Set<number>();
  for (const { name, start, end, namespace, speculative } of findSqlRoutineMentions(statement)) {
    const kind = namespace === "trigger" ? KIND.trigger : KIND.routine;
    seen.add(start);
    words.push({ name, start, end, role: start === defined ? kind : kind | USE });
    if (speculative) words.push({ name, start, end, role: KIND.table | USE });
  }
  const inside = namesBehind(statement, MADE).filter(({ start }) => start !== defined);
  for (const { name, start, end } of inside) {
    seen.add(start);
    words.push({ name, start, end, role: KIND.table });
  }
  const elsewhere = namesBehind(statement, /^\s*rename\s+table\s/i.test(statement) ? RENAMED : REPLACED);
  for (const { name, start, end } of [...sqlSyntacticObjectSpans(statement), ...elsewhere]) {
    if (seen.size === seen.add(start).size) continue;
    words.push({ name, start, end, role: start === defined && made ? KIND[made] : KIND.table | USE });
  }
  return words;
}

/** The names that the last group of a pattern finds in the code of a statement. */
function namesBehind(statement: string, pattern: RegExp): SqlNameSpan[] {
  const text = maskSqlStringsAndComments(statement);
  const found: SqlNameSpan[] = [];
  for (const { 0: whole, 1: name = "", index } of text.matchAll(pattern)) {
    const start = index + whole.lastIndexOf(name);
    found.push({ name, start, end: start + name.length });
  }
  return found;
}

/** The words of `u.id` with the table that they stand for, as in `select u.id from users u`. */
function qualifiers(statement: string): Word[] {
  const text = maskSqlStringsAndComments(statement);
  const sources = sqlRelationReadSpans(statement).map(({ name, start, end }) => {
    const alias = ALIAS.exec(text.slice(end))?.[1]?.replace(QUOTES, "").toLowerCase();
    return { name, start, end, alias: alias && !NO_ALIAS.test(alias) ? alias : undefined };
  });
  const found: Word[] = [];
  for (const { 0: whole, 1: written = "", 2: column = "", index: start } of text.matchAll(QUALIFIED)) {
    const word = written.replace(QUOTES, "").toLowerCase();
    if (sources.some((source) => start >= source.start && start < source.end)) continue;
    const baseName = (name: string): string => sqlObjectBaseNameLookupKey(name).replace(QUOTES, "");
    const called = ({ name, alias }: (typeof sources)[number]): boolean => (alias ?? baseName(name)) === word;
    // A list of columns stands in front of its tables, and a condition behind them.
    const behind = sources.find((source) => source.start > start && called(source));
    const source = sources.findLast((each) => each.start < start && called(each)) ?? behind;
    if (!source) continue;
    const end = start + whole.length;
    const role = KIND.table | USE;
    found.push({ name: source.name, start, end: start + written.length, role: source.alias ? role | LEAD : role });
    if (column !== "*") found.push({ name: source.name, start: end - column.length, end, role: role | LEAD });
  }
  return found;
}

const NO_ALIAS =
  /^(?:as|cross|for|full|group|having|inner|join|left|limit|natural|on|order|outer|right|set|union|using|where|with)$/;
const WORD = String.raw`[\w$#@]+|"[^"]*"|${"`[^`]*`"}|\[[^\]]*\]`;
const ALIAS = new RegExp(String.raw`^\s+(?:as\s+)?(?!\d)(${WORD})`, "i");
const QUOTES = /["`[\]]/g;
const PATH = String.raw`((?:(?:${WORD})\s*\.\s*)?(?:${WORD}))`;
/** A procedure can make tables, and the statement is that of the procedure. */
const MADE = new RegExp(String.raw`\bcreate\s+(?:temporary\s+)?table\s+(?:if\s+not\s+exists\s+)?${PATH}`, "gi");
/** Only MySQL has `RENAME TABLE a TO b, c TO d`, and only MySQL and SQLite have `REPLACE INTO a`. */
const RENAMED = new RegExp(String.raw`(?:\btable\b|,)\s*${PATH}(?=\s+to\s)`, "gi");
const REPLACED = new RegExp(String.raw`\breplace\s+into\s+${PATH}`, "gi");
const QUALIFIED = new RegExp(String.raw`(?<![\w$@#.\]"${"`"}])(${WORD})\s*\.\s*(${WORD}|\*)`, "g");
