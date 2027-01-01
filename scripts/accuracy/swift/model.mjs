import path from "node:path";
import { checked, compile } from "./compile.mjs";

const DECL = 3;
const CALL = 1 << 5;
const IMPLICIT = 1 << 8;
const CHILD = 1 << 9;
const OVERRIDE = 1 << 11;
const CALLER = 1 << 13;
const ACCESSOR = 1 << 15;
const EXTENSION = 9;
const CONSTRUCTOR = 22;
const TYPE = new Set([5, 6, 7, 8, 11]);
const coord = (at) => at.join(":");
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const sortedPlaces = (places) => [...new Map(places.map((at) => [coord(at), at])).values()].sort(compare);
const unquote = (name) => (name.startsWith("`") && name.endsWith("`") ? name.slice(1, -1) : name);
const baseName = (name) => name.split("(", 1)[0];

function coordinates(text) {
  const bytes = Buffer.from(text);
  const starts = [0];
  for (let at = bytes.indexOf(10); at !== -1; at = bytes.indexOf(10, at + 1)) starts.push(at + 1);
  return {
    offset: (line, column) => starts[line - 1] + column - 1,
    place(file, offset) {
      let lo = 0;
      let hi = starts.length;
      while (hi - lo > 1) {
        const mid = (hi + lo) >> 1;
        if (starts[mid] <= offset) lo = mid;
        else hi = mid;
      }
      return [file, lo + 1, bytes.toString("utf8", starts[lo], offset).length + 1];
    },
  };
}

function census(input, root) {
  const table = Object.keys(input.files).sort();
  const sources = table.map((file) => path.join(root, file));
  const raw = checked("/opt/swift-census", sources)
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  return raw.map(({ names, parameters, labels }, file) => {
    const map = new Map();
    const c = coordinates(input.files[table[file]]);
    const items = names.map(([offset, text, role]) => {
      const item = { at: c.place(file, offset), name: unquote(text), role, events: [] };
      map.set(offset, item);
      // Some compiler offsets point inside an escaped identifier or at the first letter of a wrapper access.
      if (/^[`$_]/.test(text)) map.set(offset + 1, item);
      return item;
    });
    return { map, items, c, parameters, labels };
  });
}

function readIndex(records, byFile) {
  const read = new Set();
  for (const record of records) {
    let source;
    for (const row of record.trimEnd().split("\n")) {
      const [kind, ...fields] = row.split("\t");
      if (kind === "F") {
        source = byFile.get(fields[0]);
        if (source) read.add(fields[0]);
        continue;
      }
      if (!source || kind !== "O") continue;
      const [line, column, roles, family, id, name, ...related] = fields;
      const item = source.map.get(source.c.offset(Number(line), Number(column)));
      if (!item || item.role === "macro" || !id) continue;
      const relations = [];
      for (let n = 0; n < related.length; n += 4) relations.push([Number(related[n]), related[n + 2]]);
      item.events.push({ roles: Number(roles), kind: Number(family), id, name, relations });
    }
  }
  return read;
}

function role(kind) {
  if (TYPE.has(kind)) return "type";
  if (kind === 1) return "import";
  if (kind === 25) return "parameter";
  if (kind >= 19 && kind <= 21) return "property";
  if (kind === 22) return "constructor";
  if (kind >= 16 && kind <= 18) return "method";
  if (kind === 12) return "function";
  if (kind === 15) return "enum-case";
  return "variable";
}

function written(item, event) {
  if (event.kind === EXTENSION || event.relations.some(([r]) => r & ACCESSOR)) return false;
  if (event.roles & IMPLICIT) return false;
  const name = baseName(event.name);
  return name === item.name || name === item.name.replace(/^[$_]/, "");
}

export function collect(input, root, run = input.run) {
  const files = Object.keys(input.files).sort();
  const tokens = census(input, root);
  const { errors, records, output } = compile(input, root, { run });
  const read = readIndex(records, new Map(files.map((file, i) => [file, tokens[i]])));
  const ids = new Map();
  const anchors = new Map();
  const params = new Map();
  const labelOwners = new Map();
  const family = new Map();
  const relations = new Map();
  const calls = new Map();
  const calleeAt = (item) => item?.events.filter(({ roles }) => roles & CALL);
  const moduleNames = new Set(input.modules.map(({ name }) => name));
  const moduleIds = [...moduleNames].map((name) => `${Buffer.byteLength(name)}${name}`);
  const projectGenerated = (id) => moduleIds.some((prefix) => id.startsWith(`s:${prefix}`));
  const declare = (id, item, kind) => {
    if (!ids.has(id)) ids.set(id, []);
    ids.get(id).push(item.at);
    family.set(id, kind);
    if (!anchors.has(coord(item.at))) anchors.set(coord(item.at), { at: item.at });
  };
  for (const source of tokens) {
    for (const item of source.items) {
      for (const event of item.events) {
        if (event.roles & DECL && written(item, event)) declare(event.id, item, event.kind);
      }
    }
    for (const [base, label] of source.parameters) {
      const item = source.map.get(label);
      if (!item) continue;
      const owner = source.map.get(base)?.events.find((event) => event.roles & DECL && family.has(event.id));
      if (!owner) continue;
      if (!params.has(owner.id)) params.set(owner.id, new Map());
      const labels = params.get(owner.id);
      if (!labels.has(item.name)) labels.set(item.name, []);
      const existing = item.events.find((event) => event.roles & DECL && family.has(event.id));
      const id = existing?.id ?? `label:${owner.id}:${labels.get(item.name).length}:${item.name}`;
      if (!existing) declare(id, item, "argument-label");
      labels.get(item.name).push(id);
      labelOwners.set(coord(item.at), id);
    }
  }
  for (const [id, positions] of ids) ids.set(id, sortedPlaces(positions));
  const resolve = (bindings) => sortedPlaces(bindings.flatMap((id) => ids.get(id) ?? []));
  const sites = [];
  const identities = {};
  for (const [file, source] of tokens.entries()) {
    const labels = new Map();
    for (const [base, label] of source.labels) {
      const candidates = calleeAt(source.map.get(base))?.filter(
        ({ kind, roles, relations }) =>
          !(roles & IMPLICIT) && !relations.some(([r]) => r & ACCESSOR) && (kind === CONSTRUCTOR || kind >= 12),
      );
      const callees = [...new Set(candidates?.map(({ id }) => id))];
      const item = source.map.get(label);
      if (!item) continue;
      const param = callees.length === 1 ? params.get(callees[0])?.get(item.name) : undefined;
      labels.set(coord(item.at), param?.length === 1 ? param[0] : null);
    }
    for (const item of source.items) {
      const { at, name } = item;
      const key = coord(at);
      const events = item.events.filter((event) => written(item, event));
      const label = labels.get(key) ?? labelOwners.get(key);
      const isLabel = labels.has(key) || (label && !events.length);
      const semantic = new Set(events.map(({ id }) => id));
      if (label) semantic.add(label);
      const destinations = [...semantic].sort();
      const targets = resolve(destinations);
      const alternates = [];
      const declares = anchors.has(key);
      let use = item.role;
      let reason;
      if (declares) {
        use = "decl";
        reason = isLabel ? "argument-label" : role(events[0]?.kind);
      } else if (isLabel) use = "argument-label";
      else if (events.some(({ roles }) => roles & CALL)) use = item.role === "operator" ? "operator" : "call";
      else if (events.length) use = role(events[0].kind);
      if (item.role === "macro") reason = "macro expansion";
      else if (!read.has(files[file])) reason = "unchecked file";
      else if (!destinations.length) reason = "no compiler binding";
      else if (!targets.length) {
        const generated = destinations.some(projectGenerated) || (use === "import" && moduleNames.has(name));
        reason = generated ? "no written declaration" : "outside";
      }
      const unknown = !!reason && reason !== "outside" && !declares;
      const site = { at, name, role: use, targets, alternates, reason, unknown, declares };
      sites.push(site);
      if (!unknown) identities[key] = destinations;
      for (const event of item.events) {
        if (event.kind === CONSTRUCTOR && event.roles & CALL && !(event.roles & IMPLICIT)) {
          for (const dest of ids.get(event.id) ?? []) alternates.push(dest);
        }
        if (event.roles & DECL && written(item, event)) {
          for (const [r, id] of event.relations) {
            if (!(r & OVERRIDE)) continue;
            const related = ids.get(id) ?? [];
            const category = family.get(id) === undefined ? "external-witness-or-override" : "witness-or-override";
            relations.set(`${key}:${id}`, [category, [at], related]);
          }
        }
        const direct =
          event.roles & CALL && !(event.roles & IMPLICIT) && (written(item, event) || event.kind === CONSTRUCTOR);
        if (!direct) continue;
        const callees = ids.get(event.id) ?? (event.kind === CONSTRUCTOR ? targets : []);
        for (const [r, id] of event.relations) {
          if (!(r & CALLER)) continue;
          for (const from of ids.get(id) ?? []) {
            if (!callees.length) continue;
            calls.set(`${key}:${coord(from)}`, [
              at,
              from,
              sortedPlaces(callees.concat(event.kind === CONSTRUCTOR ? targets : [])),
            ]);
          }
        }
      }
      site.alternates = sortedPlaces(alternates);
    }
  }
  const result = {
    files,
    sites: sites.sort((a, b) => compare(a.at, b.at)),
    declarations: [...anchors.values()].sort((a, b) => compare(a.at, b.at)),
    relations: [...relations.values()].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    calls: [...calls.values()].sort((a, b) => compare(a[0], b[0])),
    disagreements: [],
    errors,
    coverage: { checkedFiles: read.size },
  };
  if (run) result.witness = output?.[0] === 0 && output[1] === `${input.expected}\n`;
  return { result, identities, anchors: ids, output };
}
