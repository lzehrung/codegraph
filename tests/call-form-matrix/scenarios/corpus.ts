/** Scenario programs that `tests/edge-corpus/` already has, with tags put before their names. */
import fs from "node:fs";
import path from "node:path";

/** A marked name: file, 1-based line, the name, and which whole-word occurrence on the line. */
export type CorpusMark = readonly [file: string, line: number, name: string, occurrence?: number];

export function corpusFiles(project: string, marks: Readonly<Record<string, CorpusMark>>): Record<string, string> {
  const root = path.resolve(process.cwd(), "tests/edge-corpus", project);
  const files: Record<string, string> = {};
  for (const relative of fs.readdirSync(root, { recursive: true, encoding: "utf8" })) {
    const file = path.join(root, relative);
    if (fs.statSync(file).isFile()) {
      files[relative.replaceAll("\\", "/")] = fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n");
    }
  }
  const inserts = Object.entries(marks).map(([tag, [file, line, name, occurrence = 1]]) => {
    const lines = files[file]?.split("\n") ?? [];
    const matches = [...(lines[line - 1] ?? "").matchAll(new RegExp(`(?<![\\w$])${name}(?![\\w$])`, "g"))];
    const match = matches[occurrence - 1];
    if (!match) throw new Error(`${project}/${file}:${line} has no occurrence ${occurrence} of ${name}`);
    const before = lines.slice(0, line - 1).reduce((total, text) => total + text.length + 1, 0);
    return { tag, file, offset: before + match.index };
  });
  for (const { tag, file, offset } of inserts.sort((left, right) => right.offset - left.offset)) {
    const source = files[file]!;
    files[file] = `${source.slice(0, offset)}@[${tag}]${source.slice(offset)}`;
  }
  return files;
}
