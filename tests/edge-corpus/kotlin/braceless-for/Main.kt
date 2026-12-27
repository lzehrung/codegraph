val step = 0 // @def outer=step

fun afterIf(flag: Boolean, steps: List<Int>) {
    if (flag)
        for (step in steps) // @def first=step
            println(step) // @goto first @known-gap wrong_braceless_for_variable observed=outer
}

fun afterElse(flag: Boolean, steps: List<Int>) {
    if (flag)
        println(step) // @goto outer @ref outer
    else
        for (step in steps) // @def second=step
            println(step) // @goto second @known-gap wrong_braceless_for_variable observed=outer
}
