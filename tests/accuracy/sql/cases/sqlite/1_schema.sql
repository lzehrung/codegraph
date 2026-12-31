create table users ( -- @def users
  id integer primary key, -- @def user_id=id
  name text not null, -- @def user_name=name
  check (length(name) > 0) -- @goto user_name=name
);
create table orders ( -- @def orders
  id integer primary key, -- @def order_id=id
  buyer integer references users (id), -- @def buyer @goto users @goto user_id=id
  total real, -- @def total
  unique (buyer, total) -- @goto buyer @goto total
);
create index by_buyer on orders (buyer) where total > 5; -- @def by_buyer @goto orders @goto buyer @goto total
create view big as -- @def big
  select o.id, o.total as worth, u.name -- @goto o @goto u @goto order_id=id @goto total @def worth @goto user_name=name
  from orders o join users as u on u.id = o.buyer; -- @goto orders @goto users @def o @def u @goto o @goto u @goto user_id=id @goto buyer
create trigger bump after update of total on orders when new.total > 1 begin -- @def bump @goto total @goto orders
  update users set name = upper(name) where id = new.buyer; -- @goto users @goto user_name=name @goto user_id=id @goto buyer
end;
