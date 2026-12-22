package guard5.app;
public class B implements AutoCloseable {
  public void close() {}
  public int save() { return 2; } // @def try_with_resources_shadows_field_right_save=save
}
