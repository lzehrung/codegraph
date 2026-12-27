class Store
{
    public string Save() => "saved"; // @def save=Save @coverage save complete @known-gap foreign_parse_error_partial observed=partial
}

class Draft
{
    public string Save() => "draft"; // @def decoy=Save
}

class Program
{
    static void Main()
    {
        var store = new Store();
        System.Console.WriteLine(store.Save()); // @goto save @ref save @not-ref decoy
    }
}
