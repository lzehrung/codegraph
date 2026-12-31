create schema shop; -- @def shop
create schema archive; -- @def archive

create type shop.state as enum ('open', 'paid'); -- @def state @goto shop
create sequence shop.numbers; -- @def numbers

create table shop.customers ( -- @def customers @goto shop
  id integer primary key, -- @def customer_id=id
  name text not null, -- @def customer_name=name
  region text, -- @def region
  constraint named check (length(name) > 0) -- @def customer_named=named @goto customer_name=name
);

create table shop.purchases ( -- @def purchases @goto shop
  id integer default nextval('shop.numbers') primary key, -- @def purchase_id=id
  customer_id integer references shop.customers (id), -- @def buyer=customer_id @goto customers @goto customer_id=id
  total numeric, -- @def total
  state shop.state, -- @def purchase_state=state
  constraint named check (total >= 0), -- @def purchase_named=named @goto total
  unique (customer_id, total) -- @goto buyer=customer_id @goto total
);

-- The same names in another schema.
create table archive.customers ( -- @def old_customers=customers @goto archive
  id integer, -- @def old_id=id
  name text -- @def old_name=name
);

create index by_customer on shop.purchases (customer_id) where total > 10; -- @def by_customer @goto purchases @goto buyer=customer_id @goto total
create index customers_by_name on archive.customers (lower(name)); -- @def customers_by_name @goto old_customers=customers @goto old_name=name
create table scratch (id integer); -- @def scratch
create table "Mixed Case" ("Id" integer, id integer); -- @def quoted_id=Id @def plain_id=id
