import { createHash } from "node:crypto";
import { findBreaks } from "./breaks.mjs";

const MOST_UNSAMPLED = 1000;
const SAMPLE_SHARE = 11;

/**
 * Whether the rename of a declaration is in the fixed sample, about one in 11.
 * Only its own place and name decide, so every engine is asked about the same
 * declarations, and a new declaration changes nothing for the others.
 */
function inSample([file, line, column], name) {
  const digest = createHash("sha256").update(`${file}:${line}:${column}:${name}`).digest();
  return digest.readUInt32BE() % SAMPLE_SHARE === 0;
}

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
 * model.sampleRenames              whether more than 1,000 safe previews are checked on the fixed sample only
 * model.addedErrors(group, near)   optional: the new errors of renames that are applied together, see breaks.mjs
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
  const renamed = new Set();
  const safe = [];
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
    renamed.add(key);
    if (!preview) renameCounts.unavailable++;
    else if (preview.failed) {
      renameCounts.failed++;
      renameFailed.push({ at: show(decl.at), name: decl.name });
    } else if (!preview.safe) renameCounts.refused++;
    else {
      safe.push({ at: decl.at, name: decl.name, next, edits: preview.edits });
      const check = async () => ({ decl, ...(await model.checkRename(decl, key, next, preview)) });
      // A check can take seconds. Those that are due in any case start while the other previews are made.
      const isDue = !model.sampleRenames || inSample(show(decl.at), decl.name);
      renames.push({ check, started: isDue ? check() : undefined });
    }
  }
  const isSampled = model.sampleRenames && renames.length > MOST_UNSAMPLED;
  const due = isSampled ? renames.filter(({ started }) => started) : renames;
  for (const { decl, verdict, record } of await Promise.all(due.map(({ check, started }) => started ?? check()))) {
    renameCounts[verdict]++;
    if (verdict === "falseSafe") falseSafe.push({ at: show(decl.at), name: decl.name, ...record });
  }
  const renamesChecked = { checked: due.length, of: renames.length };
  const score = { counts, refCounts, renameCounts, renamesChecked, wrong, falseComplete, falseSafe, renameFailed };
  // Without a compiler nobody knows whether anything breaks, which is not the same as nothing.
  if (!model.addedErrors) return { ...score, safe: safe.length, breaks: undefined };
  // The engine can offer to rename more than the compiler declares. No verdict covers such a preview, but it must not
  // break anything either.
  for (const decl of probe.declared()) {
    const next = renamed.has(positionKey(decl.at)) ? null : model.newName(decl);
    const preview = next && (await probe.rename(decl.at, next));
    if (preview?.safe) safe.push({ ...decl, next, edits: preview.edits });
  }
  const breaks = await findBreaks(safe, model.addedErrors);
  return { ...score, safe: safe.length, breaks: breaks.map((rename) => ({ ...rename, at: show(rename.at) })) };
}
