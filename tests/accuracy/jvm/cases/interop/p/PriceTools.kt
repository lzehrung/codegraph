package p

/** Computes the total with [Price.cost].
 * @param input amount from [JavaRates.getAmount]
 */
fun quoted(input: Int): Int = JavaRates.apply { cost -> cost + input } + JavaRates().amount
fun defaultTax(): Int = Price.bonus()
