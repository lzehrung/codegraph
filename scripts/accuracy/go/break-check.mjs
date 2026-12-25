// Applies safe renames to a copy of a Go project and compiles it in the sealed container, never on this machine.
import fs from "node:fs";
import path from "node:path";
import { compileCorpus, EXIT } from "../../maintainer/compile-corpus.mjs";
import { withTempTree } from "../shared/projects.mjs";

const TAIL = 400;

function apply(text, edits) {
  const lines = [0];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) lines.push(at + 1);
  const offset = ([, line, column]) => lines[line - 1] + column - 1;
  const spans = edits.map(({ start, end, before, after }) => ({ from: offset(start), to: offset(end), before, after }));
  let result = text;
  for (const { from, to, before, after } of spans.sort((a, b) => b.from - a.from)) {
    if (text.slice(from, to) !== before) throw new Error(`An edit does not fit its source: ${before}`);
    result = result.slice(0, from) + after + result.slice(to);
  }
  return result;
}

/** Compiles the project in `root` with some files replaced and returns its errors as `{ file, message }`. */
function errorsWith(root, replaced) {
  return withTempTree(async (tree) => {
    fs.cpSync(root, tree, { recursive: true });
    for (const [file, text] of replaced) fs.writeFileSync(path.join(tree, file), text);
    let output = "";
    const status = await compileCorpus(["go", tree], { out: () => {}, err: (text) => (output += text) });
    if (status === EXIT.compiled) return [];
    if (status !== EXIT.failed) throw new Error(output);
    const found = [...output.matchAll(/^(?:vet: )?(?:\.\/)?(\S+\.go):\d+(?::\d+)?: .*$/gm)];
    // The linker names no place.
    if (!found.length) return [{ file: "", message: output.trim().slice(-TAIL) }];
    return found.map(([message, file]) => ({ file, message }));
  });
}

/**
 * What `findBreaks` needs, or nothing if the project itself does not compile. `table` is the file table of the edits.
 * Only the default build is compiled, with its tests.
 */
export async function createBreakCheck(root, table) {
  const [error] = await errorsWith(root, []);
  if (error) return undefined;
  return (group) => {
    const byFile = Map.groupBy(
      group.flatMap(({ edits }) => edits),
      ({ start }) => table[start[0]],
    );
    const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
    return errorsWith(
      root,
      [...byFile].map(([file, edits]) => [file, apply(read(file), edits)]),
    );
  };
}
