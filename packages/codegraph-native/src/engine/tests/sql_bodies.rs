//! The bodies of SQL functions and of `DO` blocks in the engine.

use super::sql::check;
use super::support::{ask, Fixture};

const SCHEMA: (&str, &str) =
    ("1_a.sql", "create table app.orders (id int, total int, note text);\ncreate table users (id int, name text);\n");

#[test]
fn a_query_in_a_function_sees_its_parameters_behind_the_columns() {
    let text = "create function f(total int, wanted int, out found int) returns table (sum int) language sql as $$\n  \
                select total, wanted, f.total, o.total from app.orders o where o.id = wanted\n$$;\n\
                create function g(wanted int) returns app.orders language sql as 'select * from app.orders where id = wanted';\n\
                create function h(wanted int) returns int language sql begin atomic select id from users where id = wanted; end;\n";
    check(
        &[SCHEMA, ("2_a.sql", text)],
        &[
            ("select |total", "1_a.sql:1:34 total"),
            (", |wanted,", "2_a.sql:1:30 wanted"),
            ("|f.total", "2_a.sql:1:17 f"),
            ("f.|total", "2_a.sql:1:19 total"),
            ("o.|total", "1_a.sql:1:34 total"),
            ("o.id = |wanted", "2_a.sql:1:30 wanted"),
            ("returns app.|orders", "1_a.sql:1:18 app.orders"),
            ("where id = |wanted'", "2_a.sql:4:19 wanted"),
            ("where id = |wanted; end", "2_a.sql:5:19 wanted"),
        ],
    );
}

#[test]
fn a_variable_means_the_nearest_one_around_it() {
    let text = "create function f(a int) returns int language plpgsql as $body$\ndeclare\n  größe text := 'ü'; n int := a;\n  b app.orders.total%type;\n\
                begin\n  n := a + 1;\n  declare n int; begin n = 2; end;\n  if n > 1 then return n; end if;\n  \
                for i in 1..n loop perform f(i); end loop;\n  select name into strict größe from users where id = n;\n  \
                insert into users (id) values (n) returning id into b;\n  execute 'select 1' into n using b;\n  return größe;\nend $body$;\n";
    check(
        &[SCHEMA, ("2_a.sql", text)],
        &[
            (":= |a;", "2_a.sql:1:19 a"),
            ("orders.|total%", "1_a.sql:1:34 total"),
            ("app.|orders.total%", "1_a.sql:1:18 app.orders"),
            ("|n := a + 1", "2_a.sql:3:22 n"),
            ("begin |n = 2", "2_a.sql:7:11 n"),
            ("if |n > 1", "2_a.sql:3:22 n"),
            ("return |n;", "2_a.sql:3:22 n"),
            ("1..|n", "2_a.sql:3:22 n"),
            ("perform |f(", "2_a.sql:1:17 f"),
            ("f(|i)", "2_a.sql:9:7 i"),
            ("select |name into", "1_a.sql:2:29 name"),
            ("strict |größe", "2_a.sql:3:3 größe"),
            ("from |users where", "1_a.sql:2:14 users"),
            ("id = |n;", "2_a.sql:3:22 n"),
            ("into |users (id)", "1_a.sql:2:14 users"),
            ("into |b;", "2_a.sql:4:3 b"),
            ("into |n using", "2_a.sql:3:22 n"),
            ("return |größe", "2_a.sql:3:3 größe"),
        ],
    );
}

#[test]
fn a_row_has_the_columns_of_what_it_was_given() {
    let text = "create function f() returns void language plpgsql as $$\ndeclare r record; o app.orders%rowtype; p app.orders;\n  \
                c cursor (k int) for select id as own from users where id = k;\nbegin\n  select id, name as label into r from users;\n  \
                perform r.label, r.id, o.note, p.total;\n  for r in select total as t from app.orders loop perform r.t; end loop;\n  \
                for r in c loop perform r.own; end loop;\n  o.total := 1;\nend $$;\n";
    check(
        &[SCHEMA, ("2_a.sql", text)],
        &[
            ("= |k;", "2_a.sql:3:13 k"),
            ("|r.label", "2_a.sql:2:9 r"),
            ("r.|label", "2_a.sql:5:22 label"),
            ("r.|id", "1_a.sql:2:21 id"),
            ("o.|note", "1_a.sql:1:45 note"),
            ("p.|total", "1_a.sql:1:34 total"),
            ("r.|t;", "2_a.sql:7:28 t"),
            ("in |c loop", "2_a.sql:3:3 c"),
            ("r.|own", "2_a.sql:3:37 own"),
            ("o.|total :=", "1_a.sql:1:34 total"),
        ],
    );
}

#[test]
fn a_function_of_a_trigger_sees_the_row_of_its_table() {
    let text = "create function f() returns trigger language plpgsql as $$ begin new.total := old.total; return new; end $$;\n\
                create trigger t before update on app.orders for each row execute function f();\n\
                create function g() returns trigger language plpgsql as $$ begin perform fresh.name from fresh; return null; end $$;\n\
                create trigger u after insert on users referencing new table as fresh for each statement execute function g();\n\
                create function h() returns trigger language plpgsql as $$ begin new.id := 1; return new; end $$;\n\
                create trigger v before insert on users for each row execute function h();\n\
                create trigger w before insert on app.orders for each row execute function h();\n";
    check(
        &[SCHEMA, ("2_a.sql", text)],
        &[
            ("new.|total", "1_a.sql:1:34 total"),
            ("old.|total", "1_a.sql:1:34 total"),
            ("from |fresh", "2_a.sql:4:65 fresh"),
            ("fresh.|name", "1_a.sql:2:29 name"),
            // The function runs for both tables.
            ("new.|id", "1_a.sql:2:21 id and 1_a.sql:1:26 id"),
        ],
    );
}

#[test]
fn a_body_runs_after_its_file_and_changes_nothing_for_others() {
    let text = "create function f() returns void language plpgsql as $$ begin\n  create temp table work (k int);\n  select k, x from work, later;\n  \
                drop table users;\nend $$;\ncreate table later (x int);\n";
    check(
        &[SCHEMA, ("2_a.sql", text)],
        &[
            ("select |k", "2_a.sql:2:27 k"),
            (", |x from", "2_a.sql:6:21 x"),
            ("from |work", "2_a.sql:2:21 work"),
            (", |later", "2_a.sql:6:14 later"),
        ],
    );
    let now =
        Fixture::new(&[SCHEMA, ("2_a.sql", text), ("3_a.sql", "select name from users;\nselect k from work;\n")]).now();
    let ask = |quote| ask(&now, "3_a.sql", "select name from users;\nselect k from work;\n", quote).join("");
    assert_eq!([ask("from |users"), ask("from |work")], ["1_a.sql:2:14 users", "External"]);
}

#[test]
fn a_block_runs_at_once_and_what_it_asks_about_first_is_in_doubt() {
    let text = "do $$ begin alter table users rename to people; end $$;\nselect name from people;\n\
                do $$ begin if exists (select 1 from app.orders) then drop table app.orders; create table more (x int); end if; end $$;\n\
                select total, x from app.orders, more;\n";
    check(
        &[SCHEMA, ("2_a.sql", text)],
        &[
            ("table |users", "1_a.sql:2:14 users"),
            ("from |people", "2_a.sql:1:41 people"),
            ("select |name", "1_a.sql:2:29 name"),
            ("(select 1 from app.|orders", "1_a.sql:1:18 app.orders"),
            ("total, x from app.|orders", "one of 1_a.sql:1:18 app.orders"),
            (", |more", "2_a.sql:3:91 more"),
        ],
    );
}

/// A word in a body that no rule takes is an open question about the name, as anywhere else.
#[test]
fn a_body_that_nobody_can_read_leaves_its_words_open() {
    let deep = format!(
        "create function f() returns int language plpgsql as $$ begin return {}users{}; end $$;\n",
        "(".repeat(900),
        ")".repeat(900)
    );
    super::support::on_deep_stack(move || {
        let now = Fixture::new(&[SCHEMA, ("2_a.sql", &deep)]).now();
        assert_eq!(ask(&now, "2_a.sql", &deep, "|users"), ["Unresolved(Unsupported)"]);
    });
}

/// Every language has a table of its own, also in one folder.
#[test]
fn sql_shares_no_name_with_another_language_beside_it() {
    let files = [
        ("a.go", "package users\n\nvar users = 1\n\nfunc total() int { return users }\n"),
        ("b.py", "users = 1\n"),
        ("c.rb", "class Users; end\n"),
        ("d.sql", "create table users (id int);\nselect total(), id from users;\n"),
    ];
    check(&files, &[("from |users", "d.sql:1:14 users"), ("|total()", "External")]);
    let now = Fixture::new(&files).now();
    assert_eq!(ask(&now, "a.go", files[0].1, "return |users"), ["a.go:3:5 users"]);
}
