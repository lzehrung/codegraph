package shop;

import java.util.List;

final class MemoryQuotes implements QuoteRepository {
    private final List<Quote> quotes;
    MemoryQuotes(List<Quote> quotes) { this.quotes = quotes; }
    @Override public Quote find(String code) {
        return quotes.stream().filter(quote -> code.equals(quote.code())).findFirst().orElseThrow();
    }
    static class Decoy { String code() { return ""; } }
}
