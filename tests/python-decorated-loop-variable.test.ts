import { describe, expect, it } from "vitest";
import { buildSymbolGraphDetailed } from "../src/index.js";
import { closeDiskCacheDatabase } from "../src/indexer/build-cache.js";
import { eachIndexMode, withBatch3Fixture } from "./helpers/csharp-java-batch3-fixture.js";
import { markedSource } from "./helpers/marked-source.js";

/** A loop variable that comes before a decorated function of the same name is not the function the decorator reaches. */
const DECORATED = markedSource("decorated.py", [
  "def decorate(function):",
  "    return function",
  "",
  "",
  "def run(rows):",
  "    for handler in rows:  # loop",
  "        print(handler)",
  "",
  "",
  "@decorate",
  "def handler(value):  # decorated",
  "    return value",
  "",
]);

describe("Python decorated function beside a loop variable", () => {
  it("draws the decorator edge from the decorated function in every index mode", async () => {
    await withBatch3Fixture("cg-py-decorated-", { [DECORATED.name]: DECORATED.text }, async (fixture) => {
      try {
        await eachIndexMode(fixture, async (index) => {
          const graph = await buildSymbolGraphDetailed(index);
          const edges = graph.edges.filter((edge) => edge.label === "decorates");
          expect(edges.length).toBe(1);
          const from = graph.nodes.get(edges[0]!.from);
          expect([from?.kind, from?.name]).toEqual(["function", "handler"]);
          expect(graph.nodes.get(edges[0]!.to)?.name).toBe("decorate");
        });
      } finally {
        closeDiskCacheDatabase(fixture.root);
      }
    });
  });
});
