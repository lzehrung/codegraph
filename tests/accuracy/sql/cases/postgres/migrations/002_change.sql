alter table shop.purchases rename to orders; -- @goto purchases @def orders
alter table shop.orders rename column total to amount; -- @goto orders @goto total @def amount
alter table shop.orders
  add column if not exists note text, -- @def note
  add constraint noted check (note <> ''); -- @def noted @goto note
alter table shop.orders drop constraint named; -- @goto purchase_named=named @not-ref customer_named
drop table scratch; -- @goto scratch
create table scratch (id integer, extra integer); -- @def scratch_again=scratch @def scratch_id=id @def extra
create table if not exists scratch (id integer); -- @def scratch_skipped=scratch
insert into scratch (id, extra) values (1, 2); -- @goto scratch_again=scratch @goto scratch_id=id @goto extra
comment on column shop.orders.amount is 'What the customer pays, not archive.customers.'; -- @goto orders @goto amount
