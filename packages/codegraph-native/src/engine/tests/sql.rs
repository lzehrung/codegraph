//! SQL in the engine.

use super::support::{ask, declared_in, file_id, uses_of, Fixture};
use crate::engine::answers::{rename_references, DoubtKind, Purpose};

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
            ("on s.|a", "one of 1_a.sql:1:16 s.a"),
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
                ("s.|a", "one of 1_a.sql:1:16 s.a"),
                ("a.|id", "one of 1_a.sql:1:19 id"),
                ("from |b", "one of 1_a.sql:2:14 b"),
                ("from |c", "1_a.sql:3:14 c"),
            ],
        );
    }
}

#[test]
fn what_a_template_puts_into_the_text_is_no_name() {
    let schema = "create table orders (id int, total int);\n";
    let text = "{{ config(a='b') }}\n{# it's @id #}\nselect id {% if x %}, total{% endif %} from orders where total > {{ var('id') }};\n\
                select o.x from {{ ref('orders') }} as o;\n";
    check(
        &[("1.sql", schema), ("q.sql", text)],
        &[
            ("select |id", "1.sql:1:22 id"),
            (", |total", "1.sql:1:30 total"),
            ("|o.x", "q.sql:4:40 o"),
            ("o.|x", "Unresolved(UnknownReceiver)"),
        ],
    );
}

/// The parser guesses around what it does not understand.
#[test]
fn a_broken_list_declares_no_name_without_as() {
    let text = "with a as (select id from b), c as (select id from b)\nselect a.id, [x in y] c.[x]_sum, [end] c.id as own from a, c;\n";
    let now = Fixture::new(&[("1.sql", "create table b (id int);\n"), ("q.sql", text)]).now();
    assert_ne!(ask(&now, "q.sql", text, "] |c.[").join(""), "q.sql:2:23 c");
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
        &[("from |a", "2_a.sql:1:16 s.a"), ("select a.|id", "2_a.sql:1:19 id"), ("from |b", "External")],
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
            ("aggregate s.sum(s.|t) (", "1_a.sql:4:16 s.t"),
            ("sfunc = s.|add", "1_a.sql:5:19 s.add"),
            ("finalfunc = s.|end", "1_a.sql:6:19 s.end"),
            ("alter aggregate s.|sum", "1_a.sql:7:20 s.sum"),
            ("alter function s.add(|state", "1_a.sql:5:23 state"),
        ],
    );
}

/// PostgreSQL refuses a key to a table that is made later. Other databases take it.
#[test]
fn a_key_can_wait_for_its_table() {
    let text = "create table a (b_id int references b (id), c_id int references c);\ncreate table b (id int);\nselect id from b;\n";
    let found =
        [("references |b", "one of 1_a.sql:2:14 b"), ("references |c", "External"), ("from |b", "1_a.sql:2:14 b")];
    check(&[("1_a.sql", text)], &found);
    // At this moment nothing has the name, and the list of the table can be complete without it.
    let again = "drop table if exists a;\ncreate table a (id int);\ndrop table a;\n";
    check(&[("1_a.sql", again)], &[("exists |a", "External"), ("drop table |a", "1_a.sql:2:14 a")]);
}

/// The parser puts an empty name where T-SQL has brackets.
#[test]
fn a_name_that_the_parser_made_up_declares_nothing() {
    let text = "create table [dbo].[orders] ( [id] int );\nselect id from [dbo].[orders];\n";
    let now = Fixture::new(&[("1_a.sql", text)]).now();
    let facts = now.facts(now.listed()[0]).unwrap();
    let names: Vec<_> = facts.decls.iter().map(|(_, decl)| facts.text(decl.name)).collect();
    assert!(names.iter().all(|name| !name.is_empty()), "{names:?}");
}

/// A row that two tables could give its name to is none of them.
#[test]
fn a_row_has_one_name_and_a_drop_needs_no_types() {
    let first = "create table one.t (id int);\ncreate table two.t (id int);\ncreate function f(a int) returns int language sql as $$ select a $$;\n";
    let text = "select t.id from one.t;\nselect t.id from one.t, two.t;\ndrop function f;\n";
    let found = [("select |t.id from one.t;", "1_a.sql:1:18 one.t"), ("function |f", "1_a.sql:3:17 f")];
    check(&[("1_a.sql", first), ("2_a.sql", text)], &found);
    let now = Fixture::new(&[("1_a.sql", first), ("2_a.sql", text)]).now();
    let both = ask(&now, "2_a.sql", text, "select |t.id from one.t, two.t").join("");
    assert!(both.starts_with("Unresolved"), "{both}");
}

/// A file depends on the one with the table, and the columns of it say nothing more.
#[test]
fn a_dependency_is_named_after_the_table() {
    let files = [
        ("1_a.sql", "create table users (id int);\n"),
        ("2_b.sql", "alter table users add column mail text;\n"),
        ("3_c.sql", "select u.id, mail from users u;\n"),
    ];
    let found = super::support::depends(&Fixture::new(&files), "3_c.sql");
    assert_eq!(found, ["2_b.sql mail", "1_a.sql users"]);
}

/// A trigger of SQLite has a body that the parser cannot read. It changes no table that it names.
#[test]
fn a_trigger_that_nobody_reads_leaves_its_tables_alone() {
    let table = "create table a (id int);\n";
    let body = "after insert on a for each row begin insert into b (id) values (new.id); end;\n";
    for (start, found) in [
        ("create trigger t ", "1_a.sql:1:14 a"),
        ("create temp trigger t ", "1_a.sql:1:14 a"),
        ("create procedure p() begin rename table a to c; end; create trigger t ", "one of 1_a.sql:1:14 a"),
    ] {
        let text = format!("{start}{body}");
        check(&[("1_a.sql", table), ("2_a.sql", &text), ("3_a.sql", "select id from a;\n")], &[("from |a", found)]);
    }
}

/// The parser places some words of a statement that it does not know. A comment renames nothing.
#[test]
fn a_statement_that_takes_a_name_leaves_a_doubt() {
    let table = "create table a (id int);\n";
    for (text, found) in [
        ("rename table a to b;\n", "one of 1_a.sql:1:14 a"),
        ("exec sp_rename 'a', 'b';\n", "one of 1_a.sql:1:14 a"),
        ("drop table a b cascade;\n", "one of 1_a.sql:1:14 a"),
        ("drop index i on a;\n", "1_a.sql:1:14 a"),
        ("alter table a drop key id;\n", "1_a.sql:1:14 a"),
        ("alter table a drop key k;\n", "1_a.sql:1:14 a"),
        ("alter table a add n varchar(9) after id;\n", "1_a.sql:1:14 a"),
        ("alter table a add n varchar(9) /* rename a */ after id;\n", "1_a.sql:1:14 a"),
    ] {
        check(&[("1_a.sql", table), ("2_a.sql", text), ("3_a.sql", "select id from a;\n")], &[("from |a", found)]);
    }
    let now =
        Fixture::new(&[("1_a.sql", table), ("2_a.sql", "rename table a to b;\n"), ("3_a.sql", "select id from b;\n")])
            .now();
    assert!(ask(&now, "3_a.sql", "select id from b;\n", "from |b").join("").starts_with("Unresolved"));
}

/// A project can keep what its migrations start from in a file beside their folder.
#[test]
fn migrations_start_from_the_schema_beside_them() {
    let (table, change) = ("create table a (id int);\n", "alter table a add n int;\n");
    check(&[("schema.sql", table), ("migrations/1_a.sql", change)], &[("table |a", "schema.sql:1:14 a")]);
    check(
        &[("old/schema.sql", table), ("migrations/1_a.sql", change)],
        &[("table |a", "one of old/schema.sql:1:14 a")],
    );
    let two = [("schema.sql", table), ("migrations/1_a.sql", table), ("migrations/2_a.sql", change)];
    check(&two, &[("table |a", "migrations/1_a.sql:1:14 a")]);
}

/// T-SQL needs nothing between two statements. The parser makes one of them, with the tables of both.
#[test]
fn nothing_is_certain_in_a_statement_with_a_mistake() {
    let tables = "create table a (id int);\ncreate table b (id int);\n";
    let text = "select x.id from a x\nupdate x set id = 1 from b x;\nselect b.id from b;\n";
    let now = Fixture::new(&[("1_a.sql", tables), ("2_a.sql", text)]).now();
    for quote in ["select |x", "x.|id", "from |a", "update |x", "set |id", "from |b x"] {
        let found = ask(&now, "2_a.sql", text, quote).join("");
        assert!(found.starts_with("one of") || found.starts_with("Unresolved"), "{quote}: {found}");
    }
    check(&[("1_a.sql", tables), ("2_a.sql", text)], &[("from |b;", "1_a.sql:2:14 b"), ("b.|id", "1_a.sql:2:17 id")]);
}

/// What the parser makes of other dialects declares neither a column `KEY` nor a constraint `INT`.
#[test]
fn a_word_of_another_dialect_declares_nothing() {
    let names = |text: &str| {
        let now = Fixture::new(&[("1_a.sql", text)]).now();
        let facts = now.facts(now.listed()[0]).unwrap();
        let shown = facts.decls.iter().filter(|(_, decl)| decl.span.end > 0);
        shown.map(|(_, decl)| facts.text(decl.name).to_string()).collect::<Vec<_>>()
    };
    assert_eq!(names("create table a (id int, KEY by_id (id), INDEX also (id));\n"), ["a", "id"]);
    assert_eq!(names("create table a (key text, index int, at geometry(point, 4326));\n"), ["a", "key", "index", "at"]);
    let server = "alter table b add constraint [c] default (getdate()) for n\ngo\n\
                  create index i on a(n)\ngo\n\
                  create table a (\n  id int not null identity ,\n  n varchar(50) not null,\n  primary key nonclustered (id)\n)\ngo\n\
                  alter table a add constraint [d] default (getdate()) for n\ngo\n";
    assert!(!names(server).iter().any(|name| name == "int"), "{:?}", names(server));
    // The parser takes the next best word for the name.
    let others = [
        "create table `user` (`id` int not null auto_increment, `name` varchar(25) not null);\n",
        "create procedure a.b @x nvarchar(max) as begin select 1; end;\n",
    ];
    for text in others {
        assert!(!names(text).iter().any(|name| name.ends_with("varchar")), "{text} {:?}", names(text));
    }
}

/// A name of `WITH` stands for a query, and nobody can change the rows of one.
#[test]
fn a_statement_changes_a_table_and_never_a_query() {
    let table = "create table orders (id int, price int);\n";
    let with = "with orders as (select id, 1 as cost from orders) ";
    for (change, what) in [
        ("update orders t set price = o.cost from orders o;\n", "update |orders"),
        ("delete from orders using orders o where o.id = 1;\n", "delete from |orders"),
        ("insert into orders (id) select id from orders o;\n", "into |orders"),
        ("merge into orders t using orders o on t.id = o.id when matched then delete;\n", "into |orders"),
    ] {
        let text = format!("{with}{change}");
        let files = [("1_a.sql", table), ("2_a.sql", &text[..])];
        check(&files, &[(what, "1_a.sql:1:14 orders"), ("|orders o", "2_a.sql:1:6 orders")]);
    }
}

#[test]
fn an_option_of_a_function_puts_its_variables_first() {
    let table = "create table t (i int);\n";
    for (option, found) in
        [("#variable_conflict use_variable", "2_a.sql:1:19 i"), ("#variable_conflict use_column", "1_a.sql:1:17 i")]
    {
        let head = "create function f(i int) returns int language plpgsql as $$\n";
        let text = format!("{head}{option}\nbegin return (select i from t); end $$;\n");
        check(&[("1_a.sql", table), ("2_a.sql", &text[..])], &[("select |i", found)]);
    }
}

#[test]
fn what_a_transaction_takes_back_is_open() {
    let first = "create table a (id int);\ncreate table c (id int);\n";
    let undone = "begin;\nalter table a rename to b;\ndrop table c;\nrollback;\nselect 1 from a;\nselect 2 from b;\nselect 3 from c;\n";
    for file in ["2_a.sql", "3_a.sql"] {
        let files = [("1_a.sql", first), ("2_a.sql", undone), ("3_a.sql", undone)];
        let now = Fixture::new(&files[..if file == "2_a.sql" { 2 } else { 3 }]).now();
        for quote in ["1 from |a", "2 from |b", "3 from |c"] {
            let found = ask(&now, file, undone, quote).join(" ");
            assert!(found.starts_with("Unresolved") || found.starts_with("one of"), "{file} {quote} {found}");
        }
    }
    let kept = undone.replace("rollback", "commit");
    check(&[("1_a.sql", first), ("2_a.sql", &kept[..])], &[("2 from |b", "2_a.sql:2:25 b")]);
}

#[test]
fn a_schema_with_another_name_leaves_its_tables_open() {
    let first = "create schema a;\ncreate table a.x (id int);\n";
    let moved = "alter schema a rename to b;\nselect id from b.x;\nselect id from a.x;\n";
    let last = "select x.id from b.x;\n";
    let now = Fixture::new(&[("1_a.sql", first), ("2_a.sql", moved), ("3_a.sql", last)]).now();
    for (file, text, quote) in [("2_a.sql", moved, "b.|x"), ("2_a.sql", moved, "a.|x"), ("3_a.sql", last, "b.|x")] {
        let found = ask(&now, file, text, quote).join(" ");
        assert!(found.starts_with("Unresolved") || found.starts_with("one of"), "{file} {quote} {found}");
    }
    for quote in ["a.|x", "|id int"] {
        let found = uses_of(&now, "1_a.sql", first, quote, Purpose::Read);
        assert!(found.iter().any(|each| each.starts_with("OpenUse")), "{quote} {found:?}");
    }
}

#[test]
fn distinct_on_takes_a_result_first() {
    let table = "create table x (i int, p int);\n";
    let text = "select distinct on (p) i as p from x;\nselect distinct on (p + 1) i as p from x;\n";
    check(&[("1_a.sql", table), ("2_a.sql", text)], &[("on (|p)", "2_a.sql:1:29 p"), ("on (|p +", "1_a.sql:1:24 p")]);
}

/// `reset` brings back what the connection says, and `commit` what was there before `set local`.
#[test]
fn a_changed_search_path_leaves_names_of_two_schemas_open() {
    let first = "create table a.x (id int);\ncreate table b.x (id int);\ncreate table b.y (id int);\n";
    for (change, is_open) in [
        ("set search_path = a;\n", false),
        ("set search_path = a;\nreset search_path;\n", true),
        ("set search_path = a;\nset search_path = b;\n", true),
        ("begin;\nset local search_path = a;\ncommit;\n", true),
    ] {
        let text = format!("{change}select 1 from x;\nselect 2 from b.x;\n");
        let now = Fixture::new(&[("1_a.sql", first), ("2_a.sql", &text[..])]).now();
        let found = ask(&now, "2_a.sql", &text, "1 from |x").join(" ");
        assert_eq!(found != "1_a.sql:1:16 a.x", is_open, "{change} {found}");
        assert!(!is_open || found.starts_with("one of") || found.starts_with("Unresolved"), "{change} {found}");
        assert_eq!(ask(&now, "2_a.sql", &text, "b.|x"), ["1_a.sql:2:16 b.x"], "{change}");
    }
}

#[test]
fn a_temporary_table_may_be_gone() {
    let table = "create table x (id int);\n";
    let text = "create temp table x (id int) on commit drop;\nselect 1 from x;\n";
    check(&[("1_a.sql", table), ("2_a.sql", text)], &[("1 from |x", "one of 1_a.sql:1:14 x + 2_a.sql:1:19 x")]);
    check(&[("2_a.sql", text)], &[("1 from |x", "2_a.sql:1:19 x")]);
    check(&[("1_a.sql", text), ("2_a.sql", text)], &[("1 from |x", "2_a.sql:1:19 x")]);
    // Both can be meant, so no list is complete.
    let whole = format!("{table}{text}");
    let now = Fixture::new(&[("1_a.sql", &whole[..])]).now();
    for quote in ["create table |x", "temp table |x"] {
        let found = uses_of(&now, "1_a.sql", &whole, quote, Purpose::Read);
        assert!(found.iter().any(|each| each.starts_with("OpenUse")), "{quote} {found:?}");
    }
}

/// The parser takes the next best word for a name: `index` for an alias.
#[test]
fn a_statement_with_a_mistake_declares_nothing_and_stops_renames() {
    let table = "create table orders (total int);\n";
    let text =
        "select `total` from `orders` force index (`total_idx`);\nselect a.total from (select total from orders) a;\n";
    let now = Fixture::new(&[("1_a.sql", table), ("2_a.sql", text)]).now();
    let facts = now.facts(file_id(&now, "2_a.sql")).unwrap();
    let names: Vec<_> =
        facts.decls.iter().filter(|(_, decl)| decl.span.end > 0).map(|(_, decl)| facts.text(decl.name)).collect();
    assert_eq!(names, ["a"], "{names:?}");
    for (other, is_read) in [("select a.b from a force index (c);\n", false), ("select a.b from a;\n", true)] {
        let now = Fixture::new(&[("1_a.sql", table), ("2_a.sql", text), ("3_a.sql", other)]).now();
        let found = rename_references(&now, declared_in(&now, "2_a.sql", text, "orders) |a"), "fresh", 1);
        assert_eq!(found.obstacles.iter().all(|doubt| doubt.kind != DoubtKind::Unread), is_read, "{other}");
    }
}

#[test]
fn a_table_in_another_schema_is_still_the_same_table() {
    let first = "create table x (i int);\n";
    let moved = "alter table x set schema a;\nselect i from a.x;\n";
    let whole = format!("{first}{moved}");
    check(&[("1_a.sql", &whole[..])], &[("a.|x", "1_a.sql:1:14 x"), ("select |i", "1_a.sql:1:17 i")]);
    check(&[("1_a.sql", first), ("2_a.sql", moved)], &[("a.|x", "one of 1_a.sql:1:14 x")]);
    let last = "select i from a.x;\n";
    for files in [
        vec![("1_a.sql", &whole[..]), ("2_a.sql", last)],
        vec![("0_a.sql", first), ("1_a.sql", moved), ("2_a.sql", last)],
    ] {
        check(&files, &[("a.|x", &format!("one of {}:1:14 x", files[0].0)[..])]);
        let found = uses_of(&Fixture::new(&files).now(), files[0].0, files[0].1, "(|i int", Purpose::Read);
        assert!(found.iter().any(|each| each.starts_with("OpenUse")), "{found:?}");
    }
}

/// SQLite writes the schema of each table like this.
#[test]
fn a_written_schema_decides_between_a_table_and_a_temporary_one() {
    let text = "create table x (i int);\ncreate temp table x (i int);\nselect 1 from main.x;\nselect 2 from temp.x;\n\
                select 3 from pg_temp.x;\n";
    check(
        &[("1_a.sql", text)],
        &[("main.|x", "1_a.sql:1:14 x"), ("2 from temp.|x", "1_a.sql:2:19 x"), ("pg_temp.|x", "1_a.sql:2:19 x")],
    );
}

/// The parts that take something back run from the last file to the first one.
#[test]
fn nothing_is_certain_in_a_part_that_takes_something_back() {
    let files = [
        ("1_a.sql", "-- +goose Up\ncreate table x (i int);\n-- +goose Down\ndrop table x;\n"),
        ("2_a.sql", "-- +goose Up\nalter table x rename column i to j;\n-- +goose Down\nselect j from x;\n"),
        (
            "3_a.sql",
            "-- +goose Up\nalter table x rename column j to k;\n-- +goose Down\nalter table x rename column k to j;\n",
        ),
    ];
    let now = Fixture::new(&files).now();
    for quote in ["select |j", "from |x"] {
        let found = ask(&now, "2_a.sql", files[1].1, quote).join(" ");
        assert!(found.starts_with("one of") || found.starts_with("Unresolved"), "{quote} {found}");
    }
    for (file, text, quote) in
        [("1_a.sql", files[0].1, "table |x (i"), ("2_a.sql", files[1].1, "to |j"), ("3_a.sql", files[2].1, "k to |j")]
    {
        let found = uses_of(&now, file, text, quote, Purpose::Read);
        assert!(found.iter().any(|each| each.starts_with("OpenUse")), "{quote} {found:?}");
    }
}

/// The text of a function that the parser could not place can name anything.
#[test]
fn a_body_in_a_statement_with_a_mistake_leaves_its_words_open() {
    let first = "create table a (id int);\n";
    let text = "frobnicate f as $$ select id from a $$;\n";
    let now = Fixture::new(&[("1_a.sql", first), ("2_a.sql", text)]).now();
    for quote in ["table |a", "|id int"] {
        let found = uses_of(&now, "1_a.sql", first, quote, Purpose::Read);
        assert!(found.iter().any(|each| each.contains("2_a.sql") && each.contains("Error")), "{quote} {found:?}");
    }
}
