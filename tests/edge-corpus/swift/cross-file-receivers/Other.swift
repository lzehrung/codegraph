class Other {
  func save(_ x: Int) -> Int { return -x } // @def decoy_save=save
  static func make() -> Int { return -1 } // @def decoy_make=make
  var count: Int = 1 // @def decoy_count=count
}
