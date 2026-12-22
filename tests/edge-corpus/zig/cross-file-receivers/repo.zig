pub const Repo = struct {
    count: i32 = 0, // @def owner_count=count
    pub fn save(self: *Repo, x: i32) i32 { self.count += x; return x; } // @def owner_save=save
    pub fn make() i32 { return 1; } // @def owner_make=make
};
