import fs from "node:fs";
import path from "node:path";
import { excerpt, renderJson, splitLines } from "./doc-examples-format.mjs";
import { commandExample } from "./tour-examples.mjs";

const PAGE = "docs/how-it-works.md";
const PRICE_HELPER_CALL = "src/invoice.ts:6:19";

/** Lines of a sample-project file with their numbers, and one `...` line for each skipped run. */
function sourceLines(tour, { id, file, lines }) {
  return {
    id,
    page: PAGE,
    language: "typescript",
    run() {
      const text = fs.readFileSync(path.join(tour.state("pristine"), ...file.split("/")), "utf8");
      const all = splitLines(text);
      const shown = [`// ${file}`];
      let previous = 0;
      for (const number of lines) {
        if (number > previous + 1) shown.push("// ...");
        shown.push(`${String(number).padStart(2)}  ${all[number - 1]}`);
        previous = number;
      }
      return Promise.resolve(shown.join("\n"));
    },
  };
}

/**
 * The detailed symbol graph that `codegraph graph --symbols-detailed --json` prints numbers its files and symbols.
 * This view names them and keeps the edges that run from the symbols of `fromFile` to the function `target`.
 */
function edgesInto(graph, { target, fromFile }) {
  const label = ({ name, kind, file }) => `${name} (${kind}, ${graph.files[file]})`;
  const bySymbol = new Map(graph.symbols.map((symbol) => [symbol.id, symbol]));
  const goal = graph.symbols.find((symbol) => symbol.name === target && symbol.kind === "function");
  return graph.symbolEdges
    .filter((edge) => edge.to === goal.id && graph.files[bySymbol.get(edge.from).file] === fromFile)
    .map(({ from, to, label: kind, site }) => {
      const edge = { from: label(bySymbol.get(from)), to: label(bySymbol.get(to)), label: kind };
      if (!site) return edge;
      return { ...edge, site: `${site.file}:${site.range.start.line}:${site.range.start.column}` };
    });
}

/**
 * Examples for `docs/how-it-works.md`: one answer followed from a source line to a graph edge and a caller list, and
 * one reference answer that stays `partial`.
 */
export function howItWorksExamples({ tour }) {
  const example = (id, ...steps) => commandExample(tour, { id, page: PAGE, state: "pristine", steps });
  const graph = tour.run("pristine", ["graph", "--symbols-detailed", "--json"]);
  return [
    sourceLines(tour, { id: "how-source", file: "src/invoice.ts", lines: [1, 6] }),
    example("how-goto", {
      args: ["goto", PRICE_HELPER_CALL, "--json"],
      shape: (raw) =>
        renderJson(
          excerpt(
            JSON.parse(raw),
            {
              status: true,
              definition: { file: true, localName: true, kind: true, range: { start: { line: true, column: true } } },
              via: true,
              provenance: true,
            },
            { quiet: ["definition"] },
          ),
        ),
    }),
    {
      id: "how-edges",
      page: PAGE,
      language: "json",
      async run() {
        const edges = edgesInto(JSON.parse(tour.clean("pristine", await graph)), {
          target: "priceWithTax",
          fromFile: "src/invoice.ts",
        });
        return `// codegraph graph --symbols-detailed --json: edges from src/invoice.ts into priceWithTax\n${renderJson(edges)}`;
      },
    },
    example("how-callers", { args: ["callers", "src/pricing.ts::priceWithTax"] }),
    example("how-partial", { args: ["refs", "src/order-service.ts::createOrder"] }),
  ];
}
