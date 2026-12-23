class Other:
    count = 1 # @def decoy_count=count
    def save(self, x): return -x # @def decoy_save=save
    @staticmethod
    def make(): return -1 # @def decoy_make=make
