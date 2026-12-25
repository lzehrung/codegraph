import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

export function packText(text) {
  return gzipSync(text, { level: 9 });
}

export function readPacked(file, limit) {
  return gunzipSync(fs.readFileSync(file), { maxOutputLength: limit }).toString("utf8");
}

// Unchanged files keep their timestamps, so a regeneration reports what moved.
export function writeChanged(directory, outputs) {
  fs.mkdirSync(directory, { recursive: true });
  let changed = 0;
  let bytes = 0;
  for (const [file, content] of outputs) {
    bytes += content.length;
    const target = path.join(directory, file);
    if (fs.existsSync(target) && fs.readFileSync(target).equals(content)) continue;
    fs.writeFileSync(target, content);
    changed++;
  }
  return { changed, bytes };
}

export function writeReport(output, report) {
  const json = `${JSON.stringify(report)}\n`;
  fs.writeFileSync(output, output.endsWith(".gz") ? packText(json) : json);
}
