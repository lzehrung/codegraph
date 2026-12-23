pub const Other = struct {
    count: i32 = 1, // @def decoy_count=count
    pub fn save(self: *Other, x: i32) i32 { _ = self; return -x; } // @def decoy_save=save
    pub fn make() i32 { return -1; } // @def decoy_make=make
};
