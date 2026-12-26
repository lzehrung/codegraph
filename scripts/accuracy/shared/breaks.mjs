// Small projects are checked in isolation. Large projects get the *actual*
// edits, not a rewritten substitute. Check a reproducible control sample both
// ways: even disjoint changes can mask one another's errors.
import { createHash } from "node:crypto";

const CONTROL_SIZE = 5;
const HOSTILE_SIZE = 24;

export function sample(items, files, limit = HOSTILE_SIZE) {
  const ranked = items.map((item) => {
    const {
      at: [file, line, column],
      name,
      next,
    } = item;
    const digest = createHash("sha256")
      .update(JSON.stringify([files[file], line, column, name, next]))
      .digest("hex");
    return { item, digest };
  });
  ranked.sort((a, b) => (a.digest < b.digest ? -1 : Number(a.digest > b.digest)));
  return new Set(ranked.slice(0, limit).map(({ item }) => item));
}

// Every candidate gets a unique fresh spelling *before* asking the engine.
// Never let another rename take the requested spelling or edit the same place.
function disjointGroups(renames) {
  const groups = [];
  for (const rename of renames) {
    const places = rename.edits.map(({ start }) => start.join(":"));
    let home = groups.find(
      ({ taken, old, proposed }) =>
        !proposed.has(rename.next) &&
        !proposed.has(rename.name) &&
        !old.has(rename.next) &&
        !places.some((p) => taken.has(p)),
    );
    if (!home) groups.push((home = { taken: new Set(), old: new Set(), proposed: new Set(), group: [] }));
    for (const p of places) home.taken.add(p);
    home.old.add(rename.name);
    home.proposed.add(rename.next);
    home.group.push(rename);
  }
  return groups.map(({ group }) => group);
}

function parts(group) {
  const size = Math.ceil(group.length / 4);
  const result = [];
  for (let i = 0; i < group.length; i += size) result.push(group.slice(i, i + size));
  return result;
}

// A diagnostic often mentions the old name left behind, or a type containing
// the new one. Narrow just those files first, then recheck the entire remainder.
function suspects(group, errors, key) {
  const byWord = new Map();
  for (const { file, message } of errors) {
    for (const word of message.match(/[#$\p{ID_Continue}]+/gu) ?? []) {
      if (!byWord.has(word)) byWord.set(word, new Set());
      byWord.get(word).add(file);
    }
  }
  const mentioned = group.filter((rename) => byWord.has(rename[key]));
  return [...Map.groupBy(mentioned, ({ name }) => name).values()].map((part) => ({
    group: part,
    files: [...new Set(part.flatMap((rename) => [...byWord.get(rename[key])]))],
  }));
}

/** checkGroup returns {errors, results}: project diagnostics and one binding verdict per request. */
export async function judgeRenames(renames, files, judge) {
  const { check, checkGroup, batch, large } = judge;
  const audit = { checked: 0, missed: 0, disagreements: [] };
  const single = ({ at, name, next, edits, exact }) => check(at, name, next, edits, exact);
  if (!batch && (!large || !checkGroup)) return { results: await Promise.all(renames.map(single)), audit };
  const groups = large ? disjointGroups(renames) : renames.map((item) => [item]);
  const controls = large
    ? sample(groups.filter((g) => g.length > 1).flat(), files, judge.controlSize ?? CONTROL_SIZE)
    : new Set();
  const answers = new Map();
  const isolated = new Map();
  if (batch) {
    // A sealed judge accepts all work in a single invocation. It splits
    // failures inside the sandbox and returns the independent controls last.
    const jobs = [...groups, ...[...controls].map((item) => [item])];
    const found = await batch(jobs);
    for (const [i, group] of jobs.entries()) {
      if (found[i]?.length !== group.length) throw new Error("Missing rename verdicts");
      group.forEach((item, j) => (i < groups.length ? answers : isolated).set(item, found[i][j]));
    }
  } else {
    async function failing(suspected) {
      const failures = new Set();
      for (const { group, files: near } of suspected) {
        const { errors } = await checkGroup(group, near);
        if (!errors.length) continue;
        if (group.length > 1) {
          const split = parts(group).map((part) => ({ group: part, files: near }));
          for (const item of await failing(split)) failures.add(item);
        } else {
          const item = group[0];
          failures.add(item);
          answers.set(item, { verdict: "falseSafe", errors, errorCount: errors.length });
        }
      }
      return failures;
    }
    while (groups.length) {
      const group = groups.pop();
      if (!group.length) continue;
      if (group.length === 1) {
        answers.set(group[0], await single(group[0]));
        continue;
      }
      const { errors, results } = await checkGroup(group);
      if (errors.length) {
        let failed = await failing(suspects(group, errors, "name"));
        if (!failed.size) failed = await failing(suspects(group, errors, "next"));
        if (!failed.size) failed = await failing([{ group, files: [...new Set(errors.map((d) => d.file))] }]);
        if (failed.size) groups.push(group.filter((item) => !failed.has(item)));
        else groups.push(...parts(group));
        continue;
      }
      for (const [i, item] of group.entries()) {
        answers.set(item, results[i]);
        // Never blame one request for another's binding change.
        if (results[i].verdict === "falseSafe") isolated.set(item, await single(item));
      }
    }
    for (const item of controls) {
      if (!isolated.has(item)) isolated.set(item, await single(item));
    }
  }
  for (const item of controls) {
    const group = answers.get(item).verdict;
    const alone = isolated.get(item).verdict;
    audit.checked++;
    if (alone !== group) {
      if (alone === "falseSafe") audit.missed++;
      audit.disagreements.push({ at: item.at, name: item.name, next: item.next, group, alone });
    }
  }
  for (const [item, result] of isolated) answers.set(item, result);
  return { results: renames.map((item) => answers.get(item)), audit };
}
