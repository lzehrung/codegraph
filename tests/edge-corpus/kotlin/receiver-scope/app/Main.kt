package app
import a.Repo
import b.Repo as Other
class Main(val r: b.Repo, val o: Other, plain: Other) {
    val list: List<Repo> = listOf()
    val fn: () -> Repo = { Repo() }
    val lazyRepo by lazy { Other() }
    var maybe: Repo? = null
    fun q() { r.save() } // @goto b @known-gap missing_scope_q observed=not_found
    fun al() { o.save() } // @goto b @known-gap missing_scope_al observed=not_found
    fun d() { lazyRepo.save() } // @goto not_found=save
    fun ms() { maybe?.save() } // @goto a @known-gap missing_scope_ms observed=not_found
    fun sh(r: Repo) { r.save() } // @goto a
    fun lam(xs: List<Other>) { xs.forEach { r -> r.save() } } // @goto not_found=save
    fun it2(z: Repo) { z.let { it.save() } } // @goto not_found=save
    fun cmp() { Companion.r2.save() } // @goto b @known-gap missing_scope_cmp observed=not_found
    companion object { val r2: Other = Other() }
    inner class In { fun x() { r.save() } } // @goto b @known-gap missing_scope_x observed=not_found
}
