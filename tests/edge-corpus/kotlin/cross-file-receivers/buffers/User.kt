package buffers.client

import buffers.Buffer
import buffers.Handle
import buffers.Source

class User(private val buffer: Buffer, val source: Source) {
  val made = Buffer()
  fun use(b: Buffer, h: Handle) {
    b.read(1) // @goto buffer_read
    b.size // @goto buffer_size
    h.flush() // @goto buffer_flush
    h.lock // @goto buffer_lock
    buffer.read(2) // @goto buffer_read @known-gap missing_buffer_bare_constructor_property observed=not_found
    this.buffer.size // @goto buffer_size
    source.close() // @goto buffer_close @known-gap missing_buffer_interface_member observed=not_found
    made.read(3) // @goto buffer_read
    val x = Buffer()
    x.read(4) // @goto buffer_read
    val y: Buffer = Buffer()
    y.head // @goto buffer_head @known-gap missing_buffer_internal_read observed=not_found
    Buffer.SIZE // @goto buffer_SIZE
    b.apply { read(5) } // @goto buffer_read
  }
}

private class BufferDecoy {
  fun read(n: Int) = -n // @def decoy_buffer_read=read
  val size: Long = -1 // @def decoy_buffer_size=size
  val head = -1 // @def decoy_buffer_head=head
  val lock = -1 // @def decoy_buffer_lock=lock
  fun close() {} // @def decoy_buffer_close=close
  fun flush() {} // @def decoy_buffer_flush=flush
  companion object { const val SIZE = -1 } // @def decoy_buffer_SIZE=SIZE
}
