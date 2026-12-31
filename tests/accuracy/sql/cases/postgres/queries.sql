-- A query in WITH hides the table of the same name.
with customers as ( -- @def hidden=customers
  select id, name from archive.customers -- @goto old_customers=customers @goto old_id=id @goto old_name=name
)
select customers.name from customers; -- @goto hidden=customers @goto old_name=name

-- One alias on two levels.
select x.worth -- @goto outer_x=x @goto worth
from shop.big_orders x -- @def outer_x=x @goto big_orders
where exists (
  select 1 from shop.customers x where x.id = 1 -- @def inner_x=x @goto inner_x=x @goto customers @goto customer_id=id
)
order by worth; -- @goto worth

select name as amount -- @def label=amount @goto customer_name=name
from shop.customers -- @goto customers
order by amount; -- @goto label=amount

select region as name from shop.customers order by name; -- @def by_region=name @goto by_region=name @goto region
select part.top from (select max(amount) as top from shop.orders) as part; -- @def top @def part @goto part @goto top @goto amount
select id, amount from shop.orders join shop.big_orders using (id); -- @goto purchase_id=id @goto amount
insert into shop.orders as target (id, amount) values (1, 2) -- @def target @goto orders @goto purchase_id=id @goto amount
on conflict (id) do update set amount = excluded.amount + target.amount -- @goto purchase_id=id @goto amount @goto target
returning target.amount as final; -- @def final @goto target @goto amount
select "Id" from "Mixed Case"; -- @goto quoted_id=Id
select shop.spent(1); -- @goto spent
select shop.spent('north'::text); -- @goto spent_region=spent
select shop.spent(customer => 1, name => 'x'); -- @goto spent @goto customer @goto spent_name=name
select 'open'::shop.state, nextval('shop.numbers'); -- @goto state
select missing from shop.orders;
select shop.join_all(topic) from shop.notes; -- @goto join_all @goto topic @goto notes
with first_one as (select n.topic from shop.notes n group by n.topic) -- @def first_one @def inner_n=n @goto inner_n=n @goto notes @goto topic
select n.amount from first_one join shop.orders n on true group by n.amount; -- @def second_n=n @goto second_n=n @goto orders @goto amount @goto first_one
create temporary table draft (id integer); -- @def draft
drop table draft; -- @goto draft
create domain shop."Label" as text; -- @def quoted_type=Label
select 'x'::shop."Label"; -- @goto quoted_type=Label
