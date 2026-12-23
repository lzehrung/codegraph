class Plain:
    normalized = None  # @def normalized_default=normalized @coverage normalized_default partial

    def __init__(self, name):
        if name is not None:
            self.normalized = name  # @def normalized_write=normalized @coverage normalized_write partial
    def read(self): # @rename normalized_write unsafe
        return self.normalized

class Always:
    count = 0  # @def count_default=count

    def __init__(self):
        self.count = 1  # @def count_write=count

class OnlyInstance:
    def __init__(self):
        self.size = 1  # @def size_write=size

class Other:
    normalized = "other"  # @def normalized_decoy=normalized
    count = 2  # @def count_decoy=count
    size = 2  # @def size_decoy=size
