mod repo;
use repo::Repo;
fn run() -> i32 {
    let r = Repo { count: 1 }; // @ref struct_literal_and_pattern_field_rename @known-gap missing_struct_literal_and_pattern_field_rename_ref observed=none
    let Repo { count } = r;
    r.count + count
}
fn main() {}
