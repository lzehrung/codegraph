import { excerpt, keepItems, renderJson } from "./doc-examples-format.mjs";
import { commandExample, diffExample } from "./tour-examples.mjs";

const PAGE = "docs/agent-workflows.md";
const PRICE_HELPER = "symbol:src%2Fpricing.ts:priceWithTax:3:17";
const START = { range: { start: { line: true, column: true } } };
const CHANGED_SYMBOLS = {
  changedSymbols: {
    name: true,
    signatureChanged: true,
    callCompatibility: {
      status: true,
      callsiteFile: true,
      callsiteRange: { start: { line: true } },
      expected: { minArgs: true },
      actual: { argCount: true },
    },
  },
};

/**
 * Parses a command's JSON, applies `edit` to the parsed value when given, and prints the excerpt that `shape` names.
 * Omitted fields leave a `...` marker except inside the keys in `quiet`.
 */
const jsonView =
  (shape, { quiet = [], edit = (value) => value } = {}) =>
  (raw) =>
    renderJson(excerpt(edit(JSON.parse(raw)), shape, { quiet }));

/** Keeps the changed symbols that carry call-compatibility facts, so the excerpt shows the changed signature. */
const withCompatibility = (value) => ({
  ...value,
  changedSymbols: keepItems(value.changedSymbols, (symbol) => Boolean(symbol.callCompatibility)),
});

/**
 * Examples for `docs/agent-workflows.md`: one complete task on the sample project, changing the price helper. An agent
 * reads JSON, so each step shows the fields it uses. The edits are the sample project's scripted working-tree states.
 */
export function workflowExamples({ tour }) {
  const example = (id, state, ...steps) => commandExample(tour, { id, page: PAGE, state, steps });
  return [
    example("workflow-symbols", "pristine", {
      args: ["symbols", "priceWithTax", "--json"],
      shape: jsonView(
        { symbols: { handle: true, qualifiedName: true, kind: true, exported: true }, totalCandidates: true },
        { quiet: ["symbols"] },
      ),
    }),
    example("workflow-refs", "pristine", {
      args: ["refs", PRICE_HELPER, "--json"],
      shape: jsonView(
        { references: { file: true, ...START }, referenceCoverage: true },
        { quiet: ["references", "range"] },
      ),
    }),
    example("workflow-callers", "pristine", {
      args: ["callers", PRICE_HELPER, "--json"],
      shape: jsonView(
        {
          entries: {
            symbol: { name: true, location: { file: true } },
            callsites: { file: true, ...START },
            depth: true,
          },
        },
        { quiet: ["entries", "range"] },
      ),
    }),
    diffExample(tour, { id: "workflow-edit-first", page: PAGE, state: "service-updated" }),
    example("workflow-impact-first", "service-updated", {
      args: ["impact", "--json"],
      shape: jsonView(CHANGED_SYMBOLS, { quiet: ["changedSymbols", "callsiteRange"], edit: withCompatibility }),
    }),
    {
      id: "workflow-edit-second",
      page: PAGE,
      language: "diff",
      run: () => Promise.resolve(tour.diff("done", ["src/invoice.ts"])),
    },
    example("workflow-impact-second", "done", {
      args: ["impact", "--json"],
      shape: jsonView(CHANGED_SYMBOLS, { quiet: ["changedSymbols", "callsiteRange"], edit: withCompatibility }),
    }),
    example("workflow-review", "done", {
      args: ["review", "--json"],
      shape: jsonView({ summary: true, riskSummary: true, candidateTests: true }),
    }),
    example("workflow-affected", "done", { args: ["affected", "--base", "HEAD", "--head", "WORKTREE", "--quiet"] }),
  ];
}
