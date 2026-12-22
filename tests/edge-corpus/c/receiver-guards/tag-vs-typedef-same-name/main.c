struct Item { int value; }; // @def tag_vs_typedef_same_name=value
typedef struct Other { int value; } Item; // @def tag_vs_typedef_same_name_decoy=value
int run(struct Item *q) {
  return q->value; // @goto tag_vs_typedef_same_name @known-gap wrong_tag_vs_typedef_same_name observed=tag_vs_typedef_same_name_decoy
}
