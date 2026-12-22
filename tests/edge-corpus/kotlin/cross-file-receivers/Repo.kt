package store
class Repo {
  fun save(x: Int): Int = x // @def owner_save=save
  val count: Int = 0 // @def owner_count=count
  companion object { fun make(): Int = 1 } // @def owner_make=make
}
open class Base { val inherited: Repo = Repo() }
