export const exampleDocs = [
  "README.md",
  "docs/library-api.md",
  "docs/chunking.md",
  "docs/caching-and-graphs.md",
  "docs/agent-workflows.md",
  "packages/codegraph-core/README.md",
];

export const exampleDeclarations = {
  "@lzehrung/codegraph": ["dist/index.d.ts"],
  "@lzehrung/codegraph/agent": ["dist/agent.d.ts"],
  "@lzehrung/codegraph/mcp": ["dist/mcp.d.ts"],
  "@lzehrung/codegraph-core": ["packages/codegraph-core/dist/index.d.ts"],
  "@lzehrung/codegraph-core/agent": ["packages/codegraph-core/dist/agent.d.ts"],
};

export const packageDocs = {
  skill: "codegraph-skill/codegraph/SKILL.md",
  libraryApi: "docs/library-api.md",
  cli: "docs/cli.md",
  search: "docs/search.md",
};

export const asciiDocs = [
  "README.md",
  "AGENTS.md",
  "PUBLISHING.md",
  "docs/installation.md",
  packageDocs.cli,
  packageDocs.libraryApi,
  "docs/chunking.md",
  "docs/agent-workflows.md",
  "docs/how-it-works.md",
  "docs/caching-and-graphs.md",
  packageDocs.skill,
];

export const docsTestInputs = {
  "tests/docs-examples.test.ts": exampleDocs,
  "tests/package-metadata.test.ts": [...asciiDocs, packageDocs.search],
};
