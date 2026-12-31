Point = Struct.new(:x, :y) do # @def point=Point @def point_x=x @def point_y=y
  def distance = Math.sqrt(x * x) # @def distance
  def flat? = y.zero? # @goto point_y=y
end

Size = Data.define(:wide, :high) do # @def wide @def high
  def area = wide * high # @def area @goto wide @goto high
end

Point.new(1, 2).distance # @goto point=Point @goto distance
Size.new(wide: 1, high: 2).area # @goto area
