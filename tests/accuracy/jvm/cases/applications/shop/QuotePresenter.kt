package shop

fun QuoteResult.Ready.invoiceLabel(): String = "total=$total"

class QuotePresenter {
    fun render(result: QuoteResult): String = when (result) {
        is QuoteResult.Ready -> result.invoiceLabel()
        QuoteResult.Unavailable -> "unavailable"
    }
    class Decoy { fun invoiceLabel(): String = "other" }
}
