interface Params {
  path: string[];
}
// The key `path` opens `run`.
export function run(params: Params = { path: [] }) {
  return params.path;
}
