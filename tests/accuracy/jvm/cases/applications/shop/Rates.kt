package shop

class Rates {
    companion object {
        @JvmStatic fun lookup(): Int = Checkout().fee
    }
    class Decoy { fun lookup(): Int = 0 }
}
