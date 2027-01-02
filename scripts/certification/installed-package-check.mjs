#!/usr/bin/env node
/**
 * Packs this checkout, installs the tarballs with npm into an empty folder outside it, and asks questions as a user does.
 * The tests of a checkout cannot see what only the installed package does: npm loads the native addon another way there.
 * Needs `npm run build` first. npm takes the other dependencies from its registry.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { packNpmPackage } from "./assemble-release-candidates-lib.mjs";
import {
  createInstallDirectory,
  currentNativeTargetSuffix,
  installPackages,
  runPackageCommand,
} from "./package-smoke-lib.mjs";

const checkout = fileURLToPath(new URL("../../", import.meta.url));

/** One small file for each language: where a use stands, where its declaration does, and the other way round. */
const QUESTIONS = [
  {
    language: "go",
    file: "a.go",
    text: "package m\n\nfunc Run() int { return 1 }\n\nfunc Go() int { return Run() }\n",
    declared: "3:6",
    used: "5:24",
  },
  {
    language: "php",
    file: "a.php",
    text: "<?php\nfunction run() { return 1; }\necho run();\n",
    declared: "2:10",
    used: "3:6",
  },
  {
    language: "python",
    file: "a.py",
    text: "def run():\n    return 1\n\n\nprint(run())\n",
    declared: "1:5",
    used: "5:7",
  },
  {
    language: "ts",
    file: "a.ts",
    text: "export function hit() { return 1; }\nhit();\n",
    declared: "1:17",
    used: "2:1",
  },
  {
    language: "java",
    file: "Box.java",
    text: "class Box { int hit() { return 1; } int go() { return hit(); } }\n",
    declared: "1:17",
    used: "1:55",
  },
  {
    language: "kotlin",
    file: "Cup.kt",
    text: "class Cup {\n    fun pour(): Int = 1\n    fun go(): Int = pour()\n}\n",
    declared: "2:9",
    used: "3:21",
  },
  {
    language: "csharp",
    file: "Lid.cs",
    text: "class Lid { int Hit() => 1; int Go() => Hit(); }\n",
    declared: "1:17",
    used: "1:41",
  },
  {
    language: "rust",
    file: "main.rs",
    text: "fn run() -> u8 { 1 }\nfn main() { run(); }\n",
    declared: "1:4",
    used: "2:13",
  },
  { language: "ruby", file: "a.rb", text: "def walk\n  1\nend\nwalk\n", declared: "1:5", used: "4:1" },
  {
    language: "c",
    file: "pump.c",
    text: "int pump(void) { return 1; }\nint main(void) { return pump(); }\n",
    declared: "1:5",
    used: "2:25",
  },
  {
    language: "cpp",
    file: "Jar.cpp",
    text: "struct Jar {\n  int seal() { return 1; }\n  int shut() { return seal(); }\n};\n",
    declared: "2:7",
    used: "3:23",
  },
  {
    language: "zig",
    file: "a.zig",
    text: "fn spin() u8 {\n    return 1;\n}\npub fn turn() u8 {\n    return spin();\n}\n",
    declared: "1:4",
    used: "5:12",
  },
  {
    language: "terraform",
    file: "a.tf",
    text: 'variable "size" {}\n\noutput "area" {\n  value = var.size\n}\n',
    declared: "1:11",
    used: "4:15",
  },
  {
    language: "sql",
    file: "a.sql",
    text: "CREATE TABLE crate (id int);\nSELECT id FROM crate;\n",
    declared: "1:14",
    used: "2:16",
  },
  { language: "scss", file: "a.scss", text: "$ink: red;\n.a { color: $ink; }\n", declared: "1:1", used: "2:13" },
];

/** The other languages with Rust rules, which `doctor` and the library only have to read. */
const OTHER_FILES = {
  css: ["f.css", ".a { color: red; }\n"],
  less: ["g.less", "@ink: red;\n"],
  js: ["b.js", "export const one = 1;\n"],
  tsx: ["c.tsx", "export const Two = () => <b />;\n"],
  vue: ["d.vue", '<script setup lang="ts">\nconst three = 3;\n</script>\n'],
  svelte: ["e.svelte", "<script>\n  const four = 4;\n</script>\n"],
  "terraform-values": ["a.tfvars", "depth = 2\n"],
};
const MANIFESTS = { "go.mod": "module m\n", "Cargo.toml": '[package]\nname = "m"\nversion = "0.1.0"\n' };

/** Asks the library the same questions, and names every native addon that the process has mapped. */
const LIBRARY_PROBE = `
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as codegraph from "@lzehrung/codegraph-core";

const [root, questions] = [process.argv[2], JSON.parse(process.argv[3])];
const report = { timings: {} };
const index = await codegraph.buildProjectIndex(root, { cache: "off", logLevel: "silent", report });
const answers = [];
for (const { file, used } of questions) {
  const [line, column] = used.split(":").map(Number);
  const at = { file: path.join(root, file), line, column };
  answers.push({ goto: await codegraph.goToDefinition(index, at), refs: await codegraph.findReferences(index, at) });
}
console.log(
  JSON.stringify({
    library: fileURLToPath(import.meta.resolve("@lzehrung/codegraph-core")),
    addons: process.report.getReport().sharedObjects.filter((file) => file.endsWith(".node")),
    families: report.engine?.families,
    answers,
  }),
);
`;

function run(description, command, args, options) {
  const result = runPackageCommand(command, args, options);
  if (result.exitCode !== 0 || result.error) {
    const cause = [result.error, result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n");
    throw new Error(`${description} failed (exit ${result.exitCode}): ${cause}`);
  }
  return result.rawStdout;
}

/** The families of the languages that the built checkout gives Rust rules, as reports name them. */
async function familiesWithRustRules() {
  const built = (file) => import(pathToFileURL(path.join(checkout, "dist", file)).href);
  const [{ LANGUAGE_SUPPORTS }, { dependencyFamilyOfLanguage }] = await Promise.all([
    built("languages.js"),
    built("languages/families.js"),
  ]);
  const ported = LANGUAGE_SUPPORTS.filter((language) => language.rustEngineManifests).map(({ id }) => id);
  const sampled = [...QUESTIONS.map((question) => question.language), ...Object.keys(OTHER_FILES)];
  const missing = ported.filter((id) => !sampled.includes(id));
  if (missing.length) throw new Error(`This check has no file for these languages with Rust rules: ${missing}.`);
  const unported = sampled.filter((id) => !ported.includes(id));
  if (unported.length) throw new Error(`The build has no Rust rules for these languages of this check: ${unported}.`);
  return new Set(ported.map(dependencyFamilyOfLanguage));
}

function packCheckout(directory) {
  const suffix = currentNativeTargetSuffix();
  const nativeRoot = path.join(checkout, "packages", "codegraph-native");
  const unbuilt = [
    path.join(nativeRoot, `index.${suffix}.node`),
    path.join(checkout, "dist", "bin", "cli.js"),
    path.join(checkout, "packages", "codegraph-core", "dist", "index.js"),
  ].find((file) => !fs.existsSync(file));
  if (unbuilt) throw new Error(`Missing ${unbuilt}. Run \`npm run build\` first.`);
  run("Creating the platform package folders", "npm", ["run", "native:create-npm-dirs"], { cwd: checkout });
  run("Staging the platform package", process.execPath, [path.join(checkout, "scripts", "stage-native-package.mjs")], {
    cwd: checkout,
  });
  const folders = [path.join(nativeRoot, "npm", suffix), nativeRoot, path.join(checkout, "packages", "codegraph-core")];
  return [...folders, checkout].map((folder) => ({ file: packNpmPackage(folder, directory).filename }));
}

/** What a user's shell has: nothing that points at the checkout or chooses an engine. */
function userEnvironment(installDirectory) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(CODEGRAPH_|NODE_PATH$|NODE_OPTIONS$)/i.test(name)),
  );
  // Windows loads a copy of the addon from here, so it stays inside the installation as well.
  if (process.platform === "win32") env.LOCALAPPDATA = path.join(installDirectory, "appdata");
  return env;
}

function assertInstalled(installDirectory, file, what) {
  const relative = path.relative(installDirectory, fs.realpathSync.native(file));
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`${what} comes from outside the installed package: ${file}`);
  }
}

function assertReadWithRust(who, engine, expected) {
  if (engine?.error) throw new Error(`${who} cannot read the project: ${engine.error}`);
  const wrong = [...expected].flatMap((family) => {
    const row = engine?.families?.[family];
    if (row?.engine === "rust") return [];
    const reason = row?.reason ?? row?.fallback?.reason ?? "not reported";
    return [`${family} with ${row?.engine ?? "no engine"} (${reason})`];
  });
  if (wrong.length) {
    throw new Error(`${who} does not use the Rust engine, but reads ${wrong.join(", ")}. The addon did not load.`);
  }
}

const place = ({ range }) => `${range.start.line}:${range.start.column}`;

function assertAnswers(who, { file, declared, used }, goto, refs) {
  const found = goto.status === "ok" ? place(goto.definition) : `${goto.status} (${goto.reason})`;
  if (found !== declared) throw new Error(`${who}: goto ${file}:${used} answers ${found}, expected ${declared}.`);
  const uses = (refs.references ?? []).map(place).sort();
  const expected = [declared, used].sort();
  const state = refs.referenceCoverage?.state ?? refs.status;
  if (String(uses) !== String(expected) || state !== "complete") {
    throw new Error(`${who}: refs ${file}:${used} answers ${state} [${uses}], expected complete [${expected}].`);
  }
}

async function check(installDirectory, packDirectory) {
  const families = await familiesWithRustRules();
  await installPackages({
    entries: packCheckout(packDirectory),
    manifestDirectory: packDirectory,
    installDirectory,
    commandRunner: runPackageCommand,
  });

  const root = path.join(installDirectory, "project");
  fs.mkdirSync(root);
  const files = [...QUESTIONS.map(({ file, text }) => [file, text]), ...Object.values(OTHER_FILES)];
  for (const [file, text] of [...files, ...Object.entries(MANIFESTS)]) fs.writeFileSync(path.join(root, file), text);

  const options = { cwd: installDirectory, env: userEnvironment(installDirectory) };
  const cli = path.join(installDirectory, "node_modules", "@lzehrung", "codegraph", "dist", "bin", "cli.js");
  const codegraph = (...args) => run(`codegraph ${args.join(" ")}`, process.execPath, [cli, ...args], options);

  const { version } = JSON.parse(fs.readFileSync(path.join(checkout, "package.json"), "utf8"));
  const printed = codegraph("--version").trim();
  if (printed !== version) throw new Error(`codegraph --version prints ${printed}, expected ${version}.`);

  const doctor = JSON.parse(codegraph("doctor", "--root", root, "--json"));
  assertReadWithRust("codegraph doctor", doctor.engine, families);
  assertInstalled(installDirectory, doctor.native.origin.sourcePath, "The native addon of the CLI");

  for (const question of QUESTIONS) {
    const ask = (command) =>
      JSON.parse(codegraph(command, `${question.file}:${question.used}`, "--root", root, "--json", "--cache", "off"));
    assertAnswers("codegraph", question, ask("goto"), ask("refs"));
  }

  const probe = path.join(installDirectory, "library.mjs");
  fs.writeFileSync(probe, LIBRARY_PROBE);
  const questions = JSON.stringify(QUESTIONS.map(({ file, used }) => ({ file, used })));
  const library = JSON.parse(
    run("Asking @lzehrung/codegraph-core", process.execPath, [probe, root, questions], options),
  );
  assertReadWithRust("@lzehrung/codegraph-core", { families: library.families }, families);
  assertInstalled(installDirectory, library.library, "@lzehrung/codegraph-core");
  if (!library.addons.length) throw new Error("@lzehrung/codegraph-core loaded no native addon.");
  for (const addon of library.addons) assertInstalled(installDirectory, addon, "A native addon of the library");
  for (const [at, question] of QUESTIONS.entries()) {
    const { goto, refs } = library.answers[at];
    assertAnswers("@lzehrung/codegraph-core", question, goto, refs);
  }
}

const startedAt = performance.now();
const created = createInstallDirectory({ checkoutDirectory: checkout });
const installDirectory = fs.realpathSync.native(created.installDirectory);
const packDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "codegraph-installed-packs-"));
try {
  await check(installDirectory, packDirectory);
  const seconds = Math.round((performance.now() - startedAt) / 1000);
  console.log(`The installed package answers as expected (${QUESTIONS.length} languages, ${seconds} s).`);
} catch (error) {
  console.error(`Installed package check failed: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
} finally {
  for (const directory of [installDirectory, packDirectory]) fs.rmSync(directory, { recursive: true, force: true });
}
