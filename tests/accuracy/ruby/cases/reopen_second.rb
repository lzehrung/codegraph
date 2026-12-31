require_relative "reopen_first"

class Parcel # @def parcel_second=Parcel
  def threshold # @def threshold
    @weight.zero? ? 1 : 10 # @goto weight_variable=@weight
  end

  def urgent? = heavy? # @goto heavy=heavy?
end

class Letter
  def initialize
    @weight = 1 # @def letter_weight=@weight
  end

  def light? = @weight < 2 # @goto letter_weight=@weight @not-ref weight_variable
end

Parcel.new(3).threshold # @goto parcel_first=Parcel @goto parcel_second=Parcel @goto threshold
