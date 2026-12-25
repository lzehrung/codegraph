import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { checkRoot, diskGeneration, journal, putBlob } from "./fixture.mjs";
import { contract, encode, Ineligible, project, relative } from "./format.mjs";

const builds = [
  "buildProjectIndex",
  "buildProjectIndexFromFiles",
  "buildProjectIndexIncremental",
  "buildDiscoveredProjectIndex",
  "tryLoadProjectIndexSnapshot",
];
const standalone = ["collectGraph", "buildGraphDelta"];
const byId = ["goToDefinitionById", "findReferencesById"];
const returned = (root, value) => ({ type: "return", value: encode(root, value) });

function buildInput(state, kind, args) {
  const explicit = kind === "buildProjectIndexFromFiles" || kind === "collectGraph";
  // Session plans have already resolved config precedence. Keep the options they actually handed to the engine,
  // not a second interpretation of codegraph.config.json. Reports and discovery memos are output/work buffers.
  const options = { ...args[explicit ? 2 : 1] };
  delete options.progressStartedAt;
  delete options.discoveryContext;
  if (options.report) options.report = { timings: {} };
  if (options.gitBase || options.gitHead || options.changedSince) throw new Ineligible("Git revision selection");
  if (options.useNativeWorkers) throw new Ineligible("worker execution");
  if (options.cacheLocation === "user") throw new Ineligible("user cache");
  for (const hint of options.graph?.resolutionHints ?? []) relative(state.root, path.resolve(state.root, hint));
  for (const key of ["cacheDir", "cacheLocation"]) {
    const dir = options[key];
    if (!dir || !path.isAbsolute(dir)) continue;
    if (key === "cacheDir") state.cacheDirs.add(path.resolve(dir));
    if (!state.caches.has(dir)) state.caches.set(dir, state.caches.size + 1);
    options[key] = { anchor: state.caches.get(dir) };
  }
  const input = { options };
  if (explicit) input.files = args[1];
  if (kind === "tryLoadProjectIndexSnapshot") {
    if (args[4] !== undefined && args[4] !== state.configSignature) throw new Ineligible("altered config signature");
    if (args[5] !== undefined && args[5] !== args[2].resolverEnvironmentFingerprint)
      throw new Ineligible("altered resolver environment");
    input.verifyConfig = args[4] !== undefined;
    input.verifyResolver = args[5] !== undefined;
  }
  if (kind === "buildDiscoveredProjectIndex") {
    const { incrementalPlan, sourceListing } = args[2];
    if (incrementalPlan) {
      input.plan = { kind: "incrementalPlan", files: incrementalPlan.files };
      // A session using a checked-in sample can open a manifest made before this test began.
      // Recreate it from the unchanged project, never from host cache bytes or an observed answer.
      if (!state.parents.has("disk")) {
        const { workingTreeDiffFiles, untrackedFiles, retiredTrackedFiles, hiddenChangeFiles, linked } =
          incrementalPlan;
        const edited = workingTreeDiffFiles.length || untrackedFiles.length || hiddenChangeFiles.length;
        if (edited || retiredTrackedFiles.length || linked.retiredFiles.length)
          throw new Ineligible("unrecorded edited disk generation");
        input.prime = true;
      }
    } else if (sourceListing) input.plan = { kind: "sourceListing", files: sourceListing.files };
  }
  return { input: encode(state.root, input), options };
}

export function effective(index, options) {
  return {
    selected: Array.from(index.byFile.values(), (m) => m.file),
    cache: index.cacheMode ?? options.cache ?? "off",
    cacheStrict: !!options.cacheStrict,
    cacheVerify: !!options.cacheVerify,
    useBloomFilters: options.useBloomFilters ?? true,
    keepParsed: !!options.keepParsed,
    parsedCacheMaxEntries: Math.max(1, options.parsedCacheMaxEntries ?? 1024),
    threads: options.threads > 0 ? Math.min(64, Math.max(1, Math.floor(options.threads))) : 8,
    useNativeWorkers: options.useNativeWorkers ?? "auto",
    nativeThreads: options.nativeThreads ?? "auto",
    languageExtensions: index.languageExtensions,
    discovery: options.discovery ?? {},
    graph: { resolveNodeModules: false, dynamicImportHeuristics: false, ...options.graph },
    readFiles: index.resolverConfigInputs?.readFiles ?? [],
    absentFiles: index.resolverConfigInputs?.absentFiles ?? [],
  };
}

function request(state, kind, args, blobs, protect, answers) {
  const [first, second, third] = args;
  if (byId.includes(kind)) return encode(state.root, { handle: second });
  if (kind === "previewRenameInSnapshot") {
    const { files, analysis, symbolGraph, fileSignatures } = first;
    const captured = answers.get(symbolGraph);
    const graph = captured?.id ?? (symbolGraph.nodes.size ? "detailed" : "empty");
    const snapshot = { root: first.root, files, analysis, graph, signatures: !!fileSignatures };
    return encode(state.root, { snapshot, request: second, freshness: third });
  }
  if (kind === "goToDefinition" && third) {
    const source = Buffer.from(third.source);
    protect(source);
    const context = { language: third.sup.id, blob: putBlob(blobs, source) };
    return encode(state.root, { request: second, context });
  }
  return encode(state.root, { args: args.slice(1) });
}

// The wrapper returns the subject's original result (including a synchronous return or throw). Capture failures
// surface in afterAll, never as a different exception in the subject. No serialization of live trees or promises.
/** @param {string[]} allowed @param {{ protect?: (bytes: Buffer) => void, trackWrites?: boolean }} [options] */
export function createCapture(allowed, { protect = () => {}, trackWrites = false } = {}) {
  const nesting = new AsyncLocalStorage();
  const assertions = new AsyncLocalStorage();
  const branches = new AsyncLocalStorage();
  const roots = new Map();
  const generations = new WeakMap();
  const answers = new WeakMap();
  const blobs = Object.create(null);
  const tests = [];
  const excluded = new Map();
  const errors = [];
  let test = "suite";
  let revision = 0;
  let caseInsensitive;

  function begin(id, title, fails = false) {
    test = id;
    tests.push({ id, title, fails });
  }
  function exclude(reason, id = test) {
    if (!excluded.has(id)) excluded.set(id, reason);
  }
  function failure(error, id) {
    if (error instanceof Ineligible) exclude(error.message, id);
    else errors.push(error);
  }
  function start(root) {
    const key = path.resolve(root);
    const existing = roots.get(key);
    if (existing) return existing;
    checkRoot(key, allowed);
    const steps = [];
    const cacheDirs = new Set();
    const state = {
      root: key,
      steps,
      image: journal(key, blobs, steps, protect, cacheDirs),
      cacheDirs,
      caches: new Map(),
      count: 0,
      questions: 0,
      parents: new Map(),
      closed: new Set(),
      revision: -1,
    };
    roots.set(key, state);
    return state;
  }
  function ask(state, generation, kind, input, id) {
    const step = { op: "ask", test: id, id: `q${++state.questions}`, generation, kind, input };
    state.steps.push(step);
    return step;
  }
  function prepare(kind, args, id) {
    if (kind === "clearMemoryCache") {
      for (const state of roots.values()) {
        if (!state.parents.delete("memory")) continue;
        state.steps.push({ op: "close", cache: "memory", test: id });
      }
      return;
    }
    if (kind === "closeDiskCacheDatabase") {
      const state = roots.get(path.resolve(args[0]));
      if (state?.parents.delete("memory")) state.steps.push({ op: "close", cache: "memory", test: id });
      if (state?.parents.has("disk") && !state.closed.has("disk")) {
        state.closed.add("disk");
        state.steps.push({ op: "close", cache: "disk", test: id });
      }
      return;
    }
    if (builds.includes(kind) || standalone.includes(kind)) {
      const state = start(args[0]);
      const { input, options } = buildInput(state, kind, args);
      const cache = input.options.cache ?? "off";
      const parent = state.parents.get(cache);
      const hydrate = kind === "tryLoadProjectIndexSnapshot";
      if (hydrate && !parent) throw new Ineligible("no recorded disk generation");
      if (caseInsensitive !== undefined) input.caseInsensitive = caseInsensitive;
      if (cache === "disk" && state.disk && state.disk.version !== diskGeneration(state.disk.directory))
        throw new Ineligible("disk cache changed outside engine");
      state.image(false, input.prime);
      state.revision = revision;
      if (state.closed.delete(cache)) state.steps.push({ op: "reopen", cache, parent, test: id });
      const generation = `g${++state.count}`;
      const step = { op: parent ? "update" : "build", kind, generation, test: id, input };
      if (parent) step.parent = parent;
      state.steps.push(step);
      const snapshots = standalone.includes(kind) ? [kind] : ["modules", "fileGraph"];
      const questions = snapshots.map((name) => ask(state, generation, name, {}, id));
      return (value, thrown) => {
        state.image(true);
        if (thrown || (hydrate && !value)) {
          step.observed = thrown ? { type: "throw", error: encode(state.root, value) } : returned(state.root, value);
          for (const question of questions) state.steps.splice(state.steps.indexOf(question), 1);
          return;
        }
        if (cache !== "off" && !hydrate) state.parents.set(cache, generation);
        if (cache === "disk" && !hydrate) {
          // Empty incremental indexes and graph deltas publish a manifest but carry no cache directory.
          const directory = value.cacheRootDir ?? state.disk?.directory;
          if (directory) state.disk = { directory, version: diskGeneration(directory) };
        }
        if (standalone.includes(kind)) {
          if (kind === "collectGraph") generations.set(value, { state, generation });
          questions[0].observed = returned(state.root, value);
          return;
        }
        const index = hydrate ? value.index : value;
        if (cache === "disk" && !hydrate) state.configSignature = index.resolverConfigInputs?.signature;
        step.effective = encode(state.root, effective(index, options));
        const record = { state, generation };
        generations.set(index, record);
        generations.set(index.graph, record);
        for (const question of questions) question.observed = returned(state.root, project(index, question.kind));
      };
    }
    const index = kind === "previewRenameInSnapshot" ? args[0].index : args[0];
    const record = generations.get(index);
    if (!record) throw new Ineligible("unrecorded or modified index");
    const { state, generation } = record;
    if (!trackWrites || state.revision !== revision) {
      state.image();
      state.revision = revision;
    }
    const input = request(state, kind, args, blobs, protect, answers);
    const step = ask(state, generation, kind, input, id);
    // Promise.all observes map order, not the order in which independent source reads happened to finish.
    // Move whole requests, never answer sites, and never cross a mutation, generation or graph dependency.
    const branch = branches.getStore();
    if (branch && kind !== "buildSymbolGraph" && kind !== "buildSymbolGraphDetailed") {
      const { positions, order } = branch;
      positions.set(step, order);
      for (let i = state.steps.length - 1; i > 0; i--) {
        const prior = state.steps[i - 1];
        if (prior.generation !== generation || prior.kind !== kind || (positions.get(prior) ?? -1) <= order) break;
        state.steps[i] = prior;
        state.steps[i - 1] = step;
        [step.id, prior.id] = [prior.id, step.id];
      }
    }
    const asserted = assertions.getStore();
    if (asserted) step.asserted = [encode(state.root, asserted)];
    return (value, thrown) => {
      if (thrown) step.observed = { type: "throw", error: encode(state.root, value) };
      else {
        step.observed = returned(state.root, value);
        if (value && typeof value === "object") answers.set(value, step);
      }
    };
  }
  function invoke(kind, args, run) {
    if (kind === "resetFileIdentityCaseSensitivityForTests") {
      caseInsensitive = args[0];
      return run();
    }
    if (nesting.getStore() || excluded.has(test) || excluded.has("suite")) return run();
    const id = test;
    let save;
    try {
      save = prepare(kind, args, id);
    } catch (error) {
      failure(error, id);
    }
    const complete = (value, thrown) => {
      try {
        save?.(value, thrown);
      } catch (error) {
        failure(error, id);
      }
      if (thrown) throw value;
      return value;
    };
    return nesting.run(true, () => {
      let result;
      try {
        result = run();
      } catch (error) {
        return complete(error, true);
      }
      if (!save) return result;
      if (result instanceof Promise)
        return result.then(
          (v) => complete(v, false),
          (e) => complete(e, true),
        );
      return complete(result, false);
    });
  }
  function finish() {
    if (errors.length) throw errors[0];
    const cases = [];
    const used = new Set();
    for (const state of roots.values()) {
      const { steps } = state;
      if (excluded.has("suite")) break;
      if (steps.some((s) => (s.op === "build" || s.op === "update") && excluded.has(s.test))) {
        for (const step of steps) if (step.test && step.test !== "suite") exclude("shared ineligible build", step.test);
        continue;
      }
      const eligible = steps.filter((step) => !excluded.has(step.test));
      if (!eligible.some((s) => s.op === "build")) continue;
      for (const step of eligible) {
        if (step.blob) used.add(step.blob);
        if (step.op === "git") {
          if (step.exclude) used.add(step.exclude.blob);
          for (const row of step.staged) used.add(row.blob);
          for (const row of step.head ?? []) used.add(row.blob);
        }
        if (step.input?.context) used.add(step.input.context.blob);
        if (step.op === "ask" && !step.observed) throw new Error(`unanswered ${step.kind} in ${step.test}`);
      }
      cases.push({ id: `c${cases.length + 1}`, contract: contract(eligible), steps: eligible });
    }
    const contents = Object.fromEntries(Array.from(used, (hash) => [hash, blobs[hash]]));
    return { tests, cases, blobs: contents, excluded: Array.from(excluded, ([test, reason]) => ({ test, reason })) };
  }
  return {
    begin,
    invoke,
    finish,
    exclude,
    end() {
      test = "suite";
    },
    concurrent(mapper) {
      const positions = new WeakMap();
      return function (value, order, values) {
        return branches.run({ positions, order }, () => mapper.call(this, value, order, values));
      };
    },
    changed(operation, file) {
      revision++;
      if (typeof file !== "string") return file;
      if (/^(cp|rename)(Sync)?$/u.test(operation) && roots.get(path.resolve(file))?.disk)
        exclude("copied or moved disk cache");
      else if (/(^|[\\/])(\.codegraph[\\/]cache|\.codegraph-cache)([\\/]|$)/u.test(file))
        exclude("disk cache changed outside engine");
      return file;
    },
    asserted(value, assertion) {
      const step = answers.get(value);
      if (step?.test === test) (step.asserted ??= []).push(assertion);
    },
    assert(assertion, run) {
      return assertions.run(assertion, run);
    },
  };
}
