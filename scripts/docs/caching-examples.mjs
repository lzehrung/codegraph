import { excerpt, keepLines, renderJson } from "./doc-examples-format.mjs";
import { programExample } from "./tour-examples.mjs";

const PAGE = "docs/caching-and-graphs.md";
const REPORT = { args: ["orient", "--report-file", "report.json"], read: "report.json" };
const KEEP_CHANGE_LINES = (raw) => keepLines(raw, (line) => /^(?:Files changed:|Next:)/u.test(line));

/** The cache fields of a run report: no timings, because they differ on every run. */
const cacheFields = (report) =>
  excerpt(JSON.parse(report), { index: { manifest: true, files: true, "cache?": true } }, { quiet: ["index"] }).index;

/**
 * Examples for `docs/caching-and-graphs.md`: four runs on the sample project with a disk cache (first run, no change,
 * one edited file, one renamed export), the `status` and `sync` pair, and a session that turns `stale` and clears.
 */
export function cachingExamples({ tour }) {
  const reports = tour.sequence("reports", [REPORT, REPORT, { edit: "comment" }, REPORT, { edit: "rename" }, REPORT]);
  const status = tour.sequence("status", [
    { args: ["init"] },
    { edit: "comment" },
    { args: ["status"] },
    { args: ["sync"] },
    { args: ["status"] },
  ]);
  return [
    {
      id: "caching-reports",
      page: PAGE,
      language: "json",
      async run() {
        const [first, unchanged, , comment, , renamed] = await reports;
        return renderJson({
          "1 first run": cacheFields(first),
          "2 no change": cacheFields(unchanged),
          "3 one file edited": cacheFields(comment),
          "4 one export renamed": cacheFields(renamed),
        });
      },
    },
    {
      id: "caching-status",
      page: PAGE,
      language: "console",
      async run() {
        const [init, , changed, synced, clean] = await status;
        return [
          "$ codegraph init",
          init.trimEnd(),
          "# edit src/pricing.ts",
          "$ codegraph status",
          KEEP_CHANGE_LINES(changed),
          "$ codegraph sync",
          synced.trimEnd(),
          "$ codegraph status",
          KEEP_CHANGE_LINES(clean),
        ].join("\n");
      },
    },
    programExample(tour, {
      id: "caching-freshness-output",
      page: PAGE,
      state: "session-edit",
      file: "caching-freshness.mts",
    }),
  ];
}
