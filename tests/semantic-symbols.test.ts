import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatAgentSymbolHandle } from "../src/agent/handles.js";
import { normalizeAgentFilePath } from "../src/agent/normalize.js";
import { resolveSemanticSymbol } from "../src/agent/semantic-symbols.js";
import { createAgentSession, type AgentProjectSnapshot, type AgentSession } from "../src/agent/session.js";
import { definitionWithId } from "../src/agent/symbol-lookup.js";
import { buildSymbolGraph, defNodeId } from "../src/graphs/symbol-graph.js";
import type { SymbolDef } from "../src/indexer/types.js";
import { normalizePath } from "../src/util/paths.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";

const tempRoots = createTempRootRegistry();
const sessions: AgentSession[] = [];

async function createProject(): Promise<{ root: string; session: AgentSession }> {
  const root = await tempRoots.create("cg-semantic-symbols-");
  await fs.mkdir(path.join(root, "src"));
  await fs.writeFile(
    path.join(root, "src", "a.ts"),
    [
      "export function alpha() { return 1; }",
      "export function beta() { return alpha(); }",
      "export function alpha2() { return beta(); }",
      "",
    ].join("\n"),
  );
  await fs.writeFile(
    path.join(root, "src", "b.ts"),
    ["export function alpha() { return 2; }", "export const gamma = () => 3;", ""].join("\n"),
  );
  const session = createAgentSession({ root });
  sessions.push(session);
  return { root, session };
}

/** Every definition of the snapshot by its node id. Of several with one id the last counts. */
function everyDefinition({ index }: AgentProjectSnapshot): Map<string, SymbolDef> {
  const all = [...index.byFile.values()].flatMap(({ locals }) => locals);
  return new Map(all.map((def) => [defNodeId(def), def]));
}

/** The portable handle of the definition named `name` in `file`, read from the snapshot's own definitions. */
function handleFor(
  snapshot: AgentProjectSnapshot,
  file: string,
  name: string,
  shift: { line?: number; column?: number } = {},
): string {
  for (const def of everyDefinition(snapshot).values()) {
    if (def.localName !== name || !normalizePath(def.file).endsWith(`/${file}`)) continue;
    return formatAgentSymbolHandle({
      file,
      name,
      line: def.range.start.line + (shift.line ?? 0),
      column: def.range.start.column + (shift.column ?? 0),
    });
  }
  throw new Error(`No definition ${name} in ${file}.`);
}

describe("resolveSemanticSymbol", () => {
  afterEach(async () => {
    for (const session of sessions.splice(0)) session.invalidate();
    await tempRoots.cleanup();
  });

  it("resolves a handle to the first definition a scan of every definition would find", async () => {
    const { root, session } = await createProject();
    const snapshot = await session.loadProject({ symbolGraph: "skip" });
    const definitions = everyDefinition(snapshot);

    let resolved = 0;
    for (const def of definitions.values()) {
      const handle = formatAgentSymbolHandle({
        file: normalizeAgentFilePath(root, def.file),
        name: def.localName,
        line: def.range.start.line,
        column: def.range.start.column,
      });
      const expected = [...definitions].find(
        ([, candidate]) =>
          normalizePath(candidate.file) === normalizePath(def.file) &&
          candidate.localName === def.localName &&
          candidate.range.start.line === def.range.start.line &&
          candidate.range.start.column === def.range.start.column,
      );
      const actual = resolveSemanticSymbol(snapshot, handle);
      expect(actual?.id).toBe(expected?.[0]);
      expect(actual?.def).toBe(expected?.[1]);
      resolved += 1;
    }
    expect(resolved).toBeGreaterThanOrEqual(5);

    // The same name in another file resolves in that file; a moved position, an unknown file, and a malformed handle do not.
    expect(resolveSemanticSymbol(snapshot, handleFor(snapshot, "src/a.ts", "alpha"))?.def.file).toMatch(
      /src[\\/]a\.ts$/,
    );
    expect(resolveSemanticSymbol(snapshot, handleFor(snapshot, "src/b.ts", "alpha"))?.def.file).toMatch(
      /src[\\/]b\.ts$/,
    );
    expect(resolveSemanticSymbol(snapshot, handleFor(snapshot, "src/a.ts", "alpha", { line: 1 }))).toBeNull();
    expect(resolveSemanticSymbol(snapshot, handleFor(snapshot, "src/a.ts", "alpha", { column: 1 }))).toBeNull();
    const elsewhere = formatAgentSymbolHandle({ file: "src/c.ts", name: "alpha", line: 1, column: 1 });
    expect(resolveSemanticSymbol(snapshot, elsewhere)).toBeNull();
    expect(resolveSemanticSymbol(snapshot, "symbol:malformed")).toBeNull();
  });

  it("resolves against the refreshed snapshot after a file edit, not a stale handle map", async () => {
    const { root, session } = await createProject();
    const before = await session.loadProject({ symbolGraph: "skip" });
    const betaBefore = handleFor(before, "src/a.ts", "beta");
    expect(resolveSemanticSymbol(before, betaBefore)?.def.localName).toBe("beta");

    await fs.writeFile(
      path.join(root, "src", "a.ts"),
      [
        "// A leading comment moves every definition down one line.",
        "export function alpha() { return 1; }",
        "export function beta() { return alpha(); }",
        "export function alpha2() { return beta(); }",
        "",
      ].join("\n"),
    );
    session.invalidate();
    const after = await session.loadProject({ symbolGraph: "skip" });

    expect(after).not.toBe(before);
    expect(resolveSemanticSymbol(after, betaBefore)).toBeNull();
    expect(resolveSemanticSymbol(after, handleFor(after, "src/a.ts", "beta"))?.def.localName).toBe("beta");
    // The earlier snapshot still answers for the file it indexed.
    expect(resolveSemanticSymbol(before, betaBefore)?.def.localName).toBe("beta");
  });
});

describe("definitionWithId", () => {
  afterEach(async () => {
    for (const session of sessions.splice(0)) session.invalidate();
    await tempRoots.cleanup();
  });

  it("finds what a scan of every file finds, and nothing for a node that declares nothing", async () => {
    const { root, session } = await createProject();
    const files = {
      // One token declares a parameter and a property, and one name stands in several scopes.
      "src/point.ts":
        "export class Point {\n  constructor(readonly size: number) {}\n}\nfunction size(size: number) {}\n",
      "src/user.ts": 'import { Point as Place } from "./point";\nnew Place(1);\n',
      "src/box.cpp": "namespace a::b {\nstruct Box { void open(); };\n}\nvoid a::b::Box::open() {}\n",
      "src/notes.py": "def size():\n    pass\n",
    };
    for (const [file, text] of Object.entries(files)) await fs.writeFile(path.join(root, file), text);
    const snapshot = await session.loadProject({ symbolGraph: "skip" });
    const { nodes } = await buildSymbolGraph(snapshot.index);
    const definitions = everyDefinition(snapshot);
    const declaresNothing = [...nodes.keys()].filter((id) => !definitions.has(id));
    expect(definitions.size).toBeGreaterThan(12);
    expect(declaresNothing.length).toBeGreaterThan(0);

    for (const [id, def] of definitions) expect(definitionWithId(snapshot, id), id).toBe(def);
    const [id = ""] = definitions.keys();
    const others = [...declaresNothing, "", "::", "alpha", `${id}0`, id.slice(1), id.slice(0, id.lastIndexOf("::"))];
    for (const other of others) expect(definitionWithId(snapshot, other), other).toBeUndefined();
  });
});
