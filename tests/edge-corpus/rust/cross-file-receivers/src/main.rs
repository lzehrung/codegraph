mod other;
mod repo;
use repo::Repo;
struct Main { repo: Repo }
impl Main {
    fn b(&self) -> i32 { self.repo.save(1) } // @goto owner_save @known-gap missing_cross_this_field observed=not_found
    fn a(p: &Repo) -> i32 { p.save(1) } // @goto owner_save
    fn d() -> i32 { let l: Repo = get(); l.save(1) } // @goto owner_save
    fn e() -> i32 { let l = Repo::new(); l.save(1) } // @goto owner_save @known-gap missing_cross_ctor_local observed=not_found
    fn e2() -> i32 { let l = Repo { count: 1 }; l.save(1) } // @goto owner_save
    fn f() -> Repo { Repo::new() } // @goto owner_new
    fn g(p: &Repo) -> i32 { p.count } // @goto owner_count @known-gap missing_cross_field_read observed=not_found
    fn n(m: &Main) -> i32 { m.repo.save(1) } // @goto owner_save @known-gap missing_cross_param_field observed=not_found
}
fn get() -> Repo { Repo::new() }
fn main() {}
