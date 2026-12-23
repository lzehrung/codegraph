mod repo;
use repo::Repo;
fn run() -> i32 {
    let r = Repo { count: 1 }; // @ref explicit_count
    let Repo { count: total } = r; // @ref explicit_count
    r.count + total // @ref explicit_count
}
