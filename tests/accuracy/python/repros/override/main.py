class Shape:
    # Renaming `area` is called safe, but `Square` keeps the old name, so `label` no longer finds it.
    def area(self):
        return 0

    def label(self):
        return str(self.area())


class Square(Shape):
    def area(self):
        return 4


print(Square().label())
