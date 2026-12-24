#include "a.h"
double use(Item *p) {
  (void)p->count; // @goto anon_count
  Item l = {0};
  (void)l.value; // @goto anon_value
  return p->value; // @goto anon_value
}
