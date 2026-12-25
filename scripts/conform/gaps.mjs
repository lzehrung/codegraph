import { caseKey, compared } from "./contract.mjs";
import { checkContract, compare, contract, expected } from "./format.mjs";

// Scope this annotation to the reviewed reproducer. Never turn an arbitrary warm/cold difference into a known gap.
const ignoredSubmodule = "keeps its bindings when an ignored submodule appears or goes: a documented limit";

export function labelKnownGaps(suite) {
  if (suite.file !== "tests/warm-cache-python-packages.test.ts") return;
  const reviewed = new Set(suite.tests.filter((test) => test.title.includes(ignoredSubmodule)).map((test) => test.id));
  for (const entry of suite.cases) {
    const { steps } = entry;
    let update;
    let warm;
    let cold;
    for (const step of steps) {
      // Only a cold build of the identical fixture can be evidence. Any intervening edit invalidates the pair.
      if (step.op === "update" && reviewed.has(step.test)) {
        update = step.generation;
        warm = undefined;
        cold = undefined;
      } else if (step.op === "build" && warm && step.effective?.cache === "off" && step.test === warm.test) {
        cold = step.generation;
      } else if (step.op !== "ask") {
        update = undefined;
        warm = undefined;
        cold = undefined;
      } else if (step.kind === "modules" && step.generation === update) {
        warm = step;
      } else if (step.kind === "modules" && step.generation === cold) {
        const gaps = {};
        const modules = step.observed.value.modules;
        for (const [i, module] of warm.observed.value.modules.entries()) {
          for (const [j, binding] of module.imports.entries()) {
            if (binding.mechanism !== "python" || binding.kind !== "named") continue;
            const corrected = modules[i].imports[j];
            if (corrected.kind !== "namespace" || corrected.localNS !== binding.local) continue;
            gaps[`${module.file.$path}:${binding.importedRange.start.line}`] = "python_ignored_submodule";
          }
        }
        if (!Object.keys(gaps).length) continue;
        checkContract(entry);
        warm.gaps = gaps;
        warm.correct = {
          question: step.id,
          reason: "The cold build binds the ignored Python submodule (docs/language-parity.md:346).",
        };
        entry.contract = contract(steps);
      }
    }
  }
}

/**
 * Only a match to the specific cold module facts is a candidate improvement, never an alternative judgment. With the
 * id of a case, both answers are compared in the form of the contract, and a difference is reported, not thrown.
 */
export function compareQuestion(step, actual, steps, contractCase) {
  if (!contractCase) return compareIn(step, actual, steps, (answer) => answer);
  try {
    return compareIn(step, actual, steps, compared);
  } catch (error) {
    const key = caseKey(`${contractCase} ${step.id}`, step.kind, compared(expected(step)), compared(actual));
    return [{ differs: error.message, key }];
  }
}

function compareIn(step, actual, steps, form) {
  const answer = form(expected(step));
  const got = form(actual);
  if (!step.correct || step.judged || got.type !== "return") return compare(answer, got);
  try {
    return compare(answer, got);
  } catch {
    const { question, reason } = step.correct;
    const cold = steps.find((other) => other.id === question && other.kind === step.kind);
    if (!cold) throw new Error(`missing cold answer ${question}`);
    const reference = form(expected(cold));
    // A hydrated disk generation has its own analysis metadata. An improvement may retain it.
    const improved = { ...answer, value: { ...answer.value, modules: reference.value.modules } };
    const retainedAnalysis = got.value.analysis?.mode === answer.value.analysis?.mode;
    const reports = compare(retainedAnalysis ? improved : reference, got);
    reports.push({ action: "judge", gap: Object.values(step.gaps)[0], correctQuestion: question, reason });
    return reports;
  }
}
