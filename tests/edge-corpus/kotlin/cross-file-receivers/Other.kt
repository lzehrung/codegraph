package noise
class Other {
  fun save(x: Int) = -x // @def decoy_save=save
  val count: Int = 1 // @def decoy_count=count
  companion object { fun make() = -1 } // @def decoy_make=make
}
