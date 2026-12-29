package shop

data class Receipt(val status: String) {
    fun size(): Int = status.length
    class Decoy { val status = "closed" }
}
