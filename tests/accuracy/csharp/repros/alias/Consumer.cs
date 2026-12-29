using Box = Library.Box;
using X = Other;
namespace Library { public class Box { public class Inner { } } }
namespace Other { public class Box { public class Inner { } } }
class Consumer
{
    object One() => new Box.Inner();
    object Two() => new X::Box.Inner(); // X is not the other alias.
}
