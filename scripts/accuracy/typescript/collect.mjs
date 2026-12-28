// Turns the compiler's verdicts for one project into an answer document.
import ts from "typescript";
import { positionKey } from "../shared/scorer.mjs";
import { usesByDeclaration } from "../shared/answers.mjs";
import { createJudge, SOURCE_FILE } from "./judge.mjs";

const keyed = (positions) => new Map(positions.map((p) => [positionKey(p), p]));

/** `texts` maps project-relative paths to text. Files that do not parse are left out. */
export function collect(id, options, texts) {
  let judge = createJudge(id, options, texts);
  try {
    const broken = judge.brokenFiles();
    if (broken.length) {
      const kept = new Map([...texts].filter(([file]) => !broken.includes(file)));
      judge.dispose();
      judge = createJudge(id, options, kept);
      texts = kept;
    }
    if (!judge.sources.length) return { excluded: "no file parses", broken };
    const files = [...texts.keys()].sort();
    const indices = new Map(files.map((file, i) => [file, i]));
    const at = ([file, line, column]) => [indices.get(file), line, column];
    const diagnostics = {};
    for (const { code } of judge.diagnostics(judge.sources)) diagnostics[code] = (diagnostics[code] ?? 0) + 1;

    const sites = [];
    const declared = [];
    for (const file of judge.sources) {
      const source = judge.sourceFile(file);
      for (const node of judge.identifiers(file)) {
        const offset = node.getStart(source);
        const verdict = judge.verdict(node);
        const site = {
          at: at(judge.position(file, offset)),
          name: node.getText(source),
          role: verdict.role,
          targets: verdict.targets.map(at),
          alternates: verdict.alternates.map(at),
          reason: verdict.reason,
          unknown: verdict.unknown,
          imported: verdict.imported,
          refusalOk: verdict.refusalOk,
          declares: verdict.declares,
        };
        sites.push(site);
        if (verdict.declares) declared.push({ site, file, offset, node });
      }
    }

    const declarations = declarationAnswers(judge, declared, usesByDeclaration(sites), sites, at);
    const sourceFiles = files.filter((file) => SOURCE_FILE.test(file)).length;
    return { tools: { typescript: ts.version }, files, sites, declarations, diagnostics, sourceFiles, broken };
  } finally {
    judge.dispose();
  }
}

// The language service's reference list and rename for every declared name,
// stored as differences from what the site table already implies.
function declarationAnswers(judge, declared, uses, sites, at) {
  const wholes = new Set(judge.wholes().map((file) => positionKey(at([file, 1, 1]))));
  const identifierAt = new Set(sites.map((site) => positionKey(site.at)));
  return declared.map(({ site, file, offset, node }) => {
    const own = positionKey(site.at);
    const located = judge.references(file, offset).map((ref) => ({
      ...ref,
      p: at(judge.position(ref.file, ref.offset)),
    }));
    const listed = keyed(located.map((ref) => ref.p));
    listed.delete(own);
    // A string can name the property that `{ name }` takes, and never the variable that it declares.
    const isVariable = ts.isBindingElement(node.parent) && !node.parent.propertyName;
    const isString = (ref) => ref.kind === "string" && !identifierAt.has(positionKey(ref.p));
    const strings = isVariable ? [] : located.filter(isString);
    // The name of a component stands for its file, so every other name of that file is one of its uses. The service does
    // not follow `export { default as Card }`.
    const whole = site.targets.find((target) => wholes.has(positionKey(target)));
    const named = whole ? (uses.get(positionKey(whole)) ?? []) : [];
    const derived = keyed(uses.get(own) ?? []);
    const required = keyed([...derived.values()].filter((p) => listed.has(positionKey(p))));
    for (const ref of strings) required.set(positionKey(ref.p), ref.p);
    const record = {
      at: site.at,
      optional: [...keyed([...listed.values(), ...named])].filter(([key]) => !required.has(key)).map(([, p]) => p),
      strings: strings.map((ref) => ref.p),
      dropped: [...derived].filter(([key]) => !listed.has(key)).map(([, p]) => p),
    };

    const rename = judge.rename(file, offset);
    if (rename.refused) return { ...record, rename: "refused" };
    if (rename.external) return { ...record, rename: "external" };
    if (rename.failed || judge.hasUnseenBase(node)) return { ...record, rename: "unknown" };
    const edits = new Map(
      rename.locations.map((edit) => {
        const p = at(judge.position(edit.file, edit.offset));
        return [positionKey(p), [p, edit.prefix, edit.suffix]];
      }),
    );
    const base = keyed([site.at, ...required.values(), ...record.optional]);
    record.renameAdded = [...edits]
      .filter(([key, [, prefix, suffix]]) => !base.has(key) || prefix || suffix)
      .map(([, edit]) => edit);
    record.renameDropped = [...base].filter(([key]) => !edits.has(key)).map(([, p]) => p);
    return record;
  });
}
