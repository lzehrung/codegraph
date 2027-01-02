/**
 * The dependencies that no import states: a Ruby class names another one, a query names a table. A build that finds the
 * file graph in the cache leaves them out, and the next one has to have them all the same.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentSession } from "../src/agent/session.js";
import { buildProjectIndex, buildProjectIndexIncremental, type BuildOptions, type ProjectIndex } from "../src/index.js";
import { clearMemoryCache } from "../src/indexer/build-cache.js";
import { PREFERS_RUST } from "./helpers/engine.js";
import { createTempProjectRoot } from "./helpers/filesystem.js";

const roots: string[] = [];
afterEach(async () => {
  clearMemoryCache();
  for (const root of roots.splice(0)) await fsp.rm(root, { recursive: true, force: true });
});

const edgesOf = (root: string, { graph }: ProjectIndex): string[] =>
  graph.edges
    .map(({ from, to }) => [from, to.type === "file" ? to.path : to.name])
    .map(([from, to]) => `${path.relative(root, from!)} > ${path.relative(root, to!)}`)
    .sort();

describe.runIf(PREFERS_RUST)("the file graph after a build that had it already", () => {
  it.each([
    [
      "Ruby",
      { "box.rb": "class Box\n  def size = 1\nend\n", "shop.rb": "class Shop < Box\n  def twice = size * 2\nend\n" },
      ["box.rb", "class Box\n  def size = 2\n  def more = 3\nend\n"],
      ["shop.rb > box.rb"],
    ],
    [
      "SQL",
      { "a.sql": "create table orders (id int);\n", "b.sql": "create view open_orders as select id from orders;\n" },
      ["a.sql", "create table orders (id int, total int);\n"],
      ["b.sql > a.sql"],
    ],
    [
      "PHP",
      {
        "Row.php": "<?php\nnamespace App;\nclass Row {}\n",
        "Shop.php": "<?php\nnamespace App;\nclass Shop extends Row {}\n",
      },
      ["Row.php", "<?php\nnamespace App;\nclass Row { public $size; }\n"],
      ["Shop.php > Row.php"],
    ],
    [
      "C#",
      { "Box.cs": "namespace S; public class Box { }\n", "Shop.cs": "namespace S; public class Shop : Box { }\n" },
      ["Box.cs", "namespace S; public class Box { public int Size; }\n"],
      ["Shop.cs > Box.cs"],
    ],
  ] as const)(
    "keeps what %s files depend on, in a session, on disk and in memory",
    async (_language, files, [file, text], edges) => {
      const entries = Object.entries(files).map(([name, contents]) => ({ path: name, contents }));
      const root = await createTempProjectRoot("cg-silent-edges-", entries);
      roots.push(root);
      const buildOptions: BuildOptions = { cache: "disk", threads: 1, useNativeWorkers: false, logLevel: "silent" };
      expect(edgesOf(root, await buildProjectIndexIncremental(root, buildOptions))).toEqual(edges);
      clearMemoryCache();

      const session = createAgentSession({ root, useConfig: false, buildOptions, freshness: { policy: "auto" } });
      expect(edgesOf(root, (await session.loadProject()).index)).toEqual(edges);
      await fsp.writeFile(path.join(root, file), text);
      session.markChanged?.();
      await session.checkFreshness?.();
      expect(edgesOf(root, (await session.loadProject()).index)).toEqual(edges);

      expect(edgesOf(root, await buildProjectIndexIncremental(root, buildOptions))).toEqual(edges);
      expect(edgesOf(root, await buildProjectIndexIncremental(root, { ...buildOptions, cache: "memory" }))).toEqual(
        edges,
      );
      expect(edgesOf(root, await buildProjectIndex(root, { ...buildOptions, cache: "off" }))).toEqual(edges);
    },
  );
});
