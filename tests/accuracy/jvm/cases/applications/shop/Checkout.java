package shop;

final class Checkout {
    int checkout() { return new Receipt("ready").getStatus().length() + Rates.lookup(); }
    public int getFee() { return 2; }
    static class Decoy { int lookup() { return 0; } }
}
