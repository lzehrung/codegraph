mod a;
mod b;
use a::Repo as Entry;
fn outer(r: &Entry) -> i32 { r.save() } // @goto outer_alias_save
mod nested {
    use crate::b::Repo as Entry;
    fn inner(r: &Entry) -> i32 { // @goto inner_alias_repo=Entry
        r.save() // @goto inner_alias_save @not-ref outer_alias_save
    }
}
