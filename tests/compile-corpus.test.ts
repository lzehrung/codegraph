import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { IMAGES, compileCorpus, volumeName } from "../scripts/maintainer/compile-corpus.mjs";
import { createTempRootRegistry } from "./helpers/filesystem.js";

const roots = createTempRootRegistry();
afterEach(() => roots.cleanup());

type Reply = { status?: number; stdout?: string; stderr?: string; missing?: boolean; hang?: boolean };
type Call = { command: string; args: string[]; options: Record<string, unknown>; stdin: string };
type Behavior = {
  volume?: "absent" | "complete" | "partial";
  daemon?: Reply;
  fetch?: Reply;
  build?: Reply;
  timeoutMs?: number;
};

const BUILD_COMMANDS = { go: "go build", rust: "cargo check" } as const;
const FETCH_COMMANDS = { go: "go mod download", rust: "cargo fetch --locked" } as const;
const LOCK_FILES = { go: "go.sum", rust: "Cargo.lock" } as const;
const ok: Reply = { status: 0 };

function script(call: Call): string {
  return call.args.at(-1) ?? "";
}

// Stands in for docker and tar: answers by subcommand and records every call with the bytes sent on stdin.
function sandbox(behavior: Behavior = {}) {
  const calls: Call[] = [];
  const volumes = new Set<string>();
  const killed: string[] = [];

  function reply(call: Call): Reply {
    if (call.command === "tar") return { status: 0, stdout: `ARCHIVE(${call.args.slice(3).join(" ")})` };
    const [verb, sub] = call.args;
    if (verb === "version") return behavior.daemon ?? ok;
    if (verb === "image" || verb === "pull") return ok;
    if (verb === "kill") return ok;
    if (verb === "volume" && sub === "inspect") return { status: volumes.has(call.args[2]) ? 0 : 1 };
    if (verb === "volume" && sub === "create") {
      volumes.add(call.args[2]);
      return ok;
    }
    if (verb === "volume" && sub === "rm") {
      volumes.delete(call.args[2]);
      return ok;
    }
    if (call.args.includes("chmod")) return ok;
    if (call.args.includes("test")) return { status: behavior.volume === "complete" ? 0 : 1 };
    if (script(call).includes("go mod download") || script(call).includes("cargo fetch")) return behavior.fetch ?? ok;
    return behavior.build ?? { status: 0, stdout: "built\n" };
  }

  function spawn(command: string, args: string[], options: Record<string, unknown>) {
    const call: Call = { command, args, options, stdin: "" };
    calls.push(call);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => {
        const name = args[args.indexOf("--name") + 1];
        killed.push(name);
        child.emit("close", 137);
      },
    });
    const finish = () => {
      const result = reply(call);
      if (result.hang) return;
      if (result.missing) {
        child.emit("error", Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" }));
        child.emit("close", -2);
        return;
      }
      child.stdout.end(result.stdout ?? "");
      child.stderr.end(result.stderr ?? "");
      setImmediate(() => child.emit("close", result.status ?? 0));
    };
    const stdio = options.stdio as string[];
    if (stdio[0] === "pipe") {
      child.stdin.on("data", (chunk: Buffer) => (call.stdin += chunk.toString()));
      child.stdin.on("end", finish);
    } else {
      setImmediate(finish);
    }
    return child;
  }

  return { spawn, calls, volumes, killed };
}

async function tree(kind: "go" | "rust", lock = "lock v1\n") {
  const root = await roots.create("codegraph-compile-corpus-");
  fs.writeFileSync(path.join(root, LOCK_FILES[kind]), lock);
  fs.writeFileSync(path.join(root, kind === "go" ? "go.mod" : "Cargo.toml"), "manifest\n");
  return root;
}

async function run(kind: "go" | "rust", behavior: Behavior = {}, lock?: string) {
  const root = await tree(kind, lock);
  return runIn(kind, root, behavior);
}

async function runIn(kind: "go" | "rust", root: string, behavior: Behavior = {}) {
  const box = sandbox(behavior);
  if (behavior.volume && behavior.volume !== "absent") box.volumes.add(volumeName(kind, root));
  let stdout = "";
  let stderr = "";
  const code = await compileCorpus([kind, root], {
    spawn: box.spawn,
    out: (text: string) => (stdout += text),
    err: (text: string) => (stderr += text),
    timeoutMs: behavior.timeoutMs ?? 60_000,
  });
  return { ...box, code, stdout, stderr, root };
}

function runCalls(calls: Call[]) {
  return calls.filter((call) => call.command === "docker" && call.args[0] === "run");
}

function mounts(call: Call) {
  return call.args.flatMap((arg, index) => (call.args[index - 1] === "-v" ? [arg] : []));
}

describe.each(["go", "rust"] as const)("%s corpus compile", (kind) => {
  it("compiles in a sealed container with no network, no bind mount and a read-only dependency volume", async () => {
    const { code, calls, root } = await run(kind);
    expect(code).toBe(0);
    const compile = runCalls(calls).find((call) => script(call).includes(BUILD_COMMANDS[kind]));
    if (!compile) throw new Error("No compile container was started");
    const args = compile.args.join(" ");
    expect(args).toContain("--network none");
    expect(args).toContain("--cap-drop ALL");
    expect(args).toContain("--security-opt no-new-privileges");
    expect(args).toContain("--user 1000:1000");
    expect(args).toContain("--read-only");
    expect(args).toContain("--tmpfs /work:");
    for (const limit of ["--memory ", "--cpus ", "--pids-limit "]) expect(args).toContain(limit);
    expect(args).not.toContain("--mount");
    expect(args).not.toContain("--privileged");
    expect(args).not.toMatch(/--(?:network|net) (?!none)/);
    expect(args).toContain(IMAGES[kind]);
    const [volume] = mounts(compile);
    expect(mounts(compile)).toHaveLength(1);
    expect(volume).toBe(`${volumeName(kind, root)}:/deps:ro`);
    expect(volume).toMatch(/^codegraph-corpus-[a-z]+-[0-9a-f]{12}-[0-9a-f]{16}:\/deps:ro$/);
    expect(compile.stdin).toMatch(/^ARCHIVE\(/);
    expect(compile.stdin).toContain(`./${LOCK_FILES[kind]}`);
  });

  it("downloads dependencies in a separate container that never runs a build command", async () => {
    const { code, calls } = await run(kind);
    expect(code).toBe(0);
    const containers = runCalls(calls).filter((call) => script(call).includes("tar -x"));
    const [download, compile] = containers;
    expect(containers).toHaveLength(2);
    expect(script(download)).toContain(FETCH_COMMANDS[kind]);
    for (const command of ["go build", "go vet", "go run", "go test", "cargo check", "cargo build", "cargo test"])
      expect(script(download)).not.toContain(command);
    expect(script(compile)).not.toContain(FETCH_COMMANDS[kind]);
    expect(download.args.join(" ")).not.toContain("--network");
    expect(download.args.join(" ")).toContain("--cap-drop ALL");
    expect(mounts(download)).toEqual([expect.stringMatching(/:\/deps$/)]);
    const setup = runCalls(calls).filter((call) => !containers.includes(call));
    expect(setup).toHaveLength(1);
    expect(setup[0].args.join(" ")).toContain("--network none");
  });

  it("starts every process hidden and without a shell", async () => {
    const { calls } = await run(kind);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.options.windowsHide).toBe(true);
      expect(call.options.shell).toBeUndefined();
      expect(["docker", "tar"]).toContain(call.command);
    }
  });

  it("gives a changed lock file a new dependency volume and an unchanged one the same volume", async () => {
    const root = await tree(kind, "lock v1\n");
    const first = volumeName(kind, root);
    expect(volumeName(kind, root)).toBe(first);
    fs.writeFileSync(path.join(root, LOCK_FILES[kind]), "lock v2\n");
    const changed = volumeName(kind, root);
    expect(changed).not.toBe(first);
    const { calls } = await runIn(kind, root);
    const created = calls.filter((call) => call.args[0] === "volume" && call.args[1] === "create");
    expect(created.map((call) => call.args[2])).toEqual([changed]);
  });

  it("reuses a completed dependency volume without downloading", async () => {
    const { code, calls } = await run(kind, { volume: "complete" });
    expect(code).toBe(0);
    expect(calls.some((call) => call.args[1] === "create")).toBe(false);
    expect(runCalls(calls).some((call) => script(call).includes(FETCH_COMMANDS[kind]))).toBe(false);
    expect(runCalls(calls).some((call) => script(call).includes(BUILD_COMMANDS[kind]))).toBe(true);
  });

  it("starts a partial dependency volume over", async () => {
    const { code, calls, volumes, root } = await run(kind, { volume: "partial" });
    expect(code).toBe(0);
    const verbs = calls.filter((call) => call.args[0] === "volume").map((call) => call.args[1]);
    expect(verbs).toEqual(["inspect", "rm", "create"]);
    expect(volumes.has(volumeName(kind, root))).toBe(true);
  });

  it("removes the volume and builds nothing when the download fails", async () => {
    const { code, calls, volumes, stderr } = await run(kind, { fetch: { status: 1, stderr: "checksum mismatch\n" } });
    expect(code).toBe(3);
    expect(stderr).toContain("checksum mismatch");
    expect(volumes.size).toBe(0);
    expect(runCalls(calls).some((call) => script(call).includes(BUILD_COMMANDS[kind]))).toBe(false);
  });

  it("reports a compile error with the compiler output and exit 1", async () => {
    const { code, stderr } = await run(kind, {
      build: { status: 1, stderr: "zz.go:3:36: undefined: undefinedName\n" },
    });
    expect(code).toBe(1);
    expect(stderr).toContain("undefined: undefinedName");
  });

  it("stops the container and fails the compile when it runs too long", async () => {
    const { code, killed, calls, stderr } = await run(kind, {
      volume: "complete",
      build: { hang: true },
      timeoutMs: 20,
    });
    expect(code).toBe(1);
    expect(stderr).toContain("timed out");
    const compile = runCalls(calls).find((call) => script(call).includes(BUILD_COMMANDS[kind]));
    expect(compile?.args).toContain(killed[0]);
    expect(calls.some((call) => call.args[0] === "kill" && call.args[1] === killed[0])).toBe(true);
  });

  it("treats a docker start failure as an environment failure, not a compile error", async () => {
    const { code, stderr } = await run(kind, { build: { status: 125, stderr: "invalid --cpus value\n" } });
    expect(code).toBe(3);
    expect(stderr).toContain("invalid --cpus value");
  });
});

it("sends the tree as a tar stream without .git, target or .codegraph at the top level", async () => {
  const root = await tree("go");
  for (const dir of [".git", "target", ".codegraph", "sub/target"])
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  const { calls } = await runIn("go", root);
  const archive = calls.find((call) => call.command === "tar");
  if (!archive) throw new Error("No archive was made");
  expect(archive.args.slice(0, 3)).toEqual(["-C", root, "-cf"]);
  expect(archive.args.slice(4).sort()).toEqual(["./go.mod", "./go.sum", "./sub"]);
});

function answerDocument(file = "main.go") {
  return {
    version: 1,
    go: "go1.27.5",
    platform: "linux/amd64",
    tags: ["small"],
    files: [file],
    production: {
      files: [0],
      sites: [{ p: [0, 1, 9], n: "example", r: "package-clause", x: "package-clause" }],
      imports: [],
      switches: [],
      implements: [],
      problems: [],
    },
    tests: null,
  };
}

async function runAnswers(behavior: Behavior, data = JSON.stringify(answerDocument()), answerLimit?: number) {
  const hash = `module.example/locked v1.2.3 h1:${"A".repeat(43)}=\n`;
  const root = await tree("go", hash);
  fs.writeFileSync(path.join(root, "main.go"), "package example\n");
  const box = sandbox({ ...behavior, build: { status: 0, stdout: data } });
  let stdout = "";
  let stderr = "";
  const code = await compileCorpus(["go-answers", root, "small"], {
    spawn: box.spawn,
    out: (text: string) => (stdout += text),
    err: (text: string) => (stderr += text),
    answerLimit,
  });
  return { ...box, code, stdout, stderr };
}

describe("Go answers", () => {
  it("fetches only locked modules, and runs the collector with the same offline boundary as the compiler", async () => {
    const data = JSON.stringify(answerDocument());
    const { code, calls, stdout } = await runAnswers({}, data);
    const containers = runCalls(calls);
    const fetch = containers.find((call) => script(call).includes("go mod download"));
    const collect = containers.find((call) => script(call).includes("/work/go-truth"));
    if (!fetch || !collect) throw new Error("Missing sealed container stage");
    expect(fetch.stdin).toBe("ARCHIVE(- ./go.sum)");
    expect(fetch.args).toContain("GOSUMDB=sum.golang.org");
    expect(script(fetch)).not.toMatch(/\bgo (?:build|test|run|generate)\b/);
    const command = collect.args.join(" ");
    for (const flag of [
      "--network none",
      "--user 1000:1000",
      "--cap-drop ALL",
      "--security-opt no-new-privileges",
      "--read-only",
      "--tmpfs /work:",
      "--memory 8g",
      "--cpus 6",
      "--pids-limit 1024",
      "CGO_ENABLED=0",
      "GOFLAGS=-mod=readonly",
      "GOTOOLCHAIN=local",
      IMAGES.go,
    ])
      expect(command).toContain(flag);
    expect(mounts(collect)).toEqual([expect.stringMatching(/^codegraph-corpus-go-[\da-f-]+-answers-v1:\/deps:ro$/)]);
    expect(command).not.toMatch(/--privileged|--mount|-toolexec|\bgo (?:test|generate|vet)\b/);
    expect(script(collect)).toContain("go build -o /work/go-truth /work/oracle.go");
    expect(collect.stdin).toContain("./main.go");
    expect(code).toBe(0);
    expect(stdout).toBe(data);
  });

  it("rejects oversized output rather than publishing a prefix", async () => {
    const { code, stdout, stderr } = await runAnswers({}, JSON.stringify(answerDocument()), 128);
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("exceeded its size limit");
  });

  it.each(["../main.go", "/main.go", "C:/main.go", "fake.go"])("rejects unowned path %s", async (file) => {
    const { code, stdout, stderr } = await runAnswers({}, JSON.stringify(answerDocument(file)));
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("Invalid Go answer document");
  });

  it("rejects a structurally invalid answer record", async () => {
    const data = answerDocument();
    data.production.sites[0].p[0] = 1;
    const { code, stdout, stderr } = await runAnswers({}, JSON.stringify(data));
    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("identifier position");
  });

  it("rejects linked inputs before starting an archive or container", async () => {
    const root = await tree("go");
    fs.linkSync(path.join(root, "go.mod"), path.join(root, "linked.go"));
    const box = sandbox();
    let stderr = "";
    const code = await compileCorpus(["go-answers", root], {
      spawn: box.spawn,
      err: (text: string) => (stderr += text),
    });
    expect(code).toBe(2);
    expect(stderr).toContain("link or special file");
    expect(box.calls).toEqual([]);
  });

  it("cannot run even the collector locally when Docker is missing", async () => {
    const { code, calls, stdout, stderr } = await runAnswers({ daemon: { missing: true } });
    expect(code).toBe(3);
    expect(stdout).toBe("");
    expect(stderr).toContain("no local fallback");
    expect(calls.map((call) => call.command)).toEqual(["docker"]);
  });
});

describe("missing or stopped docker", () => {
  it.each(["go", "rust"] as const)("exits 3 and starts no local tool when docker is missing (%s)", async (kind) => {
    const { code, calls, stderr } = await run(kind, { daemon: { missing: true } });
    expect(code).toBe(3);
    expect(stderr).toContain("not installed");
    expect(stderr).toContain("no local fallback");
    expect(calls.map((call) => call.command)).toEqual(["docker"]);
  });

  it("exits 3 before archiving anything when the daemon is not running", async () => {
    const { code, calls, stderr } = await run("go", { daemon: { status: 1, stderr: "cannot connect\n" } });
    expect(code).toBe(3);
    expect(stderr).toContain("cannot connect");
    expect(calls.map((call) => call.command)).toEqual(["docker"]);
  });
});

describe("Go programs of our own", () => {
  it("runs them in the sealed container only, and prints what they say", async () => {
    const root = await tree("go");
    const box = sandbox({ build: { status: 0, stdout: '{"p0":"7 20"}\n' } });
    let stdout = "";
    const code = await compileCorpus(["go-run", root], { spawn: box.spawn, out: (text: string) => (stdout += text) });
    expect(code).toBe(0);
    expect(stdout).toBe('{"p0":"7 20"}\n');
    expect(box.calls.every(({ command }) => command === "docker" || command === "tar")).toBe(true);
    const sealed = runCalls(box.calls).filter((call) => script(call).includes("go run"));
    expect(sealed).toHaveLength(1);
    const command = sealed[0].args.join(" ");
    for (const flag of ["--network none", "--user 1000:1000", "--cap-drop ALL", "--read-only", "--tmpfs /work:"]) {
      expect(command).toContain(flag);
    }
  });
});

describe("usage", () => {
  it.each([[[]], [["ruby", "."]], [["go"]], [["go", ".", "--network"]], [["go", "this-directory-does-not-exist"]]])(
    "exits 2 without starting anything for %j",
    async (argv) => {
      const box = sandbox();
      let stderr = "";
      const code = await compileCorpus(argv, {
        spawn: box.spawn,
        out: () => {},
        err: (text: string) => (stderr += text),
      });
      expect(code).toBe(2);
      expect(stderr).toContain("Usage: npm run corpus:compile");
      expect(box.calls).toEqual([]);
    },
  );
});
