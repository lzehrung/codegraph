import { describe, expect, it } from "vitest";
import { expectGoto, expectReferences, withBatch3Fixture } from "./helpers/csharp-java-batch3-fixture.js";
import { markedSource } from "./helpers/marked-source.js";
import { editKeys, placeKeys, previewRenameAt } from "./helpers/rename-edits.js";
import { coldSnapshot, detailedEdges } from "./helpers/warm-builds.js";
import { byEngine, useTypeScriptEngine } from "./helpers/engine.js";

describe("Python forward annotations", () => {
  it.each(["from __future__ import annotations", ""])("links unique later declarations (%j)", async (future) => {
    const source = markedSource("models.py", [
      future,
      "class Earlier: pass  # earlier declaration",
      "def old(value: Earlier): return value  # earlier use",
      "def forward(value: Later) -> list[Later]: return [value.render()]  # forward use",
      'def quoted(value: "Later"): return value  # quoted use',
      'description = "Later"  # ordinary string',
      "class Later:  # later declaration",
      "    def render(self): return 1  # member",
      "class Earlier: pass  # later decoy",
      "class Container:",
      "    def scope(self, value: Inner) -> Inner: return value  # own class use",
      "    class Inner: pass  # own class declaration",
      "class Other:",
      "    class Inner: pass  # unrelated class declaration",
      "def callable_use(value: target): return value  # callable annotation",
      "def target(): return 1  # callable declaration",
      "",
    ]);
    await withBatch3Fixture(
      "cg-python-forward-",
      {
        [source.name]: source.text,
        "decoy.py": "class Later:\n    def render(self): return -1\n",
      },
      async (fixture) => {
        const snapshot = await coldSnapshot(fixture.root);
        const target = source.at("Later", "# later declaration");
        const uses = [
          source.at("Later", "# forward use"),
          source.at("Later", "# forward use", 2),
          source.at("Later", "# quoted use"),
        ];
        for (const use of uses) await expectGoto(fixture, snapshot.index, use, target);
        await expectGoto(
          fixture,
          snapshot.index,
          source.at("Earlier", "# earlier use"),
          source.at("Earlier", "# earlier declaration"),
        );
        await expectGoto(
          fixture,
          snapshot.index,
          source.at("target", "# callable annotation"),
          source.at("target", "# callable declaration"),
        );
        const inner = source.at("Inner", "# own class declaration");
        const innerUses = [source.at("Inner", "# own class use"), source.at("Inner", "# own class use", 2)];
        for (const use of innerUses) await expectGoto(fixture, snapshot.index, use, inner);
        await expectReferences(fixture, snapshot.index, inner, [inner, ...innerUses], "complete");
        const other = source.at("Inner", "# unrelated class declaration");
        await expectReferences(fixture, snapshot.index, other, [other], "complete");
        await expectReferences(fixture, snapshot.index, target, [target, ...uses], "complete");
        const rename = await previewRenameAt(fixture, snapshot.index, snapshot, target);
        expect(rename.safe).toBe(byEngine("a Python class that a text names", true, false));
        expect(editKeys(fixture, rename)).toEqual(placeKeys(fixture.sources, [target, ...uses]));
        const member = source.at("render", "# member");
        const call = source.at("render", "# forward use");
        await expectGoto(fixture, snapshot.index, call, member);
        expect(
          detailedEdges(fixture.root, snapshot.symbolGraph, "calls").filter((edge) =>
            edge.startsWith("models.py:forward ->"),
          ),
        ).toEqual([`models.py:forward -> models.py:render @${placeKeys(fixture.sources, [call])[0]}`]);
      },
    );
  });

  it("withholds competing later names and keeps their renames unsafe", async () => {
    useTypeScriptEngine("a Python name with several bindings");
    const source = markedSource("models.py", [
      "from __future__ import annotations",
      'def f(value: Conflict) -> "Conflict": return value  # ambiguous use',
      "class Conflict: pass  # first declaration",
      "class Conflict: pass  # second declaration",
      "def g(value: Mixed): return value  # mixed use",
      "class Mixed: pass  # mixed class",
      "Mixed = 0  # mixed assignment",
      "",
    ]);
    await withBatch3Fixture("cg-python-forward-ambiguous-", { [source.name]: source.text }, async (fixture) => {
      const snapshot = await coldSnapshot(fixture.root);
      for (const nth of [1, 2]) {
        await expectGoto(fixture, snapshot.index, source.at("Conflict", "# ambiguous use", nth), "not_found");
      }
      for (const marker of ["# first declaration", "# second declaration"]) {
        const declaration = source.at("Conflict", marker);
        await expectReferences(fixture, snapshot.index, declaration, [declaration], "partial");
        const rename = await previewRenameAt(fixture, snapshot.index, snapshot, declaration);
        expect(rename.safe).toBe(false);
      }
      await expectGoto(fixture, snapshot.index, source.at("Mixed", "# mixed use"), "not_found");
      for (const marker of ["# mixed class", "# mixed assignment"]) {
        const declaration = source.at("Mixed", marker);
        await expectReferences(fixture, snapshot.index, declaration, [declaration], "partial");
        expect((await previewRenameAt(fixture, snapshot.index, snapshot, declaration)).safe).toBe(false);
      }
    });
  });
});
