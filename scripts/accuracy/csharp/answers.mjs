import { encodeAnswers } from "../shared/answers.mjs";
import { requireEveryForm } from "./forms.mjs";
import { declarationRecords, FORMS, runJudge } from "./projects.mjs";

export async function collectAnswers(projects, inputs) {
  const { result, roslyn, kinds } = await runJudge({ action: "collect", projects: inputs });
  if (result.length !== projects.length) throw new Error("The C# collector did not return every project.");
  const answers = projects.map((project, i) => {
    const { sites, diagnostics, conditionalChanges } = result[i];
    if (project.dir === FORMS) requireEveryForm(kinds, result[i]);
    const declarations = declarationRecords(sites);
    const text = encodeAnswers({ tools: { roslyn }, files: project.files, sites, declarations });
    return { text, conditionalChanges, diagnostics: diagnostics.length, identifiers: sites.length };
  });
  return { roslyn, answers };
}
