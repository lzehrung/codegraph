//! Lists of SQL names: what is a use, and what keeps a list from being complete.

use std::collections::BTreeSet;

use super::support::{ask, declared_in, uses_of, Fixture};
use crate::engine::answers::{rename_references, Purpose};

fn check(files: &[(&str, &str)], expected: &[(&str, &str, &[&str])]) {
    let now = Fixture::new(files).now();
    for (path, quote, uses) in expected {
        let source = files.iter().find(|(each, _)| each == path).unwrap().1;
        assert_eq!(uses_of(&now, path, source, quote, Purpose::Read), *uses, "{path}: {quote}");
    }
}

#[test]
fn a_list_has_the_uses_of_one_thing() {
    let files = [
        ("1_a.sql", "create table a (id int, x int);\ncreate index i on a (id);\n"),
        ("2_a.sql", "drop table a;\ncreate table a (id int);\nselect id from a;\n"),
        ("3_a.sql", "select a.id, t.id from a, a t;\nalter table a rename to b;\nselect id from b;\n"),
    ];
    check(
        &files,
        &[
            ("1_a.sql", "table |a", &["1_a.sql:2:19 a", "2_a.sql:1:12 a"]),
            ("1_a.sql", "(|id int", &["1_a.sql:2:22 id"]),
            ("1_a.sql", ", |x", &[]),
            (
                "2_a.sql",
                "create table |a",
                &["2_a.sql:3:16 a", "3_a.sql:1:8 a", "3_a.sql:1:24 a", "3_a.sql:1:27 a", "3_a.sql:2:13 a"],
            ),
            ("2_a.sql", "(|id", &["2_a.sql:3:8 id", "3_a.sql:1:10 id", "3_a.sql:1:16 id", "3_a.sql:3:8 id"]),
            ("3_a.sql", "a |t;", &["3_a.sql:1:14 t"]),
            ("3_a.sql", "to |b", &["3_a.sql:3:16 b"]),
        ],
    );
}

/// `OR REPLACE` goes on with the same function, and so do the uses.
#[test]
fn a_replaced_function_is_the_same_one() {
    let files = [
        (
            "1_a.sql",
            "create function f(a int) returns int language sql as 'select a';\ncreate function f(a text) returns int language sql as 'select 1';\n",
        ),
        (
            "2_a.sql",
            "create or replace function f(b integer) returns int language sql as 'select f(b => 1)';\ndrop function f(text);\n",
        ),
        (
            "3_a.sql",
            "drop function f(int);\ncreate or replace function f(a int) returns int language sql as 'select 2';\nselect f(1);\n",
        ),
    ];
    let both: &[&str] = &["2_a.sql:1:77 f", "3_a.sql:1:15 f"];
    check(
        &files,
        &[
            ("1_a.sql", "|f(a int", both),
            ("2_a.sql", "|f(b integer", both),
            ("1_a.sql", "|f(a text", &["2_a.sql:2:15 f"]),
            ("3_a.sql", "function |f(a int", &["3_a.sql:3:8 f"]),
            ("2_a.sql", "(|b integer", &["2_a.sql:1:79 b"]),
        ],
    );
}

#[test]
fn what_nobody_can_say_opens_a_list() {
    let first = ("1_a.sql", "create table if not exists a (id int, name text);\ncreate table b (id int, size int);\n");
    let cases: [(&str, &str, &str, &str); 7] = [
        // The second statement makes nothing if the table is still there.
        ("create table if not exists a (id int);\n", "exists |a", "Linked 2_a.sql:1:28 a", ""),
        ("select size from f() as t;\n", "|size", "OpenUse(UnknownReceiver) 2_a.sql:1:8 size", ""),
        ("selec size from b where;\n", "|size", "SyntaxError 2_a.sql:1:7 size", ""),
        // Keywords can be names as well.
        ("selec name from a wher;\n", "|name", "SyntaxError 2_a.sql:1:7 name", ""),
        (
            "create function f() returns trigger language plpgsql as $$ begin perform new.size; end $$;\n",
            "|size",
            "OpenUse(UnknownReceiver) 2_a.sql:1:78 size",
            "",
        ),
        ("select b.id from b join a using (id);\n", "b (|id", "", "2_a.sql:1:10 id"),
        ("create table c (like b);\nselect size from c;\n", "|size", "", "2_a.sql:2:8 size"),
    ];
    for (text, quote, doubt, site) in cases {
        let now = Fixture::new(&[first, ("2_a.sql", text)]).now();
        let uses = uses_of(&now, "1_a.sql", first.1, quote, Purpose::Read);
        assert_eq!(uses.iter().any(|each| each == doubt), !doubt.is_empty(), "{text}{uses:?}");
        assert!(site.is_empty() || uses.iter().any(|each| each == site), "{text}{uses:?}");
    }
}

/// Another program puts a template together, and can name the columns of its result.
#[test]
fn a_template_leaves_its_lists_open() {
    for (text, is_open) in [
        ("select id from {{ ref('a') }} as b;\nselect id as own from a as b;\n", true),
        ("select id as own from a as b;\n", false),
    ] {
        let now = Fixture::new(&[("a.sql", text)]).now();
        assert_eq!(!uses_of(&now, "a.sql", text, "|own", Purpose::Read).is_empty(), is_open, "{text}");
    }
}

/// Only what ends with its statement or its function can get another name.
#[test]
fn a_rename_reaches_only_what_no_database_keeps() {
    let first = ("1_a.sql", "create table a (id int, \"x\" int);\ncreate table b (id int);\n");
    let text = "create view v as with w as (select id as n from a) select n from w;\n\
                with u as (select o.id as k from a o) select u.k + 1 as r from u;\n\
                create function f(p int) returns int language plpgsql as $$ declare l int; begin l := p; return l; end $$;\n\
                select count(*) from (select s.id from a s) q join b using (id);\nselect \"T\".id, t.id from a \"T\", b t;\n";
    let files = [first, ("2_a.sql", text)];
    let now = Fixture::new(&files).now();
    let ask = |path: &str, quote: &str, name: &str| {
        let source = files.iter().find(|(each, _)| *each == path).unwrap().1;
        let found = rename_references(&now, declared_in(&now, path, source, quote), name, 1);
        let kinds: BTreeSet<_> =
            found.doubts.iter().chain(&found.obstacles).map(|doubt| format!("{:?}", doubt.kind)).collect();
        (found.sites.len(), kinds.into_iter().collect::<Vec<_>>().join(" "))
    };
    for (path, quote, sites, doubt) in [
        ("1_a.sql", "table |a", 4, "Kept"),
        ("1_a.sql", "a (|id", 5, "Kept SharedToken"),
        ("2_a.sql", "view |v", 0, "Kept"),
        // The view has the column, and whoever runs the query the result.
        ("2_a.sql", "id as |n", 1, "Kept"),
        ("2_a.sql", "1 as |r", 0, "Kept"),
        ("2_a.sql", "f(|p", 1, "Kept"),
        ("2_a.sql", "with |w", 1, ""),
        ("2_a.sql", "with |u", 2, ""),
        ("2_a.sql", "id as |k", 1, ""),
        ("2_a.sql", "a |o)", 1, ""),
        ("2_a.sql", "declare |l", 2, ""),
    ] {
        assert_eq!(ask(path, quote, "fresh"), (sites, doubt.to_string()), "{quote}");
    }
    // A statement or a table can have the new name already, and some words are none.
    for (quote, name, doubt) in [
        ("a |o)", "u", "Captured"),
        ("a |o)", "a", "Captured"),
        ("declare |l", "id", "Captured"),
        ("declare |l", "x", "Captured"),
        ("with |u", "select", "Reserved"),
        ("with |u", "left", "Reserved"),
        ("with |u", "index", "Reserved"),
        ("with |u", "total", ""),
        ("declare |l", "begin", "Reserved"),
        ("with |u", "Fresh", ""),
        ("a |\"T", "Fresh", ""),
    ] {
        assert_eq!(ask("2_a.sql", quote, name).1, doubt, "{quote} {name}");
    }
}

/// Behind `UNION` a query can read its own rows. Its columns have the names of the first part.
#[test]
fn a_recursive_query_has_the_columns_of_its_first_part() {
    let text = |with: &str| {
        format!(
            "{with} as (select 0 as n, 1 as k union all select n + 1 as n, k from r where n < 5) select n from r where k > n;\n"
        )
    };
    let cases: [(&str, &[&str]); 3] = [
        ("with recursive r", &["1.sql:1:61 n", "1.sql:1:88 n", "1.sql:1:102 n", "1.sql:1:121 n"]),
        // Only some databases let it do so without the word.
        ("with r", &[]),
        ("with r(n, k)", &[]),
    ];
    for (with, sites) in cases {
        let text = text(with);
        let now = Fixture::new(&[("1.sql", &text)]).now();
        let quote = if with.contains('(') { "r(|n" } else { "0 as |n" };
        let found = uses_of(&now, "1.sql", &text, quote, Purpose::Read);
        match sites.is_empty() {
            true => assert!(found.iter().any(|each| each.starts_with("OpenUse")), "{with}: {found:?}"),
            false => assert_eq!(found, sites, "{with}"),
        }
    }
}

/// The word of a name in quotes counts as well where no rule reads it.
#[test]
fn a_quoted_name_that_nobody_reads_opens_the_list() {
    let first = "create table \"Mixed Case\" (\"Id\" int);\n";
    for quote in ["table |\"Mixed", "(|\"Id"] {
        for (text, is_open) in
            [("selec \"Id\" from \"Mixed Case\" wher;\n", true), ("select \"Id\" from \"Mixed Case\";\n", false)]
        {
            let now = Fixture::new(&[("1_a.sql", first), ("2_a.sql", text)]).now();
            let found = uses_of(&now, "1_a.sql", first, quote, Purpose::Read);
            let is_doubt = |each: &String| ["OpenUse", "SyntaxError"].iter().any(|kind| each.starts_with(kind));
            assert_eq!(found.iter().any(is_doubt), is_open, "{quote} {text}{found:?}");
        }
    }
}

/// The file that makes a table can be elsewhere. What the project adds to it is still likely meant.
#[test]
fn a_table_from_elsewhere_has_what_the_project_adds() {
    let first = "alter table app.a add column n int;\nalter table app.a add constraint k check (n > 0);\n";
    let text = "select n from app.a;\nselect t.n from app.a t;\nalter table app.a validate constraint k;\nselect n from app.b;\n";
    let now = Fixture::new(&[("1_a.sql", first), ("2_a.sql", text)]).now();
    for (quote, likely) in
        [("column |n", &["2_a.sql:1:8 n", "2_a.sql:2:10 n"][..]), ("constraint |k", &["2_a.sql:3:39 k"][..])]
    {
        let found = uses_of(&now, "1_a.sql", first, quote, Purpose::Read);
        let doubts: Vec<_> = found.iter().filter_map(|each| each.strip_prefix("OpenUse(Unsupported) ")).collect();
        assert_eq!(doubts, likely, "{quote}: {found:?}");
    }
    for (quote, found) in [
        ("select |n from app.a", "one of 1_a.sql:1:30 n"),
        ("t.|n", "one of 1_a.sql:1:30 n"),
        ("select |n from app.b", "External"),
    ] {
        assert_eq!(ask(&now, "2_a.sql", text, quote).join(" "), found, "{quote}");
    }
}
