import os from "node:os";
import path from "node:path";
import fsp from "node:fs/promises";
import { expect, it } from "vitest";
import { buildProjectIndex, buildSymbolGraphDetailed, findReferences, goToDefinition } from "../src/index.js";
import { createAgentSession } from "../src/agent/session.js";
import { previewRenameWithSession } from "../src/agent/rename-preview.js";

const options = { cache: "off" as const, threads: 1, useNativeWorkers: false };

function site(file: string, source: string, line: number, token: string) {
  return { file, line, column: source.split("\n")[line - 1]!.indexOf(token) + 1 };
}

it.each([
  "private_class_method(*%i[calculate])",
  "public_class_method(*%i[calculate])",
  "private_class_method(*[:calculate])",
  "public_class_method(*[:calculate])",
])("keeps module singleton coverage partial for %s", async (visibility) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ruby-module-singleton-"));
  const file = path.join(root, "fixture.rb");
  const source = `module Tools\n  def self.calculate; 42; end\n  ${visibility}\n  def self.run; calculate; end\nend\np Tools.run\n`;
  try {
    await fsp.writeFile(file, source);
    const index = await buildProjectIndex(root, options);
    const answer = await goToDefinition(index, site(file, source, 3, "calculate"));
    if (visibility.includes("*")) expect(answer.status).toBe("not_found");
    else expect(answer.status === "ok" && answer.definition.range.start.line).toBe(2);
    const refs = await findReferences(index, site(file, source, 2, "calculate"));
    expect(refs.status === "ok" && refs.referenceCoverage.state).toBe("partial");
    // A literal visibility symbol names the singleton method; a splatted one stays unproven.
    const namedLines = visibility.includes("*") ? [2, 4] : [2, 3, 4];
    expect(refs.status === "ok" && refs.references.map((ref) => ref.range.start.line)).toEqual(namedLines);
    const preview = await previewRenameWithSession(
      createAgentSession({ root, useConfig: false, buildOptions: options }),
      {
        root,
        handle: `fixture.rb:2:${site(file, source, 2, "calculate").column}`,
        newName: "compute",
      },
    );
    expect(preview.safe).toBe(false);
    expect(preview.edits.map((edit) => edit.range.start.line)).toEqual(namedLines);
    const graph = await buildSymbolGraphDetailed(index);
    expect(
      graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.to)?.name === "calculate")
        .map((edge) => edge.site?.range.start.line),
    ).toEqual([4]);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

it.each([
  { statement: "private(*%i[calculate])", invocation: "calculate" },
  { statement: "private(*[:calculate])", invocation: "calculate" },
  { statement: "alias_method(*%i[copy calculate])", invocation: "copy" },
  { statement: "public :calculate", invocation: "self.send(*%i[calculate])", dynamic: true },
])("retains uncertainty for compound method names in $statement / $invocation", async (form) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ruby-compound-symbol-"));
  const file = path.join(root, "fixture.rb");
  const source = `class Tools\n  def calculate; 42; end\n  ${form.statement}\n  def run; ${form.invocation}; end\nend\np Tools.new.run\n`;
  try {
    await fsp.writeFile(file, source);
    const index = await buildProjectIndex(root, options);
    const line = form.dynamic ? 4 : 3;
    expect((await goToDefinition(index, site(file, source, line, "calculate"))).status).toBe("not_found");
    const refs = await findReferences(index, site(file, source, 2, "calculate"));
    expect(refs.status === "ok" && refs.referenceCoverage.state).toBe("partial");
    expect(refs.status === "ok" && refs.references.some((ref) => ref.range.start.line === line)).toBe(false);
    const preview = await previewRenameWithSession(
      createAgentSession({ root, useConfig: false, buildOptions: options }),
      {
        root,
        handle: `fixture.rb:2:${site(file, source, 2, "calculate").column}`,
        newName: "compute",
      },
    );
    expect(preview.safe).toBe(false);
    const graph = await buildSymbolGraphDetailed(index);
    expect(graph.edges.some((edge) => edge.label === "calls" && edge.site?.range.start.line === line)).toBe(false);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

it("keeps attribute reference scans independent of the number of sibling method-name candidates", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cg-ruby-attribute-candidates-"));
  const file = path.join(root, "fixture.rb");
  const attributes = Array.from({ length: 80 }, (_, index) => `:a${index}`).join(", ");
  const source = `class Tools\n  attr_reader ${attributes}\n  def target; 42; end\n  def run; target; end\nend\np Tools.new.run\n`;
  try {
    await fsp.writeFile(file, source);
    const index = await buildProjectIndex(root, options);
    const refs = await findReferences(index, site(file, source, 3, "target"));
    expect(refs.status === "ok" && refs.referenceCoverage.state).toBe("complete");
    expect(refs.status === "ok" && refs.references.map((ref) => ref.range.start.line)).toEqual([3, 4]);
    const preview = await previewRenameWithSession(
      createAgentSession({ root, useConfig: false, buildOptions: options }),
      {
        root,
        handle: `fixture.rb:3:${site(file, source, 3, "target").column}`,
        newName: "compute",
      },
    );
    expect(preview.safe).toBe(true);
    expect(preview.edits.map((edit) => edit.range.start.line)).toEqual([3, 4]);
    const graph = await buildSymbolGraphDetailed(index);
    expect(
      graph.edges
        .filter((edge) => edge.label === "calls" && graph.nodes.get(edge.to)?.name === "target")
        .map((edge) => edge.site?.range.start.line),
    ).toEqual([4]);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
