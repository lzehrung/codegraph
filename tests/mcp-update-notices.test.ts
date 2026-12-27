import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startCodegraphMcpHttpServer } from "../src/mcp/server.js";
import { checkForUpdate } from "../src/update-notice.js";
import { getCodegraphPackageIdentity } from "../src/util/package-info.js";
import { runCliOrThrow } from "./helpers/cli.js";
import { mkTmpDir } from "./helpers/filesystem.js";
import { createStdioTransport } from "./helpers/stdio.js";

const identity = getCodegraphPackageIdentity();
const latestVersion = `3.${Number(identity.version.split(".")[1]) + 1}.0`;
const updateLine = `Update available: Codegraph ${latestVersion}. Run in the Codegraph checkout: git pull --ff-only && npm install && npm run build`;
let root: string;
let project: string;
let userCache: string;

beforeEach(async () => {
  root = await mkTmpDir("codegraph-mcp-update-");
  project = path.join(root, "project");
  userCache = path.join(root, "user-cache");
  await fsp.mkdir(project);
  for (const name of ["CI", "CODEGRAPH_NO_UPDATE_CHECK", "NODE_ENV", "VITEST"]) vi.stubEnv(name, undefined);
  for (const name of ["LOCALAPPDATA", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) vi.stubEnv(name, userCache);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fsp.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function seedUpdateCache(at: number): Promise<void> {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(Response.json({ versions: { [latestVersion]: {} } }));
  await expect(checkForUpdate(identity, { now: () => at, fetch })).resolves.toMatchObject({ latestVersion });
}

it("HTTP server metadata shows only fresh cached notices and never checks the registry", async () => {
  const originalFetch = globalThis.fetch;
  const outboundUrls: string[] = [];
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== "127.0.0.1") {
      outboundUrls.push(url.href);
      throw new Error("MCP must not check the registry");
    }
    return originalFetch(input, init);
  });

  async function expectDescription(description: string | undefined): Promise<void> {
    const server = await startCodegraphMcpHttpServer({
      root: project,
      host: "127.0.0.1",
      port: 0,
      warmup: "off",
      watch: false,
    });
    const client = new Client({ name: "update-http-test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
      expect(client.getServerVersion()).toMatchObject({ name: "codegraph", version: identity.version });
      expect(client.getServerVersion()?.description).toBe(description);
    } finally {
      try {
        await client.close();
      } finally {
        await server.close();
      }
    }
  }

  await expectDescription(undefined);
  await seedUpdateCache(Date.now() - 25 * 60 * 60 * 1_000);
  await expectDescription(undefined);
  await seedUpdateCache(Date.now());
  await expectDescription(updateLine);
  vi.stubEnv("CODEGRAPH_NO_UPDATE_CHECK", "1");
  await expectDescription(undefined);
  expect(outboundUrls).toEqual([]);
});

it("stdio serve forwards cached server metadata without contacting the registry", async () => {
  await seedUpdateCache(Date.now());
  await fsp.writeFile(path.join(project, "example.ts"), "export const example = 1;\n");
  const preload = path.join(root, "registry-guard.mjs");
  const requestLog = path.join(root, "registry-requests.txt");
  await fsp.writeFile(
    preload,
    `import { appendFileSync } from "node:fs";
const originalFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== "127.0.0.1") {
    appendFileSync(${JSON.stringify(requestLog)}, url.href + "\\n");
    throw new Error("MCP must not check the registry");
  }
  return originalFetch(input, init);
};
`,
  );
  const client = new Client({ name: "update-stdio-test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  const transport = createStdioTransport({
    command: process.execPath,
    args: [
      path.resolve("dist", "cli.js"),
      "mcp",
      "serve",
      "--root",
      project,
      "--stdio",
      "--no-warmup",
      "--no-watch",
      "--cache",
      "off",
    ],
    env: {
      LOCALAPPDATA: userCache,
      XDG_CACHE_HOME: userCache,
      XDG_STATE_HOME: userCache,
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    },
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    const file = await client.callTool({ name: "get_file", arguments: { file: "example.ts" } });
    expect(file.isError).not.toBe(true);
    expect(client.getServerVersion()).toMatchObject({ version: identity.version, description: updateLine });
  } finally {
    try {
      await client.close();
    } finally {
      await runCliOrThrow(["server", "stop", "--root", project]);
    }
  }
  await expect(fsp.stat(requestLog)).rejects.toMatchObject({ code: "ENOENT" });
});
