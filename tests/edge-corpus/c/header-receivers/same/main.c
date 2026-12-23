struct Item { struct Item *next; double value; }; // @def same_next=next @def same_value=value
typedef struct { int count; } Buf; // @def same_count=count
struct Noise {
  int next; // @def same_decoy_next=next
  int count; // @def same_decoy_count=count
  int value; // @def same_decoy_value=value
};
double use(struct Item *p, Buf *b) {
  (void)p->next; // @goto same_next @known-gap wrong_header_same_next observed=same_decoy_next
  (void)b->count; // @goto same_count @known-gap wrong_header_same_count observed=same_decoy_count
  return p->value; // @goto same_value @known-gap wrong_header_same_pointer observed=same_decoy_value
}
