package locks

import east.*
import west.*
fun ambiguous(lock: PlainLock) = lock.inspect() // @goto not_found=inspect @not-ref east @not-ref west
