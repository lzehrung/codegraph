package p

/** Value supplied by [JavaRates.getAmount]. */
class Price(val cost: Int) {
    @JvmName("label")
    fun description(): Int = cost

    companion object {
        @JvmStatic fun bonus(): Int = 3
        fun ordinary(): Int = 4
        @JvmStatic fun sum(vararg values: Int) = values.sum()
        @JvmStatic fun sum(vararg values: String) = values.size
    }
}
