use crate::flat::{/*@record*/Record, /*@pair*/Pair};
use std::{ops::Deref, rc::Rc};

pub const /*#constant*/FIXED: i32 = 4;
pub static /*#static*/BASE: i32 = /*@constant*/FIXED;

pub trait /*#trait*/Read {
    type /*#associated*/Output;
    fn /*#default*/read(&self) -> i32 { /*@static*/BASE }
}
impl /*@trait*/Read for Record {
    type Output = i32;
}
pub trait Defaults {
    const /*#assocConst*/ITEM: i32;
}
impl Defaults for Record {
    const /*#assocImpl*/ITEM: i32 = /*@static*/BASE;
}
fn associated() -> i32 { <Record as Defaults>::/*@assocImpl*/ITEM }
fn generic_associated<T: Defaults>() -> i32 { T::/*@assocConst*/ITEM }
impl Record {
    pub fn /*#score*/score(&self) -> i32 { self./*@field*/amount }
}
struct Wrapper(Record);
impl Deref for Wrapper {
    type Target = Record;
    fn deref(&self) -> &Record { &self.0 }
}
fn holder</*#life*/'unused>(value: &/*@life*/'unused Record) -> &/*@life*/'unused Record { value }
fn method(value: &Record) -> i32 {
    let boxed = Box::new(*value);
    let counted = Rc::new(*value);
    let wrapped = Wrapper(*value);
    holder(value)./*@score*/score() + boxed./*@score*/score() + counted./*@score*/score() + wrapped./*@score*/score()
}
fn opaque() -> impl /*@trait*/Read<Output = i32> { Record::make(1) }
fn generic<R>(value: &R) -> i32 where R: /*@trait*/Read</*@associated*/Output = i32> { value./*@default*/read() }
fn object(value: &dyn /*@trait*/Read<Output = i32>) -> i32 { value./*@default*/read() }

macro_rules! /*#choose*/choose { ($value:expr) => { Some($value) }; }
fn many(input: Option<Record>) -> Result<i32, ()> {
    let selected = input.map(|item| item./*@score*/score()).ok_or(())?;
    let pair = /*@pair*/Pair(selected);
    let data = /*@choose*/choose!(pair.0).into_iter().map(|/*#closure*/n| /*@closure*/n + selected);
    Ok(data.sum())
}

fn labels() {
    /*#label*/'outer: for _ in 0..1 { loop { break /*@label*/'outer; } }
}
fn /*#raw*/r#type() -> &'static str { "truth" }
async fn /*#asynchronous*/asynchronous() -> i32 { 2 }
async fn suspend() -> i32 { /*@asynchronous*/asynchronous().await + /*@raw*/r#type().len() as i32 }

struct Total(i32);
impl std::ops::Add for Total {
    type Output = Self;
    fn /*#addition*/add(self, rhs: Self) -> Self { Self(self.0 + rhs.0) }
}
fn operator() -> i32 { (Total(1) /*@addition*/+ Total(2)).0 }

/// Navigate to [score](Record::score).
fn docs() {}
