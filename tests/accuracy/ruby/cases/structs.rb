Point = Struct.new(:x, :y) do # @def point=Point @def point_x=x @def point_y=y
  def distance = Math.sqrt(x * x) # @def distance
  def flat? = y.zero? # @goto point_y=y
end

Size = Data.define(:wide, :high) do # @def wide @def high
  def area = wide * high # @def area @goto wide @goto high
end

Point.new(1, 2).distance # @goto point=Point @goto distance
Size.new(wide: 1, high: 2).area # @goto area

class Album
  class Page < Struct.new(:owner, :number) # @def page_owner=owner
    def caption = owner # @goto page_owner=owner
  end

  attr_reader :owner # @def album_owner=owner
end

class Tray < Hash
  alias_method :to_tray, :to_h # @def to_tray
  alias pick fetch # @def pick
end

class DeepTray < Tray
  alias take pick # @def take @goto pick
end

Tray.new.to_tray # @goto to_tray
DeepTray.new.take(:none, 1) # @goto take
Tray.new.pick(:none, 1) # @goto pick
