import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { openEngine } from "../shared/engine.mjs";
import { withTempTree } from "../shared/projects.mjs";
import { finishViews, planViews } from "./views.mjs";

const request = JSON.parse(fs.readFileSync("request.json", "utf8"));
const dist = "/opt/release/node_modules/@lzehrung/codegraph/dist";
const sha = createHash("sha256")
  .update(fs.readFileSync(path.join(dist, "index.js")))
  .digest("hex");
if (sha !== request.expectedIndexSha)
  throw new Error("Sealed Codegraph release differs from the requested npm distribution.");
const engine = await openEngine(dist, { released: request.released });
const views = await planViews(engine, request.input, request.data, request.options);
const result = await finishViews(views, (projects) =>
  withTempTree(async (cwd) => {
    fs.writeFileSync(path.join(cwd, "request.json"), JSON.stringify({ action: "rename", projects }));
    const text = execFileSync("python3", ["-B", path.resolve("judge.py")], {
      cwd,
      windowsHide: true,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    return JSON.parse(text).result;
  }),
);
console.log(JSON.stringify(result));
