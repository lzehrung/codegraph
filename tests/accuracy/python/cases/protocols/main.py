from areas import Lake, Square, describe

square = Square(3)
print(describe(square), square.area(), square.unit)  # @goto square-area=area @goto square-unit=unit
print(Lake().area())  # @goto lake-area=area @not-ref protocol-area
