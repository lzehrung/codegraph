// Small SQL programs that put a name of each kind into each place where it can stand. Every program has a name that
// looks the same and means something else. The comments say what a name means; the databases have to agree.

// What every program starts with. The second table has the same columns.
const TABLES = [
  "create table orders ( -- @def orders",
  "  id integer primary key, -- @def order_id=id",
  "  buyer integer, -- @def order_buyer=buyer",
  "  total integer -- @def order_total=total",
  ");",
  "create table archive ( -- @def archive",
  "  id integer primary key, -- @def archive_id=id",
  "  buyer integer, -- @def archive_buyer=buyer",
  "  total integer -- @def archive_total=total",
  ");",
];
const VIEW = "create view recent as select id, buyer, total from orders; -- @def recent @goto orders";
const ORDERS = "@goto orders";
const TOTAL = "@goto order_total=total";

// Places of a table or a view. `{0}` is the name.
const READS = {
  from: "select id from {0};",
  join: "select archive.id from archive join {0} on true;",
  comma: "select archive.id from archive, {0};",
  qualifier: "select {0}.buyer from {0};",
  alias: "select a.buyer from {0} as a;",
  exists: "select id from archive where exists (select 1 from {0});",
  in: "select id from archive where id in (select id from {0});",
  scalar: "select (select max(id) from {0}) as top from archive;",
  derived: "select part.id from (select id from {0}) as part;",
  cte: "with part as (select id from {0}) select id from part;",
  union: "select id from archive union select id from {0};",
  insert_select: "insert into archive (id) select id from {0};",
  view: "create view later as select id from {0};",
};
const WRITES = {
  insert: "insert into {0} (id) values (1);",
  update: "update {0} set buyer = 1;",
  delete: "delete from {0};",
  reference: "create table lines (order_id integer references {0} (id));",
  index: "create index by_buyer on {0} (buyer);",
  alter: "alter table {0} add column note integer;",
  drop: "drop table {0};",
};
const WRITES_PG = {
  truncate: "truncate table {0};",
  comment: "comment on table {0} is 'x';",
  using: "delete from archive using {0} where archive.id = {0}.id;",
  update_from: "update archive set buyer = 1 from {0} where archive.id = {0}.id;",
  sql_body: "create function count_all() returns bigint language sql as $$ select count(*) from {0} $$;",
  pl_body: "create function count_all() returns void language plpgsql as $$ begin delete from {0}; end $$;",
};

// Places of the column `total` of `orders`.
const COLUMNS = {
  select: "select total from orders;",
  qualified: "select orders.total from orders;",
  aliased: "select o.total from orders o;",
  where: "select id from orders where total > 1;",
  order: "select total from orders order by total;",
  group: "select total from orders group by total;",
  on: "select 1 from orders join archive on orders.total = archive.id;",
  insert: "insert into orders (id, total) values (1, 1);",
  set: "update orders set total = 1;",
  index: "create index by_total on orders (total);",
  view: "create view later as select total from orders;",
  derived: "select part.total from (select total from orders) as part;",
  cte: "with part as (select total from orders) select total from part;",
  correlated: "select id from archive where exists (select 1 from orders where orders.total = archive.buyer);",
  rename: "alter table orders rename column total to amount;",
  drop: "alter table orders drop column total;",
};
const COLUMNS_PG = {
  returning: "delete from orders returning total;",
  conflict: "insert into orders (id) values (1) on conflict (id) do update set total = excluded.total;",
  check: "alter table orders add constraint positive check (total > 0);",
  comment: "comment on column orders.total is 'x';",
  copied: "create table later (like orders); select total from later;",
  inherited: "create table later () inherits (orders); select total from later;",
  type: "create function top() returns integer language plpgsql as $$ declare best orders.total%type; begin return best; end $$;",
  sql_body: "create function top() returns integer language sql as $$ select max(total) from orders $$;",
};

const FUNCTION =
  "create function twice(amount integer) returns integer language sql as $$ select amount * 2 $$; -- @def twice @def amount @goto amount";
const OVERLOAD =
  "create function twice(amount text) returns text language sql as $$ select amount || amount $$; -- @def twice_text=twice";
const CALLS = {
  select: "select {0}(1);",
  column: "select {0}(total) from orders;",
  where: "select id from orders where {0}(id) > 1;",
  nested: "select {0}({0}(1));",
  from: "select * from {0}(1);",
  default: "alter table orders alter column total set default {0}(1);",
  check: "alter table orders add constraint small check ({0}(total) < 10);",
  view: "create view later as select {0}(id) as double_id from orders;",
  sql_body: "create function four(n integer) returns integer language sql as $$ select {0}({0}(n)) $$;",
  pl_body: "create function four(n integer) returns integer language plpgsql as $$ begin return {0}(n); end $$;",
  drop: "drop function {0}(integer);",
};

// Names that only one statement knows, with the same name one level further in or out.
const LOCALS = {
  alias:
    "select o.id from orders o where exists (select 1 from archive a where a.id = o.id); -- @def o @def a @goto o @goto a",
  inner_alias: [
    "select x.id -- @goto outer_x=x",
    "from orders x -- @def outer_x=x",
    "where exists (",
    "  select x.id -- @goto inner_x=x",
    "  from archive x -- @def inner_x=x",
    ");",
  ].join("\n"),
  cte: "with part as (select id from orders) select part.id from part; -- @def part @goto part",
  cte_hides: [
    "with archive as (select id from orders) -- @def hidden=archive",
    "select id from archive; -- @goto hidden=archive @not-ref archive",
    "select id from archive; -- @goto archive",
  ].join("\n"),
  output: "select part.worth from (select total as worth from orders) as part; -- @def worth @goto worth @def part",
  order_output: "select id as rank from orders order by rank; -- @def rank @goto rank",
};
const LOCALS_PG = {
  procedure: [
    "create procedure clear(below integer) language sql as $$ delete from orders where id < below $$; -- @def clear @def below @goto below",
    "call clear(1); -- @goto clear",
  ].join("\n"),
  parameter:
    "create function pick(wanted integer) returns bigint language sql as $$ select count(*) from orders where id = wanted $$; -- @def wanted @goto wanted",
  variable: [
    "create function pick() returns bigint language plpgsql as $$",
    "declare found_rows bigint; -- @def found_rows",
    "begin",
    "  select count(*) into found_rows from orders; -- @goto found_rows",
    "  return found_rows; -- @goto found_rows",
    "end $$;",
  ].join("\n"),
};

// One table over several files: each name means what the database holds at that moment.
const MIGRATIONS = {
  rename_table: [
    ["create table purchase (id integer); -- @def purchase", "select id from purchase; -- @goto purchase"],
    ["alter table purchase rename to bill; -- @goto purchase @def bill"],
    ["select id from bill; -- @goto bill"],
  ],
  recreate: [
    ["create table bill (id integer); -- @def first_bill=bill", "select id from bill; -- @goto first_bill=bill"],
    ["drop table bill; -- @goto first_bill=bill", "create table bill (id integer); -- @def second_bill=bill"],
    ["select id from bill; -- @goto second_bill=bill"],
  ],
  rename_column: [
    ["create table bill (id integer, total integer); -- @def bill @def total"],
    ["alter table bill rename column total to amount; -- @goto bill @goto total @def amount"],
    ["select amount from bill; -- @goto amount @goto bill"],
  ],
  add_column: [
    ["create table bill (id integer); -- @def bill"],
    ["alter table bill add column paid integer; -- @goto bill @def paid"],
    ["select paid from bill; -- @goto paid @goto bill"],
  ],
  index: [
    ["create table bill (id integer); -- @def bill", "create index by_id on bill (id); -- @def by_id @goto bill"],
    ["drop index by_id; -- @goto by_id"],
  ],
  view: [
    [
      "create table bill (id integer); -- @def bill",
      "create view open_bill as select id from bill; -- @def first_open=open_bill",
    ],
    [
      "drop view open_bill; -- @goto first_open=open_bill",
      "create view open_bill as select id from bill; -- @def second_open=open_bill",
    ],
    ["select id from open_bill; -- @goto second_open=open_bill"],
  ],
};
const MIGRATIONS_PG = {
  replace_function: [
    ["create function tax() returns integer language sql as $$ select 1 $$; -- @def tax"],
    ["create or replace function tax() returns integer language sql as $$ select 2 $$; -- @def tax_again=tax"],
    ["select tax(); -- @goto tax_again=tax"],
  ],
  schema: [
    ["create schema app; -- @def app", "create schema old; -- @def old"],
    [
      "create table app.bill (id integer); -- @def app_bill=bill @goto app",
      "create table old.bill (id integer); -- @def old_bill=bill @goto old",
    ],
    [
      "select id from app.bill; -- @goto app_bill=bill @goto app",
      "select bill.id from old.bill; -- @goto old_bill=bill",
    ],
  ],
  constraint: [
    ["create table bill (id integer, constraint small check (id < 9)); -- @def bill @def small"],
    ["create table note (id integer, constraint small check (id < 9)); -- @def note @def note_small=small"],
    ["alter table bill drop constraint small; -- @goto small @goto bill"],
    [
      "alter table bill add constraint once unique (id); -- @def once",
      "insert into bill values (1) on conflict on constraint once do nothing; -- @goto once",
    ],
  ],
  trigger: [
    ["create table bill (id integer); -- @def bill", "create table note (id integer); -- @def note"],
    ["create function stamp() returns trigger language plpgsql as $$ begin return new; end $$; -- @def stamp"],
    [
      "create trigger touch before insert on bill for each row execute function stamp(); -- @def touch @goto bill @goto stamp",
    ],
    [
      "create trigger touch before insert on note for each row execute function stamp(); -- @def note_touch=touch @goto note",
    ],
    [
      "alter table bill disable trigger touch; -- @goto touch @goto bill",
      "drop trigger touch on bill; -- @goto touch @goto bill",
    ],
  ],
};

export function sqlPlaces() {
  const programs = [];
  function add(kind, place, files, engines = ["postgres", "sqlite"]) {
    for (const engine of engines) {
      const texts = files.map((lines, i) => [`${i + 1}_${i ? "next" : "schema"}.sql`, `${lines.join("\n")}\n`]);
      const id = `program-${engine === "sqlite" ? "sqlite-" : ""}${kind}-${place}`;
      programs.push({ id, engine, files: Object.fromEntries(texts), run: true });
    }
  }
  const each = (table, callback, engines) => {
    for (const [place, text] of Object.entries(table)) callback(place, text, engines);
  };
  const read = (name, target, first) => (place, text, engines) =>
    add(name, place, [first, [`${text.replaceAll("{0}", name)} ${target}`]], engines);
  for (const table of [READS, WRITES]) each(table, read("orders", `-- ${ORDERS} @not-ref archive_total`, TABLES));
  each(WRITES_PG, read("orders", `-- ${ORDERS}`, TABLES), ["postgres"]);
  each(READS, read("recent", "-- @goto recent", [...TABLES, VIEW]));
  const column = (place, text, engines) => add("total", place, [TABLES, [`${text} -- ${TOTAL}`]], engines);
  each(COLUMNS, column);
  each(COLUMNS_PG, column, ["postgres"]);
  const call = (place, text, engines) =>
    add("twice", place, [[...TABLES, FUNCTION], [`${text.replaceAll("{0}", "twice")} -- @goto twice`]], engines);
  each(CALLS, call, ["postgres"]);
  add(
    "twice",
    "overload",
    [
      [FUNCTION, OVERLOAD],
      ["select twice(1); -- @goto twice", "select twice('a'::text); -- @goto twice_text=twice"],
    ],
    ["postgres"],
  );
  const local = (place, text, engines) => add("local", place, [TABLES, [text]], engines);
  each(LOCALS, local);
  each(LOCALS_PG, local, ["postgres"]);
  const migration = (place, files, engines) => add("migration", place, files, engines);
  each(MIGRATIONS, migration);
  each(MIGRATIONS_PG, migration, ["postgres"]);
  return programs;
}
