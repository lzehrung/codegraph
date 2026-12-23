mod a;
mod b;
use a::Repo as Entry;
fn outer(r: &Entry) -> i32 { r.save() } // @goto outer_alias_save
mod nested {
    use crate::b::Repo as Entry;
    fn inner(r: &Entry) -> i32 { // @goto inner_alias_repo=Entry @known-gap wrong_rust_nested_type_alias observed=outer_alias_repo
        r.save() // @goto inner_alias_save @not-ref outer_alias_save
    }
}
