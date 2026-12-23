mod other;
mod repo;
use repo::Repo;
struct Main { repo: Repo }
impl Main {
    fn b(&self) -> i32 { self.repo.save(1) } // @goto owner_save
    fn a(p: &Repo) -> i32 { p.save(1) } // @goto owner_save
    fn d() -> i32 { let l: Repo = get(); l.save(1) } // @goto owner_save
    fn e() -> i32 { let l = Repo::new(); l.save(1) } // @goto owner_save
    fn e2() -> i32 { let l = Repo { count: 1 }; l.save(1) } // @goto owner_save
    fn f() -> Repo { Repo::new() } // @goto owner_new
    fn g(p: &Repo) -> i32 { p.count } // @goto owner_count
    fn n(m: &Main) -> i32 { m.repo.save(1) } // @goto owner_save
}
fn get() -> Repo { Repo::new() }
fn main() {}
