package shop;

public interface QuoteRepository {
    Quote find(String code);
    interface Decoy { Quote find(String code); }
}
