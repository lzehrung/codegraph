#include "a.h"
double use(struct Item *p) {
  (void)p->next; // @goto struct_next @known-gap missing_header_struct_next observed=not_found
  struct Item l = {0};
  (void)l.value; // @goto struct_value @known-gap missing_header_struct_local observed=not_found
  return p->value; // @goto struct_value @known-gap missing_header_struct_pointer observed=not_found
}
