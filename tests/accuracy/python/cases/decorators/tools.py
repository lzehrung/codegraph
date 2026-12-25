from functools import cached_property, wraps
from typing import Callable, ParamSpec, TypeVar

P = ParamSpec("P")
R = TypeVar("R")


def traced(function: Callable[P, R]) -> Callable[P, R]:  # @def traced
    @wraps(function)
    def wrapper(*args: P.args, **kwargs: P.kwargs) -> R:  # @def wrapper
        return function(*args, **kwargs)

    return wrapper  # @goto wrapper


def repeated(times):  # @def repeated @def times
    def decorate(function):
        def wrapper(*args):  # @def inner-wrapper=wrapper
            return [function(*args) for _ in range(times)]  # @goto times

        return wrapper  # @goto inner-wrapper=wrapper

    return decorate


class Circle:
    pi = 3  # @def pi

    def __init__(self, radius: int) -> None:
        self._radius = radius  # @def private-radius=_radius

    @property
    def radius(self) -> int:  # @def radius-getter=radius
        return self._radius  # @goto private-radius=_radius @goto written-radius=_radius

    @radius.setter  # @goto radius-getter=radius
    def radius(self, value: int) -> None:  # @def radius-setter=radius
        self._radius = value  # @def written-radius=_radius @ref private-radius

    @cached_property
    def area(self) -> int:  # @def area
        return self.pi * self.radius**2  # @goto pi @goto radius-getter=radius @goto radius-setter=radius

    @classmethod
    def unit(cls) -> "Circle":  # @def unit
        return cls(1)

    @staticmethod
    def name() -> str:  # @def name
        return "circle"
