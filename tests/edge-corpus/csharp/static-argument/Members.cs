namespace Memory;
class A {
  int F() => Call(ONE_MB); // @goto own
  private static int Call(int n) => n;
  private const int ONE_MB = 1; // @def own=ONE_MB
}
class B { public const int ONE_MB = 2; } // @def decoy=ONE_MB
