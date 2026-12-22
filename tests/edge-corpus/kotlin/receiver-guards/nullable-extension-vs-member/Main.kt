package guard9.app
fun Repo?.save(): Int = 2 // @def nullable_extension_vs_member=save
class Main(private val repo: Repo?) {
  fun run(): Int = repo.save() // @goto nullable_extension_vs_member @known-gap missing_nullable_extension_vs_member observed=not_found
}
