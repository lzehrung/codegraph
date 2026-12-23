#pragma once
#define EDGE_SCALE(value) ((value) * 2) // macros are preprocessor text; navigation may not resolve expansions
namespace orbit {
namespace detail {
class Base { // @def baseType=Base @coverage baseType partial
public:
    int step(int amount); // @def step
    int step(double amount); // @def stepDouble=step
};
int pick(int amount); // @def pick
int pick(double amount); // @def pickDouble=pick
int choose(void); // @def chooseVoid=choose
int choose(int amount); // @def chooseInt=choose
int arrayPick(int values[]); // @def arrayPick
int ambiguous(); // @def ambiguousZero=ambiguous
int ambiguous(int value = 0); // @def ambiguousDefault=ambiguous
int only(int value); // @def singleArity=only
}
namespace model {
using detail::Base; // @ref baseType
class Worker : public detail::Base { // @def workerType=Worker @goto baseType=Base @coverage workerType complete
public:
    int run(int amount); // @def run
    int run(double amount); // @def runDouble=run
    static int instances; // @def instances
    static int make(); // @def make @coverage make partial
    template <typename T> T convert(T value); // @def convert
};
template <typename T>
T identity(T value) { return value; } // @def identity @coverage identity complete
namespace nested {
int launch(Worker& worker); // @def launch
}
}
}
namespace orbit_alias = orbit;

namespace prototypes {
int count(); // @def prototypeCount=count
void reset(int count); // @def prototypeParameter=count
inline int read() { return count(); } // @ref prototypeCount @goto prototypeCount=count @not-ref prototypeParameter
}

namespace forwarded {
struct Reader; // @def readerForward=Reader
struct Reader { int height() const; }; // @def forwardHeight=height
inline int read(Reader* node) { return node->height(); } // @ref forwardHeight @goto forwardHeight=height
}

namespace loops {
struct Node {
    const Node* next() const;
    int height() const; // @def loopHeight=height
};
inline void walk(const Node (&nodes)[2], const Node* start) {
    for (const Node* node = start; node; node = node->next()) node->height(); // @ref loopHeight @goto loopHeight=height @not-ref forwardHeight
    for (const Node& node : nodes) node.height(); // @ref loopHeight @goto loopHeight=height @not-ref forwardHeight
}
}
