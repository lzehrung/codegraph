#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { csharpPrograms } from "../combos/csharp.mjs";
import { withTempTree } from "../shared/projects.mjs";
import { annotations, contradictions, renameCases } from "./cases.mjs";
import { CASES, projectInput, projects, runJudge } from "./projects.mjs";

const inputs = (await projects(undefined, { matrix: false }))
  .filter(({ dir }) => dir.startsWith(`${CASES}/`))
  .map(projectInput);
assert.equal(inputs.length, 3);
const marks = inputs.map(({ sources }) => annotations(sources));
const rename = inputs.findIndex(({ id }) => id.endsWith("-rename"));
const offers = renameCases(marks[rename]);
inputs[rename].renames = offers.map(({ request }) => [request]);
const generated = [...csharpPrograms()];
const observable = generated.find(({ id }) => id === "alias | nameof");
const programs = [
  ...generated,
  {
    ...observable,
    files: Object.fromEntries(
      Object.entries(observable.files).map(([file, source]) => [file, source.replaceAll("Fee", "Price")]),
    ),
  },
  {
    files: {
      ...observable.files,
      "Entry.cs": observable.files["Entry.cs"].replace("class Entry", "class RenamedEntry"),
    },
  },
  { files: { "Entry.cs": "public class {" } },
];
const programInput = programs.map(({ files }) => Object.entries(files).map(([file, text]) => ({ file, text })));

function check({ collect, renames }) {
  const failures = collect.flatMap(({ sites }, at) =>
    contradictions(sites, marks[at]).map((row) => ({ project: inputs[at].id, ...row })),
  );
  for (const [i, [actual]] of renames[0].entries()) {
    if (offers[i].result !== actual.result || offers[i].why !== actual.why)
      failures.push({ requested: offers[i], actual });
  }
  return failures;
}
const request = { action: "test", projects: inputs };
const { result } = await runJudge({ ...request, programs: programInput });
assert.deepEqual(check(result), [], "Handwritten binding or rename disagreement");
assert.deepEqual(result.runtime, [...generated.map(({ prints }) => prints), "7:Price", "7:Fee", null]);
console.log(
  `${marks.reduce((sum, { assertions }) => sum + assertions.length, 0)} source assertions, ${offers.length} rename checks, ${generated.length} runnable controls pass`,
);

if (process.argv.includes("--mutants")) {
  const breaks = [
    ["namespace declarations", "Bindings.cs", "out var all) ? [.. all] : []", "out _) ? [] : []"],
    [
      "lexical alias",
      "Bindings.cs",
      "token.ValueText, role, alias) { OptionalAlternates",
      "token.ValueText, role, alias.Target) { OptionalAlternates",
    ],
    [
      "partial method",
      "Bindings.cs",
      "method.PartialDefinitionPart, method.PartialImplementationPart",
      "method.PartialDefinitionPart, null",
    ],
    [
      "overload selection",
      "Bindings.cs",
      "var info = model.GetSymbolInfo(name);",
      'var info = model.GetSymbolInfo(name); if (info.Symbol is IMethodSymbol { Name: "Choose" } && name.Parent is MemberAccessExpressionSyntax) return new Binding(at, token.ValueText, "member-call", info.Symbol.ContainingType.GetMembers("Choose")[0]);',
    ],
    ["dynamic uncertainty", "Bindings.cs", 'role, null, "dynamic"', 'role, null, "unresolved"'],
    ["implicit usings", "Program.cs", "if (input.View.Usings.Length != 0)", "if (input.View.Usings.Length < 0)"],
    [
      "release symbols",
      "Program.cs",
      "preprocessorSymbols: input.View.Defines",
      "preprocessorSymbols: input.View.OtherDefines",
    ],
    ["target-typed new", "Bindings.cs", "token == creation.NewKeyword", "token != creation.NewKeyword"],
    [
      "XML cref",
      "Bindings.cs",
      "var role = Role(name, info.Symbol);",
      'var role = Role(name, info.Symbol); if (role == "cref") return new Binding(at, token.ValueText, role, null, "unresolved");',
    ],
    [
      "named arguments",
      "Bindings.cs",
      "return FromSymbol(at, token, role, info);",
      'return FromSymbol(at, token, role, role == "named-argument" ? default : info);',
    ],
    ["new diagnostics", "Renames.cs", "if (added.Length != 0)", "if (added.Length < 0)"],
    ["silent capture", "Renames.cs", "if (!matches.Any(row =>", "if (matches is null && !matches!.Any(row =>"],
    ["interface dispatch", "Renames.cs", "if (!contracts.SetEquals", "if (contracts.Count < 0 && !contracts.SetEquals"],
    ["stale edit text", "Renames.cs", "if (text.ToString(span) != edit.Before)", "if (span.Length < 0)"],
  ];
  const directory = fileURLToPath(new URL(".", import.meta.url));
  const tool = fs.readdirSync(directory).filter((file) => /\.(cs|csproj)$/.test(file));
  const next = breaks.values();
  async function mutate() {
    for (const [id, file, original, replacement] of next) {
      await withTempTree(async (root) => {
        for (const name of tool) {
          let source = fs.readFileSync(path.join(directory, name), "utf8");
          if (name === file) {
            assert(source.includes(original), `Mutation no longer applies: ${id}`);
            source = source.replaceAll(original, () => replacement);
          }
          fs.writeFileSync(path.join(root, name), source);
        }
        const { result: mutated } = await runJudge(request, root);
        assert(check(mutated).length, `Uncaught mutation: ${id}`);
        console.log(`Caught ${id}`);
      });
    }
  }
  await Promise.all([mutate(), mutate()]);
  console.log(`${breaks.length} judge mutations caught`);
}
