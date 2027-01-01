import fs from "node:fs";
import { checked, install } from "./compile.mjs";
import { collect } from "./model.mjs";
import { verifyRenames } from "./renames.mjs";

const { action, projects } = JSON.parse(fs.readFileSync("request.json", "utf8"));
if (action !== "answers" && action !== "rename") throw new Error(`Unknown Swift action: ${action}`);
const tools = { swift: checked("swiftc", ["--version"]).trim() };
const result = [];
for (const project of projects) {
  const root = fs.mkdtempSync("/work/swift-project-");
  try {
    install(root, project);
    result.push(action === "answers" ? collect(project, root).result : verifyRenames(project, root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
console.log(JSON.stringify({ tools, result }));
