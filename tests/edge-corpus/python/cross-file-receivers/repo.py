class Repo:
    count: int = 0 # @def owner_count=count
    def save(self, x): return x # @def owner_save=save
    @staticmethod
    def make(): return 1 # @def owner_make=make
