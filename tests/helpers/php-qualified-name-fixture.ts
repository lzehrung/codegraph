import path from "node:path";
import { expect } from "vitest";
import { createAgentSession } from "../../src/agent/session.js";
import { previewRenameWithSession } from "../../src/agent/rename-preview.js";
import { workspaceSymbolsWithSession } from "../../src/agent/workspace-symbols.js";
import { buildSymbolGraph } from "../../src/graphs/symbol-graph.js";
import { buildSymbolGraphDetailed, findReferences, goToDefinition } from "../../src/index.js";
import type { ProjectIndex } from "../../src/indexer/types.js";
import { fileIdentityKey } from "../../src/util/paths.js";
import { columnOf } from "../languages/callable-consumer-fixtures.js";
import { expectReferenceDoubt } from "./coverage-witness.js";
import { byEngine } from "./engine.js";

const use = [
  "<?php",
  "namespace Client;",
  "use Other\\Utils;",
  "use Other\\GlobalFailure;",
  "use GuzzleHttp\\Handler;",
  "use GuzzleHttp\\Handler as H;",
  "use Other\\CurlHandler;",
  "use Lib as P;",
  "use function Other\\helper;",
  "use const Other\\LIMIT;",
  "function staticCall() { return \\Lib\\Utils::x(); }",
  "function rooted() { return new \\GlobalFailure(); }",
  "function implicitPrefix() { return new Handler\\CurlHandler(); }",
  "function explicitPrefix() { return new H\\CurlHandler(); }",
  "function functionPrefix() { return P\\helper(); }",
  "function constantPrefix() { return P\\LIMIT; }",
];

const lines: Readonly<Record<string, readonly string[]>> = {
  "Use.php": use,
  "Utils.php": ["<?php", "namespace Lib;", "class Utils { public static function x() { return 1; } }"],
  "GlobalFailure.php": ["<?php", "class GlobalFailure {}"],
  "CurlHandler.php": ["<?php", "namespace GuzzleHttp\\Handler;", "class CurlHandler {}"],
  "Helpers.php": ["<?php", "namespace Lib;", "function helper() { return 1; }"],
  "Limits.php": ["<?php", "namespace Lib;", "const LIMIT = 1;"],
  "Other.php": [
    "<?php",
    "namespace Other;",
    "class Utils { public static function x() { return -1; } }",
    "class GlobalFailure {}",
    "class CurlHandler {}",
    "function helper() { return -1; }",
    "const LIMIT = -1;",
  ],
  "PrefixedDecoy.php": ["<?php", "namespace P;", "function helper() { return -2; }", "const LIMIT = -2;"],
  "ExceptionUses.php": [
    "<?php",
    "namespace Client;",
    "use Lib\\InvalidArgumentException;",
    'function throwGlobal() { throw new \\InvalidArgumentException("global"); }',
    "function catchGlobal() { try {} catch (\\InvalidArgumentException $e) {} }",
    "function acceptGlobal(\\InvalidArgumentException $e) {}",
    'function throwImported() { throw new InvalidArgumentException("imported"); }',
  ],
  "ImportedException.php": ["<?php", "namespace Lib;", "class InvalidArgumentException extends \\Exception {}"],
};

export const PHP_QUALIFIED_NAME_FILES = Object.fromEntries(
  Object.entries(lines).map(([file, rows]) => [file, rows.join("\n")]),
);

export const PHP_QUALIFIED_NAME_CASES = [
  { spelling: "\\Lib\\Utils", name: "Utils", owner: "Utils.php", line: 3, uses: [11], decoy: 3, importLine: 3 },
  {
    spelling: "\\GlobalFailure",
    name: "GlobalFailure",
    owner: "GlobalFailure.php",
    line: 2,
    uses: [12],
    decoy: 4,
    importLine: 4,
  },
  {
    spelling: "Handler\\CurlHandler",
    name: "CurlHandler",
    owner: "CurlHandler.php",
    line: 3,
    uses: [13, 14],
    decoy: 5,
    importLine: 7,
  },
  { spelling: "P\\helper", name: "helper", owner: "Helpers.php", line: 3, uses: [15], decoy: 6, importLine: 9 },
  { spelling: "P\\LIMIT", name: "LIMIT", owner: "Limits.php", line: 3, uses: [16], decoy: 7, importLine: 10 },
] as const;

type QualifiedCase = (typeof PHP_QUALIFIED_NAME_CASES)[number];

function site(files: Record<string, string>, file: string, line: number, token: string) {
  return { file: files[file]!, line, column: columnOf(lines[file]!, line, token) };
}

function useSpelling(test: QualifiedCase, line: number): string {
  return line === 14 ? "H\\CurlHandler" : test.spelling;
}

export async function expectPhpQualifiedGoto(index: ProjectIndex, files: Record<string, string>, test: QualifiedCase) {
  const declaration = site(files, test.owner, test.line, test.name);
  for (const line of test.uses) {
    const answer = await goToDefinition(index, site(files, "Use.php", line, test.name));
    expect(answer.status).toBe("ok");
    if (answer.status !== "ok") throw new Error(`Expected ${test.name} definition`);
    expect(fileIdentityKey(answer.definition.file)).toBe(fileIdentityKey(declaration.file));
    expect(answer.definition.range.start).toMatchObject({ line: declaration.line, column: declaration.column });
  }
  const imported = await goToDefinition(index, site(files, "Use.php", test.importLine, test.name));
  expect(imported.status === "ok" && fileIdentityKey(imported.definition.file)).toBe(
    fileIdentityKey(files["Other.php"]!),
  );
}

export async function expectPhpQualifiedReferences(
  index: ProjectIndex,
  files: Record<string, string>,
  test: QualifiedCase,
) {
  const declaration = site(files, test.owner, test.line, test.name);
  const decoy = site(files, "Other.php", test.decoy, test.name);
  for (const [target, occurrences] of [
    [
      declaration,
      test.uses.map((line) => {
        const spelling = byEngine("the place of a PHP name behind its namespace", useSpelling(test, line), test.name);
        return [site(files, "Use.php", line, spelling), spelling] as const;
      }),
    ],
    [decoy, [[site(files, "Use.php", test.importLine, test.name), test.name]]],
  ] as const) {
    const found = await findReferences(index, target);
    expect(found.status).toBe("ok");
    if (found.status !== "ok") throw new Error(`Expected ${test.name} references`);
    expect(found.referenceCoverage.state).toBe("complete");
    const actual = found.references
      .map(({ file, range }) => [path.basename(file), range.start.line, range.start.column, range.end.column])
      .sort();
    const expected = ([[target, test.name], ...occurrences] as const)
      .map(([{ file, line, column }, text]) => [path.basename(file), line, column, column + text.length])
      .sort();
    expect(actual).toEqual(expected);
  }
}

export async function expectPhpQualifiedGraphs(
  index: ProjectIndex,
  files: Record<string, string>,
  cases: readonly QualifiedCase[] = PHP_QUALIFIED_NAME_CASES,
) {
  const consumer = fileIdentityKey(files["Use.php"]!);
  const decoy = fileIdentityKey(files["Other.php"]!);
  const base = await buildSymbolGraph(index);
  const detailed = await buildSymbolGraphDetailed(index);
  for (const test of cases) {
    const target = fileIdentityKey(files[test.owner]!);
    for (const graph of [base, detailed]) {
      const importTargets = graph.edges
        .filter(({ from }) => {
          const node = graph.nodes.get(from);
          return node?.kind === "import" && node.name === test.name && fileIdentityKey(node.file) === consumer;
        })
        .map(({ to }) => fileIdentityKey(graph.nodes.get(to)!.file));
      expect(importTargets).toEqual([decoy]);
    }
    const callers = new Set(test.uses.map((line) => lines["Use.php"]![line - 1]!.split(" ")[1]!.split("(")[0]));
    const uses = detailed.edges.flatMap(({ from, to, label }) => {
      const caller = detailed.nodes.get(from)!;
      const callee = detailed.nodes.get(to)!;
      if (label !== "uses" || !callers.has(caller.name) || callee.name !== test.name) return [];
      if (fileIdentityKey(caller.file) !== consumer) return [];
      return [[caller.name, fileIdentityKey(callee.file)]];
    });
    expect(uses.sort()).toEqual([...callers].map((caller) => [caller, target]).sort());
    expect(
      index.graph.edges.some(
        ({ from, to }) =>
          fileIdentityKey(from) === consumer && to.type === "file" && fileIdentityKey(to.path) === target,
      ),
    ).toBe(true);
  }
}

const exceptionName = "InvalidArgumentException";

export async function expectPhpUnindexedRootedExceptionGoto(index: ProjectIndex, files: Record<string, string>) {
  const targets = await Promise.all(
    [3, 4, 5, 6, 7].map(async (line) => {
      const result = await goToDefinition(index, site(files, "ExceptionUses.php", line, exceptionName));
      return result.status === "ok" ? path.basename(result.definition.file) : result.status;
    }),
  );
  expect(targets).toEqual(["ImportedException.php", "not_found", "not_found", "not_found", "ImportedException.php"]);
}

export async function expectPhpUnindexedRootedExceptionReferences(index: ProjectIndex, files: Record<string, string>) {
  const result = await findReferences(index, site(files, "ImportedException.php", 3, exceptionName));
  expect(result.status).toBe("ok");
  if (result.status !== "ok") throw new Error("Expected references to the imported exception");
  // `\\InvalidArgumentException` is the one of PHP, whatever a clause brings.
  if (byEngine("a PHP constant of another namespace", false, true))
    expect(result.referenceCoverage.state).toBe("complete");
  else {
    expectReferenceDoubt(
      result.referenceCoverage,
      path.dirname(files["ImportedException.php"]!),
      "ExceptionUses.php:4:37",
    );
  }
  const expected = (
    [
      ["ImportedException.php", 3],
      ["ExceptionUses.php", 3],
      ["ExceptionUses.php", 7],
    ] as const
  )
    .map(([file, line]) => {
      const { column } = site(files, file, line, exceptionName);
      return [file, line, column, column + exceptionName.length];
    })
    .sort();
  const actual = result.references
    .map(({ file, range }) => [path.basename(file), range.start.line, range.start.column, range.end.column])
    .sort();
  expect(actual).toEqual(expected);
}

export async function expectPhpUnindexedRootedExceptionGraph(index: ProjectIndex, files: Record<string, string>) {
  const graph = await buildSymbolGraphDetailed(index);
  const target = fileIdentityKey(files["ImportedException.php"]!);
  const callers = graph.edges
    .filter(({ to, label }) => label === "uses" && fileIdentityKey(graph.nodes.get(to)!.file) === target)
    .map(({ from }) => graph.nodes.get(from)!.name);
  expect(callers).toEqual(["throwImported"]);
}

export async function expectPhpQualifiedRenames(root: string, test: QualifiedCase) {
  const session = createAgentSession({ root, buildOptions: { cache: "off", threads: 1 } });
  try {
    const symbols = await workspaceSymbolsWithSession(session, { root, query: test.name });
    const decoy = symbols.symbols.find(
      (symbol) => symbol.location.file === "Other.php" && symbol.location.range.start.line === test.decoy,
    );
    if (!decoy) throw new Error(`Expected ${test.name} decoy`);
    const rename = await previewRenameWithSession(session, { root, handle: decoy.handle, newName: "Replacement" });
    expect(rename.safe).toBe(true);
    expect(rename.edits.map(({ file, range }) => [file, range.start.line]).sort()).toEqual([
      ["Other.php", test.decoy],
      ["Use.php", test.importLine],
    ]);
    expect(rename.unsafeSites).toEqual([]);

    const target = symbols.symbols.find(
      (symbol) =>
        symbol.name === test.name &&
        symbol.location.file === test.owner &&
        symbol.location.range.start.line === test.line,
    );
    if (!target) throw new Error(`Expected ${test.name} qualified target`);
    const realRename = await previewRenameWithSession(session, { root, handle: target.handle, newName: "Replacement" });
    const edits = realRename.edits.map(({ file, range }) => [file, range.start.line]).sort();
    const isEdited = byEngine("the place of a PHP name behind its namespace", false, true);
    expect(realRename.safe).toBe(isEdited);
    if (isEdited)
      expect(edits).toEqual([[test.owner, test.line], ...test.uses.map((line) => ["Use.php", line])].sort());
    const unresolved = realRename.unsafeSites
      .filter(({ location, reason }) => location.file === "Use.php" && reason === "unresolved_reference")
      .map(({ location, text }) => [location.range.start.line, text])
      .sort();
    expect(unresolved).toEqual(isEdited ? [] : test.uses.map((line) => [line, useSpelling(test, line)]));
  } finally {
    session.invalidate();
  }
}
