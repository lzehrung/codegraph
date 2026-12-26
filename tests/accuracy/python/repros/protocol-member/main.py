from typing import Protocol


class HasArea(Protocol):
    # Renaming `area` here is called safe, but `Square` no longer fits the protocol.
    def area(self) -> int: ...


class Square:
    def area(self) -> int:
        return 4


def total(shape: HasArea):
    return shape.area()


total(Square())
