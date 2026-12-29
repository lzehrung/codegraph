package shop

import kotlin.coroutines.resume
import kotlin.coroutines.suspendCoroutine

class QuoteLoader(private val repository: QuoteRepository) {
    suspend fun load(code: String): QuoteResult = suspendCoroutine { continuation ->
        continuation.resume(QuoteResult.Ready(repository.find(code).amount()))
    }
    class Decoy { suspend fun load(code: Int) = QuoteResult.Unavailable }
}
