use truth_model::{self as model, /*@inside*/inside};
pub fn /*#application*/application() -> i32 {
    model::Item::/*@make*/make(7)./*@score*/score() + model::/*@alternate*/alternate() + /*@inside*/inside()
}
