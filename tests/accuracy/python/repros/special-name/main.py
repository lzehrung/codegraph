class Point:
    # Renaming `__slots__` or `__init__` is called safe, but Python looks for these names.
    __slots__ = ("x",)

    def __init__(self, x):
        self.x = x
