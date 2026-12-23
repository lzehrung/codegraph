pub struct Repo;
impl Repo {
    pub fn save(&self) -> i32 { 1 } // @def nested_mod_shadows_import=save
}
