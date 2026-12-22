package guard7.app
class Main(repo: A) : Base() {
  fun run(): Int = repo.save() // @goto ctor_param_not_property @known-gap missing_ctor_param_not_property observed=not_found
}
