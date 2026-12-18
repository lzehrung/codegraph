import { placeOf, type Place } from "./csharp-java-batch3-fixture.js";
import type { Site } from "./warm-builds.js";

/** A fixture file whose lines carry marker text, so a test names a token by the line it is on, not by a number. */
export type MarkedSource = {
  name: string;
  text: string;
  /** The `nth` whole-word `token` on the first line that contains `marker`. */
  at(token: string, marker: string, nth?: number): Place;
  /** The same token for the warm-build probes, which find a token on a line by substring and occurrence. */
  site(token: string, marker: string, nth?: number): Site;
};

export function markedSource(name: string, lines: readonly string[]): MarkedSource {
  const text = lines.join("\n");
  const rows = text.split("\n");
  const at = (token: string, marker: string, nth = 1): Place => {
    const index = rows.findIndex((row) => row.includes(marker));
    if (index < 0) throw new Error(`${name}: no line contains ${marker}`);
    return { file: name, token, line: index + 1, nth };
  };
  const site = (token: string, marker: string, nth = 1): Site => {
    const place = at(token, marker, nth);
    const { line, column } = placeOf({ [name]: text }, place);
    const row = rows[line - 1]!;
    let occurrence = 0;
    for (let offset = row.indexOf(token); offset >= 0; offset = row.indexOf(token, offset + 1)) {
      occurrence += 1;
      if (offset + 1 === column) return { file: name, line, token, occurrence };
    }
    throw new Error(`${name}:${line}: ${token} is not at column ${column}`);
  };
  return { name, text, at, site };
}
