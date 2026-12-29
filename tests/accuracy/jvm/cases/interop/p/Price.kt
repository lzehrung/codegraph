package p

/** Value supplied by [JavaRates.getAmount]. */
class Price(val cost: Int) {
    @JvmName("label")
    fun description(): Int = cost

    companion object {
        @JvmStatic fun bonus(): Int = 3
        fun ordinary(): Int = 4
    }
}
