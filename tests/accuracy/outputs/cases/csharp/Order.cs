namespace Shop;

public interface IOrder
{
    int Total();
}

public partial class Order : IOrder
{
    public int Total()
    {
        return 7;
    }
}
