namespace App;

class Use
{
    public int Right() => Core.ScopeMix.Mix(1);
    public int Broken() => Core.ScopeMix.Mix(1, 2); // Needs an instance even before rename.
}
