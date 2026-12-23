class A31 {
  func save() -> Int { return 1 } // @def guard_let_shadows_property_forbidden1=save
}
class B31 {
  func save() -> Int { return 2 }
}
