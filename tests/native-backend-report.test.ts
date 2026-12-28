import { describe, expect, it } from "vitest";
import type { BuildReport } from "../src/indexer/types.js";
import { supportById } from "../src/languages.js";
import { recordNativeBackendOutcome, recordParserBackendDegradation } from "../src/native/native-backend-report.js";

describe("backend report", () => {
  it("lists languages in the same order whichever file finishes first", () => {
    const reportOf = (languageIds: string[]) => {
      const report: BuildReport = { timings: {} };
      for (const [at, languageId] of languageIds.entries()) {
        const support = supportById(languageId)!;
        recordNativeBackendOutcome(report, { usedNative: true, support, file: `${at}` });
        recordParserBackendDegradation(report, { file: `${at}`, languageId });
      }
      const { native, parser } = report.backend!;
      return JSON.stringify([native.byLanguage, parser!.byLanguage]);
    };
    const report = reportOf(["ts", "go", "python", "go"]);
    expect(reportOf(["python", "go", "go", "ts"])).toBe(report);
    expect(JSON.parse(report)).toMatchObject([
      { go: { filesUsed: 2 }, ts: { filesUsed: 1 } },
      { go: 2, python: 1 },
    ]);
  });
});
