use super::{/*@record*/Record, /*@choice*/Choice};
pub fn /*#deep*/deep() -> i32 {
    let value = Choice::/*@variant*/Full(Record::/*@make*/make(5));
    if let Choice::Full(Record { /*@field*/amount: /*#binding*/value }) = value && /*@binding*/value > 0 {
        /*@binding*/value
    } else { 0 }
}
