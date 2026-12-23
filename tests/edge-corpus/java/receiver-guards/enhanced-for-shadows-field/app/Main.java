package guard0.app;
import java.util.List;
public class Main {
  private A q;
  int run(List<B> items) {
    for (B q : items) {
      return q.save(); // @goto enhanced_for_shadows_field @known-gap missing_enhanced_for_shadows_field observed=not_found
    }
    return 0;
  }
}
