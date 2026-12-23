package guard1.app;
import guard1.a.Repo;
public class Main {
  int run(Repo p) {
    return p.save(); // @goto nested_class_shadows_import
  }
  static class Other {
    static class Repo {
      public int save() { return 2; } // @def nested_class_shadows_import_decoy=save
    }
  }
}
