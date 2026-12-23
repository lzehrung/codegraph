mod repo;
mod decoy;
struct Middle { repo: repo::Repo }
struct Holder { middle: Middle }
impl Holder {
    fn own(&self) -> i32 { self.middle.repo.save() } // @goto two_hop_save @not-ref two_hop_decoy
}
fn other(h: &Holder) -> i32 { h.middle.repo.save() } // @goto two_hop_save @not-ref two_hop_decoy
