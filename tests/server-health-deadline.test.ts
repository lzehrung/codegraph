import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertSharedOwnerConnection, type SharedOwnerConnection } from "../src/cli/server.js";
import { createMcpLifecycleHealthProof, createMcpLifecycleHealthToken } from "../src/mcp/lifecycle-health.js";
import * as concurrency from "../src/util/concurrency.js";
import { isPlainRecord } from "../src/util/guards.js";
import { normalizePath } from "../src/util/paths.js";
import { captureCli } from "./helpers/cli.js";

// No process has this pid, so a registry that records it names an owner that has exited.
const EXITED_PID = 2_147_483_647;
const OWNER_IDENTITY = "a".repeat(64);
const STARTED_AT = "2026-01-01T00:00:00.000Z";
const VERSION = "0.0.0-test";
const STATE_ROOT_VARIABLE = process.platform === "win32" ? "LOCALAPPDATA" : "XDG_STATE_HOME";
// The documented startup default; a registered process that is still running gets the same time to prove itself.
const PROOF_BUDGET_MS = 15_000;
// One request at its cap plus one pause between requests.
const ONE_ATTEMPT_MS = 1_000 + 250;

type Reply = "hold" | "prove" | "without-proof";

type OwnerSetup = {
  /** The process id `server.json` records. */
  registryPid: number;
  /** The process id the endpoint reports when it proves the lifecycle credential. */
  reportedPid?: number | undefined;
  /** How the endpoint at the registered URL answers its nth `/health` request. Without it the registered port is closed. */
  reply?: ((requestIndex: number) => Reply) | undefined;
};

type RegisteredOwner = {
  owner: SharedOwnerConnection;
  healthRequests: () => number;
};

let stateRoot = "";
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  stateRoot = await makeTempDirectory("codegraph-health-state-");
  vi.stubEnv(STATE_ROOT_VARIABLE, stateRoot);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("registered server health proof", () => {
  it("waits through three silent health attempts for a live owner to prove its identity", async () => {
    // A busy owner's event loop does not answer its first three requests; the client gives up on each and asks again.
    const silentThenProving = (requestIndex: number): Reply => (requestIndex < 3 ? "hold" : "prove");
    const forStatus = await registerOwner({ registryPid: process.pid, reply: silentThenProving });
    const forBridge = await registerOwner({ registryPid: process.pid, reply: silentThenProving });

    // `server status` and the stdio bridge's per-call proof run the same check; both must wait the owner out.
    const [status, bridge] = await Promise.allSettled([
      cliStatus(forStatus.owner.root),
      assertSharedOwnerConnection(forBridge.owner),
    ]);

    expect.soft(status).toMatchObject({ status: "fulfilled", value: { status: "live" } });
    expect.soft(bridge).toMatchObject({ status: "fulfilled" });
    expect.soft(forStatus.healthRequests()).toBeGreaterThan(3);
    expect.soft(forBridge.healthRequests()).toBeGreaterThan(3);
  }, 30_000);

  it.each([
    { port: "closed", reply: undefined },
    { port: "held by an unrelated server that answers without a proof", reply: (): Reply => "without-proof" },
  ])("reports an exited owner stale at once when its registered port is $port", async ({ reply }) => {
    const clock = virtualClock();
    const { owner } = await registerOwner({ registryPid: EXITED_PID, reply });

    expect(await cliStatus(owner.root)).toMatchObject({
      status: "stale",
      safeToRemove: true,
      reason: "Server process is not running.",
    });
    await expect(assertSharedOwnerConnection(owner)).rejects.toThrow("no longer authenticated");
    // Neither call waits on an endpoint that cannot belong to a dead owner.
    expect(clock.elapsedMs()).toBeLessThan(1_000);
  });

  it("does not call a registry safe to remove when a process proves the credential under another pid", async () => {
    const { owner } = await registerOwner({ registryPid: EXITED_PID, reportedPid: process.pid, reply: () => "prove" });

    // A proven answer outranks the missing registry pid: whatever answered still holds the credential.
    expect(await cliStatus(owner.root)).toMatchObject({
      status: "stale",
      safeToRemove: false,
      reason: "Server process identifier does not match the registry.",
    });
  });

  it("keeps a live process that never proves its identity unreachable once the proof budget ends", async () => {
    const clock = virtualClock();
    const { owner } = await registerOwner({ registryPid: process.pid, reply: () => "without-proof" });

    expect(await cliStatus(owner.root)).toMatchObject({
      status: "unreachable",
      reason: expect.stringContaining("did not prove its lifecycle identity"),
    });
    // A busy owner needs seconds to answer, so the wait is long, and it still ends.
    expect(clock.elapsedMs()).toBeGreaterThanOrEqual(PROOF_BUDGET_MS - ONE_ATTEMPT_MS);
    expect(clock.elapsedMs()).toBeLessThanOrEqual(PROOF_BUDGET_MS + ONE_ATTEMPT_MS);
    await expect(assertSharedOwnerConnection(owner)).rejects.toThrow("no longer authenticated");
  });
});

/**
 * Moves the proof loop's clock only when the loop pauses, so how many attempts fit in a budget does not depend on how
 * fast the machine answers them.
 */
function virtualClock(): { elapsedMs: () => number } {
  let now = Date.now();
  const startedAt = now;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(concurrency, "delay").mockImplementation(async (ms) => {
    now += ms;
  });
  return { elapsedMs: () => now - startedAt };
}

async function registerOwner(setup: OwnerSetup): Promise<RegisteredOwner> {
  const root = normalizePath(await fs.realpath(await makeTempDirectory("codegraph-health-root-")));
  const token = createMcpLifecycleHealthToken();
  const credentialId = randomUUID();
  const endpoint = setup.reply
    ? await startHealthEndpoint({ root, token, pid: setup.reportedPid ?? setup.registryPid, reply: setup.reply })
    : { url: await reserveClosedUrl(), healthRequests: () => 0 };

  await fs.mkdir(path.join(root, ".codegraph"), { recursive: true });
  await fs.writeFile(
    path.join(root, ".codegraph", "server.json"),
    JSON.stringify({
      schemaVersion: 2,
      pid: setup.registryPid,
      url: endpoint.url,
      root,
      startedAt: STARTED_AT,
      version: VERSION,
      credentialId,
      ownerIdentity: OWNER_IDENTITY,
    }),
  );
  // `server start` keeps the credential in the per-user state directory, one folder per project root.
  const credentialDirectory = path.join(
    stateRoot,
    "codegraph",
    "server-lifecycle-v1",
    createHash("sha256").update(credentialRootKey(root)).digest("hex"),
  );
  await fs.mkdir(credentialDirectory, { recursive: true });
  await fs.writeFile(path.join(credentialDirectory, `${credentialId}.credential`), `${token}\n`);

  return {
    owner: {
      url: endpoint.url,
      root,
      pid: setup.registryPid,
      identity: OWNER_IDENTITY,
      startedAt: STARTED_AT,
      credentialId,
    },
    healthRequests: endpoint.healthRequests,
  };
}

function credentialRootKey(root: string): string {
  const key = normalizePath(path.resolve(root));
  return process.platform === "win32" ? key.toLowerCase() : key;
}

async function startHealthEndpoint(options: {
  root: string;
  token: string;
  pid: number;
  reply: (requestIndex: number) => Reply;
}): Promise<{ url: string; healthRequests: () => number }> {
  let requests = 0;
  let url = "";
  const server = createServer((request, response) => {
    const reply = options.reply(requests++);
    // A busy owner never reaches the request before the client gives up on it.
    if (reply === "hold") return;
    const health = {
      service: "codegraph",
      schemaVersion: 1,
      pid: options.pid,
      root: options.root,
      version: VERSION,
      startedAt: STARTED_AT,
      update: { restartRequired: false, runningVersion: VERSION },
      ownerIdentity: OWNER_IDENTITY,
      ownerEndpoint: url,
    };
    const challenge = request.headers["x-codegraph-health-challenge"];
    let body: Record<string, unknown> = health;
    if (reply === "prove" && typeof challenge === "string") {
      body = { ...health, lifecycleProof: createMcpLifecycleHealthProof(options.token, challenge, health) };
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  });
  url = `http://127.0.0.1:${await listen(server)}/mcp`;
  cleanups.push(async () => await close(server));
  return { url, healthRequests: () => requests };
}

async function reserveClosedUrl(): Promise<string> {
  const server = createServer();
  const port = await listen(server);
  await close(server);
  return `http://127.0.0.1:${port}/mcp`;
}

async function listen(server: Server): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
  await promise;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The test server did not bind a port.");
  return address.port;
}

async function close(server: Server): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  server.close(() => resolve());
  server.closeAllConnections();
  await promise;
}

async function cliStatus(root: string): Promise<Record<string, unknown>> {
  const result = await captureCli(["server", "status", "--root", root, "--json"]);
  const parsed: unknown = JSON.parse(result.stdout);
  if (!isPlainRecord(parsed)) throw new Error(`server status did not print a JSON object: ${result.stderr}`);
  return parsed;
}

async function makeTempDirectory(prefix: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(async () => await fs.rm(directory, { recursive: true, force: true }));
  return directory;
}
