mod decoy;
mod model;

pub fn execute(record: &model::Record) -> i32 {
    record.read()
}
