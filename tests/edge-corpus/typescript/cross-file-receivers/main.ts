import { Repo, type Line } from "./repo";
class Base { inherited: Repo = new Repo(); }
export class Main extends Base {
  private field: Repo;
  constructor(private repo: Repo) { super(); this.field = repo; }
  a(p: Repo) { return p.save(1); } // @goto owner_save
  b() { return this.field.save(1); } // @goto owner_save
  b2() { return this.repo.save(1); } // @goto owner_save @known-gap missing_cross_ctor_prop observed=not_found
  d() { const l: Repo = get(); return l.save(1); } // @goto owner_save
  e() { const l = new Repo(); return l.save(1); } // @goto owner_save
  f() { return Repo.make(); } // @goto owner_make
  g(p: Repo) { return p.count; } // @goto owner_count
  h() { return this.inherited.save(1); } // @goto owner_save
  i(l: Line) { return l.sku; } // @goto owner_sku @known-gap missing_cross_interface_prop observed=not_found
}
function get(): Repo { return new Repo(); }
