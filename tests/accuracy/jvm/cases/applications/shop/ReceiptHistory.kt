package shop

class ReceiptHistory(private val presenter: QuotePresenter) {
    fun labels(results: List<QuoteResult>): List<String> =
        results.filterIsInstance<QuoteResult.Ready>().map { result -> presenter.render(result) }
    class Decoy { fun render(result: QuoteResult): String = "other" }
}
