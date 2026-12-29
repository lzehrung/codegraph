namespace Shop;

public partial class Order
{
    public int Total(string currency) => currency.Length;
    public static Order Create() => new Order();
}

public static class OrderExtensions
{
    public static int Double(this Order order) => order.Total() * 2;
}
