import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { judgeSources, runTerraformJudge } from "../../maintainer/compile-corpus.mjs";
import { terraformForms } from "../combos/terraform-forms.mjs";
import { terraformPlaces } from "../combos/terraform-places.mjs";
import {
  normalizedText,
  pinnedFiles,
  readFixture,
  REPO,
  textDigest,
  trackedFiles,
  withTempTree,
} from "../shared/projects.mjs";
import pins from "./corpus.json" with { type: "json" };

export const ANSWERS = path.join(REPO, "tests/accuracy/terraform/answers");
const isSource = (file) => /\.(tf|tfvars|tftpl)$/.test(file);

function pinnedProject(directory, pin) {
  const read = (pattern) => {
    const wanted = new RegExp(pattern);
    const files = [...pinnedFiles(directory, pin, (file) => wanted.test(file))];
    return Object.fromEntries(files.map(([file, blob]) => [file, normalizedText(blob)]));
  };
  // Terraform reads the files of `support`, but nobody is asked about them.
  return { ...pin, files: read(pin.files), support: pin.support ? read(pin.support) : {} };
}

/** `TERRAFORM_CORPUS` names another list of pinned projects, for a project that must stay unknown to the rules. */
function pinned() {
  const other = process.env.TERRAFORM_CORPUS;
  return other ? JSON.parse(fs.readFileSync(other, "utf8")) : pins;
}

export async function projects(directory, only = "all") {
  const fixture = (folder) => readFixture(folder, trackedFiles(folder, isSource));
  const result = [
    {
      id: "handwritten",
      files: fixture("tests/accuracy/terraform/cases/workspace"),
      varFiles: { "^environments/.*$": "." },
    },
    { id: "samples", files: fixture("tests/samples/terraform") },
    { id: "edge-corpus", files: fixture("tests/edge-corpus/terraform/core") },
    ...terraformPlaces(),
    ...terraformForms,
  ];
  const group = ({ commit, run }) => (commit ? "real" : run ? "programs" : "small");
  const real = pinned().filter(({ id }) => ["all", "real", id].includes(only));
  if (directory !== "-") result.push(...real.map((pin) => pinnedProject(directory, pin)));
  return result
    .filter((project) => ["all", project.id, group(project)].includes(only))
    .sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)));
}

export function projectInput({ id, files, support = {}, varFiles = {}, run = false }) {
  const inOrder = Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : Number(a > b))));
  return { id, files: inOrder, support, varFiles, run };
}

const read = (file) => fs.readFileSync(new URL(file, import.meta.url));
export const inputSha = (input) => textDigest(JSON.stringify(input));
export const judgeSha = () =>
  textDigest(JSON.stringify(["Dockerfile", ...judgeSources("terraform")].map((file) => normalizedText(read(file)))));

/** The digest that the built judge gives for its own text. */
function builtFrom() {
  const digest = createHash("sha256");
  for (const file of [...judgeSources("terraform")].sort()) digest.update(normalizedText(read(file)));
  return digest.digest("hex");
}

export function runJudge(action, entries) {
  return withTempTree(async (root) => {
    fs.writeFileSync(path.join(root, "request.json"), JSON.stringify({ action, projects: entries }));
    const { tools, result } = await runTerraformJudge(root, import.meta.dirname);
    if (tools.source !== builtFrom())
      throw new Error("The Terraform judge in the image is another one; build it again.");
    if (result.length !== entries.length) throw new Error("Unexpected Terraform judge response.");
    return { tools: { terraform: tools.terraform }, result };
  });
}
