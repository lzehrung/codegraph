pub fn increment(x: i32) -> i32 { // @def input=x
    let x = // @def incremented=x
        x + 1; // @goto input @not-ref incremented
    x // @goto incremented @not-ref input
}

pub fn trim(s: &str) -> &str { // @def text=s
    let s = // @def trimmed=s
        s.trim().trim_start(); // @goto text @not-ref trimmed
    s // @goto trimmed
}

pub fn fallback(x: Option<i32>) -> i32 { // @def option=x
    let Some(x) = // @def value=x
        x else { // @goto option @not-ref value
        return x.unwrap_or(0); // @goto option @not-ref value
    };
    x // @goto value @not-ref option
}

pub fn nested(x: i32) -> i32 { // @def initial=x
    let x = { // @def enclosing=x
        let x = // @def inner=x
            x + 1; // @goto initial @not-ref enclosing @not-ref inner
        x + 1 // @goto inner
    };
    x // @goto enclosing
}

pub fn singleton(value: i32) -> Vec<i32> { // @def element=value
    let value = // @def vector=value
        vec![value]; // @goto element @not-ref vector
    value // @goto vector
}

pub struct P {
    pub x: i32,
}

pub fn from_shorthand(x: i32) -> P { // @def shorthand_input=x
    let x = // @def shorthand_record=x
        P { x }; // @goto shorthand_input @not-ref shorthand_record
    x
}

pub fn from_pattern(x: i32) -> i32 { // @def pattern_input=x
    let P { x } = // @def pattern_field=x
        P { x }; // @goto pattern_input @not-ref pattern_field
    x // @goto pattern_field @not-ref pattern_input
}

pub fn sum_range(x: i32) -> i32 { // @def range_end=x
    let mut sum = 0;
    for x in // @def iteration=x
        0..x { // @goto range_end @not-ref iteration
        sum += x; // @goto iteration @not-ref range_end
    }
    sum + x // @goto range_end @not-ref iteration
}
