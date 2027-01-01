//! SQL in the engine.

use super::support::{ask, Fixture};

/// What the names behind `|` mean in the last of these files.
pub(super) fn check(files: &[(&str, &str)], expected: &[(&str, &str)]) {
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
    check(
        &[("1.sql", first), ("2.sql", second), ("10.sql", third), ("11.sql", last)],
        &[
            ("|bills b", "10.sql:1:30 bills"),
            ("b.|amount", "2.sql:2:43 amount"),
            ("b.|note", "2.sql:1:31 note"),
            (", |id from bills", "1.sql:1:22 id"),
            ("from |orders", "External"),
            ("from |old", "External"),
        ],
    );
}

#[test]
fn a_file_knows_what_it_has_done_above() {
    let text =
        "create table a (id int, x int);\nselect x from a;\nalter table a rename to b;\nselect x, b.id from b;\n\
                create table a (y int);\nselect a.y, t.x from a, b as t;\ndrop table a;\nselect z from a;\n";
    check(
        &[("1.sql", text)],
        &[
            ("|x from a;", "1.sql:1:25 x"),
            ("from |a;\nalter", "1.sql:1:14 a"),
            ("|x, b.id", "1.sql:1:25 x"),
            ("from |b;", "1.sql:3:25 b"),
            ("a.|y", "1.sql:5:17 y"),
            ("t.|x", "1.sql:1:25 x"),
            ("|t.x", "1.sql:6:30 t"),
        ],
    );
}

#[test]
fn a_copy_keeps_the_columns_of_the_table_as_it_was() {
    let down = "create table old_bills as select * from bills;\ndrop table bills;\ncreate table bills (id int);\n\
                insert into bills (id) select id from old_bills;\ncreate index by_id on bills (id);\n";
    check(
        &[
            ("1_a.sql", "create table bills (id int, note text);\ncreate index by_id on bills (note);\n"),
            ("2_a.sql", down),
        ],
        &[
            ("bills (|id) select", "2_a.sql:3:21 id"),
            ("select |id from old", "1_a.sql:1:21 id"),
            ("drop table |bills", "1_a.sql:1:14 bills"),
            ("index by_id on |bills", "2_a.sql:3:14 bills"),
        ],
    );
    // The old index went with the old table.
    check(
        &[
            ("1_a.sql", "create table bills (id int, note text);\ncreate index by_id on bills (note);\n"),
            ("2_a.sql", down),
            ("3_a.sql", "drop index by_id;\n"),
        ],
        &[("|by_id", "2_a.sql:5:14 by_id")],
    );
}

#[test]
fn what_takes_back_counts_only_for_what_takes_back() {
    let files = |last: (&'static str, &'static str)| {
        [
            ("1_a.up.sql", "create table bills (id int);\n"),
            ("2_a.up.sql", "drop table bills;\ncreate table bills (id int, total int);\n"),
            ("2_a.down.sql", "drop table bills;\ncreate table bills (id int);\n"),
            last,
        ]
    };
    check(
        &files(("query.sql", "select id from bills;\n")),
        &[("|id", "2_a.up.sql:2:21 id"), ("|bills", "2_a.up.sql:2:14 bills")],
    );
    check(&files(("1_a.down.sql", "drop table bills;\n")), &[("|bills", "2_a.down.sql:2:14 bills")]);
    let both = "-- +goose Up\ncreate table a (id int);\n-- +goose Down\ndrop table a;\n";
    check(
        &[("1_a.sql", both), ("2_a.sql", "select id from a;\n")],
        &[("|id", "1_a.sql:2:17 id"), ("|a;", "1_a.sql:2:14 a")],
    );
}

#[test]
fn only_the_end_of_a_file_name_says_that_it_takes_back() {
    let (first, last) = ("create table a (id int);\n", "select b.id from b;\n");
    for (name, found) in [
        ("2_rollback_names.sql", "2_rollback_names.sql:1:25 b"),
        ("2_down_payments.up.sql", "2_down_payments.up.sql:1:25 b"),
        ("2_a.down.sql", "External"),
        ("2-a-down.sql", "External"),
        ("2_a/down.sql", "External"),
        ("U2__a.sql", "External"),
    ] {
        check(&[("1_a.sql", first), (name, "alter table a rename to b;\n"), ("3_a.sql", last)], &[("from |b", found)]);
    }
}

#[test]
fn a_table_made_only_if_it_is_missing_is_that_of_the_file_or_an_earlier_one() {
    let soft = "create table if not exists a (id int);\ncreate index i on a (id);\n";
    let (plain, later) =
        ("create table a (id int);\n", "drop table a;\ncreate table b (id int);\nalter table b rename to a;\n");
    let found = |files: &[(&str, &str)], expected| check(files, &[("i on |a", expected)]);
    found(&[("3_a.sql", later), ("other/1_a.sql", plain), ("schema.sql", plain), ("2_a.sql", soft)], "2_a.sql:1:28 a");
    found(&[("1_a.sql", plain), ("3_a.sql", later), ("2_a.sql", soft)], "1_a.sql:1:14 a");
    found(&[("1_a.sql", plain), ("more.sql", soft)], "1_a.sql:1:14 a");
}

#[test]
fn what_belongs_to_a_likely_table_is_likely() {
    let change = "do $$ begin execute 'alter table s.a rename to c'; end $$;\ncreate trigger t before insert on s.a execute function f();\n\
                  alter table s.a add constraint k check (id > 0) not valid;\n";
    let last = "drop trigger if exists t on s.a;\nalter table s.a validate constraint k;\ndrop index concurrently if exists s.i;\n";
    let first = "create table s.a (id int);\ncreate index concurrently i on s.a (id);\n";
    check(
        &[("1_a.sql", first), ("2_a.sql", change), ("3_a.sql", last)],
        &[
            ("on s.|a", "one of 1_a.sql:1:16 a"),
            ("exists |t", "one of 2_a.sql:2:16 t"),
            ("constraint |k", "one of 2_a.sql:3:32 k"),
            ("s.|i", "one of 1_a.sql:2:27 i"),
        ],
    );
    // Each of two tables can be meant, and a column that neither has is not one from further out.
    let (one, two) =
        (("one.sql", "create table a (id int);\n"), ("two.sql", "create table a (id int);\ncreate table b (x int);\n"));
    check(
        &[one, two, ("use.sql", "select (select a.id from a), (select x from a) from b;\n")],
        &[("a.|id", "one of one.sql:1:17 id + two.sql:1:17 id"), ("select |x", "Unresolved(UnknownReceiver)")],
    );
    // A folder of its own is another database, and a file without a number can add a column at any time.
    let (one, two) = (("a/1.sql", "create table a (id int);\n"), ("b/1.sql", "create table a (id int, y int);\n"));
    let more = ("more.sql", "alter table a add column z int;\n");
    check(
        &[one, two, more, ("a/2.sql", "select id, z, y from a;\n")],
        &[("select |id", "a/1.sql:1:17 id"), ("|y from", "one of b/1.sql:1:25 y")],
    );
    check(
        &[one, more, ("use.sql", "select id, z from a;\n")],
        &[("|id", "a/1.sql:1:17 id"), ("|z", "more.sql:1:26 z")],
    );
}

/// Whoever imports it gets a text, whether or not the engine reads the language of the text.
#[test]
fn a_script_imports_sql_as_data() {
    let script = |end: &str| {
        format!("import text from './q.{end}';\nimport {{ a }} from './q.{end}';\nexport const both = [text, a];\n")
    };
    let found = |end: &str| {
        let (path, script) = (format!("q.{end}"), script(end));
        let now = Fixture::new(&[(&path, "create table a (id int);\n"), ("app.ts", &script)]).now();
        ["|text from", "|a }", "[|text", ", |a]"].map(|quote| ask(&now, "app.ts", &script, quote))
    };
    assert_eq!(found("sql"), found("txt"));
}

#[test]
fn several_files_without_an_order_leave_a_doubt() {
    let (one, two) = (
        ("one.sql", "create table a (id int);\ncreate table b (id int);\n"),
        ("two.sql", "create table a (id int);\n"),
    );
    check(
        &[one, two, ("use.sql", "select id from b;\nselect id from a;\n")],
        &[
            ("|id from b", "one.sql:2:17 id"),
            ("from |b", "one.sql:2:14 b"),
            ("from |a", "one of one.sql:1:14 a + two.sql:1:14 a"),
        ],
    );
    // A text that nobody reads can have changed it.
    let hidden = "do $$ begin execute 'alter table b rename to c'; end $$;\nselect id from b;\n";
    check(&[("1_a.sql", "create table b (id int);\n"), ("2_a.sql", hidden)], &[("from |b", "one of 1_a.sql:1:14 b")]);
}

#[test]
fn a_query_finds_columns_from_the_inside_out() {
    let schema = "create table shop.a (id int, x int);\ncreate table b (id int, y int);\n";
    let text = "with c (n) as (select x from shop.a) select c.n, (select y from b where y = n), x as x2 from c, shop.a order by x2;\n\
                insert into b as t (id) values (1) on conflict (id) do update set y = excluded.y + t.y;\nselect y from b where id = @id;\n\
                select d.x from (select * from shop.a) d join b using (id);\n";
    check(
        &[("1.sql", schema), ("2.sql", text)],
        &[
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
        ],
    );
    let now = Fixture::new(&[("1.sql", schema), ("2.sql", text)]).now();
    assert!(ask(&now, "2.sql", text, "@|id").iter().all(|found| !found.contains(".sql")));
}

/// The parser nests a list to the left, so each item of it is one level deeper than the last.
#[test]
fn a_long_list_is_not_deep() {
    let rows = vec!["(1, 2)"; 3000].join(", ");
    let names = (0..3000).map(|at| format!("c{at} int")).collect::<Vec<_>>().join(", ");
    let text =
        format!("create table a (id int, {names});\ninsert into a (id, c2999) values {rows};\nselect c2998 from a;\n");
    super::support::on_deep_stack(move || {
        let now = Fixture::new(&[("1.sql", &text)]).now();
        assert!(ask(&now, "1.sql", &text, "select |c2998").join("").ends_with(" c2998"));
    });
}

#[test]
fn a_function_is_found_by_what_it_takes() {
    let first = "create function f(a int) returns int language sql as $$ select 1 $$;\n\
                 create function f(a int, b text default '') returns int language sql as $$ select 2 $$;\n\
                 create function g(a int, out b int) language sql as $$ select 3 $$;\n\
                 create function h() returns trigger language plpgsql as $$ begin return new; end $$;\ncreate table t (id int);\n";
    let second = "create or replace function g(x integer, out y int) language sql as $$ select 4 $$;\n\
                  select f(1, 'x'), g(1);\nselect f(1);\ndrop function f(integer);\nselect f(1);\n\
                  alter function g(a int, out b int) owner to me;\ncreate trigger u before insert on t execute function h();\n";
    check(
        &[("1_a.sql", first), ("2_a.sql", second)],
        &[
            ("|f(1, 'x')", "1_a.sql:2:17 f"),
            ("|g(1)", "2_a.sql:1:28 g"),
            // Both take one argument, and only its type says which one it is.
            ("|f(1);\ndrop", "one of 1_a.sql:1:17 f + 1_a.sql:2:17 f"),
            ("drop function |f", "1_a.sql:1:17 f"),
            ("alter function |g", "2_a.sql:1:28 g"),
            ("function |h", "1_a.sql:4:17 h"),
        ],
    );
    // Versions of files without an order stay in doubt together, also beside one of the file itself.
    let version = |types: &str| format!("create function f({types}) returns int language sql as $$ select 1 $$;\n");
    let own = format!("{}select f(1);\n", version("a uuid"));
    check(
        &[("one.sql", &version("a int")), ("two.sql", &version("a int")), ("use.sql", &own)],
        &[("select |f", "one of one.sql:1:17 f + two.sql:1:17 f + use.sql:1:17 f")],
    );
}

#[test]
fn a_parameter_of_a_tool_is_no_name() {
    let schema = "create table orders (id int, total int);\n";
    let text = "-- @id\nselect id, ':id' from orders where id = @id and total=:total and id = $id -- it's @id\n  and total::int = @total;\n";
    let now = Fixture::new(&[("1.sql", schema), ("q.sql", text)]).now();
    for quote in ["= @|id", "=:|total", "$|id", "@|total"] {
        assert!(ask(&now, "q.sql", text, quote).iter().all(|found| !found.contains(".sql")), "{quote}");
    }
    check(
        &[("1.sql", schema), ("q.sql", text)],
        &[("|id, ", "1.sql:1:22 id"), ("and |total::int", "1.sql:1:30 total")],
    );
}

#[test]
fn a_text_that_nobody_reads_leaves_a_doubt_about_every_word_in_it() {
    let first = "create table s.a (id int);\ncreate table b (id int);\ncreate table c (id int);\n";
    for hidden in
        ["do $$ begin execute 'alter table ' || 's.a rename to b'; end $$;\n", "alter tabel \"s\".\"a\" rename to b;\n"]
    {
        check(
            &[
                ("1_a.sql", first),
                ("2_a.sql", hidden),
                ("3_a.sql", "select a.id from s.a;\nselect b.id from b;\nselect c.id from c;\n"),
            ],
            &[
                ("s.|a", "one of 1_a.sql:1:16 a"),
                ("a.|id", "one of 1_a.sql:1:19 id"),
                ("from |b", "one of 1_a.sql:2:14 b"),
                ("from |c", "1_a.sql:3:14 c"),
            ],
        );
    }
}

/// Nothing reads a template yet, and the parser guesses around what it does not understand.
#[test]
fn a_broken_list_declares_no_name_without_as() {
    let text = "with a as (select id from b), c as (select id from b)\nselect a.id, {% for x in y %} c.{{ x }}_sum, {% endfor %} c.id as own from a, c;\n";
    let now = Fixture::new(&[("1.sql", "create table b (id int);\n"), ("q.sql", text)]).now();
    let found = ask(&now, "q.sql", text, "%} |c.{{").join("");
    assert!(!found.contains(".sql") || found == "q.sql:1:30 c", "{found}");
    check(&[("1.sql", "create table b (id int);\n"), ("q.sql", text)], &[("select |id", "1.sql:1:17 id")]);
}

/// A view passes on columns that no text declares again, also from the tables of earlier files.
#[test]
fn a_view_has_the_columns_of_the_tables_behind_it() {
    let files = [
        ("1_a.sql", "create table a (id int, x int);\ncreate table b (id int, y int);\n"),
        (
            "2_a.sql",
            "create table c (z int);\ncreate view v as select a.id, x, b.y, c.z, c.z + 1 as more from a join b using (id), c;\ncreate view w as select * from a;\n",
        ),
        ("3_a.sql", "alter table a rename column x to xx;\ncreate view vv as select v.x, v.z from v;\n"),
        ("4_a.sql", "select v.id, v.x, v.y, v.z, v.more, vv.x, vv.z, w.id, w.xx, w.none from v, vv, w;\n"),
    ];
    check(
        &files,
        &[
            ("v.|id", "1_a.sql:1:17 id"),
            // The view keeps the name that the column had.
            ("v.|x", "1_a.sql:1:25 x"),
            ("v.|y", "1_a.sql:2:25 y"),
            ("v.|z", "2_a.sql:1:17 z"),
            ("v.|more", "2_a.sql:2:55 more"),
            ("vv.|x", "1_a.sql:1:25 x"),
            ("vv.|z", "2_a.sql:1:17 z"),
            ("w.|id", "1_a.sql:1:17 id"),
            ("w.|xx", "External"),
        ],
    );
}

#[test]
fn a_name_of_a_row_is_no_column_if_no_table_has_one() {
    let files = [
        ("1_a.sql", "create table a (id int);\ncreate table b (id int, a int);\n"),
        (
            "2_a.sql",
            "select row_to_json(a) from a;\nselect f(t) from a t;\nselect g(a) from a, b;\nselect h(t) from other t;\nselect n from unnest(x) as n;\n",
        ),
    ];
    check(
        &files,
        &[
            ("json(|a)", "Unresolved(NoSuchMember) and 1_a.sql:1:14 a"),
            ("f(|t)", "Unresolved(NoSuchMember) and 2_a.sql:2:20 t"),
            ("g(|a)", "1_a.sql:2:25 a and NotAReference"),
            // Nobody knows the columns of this table.
            ("h(|t)", "Unresolved(UnknownReceiver) and one of 2_a.sql:4:24 t"),
            ("select |n", "2_a.sql:5:28 n"),
        ],
    );
}

/// A connection can look for names in a schema that no file writes.
#[test]
fn a_name_without_its_schema_means_the_only_one_of_the_file() {
    let text = "create table s.a (id int);\nselect a.id from a;\ncreate table s.b (id int);\ncreate table r.b (id int);\nselect b.id from b;\n";
    check(
        &[("2_a.sql", text)],
        &[("from |a", "2_a.sql:1:16 a"), ("select a.|id", "2_a.sql:1:19 id"), ("from |b", "External")],
    );
    // What stands in the usual schema comes first.
    check(
        &[("1_a.sql", "create table a (id int);\n"), ("2_a.sql", text)],
        &[("from |a", "1_a.sql:1:14 a"), ("select a.|id", "1_a.sql:1:17 id")],
    );
}

#[test]
fn statements_name_parameters_schemas_and_the_functions_of_an_aggregate() {
    let text = "create schema s;\ncomment on schema s is 'x';\ngrant all on all tables in schema s to me;\ncreate table s.t (id int);\n\
                create function s.add(state int, row s.t) returns int as 'x' language c;\ncreate function s.end(state int) returns int as 'x' language c;\n\
                create aggregate s.sum(s.t) (sfunc = s.add, stype = int, finalfunc = s.end);\n\
                alter aggregate s.sum(s.t) owner to me;\nalter function s.add(state int, row s.t) owner to me;\n";
    check(
        &[("1_a.sql", text)],
        &[
            ("on schema |s is", "1_a.sql:1:15 s"),
            ("in schema |s to", "1_a.sql:1:15 s"),
            ("aggregate s.sum(s.|t) (", "1_a.sql:4:16 t"),
            ("sfunc = s.|add", "1_a.sql:5:19 add"),
            ("finalfunc = s.|end", "1_a.sql:6:19 end"),
            ("alter aggregate s.|sum", "1_a.sql:7:20 sum"),
            ("alter function s.add(|state", "1_a.sql:5:23 state"),
        ],
    );
}
