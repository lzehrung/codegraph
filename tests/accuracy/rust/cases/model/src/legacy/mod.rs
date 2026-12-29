pub fn /*#legacy*/legacy() -> i32 {
    let /*#local*/value = 2;
    { let /*#shadow*/value = /*@local*/value + 1; assert_eq!(/*@shadow*/value, 3); }
    /*@local*/value
}
