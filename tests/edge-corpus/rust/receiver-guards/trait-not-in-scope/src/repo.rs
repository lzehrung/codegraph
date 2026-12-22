pub trait TA {
    fn save(&self) -> i32 { 1 } // @def trait_not_in_scope_forbidden1=save
}
pub struct Repo;
impl TA for Repo {}
