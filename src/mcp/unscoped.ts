import { Server, type CallToolResult } from "@modelcontextprotocol/server";
import { listCodegraphMcpTools } from "./tools.js";

/** An unscoped connection advertises the project tool surface without owning any project resources. */
export function createUnscopedMcpProtocolServer(version: string, message: string): Server {
  const server = new Server({ name: "codegraph", version }, { capabilities: { tools: {}, logging: {} } });
  server.setRequestHandler("tools/list", () => ({ tools: listCodegraphMcpTools() }));
  server.setRequestHandler(
    "tools/call",
    (): CallToolResult => ({ isError: true, content: [{ type: "text", text: message }] }),
  );
  return server;
}
