// A signature's references miss the call and its rename splits the set.
export function format(value: string): string;
export function format(value: number): string;
export function format(value: string | number) {
  return String(value);
}
format("x");
