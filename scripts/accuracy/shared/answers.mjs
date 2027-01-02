// The stored answer document: interned position lists and per-file rows with
// line deltas, so a large project stays small once compressed.
import { positionKey } from "./scorer.mjs";

export const FORMAT_VERSION = 1;
export const ANSWER_LIMIT = 64 * 1024 * 1024;
const FLAGS = ["unknown", "refusalOk", "declares", "imported", "module", "gotoOnly", "gotoModule", "tentative"];
const DECLARATION_FIELDS = ["optional", "strings", "dropped", "renameAdded", "renameDropped", "rename", "linked"];

/**
 * Sites that use each declaration. Declaration names of the same symbol are not
 * uses, so merged declarations and overload signatures stay optional. A name of
 * a module points at the start of its file, not at what is declared there.
 */
export function usesByDeclaration(sites) {
  const uses = new Map();
  for (const site of sites) {
    if (site.role === "decl" || site.module) continue;
    const own = positionKey(site.at);
    const seen = new Set([own]);
    for (const list of [site.targets, site.gotoOnly ? [] : site.alternates]) {
      for (const target of list) {
        const key = positionKey(target);
        if (seen.has(key)) continue;
        seen.add(key);
        let values = uses.get(key);
        if (!values) uses.set(key, (values = []));
        values.push(site.at);
      }
    }
  }
  return uses;
}

function interner(empty) {
  const values = [empty];
  const indices = new Map([[JSON.stringify(empty), 0]]);
  return {
    values,
    index(value) {
      const key = JSON.stringify(value);
      let index = indices.get(key);
      if (index === undefined) indices.set(key, (index = values.push(value) - 1));
      return index;
    },
  };
}

/** `data.tools` names the version of each tool that gave the answers. */
export function encodeAnswers(data) {
  const names = interner("");
  const roles = interner("");
  const reasons = interner("");
  const sets = interner([]);
  const rows = new Map();
  const lines = new Map();
  for (const site of data.sites) {
    const [file, line, column] = site.at;
    let list = rows.get(file);
    if (!list) rows.set(file, (list = []));
    const flags = FLAGS.reduce((bits, flag, i) => (site[flag] ? bits | (1 << i) : bits), 0);
    const row = [
      line - (lines.get(file) ?? 0),
      column,
      names.index(site.name),
      roles.index(site.role),
      sets.index(site.targets),
      sets.index(site.alternates),
      reasons.index(site.reason ?? ""),
      flags,
    ];
    lines.set(file, line);
    while (row.at(-1) === 0) row.pop();
    list.push(row);
  }
  const declarations = data.declarations.map(({ at, ...extra }) => {
    const kept = Object.fromEntries(
      DECLARATION_FIELDS.filter((field) => extra[field]?.length).map((f) => [f, extra[f]]),
    );
    return [at, kept];
  });
  return `${JSON.stringify({
    version: FORMAT_VERSION,
    ...data.tools,
    files: data.files,
    names: names.values,
    roles: roles.values,
    reasons: reasons.values,
    sets: sets.values,
    sites: [...rows],
    declarations,
  })}\n`;
}

export function decodeAnswers(text) {
  const document = JSON.parse(text);
  if (document.version !== FORMAT_VERSION) throw new Error("Unsupported answer version; regenerate.");
  const sites = [];
  for (const [file, rows] of document.sites) {
    let line = 0;
    for (const [delta, column, name, role, targets = 0, alternates = 0, reason = 0, flags = 0] of rows) {
      line += delta;
      const site = {
        at: [file, line, column],
        name: document.names[name],
        role: document.roles[role],
        targets: document.sets[targets],
        alternates: document.sets[alternates],
        reason: reason ? document.reasons[reason] : undefined,
      };
      for (const [i, flag] of FLAGS.entries()) if (flags & (1 << i)) site[flag] = true;
      sites.push(site);
    }
  }
  const declarations = document.declarations.map(([at, extra]) => ({ at, ...extra }));
  return { files: document.files, sites, declarations };
}
