import java.util.concurrent.Callable;

class Task implements Callable<Integer> {
  public Integer call() { return 1; } // @def external_callable_call=call @rename external_callable_call unsafe
}
