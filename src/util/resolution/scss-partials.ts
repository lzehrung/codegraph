import path from "node:path";
import { fileIdentityKey } from "../paths.js";
import { DIRECTORY_INDEX_STEM } from "../resolution-candidates.js";

/*
 * The file names Sass tries for an `@use`, `@forward`, or `@import` URL after the ordinary stylesheet candidates: a
 * partial (`c` reaches `_c.scss`) and a directory's `_index.scss`. The resolver probes `scssPartialCandidates`.
 * The incremental planner asks `scssPartialSpecifierStems`, which runs the same candidate rule from the file's
 * side, so an added partial re-resolves exactly the URLs the resolver would send to it.
 */
const PARTIAL_PREFIX = "_";
const SCSS_EXTENSION = ".scss";

/**
 * The partials the resolver probes, in order, for `base`: the URL resolved against the importer's directory. A URL
 * with another extension names a file, not a partial, and `c.scss` still reaches `_c.scss`.
 */
export function scssPartialCandidates(base: string): string[] {
  const basename = path.basename(base);
  if (!basename) return [];
  const originalExtension = path.extname(base);
  const extension = originalExtension.toLowerCase();
  if (extension && extension !== SCSS_EXTENSION) return [];
  const candidates: string[] = [];
  if (!basename.startsWith(PARTIAL_PREFIX)) {
    const stem = extension ? path.basename(base, originalExtension) : basename;
    candidates.push(path.join(path.dirname(base), `${PARTIAL_PREFIX}${stem}${SCSS_EXTENSION}`));
  }
  // `index.scss` is an ordinary directory index candidate. `_index.scss` is the Sass partial form of it.
  if (!extension) candidates.push(path.join(base, `${PARTIAL_PREFIX}${DIRECTORY_INDEX_STEM}${SCSS_EXTENSION}`));
  return candidates;
}

/**
 * The URL stems (a URL's last segment, without an extension) for which {@link scssPartialCandidates} probes `file`:
 * `c` for `_c.scss`, and the directory name for `_index.scss`. Nothing for a file that is no partial.
 * Each stem comes from a base the file's own name suggests, kept only when the resolver's rule probes the file for it.
 */
export function scssPartialSpecifierStems(file: string): string[] {
  const extension = path.extname(file);
  if (extension.toLowerCase() !== SCSS_EXTENSION) return [];
  const directory = path.dirname(file);
  const name = path.basename(file, extension);
  const unprefixed = name.startsWith(PARTIAL_PREFIX) ? name.slice(PARTIAL_PREFIX.length) : name;
  const fileKey = fileIdentityKey(file);
  const stems: string[] = [];
  for (const base of [path.join(directory, unprefixed), directory]) {
    const stem = path.basename(base);
    const probed = scssPartialCandidates(base).some((candidate) => fileIdentityKey(candidate) === fileKey);
    if (stem && probed) stems.push(stem);
  }
  return stems;
}
