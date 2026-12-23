pub struct Repo;
impl Repo { // @rename deref_omits_member_false_complete unsafe @known-gap wrong_deref_omits_member_false_complete observed=safe
    pub fn save(&self) -> i32 { 1 } // @def deref_omits_member_false_complete=save @coverage deref_omits_member_false_complete partial @known-gap wrong_deref_omits_member_false_complete_coverage observed=complete
}

pub struct Decoy;
impl Decoy { pub fn save(&self) -> i32 { 2 } } // @def deref_omits_member_false_complete_decoy=save
