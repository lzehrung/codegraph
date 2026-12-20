import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getCodegraphVersion } from "../src/util/package-info.js";
import { captureCli } from "./helpers/cli.js";
import { mkTmpDir } from "./helpers/filesystem.js";

const installedVersion = getCodegraphVersion();
const latestVersion = `3.${Number(installedVersion.split(".")[1]) + 1}.0`;
const upgradeCommand = "git pull --ff-only && npm install && npm run build";
let root: string;

beforeEach(async () => {
  root = await mkTmpDir("codegraph-cli-update-");
  const userCache = path.join(root, "user-cache");
  vi.stubEnv("XDG_CACHE_HOME", userCache);
  vi.stubEnv("LOCALAPPDATA", userCache);
  for (const name of ["CI", "CODEGRAPH_NO_UPDATE_CHECK", "NODE_ENV", "VITEST"]) vi.stubEnv(name, undefined);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fsp.rm(root, { recursive: true, force: true });
});

it.each(["doctor", "status"])("prints the installed version and one upgrade line in %s", async (command) => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
    return Response.json({ versions: { [latestVersion]: { version: latestVersion } } });
  });
  vi.stubGlobal("fetch", fetch);
  const cwd = { cwd: root };
  expect((await captureCli(["version"], cwd)).stdout.trim()).toBe(installedVersion);
  expect(fetch).not.toHaveBeenCalled();

  const pretty = await captureCli([command], cwd);
  expect(pretty.exitCode).toBeUndefined();
  expect(pretty.stderr).toBe("");
  expect(pretty.stdout).toContain(`Version: ${installedVersion}\n`);
  const notices = pretty.stdout.split("\n").filter((line) => line.includes("Update available:"));
  expect(notices.map((line) => line.trim())).toEqual([
    `Update available: Codegraph ${latestVersion}. Run in the Codegraph checkout: ${upgradeCommand}`,
  ]);

  const json = await captureCli([command, "--json"], cwd);
  const oldFields =
    command === "doctor"
      ? { package: { version: installedVersion }, native: { available: true } }
      : { schemaVersion: 1, initialized: false, suggestedNextCommand: "codegraph init", version: installedVersion };
  expect(JSON.parse(json.stdout)).toMatchObject({
    ...oldFields,
    updateNotice: { latestVersion, channel: "source", upgradeCommand },
  });
  expect(json.stdout).not.toContain("Update available:");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(["doctor", "status"])("still prints the installed version in %s when offline", async (command) => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", fetch);
  const result = await captureCli([command], { cwd: root });
  expect(result.exitCode).toBeUndefined();
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain(`Version: ${installedVersion}\n`);
  expect(result.stdout).not.toContain("Update available:");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("still reports doctor diagnostics when Node's Fetch API is disabled", async () => {
  vi.stubGlobal("fetch", undefined);
  const result = await captureCli(["doctor", "--json"], { cwd: root });
  expect(result.exitCode).toBeUndefined();
  const report = JSON.parse(result.stdout);
  expect(report).toMatchObject({ package: { version: installedVersion }, native: { available: true } });
  expect(report).not.toHaveProperty("updateNotice");
});

it("checks the selected project's registered MCP version but ignores stale and unrelated metadata", async () => {
  vi.stubEnv("CI", "1");
  const project = path.join(root, "project");
  const registryFile = path.join(project, ".codegraph", "server.json");
  await fsp.mkdir(path.dirname(registryFile), { recursive: true });
  const registry = {
    schemaVersion: 2,
    root: await fsp.realpath(project),
    version: "3.0.1",
    pid: process.pid,
    url: "http://127.0.0.1:7331/mcp",
    startedAt: new Date().toISOString(),
    credentialId: "00000000-0000-0000-0000-000000000000",
  };
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new Error("unexpected network request"));
  vi.stubGlobal("fetch", fetch);

  const args = ["doctor", "--root", project];
  await fsp.writeFile(registryFile, JSON.stringify({ ...registry, ownerIdentity: "a".repeat(64) }));
  const pretty = await captureCli(args, { cwd: root });
  expect(pretty.exitCode).toBeUndefined();
  expect(pretty.stderr).toBe("");
  expect(pretty.stdout).toContain(
    `MCP version drift: the project registry reports MCP shared owner 3.0.1; the CLI is ${installedVersion}.`,
  );
  expect(JSON.parse((await captureCli([...args, "--json"], { cwd: root })).stdout)).toMatchObject({
    mcpVersionDrift: { cliVersion: installedVersion, serverVersion: "3.0.1", kind: "shared-owner" },
  });
  expect((await captureCli(["doctor"], { cwd: root })).stdout).not.toContain("MCP version drift:");

  await fsp.writeFile(registryFile, JSON.stringify(registry));
  const server = await captureCli(["doctor", "--json"], { cwd: project });
  expect(JSON.parse(server.stdout)).toMatchObject({ mcpVersionDrift: { kind: "server" } });

  for (const ignored of [{ pid: 2_147_483_647 }, { root }, { version: installedVersion }, { version: "3.0.1\nfake" }]) {
    await fsp.writeFile(registryFile, JSON.stringify({ ...registry, ...ignored }));
    const result = await captureCli([...args, "--json"], { cwd: root });
    expect(result.exitCode).toBeUndefined();
    expect(JSON.parse(result.stdout)).not.toHaveProperty("mcpVersionDrift");
  }
  expect(fetch).not.toHaveBeenCalled();
});
