package guard5.app;
public class Main {
  private A q; // @def try_with_resources_shadows_field_forbidden1=q
  int run() {
    try (B q = new B()) { // @def try_with_resources_shadows_field=q
      q.save(); // @goto try_with_resources_shadows_field_right_save @known-gap missing_try_with_resources_shadows_field_member observed=not_found
      return q.save(); // @goto try_with_resources_shadows_field @known-gap wrong_try_with_resources_shadows_field observed=try_with_resources_shadows_field_forbidden1
    }
  }
}
