import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { openEngine } from "../shared/engine.mjs";
import { withTempTree } from "../shared/projects.mjs";
import { finishViews, planViews } from "./views.mjs";

// The judge of the language: a command whose last argument is its script.
const [command, ...args] = process.argv.slice(2);
const judge = args.pop();
const request = JSON.parse(fs.readFileSync("request.json", "utf8"));
const dist = "/opt/release/node_modules/@lzehrung/codegraph/dist";
const sha = createHash("sha256")
  .update(fs.readFileSync(path.join(dist, "index.js")))
  .digest("hex");
if (sha !== request.expectedIndexSha)
  throw new Error("Sealed Codegraph release differs from the requested npm distribution.");
const engine = await openEngine(dist, { released: request.released });
const views = await planViews(engine, request.input, request.data, request.options);
console.error(`asked in ${Math.round(performance.now() / 1000)} s: ${views.map(({ jobs }) => jobs.length)} groups`);
const result = await finishViews(views, (projects) =>
  withTempTree(async (cwd) => {
    fs.writeFileSync(
      path.join(cwd, "request.json"),
      JSON.stringify({ action: "rename", projects, before: projects.map(() => request.data) }),
    );
    const text = execFileSync(command, [...args, path.resolve(judge)], {
      cwd,
      windowsHide: true,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      maxBuffer: 64 * 1024 * 1024,
    });
    return JSON.parse(text).result;
  }),
);
console.log(JSON.stringify(result));
