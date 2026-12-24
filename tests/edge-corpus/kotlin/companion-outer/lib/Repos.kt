package lib

class InnerRepo {
  fun save() = 1 // @def right=save
}

class OuterRepo {
  fun save() = 2 // @def decoy=save
}
