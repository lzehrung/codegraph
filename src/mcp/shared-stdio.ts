import fs from "node:fs/promises";
import path from "node:path";
import { Client, LOG_LEVEL_META_KEY, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { ProtocolError, Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { getCodegraphPackageIdentity } from "../util/package-info.js";
import { ownerStillRegistered } from "../cli/server.js";
import { fileIdentityKey, normalizePath } from "../util/paths.js";
import { createCodegraphMcpStdioTransport } from "./stdio-transport.js";
import {
  assertSharedOwnerConnection,
  ensureSharedOwner,
  type SharedOwnerConnection,
  type SharedOwnerOptions,
} from "./shared-owner.js";
import { awaitStdioMcpLifecycle, DEFAULT_MCP_STDIO_IDLE_TIMEOUT_MS } from "./stdio-lifecycle.js";
import { DEFAULT_MCP_TOOL_CONCURRENCY } from "./runtime-limits.js";
import { listCodegraphMcpTools } from "./tools.js";
import { rebaseRequestPaths, rebaseResponseRoot } from "./response-envelopes.js";
import { createUnscopedMcpProtocolServer } from "./unscoped.js";
import { readMcpServerInfo } from "./server-info.js";

export async function serveUnscopedStdioMcp(
  message: string,
  idleTimeoutMs = DEFAULT_MCP_STDIO_IDLE_TIMEOUT_MS,
): Promise<void> {
  const { version, packageRoot } = getCodegraphPackageIdentity();
  const serverInfo = readMcpServerInfo("codegraph", version, packageRoot);
  const handle = serveStdio(() => createUnscopedMcpProtocolServer(serverInfo, message), {
    transport: createCodegraphMcpStdioTransport(process.stdin, process.stdout),
    legacy: "serve",
    onerror: (error) => console.error(`[codegraph] MCP stdio bridge: ${error.message}`),
  });
  await awaitStdioMcpLifecycle(handle, { idleTimeoutMs });
}

/** A stdio connection owns protocol state, never the project's index or watcher. */
export async function serveSharedStdioMcp(
  options: SharedOwnerOptions & { idleTimeoutMs?: number | undefined },
  projectBuildOptions?: (root: string) => Promise<SharedOwnerOptions["buildOptions"]>,
): Promise<void> {
  const { version, packageRoot } = getCodegraphPackageIdentity();
  const serverInfo = readMcpServerInfo("codegraph", version, packageRoot);
  const logicalRoot = normalizePath(path.resolve(options.root));
  const physicalRoot = normalizePath(await fs.realpath(logicalRoot));
  const assertLogicalRoot = async (): Promise<void> => {
    if (fileIdentityKey(await fs.realpath(logicalRoot)) !== fileIdentityKey(physicalRoot)) {
      throw new Error("Shared MCP stdio project root changed after startup.");
    }
  };
  const clients = new Set<Client>();
  const active = new Map<string | number, AbortController>();
  let closed = false;
  let announced = false;
  let ownerPromise: Promise<SharedOwnerConnection> | undefined;
  const connectOwner = (): Promise<SharedOwnerConnection> => {
    if (ownerPromise) return ownerPromise;
    const pending = (async () => {
      await assertLogicalRoot();
      const buildOptions = projectBuildOptions ? await projectBuildOptions(logicalRoot) : options.buildOptions;
      const owner = await ensureSharedOwner({ ...options, ...(buildOptions ? { buildOptions } : {}) }, physicalRoot);
      if (fileIdentityKey(owner.root) !== fileIdentityKey(physicalRoot)) {
        throw new Error("Shared MCP stdio project root changed during owner startup.");
      }
      return owner;
    })();
    ownerPromise = pending;
    void pending.catch(() => {
      if (ownerPromise === pending) ownerPromise = undefined;
    });
    return pending;
  };
  const handle = serveStdio(
    () => {
      const server = new Server(serverInfo, { capabilities: { tools: {}, logging: {} } });
      server.setRequestHandler("tools/list", () => ({ tools: listCodegraphMcpTools() }));
      server.setNotificationHandler("notifications/cancelled", (notification) => {
        const requestId = notification.params.requestId;
        if (requestId !== undefined) active.get(requestId)?.abort(new Error("MCP tool call was cancelled."));
      });
      server.setRequestHandler("tools/call", async (request, ctx) => {
        if (closed) throw new Error("MCP stdio connection is closed.");
        if (active.size >= DEFAULT_MCP_TOOL_CONCURRENCY) {
          throw new Error("MCP tool execution is busy; retry shortly.");
        }
        const controller = new AbortController();
        active.set(ctx.mcpReq.id, controller);
        const signal = AbortSignal.any([controller.signal, ctx.mcpReq.signal]);
        let pending = connectOwner();
        const alreadyAnnounced = announced;
        // One protocol client per in-flight call prevents logs, cancellation, or closing one request from crossing
        // into another. These connections all reach the same owner/session/index; none owns analysis state.
        const openClient = async (owner: SharedOwnerConnection): Promise<Client> => {
          const client = new Client({ name: "codegraph-stdio", version }, { versionNegotiation: { mode: "auto" } });
          client.setNotificationHandler("notifications/message", async (notification) => {
            const params = notification.params;
            if (params.logger === "codegraph" && String(params.data).includes("warming the first tool call")) {
              if (alreadyAnnounced) return;
              announced = true;
            }
            await ctx.mcpReq.log(params.level, params.data, params.logger);
          });
          clients.add(client);
          try {
            await client.connect(new StreamableHTTPClientTransport(new URL(owner.url)), { signal });
            await assertSharedOwnerConnection(owner);
            return client;
          } catch (error) {
            clients.delete(client);
            await client.close().catch(() => undefined);
            throw error;
          }
        };
        // An owner can retire until a connection reaches it. No call is handed over before, so this can start again.
        const reachOwner = async (retries: number): Promise<{ owner: SharedOwnerConnection; client: Client }> => {
          const owner = await pending;
          signal.throwIfAborted();
          await assertLogicalRoot();
          if (await ownerStillRegistered(owner)) {
            try {
              return { owner, client: await openClient(owner) };
            } catch (error) {
              const hasRetired = !signal.aborted && !(await ownerStillRegistered(owner));
              if (!hasRetired || !retries) throw error;
            }
          } else if (!retries) {
            throw new Error("The shared Codegraph owner retired before it could be reached.");
          }
          signal.throwIfAborted();
          if (ownerPromise === pending) ownerPromise = undefined;
          pending = connectOwner();
          return await reachOwner(retries - 1);
        };
        let client: Client | undefined;
        try {
          const reached = await reachOwner(2);
          const { owner } = reached;
          client = reached.client;
          await assertLogicalRoot();
          signal.throwIfAborted();
          const envelope: Record<string, unknown> = ctx.mcpReq.envelope ?? {};
          // Legacy clients use the connection's logging threshold. Modern clients opt in per request.
          const logLevel = ctx.mcpReq.envelope ? envelope[LOG_LEVEL_META_KEY] : "info";
          const progressToken = request.params._meta?.progressToken;
          const result = await client.callTool(
            {
              ...request.params,
              arguments: rebaseRequestPaths(request.params.arguments, logicalRoot, owner.root),
              _meta: {
                ...request.params._meta,
                ...(logLevel !== undefined ? { [LOG_LEVEL_META_KEY]: logLevel } : {}),
              },
            },
            {
              signal,
              // The owner enforces its tool deadline; do not impose the SDK's shorter default.
              timeout: 2_147_483_647,
              ...(progressToken !== undefined
                ? {
                    onprogress: (progress) => {
                      void ctx.mcpReq
                        .notify({ method: "notifications/progress", params: { ...progress, progressToken } })
                        .catch(() => undefined);
                    },
                  }
                : {}),
            },
          );
          return rebaseResponseRoot(result, request.params.name, owner.root, path.resolve(options.root));
        } catch (error) {
          // Do not replay a request: artifact_build may already have written output. A later call can recover a dead
          // or idle-expired owner. Protocol argument errors and cancellation do not retire a healthy owner.
          if (!signal.aborted && !(error instanceof ProtocolError) && ownerPromise === pending)
            ownerPromise = undefined;
          throw error;
        } finally {
          active.delete(ctx.mcpReq.id);
          if (client) {
            clients.delete(client);
            await client.close().catch(() => undefined);
          }
        }
      });
      return server;
    },
    {
      transport: createCodegraphMcpStdioTransport(process.stdin, process.stdout),
      legacy: "serve",
      onerror: (error) => console.error(`[codegraph] MCP stdio bridge: ${error.message}`),
    },
  );
  if (options.warmup !== "off") void connectOwner();
  try {
    await awaitStdioMcpLifecycle(handle, {
      ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
    });
  } finally {
    closed = true;
    for (const controller of active.values()) controller.abort(new Error("MCP stdio connection closed."));
    await Promise.allSettled([...clients].map((client) => client.close()));
  }
}
