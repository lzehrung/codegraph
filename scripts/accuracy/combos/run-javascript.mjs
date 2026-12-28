// Runs many small programs one after the other in this process, each from files of its own, and says what each one prints.
// It takes them as JSON from its input. Only for programs that this repository makes.
import fs from "node:fs";
import path from "node:path";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { withTempTree } from "../shared/projects.mjs";

const options = {
  jsx: ts.JsxEmit.React,
  module: ts.ModuleKind.ESNext,
  target: ts.ScriptTarget.ESNext,
  verbatimModuleSyntax: true,
};

async function run(root, { files, entry }) {
  fs.mkdirSync(root);
  for (const [file, content] of Object.entries(files)) {
    const isElement = file.endsWith(".jsx");
    const code = isElement ? ts.transpileModule(content, { compilerOptions: options }).outputText : content;
    const target = path.join(root, file === entry.file ? entry.runAs : file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, code);
  }
  const printed = [];
  console.log = (...values) => printed.push(values.join(" "));
  try {
    // A CommonJS file that has to wait for something leaves a promise behind.
    await (
      await import(pathToFileURL(path.join(root, entry.runAs)).href)
    ).default;
  } catch (error) {
    printed.push(`${error.name}: ${error.message.split("\n")[0]}`);
  }
  return printed.join("\n");
}

const programs = JSON.parse(await text(process.stdin));
const results = await withTempTree(async (directory) => {
  fs.writeFileSync(path.join(directory, "package.json"), "{}");
  const said = [];
  for (const [at, program] of programs.entries()) said.push(await run(path.join(directory, String(at)), program));
  return said;
});
process.stdout.write(JSON.stringify(results));
