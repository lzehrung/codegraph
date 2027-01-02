// Verdicts over the scoring core for judges that store the answers of
// answers.mjs: several acceptable targets, unknown where the judge cannot see a
// type or a package, and renames judged by their effect.
import { describePosition, editKey, freshName, positionKey, prepareScore } from "./scorer.mjs";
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
  return [...found, ...(record?.strings ?? []), ...(record?.linked ?? [])];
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

/** Compare every safe preview with the program, including exact compiler edits. */
export async function scoreView(data, probe, check, options = {}) {
  return (await prepareViewScore(data, probe, check, options))();
}

/** Finish the compiler batch after its engine index and scratch tree have been released. */
export async function prepareViewScore(data, probe, check, options = {}) {
  const { renamed = freshLike } = options;
  const show = (p) => describePosition(data.files, p);
  const sites = new Map(data.sites.map((site) => [positionKey(site.at), site]));
  const uses = usesByDeclaration(data.sites);
  // The names that stand for a whole module are uses of no declaration.
  const moduleUses = group(
    data.sites
      .filter((s) => s.module)
      .flatMap((s) => [...s.targets, ...s.alternates].map((p) => [positionKey(p), s.at])),
  );
  const records = new Map(data.declarations.map((record) => [positionKey(record.at), record]));
  // A receiver the compiler cannot type may or may not be a use.
  // A declaration says what it is in its reason.
  const isCaseless = ({ declares, reason, role }) => data.caseless?.includes(declares ? reason : role);
  const spelled = (site) => (isCaseless(site) ? site.name.toLowerCase() : site.name);
  const unknownByName = new Map(
    [...group(data.sites.filter((s) => s.unknown).map((s) => [spelled(s), positionKey(s.at)]))].map(([name, ids]) => [
      name,
      new Set(ids),
    ]),
  );
  const spellings = new Set(data.sites.map((s) => s.name));
  const exported = freshName("CodegraphTruthName", spellings);
  const unexported = freshName("codegraphTruthName", spellings);
  const pick = (name) => (/^\p{Lu}/u.test(name) ? exported : unexported);
  /** @type {{original: number, binding: number, self: number, alias?: number}} */
  const conventions = { original: 0, binding: 0, self: 0 };
  const missingByRole = {};
  const missing = [];
  const unknownClaims = [];

  const accepted = (site, key) =>
    key === positionKey(site.at) || includes(site.targets, key) || (!site.gotoOnly && includes(site.alternates, key));

  const model = {
    judge: {
      ...options,
      check,
      candidates: options.candidates && ((decl, key) => options.candidates(decl, key, uses.get(key) ?? [])),
    },
    files: data.files,
    sites: data.sites,
    definition(site, actual) {
      if (site.tentative) {
        if (!actual) return "refusesUnknown";
        const key = positionKey(actual);
        if (includes(site.targets, key) || includes(site.alternates, key)) {
          return actual.isLikely ? "right" : "certainByLuck";
        }
        return "claimsUnknown";
      }
      if (!actual) {
        if (!site.targets.length) return site.unknown ? "refusesUnknown" : "refusesCorrectly";
        if (site.refusalOk) return "refusesCorrectly";
        missingByRole[site.role] = (missingByRole[site.role] ?? 0) + 1;
        if (options.recordMissing)
          missing.push({ at: show(site.at), name: site.name, role: site.role, expected: site.targets.map(show) });
        return "missing";
      }
      const key = positionKey(actual);
      if (includes(site.targets, key)) {
        if (site.imported) conventions.original++;
        return "right";
      }
      const moduleTarget = site.gotoModule && site.alternates.some(([file]) => file === actual[0]);
      if (site.gotoOnly && (moduleTarget || includes(site.alternates, key))) {
        conventions.alias = (conventions.alias ?? 0) + 1;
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
        ...(moduleUses.get(targetKey) ?? []).map(positionKey),
      ]);
      want.delete(key);
      want.delete(targetKey);
      const unsure = unknownByName.get(spelled(site));
      // A judge that does not see every text, such as the body of a macro, has no site at all there.
      const isUnseen = (id) => !!data.hasUnseen && !sites.has(id);
      const unknown = { has: (id) => isUnseen(id) || !!unsure?.has(id) };
      if (!followed || base) return { want, optional, unknown };
      // No declaration stands there, so it is a whole module. Paths name one as well, and no string is stored.
      return { want, optional, unknown: { has: (id) => !sites.has(id) || unknown.has(id) } };
    },
    isTarget: ({ site }, key) => accepted(site, key),
    newName: ({ name }, suffix) =>
      freshName(
        renamed(name, (bare) => pick(bare) + suffix),
        spellings,
      ),
    inspect({ name, record }, key, next, edits) {
      if (record.rename === "external") return { violation: "external" };
      if (record.rename) return { doubt: `compiler ${record.rename}` };
      const expected = expectedEdits(uses, record, name, next);
      const extra = [];
      for (const { start, end, before, after } of edits) {
        if (!expected.delete(editKey(start, end, before, after))) extra.push(show(start));
      }
      const exact = !expected.size && !extra.length;
      if (exact) return { exact };
      return { exact, difference: { missing: [...expected.values()].map(show), extra } };
    },
  };
  const finish = await prepareScore(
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
      ...(data.sites.some((site) => site.tentative) ? { certainByLuck: 0 } : {}),
    },
    { exact: 0, equivalent: 0, refused: 0, unavailable: 0, unknown: 0, falseSafe: 0, failed: 0 },
  );
  return async () => ({
    ...(await finish()),
    conventions,
    missingByRole,
    unknownClaims,
    ...(options.recordMissing ? { missing } : {}),
  });
}
