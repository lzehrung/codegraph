pub struct Repo { pub count: i32 } // @def owner_count=count
impl Repo {
    pub fn new() -> Self { Repo { count: 0 } } // @def owner_new=new
    pub fn save(&self, x: i32) -> i32 { x } // @def owner_save=save
}
