#pragma once
namespace other {
struct Parent { int code() { return -7; } };
class Widget { // @def otherWidget=Widget
public:
    int run() { return -1; } // @def otherRun=run
};
template<class T> class Shelf {
public:
    static int stored() { return -1; } // @def otherStored=stored
};
class TrailingWidget { public: int run(int value) { return value; } }; // @def otherTrailingRun=run
}
