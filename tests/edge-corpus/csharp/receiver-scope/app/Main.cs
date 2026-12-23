using a;
using System.Collections.Generic;
using Other = b.Repo;
namespace app {
  class Main {
    b.Repo r; Repo[] arr; List<Repo> list; Other o; dynamic dyn;
    void Q() { r.Save(); } // @goto b @known-gap missing_scope_q observed=not_found
    void Al() { o.Save(); } // @goto b
    void Ai() { arr[0].Save(); } // @goto a @known-gap missing_scope_ai observed=not_found
    void Dy() { dyn.Save(); } // @goto not_found=Save
    void Sh(Repo r) { r.Save(); } // @goto a
    void Lam() { list.ForEach(r => r.Save()); } // @goto not_found=Save
    void Vr() { var v = new b.Repo(); v.Save(); } // @goto b @known-gap missing_scope_vr observed=not_found
    void Pat(object z) { if (z is b.Repo k) { k.Save(); } } // @goto b @known-gap missing_scope_pat observed=not_found
    void Out(out Repo w) { w = new Repo(); w.Save(); } // @goto a
    void Fe() { foreach (var e in list) { e.Save(); } } // @goto not_found=Save
    void Fe2() { foreach (Other e in new Other[0]) { e.Save(); } } // @goto b @known-gap missing_scope_fe2 observed=not_found
  }
}
