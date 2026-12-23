using Guard16.A;
namespace Guard16.App;
public class Main {
  private Repo repo;
  int Run() => this.repo.Save(); // @goto this_field_nested_class_shadows_using
  class Other {
    class Repo {
      public int Save() => 2; // @def this_field_nested_class_shadows_using_decoy=Save
    }
  }
}
