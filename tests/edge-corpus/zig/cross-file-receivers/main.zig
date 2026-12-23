const mod = @import("repo.zig");
const Repo = @import("repo.zig").Repo;
const Main = struct {
    repo: Repo,
    fn b(self: *Main) i32 { return self.repo.save(1); } // @goto owner_save @known-gap missing_cross_this_field observed=not_found
};
fn a(p: *Repo) i32 { return p.save(1); } // @goto owner_save
fn d() i32 { var l: Repo = undefined; return l.save(1); } // @goto owner_save
fn e() i32 { var l = Repo{}; return l.save(1); } // @goto owner_save
fn f() i32 { return Repo.make(); } // @goto owner_make
fn f2() i32 { return mod.Repo.make(); } // @goto owner_make
fn g(p: *Repo) i32 { return p.count; } // @goto owner_count @known-gap missing_cross_field_read observed=not_found
