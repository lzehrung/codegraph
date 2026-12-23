pub struct Repo {
    pub count: i32, // @def repo_count=count
}
impl Repo {
    pub fn empty() -> Self { Repo { count: 0 } } // @def repo_empty=empty
    pub fn load(&self) -> i32 { self.count } // @def repo_load=load @ref repo_count
}
