// Verdicts over the scoring core for judges that store the answers of
// answers.mjs: several acceptable targets, unknown where the judge cannot see a
// type or a package, and renames judged by their effect.
import { describePosition, editKey, freshName, positionKey, scoreAnswers } from "./scorer.mjs";
import { usesByDeclaration } from "./answers.mjs";

const includes = (positions, key) => positions.some((p) => positionKey(p) === key);

function group(entries) {
  const table = new Map();
  for (const [key, value] of entries) {
    let values = table.get(key);
    if (!values) table.set(key, (values = []));
    values.push(value);
  }
  return table;
}

// The uses that a complete reference list of a declaration has.
function requiredUses(uses, key, record) {
  const dropped = new Set((record?.dropped ?? []).map(positionKey));
  const found = (uses.get(key) ?? []).filter((p) => !dropped.has(positionKey(p)));
  return [...found, ...(record?.strings ?? [])];
}

/**
 * The edits the judge's rename makes: the declaration, its uses and linked
 * names, less what it leaves alone, plus its `x as y` and `x: y` forms.
 */
export function expectedEdits(uses, record, name, next) {
  const derived = requiredUses(uses, positionKey(record.at), record);
  const edits = new Map([[positionKey(record.at), [record.at, "", ""]]]);
  for (const p of [...derived, ...(record.optional ?? [])]) edits.set(positionKey(p), [p, "", ""]);
  for (const p of record.renameDropped ?? []) edits.delete(positionKey(p));
  for (const edit of record.renameAdded ?? []) edits.set(positionKey(edit[0]), edit);
  return new Map(
    [...edits.values()].map(([p, prefix, suffix]) => {
      const end = [p[0], p[1], p[2] + name.length];
      return [editKey(p, end, name, prefix + next + suffix), p];
    }),
  );
}

function freshLike(name, pick) {
  return name.startsWith("#") ? `#${pick(name.slice(1))}` : pick(name);
}

/**
 * Scores one project. `check(declarationPosition, name, next, edits)` judges a
 * rename whose edits differ from the judge's, or every safe one with `checkAll`.
 * `renamed(name, pick)` gives a new name of the same kind. `sampleRenames` checks a large project on a fixed sample.
 * `addedErrors` finds the safe renames that break the project, whoever agrees with their edits.
 */
export async function scoreView(data, probe, check, options = {}) {
  const { checkAll = false, renamed = freshLike, sampleRenames = false, addedErrors } = options;
  const show = (p) => describePosition(data.files, p);
  const sites = new Map(data.sites.map((site) => [positionKey(site.at), site]));
  const uses = usesByDeclaration(data.sites);
  const records = new Map(data.declarations.map((record) => [positionKey(record.at), record]));
  // A receiver the compiler cannot type may or may not be a use.
  const unknownByName = group(data.sites.filter((s) => s.unknown).map((s) => [s.name, s.at]));
  const exported = freshName("CodegraphTruthName", new Set(data.sites.map((s) => s.name)));
  const unexported = freshName("codegraphTruthName", new Set(data.sites.map((s) => s.name)));
  const pick = (name) => (/^\p{Lu}/u.test(name) ? exported : unexported);
  const conventions = { original: 0, binding: 0, self: 0 };
  const missingByRole = {};
  const unknownClaims = [];
  const equivalent = [];

  const accepted = (site, key) =>
    key === positionKey(site.at) || includes(site.targets, key) || includes(site.alternates, key);

  const model = {
    sampleRenames,
    files: data.files,
    sites: data.sites,
    definition(site, actual) {
      if (!actual) {
        if (!site.targets.length) return site.unknown ? "refusesUnknown" : "refusesCorrectly";
        if (site.refusalOk) return "refusesCorrectly";
        missingByRole[site.role] = (missingByRole[site.role] ?? 0) + 1;
        return "missing";
      }
      const key = positionKey(actual);
      if (includes(site.targets, key)) {
        if (site.imported) conventions.original++;
        return "right";
      }
      if (includes(site.alternates, key)) {
        if (key === positionKey(site.at)) conventions.self++;
        else conventions.binding++;
        return "right";
      }
      if (site.unknown) {
        unknownClaims.push({
          at: show(site.at),
          name: site.name,
          role: site.role,
          reason: site.reason,
          actual: show(actual),
        });
        return "claimsUnknown";
      }
      return site.targets.length ? "wrong" : "claimsNonProject";
    },
    expected: (site) => (site.targets.length ? site.targets.map(show) : site.reason),
    declarations: data.declarations.map((record) => {
      const key = positionKey(record.at);
      const site = sites.get(key);
      return [key, { at: record.at, name: site.name, site, record }];
    }),
    // The engine may answer for the declaration it resolved, such as the
    // original behind an import binding.
    references({ site, record }, key, target) {
      const targetKey = positionKey(target);
      const followed = targetKey !== key && accepted(site, targetKey);
      const base = followed ? records.get(targetKey) : record;
      const baseKey = followed ? targetKey : key;
      const want = new Map(requiredUses(uses, baseKey, base).map((p) => [positionKey(p), p]));
      const optional = new Set([
        key,
        targetKey,
        ...(base?.optional ?? []).map(positionKey),
        // Go-to-definition and find-all-references disagree on some CommonJS
        // uses: listing them is accepted but not required.
        ...(base?.dropped ?? []).map(positionKey),
        ...(unknownByName.get(site.name) ?? []).map(positionKey),
      ]);
      want.delete(key);
      want.delete(targetKey);
      return { want, optional };
    },
    isTarget: ({ site }, key) => accepted(site, key),
    newName: ({ name }) => renamed(name, pick),
    async checkRename({ name, record }, key, next, preview) {
      if (!checkAll && record.rename === "external") return { verdict: "falseSafe", record: { external: true } };
      if (!checkAll && record.rename) return { verdict: "unknown" };
      const expected = expectedEdits(uses, record, name, next);
      const extra = [];
      for (const { start, end, before, after } of preview.edits) {
        if (!expected.delete(editKey(start, end, before, after))) extra.push(show(start));
      }
      const exact = !expected.size && !extra.length;
      if (exact && !checkAll) return { verdict: "exact" };
      const difference = { missing: [...expected.values()].map(show), extra };
      const { verdict, ...detail } = await check(record.at, name, next, preview.edits);
      if (exact && verdict === "equivalent") return { verdict: "exact" };
      if (verdict === "falseSafe") return { verdict, record: { ...difference, ...detail } };
      if (verdict === "equivalent") equivalent.push({ at: show(record.at), name, ...difference });
      return { verdict };
    },
    addedErrors,
  };
  const score = await scoreAnswers(
    model,
    probe,
    {
      right: 0,
      wrong: 0,
      missing: 0,
      refusesCorrectly: 0,
      claimsNonProject: 0,
      refusesUnknown: 0,
      claimsUnknown: 0,
    },
    { exact: 0, equivalent: 0, refused: 0, unavailable: 0, unknown: 0, falseSafe: 0, failed: 0 },
  );
  return { ...score, conventions, missingByRole, equivalent, unknownClaims };
}
