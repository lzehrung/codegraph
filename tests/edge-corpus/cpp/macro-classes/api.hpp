#pragma once
#define API
#define ABI(level)

namespace demo { // @def macroNamespace=demo
struct Parent { // @def parentType=Parent
    int code() { return 7; } // @def inheritedCode=code
};
class API Widget final : public Parent { // @def exportedWidget=Widget @ref parentType
public:
    int run() { return code(); } // @def exportedRun=run
    struct API Nested {
        static int load() { return 11; } // @def exportedLoad=load
    };
};
struct API ABI(2) Packet { // @def packetType=Packet
    int value; // @def packetValue=value
};
template<class T>
class API Shelf { // @def shelfType=Shelf
public:
    int stored(int extra) { return sizeof(T) + extra; } // @def shelfStored=stored
    static int stored() { return sizeof(T); } // @def shelfStatic=stored
};
class Plain final : public Parent { // @def plainType=Plain @ref parentType
public:
    int run() { return code(); } // @def plainRun=run
    struct Nested {
        static int load() { return 11; }
    };
};
}
#define NOEXCEPT noexcept

namespace trailing {
class API TrailingWidget {
public:
    int run(int value) NOEXCEPT; // @def trailingRun=run
};
}
