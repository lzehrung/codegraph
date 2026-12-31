import { scoreCppRelease } from "../../maintainer/compile-corpus.mjs";
import { createChecker } from "../shared/sealed.mjs";
import { contradictions, marks } from "./marks.mjs";
import { ANSWERS, inputSha, judgeSha, projectInput, projects, runJudge } from "./projects.mjs";
import { finishViews, planViews } from "./views.mjs";

export const checker = createChecker({
  language: "C/C++",
  folder: "cpp",
  judge: "Clang",
  tool: "clang",
  release: "3.17.0",
  answers: ANSWERS,
  extra: ["relations", "disagreements", "errors"],
  projects,
  projectInput,
  inputSha,
  judgeSha,
  runJudge,
  scoreRelease: (root, options) => scoreCppRelease(root, import.meta.dirname, options),
  planViews,
  finishViews,
  verify: (input, data) => contradictions(data, marks(input.files, data.files)),
});
export const { readManifest, loadAnswers } = checker;
