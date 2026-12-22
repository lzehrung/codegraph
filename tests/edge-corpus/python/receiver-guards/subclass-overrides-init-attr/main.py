from guard40_repo import A, B
class Base:
    def __init__(self):
        self.repo = A()
class Sub(Base):
    def __init__(self):
        self.repo = B()
def run(s: Sub):
    return s.repo.save() # @goto subclass_overrides_init_attr @known-gap missing_subclass_overrides_init_attr observed=not_found
