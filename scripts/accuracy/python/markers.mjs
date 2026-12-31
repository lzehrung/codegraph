// Reads what a case project says about itself. Comments mark declarations and what the names on a line refer to, with
// the markers of tests/edge-corpus. They are written by hand, so they also judge the judge.
import { positionKey } from "../shared/scorer.mjs";

const MARKER = /@(def|goto|ref|not-ref)\s+([\w./-]+)(?:=:?([@$]*\w+[?!]?))?/g;

/** `[{ kind, id, name, file, line }]`. A comment on a line of its own marks the next line. */
export function markersOf(files, texts) {
  return files.flatMap((file, index) =>
    texts
      .get(file)
      .split("\n")
      .flatMap((text, i) => {
        const start = text.indexOf("# @") < 0 ? text.length : text.indexOf("# @");
        const line = text.slice(0, start).trim() ? i + 1 : i + 2;
        return [...text.slice(start).matchAll(MARKER)].map(([, kind, id, name = id]) => ({
          kind,
          id,
          name,
          file: index,
          line,
        }));
      }),
  );
}

/** The position of each marked declaration. The path of a file stands for its module. */
export function markedDeclarations(data, markers) {
  const found = new Map(data.files.map((file, i) => [file, [i, 1, 1]]));
  for (const { kind, id, name, file, line } of markers) {
    if (kind !== "def") continue;
    const sites = data.sites.filter((s) => s.at[0] === file && s.at[1] === line && s.name === name && s.declares);
    if (sites.length !== 1 || found.has(id))
      throw new Error(`${data.files[file]}:${line}: @def ${id} is not one name.`);
    found.set(id, sites[0].at);
  }
  return found;
}

/** Every marker that the answers contradict, as text. `@goto` names all the targets of a name. */
export function contradictions(data, texts) {
  const markers = markersOf(data.files, texts);
  const declared = markedDeclarations(data, markers);
  const failures = [];
  const gotos = Map.groupBy(
    markers.filter(({ kind }) => kind === "goto"),
    ({ file, line, name }) => `${file}:${line}:${name}`,
  );
  const where = ({ file, line }) => `${data.files[file]}:${line}`;
  const position = (marker) => {
    const at = declared.get(marker.id);
    if (!at) throw new Error(`${where(marker)}: nothing defines ${marker.id}.`);
    return positionKey(at);
  };
  for (const group of gotos.values()) {
    const [{ file, line, name }] = group;
    const want = new Set(group.filter(({ id }) => id !== "not_found").map(position));
    const uses = ({ declares, role }) => !declares || role === "module";
    const sites = data.sites.filter((s) => s.at[0] === file && s.at[1] === line && s.name === name && uses(s));
    if (!sites.length) failures.push(`${where(group[0])}: no name ${name}`);
    for (const site of sites) {
      const got = new Set(site.targets.map(positionKey));
      if (want.size !== got.size || [...want].some((key) => !got.has(key))) {
        failures.push(`${where(group[0])}: ${name} means ${[...got]}, marked ${[...want]}`);
      }
    }
  }
  for (const marker of markers.filter(({ kind }) => kind === "ref" || kind === "not-ref")) {
    const key = position(marker);
    const refers = data.sites.some(
      (site) =>
        site.at[0] === marker.file &&
        site.at[1] === marker.line &&
        positionKey(site.at) !== key &&
        [...site.targets, ...site.alternates].some((target) => positionKey(target) === key),
    );
    if (refers !== (marker.kind === "ref")) failures.push(`${where(marker)}: @${marker.kind} ${marker.id}`);
  }
  return { failures, checked: markers.length };
}
