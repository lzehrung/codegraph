package guard2.app;
import guard2.base.Base;
import guard2.b.Repo;
public class Child extends Base {
  int run() {
    return this.repo.save(); // @goto inherited_field_import_scope
  }
}
