package shop

sealed interface QuoteResult {
    data class Ready(val total: Int): QuoteResult
    data object Unavailable: QuoteResult
    class Decoy { val total = 0 }
}
