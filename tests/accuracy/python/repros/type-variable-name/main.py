from typing import TypeVar

# Renaming `T` is called safe, but the string keeps the old name, which type checkers reject.
T = TypeVar("T")


def same(value: T) -> T:
    return value
