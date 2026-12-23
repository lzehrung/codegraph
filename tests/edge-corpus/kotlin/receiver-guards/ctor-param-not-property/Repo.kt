package guard7.app
class A {
  fun save(): Int = 1 // @def ctor_param_not_property_decoy=save
}
class B {
  fun save(): Int = 2 // @def ctor_param_not_property=save
}
open class Base {
  val repo: B = B()
}
