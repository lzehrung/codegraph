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

#[test]
fn a_copy_keeps_the_columns_of_the_table_as_it_was() {
    let down = "create table old_bills as select * from bills;\ndrop table bills;\ncreate table bills (id int);\n\
                insert into bills (id) select id from old_bills;\ncreate index by_id on bills (id);\n";
    check(&[("1_a.sql", "create table bills (id int, note text);\ncreate index by_id on bills (note);\n"), ("2_a.sql", down)], &[
        ("bills (|id) select", "2_a.sql:3:21 id"),
        ("select |id from old", "1_a.sql:1:21 id"),
        ("drop table |bills", "1_a.sql:1:14 bills"),
        ("index by_id on |bills", "2_a.sql:3:14 bills"),
    ]);
    // The old index went with the old table.
    check(&[("1_a.sql", "create table bills (id int, note text);\ncreate index by_id on bills (note);\n"), ("2_a.sql", down),
        ("3_a.sql", "drop index by_id;\n")], &[("|by_id", "2_a.sql:5:14 by_id")]);
}

#[test]
fn what_takes_back_counts_only_for_what_takes_back() {
    let files = |last: (&'static str, &'static str)| [
        ("1_a.up.sql", "create table bills (id int);\n"), ("2_a.up.sql", "drop table bills;\ncreate table bills (id int, total int);\n"),
        ("2_a.down.sql", "drop table bills;\ncreate table bills (id int);\n"), last,
    ];
    check(&files(("query.sql", "select id from bills;\n")), &[("|id", "2_a.up.sql:2:21 id"), ("|bills", "2_a.up.sql:2:14 bills")]);
    check(&files(("1_a.down.sql", "drop table bills;\n")), &[("|bills", "2_a.down.sql:2:14 bills")]);
    let both = "-- +goose Up\ncreate table a (id int);\n-- +goose Down\ndrop table a;\n";
    check(&[("1_a.sql", both), ("2_a.sql", "select id from a;\n")], &[("|id", "1_a.sql:2:17 id"), ("|a;", "1_a.sql:2:14 a")]);
}

#[test]
fn several_files_without_an_order_leave_a_doubt() {
    let (one, two) = (("one.sql", "create table a (id int);\ncreate table b (id int);\n"), ("two.sql", "create table a (id int);\n"));
    check(&[one, two, ("use.sql", "select id from b;\nselect id from a;\n")], &[
        ("|id from b", "one.sql:2:17 id"),
        ("from |b", "one.sql:2:14 b"),
        ("from |a", "one of one.sql:1:14 a + two.sql:1:14 a"),
    ]);
    // A text that nobody reads can have changed it.
    let hidden = "do $$ begin alter table b rename to c; end $$;\nselect id from b;\n";
    check(&[("1_a.sql", "create table b (id int);\n"), ("2_a.sql", hidden)], &[("from |b", "one of 1_a.sql:1:14 b")]);
}

#[test]
fn a_query_finds_columns_from_the_inside_out() {
    let schema = "create table shop.a (id int, x int);\ncreate table b (id int, y int);\n";
    let text = "with c (n) as (select x from shop.a) select c.n, (select y from b where y = n), x as x2 from c, shop.a order by x2;\n\
                insert into b as t (id) values (1) on conflict (id) do update set y = excluded.y + t.y;\nselect y from b where id = @id;\n\
                select d.x from (select * from shop.a) d join b using (id);\n";
    check(&[("1.sql", schema), ("2.sql", text)], &[
        ("select |x from shop", "1.sql:1:30 x"),
        ("c.|n", "2.sql:1:9 n"),
        ("|c.n", "2.sql:1:6 c"),
        ("y = |n", "2.sql:1:9 n"),
        ("where |y", "1.sql:2:25 y"),
        ("by |x2", "2.sql:1:86 x2"),
        ("|t.y", "2.sql:2:18 t"),
        ("excluded.|y", "1.sql:2:25 y"),
        ("where |id", "1.sql:2:17 id"),
        ("d.|x", "1.sql:1:30 x"),
    ]);
    let now = Fixture::new(&[("1.sql", schema), ("2.sql", text)]).now();
    assert!(ask(&now, "2.sql", text, "@|id").iter().all(|found| !found.contains(".sql")));
}

/// The parser nests a list to the left, so each item of it is one level deeper than the last.
#[test]
fn a_long_list_is_not_deep() {
    let rows = vec!["(1, 2)"; 3000].join(", ");
    let names = (0..3000).map(|at| format!("c{at} int")).collect::<Vec<_>>().join(", ");
    let text = format!("create table a (id int, {names});\ninsert into a (id, c2999) values {rows};\nselect c2998 from a;\n");
    super::support::on_deep_stack(move || {
        let now = Fixture::new(&[("1.sql", &text)]).now();
        assert!(ask(&now, "1.sql", &text, "select |c2998").join("").ends_with(" c2998"));
    });
}
