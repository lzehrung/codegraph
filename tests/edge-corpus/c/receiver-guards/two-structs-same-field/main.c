struct A { int value; }; // @def two_structs_same_field=value
struct B { int value; }; // @def two_structs_same_field_decoy=value
int run(struct A *p) {
  return p->value; // @goto two_structs_same_field @known-gap wrong_two_structs_same_field observed=two_structs_same_field_decoy
}
