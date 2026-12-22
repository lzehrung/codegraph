func call(_ n: Int) -> Int { return n }
class A {
  static func f() -> Int { return call(ONE_MB) } // @goto own
  private static let ONE_MB = 1 // @def own=ONE_MB
}
class B { static let ONE_MB = 2 } // @def decoy=ONE_MB
