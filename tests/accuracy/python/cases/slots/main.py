class Box:
    __slots__ = ("width", "border")

    def __init__(self, width, border):  # @def width-argument=width
        self.width = width  # @def width @goto width-argument=width
        self.border = border  # @def border

    def area(self):  # @def area
        return (self.width + self.border) ** 2  # @goto width @goto border


def grow(box, by):
    for name in ("width", "border"):
        setattr(box, name, getattr(box, name) + by)
    return box


box = grow(Box(1, 2), 1)
print(box.area(), getattr(box, "width"), hasattr(box, "depth"))
print(Box(3, 4).width, getattr(Box(3, 4), "area")())  # @goto width
