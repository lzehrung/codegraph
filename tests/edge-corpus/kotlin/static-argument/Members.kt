package memory
fun call(n: Int) = n
class A {
  fun f() = call(ONE_MB) // @goto own @ref own @not-ref decoy
  fun timed() = call(timedOut) // @goto ownTimed @ref ownTimed @not-ref decoyTimed
  companion object {
    private val ONE_MB = 1 // @def own=ONE_MB
    private val timedOut = 3 // @def ownTimed=timedOut
  }
}
class B {
  companion object {
    val ONE_MB = 2 // @def decoy=ONE_MB
    val timedOut = 4 // @def decoyTimed=timedOut
  }
}

private val outside = 5 // @def outer=outside
fun <T> T.generic() = call(outside) // @goto outer @ref outer
