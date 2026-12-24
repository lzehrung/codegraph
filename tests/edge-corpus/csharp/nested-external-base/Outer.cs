namespace Demo;

class Outer
{
    private Box Message = new Box();
    int Own() => Message.Length; // @goto decoy @ref decoy

    class Inner : System.Exception
    {
        public int Run() => Message.Length; // @goto not_found=Length @not-ref decoy @rename decoy unsafe
    }
}
