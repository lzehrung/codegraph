import type { Server as HttpServer, IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { ensureSharedOwnerServer, retireIdleSharedOwner, type SharedOwnerConnection } from "../cli/server.js";
import { sameRoot } from "../cli/server-registry.js";
import { getCodegraphPackageIdentity } from "../util/package-info.js";
import { isPlainRecord } from "../util/guards.js";
import { getSharedOwnerIdentity, resolveSharedOwnerOptions, type SharedOwnerOptions } from "./owner-identity.js";
import { readMcpLifecycleHealthToken } from "./lifecycle-health.js";

export type { SharedOwnerOptions } from "./owner-identity.js";
export type { SharedOwnerConnection } from "../cli/server.js";
export { assertSharedOwnerConnection } from "../cli/server.js";

const SHARED_OWNER_IDLE_MS = 60_000;

export async function ensureSharedOwner(
  options: SharedOwnerOptions,
  expectedRoot?: string,
): Promise<SharedOwnerConnection> {
  const resolved = await resolveSharedOwnerOptions(options);
  if (expectedRoot && !sameRoot(resolved.root, expectedRoot)) {
    throw new Error("Shared MCP stdio project root changed after startup.");
  }
  // The npm package and standalone archive use the same CLI bundles, even for clients of the library.
  const entryPath = path.join(getCodegraphPackageIdentity().packageRoot, "dist", "bin", "cli.js");
  return await ensureSharedOwnerServer(resolved, () => getSharedOwnerIdentity(resolved), entryPath);
}

/** The idle check is repeated under the lifecycle lease before the listening socket closes. */
export function installSharedOwnerIdleTimeout(
  server: HttpServer,
  retire: (isIdle: () => boolean) => Promise<boolean>,
  timeoutMs = SHARED_OWNER_IDLE_MS,
  canRetireEarly = () => true,
): () => void {
  let activeRequests = 0;
  let lastActivityAt = performance.now();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const remaining = () => (canRetireEarly() ? timeoutMs : 30 * 60_000) - (performance.now() - lastActivityAt);
  const isIdle = (): boolean => !activeRequests && remaining() <= 0;
  const schedule = (retryDelayMs = 0): void => {
    if (stopped) return;
    clearTimeout(timer);
    if (activeRequests) return;
    timer = setTimeout(() => void checkIdle(), Math.max(1, retryDelayMs, remaining()));
    timer.unref();
  };
  const checkIdle = async (): Promise<void> => {
    if (stopped) return;
    if (!isIdle()) {
      schedule();
      return;
    }
    try {
      if (await retire(isIdle)) {
        dispose();
        return;
      }
    } catch (error) {
      console.error(
        `[codegraph] Shared MCP owner idle shutdown failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      schedule(1_000);
      return;
    }
    schedule();
  };
  const begin = () => {
    activeRequests += 1;
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      activeRequests -= 1;
      lastActivityAt = performance.now();
      schedule();
    };
  };
  const onStdioOperation = (operation: Promise<unknown>) => {
    const finish = begin();
    void operation.then(finish, finish);
  };
  const onRequest = (request: IncomingMessage, response: ServerResponse): void => {
    // An open event stream is not an in-flight tool. POST requests cover active calls;
    // close() also drains operations whose client disconnected while they were running.
    if (request.method === "GET" || request.url?.split("?", 1)[0] !== "/mcp") return;
    const finish = begin();
    response.once("finish", finish);
    response.once("close", finish);
  };
  const dispose = (): void => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    server.off("request", onRequest);
    server.off("stdioOperation", onStdioOperation);
    server.off("close", dispose);
  };
  server.on("request", onRequest);
  server.on("stdioOperation", onStdioOperation);
  server.once("close", dispose);
  schedule();
  return dispose;
}

export function runSharedOwnerProcess(): void {
  if (!process.send || !readMcpLifecycleHealthToken()) {
    throw new Error("Shared Codegraph owner requires a private startup channel and lifecycle credential.");
  }
  let registered = false;
  let started = false;
  let closeOwner: (() => Promise<void>) | undefined;
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (process.connected) process.disconnect();
    void (closeOwner?.() ?? Promise.resolve()).catch((error: unknown) => {
      console.error(
        `[codegraph] Shared MCP owner shutdown failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exitCode = 1;
    });
  };
  process.once("disconnect", () => {
    if (!registered) shutdown();
  });
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  process.on("message", (message: unknown) => {
    if (!isPlainRecord(message)) return;
    if (message.kind === "registered" && started && closeOwner) {
      registered = true;
      process.send?.({ kind: "registered" });
      return;
    }
    if (
      message.kind !== "start" ||
      started ||
      !isPlainRecord(message.options) ||
      typeof message.identity !== "string"
    ) {
      return;
    }
    const rawOptions = message.options;
    const identity = message.identity;
    started = true;
    void (async () => {
      try {
        if (typeof rawOptions.root !== "string") throw new Error("Shared owner root is missing.");
        const options = await resolveSharedOwnerOptions({ ...rawOptions, root: rawOptions.root });
        if ((await getSharedOwnerIdentity(options)) !== identity) {
          throw new Error("Shared Codegraph owner runtime or configuration changed during startup.");
        }
        if (shuttingDown) return;
        // The HTTP/session/index graph belongs only to the owner process, not the stdio bridge.
        const { startCodegraphMcpHttpServer } = await import("./http-transport.js");
        const server = await startCodegraphMcpHttpServer({
          ...options,
          // The registry authenticates these merged startup options, not later configuration edits.
          useConfig: false,
          host: "127.0.0.1",
          port: 0,
          sharedOwnerIdentity: identity,
          watchIdleMs: SHARED_OWNER_IDLE_MS,
          onServing(http, retireStreams, canRetireEarly) {
            const retire = async (isIdle: () => boolean) => {
              // Let a call already in the pipe register before the final check under the lease.
              await retireStreams();
              return retireIdleSharedOwner(options.root, identity, isIdle, server.close);
            };
            installSharedOwnerIdleTimeout(http, retire, SHARED_OWNER_IDLE_MS, canRetireEarly);
          },
        });
        closeOwner = server.close;
        if (shuttingDown) {
          await server.close();
          return;
        }
        process.send?.({ kind: "ready", url: server.url });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        process.exitCode = 1;
        if (process.connected && process.send) process.send({ kind: "error", message: detail }, shutdown);
        else shutdown();
      }
    })();
  });
}
