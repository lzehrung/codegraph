from guard38_repo import A
def make_other(): return object()
class Main:
    def __init__(self):
        self.repo = A()
    def swap(self):
        self.repo = make_other()
    def run(self):
        # `swap()` writes an unknown value to `self.repo`, invalidating the `__init__` construction proof.
        return self.repo.save() # @goto not_found=save
