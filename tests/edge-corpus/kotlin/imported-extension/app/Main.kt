package app

import ext.refresh
import ext.save
import lib.Child
import lib.Item
import lib.Repo

fun direct(x: Repo) = x.save() // @goto imported @ref imported @not-ref unimported
fun inherited(x: Child) = x.save() // @goto imported @ref imported @not-ref unimported

private class Writer {
  private fun Repo.saveHere() = 3 // @def local=saveHere
  fun run(x: Repo) = x.saveHere() // @goto local @ref local @not-ref hidden
}

private class Hidden {
  private fun Repo.saveHere() = -3 // @def hidden=saveHere
}

fun generic(x: Item<String>) = x.refresh() // @goto not_found=refresh @not-ref wrongItem @not-ref rightItem

class Timer {
  val ready = false // @def readyValue=ready
  fun ready() = true // @def readyMethod=ready
}

fun Repo.ready() = false // @def readyExtension=ready
fun typedMethod(timer: Timer) = timer.ready() // @goto readyMethod @ref readyMethod @not-ref readyValue @not-ref readyExtension
fun constructedMethod(): Boolean {
  val timer = Timer()
  return timer.ready() // @goto readyMethod @ref readyMethod @not-ref readyValue @not-ref readyExtension
}
