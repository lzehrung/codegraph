package locks

actual typealias Lock = java.util.concurrent.locks.ReentrantLock
actual fun Lock.withLock(action: () -> Unit) = action() // @def jvm=withLock
actual fun PlainLock.actualOnly() = 1 // @def jvmOnly=actualOnly
