export class Res { close() {} } // @def closer=close
export const res = 1; // @def outerRes=res
export let total = 0; // @def total=total
declare function open(): Res;

export function single() {
  using res = open(); // @def single=res @rename single safe
  res.close(); // @goto single=res @ref single @not-ref outerRes
}

export function member() {
  using handle = open();
  handle.close(); // @goto closer=close @ref closer
}

export async function awaited() {
  await using res = open(); // @def awaited=res
  return res; // @goto awaited=res @ref awaited @not-ref outerRes
}

export function several() {
  using first = open(), res = open(); // @def second=res
  return res; // @goto second=res @ref second @not-ref outerRes
}

export function loop() {
  for (using res = open(); ; ) { // @def header=res
    res.close(); // @goto header=res @ref header @not-ref outerRes
    break;
  }
  return res; // @goto outerRes=res @ref outerRes @not-ref header
}

export function assigned() {
  total = 1; // @goto total=total @ref total
}

export const after = res; // @goto outerRes=res @ref outerRes @not-ref single

export function pick( // @def pick=pick
  p: { x: number }, // @goto not_found=x
): { y: string } { // @goto not_found=y
  return p as never;
}
