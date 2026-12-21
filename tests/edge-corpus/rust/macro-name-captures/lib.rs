pub fn captured(dest: &str) -> String { // @def captured=dest @coverage captured partial
    format!("{dest}")
}

pub fn labeled(dest: &str) { // @def labeled=dest @coverage labeled partial
    event!(dest = 1); // @ref labeled
}

pub fn control(dest: &str) -> usize { // @def control=dest @coverage control complete
    dest.len() // @ref control @goto control
}

static mut TOTAL: i32 = 0; // @def total=TOTAL @coverage total complete

pub fn mutate() {
    assert!(unsafe { TOTAL = 1 }); // @ref total
}
