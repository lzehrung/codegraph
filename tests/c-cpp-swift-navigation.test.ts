import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defNodeId } from "../src/graphs/symbol-graph.js";
import {
  buildProjectIndex,
  buildSymbolGraphDetailed,
  findReferences,
  goToDefinition,
  type ProjectIndex,
} from "../src/index.js";
import { expectReferenceDoubt } from "./helpers/coverage-witness.js";

function columnOf(source: string, line: number, needle: string, occurrence = 0): number {
  const text = source.split("\n")[line - 1] ?? "";
  let from = 0;
  for (let index = 0; index <= occurrence; index += 1) {
    const found = text.indexOf(needle, from);
    if (found < 0) throw new Error(`missing ${JSON.stringify(needle)} on line ${line}: ${text}`);
    if (index === occurrence) return found + 1;
    from = found + needle.length;
  }
  throw new Error(`missing ${JSON.stringify(needle)} on line ${line}`);
}

function site(file: string, line: number, column: number): string {
  return `${path.basename(file)}:${line}:${column}`;
}

async function withProject(
  prefix: string,
  files: Record<string, string>,
  run: (ctx: { index: ProjectIndex; paths: Record<string, string> }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    const paths: Record<string, string> = {};
    for (const [name, source] of Object.entries(files)) {
      const file = path.join(root, name).replace(/\\/g, "/");
      await writeFile(file, source, "utf8");
      paths[name] = file;
    }
    const index = await buildProjectIndex(root, { cache: "off" });
    await run({ index, paths });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function referenceSites(
  index: ProjectIndex,
  file: string,
  line: number,
  column: number,
  doubt?: string,
): Promise<string[]> {
  const result = await findReferences(index, { file, line, column });
  expect(result.status).toBe("ok");
  if (result.status !== "ok") throw new Error(result.reason ?? "references not found");
  if (doubt) {
    if (!index.projectRoot) throw new Error("Expected the indexed fixture root");
    expectReferenceDoubt(result.referenceCoverage, index.projectRoot, doubt);
  } else {
    expect(result.referenceCoverage).toEqual({ scope: "indexed_candidates", state: "complete" });
  }
  return result.references
    .map((reference) => site(reference.file, reference.range.start.line, reference.range.start.column))
    .sort();
}

describe("C++ using-directives", () => {
  const toolsH = [
    "namespace tools {",
    "  int add(int left, int right) { return left + right; }",
    "  int add(const char* text) { return 1; }",
    "  int value = 4;",
    "}",
    "namespace unused {",
    "  int add(int left, int right) { return 9; }",
    "}",
    "",
  ].join("\n");

  it("resolves a bare call through a file-scope directive and ignores decoys", async () => {
    const mainCpp = [
      '#include "tools.hpp"',
      "using namespace tools;",
      "int main() {",
      "  return add(1, 2);",
      "}",
      "int read_value() {",
      "  return value;",
      "}",
      "",
    ].join("\n");
    await withProject("cg-cfam-cpp-file-", { "tools.hpp": toolsH, "main.cpp": mainCpp }, async ({ index, paths }) => {
      const header = paths["tools.hpp"]!;
      const main = paths["main.cpp"]!;
      const call = { line: 4, column: columnOf(mainCpp, 4, "add") };
      const valueUse = { line: 7, column: columnOf(mainCpp, 7, "value") };
      const addDef = { line: 2, column: columnOf(toolsH, 2, "add") };
      const textDef = { line: 3, column: columnOf(toolsH, 3, "add") };
      const unusedDef = { line: 7, column: columnOf(toolsH, 7, "add") };
      const valueDef = { line: 4, column: columnOf(toolsH, 4, "value") };

      const resolved = await goToDefinition(index, { file: main, line: call.line, column: call.column });
      expect(resolved.status).toBe("ok");
      if (resolved.status !== "ok") throw new Error(resolved.reason ?? "using-directive call did not resolve");
      expect(path.basename(resolved.definition.file)).toBe("tools.hpp");
      expect(resolved.definition.range.start.line).toBe(addDef.line);

      const callSites = await referenceSites(index, header, addDef.line, addDef.column);
      expect(callSites).toContain(site(main, call.line, call.column));
      expect(callSites).not.toContain(site(header, textDef.line, textDef.column));
      expect(callSites).not.toContain(site(header, unusedDef.line, unusedDef.column));
      const textSites = await referenceSites(index, header, textDef.line, textDef.column);
      expect(textSites).not.toContain(site(main, call.line, call.column));
      const unusedSites = await referenceSites(index, header, unusedDef.line, unusedDef.column);
      expect(unusedSites).not.toContain(site(main, call.line, call.column));

      const valueResolved = await goToDefinition(index, { file: main, line: valueUse.line, column: valueUse.column });
      expect(valueResolved.status).toBe("ok");
      if (valueResolved.status !== "ok")
        throw new Error(valueResolved.reason ?? "using-directive variable did not resolve");
      expect(valueResolved.definition.range.start.line).toBe(valueDef.line);
      const valueSites = await referenceSites(index, header, valueDef.line, valueDef.column);
      expect(valueSites).toContain(site(main, valueUse.line, valueUse.column));

      const detailed = await buildSymbolGraphDetailed(index);
      const callEdges = detailed.edges.filter(
        (edge) => edge.label === "calls" && edge.to === defNodeId(resolved.definition),
      );
      expect(callEdges.some((edge) => edge.site?.range.start.line === call.line)).toBe(true);
    });
  });

  it("applies a directive written in an included header, including through that header's includes", async () => {
    const exposed = [
      "namespace tools {",
      "  int add(int left, int right) { return left + right; }",
      "}",
      "using namespace tools;",
      "",
    ].join("\n");
    const directCpp = ['#include "exposed.hpp"', "int main() {", "  return add(1, 2);", "}", ""].join("\n");
    const wrapped = ['#include "tools.hpp"', "using namespace tools;", ""].join("\n");
    const wrappedCpp = ['#include "use.hpp"', "int main() {", "  return add(1, 2);", "}", ""].join("\n");
    await withProject(
      "cg-cfam-cpp-header-",
      {
        "exposed.hpp": exposed,
        "direct.cpp": directCpp,
        "tools.hpp": toolsH,
        "use.hpp": wrapped,
        "wrapped.cpp": wrappedCpp,
      },
      async ({ index, paths }) => {
        const direct = paths["direct.cpp"]!;
        const wrappedFile = paths["wrapped.cpp"]!;
        const exposedFile = paths["exposed.hpp"]!;
        const call = { line: 3, column: columnOf(directCpp, 3, "add") };
        const resolved = await goToDefinition(index, { file: direct, line: call.line, column: call.column });
        expect(resolved.status).toBe("ok");
        if (resolved.status !== "ok") throw new Error(resolved.reason ?? "header using-directive did not resolve");
        expect(path.basename(resolved.definition.file)).toBe("exposed.hpp");
        expect(resolved.definition.range.start.line).toBe(2);
        const sites = await referenceSites(index, exposedFile, 2, columnOf(exposed, 2, "add"));
        expect(sites).toContain(site(direct, call.line, call.column));
        const detailed = await buildSymbolGraphDetailed(index);
        expect(
          detailed.edges.some(
            (edge) =>
              edge.label === "calls" &&
              edge.to === defNodeId(resolved.definition) &&
              edge.site?.range.start.line === call.line,
          ),
        ).toBe(true);

        const hidden = await goToDefinition(index, {
          file: wrappedFile,
          line: 3,
          column: columnOf(wrappedCpp, 3, "add"),
        });
        expect(hidden.status).toBe("ok");
        if (hidden.status !== "ok") throw new Error(hidden.reason ?? "included using-directive did not resolve");
        expect(path.basename(hidden.definition.file)).toBe("tools.hpp");
        expect(hidden.definition.range.start.line).toBe(2);
      },
    );
  });

  it("applies a namespace-scope directive inside that namespace only", async () => {
    const mainCpp = [
      '#include "tools.hpp"',
      "namespace app {",
      "  using namespace tools;",
      "  int inside() { return add(1, 2); }",
      "}",
      "int outside() { return add(1, 2); }",
      "namespace app {",
      "  namespace nested {",
      "    int deeper() { return add(3, 4); }",
      "  }",
      "}",
      "",
    ].join("\n");
    const opened = [
      '#include "tools.hpp"',
      "using namespace tools;",
      "namespace app {",
      "  int nested() { return add(1, 2); }",
      "}",
      "",
    ].join("\n");
    await withProject(
      "cg-cfam-cpp-ns-",
      { "tools.hpp": toolsH, "main.cpp": mainCpp, "opened.cpp": opened },
      async ({ index, paths }) => {
        const header = paths["tools.hpp"]!;
        const main = paths["main.cpp"]!;
        const openedFile = paths["opened.cpp"]!;
        const inside = { line: 4, column: columnOf(mainCpp, 4, "add") };
        const outside = { line: 6, column: columnOf(mainCpp, 6, "add") };
        const deeper = { line: 9, column: columnOf(mainCpp, 9, "add") };
        const nested = { line: 4, column: columnOf(opened, 4, "add") };
        const addDef = { line: 2, column: columnOf(toolsH, 2, "add") };

        const insideTarget = await goToDefinition(index, { file: main, line: inside.line, column: inside.column });
        expect(insideTarget.status).toBe("ok");
        if (insideTarget.status !== "ok") throw new Error(insideTarget.reason ?? "namespace using did not resolve");
        expect(insideTarget.definition.range.start.line).toBe(addDef.line);
        const deeperTarget = await goToDefinition(index, { file: main, line: deeper.line, column: deeper.column });
        expect(deeperTarget.status).toBe("ok");
        if (deeperTarget.status !== "ok")
          throw new Error(deeperTarget.reason ?? "nested namespace using did not resolve");
        expect(deeperTarget.definition.range.start.line).toBe(addDef.line);
        const outsideTarget = await goToDefinition(index, { file: main, line: outside.line, column: outside.column });
        expect(outsideTarget.status).toBe("not_found");
        const nestedTarget = await goToDefinition(index, {
          file: openedFile,
          line: nested.line,
          column: nested.column,
        });
        expect(nestedTarget.status).toBe("ok");
        if (nestedTarget.status !== "ok")
          throw new Error(nestedTarget.reason ?? "file-scope using did not apply inside a namespace");
        expect(nestedTarget.definition.range.start.line).toBe(addDef.line);

        const sites = await referenceSites(index, header, addDef.line, addDef.column, "main.cpp:6:24");
        expect(sites).toContain(site(main, inside.line, inside.column));
        expect(sites).toContain(site(main, deeper.line, deeper.column));
        expect(sites).toContain(site(openedFile, nested.line, nested.column));
        expect(sites).not.toContain(site(main, outside.line, outside.column));

        const detailed = await buildSymbolGraphDetailed(index);
        const targeted = detailed.edges.filter(
          (edge) =>
            edge.label === "calls" &&
            edge.to === defNodeId(insideTarget.definition) &&
            edge.site?.file.endsWith("main.cpp"),
        );
        expect(targeted.map((edge) => edge.site?.range.start.line).sort()).toEqual([inside.line, deeper.line]);
      },
    );
  });

  it("applies a header's directive only to uses after the #include that brings it in", async () => {
    const toolsHpp = ["namespace tools {", "  int add(int left, int right) { return left + right; }", "}", ""].join(
      "\n",
    );
    const usingHpp = ['#include "tools.hpp"', "using namespace tools;", ""].join("\n");
    const mainCpp = [
      '#include "tools.hpp"',
      "int early() { return add(1, 2); }",
      '#include "using.hpp"',
      "int late() { return add(1, 2); }",
      "",
    ].join("\n");
    await withProject(
      "cg-cfam-cpp-include-order-",
      { "tools.hpp": toolsHpp, "using.hpp": usingHpp, "main.cpp": mainCpp },
      async ({ index, paths }) => {
        const main = paths["main.cpp"]!;
        // Before `using.hpp`, the translation unit has no directive: `add` names nothing.
        const early = await goToDefinition(index, { file: main, line: 2, column: columnOf(mainCpp, 2, "add") });
        expect(early.status).toBe("not_found");
        const late = await goToDefinition(index, { file: main, line: 4, column: columnOf(mainCpp, 4, "add") });
        expect(late.status).toBe("ok");
        if (late.status !== "ok") throw new Error(late.reason ?? "late add did not resolve");
        expect(path.basename(late.definition.file)).toBe("tools.hpp");
        const sites = await referenceSites(
          index,
          paths["tools.hpp"]!,
          2,
          columnOf(toolsHpp, 2, "add"),
          "main.cpp:2:22",
        );
        expect(sites).toContain(site(main, 4, columnOf(mainCpp, 4, "add")));
        expect(sites).not.toContain(site(main, 2, columnOf(mainCpp, 2, "add")));
      },
    );
  });
});

describe("Swift self member through a shadowing name", () => {
  const widget = [
    "class Widget {",
    "    let name: String",
    "    init(name: String) {",
    "        self.name = name",
    "    }",
    "    func echoed() -> String {",
    "        return self.name",
    "    }",
    "    func shadowed() -> String {",
    '        let name = "local"',
    "        return self.name + name",
    "    }",
    "}",
    "",
    "class Other {",
    "    let name: String",
    "    init(name: String) {",
    "        self.name = name",
    "    }",
    "}",
    "",
    "extension Widget {",
    "    func label() -> String {",
    "        return self.name",
    "    }",
    "}",
    "",
  ].join("\n");
  const remote = [
    "extension Widget {",
    "    func remote() -> String {",
    "        return self.name",
    "    }",
    "}",
    "",
  ].join("\n");

  it("binds self.name to the property and the bare name to the parameter or local", async () => {
    await withProject(
      "cg-cfam-swift-",
      { "Widget.swift": widget, "Remote.swift": remote },
      async ({ index, paths }) => {
        const file = paths["Widget.swift"]!;
        const remoteFile = paths["Remote.swift"]!;
        const property = { line: 2, column: columnOf(widget, 2, "name") };
        const parameter = { line: 3, column: columnOf(widget, 3, "name") };
        const initMember = { line: 4, column: columnOf(widget, 4, "self.name") + "self.".length };
        const initBare = { line: 4, column: columnOf(widget, 4, "= name") + "= ".length };
        const echoed = { line: 7, column: columnOf(widget, 7, "self.name") + "self.".length };
        const local = { line: 10, column: columnOf(widget, 10, "name") };
        const shadowedMember = { line: 11, column: columnOf(widget, 11, "self.name") + "self.".length };
        const shadowedBare = { line: 11, column: columnOf(widget, 11, "+ name") + "+ ".length };
        const otherProperty = { line: 16, column: columnOf(widget, 16, "name") };
        const otherMember = { line: 18, column: columnOf(widget, 18, "self.name") + "self.".length };
        const otherBare = { line: 18, column: columnOf(widget, 18, "= name") + "= ".length };
        const label = { line: 24, column: columnOf(widget, 24, "self.name") + "self.".length };
        const remoteMember = { line: 3, column: columnOf(remote, 3, "self.name") + "self.".length };

        const memberLines = [initMember, echoed, shadowedMember, label];
        for (const member of memberLines) {
          const result = await goToDefinition(index, { file, line: member.line, column: member.column });
          expect(result.status).toBe("ok");
          if (result.status !== "ok") throw new Error(result.reason ?? "self.name did not resolve");
          expect(result.definition.range.start.line).toBe(property.line);
          expect(result.definition.range.start.column).toBe(property.column);
        }
        const remoteResult = await goToDefinition(index, {
          file: remoteFile,
          line: remoteMember.line,
          column: remoteMember.column,
        });
        expect(remoteResult.status).toBe("ok");
        if (remoteResult.status !== "ok") throw new Error(remoteResult.reason ?? "extension self.name did not resolve");
        expect(path.basename(remoteResult.definition.file)).toBe("Widget.swift");
        expect(remoteResult.definition.range.start.line).toBe(property.line);

        const bare = await goToDefinition(index, { file, line: initBare.line, column: initBare.column });
        expect(bare.status).toBe("ok");
        if (bare.status !== "ok") throw new Error(bare.reason ?? "bare name did not resolve");
        expect(bare.definition.range.start.line).toBe(parameter.line);
        expect(bare.definition.range.start.column).toBe(parameter.column);

        const localBare = await goToDefinition(index, { file, line: shadowedBare.line, column: shadowedBare.column });
        expect(localBare.status).toBe("ok");
        if (localBare.status !== "ok") throw new Error(localBare.reason ?? "local name did not resolve");
        expect(localBare.definition.range.start.line).toBe(local.line);

        const other = await goToDefinition(index, { file, line: otherMember.line, column: otherMember.column });
        expect(other.status).toBe("ok");
        if (other.status !== "ok") throw new Error(other.reason ?? "other self.name did not resolve");
        expect(other.definition.range.start.line).toBe(otherProperty.line);

        const propertySites = await referenceSites(index, file, property.line, property.column);
        for (const member of memberLines) {
          expect(propertySites).toContain(site(file, member.line, member.column));
        }
        expect(propertySites).toContain(site(remoteFile, remoteMember.line, remoteMember.column));
        expect(propertySites).not.toContain(site(file, parameter.line, parameter.column));
        expect(propertySites).not.toContain(site(file, initBare.line, initBare.column));
        expect(propertySites).not.toContain(site(file, local.line, local.column));
        expect(propertySites).not.toContain(site(file, shadowedBare.line, shadowedBare.column));
        expect(propertySites).not.toContain(site(file, otherProperty.line, otherProperty.column));
        expect(propertySites).not.toContain(site(file, otherMember.line, otherMember.column));

        const parameterSites = await referenceSites(index, file, parameter.line, parameter.column);
        expect(parameterSites).toContain(site(file, initBare.line, initBare.column));
        expect(parameterSites).not.toContain(site(file, initMember.line, initMember.column));
        expect(parameterSites).not.toContain(site(file, echoed.line, echoed.column));
        expect(parameterSites).not.toContain(site(file, otherBare.line, otherBare.column));
      },
    );
  });
});
