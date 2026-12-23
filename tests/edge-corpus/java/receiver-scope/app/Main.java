package app;
import a.Repo;
import java.util.List;
class Main {
  b.Repo r; Repo[] arr; List<Repo> list; static Repo st;
  void q() { r.save(); } // @goto b
  void ai() { arr[0].save(); } // @goto a @known-gap missing_scope_ai observed=not_found
  void sh(Repo r) { r.save(); } // @goto a
  void lam() { list.forEach(r -> r.save()); } // @goto not_found=save
  void vr() { var v = new b.Repo(); v.save(); } // @goto b
  void st() { Main.st.save(); } // @goto a
  void inst(Object o) {
    if (o instanceof b.Repo r) { r.save(); } // @goto b
    r.save(); // @goto b
  }
  void sw() { for (b.Repo x : new b.Repo[0]) { x.save(); } } // @goto b
  void anon() { new Object() { Repo r; void z() { r.save(); } }; } // @goto a
}
