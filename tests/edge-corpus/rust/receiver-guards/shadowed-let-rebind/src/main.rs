mod repo;
use repo::A;
fn make_other() -> i32 { 0 }
fn run(p: A) -> i32 {
    let p = make_other();
    // `let p = make_other()` shadows parameter `p: A` with `i32`; `p.save()` must never resolve to `A::save`.
    p.save() // @goto not_found=save
}
fn main() {}
