$level = 1 # @def level=$level

class Meter
  @@count = 0 # @def meter_count=@@count
  @unit = "m" # @def class_unit=@unit

  class << self
    def unit = @unit # @goto class_unit=@unit
  end

  def initialize
    @unit = "cm" # @def object_unit=@unit
    @@count += 1 # @ref meter_count
  end

  def show = [@unit, $level] # @goto object_unit=@unit @goto level=$level @not-ref class_unit
end

class SmallMeter < Meter
  def small = @unit # @goto object_unit=@unit
end

$stdout.sync # @goto not_found=$stdout
