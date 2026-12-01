import fsp from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { buildCodegraphGraphJson } from "../src/agent/artifact.js";
import type * as ArtifactModule from "../src/agent/artifact.js";
import { findCallers } from "../src/agent/call-hierarchy.js";
import type * as CallHierarchyModule from "../src/agent/call-hierarchy.js";
import { createAgentSession } from "../src/agent/session.js";
import type * as SessionModule from "../src/agent/session.js";
import { dependencyRecording } from "../src/indexer/dependency-recorder.js";
import type * as RecorderModule from "../src/indexer/dependency-recorder.js";
import { initCodegraphLifecycle } from "../src/lifecycle/manifest.js";
import type * as LifecycleModule from "../src/lifecycle/manifest.js";
import { closeViewerServer, startViewerServer } from "../src/cli/viewer.js";
import type * as ViewerModule from "../src/cli/viewer.js";
import { createTempRootRegistry } from "./helpers/filesystem.js";

/**
 * Dependency recording runs only in sessions that build the detailed graph again from kept units: a session with a
 * cache whose every file is in a language served incrementally. Request sessions (one-shot tool calls and CLI
 * commands), lifecycle commands, sessions without a cache, and projects with a language not served yet call no
 * recorder at all. The switch and its counter are process-wide, so the positive control runs last.
 *
 * The tests run `src`, or the built `dist` directory that `CODEGRAPH_SHADOW_TEST_DIST` names.
 */
type Implementation = {
  findCallers: typeof CallHierarchyModule.findCallers;
  createAgentSession: typeof SessionModule.createAgentSession;
  dependencyRecording: typeof RecorderModule.dependencyRecording;
  initCodegraphLifecycle: typeof LifecycleModule.initCodegraphLifecycle;
  startViewerServer: typeof ViewerModule.startViewerServer;
  closeViewerServer: typeof ViewerModule.closeViewerServer;
  buildCodegraphGraphJson: typeof ArtifactModule.buildCodegraphGraphJson;
};

async function loadImplementation(): Promise<Implementation> {
  const dist = process.env.CODEGRAPH_SHADOW_TEST_DIST;
  if (!dist) {
    return {
      findCallers,
      createAgentSession,
      dependencyRecording,
      initCodegraphLifecycle,
      startViewerServer,
      closeViewerServer,
      buildCodegraphGraphJson,
    };
  }
  // The dist directory is chosen at run time, so its modules cannot be imported statically.
  const load = (relative: string) => import(pathToFileURL(path.join(path.resolve(dist), relative)).href);
  const calls: typeof CallHierarchyModule = await load("agent/call-hierarchy.js");
  const session: typeof SessionModule = await load("agent/session.js");
  const recorder: typeof RecorderModule = await load("indexer/dependency-recorder.js");
  const lifecycle: typeof LifecycleModule = await load("lifecycle/manifest.js");
  const viewer: typeof ViewerModule = await load("cli/viewer.js");
  const artifact: typeof ArtifactModule = await load("agent/artifact.js");
  return {
    findCallers: calls.findCallers,
    createAgentSession: session.createAgentSession,
    dependencyRecording: recorder.dependencyRecording,
    initCodegraphLifecycle: lifecycle.initCodegraphLifecycle,
    startViewerServer: viewer.startViewerServer,
    closeViewerServer: viewer.closeViewerServer,
    buildCodegraphGraphJson: artifact.buildCodegraphGraphJson,
  };
}

const implementation = loadImplementation();
const temps = createTempRootRegistry();

afterEach(async () => {
  await temps.cleanup();
});

async function project(files: Record<string, string>): Promise<string> {
  const root = await temps.create("codegraph-recording-off-");
  for (const [relative, text] of Object.entries(files)) {
    const file = path.join(root, relative);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, text);
  }
  return root;
}

const TS_FILES = {
  "app.ts": 'import { helper } from "./helper";\n\nexport function run(): number {\n  return helper();\n}\n',
  "helper.ts": "export function helper(): number {\n  return 1;\n}\n",
};

async function expectNoRecording(): Promise<void> {
  const { dependencyRecording: recording } = await implementation;
  expect(recording.enabled).toBe(false);
  expect(recording.calls).toBe(0);
}

describe("detailed graph dependency recording stays off outside reusing sessions", () => {
  it("a session without a cache", async () => {
    const loaded = await implementation;
    const root = await project(TS_FILES);
    const session = loaded.createAgentSession({ root, buildOptions: { cache: "off", threads: 1 } });
    const { symbolGraph } = await session.loadProject();
    expect(symbolGraph.edges.length).toBeGreaterThan(0);
    await expectNoRecording();
  });

  it("a request session: a one-shot call hierarchy query", async () => {
    const loaded = await implementation;
    const root = await project(TS_FILES);
    const cacheDir = await temps.create("codegraph-recording-off-cache-");
    const callers = await loaded.findCallers({
      root,
      handle: "helper.ts::helper",
      buildOptions: { cacheDir, threads: 1 },
    });
    expect(callers.entries.map((entry) => entry.symbol.name)).toContain("run");
    await expectNoRecording();
  });

  it("a lifecycle command", async () => {
    const loaded = await implementation;
    const root = await project(TS_FILES);
    await loaded.initCodegraphLifecycle(root, { updateGitignore: false });
    await expectNoRecording();
  });

  it("a caching session over a project with a file in a language not served incrementally", async () => {
    const loaded = await implementation;
    const root = await project({ ...TS_FILES, "tool/main.go": "package main\n\nfunc main() {}\n" });
    const cacheDir = await temps.create("codegraph-recording-off-cache-");
    const session = loaded.createAgentSession({ root, buildOptions: { cache: "disk", cacheDir, threads: 1 } });
    await session.loadProject();
    session.invalidate();
    await session.loadProject();
    await expectNoRecording();
  });

  it("the viewer's project graph, which a request session builds", async () => {
    const loaded = await implementation;
    const root = await project(TS_FILES);
    const { server, url } = await loaded.startViewerServer({ root, port: 0 });
    let served: { files: unknown; fileEdges: unknown; symbols: unknown; symbolEdges: unknown };
    try {
      const response = await fetch(new URL("/graph.json", url));
      expect(response.status).toBe(200);
      served = await response.json();
    } finally {
      await loaded.closeViewerServer(server);
    }
    await expectNoRecording();
    const snapshot = await loaded
      .createAgentSession({ root, buildOptions: { cache: "off", threads: 1 } })
      .loadProject();
    const expected = loaded.buildCodegraphGraphJson(snapshot);
    expect(served.files).toEqual(expected.files);
    expect(served.fileEdges).toEqual(expected.fileEdges);
    expect(served.symbols).toEqual(JSON.parse(JSON.stringify(expected.symbols)));
    expect(served.symbolEdges).toEqual(JSON.parse(JSON.stringify(expected.symbolEdges)));
    await expectNoRecording();
  });

  it("positive control: a caching session over a TypeScript project records", async () => {
    const loaded = await implementation;
    const root = await project(TS_FILES);
    const session = loaded.createAgentSession({ root, buildOptions: { cache: "memory", threads: 1 } });
    await session.loadProject();
    expect(loaded.dependencyRecording.enabled).toBe(true);
    expect(loaded.dependencyRecording.calls).toBeGreaterThan(0);
  });
});
