import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { resolveCodegraphUserCacheRoot } from "./cli/compile-cache.js";
import { writeFileAtomically } from "./util/atomic-file.js";
import { isPlainRecord } from "./util/guards.js";
import {
  isCodegraphUpdateCheckEnabled,
  type CodegraphPackageIdentity,
  type CodegraphUpdateNotice,
} from "./util/package-info.js";

const REGISTRY_URL = "https://registry.npmjs.org/@lzehrung%2fcodegraph";
const UPDATE_TIMEOUT_MS = 1_500;
const CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
const STABLE_VERSION = /^3\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const INSTALLED_VERSION = /^3\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

type UpdateIdentity = Pick<CodegraphPackageIdentity, "version" | "packageRoot">;
type InstallChannel = CodegraphUpdateNotice["channel"];
type Version3 = { text: string; minor: number; patch: number; prerelease: boolean };

type UpdateCheckDependencies = {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  fetch?: typeof fetch;
};

function resolveUpdateCachePath(env: NodeJS.ProcessEnv): string | undefined {
  if (!isCodegraphUpdateCheckEnabled(env)) return undefined;
  return path.join(resolveCodegraphUserCacheRoot(env), "update-check.json");
}

function parseVersion(version: string, pattern: RegExp): Version3 | undefined {
  const match = pattern.exec(version);
  if (!match) return undefined;
  const minor = Number(match[1]);
  const patch = Number(match[2]);
  if (!Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return undefined;
  return { text: version, minor, patch, prerelease: match[3] !== undefined };
}

function isNewer(candidate: Version3, current: Version3): boolean {
  if (candidate.minor !== current.minor) return candidate.minor > current.minor;
  if (candidate.patch !== current.patch) return candidate.patch > current.patch;
  return current.prerelease;
}

function latestStableVersion(metadata: unknown): Version3 | undefined {
  if (!isPlainRecord(metadata) || !isPlainRecord(metadata.versions)) return undefined;
  let best: Version3 | undefined;
  for (const version of Object.keys(metadata.versions)) {
    const candidate = parseVersion(version, STABLE_VERSION);
    if (candidate && (!best || isNewer(candidate, best))) best = candidate;
  }
  return best;
}

function readFreshVersion(cachePath: string, now: number): Version3 | undefined {
  try {
    const stat = fs.lstatSync(cachePath);
    if (!stat.isFile() || stat.size > 1_024) return undefined;
    const entry: unknown = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (!isPlainRecord(entry) || typeof entry.checkedAt !== "number" || !Number.isSafeInteger(entry.checkedAt)) {
      return undefined;
    }
    const age = now - entry.checkedAt;
    if (age < 0 || age >= CACHE_TTL_MS) return undefined;
    if (typeof entry.latestVersion === "string") return parseVersion(entry.latestVersion, STABLE_VERSION);
  } catch {
    // The cache is optional, including when it is missing or unreadable.
  }
  return undefined;
}

function isStandaloneArchive(identity: UpdateIdentity): boolean {
  try {
    // Use the same archive manifest marker as the standalone installers.
    const manifest: unknown = JSON.parse(fs.readFileSync(path.join(identity.packageRoot, "manifest.json"), "utf8"));
    return (
      isPlainRecord(manifest) &&
      manifest.schemaVersion === 1 &&
      manifest.channel === "standalone-preview" &&
      manifest.version === identity.version
    );
  } catch {
    return false;
  }
}

function detectInstallChannel(identity: UpdateIdentity): InstallChannel {
  if (isStandaloneArchive(identity)) return "standalone";
  const scope = path.dirname(identity.packageRoot);
  const nodeModules = path.dirname(scope);
  const underNpm =
    path.basename(identity.packageRoot) === "codegraph" &&
    path.basename(scope) === "@lzehrung" &&
    path.basename(nodeModules) === "node_modules";
  if (!underNpm) return "source";
  // npm exec installs to <npm cache>/_npx/<key>/node_modules; the cache root can be customized.
  return path.basename(path.dirname(path.dirname(nodeModules))) === "_npx" ? "npx" : "npm-global";
}

function upgradeCommand(channel: InstallChannel, version: string): string {
  switch (channel) {
    case "npm-global":
      return `npm install -g @lzehrung/codegraph@${version}`;
    case "npx":
      return `npx --yes @lzehrung/codegraph@${version}`;
    case "standalone": {
      const release = `https://github.com/lzehrung/codegraph/releases/download/v${version}`;
      if (process.platform === "win32") {
        return `& ([scriptblock]::Create((Invoke-RestMethod ${release}/install.ps1))) -Version ${version}`;
      }
      return `curl -fsSL ${release}/install.sh | sh -s -- --version ${version}`;
    }
    case "source":
      return "git pull --ff-only && npm install && npm run build";
  }
}

function buildNotice(
  identity: UpdateIdentity,
  installed: Version3,
  latest: Version3,
): CodegraphUpdateNotice | undefined {
  if (!isNewer(latest, installed)) return undefined;
  const channel = detectInstallChannel(identity);
  return { latestVersion: latest.text, channel, upgradeCommand: upgradeCommand(channel, latest.text) };
}

/** The MCP server only reads this cache. It never refreshes it. */
export function readCachedUpdateNotice(
  identity: UpdateIdentity,
  env: NodeJS.ProcessEnv = process.env,
): CodegraphUpdateNotice | undefined {
  const cachePath = resolveUpdateCachePath(env);
  if (!cachePath) return undefined;
  const installed = parseVersion(identity.version, INSTALLED_VERSION);
  if (!installed) return undefined;
  const latest = readFreshVersion(cachePath, Date.now());
  return latest ? buildNotice(identity, installed, latest) : undefined;
}

async function fetchLatestVersion(fetchRegistry: typeof fetch): Promise<Version3 | undefined> {
  const controller = new AbortController();
  const deadline = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => deadline.resolve(undefined), UPDATE_TIMEOUT_MS);
  const lookup = async (): Promise<Version3 | undefined> => {
    const response = await fetchRegistry(REGISTRY_URL, {
      headers: { accept: "application/vnd.npm.install-v1+json" },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    return latestStableVersion(await response.json());
  };
  try {
    return await Promise.race([lookup(), deadline.promise]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** Only explicit CLI `doctor` and `status` calls refresh release data. */
export async function checkForUpdate(
  identity: UpdateIdentity,
  { env = process.env, now = Date.now, fetch: fetchRegistry = globalThis.fetch }: UpdateCheckDependencies = {},
): Promise<CodegraphUpdateNotice | undefined> {
  const cachePath = resolveUpdateCachePath(env);
  if (!cachePath) return undefined;
  const installed = parseVersion(identity.version, INSTALLED_VERSION);
  if (!installed) return undefined;
  const cached = readFreshVersion(cachePath, now());
  if (cached) return buildNotice(identity, installed, cached);
  if (!fetchRegistry) return undefined;

  const latest = await fetchLatestVersion(fetchRegistry);
  if (!latest) return undefined;
  try {
    await fsp.mkdir(path.dirname(cachePath), { recursive: true });
    await writeFileAtomically(cachePath, JSON.stringify({ checkedAt: now(), latestVersion: latest.text }));
  } catch {
    // An unwritable cache must not suppress a successful lookup.
  }
  return buildNotice(identity, installed, latest);
}
