import { positionKey } from "../shared/scorer.mjs";

export function sourceMarks(input, files) {
  const anchors = new Map();
  const assertions = [];
  for (const [i, file] of files.entries()) {
    for (const [line, text] of input.files[file].split("\n").entries()) {
      for (const match of text.matchAll(/\/\*([#@])([a-zA-Z]+)\*\/(?=\S)/g)) {
        const [, kind, label] = match;
        const at = [i, line + 1, match.index + match[0].length + 1];
        if (kind === "@") assertions.push({ label, at, file });
        else {
          if (anchors.has(label)) throw new Error(`Duplicate written Rust target ${label}`);
          anchors.set(label, at);
        }
      }
      const doc = text.indexOf("Record::score)");
      if (doc !== -1 && text.trimStart().startsWith("///")) {
        assertions.push({ label: "score", at: [i, line + 1, doc + "Record::".length + 1], file });
      }
    }
  }
  return { anchors, assertions };
}

export function contradictions(data, { anchors, assertions }) {
  const sites = new Map(data.sites.map((site) => [positionKey(site.at), site]));
  return assertions.flatMap(({ label, at, file }) => {
    let target = anchors.get(label);
    if (label === "leaf") target = [data.files.indexOf("model/src/flat/child.rs"), 1, 1];
    if (!target) throw new Error(`Missing written Rust target ${label}`);
    const site = sites.get(positionKey(at));
    if (site?.targets.some((p) => positionKey(p) === positionKey(target))) return [];
    return [{ label, at, file, target, actual: site?.targets }];
  });
}

/** Independently remove one supported operation at a time, not an arbitrary answer. */
export const BREAKS = {
  "wrong-out-of-line-module": ({ label }) => label === "leaf",
  "wrong-legacy-module": ({ label }) => label === "legacy",
  "ignore-path-attribute": ({ label }) => label === "alternate",
  "forget-pub-reexport": ({ label, file }) => label === "inside" && file.startsWith("app/"),
  "ignore-shadowing": ({ label }) => label === "shadow",
  "field-is-local": ({ label, file }) => label === "field" && file.includes("child.rs"),
  "drop-lifetime-reference": ({ label }) => label === "life",
  "drop-label-reference": ({ label }) => label === "label",
  "skip-deref-method": ({ label, file }) => label === "score" && file.includes("extensions.rs"),
  "skip-operator-dispatch": ({ label }) => label === "addition",
  "ignore-feature-selection": ({ label }) => label === "enabled",
  "forget-integration-target": ({ label, file }) => label === "application" && file.startsWith("app/tests/"),
  "ignore-inline-macro": ({ label }) => label === "choose",
  "drop-async-call": ({ label }) => label === "asynchronous",
  "drop-doc-link": ({ label }, site) => label === "score" && site?.role === "doc-link",
};

export function brokenAnswers(data, marks, predicate) {
  const byPlace = new Map(data.sites.map((site) => [positionKey(site.at), site]));
  const where = marks.assertions.find((assertion) => predicate(assertion, byPlace.get(positionKey(assertion.at))));
  if (!where) throw new Error("Rust mutation did not exercise a marked location");
  return {
    ...data,
    sites: data.sites.map((site) =>
      positionKey(site.at) === positionKey(where.at) ? { ...site, targets: [], alternates: [], unknown: true } : site,
    ),
  };
}
