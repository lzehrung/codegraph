from dataclasses import dataclass, field


@dataclass
class Point:
    x: int  # @def x
    y: int = 0  # @def y
    tags: list[str] = field(default_factory=list)  # @def tags

    def shifted(self, by):  # @def shifted
        return Point(self.x + by, y=self.y + by)  # @goto x @goto y


@dataclass(order=True)
class Named(Point):
    name: str = "origin"  # @def name


class Pixel:
    def __init__(self, x):  # @def pixel-argument=x
        self.x = x  # @def pixel-x=x
