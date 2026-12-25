from typing import overload

from codec import decode, round_trip  # @goto decode=decode


@overload
def twice(value: int) -> int: ...  # @def twice-int=twice
@overload
def twice(value: str) -> str: ...  # @def twice-str=twice
def twice(value):  # @def twice
    return value * 2


def label(text):  # @def label
    return f"<{text}>"


print(label("a"))  # @goto label
label = label("b")  # @def label-text=label @ref label
print(label, twice(2), twice("x"))  # @goto label-text=label @goto twice @goto twice-int=twice @goto twice-str=twice
size = 1  # @def size
size = size + 1  # @def more-size=size
print(size, round_trip([1]), decode("2"))  # @goto more-size=size
del size
size = "again"  # @def last-size=size
print(size)  # @goto last-size=size
