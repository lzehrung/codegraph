package guard5.app;
public class Main {
  int run() {
    var r = new Base() {
      @Override public int save() { return 2; }
    };
    return r.save(); // @goto not_found=save @not-ref anonymous_class_override_base @not-ref anonymous_class_override_other
  }
  int direct() {
    return new Base() {
      @Override public int save() { return 2; }
    }.save(); // @goto not_found=save @not-ref anonymous_class_override_base @not-ref anonymous_class_override_other
  }
  int inherited() {
    var r = new Base() {
      @Override public int save() { return 2; }
    };
    return r.keep(); // @goto anonymous_class_override_keep=keep @known-gap missing_anonymous_class_inherited_member observed=not_found
  }
  int named() {
    Base r = new Base();
    return r.save(); // @goto anonymous_class_override_base=save @not-ref anonymous_class_override_other
  }
}
