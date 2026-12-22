package memory
fun call(n: Int) = n
class A {
  fun f() = call(ONE_MB) // @goto own @known-gap wrong_static_argument_bare observed=decoy
  companion object { private val ONE_MB = 1 } // @def own=ONE_MB
}
class B {
  companion object { val ONE_MB = 2 } // @def decoy=ONE_MB
}
