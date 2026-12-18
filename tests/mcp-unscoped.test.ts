import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client, StreamableHTTPClientTransport, type ListToolsResult } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MCP_ROOT_PREFLIGHT_LIMITS } from "../src/mcp/root-preflight.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";

const cli = path.resolve("dist", "bin", "cli.js");
const roots = createTempRootRegistry();
const timeout = 10_000;
const remedies =
  "Select one project with --root <project>, configure projects with --workspace <config>, " +
  "or intentionally permit this root with --allow-parent-root.";

type CheckClient = (client: Client) => Promise<void>;
type Launch = { args: string[]; cwd: string; env: Record<string, string>; legacy?: boolean | undefined };

function makeClient(legacy: boolean | undefined): Client {
  return new Client(
    { name: "unscoped-root-test", version: "1.0.0" },
    { versionNegotiation: { mode: legacy ? "legacy" : "auto" } },
  );
}

async function stdioConversation({ args, cwd, env, legacy }: Launch, check: CheckClient): Promise<string> {
  const client = makeClient(legacy);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    cwd,
    env,
    stderr: "pipe",
  });
  const errors: Error[] = [];
  client.onerror = (error) => errors.push(error);
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  try {
    await client.connect(transport, { timeout }).catch((error: unknown) => {
      throw new Error(`Stdio initialization failed:\n${stderr}`, { cause: error });
    });
    await check(client);
  } finally {
    await client.close();
  }
  expect(errors).toEqual([]);
  return stderr;
}

async function httpConversation({ args, cwd, env, legacy }: Launch, check: CheckClient): Promise<string> {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const listening = Promise.withResolvers<string>();
  const stopped = Promise.withResolvers<void>();
  const client = makeClient(legacy);
  let stderr = "";
  let stdout = "";
  // The real subprocess signals readiness on stderr; bound that wait if neither readiness nor exit arrives.
  const deadline = AbortSignal.timeout(timeout);
  const onTimeout = (): void => listening.reject(new Error(`HTTP startup timed out:\n${stderr}`));
  deadline.addEventListener("abort", onTimeout);
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
    const url = /Codegraph MCP HTTP server listening at (http:\/\/127\.0\.0\.1:\d+\/mcp)\r?\n/.exec(stderr)?.[1];
    if (url) listening.resolve(url);
  });
  child.once("error", listening.reject);
  child.once("close", (code) => {
    listening.reject(new Error(`HTTP process exited before listening (code ${code}):\n${stderr}`));
    stopped.resolve();
  });
  try {
    const url = await listening.promise;
    await client.connect(new StreamableHTTPClientTransport(new URL(url)), { timeout });
    await check(client);
  } finally {
    deadline.removeEventListener("abort", onTimeout);
    try {
      await client.close();
    } finally {
      child.kill();
      await stopped.promise;
    }
  }
  expect(stdout).toBe("");
  return stderr;
}

async function createStartupProbe(scratch: string, root: string, filesystemRoot: boolean): Promise<string> {
  const activity = path.join(scratch, "activity.log");
  const probe = path.join(scratch, "observe-startup.mjs");
  await fsp.writeFile(activity, "");
  await fsp.writeFile(
    probe,
    [
      'import childProcess from "node:child_process";',
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      'import path from "node:path";',
      `const record = (event) => fs.appendFileSync(${JSON.stringify(activity)}, event + "\\n");`,
      'process.once("exit", (code) => record("exit:" + code));',
      "const spawn = childProcess.spawn;",
      "childProcess.spawn = (command, args, options) => {",
      '  if (Array.isArray(args) && args.includes("--codegraph-shared-owner")) record("owner");',
      "  return spawn(command, args, options);",
      "};",
      "const watch = fs.watch;",
      'fs.watch = (...args) => { record("watch"); return watch(...args); };',
      "syncBuiltinESMExports();",
      // Give only this scratch directory the dirname identity of a volume root. A regression that
      // proceeds to watch or index it still cannot reach a real filesystem root.
      ...(filesystemRoot
        ? [
            `const root = await fs.promises.realpath(${JSON.stringify(root)});`,
            "const dirname = path.dirname;",
            "path.dirname = (directory) => directory === root ? root : dirname(directory);",
          ]
        : []),
    ].join("\n"),
  );
  return probe;
}

function isolatedEnv(scratch: string): Record<string, string> {
  const state = path.join(scratch, "state");
  return { NODE_DISABLE_COMPILE_CACHE: "1", LOCALAPPDATA: state, XDG_STATE_HOME: state };
}

let scopedTools: ListToolsResult["tools"];
beforeAll(async () => {
  const root = await roots.create("cg-mcp-unscoped-project-");
  await fsp.writeFile(path.join(root, "main.ts"), "export const selectedProject = 1;\n");
  await httpConversation(
    {
      args: [cli, "mcp", "serve", "--port", "0", "--host", "127.0.0.1", "--no-warmup", "--no-watch", "--cache", "off"],
      cwd: root,
      env: isolatedEnv(root),
    },
    async (client) => {
      scopedTools = (await client.listTools(undefined, { timeout })).tools;
    },
  );
});
afterAll(() => roots.cleanup());

describe.each([
  { transport: "stdio", conversation: stdioConversation, options: ["--stdio"] },
  { transport: "HTTP", conversation: httpConversation, options: ["--port", "0", "--host", "127.0.0.1"] },
])("unscoped MCP over $transport", ({ transport, conversation, options }) => {
  it.each([
    {
      name: "a home-like root over the discovery budget",
      why: ["MCP root scope unknown", "directory-depth discovery budget exceeded"],
      async prepare(root: string) {
        const nested = Array.from({ length: MCP_ROOT_PREFLIGHT_LIMITS.directoryDepth + 1 }, () => "d").join("/");
        await fsp.mkdir(path.join(root, ".config", nested), { recursive: true });
      },
    },
    {
      name: "a parent of two projects",
      why: ["MCP project selection required", '"alpha"', '"beta"', "not a complete inventory"],
      legacy: true,
      async prepare(root: string) {
        await fsp.mkdir(path.join(root, "alpha", ".git"), { recursive: true });
        await fsp.mkdir(path.join(root, "beta", ".git"), { recursive: true });
      },
    },
    {
      name: "a filesystem root",
      why: ["MCP project selection required", "it is a filesystem root, not a project"],
      filesystemRoot: true,
    },
  ])("keeps $name connected without starting analysis", async ({ why, filesystemRoot, legacy, prepare }) => {
    const scratch = await roots.create("cg-mcp-unscoped-");
    const root = path.join(scratch, "root");
    const cache = path.join(scratch, "cache");
    const env = isolatedEnv(scratch);
    await fsp.mkdir(root);
    await prepare?.(root);
    await fsp.writeFile(path.join(root, "main.ts"), "export const mustNotRead = 1;\n");
    // Neither project configuration nor any of the build/watch resources may load for a rejected root.
    await fsp.writeFile(path.join(root, "codegraph.config.json"), "invalid JSON");
    const probe = await createStartupProbe(scratch, root, Boolean(filesystemRoot));
    let diagnostic = "";
    const stderr = await conversation(
      {
        args: [
          "--import",
          pathToFileURL(probe).href,
          cli,
          "mcp",
          "serve",
          "--root",
          ".",
          "--cache",
          "disk",
          "--cache-dir",
          cache,
          ...options,
        ],
        cwd: root,
        env,
        legacy,
      },
      async (client) => {
        expect(client.getServerVersion()).toMatchObject({ name: "codegraph" });
        expect((await client.listTools(undefined, { timeout })).tools).toEqual(scopedTools);
        const result = await client.callTool({ name: "get_file", arguments: { file: "main.ts" } }, { timeout });
        expect(result.isError).toBe(true);
        expect(result.content).toHaveLength(1);
        const content = result.content[0];
        if (content?.type !== "text") throw new Error("Expected a text tool error.");
        diagnostic = content.text;
        for (const message of [...why, remedies]) expect(diagnostic).toContain(message);
        const refresh = await client.callTool({ name: "refresh_index", arguments: { warmup: "base" } }, { timeout });
        expect(refresh.isError).toBe(true);
        expect(refresh.content).toEqual(result.content);
      },
    );
    expect(stderr.split(diagnostic)).toHaveLength(2);
    const activity = await fsp.readFile(path.join(scratch, "activity.log"), "utf8");
    expect(activity).not.toMatch(/owner|watch/);
    if (transport === "stdio") expect(activity).toBe("exit:0\n");
    for (const dir of [path.join(root, ".codegraph"), cache, env.LOCALAPPDATA]) {
      await expect(fsp.stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });
});
