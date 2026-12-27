import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isPlainRecord } from "../util/guards.js";
import { isFilePathWithinRoot, normalizePath } from "../util/paths.js";

export const SERVER_REGISTRY_SCHEMA_VERSION = 2;

type LegacyCodegraphServerRegistry = {
  schemaVersion: 1;
  pid: number;
  url: string;
  root: string;
  startedAt: string;
  version: string;
  credentialId?: undefined;
  ownerIdentity?: undefined;
};

export type CodegraphServerRegistry =
  | LegacyCodegraphServerRegistry
  | {
      schemaVersion: 2;
      pid: number;
      url: string;
      root: string;
      startedAt: string;
      version: string;
      credentialId: string;
      ownerIdentity?: string;
    };

type RegistryReadResult =
  | { status: "found"; registry: CodegraphServerRegistry }
  | { status: "missing" }
  | { status: "invalid" };

type ServerProcessState = "running" | "missing" | "unknown";

export type RegisteredMcpVersionDrift = {
  cliVersion: string;
  serverVersion: string;
  kind: "shared-owner" | "server";
};

/** Advisory only. `server status` verifies the running server's identity. */
export async function readRegisteredMcpVersionDrift(
  root: string,
  cliVersion: string,
): Promise<RegisteredMcpVersionDrift | undefined> {
  try {
    const physicalRoot = await resolveServerRoot(root);
    const registryPath = await resolveRegistryPath(physicalRoot, false);
    if (!registryPath) return undefined;
    const result = await readRegistry(registryPath);
    if (result.status !== "found") return undefined;
    const registry = result.registry;
    if (!path.isAbsolute(registry.root) || !sameRoot(registry.root, physicalRoot)) return undefined;
    if (registry.version === cliVersion || !/^\d[0-9A-Za-z.+-]{0,127}$/.test(registry.version)) return undefined;
    if (getServerProcessState(registry.pid) !== "running") return undefined;
    return {
      cliVersion,
      serverVersion: registry.version,
      kind: registry.ownerIdentity ? "shared-owner" : "server",
    };
  } catch {
    return undefined;
  }
}

export async function readRegistry(registryPath: string): Promise<RegistryReadResult> {
  let raw: string;
  try {
    const stats = await fs.lstat(registryPath);
    if (!stats.isFile() || stats.isSymbolicLink()) return { status: "invalid" };
    raw = await fs.readFile(registryPath, "utf8");
  } catch (error) {
    return isMissingFileError(error) ? { status: "missing" } : { status: "invalid" };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isServerRegistry(parsed) ? { status: "found", registry: parsed } : { status: "invalid" };
  } catch {
    return { status: "invalid" };
  }
}

function isServerRegistry(value: unknown): value is CodegraphServerRegistry {
  if (!isPlainRecord(value)) return false;
  const isCommonRegistry =
    typeof value.pid === "number" &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 0 &&
    typeof value.url === "string" &&
    typeof value.root === "string" &&
    typeof value.startedAt === "string" &&
    typeof value.version === "string";
  if (!isCommonRegistry) return false;
  if (value.schemaVersion === 1) return value.credentialId === undefined && value.ownerIdentity === undefined;
  return (
    value.schemaVersion === SERVER_REGISTRY_SCHEMA_VERSION &&
    typeof value.credentialId === "string" &&
    /^[a-f0-9-]{36}$/.test(value.credentialId) &&
    (value.ownerIdentity === undefined ||
      (typeof value.ownerIdentity === "string" && /^[a-f0-9]{64}$/.test(value.ownerIdentity)))
  );
}

export function resolveRegistryPath(root: string, createDirectory: boolean): Promise<string | undefined> {
  return resolveServerStatePath(root, "server.json", createDirectory);
}

export async function resolveServerStatePath(
  root: string,
  fileName: string,
  createDirectory: boolean,
): Promise<string | undefined> {
  const directory = await resolveServerStateDirectory(root, createDirectory);
  if (!directory) return undefined;
  return path.join(directory, fileName);
}

async function resolveServerStateDirectory(root: string, createDirectory: boolean): Promise<string | undefined> {
  const registryDirectory = path.join(root, ".codegraph");
  let realDirectory: string;
  try {
    // path-identity: physical -- Confine the server registry directory to the resolved project root.
    realDirectory = await fs.realpath(registryDirectory);
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
    if (!createDirectory) return undefined;
    await fs.mkdir(registryDirectory, { recursive: true });
    // path-identity: physical -- Verify the new registry directory before use.
    realDirectory = await fs.realpath(registryDirectory);
  }
  if (!isFilePathWithinRoot(root, realDirectory) || sameRoot(root, realDirectory)) {
    throw new Error(
      `Codegraph server registry directory resolves outside project root: ${normalizePath(realDirectory)}`,
    );
  }
  const stats = await fs.stat(realDirectory);
  if (!stats.isDirectory()) {
    throw new Error(`Codegraph server registry path is not a directory: ${normalizePath(realDirectory)}`);
  }
  return realDirectory;
}

export async function resolveServerRoot(root: string): Promise<string> {
  // path-identity: physical -- Resolve the root used for registry confinement and owner checks.
  return normalizePath(await fs.realpath(path.resolve(root)));
}

export function sameRoot(left: string, right: string): boolean {
  // path-identity: physical -- Compare the recorded root with the resolved server root.
  return normalizeServerRoot(left) === normalizeServerRoot(right);
}

export function normalizeServerRoot(root: string): string {
  const resolved = normalizePath(path.resolve(root));
  // path-identity: file-key -- Keep the existing case-insensitive Windows server state key.
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function getServerProcessState(pid: number): ServerProcessState {
  try {
    process.kill(pid, 0);
    return isZombie(pid) ? "missing" : "running";
  } catch (error) {
    if (isMissingProcessError(error)) return "missing";
    if (isPermissionProcessError(error)) return "unknown";
    throw error;
  }
}

/**
 * Whether the process has ended and only waits for its parent to collect it. In a container without an init process
 * nobody does, so an exited server would look alive for as long as the container runs.
 */
function isZombie(pid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    // The name in parentheses can hold any character, so the state is what follows the last one.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat
      .slice(stat.lastIndexOf(")") + 1)
      .trimStart()
      .startsWith("Z");
  } catch {
    return false;
  }
}

export function isMissingProcessError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ESRCH";
}

function isPermissionProcessError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EPERM";
}
