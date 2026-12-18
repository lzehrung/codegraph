import { expect } from "vitest";
import { buildSymbolGraphDetailed, goToDefinition, type ProjectIndex } from "../../src/index.js";
import { defNodeId } from "../../src/graphs/symbol-graph.js";
import { expectGoto, placeOf, type Batch3Fixture, type Place, type Sources } from "./csharp-java-batch3-fixture.js";

type DesignatorUse = { label: Place; target: Place };
type DesignatorFixture = {
  language: "java" | "csharp";
  sources: Sources;
  decoy: Place;
  designators: readonly DesignatorUse[];
  values: Readonly<Record<string, Place>>;
};

export const DESIGNATOR_USES_FIXTURES: Record<DesignatorFixture["language"], DesignatorFixture> = {
  java: {
    language: "java",
    sources: {
      "defs/Defs.java": "package defs;\npublic class Defs { public static final int shared = 7; }\n",
      "app/Ann.java": "package app;\npublic @interface Ann { int shared() default 0; int other() default 0; }\n",
      "app/Main.java": `package app;
import static defs.Defs.shared;
public class Main {
  @Ann(shared = 1) void labelOnly() { @Ann(shared = 2) int x = 0; }
  @Ann(other = shared) void valueOnly() {}
  int read() { return shared; }
  void labelInBody() { @Ann(shared = 3) int y = 0; }
}
`,
    },
    decoy: { file: "defs/Defs.java", line: 2, token: "shared" },
    designators: [
      {
        label: { file: "app/Main.java", line: 4, token: "shared" },
        target: { file: "app/Ann.java", line: 2, token: "shared" },
      },
      {
        label: { file: "app/Main.java", line: 4, token: "shared", nth: 2 },
        target: { file: "app/Ann.java", line: 2, token: "shared" },
      },
      {
        label: { file: "app/Main.java", line: 7, token: "shared" },
        target: { file: "app/Ann.java", line: 2, token: "shared" },
      },
    ],
    values: {
      valueOnly: { file: "app/Main.java", line: 5, token: "shared" },
      read: { file: "app/Main.java", line: 6, token: "shared" },
    },
  },
  csharp: {
    language: "csharp",
    sources: {
      "Lib.cs": `namespace Lib {
  public class Dest { public int Value; }
  public class Opts { public int Dest; }
  public static class Api { public static int G(int Dest = 0, int other = 0) => Dest + other; }
}
`,
      "Main.cs": `using Dest = Lib.Dest;
using Lib;
class Main {
  int LabelOnly() { return Api.G(Dest: 1); }
  object InitOnly() { return new Opts { Dest = 2 }; }
  object ValueOnly() { return new Dest(); }
}
`,
    },
    decoy: { file: "Lib.cs", line: 2, token: "Dest" },
    designators: [
      { label: { file: "Main.cs", line: 4, token: "Dest" }, target: { file: "Lib.cs", line: 4, token: "Dest" } },
      { label: { file: "Main.cs", line: 5, token: "Dest" }, target: { file: "Lib.cs", line: 3, token: "Dest" } },
    ],
    values: { ValueOnly: { file: "Main.cs", line: 6, token: "Dest" } },
  },
};

export async function expectDesignatorUses(
  project: Batch3Fixture,
  index: ProjectIndex,
  fixture: DesignatorFixture,
): Promise<void> {
  for (const { label, target } of fixture.designators) await expectGoto(project, index, label, target);
  for (const value of Object.values(fixture.values)) await expectGoto(project, index, value, fixture.decoy);

  const { decoy } = fixture;
  const answer = await goToDefinition(index, { file: project.files[decoy.file]!, ...placeOf(project.sources, decoy) });
  expect(answer.status).toBe("ok");
  if (answer.status !== "ok") return;
  const decoyId = defNodeId(answer.definition);
  const graph = await buildSymbolGraphDetailed(index, { logLevel: "silent" });
  const uses = graph.edges.flatMap((edge) =>
    edge.label === "uses" && edge.to === decoyId ? [graph.nodes.get(edge.from)?.name] : [],
  );
  expect(uses.sort()).toEqual(Object.keys(fixture.values).sort());
}
