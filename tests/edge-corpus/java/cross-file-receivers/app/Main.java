package app;
import store.Repo;
public class Main extends Base {
  private final Repo repo;
  Main(Repo r) { this.repo = r; }
  int a(Repo p) { return p.save(1); } // @goto owner_save
  int b() { return this.repo.save(1); } // @goto owner_save
  int c() { return repo.save(1); } // @goto owner_save
  int d() { Repo l = make(); return l.save(1); } // @goto owner_save
  int e() { var l = new Repo(); return l.save(1); } // @goto owner_save
  int f() { return Repo.make(); } // @goto owner_make
  int g(Repo p) { return p.count; } // @goto owner_count
  int h() { return inherited.save(1); } // @goto owner_save
  int i(java.util.List<Repo> rs) { for (Repo q : rs) q.save(1); return 0; } // @goto owner_save
  Repo make() { return null; }
}
