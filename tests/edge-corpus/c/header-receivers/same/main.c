struct Item { struct Item *next; double value; }; // @def same_next=next @def same_value=value
typedef struct { int count; } Buf; // @def same_count=count
struct Noise {
  int next; // @def same_decoy_next=next
  int count; // @def same_decoy_count=count
  int value; // @def same_decoy_value=value
};
double use(struct Item *p, Buf *b) {
  (void)p->next; // @goto same_next
  (void)b->count; // @goto same_count
  return p->value; // @goto same_value
}
