fun item(): Int = 1 // @def outerItem=item @coverage outerItem complete
val value: Int = 4 // @def outerValue=value @coverage outerValue complete

fun run(items: List<() -> Int>) {
    println(item()) // @goto outerItem @ref outerItem @rename outerItem safe
    // Removing the for scope makes the trailing call bind an iteration variable.
    for (item in items) { // @def loopItem=item @coverage loopItem complete
        println(item()) // @goto loopItem @ref loopItem @not-ref outerItem @rename loopItem safe
        for (item in items) { // @def nestedItem=item @coverage nestedItem complete
            println(item()) // @goto nestedItem @ref nestedItem @not-ref loopItem @rename nestedItem safe
        }
        println(item()) // @goto loopItem @ref loopItem @not-ref nestedItem
    }
    for (item in items) { // @def nextItem=item @coverage nextItem complete
        println(item()) // @goto nextItem @ref nextItem @not-ref loopItem @rename nextItem safe
    }
    println(item()) // @goto outerItem @ref outerItem @not-ref nextItem @rename outerItem safe

    println(value) // @goto outerValue @ref outerValue @rename outerValue safe
    // Testing a same-name initializer separately catches moving the binding before the input.
    when (val value = // @def subject=value @coverage subject complete
        value // @goto outerValue @ref outerValue @not-ref subject @rename outerValue safe
    ) {
        1 -> println(value) // @goto subject @ref subject @not-ref outerValue @rename subject safe
        else -> println(value) // @goto subject @ref subject
    }
    println(value) // @goto outerValue @ref outerValue @not-ref subject @rename outerValue safe
    try {
        println(value) // @goto outerValue @ref outerValue @not-ref caught
    } catch (value: Exception) { // @def caught=value @coverage caught complete
        // Dropping catch declaration recognition opens the top-level value here.
        println(value) // @goto caught @ref caught @not-ref outerValue @rename caught safe
    } catch (_: Throwable) { // @goto not_found=_
        println(value) // @goto outerValue @ref outerValue @not-ref caught
    }
    println(value) // @goto outerValue @ref outerValue @not-ref caught @rename outerValue safe
}

class Branch(val children: List<Branch>)

fun walk(item: Branch) { // @def rootItem=item @coverage rootItem complete
    // A scoped iteration binding must not capture the collection input.
    for (item in // @def child=item @coverage child complete
        item.children // @goto rootItem @ref rootItem @not-ref child @rename rootItem safe
    ) {
        println(item) // @goto child @ref child @not-ref rootItem @rename child safe
    }
    println(item) // @goto rootItem @ref rootItem @not-ref child @rename rootItem safe
}
