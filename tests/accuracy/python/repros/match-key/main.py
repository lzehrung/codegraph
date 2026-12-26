class Point:
    def __init__(self, x):
        # Neither the list nor the rename of this attribute has the key of the pattern.
        self.x = x


def describe(point):
    match point:
        case Point(x=0):
            return "zero"
