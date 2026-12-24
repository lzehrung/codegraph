package ext

import lib.Item
import lib.Repo

fun Repo.save() = 1 // @def imported=save
fun Item<Int>.refresh() = -2 // @def wrongItem=refresh
