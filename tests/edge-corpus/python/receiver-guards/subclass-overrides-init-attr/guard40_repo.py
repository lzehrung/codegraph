class A:
    def save(self): return 1 # @def subclass_overrides_init_attr_decoy=save
class B:
    def save(self): return 2 # @def subclass_overrides_init_attr=save
