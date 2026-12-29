package shop;

record Quote(String code, int amount) {
    static class Builder {
        private int amount;
        Builder amount(int amount) { this.amount = amount; return this; }
        Quote build() { return new Quote("first", amount); }
    }
    static class Decoy { Builder amount(int amount) { return new Builder(); } }
}
