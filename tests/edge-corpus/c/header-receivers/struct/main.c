#include "a.h"
double use(struct Item *p) {
  (void)p->next; // @goto struct_next
  struct Item l = {0};
  (void)l.value; // @goto struct_value
  return p->value; // @goto struct_value
}
