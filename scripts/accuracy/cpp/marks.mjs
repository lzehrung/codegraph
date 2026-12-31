import { positionKey } from "../shared/scorer.mjs";

export function marks(files, table) {
  const anchors = new Map();
  const assertions = [];
  for (const [file, rel] of table.entries()) {
    for (const [line, source] of files[rel].split("\n").entries()) {
      for (const mark of source.matchAll(/\/\*([#@?^])([\w,]*)\*\/(?=[\p{ID_Start}_])/gu)) {
        const [, kind, names] = mark;
        const at = [file, line + 1, mark.index + mark[0].length + 1];
        if (kind === "#") {
          if (anchors.has(names)) throw new Error(`Repeated annotation ${names}`);
          anchors.set(names, at);
        } else assertions.push({ at, kind, names: names.split(",") });
      }
    }
  }
  return { anchors, assertions };
}

export function contradictions(data, { anchors, assertions }) {
  const byPosition = new Map(data.sites.map((site) => [positionKey(site.at), site]));
  return assertions.flatMap(({ at, kind, names }) => {
    const site = byPosition.get(positionKey(at));
    let correct;
    if (kind === "?") correct = site?.unknown;
    else if (kind === "^") correct = site && !site.unknown && !site.targets.length;
    else {
      const wanted = names.map((name) => {
        if (!anchors.has(name)) throw new Error(`Missing annotation ${name}`);
        return positionKey(anchors.get(name));
      });
      const actual = site?.targets.map(positionKey) ?? [];
      correct = !site?.unknown && wanted.every((key) => actual.includes(key));
      if (names.length > 1) correct &&= wanted.length === actual.length;
    }
    return correct ? [] : [{ at, kind, names, site }];
  });
}
