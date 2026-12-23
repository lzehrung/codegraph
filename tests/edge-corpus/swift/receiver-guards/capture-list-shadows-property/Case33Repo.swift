class A33 {
  func save() -> Int { return 1 } // @def capture_list_shadows_property_decoy=save
}
class B33 {
  func save() -> Int { return 2 } // @def capture_list_shadows_property=save
}
