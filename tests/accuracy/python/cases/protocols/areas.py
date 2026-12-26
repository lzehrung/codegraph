from typing import Protocol


class HasArea(Protocol):
    unit: str  # @def protocol-unit=unit

    def area(self) -> int: ...  # @def protocol-area=area


class Square:
    unit = "cm"  # @def square-unit=unit

    def __init__(self, side: int) -> None:
        self.side = side  # @def side

    def area(self) -> int:  # @def square-area=area
        return self.side**2  # @goto side


class Lake:
    def area(self) -> str:  # @def lake-area=area
        return "wide"


def describe(shape: HasArea) -> str:
    return f"{shape.area()} {shape.unit}"  # @goto protocol-area=area @goto protocol-unit=unit
