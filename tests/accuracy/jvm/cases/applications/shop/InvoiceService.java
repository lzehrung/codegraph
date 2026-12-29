package shop;

final class InvoiceService {
    private final QuoteRepository quotes;
    InvoiceService(QuoteRepository quotes) { this.quotes = quotes; }
    int total(String code) { return quotes.find(code).amount(); }
    static class Decoy { Quote find(String code) { return new Quote.Builder().amount(0).build(); } }
}
