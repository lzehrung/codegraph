import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  captureGoto,
  captureOutputs,
  captureQueries,
  captureRefs,
  checkAgreement,
  FIXTURE_EDIT,
  inventory,
  sampleDeclarations,
  unionPositions,
} from "./capture.mjs";
import { makeEdit } from "../outputs/compare.mjs";

async function build(side, session) {
  const snapshot = await session.loadProject({ symbolGraph: "skip" });
  const { index } = snapshot;
  const report = snapshot.buildReport ?? index.buildReport;
  if (report?.files?.failed) throw new Error(`Could not index project files: ${JSON.stringify(report.files.errors)}`);
  if (report?.backend?.parser?.total) {
    throw new Error(`Could not parse project files: ${JSON.stringify(report.backend.parser.files)}`);
  }
  const active = {
    ...side,
    session,
    index,
    report,
    parse: (file) => side.ensureParsedContextForIndex(index, file),
  };
  active.inventory = await inventory(active);
  return active;
}

async function open({ dist, root, discovery, scratch, fixture }) {
  const load = (file) => import(pathToFileURL(path.join(dist, file)).href);
  const [api, agent, parsed, preparation, fileView, handles, cache] = await Promise.all([
    load("index.js"),
    load("agent.js"),
    load("indexer/parsed-cache.js"),
    load("languages/file-prep.js"),
    load("agent/file-view.js"),
    load("agent/handles.js"),
    fixture ? load("indexer/build-cache.js") : undefined,
  ]);
  if (!api.isNativeTreeSitterAvailable()) throw new Error("The build could not load its native parser.");
  fs.mkdirSync(scratch);
  if (fixture) {
    const copy = path.join(scratch, "project");
    fs.cpSync(root, copy, { recursive: true });
    root = copy;
  }
  const cacheDir = path.join(scratch, "cache");
  const makeSession = (mode, policy = "manual") =>
    agent.createAgentSession({
      root,
      buildOptions: { discovery, cache: mode, cacheDir, logLevel: "silent", threads: 1, useNativeWorkers: false },
      freshness: { policy },
    });
  const side = {
    root,
    api,
    agent,
    preparation,
    cache,
    cacheDir,
    scratch,
    fixture,
    makeSession,
    ensureParsedContextForIndex: parsed.ensureParsedContextForIndex,
    outline: fileView.buildFileGraphContext,
    handle: handles.formatAgentSymbolHandle,
  };
  return await build(side, fixture ? makeSession("disk", "auto") : makeSession("off"));
}

function describe(side) {
  return {
    names: side.inventory.names,
    declarations: [...side.inventory.definitions.keys()].map((key) => JSON.parse(key)),
    files: side.inventory.files.size,
    unsupported: side.inventory.unsupported.sort(),
    engines: side.report?.engine?.families ?? {},
  };
}

async function ask(side, { names, declarations, diff, check = true }) {
  const timings = {};
  let start = performance.now();
  const goto = await captureGoto(side, names, check);
  timings.goto = performance.now() - start;
  start = performance.now();
  const refs = await captureRefs(side, goto.targets);
  const agreement = check ? checkAgreement(goto, refs) : [];
  timings.references = performance.now() - start;
  start = performance.now();
  side.snapshot = await side.session.loadProject();
  timings.symbolGraph = performance.now() - start;
  start = performance.now();
  const queries = await captureQueries(side, declarations);
  timings.sampledQueries = performance.now() - start;
  start = performance.now();
  const outputs = await captureOutputs(side, diff);
  timings.outputs = performance.now() - start;
  return {
    goto: goto.rows,
    refs: refs.rows,
    queries,
    outputs,
    agreement,
    harmless: goto.harmless,
    referenceSites: refs.sites,
    completeLists: refs.complete.size,
    timings,
  };
}

async function edited(side, verifyCache) {
  if (!side.fixture) throw new Error("An edit may only change a copy of the mixed-language fixture.");
  const { root, scratch, session, makeSession, cache, cacheDir } = side;
  const start = performance.now();
  const text = makeEdit(root, scratch, FIXTURE_EDIT);
  const diff = { text, place: [FIXTURE_EDIT.file, FIXTURE_EDIT.line, 1] };
  session.markChanged();
  const freshness = await session.checkFreshness();
  if (freshness.state !== "refreshed") throw new Error(`The edit did not refresh the index: ${freshness.state}`);
  const updated = await build(side, session);
  const reset = () => {
    cache.closeDiskCacheDatabase(root, { cache: "disk", cacheDir });
    cache.clearMemoryCache();
  };
  reset();
  let cold;
  let reopened;
  if (verifyCache) {
    // Reopen without retaining any of the in-process module cache, then build from source without a cache.
    reopened = await build(side, makeSession("disk"));
    if (!(reopened.report?.cache?.hits || reopened.report?.manifest?.reused)) {
      throw new Error(`The edited fixture did not reopen from disk: ${JSON.stringify(reopened.report?.cache)}`);
    }
    reset();
    cold = await build(side, makeSession("off"));
  }
  const inputs = [updated, reopened, cold].filter(Boolean).map(describe);
  const names = unionPositions(
    inputs.map((input) => input.names),
    true,
  );
  const declarations = sampleDeclarations(unionPositions(inputs.map((input) => input.declarations)), true);
  const params = { names, declarations, diff };
  const after = await ask(updated, params);
  const cacheComparison = { ...params, check: false };
  const disk = reopened && (await ask(reopened, cacheComparison));
  const fresh = cold && (await ask(cold, cacheComparison));
  reset();
  return { after, disk, fresh, inputs, elapsedMs: performance.now() - start, cache: reopened?.report?.cache };
}

let active;
process.on("disconnect", () => process.exit(0));
process.on("message", async (message) => {
  try {
    let reply;
    if (message.type === "open") {
      const start = performance.now();
      active = await open(message);
      reply = { ...describe(active), elapsedMs: performance.now() - start };
    } else if (message.type === "ask") reply = await ask(active, message);
    else if (message.type === "edit") reply = await edited(active, message.verifyCache);
    else throw new Error(`Unknown comparison request: ${message.type}`);
    process.send(reply);
  } catch (error) {
    process.send({ error: error.stack ?? String(error) });
  }
});
