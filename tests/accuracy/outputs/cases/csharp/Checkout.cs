using Purchase = Shop.Order;
using Shop;

public static class Checkout
{
    public static int Run()
    {
        Purchase order = Purchase.Create();
        return order.Total() + order.Total("USD") + order.Double();
    }
}
