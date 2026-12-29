package p;

/** Rates used by {@link Price} and {@link #getAmount()}. */
public class JavaRates {
    public int getAmount() { return 7; }

    /** @param amount the value bounded by {@link #getAmount()} */
    public int bound(int amount) { return Math.min(amount, getAmount()); }

    public int total() {
        return new Price(2).getCost() + Price.bonus() + new Price(1).label()
            + Price.Companion.ordinary() + PriceToolsKt.defaultTax() + Tax.tax();
    }

    public interface Adjuster { int apply(int cost); }
    public static int apply(Adjuster adjustment) { return adjustment.apply(7); }
    public int combine() { return Price.sum(1, 2) + Price.sum("a", "b"); }
}
