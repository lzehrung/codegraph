import { describePosition, editKey, freshName, positionKey, prepareScore } from "../shared/scorer.mjs";

const DECLARATIONS = new Set(["def", "label-def", "embedded", "switch"]);

export function declarationsOf(view) {
  return view.sites.filter(({ r }) => DECLARATIONS.has(r));
}

function addTo(table, key, value) {
  let values = table.get(key);
  if (!values) table.set(key, (values = []));
  values.push(value);
}

function expectedModel(view) {
  const decls = new Map();
  const uses = new Map();
  const links = new Map();
  const fixed = new Set();
  const spellings = new Set();
  const link = (a, b) => {
    addTo(links, positionKey(a), positionKey(b));
    addTo(links, positionKey(b), positionKey(a));
  };
  for (const row of view.sites) {
    const id = positionKey(row.p);
    spellings.add(row.n);
    if (DECLARATIONS.has(row.r)) decls.set(id, row);
    if (row.t && positionKey(row.t) !== id) addTo(uses, positionKey(row.t), row);
    if (row.r === "embedded") {
      if (row.t) link(row.p, row.t);
      else fixed.add(id);
    }
  }
  for (const pos of view.imports) decls.set(positionKey(pos), { p: pos, r: "implicit-import" });
  for (const relation of view.implements) {
    for (const [impl, method] of relation.methods) link(impl, method);
  }
  return { decls, uses, links, fixed, spellings };
}

function renameFamily(model, root, next) {
  const visited = new Set([root]);
  const pending = [root];
  const edits = new Map();
  const linked = [];
  let external = false;
  for (const id of pending) {
    const def = model.decls.get(id);
    if (!def?.n) continue;
    if (id !== root) linked.push(def.p);
    external ||= model.fixed.has(id);
    for (const row of [def, ...(model.uses.get(id) ?? [])]) {
      const end = [row.p[0], row.p[1], row.p[2] + row.n.length];
      edits.set(editKey(row.p, end, row.n, next), row.p);
    }
    for (const peer of model.links.get(id) ?? []) {
      if (visited.has(peer)) continue;
      visited.add(peer);
      pending.push(peer);
    }
  }
  return { edits, linked, external };
}

/** What makes `go test` find a function. Under a name without it, a test compiles and never runs. */
const TEST_PREFIX = /^(?:Test|Benchmark|Fuzz|Example)(?!\p{Ll})/u;

/** The compiler checks actual edits. Without a live checker, edit agreement alone cannot earn a pass. */
export async function prepareView(data, view, probe, judge = {}) {
  const show = (pos) => describePosition(data.files, pos);
  const model = expectedModel(view);
  const exported = freshName("CodegraphTruthName", model.spellings);
  const unexported = freshName("codegraphTruthName", model.spellings);
  return prepareScore(
    {
      judge: { check: () => ({ verdict: "unknown", why: "not compiled" }), ...judge },
      files: data.files,
      sites: view.sites.map((row) => ({ at: row.p, name: row.n, role: row.r, row })),
      definition({ row }, actual) {
        if (!actual) return row.t ? "missing" : "refusesCorrectly";
        if (row.t && positionKey(actual) === positionKey(row.t)) return "right";
        return row.t ? "wrong" : "claimsNonProject";
      },
      expected: ({ row }) => (row.t ? show(row.t) : row.x),
      declarations: [...model.decls].map(([key, decl]) => [key, { at: decl.p, name: decl.n }]),
      references: (_decl, key) => ({ want: new Map((model.uses.get(key) ?? []).map(({ p }) => [positionKey(p), p])) }),
      isTarget: (decl, key) => key === positionKey(decl.at),
      // A path literal is an implicit import, not an editable name.
      newName({ name }, suffix) {
        if (!name) return null;
        const base = (TEST_PREFIX.exec(name)?.[0] ?? "") + (/^\p{Lu}/u.test(name) ? exported : unexported);
        return freshName(base + suffix, model.spellings);
      },
      inspect(_decl, key, next, changes) {
        const { edits, linked, external } = renameFamily(model, key, next);
        const extra = [];
        for (const { start, end, before, after } of changes) {
          if (!edits.delete(editKey(start, end, before, after))) extra.push([show(start), show(end)]);
        }
        if (!edits.size && !extra.length && !external) return { exact: true };
        const difference = { missing: [...edits.values()].map(show), extra, linked: linked.map(show), external };
        return { violation: external ? "external" : "wrong edits", difference };
      },
    },
    probe,
    { right: 0, wrong: 0, missing: 0, refusesCorrectly: 0, claimsNonProject: 0 },
    { exact: 0, equivalent: 0, unknown: 0, refused: 0, unavailable: 0, falseSafe: 0, failed: 0 },
  );
}
