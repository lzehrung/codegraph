import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { createServer, request } from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkTmpDir } from "./helpers/filesystem.js";
import { currentNativeTargetSuffix } from "../src/native/binding-loader.js";

const cli = path.resolve("dist/bin/cli.js");
const executable = process.platform === "win32" ? "codegraph-connector.exe" : "codegraph-connector";
const binary = path.resolve("packages/codegraph-native", executable);
const bridges = existsSync(binary) && "shouldUpgradeCallback" in createServer() ? ["node", "rust"] : ["node"];
if (process.env.CODEGRAPH_TEST_CONNECTOR === "1" && !bridges.includes("rust")) {
  throw new Error("The connector test lane requires a built program and a compatible Node runtime.");
}
const init = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "pipe", version: "1" } };
const revision = "io.modelcontextprotocol/protocolVersion";
const meta = { [revision]: "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
const read = { name: "get_file", arguments: { file: "a.ts" } };
const success = { result: { content: [{ text: expect.stringContaining("area") }] } };
const line = (id: number | undefined, method: string, params?: object) =>
  `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;

type Reply = { id: number; result?: unknown; error?: { code: number; message: string } };

// Use the bundled command and real pipes: the SDK client would repair or reject
// several of these frames before the stdio server ever saw them.
describe.each(bridges)("connector boundary (%s)", (bridge) => {
  let root: string;
  let state: string;
  let env: NodeJS.ProcessEnv;
  const close: (() => Promise<void>)[] = [];
  const registry = () => path.join(root, ".codegraph", "server.json");
  const owner = async () => JSON.parse(await fs.readFile(registry(), "utf8")) as { pid: number; url: string };
  const stop = async () => {
    await promisify(execFile)(process.execPath, [cli, "server", "stop", "--root", root], { env, windowsHide: true });
  };
  beforeEach(async () => {
    root = await mkTmpDir("cg-connector-project-");
    state = await mkTmpDir("cg-connector-state-");
    await fs.writeFile(path.join(root, "a.ts"), "export const area = 42;\n");
    env = {
      ...process.env,
      LOCALAPPDATA: state,
      XDG_STATE_HOME: state,
      CODEGRAPH_DISABLE_CONNECTOR: bridge === "node" ? "1" : "0",
    };
  });
  afterEach(async () => {
    await Promise.all(close.splice(0).map((end) => end()));
    if (existsSync(registry())) await stop();
  }, 30_000);
  function start(args: string[] = [], entry = cli, selected = root) {
    const child = spawn(
      process.execPath,
      [entry, "mcp", "serve", "--stdio", "--root", selected, "--no-warmup", "--no-watch", ...args],
      { env, windowsHide: true },
    );
    const exited = once(child, "close");
    const replies: Reply[] = [];
    const waiting = new Map<number, (value: Reply) => void>();
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (s: string) => {
      stderr += s;
    });
    child.stdin.on("error", () => child.stdin.destroy());
    createInterface({ input: child.stdout }).on("line", (text) => {
      const message = JSON.parse(text) as Reply;
      if (message.id === undefined) return;
      replies.push(message);
      waiting.get(message.id)?.(message);
    });
    const send = (id: number, frame: string | Buffer) => {
      const response = Promise.withResolvers<Reply>();
      waiting.set(id, response.resolve);
      child.stdin.write(frame);
      return response.promise;
    };
    const ask = (id: number, method: string, params?: object) => send(id, line(id, method, params));
    const initialize = async () => {
      expect(await ask(0, "initialize", init)).toMatchObject({ result: { protocolVersion: init.protocolVersion } });
      child.stdin.write(line(undefined, "notifications/initialized"));
    };
    close.push(async () => {
      child.stdin.end();
      await exited;
    });
    return { child, ask, send, initialize, exited, replies, diagnostic: () => stderr };
  }
  async function preload(code: string) {
    const file = path.join(state, "observe.mjs");
    await fs.writeFile(
      file,
      `import fs from 'node:fs'; import fsp from 'node:fs/promises'; import path from 'node:path';\n${code}`,
    );
    env.NODE_OPTIONS = `--import=${pathToFileURL(file).href}`;
  }

  // Hold one real tool open without blocking the owner's event loop.
  async function holdRead() {
    const seen = path.join(state, "reading");
    const release = path.join(state, "release");
    await fs.writeFile(path.join(root, "held.txt"), "area\n");
    await preload(`const open = fsp.open; fsp.open = async (file,...args) => {
      if (path.basename(String(file)) === 'held.txt') await new Promise(resolve => {
        const watch = fs.watch(${JSON.stringify(state)}, () => {
          if (fs.existsSync(${JSON.stringify(release)})) { watch.close(); resolve(); }
        });
        fs.writeFileSync(${JSON.stringify(seen)}, '');
      });
      return open(file,...args);
    };`);
    return { seen, release };
  }

  const subscription = { notifications: { toolsListChanged: true }, _meta: meta };
  const heldRead = { name: "get_file", arguments: { file: "held.txt" } };

  it.each(["call", "cancelled call", "subscription"])(
    "uses a new owner while a retired %s is still open",
    async (kind) => {
      const { seen, release } = await holdRead();
      const a = start();
      const modern = kind === "subscription";
      const file = modern ? { ...read, _meta: meta } : read;
      if (modern) await a.ask(0, "server/discover", { _meta: meta });
      else await a.initialize();
      const open = modern ? a.ask(1, "subscriptions/listen", subscription) : a.ask(1, "tools/call", heldRead);
      expect(await a.ask(2, "tools/call", file)).toMatchObject(success);
      const old = await owner();
      try {
        if (!modern) await expect.poll(() => existsSync(seen), { timeout: 5000 }).toBe(true);
        await fs.unlink(registry());
        expect((await a.ask(3, "tools/call", file)).error?.message).toContain("captured shared Codegraph owner");
        void a.ask(4, "tools/call", file);
        await expect.poll(() => a.replies.find((r) => r.id === 4), { timeout: 10000 }).toMatchObject(success);
        expect(a.replies.some((r) => r.id === 1)).toBe(false);
        if (modern && bridge === "rust") {
          // A second retirement may keep the newest subscription, never both.
          const second = await owner();
          try {
            void a.ask(5, "subscriptions/listen", subscription);
            expect(await a.ask(6, "tools/call", file)).toMatchObject(success);
            await fs.unlink(registry());
            expect((await a.ask(7, "tools/call", file)).error?.message).toContain("captured shared Codegraph owner");
            expect(await a.ask(8, "tools/call", file)).toMatchObject(success);
            expect((await open).error?.message).toContain("not replayed");
            expect(a.replies.some((r) => r.id === 5)).toBe(false);
          } finally {
            if (!existsSync(registry()) || (await owner()).pid !== second.pid) process.kill(second.pid);
          }
        } else if (kind === "cancelled call") {
          a.child.stdin.write(line(undefined, "notifications/cancelled", { requestId: 1 }));
          await expect
            .poll(() => a.replies.find((r) => r.id === 1)?.error?.message, { timeout: 5000 })
            .toContain("cancelled");
          expect(await a.ask(5, "tools/call", file)).toMatchObject(success);
        } else if (!modern) {
          await fs.writeFile(release, "");
          expect(await open).toMatchObject(success);
          expect(a.replies.filter((r) => r.id === 1)).toHaveLength(1);
        }
      } finally {
        await fs.writeFile(release, "");
        if (!existsSync(registry()) || (await owner()).pid !== old.pid) process.kill(old.pid);
      }
    },
    35_000,
  );

  it.each(["subscription", "invalid call", "busy tool"])(
    "exits within the SDK close window with an open %s",
    async (kind) => {
      const { seen, release } = await holdRead();
      const a = start();
      try {
        if (kind === "subscription") {
          await a.ask(0, "server/discover", { _meta: meta });
          void a.ask(1, "subscriptions/listen", subscription);
          expect(await a.ask(2, "tools/call", { ...read, _meta: meta })).toMatchObject(success);
        } else {
          await a.initialize();
          void a.ask(1, "tools/call", kind === "busy tool" ? heldRead : [1]);
          expect(await a.ask(2, "tools/call", read)).toMatchObject(success);
          if (kind === "busy tool") await expect.poll(() => existsSync(seen), { timeout: 5000 }).toBe(true);
        }
        expect(a.replies.some((r) => r.id === 1)).toBe(false);
        a.child.stdin.end();
        await expect.poll(() => a.child.exitCode, { timeout: 2000 }).toBe(0);
      } finally {
        await fs.writeFile(release, "");
      }
    },
    25_000,
  );

  it.each(["registry", "directory", "replacement", "options"])(
    "rediscovers the registered owner after losing the %s",
    async (what) => {
      const a = start();
      await a.initialize();
      expect(await a.ask(1, "tools/call", read)).toMatchObject(success);
      const old = await owner();
      try {
        // Windows keeps the diagnostics file open; rename the directory where possible.
        if (what === "directory" && process.platform !== "win32")
          await fs.rm(path.dirname(registry()), { recursive: true });
        else await fs.unlink(registry());
        if (what === "replacement" || what === "options") {
          const b = start(what === "options" ? ["--allow-build"] : []);
          await b.initialize();
          expect(await b.ask(1, "tools/call", read)).toMatchObject(success);
        }
        expect(await a.ask(2, "tools/call", read)).toMatchObject({
          error: { message: expect.stringContaining("captured shared Codegraph owner") },
        });
        const next = await a.ask(3, "tools/call", read);
        if (what === "options") expect(next.error?.message).toContain("Stop it before changing options");
        else expect(next).toMatchObject(success);
        expect((await owner()).pid).not.toBe(old.pid);
      } finally {
        if (!existsSync(registry()) || (await owner()).pid !== old.pid) process.kill(old.pid);
      }
    },
    45_000,
  );

  it("keeps local requests live during startup, cancels a waiting write and finishes the lifecycle lease on EOF", async () => {
    const held = path.join(state, "held");
    const release = path.join(state, "release");
    await preload(`const open = fsp.open; fsp.open = async (file, ...args) => {
      if (path.basename(String(file)) === 'server.log') {
        fs.writeFileSync(${JSON.stringify(held)}, '');
        while (!fs.existsSync(${JSON.stringify(release)})) await new Promise(resolve => setTimeout(resolve, 20));
      }
      return open(file, ...args);
    };`);
    const a = start(["--allow-build"]);
    const outDir = path.join(root, "cancelled");
    try {
      await a.initialize();
      await expect.poll(() => existsSync(held), { timeout: 10_000 }).toBe(true);
      void a.ask(1, "tools/call", { name: "artifact_build", arguments: { outDir, graphJson: true } });
      a.child.stdin.write(
        line(undefined, "notifications/cancelled", { requestId: 1 }).replace('"requestId":1', '"requestId":1.0'),
      );
      void a.ask(2, "logging/setLevel", { level: "error" });
      void a.ask(3, "ping");
      void a.ask(4, "tools/list");
      await expect.poll(() => a.replies.map((r) => r.id), { timeout: 3000 }).toEqual(expect.arrayContaining([2, 3, 4]));
      // The Node bridge waits for startup to finish before reporting cancellation.
      if (bridge === "rust")
        await expect.poll(() => a.replies.find((r) => r.id === 1)?.error?.message).toContain("cancelled");
      a.child.stdin.end();
    } finally {
      await fs.writeFile(release, "");
    }
    await a.exited;
    await expect.poll(() => existsSync(registry()), { timeout: 15_000 }).toBe(true);
    await stop();
    expect(existsSync(outDir)).toBe(false);
    expect(existsSync(path.join(root, ".codegraph-server.lock"))).toBe(false);
    expect((await fs.readdir(state, { recursive: true })).filter((name) => name.endsWith(".credential"))).toEqual([]);
  }, 35_000);

  // These deadlines span the real helper, owner and relay processes; fake timers
  // in the Vitest worker cannot exercise their socket and health deadlines.
  it("keeps a handed-off call when a blocked owner misses the next handoff", async () => {
    const seen = path.join(state, "reading");
    const release = path.join(state, "release");
    await fs.writeFile(path.join(root, "held.txt"), "area\n");
    await preload(`const open = fsp.open; fsp.open = async (file,...args) => {
      if (path.basename(String(file)) === 'held.txt') {
        fs.writeFileSync(${JSON.stringify(seen)}, '');
        while (!fs.existsSync(${JSON.stringify(release)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);
      }
      return open(file,...args);
    };`);
    const a = start();
    await a.initialize();
    const first = a.ask(1, "tools/call", { name: "get_file", arguments: { file: "held.txt" } });
    try {
      await expect.poll(() => existsSync(seen), { timeout: 15000 }).toBe(true);
      const second = a.ask(2, "tools/call", read);
      expect(await a.ask(3, "ping")).toMatchObject({ result: {} });
      expect(await a.ask(4, "tools/list")).toHaveProperty("result.tools");
      const failure = await second;
      expect(failure.error?.code).toBe(-32603);
      if (bridge === "rust") {
        expect(failure.error?.message).toContain("did not prove its lifecycle identity within 15000ms");
        expect(failure.error?.message).toContain("may still run");
      } else expect(failure.error?.message).toContain("no tool call was sent");
      expect(a.replies.some((m) => m.id === 1)).toBe(false);
      // A second call must get its own bounded proof attempt, even though the
      // confirmed read still owns the old stream.
      void a.ask(6, "tools/call", read);
      await expect
        .poll(() => a.replies.find((m) => m.id === 6)?.error?.message, { timeout: 20000 })
        .toContain("did not prove its lifecycle identity");
    } finally {
      await fs.writeFile(release, "");
    }
    expect(await first).toMatchObject(success);
    expect(await a.ask(5, "tools/call", read)).toMatchObject(success);
    expect(a.replies.filter((m) => m.id === 2)).toHaveLength(1);
  }, 55_000);

  it("answers local requests while the owner hangs and drains a full pipe on EOF", async () => {
    const trigger = path.join(state, "hang");
    const seen = path.join(state, "seen");
    await preload(`if(process.argv.includes('--codegraph-shared-owner')) {
      const stop = ${JSON.stringify(trigger)};
      const watch = fs.watch(${JSON.stringify(state)},()=>{
        if(!fs.existsSync(stop)) return;
        watch.close();
        fs.writeFileSync(${JSON.stringify(seen)},'');
        while(fs.existsSync(stop)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);
      });
    }`);
    const a = start();
    await a.initialize();
    expect(await a.ask(1, "tools/call", read)).toMatchObject(success);
    try {
      await fs.writeFile(trigger, "");
      await expect.poll(() => existsSync(seen)).toBe(true);
      void a.ask(2, "tools/call", read);
      for (let id = 3; id < 33; id++) void a.ask(id, "ping", { pad: "x".repeat(900000) });
      void a.ask(33, "tools/list");
      await expect.poll(() => a.replies.some((m) => m.id === 33), { timeout: 5000 }).toBe(true);
      await expect
        .poll(() => a.replies.find((m) => m.id === 2)?.error?.message, { timeout: 19000 })
        .toContain(bridge === "rust" ? "did not prove its lifecycle identity within 15000ms" : "no tool call was sent");
      a.child.stdin.end();
      expect((await a.exited)[0]).toBe(0);
      expect(a.replies.filter((m) => m.id >= 3 && m.id <= 32)).toHaveLength(30);
    } finally {
      await fs.rm(trigger, { force: true });
    }
  }, 40_000);

  it.skipIf(bridge !== "rust")(
    "starts a tool when the startup health socket expires before ticket delivery",
    async () => {
      // Block immediately after owner registration, before the first ticket can be read.
      await preload(`if (process.argv.includes('--codegraph-shared-owner')) process.once('disconnect', () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 7000);
    });`);
      const a = start();
      await a.initialize();
      expect(await a.ask(1, "tools/call", read)).toMatchObject(success);
    },
    35_000,
  );

  it("can start its first tool when the owner is busy longer than five seconds", async () => {
    const trigger = path.join(state, "pause");
    const seen = path.join(state, "seen");
    await preload(`if(process.argv.includes('--codegraph-shared-owner')) {
      const watch = fs.watch(${JSON.stringify(state)},()=>{
        if(!fs.existsSync(${JSON.stringify(trigger)}))return;
        watch.close(); fs.writeFileSync(${JSON.stringify(seen)},'');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,7000);
      });
    }`);
    const a = start();
    await a.initialize();
    await expect.poll(() => existsSync(registry()), { timeout: 15000 }).toBe(true);
    await expect.poll(() => existsSync(path.join(root, ".codegraph-server.lock"))).toBe(false);
    await fs.writeFile(trigger, "");
    await expect.poll(() => existsSync(seen)).toBe(true);
    expect(await a.ask(1, "tools/call", read)).toMatchObject(success);
  }, 35_000);

  it.skipIf(process.platform !== "linux")(
    "reads a non-blocking pipe without treating EAGAIN as EOF",
    async () => {
      await fs.mkdir(path.join(root, "one/.git"), { recursive: true });
      await fs.mkdir(path.join(root, "two/.git"), { recursive: true });
      const run = `import os,subprocess,sys
r,w=os.pipe()
os.set_blocking(r,False)
p=subprocess.Popen(sys.argv[1:],stdin=r,stdout=subprocess.PIPE)
os.close(r)
with os.fdopen(w,"wb") as pipe:
    pipe.write(sys.stdin.buffer.readline())
    pipe.flush()
    sys.stdout.buffer.write(p.stdout.readline())
    pipe.write(sys.stdin.buffer.read())
output,_=p.communicate(timeout=12)
sys.stdout.buffer.write(output)
sys.exit(p.returncode)`;
      const child = spawn("python3", ["-c", run, process.execPath, cli, "mcp", "serve", "--stdio", "--root", root], {
        windowsHide: true,
        env,
      });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      const exited = once(child, "close");
      child.stdin.end(line(0, "initialize", init) + line(1, "ping"));
      expect((await exited)[0]).toBe(0);
      expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toMatchObject({ id: 1, result: {} });
    },
    20_000,
  );

  it("drains all local answers before closing piped input", async () => {
    await fs.mkdir(path.join(root, "one/.git"), { recursive: true });
    await fs.mkdir(path.join(root, "two/.git"), { recursive: true });
    const a = start();
    a.child.stdin.end(
      line(0, "initialize", init) +
        line(undefined, "notifications/initialized") +
        line(1, "ping") +
        Array.from({ length: 10 }, (_, i) => line(i + 2, "tools/list")).join(""),
    );
    expect((await a.exited)[0], a.diagnostic()).toBe(0);
    expect(a.replies.map((m) => m.id).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i));
    expect(a.replies.find((r) => r.id === 1)?.result).toEqual({});
  });

  it.each(["missing", "multiple"])(
    "answers ping and rejects unknown methods for %s roots",
    async (selection) => {
      await fs.mkdir(path.join(root, "one/.git"), { recursive: true });
      await fs.mkdir(path.join(root, "two/.git"), { recursive: true });
      const a = start([], cli, selection === "missing" ? path.join(root, "missing") : root);
      await a.initialize();
      expect(await a.ask(1, "tools/call", read)).toMatchObject({ result: { isError: true } });
      expect((await a.ask(2, "ping")).result).toEqual({});
      expect((await a.ask(3, "resources/list")).error?.code).toBe(-32601);
    },
    15_000,
  );

  it.skipIf(bridge !== "rust")(
    "uses only a matching program next to the installed addon before reading stdin",
    async () => {
      const copy = await mkTmpDir("cg-installed-connector-", process.cwd());
      const entry = path.join(copy, "dist/bin/cli.js");
      await fs.copyFile("package.json", path.join(copy, "package.json"));
      await fs.cp("dist", path.join(copy, "dist"), {
        recursive: true,
        filter: (file) => !file.endsWith(".map") && !file.endsWith(".ts"),
      });
      await fs.mkdir(path.join(root, "one/.git"), { recursive: true });
      await fs.mkdir(path.join(root, "two/.git"), { recursive: true });
      const name = "@lzehrung/codegraph-native";
      const suffix = currentNativeTargetSuffix()!;
      const platform = `${name}-${suffix}`;
      const metaDir = path.join(copy, "node_modules", name);
      const dir = path.join(metaDir, "node_modules", platform);
      const main = `index.${suffix}.node`;
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(metaDir, "index.js"), "");
      await fs.writeFile(
        path.join(metaDir, "package.json"),
        JSON.stringify({
          name,
          version: "2.0.0",
          main: "index.js",
          optionalDependencies: { [platform]: "2.0.0" },
        }),
      );
      await fs.writeFile(path.join(dir, main), "unused for unscoped startup");
      const version = async (v: string, wire: number) =>
        fs.writeFile(
          path.join(dir, "package.json"),
          JSON.stringify({ name: platform, main, version: v, connectorWire: wire }),
        );
      const program = path.join(dir, executable);
      const pipe = async (required: boolean, accepted: boolean) => {
        env.CODEGRAPH_REQUIRE_CONNECTOR = required ? "1" : "0";
        const session = start([], entry);
        session.child.stdin.end(line(1, "initialize", init) + line(2, "ping"));
        expect((await session.exited)[0], session.diagnostic()).toBe(accepted ? 0 : 1);
        if (accepted) expect(session.replies).toContainEqual(expect.objectContaining({ id: 2, result: {} }));
        else expect(session.diagnostic()).toContain("required");
      };
      await version("2.0.0", 1);
      await fs.copyFile(binary, path.join(root, executable));
      env.PATH = `${root}${path.delimiter}${env.PATH}`;
      await pipe(true, false);
      await fs.copyFile(binary, program);
      await pipe(true, true);
      await version("2.0.1", 1);
      await pipe(true, false);
      await version("2.0.0", 2);
      await pipe(true, false);
      await pipe(false, true);
      await version("2.0.0", 1);
      if (process.platform !== "win32") {
        await fs.chmod(program, 0o644);
        await pipe(true, false);
        await pipe(false, true);
      }
      await fs.writeFile(program, "not an executable");
      await fs.chmod(program, 0o755);
      await pipe(true, false);
      await pipe(false, true);
    },
    30_000,
  );

  it("falls back without consuming the first line when the executable cannot run", async () => {
    const copy = await mkTmpDir("cg-broken-connector-", process.cwd());
    const executablePath = path.join(copy, "packages/codegraph-native", executable);
    await fs.mkdir(path.dirname(executablePath), { recursive: true });
    await fs.writeFile(executablePath, "not an executable");
    await fs.copyFile("package.json", path.join(copy, "package.json"));
    await fs.cp("dist", path.join(copy, "dist"), {
      recursive: true,
      filter: (file) => !file.endsWith(".map") && !file.endsWith(".ts"),
    });
    await fs.mkdir(path.join(root, "one/.git"), { recursive: true });
    await fs.mkdir(path.join(root, "two/.git"), { recursive: true });
    const a = start([], path.join(copy, "dist/bin/cli.js"));
    a.child.stdin.end(line(1, "initialize", init) + line(2, "ping"));
    expect((await a.exited)[0], a.diagnostic()).toBe(0);
    expect(a.replies).toContainEqual(expect.objectContaining({ id: 2, result: {} }));
  }, 20_000);

  it("returns the registry error to the client, not just stderr", async () => {
    await fs.mkdir(path.dirname(registry()));
    await fs.writeFile(registry(), "bad");
    try {
      const a = start();
      await a.initialize();
      expect((await a.ask(1, "tools/call", read)).error?.message).toContain("registry is invalid");
    } finally {
      await fs.unlink(registry());
    }
  }, 20_000);

  it("leaves refused openings to the SDK and accepts the next supported revision", async () => {
    const a = start();
    const bad = await a.ask(1, "server/discover", { _meta: { ...meta, [revision]: "2027-01-01" } });
    expect(bad).toMatchObject({ error: { code: -32022, data: { supported: [meta[revision]] } } });
    expect(await a.ask(2, "tools/list", { _meta: meta })).toMatchObject({ result: { resultType: "complete" } });
    expect(await a.ask(3, "tools/call", { ...read, _meta: meta })).toMatchObject(success);
    const b = start();
    expect(
      (await b.ask(1, "initialize", { capabilities: {}, protocolVersion: init.protocolVersion })).error?.code,
    ).toBe(-32603);
    expect(await b.ask(2, "tools/call", read)).toMatchObject(success);
    const c = start();
    expect((await c.ask(1, "server/discover", { _meta: { [revision]: meta[revision] } })).error?.code).toBe(-32602);
  }, 30_000);

  it("keeps arbitrary tool payloads opaque and treats integral numeric ids as one number", async () => {
    const a = start();
    expect(await a.send(1, line(1, "initialize", init).replace('"id":1', '"id":1e0'))).toHaveProperty("result");
    a.child.stdin.write(line(undefined, "notifications/initialized"));
    expect(await a.send(2, line(2, "tools/call", read).replace('"id":2', '"id":2.0'))).toMatchObject(success);
    for (const [offset, raw] of [`${"[".repeat(140)}0${"]".repeat(140)}`, "1e999", '"\\ud83d"'].entries()) {
      const id = 3 + offset;
      expect(
        await a.send(id, line(id, "tools/call", { ...read, _meta: { extra: "replace" } }).replace('"replace"', raw)),
      ).toMatchObject(success);
    }
    const invalid = Buffer.from(line(6, "tools/call", { ...read, _meta: { extra: "replace" } }));
    invalid[invalid.indexOf("replace")] = 255;
    expect(await a.send(6, invalid)).toMatchObject(success);
    await stop();
    await a.ask(7, "ping");
    expect(a.replies.filter((m) => m.id === 2)).toHaveLength(1);
  }, 30_000);

  it("serves ordinary HTTP requests offering h2c", async () => {
    const a = start();
    await a.initialize();
    expect(await a.ask(1, "tools/call", read)).toMatchObject(success);
    const { url } = await owner();
    for (const route of ["/health", "/mcp"]) {
      const body = route === "/health" ? "" : line(1, "initialize", init);
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = request(
          new URL(route, url),
          {
            method: body ? "POST" : "GET",
            headers: {
              connection: "Upgrade, HTTP2-Settings",
              upgrade: "h2c",
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
              "content-length": Buffer.byteLength(body),
            },
          },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        );
        req.on("error", reject);
        req.end(body);
      });
      expect(status).toBe(200);
    }
  }, 30_000);
});
