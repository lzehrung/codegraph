// Finds the renames that break the program they are applied to, also those whose edits a compiler agrees with.
//
// Each rename counts for itself. Checking a large project once per rename would take days, so renames that touch
// different places are applied together, each with a new name of its own: no rename can hide the damage of another.
// A group with new errors gives up the renames that fail alone, until the rest compiles.
import { positionKey } from "./scorer.mjs";

const PARTS = 4;
const SHOWN = 3;

/** Gives every distinct edit set its own new name. Overloads and merged declarations share one. */
function distinctRenames(renames) {
  const found = new Map();
  for (const rename of renames) {
    const edits = rename.edits.map(({ start, after }) => `${positionKey(start)} ${after}`);
    const key = edits.sort().join("|");
    const known = found.get(key);
    if (known) known.origins.push(rename);
    else found.set(key, { ...rename, origins: [rename] });
  }
  return [...found.values()].map((rename, i) => {
    const next = `${rename.next}_${i}`;
    const edits = rename.edits.map((edit) => ({ ...edit, after: edit.after.replaceAll(rename.next, () => next) }));
    return { ...rename, next, edits };
  });
}

/** Puts renames that touch different places into as few groups as possible. */
function disjointGroups(renames) {
  const groups = [];
  for (const rename of renames) {
    const places = rename.edits.map(({ start }) => positionKey(start));
    let home = groups.find(({ taken }) => !places.some((place) => taken.has(place)));
    if (!home) groups.push((home = { taken: new Set(), group: [] }));
    for (const place of places) home.taken.add(place);
    home.group.push(rename);
  }
  return groups.map(({ group }) => group);
}

function partsOf(group, count) {
  const size = Math.ceil(group.length / count);
  return Array.from({ length: Math.ceil(group.length / size) }, (_, i) => group.slice(i * size, (i + 1) * size));
}

/** The renames whose `key`, the old name or the new one, stands in an error, one group for each old name. */
function suspectsOf(group, errors, key) {
  const byWord = new Map();
  for (const { file, message } of errors) {
    for (const word of message.match(/[#$\p{ID_Continue}]+/gu) ?? []) {
      if (!byWord.has(word)) byWord.set(word, new Set());
      byWord.get(word).add(file);
    }
  }
  const mentioned = group.filter((rename) => byWord.has(rename[key]));
  return [...Map.groupBy(mentioned, ({ name }) => name).values()].map((part) => {
    return { group: part, files: [...new Set(part.flatMap((rename) => [...byWord.get(rename[key])]))] };
  });
}

/**
 * `renames` are `{ at, name, next, edits }`. `addedErrors(group, files)` applies a group of them to the original
 * program and returns its new errors as `{ file, message }`. If there are `files`, one error in any of them is enough.
 */
export async function findBreaks(renames, addedErrors) {
  const breaks = [];
  const note = ({ origins }, errors) => {
    breaks.push(...origins.map(({ at, name }) => ({ at, name, errors: errors.slice(0, SHOWN) })));
  };

  /** The renames that fail alone in the files of their part. A look at a few files takes a fraction of a full check. */
  async function failing(parts) {
    const found = [];
    for (const { group, files } of parts) {
      const errors = await addedErrors(group, files);
      if (!errors.length) continue;
      if (group.length > 1)
        found.push(...(await failing(partsOf(group, PARTS).map((part) => ({ group: part, files })))));
      else {
        note(group[0], errors);
        found.push(group[0]);
      }
    }
    return found;
  }

  const open = disjointGroups(distinctRenames(renames));
  while (open.length) {
    const group = open.pop();
    const errors = await addedErrors(group);
    if (!errors.length) continue;
    if (group.length === 1) {
      note(group[0], errors);
      continue;
    }
    // Where an old name is left over, its rename is the likely cause. A new one also stands in every type that has it.
    let found = await failing(suspectsOf(group, errors, "name"));
    if (!found.length) found = await failing(suspectsOf(group, errors, "next"));
    if (!found.length) found = await failing([{ group, files: [...new Set(errors.map(({ file }) => file))] }]);
    // Whatever only fails together is looked at in smaller groups until each rename has a verdict of its own.
    if (found.length) open.push(group.filter((rename) => !found.includes(rename)));
    else open.push(...partsOf(group, PARTS));
  }
  return breaks;
}
