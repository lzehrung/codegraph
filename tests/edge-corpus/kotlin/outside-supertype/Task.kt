import java.util.concurrent.Callable

class Task : Callable<Int> {
  override fun call(): Int = 1 // @def external_kotlin_call=call @rename external_kotlin_call unsafe
}
