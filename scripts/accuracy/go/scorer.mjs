const DECLARATIONS = new Set(["def", "label-def", "embedded", "switch"]);

export function positionKey(position) {
  return position.join(":");
}

function describe(files, position) {
  return [files[position[0]] ?? "<outside-input>", position[1], position[2]];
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

function editKey(start, end, before, after) {
  return `${positionKey(start)}-${positionKey(end)}:${before}:${after}`;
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

function freshName(base, spellings) {
  while (spellings.has(base)) base += "_";
  return base;
}

// The probe returns positions in the compiler file table, or file -1 for a
// target outside the input. It must not use the expected target to answer a query.
export async function scoreView(data, view, probe) {
  const show = (pos) => describe(data.files, pos);
  const counts = { right: 0, wrong: 0, missing: 0, refusesCorrectly: 0, claimsNonProject: 0 };
  const refCounts = { complete: 0, partial: 0, unavailable: 0, falseComplete: 0 };
  const renameCounts = { exact: 0, refused: 0, unavailable: 0, falseSafe: 0, failed: 0 };
  const wrong = [];
  const falseComplete = [];
  const falseSafe = [];
  const renameFailed = [];
  const model = expectedModel(view);
  const exported = freshName("CodegraphTruthName", model.spellings);
  const unexported = freshName("codegraphTruthName", model.spellings);

  for (const site of view.sites) {
    const actual = await probe.definition(site.p);
    if (!actual) {
      counts[site.t ? "missing" : "refusesCorrectly"]++;
      continue;
    }
    if (site.t && positionKey(actual) === positionKey(site.t)) {
      counts.right++;
      continue;
    }
    const result = site.t ? "wrong" : "claimsNonProject";
    counts[result]++;
    wrong.push({
      at: show(site.p),
      name: site.n,
      role: site.r,
      expected: site.t ? show(site.t) : site.x,
      actual: show(actual),
      result,
    });
  }

  for (const [key, decl] of model.decls) {
    const refs = await probe.references(decl.p);
    if (refs === null) refCounts.unavailable++;
    else if (!refs.complete) refCounts.partial++;
    else {
      refCounts.complete++;
      const want = new Map((model.uses.get(key) ?? []).map(({ p }) => [positionKey(p), p]));
      const actual = new Map(refs.sites.map((p) => [positionKey(p), p]));
      actual.delete(key); // Some consumers display the declaration with its usages.
      const missing = [...want].filter(([id]) => !actual.has(id)).map(([, p]) => show(p));
      const extra = [...actual].filter(([id]) => !want.has(id)).map(([, p]) => show(p));
      const wrongTarget = positionKey(refs.target) !== key;
      if (missing.length || extra.length || wrongTarget) {
        refCounts.falseComplete++;
        falseComplete.push({ at: show(decl.p), name: decl.n, actualTarget: show(refs.target), missing, extra });
      }
    }

    if (!decl.n) continue; // A path literal is an implicit import, not an editable name.
    const next = /^\p{Lu}/u.test(decl.n) ? exported : unexported;
    const preview = await probe.rename(decl.p, next);
    if (!preview) renameCounts.unavailable++;
    else if (preview.failed) {
      renameCounts.failed++;
      renameFailed.push({ at: show(decl.p), name: decl.n });
    } else if (!preview.safe) renameCounts.refused++;
    else {
      const { edits, linked, external } = renameFamily(model, key, next);
      const extra = [];
      for (const { start, end, before, after } of preview.edits) {
        if (!edits.delete(editKey(start, end, before, after))) extra.push([show(start), show(end)]);
      }
      if (edits.size || extra.length || external) {
        renameCounts.falseSafe++;
        falseSafe.push({
          at: show(decl.p),
          name: decl.n,
          missing: [...edits.values()].map(show),
          extra,
          linked: linked.map(show),
          external,
        });
      } else renameCounts.exact++;
    }
  }
  return { counts, refCounts, renameCounts, wrong, falseComplete, falseSafe, renameFailed };
}
