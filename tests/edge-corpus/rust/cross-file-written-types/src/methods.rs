use crate::data::Repo;
impl Repo {
    pub fn new() -> Self { Self { count: 1 } } // @def repo_new=new
}
impl crate::data::Repo {
    pub fn save(&self) -> i32 { self.count } // @def repo_save=save @ref repo_count
}
