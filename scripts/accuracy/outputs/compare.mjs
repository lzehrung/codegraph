import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { engineMode, verifyCheckout } from "../../conform/engine-evidence.mjs";
import { withTempTree } from "../shared/projects.mjs";

const script = fileURLToPath(import.meta.url);
const volatile = new Set([
  "buildReport",
  "timings",
  "elapsedMs",
  "durationMs",
  "generatedAt",
  "checkedAt",
  "syncedAt",
  "freshness",
]);

function relative(root, text) {
  const slash = root.replaceAll("\\", "/");
  return text
    .replaceAll(`${root}${path.sep}`, "")
    .replaceAll(`${slash}/`, "")
    .replaceAll(root, ".")
    .replaceAll(slash, ".");
}

export function stable(value, root) {
  return JSON.stringify(value, (_key, item) => {
    if (volatile.has(_key)) return undefined;
    if (typeof item === "string") return relative(root, item);
    if (item instanceof Set) return [...item];
    if (item instanceof Map) return [...item.values()];
    if (item && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, item[key]]),
      );
    }
    return item;
  });
}

/** Compare multisets without dropping duplicate edges or depending on traversal order.
 * @returns {Record<string, { removed: number, added: number, before: string[], after: string[], digest: string }>}
 */
export function differences(left, right, samples = 3) {
  const output = {};
  for (const kind of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) {
    const counts = new Map();
    for (const row of left[kind] ?? []) counts.set(row, (counts.get(row) ?? 0) - 1);
    for (const row of right[kind] ?? []) counts.set(row, (counts.get(row) ?? 0) + 1);
    const detail = { removed: 0, added: 0, before: [], after: [] };
    const hash = createHash("sha256");
    for (const row of [...counts.keys()].sort()) {
      const count = counts.get(row);
      if (!count) continue;
      hash.update(JSON.stringify([count, row])).update("\n");
      detail.removed += Math.max(-count, 0);
      detail.added += Math.max(count, 0);
      const examples = count < 0 ? detail.before : detail.after;
      if (examples.length < samples) examples.push(row);
    }
    if (detail.removed || detail.added) output[kind] = { ...detail, digest: hash.digest("hex") };
  }
  return output;
}

const hierarchy = {
  callers: "findCallersWithSession",
  callees: "findCalleesWithSession",
  supertypes: "findSupertypesWithSession",
  subtypes: "findSubtypesWithSession",
  implementations: "findImplementationsWithSession",
};

function verifyRoute(report, addon, expected) {
  const route = report?.engine;
  if (route?.addon?.digest !== addon.digest || route.addon.layout !== addon.layout) {
    throw new Error("The index did not report the verified addon.");
  }
  for (const [family, entry] of Object.entries(route.families)) {
    const fallback = entry.fallback;
    const engine = expected[family]?.engine ?? "typescript";
    const reason = expected[family]?.fallback?.reason;
    if (entry.engine !== engine || fallback?.reason !== reason || (fallback && fallback.files !== entry.files)) {
      throw new Error(`Unexpected engine route for ${family}: ${JSON.stringify(entry)}`);
    }
  }
  if (Object.keys(expected).some((family) => !route.families[family])) throw new Error("Missing engine family.");
  return route.families;
}

async function capture(api, agent, session, root, plan, diffText, prove) {
  const snapshot = await session.loadProject();
  const { index, symbolGraph } = snapshot;
  const families = prove(snapshot);
  const rows = {};
  const add = (key, items) => {
    if (items.length) (rows[key] ??= []).push(...items.map((item) => stable(item, root)));
  };
  const sections = (key, value) => {
    if (volatile.has(key.split(".").at(-1))) return;
    if (Array.isArray(value) || value instanceof Set || value instanceof Map) add(key, [...value]);
    else if (value && typeof value === "object" && !("range" in value)) {
      for (const [name, item] of Object.entries(value)) sections(`${key}.${name}`, item);
    } else if (value !== undefined) add(key, [value]);
  };
  const fileGraph = (key, graph) => {
    add(`${key}.files`, [...graph.nodes]);
    for (const edge of graph.edges) add(`${key}.${edge.to.type}${edge.typeOnly ? ".typeOnly" : ""}`, [edge]);
  };
  const symbolEdges = (key, graph) => {
    add(`${key}.nodes`, [...graph.nodes.values()]);
    for (const edge of graph.edges) add(`${key}.${edge.label}`, [edge]);
    add(`${key}.callerContextCalls`, graph.callerContextCalls ?? []);
  };
  const files = [...index.graph.nodes];
  fileGraph("fileGraph.indexed", index.graph);
  fileGraph("fileGraph.standalone", await api.collectGraph(root, files, { logLevel: "silent" }));
  symbolEdges("symbolGraph.basic", await api.buildSymbolGraph(index));
  symbolEdges("symbolGraph.detailed", symbolGraph);
  symbolEdges("symbolGraph.members", await api.buildSymbolGraphDetailed(index, { membersOnly: true }));
  symbolEdges("symbolGraph.imported", await api.buildSymbolGraphDetailed(index, { scope: "imported" }));
  for (const file of files) {
    add(
      "deps",
      api.getDependencies(index.graph, file).map((entry) => ({ from: file, ...entry })),
    );
    add(
      "rdeps",
      api.getReverseDependencies(index.graph, file).map((entry) => ({ from: file, ...entry })),
    );
  }
  const graphPath = (file) => path.resolve(root, file).replaceAll("\\", "/");
  for (const [from, to] of plan.paths ?? []) {
    add("path", [{ from, to, path: api.getShortestPath(index.graph, graphPath(from), graphPath(to)) }]);
  }
  add("cycles", api.findDetailedCycles(index.graph));
  add("hotspots", api.getHotspots(index.graph, 50));
  add("unresolved", api.getUnresolvedImports(index.graph, { projectRoot: root }));
  add("listSymbols", api.listSymbols(index));
  sections("apisurface", api.getApiSurface(index));
  sections("apisurface.undocumented", api.getUndocumentedApiSurface(index));
  const symbols = { root, fileGlob: "**/*", query: "", limit: 500 };
  sections("symbols", await agent.workspaceSymbolsWithSession(session, symbols));
  sections("symbols.exported", await agent.workspaceSymbolsWithSession(session, { ...symbols, exportedOnly: true }));
  sections("orient", await agent.orientCodegraphWithSession(session, { root, budget: "medium", health: "full" }));
  for (const query of plan.queries ?? []) {
    sections(`search.${query}`, await agent.searchCodegraphWithSession(session, { root, query, mode: "symbol" }));
    sections(
      `explore.${query}`,
      await agent.exploreCodegraphWithSession(session, { root, query, includeSource: false }),
    );
  }
  for (const file of plan.views ?? [plan.edit.file]) {
    sections(
      `file.${file}`,
      await agent.getCodegraphFileViewWithSession(session, { root, file, includeGraphContext: true }),
    );
    sections(`explain.${file}`, await agent.explainCodegraphTargetWithSession(session, { root, target: file }));
    sections(`packet.${file}`, await agent.getCodegraphPacketWithSession(session, { root, target: file }));
  }
  for (const [command, handles] of Object.entries(plan.hierarchy ?? {})) {
    if (!Object.hasOwn(hierarchy, command)) throw new Error(`Unknown hierarchy command: ${command}`);
    for (const handle of handles) {
      const key = `${command}.${handle}`;
      try {
        sections(key, await agent[hierarchy[command]](session, { root, handle }));
      } catch (error) {
        // A supported command can reject a target; preserve the rejection as an answer.
        if (!(error instanceof Error)) throw error;
        add(`${key}.error`, [error.message]);
      }
    }
  }
  if (diffText) {
    const impact = await api.analyzeImpactFromDiff(root, index, { provider: "raw", diffText });
    const review = await api.buildReviewReport(root, { diffText, reviewDepth: "standard" }, { index });
    if (!impact.changedFiles.length || review.status !== "ok")
      throw new Error("The edit produced no review or impact.");
    sections("impact", impact);
    sections("review", review);
  }
  return { rows, families };
}

export function makeEdit(root, scratch, { file, before, after }) {
  const target = path.resolve(root, file);
  const local = path.relative(root, target);
  if (local === ".." || local.startsWith(`..${path.sep}`) || path.isAbsolute(local) || !fs.lstatSync(target).isFile()) {
    throw new Error("The edit must name an ordinary file inside the project.");
  }
  const source = fs.readFileSync(target, "utf8");
  if (
    !before ||
    before === after ||
    source.indexOf(before) < 0 ||
    source.indexOf(before) !== source.lastIndexOf(before)
  ) {
    throw new Error(`The edit must replace one occurrence in ${file}.`);
  }
  const original = path.join(scratch, "before");
  fs.writeFileSync(original, source);
  fs.writeFileSync(
    target,
    source.replace(before, () => after),
  );
  return editDiff(file, original, target);
}

export function editDiff(file, original, target) {
  const diff = spawnSync(
    "git",
    ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--text", "--", original, target],
    {
      cwd: path.dirname(original),
      encoding: "utf8",
      windowsHide: true,
    },
  );
  if (diff.status !== 1 || !diff.stdout.includes("\n@@ ")) throw new Error(diff.error?.message ?? diff.stderr);
  const name = file.replaceAll("\\", "/");
  const oldPath = JSON.stringify(`a/${name}`);
  const newPath = JSON.stringify(`b/${name}`);
  return `diff --git ${oldPath} ${newPath}\n--- ${oldPath}\n+++ ${newPath}\n${diff.stdout.slice(diff.stdout.indexOf("@@ "))}`;
}

async function run(dist, project, plan, scratch) {
  const load = (file) => import(pathToFileURL(path.join(dist, file)).href);
  const [addon, api, agent, selection, cache] = await Promise.all([
    verifyCheckout(dist),
    load("index.js"),
    load("agent.js"),
    load("engine/selection.js"),
    load("indexer/build-cache.js"),
  ]);
  const root = path.join(scratch, "project");
  fs.cpSync(project, root, {
    recursive: true,
    filter: (file) => {
      if ([".git", ".codegraph", "node_modules"].includes(path.basename(file))) return false;
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error(`Project contains a link: ${file}`);
      return true;
    },
  });
  const cacheDir = path.join(scratch, "cache");
  const buildOptions = { logLevel: "silent", threads: 1, useNativeWorkers: false, cacheDir };
  const session = (cache, policy = "manual") =>
    agent.createAgentSession({
      root,
      buildOptions: { ...buildOptions, cache },
      freshness: { policy },
    });
  const prove = ({ files, buildReport }) => {
    const route = {};
    const selected = selection.selectEngine(files, buildOptions, route);
    for (const family of selected?.families ?? []) route.engine.families[family].engine = "rust";
    return verifyRoute(buildReport, addon, route.engine.families);
  };
  const warm = session("disk", "auto");
  const before = await capture(api, agent, warm, root, plan, null, prove);
  const diffText = makeEdit(root, scratch, plan.edit);
  warm.markChanged?.();
  const freshness = await warm.checkFreshness();
  if (freshness.state !== "refreshed") throw new Error(`Edit did not refresh the index: ${freshness.state}`);
  const updated = await capture(api, agent, warm, root, plan, diffText, prove);
  cache.closeDiskCacheDatabase(root, { cache: "disk", cacheDir });
  cache.clearMemoryCache();
  const reopened = await capture(api, agent, session("disk"), root, plan, diffText, prove);
  const cold = await capture(api, agent, session("off"), root, plan, diffText, prove);
  cache.closeDiskCacheDatabase(root, { cache: "disk", cacheDir });
  return { before, updated, warm: differences(cold.rows, updated.rows), disk: differences(cold.rows, reopened.rows) };
}

export async function compareOutputs(project, plan, left, right) {
  // Windows cannot remove the search database while a worker still holds it open.
  const build = ({ dist, engine }) =>
    withTempTree((scratch) => {
      if (!["rust", "typescript"].includes(engine)) throw new Error(`Unknown engine: ${engine}`);
      const env = { ...process.env, CODEGRAPH_ENGINE: engine };
      delete env.NODE_OPTIONS;
      delete env.CODEGRAPH_CACHE_DIR;
      const args = [script, "--worker", path.resolve(dist), path.resolve(project), JSON.stringify(plan), scratch];
      const result = execFileSync(process.execPath, args, {
        env,
        windowsHide: true,
        encoding: "utf8",
        maxBuffer: 256 * 1024 ** 2,
      });
      return JSON.parse(result);
    });
  const a = await build(left);
  const b = await build(right);
  return {
    engines: [a.before.families, b.before.families],
    before: differences(a.before.rows, b.before.rows),
    after: differences(a.updated.rows, b.updated.rows),
    warm: [a.warm, b.warm],
    disk: [a.disk, b.disk],
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  const [project, plan, leftDist, leftEngine, rightDist, rightEngine] = process.argv.slice(2);
  if (project === "--worker") {
    const result = await run(plan, leftDist, JSON.parse(leftEngine), rightDist);
    process.stdout.write(JSON.stringify({ engine: engineMode(), ...result }));
  } else {
    if (!rightEngine)
      throw new Error("Usage: node compare.mjs PROJECT PLAN.json LEFT_DIST LEFT_ENGINE RIGHT_DIST RIGHT_ENGINE");
    const result = await compareOutputs(
      project,
      JSON.parse(fs.readFileSync(plan, "utf8")),
      { dist: leftDist, engine: leftEngine },
      { dist: rightDist, engine: rightEngine },
    );
    console.log(JSON.stringify(result, null, 2));
    if ([...result.warm, ...result.disk].some((diff) => Object.keys(diff).length)) process.exitCode = 1;
  }
}
