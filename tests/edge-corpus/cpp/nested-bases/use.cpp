#include "host.hpp"
struct Plain : Host::Base {
  int all() { return run() + this->total + Host::Base::run(); } // @ref host_run @goto host_total=total
};
struct Two : Host::Deep::Core {
  int all() { return spin(); } // @goto core_spin=spin @ref core_spin
};
struct Boxed : Box<int>::Item {
  int all() { return open(); } // @goto item_open=open @ref item_open
};
namespace app {
struct Host { struct Other { int run(); }; };
// `app::Host` hides the global class and has no `Base`.
struct Hidden : Host::Base {
  int all() { return run(); } // @goto not_found=run @not-ref host_run
};
struct Global : ::Host::Base {
  int all() { return run(); } // @goto host_run=run @ref host_run
};
struct Tray { struct Slot { int fill(); }; }; // @def tray_fill=fill
struct Inner : Tray::Slot {
  int all() { return fill(); } // @goto tray_fill=fill @ref tray_fill @not-ref slot_fill
};
}
struct Outer : lib::Shelf::Slot {
  int all() { return fill(); } // @goto slot_fill=fill @ref slot_fill @not-ref tray_fill
};
using namespace lib;
struct Opened : Shelf::Slot {
  int all() { return fill(); } // @goto slot_fill=fill @ref slot_fill
};
