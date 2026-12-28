import type { IncomingMessage, Server } from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { assertSharedOwnerConnection, type SharedOwnerConnection } from "../cli/server.js";
import { resolveServerRoot, sameRoot } from "../cli/server-registry.js";
import { normalizePath } from "../util/paths.js";
import {
  createMcpLifecycleHealthChallenge,
  createMcpLifecycleHealthProof,
  matchesMcpLifecycleHealthProof,
  type McpLifecycleHealthIdentity,
} from "./lifecycle-health.js";
import type { McpProtocolFactory } from "./protocol.js";
import { rebaseRequestPaths, rebaseResponseRoot } from "./response-envelopes.js";
import { createCodegraphMcpStdioTransport } from "./stdio-transport.js";

const TICKET_MS = 5_000;
export type StdioUpgrades = {
  close(): void;
  retire(): Promise<void>;
  issue(
    request: IncomingMessage,
    token: string,
    challenge: string,
    health: McpLifecycleHealthIdentity,
  ): { ticket: string; answer: string; lifecycleProof: string } | undefined;
};

export function installStdioUpgrades(server: Server, url: string, factory: McpProtocolFactory): StdioUpgrades {
  const host = new URL(url).host;
  const used = new Set<string>();
  const tickets = new Map<string, { answer: string; expires: number; owner: SharedOwnerConnection; logical: string }>();
  const streams = new Set<Duplex>();
  const valid = ({ headers, method }: IncomingMessage) =>
    method === "GET" &&
    headers.host === host &&
    headers.origin === undefined &&
    headers["content-length"] === undefined &&
    headers["transfer-encoding"] === undefined;
  server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    const ticket = request.headers["x-codegraph-ticket"];
    const entry = typeof ticket === "string" ? tickets.get(ticket) : undefined;
    const upgrade = request.url === "/stdio" && request.headers.upgrade === "codegraph-stdio";
    if (!server.listening || !upgrade || !valid(request) || head.length || !entry || entry.expires <= Date.now()) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", () => socket.destroy());
      return;
    }
    tickets.delete(String(ticket));
    const { answer, logical, owner } = entry;
    streams.add(socket);
    socket.once("end", () => socket.destroy());
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: codegraph-stdio\r\nX-Codegraph-Answer: ${answer}\r\n\r\n`,
    );
    const transport = createCodegraphMcpStdioTransport(socket, socket);
    const open = new Set<string | number>();
    let retiring = false;
    const handle = serveStdio(
      () =>
        factory.createForStdio({
          async prepare(args) {
            try {
              await assertSharedOwnerConnection(owner);
            } catch (error) {
              // Signal retirement before the error so even an immediate next call
              // will rediscover the owner. Finish outstanding replies before FIN.
              if (!retiring) socket.write("\r\n");
              retiring = true;
              throw error;
            }
            if (!sameRoot(await resolveServerRoot(logical), owner.root)) {
              throw new Error("Shared MCP stdio project root changed after startup.");
            }
            return rebaseRequestPaths(args, normalizePath(logical), owner.root);
          },
          response: (result, name) => rebaseResponseRoot(result, name, owner.root, logical),
          track: (operation) => server.emit("stdioOperation", operation),
        }),
      { transport, legacy: "serve" },
    );
    const deliver = transport.onmessage;
    const send = transport.send.bind(transport);
    transport.onmessage = (message) => {
      if ("method" in message && "id" in message) open.add(message.id);
      deliver?.(message);
    };
    transport.send = async (message) => {
      await send(message);
      if (!("method" in message) && message.id !== undefined) open.delete(message.id);
      if (retiring && !open.size) socket.end();
    };
    socket.once("close", () => {
      streams.delete(socket);
      void handle.close();
    });
  });
  return {
    close() {
      for (const stream of streams) stream.destroy();
    },
    async retire() {
      if (!streams.size) return;
      // The connector stops dispatching on CRLF and closes once pending calls finish.
      // Bound the wait for subscriptions, which need not ever finish on their own.
      const closed = Array.from(
        streams,
        (stream) =>
          new Promise<void>((resolve) => {
            stream.once("close", resolve);
            stream.write("\r\n");
          }),
      );
      await Promise.race([Promise.all(closed), new Promise<void>((resolve) => setTimeout(resolve, 1000).unref())]);
    },
    issue(request: IncomingMessage, token: string, challenge: string, health: McpLifecycleHealthIdentity) {
      const proof = request.headers["x-codegraph-stdio-proof"];
      if (typeof proof !== "string" || !valid(request) || used.has(challenge)) return;
      const [timestamp, , credentialId, encoded] = challenge.split(":");
      const age = Date.now() - Number(timestamp);
      if (!credentialId || !encoded || !(age >= 0 && age < TICKET_MS) || !health.ownerIdentity) return;
      if (!matchesMcpLifecycleHealthProof(proof, token, challenge, health, "stdio-request")) return;
      const { pid, root, startedAt } = health;
      const owner = { pid, root, startedAt, credentialId, url, identity: health.ownerIdentity };
      const logical = path.resolve(Buffer.from(encoded, "base64url").toString());
      const ticket = createMcpLifecycleHealthChallenge();
      const answer = createMcpLifecycleHealthChallenge();
      used.add(challenge);
      tickets.set(ticket, { answer, expires: Date.now() + TICKET_MS, logical, owner });
      setTimeout(() => {
        used.delete(challenge);
        tickets.delete(ticket);
      }, TICKET_MS).unref();
      const lifecycleProof = createMcpLifecycleHealthProof(token, challenge, health, `stdio:${ticket}:${answer}`);
      return { ticket, answer, lifecycleProof };
    },
  };
}
