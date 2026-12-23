mod repo;
use repo::Repo;
use std::ops::Deref;
struct Wrap(Repo);
impl Deref for Wrap {
    type Target = Repo;
    fn deref(&self) -> &Repo { &self.0 }
}
fn run(w: &Wrap) -> i32 {
    w.save() // @ref deref_omits_member_false_complete @known-gap missing_deref_omits_member_false_complete_ref observed=none
}
fn main() {}
