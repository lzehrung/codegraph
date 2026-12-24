namespace app {
struct Base { // @def appBase=Base
  int run() { return 1; } // @def appRun=run @coverage appRun partial
  int count = 2; // @def appCount=count
};
struct Root { // @def chainRoot=Root
  int read() { return 1; } // @def chainRead=read
};
template<class T> struct Generic { // @def appGeneric=Generic
  int measure() { return 1; } // @def appMeasure=measure
};
}
namespace app::detail {
struct LocalBase { // @def localBase=LocalBase
  int visit() { return 3; } // @def localVisit=visit
};
}
namespace noise {
struct Base { int run() { return -1; } int count = -2; }; // @def noiseRun=run @coverage noiseRun partial @def noiseCount=count @def noiseBase=Base
struct Root { int read() { return -1; } }; // @def noiseRead=read
struct Middle { int read() { return -2; } }; // @def middleDecoyRead=read
struct LocalBase { int visit() { return -3; } }; // @def noiseVisit=visit
template<class T> struct Generic { int measure() { return -1; } }; // @def noiseMeasure=measure
struct Inside { int nested() { return -1; } }; // @def noiseNested=nested
}
