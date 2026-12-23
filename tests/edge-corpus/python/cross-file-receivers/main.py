from repo import Repo
import repo as mod
class Main:
    field: Repo = Repo()
    def __init__(self, r: Repo):
        self.repo = r
        self.made = Repo()
    def a(self, p: Repo): return p.save(1) # @goto owner_save
    def b(self): return self.repo.save(1) # @goto owner_save @known-gap missing_cross_self_param_field observed=not_found
    def b2(self): return self.made.save(1) # @goto owner_save @known-gap missing_cross_self_ctor_field observed=not_found
    def c(self): return self.field.save(1) # @goto owner_save @known-gap missing_cross_self_annotated observed=not_found
    def d(self):
        l: Repo = get(); return l.save(1) # @goto owner_save
    def e(self):
        l = Repo(); return l.save(1) # @goto owner_save
    def f(self): return Repo.make() # @goto owner_make
    def g(self, p: Repo): return p.count # @goto owner_count
    def h(self): return mod.Repo().save(1) # @goto owner_save @known-gap missing_cross_chained_ctor observed=not_found

def get() -> Repo:
    return Repo()
