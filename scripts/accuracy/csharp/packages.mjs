// A project mostly uses packages that nobody reads. The judge knows what they hold only for its own project, so some
// files of it play the package: whoever does not see them must neither claim a name of theirs nor call a list complete
// that one of them could change.
import { positionKey } from "../shared/scorer.mjs";

/** A namespace has parts in more files than a type does, and does not hold them together. */
const MOST_PARTS = 8;
/** Most of a project has to stay visible. */
const MOST_HIDDEN = 0.7;

/** Up to `most` sets of files, of different sizes, none of which uses anything of the project outside of the set. */
export function packageSets({ files, sites }, most) {
  const needs = files.map(() => new Set());
  const parts = new Map();
  for (const { at, role, targets } of sites) {
    if (role !== "decl") {
      const isOwn = targets.some(([file]) => file === at[0]);
      if (!isOwn) targets.forEach(([file]) => needs[at[0]].add(file));
    } else if (targets.length > 1) {
      const key = targets.map(positionKey).join(" ");
      parts.set(key, (parts.get(key) ?? new Set()).add(at[0]));
    }
  }
  for (const all of parts.values()) {
    if (all.size >= MOST_PARTS) continue;
    for (const file of all) all.forEach((other) => needs[file].add(other));
  }
  const closed = new Map();
  for (const file of files.keys()) {
    const set = new Set([file]);
    // A set also hands out what is added on the way.
    for (const each of set) needs[each].forEach((need) => set.add(need));
    closed.set([...set].sort((a, b) => a - b).join(), set);
  }
  const fit = [...closed.values()].filter(({ size }) => size > 2 && size <= files.length * MOST_HIDDEN);
  fit.sort((a, b) => a.size - b.size);
  const count = Math.min(most, fit.length);
  return Array.from({ length: count }, (_, at) => fit[Math.floor((at * fit.length) / count)]);
}

/** The compiler's answers for whoever sees only the other files. */
export function withoutFiles(data, hidden) {
  const isShown = ([file]) => !hidden.has(file);
  const shown = (places = []) => places.filter(isShown);
  return {
    ...data,
    sites: data.sites
      .filter(({ at }) => isShown(at))
      .map((site) => ({ ...site, targets: shown(site.targets), alternates: shown(site.alternates) })),
    declarations: data.declarations
      .filter(({ at }) => isShown(at))
      .map((record) => ({ ...record, optional: shown(record.optional), dropped: shown(record.dropped) })),
  };
}
