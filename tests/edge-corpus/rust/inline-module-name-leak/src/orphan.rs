fn private_parent() {} // @def child_private_parent=private_parent
fn run() { super::private_parent(); } // @goto private_parent @not-ref child_private_parent
fn again() { super::private_parent(); } // @ref private_parent @known-gap missing_rust_path_use_false_complete observed=none
