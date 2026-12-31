alter table orders rename column total to amount; -- @goto orders @goto total @def amount
alter table orders add column note text; -- @goto orders @def note
select b.worth from big b where worth > 3 order by worth; -- @def b @goto b @goto big @goto worth
with users as (select id, note from orders) -- @def hidden=users @goto order_id=id @goto note @goto orders
select users.note from users; -- @goto hidden=users @goto note
select x.id from users as x where exists ( -- @def outer_x=x @goto outer_x=x @goto users @goto user_id=id
  select 1 from orders as x where x.amount > 1 -- @def inner_x=x @goto inner_x=x @goto orders @goto amount
);
alter table users rename to people; -- @goto users @def people
select name from people; -- @goto people @goto user_name=name
drop table orders; -- @goto orders
create table orders (id integer); -- @def orders_again=orders
insert into orders (id) select id from people; -- @goto orders_again=orders @goto people
with picked(name) as (values ('a')) -- @def picked @def picked_name=name
select picked.name from picked left join people using (name); -- @goto picked @goto people
