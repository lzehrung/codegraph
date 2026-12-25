export function positionKey(position) {
  return position.join(":");
}

export function describePosition(files, position) {
  return [files[position[0]] ?? "<outside-input>", position[1], position[2]];
}

export function editKey(start, end, before, after) {
  return `${positionKey(start)}-${positionKey(end)}:${before}:${after}`;
}

// A name that no checked identifier spells, so a rename cannot collide.
export function freshName(base, spellings) {
  while (spellings.has(base)) base += "_";
  return base;
}

/**
 * Compares one view of compiler answers with an engine probe. The language's
 * model holds the verdicts; this core only walks them and records differences.
 *
 * model.files                      file table of report positions
 * model.sites                      [{ at, name, role }]
 * model.definition(site, actual)   count key: right, wrong, missing, refusesCorrectly, claimsNonProject, ...
 * model.expected(site)             report value for a wrong or claimsNonProject site
 * model.declarations               iterable of [key, { at, name }]
 * model.references(decl, key, target)  { want: Map<key, position>, optional?: Set<key> }
 * model.isTarget(decl, key)        whether a reference list's declaration is an accepted one
 * model.newName(decl)              a fresh name, or null when the declaration is not renameable
 * model.checkRename(decl, key, next, preview)  promise of { verdict, record? }
 *
 * The probe returns positions in the compiler file table, or file -1 for a
 * target outside the input. It must not use the expected answer to query.
 */
export async function scoreAnswers(model, probe, counts, renameCounts) {
  const show = (position) => describePosition(model.files, position);
  const refCounts = { complete: 0, partial: 0, unavailable: 0, falseComplete: 0 };
  const wrong = [];
  const falseComplete = [];
  const falseSafe = [];
  const renameFailed = [];
  const renames = [];

  for (const site of model.sites) {
    const actual = await probe.definition(site.at);
    const result = model.definition(site, actual);
    counts[result]++;
    if (result !== "wrong" && result !== "claimsNonProject") continue;
    wrong.push({
      at: show(site.at),
      name: site.name,
      role: site.role,
      expected: model.expected(site),
      actual: show(actual),
      result,
    });
  }

  for (const [key, decl] of model.declarations) {
    const refs = await probe.references(decl.at);
    if (refs === null) refCounts.unavailable++;
    else if (!refs.complete) refCounts.partial++;
    else {
      refCounts.complete++;
      const { want, optional } = model.references(decl, key, refs.target);
      const actual = new Map(refs.sites.map((p) => [positionKey(p), p]));
      actual.delete(key); // Some consumers display the declaration with its usages.
      const missing = [...want].filter(([id]) => !actual.has(id)).map(([, p]) => show(p));
      const extra = [...actual].filter(([id]) => !want.has(id) && !optional?.has(id)).map(([, p]) => show(p));
      const wrongTarget = !model.isTarget(decl, positionKey(refs.target));
      if (missing.length || extra.length || wrongTarget) {
        refCounts.falseComplete++;
        falseComplete.push({ at: show(decl.at), name: decl.name, actualTarget: show(refs.target), missing, extra });
      }
    }

    const next = model.newName(decl);
    if (next === null) continue;
    const preview = await probe.rename(decl.at, next);
    if (!preview) renameCounts.unavailable++;
    else if (preview.failed) {
      renameCounts.failed++;
      renameFailed.push({ at: show(decl.at), name: decl.name });
    } else if (!preview.safe) renameCounts.refused++;
    else renames.push(model.checkRename(decl, key, next, preview).then((result) => ({ decl, ...result })));
  }
  // A check can take seconds, so several of them may run at once.
  for (const { decl, verdict, record } of await Promise.all(renames)) {
    renameCounts[verdict]++;
    if (verdict === "falseSafe") falseSafe.push({ at: show(decl.at), name: decl.name, ...record });
  }
  return { counts, refCounts, renameCounts, wrong, falseComplete, falseSafe, renameFailed };
}
