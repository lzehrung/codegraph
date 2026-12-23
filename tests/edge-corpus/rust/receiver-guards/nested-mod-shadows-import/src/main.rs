mod a;
use a::Repo;
fn run(p: &Repo) -> i32 { p.save() } // @goto nested_mod_shadows_import @known-gap wrong_nested_mod_shadows_import observed=nested_mod_shadows_import_decoy
mod other {
    pub struct Repo;
    impl Repo {
        pub fn save(&self) -> i32 { 2 } // @def nested_mod_shadows_import_decoy=save
    }
}
fn main() {}
