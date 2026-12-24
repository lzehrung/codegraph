#pragma once
struct Host {
  struct Base { int run(); int total; }; // @def host_run=run @def host_total=total
  struct Deep { struct Core { int spin(); }; }; // @def core_spin=spin
};
template <typename T> struct Box {
  struct Item { int open(); }; // @def item_open=open
};
namespace lib {
struct Shelf { struct Slot { int fill(); }; }; // @def slot_fill=fill
}
