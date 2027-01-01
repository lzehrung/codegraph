import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundle, isModule, modulesVersion, unrenameSelectors } from "./modules.mjs";
import { checkRenames, coordinates } from "./renames.mjs";

const root = "/work/project";
const bench = "/work/bundle";
const key = (at) => at.join(":");
const isSass = (file) => file.endsWith(".scss");
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const filesOf = (files) => Object.keys(files).sort();
const cwdName = (uri) => {
  if (!uri?.startsWith("file:")) return undefined;
  const file = path.relative(root, fileURLToPath(uri));
  return file.startsWith("../") ? undefined : file;
};

function install(project) {
  for (const [file, text] of Object.entries({ ...project.support, ...project.files })) {
    if (!file.split("/").every((part) => /^[\w+@.-]+$/.test(part) && part !== "." && part !== ".."))
      throw new Error(`Invalid SCSS source path ${file}`);
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

async function collect(project, canonical = new Map()) {
  install(project);
  try {
    const { files } = project;
    const table = filesOf(files);
    const indices = new Map(table.map((file, i) => [file, i]));
    const lines = table.map((file) => coordinates(files[file]));
    const request = {
      files: table.filter(isSass),
      roots: [...new Set([...project.roots, ...table.filter((file) => isSass(file) && isModule(file))])],
      paths: project.paths,
    };
    let { events, errors, css } = JSON.parse(
      execFileSync("/opt/scss-judge", [], {
        cwd: root,
        input: `${JSON.stringify(request)}\n`,
        maxBuffer: 64 * 1024 * 1024,
        encoding: "utf8",
        windowsHide: true,
      }),
    );
    const selected = (span, strip = false) => {
      const [uri, offset, end, text] = span;
      const i = indices.get(cwdName(uri));
      if (i === undefined || !text || files[table[i]].slice(offset, end) !== text) return undefined;
      const skip = strip && /^[%.#]/.test(text) ? 1 : 0;
      const [line, column] = lines[i].at(offset + skip);
      const name = text.slice(skip);
      return { at: [i, line, column], name };
    };
    const emitted = [];
    const compositions = [];
    const written = new Set(events.filter(([role]) => role === "class").map(([, span]) => JSON.stringify(span)));
    for (const [role, span, owner, entry] of events) {
      if (!entry || !isModule(entry)) continue;
      if (role === "emitted-class" && written.has(JSON.stringify(span))) {
        emitted.push([entry, [span[0], span[1] + 1, span[2], span[3].slice(1)]]);
      } else if (role === "emitted-compose" && written.has(JSON.stringify(owner))) {
        compositions.push([entry, owner[3].slice(1), span]);
      }
    }
    const bundled = await bundle(files, css, emitted, compositions, root, bench, canonical);
    const merged = new Map();
    for (const [role, source, target, state] of [...events, ...bundled.events]) {
      if (role === "emitted-class" || role === "emitted-compose") continue;
      const selector = ["class", "id", "placeholder", "extend"].includes(role);
      const site = selected(source, selector);
      if (!site) continue;
      const id = key(site.at);
      let entry = merged.get(id);
      if (!entry) merged.set(id, (entry = { ...site, role, targets: new Map(), outside: false, module: false }));
      if (entry.role === "css-export" && role !== "css-export") continue;
      if (role === "css-export" && entry.role !== role) {
        entry.role = role;
        entry.targets.clear();
      }
      if (role === "argument" || role === "configuration") entry.role = role;
      if (target) {
        const dest = selected(target, selector);
        if (dest) entry.targets.set(key(dest.at), dest.at);
        else if (!indices.has(cwdName(target[0]))) entry.outside = true;
      } else if (state) {
        const module = role === "include" ? indices.get(cwdName(state)) : undefined;
        if (module !== undefined) {
          const dest = [module, 1, 1];
          entry.targets.set(key(dest), dest);
          entry.module = true;
        } else entry.outside = true;
      }
    }
    const sites = [],
      declarations = [],
      disagreements = [];
    const positions = new Set([...merged.keys()]);
    for (const { at, name, role, targets, outside, module } of merged.values()) {
      const found = [...targets.values()].filter((target) => module || positions.has(key(target))).sort(compare);
      const self = found.some((target) => key(target) === key(at));
      const conflict = outside && found.length;
      const unknown = conflict || (!found.length && !outside);
      if (conflict || (role !== "extend" && found.length > 1)) disagreements.push([at, found, outside]);
      const site = { at, name, role, targets: conflict ? [] : found, alternates: [] };
      if (module) Object.assign(site, { module: true, gotoOnly: true, gotoModule: true, alternates: found });
      if (unknown) Object.assign(site, { unknown: true, reason: conflict ? "entrypoints-disagree" : "not-observed" });
      if (self && !module && !unknown) {
        Object.assign(site, { declares: true, reason: role, role: "decl" });
        declarations.push({ at });
      }
      sites.push(site);
    }
    // A site can declare a new variable in one entrypoint and update an
    // earlier declaration in another. Preserve the written use in both views.
    const declarationsAt = new Map(declarations.map((record) => [key(record.at), record]));
    for (const site of sites) {
      if (!site.declares || site.targets.length < 2) continue;
      for (const at of site.targets) {
        const record = declarationsAt.get(key(at));
        if (record && key(at) !== key(site.at)) (record.linked ??= []).push(site.at);
      }
    }
    sites.sort((a, b) => compare(a.at, b.at));
    declarations.sort((a, b) => compare(a.at, b.at));
    disagreements.sort((a, b) => compare(a[0], b[0]));
    errors = Object.fromEntries(
      Object.entries({ ...errors, ...bundled.errors })
        .sort()
        .map(([file, [text, span]]) => [
          file,
          [text.replaceAll(`${root}/`, ""), span && [cwdName(span[0]), ...span.slice(1, 3)]],
        ]),
    );
    const witness =
      project.expected === undefined ? undefined : (css["main.scss"]?.includes(project.expected) ?? false);
    const data = { files: table, sites, declarations, disagreements, errors, relations: [], witness };
    if (!canonical.size) return { data, css: { ...css, ...bundled.css } };
    css = Object.fromEntries(Object.entries(css).map(([file, text]) => [file, unrenameSelectors(text, canonical)]));
    return { data, css: { ...css, ...bundled.css } };
  } finally {
    for (const dir of [root, bench]) fs.rmSync(dir, { recursive: true, force: true });
  }
}

const { action, projects } = JSON.parse(fs.readFileSync("request.json", "utf8"));
const result = [];
for (const project of projects) {
  const before = await collect(project);
  if (action === "answers") result.push(before.data);
  else if (action === "rename") result.push(await checkRenames(project, before, collect));
  else assert.fail(`Unknown SCSS judge action ${action}`);
}
console.log(JSON.stringify({ tools: { versions: `Dart Sass 2.3.0 / PostCSS Modules ${modulesVersion}` }, result }));
