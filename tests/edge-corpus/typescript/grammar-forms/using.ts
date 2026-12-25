declare function first(node: unknown): unknown;
export const using = "module"; // @def moduleUsing=using
export const item = "module"; // @def moduleItem=item

export function walk(node: unknown) {
  for (
    let using = first(node); // @def loopUsing=using
    using; // @goto loopUsing=using @ref loopUsing @not-ref moduleUsing
    using = first(
      using, // @goto loopUsing=using @ref loopUsing
    )
  ) {}
  return using; // @goto moduleUsing=using @ref moduleUsing @not-ref loopUsing
}

export function pick(
  using: { x: number }, // @def paramUsing=using
) {
  return using.x; // @goto paramUsing=using @ref paramUsing @not-ref moduleUsing
}

export function split(pair: number[]) {
  const [head, using] = pair; // @def patternUsing=using
  return { head, using }; // @goto patternUsing=using @ref patternUsing
}

export function drain(values: unknown[]) {
  let using: unknown; // @def letUsing=using
  for (using of values) {
  } // a header without a keyword assigns the outer variable
  return using; // @goto letUsing=using @ref letUsing @not-ref moduleUsing
}

export function release(values: Iterable<Disposable>) {
  for (using item of values) { // @def usingItem=item
    void item; // @goto usingItem=item @ref usingItem @not-ref moduleItem
  }
  return item; // @goto moduleItem=item @ref moduleItem @not-ref usingItem
}

export function alone() {
  using // @goto moduleUsing=using @ref moduleUsing
  item; // @goto moduleItem=item @ref moduleItem
}
