import { usesByDeclaration } from "../shared/answers.mjs";
import { positionKey } from "../shared/scorer.mjs";

const byText = (a, b) => (a < b ? -1 : Number(a > b));
const identity = ({ file, offset }) => `${file}:${offset}`;
const isName = (text) => /^(?:[$_\p{ID_Start}][$_\p{ID_Continue}]*|`[^`\r\n]+`)$/u.test(text);

function positions(files) {
  const table = Object.keys(files).sort();
  const coordinates = new Map(
    table.map((file, index) => {
      const starts = [0];
      for (let i = files[file].indexOf("\n"); i !== -1; i = files[file].indexOf("\n", i + 1)) starts.push(i + 1);
      return [file, { index, starts }];
    }),
  );
  return {
    table,
    at(file, offset) {
      const info = coordinates.get(file);
      if (!info || offset < 0 || offset > files[file].length) throw new Error(`Invalid JVM position ${file}:${offset}`);
      const { index, starts } = info;
      let lo = 0;
      let hi = starts.length;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >>> 1;
        if (starts[mid] <= offset) lo = mid;
        else hi = mid;
      }
      return [index, lo + 1, offset - starts[lo] + 1];
    },
    offset([index, line, column]) {
      const file = table[index];
      const starts = coordinates.get(file)?.starts;
      const start = starts?.[line - 1];
      if (start === undefined || column < 1) return null;
      const offset = start + column - 1;
      if (offset >= (starts[line] ?? files[file].length + 1)) return null;
      return { file, offset };
    },
  };
}

function normalize(sites) {
  const seen = new Map();
  for (const site of sites) {
    const key = identity(site);
    const previous = seen.get(key);
    if (previous?.role === "decl" || (previous?.status === "project" && site.status !== "project")) continue;
    seen.set(key, site);
  }
  return [...seen.values()].sort((a, b) => byText(a.file, b.file) || a.offset - b.offset);
}

// The judge has one common and one platform module. Never infer a link from
// spelling or accept two platform implementations of the same declaration.
function counterparts(result) {
  const links = new Map();
  for (const { expect, actual } of result.counterparts ?? []) {
    const key = JSON.stringify(expect);
    links.set(key, links.has(key) ? null : [expect, actual]);
  }
  return [...links.values()].filter(Boolean);
}

export function answers(project, result) {
  const places = positions(project.files);
  const diagnostics = result.errors
    .map(({ file, offset, code }) => ({
      at: file && offset >= 0 ? places.at(file, offset) : null,
      code,
    }))
    .sort((a, b) => byText(JSON.stringify(a), JSON.stringify(b)));
  // K2 calls an infix identifier (including an import alias) an operator.
  // Only the keywords and punctuation have no written callable name. Keep
  // those in the raw bindings that comparePreview checks after a rename.
  const compilerSites = normalize(result.sites).filter(({ name, role }) => {
    if (!isName(name)) return false;
    return role !== "operator" || !["in", "is", "as"].includes(name);
  });
  const sites = compilerSites.map(({ file, offset, role, name, status, targets }) => ({
    at: places.at(file, offset),
    name,
    role,
    targets: targets.map(([f, pos]) => places.at(f, pos)),
    alternates: [],
    unknown: status === "unresolved",
    reason: status === "unresolved" ? "compiler could not bind" : status === "outside" ? "outside project" : undefined,
  }));
  const declarations = sites.filter(({ role }) => role === "decl").map(({ at }) => ({ at }));
  const keys = new Set(declarations.map(({ at }) => positionKey(at)));
  for (const site of sites) {
    for (const target of site.targets) {
      if (!keys.has(positionKey(target))) {
        throw new Error(`Unrecorded JVM declaration ${project.id} ${target.join(":")} from ${site.at.join(":")}`);
      }
    }
  }
  if (result.counterparts) {
    const records = new Map(declarations.map((record) => [positionKey(record.at), record]));
    const uses = usesByDeclaration(sites);
    for (const pair of counterparts(result)) {
      const [left, right] = pair.map(([file, offset]) => records.get(positionKey(places.at(file, offset))));
      if (!left || !right) throw new Error(`Missing Kotlin counterpart: ${JSON.stringify(pair)}`);
      // The definition stays exactly as K2 chose it. The answer format keeps
      // additional required reference sites separately from the definition.
      for (const [own, other] of [
        [left, right],
        [right, left],
      ]) {
        own.strings = uses.get(positionKey(other.at));
        own.optional = [other.at];
      }
    }
  }
  return { files: places.table, sites, declarations, diagnostics };
}

/** Apply each actual edit in a separate source snapshot and retain an offset map. */
export function applyPreview(project, request) {
  const places = positions(project.files);
  const edits = new Map();
  for (const edit of request.edits) {
    const start = places.offset(edit.start);
    const end = places.offset(edit.end);
    if (
      !start ||
      !end ||
      start.file !== end.file ||
      end.offset <= start.offset ||
      project.files[start.file].slice(start.offset, end.offset) !== edit.before
    ) {
      return { verdict: "falseSafe", why: "preview range or old spelling does not match source" };
    }
    const list = edits.get(start.file) ?? [];
    if (!edits.has(start.file)) edits.set(start.file, list);
    list.push({ first: start.offset, last: end.offset, after: edit.after });
  }
  const files = { ...project.files };
  for (const [file, list] of edits) {
    list.sort((a, b) => a.first - b.first);
    const parts = [];
    let cursor = 0;
    for (const { first, last, after } of list) {
      if (first < cursor) return { verdict: "falseSafe", why: "overlapping preview ranges" };
      parts.push(files[file].slice(cursor, first), after);
      cursor = last;
    }
    files[file] = parts.join("") + files[file].slice(cursor);
  }
  const moved = (file, offset) => {
    let shift = 0;
    for (const { first, last, after } of edits.get(file) ?? []) {
      if (offset <= first) break;
      if (offset < last) return -1;
      shift += after.length - (last - first);
    }
    return offset + shift;
  };
  return { project: { ...project, files }, places, moved, edits };
}

// A rename may change the spelling in an error, not its location, code or multiplicity.
// Match unchanged messages first: a word like "match" may just be compiler prose.
function newDiagnostics(before, after, { name, next }, moved) {
  if (!after.length) return after;
  const remaining = new Map();
  const key = (file, offset, code) => JSON.stringify([file, offset, code]);
  for (const { file, offset, code, message } of before) {
    const at = moved(file, offset);
    if (offset >= 0 && at < 0) continue;
    const id = key(file, at, code);
    const messages = remaining.get(id);
    if (messages) messages.push(message);
    else remaining.set(id, [message]);
  }
  function unmatched({ file, offset, code, message }) {
    const messages = remaining.get(key(file, offset, code));
    const index = messages?.indexOf(message) ?? -1;
    if (index < 0) return true;
    messages.splice(index, 1);
    return false;
  }
  const changed = after.filter(unmatched);
  if (!changed.length) return changed;
  for (const messages of remaining.values()) {
    for (const [index, message] of messages.entries()) {
      messages[index] = message.replace(/[$_\p{ID_Start}][$_\p{ID_Continue}]*|`[^`\r\n]+`/gu, (word) =>
        word === name ? next : word,
      );
    }
  }
  return changed.filter(unmatched);
}

// Kotlin source may need backticks even though the requested identifier is plain.
function spells(site, name) {
  if (!site) return false;
  if (site.name === name) return true;
  return site.file.endsWith(".kt") && site.name.startsWith("`") && site.name === `\`${name}\``;
}

/** Compilation alone misses silent capture and, in particular, old-spelling uses. */
export function comparePreview(original, changed, request, applied) {
  const { moved, places, edits } = applied;
  const newPlace = positions(applied.project.files);
  const newSites = new Map(normalize(changed.sites).map((site) => [identity(site), site]));
  const byPlace = (file, offset) => newSites.get(identity({ file, offset: moved(file, offset) }));
  const show = ([f, line, column]) => [places.table[f], line, column];
  const introduced = newDiagnostics(original.errors, changed.errors, request, moved);
  if (introduced.length) {
    return {
      verdict: "falseSafe",
      why: "new compiler error",
      errors: introduced.slice(0, 10).map(({ file, offset, code, message }) => ({
        file,
        at: file && offset >= 0 ? newPlace.at(file, offset).slice(1) : null,
        code,
        message,
      })),
    };
  }
  const declaration = places.offset(request.at);
  const originalSites = normalize(original.sites);
  const site = declaration && originalSites.find((each) => identity(each) === identity(declaration));
  if (!site || site.role !== "decl") return { verdict: "unknown", why: "no compiler declaration" };
  const renamed = byPlace(site.file, site.offset);
  if (!spells(renamed, request.next) || renamed.role !== "decl")
    return { verdict: "falseSafe", why: "declaration was not renamed" };
  const named = [[site.file, moved(site.file, site.offset)]];
  for (const pair of counterparts(original)) {
    if (!pair.some(([file, offset]) => file === site.file && offset === site.offset)) continue;
    const shifted = pair.map(([file, offset]) => [file, moved(file, offset)]);
    const retained = counterparts(changed).some((other) => JSON.stringify(other) === JSON.stringify(shifted));
    if (!retained || pair.some(([file, offset]) => !spells(byPlace(file, offset), request.next)))
      return { verdict: "falseSafe", why: "expect and actual were not renamed together" };
    named.push(...shifted);
  }
  let doubt = false;
  for (const before of originalSites) {
    const after = byPlace(before.file, before.offset);
    if (before.status === "unresolved") {
      if (spells(before, request.name) || spells(before, request.next)) doubt = true;
      continue;
    }
    const targets = before.targets.map(([file, offset]) => [file, moved(file, offset)]);
    const same =
      after &&
      before.status === after.status &&
      before.identity === after.identity &&
      JSON.stringify(targets) === JSON.stringify(after.targets);
    if (same) {
      newSites.delete(identity(after));
      continue;
    }
    return {
      verdict: "falseSafe",
      why: "compiler binding changed",
      changedAt: show(places.at(before.file, before.offset)),
    };
  }
  for (const after of newSites.values()) {
    if (!spells(after, request.next) || after.role === "decl") continue;
    if (!after.targets.some(([file, offset]) => named.some(([f, pos]) => f === file && pos === offset))) {
      return { verdict: "falseSafe", why: "new spelling does not bind to the renamed declaration" };
    }
  }
  if (!edits.size) return { verdict: "falseSafe", why: "empty preview" };
  return doubt
    ? { verdict: "unknown", why: "compiler could not bind an old or new spelling" }
    : { verdict: "equivalent" };
}
