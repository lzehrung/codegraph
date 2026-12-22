package buffers

class Buffer {
  var size: Long = 0L // @def buffer_size=size
  internal val head: Int = 1 // @def buffer_head=head
  fun read(n: Int): Int = n // @def buffer_read=read
  companion object { const val SIZE = 8192 } // @def buffer_SIZE=SIZE
}
interface Source { fun close() } // @def buffer_close=close
abstract class Handle(val lock: Int) { var open = 0; abstract fun flush() } // @def buffer_lock=lock @def buffer_flush=flush
