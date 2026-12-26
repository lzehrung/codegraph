// Check the effects of the preview, even if the compiler proposes identical edits.
import ts from "typescript";
import { createJudge } from "./judge.mjs";

const SHOWN = 5;

function apply(text, edits) {
  let result = "";
  let end = 0;
  for (const edit of edits) {
    result += text.slice(end, edit.offset) + edit.after;
    end = edit.offset + edit.before.length;
  }
  return result + text.slice(end);
}

// Maps offsets between a file and its edited text. Inserted text maps back to
// the start of the edit that wrote it. `edits` are sorted and do not overlap.
function offsetMap(edits) {
  const spans = [];
  let delta = 0;
  for (const { offset, before, after } of edits) {
    spans.push({ offset, end: offset + before.length, moved: offset + delta, length: after.length });
    delta += after.length - before.length;
  }
  const shift = (last) => (last ? last.moved + last.length - last.end : 0);
  return {
    forward(offset) {
      const span = spans.find((s) => offset >= s.offset && offset < s.end);
      if (span) return { offset: span.moved, length: span.length };
      return { offset: offset + shift(spans.findLast((s) => s.end <= offset)), length: 1 };
    },
    backward(position) {
      const span = spans.find((s) => position >= s.moved && position < s.moved + s.length);
      if (span) return span.offset;
      return position - shift(spans.findLast((s) => s.moved + s.length <= position));
    },
  };
}

// A parameter name in a signature without a body, or a tuple label, names
// nothing the program reads: renaming it too changes no behavior.
function isCosmetic(node) {
  const parent = node.parent;
  if (ts.isNamedTupleMember(parent)) return parent.name === node;
  return ts.isParameter(parent) && parent.name === node && !parent.parent.body;
}

/**
 * `texts` holds the judged files. `data.files` is the position table the edits
 * use. Returns a checker for one declaration's preview edits.
 */
export function createRenameCheck(id, options, data, texts) {
  const registry = ts.createDocumentRegistry();
  const original = createJudge(id, options, texts, registry);
  const scratch = createJudge(id, options, new Map(texts), registry);
  const tokens = new Map();
  const sources = new Set(original.sources);
  const index = new Map(data.files.map((file, i) => [file, i]));
  const sites = new Map((data.sites ?? []).map((site) => [site.at.join(":"), site]));
  const byPosition = new Map();
  const scopeNames = new Map();
  const captures = new Map();
  const siblings = new Map();
  const stars = new Map();
  const errors = new Map();
  const bindings = new Map();

  // Scope owners are compiler nodes. Parameters and the statements in a
  // function body share one scope; the function's own name lives outside it.
  function scopeOf(node) {
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (parent.name === node) continue;
      if (ts.isBlock(parent) && ts.isFunctionLike(parent.parent)) return parent.parent;
      if (
        ts.isFunctionLike(parent) ||
        ts.isClassLike(parent) ||
        ts.isInterfaceDeclaration(parent) ||
        ts.isTypeLiteralNode(parent) ||
        ts.isObjectLiteralExpression(parent) ||
        ts.isBlock(parent) ||
        ts.isModuleBlock(parent) ||
        ts.isSourceFile(parent) ||
        ts.isForStatement(parent) ||
        ts.isForOfStatement(parent)
      )
        return parent;
    }
  }

  for (const file of original.sources) {
    const source = original.sourceFile(file);
    for (const node of original.identifiers(file)) {
      const offset = node.getStart(source);
      const [, line, column] = original.position(file, offset);
      const key = `${index.get(file)}:${line}:${column}`;
      const token = { file, offset, node, site: sites.get(key) };
      byPosition.set(key, token);
      if (!tokens.has(node.text)) tokens.set(node.text, []);
      tokens.get(node.text).push(token);
      if (!token.site?.declares) continue;
      const scope = scopeOf(node);
      if (!scopeNames.has(scope)) scopeNames.set(scope, new Set());
      scopeNames.get(scope).add(node.text);
      if (scope === source) siblings.set(file, scopeNames.get(scope));
    }
    const groups = original.starExports(file);
    for (const group of groups) {
      const other = groups.find((entry) => entry !== group && entry.length) ?? group;
      for (const { anchors, name } of group) {
        const rival = other.find((entry) => entry.name !== name);
        if (!rival) continue;
        for (const [home, line, column] of anchors) stars.set(`${index.get(home)}:${line}:${column}`, rival.name);
      }
    }
  }
  for (const token of byPosition.values()) {
    if (token.site?.role !== "use" || !token.site.targets.length) continue;
    const scope = scopeOf(token.node);
    if (!scopeNames.get(scope)?.has(token.node.text) && !captures.has(scope)) captures.set(scope, token.node.text);
  }

  function candidates({ name, at }, key, uses) {
    const token = byPosition.get(key);
    if (!token) return {};
    const owner = scopeOf(token.node);
    const different = (choices) => {
      for (const choice of choices ?? []) if (choice !== name) return choice;
    };
    const same = different(scopeNames.get(owner));
    let between;
    for (const use of uses) {
      const node = byPosition.get(use.join(":"))?.node;
      if (!node) continue;
      for (let scope = scopeOf(node); scope && scope !== owner; scope = scopeOf(scope)) {
        between = different(scopeNames.get(scope));
        if (between) break;
      }
      if (between) break;
    }
    let sibling;
    for (const [file, names] of siblings) {
      if (file !== data.files[at[0]]) sibling = different(names);
      if (sibling) break;
    }
    return { same, between, capture: captures.get(owner), star: stars.get(key), sibling, reserved: "class" };
  }

  function originalErrors(file) {
    let found = errors.get(file);
    if (!found) errors.set(file, (found = original.diagnostics([file])));
    return found;
  }

  const offsetsOf = (judge, positions) =>
    positions.map(([file, line, column]) => ({ file, offset: judge.offsetAt(file, line, column) }));

  // What an original token binds, without its own position, asked once.
  // Targets only: accepted alternates such as `self` are not bindings.
  function bindingOf({ file, offset, node }) {
    let found = bindings.get(node);
    if (!found) {
      const verdict = original.verdict(node);
      const keys = new Set(offsetsOf(original, verdict.targets).map((a) => `${a.file}:${a.offset}`));
      keys.delete(`${file}:${offset}`);
      bindings.set(node, (found = { keys, reason: verdict.reason, unknown: verdict.unknown }));
    }
    return found;
  }

  // Index the edited tokens once per file, and visit each spelling once per
  // check, even for thousands of local declarations named `i` or `value`.
  function bindingsAfter(group, maps, results) {
    const starts = new Map();
    const watches = new Map();
    const owners = new Map();
    for (const [i, rename] of group.entries()) {
      for (const name of [rename.name, rename.next]) {
        if (!watches.has(name)) watches.set(name, new Set());
        watches.get(name).add(i);
      }
      for (const edit of rename.edits) owners.set(`${edit.file}:${edit.offset}`, i);
    }
    for (const [name, watching] of watches) {
      for (const token of tokens.get(name) ?? []) {
        const { keys: want, reason: beforeReason, unknown } = bindingOf(token);
        const moved = maps.get(token.file)?.forward(token.offset) ?? { offset: token.offset, length: 1 };
        let nodes = starts.get(token.file);
        if (!nodes) {
          const source = scratch.sourceFile(token.file);
          nodes = new Map(scratch.identifiers(token.file).map((node) => [node.getStart(source), node]));
          starts.set(token.file, nodes);
        }
        const got = new Set();
        let matchesReason = false;
        for (let at = moved.offset; at < moved.offset + moved.length; at++) {
          const node = nodes.get(at);
          if (!node) continue;
          // A shorthand can expand to two tokens. The untyped property
          // may still be unknown even though the local binding survived.
          const verdict = scratch.verdict(node);
          if (verdict.reason === beforeReason) matchesReason = true;
          for (const a of offsetsOf(scratch, verdict.targets)) {
            got.add(`${a.file}:${maps.get(a.file)?.backward(a.offset) ?? a.offset}`);
          }
        }
        const here = `${token.file}:${token.offset}`;
        got.delete(here);
        const same =
          (want.size || matchesReason) && want.size === got.size && [...want].every((anchor) => got.has(anchor));
        if (same && !unknown) continue;
        const owner = owners.get(here) ?? owners.get([...want].find((key) => owners.has(key)));
        const affected = !same && owner !== undefined && watching.has(owner) ? [owner] : watching;
        for (const i of affected) {
          const result = results[i];
          if (same) {
            result.why ??= beforeReason;
            continue;
          }
          const [, line, column] = original.position(token.file, token.offset);
          result.rebound.push(`${token.file}:${line}:${column}`);
        }
      }
    }
    return starts;
  }

  // Applies edits to the scratch program while `use` runs, which gets the offset map of each edited file.
  function applied(edits, use) {
    const byFile = new Map();
    for (const edit of [...edits].sort((a, b) => a.offset - b.offset)) {
      let list = byFile.get(edit.file);
      if (!list) byFile.set(edit.file, (list = []));
      list.push(edit);
    }
    const maps = new Map();
    for (const [file, list] of byFile) {
      scratch.update(file, apply(texts.get(file), list));
      maps.set(file, offsetMap(list));
    }
    try {
      return use(byFile, maps);
    } finally {
      for (const file of byFile.keys()) scratch.update(file, texts.get(file));
    }
  }

  /** An edit of a preview by its offset, or why it does not fit the source. */
  function located({ start, end, before, after }) {
    const file = data.files[start[0]];
    if (!sources.has(file)) return { why: "edits outside" };
    if (
      start[0] !== end[0] ||
      start[1] !== end[1] ||
      start[1] < 1 ||
      start[2] < 1 ||
      start[1] > original.sourceFile(file).getLineStarts().length
    )
      return { why: "invalid edit range" };
    const offset = original.offsetAt(file, start[1], start[2]);
    const fits = end[2] - start[2] === before.length && texts.get(file).startsWith(before, offset);
    return fits ? { file, offset, before, after } : { why: "edit does not match the source" };
  }

  // Errors of an edited file that the original does not have. A new name changes messages and offsets, so an error is
  // known by its code and by the place it comes from.
  function errorsAdded(file, map) {
    const key = (code, start) => `${code}:${start}`;
    const known = new Map();
    for (const { code, start } of originalErrors(file)) {
      known.set(key(code, start), (known.get(key(code, start)) ?? 0) + 1);
    }
    return scratch.diagnostics([file]).filter(({ code, start }) => {
      const from = key(code, map ? map.backward(start) : start);
      const left = known.get(from) ?? 0;
      if (left) known.set(from, left - 1);
      return !left;
    });
  }

  function diagnostics(files, maps) {
    const found = [];
    for (const file of files ?? original.sources) {
      if (!sources.has(file)) continue;
      for (const d of errorsAdded(file, maps.get(file))) {
        const [, line, column] = scratch.position(file, d.start);
        found.push({ file, message: `${file}:${line}:${column} TS${d.code} ${d.message}` });
      }
      if (files && found.length) break;
    }
    return found;
  }

  // The compiler's rename of the declaration: its own edit set, and every
  // token either of its two modes would touch.
  function compilerRename(declaration, next) {
    const [index, line, column] = declaration;
    const file = data.files[index];
    const offset = original.offsetAt(file, line, column);
    const keep = original.rename(file, offset, true);
    const through = original.rename(file, offset, false);
    const family = new Set();
    const tokensAt = new Set();
    for (const at of [...(keep.locations ?? []), ...(through.locations ?? [])]) {
      tokensAt.add(`${at.file}:${at.offset}`);
      const node = original.nodeAt(at.file, at.offset);
      if (!ts.isIdentifier(node) && !ts.isPrivateIdentifier(node)) continue;
      const { targets, alternates } = original.verdict(node);
      for (const a of offsetsOf(original, [...targets, ...alternates])) family.add(`${a.file}:${a.offset}`);
    }
    const edits = (keep.locations ?? []).map((at) => {
      const node = original.nodeAt(at.file, at.offset);
      const before = node.getStart() === at.offset ? node.getText() : node.text;
      return { file: at.file, offset: at.offset, before, after: at.prefix + next + at.suffix };
    });
    // `{ x: next }` keeps a property's name when the value's name changes.
    const keys = new Map(
      (keep.locations ?? [])
        .filter((at) => at.prefix.endsWith(": "))
        .map((at) => [`${at.file}:${at.offset}`, at.prefix]),
    );
    return { edits, family, tokensAt, keys };
  }

  function belongs({ targets, alternates }, family) {
    return offsetsOf(original, [...targets, ...alternates]).some((a) => family.has(`${a.file}:${a.offset}`));
  }

  function inspect({ at: declaration, next, edits, exact, doubt }) {
    const result = { rebound: [] };
    if (exact || doubt) return result;
    const compiler = compilerRename(declaration, next);
    const expected = new Set(compiler.edits.map((e) => `${e.file}:${e.offset}:${e.after}`));
    const unrelated = [];
    const renamedKeys = [];
    let unknownExtra = false;
    const at = (edit) => {
      const [, line, column] = original.position(edit.file, edit.offset);
      return `${edit.file}:${line}:${column}`;
    };
    for (const edit of edits) {
      if (expected.has(`${edit.file}:${edit.offset}:${edit.after}`)) continue;
      const key = compiler.keys.get(`${edit.file}:${edit.offset}`);
      if (key && !edit.after.startsWith(key)) renamedKeys.push(at(edit));
      if (compiler.tokensAt.has(`${edit.file}:${edit.offset}`)) continue;
      const node = original.nodeAt(edit.file, edit.offset);
      const identifier = ts.isIdentifier(node) || ts.isPrivateIdentifier(node);
      if (identifier && isCosmetic(node)) continue;
      const verdict = identifier ? original.verdict(node) : undefined;
      if (verdict?.unknown) unknownExtra = true;
      else if (!verdict || !belongs(verdict, compiler.family)) unrelated.push(at(edit));
    }
    if (unrelated.length) result.unrelated = unrelated.slice(0, SHOWN);
    if (renamedKeys.length) result.renamedKeys = renamedKeys.slice(0, SHOWN);
    if (unknownExtra) result.why = "unknown edit";
    return result;
  }

  function checkGroup(group, files) {
    const requests = group.map((item) => ({ ...item, edits: item.edits.map(located) }));
    const edits = requests.flatMap((request) => request.edits);
    const invalid = edits.find((edit) => edit.why);
    if (invalid) {
      const results = requests.map((request) => {
        const bad = request.edits.find((edit) => edit.why);
        return bad ? { verdict: "falseSafe", why: bad.why } : undefined;
      });
      const good = group.filter((_, i) => !results[i]);
      const rest = good.length ? checkGroup(good, files) : { errors: [] };
      if (rest.errors.length || files) return rest;
      let index = 0;
      return { errors: [], results: results.map((result) => result ?? rest.results[index++]) };
    }
    return applied(edits, (_, maps) => {
      const errors = diagnostics(files, maps);
      if (files || (errors.length && group.length > 1)) return { errors };
      const results = requests.map(inspect);
      const starts = bindingsAfter(requests, maps, results);
      for (const [i, result] of results.entries()) {
        const { at, next } = requests[i];
        const decl = byPosition.get(at.join(":"));
        const changed = group[i].edits.some((edit) => {
          if (edit.start.join(":") !== at.join(":")) return false;
          if (edit.after === next) return true;
          if (!decl) return false;
          const moved = maps.get(decl.file).forward(decl.offset);
          const nodes = starts.get(decl.file);
          for (let pos = moved.offset; pos < moved.offset + moved.length; pos++) {
            if (nodes?.get(pos)?.text === next) return true;
          }
          return false;
        });
        if (!changed) result.why = "declaration not renamed";
        result.reboundCount = result.rebound.length;
        result.rebound.length = Math.min(result.rebound.length, SHOWN);
        result.errors = errors.slice(0, SHOWN);
        result.errorCount = errors.length;
        if (errors.length || result.reboundCount || result.unrelated || result.renamedKeys || !changed)
          result.verdict = "falseSafe";
        else result.verdict = result.why ? "unknown" : "equivalent";
      }
      return { errors, results };
    });
  }

  function check(at, name, next, edits, exact = false) {
    return checkGroup([{ at, name, next, edits, exact }]).results[0];
  }

  return {
    check,
    checkGroup,
    candidates,
    dispose() {
      original.dispose();
      scratch.dispose();
    },
  };
}
