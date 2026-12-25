from dataclasses import replace

from shapes import Named, Pixel, Point

point = Point(x=1, y=2)  # @goto x @goto y
named = Named(3, name="n", y=4)  # @goto name @goto y
print(point.shifted(by=2).y, named.x, named.name)  # @goto x @goto name @goto shifted
print(replace(point, x=9).x)  # @goto x
print(Pixel(x=7).x)  # @ref pixel-argument @ref pixel-x @not-ref x
