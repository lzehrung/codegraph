package p

/** Computes the total with [Price.cost].
 * @param input amount from [JavaRates.getAmount]
 */
fun quoted(input: Int): Int = JavaRates.apply { cost -> cost + input } + JavaRates().amount
fun defaultTax(): Int = Price.bonus()

private fun visit(body: () -> Int): Int = body()
fun implicitLabel(): Int = visit { return@visit 7 }
fun explicitLabel(): Int = visit visit@ { return@visit 9 }
