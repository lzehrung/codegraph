pub struct A;
impl A {
    pub fn save(&self) -> i32 { 1 } // @def shadowed_let_rebind_forbidden1=save
}
