import { splitLines } from "./doc-examples-format.mjs";
import { commandExample } from "./tour-examples.mjs";

const PAGE = "docs/search.md";

/** Drops the copyable `follow-up:` lines that end each result, so a block compares only ranks, scores, and reasons. */
const withoutFollowUps = (raw) =>
  splitLines(raw)
    .filter((line) => !line.startsWith("   follow-up:"))
    .join("\n");

/**
 * Examples for `docs/search.md`, on the sample project: the same word in each search mode, then one full ranked
 * result whose lines the page explains.
 */
export function searchExamples({ tour }) {
  const example = (id, ...steps) => commandExample(tour, { id, page: PAGE, state: "pristine", steps });
  const mode = (name, limit, ...extra) => ({
    args: ["search", "tax", ...(name ? ["--mode", name] : []), ...extra, "--limit", String(limit)],
    shape: withoutFollowUps,
  });
  return [
    example(
      "search-modes",
      mode(undefined, 3),
      mode("symbol", 2),
      mode("path", 2),
      mode("text", 2),
      mode("graph", 2, "--from", "src/invoice.ts"),
    ),
    example("search-result", { args: ["search", "price with tax", "--limit", "1"] }),
  ];
}
