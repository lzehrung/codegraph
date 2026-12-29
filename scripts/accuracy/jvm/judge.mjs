import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { compileJvm, JVM_IMAGE } from "../../maintainer/compile-corpus.mjs";
import { requireRegularInput, textDigest, withTempTree } from "../shared/projects.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const lockText = fs.readFileSync(path.join(HERE, "toolchain.json"), "utf8");
const lock = JSON.parse(lockText);
const filename = ([, artifact, version]) => `${artifact}-${version}.jar`;
const artifacts = new Map(
  Object.values(lock)
    .flat()
    .map((entry) => [filename(entry), entry]),
);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const inside = (entry) => `/work/src/lib/${filename(entry)}`;
const runtime = lock.compiler.filter(([, artifact]) =>
  ["kotlin-stdlib", "annotations", "kotlinx-coroutines-core-jvm"].includes(artifact),
);
const implementation = ["JavaBindings.java", "KotlinBindings.kt", "judge.sh", "judge.mjs", "model.mjs"];
export const tools = { jdk: 21, kotlin: "2.5.0" };
export const judgeSha = () =>
  textDigest(
    JSON.stringify([
      JVM_IMAGE,
      lockText,
      ...implementation.map((file) => fs.readFileSync(path.join(HERE, file), "utf8")),
    ]),
  );

export async function fetchToolchain(directory) {
  fs.mkdirSync(directory, { recursive: true });
  for (const [name, [group, artifact, version, expected]] of artifacts) {
    const file = path.join(directory, name);
    if (fs.existsSync(file)) {
      requireRegularInput(file);
      if (sha256(fs.readFileSync(file)) === expected) continue;
      throw new Error(`Wrong hash for ${name}.`);
    }
    const url = `https://repo.maven.apache.org/maven2/${group.replaceAll(".", "/")}/${artifact}/${version}/${name}`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Download ${name}: HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (sha256(bytes) !== expected) throw new Error(`Wrong hash for ${name}.`);
    fs.writeFileSync(file, bytes, { flag: "wx" });
  }
}

function copyToolchain(directory, destination, entries) {
  fs.mkdirSync(destination);
  for (const [name, entry] of new Map(entries.map((item) => [filename(item), item]))) {
    const file = path.join(directory, name);
    requireRegularInput(file);
    const bytes = fs.readFileSync(file);
    if (sha256(bytes) !== entry[3]) throw new Error(`Wrong hash for ${name}.`);
    fs.writeFileSync(path.join(destination, name), bytes);
  }
}

const projectId = (index) => `p${String(index).padStart(5, "0")}`;

export async function runJudge(directory, mode, projects = []) {
  if (!projects.some(({ overlay }) => overlay)) return runViews(directory, mode, projects);
  if (mode !== "collect") throw new Error("Alternative source views are only supported for attribution.");
  // Ask shared sources in the current JDK view. Ask the replaced source in its
  // own view so its declaration never competes with its replacement.
  const groups = projects.map((project) => {
    if (!project.overlay) return [project];
    const { active, fallback } = project.overlay;
    const { [active]: activeSource, [fallback]: fallbackSource, ...shared } = project.files;
    if (!activeSource || !fallbackSource) throw new Error("A JVM overlay source is missing.");
    return [
      { ...project, files: { ...shared, [active]: activeSource } },
      { ...project, files: { ...shared, [fallback]: fallbackSource }, kotlinOnly: true },
    ];
  });
  const results = await runViews(directory, mode, groups.flat());
  let index = 0;
  return groups.map((group) => {
    const result = results[index++];
    if (group.length === 2) {
      const { fallback } = group[0].overlay;
      const alternate = results[index++];
      result.sites.push(...alternate.sites.filter(({ file }) => file === fallback));
      result.errors.push(...alternate.errors.filter(({ file }) => file === fallback));
    }
    return result;
  });
}

function runViews(directory, mode, projects) {
  return withTempTree(async (root) => {
    const request = path.join(root, "request");
    const libraries = path.join(root, "lib");
    const kotlin =
      mode === "kinds" || projects.some(({ files }) => Object.keys(files).some((file) => file.endsWith(".kt")));
    const analysis = kotlin && mode !== "run" ? lock.analysis : [];
    const compiler = kotlin ? lock.compiler : [];
    const dependencies = projects.map((project) =>
      (project.dependencies ?? []).map((name) => {
        const entry = artifacts.get(name);
        if (!entry) throw new Error(`Unpinned JVM dependency ${name}`);
        return entry;
      }),
    );
    copyToolchain(directory, libraries, [...analysis, ...compiler, ...dependencies.flat()]);
    fs.mkdirSync(request);
    const write = (name, value) => fs.writeFileSync(path.join(request, name), value);
    write("compiler", compiler.map(inside).join(":"));
    write("analysis", analysis.map(inside).join(":"));
    write("runtime", kotlin ? runtime.map(inside).join(":") : "");
    write("mode", mode);
    for (const [index, project] of projects.entries()) {
      const id = projectId(index);
      const files = Object.keys(project.files).sort();
      const folder = path.join(request, id);
      fs.mkdirSync(path.join(folder, "src"), { recursive: true });
      write(`${id}/files`, files.join("\n") + "\n");
      if (project.entry) write(`${id}/entry`, project.entry);
      if (project.common) write(`${id}/common`, project.common.join("\n") + "\n");
      if (project.optIns) write(`${id}/opt-ins`, project.optIns.join("\n") + "\n");
      if (project.moduleName) write(`${id}/module-name`, project.moduleName);
      if (project.kotlinOnly) write(`${id}/kotlin-only`, "");
      if (dependencies[index].length) write(`${id}/dependencies`, dependencies[index].map(inside).join(":"));
      for (const file of files) {
        if (
          !/\.(?:java|kt)$/.test(file) ||
          file.split("/").some((part) => !part || part === "." || part === ".." || /[\\":\r\n\0]/.test(part))
        ) {
          throw new Error(`Invalid JVM source path ${file}`);
        }
        fs.mkdirSync(path.dirname(path.join(folder, "src", file)), { recursive: true });
        write(`${id}/src/${file}`, project.files[file]);
      }
    }
    const output = await compileJvm(request, HERE, libraries);
    if (mode === "kinds")
      return output
        .trim()
        .split("\n")
        .map((line) => line.split("\t"));
    const byId = new Map(
      projects.map((project, index) => [projectId(index), { project, sites: [], errors: [], seen: new Set() }]),
    );
    let current;
    const decode = (b64) => Buffer.from(b64, "base64").toString("utf8");
    for (const line of output.trimEnd().split("\n")) {
      const [tag, ...cols] = line.split("\t");
      if (tag === "J" || tag === "K" || tag === "R") {
        current = byId.get(cols[0]);
        if (!current || current.seen.has(tag)) throw new Error(`Invalid JVM response header ${line}`);
        current.seen.add(tag);
        if (tag === "R") current.printed = cols[1] === "ok" ? decode(cols[2] ?? "") : undefined;
      } else if (tag === "A" && current) {
        const [file, offset, actual, to] = cols;
        (current.counterparts ??= []).push({
          expect: [decode(file), Number(offset)],
          actual: [decode(actual), Number(to)],
        });
      } else if (tag === "S" && current) {
        const [file, offset, name, role, status, target, to, identity, extras] = cols;
        const targets = target ? [[decode(target), Number(to)]] : [];
        for (const extra of extras ? extras.split(";") : []) {
          const [f, pos] = extra.split(":");
          targets.push([decode(f), Number(pos)]);
        }
        current.sites.push({
          file: decode(file),
          offset: Number(offset),
          name: decode(name),
          role,
          status,
          targets,
          identity: decode(identity ?? ""),
        });
      } else if (tag === "E" && current) {
        const [file, offset, code, message] = cols;
        current.errors.push({ file: decode(file), offset: Number(offset), code, message: decode(message) });
      } else throw new Error(`Invalid JVM response line ${line}`);
    }
    return [...byId.values()].map(({ seen, project, ...result }) => {
      if (
        mode === "run"
          ? !seen.has("R")
          : (!project.kotlinOnly && !seen.has("J")) ||
            (Object.keys(project.files).some((file) => file.endsWith(".kt")) && !seen.has("K"))
      ) {
        throw new Error(`Missing JVM response for ${project.id}`);
      }
      return result;
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, directory, ...extra] = process.argv.slice(2);
  if (command !== "fetch" || !directory || extra.length)
    throw new Error("Usage: node scripts/accuracy/jvm/judge.mjs fetch <toolchain-directory>");
  await fetchToolchain(directory);
}
