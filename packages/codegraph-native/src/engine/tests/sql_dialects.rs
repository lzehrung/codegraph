//! Names that one database reads in another way than the next, and the order of files that only a folder shows.

use super::sql::check;
use super::support::{ask, declared_in, uses_of, Fixture};
use crate::engine::answers::{rename_references, Purpose};

/// Whether a list is complete, and whether the declaration can get the name `fresh`.
fn judged(files: &[(&str, &str)], path: &str, quote: &str, fresh: &str) -> (bool, bool) {
    let now = Fixture::new(files).now();
    let source = files.iter().find(|(each, _)| *each == path).unwrap().1;
    let renamed = rename_references(&now, declared_in(&now, path, source, quote), fresh, 1);
    let found = uses_of(&now, path, source, quote, Purpose::Read);
    let is_place = |each: &String| files.iter().any(|(path, _)| each.starts_with(path));
    (found.iter().all(is_place), renamed.doubts.is_empty() && renamed.obstacles.is_empty())
}

/// `dbo` and `main` are the usual schemas of other databases, and schemas like any other in PostgreSQL. Only a name without
/// a schema can stand for something in each of them.
#[test]
fn a_usual_schema_is_no_other_usual_schema() {
    for other in ["dbo", "main", "shop"] {
        let made = format!("create table public.a (id int);\ncreate table {other}.a (id int);\n");
        let read = format!("select x.id, y.id from public.a x join {other}.a y on x.id = y.id;\n");
        let column = other.len() + 15;
        let second = format!("one.sql:2:{column} {other}.a");
        check(
            &[("one.sql", &(made.clone() + &read))],
            &[("from public.|a", "one.sql:1:21 public.a"), (&format!("join {other}.|a"), &second)],
        );
        let (first, later) = made.split_once('\n').unwrap();
        let later = format!("{later}alter table {other}.a add note int;\n");
        let text = format!("{read}select note from {other}.a;\nselect note from public.a;\n");
        let files = [("1_a.sql", first), ("2_a.sql", &later[..]), ("3_a.sql", &text[..])];
        check(
            &files,
            &[
                ("from public.|a x", "1_a.sql:1:21 public.a"),
                (&format!("join {other}.|a"), &format!("2_a.sql:1:{column} {other}.a")),
                ("x.|id,", "1_a.sql:1:24 id"),
                (&format!("|note from {other}"), &format!("2_a.sql:2:{} note", other.len() + 20)),
                ("|note from public", "External"),
            ],
        );
    }
    // Nobody knows which one the connection finds.
    let both = ("1_a.sql", "create table public.a (id int);\ncreate table dbo.a (id int);\n");
    let text = "select id from a;\n";
    let now = Fixture::new(&[both, ("2_a.sql", text)]).now();
    assert!(ask(&now, "2_a.sql", text, "from |a")[0].starts_with("one of"));
    for quote in ["public.|a", "dbo.|a"] {
        assert!(!judged(&[both, ("2_a.sql", text)], "1_a.sql", quote, "fresh").0, "{quote}");
    }
}

/// Most projects write the schema in some places and leave it out in others.
#[test]
fn a_name_without_a_schema_stands_for_the_usual_one() {
    for schema in ["public", "dbo", "main"] {
        let changed = format!("alter table {schema}.a add note int;\n");
        let read = format!("select note, id from a;\nselect note, id from {schema}.a;\n");
        let note = format!("2_a.sql:1:{} note", schema.len() + 20);
        let files = [("1_a.sql", "create table a (id int);\n"), ("2_a.sql", &changed[..]), ("3_a.sql", &read[..])];
        for end in ["a;\nselect", &format!("{schema}.a")] {
            let of = |word: &str| format!("select note, id from {end}").replace(word, &format!("|{word}"));
            check(&files, &[(&of("note"), &note), (&of("id"), "1_a.sql:1:17 id")]);
        }
        let made = format!("create table {schema}.a (id int);\n");
        let files = [("1_a.sql", &made[..]), ("2_a.sql", "drop table a;\n"), ("3_a.sql", "select id from a;\n")];
        check(&files[..1], &[(&format!("{schema}.|a"), &format!("1_a.sql:1:{} {schema}.a", schema.len() + 15))]);
        check(&files, &[("from |a", "External")]);
    }
}

/// To PostgreSQL `"U"` is another name than `u`, and to SQLite the same.
#[test]
fn a_name_in_quotes_can_be_the_same_without_them() {
    let first = "create table people (id int, \"Number\" int);\ncreate table offices (id int);\n";
    for (text, quote) in [
        ("select U.id from people as \"U\";\n", "as |\"U"),
        ("with \"Recent\" as (select id from people) select id from recent;\n", "with |\"Recent"),
        ("with recent as (select id from people) select id from \"Recent\";\n", "with |recent"),
        ("select k from (select id as \"K\" from people) s;\n", "|\"K"),
        ("select id as \"K\" from people order by k;\n", "|\"K"),
    ] {
        let files = [("1_a.sql", first), ("2_a.sql", text)];
        assert_eq!(judged(&files, "2_a.sql", quote, "fresh"), (false, false), "{text}");
        let same =
            text.replace("U.", "\"U\".").replace("recent;", "\"Recent\";").replace("with recent", "with \"Recent\"");
        if same != text {
            let quote = if quote.contains("recent") { "with |\"Recent" } else { quote };
            assert_eq!(judged(&[("1_a.sql", first), ("2_a.sql", &same)], "2_a.sql", quote, "fresh").0, true, "{same}");
        }
    }
    // A new name can be taken in the same way.
    let join = "select x.id, \"Y\".id from people as x join offices as \"Y\" on x.id = \"Y\".id;\n";
    let files = [("1_a.sql", first), ("2_a.sql", join)];
    assert_eq!(judged(&files, "2_a.sql", "as |x", "y"), (true, false));
    assert_eq!(judged(&files, "2_a.sql", "as |x", "z"), (true, true));
    // A column and a table in other files.
    let made = "create table \"Orders\" (id int);\ncreate table bills (total int);\n";
    let text = "select number from people;\nselect \"Number\" from people;\nselect id from orders;\nselect \"Total\" from \"Bills\";\n";
    let files = [("1_a.sql", first), ("2_a.sql", made), ("3_a.sql", text)];
    check(
        &files,
        &[
            ("select |number", "one of 1_a.sql:1:30 Number"),
            ("select \"|Number", "1_a.sql:1:30 Number"),
            ("from |orders", "one of 2_a.sql:1:14 Orders"),
            ("from \"|Bills", "one of 2_a.sql:2:14 bills"),
            ("select \"|Total", "one of 2_a.sql:2:21 total"),
        ],
    );
    for (path, quote) in
        [("1_a.sql", "|\"Number"), ("2_a.sql", "|\"Orders"), ("2_a.sql", "table |bills"), ("2_a.sql", "|total")]
    {
        assert!(!judged(&files, path, quote, "fresh").0, "{quote}");
    }
}

/// `SELECT o FROM orders o` gives a column the name of the row, and others can read that.
#[test]
fn a_row_that_is_a_result_keeps_its_name() {
    let first = ("1_a.sql", "create table orders (id int);\n");
    for (text, safe) in [
        ("create view v as select o from orders o;\nselect (o).id from v;\n", false),
        ("select to_json(r) from (select o from orders o) r;\n", false),
        ("select o as item from orders o;\n", true),
        ("select o.id from orders o;\n", true),
    ] {
        assert_eq!(judged(&[first, ("2_a.sql", text)], "2_a.sql", "orders |o", "fresh").1, safe, "{text}");
    }
}

/// Migrations go on with the schema above their folder.
#[test]
fn migrations_change_the_schema_above_their_folder() {
    let schema = ("db/schema.sql", "create table books (id int, price int);\n");
    let read = ("db/q.sql", "select price from books;\n");
    let dropped = "alter table books drop column price;\nalter table books add column price text;\n";
    check(&[schema, ("db/migrations/001.sql", dropped), read], &[("|price", "db/migrations/001.sql:2:30 price")]);
    let renamed = "alter table books rename column price to cost;\nalter table books add column price int;\n";
    check(&[schema, ("db/migrations/001.sql", renamed), read], &[("|price", "db/migrations/001.sql:2:30 price")]);
    let files = [schema, ("db/migrations/001.sql", dropped), read];
    assert_eq!(judged(&files, "db/migrations/001.sql", "add column |price", "fresh").0, true);
    // Beside the schema nobody knows which one runs first.
    let files = [schema, ("db/001.sql", dropped), read];
    let now = Fixture::new(&files).now();
    assert!(!ask(&now, "db/q.sql", read.1, "|price")[0].starts_with("db/"));
    // Another folder has a table of its own.
    let other = ("other/migrations/001.sql", "create table books (price int);\nalter table books drop column price;\n");
    check(
        &[schema, other, ("db/q.sql", read.1)],
        &[("from |books", "one of other/migrations/001.sql:1:14 books + db/schema.sql:1:14 books")],
    );
}

/// SQL Server takes a hint in brackets, which looks like a call to PostgreSQL.
#[test]
fn a_hint_is_no_argument() {
    let first =
        ("1_a.sql", "create table a (id int);\ncreate function b(x int) returns int language sql as $$ select 1 $$;\n");
    let text = "select id from a (nolock);\nselect o.id from a o (nolock, rowlock) join a (index) on true;\nselect * from b(7);\n";
    check(
        &[first, ("2_a.sql", text)],
        &[
            ("from |a (nolock)", "one of 1_a.sql:1:14 a"),
            ("from |a o", "1_a.sql:1:14 a"),
            ("o.|id", "1_a.sql:1:17 id"),
            ("from |b", "1_a.sql:2:17 b"),
        ],
    );
}

/// The parser can give up on a whole text. Then each word between the statements can still change something.
#[test]
fn a_text_without_statements_leaves_its_words_open() {
    let first = ("1_a.sql", "create table a (id int);\ncreate table b (id int);\ncreate table c (id int);\n");
    let text = "create trigger t after insert on b begin insert into b values (1); end;;\ndrop table a cascade now;;\n) ) select id from a;\n";
    check(
        &[first, ("2_a.sql", text), ("3_a.sql", "select id from a;\nselect id from b;\nselect id from c;\n")],
        &[("from |a", "one of 1_a.sql:1:14 a"), ("from |b", "one of 1_a.sql:2:14 b"), ("from |c", "1_a.sql:3:14 c")],
    );
}

/// What stands behind a statement without a place belongs to it: `ENGINE=InnoDB`.
#[test]
fn a_torn_statement_declares_nothing_for_certain() {
    let first = "create table a (x int) engine=InnoDB;\ncreate table b (y int);\ncreate table c (z int);\n";
    let text = "select x from a;\nselect y from b;\nselect z from c;\n";
    let own = format!("{first}{text}");
    for files in [vec![("1_a.sql", first), ("2_a.sql", text)], vec![("2_a.sql", &own[..])]] {
        let path = files[0].0;
        let (a, x) = (format!("one of {path}:1:14 a"), format!("one of {path}:1:17 x"));
        let (b, c) = (format!("{path}:2:14 b"), format!("{path}:3:14 c"));
        check(&files, &[("from |a", &a), ("select |x", &x), ("from |b", &b), ("from |c", &c)]);
    }
}
