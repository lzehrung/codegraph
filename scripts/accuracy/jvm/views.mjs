import path from "node:path";
import { pathToFileURL } from "node:url";

export async function packageNames(dist, sources) {
  const load = (file) => import(pathToFileURL(path.join(dist, file)).href);
  const [{ parseSyntaxTree }, { supportById }, { jvmPackageName }] = await Promise.all([
    load("util/syntax-tree.js"),
    load("languages.js"),
    load("util/jvm-tree.js"),
  ]);
  const names = new Map();
  for (const [file, text] of Object.entries(sources)) {
    const lang = file.endsWith(".kt") ? "kotlin" : "java";
    const { tree, error } = parseSyntaxTree(text, supportById(lang));
    if (!tree) throw new Error(`Cannot read package of ${file}: ${error}`);
    const name = jvmPackageName(tree, lang);
    names.set(file, name?.replaceAll("`", "") ?? "");
  }
  return names;
}

// A hidden source set represents an external dependency. It cannot depend on
// the project that uses it, or take away just some files of a JVM package.
export function hiddenPackages({ files, sites }, packages) {
  const names = files.map((file) => packages.get(file));
  const members = new Map();
  const needs = new Map();
  for (const [at, name] of names.entries()) {
    if (name === undefined) throw new Error(`Missing package for ${files[at]}`);
    if (!members.has(name)) {
      members.set(name, []);
      needs.set(name, new Set());
    }
    members.get(name).push(at);
  }
  for (const { at, role, targets } of sites) {
    if (role === "decl") continue;
    const deps = needs.get(names[at[0]]);
    for (const [file] of targets) deps.add(names[file]);
  }
  const unique = new Map();
  for (const name of members.keys()) {
    const closed = new Set([name]);
    const hidden = new Set();
    for (const each of closed) {
      for (const next of needs.get(each)) closed.add(next);
      for (const file of members.get(each)) hidden.add(file);
    }
    // Keep the same minimum visible portion as the other package views.
    if (hidden.size <= files.length * 0.7) unique.set([...hidden].sort((a, b) => a - b).join(), hidden);
  }
  return [...unique.values()].sort((a, b) => a.size - b.size);
}

export function visibleAnswers(data, hidden) {
  const kept = ({ at }) => !hidden.has(at[0]);
  // Keep the targets: pointing at a visible namesake of a hidden target is wrong.
  return { ...data, sites: data.sites.filter(kept), declarations: data.declarations.filter(kept) };
}
