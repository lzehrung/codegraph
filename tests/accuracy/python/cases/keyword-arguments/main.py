import textwrap


def draw(shape, *, color="red", **options):  # @def draw @def color @def shape
    return f"{color} {shape} {sorted(options)}"  # @goto color @goto shape


def frame(color, width):  # @def frame-color=color @def width
    return draw("frame", color=color, thickness=width)  # @goto width @goto not_found=thickness @ref color @ref frame-color


class Pen:
    def __init__(self, color="black"):  # @def pen-color=color
        self.color = color  # @def pen-color-attribute=color

    def write(self, text, bold=False):  # @def write @def bold
        return f"{self.color}:{text}:{bold}"


settings = {"width": 2}
print(draw(shape="box", color="blue"), frame(width=1, color="green"))  # @goto shape @goto width @ref color @ref frame-color
print(Pen(color="pink").write("hi", bold=True))  # @goto pen-color=color @goto write @goto bold
print(textwrap.shorten("some words", width=6))  # @goto not_found=width
print(frame(color="c", **settings))
