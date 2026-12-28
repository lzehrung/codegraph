enum Color { Red }
class Paint
{
    public Color Color { get; set; } = Color.Red;
    public string Describe() => Color.ToString() + Color.Red;
    // The first Color in Describe is the property, the second is the enum.
}
