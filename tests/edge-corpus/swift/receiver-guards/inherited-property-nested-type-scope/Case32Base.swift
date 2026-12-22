class Base32 {
  class Repo32 {
    func save() -> Int { return 1 } // @def inherited_property_nested_type_scope=save
  }
  var repo: Repo32 = Repo32()
}
