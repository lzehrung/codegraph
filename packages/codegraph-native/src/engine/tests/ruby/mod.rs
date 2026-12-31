//! Ruby in the engine.

use super::support::{ask, Fixture};

#[test]
fn a_name_without_a_rule_is_open_and_leads_nowhere() {
    let main = "class Box\n  def size = 1\n  def twice = size * 2\nend\nputs Box.new.size, Box.new.send(:size), %i[size]\n";
    let now = Fixture::new(&[("box.rb", main)]).now();
    for name in ["twice = |size", "|Box.new", "new.|size", "send(:|size", "%i[|size"] {
        let found = ask(&now, "box.rb", main, name);
        assert!(matches!(&found[..], [only] if only.starts_with("Unresolved(")), "{name}: {found:?}");
    }
}
