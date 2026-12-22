import { excerpt, renderJson } from "./doc-examples-format.mjs";

const PAGE = "docs/mcp.md";
const PRICE_HELPER = "symbol:src%2Fpricing.ts:priceWithTax:3:17";
const CREATE_ORDER = "symbol:src%2Forder-service.ts:createOrder:15:3";

const START = { range: { start: { line: true, column: true } } };
const REFERENCES = { file: true, ...START, "importBinding?": true };

/**
 * The page's conversation: each call is `[tool, arguments]`, with the fields the page reads from the answer and the
 * keys whose omitted fields leave no `...` marker. They run in this order against one real server.
 */
const CALLS = [
  {
    id: "mcp-call-symbols",
    call: ["workspace_symbols", { query: "priceWithTax" }],
    shape: {
      freshness: true,
      query: true,
      symbols: { handle: true, qualifiedName: true, kind: true, location: { file: true, ...START }, exported: true },
      totalCandidates: true,
    },
    quiet: ["symbols", "range"],
  },
  {
    id: "mcp-call-refs",
    call: ["refs", { handle: PRICE_HELPER }],
    shape: { references: REFERENCES, truncated: true, referenceCoverage: true },
    quiet: ["references", "range"],
  },
  {
    id: "mcp-call-deps",
    call: ["file_deps", { direction: "rdeps", file: "src/pricing.ts", depth: 1 }],
    shape: { reverseDependencies: true, truncated: true },
    quiet: [],
  },
  {
    id: "mcp-call-partial",
    call: ["refs", { handle: CREATE_ORDER }],
    shape: { references: REFERENCES, truncated: true, referenceCoverage: true },
    quiet: ["references", "range"],
  },
  {
    id: "mcp-call-read",
    call: ["get_file", { file: "scripts/seed.js", offset: 2, limit: 1 }],
    shape: { file: true, text: true, page: true },
    quiet: [],
  },
];

/**
 * Examples for `docs/mcp.md`. One real `codegraph mcp serve` process answers all calls; each block shows a call as
 * the client sent it (tool and arguments) and the server's JSON answer, trimmed to the fields the page reads.
 */
export function mcpExamples({ tour }) {
  const session = tour.mcp(
    "pristine",
    CALLS.map(({ call }) => call),
  );
  return CALLS.map(({ id, shape, quiet }, index) => ({
    id,
    page: PAGE,
    language: "json",
    async run() {
      const { name, arguments: args, text } = (await session)[index];
      const trimmed = excerpt(JSON.parse(tour.clean("pristine", text)), shape, { quiet });
      return `// tools/call ${name} ${JSON.stringify(args)}\n${renderJson(trimmed)}`;
    },
  }));
}
