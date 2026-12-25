use super::support::{ask, everything, Fixture};

const MODULE: &str = "module example.com/app\n\ngo 1.22\n";

#[test]
fn resolves_locals_packages_and_members() {
    let store = "package store\n\ntype Item struct{ Name string }\n\ntype base struct{}\n\nfunc (b *base) Close() error { return nil }\n\ntype Store struct {\n\t*base\n\titems map[string]*Item\n}\n\nfunc New() (*Store, error) { return &Store{items: map[string]*Item{}}, nil }\n\nfunc (s *Store) Get(key string) *Item { return s.items[key] }\n";
    let main = "package main\n\nimport \"example.com/app/store\"\n\nfunc compute(n int) int { return n }\n\nfunc main() {\n\tcompute := compute(1)\n\t_ = compute\n\ts, err := store.New()\n\tif err != nil {\n\t\tpanic(err.Error())\n\t}\n\tdefer s.Close()\n\tprintln(s.Get(\"a\").Name)\n}\n";
    let fixture = Fixture::new(&[("go.mod", MODULE), ("main.go", main), ("store/store.go", store)]);
    let now = fixture.now();
    let at = |quote: &str| ask(&now, "main.go", main, quote);
    assert_eq!(at("compute := |compute(1)"), ["main.go:5:6 compute"]);
    assert_eq!(at("_ = |compute"), ["main.go:8:2 compute"]);
    assert_eq!(at("|store.New"), ["package"]);
    assert_eq!(at("store.|New"), ["store/store.go:14:6 New"]);
    assert_eq!(at("s.|Close"), ["store/store.go:7:16 Close"]);
    assert_eq!(at("s.|Get"), ["store/store.go:16:17 Get"]);
    assert_eq!(at(").|Name"), ["store/store.go:3:19 Name"]);
    assert_eq!(at("err.|Error"), ["External"]);
    assert_eq!(ask(&now, "store/store.go", store, "&Store{|items"), ["store/store.go:11:2 items"]);
    assert_eq!(ask(&now, "store/store.go", store, "*|base\n"), ["store/store.go:5:6 base", "store/store.go:10:3 base"]);
    let open: Vec<_> =
        everything(&now).into_iter().filter(|line| line.contains("Unresolved") || line.contains("Ambiguous")).collect();
    assert_eq!(open, Vec::<String>::new());
}
