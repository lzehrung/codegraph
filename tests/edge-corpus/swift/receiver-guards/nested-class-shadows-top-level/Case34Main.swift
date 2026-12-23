func run(p: Repo34) -> Int {
  return p.save() // @goto nested_class_shadows_top_level
}
class Other34 {
  class Repo34 {
    func save() -> Int { return 2 } // @def nested_class_shadows_top_level_decoy=save
  }
}
