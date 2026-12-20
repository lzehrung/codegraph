fn hit() {} // @def function=hit

fn owner() {
    let callback: fn(fn()) = |hit| { // @def closure=hit
        hit(); // @goto closure @ref closure @not-ref function
    };
    callback(|| {});
    hit(); // @goto function @ref function
}

fn patterns() {
    let callback = |(hit, _): (fn(), i32)| { // @def pattern=hit
        let nested = || {
            hit(); // @goto pattern @not-ref function
        };
        nested();
    };
    callback((|| {}, 0));
}

struct Action { value: i32 } // @def actionType=Action

fn type_positions() {
    let callback = |Action: Action| -> Action {
        let result: Action = // @goto actionType @ref actionType
            Action; // @not-ref actionType
        result
    };
    callback(Action { value: 1 });
}

fn modifiers() {
    let _ = move |hit: fn()| { // @def moved=hit
        hit(); // @goto moved @not-ref function
    };
    let _ = |&hit: &fn()| { // @def borrowed=hit
        hit(); // @goto borrowed @not-ref function
    };
    let _ = |mut hit: fn()| { // @def mutable=hit
        hit(); // @goto mutable @not-ref function
        hit = || {};
        hit();
    };
    hit(); // @goto function
}
