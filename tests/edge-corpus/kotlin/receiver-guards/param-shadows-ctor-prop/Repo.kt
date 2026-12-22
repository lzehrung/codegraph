package guard8.app
class A {
  fun save(): Int = 1 // @def param_shadows_ctor_prop_decoy=save
}
class B {
  fun save(): Int = 2 // @def param_shadows_ctor_prop=save
}
