import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, expect } from "vitest";
import { createCapture } from "./capture.mjs";
import { digest, Ineligible, relative } from "./format.mjs";

const tmp = os.tmpdir();
if (!/^cg-t\d+-[A-Za-z0-9]{6}$/u.test(path.basename(tmp))) throw new Error("Missing Vitest run root");
const allowed = [tmp, ...["samples", "languages/samples", "edge-corpus"].map((name) => path.resolve("tests", name))];
const privateNames = [process.cwd(), tmp, os.homedir()]
  .flatMap((name) => [name, name.toLowerCase()])
  .flatMap((name) => [name, name.replaceAll("\\", "/"), name.replaceAll("\\", "\\\\")]);
const guard = (bytes) => {
  if (!privateNames.some((name) => bytes.includes(name))) return;
  if (typeof bytes === "string") {
    const fields = new Set();
    function locate(value, at) {
      if (typeof value === "string" && privateNames.some((name) => value.includes(name))) fields.add(at);
      else if (value && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) locate(child, at + (Array.isArray(value) ? "[]" : "." + key));
      }
    }
    locate(JSON.parse(bytes), "recording");
    throw new Error(`machine path in ${[...fields].join(", ")}`);
  }
  throw new Ineligible("machine path in fixture");
};
const trace = createCapture(allowed, { trackWrites: true, protect: guard });
globalThis.__conform = trace;

beforeEach(({ task }) => {
  trace.begin(task.id, expect.getState().currentTestName ?? task.name, !!task.fails);
});
afterEach(() => trace.end());
afterAll(() => {
  const file = relative(process.cwd(), expect.getState().testPath);
  const result = JSON.stringify({ file, ...trace.finish() });
  guard(result);
  fs.writeFileSync(path.join(process.env.CONFORM_RUN, digest(file) + ".json"), result);
});
