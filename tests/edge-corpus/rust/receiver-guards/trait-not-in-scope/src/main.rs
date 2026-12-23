mod repo;
use repo::Repo;
trait TB {
    fn save(&self) -> i32 { 2 } // @def trait_not_in_scope=save
}
impl TB for Repo {}
fn run(r: &Repo) -> i32 {
    r.save() // @goto trait_not_in_scope @known-gap missing_trait_not_in_scope observed=not_found
}
fn main() {}
