package guard7.app
class Main(repo: A) : Base() {
  fun run(): Int = repo.save() // @goto ctor_param_not_property
}
