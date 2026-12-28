let in_use = 0 // @def lineInUse=in_use @coverage lineInUse complete @rename lineInUse safe
function instanceof_x(value: unknown): void {} // @def lineCheck=instanceof_x @coverage lineCheck complete

interface Progress {
  total: number
  in_change: boolean // @def lineMember=in_change @coverage lineMember complete
}

export function count(state: Progress): number {
  let total = state.total
  in_use = total // @goto lineInUse=in_use @ref lineInUse
  total += 1
  instanceof_x(total) // @goto lineCheck=instanceof_x @ref lineCheck
  return state.in_change ? total : in_use // @goto lineMember=in_change @ref lineMember @ref lineInUse
}

export function has(
  key: string,
  all: object, // @def lineAll=all @coverage lineAll complete
  Base: new () => unknown, // @def lineBase=Base @coverage lineBase complete
): boolean {
  const is_key = key
    in all // @goto lineAll=all @ref lineAll
  const is_base = all // @ref lineAll
    instanceof Base // @goto lineBase=Base @ref lineBase
  return is_key && is_base
}
