const key = (at) => at.join(":");
const verdict = (why, detail = {}) => ({ verdict: "falseSafe", why, ...detail });
const undecided = (why) => ({ verdict: "unknown", why });
const equivalent = { verdict: "equivalent", bindings: "unchanged" };
const unobserved = { verdict: "equivalent", bindings: "incomplete" };
const fold = (name) => name.replace(/^\$/, "").replaceAll("_", "-");

export function coordinates(text) {
  const starts = [0];
  for (let n = text.indexOf("\n"); n !== -1; n = text.indexOf("\n", n + 1)) starts.push(n + 1);
  return {
    offset(line, column) {
      return starts[line - 1] + column - 1;
    },
    at(offset) {
      let low = 0;
      let high = starts.length;
      while (high - low > 1) {
        const middle = (low + high) >>> 1;
        if (starts[middle] > offset) high = middle;
        else low = middle;
      }
      return [low + 1, offset - starts[low] + 1];
    },
  };
}

function rewrite(project, table, group) {
  const texts = { ...project.files };
  const old = table.map((file) => coordinates(texts[file]));
  const groups = new Map();
  for (const { edits } of group) {
    for (const {
      start: [i, line, col],
      end: [j, endLine, endCol],
      before,
      after,
    } of edits) {
      if (i !== j || !old[i]) return null;
      const from = old[i].offset(line, col);
      const to = old[i].offset(endLine, endCol);
      if (from >= to || texts[table[i]].slice(from, to) !== before) return null;
      let items = groups.get(i);
      if (!items) groups.set(i, (items = []));
      items.push({ from, to, before, after });
    }
  }
  const map = new Map();
  for (const [i, edits] of groups) {
    const file = table[i];
    const original = texts[file];
    let end = 0;
    let output = "";
    for (const { from, to, after } of edits.sort((a, b) => a.from - b.from)) {
      if (from < end) return null;
      output += original.slice(end, from) + after;
      end = to;
    }
    texts[file] = output + original.slice(end);
    map.set(i, coordinates(texts[file]));
  }
  return {
    project: { ...project, files: texts },
    move(at) {
      const [i, line, col] = at;
      const edits = groups.get(i);
      if (!edits) return at;
      const offset = old[i].offset(line, col);
      let moved = offset;
      for (const { from, to, before, after } of edits) {
        if (offset < from) break;
        if (offset < to) {
          let same = 0;
          while (same < before.length && before[same] === after[same]) same++;
          moved -= Math.max(0, offset - from - same);
          break;
        }
        moved += after.length - before.length;
      }
      return [i, ...map.get(i).at(moved)];
    },
  };
}

const selectorKinds = { class: ".", id: "#", "css-export": "." };
export async function checkRenames(project, before, collect) {
  const sites = new Map(before.data.sites.map((site) => [key(site.at), site]));
  const bindings = before.data.sites.filter((site) => !site.unknown && !site.module);
  const unseen = before.data.sites.filter((site) => site.unknown);
  const errors = before.data.errors;
  const runnable = Object.keys(before.css).length > 0;
  async function check(group) {
    const changed = rewrite(project, before.data.files, group);
    if (!changed) return verdict("invalid or overlapping edits");
    const canonical = new Map();
    for (const { at, name, next } of group) {
      const sigil = selectorKinds[sites.get(key(at))?.reason];
      if (sigil) canonical.set(`${sigil}${next}`, name);
    }
    const result = await collect(changed.project, canonical);
    for (const [file, diagnostic] of Object.entries(result.data.errors)) {
      if (!errors[file])
        return verdict("new compiler or bundler error", { errors: [{ file, message: diagnostic[0] }] });
    }
    for (const [file, text] of Object.entries(before.css)) {
      if (result.css[file] !== text) return verdict("compiled CSS changed", { file });
    }
    const after = new Map(result.data.sites.map((site) => [key(site.at), site]));
    // Missing binding evidence is not a change in output. Track it per rename, not per batch.
    const evidence = [];
    for (const { at, name, next } of group) {
      const site = after.get(key(changed.move(at)));
      const observed = site && !site.unknown && sites.get(key(at))?.declares;
      if (observed && fold(site.name) !== fold(next)) return verdict("declaration kept its old name", { binding: at });
      const complete = observed && !unseen.some((site) => fold(site.name).endsWith(fold(name)));
      evidence.push(complete ? equivalent : unobserved);
    }
    for (const previous of bindings) {
      const newSite = after.get(key(changed.move(previous.at)));
      if (!newSite || newSite.unknown) {
        if (previous.targets.length) evidence.fill(unobserved);
        continue;
      }
      const expected = new Set(previous.targets.map((at) => key(changed.move(at))));
      if (expected.size === newSite.targets.length && newSite.targets.every((p) => expected.has(key(p)))) continue;
      return verdict("written name changed binding", {
        binding: previous.at,
        before: previous.targets,
        after: newSite.targets,
      });
    }
    if (!runnable || Object.keys(errors).length) return undecided("no complete evaluation");
    return evidence;
  }
  async function isolate(group) {
    const result = await check(group);
    if (Array.isArray(result)) return result;
    if (result.verdict !== "falseSafe" || group.length === 1) return group.map(() => result);
    const middle = group.length >>> 1;
    return [...(await isolate(group.slice(0, middle))), ...(await isolate(group.slice(middle)))];
  }
  const answers = [];
  for (const group of project.renames) answers.push(await isolate(group));
  return answers;
}
