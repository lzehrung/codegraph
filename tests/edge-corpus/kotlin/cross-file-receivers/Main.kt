package app
import store.Base
import store.Repo
class Main(private val repo: Repo) : Base() {
  private lateinit var late: Repo
  val field: Repo = Repo()
  fun a(p: Repo) = p.save(1) // @goto owner_save
  fun b() = this.repo.save(1) // @goto owner_save
  fun c() = repo.save(1) // @goto owner_save @known-gap missing_cross_ctor_prop observed=not_found
  fun d() { val l: Repo = get(); l.save(1) } // @goto owner_save @known-gap missing_cross_typed_local observed=not_found
  fun e() { val l = Repo(); l.save(1) } // @goto owner_save
  fun f() = Repo.make() // @goto owner_make
  fun g(p: Repo) = p.count // @goto owner_count
  fun h() = inherited.save(1) // @goto owner_save @known-gap missing_cross_inherited_field observed=not_found
  fun i(rs: List<Repo>) { for (q: Repo in rs) q.save(1) } // @goto owner_save
  fun j() = field.save(1) // @goto owner_save
  fun k() = this.field.save(1) // @goto owner_save
  fun m() = late.save(1) // @goto owner_save @known-gap missing_cross_lateinit observed=not_found
  fun get(): Repo = Repo()
}
