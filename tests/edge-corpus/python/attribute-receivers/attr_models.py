from unindexed import Foreign

class Repo:
    limit: int = 1  # @def attrLimit=limit
    def save(self): pass  # @def attrSave=save @coverage attrSave partial

class Other:
    def save(self): pass  # @def attrDecoy=save @coverage attrDecoy partial

class NoSave(Foreign):
    pass
