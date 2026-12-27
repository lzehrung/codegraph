#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { readPacked } from "./files.mjs";

const LIMIT = 256 * 1024 * 1024;

// The compact report uses file-table indices. Never compare those across runs:
// a file inserted before the others must not change their identities.
function* entries(reports, side) {
  for (const { project, tags, view, claims } of reports) {
    if (!claims) throw new Error(`No claim ledger for ${project}; rescore with this judge.`);
    const show = ([file, line, column]) => [claims.files[file] ?? "<outside-input>", line, column];
    for (const [position, question, place, next] of claims[side]) {
      const claim = { project, tags, view, at: show(position), question };
      if (place) claim.site = show(place);
      if (next) claim.next = next;
      yield claim;
    }
  }
}

function key({ kind, project, tags, view, at, question, site, next }) {
  return JSON.stringify([kind, project, tags, view, at, question, site, next]);
}

// `places` gives one reason for many declarations, whatever the build, the view or the proposed name is.
function placeKey({ kind, project, question }, file, place) {
  return JSON.stringify([kind, project, question, file, place]);
}

export function compareClaims(base, head, reviewed = []) {
  const allowed = new Set();
  for (const change of reviewed) {
    if (typeof change.reason !== "string" || !change.reason.trim()) throw new Error("A reviewed loss needs a reason");
    if (!change.places) allowed.add(key(change));
    for (const [file, places] of Object.entries(change.places ?? {})) {
      for (const place of places.split(" ")) allowed.add(placeKey(change, file, place));
    }
  }
  const changes = [];
  function subtract(left, right, side, kind) {
    const kept = new Set();
    for (const claim of entries(right.reports, side)) kept.add(key(claim));
    for (const claim of entries(left.reports, side)) {
      if (kept.has(key(claim))) continue;
      const change = { kind, ...claim };
      const [file, ...place] = change.at;
      const isGrouped = !change.site && allowed.has(placeKey(change, file, place.join(":")));
      if (!isGrouped && !allowed.has(key(change))) changes.push(change);
    }
  }
  subtract(base, head, "right", "lostRight");
  subtract(head, base, "wrong", "gainedWrong");
  return changes;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [baseline, run, reviewed, ...extra] = process.argv.slice(2);
  if (!baseline || !run || extra.length)
    throw new Error("Usage: node scripts/accuracy/shared/gate.mjs <base.json.gz> <run.json.gz> [reviewed.json]");
  const read = (file) => JSON.parse(file.endsWith(".gz") ? readPacked(file, LIMIT) : fs.readFileSync(file, "utf8"));
  const changes = compareClaims(read(baseline), read(run), reviewed && read(reviewed));
  for (const change of changes) console.log(JSON.stringify(change));
  process.exitCode = changes.length ? 1 : 0;
}
