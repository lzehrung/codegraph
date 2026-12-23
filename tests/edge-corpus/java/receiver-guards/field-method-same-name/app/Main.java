package guard4.app;
public class Main extends Base {
  Other repo() { return new Other(); }
  int run() {
    return repo.save(); // @goto field_method_same_name
  }
}
