/**
 * - The digest and the length of a text: a file holds it.
 * - `file`: there is one, and nobody asks what it holds.
 * - `absent`: there is none.
 * - `directory`, `no-path`: the resolver saw a directory, or saw neither a file nor a directory.
 * - `excluded`: there is one that leads out of the project, where nobody may follow it.
 * - `unreadable`: somebody asked what it holds, and the system refused.
 * - `unknown`: somebody asked whether there is one, and the system refused.
 * - `moved`: two looks of one build saw different things. No look by itself ever ends like this.
 */
export type Observation = Text | Place | "unreadable" | "moved";
export type Text = `${string}:${number}`;
export type Place = "file" | "absent" | "excluded" | "unknown" | "directory" | "no-path";

/** What somebody saw, by absolute path in `normalizePath` spelling. */
export type Observations = ReadonlyMap<string, Observation>;
