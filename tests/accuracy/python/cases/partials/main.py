from functools import partial, reduce
from operator import attrgetter


def scale(value, factor=1, *, offset=0):  # @def scale @def factor @def offset
    return value * factor + offset  # @goto factor @goto offset


class Item:
    def __init__(self, size):  # @def size-argument=size
        self.size = size  # @def size @goto size-argument=size


double = partial(scale, factor=2)  # @goto scale @goto factor @def double
shifted = partial(double, offset=1)  # @goto double
items = [Item(size=2), Item(1)]  # @goto size-argument=size
print(double(4), shifted(4, factor=3))  # @goto double
print(sorted(item.size for item in items), max(items, key=attrgetter("size")).size)  # @ref size
print(reduce(lambda total, item: total + item.size, items, 0))
