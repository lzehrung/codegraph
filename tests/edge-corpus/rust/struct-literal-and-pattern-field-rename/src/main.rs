mod repo;
use repo::Repo;
fn run() -> i32 {
    let r = Repo { count: 1 }; // @ref struct_literal_and_pattern_field_rename
    let Repo { count } = r;
    r.count + count
}
fn main() {}
