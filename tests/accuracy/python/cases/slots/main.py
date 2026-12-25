class Box:
    __slots__ = ("width", "height")

    def __init__(self, width, height):  # @def width-argument=width
        self.width = width  # @def width @goto width-argument=width
        self.height = height  # @def height

    def area(self):  # @def area
        return self.width * self.height  # @goto width @goto height


def grow(box, by):
    for name in ("width", "height"):
        setattr(box, name, getattr(box, name) + by)
    return box


box = grow(Box(1, 2), 1)
print(box.area(), getattr(box, "width"), hasattr(box, "depth"))
print(Box(3, 4).width, getattr(Box(3, 4), "area")())  # @goto width
