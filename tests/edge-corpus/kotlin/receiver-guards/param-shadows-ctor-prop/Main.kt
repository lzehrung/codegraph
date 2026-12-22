package guard8.app
class Main(val repo: A) {
  fun run(repo: B): Int = repo.save() // @goto param_shadows_ctor_prop
}
