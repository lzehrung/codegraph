import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { semanticTokens, withZls } from "./lsp.mjs";
import { applyRenames, compileProject, differential } from "./rename.mjs";

const KEY = (at) => at.join(":");
const COMPILERS = { stable: "/opt/zig/zig", development: "/opt/zig-dev/zig", legacy: "/opt/zig-legacy/zig" };
const SERVERS = { legacy: "/opt/zls-legacy/zls", stable: "/opt/zls/zls", development: "/opt/zls-dev/zls" };
const CENSUS = { stable: "/opt/zig-census", development: "/opt/zig-dev-census", legacy: "/opt/zig-legacy-census" };
const primitive = 1,
  identifier = 2,
  builtin = 3,
  importPath = 4,
  string = 5;

export function install(root, files) {
  for (const [file, text] of Object.entries(files)) {
    if (
      !file
        .split("/")
        .every((part) => part && part !== "." && part !== ".." && part !== "build.zig" && /^[\w.+-]+$/.test(part))
    )
      throw new Error(`Invalid Zig input path: ${file}`);
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
}

function census(file, text, index, toolchain, root) {
  const buffer = Buffer.from(text);
  const output = execFileSync(CENSUS[toolchain], {
    input: buffer,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 12 * 1024 * 1024,
  });
  const [status, ...lines] = output.trim().split("\n");
  const [parseErrors, astgenError] = status.split(" ").map(Number);
  const faults = new Set();
  if (parseErrors || astgenError) {
    const checked = spawnSync(COMPILERS[toolchain], ["ast-check", "--color", "off", file], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
    });
    if (checked.error) throw checked.error;
    for (const [error, line] of checked.stderr.matchAll(/^[^\n]+?:(\d+):\d+: error: ([^\n]+)/gm)) {
      // An unused parameter still has an identity. It doesn't justify
      // using the compiler's recovered binding after a real name error.
      if (!/error: (?:unused |pointless |local variable is never mutated)/.test(error)) faults.add(Number(line));
    }
  }
  let row = 1;
  let start = 0;
  let nextLine = buffer.indexOf(10);
  const sites = [];
  const strings = [];
  const generic = [];
  for (const line of lines) {
    const [offset, length, tag, flags] = line.split(" ").map(Number);
    if (tag === 7) generic.push([offset, length]);
    if (tag > string) continue;
    while (nextLine >= 0 && nextLine < offset) {
      row++;
      start = nextLine + 1;
      nextLine = buffer.indexOf(10, start);
    }
    const token = buffer.toString("utf8", offset, offset + length);
    if (tag === string) {
      strings.push(token.slice(1, -1));
      continue;
    }
    const name = token.startsWith('@"') ? token.slice(2, -1) : token;
    const col = buffer.toString("utf8", start, offset).length + 1;
    const member = !!(flags & 1);
    const fieldDeclaration = !!(flags & 2);
    const dependent = member && generic.some(([from, to]) => offset >= from && offset <= to);
    sites.push({
      at: [index, row, col + Number(tag === importPath)],
      name,
      tag,
      member,
      fieldDeclaration,
      token,
      dependent,
    });
  }
  return { sites, strings, parseErrors, faults };
}

function location(result) {
  if (!result) return [];
  return (Array.isArray(result) ? result : [result]).map((link) => {
    const start = (link.targetSelectionRange ?? link.range).start;
    return [fileURLToPath(link.targetUri ?? link.uri), start.line + 1, start.character + 1];
  });
}

function turn(role, mark, query) {
  if (role === "identifier" || !role) return query.member ? "member" : "name";
  if (role === "function" && query.member) return "method";
  return role === "variable" && mark ? "local" : role;
}

const IDENT = String.raw`(?:@"(?:\\.|[^"\\])*"|[\p{ID_Start}_][\p{ID_Continue}_]*)`;
const IMPORT_ALIAS = new RegExp(
  String.raw`\bconst\s+(${IDENT})\s*=\s*(?:@import\(\s*("(?:\\.|[^"\\])*")\s*\)|(${IDENT}))` +
    String.raw`(?:\s*\.\s*(${IDENT}))?\s*;`,
  "dgu",
);

// Only the source binding owns references; these destinations are for navigation.
function addImportAlternates(sites, files, texts) {
  const at = new Map(sites.map((site) => [KEY(site.at), site]));
  const whole = new Map();
  const members = [];
  for (const [file, name] of files.entries()) {
    const text = texts[name];
    const lines = [0, ...Array.from(text.matchAll(/\n/g), ({ index }) => index + 1)];
    function place(offset) {
      let lo = 0;
      let hi = lines.length;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (lines[mid] <= offset) lo = mid;
        else hi = mid;
      }
      return at.get(KEY([file, lo + 1, offset - lines[lo] + 1]));
    }
    for (const { indices } of text.matchAll(IMPORT_ALIAS)) {
      const [, [name], literal, base, member] = indices;
      const binding = place(name);
      if (!binding?.declares) continue;
      if (literal) {
        const imported = place(literal[0] + 1);
        if (imported?.role !== "include" || !imported.targets.length) continue;
        if (!member) whole.set(KEY(binding.at), imported.targets);
      }
      if (member) members.push({ binding, literal, base: base && place(base[0]), original: place(member[0]) });
    }
  }
  const aliases = new Map([...whole].map(([key, targets]) => [key, { targets, module: true }]));
  for (const { binding, literal, base, original } of members) {
    if (!original || original.unknown || original.targets.length !== 1) continue;
    if (literal || whole.has(KEY(base?.targets[0] ?? []))) {
      aliases.set(KEY(binding.at), { targets: original.targets, module: false });
    }
  }
  for (const site of sites) {
    if (site.targets.length !== 1) continue;
    const alias = aliases.get(KEY(site.targets[0]));
    if (!alias) continue;
    Object.assign(site, { gotoOnly: true, gotoModule: alias.module, alternates: alias.targets });
  }
}

async function collect(project, root, config) {
  const files = Object.keys(project.files).sort();
  const byPath = new Map(files.map((file, i) => [path.join(root, file), i]));
  const input = files.map((file, i) => census(file, project.files[file], i, project.toolchain, root));
  const candidates = new Map(input.flatMap(({ sites }) => sites.map((site) => [KEY(site.at), site])));
  const declarations = new Set();
  const answers = new Map();
  const disagreements = [];
  const errors = {};
  for (const [i, { parseErrors, faults }] of input.entries()) {
    if (parseErrors || faults.size) errors[files[i]] = { parseErrors, lines: [...faults] };
  }
  await withZls(SERVERS[project.toolchain] ?? SERVERS.stable, root, config, async (request, notify, legend) => {
    // Each document is current and each request batch has a bounded number of
    // live scopes, even when a project has tens of thousands of names.
    for (const [i, file] of files.entries()) {
      const { sites, parseErrors, faults } = input[i];
      if (parseErrors) continue;
      const uri = pathToFileURL(path.join(root, file)).href;
      const textDocument = { uri };
      notify("textDocument/didOpen", {
        textDocument: { uri, languageId: "zig", text: project.files[file], version: 1 },
      });
      const semantic = semanticTokens(
        (await request("textDocument/semanticTokens/full", { textDocument }))?.data,
        legend,
      );
      for (const site of sites) {
        const hint =
          semantic.get(KEY(site.at.slice(1))) ??
          (site.token.startsWith('@"') && semantic.get(`${site.at[1]}:${site.at[2] + 2}`));
        site.role = turn(hint?.kind, hint?.declares, site);
        if ((hint?.declares || site.fieldDeclaration) && site.tag === identifier && !faults.has(site.at[1]))
          declarations.add(KEY(site.at));
      }
      const probes = sites.filter(
        ({ tag, at, dependent }) =>
          tag === identifier && !dependent && !faults.has(at[1]) && !declarations.has(KEY(at)),
      );
      for (let off = 0; off < probes.length; off += 32) {
        await Promise.all(
          probes.slice(off, off + 32).map(async (site) => {
            const [, line, col] = site.at;
            const shift = site.token.startsWith('@"') ? 2 : 0;
            const result = await request("textDocument/declaration", {
              textDocument,
              position: { line: line - 1, character: col - 1 + shift },
            });
            answers.set(KEY(site.at), location(result));
          }),
        );
      }
      notify("textDocument/didClose", { textDocument });
    }
  });
  const validTargets = new Map();
  for (const [key, links] of answers) {
    const source = candidates.get(key);
    const targets = [];
    let outside = false;
    for (const [file, line, col] of links) {
      const index = byPath.get(file);
      if (index === undefined) {
        if (file.startsWith("/opt/zig") || fs.existsSync(file)) outside = true;
        continue;
      }
      if (input[index].parseErrors || input[index].faults.has(line)) continue;
      const target = [index, line, col];
      const written = candidates.get(KEY(target)) ?? candidates.get(KEY([index, line, col - 2]));
      if (written?.tag !== identifier || written.name !== source.name) continue;
      targets.push(written.at);
      declarations.add(KEY(written.at));
    }
    const unique = [...new Map(targets.map((target) => [KEY(target), target])).values()];
    validTargets.set(key, { targets: unique, outside });
  }
  const sites = [];
  const bindingDeclarations = [];
  for (const [i, census] of input.entries())
    for (const { at, name, tag, member, role, token, dependent } of census.sites) {
      const key = KEY(at);
      const builtIn = tag === primitive || tag === builtin;
      const site = { at, name, role: role ?? (member ? "member" : "name"), targets: [], alternates: [] };
      if (tag === importPath) {
        site.name = token.slice(1, -1);
        site.role = "include";
        site.module = true;
        const file = path.resolve(root, path.dirname(files[i]), site.name);
        const index = byPath.get(file);
        if (index !== undefined) site.targets = [[index, 1, 1]];
        else if (!["std", "builtin"].includes(site.name))
          Object.assign(site, { unknown: true, reason: "unresolved-import" });
      } else if (builtIn) {
        site.role = "builtin";
      } else if (census.parseErrors || census.faults.has(at[1])) {
        Object.assign(site, { unknown: true, reason: "compiler-error" });
      } else if (declarations.has(key)) {
        Object.assign(site, { role: "decl", reason: site.role, targets: [at], declares: true });
        bindingDeclarations.push({ at });
      } else if (dependent) {
        Object.assign(site, { unknown: true, reason: "anytype-receiver-context" });
      } else {
        const { targets = [], outside } = validTargets.get(key) ?? {};
        if (targets.length === 1 && !outside) site.targets = targets;
        else if (targets.length || !outside) {
          const ambiguous = !!targets.length || outside;
          const unresolved = member ? "unresolved-member" : "unresolved-name";
          Object.assign(site, { unknown: true, reason: ambiguous ? "ambiguous-type" : unresolved });
          if (ambiguous) disagreements.push([at, targets]);
        }
      }
      sites.push(site);
    }
  addImportAlternates(sites, files, project.files);
  return {
    files,
    sites,
    declarations: bindingDeclarations,
    errors,
    disagreements,
    relations: [],
    strings: [...new Set(input.flatMap((row) => row.strings))].sort(),
  };
}

const { action, projects, before } = JSON.parse(fs.readFileSync("request.json", "utf8"));
const version = (tool) => execFileSync(tool, ["version"], { encoding: "utf8", windowsHide: true }).trim();
const tools = { versions: [...Object.values(COMPILERS), ...Object.values(SERVERS)].map(version).join(" / ") };
const result = [];
for (const [i, project] of projects.entries()) {
  const scratch = fs.mkdtempSync("/work/zig-");
  const root = path.join(scratch, "src");
  const config = path.join(scratch, "zls.json");
  const zig = COMPILERS[project.toolchain];
  if (!zig) throw new Error(`Unknown Zig toolchain: ${project.toolchain}`);
  fs.writeFileSync(
    config,
    JSON.stringify({
      zig_exe_path: zig,
      zig_lib_path: path.join(path.dirname(zig), "lib"),
      global_cache_path: "/work/zls-cache",
      enable_build_on_save: false,
      prefer_ast_check_as_child_process: false,
    }),
  );
  install(root, { ...project.files, ...project.support });
  try {
    if (action === "answers") {
      const data = await collect(project, root, config);
      if (project.run) {
        const checked = compileProject(project, root, zig, true);
        if (checked.length) data.errors.program = checked;
        data.compiler = differential(project, root, zig, data);
        for (const dispute of data.compiler.disagreements) data.disagreements.push(dispute);
      }
      result.push(data);
    } else if (action === "rename") {
      const data = before?.[i] ?? (await collect(project, root, config));
      result.push(
        await applyRenames(project, root, zig, data, (files) => collect({ ...project, files }, root, config)),
      );
    } else throw new Error(`Unknown Zig judge action: ${action}`);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
console.log(JSON.stringify({ tools, result }));
