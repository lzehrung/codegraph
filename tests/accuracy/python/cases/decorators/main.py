from tools import Circle, repeated, traced


@traced  # @goto traced
def add(left: int, right: int) -> int:  # @def add @def right
    return left + right


@repeated(times=2)  # @goto repeated @goto times
def greet(name):
    return f"hi {name}"


circle = Circle.unit()  # @goto unit
circle.radius = 2  # @goto radius-getter=radius @goto radius-setter=radius
print(add(1, right=2), greet("you"))  # @goto add @goto right
print(circle.area, circle.radius, Circle.name(), Circle.pi)  # @goto area @goto name @goto pi
