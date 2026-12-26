from typing import TypeVar

T = TypeVar("T")


class Stack[T]:
    def __init__(self):
        # `T` is the parameter of the class, but it opens the variable above.
        self.items: list[T] = []
