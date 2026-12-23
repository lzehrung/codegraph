pub struct Repo; // @def inner_alias_repo=Repo
impl Repo { pub fn save(&self) -> i32 { 2 } } // @def inner_alias_save=save @rename inner_alias_save safe
