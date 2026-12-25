// `i` in the first loop opens the second loop's `i`.
export function run(items: number[]) {
  for (let i = 0; i < 3; i++) {
    items.push(i);
  }
  for (let i = 0; i < 4; i++) {
    items.push(i);
  }
}
