using System;
class Outer
{
    string Message = "outer";
    class Inner : Exception
    {
        public string Read() => Message; // Exception.Message, not Outer.Message.
    }
}
