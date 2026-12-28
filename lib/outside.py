class _Ctx: pass
ctx = _Ctx()
def provide(k, v): setattr(ctx, k, v)
class Session:
    def __init__(self): self.rows = {}
    def add(self, r): self.rows[type(r).__name__] = r
    def get(self, t): return self.rows[t.__name__]
