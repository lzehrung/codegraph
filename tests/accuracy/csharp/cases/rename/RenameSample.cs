class RenameSample
{
    public static int /*def:fee*/Fee = 7;
    public static int /*def:reading*/Reading()
    {
        int Price = 2;
        return /*at:feeUse*/ /*use:fee*/Fee + Price;
    }
    public static int /*def:alone*/Alone() => 4;
}

interface IQuote { int Price() => 7; }
class Quote : IQuote
{
    // Renaming to Price silently replaces the default interface implementation.
    public int /*def:other*/Other() => 2;
}

class Pair
{
    public int /*def:before*/Before(int /*def:argument*/amount) => amount;
    public int Read() => /*at:beforeUse*/ /*use:before*/Before(/*at:argumentUse*/ /*use:argument*/amount: 1);
}
