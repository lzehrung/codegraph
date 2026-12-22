import { excerpt, renderJson } from "./doc-examples-format.mjs";
import { commandExample, programExample } from "./tour-examples.mjs";

const PAGE = "docs/chunking.md";
const BUDGET = ["--min-tokens", "20", "--max-tokens", "60"];

/**
 * The chunk with a given name, as `codegraph chunk --json` printed it, without its `text`: that field holds line
 * breaks as `\n` escapes, which the privacy check reads as Windows paths.
 */
const chunkNamed = (name) => (raw) => {
  const chunk = JSON.parse(raw).find((candidate) => candidate.name === name);
  const fields = Object.fromEntries(Object.keys(chunk).map((key) => [key, key !== "text"]));
  return renderJson(excerpt(chunk, Object.fromEntries(Object.entries(fields).filter(([, keep]) => keep))));
};

/**
 * Examples for `docs/chunking.md`: one file split by the CLI, the printed JSON of one chunk, and a program that
 * compares a fixed-size split with a semantic split after an edit.
 */
export function chunkingExamples({ tour }) {
  const example = (id, ...steps) => commandExample(tour, { id, page: PAGE, state: "pristine", steps });
  return [
    example("chunking-cli", { args: ["chunk", "src/handler.ts", ...BUDGET] }),
    programExample(tour, { id: "chunking-output", page: PAGE, file: "chunking.mts" }),
    example("chunking-json", {
      args: ["chunk", "src/handler.ts", ...BUDGET, "--json"],
      shape: chunkNamed("HttpError"),
    }),
  ];
}
