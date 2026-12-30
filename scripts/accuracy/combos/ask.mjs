// Asks an engine for every rename in small programs, and gives the files of a program after each one that it calls safe.
import fs from "node:fs";
import path from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { openEngine, withEngine } from "../shared/engine.mjs";
import { withTempTree } from "../shared/projects.mjs";

export function edited(files, table, edits) {
  const result = { ...files };
  const place = (lines, [, line, column]) =>
    lines.slice(0, line - 1).reduce((sum, each) => sum + each.length + 1, column - 1);
  for (const [at, all] of Map.groupBy(edits, ({ start }) => start[0])) {
    const lines = files[table[at]].split("\n");
    const inOrder = all.map((edit) => [place(lines, edit.start), place(lines, edit.end), edit.after]);
    for (const [start, end, after] of inOrder.sort((left, right) => right[0] - left[0])) {
      result[table[at]] = result[table[at]].slice(0, start) + after + result[table[at]].slice(end);
    }
  }
  return result;
}

/**
 * Asks for the definition at every word first, because an engine can know more declarations than it lists. Whoever runs a
 * program calls its `runner`, so that name has a use outside of it.
 *
 * @param engine what `openEngine` gives
 * @param {{ files: Record<string, string>, names: string[], runner?: string }} program
 * @returns {Promise<{ asked: number, safe: { at: string, name: string, next: string, files: Record<string, string> }[] }>}
 */
export function safeRenames(engine, { files, names, runner }) {
  const table = Object.keys(files);
  const isSupport = (file) =>
    file === "go.mod" || file === "Cargo.toml" || file.endsWith("/Cargo.toml") || file.startsWith("node_modules/");
  const support = table.filter(isSupport);
  const sources = table.filter((file) => !isSupport(file));
  return withTempTree(async (root) => {
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    }
    return withEngine(engine, root, { table, files: sources, support }, async (probe) => {
      for (const file of sources) {
        for (const [row, line] of files[file].split("\n").entries()) {
          for (const { index } of line.matchAll(/[\w$]+/g))
            await probe.definition([table.indexOf(file), row + 1, index + 1]);
        }
      }
      const found = { asked: 0, safe: [] };
      for (const { at, name } of probe.declared()) {
        if (name === runner) continue;
        for (const next of names.filter((each) => each !== name)) {
          const answer = await probe.rename(at, next);
          found.asked += 1;
          if (!answer?.safe) continue;
          const [file, ...place] = at;
          found.safe.push({
            at: [table[file], ...place].join(":"),
            name,
            next,
            files: edited(files, table, answer.edits),
          });
        }
      }
      return found;
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const engine = await openEngine(process.argv[2]);
  const answers = [];
  for (const program of JSON.parse(await text(process.stdin))) answers.push(await safeRenames(engine, program));
  process.stdout.write(JSON.stringify(answers));
}
