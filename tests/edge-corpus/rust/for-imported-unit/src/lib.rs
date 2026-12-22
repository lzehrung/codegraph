mod units;

pub fn named(items: Vec<units::Unit>) {
    use crate::units::Unit;
    for Unit in items { // @not-ref unit
        let _value = Unit; // @not-ref unit
    }
}

pub fn glob(items: Vec<units::Unit>) {
    use crate::units::*;
    for Unit in items { // @not-ref unit
        let _value = Unit; // @not-ref unit
    }
}
