package guard5.app;
public class Main {
  private A q; // @def try_with_resources_shadows_field_forbidden1=q
  int run() {
    try (B q = new B()) { // @def try_with_resources_shadows_field=q
      q.save(); // @goto try_with_resources_shadows_field_right_save
      return q.save(); // @goto try_with_resources_shadows_field
    }
  }
}
