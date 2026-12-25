/** Places the programs of a language's table into cells with ids. */
import { SCENARIO_ROWS } from "../types.js";
import type { Language, LanguageScenarios, ScenarioCell, ScenarioRow } from "../types.js";

export type PlacedScenario = ScenarioCell & { id: string; language: Language; row: ScenarioRow };

export function scenarioCells(language: Language, scenarios: LanguageScenarios): PlacedScenario[] {
  const cells: PlacedScenario[] = [];
  for (const row of SCENARIO_ROWS) {
    const cell = scenarios[row];
    if (typeof cell !== "string") cells.push({ ...cell, id: `${language}/${row}`, language, row });
  }
  return cells;
}
