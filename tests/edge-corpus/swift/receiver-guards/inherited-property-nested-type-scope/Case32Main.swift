class Repo32 {
  func save() -> Int { return 2 } // @def inherited_property_nested_type_scope_decoy=save
}
class Main32: Base32 {
  func run() -> Int {
    return self.repo.save() // @goto inherited_property_nested_type_scope
  }
}
