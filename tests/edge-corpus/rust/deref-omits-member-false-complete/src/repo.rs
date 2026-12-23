pub struct Repo;
impl Repo { // @rename deref_omits_member_false_complete unsafe
    pub fn save(&self) -> i32 { 1 } // @def deref_omits_member_false_complete=save @coverage deref_omits_member_false_complete partial
}

pub struct Decoy;
impl Decoy { pub fn save(&self) -> i32 { 2 } } // @def deref_omits_member_false_complete_decoy=save
