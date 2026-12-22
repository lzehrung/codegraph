import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

// A module-customization hook for documentation programs. A program imports the published package names, and this
// hook points them at the built packages of this checkout, so the program runs the same build as the CLI examples.
// The longest package name comes first, because `@lzehrung/codegraph` is a prefix of `@lzehrung/codegraph-core`.
const PACKAGES = [
  ["@lzehrung/codegraph-core", ["packages", "codegraph-core"]],
  ["@lzehrung/codegraph", []],
];
let roots;

export function initialize({ root }) {
  roots = PACKAGES.map(([name, location]) => {
    const directory = path.join(root, ...location);
    const { exports } = JSON.parse(fs.readFileSync(path.join(directory, "package.json"), "utf8"));
    return { name, directory, exports };
  });
}

export function resolve(specifier, context, nextResolve) {
  const owner = roots.find(({ name }) => specifier === name || specifier.startsWith(`${name}/`));
  if (!owner) return nextResolve(specifier, context);
  const entry = `.${specifier.slice(owner.name.length)}`;
  const target = owner.exports[entry]?.import;
  if (!target) throw new Error(`The package ${owner.name} has no export ${entry}.`);
  return nextResolve(pathToFileURL(path.join(owner.directory, target)).href, context);
}
