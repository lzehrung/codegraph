package guard6.app
class Main {
  fun run(): Int {
    val r = object : Base() {
      override fun save(): Int = 2
    }
    return r.save() // @goto not_found=save @not-ref object_expression_override_base @not-ref object_expression_override_other
  }
  fun named(): Int {
    val r = Base()
    return r.save() // @goto object_expression_override_base=save @not-ref object_expression_override_other
  }
}
