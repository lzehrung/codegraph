package guard5.app;
public class A {
  public void close() {}
  public int save() { return 1; } // @def try_with_resources_shadows_field_wrong_save=save
}
