// An incomplete edit can hide a use even when the declaration is still parsed.
fn recovered(
    recoveryInput: i32, // @def recoveryInput @coverage recoveryInput partial @rename recoveryInput unsafe
) i32 {
    return recoveryInput + ;
}
