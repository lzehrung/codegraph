package guard0.app;
import java.util.List;
public class Main {
  private A q;
  int run(List<B> items) {
    for (B q : items) {
      return q.save(); // @goto enhanced_for_shadows_field
    }
    return 0;
  }
}
