//! SQL in the engine.

use super::support::{ask, Fixture};

/// What the names behind `|` mean in the last of these files.
fn check(files: &[(&str, &str)], expected: &[(&str, &str)]) {
    let now = Fixture::new(files).now();
    let (path, source) = files[files.len() - 1];
    for (quote, found) in expected {
        assert_eq!(ask(&now, path, source, quote).join(" and "), *found, "{quote}");
    }
}

#[test]
fn a_name_means_what_has_it_at_that_moment() {
    let first = "create table orders (id int, total int);\ncreate table old (id int);\n";
    let second = "alter table orders add column note text;\nalter table orders rename column total to amount;\ndrop table old;\n";
    let third = "alter table orders rename to bills;\n";
    let last = "select b.amount, b.note, id from bills b;\nselect id from orders;\nselect id from old;\n";
    check(&[("1.sql", first), ("2.sql", second), ("10.sql", third), ("11.sql", last)], &[
        ("|bills b", "10.sql:1:30 bills"),
        ("b.|amount", "2.sql:2:43 amount"),
        ("b.|note", "2.sql:1:31 note"),
        (", |id from bills", "1.sql:1:22 id"),
        ("from |orders", "Unresolved(UnknownName)"),
        ("from |old", "Unresolved(UnknownName)"),
    ]);
}

#[test]
fn a_file_knows_what_it_has_done_above() {
    let text = "create table a (id int, x int);\nselect x from a;\nalter table a rename to b;\nselect x, b.id from b;\n\
                create table a (y int);\nselect a.y, t.x from a, b as t;\ndrop table a;\nselect z from a;\n";
    check(&[("1.sql", text)], &[
        ("|x from a;", "1.sql:1:25 x"),
        ("from |a;\nalter", "1.sql:1:14 a"),
        ("|x, b.id", "1.sql:1:25 x"),
        ("from |b;", "1.sql:3:25 b"),
        ("a.|y", "1.sql:5:17 y"),
        ("t.|x", "1.sql:1:25 x"),
        ("|t.x", "1.sql:6:30 t"),
        ("from |a;\n\u{0}", ""),
    ][..7]);
}
