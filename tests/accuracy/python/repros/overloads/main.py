from typing import overload


# The list for each signature lacks the call, and its rename leaves the others behind.
@overload
def twice(value: int) -> int: ...
@overload
def twice(value: str) -> str: ...
def twice(value):
    return value * 2


twice(1)
