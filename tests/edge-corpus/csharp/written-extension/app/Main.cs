using Lib;
using Tools;

namespace App;

class Main
{
    private Repo Repo = new Repo();
    int Call(Repo value) => value.Save(); // @goto save @ref save @not-ref decoySave
    int Static() => Repo.Flush(); // @goto flush @ref flush @not-ref decoyFlush
}
