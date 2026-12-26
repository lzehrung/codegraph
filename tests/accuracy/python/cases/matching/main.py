from enum import Enum


class Color(Enum):
    RED = 1  # @def red=RED
    BLUE = 2


class Move:
    __match_args__ = ("x", "y")

    def __init__(self, x: int, y: int) -> None:
        self.x = x  # @def x
        self.y = y  # @def y


def describe(event):  # @def event
    match event:  # @goto event
        case Move(x=0, y=down):  # @def down @goto x @goto y
            return f"down {down}"  # @goto down
        case Move(across, _):  # @def across
            return f"across {across}"  # @goto across
        case {"kind": kind, **rest}:  # @def kind @def rest
            return f"{kind} {len(rest)}"  # @goto kind @goto rest
        case [first, *others] if others:  # @def first @def others @goto others=others
            return f"{first} and {len(others)}"  # @goto first
        case Color.RED:  # @goto red=RED
            return "red"
        case str(text) | [text]:
            return text
        case _:
            return "other"


for item in (Move(0, 3), Move(2, 1), {"kind": "k", "a": 1}, [1, 2, 3], Color.RED, "word", None):
    print(describe(item))
