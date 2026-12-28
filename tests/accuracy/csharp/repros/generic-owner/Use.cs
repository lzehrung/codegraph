namespace App { public class Owner<T> { public class Inner { } } }
namespace App.Owner { public class Inner { } }
class Use
{
    App.Owner<int>.Inner? value; // The type Owner<T>, not namespace App.Owner.
}
