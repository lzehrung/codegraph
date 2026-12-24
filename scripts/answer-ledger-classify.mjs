import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const OPERATIONS = ["goto", "refs", "rename"];

export function queryFailed({ status }) {
  return status === "timeout" || status === "error" || status === "unavailable";
}

/**
 * Whether the query ended without an answer, so another run can differ. An error that the query itself
 * reports, such as the rename of a parameter, is a repeatable answer.
 */
export function queryInterrupted({ status, crashed }) {
  return status === "timeout" || !!crashed;
}

function comparable(before, after, operation) {
  return !queryFailed(before[operation]) && !queryFailed(after[operation]);
}

function siteKey({ file, range }) {
  return JSON.stringify([file, range.start.line, range.start.column, range.end.line, range.end.column]);
}

function editKey(edit) {
  return JSON.stringify([siteKey(edit), edit.oldText, edit.newText]);
}

function dropsItems(before, after, key) {
  const present = new Set(after.map(key));
  return before.some((item) => !present.has(key(item)));
}

function result(classification, rule) {
  return { class: classification, rule };
}

function sameItems(before = [], after = [], key) {
  return before.length === after.length && !dropsItems(before, after, key) && !dropsItems(after, before, key);
}

function sameTargets(before, after) {
  return OPERATIONS.every((operation) => {
    const a = before[operation];
    const b = after[operation];
    return a.status === b.status && isDeepStrictEqual(a.definition, b.definition);
  });
}

function confidenceLoss(before, after) {
  if (!sameTargets(before, after) || !sameItems(before.rename.edits, after.rename.edits, editKey)) return undefined;
  if (before.refs.coverage?.state === "complete" && after.refs.coverage?.state === "partial") {
    if (!dropsItems(before.refs.sites, after.refs.sites, siteKey)) return "coverage-downgrade-sites-kept";
  }
  if (before.rename.safe && after.rename.status === "ok" && !after.rename.safe) {
    if (sameItems(before.refs.sites, after.refs.sites, siteKey)) return "rename-now-unsafe-edits-kept";
  }
  return undefined;
}

function unsupportedClaim(before, after) {
  if (before.refs?.status === "ok" && after.refs?.coverage?.state === "complete") {
    if (dropsItems(before.refs.sites, after.refs.sites, siteKey)) return "complete-references-drop-site";
  }
  if (before.rename.status === "ok" && after.rename.safe) {
    if (dropsItems(before.rename.edits, after.rename.edits, editKey)) return "safe-rename-drops-edit";
  }
  return undefined;
}

function containsNew(before, after) {
  const known = new Set(before);
  return after.some((item) => !known.has(item));
}

function pythonRule(before, after, oracle) {
  if (oracle?.status !== "ok") return undefined;
  const { base, head } = oracle;
  const comparesGoto = comparable(before, after, "goto");
  if (comparesGoto) {
    // These are changes at a use; its reference and rename sets depend on the chosen target.
    if (head.goto === "withheld" && before.goto.status === "ok" && after.goto.status === "not_found")
      return result("conservative-loss", "python-withholds-multi-store-goto");
    if (head.goto === "ambiguous" && !isDeepStrictEqual(before.goto.definition, after.goto.definition))
      return result("unclear", "python-unproven-reaching-store");
    if (base.goto === "right" && ["wrong", "missing"].includes(head.goto))
      return result("regression", "python-loses-correct-goto");
    if (head.goto === "wrong" && base.goto !== "wrong") return result("regression", "python-adds-wrong-goto");
  }
  for (const [operation, highConfidence] of [
    ["refs", after.refs.coverage?.state === "complete"],
    ["rename", after.rename.safe],
  ]) {
    if (!comparable(before, after, operation)) continue;
    const previous = base[operation];
    const next = head[operation];
    if (containsNew(previous.wrong, next.wrong)) return result("regression", `python-${operation}-adds-wrong-site`);
    if (containsNew(next.correct, previous.correct))
      return result("regression", `python-${operation}-loses-correct-site`);
    const wasConfident = operation === "refs" ? before.refs.coverage?.state === "complete" : before.rename.safe;
    if (highConfidence && next.missing.length && (!wasConfident || containsNew(previous.missing, next.missing))) {
      return result("regression", `python-${operation}-claims-complete-with-missing-sites`);
    }
  }
  if (comparesGoto) {
    if (base.goto === "wrong" && head.goto === "missing") return result("fix", "python-removes-wrong-goto");
    if (head.goto === "right" && ["missing", "wrong", "withheld"].includes(base.goto))
      return result("fix", "python-resolves-correct-goto");
  }
  for (const operation of ["refs", "rename"]) {
    if (!comparable(before, after, operation)) continue;
    const previous = base[operation];
    const next = head[operation];
    if (containsNew(next.wrong, previous.wrong)) return result("fix", `python-${operation}-removes-wrong-site`);
    if (containsNew(previous.correct, next.correct)) return result("fix", `python-${operation}-adds-correct-site`);
  }
  if (queryFailed(before.rename) && head.renameTarget === "right" && after.rename.status === "ok") {
    const { correct, missing, wrong } = head.rename;
    if (correct.length && !missing.length && !wrong.length && !after.rename.omittedCounts?.edits) {
      return result("fix", "python-rename-now-available");
    }
  }
  return undefined;
}

function sameConfidence(before, after) {
  return (
    before.refs.coverage?.state === after.refs.coverage?.state &&
    before.rename.safe === after.rename.safe &&
    isDeepStrictEqual(before.rename.limits, after.rename.limits) &&
    isDeepStrictEqual(before.rename.omittedCounts, after.rename.omittedCounts)
  );
}

function metadataOnly(before, after) {
  return (
    sameTargets(before, after) &&
    sameConfidence(before, after) &&
    isDeepStrictEqual(before.refs.sites?.map(siteKey), after.refs.sites?.map(siteKey)) &&
    isDeepStrictEqual(before.rename.edits?.map(editKey), after.rename.edits?.map(editKey))
  );
}

function lexicalReanchor(before, after, oracle) {
  if (oracle?.status !== "ok" || !sameConfidence(before, after)) return false;
  let moved = false;
  for (const operation of OPERATIONS) {
    const a = before[operation];
    const b = after[operation];
    if (a.status !== "ok" || b.status !== "ok") return false;
    if (isDeepStrictEqual(a.definition, b.definition)) continue;
    const evidence = operation === "goto" ? "goto" : `${operation}Target`;
    if (oracle.base[evidence] !== "right" || oracle.head[evidence] !== "right") return false;
    moved = true;
  }
  return (
    moved &&
    sameItems(before.refs.sites, after.refs.sites, siteKey) &&
    sameItems(before.rename.edits, after.rename.edits, editKey)
  );
}

function useRetargeted(before, after, target) {
  if (!target || target.declaration || before.goto.status !== "ok" || after.goto.status !== "ok") return false;
  const a = before.goto.definition;
  const b = after.goto.definition;
  if (isDeepStrictEqual(a, b)) return false;
  const atOrigin = ({ file, range: { start } }) =>
    file === target.file && start.line === target.line && start.column === target.column;
  return !atOrigin(a) && !atOrigin(b);
}

function unprovenChange(oracle, rule) {
  if (oracle?.status === "unavailable") return result("unclear", "python-oracle-unavailable");
  if (oracle?.status === "unmapped") return result("unclear", "python-lexical-anchor-unmapped");
  if (oracle?.status === "ok") return result("unclear", rule);
  return result("unclear", "no-proven-direction");
}

export function classifyAnswerPair(before, after, oracle, { target, positionalReplay = false } = {}) {
  const failed = OPERATIONS.filter((operation) => !comparable(before, after, operation));
  if (positionalReplay) {
    if (oracle?.status === "ok") {
      const verdicts = [oracle.head.goto, oracle.head.refsTarget, oracle.head.renameTarget];
      if (verdicts.includes("wrong") || verdicts.includes("missing"))
        return result("regression", "python-positional-declaration-loses-binding");
      if (verdicts.every((verdict) => verdict === "right"))
        return result("fix", "python-positional-declaration-resolves-binding");
    }
    if (failed.length) return result("unclear", `${failed.join("-")}-query-failed`);
    return unprovenChange(oracle, "python-unproven-positional-declaration");
  }
  // A use retarget compares bindings, not the site sets of two different definitions.
  if (useRetargeted(before, after, target)) {
    if (oracle?.status === "ok") {
      if (oracle.head.goto === "wrong") return result("regression", "python-use-retargets-to-wrong-binding");
      if (oracle.head.goto === "right") {
        if (oracle.base.goto === "right") return { equivalence: "python-use-retarget-same-binding" };
        return result("fix", "python-use-retargets-to-correct-binding");
      }
    }
    return unprovenChange(oracle, "python-unproven-use-retarget");
  }
  if (isDeepStrictEqual(before, after)) {
    return failed.length ? result("unclear", `${failed.join("-")}-query-failed`) : undefined;
  }
  const proof = pythonRule(before, after, oracle);
  if (proof) return proof;
  const claim = unsupportedClaim(before, after);
  if (claim) return result("unclear", `candidate-regression-${claim}`);
  const loss = confidenceLoss(before, after);
  if (loss) return result("conservative-loss", loss);
  const failuresUnchanged = failed.every((operation) => isDeepStrictEqual(before[operation], after[operation]));
  if (failuresUnchanged && metadataOnly(before, after)) return { equivalence: "metadata-only" };
  if (failed.length) return result("unclear", `${failed.join("-")}-query-failed`);
  if (lexicalReanchor(before, after, oracle)) return { equivalence: "python-lexical-reanchor-sites-kept" };
  return unprovenChange(oracle, "python-unproven-site-change");
}

function oracleLocations(answer) {
  const site = ({ file, range }) => [file, range.start.line, range.start.column];
  function target(query) {
    if (queryFailed(query)) return undefined;
    const def = query.definition;
    return def ? { site: site(def), kind: def.kind } : null;
  }
  return {
    goto: target(answer.goto),
    refsTarget: target(answer.refs),
    renameTarget: target(answer.rename),
    refs: queryFailed(answer.refs) ? null : (answer.refs.sites?.map(site) ?? []),
    rename: queryFailed(answer.rename) ? null : (answer.rename.edits?.map(site) ?? []),
  };
}

function pythonOracle(project, rows) {
  const payload = rows.map(({ target, base, head }) => ({
    origin: [target.file, target.line, target.column],
    base: oracleLocations(base),
    head: oracleLocations(head),
  }));
  const run = spawnSync(
    "python3",
    ["-I", "-B", "-X", "utf8", fileURLToPath(new URL("answer-ledger-python.py", import.meta.url)), project.directory],
    {
      input: JSON.stringify(payload),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    },
  );
  if (run.error?.code === "ENOENT") return { unavailable: "python3 is not on PATH." };
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`Python oracle failed: ${run.stderr.trim() || run.signal}`);
  return { evidence: JSON.parse(run.stdout) };
}

// An oracle receives a project and its differing targets; it returns one evidence record per
// target, or reports why it is unavailable. Generic rules never require an interpreter.
const ORACLES = new Map([["python", pythonOracle]]);

export function collectOracleEvidence(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!row.different) continue;
    const language = row.head.goto.language ?? row.base.goto.language;
    const oracle = ORACLES.get(language);
    if (!oracle) continue;
    const key = JSON.stringify([row.project.directory, language]);
    if (!groups.has(key)) groups.set(key, { project: row.project, oracle, rows: [] });
    groups.get(key).rows.push(row);
  }
  for (const group of groups.values()) {
    const { evidence, unavailable } = group.oracle(group.project, group.rows);
    for (const [index, row] of group.rows.entries()) {
      row.oracle = unavailable ? { status: "unavailable", reason: unavailable } : evidence[index];
    }
  }
}
