#include "middle.hpp"

namespace app {
class Derived : private Base { // @goto appBase=Base @not-ref noiseBase
public:
  int use() {
    int n = run(); // @goto appRun=run @ref appRun @not-ref noiseRun
    n += this->run(); // @goto appRun=run @ref appRun @not-ref noiseRun
    n += Base::run(); // @goto appRun=run @ref appRun @not-ref noiseRun @rename appRun unsafe
    return n + count; // @goto appCount=count @ref appCount @not-ref noiseCount
  }
};
int Child::use_chain() {
  return read(); // @goto chainRead=read @ref chainRead @not-ref noiseRead @not-ref middleDecoyRead @rename chainRead safe
}
struct Outer {
  struct Inside { int nested() { return 1; } }; // @def innerBase=Inside @def innerNested=nested
  struct DerivedNested : Inside { // @goto innerBase=Inside
    int use_nested() { return Inside::nested(); } // @goto innerNested=nested @ref innerNested @not-ref noiseNested @rename innerNested safe
  };
};
}
namespace app::detail {
struct Compact : Base { // @goto appBase=Base @not-ref noiseBase
  int use_outer() { return this->count; } // @goto appCount=count @ref appCount @not-ref noiseCount @rename appCount safe
};
}
namespace app { namespace detail {
struct Expanded : LocalBase { // @goto localBase=LocalBase
  int use_local() { return this->visit(); } // @goto localVisit=visit @ref localVisit @not-ref noiseVisit @rename localVisit safe
};
struct Specialized : Generic<int> { // @goto appGeneric=Generic
  int use_template() { return this->measure(); } // @goto appMeasure=measure @ref appMeasure @not-ref noiseMeasure @rename appMeasure safe
};
} }
namespace app {
struct PartlyQualified : detail::LocalBase { // @goto localBase=LocalBase
  int use_partial() {
    int value = visit(); // @goto localVisit=visit @ref localVisit
    return value + detail::LocalBase::visit(); // @goto localVisit=visit @ref localVisit @not-ref noiseVisit
  }
};
}
