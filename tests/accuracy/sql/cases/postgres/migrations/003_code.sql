create view shop.big_orders as -- @def big_orders
  select o.id, o.amount as worth, c.name -- @goto purchase_id=id @goto amount @def worth @goto customer_name=name @goto o @goto c
  from shop.orders o -- @goto orders @def o
  join shop.customers c on c.id = o.customer_id; -- @goto customers @def c @goto c @goto o @goto buyer=customer_id @goto customer_id=id

create function shop.spent(customer integer, name text default '') returns numeric language sql as $$ -- @def spent @def customer @def spent_name=name
  select sum(amount) from shop.orders where customer_id = customer -- @goto amount @goto orders @goto buyer=customer_id @goto customer
$$;

-- The same name with other types.
create function shop.spent(region_name text) returns numeric language sql as $$ -- @def spent_region=spent @def region_name
  select sum(shop.spent(c.id)) from shop.customers c -- @goto customer_id=id @goto spent @not-ref spent_region
  where c.region = spent.region_name -- @goto spent_region=spent @goto region_name @goto region
$$;

create function shop.stamp() returns trigger language plpgsql as $$ -- @def stamp
declare
  amount_before numeric; -- @def amount_before
  row shop.customers%rowtype; -- @def row @goto customers
begin
  select * into row from shop.customers where id = new.customer_id; -- @goto row @goto customers @goto customer_id=id @goto buyer=customer_id
  amount_before := old.amount; -- @goto amount_before @goto amount
  new.note := row.name; -- @goto note @goto row @goto customer_name=name
  if amount_before > shop.spent(row.id) then -- @goto amount_before @goto spent @goto row @goto customer_id=id
    raise notice 'amount %', amount_before; -- @goto amount_before
  end if;
  return new;
end $$;

create function touch() returns trigger language plpgsql as $$ begin return new; end $$; -- @def touch_function=touch

create trigger touch before update of amount on shop.orders -- @def touch @goto amount @goto orders
  for each row when (new.amount > 1) execute function shop.stamp(); -- @goto amount @goto stamp
create trigger touch before update on shop.customers -- @def customers_touch=touch @goto customers
  for each row execute function touch(); -- @goto touch_function=touch

create policy own_orders on shop.orders using ( -- @def own_orders @goto orders
  customer_id in (select id from shop.customers where region = 'x') -- @goto buyer=customer_id @goto customer_id=id @goto customers @goto region
);

create or replace function shop.stamp() returns trigger language plpgsql as $$ -- @def stamp_again=stamp
begin
  return new;
end $$;
drop trigger touch on shop.customers; -- @goto customers_touch=touch @goto customers
comment on function shop.spent(region_name text) is 'By region.'; -- @goto spent_region=spent @goto region_name
create type shop.point as (x integer, y integer); -- @def point
create function shop.origin() returns shop.point language sql as $$ select (0, 0)::shop.point $$; -- @def origin @goto point
create table shop.pairs ( -- @def pairs
  primary key (first, second), -- @goto first @goto second
  first integer, -- @def first
  second integer -- @def second
);
create table shop.notes (body text, kind text); -- @def notes @def body @def kind
do $$
begin
  alter table shop.notes rename column kind to topic; -- @goto notes @goto kind @def topic
end
$$;
create function shop.longest(words text[]) returns text language plpgsql as $$ -- @def longest @def words
declare
  word text; -- @def word
  word_length integer; -- @def word_length
begin
  select w into word from unnest(words) as w order by length(w) desc limit 1; -- @def w @goto w @goto words @goto word
  word_length := length(word); -- @goto word_length @goto word
  return substring(word from word_length); -- @goto word @goto word_length
end
$$;
create function shop.joined(so_far text, next_one text) returns text language sql as $$ select concat(so_far, next_one) $$; -- @def joined @def so_far @def next_one @goto so_far @goto next_one
create aggregate shop.join_all(text) (sfunc = shop.joined, stype = text); -- @def join_all @goto joined
create function shop.all_set(props text[]) returns boolean language plpgsql as $$ -- @def all_set @def props @goto shop
begin
  return (select bool_and(key > '') from unnest(props) key); -- @def set_key=key @goto props
end $$;
