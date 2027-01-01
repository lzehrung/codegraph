import fs from "node:fs";
import path from "node:path";
import { packageSets, withoutFiles } from "../csharp/packages.mjs";
import { usesByDeclaration } from "../shared/answers.mjs";
import { withEngine } from "../shared/engine.mjs";
import { withTempTree } from "../shared/projects.mjs";
import { describePosition, positionKey } from "../shared/scorer.mjs";
import { prepareViewScore } from "../shared/view-scorer.mjs";

function hiddenFiles(data) {
  const [closed] = packageSets(data, 1);
  if (closed) return closed;
  const consumer = data.sites.find((site) => site.role === "css-consumer" && site.targets.length);
  if (consumer) return new Set([consumer.at[0]]);
  const include = data.sites.find(
    (site) => site.role === "include" && site.targets.some(([file]) => file !== site.at[0]),
  );
  if (include) return new Set([include.targets[0][0]]);
  const crossFileCall = data.calls?.find(([at, , targets]) => targets.some(([file]) => file !== at[0]));
  const other = crossFileCall?.[2].find(([file]) => file !== crossFileCall[0][0]);
  if (other) return new Set([other[0]]);
  // A corpus can have a checked source subset but no dependency between its checked members.
  const checked = data.calls && data.files.length > 1 ? data.declarations[0]?.at : undefined;
  return new Set(checked ? [checked[0]] : []);
}

function hiddenView(data, hidden) {
  const view = withoutFiles(data, hidden);
  const uses = usesByDeclaration(data.sites);
  for (const declaration of view.declarations) {
    // A hidden source remains a real caller: a partial answer is fine, but
    // calling the list complete denies those compiler-proven callers.
    declaration.linked = [
      ...(declaration.linked ?? []),
      ...(uses.get(positionKey(declaration.at)) ?? []).filter(([file]) => hidden.has(file)),
    ];
  }
  return view;
}

/** The written name that a definition starts with or comes to in its line. */
function namesInLines(sites, prefixes = false) {
  const lines = Map.groupBy(sites, ({ at: [file, line] }) => `${file}:${line}`);
  return (at, name) => {
    // Without the owner, and without the `=` of a writer.
    const last = name.slice(name.lastIndexOf(":") + 1).replace(/=$/, "");
    const site = lines.get(`${at[0]}:${at[1]}`)?.find((each) => {
      if (each.at[2] < at[2]) return false;
      if (each.name === last) return true;
      // A generated name is a use only at its own position. Do not
      // search forward for a prefixed name of another declaration.
      if (!prefixes || each.at[2] !== at[2]) return false;
      return each.name === `_${last}` || each.name === `$${last}`;
    });
    return site ? [...site.at] : at;
  };
}

/** The name behind its schema, as in `app.orders`, where a definition or a use starts. */
function namesBehindSchemas(sites) {
  const byPlace = new Map(sites.map((site) => [positionKey(site.at), site]));
  const inLine = namesInLines(sites);
  return (at, name) => {
    const last = name.slice(name.lastIndexOf(".") + 1).replaceAll(/["`[\]]/g, "");
    let site = byPlace.get(positionKey(at));
    if (!site) {
      const [file, line, column] = at;
      const found = inLine(at, last);
      // `create index if not exists` can end its line.
      const below = [file, line + 1, 1];
      const next = found === at ? inLine(below, last) : found;
      return next === below ? [file, line, column] : next;
    }
    while (site && site.name !== last) {
      const [file, line, column] = site.at;
      // A dot, or a dot between two quotes.
      const behind = [1, 3].map((gap) => positionKey([file, line, column + site.name.length + gap]));
      site = byPlace.get(behind[0]) ?? byPlace.get(behind[1]);
    }
    return site ? [...site.at] : at;
  };
}

export const namesWithPrefixes = (sites) => namesInLines(sites, true);
const NAME_AT = { true: namesInLines, schemas: namesBehindSchemas, prefixes: namesWithPrefixes };

export function scoreCalls(data, hidden, actual) {
  const expected = new Map();
  const atSite = new Map();
  for (const [at, from, targets] of data.calls) {
    if (hidden.has(at[0]) || hidden.has(from[0])) continue;
    const visible = targets.filter(([file]) => !hidden.has(file));
    if (!visible.length) continue;
    const key = positionKey(at);
    const sources = atSite.get(key) ?? new Map();
    const entry = { at, from, visible, accepted: new Set(visible.map(positionKey)), found: false };
    sources.set(positionKey(from), entry);
    atSite.set(key, sources);
    expected.set(`${key}:${positionKey(from)}`, entry);
  }
  const show = (at) => describePosition(data.files, at);
  const wrong = [],
    missing = [],
    seen = new Set();
  for (const [at, from, to] of actual) {
    const id = [at, from, to].map(positionKey).join(":");
    if (seen.has(id)) continue;
    seen.add(id);
    const sources = atSite.get(positionKey(at));
    if (!sources) continue;
    const match = sources.get(positionKey(from));
    if (match?.accepted.has(positionKey(to))) match.found = true;
    else wrong.push({ at: show(at), from: show(from), actual: show(to), expected: match?.visible.map(show) ?? [] });
  }
  for (const { at, from, visible, found } of expected.values()) {
    if (!found) missing.push({ at: show(at), from: show(from), expected: visible.map(show) });
  }
  return { right: expected.size - missing.length, wrong, missing };
}

export async function planViews(
  engine,
  input,
  data,
  { hidden, renames, references, large, named, calls, indexedSupport },
) {
  const views = [[input.id, data, new Set()]];
  if (hidden) {
    const excluded = hiddenFiles(data);
    if (excluded.size) views.push([`${input.id}-hidden`, hiddenView(data, excluded), excluded]);
  }
  return withTempTree(async (root) => {
    for (const [file, text] of Object.entries({ ...input.files, ...input.support, ...indexedSupport })) {
      const target = path.join(root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    }
    const rows = [];
    for (const [id, view, excluded] of views) {
      const row = {
        id,
        input,
        data,
        hidden: [...excluded].map((i) => data.files[i]),
        jobs: [],
        defer: Promise.withResolvers(),
      };
      const files = data.files.filter((_, i) => !excluded.has(i));
      // Read pinned build metadata as source without adding scored sites
      // or changing the files handed to the compiler.
      if (indexedSupport) files.push(...Object.keys(indexedSupport));
      const support = [...row.hidden, ...Object.keys(input.support)];
      row.finish = await withEngine(
        engine,
        root,
        { table: data.files, files, support, nameAt: named && NAME_AT[named](data.sites) },
        async (probe) => {
          if (calls) row.calls = scoreCalls(data, excluded, await probe.calls());
          return prepareViewScore(
            view,
            {
              ...probe,
              ...(renames ? {} : { declared: undefined, rename: async () => null }),
              ...(references ? {} : { references: async () => null }),
            },
            undefined,
            {
              recordMissing: true,
              large: large || input.run,
              batch(jobs) {
                row.jobs = jobs.map((group) => group.map(({ at, name, next, edits }) => ({ at, name, next, edits })));
                return row.defer.promise;
              },
            },
          );
        },
      );
      rows.push(row);
    }
    return rows;
  });
}

function relatedTargets(relations, files, wrong) {
  if (!wrong.length) return;
  const groups = new Map();
  for (const [id, [kind, from, to]] of relations.entries()) {
    const members = kind === "overload" ? from : [from, to];
    for (const [side, positions] of members.entries()) {
      for (const [file, line, column] of positions) {
        const key = positionKey([files[file], line, column]);
        let links = groups.get(key);
        if (!links) groups.set(key, (links = []));
        links.push({ kind, id, side });
      }
    }
  }
  for (const row of wrong) {
    if (!Array.isArray(row.expected)) continue;
    const actual = groups.get(positionKey(row.actual));
    if (!actual) continue;
    const related = new Set();
    for (const position of row.expected) {
      const expected = groups.get(positionKey(position)) ?? [];
      for (const link of actual)
        if (expected.some(({ id, side }) => id === link.id && side !== link.side)) related.add(link.kind);
    }
    if (related.size) row.related = [...related].sort();
  }
}

// An override without the `override` keyword can silently stop overriding
// while every call still names the same static base method.
export function overrideCheck(relations) {
  const byPosition = new Map();
  for (const [kind, from, to] of relations) {
    if (kind !== "override") continue;
    const keys = [...from, ...to].map(positionKey);
    const relation = { keys, external: !to.length };
    for (const key of keys) {
      let edges = byPosition.get(key);
      if (!edges) byPosition.set(key, (edges = []));
      edges.push(relation);
    }
  }
  return (edits) => {
    const changes = new Map(edits.map(({ start, after }) => [positionKey(start), after]));
    for (const [key, next] of changes) {
      const edges = byPosition.get(key);
      if (edges?.some(({ external, keys }) => external || keys.some((p) => changes.get(p) !== next))) return true;
    }
    return false;
  };
}

export async function finishViews(items, judge) {
  const active = items.filter(({ jobs }) => jobs.length);
  if (active.length) {
    const result = await judge(active.map(({ input, jobs }) => ({ ...input, renames: jobs })));
    for (const [i, item] of active.entries()) {
      const breaksOverride = overrideCheck(item.data.relations);
      for (const [j, job] of item.jobs.entries()) {
        for (const [k, preview] of job.entries()) {
          if (result[i][j][k].verdict !== "falseSafe" && breaksOverride(preview.edits))
            result[i][j][k] = { verdict: "falseSafe", why: "override no longer shares its base spelling" };
        }
      }
      item.defer.resolve(result[i]);
    }
  }
  const reports = [];
  for (const item of items) {
    if (!item.jobs.length) item.defer.resolve([]);
    const score = await item.finish();
    relatedTargets(item.data.relations, item.data.files, score.wrong);
    reports.push({ project: item.id, hidden: item.hidden, ...(item.calls ? { calls: item.calls } : {}), ...score });
  }
  return reports;
}
