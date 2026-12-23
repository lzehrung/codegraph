#include "a.h"
double use(const Item * const item, Item *p) {
  (void)p->next; // @goto typedef_next @known-gap missing_header_typedef_next observed=not_found
  Item l = {0};
  (void)l.value; // @goto typedef_value @known-gap missing_header_typedef_local observed=not_found
  return item->value; // @goto typedef_value @known-gap missing_header_typedef_pointer observed=not_found
}
double loc(Item *initial) {
  Item *q = initial;
  return q->value; // @goto typedef_value @known-gap missing_header_typedef_pointer_local observed=not_found
}
