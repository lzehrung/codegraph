package locks

expect class Lock
expect fun Lock.withLock(action: () -> Unit) // @def common=withLock @coverage common partial
class PlainLock
