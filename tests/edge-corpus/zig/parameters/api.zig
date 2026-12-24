pub const Ops = struct {
    count: i32,
    pub fn run(self: @This()) i32 { // @def method=run @coverage method complete @def self @coverage self complete
        return self.count; // @goto self @ref self @rename self safe
    }
};

pub const Decoy = struct {
    pub fn run(_: @This()) i32 { // @def decoy=run
        return 0;
    }
};
