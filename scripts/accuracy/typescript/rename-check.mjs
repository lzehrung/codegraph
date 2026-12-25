// Applies a rename that differs from the compiler's and asks the compiler what
// changed: new errors, and identifiers that now bind to something else. An
// edit set that keeps both is equivalent, not unsafe.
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
  const errors = new Map();
  const bindings = new Map();

  function tokensNamed(name) {
    let found = tokens.get(name);
    if (found) return found;
    found = [];
    for (const file of original.sources) {
      const text = texts.get(file);
      if (!text.includes(name)) continue;
      const source = original.sourceFile(file);
      for (const node of original.identifiers(file)) {
        if (node.getText(source) === name) found.push({ file, offset: node.getStart(source), node });
      }
    }
    tokens.set(name, found);
    return found;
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
      bindings.set(node, (found = { keys, reason: verdict.reason }));
    }
    return found;
  }

  // Only the edited files and the files that bind to an edited token can change.
  function affectedFiles(name, byFile) {
    const edited = new Set();
    for (const [file, edits] of byFile) for (const edit of edits) edited.add(`${file}:${edit.offset}`);
    const affected = new Set(byFile.keys());
    for (const token of tokensNamed(name)) {
      if (affected.has(token.file)) continue;
      if ([...bindingOf(token).keys].some((key) => edited.has(key))) affected.add(token.file);
    }
    return affected;
  }

  function newErrors(changed, next, name) {
    const counts = new Map();
    const key = (d) => `${d.file}|${d.code}|${d.message.replaceAll(next, name)}`;
    for (const file of changed) {
      for (const d of originalErrors(file)) counts.set(key(d), (counts.get(key(d)) ?? 0) + 1);
    }
    const added = [];
    for (const d of scratch.diagnostics([...changed])) {
      const left = counts.get(key(d)) ?? 0;
      if (left) counts.set(key(d), left - 1);
      else added.push(d);
    }
    return added;
  }

  // Every old-name token must keep its bindings, followed through the edits.
  function reboundTokens(name, maps, affected) {
    const rebound = [];
    const starts = new Map();
    const tokensAt = (file) => {
      let found = starts.get(file);
      if (!found) {
        const source = scratch.sourceFile(file);
        found = scratch.identifiers(file).map((node) => [node.getStart(source), node]);
        starts.set(file, found);
      }
      return found;
    };
    for (const token of tokensNamed(name)) {
      if (!affected.has(token.file)) continue;
      const { keys: want, reason: beforeReason } = bindingOf(token);
      const moved = maps.get(token.file)?.forward(token.offset) ?? { offset: token.offset, length: 1 };
      const found = tokensAt(token.file).filter(([at]) => at >= moved.offset && at < moved.offset + moved.length);
      const got = new Set();
      let reason;
      for (const [, node] of found) {
        const verdict = scratch.verdict(node);
        reason ??= verdict.reason;
        for (const a of offsetsOf(scratch, verdict.targets)) {
          got.add(`${a.file}:${maps.get(a.file)?.backward(a.offset) ?? a.offset}`);
        }
      }
      got.delete(`${token.file}:${token.offset}`);
      const same = want.size === got.size && [...want].every((anchor) => got.has(anchor));
      if (!found.length || !same || (!want.size && beforeReason !== reason)) {
        const [, line, column] = original.position(token.file, token.offset);
        rebound.push(`${token.file}:${line}:${column}`);
      }
    }
    return rebound;
  }

  // Positions of new errors are in the edited text.
  function describe(found) {
    return found.slice(0, SHOWN).map((d) => {
      const [, line, column] = scratch.position(d.file, d.start);
      return `${d.file}:${line}:${column} TS${d.code} ${d.message}`;
    });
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

  function run(name, next, edits) {
    return applied(edits, (byFile, maps) => {
      const affected = affectedFiles(name, byFile);
      const added = newErrors(affected, next, name);
      return { errors: describe(added), errorCount: added.length, rebound: reboundTokens(name, maps, affected) };
    });
  }

  /** An edit of a preview by its offset, or why it does not fit the source. */
  function located({ start, end, before, after }) {
    const file = data.files[start[0]];
    if (file === undefined || !original.sources.includes(file)) return { why: "edits outside" };
    const offset = original.offsetAt(file, start[1], start[2]);
    const length = original.offsetAt(file, end[1], end[2]) - offset;
    const fits = length === before.length && texts.get(file).startsWith(before, offset);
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

  /** Applies several renames at once and checks the whole project, or `files` of it up to the first with an error. */
  function addedErrors(group, files) {
    const edits = group.flatMap((rename) => rename.edits.map(located));
    const unfit = edits.find(({ why }) => why);
    if (unfit) return [{ file: "", message: unfit.why }];
    return applied(edits, (_, maps) => {
      const found = [];
      for (const file of files?.filter((each) => original.sources.includes(each)) ?? original.sources) {
        for (const d of errorsAdded(file, maps.get(file))) found.push({ file, message: describe([d])[0] });
        if (files && found.length) break;
      }
      return found;
    });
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

  function check(declaration, name, next, preview) {
    const edits = preview.map(located);
    const unfit = edits.find(({ why }) => why);
    if (unfit) return { verdict: "falseSafe", why: unfit.why };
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
    const after = run(name, next, edits);
    if (!unrelated.length && !renamedKeys.length && !after.errorCount && !after.rebound.length) {
      return { verdict: unknownExtra ? "unknown" : "equivalent" };
    }
    // Do not charge a difference the compiler's own rename cannot avoid.
    const own = run(name, next, compiler.edits);
    if (own.errorCount || own.rebound.length) return { verdict: "unknown", why: "compiler rename breaks too" };
    return {
      verdict: "falseSafe",
      unrelated: unrelated.slice(0, SHOWN),
      renamedKeys: renamedKeys.slice(0, SHOWN),
      errors: after.errors,
      errorCount: after.errorCount,
      rebound: after.rebound.slice(0, SHOWN),
      reboundCount: after.rebound.length,
    };
  }

  return {
    check,
    addedErrors,
    dispose() {
      original.dispose();
      scratch.dispose();
    },
  };
}
