require "abstract_controller"
require "rspec/core"

# Keeps a block, so nobody can say from the text whose block it is.
class Timer
  BLOCKS = [] # @def timer_blocks=BLOCKS

  def self.later(&block) = BLOCKS << block # @def later @goto timer_blocks=BLOCKS

  later { @length = 5 } # @goto later
  later { @height = 7 } # @goto later

  def length = @length
  def height = @height
  def grow = @height = 8 # @def timer_height=@height
  def width = @width # @goto not_found=@width
end

module Rounded # @def rounded=Rounded
  def initialize(size) = super # @def rounded_initialize=initialize
end

class Plank
  prepend Rounded # @goto rounded=Rounded

  def initialize(size)
    @size = size # @def plank_size=@size
  end

  def double = @size * 2 # @goto plank_size=@size
end

RSpec.shared_context "with a shade" do
  let(:shade) { 3 }
  before { shade }
end

module Shaded # @def shaded=Shaded
  extend RSpec::SharedContext

  let(:tint) { 3 }
end

class Lamp
  def prepare = define_singleton_method(:glow) { 1 } # @def prepare
  def use = glow # @def lamp_use=use
end

class Desk < AbstractController::Base
  include AbstractController::Helpers

  helper_method :drawers
  helper { def count_drawers = drawers }

  def drawers = 2 # @def desk_drawers=drawers
  def open_all = drawers # @ref desk_drawers
end
