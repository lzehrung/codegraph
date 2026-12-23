package guard10.app
import guard10.a.Repo
class Main {
  fun run(p: Repo): Int = p.save() // @goto nested_class_shadows_import
  class Other {
    class Repo {
      fun save(): Int = 2 // @def nested_class_shadows_import_decoy=save
    }
  }
}
