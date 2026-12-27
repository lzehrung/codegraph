/**
 * Renders the call-form coverage report (`docs/coverage/call-forms.md`) from the cell tables and
 * the per-language omission lists (`./omissions.ts`), then the scope and safety table from the
 * scenarios (`./scenarios/`). Pure and deterministic: the output depends only on that data, never
 * on a live test run, so `tests/call-form-matrix.report.test.ts` can compare it byte for byte
 * against the committed file.
 */
import {
  CALL_FORM_NAMES,
  CALL_FORM_ORDER,
  GAP_CLASSIFICATION_LABELS,
  LANGUAGE_NAMES,
  LANGUAGE_ORDER,
  SCENARIO_ROWS,
  SCENARIO_ROW_INFO,
  type CallForm,
  type Language,
  type LanguageScenarios,
  type MatrixCell,
  type ScenarioGap,
  type ScenarioProof,
  type ScenarioRow,
} from "./types.js";
import { omissionReason, type OmissionsByLanguage } from "./omissions.js";

type CellStatus = "covered" | "known-gap" | "omitted";

const STATUS_LABEL: Readonly<Record<CellStatus, string>> = {
  covered: "Covered",
  "known-gap": "Known gap",
  omitted: "Omitted",
};

/** The worst status across every cell sharing a language and call form: a language/form pair can
 * carry more than one cell (for example a second cell probing a harder variant of the same
 * form), and a known gap in any of them must stay visible in the main table, not be hidden by an
 * earlier-declared cell that happens to pass. */
function statusFor(cells: readonly MatrixCell[], language: Language, callForm: CallForm): CellStatus {
  const matches = cells.filter((candidate) => candidate.language === language && candidate.callForm === callForm);
  if (!matches.length) return "omitted";
  return matches.some((cell) => cell.knownGap) ? "known-gap" : "covered";
}

export type ScenarioReportInput = {
  table: Readonly<Partial<Record<Language, LanguageScenarios>>>;
  gaps: Readonly<Record<string, ScenarioGap>>;
};

export type ScenarioState = "right" | "miss" | "WRONG" | "n/a";

/** A wrong claim outranks a miss; a row with no program is n/a. */
export function scenarioState(input: ScenarioReportInput, language: Language, row: ScenarioRow): ScenarioState {
  if (typeof input.table[language]?.[row] !== "object") return "n/a";
  const gap = input.gaps[`${language}/${row}`];
  if (!gap) return "right";
  return gap.failures.some((failure) => failure.startsWith("wrong:")) ? "WRONG" : "miss";
}

const PROOF_LABELS: Readonly<Record<ScenarioProof, string>> = {
  compiled: "compiled or type-checked",
  run: "run",
  rule: "language rule",
};

/** Consecutive row numbers as ranges, e.g. "1-3, 5". */
function rowRanges(numbers: readonly number[]): string {
  const ranges: string[] = [];
  let start = numbers[0];
  for (const [position, number] of numbers.entries()) {
    const next = numbers[position + 1];
    if (next === number + 1) continue;
    ranges.push(start === number ? `${number}` : `${start}-${number}`);
    start = next;
  }
  return ranges.join(", ");
}

function renderScenarioSection(input: ScenarioReportInput): string[] {
  const languages = LANGUAGE_ORDER.filter((language) => input.table[language]);
  const lines: string[] = [];
  lines.push("## Scope and safety", "");
  lines.push(
    "Situations that once went wrong in one language, asked of every language. Each cell is a small program with " +
      "marked names. The harness asks `goToDefinition` at each use, `findReferences` of each declaration, the " +
      "detailed call graph at each use, and a rename preview, and compares the answers with what the language says. " +
      "Today's gaps are listed exactly in `tests/call-form-matrix/scenarios/gaps.ts` and `rust-engine-gaps.ts` beside it.",
    "",
  );
  lines.push("- right: every answer matches the language; a refusal is right where the source proves nothing.");
  lines.push("- miss: a cautious answer (not found, partial or unsafe) where the language gives an answer.");
  lines.push(
    "- WRONG: a wrong target, a false reference or call edge, a list called complete that is not, or a rename " +
      "called safe that breaks the program.",
  );
  lines.push("- n/a: the language has no such program (see the reasons below).");
  lines.push("- `*`: the expected answer rests on the language rule alone; the others were compiled or run.", "");

  const header = ["Situation", ...languages.map((language) => LANGUAGE_NAMES[language])];
  lines.push(`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`);
  for (const [position, row] of SCENARIO_ROWS.entries()) {
    const values = languages.map((language) => {
      const cell = input.table[language]?.[row];
      const mark = typeof cell === "object" && cell.proof === "rule" ? "\\*" : "";
      return `${scenarioState(input, language, row)}${mark}`;
    });
    lines.push(`| ${position + 1}. ${SCENARIO_ROW_INFO[row].title} | ${values.join(" | ")} |`);
  }

  lines.push("", "### Cells by state", "");
  lines.push("| Language | right | miss | WRONG | n/a |", "| --- | --- | --- | --- | --- |");
  const totals: Record<ScenarioState, number> = { right: 0, miss: 0, WRONG: 0, "n/a": 0 };
  for (const language of languages) {
    const counts: Record<ScenarioState, number> = { right: 0, miss: 0, WRONG: 0, "n/a": 0 };
    for (const row of SCENARIO_ROWS) counts[scenarioState(input, language, row)] += 1;
    for (const state of Object.keys(totals) as ScenarioState[]) totals[state] += counts[state];
    lines.push(
      `| ${LANGUAGE_NAMES[language]} | ${counts.right} | ${counts.miss} | ${counts.WRONG} | ${counts["n/a"]} |`,
    );
  }
  lines.push(`| Total | ${totals.right} | ${totals.miss} | ${totals.WRONG} | ${totals["n/a"]} |`);

  lines.push("", "### Why each situation matters", "");
  for (const [position, row] of SCENARIO_ROWS.entries()) {
    lines.push(`${position + 1}. ${SCENARIO_ROW_INFO[row].title}: ${SCENARIO_ROW_INFO[row].why}`);
  }

  const gapped = languages.flatMap((language) =>
    SCENARIO_ROWS.filter((row) => input.gaps[`${language}/${row}`]).map((row) => ({
      id: `${language}/${row}`,
      state: scenarioState(input, language, row),
      gap: input.gaps[`${language}/${row}`]!,
    })),
  );
  const sections: [string, ScenarioState][] = [
    ["Wrong claims", "WRONG"],
    ["Misses", "miss"],
  ];
  for (const [title, state] of sections) {
    lines.push("", `### ${title} today`, "");
    const listed = gapped.filter((entry) => entry.state === state);
    const ordinaryFirst = (["everyday", "usual", "rare"] as const).flatMap((frequency) =>
      listed.filter((entry) => entry.gap.frequency === frequency),
    );
    if (!ordinaryFirst.length) lines.push("None.");
    for (const entry of ordinaryFirst) lines.push(`- \`${entry.id}\` (${entry.gap.frequency}): ${entry.gap.reason}`);
  }

  lines.push("", "### Does not apply", "");
  for (const language of languages) {
    for (const [position, row] of SCENARIO_ROWS.entries()) {
      const cell = input.table[language]?.[row];
      if (typeof cell === "string") lines.push(`- ${LANGUAGE_NAMES[language]} ${position + 1}: ${cell}`);
    }
  }

  lines.push("", "### How each expected answer is known", "");
  lines.push(
    "TypeScript, TSX and JavaScript definitions were also checked with the TypeScript language service; Go with " +
      "`go vet`; other compiled and run programs with their compiler or interpreter, each rename applied to a copy.",
    "",
  );
  for (const language of languages) {
    const parts = (Object.keys(PROOF_LABELS) as ScenarioProof[]).flatMap((proof) => {
      const numbers = SCENARIO_ROWS.flatMap((row, position) => {
        const cell = input.table[language]?.[row];
        return typeof cell === "object" && cell.proof === proof ? [position + 1] : [];
      });
      return numbers.length ? [`${PROOF_LABELS[proof]} ${rowRanges(numbers)}`] : [];
    });
    lines.push(`- ${LANGUAGE_NAMES[language]}: ${parts.join("; ")}.`);
  }
  lines.push("");
  return lines;
}

export function renderCallFormReport(
  cells: readonly MatrixCell[],
  omissionsByLanguage: OmissionsByLanguage,
  scenarios?: ScenarioReportInput,
): string {
  const lines: string[] = [];
  lines.push("# Call-form coverage matrix");
  lines.push("");
  lines.push(
    "Generated from the cell tables in `tests/call-form-matrix/languages/` by " +
      "`tests/call-form-matrix.report.test.ts`. Regenerate with " +
      "`UPDATE_CALL_FORM_REPORT=1 npx vitest run tests/call-form-matrix.report.test.ts`.",
  );
  lines.push("");
  lines.push(
    "Each cell is one language and one call form: a small project, a use site, the declaration it must resolve " +
      "to (or `not_found`), and a same-named decoy declaration it must not resolve to. A cell passes when " +
      "`goToDefinition`, `findReferences`, and the detailed call graph agree on the use site, the decoy is " +
      "excluded, and three metamorphic checks hold: an unrelated same-named file elsewhere changes nothing, a " +
      "warm disk-cache build matches a cold build after each of a sequence of file mutations, and, where the " +
      "cell gives one, moving the declaration moves the answer with it. A language/call-form pair can carry " +
      "more than one cell; the table below shows the worst status among them. " +
      "`docs/plans/2026-09-28-unified-name-resolution.md` Step 1 is the design source.",
  );
  lines.push("");
  lines.push(
    "The table shows what a user gets: the Rust engine for TypeScript, TSX, JavaScript and Go, and the TypeScript " +
      "engine for every other language. A run of the tests with the TypeScript engine alone checks its own answers.",
  );
  lines.push("");
  lines.push("Status key:");
  lines.push("");
  lines.push("- Covered = the cell passes today.");
  lines.push("- Known gap = the cell fails today; tracked with `it.fails` so it flips visibly once fixed.");
  lines.push(
    '- Omitted = the language has no idiomatic form for this call shape; see "Omitted call forms" below ' +
      "for the reason.",
  );
  lines.push("");

  const header = ["Language", ...CALL_FORM_ORDER.map((form) => CALL_FORM_NAMES[form])];
  lines.push(`| ${header.join(" | ")} |`);
  lines.push(`| ${header.map(() => "---").join(" | ")} |`);
  for (const language of LANGUAGE_ORDER) {
    const row = [LANGUAGE_NAMES[language]];
    for (const form of CALL_FORM_ORDER) row.push(STATUS_LABEL[statusFor(cells, language, form)]);
    lines.push(`| ${row.join(" | ")} |`);
  }
  lines.push("");
  const unstarted = LANGUAGE_ORDER.filter((language) => !cells.some((cell) => cell.language === language));
  if (unstarted.length) {
    lines.push(
      'A language with every column "Omitted" and zero cells below has no cell table yet; that is a ' +
        "coverage gap in this matrix, not a claim that the language cannot express any call form. Not yet " +
        `started: ${unstarted.map((language) => LANGUAGE_NAMES[language]).join(", ")}.`,
    );
    lines.push("");
  }
  lines.push("## Omitted call forms");
  lines.push("");
  lines.push(
    'Each entry is a language/call-form pair the table above marks "Omitted", with the reason the ' +
      "language has no idiomatic form for it. Every pair in the matrix has exactly one of a cell or an " +
      "entry here, never neither or both -- enforced by a dedicated test in " +
      "`tests/call-form-matrix.report.test.ts`.",
  );
  lines.push("");
  let omittedCount = 0;
  for (const language of LANGUAGE_ORDER) {
    for (const form of CALL_FORM_ORDER) {
      const reason = omissionReason(omissionsByLanguage, language, form);
      if (!reason) continue;
      omittedCount += 1;
      lines.push(`- **${LANGUAGE_NAMES[language]} / ${CALL_FORM_NAMES[form]}**: ${reason}`);
    }
  }
  if (!omittedCount) lines.push("No omitted call forms.");

  lines.push("## Cell counts");
  lines.push("");
  lines.push("| Language | Cells | Known gaps |");
  lines.push("| --- | --- | --- |");
  let total = 0;
  let totalGaps = 0;
  for (const language of LANGUAGE_ORDER) {
    const languageCells = cells.filter((cell) => cell.language === language);
    const gaps = languageCells.filter((cell) => cell.knownGap).length;
    total += languageCells.length;
    totalGaps += gaps;
    lines.push(`| ${LANGUAGE_NAMES[language]} | ${languageCells.length} | ${gaps} |`);
  }
  lines.push("");
  lines.push(`Total: ${total} cells across ${LANGUAGE_ORDER.length} languages, ${totalGaps} known gaps.`);
  lines.push("");

  lines.push("## Moved-declaration coverage");
  lines.push("");
  lines.push(
    "The moved-declaration metamorphic check only runs for a cell that sets a `moved` variant. A language lists " +
      "every cell that sets one, where the language's import model allows it cheaply (see each language's cell " +
      "table for languages that cannot, and why).",
  );
  lines.push("");
  lines.push("| Language | Cells running the moved check |");
  lines.push("| --- | --- |");
  let movedLanguages = 0;
  for (const language of LANGUAGE_ORDER) {
    const movedCells = cells.filter((cell) => cell.language === language && cell.moved);
    if (movedCells.length) movedLanguages += 1;
    const listed = movedCells.length ? movedCells.map((cell) => `\`${cell.id}\``).join(", ") : "none";
    lines.push(`| ${LANGUAGE_NAMES[language]} | ${listed} |`);
  }
  lines.push("");
  lines.push(`${movedLanguages} of ${LANGUAGE_ORDER.length} languages run the moved-declaration check.`);
  lines.push("");

  lines.push("## Known gaps");
  lines.push("");
  const gapCells = cells.filter((cell) => cell.knownGap);
  if (!gapCells.length) {
    lines.push("No known gaps.");
  } else {
    for (const cell of gapCells) {
      const gap = cell.knownGap;
      if (!gap) continue;
      lines.push(`- \`${cell.id}\` (${GAP_CLASSIFICATION_LABELS[gap.classification]}): ${gap.reason}`);
      lines.push(`  Repro: ${gap.repro}`);
    }
  }
  lines.push("");
  if (scenarios) lines.push(...renderScenarioSection(scenarios));

  return lines.join("\n");
}
