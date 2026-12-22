// Starts `codegraph mcp serve --port 0` in one project, makes the given tool calls over Streamable HTTP, prints each
// tool's answer as JSON, and stops the server. The documentation generator runs this in a scratch copy of the sample
// project. Usage: node mcp-session.mjs <cli.js> <project-directory> '<[[tool, arguments], ...]>'
import { spawn } from "node:child_process";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const [cli, directory, callsJson] = process.argv.slice(2);
const calls = JSON.parse(callsJson);
const server = spawn(
  process.execPath,
  [cli, "mcp", "serve", "--root", directory, "--port", "0", "--no-warmup", "--no-watch"],
  { cwd: directory, stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
);

function listeningUrl() {
  const { promise, resolve, reject } = Promise.withResolvers();
  const timer = setTimeout(() => reject(new Error("The MCP server did not start.")), 30_000);
  server.on("exit", () => reject(new Error("The MCP server exited early.")));
  server.stderr.on("data", (chunk) => {
    const match = /listening at (\S+)/u.exec(String(chunk));
    if (!match) return;
    clearTimeout(timer);
    resolve(match[1]);
  });
  return promise;
}

const results = [];
try {
  const client = new Client({ name: "codegraph-docs", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(await listeningUrl())));
  for (const [name, args] of calls) {
    const result = await client.callTool({ name, arguments: args });
    const [content] = result.content;
    if (result.isError || content?.type !== "text") throw new Error(`The ${name} tool call failed.`);
    results.push({ name, arguments: args, text: content.text });
  }
  await client.close();
} finally {
  server.kill();
}
// The HTTP client can keep the event loop alive; exit once the results are flushed.
process.stdout.write(`${JSON.stringify(results)}\n`, () => process.exit(0));
