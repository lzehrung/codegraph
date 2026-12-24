import { fork } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadAnswerApi } from "./answer-snapshot-lib.mjs";

const OPERATIONS = ["goto", "refs", "rename"];
export const TARGETS_PER_BATCH = Math.floor(250 / OPERATIONS.length);
const RENAME_PROBE = "codegraph_review_probe_rename";
export const SNAPSHOT_DECLARATION_ABSENT = "Snapshot declaration is absent.";

function workerProcess(settings, timeoutMs) {
  const child = fork(new URL(import.meta.url), ["--worker"], {
    execArgv: [],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    windowsHide: true,
  });
  const exited = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", (error) => resolve({ error }));
  });
  async function stop() {
    child.kill("SIGKILL");
    await exited;
  }
  async function request(message) {
    let timer;
    let onMessage;
    const reply = new Promise((resolve) => {
      onMessage = resolve;
      child.once("message", onMessage);
      child.send(message, (error) => {
        if (error) resolve({ error });
      });
    });
    const pending = [reply, exited];
    if (message.operation) {
      pending.push(
        new Promise((resolve) => {
          timer = setTimeout(() => resolve({ timeout: true }), timeoutMs);
        }),
      );
    }
    try {
      const result = await Promise.race(pending);
      if (result.timeout) {
        await stop();
        return { answer: { status: "timeout", timeoutMs }, stopped: true };
      }
      if (result.ready || result.answer) return result;
      const error =
        result.error ??
        new Error(
          result.fatal ??
            `Ledger worker exited during ${message.operation ?? "project setup"} (${result.signal ?? result.code}).`,
        );
      if (!message.operation) throw error;
      await stop();
      return { answer: { status: "error", name: error.name, reason: error.message, crashed: true }, stopped: true };
    } finally {
      child.off("message", onMessage);
      clearTimeout(timer);
    }
  }
  const ready = request({ settings });
  return {
    async query(message) {
      await ready;
      return request(message);
    },
    async close() {
      if (child.connected) child.disconnect();
      const { code, signal, error } = await exited;
      if (error) throw error;
      if (code !== 0) throw new Error(`Ledger worker exited with ${signal ?? code}.`);
    },
  };
}

// Run the operations serially in a child so the parent can enforce the actual elapsed timeout,
// including when a synchronous parser blocks the child's event loop. Retain answers before a timeout.
export async function probeBatch(settings, targets, timeoutMs, onAnswer) {
  if (targets.length > TARGETS_PER_BATCH) throw new Error(`At most ${TARGETS_PER_BATCH} targets per batch.`);
  let worker;
  try {
    for (const target of targets) {
      const answer = {};
      for (const operation of OPERATIONS) {
        worker ??= workerProcess(settings, timeoutMs);
        const result = await worker.query({ target, operation });
        answer[operation] = result.answer;
        if (result.stopped) worker = undefined;
      }
      onAnswer(target, answer);
    }
  } finally {
    await worker?.close();
  }
}

function position({ line, column }) {
  return { line, column };
}

function range({ start, end }) {
  return { start: position(start), end: position(end) };
}

async function setup({ dist, project, cacheDir }) {
  const root = project.directory;
  const load = (file) => import(pathToFileURL(path.join(dist, file)).href);
  const [api, agent, paths, agentPaths] = await Promise.all([
    loadAnswerApi(dist),
    load("agent.js"),
    load("util/paths.js"),
    load("agent/normalize.js"),
  ]);
  const session = agent.createAgentSession({
    root,
    useConfig: false,
    freshness: { policy: "manual" },
    buildOptions: {
      ...project.buildOptions,
      cache: "disk",
      cacheDir,
      threads: 1,
      useNativeWorkers: false,
      logLevel: "silent",
    },
  });
  // Index and graph setup are separate from the per-query deadline. Reopened children use
  // the session's checked disk snapshots, not the preceding child's query state.
  const snapshot = await session.loadProject();
  const { index, files } = snapshot;
  const place = (file) => paths.toProjectRelativePath(root, file) ?? file;
  let snapshotSpellings;
  function inputFile(file) {
    const indexedFile = agentPaths.resolveAgentSnapshotFile(snapshot, file);
    if (indexedFile) return indexedFile;
    // Snapshot paths are NFC even on a filesystem that preserves decomposed spellings.
    snapshotSpellings ??= new Map(files.map((indexed) => [place(indexed).normalize("NFC"), indexed]));
    return snapshotSpellings.get(file) ?? paths.resolveFilePathFromRoot(root, file);
  }
  const relativeKeys = new Set(["affectedFiles", "file", "from", "importedFrom", "jvmPackageFiles", "resolved", "to"]);
  const slashRoot = root.replaceAll("\\", "/");
  function reason(message) {
    return message.replaceAll(slashRoot, "<root>").replaceAll(slashRoot.replaceAll("/", "\\"), "<root>");
  }
  function normalize(value, key) {
    if (Array.isArray(value)) return value.map((entry) => normalize(entry, key));
    if (typeof value === "string") {
      if (relativeKeys.has(key) && path.isAbsolute(value)) return place(value);
      return key === "message" || key === "reason" ? reason(value) : value;
    }
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((field) => [field, normalize(value[field], field)]),
    );
  }
  function definition(def) {
    return { file: place(def.file), range: range(def.range), name: def.localName, kind: def.kind };
  }

  let previous;
  let goto;
  let refs;
  function atTarget(target, request, candidate) {
    const expected = target.declaration;
    return (
      candidate &&
      paths.fileIdentityKey(candidate.file) === paths.fileIdentityKey(request.file) &&
      candidate.kind === expected.kind &&
      candidate.localName === expected.name &&
      candidate.range.start.line === request.line &&
      candidate.range.start.column === request.column &&
      candidate.range.end.line === expected.endLine &&
      candidate.range.end.column === expected.endColumn
    );
  }
  async function exactDeclaration(target, request) {
    const local = index.byFile
      .get(paths.fileIdentityKey(request.file))
      ?.locals.find((def) => atTarget(target, request, def));
    if (local) return local;
    goto ??= await api.goToDefinition(index, request);
    if (goto.status === "ok" && atTarget(target, request, goto.definition)) return goto.definition;
    return undefined;
  }

  async function query(operation, target) {
    const key = JSON.stringify(target);
    if (key !== previous) {
      previous = key;
      goto = undefined;
      refs = undefined;
    }
    const request = { ...position(target), file: inputFile(target.file) };
    if (operation === "goto") {
      goto = await api.goToDefinition(index, request);
      const language = api.supportForFile(request.file, index.languageExtensions)?.id;
      if (goto.status !== "ok") return { ...normalize(goto), language };
      return {
        status: "ok",
        language,
        definition: definition(goto.definition),
        via: normalize(goto.via),
        provenance: normalize(goto.provenance),
      };
    }
    const exact = target.declaration ? await exactDeclaration(target, request) : undefined;
    if (target.declaration && !exact) return { status: "not_found", reason: SNAPSHOT_DECLARATION_ABSENT };
    if (operation === "refs") {
      refs = await api.findReferences(index, exact ? { def: exact } : request);
      if (refs.status !== "ok") return normalize(refs);
      return {
        status: "ok",
        definition: definition(refs.definition),
        coverage: normalize(refs.referenceCoverage),
        sites: refs.references.map(({ file, range: siteRange, via, provenance }) => ({
          file: place(file),
          range: range(siteRange),
          via: normalize(via),
          provenance: normalize(provenance),
        })),
        provenance: normalize(refs.provenance),
      };
    }
    let def = exact ?? refs?.definition ?? goto?.definition;
    if (!def && !goto) {
      goto = await api.goToDefinition(index, request);
      def = goto.definition;
    }
    if (!def) return { status: "not_found", reason: "No declaration to rename." };
    if (!api.supportForFile(def.file, index.languageExtensions))
      return { status: "unsupported", reason: "No syntax language for rename target." };
    const {
      safe,
      edits,
      unsafeSites,
      conflicts,
      limits,
      omittedCounts,
      target: symbol,
    } = await agent.previewRenameInSnapshot(snapshot, {
      root,
      handle: api.symbolId(def),
      newName: RENAME_PROBE,
      maxEdits: 10_000,
    });
    return {
      status: "ok",
      definition: definition({
        file: symbol.location.file,
        range: symbol.location.range,
        localName: symbol.localName,
        kind: symbol.kind,
      }),
      safe,
      edits: normalize(edits),
      unsafeSites: normalize(unsafeSites),
      conflicts: normalize(conflicts),
      limits,
      omittedCounts,
    };
  }

  return async (operation, target) => {
    try {
      return await query(operation, target);
    } catch (error) {
      if (api.isUnsupportedParserInputError(error)) return { status: "unsupported", reason: reason(error.message) };
      if (api.isSyntaxProjectionLimitError(error)) return { status: "unavailable", reason: error.projectionLimit };
      return { status: "error", name: error.name, reason: reason(error.message) };
    }
  };
}

if (process.argv[2] === "--worker" && process.send) {
  let query;
  process.on("message", async ({ operation, target, settings }) => {
    if (settings) {
      try {
        query = await setup(settings);
        process.send({ ready: true });
      } catch (error) {
        process.send({ fatal: error.message });
      }
    } else {
      process.send({ answer: await query(operation, target) });
    }
  });
}
