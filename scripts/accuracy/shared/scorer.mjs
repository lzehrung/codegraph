import { createHash } from "node:crypto";
import { judgeRenames, sample } from "./breaks.mjs";

const MOST_UNSAMPLED = 1000;
const SAMPLE_SHARE = 11;

/**
 * Whether the rename of a declaration is in the fixed sample, about one per stride.
 * Only its own place and name decide, so every engine is asked about the same
 * declarations, and a new declaration changes nothing for the others.
 */
function inSample([file, line, column], name, stride) {
  const digest = createHash("sha256").update(`${file}:${line}:${column}:${name}`).digest();
  return digest.readUInt32BE() % stride === 0;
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
 * model.newName(decl, suffix)     an unused name, or null when the declaration is not renameable
 * model.inspect(decl, key, next, edits)   differences from the compiler's own edits
 * model.judge                     effect checker and optional project-derived candidate names
 *
 * The probe returns positions in the compiler file table, or file -1 for a
 * target outside the input. It must not use the expected answer to query.
 * A definition that the engine calls unproven has `isLikely`. If it is wrong, it counts as `unlucky`.
 */
export async function prepareScore(model, probe, counts, renameCounts) {
  const show = (position) => describePosition(model.files, position);
  const refCounts = {
    complete: 0,
    partial: 0,
    unavailable: 0,
    falseComplete: 0,
    wrongPartial: 0,
    wrongPartialSites: 0,
    unknownSites: 0,
  };
  const claims = { files: model.files, right: [], wrong: [] };
  const wrongPartial = [];
  const unknownReasons = {};
  const breaks = [];
  const wrong = [];
  const falseComplete = [];
  const falseSafe = [];
  const renameFailed = [];
  const judge = model.judge;
  const asked = new Set();
  const offered = [];
  const safeApartFromTestLimit = { offered: 0, fresh: 0, falseSafe: 0, unknown: 0 };
  const challenges = {};

  for (const site of model.sites) {
    const actual = await probe.definition(site.at);
    const result = model.definition(site, actual);
    const isWrong = result === "wrong" || result === "claimsNonProject";
    if (isWrong && actual?.isLikely) {
      // The engine says itself that nobody has proven this definition, so it claims nothing.
      counts.unlucky = (counts.unlucky ?? 0) + 1;
      continue;
    }
    counts[result]++;
    if (result === "right" || result === "refusesCorrectly") claims.right.push([site.at, "definition"]);
    if (!isWrong) continue;
    claims.wrong.push([site.at, "definition", actual]);
    wrong.push({
      at: show(site.at),
      name: site.name,
      role: site.role,
      expected: model.expected(site),
      actual: show(actual),
      result,
    });
  }

  const declarations = new Map(model.declarations);
  for (const [key, decl] of declarations) {
    const refs = await probe.references(decl.at);
    // The engine says itself that nobody has proven which declaration this place means, so it lists the uses of another one.
    const isGuess = refs?.isLikely && !model.isTarget(decl, positionKey(refs.target));
    if (refs === null || isGuess) {
      refCounts.unavailable++;
      continue;
    }
    if (refs.complete) refCounts.complete++;
    else refCounts.partial++;
    const { want, optional, unknown } = model.references(decl, key, refs.target);
    const actual = new Map(refs.sites.map((p) => [positionKey(p), p]));
    actual.delete(key); // Some consumers display the declaration with its usages.
    const wrongTarget = !model.isTarget(decl, positionKey(refs.target));
    const missing = [];
    const extra = [];
    if (wrongTarget) claims.wrong.push([decl.at, "target", refs.target]);
    else claims.right.push([decl.at, "target"]);
    for (const [id, p] of actual) {
      if (want.has(id)) {
        if (!wrongTarget) claims.right.push([decl.at, "reference", p]);
      } else if (optional?.has(id)) {
        // The compiler's own list leaves it out, so an engine loses nothing with it.
        continue;
      } else if (unknown?.has(id)) {
        refCounts.unknownSites++;
      } else {
        extra.push(show(p));
        claims.wrong.push([decl.at, refs.complete ? "completeSite" : "partialSite", p]);
      }
    }
    if (refs.complete) {
      for (const [id, p] of want) {
        if (actual.has(id)) continue;
        missing.push(show(p));
        claims.wrong.push([decl.at, "omittedSite", p]);
      }
    }
    const invalid = missing.length || extra.length || wrongTarget;
    if (refs.complete) claims[invalid ? "wrong" : "right"].push([decl.at, "complete"]);
    if (!invalid) continue;
    const record = { at: show(decl.at), name: decl.name, actualTarget: show(refs.target), missing, extra };
    if (refs.complete) {
      refCounts.falseComplete++;
      falseComplete.push(record);
    } else {
      refCounts.wrongPartial++;
      refCounts.wrongPartialSites += extra.length;
      wrongPartial.push(record);
    }
  }

  // Include declarations only the engine knows about. Judge their effects,
  // but do not invent an expected edit set or use them to choose collisions.
  const selected = judge.large || judge.sampleChallenges ? sample([...declarations.values()], model.files) : null;
  // Sample questions, not an engine's answers. No safe preview may be
  // silently discarded, even if the engine offers thousands of them.
  const stride = typeof judge.sampleRenames === "number" ? judge.sampleRenames : SAMPLE_SHARE;
  const sampled =
    typeof judge.sampleRenames === "number" || (judge.sampleRenames && declarations.size > MOST_UNSAMPLED);
  for (const decl of probe.declared?.() ?? []) {
    const key = positionKey(decl.at);
    if (!declarations.has(key)) declarations.set(key, { ...decl, engineOnly: true });
  }
  for (const [key, decl] of declarations) {
    const hostile = !decl.engineOnly && (!selected || selected.has(decl)) && judge.candidates;
    const askFresh = !sampled || inSample(show(decl.at), decl.name, stride);
    if (!askFresh && !hostile) continue;
    const suffix = judge.large ? `_${decl.at.join("_")}` : "";
    const fresh = model.newName(decl, suffix);
    if (fresh === null) continue;
    const choices = hostile ? await judge.candidates(decl, key) : {};
    asked.clear();
    for (const [kind, next] of Object.entries({ fresh, ...choices })) {
      if (kind === "fresh" && !askFresh) continue;
      if (!next || next === decl.name || asked.has(next)) continue;
      asked.add(next);
      challenges[kind] = (challenges[kind] ?? 0) + 1;
      const preview = await probe.rename(decl.at, next);
      if (!preview) renameCounts.unavailable++;
      else if (preview.failed) {
        renameCounts.failed++;
        renameFailed.push({ at: show(decl.at), name: decl.name, next });
      } else if (!preview.safe && !preview.safeApartFromTestLimit) renameCounts.refused++;
      else {
        const { at, name, engineOnly } = decl;
        const inspection = engineOnly
          ? { doubt: "no judge declaration" }
          : model.inspect(decl, key, next, preview.edits);
        const limited = preview.safeApartFromTestLimit;
        if (limited) {
          safeApartFromTestLimit.offered++;
          if (kind === "fresh") safeApartFromTestLimit.fresh++;
        }
        offered.push({ at, name, next, kind, edits: preview.edits, limited, ...inspection });
      }
    }
  }
  const verdicts = judgeRenames(offered, model.files, judge);
  // All probes are complete. A sealed runner can now gather every project,
  // release the indexes and start one container before awaiting the scores.
  return finish;

  async function finish() {
    const { results, audit } = await verdicts;
    const equivalent = [];
    const renamesChecked = { checked: results.length, of: offered.length };
    for (const [i, item] of offered.entries()) {
      const { at, name, next, kind, exact, difference, doubt, violation, limited } = item;
      const question = limited ? "renameApartFromTestLimit" : "rename";
      const { verdict, ...detail } = results[i];
      // A runtime comparison can succeed even when its trace misses a declaration.
      const incomplete = detail.bindings === "incomplete";
      if (incomplete || detail.bindings === "unchanged") {
        renamesChecked.incompleteBindings = (renamesChecked.incompleteBindings ?? 0) + Number(incomplete);
      }
      const record = { at: show(at), name, next, kind };
      if (limited) record.safeApartFromTestLimit = true;
      if (verdict === "falseSafe" || violation) {
        renameCounts.falseSafe++;
        if (limited) safeApartFromTestLimit.falseSafe++;
        claims.wrong.push([at, question, null, next]);
        falseSafe.push({ ...record, ...difference, ...detail, violation });
        if (detail.errors?.length) breaks.push({ ...record, errors: detail.errors });
      } else if (verdict === "unknown" || (doubt && !(incomplete && doubt === "no judge declaration"))) {
        renameCounts.unknown++;
        if (limited) safeApartFromTestLimit.unknown++;
        const reason = detail.why ?? detail.doubts?.[0]?.[0] ?? doubt;
        if (!reason) throw new Error("An unknown rename verdict needs a reason");
        unknownReasons[reason] = (unknownReasons[reason] ?? 0) + 1;
      } else if (verdict === "equivalent") {
        claims.right.push([at, question, null, next]);
        if (exact) renameCounts.exact++;
        else {
          renameCounts.equivalent++;
          equivalent.push({ ...record, ...difference });
        }
      } else throw new Error(`Unexpected rename verdict: ${verdict}`);
    }
    return {
      counts,
      refCounts,
      renameCounts,
      renamesChecked,
      challenges,
      audit,
      unknownReasons,
      wrong,
      falseComplete,
      wrongPartial,
      falseSafe,
      renameFailed,
      equivalent,
      safe: offered.length - safeApartFromTestLimit.offered,
      safeApartFromTestLimit,
      breaks,
      claims,
    };
  }
}
