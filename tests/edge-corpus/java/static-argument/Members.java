package memory;
class A {
  int f() { return call(ONE_MB); } // @goto own
  private static int call(int n) { return n; }
  private static final int ONE_MB = 1; // @def own=ONE_MB
}
class B { static final int ONE_MB = 2; } // @def decoy=ONE_MB
