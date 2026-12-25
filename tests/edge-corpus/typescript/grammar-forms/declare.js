export const conn = 1; // @def scriptOuter=conn
export const kept = 2; // @def kept=kept
function connect() {}

export function single() {
  using conn = connect(); // @def scriptSingle=conn @rename scriptSingle safe
  return conn; // @goto scriptSingle=conn @ref scriptSingle @not-ref scriptOuter
}

export async function awaited() {
  await using first = connect(), conn = connect(); // @def scriptSecond=conn
  return conn; // @goto scriptSecond=conn @ref scriptSecond @not-ref scriptOuter
}

export function split() {
  using
  kept = 3;
  return kept; // @goto kept=kept @ref kept
}

export function continued() {
  using head = connect(),
    conn = connect(); // @def scriptContinued=conn @rename scriptContinued safe
  return [head, conn]; // @goto scriptContinued=conn @ref scriptContinued @not-ref scriptOuter
}
