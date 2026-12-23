from guard39_repo import A, B
class Base:
    @property
    def repo(self) -> B:
        return B()
    @repo.setter
    def repo(self, v):
        self._r = v
class Sub(Base):
    def __init__(self):
        self.repo = A()
    def run(self):
        # `Base.repo` is a data descriptor; `self.repo = A()` calls the setter, and `self.repo` returns `B`, never `A`.
        return self.repo.save() # @goto not_found=save
