using Store;
namespace App;
public class Main : Base {
  private readonly Repo repo;
  public Repo Prop { get; set; }
  int A(Repo p) => p.Save(1); // @goto owner_Save
  int B() => this.repo.Save(1); // @goto owner_Save
  int C() => repo.Save(1); // @goto owner_Save
  int D() { Repo l = Get(); return l.Save(1); } // @goto owner_Save
  int E() { var l = new Repo(); return l.Save(1); } // @goto owner_Save
  int F() => Repo.Make(); // @goto owner_Make
  int G(Repo p) => p.Count; // @goto owner_Count
  int H() => inherited.Save(1); // @goto owner_Save @known-gap missing_cross_inherited_field observed=not_found
  int I(Repo[] rs) { foreach (Repo q in rs) q.Save(1); return 0; } // @goto owner_Save @known-gap missing_cross_loop observed=not_found
  int J() => Prop.Save(1); // @goto owner_Save
  Repo Get() => null;
}
public class Prim(Repo repo) {
  int K() => repo.Save(1); // @goto owner_Save
}
