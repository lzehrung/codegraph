// Value uses of `later` bind to the type, so the const's references miss them.
export function run() {
  const get = () => later;
  const later = { n: 1 };
  type later = typeof later;
  return [get, later.n];
}
