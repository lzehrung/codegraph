package app;
import a.Repo;
import java.util.List;
class Main {
  b.Repo r; Repo[] arr; List<Repo> list; static Repo st;
  void q() { r.save(); } // @goto b @known-gap missing_scope_q observed=not_found
  void ai() { arr[0].save(); } // @goto a @known-gap missing_scope_ai observed=not_found
  void sh(Repo r) { r.save(); } // @goto a
  void lam() { list.forEach(r -> r.save()); } // @goto not_found=save
  void vr() { var v = new b.Repo(); v.save(); } // @goto b @known-gap missing_scope_vr observed=not_found
  void st() { Main.st.save(); } // @goto a
  void inst(Object o) {
    if (o instanceof b.Repo r) { r.save(); } // @goto b @known-gap missing_scope_pattern_inside observed=not_found
    r.save(); // @goto b @known-gap missing_scope_pattern_outside observed=not_found
  }
  void sw() { for (b.Repo x : new b.Repo[0]) { x.save(); } } // @goto b @known-gap missing_scope_sw observed=not_found
  void anon() { new Object() { Repo r; void z() { r.save(); } }; } // @goto a @known-gap missing_scope_anon observed=not_found
}
