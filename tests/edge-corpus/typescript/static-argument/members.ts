export const ONE_MB = 3; // @def outer=ONE_MB
function call(n: number) { return n; }
export class A {
  private static readonly ONE_MB = 1; // @def own=ONE_MB
  f() { return call(ONE_MB); } // @goto outer
  g() { return call(A.ONE_MB); } // @goto own
}
export class B { static readonly ONE_MB = 2; } // @def decoy=ONE_MB
