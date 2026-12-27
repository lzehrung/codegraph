namespace Demo;

class Outer
{
    private string Message = "own"; // @def field=Message
    string Own() => Message; // @goto field @ref field

    class Inner : System.Exception
    {
        // The inherited `Exception.Message` hides the outer field.
        public string Text() => Message; // @goto not_found=Message @known-gap wrong_nested_outside_base_field observed=field
        public string Again() => Message; // @not-ref field @known-gap wrong_nested_outside_base_field observed=present
    }
}
