#include "a.h"
double use(const Item * const item, Item *p) {
  (void)p->next; // @goto typedef_next
  Item l = {0};
  (void)l.value; // @goto typedef_value
  return item->value; // @goto typedef_value
}
double loc(Item *initial) {
  Item *q = initial;
  return q->value; // @goto typedef_value
}
