import fs from "node:fs";
import path from "node:path";
import { collect } from "./model.mjs";

const key = (at) => at.join(":");
const bad = (why, detail = {}) => ({ verdict: "falseSafe", why, ...detail });
const open = (why) => ({ verdict: "unknown", why });
const same = { verdict: "equivalent" };
const writtenName = (text) => text.replace(/^`|`$/g, "");

function rewrite(input, table, group) {
  const byLine = Map.groupBy(
    group.flatMap(({ edits }) => edits),
    ({ start: [file, line] }) => `${file}:${line}`,
  );
  const changed = new Map();
  const shifts = new Map();
  for (const [id, edits] of byLine) {
    const [file, line] = id.split(":").map(Number);
    const name = table[file];
    if (name === undefined) return;
    let rows = changed.get(name);
    if (!rows) changed.set(name, (rows = input.files[name].split("\n")));
    let text = rows[line - 1];
    if (text === undefined) return;
    edits.sort((a, b) => b.start[2] - a.start[2]);
    let last = text.length + 1;
    const move = [];
    for (const {
      start: [, , col],
      end: [endFile, endLine, end],
      before,
      after,
    } of edits) {
      if (file !== endFile || line !== endLine || end > last || end <= col || after.includes("\n")) return;
      if (text.slice(col - 1, end - 1) !== before) return;
      text = text.slice(0, col - 1) + after + text.slice(end - 1);
      move.push([end, after.length - before.length]);
      last = col;
    }
    rows[line - 1] = text;
    shifts.set(id, move);
  }
  const edit = Object.fromEntries([...changed].map(([file, rows]) => [file, rows.join("\n")]));
  return {
    edit,
    shift([file, line, col]) {
      const move = shifts.get(`${file}:${line}`);
      let offset = 0;
      if (move) for (const [end, delta] of move) if (end <= col) offset += delta;
      return [file, line, col + offset];
    },
  };
}

function bindingKeys(model, at, translate) {
  return [
    ...new Set(
      model.identities[key(at)]?.flatMap((id) => {
        const definitions = model.anchors.get(id);
        return definitions ? definitions.map((at) => key(translate(at))) : [`outside:${id}`];
      }),
    ),
  ].sort();
}

export function verifyRenames(input, root) {
  const before = collect(input, root);
  const baseline = before.result;
  const sites = new Map(baseline.sites.map((site) => [key(site.at), site]));
  const uncertain = new Set(baseline.sites.filter(({ unknown }) => unknown).map(({ name }) => name));
  const self = (at) => at;
  function check(group) {
    const update = rewrite(input, baseline.files, group);
    if (!update) return bad("preview edits do not apply");
    const { edit, shift } = update;
    for (const [file, text] of Object.entries(edit)) fs.writeFileSync(path.join(root, file), text);
    try {
      const after = collect({ ...input, files: { ...input.files, ...edit } }, root, !!before.output);
      const errors = Object.entries(after.result.errors).flatMap(([module, errors]) =>
        baseline.errors[module] ? [] : errors,
      );
      if (errors.length) return bad("new Swift compiler error", { errors: errors.slice(0, 5) });
      if (before.output && JSON.stringify(before.output) !== JSON.stringify(after.output)) {
        return bad("runtime outcome changed", { before: before.output, after: after.output });
      }
      const next = new Map(after.result.sites.map((site) => [key(site.at), site]));
      const checked = [...group].filter(({ at }) => sites.get(key(at))?.declares);
      let unknown = checked.length !== group.length || Object.keys(baseline.errors).length > 0;
      for (const { at, next: name } of checked) {
        if (next.get(key(shift(at)))?.name !== writtenName(name))
          return bad("declaration did not acquire the requested spelling", { binding: at });
      }
      const edges = new Set(after.result.relations.map(([tag, from, to]) => JSON.stringify([tag, from, to])));
      for (const [tag, from, to] of baseline.relations) {
        if (!edges.has(JSON.stringify([tag, from.map(shift), to.map(shift)]))) {
          return bad("Swift witness or override changed", { binding: from[0] });
        }
      }
      for (const site of baseline.sites) {
        if (site.unknown) continue;
        const current = next.get(key(shift(site.at)));
        if (!current || current.unknown) {
          unknown = true;
          continue;
        }
        const oldIds = bindingKeys(before, site.at, shift);
        const newIds = bindingKeys(after, current.at, self);
        if (JSON.stringify(oldIds) !== JSON.stringify(newIds)) {
          return bad("Swift binding changed after typechecking", { binding: site.at });
        }
      }
      if (baseline.coverage.checkedFiles !== baseline.files.length) unknown = true;
      if (group.some(({ name }) => [name, `$${name}`, `_${name}`].some((s) => uncertain.has(s)))) unknown = true;
      return unknown ? open("part of the binding graph is not visible to the Linux compiler") : same;
    } finally {
      for (const file of Object.keys(edit)) fs.writeFileSync(path.join(root, file), input.files[file]);
    }
  }
  function isolate(group) {
    const result = check(group);
    if (result.verdict !== "falseSafe" || group.length === 1) return group.map(() => result);
    const middle = group.length >> 1;
    return [...isolate(group.slice(0, middle)), ...isolate(group.slice(middle))];
  }
  return input.renames.map(isolate);
}
