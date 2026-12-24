package locks

fun run(lock: Lock) = lock.withLock {} // @goto common @ref common @not-ref jvm @not-ref native @rename common unsafe
fun explicit(lock: Lock) = lock.withLock({}) // @goto common @ref common @not-ref jvm @not-ref native
fun unresolved(lock: PlainLock) = lock.actualOnly() // @goto not_found=actualOnly @not-ref jvmOnly @not-ref nativeOnly
