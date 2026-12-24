package app

import lib.InnerRepo
import lib.OuterRepo

val repo: InnerRepo = InnerRepo()

class Main {
  val repo: OuterRepo = OuterRepo()
  fun instance() = repo.save() // @goto decoy @ref decoy @not-ref right
  companion object {
    fun run() = repo.save() // @goto right @ref right @not-ref decoy
  }
}
