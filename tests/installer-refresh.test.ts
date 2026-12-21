import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installCodegraphTargets,
  refreshCodegraphTargets,
  uninstallCodegraphTargets,
  type InstallTargetId,
  type RefreshResult,
} from "../src/installer/registry.js";
import { getSkillTargetDirForAgent } from "../src/installer/skill-paths.js";
import { captureCli } from "./helpers/cli.js";
import { mkTmpDir } from "./helpers/filesystem.js";

const LEGACY_SKILL = "# Codegraph\n\nPrevious release instructions.\n";
const STANDARD_ARGS = ["mcp", "serve", "--root", ".", "--stdio"];
const USER_ARGS = ["--idle-timeout-ms", "0"];
const BUNDLED_SKILL_PATH = path.join(process.cwd(), "codegraph-skill", "codegraph", "SKILL.md");

const CLIENTS = [
  { target: "codex", label: "Codex CLI", file: ".codex/config.toml", entry: "mcp_servers.codegraph" },
  { target: "claude", label: "Claude Code", file: ".claude/mcp.json", entry: "mcpServers.codegraph" },
  { target: "cursor", label: "Cursor", file: ".cursor/mcp.json", entry: "mcpServers.codegraph", migrates: true },
  { target: "gemini", label: "Gemini CLI", file: ".gemini/settings.json", entry: "mcpServers.codegraph" },
  {
    target: "opencode",
    label: "OpenCode",
    file: ".config/opencode/opencode.json",
    entry: "mcp.codegraph",
    migrates: true,
  },
  { target: "omp", label: "Oh My Pi", file: ".omp/agent/mcp.json", entry: "mcpServers.codegraph" },
  { target: "kilo", label: "Kilo Code", file: ".config/kilo/kilo.jsonc", entry: "mcp.codegraph" },
  { target: "agents", label: "Agents skill directory" },
] satisfies ReadonlyArray<{
  target: InstallTargetId;
  label: string;
  file?: string;
  entry?: string;
  migrates?: boolean;
}>;

type Client = (typeof CLIENTS)[number];
const CODEX = CLIENTS[0]!;
const CURSOR = CLIENTS[2]!;
const OPENCODE = CLIENTS[4]!;

function legacyConfig(client: Client): string {
  const { target } = client;
  const args = [...STANDARD_ARGS, ...USER_ARGS];
  if (target === "codex") {
    return [
      "# A user comment outside the marker",
      "[mcp_servers.other]",
      'command = "other"',
      "# >>> codegraph mcp >>>",
      "[mcp_servers.codegraph]",
      'command = "codegraph" # A user note on the executable',
      `args = ${JSON.stringify(args)} # Preserve the appended arguments`,
      "startup_timeout_ms = 20_000",
      'env = { TOKEN = "user-setting" }',
      "# <<< codegraph mcp <<<",
      "",
    ].join("\r\n");
  }
  if (target === "opencode" || target === "kilo") {
    return [
      "{",
      '\t"mcp": {',
      '\t\t"other": { "type": "local", "command": ["other"] }, // keep sibling',
      '\t\t"codegraph" /* keep key comment */: {',
      "\t\t\t// keep inner comment",
      '\t\t\t"type": "local",',
      `\t\t\t"command": ${JSON.stringify(["codegraph", ...args])},`,
      ...(target === "opencode" ? ['\t\t\t"enabled": true, // keep toggle comment'] : []),
      '\t\t\t"environment": {"TOKEN": "user-setting"},',
      "\t\t}, // keep entry comment",
      ...(target === "opencode" ? ['\t\t"servers": { "peer": { "type": "local", "command": ["peer"] } },'] : []),
      "\t},",
      '\t"otherSetting": 123,',
      "}",
      "",
    ].join("\r\n");
  }
  const entry = {
    ...(target === "omp" ? {} : { type: "stdio" }),
    command: "codegraph",
    args,
    env: { TOKEN: "user-setting" },
  };
  return `${JSON.stringify({ mcpServers: { other: { command: "other" }, codegraph: entry }, otherSetting: 123 }, null, 4)}\r\n`;
}

async function writeFixture(filePath: string, contents: string): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, contents);
}

async function seedLegacyClient(home: string, client: Client, skill = LEGACY_SKILL) {
  const skillDir = getSkillTargetDirForAgent(client.target, home, {});
  const skillPath = path.join(skillDir, "SKILL.md");
  const markerPath = path.join(skillDir, "CODEGRAPH_INSTALLED");
  const hash = createHash("sha256").update(skill).digest("hex");
  const marker = [
    `Installed by codegraph install for ${client.label}.`,
    `skillSha256=${hash}`,
    `Run codegraph install --target ${client.target} --yes --force to refresh bundled skill files.`,
    "",
  ].join("\n");
  await writeFixture(skillPath, skill);
  await fsp.writeFile(markerPath, marker);
  const configPath = client.file ? path.join(home, client.file) : undefined;
  const config = configPath ? legacyConfig(client) : undefined;
  if (configPath && config !== undefined) await writeFixture(configPath, config);
  return { skillPath, markerPath, marker, configPath, config };
}

function expectChangedFile(output: RefreshResult, filePath: string, action: string): void {
  expect(output.changes).toContainEqual(expect.objectContaining({ path: filePath.replaceAll("\\", "/"), action }));
}

let home: string;
beforeEach(async () => {
  home = await mkTmpDir("cg-install-refresh-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("APPDATA", path.join(home, "appdata"));
  vi.stubEnv("LOCALAPPDATA", path.join(home, "localappdata"));
  vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));
  vi.stubEnv("XDG_STATE_HOME", path.join(home, ".state"));
  vi.stubEnv("CODEX_HOME", undefined);
  vi.stubEnv("CODEGRAPH_NO_UPDATE_CHECK", "1");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fsp.rm(home, { recursive: true, force: true });
});

describe("install --refresh", () => {
  it.each(CLIENTS)("previews and applies only owned changes for $target", async (client) => {
    const { config, configPath, skillPath, markerPath, marker } = await seedLegacyClient(home, client);
    const tree = (await fsp.readdir(home, { recursive: true })).sort();
    const preview = await captureCli(["install", "--refresh", "--target", client.target, "--json"], {
      stdinIsTTY: true,
      stdin: "y\n",
    });
    expect(preview).toMatchObject({ exitCode: undefined, stderr: "" });
    const plan = JSON.parse(preview.stdout) as RefreshResult;
    expect(plan).toMatchObject({ dryRun: true, targets: [client.target] });
    expectChangedFile(plan, skillPath, "update");
    expectChangedFile(plan, markerPath, "update");
    if (configPath) {
      expectChangedFile(plan, configPath, client.migrates ? "update" : "unchanged");
      await expect(fsp.readFile(configPath, "utf8")).resolves.toBe(config);
    }
    expect(preview.stdout).not.toContain("user-setting");
    expect(preview.stdout).not.toContain("--idle-timeout-ms");
    expect((await fsp.readdir(home, { recursive: true })).sort()).toEqual(tree);
    await expect(fsp.readFile(skillPath, "utf8")).resolves.toBe(LEGACY_SKILL);
    await expect(fsp.readFile(markerPath, "utf8")).resolves.toBe(marker);

    const applied = await captureCli(["install", "--refresh", "--target", client.target, "--yes", "--json"]);
    expect(applied.stderr).toBe("");
    expect(JSON.parse(applied.stdout)).toMatchObject({ dryRun: false, targets: [client.target] });
    await expect(fsp.readFile(skillPath)).resolves.toEqual(await fsp.readFile(BUNDLED_SKILL_PATH));
    if (configPath && config !== undefined) {
      const after = await fsp.readFile(configPath, "utf8");
      if (client.target === "cursor") {
        expect(after).toBe(config.replace('"."', '"${workspaceFolder}"'));
      } else if (client.target === "opencode") {
        const errors: ParseError[] = [];
        const parsed = parseJsonc(after, errors, { allowTrailingComma: true }) as unknown;
        expect(errors).toEqual([]);
        expect(parsed).toEqual({
          mcp: {
            other: { type: "local", command: ["other"] },
            servers: {
              peer: { type: "local", command: ["peer"] },
              codegraph: {
                type: "local",
                command: ["codegraph", ...STANDARD_ARGS, ...USER_ARGS],
                disabled: false,
                codemode: false,
                environment: { TOKEN: "user-setting" },
              },
            },
          },
          otherSetting: 123,
        });
        for (const comment of [
          "keep sibling",
          "keep key comment",
          "keep inner comment",
          "keep toggle comment",
          "keep entry comment",
        ]) {
          expect(after).toContain(comment);
        }
        expect(after.replaceAll("\r\n", "")).not.toContain("\n");
      } else {
        expect(after).toBe(config);
      }
    }
    const second = await captureCli(["install", "--refresh", "--target", client.target, "--yes", "--json"]);
    expect(second.stderr).toBe("");
    const secondPlan = JSON.parse(second.stdout) as RefreshResult;
    expect(secondPlan.changes.map(({ action }) => action)).toEqual(
      configPath ? ["unchanged", "unchanged", "unchanged"] : ["unchanged", "unchanged"],
    );
  });

  it.each(CLIENTS)("reports but does not replace edited fields and skills for $target", async (client) => {
    const { config, configPath, skillPath, markerPath, marker } = await seedLegacyClient(home, client);
    const userSkill = `${LEGACY_SKILL}\nUser instructions.\n`;
    await fsp.writeFile(skillPath, userSkill);
    const userConfig = config?.replace('"codegraph"', '"private-launcher"');
    // JSON labels also use "codegraph"; change only its command in this fixture.
    const customized =
      client.target === "codex"
        ? userConfig
        : config?.replace(/("command":\s*(?:\[)?)"codegraph"/u, '$1"private-launcher"');
    if (configPath && customized) await fsp.writeFile(configPath, customized);
    const outcome = await captureCli(["install", "--refresh", "--target", client.target, "--yes", "--pretty"]);
    expect(outcome.stderr).toBe("");
    expect(outcome.stdout).toContain(`${client.target}: skipped`);
    expect(outcome.stdout).toContain("restore the original installed skill and retry");
    if (configPath) {
      expect(outcome.stdout).toContain(`${client.entry}.command`);
      expect(outcome.stdout).toContain("restore the original installer fields and retry");
      await expect(fsp.readFile(configPath, "utf8")).resolves.toBe(customized);
    }
    expect(outcome.stdout).not.toContain("private-launcher");
    expect(outcome.stdout).not.toContain(": update ");
    await expect(fsp.readFile(skillPath, "utf8")).resolves.toBe(userSkill);
    await expect(fsp.readFile(markerPath, "utf8")).resolves.toBe(marker);
  });

  it("does not adopt a detected manual entry or recreate a deleted file", async () => {
    const cursorConfig = path.join(home, ".cursor", "mcp.json");
    const manual = legacyConfig(CURSOR).replace('"."', '"${workspaceFolder}"');
    await writeFixture(cursorConfig, manual);
    const { configPath, skillPath } = await seedLegacyClient(home, CODEX);
    await fsp.rm(skillPath);
    await fsp.rm(configPath!);

    const output = await refreshCodegraphTargets({ yes: true });
    expect(output.targets).toEqual(["codex", "cursor"]);
    expectChangedFile(output, cursorConfig, "not-installed");
    expectChangedFile(output, skillPath, "not-installed");
    expectChangedFile(output, configPath!, "not-installed");
    await expect(fsp.readFile(cursorConfig, "utf8")).resolves.toBe(manual);
    await expect(fsp.stat(skillPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fsp.stat(configPath!)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fsp.stat(path.join(home, ".cursor", "skills"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not treat an accepted pre-existing entry as installed", async () => {
    const configPath = path.join(home, ".cursor", "mcp.json");
    const canonical = JSON.stringify({
      mcpServers: {
        codegraph: {
          type: "stdio",
          command: "codegraph",
          args: ["mcp", "serve", "--root", "${workspaceFolder}", "--stdio"],
        },
      },
    });
    await writeFixture(configPath, canonical);
    await installCodegraphTargets({ targetIds: ["cursor"], yes: true });
    expectChangedFile(await refreshCodegraphTargets({ yes: true }), configPath, "not-installed");
    await uninstallCodegraphTargets({ targetIds: ["cursor"], yes: true });
    await expect(fsp.readFile(configPath, "utf8")).resolves.toBe(canonical);
  });

  it("refreshes a legacy entry but cannot prove ownership of a skill installed before checksums", async () => {
    const { configPath, markerPath, marker, skillPath } = await seedLegacyClient(home, CURSOR);
    const olderMarker = marker
      .replace(/^skillSha256=.*\n/mu, "")
      .replace("codegraph install --target cursor --yes --force", "codegraph skill install --agent cursor --force");
    await fsp.writeFile(markerPath, olderMarker);
    const result = await captureCli(["install", "--refresh", "--target", "cursor", "--yes"]);
    expect(result.stdout).toContain("This older marker lacks a skill checksum.");
    expect(result.stdout).toContain('mcpServers.codegraph.args[3]: "." -> "${workspaceFolder}"');
    expect(await fsp.readFile(configPath!, "utf8")).toContain("${workspaceFolder}");
    await expect(fsp.readFile(skillPath, "utf8")).resolves.toBe(LEGACY_SKILL);
  });

  it.each([["--force"], ["--all"], ["--detect"], ["--print-config", "cursor"]])(
    "rejects --refresh combined with %s",
    async (...flags) => {
      const result = await captureCli(["install", "--refresh", "--yes", ...flags]);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(`--refresh cannot be combined with ${flags[0]}`);
    },
  );

  it("uses the recorded Cursor form rather than mistaking an edited root for an older install", async () => {
    const fixture = await seedLegacyClient(home, CURSOR);
    await refreshCodegraphTargets({ yes: true });
    const edited = JSON.stringify({
      mcpServers: { codegraph: { type: "stdio", command: "codegraph", args: STANDARD_ARGS } },
    });
    await fsp.writeFile(fixture.configPath!, edited);
    const second = await captureCli(["install", "--refresh", "--yes"]);
    expect(second.stdout).toContain("mcpServers.codegraph.args[3]");
    expect(second.stdout).not.toContain(": update ");
    await expect(fsp.readFile(fixture.configPath!, "utf8")).resolves.toBe(edited);
    await uninstallCodegraphTargets({ targetIds: ["cursor"], yes: true });
    await expect(fsp.readFile(fixture.configPath!, "utf8")).resolves.toBe(edited);
  });

  it.each([
    [
      "changed enabled field",
      (source: string) => source.replace('"enabled": true', '"enabled": false'),
      "mcp.codegraph.enabled",
    ],
    [
      "conflicting nested entry",
      (source: string) => source.replace('"peer":', '"codegraph":'),
      "mcp.servers.codegraph",
    ],
    [
      "user-added codemode field",
      (source: string) => source.replace('"enabled": true', '"codemode": true, "enabled": true'),
      "mcp.codegraph.codemode",
    ],
    [
      "duplicate owned field",
      (source: string) => source.replace('"enabled": true', '"enabled": false, "enabled": true'),
      "Remove duplicate enabled",
    ],
  ])("does not migrate OpenCode with a %s", async (_label, edit, field) => {
    const { configPath, config } = await seedLegacyClient(home, OPENCODE);
    const original = edit(config!);
    await fsp.writeFile(configPath!, original);
    const result = await captureCli(["install", "--refresh", "--target", "opencode", "--yes"]);
    expect(result.stdout).toContain("opencode: skipped");
    expect(result.stdout).toContain(field);
    await expect(fsp.readFile(configPath!, "utf8")).resolves.toBe(original);
  });

  it("creates the nested OpenCode map when only the legacy entry exists", async () => {
    const { configPath } = await seedLegacyClient(home, OPENCODE);
    await fsp.writeFile(
      configPath!,
      JSON.stringify({
        otherSetting: 123,
        mcp: { codegraph: { type: "local", enabled: true, command: ["codegraph", ...STANDARD_ARGS] } },
      }),
    );
    await refreshCodegraphTargets({ targetIds: ["opencode"], yes: true });
    expect(JSON.parse(await fsp.readFile(configPath!, "utf8"))).toEqual({
      otherSetting: 123,
      mcp: {
        servers: {
          codegraph: { type: "local", disabled: false, codemode: false, command: ["codegraph", ...STANDARD_ARGS] },
        },
      },
    });
    await uninstallCodegraphTargets({ targetIds: ["opencode"], yes: true });
    const config = JSON.parse(await fsp.readFile(configPath!, "utf8")) as unknown;
    expect(config).toMatchObject({ otherSetting: 123 });
    expect(config).not.toHaveProperty("mcp.servers.codegraph");
  });

  it("doctor recommends a refresh for outdated MCP config, not edited or current entries", async () => {
    const currentSkill = await fsp.readFile(BUNDLED_SKILL_PATH, "utf8");
    const fixture = await seedLegacyClient(home, CURSOR, currentSkill);
    const opencode = await seedLegacyClient(home, OPENCODE, currentSkill);
    await fsp.writeFile(opencode.configPath!, opencode.config!.replace('"enabled": true', '"enabled": false'));
    const pretty = await captureCli(["doctor", "--pretty"]);
    expect(pretty.stdout).toContain(
      "Agent integration updates available for cursor. Preview with codegraph install --refresh.",
    );
    const json = await captureCli(["doctor", "--json"]);
    expect(JSON.parse(json.stdout)).toMatchObject({
      installerRefresh: { targets: ["cursor"], command: "codegraph install --refresh" },
    });
    await expect(fsp.readFile(fixture.configPath!, "utf8")).resolves.toBe(fixture.config);
    await expect(fsp.readFile(fixture.markerPath, "utf8")).resolves.toBe(fixture.marker);
    await refreshCodegraphTargets({ yes: true });
    const after = await captureCli(["doctor", "--json"]);
    expect(JSON.parse(after.stdout)).not.toHaveProperty("installerRefresh");
  });

  it("leaves a concurrent user edit in place and rolls back earlier refresh writes", async () => {
    const { configPath, config, skillPath, marker, markerPath } = await seedLegacyClient(home, CURSOR);
    const write = fsp.writeFile.bind(fsp);
    const userEdit = config!.replace("user-setting", "late-user-setting");
    const spy = vi.spyOn(fsp, "writeFile").mockImplementation(async (file, ...rest) => {
      if (String(file).startsWith(`${configPath}.codegraph-tmp-`)) await write(configPath!, userEdit);
      return await write(file, ...rest);
    });
    try {
      await expect(refreshCodegraphTargets({ yes: true })).rejects.toThrow("Config changed during refresh");
    } finally {
      spy.mockRestore();
    }
    await expect(fsp.readFile(configPath!, "utf8")).resolves.toBe(userEdit);
    await expect(fsp.readFile(skillPath, "utf8")).resolves.toBe(LEGACY_SKILL);
    await expect(fsp.readFile(markerPath, "utf8")).resolves.toBe(marker);
  });

  it("plans under the same lock as a concurrent install", async () => {
    const { configPath } = await seedLegacyClient(home, CURSOR);
    // A plain install upgrades this exact older Cursor entry as part of the transaction.
    await fsp.writeFile(
      configPath!,
      JSON.stringify({
        mcpServers: {
          codegraph: {
            type: "stdio",
            command: "codegraph",
            args: STANDARD_ARGS,
          },
        },
      }),
    );
    const installWriting = Promise.withResolvers<void>();
    const finishInstall = Promise.withResolvers<void>();
    const rename = fsp.rename.bind(fsp);
    const spy = vi.spyOn(fsp, "rename").mockImplementation(async (source, destination) => {
      if (destination === configPath) {
        installWriting.resolve();
        await finishInstall.promise;
      }
      await rename(source, destination);
    });
    const installing = installCodegraphTargets({ targetIds: ["cursor"], yes: true });
    try {
      await Promise.race([installWriting.promise, installing]);
      await expect(refreshCodegraphTargets({ targetIds: ["cursor"], yes: true })).rejects.toThrow(
        "Another Codegraph installer is still updating",
      );
      finishInstall.resolve();
      const installed = await installing;
      const refreshed = await refreshCodegraphTargets({ targetIds: ["cursor"], yes: true });
      expect(installed.installed).toBe(true);
      expectChangedFile(refreshed, configPath!, "unchanged");
      expect(await fsp.readFile(configPath!, "utf8")).toContain("${workspaceFolder}");
    } finally {
      finishInstall.resolve();
      await installing.finally(() => spy.mockRestore());
    }
  });

  describe("fresh install and refresh agree on the OpenCode entry", () => {
    const V2_ENTRY = {
      type: "local",
      command: ["codegraph", ...STANDARD_ARGS],
      disabled: false,
      codemode: false,
    };

    async function expectRefreshUnchanged(target: InstallTargetId, configPath: string): Promise<RefreshResult> {
      const preview = await refreshCodegraphTargets({ targetIds: [target], yes: false });
      expectChangedFile(preview, configPath, "unchanged");
      return preview;
    }

    it("writes the refresh shape on a fresh install, and a refresh right after reports unchanged", async () => {
      const configPath = path.join(home, OPENCODE.file!);
      await installCodegraphTargets({ targetIds: ["opencode"], yes: true });
      const installed = await fsp.readFile(configPath, "utf8");
      expect(JSON.parse(installed)).toEqual({ mcp: { servers: { codegraph: V2_ENTRY } } });
      const plan = await expectRefreshUnchanged("opencode", configPath);
      expect(plan.changes.map(({ action }) => action)).toEqual(["unchanged", "unchanged", "unchanged"]);
      await expect(fsp.readFile(configPath, "utf8")).resolves.toBe(installed);
    });

    it("keeps other servers and user fields on a fresh install, and a refresh stays unchanged", async () => {
      const configPath = path.join(home, OPENCODE.file!);
      await writeFixture(
        configPath,
        [
          "{",
          "  // keep top comment",
          '  "theme": "dark",',
          '  "mcp": {',
          '    "other": { "type": "local", "command": ["other"], "enabled": true },',
          '    "servers": { "peer": { "type": "local", "command": ["peer"], "disabled": true } },',
          "  },",
          "}",
          "",
        ].join("\n"),
      );
      await installCodegraphTargets({ targetIds: ["opencode"], yes: true });
      const installed = await fsp.readFile(configPath, "utf8");
      expect(installed).toContain("// keep top comment");
      expect(parseJsonc(installed)).toEqual({
        theme: "dark",
        mcp: {
          other: { type: "local", command: ["other"], enabled: true },
          servers: {
            peer: { type: "local", command: ["peer"], disabled: true },
            codegraph: V2_ENTRY,
          },
        },
      });
      await expectRefreshUnchanged("opencode", configPath);
      await expect(fsp.readFile(configPath, "utf8")).resolves.toBe(installed);
    });

    it("leaves an existing v1 entry for refresh, which then migrates it", async () => {
      const { configPath } = await seedLegacyClient(home, OPENCODE);
      const v1 = `${JSON.stringify(
        {
          mcp: {
            codegraph: { type: "local", enabled: true, command: ["codegraph", ...STANDARD_ARGS] },
            other: { type: "local", command: ["other"] },
          },
        },
        null,
        2,
      )}\n`;
      await fsp.writeFile(configPath!, v1);
      await installCodegraphTargets({ targetIds: ["opencode"], yes: true });
      await expect(fsp.readFile(configPath!, "utf8")).resolves.toBe(v1);
      const preview = await refreshCodegraphTargets({ targetIds: ["opencode"], yes: false });
      expectChangedFile(preview, configPath!, "update");
      await refreshCodegraphTargets({ targetIds: ["opencode"], yes: true });
      expect(JSON.parse(await fsp.readFile(configPath!, "utf8"))).toEqual({
        mcp: { other: { type: "local", command: ["other"] }, servers: { codegraph: V2_ENTRY } },
      });
      await expectRefreshUnchanged("opencode", configPath!);
    });

    it("keeps the Kilo entry shape on a fresh install", async () => {
      const configPath = path.join(home, ".config/kilo/kilo.jsonc");
      await installCodegraphTargets({ targetIds: ["kilo"], yes: true });
      expect(JSON.parse(await fsp.readFile(configPath, "utf8"))).toEqual({
        mcp: { codegraph: { type: "local", command: ["codegraph", ...STANDARD_ARGS] } },
      });
      await expectRefreshUnchanged("kilo", configPath);
    });
  });
});
