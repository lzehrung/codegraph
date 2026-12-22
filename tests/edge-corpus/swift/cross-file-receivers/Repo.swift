class Repo {
  func save(_ x: Int) -> Int { return x } // @def owner_save=save
  static func make() -> Int { return 1 } // @def owner_make=make
  var count: Int = 0 // @def owner_count=count
}
class Base { var inherited: Repo = Repo() }
