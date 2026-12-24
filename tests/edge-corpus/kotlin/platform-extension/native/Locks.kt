package locks

actual class Lock
actual fun Lock.withLock(action: () -> Unit) = action() // @def native=withLock
actual fun PlainLock.actualOnly() = 2 // @def nativeOnly=actualOnly
