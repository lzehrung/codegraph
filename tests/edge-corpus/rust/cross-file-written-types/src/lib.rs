mod data; // @def data_module=data
mod methods;
use crate::data::Repo as Entry;
struct Holder { repo: Entry } // @def holder_repo=repo
impl Holder {
    fn read(&self) -> i32 { self.repo.load() } // @ref holder_repo @goto repo_load
    fn repo(&self) -> i32 { 0 } // @def repo_method=repo
    fn invoke(&self) -> i32 { self.repo() } // @goto repo_method
}
mod unrelated {
    pub struct Entry { pub count: i32 }
    impl Entry { pub fn save(&self) -> i32 { 0 } } // @def unrelated_save=save
    impl Entry { pub fn load(&self) -> i32 { 0 } } // @def unrelated_load=load
}
fn local(r: &'static mut data::Repo, h: &Holder) -> i32 {
    let output = Entry::new(); // @goto repo_new @known-gap missing_impl_in_other_file observed=not_found
    let first = output.save();
    let second = r.save(); // @goto repo_save @known-gap missing_impl_in_other_file observed=not_found
    let third = h.repo.load(); // @ref holder_repo @goto repo_load
    let fourth = h.repo.count; // @goto repo_count
    {
        use crate::unrelated::Entry as Entry;
        let output: Entry = Entry { count: 0 }; // @not-ref repo_count
        output.save(); // @goto unrelated_save @not-ref repo_save
    }
    first + second + third + fourth
}
fn opaque(p: Box<data::Repo>) -> i32 {
    p.save() // @goto not_found=save
}
fn pattern(value: data::Repo) -> i32 {
    let data::Repo { count: total } = value; // @ref repo_count
    total
}
fn shorthand(count: i32) -> i32 {
    let value = data::Repo { count };
    value.count // @goto repo_count
}

mod grouped {
    use super::{data::Repo as Entry, Holder};
    fn read(p: &Entry, h: &Holder) -> i32 {
        let a = p.load(); // @goto repo_load @not-ref unrelated_load
        a + h.repo.count // @goto repo_count @ref holder_repo
    }
}

mod specialized {
    use super::data::Repo;
    struct Other;
    struct Wrap<T>(T);
    impl Wrap<Other> {
        fn save(&self) -> i32 { 0 } // @def specialized_save=save @goto specialized_save=save @not-ref unrelated_save
    }
    impl std::ops::Deref for Wrap<Repo> {
        type Target = Repo;
        fn deref(&self) -> &Repo { &self.0 }
    }
    struct Holder { inner: Wrap<Repo> }
    fn through_field(p: &Holder) -> i32 {
        p.inner.save() // @goto not_found=save @not-ref specialized_save
    }
    fn from_call() -> i32 {
        fn wrap() -> Wrap<Repo> { Wrap(Repo { count: 0 }) }
        let p = wrap();
        p.save() // @goto not_found=save @not-ref specialized_save
    }
    fn annotated(p: &Wrap<Repo>) -> i32 {
        p.save() // @goto not_found=save @not-ref specialized_save
    }
}

mod globbed {
    use super::*;
    fn run(h: &Holder) -> i32 {
        let e = Entry::empty(); // @goto repo_empty
        e.load() + h.repo.count // @goto repo_load @not-ref unrelated_load @ref holder_repo
    }
}

mod listed {
    use crate::{data::{self}};
    fn run(p: &data::Repo) -> i32 { p.load() } // @goto repo_load @goto data_module=data @ref data_module
    fn helper() -> i32 { 1 } // @def listed_helper=helper
    struct Local;
    impl Local {
        fn call(&self) -> i32 { self::helper() } // @goto listed_helper
    }
}

mod shadowed {
    use super::*;
    struct Entry;
    impl Entry { fn save(&self) -> i32 { 0 } } // @def shadowed_save=save @goto shadowed_save=save @not-ref unrelated_save
    fn run(e: &Entry) -> i32 { e.save() } // @goto shadowed_save @not-ref repo_save
}
