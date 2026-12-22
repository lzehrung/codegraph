pub struct Other { pub count: i32 } // @def decoy_count=count
impl Other {
    pub fn new() -> Self { Other { count: 1 } } // @def decoy_new=new
    pub fn save(&self, x: i32) -> i32 { -x } // @def decoy_save=save
}
