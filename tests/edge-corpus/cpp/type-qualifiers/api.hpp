#pragma once
#define LIB_API

namespace studio { // @def studioNamespace=studio
class LIB_API Widget { // @def widgetClass=Widget @coverage widgetClass partial
public:
    explicit Widget(int value); // @def widgetConstructor=Widget
    ~Widget(); // @def widgetDestructor=Widget @goto widgetDestructor=Widget @not-ref widgetClass
    static int make(); // @def staticMake=make
    enum class Mode { Quiet, Loud }; // @def nestedWidgetMode=Mode
};
using Count = int; // @def countAlias=Count
}

namespace decoy {
inline int Widget(int value) { return value; } // @def decoyFunction=Widget
inline int make() { return -1; } // @def decoyMake=make
enum class Mode { Quiet, Loud }; // @def decoyMode=Mode
inline int b; // @def decoyObject=b
inline int f() { return -1; } // @def decoyFunctionF=f
}

namespace aggregate {
struct Widget { int value; }; // @def aggregateWidget=Widget
}

namespace ordinary {
class A { public: int value; };
class A b; // @def ordinaryObject=b
struct A f(); // @def ordinaryFunction=f
inline auto read_b() { return &b; } // @goto ordinaryObject=b @ref ordinaryObject @not-ref decoyObject
inline auto call_f() { return f(); } // @goto ordinaryFunction=f @ref ordinaryFunction @not-ref decoyFunctionF
}
