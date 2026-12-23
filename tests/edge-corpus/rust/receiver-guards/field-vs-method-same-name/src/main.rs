mod repo;
use repo::Repo;
struct Main { repo: Repo } // @def field_vs_method_same_name=repo
impl Main {
    fn repo(&self) -> i32 { 2 } // @def field_vs_method_same_name_forbidden1=repo
    fn run(&self) -> i32 { self.repo.save() } // @goto field_vs_method_same_name @known-gap wrong_field_vs_method_same_name observed=field_vs_method_same_name_forbidden1
}
fn main() {}

impl Main {
    fn read_again(&self) -> i32 { self.repo.save() } // @not-ref field_vs_method_same_name_forbidden1
}
