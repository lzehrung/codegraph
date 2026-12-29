import { positionKey } from "../shared/scorer.mjs";

const marker =
  /\/\*(def|at|use|alt|why|unknown)(?::([\w,-]+))?\*\/(?=(?:\s|\/\*[^*]*\*\/)*(@?[\p{ID_Start}_][\p{ID_Continue}]*))/dgu;
const doc = /cref="([^"]+)"\s*\/?>\s*<!-- cref:([\w,-]+):([\w]+) -->/dg;

export function annotations(sources) {
  const places = new Map();
  const assertions = [];
  for (const [file, { text }] of sources.entries()) {
    const place = (offset) => {
      const lines = text.slice(0, offset).split("\n");
      return [file, lines.length, lines.at(-1).length + 1];
    };
    for (const match of text.matchAll(marker)) {
      const [, kind, label, name] = match;
      const at = place(match.indices[3][0]);
      if (kind === "def" || kind === "at") {
        if (places.has(label)) throw new Error(`Duplicate C# marker ${label}`);
        places.set(label, { at, name });
      }
      if (kind !== "at") assertions.push({ kind, label, name, at });
    }
    for (const match of text.matchAll(doc)) {
      const [, cref, label, name] = match;
      const offset = cref.indexOf(name);
      if (offset < 0) throw new Error(`No ${name} in cref ${cref}`);
      assertions.push({ kind: "cref", label, name, at: place(match.indices[1][0] + offset) });
    }
  }
  return { places, assertions };
}

export function contradictions(sites, marks) {
  const table = new Map(sites.map((site) => [positionKey(site.at), site]));
  const failures = [];
  for (const { kind, label, name, at } of marks.assertions) {
    const key = positionKey(at);
    const site = table.get(key);
    const targets = site?.targets.map(positionKey) ?? [];
    const all = [
      ...targets,
      ...(site?.alternates ?? []).map(positionKey),
      ...(site?.optionalTargets ?? []).map(positionKey),
    ];
    const wanted = ["use", "alt", "cref"].includes(kind)
      ? label.split(",").map((id) => positionKey(marks.places.get(id).at))
      : [];
    let holds = site?.name === name.replace(/^@/, "");
    if (kind === "def") holds &&= site?.role === "decl" && targets.includes(key);
    if (kind === "use" || kind === "cref")
      holds &&= targets.length === wanted.length && wanted.every((target) => targets.includes(target));
    if (kind === "cref") holds &&= site?.role === "cref";
    if (kind === "alt") holds &&= wanted.every((target) => all.includes(target));
    if (kind === "why") holds &&= site?.reason === label;
    if (kind === "unknown") holds &&= Boolean(site?.unknown);
    if (!holds) failures.push({ kind, label, at, name, site });
  }
  return failures;
}

export function renameCases(marks) {
  const { places } = marks;
  function offer(result, why, target, next, edited, wrongText) {
    const { at, name } = places.get(target);
    const edits = edited.map((id) => {
      const { at: start, name: before } = places.get(id);
      return { start, end: [start[0], start[1], start[2] + before.length], before: wrongText ?? before, after: next };
    });
    return { result, why, request: { at, name, next, edits } };
  }
  return [
    offer("equivalent", null, "fee", "Title", ["fee", "feeUse"]),
    offer("falseSafe", "new-diagnostic", "fee", "Title", ["fee"]),
    offer("falseSafe", "changed-binding", "fee", "Price", ["fee", "feeUse"]),
    offer("falseSafe", "changed-contract", "other", "Price", ["other"]),
    offer("falseSafe", "new-diagnostic", "alone", "RenameSample", ["alone"]),
    offer("falseSafe", "invalid-edit", "alone", "Single", ["alone"], "bogus"),
    offer("equivalent", null, "before", "Prior", ["before", "beforeUse"]),
  ];
}
