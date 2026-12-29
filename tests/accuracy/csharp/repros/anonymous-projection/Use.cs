class Use
{
    string Run()
    {
        var Name = "ann";
        var view = new { Name };
        return view.Name;
        // Renaming the local needs Name = next to preserve the projected name.
    }
}
