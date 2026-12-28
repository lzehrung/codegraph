interface IRead { int Read(); }
class Box : IRead { public int Read() => 7; }
class Use : IRead
{
    int IRead.Read() => 3;
    public int Read() => 2;
    int Run(Box box, IRead other) => box./* receiver */Read() + other./* receiver */Read() + ((IRead)this)./* cast */Read();
    // The calls pick Box.Read and the interface contract, not Use.Read.
}
