import { isDeepStrictEqual } from "node:util";

export const REPORT_LIST_LIMIT = 50;
const ANSWER_LISTS = [
  ["refs", "sites"],
  ["rename", "edits"],
  ["rename", "unsafeSites"],
];

function boundAnswer(answer, other) {
  let bounded = answer;
  for (const [query, list] of ANSWER_LISTS) {
    const items = answer?.[query]?.[list];
    if (!(items?.length > REPORT_LIST_LIMIT)) continue;
    const shared = new Set((other?.[query]?.[list] ?? []).map((item) => JSON.stringify(item)));
    const kept = [];
    // Two passes keep the entries that only this build has ahead of the common ones.
    for (const common of [false, true]) {
      for (const item of items) {
        if (kept.length === REPORT_LIST_LIMIT) break;
        if (shared.has(JSON.stringify(item)) === common) kept.push(item);
      }
    }
    const omitted = `${list}Omitted`;
    bounded = { ...bounded, [query]: { ...bounded[query], [list]: kept, [omitted]: items.length - kept.length } };
  }
  return bounded;
}

function boundPair(pair, final) {
  if (!pair) return pair;
  const side = (name, other) => {
    const bounded = boundAnswer(pair[name], pair[other]);
    // A shortened copy of the final answer adds size, not evidence. Keep its query statuses.
    if (!final || bounded === pair[name] || !isDeepStrictEqual(pair[name], final[name])) return bounded;
    return Object.fromEntries(
      Object.entries(pair[name]).map(([query, { status }]) => [query, { status, sameAsFinal: true }]),
    );
  };
  return { ...pair, base: side("base", "head"), head: side("head", "base") };
}

/** One report row whose long reference and edit lists are shortened, so that a large ledger fits in one JSON file. */
export function boundLedgerRow(row) {
  const final = { base: row.base, head: row.head };
  const { base, head } = boundPair(final);
  const bounded = { ...row, base, head };
  for (const phase of ["batch", "secondBatch", "exactDeclaration"]) {
    if (row[phase]) bounded[phase] = boundPair(row[phase], phase === "exactDeclaration" ? undefined : final);
  }
  if (row.positional) {
    bounded.positional = { ...row.positional };
    for (const phase of ["batch", "secondBatch"]) {
      if (row.positional[phase]) bounded.positional[phase] = boundPair(row.positional[phase], final);
    }
  }
  return bounded;
}
