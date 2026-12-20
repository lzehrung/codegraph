import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkForUpdate, readCachedUpdateNotice } from "../src/update-notice.js";
import { mkTmpDir } from "./helpers/filesystem.js";

const DAY_MS = 24 * 60 * 60 * 1_000;

function registryResponse(...releases: string[]): Response {
  return Response.json({
    "dist-tags": { latest: "4.0.0" },
    versions: Object.fromEntries(releases.map((version) => [version, { version }])),
  });
}

let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  root = await mkTmpDir("codegraph-update-check-");
  env = { LOCALAPPDATA: root, XDG_CACHE_HOME: root };
});

afterEach(async () => {
  vi.useRealTimers();
  await fsp.rm(root, { recursive: true, force: true });
});

describe("release notices", () => {
  it("chooses the greatest stable 3.x release, not the latest tag or a prerelease", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValue(registryResponse("3.10.10", "3.9.999", "3.10.9", "3.20.0-next.0", "4.0.0", "3.99.0; invalid"));
    const identity = { packageRoot: root, version: "3.9.0" };
    await expect(checkForUpdate(identity, { env, fetch })).resolves.toMatchObject({ latestVersion: "3.10.10" });
    expect(fetch).toHaveBeenCalledWith(
      "https://registry.npmjs.org/@lzehrung%2fcodegraph",
      expect.objectContaining({ headers: { accept: "application/vnd.npm.install-v1+json" } }),
    );
    expect(readCachedUpdateNotice({ ...identity, version: "3.10.10-rc.1" }, env)?.latestVersion).toBe("3.10.10");
    expect(readCachedUpdateNotice({ ...identity, version: "3.10.10+local" }, env)).toBeUndefined();
    expect(readCachedUpdateNotice({ ...identity, version: "3.11.0" }, env)).toBeUndefined();
    expect(readCachedUpdateNotice({ ...identity, version: "4.0.0" }, env)).toBeUndefined();
  });

  it("caches successful no-update results across installs and rechecks at 24 hours", async () => {
    let currentTime = Date.now();
    const now = () => currentTime;
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(registryResponse("3.8.0"))
      .mockResolvedValueOnce(registryResponse("3.9.0"));
    const identity = { packageRoot: root, version: "3.8.0" };
    const olderInstall = { ...identity, version: "3.7.0" };

    await expect(checkForUpdate(identity, { env, fetch, now })).resolves.toBeUndefined();
    currentTime += DAY_MS - 1;
    await expect(checkForUpdate(olderInstall, { env, fetch, now })).resolves.toMatchObject({ latestVersion: "3.8.0" });
    expect(fetch).toHaveBeenCalledTimes(1);
    currentTime += 1;
    await expect(checkForUpdate(identity, { env, fetch, now })).resolves.toMatchObject({ latestVersion: "3.9.0" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("ignores failed lookups and never revives an expired notice offline", async () => {
    let currentTime = Date.now();
    const now = () => currentTime;
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(registryResponse("3.9.0"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
      .mockResolvedValueOnce(new Response("not JSON"))
      .mockResolvedValueOnce(registryResponse("3.10.0"));
    const identity = { packageRoot: root, version: "3.8.0" };

    await expect(checkForUpdate(identity, { env, fetch, now })).resolves.toMatchObject({ latestVersion: "3.9.0" });
    currentTime += DAY_MS;
    for (let i = 0; i < 3; i += 1) {
      await expect(checkForUpdate(identity, { env, fetch, now })).resolves.toBeUndefined();
    }
    await expect(checkForUpdate(identity, { env, fetch, now })).resolves.toMatchObject({ latestVersion: "3.10.0" });
  });

  it.each(["headers", "body"])("aborts a stalled registry response at 1.5 seconds (%s)", async (stage) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const body = new TransformStream<Uint8Array>();
    const fetch = vi.fn<typeof globalThis.fetch>(() => {
      if (stage === "headers") return Promise.withResolvers<Response>().promise;
      return Promise.resolve(new Response(body.readable));
    });
    const notice = checkForUpdate({ packageRoot: root, version: "3.8.0" }, { env, fetch });
    const signal = fetch.mock.calls[0]?.[1]?.signal;
    try {
      await vi.advanceTimersByTimeAsync(1_499);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(notice).resolves.toBeUndefined();
      expect(signal?.aborted).toBe(true);
      expect(readCachedUpdateNotice({ packageRoot: root, version: "3.8.0" }, env)).toBeUndefined();
    } finally {
      await body.writable.getWriter().close();
    }
  });

  it.each([{ CI: "" }, { CI: "false" }, { CODEGRAPH_NO_UPDATE_CHECK: "1" }, { NODE_ENV: "test" }, { VITEST: "true" }])(
    "skips cold lookups and cached notices with %j",
    async (optOut) => {
      const disabled = { ...env, ...optOut };
      const identity = { packageRoot: root, version: "3.8.0" };
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(registryResponse("3.9.0"));
      await expect(checkForUpdate(identity, { env: disabled, fetch })).resolves.toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
      await expect(checkForUpdate(identity, { env, fetch })).resolves.toMatchObject({ latestVersion: "3.9.0" });
      expect(readCachedUpdateNotice(identity, env)?.latestVersion).toBe("3.9.0");
      expect(readCachedUpdateNotice(identity, disabled)).toBeUndefined();
      await expect(checkForUpdate(identity, { env: disabled, fetch })).resolves.toBeUndefined();
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("still reports a successful lookup if the cache directory cannot be created", async () => {
    await fsp.writeFile(path.join(root, "codegraph"), "not a directory");
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(registryResponse("3.9.0"));
    await expect(checkForUpdate({ packageRoot: root, version: "3.8.0" }, { env, fetch })).resolves.toMatchObject({
      latestVersion: "3.9.0",
    });
  });

  const npmPackage = ["node_modules", "@lzehrung", "codegraph"];
  const releaseUrl = "https://github.com/lzehrung/codegraph/releases/download/v3.9.0";
  it.each([
    { channel: "npm-global", layout: ["prefix", ...npmPackage], command: "npm install -g @lzehrung/codegraph@3.9.0" },
    {
      channel: "npx",
      layout: ["custom cache", "_npx", "01234567", ...npmPackage],
      command: "npx --yes @lzehrung/codegraph@3.9.0",
    },
    {
      channel: "standalone",
      layout: ["archive"],
      command:
        process.platform === "win32"
          ? `& ([scriptblock]::Create((Invoke-RestMethod ${releaseUrl}/install.ps1))) -Version 3.9.0`
          : `curl -fsSL ${releaseUrl}/install.sh | sh -s -- --version 3.9.0`,
    },
    { channel: "source", layout: ["checkout"], command: "git pull --ff-only && npm install && npm run build" },
  ])("uses the $channel upgrade command for the installed package layout", async ({ channel, layout, command }) => {
    const packageRoot = path.join(root, ...layout);
    await fsp.mkdir(packageRoot, { recursive: true });
    const version = "3.8.0";
    await fsp.writeFile(
      path.join(packageRoot, "manifest.json"),
      JSON.stringify({ schemaVersion: 1, channel: channel === "standalone" ? "standalone-preview" : "other", version }),
    );
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(registryResponse("3.9.0"));
    await expect(checkForUpdate({ packageRoot, version }, { env, fetch })).resolves.toEqual({
      latestVersion: "3.9.0",
      channel,
      upgradeCommand: command,
    });
  });
});
