namespace Guard15.App;
public class Base { public A repo; }
public class Sub : Base {
  public new B repo;
  int Run() => base.repo.Save(); // @goto new_hides_base_field @known-gap missing_new_hides_base_field observed=not_found
}
