import { headLines, keepBlocks, keepLines } from "./doc-examples-format.mjs";
import { commandExample, sourceExample } from "./tour-examples.mjs";

const PAGE = "docs/cli.md";
const startsWithBlock =
  (...titles) =>
  (block) =>
    titles.some((title) => block.startsWith(`${title}\n`));

/**
 * Examples for `docs/cli.md`: one command per question, run on the sample project. The `signature` state is a working
 * tree that adds a `discount` parameter to `priceWithTax` and updates no caller.
 */
export function cliExamples({ tour }) {
  const example = (id, state, ...steps) => commandExample(tour, { id, page: PAGE, state, steps });
  return [
    sourceExample(tour, {
      id: "cli-tour-source",
      page: PAGE,
      language: "typescript",
      files: ["src/pricing.ts"],
    }),
    example("cli-orient", "pristine", { args: ["orient", "--root", ".", "--budget", "small"] }),
    example("cli-symbols", "pristine", { args: ["symbols", "priceWithTax"] }),
    example("cli-goto", "pristine", { args: ["goto", "src/invoice.ts:6:19"] }),
    example("cli-refs", "pristine", { args: ["refs", "src/pricing.ts::priceWithTax"] }),
    example("cli-callers", "pristine", { args: ["callers", "src/pricing.ts::priceWithTax", "--depth", "2"] }),
    example("cli-deps", "pristine", { args: ["rdeps", "src/pricing.ts", "--depth", "2"] }),
    example("cli-cycles", "pristine", {
      args: ["cycles"],
      shape: (raw) => keepLines(raw, (line) => !/^ {2}Incoming edges:|^ {4}tests\//u.test(line)),
    }),
    example("cli-impact", "signature", {
      args: ["impact"],
      shape: (raw) => keepBlocks(raw, (block) => block.startsWith("src/") || block.startsWith("Call compatibility:")),
    }),
    example("cli-review", "signature", {
      args: ["review"],
      shape: (raw) =>
        keepBlocks(raw, (block) => !/^(?:Markdown links|Review tasks|Call compatibility):\n/u.test(block)),
    }),
    example(
      "cli-affected",
      "signature",
      { args: ["affected", "--base", "HEAD", "--head", "WORKTREE"] },
      { args: ["affected", "--base", "HEAD", "--head", "WORKTREE", "--depth", "2"] },
    ),
    example(
      "cli-rename-preview",
      "pristine",
      { args: ["rename-preview", "src/pricing.ts::priceWithTax", "grossPrice"] },
      {
        args: ["rename-preview", "src/order-service.ts::createOrder", "placeOrder"],
        shape: (raw) => keepLines(raw, (line) => /^(?:Safe:|Unsafe sites:| {2}unaccounted_occurrence )/u.test(line)),
      },
    ),
    example("cli-search", "pristine", {
      args: ["search", "price with tax", "--limit", "3"],
      shape: (raw) => headLines(raw, 3),
    }),
    example("cli-explore", "pristine", {
      args: ["explore", "price with tax"],
      shape: (raw) => keepBlocks(raw, startsWithBlock("Blast radius")),
    }),
    example("cli-duplicates", "pristine", {
      args: ["duplicates"],
      shape: (raw) => keepLines(raw, (line) => /^(?:Duplicate groups shown:|1\. )/u.test(line)),
    }),
    example("cli-chunk", "pristine", {
      args: ["chunk", "src/order-service.ts", "--min-tokens", "30", "--max-tokens", "100"],
      shape: (raw) => keepLines(raw, (line) => !/ import \(/u.test(line)),
    }),
    example("cli-doctor", "pristine", {
      args: ["doctor"],
      shape: (raw) =>
        keepLines(raw, (line) =>
          /^(?:Engine:| {2}(?:Rust|TypeScript)\b|Native:| {2}Available:| {2}Native grammar language ids:| {4}- (?:c|cpp|csharp)$)/u.test(
            line,
          ),
        ),
    }),
    example("cli-implementations", "pristine", { args: ["implementations", "src/repository.ts::OrderRepository"] }),
  ];
}
