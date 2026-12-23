pub struct Repo; // @def outer_alias_repo=Repo
impl Repo { pub fn save(&self) -> i32 { 1 } } // @def outer_alias_save=save @rename outer_alias_save safe
