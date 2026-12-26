from typing import Generic, TypeVar

T = TypeVar("T")  # @def module-t=T


class Box(Generic[T]):  # @goto module-t=T
    def __init__(self, value: T) -> None:  # @goto module-t=T
        self.value = value  # @def value

    def get(self) -> T:  # @def get
        return self.value  # @goto value


class Stack[T]:  # @def stack-t=T
    def __init__(self) -> None:
        self.items: list[T] = []  # @def items @goto stack-t=T

    def push(self, item: T) -> None:  # @goto stack-t=T
        self.items.append(item)  # @goto items

    def last(self) -> T:  # @def last @goto stack-t=T
        return self.items[-1]  # @goto items


def first[T](items: list[T]) -> T:  # @not-ref module-t
    return items[0]


type Pair[A] = tuple[A, A]  # @def pair=Pair


def swap(pair: "Pair[int]") -> "Pair[int]":  # @ref pair
    return pair[1], pair[0]
